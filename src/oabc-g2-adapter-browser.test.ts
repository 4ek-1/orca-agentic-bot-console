import { after, test } from 'node:test';
import { cleanupSuiteTempDir, cleanupSuiteTempDirs, createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from './store';
import { startServerV2 } from './server-v2';
import { closeFixtureServer, stopTestChild, testChildExitedBeforeStop, trackTestChild, type TestChildStopResult } from './test-child-processes-test-support';
import type { CliRunner } from './adapters/orca-cli';
import {
  DEFAULT_OPTIONS_PATH,
  DEFAULT_SUNDAY_LATEST_READING_PATH,
  DEFAULT_SUNDAY_THRESHOLDS_PATH,
} from './migration';

// ---------------------------------------------------------------------------
// Browser evidence for the legacy profile editor.
//
// This file drives the shipped page in a real headless Chrome against a real
// `server-v2` instance whose DATA_DIR and all three read-only Sunday inputs are
// temporary fixtures. It records:
//   1. a profile saved through the UI is written to disk and is visible after
//      a full page reload (persisted values, not in-memory state);
//   2. the legacy console has no cross-tab live refresh: a second tab keeps
//      showing the snapshot it loaded, and only an explicit "Load latest
//      values" (after a conflict) adopts a newer save;
//   3. a stale second tab sends the revision it read at load time. A stale
//      Save/Activate/Delete is rejected with 409 PROFILE_REVISION_CONFLICT, the
//      draft stays on screen, the conflict notice explains the situation in
//      EN/TH, and the persisted data is never silently overwritten. The same
//      flow covers a server restart, after which every open editor's revision
//      is stale. No hosted WebView2 run was performed.
//
// WebView2 note (recorded here so the evidence is reproducible):
// the machine has the Microsoft Edge WebView2 Runtime (158.0.4370.61 at the
// time of writing). A direct launch of msedgewebview2.exe with
// `--headless=new --remote-debugging-port=0 --user-data-dir=<temp> about:blank`
// exited with code 13, wrote no DevToolsActivePort and no stderr. That only
// shows the runtime binary is not a standalone browser; it does not prove that
// an existing or locally built embedding host cannot expose CDP. The repo's
// Tauri host was not built or run for this evidence, so WebView2 save/reopen,
// cross-window behavior, rendering and Tauri integration remain unverified.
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

const projectRoot = path.resolve(__dirname, '..');
const thai = /[\u0E00-\u0E7F]/;
const realSundayDataDir = path.dirname(DEFAULT_OPTIONS_PATH);
const activeCdpClients = new Set<CdpClient>();
let activeChromeChild: ChildProcess | undefined;
let activeServer: Server | undefined;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactEvidenceText(value: string, extraPaths: readonly string[] = []): string {
  let text = String(value ?? '');
  // Credential values are matched on the original text, before any path is
  // replaced: a path substitution can consume the `\` of an escaped quote and
  // make a complete credential look terminated, exposing its tail. Quoted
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
  const paths = [os.homedir(), os.tmpdir(), projectRoot, realSundayDataDir, ...extraPaths]
    .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const candidate of paths) {
    // Native, forward-slash and JSON-escaped spellings must all be removed.
    const variants = new Set([
      candidate,
      candidate.replace(/\\/g, '/'),
      candidate.replace(/\\/g, '\\\\'),
    ]);
    for (const variant of variants) text = text.split(variant).join('<redacted-path>');
  }
  // The Chrome executable can live outside every known root (OABC_CHROME_PATH),
  // so redact absolute paths by shape too. Intermediate segments may contain
  // spaces; the last segment stops at whitespace so trailing ENOENT/exit text
  // survives.
  text = text.replace(/(?<!\w)[A-Za-z]:[\\/]{1,2}(?:[^\\/\r\n"'<>|*?]+[\\/]{1,2})*[^\\/\s\r\n"'<>|*?]*/g, '<redacted-path>');
  text = text.replace(/(?<![\w:.\/])\/(?:[^\r\n"'<>|*?\/]+\/)+[^\s\r\n"'<>|*?\/]*/g, '<redacted-path>');
  text = text.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\r\n"'<>]+/gi, '<user-home>');
  text = text.replace(/\/(?:home|Users)\/[^/\r\n"'<>]+/g, '/<user-home>');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
  text = text.replace(/\b[A-Fa-f0-9]{32,}\b/g, '<token>');
  const users = [process.env.USERNAME, process.env.USER, process.env.LOGNAME, path.basename(os.homedir())]
    .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length >= 3);
  for (const user of users) {
    text = text.replace(new RegExp(escapeRegExp(user), 'gi'), '<user>');
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 2_048);
}

function evidenceStartupFailure(
  error: unknown,
  child: ChildProcess,
  stderrText: string,
  profileDir: string,
  executablePath = '',
): string {
  const paths = executablePath ? [profileDir, executablePath] : [profileDir];
  const reason = redactEvidenceText(error instanceof Error ? error.message : String(error), paths);
  const exit = child.exitCode !== null
    ? `exit code ${child.exitCode}`
    : child.signalCode !== null
      ? `signal ${child.signalCode}`
      : 'process still running';
  const stderr = stderrText.trim()
    ? redactEvidenceText(stderrText, paths)
    : '<empty>';
  return `${reason}; Chrome ${exit}; Chrome stderr (redacted): ${stderr}`;
}

test('browser evidence startup diagnostics redact escaped quoted values and an out-of-root executable path', () => {
  const escapedSecret = 'evidence-secret-5528';
  const escapedTail = 'tail-7742';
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

  const redactedReason = redactEvidenceText(reason);
  assert.doesNotMatch(redactedReason, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(redactedReason, /Portable Tools|chrome\.exe/i);
  assert.match(redactedReason, /<redacted-path>/);
  assert.match(redactedReason, /<redacted>/);

  const redactedStderr = redactEvidenceText(stderr);
  assert.doesNotMatch(redactedStderr, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(redactedStderr, /Portable Tools|chrome\.exe/i);
  assert.match(redactedStderr, /<redacted-path>/);
  assert.match(redactedStderr, /<redacted>/);

  const failure = evidenceStartupFailure(
    new Error(forwardReason),
    { exitCode: 17, signalCode: null } as unknown as ChildProcess,
    stderr,
    'C:\\Temp\\oabc-evidence-profile',
    executable,
  );
  assert.match(failure, /exit code 17/);
  assert.match(failure, /Chrome stderr \(redacted\):/);
  assert.doesNotMatch(failure, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(failure, /PortableHost|chrome\.exe/i);
});

test('browser evidence startup diagnostics redact credentials before paths, including escaped, truncated and quoted Bearer values', () => {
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

  const redactedReason = redactEvidenceText(secretText);
  assertClean('reason', redactedReason);
  assert.match(redactedReason, /<redacted>/);
  assert.match(redactedReason, /<token>/);
  assert.match(redactedReason, /<redacted-path>/);
  assert.match(redactedReason, /ENOENT/);

  const redactedStderr = redactEvidenceText(secretText, ['C:\\Temp\\oabc-evidence-profile']);
  assertClean('stderr', redactedStderr);

  // The shipped failure formatter applies the same redaction to the real
  // reason and stderr fields.
  const failure = evidenceStartupFailure(
    new Error(secretText),
    { exitCode: 9, signalCode: null } as unknown as ChildProcess,
    secretText,
    'C:\\Temp\\oabc-evidence-profile',
  );
  assertClean('startup failure', failure);
  assert.match(failure, /Chrome stderr \(redacted\):/);
});

/**
 * Every CLI call in this evidence run is answered in-process. The fixture also
 * covers remote-access status, quota fallback and bot discovery so the test
 * cannot accidentally spawn the real Orca, Tailscale or Cloudflare tools.
 */
function createFixtureCliRunner(calls: string[]): CliRunner {
  return async (file, args) => {
    const key = `${file} ${args.join(' ')}`;
    calls.push(key);
    if (file === 'orca' && key === 'orca bot list --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              { id: 'fixture-bot-tuesday', name: 'Tuesday', agent: 'claude', paused: false },
              { id: 'fixture-bot-thursday', name: 'Thursday', agent: 'codex', paused: false },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (file === 'orca' && key === 'orca account list --json') {
      return { stdout: JSON.stringify({ ok: true, result: { accounts: [] } }), stderr: '' };
    }
    if (file === 'tailscale' && key === 'tailscale version') {
      return { stdout: '1.104.7\n', stderr: '' };
    }
    if (file === 'tailscale' && key === 'tailscale status --json') {
      return {
        stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'evidence-node.example.ts.net.' } }),
        stderr: '',
      };
    }
    if (file === 'tailscale' && key === 'tailscale serve status --json') {
      return { stdout: '{}', stderr: '' };
    }
    if (file === 'tailscale' && key === 'tailscale funnel status --json') {
      return { stdout: '{}', stderr: '' };
    }
    if (file === 'cloudflared' && key === 'cloudflared --version') {
      return { stdout: 'cloudflared version 2024.1.0 (fixture)\n', stderr: '' };
    }
    throw new Error(`unexpected fixture CLI call: ${key}`);
  };
}

interface FsReadRecorder {
  realSundayReads: string[];
  assertNone: () => void;
  restore: () => void;
}

const LIVE_SUNDAY_READ_MESSAGE =
  'blocked read of the live Sunday data directory; this evidence run must use only temporary fixtures';

/**
 * Fail closed on any attempt to read the real Sunday data directory: record a
 * fixed, path-free count marker, then refuse the read before it reaches the
 * filesystem. `assertNone` can be checked at each phase so an attempted read
 * is caught even if a caller swallows the error.
 */
function recordRealSundayReads(): FsReadRecorder {
  const realSundayReads: string[] = [];
  const target = (file: unknown): string => {
    if (typeof file === 'string') return path.resolve(file);
    if (Buffer.isBuffer(file)) return path.resolve(file.toString());
    return '';
  };
  const record = (file: unknown): void => {
    const resolved = target(file);
    if (!resolved) return;
    const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const root = process.platform === 'win32' ? realSundayDataDir.toLowerCase() : realSundayDataDir;
    if (normalized === root || normalized.startsWith(`${root}${path.sep}`)) {
      realSundayReads.push('<live-sunday-data-read>');
      throw new Error(LIVE_SUNDAY_READ_MESSAGE);
    }
  };
  const originalPromiseReadFile = fs.promises.readFile.bind(fs.promises);
  const originalPromiseOpen = fs.promises.open.bind(fs.promises);
  const originalReadFile = fs.readFile.bind(fs);
  const originalReadFileSync = fs.readFileSync.bind(fs);
  const originalOpen = fs.open.bind(fs);
  const originalOpenSync = fs.openSync.bind(fs);
  (fs.promises as any).readFile = (file: any, ...args: any[]) => {
    record(file);
    return (originalPromiseReadFile as any)(file, ...args);
  };
  (fs.promises as any).open = (file: any, ...args: any[]) => {
    record(file);
    return (originalPromiseOpen as any)(file, ...args);
  };
  (fs as any).readFile = (file: any, ...args: any[]) => {
    record(file);
    return (originalReadFile as any)(file, ...args);
  };
  (fs as any).readFileSync = (file: any, ...args: any[]) => {
    record(file);
    return (originalReadFileSync as any)(file, ...args);
  };
  (fs as any).open = (file: any, ...args: any[]) => {
    record(file);
    return (originalOpen as any)(file, ...args);
  };
  (fs as any).openSync = (file: any, ...args: any[]) => {
    record(file);
    return (originalOpenSync as any)(file, ...args);
  };
  return {
    realSundayReads,
    assertNone: () => assert.equal(
      realSundayReads.length,
      0,
      'the live Sunday data directory must never be read; this evidence run is limited to temporary fixtures',
    ),
    restore: () => {
      (fs.promises as any).readFile = originalPromiseReadFile;
      (fs.promises as any).open = originalPromiseOpen;
      (fs as any).readFile = originalReadFile;
      (fs as any).readFileSync = originalReadFileSync;
      (fs as any).open = originalOpen;
      (fs as any).openSync = originalOpenSync;
    },
  };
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
  socket.addEventListener('close', () => markClosed('CDP socket closed while a command was pending'));
  socket.addEventListener('error', () => markClosed('CDP socket failed while a command was pending'));
  const client: CdpClient = {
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
      activeCdpClients.delete(client);
      try { socket.close(); } catch { /* already gone */ }
    },
  };
  activeCdpClients.add(client);
  return client;
}

interface ChromeSession {
  cdp: CdpClient;
  port: number;
  browserCdp: CdpClient;
  child: ChildProcess;
  close: () => Promise<TestChildStopResult>;
}

async function launchHeadlessChrome(profileDir: string): Promise<ChromeSession> {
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
  activeChromeChild = child;
  let stderrText = '';
  let spawnError: Error | null = null;
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { if (stderrText.length < 8_192) stderrText += chunk; });
  child.once('error', (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });
  const close = async (): Promise<TestChildStopResult> => {
    const result = await stopTestChild(child);
    if (activeChromeChild === child && result.stopped) activeChromeChild = undefined;
    return result;
  };
  let cdp: CdpClient | undefined;
  let browserCdp: CdpClient | undefined;
  try {
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    const port = await waitForValue('headless Chrome DevTools port', async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`headless Chrome exited early (code ${child.exitCode}, signal ${child.signalCode})`);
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
    cdp = await connectCdp(target.webSocketDebuggerUrl!);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl?: string };
    assert.ok(version.webSocketDebuggerUrl, 'browser-level CDP endpoint must be available');
    browserCdp = await connectCdp(version.webSocketDebuggerUrl);
    return { cdp, port, browserCdp, child, close };
  } catch (error) {
    const failure = evidenceStartupFailure(spawnError ?? error, child, stderrText, profileDir, executable);
    try { cdp?.close(); } catch { /* already closed */ }
    try { browserCdp?.close(); } catch { /* already closed */ }
    const result = await close().catch(() => ({ stopped: false, exited: false }));
    if (!result.stopped) throw new Error(`${failure}; headless Chrome did not exit`);
    throw new Error(failure);
  }
}

async function evaluateInPage<T>(cdp: CdpClient, expression: string): Promise<T> {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Browser evaluation failed');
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

async function replaceText(cdp: CdpClient, selector: string, text: string): Promise<void> {
  const focused = await evaluateInPage<boolean>(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    element.focus();
    if (typeof element.select === 'function') element.select();
    return document.activeElement === element;
  })()`);
  assert.equal(focused, true, `input ${selector} must accept focus before typing`);
  await cdp.send('Input.insertText', { text });
  const value = await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(selector)}).value`);
  assert.equal(value, text, `the typed value must replace the real ${selector} control`);
}

async function clickOrDispatch(cdp: CdpClient, selector: string): Promise<void> {
  try {
    await clickSelector(cdp, selector);
  } catch {
    // Navigation may be unpainted for a moment after a reload or in a new
    // target. Invoke the same shipped click handler instead of hanging.
    await evaluateInPage(cdp, `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return false;
      element.click();
      return true;
    })()`);
  }
}

async function openLegacyProfileTab(cdp: CdpClient): Promise<void> {
  await clickOrDispatch(cdp, '#oabcSurface [data-page="settings"]');
  try {
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')",
      'OABC settings categories',
      3_000,
    );
  } catch {
    // A freshly created tab can still have an unpainted navigation rail at the
    // moment the pointer event lands. Re-run the same shipped click handler.
    await evaluateInPage(cdp, "document.querySelector('#oabcSurface [data-page=\"settings\"]').click()");
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')",
      'OABC settings categories',
    );
  }
  await clickSelector(cdp, '#oabcComing [data-settings-category="advanced"]');
  await waitForExpression(
    cdp,
    "!!document.querySelector('#oabcComing [data-action=\"open-legacy\"][data-legacy-tab=\"settings\"]')",
    'the Open current console action',
  );
  await clickSelector(cdp, '#oabcComing [data-action="open-legacy"][data-legacy-tab="settings"]');
  await waitForExpression(
    cdp,
    "!document.getElementById('legacySurface').classList.contains('hidden') && !!document.querySelector('#legacySurface [data-tab=\"profile\"]')",
    'the legacy surface',
  );
  await clickSelector(cdp, '#legacySurface [data-tab="profile"]');
  await waitForExpression(
    cdp,
    "!!document.querySelector('#profileBar #profileSelect')",
    'the legacy profile editor',
  );
}

async function renameProfile(cdp: CdpClient, name: string): Promise<void> {
  await clickSelector(cdp, '#profileBar [data-profile="rename"]');
  await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input')", 'the rename prompt');
  await replaceText(cdp, '#modalRoot .modal input', name);
  await clickSelector(cdp, '#modalRoot .modal .modal-actions button.primary');
  await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed rename prompt');
  await waitForExpression(
    cdp,
    `document.querySelector('#profileSelect')?.selectedOptions?.[0]?.textContent?.includes(${JSON.stringify(name)}) === true`,
    `the profile picker to show ${name}`,
  );
  assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), name);
}

async function saveProfile(cdp: CdpClient, requests: RecordedRequest[], previousCount: number): Promise<RecordedRequest> {
  await clickSelector(cdp, '#profileBar [data-profile="save"]');
  const entry = await waitForValue('the /api/profiles save request', async () => {
    const saves = requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST');
    if (saves.length <= previousCount) return null;
    return saves[saves.length - 1];
  });
  await waitForValue('the /api/profiles save response status', async () => entry.status !== undefined);
  await waitForExpression(
    cdp,
    "document.getElementById('dirtyFlag').classList.contains('hidden') && !!document.querySelector('#profileSaveError.hidden')",
    'a clean saved profile editor',
  );
  return entry;
}

function saveCount(requests: RecordedRequest[]): number {
  return requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST').length;
}

async function waitForProfileConflict(cdp: CdpClient): Promise<void> {
  await waitForExpression(cdp, "!!document.querySelector('#profileConflict')", 'the stale-write conflict notice');
  await waitForExpression(
    cdp,
    "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice?.statusId !== 'CHECKING' && !!document.querySelector('#profileConflict')",
    'the latest-values comparison in the conflict notice',
  );
}

async function setLegacyLanguageForTest(cdp: CdpClient, lang: 'en' | 'th'): Promise<void> {
  await evaluateInPage(cdp, `window.OrcaApp.setLegacyLanguage(${JSON.stringify(lang)})`);
  await waitForExpression(cdp, `window.OrcaApp.legacyLanguage() === ${JSON.stringify(lang)}`, `legacy language ${lang}`);
}

function profileRequests(requests: RecordedRequest[], method: string, suffix: string): RecordedRequest[] {
  return requests.filter((item) => item.method === method && item.url.endsWith(suffix));
}

async function clickDeleteConfirm(cdp: CdpClient): Promise<void> {
  await clickSelector(cdp, '#profileBar [data-profile="delete"]');
  await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the delete confirmation');
  await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
  await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed delete confirmation');
}

interface PausedFetch {
  requestId: string;
  url: string;
  method: string;
  postData?: string;
}

function createFetchInterceptor(cdp: CdpClient): {
  paused: PausedFetch[];
  enable: (pattern: string | string[]) => Promise<void>;
  continueAt: (index: number) => Promise<void>;
  fulfillAt: (index: number, body: any, status?: number) => Promise<void>;
  failAt: (index: number) => Promise<void>;
  autoContinueAfter: (passthroughAfterIndex: number | null) => void;
  disable: () => Promise<void>;
} {
  const paused: PausedFetch[] = [];
  let passthroughAfter: number | null = null;
  let active = false;
  cdp.on('Fetch.requestPaused', (params) => {
    if (!active) return;
    const index = paused.length;
    paused.push({
      requestId: String(params?.requestId ?? ''),
      url: String(params?.request?.url ?? ''),
      method: String(params?.request?.method ?? ''),
      postData: typeof params?.request?.postData === 'string' ? params.request.postData : undefined,
    });
    // Tests that hold one reply must let later requests (a comparison read, a
    // follow-up Save) reach the server normally.
    if (passthroughAfter !== null && index > passthroughAfter) {
      void cdp.send('Fetch.continueRequest', { requestId: paused[index].requestId }).catch(() => {});
    }
  });
  return {
    paused,
    async enable(pattern: string | string[]) {
      passthroughAfter = null;
      active = true;
      const patterns = Array.isArray(pattern) ? pattern : [pattern];
      await cdp.send('Fetch.enable', { patterns: patterns.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })) });
    },
    async continueAt(index: number) {
      assert.ok(paused[index], `paused request ${index} must exist`);
      try {
        await cdp.send('Fetch.continueRequest', { requestId: paused[index].requestId });
      } catch (error) {
        throw new Error(`continuing ${paused[index].method} ${paused[index].url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    autoContinueAfter(passthroughAfterIndex: number | null) {
      passthroughAfter = passthroughAfterIndex;
    },
    async fulfillAt(index: number, body: any, status = 200) {
      assert.ok(paused[index], `paused request ${index} must exist`);
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      await cdp.send('Fetch.fulfillRequest', {
        requestId: paused[index].requestId,
        responseCode: status,
        responseHeaders: [
          { name: 'content-type', value: 'application/json' },
          { name: 'cache-control', value: 'no-store' },
        ],
        body: Buffer.from(payload, 'utf8').toString('base64'),
      });
    },
    async failAt(index: number) {
      assert.ok(paused[index], `paused request ${index} must exist`);
      await cdp.send('Fetch.failRequest', { requestId: paused[index].requestId, errorReason: 'Aborted' });
    },
    async disable() {
      active = false;
      passthroughAfter = null;
      try { await cdp.send('Fetch.disable'); } catch { /* already disabled */ }
    },
  };
}

async function waitPausedG2(
  interceptor: ReturnType<typeof createFetchInterceptor>,
  start: number,
  match: (entry: PausedFetch) => boolean,
  label: string,
): Promise<number> {
  const found = await waitForValue(label, async () => {
    for (let index = start; index < interceptor.paused.length; index += 1) {
      if (match(interceptor.paused[index])) return { index };
    }
    return null;
  });
  return found.index;
}

async function pressEnter(cdp: CdpClient): Promise<void> {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
}

async function pressSpace(cdp: CdpClient, autoRepeat = false, release = true): Promise<void> {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: ' ', code: 'Space', text: ' ', unmodifiedText: ' ', autoRepeat,
    windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
  });
  if (release) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ' ', code: 'Space',
      windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
    });
  }
}

async function pressTab(cdp: CdpClient, shift = false): Promise<void> {
  const modifiers = shift ? 8 : 0;
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Tab', code: 'Tab', modifiers,
    windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Tab', code: 'Tab', modifiers,
    windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9,
  });
}

// Review finding 2: choosing the only saved candidate in an empty editor uses
// real keyboard input. Scripted select.value/change does not count.
async function chooseOnlyPickerCandidateByKeyboard(cdp: CdpClient): Promise<void> {
  const before = await evaluateInPage<any>(cdp, `(() => {
    const select = document.querySelector('#profileSelect');
    select.focus();
    return {
      focused: document.activeElement === select,
      value: select.value,
      selectedIndex: select.selectedIndex,
      options: Array.from(select.options).map(option => ({ value: option.value, text: option.textContent })),
    };
  })()`);
  assert.equal(before.focused, true, 'the picker accepts real focus');
  assert.equal(before.value, '', 'an empty editor shows no record selected (placeholder value)');
  assert.equal(before.selectedIndex, 0, 'the no-selection placeholder is the selected entry');
  assert.ok(before.options.length >= 2, 'the only saved candidate is listed after the placeholder');
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
}

async function httpJson(baseUrl: string, cookie: string, pathName: string, init: any = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${pathName}`, {
    ...init,
    headers: { cookie, 'content-type': 'application/json', ...(init.headers || {}) },
  });
  const text = await response.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

async function createSavedProfile(baseUrl: string, cookie: string, name: string): Promise<{ id: string; revision: string; name: string }> {
  const draft = await httpJson(baseUrl, cookie, '/api/profiles/new', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  assert.equal(draft.status, 200, 'the synthetic profile draft is accepted');
  const saved = await httpJson(baseUrl, cookie, '/api/profiles', {
    method: 'POST',
    body: JSON.stringify({ ...draft.body.profile, name, expectedRevision: 'create' }),
  });
  assert.equal(saved.status, 200, 'the synthetic profile is saved');
  return { id: saved.body.profile.id, revision: saved.body.revision, name: saved.body.profile.name };
}

async function saveExistingProfile(baseUrl: string, cookie: string, id: string, name: string): Promise<{ revision: string }> {
  const state = await httpJson(baseUrl, cookie, '/api/state');
  assert.equal(state.status, 200, 'state must be readable for the synthetic writer');
  const profile = (state.body.profiles as any[]).find((entry) => entry.id === id);
  assert.ok(profile, 'the synthetic writer must find the profile');
  const saved = await httpJson(baseUrl, cookie, '/api/profiles', {
    method: 'POST',
    body: JSON.stringify({ ...profile, name, expectedRevision: profile.revision }),
  });
  assert.equal(saved.status, 200, 'the synthetic concurrent write succeeds');
  return { revision: saved.body.revision };
}

// Item 283 G2 round 2: a second authenticated client that mutates one profile
// (not only its name) or moves the active selection, so the open editor's
// captured tokens become stale without touching its DOM.
async function patchExistingProfile(
  baseUrl: string,
  cookie: string,
  id: string,
  mutate: (profile: any) => void,
): Promise<{ revision: string }> {
  const state = await httpJson(baseUrl, cookie, '/api/state');
  assert.equal(state.status, 200, 'state must be readable for the synthetic patch');
  const profile = (state.body.profiles as any[]).find((entry) => entry.id === id);
  assert.ok(profile, 'the synthetic patch must find the profile');
  const next = JSON.parse(JSON.stringify(profile)) as any;
  mutate(next);
  const saved = await httpJson(baseUrl, cookie, '/api/profiles', {
    method: 'POST',
    body: JSON.stringify({ ...next, expectedRevision: profile.revision }),
  });
  assert.equal(saved.status, 200, 'the synthetic concurrent patch succeeds: ' + JSON.stringify(saved.body));
  return { revision: saved.body.revision };
}

async function activateExistingProfile(baseUrl: string, cookie: string, id: string): Promise<{ activeRevision: string }> {
  const state = await httpJson(baseUrl, cookie, '/api/state');
  assert.equal(state.status, 200, 'state must be readable for the synthetic activation');
  const profile = (state.body.profiles as any[]).find((entry) => entry.id === id);
  assert.ok(profile, 'the synthetic activation must find the profile');
  const activated = await httpJson(baseUrl, cookie, '/api/active', {
    method: 'POST',
    body: JSON.stringify({ id, expectedRevision: profile.revision, expectedActiveRevision: state.body.activeRevision }),
  });
  assert.equal(activated.status, 200, 'the synthetic activation succeeds');
  return { activeRevision: activated.body.activeRevision };
}

function savedFileFor(records: SavedProfileRecord[], id: string): SavedProfileRecord {
  const record = records.find((entry) => entry.id === id);
  assert.ok(record, `the profile ${id} must have a saved file`);
  return record;
}

interface SavedProfileRecord {
  file: string;
  id: string;
  name: string;
}

async function savedProfiles(dataDir: string): Promise<SavedProfileRecord[]> {
  const directory = path.join(dataDir, 'profiles');
  const names = await readdir(directory);
  const saved: SavedProfileRecord[] = [];
  for (const file of names.filter((entry) => entry.toLowerCase().endsWith('.json'))) {
    const raw = JSON.parse(await readFile(path.join(directory, file), 'utf8')) as { id?: unknown; name?: unknown };
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
    saved.push({ file, id: raw.id, name: raw.name });
  }
  return saved;
}

function savedById(records: SavedProfileRecord[], id: string): SavedProfileRecord[] {
  return records.filter((record) => record.id === id);
}

function postedProfileId(entry: RecordedRequest): string {
  assert.ok(entry.postData, 'a profile save POST must carry a JSON body');
  const body = JSON.parse(entry.postData) as { id?: unknown };
  assert.equal(typeof body.id, 'string', 'every profile save POST must carry the same profile id');
  return body.id as string;
}

async function openNewTab(browserCdp: CdpClient, port: number, url: string): Promise<{ cdp: CdpClient; targetId: string }> {
  const created = await browserCdp.send('Target.createTarget', { url }) as { targetId: string };
  assert.ok(created.targetId, 'Target.createTarget must return a target id');
  const target = await waitForValue('the new page target', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!response.ok) return null;
    const list = await response.json() as Array<{ id?: string; type: string; webSocketDebuggerUrl?: string }>;
    return list.find((item) => item.id === created.targetId && item.type === 'page' && item.webSocketDebuggerUrl) ?? null;
  });
  return { cdp: await connectCdp(target.webSocketDebuggerUrl!), targetId: created.targetId };
}

async function enablePage(cdp: CdpClient, baseUrl: string): Promise<void> {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
  await waitForExpression(
    cdp,
    "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
    'an authenticated OABC shell',
  );
}

// Item 283 G2 fix round 1: shared synthetic fixture for the new Chrome cases.
// No real Sunday path is read; the options fixtures stay inside DATA_DIR.
interface G2BrowserFixture {
  dataDir: string;
  profileDir: string;
  server: Server;
  store: Store;
  browser: ChromeSession;
  cdp: CdpClient;
  baseUrl: string;
  cookie: string;
  password: string;
  requests: RecordedRequest[];
  cliCalls: string[];
  readRecorder: FsReadRecorder;
  profiles: Array<{ id: string; revision: string; name: string }>;
}

interface G2BrowserFixtureOptions {
  /**
   * `false` leaves the store without an owner password and navigates to the
   * first-run setup form instead of an authenticated shell.
   */
  setup?: boolean;
}

async function startG2BrowserFixture(
  prefix: string,
  names: string[],
  options: G2BrowserFixtureOptions = {},
): Promise<G2BrowserFixture> {
  const dataDir = await createSuiteTempDir(`${prefix}-data-`);
  const profileDir = await createSuiteTempDir(`${prefix}-chrome-`);
  const store = new Store(dataDir);
  await store.init();
  const fixtureDir = path.join(dataDir, 'sunday-fixtures');
  await mkdir(path.join(fixtureDir, 'readings'), { recursive: true });
  const optionsPath = path.join(fixtureDir, 'departments.json');
  const thresholdsPath = path.join(fixtureDir, 'thresholds.json');
  const latestReadingPath = path.join(fixtureDir, 'readings', 'latest.json');
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: {
        label: 'Claude',
        agentIds: ['claude'],
        models: [{ id: 'opus', efforts: ['high', 'medium'] }],
      },
    },
    departments: {
      development: {
        label: 'Development',
        bot: 'Tuesday',
        selected: { agent: 'claude', model: 'opus', effort: 'high' },
      },
    },
  }, null, 2));
  await writeFile(thresholdsPath, JSON.stringify({
    version: 2,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 15,
    antigravityPools: { flash: 'Gemini Models', argon: 'Claude and GPT models' },
    zeroPercentWithoutResetIsUnknown: true,
  }, null, 2));
  await writeFile(latestReadingPath, JSON.stringify({
    schema: 'quota-check/1',
    runAtUtc: new Date().toISOString(),
    providers: [{
      key: 'claude',
      windows: {
        fiveHour: { usedPercent: 10, windowMinutes: 300, resetsAt: Date.now() + 60 * 60_000 },
        weekly: { usedPercent: 20, windowMinutes: 10_080, resetsAt: Date.now() + 24 * 60 * 60_000 },
        monthly: null,
      },
    }],
  }, null, 2));
  await store.saveSettings({ optionsPath, sundayThresholdsPath: thresholdsPath, sundayLatestReadingPath: latestReadingPath });
  const cliCalls: string[] = [];
  const cliRunner = createFixtureCliRunner(cliCalls);
  const readRecorder = recordRealSundayReads();
  const started = await startServerV2(store, {
    port: 0,
    publicDir: path.join(projectRoot, 'public'),
    cliRunner,
  });
  activeServer = started.server;
  const baseUrl = `http://${started.host}:${started.port}`;
  const password = `G2-Fix1-Pass-${Math.random().toString(36).slice(2, 8)}`;
  const setupEnabled = options.setup !== false;
  let cookie = '';
  const profiles: Array<{ id: string; revision: string; name: string }> = [];
  let browser: ChromeSession | undefined;
  try {
    if (setupEnabled) {
      const setup = await fetch(`${baseUrl}/api/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      assert.equal(setup.status, 200, 'the synthetic owner password is accepted');
      const setCookie = typeof setup.headers.getSetCookie === 'function'
        ? setup.headers.getSetCookie()[0]
        : setup.headers.get('set-cookie') || '';
      cookie = setCookie.split(';', 1)[0];
      assert.match(cookie, /^orca_session=/);
      for (const name of names) profiles.push(await createSavedProfile(baseUrl, cookie, name));
    }
    browser = await launchHeadlessChrome(profileDir);
    if (cookie) {
      const separator = cookie.indexOf('=');
      assert.ok(separator > 0);
      await browser.cdp.send('Network.setCookie', {
        name: cookie.slice(0, separator),
        value: cookie.slice(separator + 1),
        url: baseUrl,
        path: '/',
        sameSite: 'Lax',
      });
    }
    const requests = recordNetwork(browser.cdp);
    if (setupEnabled) {
      await enablePage(browser.cdp, baseUrl);
    } else {
      await browser.cdp.send('Page.enable');
      await browser.cdp.send('Runtime.enable');
      await browser.cdp.send('Network.enable');
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      await browser.cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
      await waitForExpression(
        browser.cdp,
        "document.readyState === 'complete' && !document.getElementById('confirmRow').classList.contains('hidden')",
        'the first-run setup form',
      );
    }
    readRecorder.assertNone();
    return {
      dataDir, profileDir, server: started.server, store, browser, cdp: browser.cdp,
      baseUrl, cookie, password, requests, cliCalls, readRecorder, profiles,
    };
  } catch (error) {
    // A startup failure after listen must still stop any browser and close the
    // fixture server on every outcome; the next fixture cannot inherit it.
    readRecorder.restore();
    if (browser) {
      try { browser.cdp.close(); } catch { /* already closed */ }
      try { browser.browserCdp.close(); } catch { /* already closed */ }
      await browser.close().catch(() => ({ stopped: false, exited: false }));
    }
    const closeFailures = await closeFixtureServer(started.server);
    if (activeServer === started.server) activeServer = undefined;
    await cleanupSuiteTempDir(profileDir);
    await cleanupSuiteTempDir(dataDir);
    if (closeFailures.length > 0) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; ${closeFailures.join('; ')}`);
    }
    throw error;
  }
}

async function stopG2BrowserFixture(fx: G2BrowserFixture | undefined): Promise<void> {
  if (!fx) return;
  const failures: string[] = [];
  try {
    fx.readRecorder.assertNone();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  fx.browser.cdp.close();
  fx.browser.browserCdp.close();
  const stop = await fx.browser.close().catch(() => ({ stopped: false, exited: false }));
  if (testChildExitedBeforeStop(fx.browser.child)) {
    failures.push('headless Chrome exited unexpectedly before teardown');
  }
  if (!stop.stopped) failures.push('headless Chrome did not exit');
  if (fx.server.listening) failures.push(...await closeFixtureServer(fx.server));
  activeServer = undefined;
  // Try each removal once, even when exit is still pending; failures only warn.
  await cleanupSuiteTempDir(fx.profileDir);
  await cleanupSuiteTempDir(fx.dataDir);
  if (failures.length > 0) throw new Error(failures.join('; '));
}

after(async () => {
  for (const client of [...activeCdpClients]) client.close();
  const failures: string[] = [];
  if (activeChromeChild) {
    const child = activeChromeChild;
    const stop = await stopTestChild(child).catch(() => ({ stopped: false, exited: false }));
    if (testChildExitedBeforeStop(child)) failures.push('headless Chrome exited unexpectedly before teardown');
    if (!stop.stopped) failures.push('headless Chrome did not stop after the timeout hook');
  }
  // Close the server on every outcome: an unconfirmed Chrome stop must not leave
  // a listening server that keeps this test-file process alive.
  failures.push(...await closeFixtureServer(activeServer));
  activeServer = undefined;
  activeChromeChild = undefined;
  await cleanupSuiteTempDirs();
  if (failures.length > 0) throw new Error(failures.join('; '));
});

test('a G2 fixture startup failure after listen closes the fixture server', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('injected startup fetch failure'); }) as typeof fetch;
  try {
    await assert.rejects(
      () => startG2BrowserFixture('oabc-startup-failure', ['Startup profile']),
      /injected startup fetch failure/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(activeServer, undefined, 'the failed fixture must not leave its server active');
});

test('real Chrome G2 adapter auth sessions: stale 401s settle locally, current 401 cancels a held resume, and a second loss cannot be undone', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-auth', ['Auth profile']);
    const { cdp, baseUrl, cookie } = fx;
    let interceptor = createFetchInterceptor(cdp);
    const state = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(state.status, 200);
    await interceptor.enable('*/api/state*');

    async function startHeldApiCall(label: string, index: number): Promise<void> {
      await evaluateInPage(cdp, `(() => {
        window.${label} = window.OrcaApp.api('/api/state').then(
          () => { window.${label}Result = 'resolved'; },
          error => { window.${label}Result = error && error.status === 401 ? '401' : 'other'; }
        );
        return true;
      })()`);
      await waitForValue(`held ${label} request`, async () => interceptor.paused[index] || null);
    }
    async function signOutAndHoldResume(index: number): Promise<void> {
      await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic auth loss')");
      const authState = await evaluateInPage<any>(cdp, "({ hidden: document.getElementById('shell').classList.contains('hidden'), authenticated: window.OrcaApp.authenticated, session: typeof window.OrcaApp.getAuthSessionNumber === 'function' ? window.OrcaApp.getAuthSessionNumber() : null })");
      assert.equal(authState.hidden, true, JSON.stringify(authState));
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx!.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForValue('held sign-in resume', async () => interceptor.paused[index] || null);
      assert.match(interceptor.paused[index].url, /\/api\/state(?:\?|$)/, interceptor.paused[index].url);
    }

    // An old request's 401 after a completed sign-in reaches its caller without
    // signing out the replacement session.
    await startHeldApiCall('__g2OldAfter', 0);
    await signOutAndHoldResume(1);
    await interceptor.fulfillAt(1, state.body);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the completed replacement session');
    await interceptor.fulfillAt(0, { error: 'expired old session' }, 401);
    await waitForExpression(cdp, "window.__g2OldAfterResult === '401'", 'old request caller receives its 401');
    assert.equal(await evaluateInPage(cdp, "document.getElementById('shell').classList.contains('hidden')"), false,
      'an old-session 401 released after sign-in leaves the shell visible');

    // An old 401 during the next held resume must leave that resume ticket live.
    await startHeldApiCall('__g2OldDuring', 2);
    await signOutAndHoldResume(3);
    await interceptor.fulfillAt(2, { error: 'expired old session' }, 401);
    await waitForExpression(cdp, "window.__g2OldDuringResult === '401'", 'old request during resume reaches its caller');
    assert.equal(await evaluateInPage(cdp, "window.OrcaApp.editor.reload.pending.purpose"), 'resume',
      'an old-session 401 does not cancel a held resume');
    await interceptor.fulfillAt(3, state.body);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the matching resume after old 401');

    // A current-session 401 is a second auth loss and cancels the held resume.
    await signOutAndHoldResume(4);
    await startHeldApiCall('__g2CurrentDuring', 5);
    await interceptor.fulfillAt(5, { error: 'expired current session' }, 401);
    await waitForExpression(cdp, "window.__g2CurrentDuringResult === '401'", 'current request caller receives its 401');
    assert.equal(await evaluateInPage(cdp, "window.OrcaApp.editor.reload.pending === null"), true,
      'a current-session 401 cancels the held resume ticket');
    await interceptor.fulfillAt(4, state.body);
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 100))');
    assert.equal(await evaluateInPage(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'a late valid resume cannot restore the shell after current-session auth loss');

    // Direct repeated auth loss while a resume is held follows the same cancel path.
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('new synthetic auth loss')");
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('second held resume', async () => interceptor.paused[6] || null);
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('second loss during resume')");
    await interceptor.fulfillAt(6, state.body);
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 100))');
    assert.equal(await evaluateInPage(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'a second direct auth loss cancels the held resume');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 adapter honors confirm Cancel, preserves department focus, and gates department-rule dialogs', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-ui', ['Picker candidate']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    const requests = recordNetwork(cdp);
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[0].id)}`, 'the saved candidate opened');
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'Delete confirmation');
    const deletesBeforeCancel = requests.filter((entry) => entry.method === 'DELETE' && entry.url.includes('/api/profiles/')).length;
    await clickSelector(cdp, '#modalRoot .modal-actions button.ghost');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'Delete canceled from its footer');
    assert.equal(requests.filter((entry) => entry.method === 'DELETE' && entry.url.includes('/api/profiles/')).length, deletesBeforeCancel,
      'the footer Cancel sends no delete');

    // Language redraw has no stable id on a department stepper action; its logical
    // owner is the department card plus action and delta.
    await renameProfile(cdp, 'dirty for department dialog');
    const stepper = await evaluateInPage<string>(cdp, `(() => {
      const button = document.querySelector('[data-dept-card] [data-dept-toggle]');
      if (!button) return '';
      const card = button.closest('[data-dept-card]');
      return '[data-dept-card="' + card.getAttribute('data-dept-card') + '"] [data-dept-toggle]';
    })()`);
    assert.ok(stepper, 'a department card action is rendered');
    await evaluateInPage(cdp, `document.querySelector(${JSON.stringify(stepper)}).focus()`);
    await evaluateInPage(cdp, "window.OrcaApp.setLegacyLanguage('th')");
    assert.equal(await evaluateInPage(cdp, `document.activeElement.matches(${JSON.stringify(stepper)})`), true,
      'department-card action keeps focus through language redraw');

    await evaluateInPage(cdp, "window.OrcaApp.setLegacyLanguage('en')");
    await evaluateInPage(cdp, "document.querySelector('[data-dept-card] details.advanced summary').click()");
    const addRule = await evaluateInPage<string>(cdp, `(() => {
      const button = document.querySelector('[data-dept-card] [data-add-dept-rule]');
      if (!button) return '';
      const card = button.closest('[data-dept-card]');
      return '[data-dept-card="' + card.getAttribute('data-dept-card') + '"] [data-add-dept-rule]';
    })()`);
    assert.ok(addRule, 'department-rule action is available');
    await clickSelector(cdp, addRule);
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'department-rule dialog (T2)');
    const postCount = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles')).length;
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=save]').click()");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles')).length, postCount,
      'a profile action is refused while the department-rule dialog owns the form');
    await clickSelector(cdp, '#modalRoot .modal-actions button:first-child');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'department-rule dialog canceled');

    // Row 46 uses the same App.confirm footer path as ordinary confirmations;
    // its visible Cancel must close and retain the comparison draft.
    await saveExistingProfile(baseUrl, cookie, profiles[0].id, 'server-side comparison');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'row 46 Load latest confirmation');
    await clickSelector(cdp, '#modalRoot .modal-actions button:first-child');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'row 46 footer Cancel closes the confirmation');
    assert.equal(await evaluateInPage(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name"), 'dirty for department dialog',
      'row 46 Cancel retains the editor draft');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 adapter turns old-session Save, Activate, and Delete 401s into owned rejections', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-write401', ['Save rejection', 'Activate rejection', 'Delete rejection']);
    const { cdp, password, profiles, baseUrl, cookie } = fx;
    let interceptor = createFetchInterceptor(cdp);
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[0].id)}`, 'the test profile opened');
    await interceptor.enable('*/api/profiles*');

    async function rejectOldWrite(requestIndex: number, label: string): Promise<void> {
      await waitForValue(`held ${label} request`, async () => interceptor.paused[requestIndex] || null);
      assert.match(interceptor.paused[requestIndex].url, /\/api\/(?:profiles|active)/);
      const pendingBefore = await evaluateInPage<any>(cdp, 'window.OrcaApp.editor.pendingWrite');
      assert.ok(pendingBefore, `${label} owns its write ticket before sign-out`);
      const ownedState = await evaluateInPage<any>(cdp, `(() => {
        const view = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
        return { draft: view.draft.name, base: view.base.revision, selection: view.selection.revision, notice: view.notice.kind };
      })()`);
      await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic session loss')");
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", `${label} replacement sign-in`);
      await interceptor.fulfillAt(requestIndex, { error: 'old session rejected' }, 401);
      await waitForExpression(cdp, "(window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage && window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage.id === 'REJECTED') || document.getElementById('shell').classList.contains('hidden')", `${label} old-session rejection or sign-out`);
      assert.equal(await evaluateInPage(cdp, "document.getElementById('shell').classList.contains('hidden')"), false,
        `${label} old-session 401 does not sign out the replacement session`);
      assert.equal(await evaluateInPage(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage && window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage.id"), 'REJECTED',
        `${label} old-session 401 shows the required rejection result`);
      assert.equal(await evaluateInPage(cdp, 'window.OrcaApp.editor.pendingWrite === null'), true,
        `${label} old-session 401 settles its own ticket`);
      const ownedAfter = await evaluateInPage<any>(cdp, `(() => {
        const view = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
        return { draft: view.draft.name, base: view.base.revision, selection: view.selection.revision, notice: view.notice.kind };
      })()`);
      assert.deepEqual(ownedAfter, ownedState, `${label} rejection preserves its draft, proof pairs, and notice`);
    }

    await renameProfile(cdp, 'saved draft for old 401');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await rejectOldWrite(0, 'Save');
    await interceptor.disable();
    assert.equal(await evaluateInPage(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name"), 'saved draft for old 401',
      "Save rejection retains the user's draft");

    // Clear the rejection notice by opening the same retained record, then use
    // its saved selection proof for a separate held Activate.
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[1].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[1].id)}`, 'the clean Activate profile opened');
    await evaluateInPage(cdp, 'window.__g2SelectionRefresh = window.OrcaApp.load()');
    await evaluateInPage(cdp, 'window.__g2SelectionRefresh');
    const activateView = await evaluateInPage<any>(cdp, `(() => { const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor); return { known: v.selection.known, canActivate: v.status.canActivate, baseState: v.baseState, modal: window.OrcaApp.formModalOpen() }; })()`);
    assert.equal(activateView.known, true, 'the Activate case has a displayed selection proof');
    assert.equal(activateView.canActivate, true, JSON.stringify(activateView));
    assert.equal(await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=activate]').disabled"), false,
      'Activate control is enabled');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/active');
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=activate]').click()");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(interceptor.paused[0], JSON.stringify({ paused: interceptor.paused, api: fx.requests.filter((entry) => entry.url.includes('/api/active')) }));
    await rejectOldWrite(0, 'Activate');
    await interceptor.disable();

    // Delete is guarded by its own visible confirmation and still settles as a
    // definite rejection when its captured session has been replaced.
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[2].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[2].id)}`, 'the clean Delete profile opened');
    await evaluateInPage(cdp, 'window.__g2SelectionRefresh = window.OrcaApp.load()');
    await evaluateInPage(cdp, 'window.__g2SelectionRefresh');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/profiles*');
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await clickSelector(cdp, '#modalRoot .modal-actions button.danger');
    await rejectOldWrite(0, 'Delete');
    assert.equal((await httpJson(baseUrl, cookie, '/api/state')).status, 200,
      'the synthetic 401 did not remove or mutate the saved profile');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 adapter ignores Space autorepeat after a held Save settles', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-space', ['Space profile']);
    const { cdp, profiles } = fx;
    const interceptor = createFetchInterceptor(cdp);
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[0].id)}`, 'the test profile opened');
    await renameProfile(cdp, 'one Space press');
    await interceptor.enable('*/api/profiles');
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=save]').focus()");
    // A real Space press activates a button on keyup, so both halves are sent.
    await pressSpace(cdp, false, true);
    await waitForValue('held Space Save request', async () => interceptor.paused[0] || null);
    await interceptor.continueAt(0);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'", 'the held Save settled and redrew');
    // The redrawn button is focused again, then the still-held key repeats.
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=save]').focus()");
    // A real held key repeats as keydown events that still carry the character;
    // releasing it is the activation half for Space.
    await pressSpace(cdp, true, true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(interceptor.paused.length, 1, 'Space autoRepeat after settlement issues no second held write');
    const saves = fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'));
    assert.equal(saves.length, 1, 'one held Space press produces one profile write');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 adapter ignores Enter autorepeat after a held Save settles', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-repeat', ['Repeat profile']);
    const { cdp, profiles } = fx;
    const interceptor = createFetchInterceptor(cdp);
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profiles[0].id)}`, 'the test profile opened');
    await renameProfile(cdp, 'one Enter press');
    await interceptor.enable('*/api/profiles');
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=save]').focus()");
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await waitForValue('held Enter Save request', async () => interceptor.paused[0] || null);
    await interceptor.continueAt(0);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'", 'the held Save settled and redrew');
    await evaluateInPage(cdp, "document.querySelector('#profileBar [data-profile=save]').focus()");
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', autoRepeat: true, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(interceptor.paused.length, 1, 'autoRepeat after settlement issues no second held write');
    const saves = fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'));
    assert.equal(saves.length, 1, 'one held Enter produces one profile write');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, item 2 (review finding 5): an empty
// editor with a valid saved candidate must offer it in an enabled picker, after
// New is canceled and after an auth resume that intentionally stays E.
test('real Chrome G2 adapter offers a cached saved candidate from E after New is canceled and after an auth resume', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-empty', ['Empty picker profile']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    const saved = profiles[0];
    await openLegacyProfileTab(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(saved.id)}`,
      'the only saved profile opened by Initial',
    );

    // Stage a New draft and return to the saved profile, so the staged record is
    // retained off screen when the saved target is deleted.
    await clickSelector(cdp, '#profileBar [data-profile="new"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input')", 'the New prompt');
    await replaceText(cdp, '#modalRoot .modal input', 'Retained staged draft');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.primary');
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'N'`,
      'the staged draft opened',
    );
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(saved.id)})`);
    await waitForExpression(
      cdp,
      `window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(saved.id)}`,
      'the saved profile reopened with the staged draft retained',
    );

    // The removal fallback asks for a fresh template when no saved target is
    // left. A failed template leaves E with only the retained staged record, so
    // the picker must keep the retained record reachable without opening it.
    async function deleteWithFailedFallback(label: string): Promise<void> {
      const fallbackInterceptor = createFetchInterceptor(cdp);
      await fallbackInterceptor.enable('*/api/profiles/new');
      await clickDeleteConfirm(cdp);
      await waitForValue(`${label} removal-fallback template`, async () => fallbackInterceptor.paused[0] || null);
      await fallbackInterceptor.fulfillAt(0, { error: 'synthetic template failure' }, 400);
      await waitForExpression(
        cdp,
        `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'E'`,
        `${label}: E with only a retained record`,
      );
      await fallbackInterceptor.disable();
    }
    await deleteWithFailedFallback('first');
    const emptyView = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return { records: v.records.length, current: v.key, picker: v.picker.map(p => ({ id: p.id, staged: !!p.staged })) };
    })()`);
    assert.equal(emptyView.records, 1, JSON.stringify(emptyView));
    assert.equal(emptyView.current, null, JSON.stringify(emptyView));

    // A valid saved list settled while the New prompt is open is auxiliary-only:
    // E and the picker list stay, no record opens and no template is requested.
    const candidateA = await createSavedProfile(baseUrl, cookie, 'First cached candidate');
    await clickSelector(cdp, '#profileBar [data-profile="new"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input')", 'the E New prompt');
    await evaluateInPage(cdp, '(() => { window.__g2EmptyReload = window.OrcaApp.load(); return true; })()');
    await evaluateInPage(cdp, 'window.__g2EmptyReload');
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'E'`,
      'E stays after the auxiliary Settings reload',
    );
    await waitForExpression(
      cdp,
      `Array.from(document.querySelectorAll('#profileSelect option')).some(option => option.value === ${JSON.stringify(candidateA.id)})`,
      'the cached saved candidate appears in the picker',
    );
    const templatesBefore = fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length;
    await clickSelector(cdp, '#modalRoot .modal-actions button:first-child');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the New prompt canceled from its footer');
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#profileSelect').disabled"),
      false,
      'E with a valid cached candidate offers an enabled picker',
    );
    assert.equal(
      fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length,
      templatesBefore,
      'the auxiliary reload starts no template request',
    );
    // A real keyboard choice on the shipped select opens the saved profile.
    await chooseOnlyPickerCandidateByKeyboard(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(candidateA.id)}`,
      'the cached candidate opens from the E picker after New was canceled',
    );

    // Back to E the same way, then an auth resume that intentionally stays E.
    await deleteWithFailedFallback('second');
    const candidateB = await createSavedProfile(baseUrl, cookie, 'Resume cached candidate');
    const templatesBeforeResume = fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length;
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic session loss')");
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the resumed shell');
    assert.equal(
      await evaluateInPage<string>(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState`),
      'E',
      'an auth resume with only a retained record stays E',
    );
    assert.equal(
      fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length,
      templatesBeforeResume,
      'the E resume starts no template request',
    );
    await waitForExpression(
      cdp,
      `Array.from(document.querySelectorAll('#profileSelect option')).some(option => option.value === ${JSON.stringify(candidateB.id)})`,
      'the resume refreshes the E picker cache',
    );
    await chooseOnlyPickerCandidateByKeyboard(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(candidateB.id)}`,
      'the resume-refreshed candidate opens from the E picker',
    );
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, item 4: the remaining T9 adapter cases.
// Rotated picker generation (a late Settings reply cannot undo an acknowledged
// write), a failed resume read, and an auth resume whose saved target vanished
// from the validated list (no Gone, draft and selection retained).
test('real Chrome G2 adapter T9: late picker cache, failed resume, and a missing resume target', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-t9', ['T9 profile']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    const target = profiles[0];
    await openLegacyProfileTab(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(target.id)}`,
      'the T9 profile opened clean',
    );

    // Rotated picker generation: hold a Settings reload, acknowledge a Save, and
    // release the older list. The saved revision and label must stay.
    const beforeGeneration = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(beforeGeneration.status, 200);
    const generationInterceptor = createFetchInterceptor(cdp);
    await generationInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, '(() => { window.__g2GenerationReload = window.OrcaApp.load(); return true; })()');
    await waitForValue('the held Settings reload', async () => generationInterceptor.paused[0] || null);
    await renameProfile(cdp, 'generation rename');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the Save that rotates the picker cache', async () => {
      const saves = fx!.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'));
      const save = saves[saves.length - 1];
      return save && save.status !== undefined ? save : null;
    });
    await waitForExpression(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`, 'the rename saved');
    const pickerAfterSave = await evaluateInPage<any>(cdp, `(() => {
      const entry = window.OrcaProfileEditorState.view(window.OrcaApp.editor).picker
        .filter(item => item.id === ${JSON.stringify(target.id)})[0];
      return entry ? { revision: entry.revision, label: entry.label } : null;
    })()`);
    assert.ok(pickerAfterSave && pickerAfterSave.revision, 'the acknowledged Save publishes its revision');
    assert.equal(pickerAfterSave.label, 'generation rename');
    await generationInterceptor.fulfillAt(0, beforeGeneration.body);
    await evaluateInPage(cdp, 'window.__g2GenerationReload');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    const pickerAfterLateReply = await evaluateInPage<any>(cdp, `(() => {
      const entry = window.OrcaProfileEditorState.view(window.OrcaApp.editor).picker
        .filter(item => item.id === ${JSON.stringify(target.id)})[0];
      return entry ? { revision: entry.revision, label: entry.label } : null;
    })()`);
    assert.equal(pickerAfterLateReply.revision, pickerAfterSave.revision,
      'a late Settings reply cannot republish the older picker revision');
    assert.equal(pickerAfterLateReply.label, 'generation rename',
      'a late Settings reply cannot republish the older name');
    await generationInterceptor.disable();

    // A failed resume read keeps every record and uses the sign-in error path.
    await renameProfile(cdp, 'draft kept on resume failure');
    const beforeFailedResume = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return { baseState: v.baseState, draft: v.draft.name, base: v.base.revision, selection: v.selection.revision };
    })()`);
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic session loss')");
    const failureInterceptor = createFetchInterceptor(cdp);
    await failureInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the held resume read', async () => failureInterceptor.paused[0] || null);
    await failureInterceptor.fulfillAt(0, { error: 'synthetic resume failure' }, 500);
    await waitForExpression(
      cdp,
      "!document.getElementById('authNotice').classList.contains('hidden')"
        + " && document.getElementById('authNotice').textContent.length > 0",
      'the SIGN_IN notice for the failed resume',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.getElementById('passwordError').classList.contains('hidden')"),
      true,
      'a failed resume read is never reported as a wrong password',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"),
      true,
      'a failed resume leaves the shell hidden',
    );
    const afterFailedResume = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return { baseState: v.baseState, draft: v.draft.name, base: v.base.revision, selection: v.selection.revision };
    })()`);
    assert.deepEqual(afterFailedResume, beforeFailedResume, 'a failed resume keeps the draft, base and selection');
    await failureInterceptor.disable();

    // A successful sign-in restores the shell and keeps the same dirty draft.
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the shell after retrying sign-in');
    assert.equal(await evaluateInPage<string>(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState`), 'D',
      'the dirty draft survived the failed and retried resume');

    // A resume whose saved target no longer exists must not claim Gone: guard
    // 11.4 keeps the draft, pairs and selection and refreshes cache only.
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic loss before the target vanished')");
    const deleteState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(deleteState.status, 200);
    const doomed = (deleteState.body.profiles as any[]).find((entry) => entry.id === target.id);
    assert.ok(doomed, 'the resume target must exist before the external Delete');
    const removed = await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(target.id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedRevision: doomed.revision, expectedActiveRevision: deleteState.body.activeRevision }),
    });
    assert.equal(removed.status, 200, 'the external Delete succeeds');
    const beforeMissingResume = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return { draft: v.draft.name, base: v.base.revision, selection: v.selection.revision };
    })()`);
    const templatesBeforeMissing = fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length;
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the shell after the missing-target resume');
    const missingView = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return {
        baseState: v.baseState,
        notice: v.notice.kind,
        draft: v.draft.name,
        base: v.base.revision,
        selection: v.selection.revision,
        records: v.records.length
      };
    })()`);
    assert.notEqual(missingView.notice, 'G', 'a resume never claims Gone for a target missing from the list');
    assert.equal(missingView.baseState, 'D', JSON.stringify(missingView));
    assert.equal(missingView.draft, beforeMissingResume.draft, 'the resume keeps the dirty draft');
    assert.equal(missingView.base, beforeMissingResume.base, 'the resume keeps the base pair');
    assert.equal(missingView.selection, beforeMissingResume.selection, 'the resume keeps the displayed selection');
    assert.equal(missingView.records, 1, 'the retained record survives the missing target');
    assert.equal(
      fx.requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles/new')).length,
      templatesBeforeMissing,
      'a resume with a record starts no template request',
    );
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, item 4: the setup and pairing entries
// are the other two auth-resume callers. Both advance the page session number
// before the resume read, and a pairing resume keeps an in-memory draft.
test('real Chrome G2 adapter: setup and pairing entries start the auth resume with a new session number', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-setup', [], { setup: false });
    const { cdp, baseUrl } = fx;
    assert.equal(await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()'), 0,
      'a fresh page starts with session number 0');
    const setupInterceptor = createFetchInterceptor(cdp);
    await setupInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordConfirm').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the setup auth resume read', async () => setupInterceptor.paused[0] || null);
    assert.equal(await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()'), 1,
      'a successful setup advances the session number before the resume read');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.editor.reload.pending && window.OrcaApp.editor.reload.pending.purpose'), 'resume',
      'the setup entry opens its ticket as an auth resume');
    await setupInterceptor.continueAt(0);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the shell after setup');
    await setupInterceptor.disable();
    await openLegacyProfileTab(cdp);

    // The browser now owns a session; use it for the synthetic writer and the
    // pairing code, then prove the pairing entry keeps an in-memory draft.
    const browserCookies = await cdp.send('Network.getCookies', { urls: [baseUrl] }) as {
      cookies: Array<{ name: string; value: string }>;
    };
    const session = browserCookies.cookies.find((entry) => entry.name === 'orca_session');
    assert.ok(session, 'the browser holds the owner session cookie after setup');
    const ownerCookie = `orca_session=${session.value}`;
    const pairedProfile = await createSavedProfile(baseUrl, ownerCookie, 'Pairing draft profile');
    await evaluateInPage(cdp, '(() => { window.__g2PairReload = window.OrcaApp.load(); return true; })()');
    await evaluateInPage(cdp, 'window.__g2PairReload');
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(pairedProfile.id)})`);
    await waitForExpression(
      cdp,
      `window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(pairedProfile.id)}`,
      'the paired profile opened',
    );
    await renameProfile(cdp, 'pairing keeps this draft');
    const pairing = await httpJson(baseUrl, ownerCookie, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(pairing.status, 200, 'the owner creates a pairing code');
    assert.equal(typeof pairing.body.code, 'string', 'the pairing code is present');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic loss before pairing')");
    await clickSelector(cdp, '#tabPair');
    await waitForExpression(cdp, "!document.getElementById('pairForm').classList.contains('hidden')", 'the pairing form');
    const pairInterceptor = createFetchInterceptor(cdp);
    await pairInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, `(() => {
      document.getElementById('pairCode').value = ${JSON.stringify(pairing.body.code)};
      document.getElementById('pairDeviceName').value = 'Synthetic paired profile';
      document.getElementById('pairForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the pairing auth resume read', async () => pairInterceptor.paused[0] || null);
    assert.equal(await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()'), 2,
      'a successful pairing advances the session number before the resume read');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.editor.reload.pending && window.OrcaApp.editor.reload.pending.purpose'), 'resume',
      'the pairing entry opens its ticket as an auth resume');
    await pairInterceptor.continueAt(0);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the shell after pairing');
    assert.equal(
      await evaluateInPage<string>(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name`),
      'pairing keeps this draft',
      'the pairing resume keeps the in-memory draft',
    );
    await pairInterceptor.disable();

    // Guard 11.6 Friday point b: a resume read that fails after a successful
    // pairing is never reported as a wrong pairing code.
    const pairingAgain = await httpJson(baseUrl, ownerCookie, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(pairingAgain.status, 200);
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('synthetic loss before the failed pairing resume')");
    await clickSelector(cdp, '#tabPair');
    await waitForExpression(cdp, "!document.getElementById('pairForm').classList.contains('hidden')", 'the pairing form again');
    const failedPairInterceptor = createFetchInterceptor(cdp);
    await failedPairInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, `(() => {
      document.getElementById('pairCode').value = ${JSON.stringify(pairingAgain.body.code)};
      document.getElementById('pairDeviceName').value = 'Synthetic failed resume';
      document.getElementById('pairForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the failed pairing resume read', async () => failedPairInterceptor.paused[0] || null);
    await failedPairInterceptor.fulfillAt(0, { error: 'synthetic session expired' }, 401);
    await waitForExpression(
      cdp,
      "!document.getElementById('authNotice').classList.contains('hidden')"
        + " && document.getElementById('authNotice').textContent.length > 0",
      'the SIGN_IN notice after the failed pairing resume',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('pairError').classList.contains('hidden')"), true,
      'a failed pairing resume is never reported as a wrong pairing code');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'the failed pairing resume keeps the shell hidden');
    await failedPairInterceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2 fix round 4 M1: while a resume is held the old sign-in form is
// still visible, but the page is not signed out. A current sign-out signal must
// run the whole sign-in setup: normal mode, never setup mode, and a fresh
// notice in the console's language.
const SIGNED_OUT_NOTICE = {
  en: 'This device was revoked or the session expired. Pair again from the owner PC, or sign in with your password.',
  th: 'สิทธิ์ของอุปกรณ์นี้ถูกเพิกถอนแล้ว หรือเซสชันหมดอายุ กรุณาจับคู่ใหม่จากเครื่องคอมหลัก หรือเข้าสู่ระบบด้วยรหัสผ่าน',
};
const OABC_SIGNED_OUT_NOTICE = {
  en: 'Your session or device access was revoked. Sign in again to continue.',
  th: 'เซสชันหรือสิทธิ์อุปกรณ์นี้ถูกเพิกถอน กรุณาเข้าสู่ระบบอีกครั้ง',
};
const AUTH_REQUIRED_BODY = { error: 'กรุณาเข้าสู่ระบบ', code: 'AUTH_REQUIRED' };

test('real Chrome G2 adapter M1: a sign-out while a resume is held sets up the normal sign-in form', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-held-resume', [], { setup: false });
    const { cdp, baseUrl, requests } = fx;
    const interceptor = createFetchInterceptor(cdp);
    let consumed = 0;
    async function intercept(patterns: string[]): Promise<void> {
      consumed = interceptor.paused.length;
      await interceptor.enable(patterns);
    }
    async function nextPaused(pattern: RegExp, label: string): Promise<number> {
      const found = await waitForValue(label, async () => {
        const index = interceptor.paused.findIndex((entry, i) => i >= consumed && pattern.test(entry.url));
        return index >= 0 ? { index } : null;
      });
      return found.index;
    }
    async function submitPassword(): Promise<void> {
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx!.password)};
        // The first-password form also needs the confirmation field.
        document.getElementById('passwordConfirm').value = ${JSON.stringify(fx!.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
    }
    async function holdPasswordResume(): Promise<number> {
      await submitPassword();
      const index = await nextPaused(/\/api\/state/, 'the held resume read');
      assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.getAuthPagePhase()'), 'resume');
      consumed = index + 1;
      return index;
    }
    async function formState(): Promise<Record<string, unknown>> {
      return evaluateInPage<Record<string, unknown>>(cdp, `(() => {
        const hidden = id => document.getElementById(id).classList.contains('hidden');
        return {
          phase: window.OrcaApp.getAuthPagePhase(),
          setupMode: window.OrcaApp.setupMode,
          shellHidden: hidden('shell'),
          authHidden: hidden('auth'),
          pairTabHidden: hidden('tabPair'),
          passwordTabSelected: document.getElementById('tabPassword').getAttribute('aria-selected'),
          passwordFormHidden: hidden('passwordForm'),
          pairFormHidden: hidden('pairForm'),
          rememberRowHidden: hidden('rememberRow'),
          confirmRowHidden: hidden('confirmRow'),
          setupPcRowHidden: hidden('setupPcNoPasswordRow'),
          forgotHidden: hidden('forgotPasswordWrap'),
          submitDisabled: document.getElementById('passwordSubmit').disabled,
          autocomplete: document.getElementById('password').autocomplete,
          passwordErrorHidden: hidden('passwordError'),
          pairErrorHidden: hidden('pairError'),
          noticeHidden: hidden('authNotice'),
          notice: document.getElementById('authNotice').textContent,
        };
      })()`);
    }
    async function assertNormalSignIn(notice: string, label: string): Promise<void> {
      await waitForExpression(cdp, "window.OrcaApp.getAuthPagePhase() === 'signedOut'", `${label}: signed out`);
      assert.deepEqual(await formState(), {
        phase: 'signedOut',
        setupMode: false,
        shellHidden: true,
        authHidden: false,
        pairTabHidden: false,
        passwordTabSelected: 'true',
        passwordFormHidden: false,
        pairFormHidden: true,
        rememberRowHidden: false,
        confirmRowHidden: true,
        setupPcRowHidden: true,
        forgotHidden: false,
        submitDisabled: false,
        autocomplete: 'current-password',
        passwordErrorHidden: true,
        pairErrorHidden: true,
        noticeHidden: false,
        notice,
      }, label);
    }
    // The late valid reply of the canceled resume must stay inert.
    async function releaseCanceledResume(index: number, label: string): Promise<void> {
      try {
        await interceptor.continueAt(index);
      } catch { /* the page may already have dropped the request */ }
      await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 200))');
      assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true, label);
    }
    // Submitting the form that is now showing signs in through /api/login.
    async function assertSignsInAgain(label: string): Promise<void> {
      await interceptor.disable();
      const count = (suffix: string) => requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith(suffix)).length;
      const logins = count('/api/login');
      const setups = count('/api/setup');
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx!.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", label);
      assert.equal(count('/api/login'), logins + 1, `${label}: one login request`);
      assert.equal(count('/api/setup'), setups, `${label}: no setup request`);
    }
    async function directSignOut(message: string): Promise<void> {
      await evaluateInPage(cdp, `window.OrcaApp.handleUnauthorized(${JSON.stringify(message)})`);
    }

    // 1. First password: a 401 on the resume read itself.
    await setLegacyLanguageForTest(cdp, 'en');
    await intercept(['*/api/state*']);
    let held = await holdPasswordResume();
    await evaluateInPage(cdp, `(() => {
      const notice = document.getElementById('authNotice');
      notice.textContent = 'Stale synthetic notice';
      notice.classList.remove('hidden');
      return true;
    })()`);
    await interceptor.fulfillAt(held, AUTH_REQUIRED_BODY, 401);
    await assertNormalSignIn(SIGNED_OUT_NOTICE.en, 'first password, 401 on the resume read');
    await assertSignsInAgain('the sign-in after the first-password resume 401');

    // 2. Password sign-in: a 401 on the resume read itself replaces the notice.
    await setLegacyLanguageForTest(cdp, 'th');
    await directSignOut('Original synthetic notice');
    await intercept(['*/api/state*']);
    held = await holdPasswordResume();
    await interceptor.fulfillAt(held, AUTH_REQUIRED_BODY, 401);
    await assertNormalSignIn(SIGNED_OUT_NOTICE.th, 'password, 401 on the resume read');
    // Signed out row: a second signal changes nothing on the form.
    await evaluateInPage(cdp, "document.getElementById('password').value = 'typed-and-kept'");
    await directSignOut('A second synthetic signal');
    await assertNormalSignIn(SIGNED_OUT_NOTICE.th, 'a second signal on the signed-out form');
    assert.equal(await evaluateInPage<string>(cdp, "document.getElementById('password').value"), 'typed-and-kept');
    await assertSignsInAgain('the sign-in after the password resume 401');

    // 3. Pairing sign-in: a 401 on the resume read itself.
    const cookies = await cdp.send('Network.getCookies', { urls: [baseUrl] }) as {
      cookies: Array<{ name: string; value: string }>;
    };
    const session = cookies.cookies.find((entry) => entry.name === 'orca_session');
    assert.ok(session, 'the browser holds the owner session cookie');
    const pairing = await httpJson(baseUrl, `orca_session=${session.value}`, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(pairing.status, 200);
    await setLegacyLanguageForTest(cdp, 'en');
    await directSignOut('Original synthetic notice');
    await clickSelector(cdp, '#tabPair');
    await intercept(['*/api/state*']);
    await evaluateInPage(cdp, `(() => {
      document.getElementById('pairCode').value = ${JSON.stringify(pairing.body.code)};
      document.getElementById('pairDeviceName').value = 'Synthetic held pairing';
      document.getElementById('pairForm').requestSubmit();
      return true;
    })()`);
    held = await nextPaused(/\/api\/state/, 'the held pairing resume read');
    await interceptor.fulfillAt(held, AUTH_REQUIRED_BODY, 401);
    await assertNormalSignIn(SIGNED_OUT_NOTICE.en, 'pairing, 401 on the resume read');
    await assertSignsInAgain('the sign-in after the pairing resume 401');

    // 4. A 401 from another App.api request while the password resume is held.
    await directSignOut('Original synthetic notice');
    await intercept(['*/api/state*', '*/api/devices*']);
    held = await holdPasswordResume();
    await evaluateInPage(cdp, "(() => { window.OrcaApp.api('/api/devices').catch(() => {}); return true; })()");
    const devices = await nextPaused(/\/api\/devices/, 'the other App.api read');
    await interceptor.fulfillAt(devices, AUTH_REQUIRED_BODY, 401);
    await assertNormalSignIn(SIGNED_OUT_NOTICE.en, 'another App.api 401 during a held resume');
    await releaseCanceledResume(held, 'another App.api 401 cancels the resume');
    await assertSignsInAgain('the sign-in after the other App.api 401');

    // 5. A direct sign-out signal while the password resume is held.
    await directSignOut('Original synthetic notice');
    await intercept(['*/api/state*']);
    held = await holdPasswordResume();
    await directSignOut('Direct synthetic sign-out');
    await assertNormalSignIn('Direct synthetic sign-out', 'a direct signal during a held resume');
    await releaseCanceledResume(held, 'a direct signal cancels the resume');
    await assertSignsInAgain('the sign-in after the direct signal');

    // The empty-list sign-ins leave a staged draft, so accept the leave prompt.
    cdp.on('Page.javascriptDialogOpening', () => {
      void cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });

    // 6. A real OABC snapshot 401, then 403. The OABC surface is left in the
    // other language: the notice follows the sign-in form's language.
    for (const [status, lang, oabcLang] of [[401, 'en', 'th'], [403, 'th', 'en']] as const) {
      await evaluateInPage(cdp, `(() => {
        localStorage.setItem('oabc-lang', ${JSON.stringify(oabcLang)});
        localStorage.setItem('orca-legacy-lang', ${JSON.stringify(lang)});
        window.__m1BeforeReload = true;
        return true;
      })()`);
      await cdp.send('Page.reload');
      await waitForExpression(
        cdp,
        "typeof window.__m1BeforeReload === 'undefined' && document.readyState === 'complete' && !!window.OrcaApp"
          + " && !!document.querySelector('#shell:not(.hidden) #oabcSurface')"
          + " && document.getElementById('oabcModeBadge').getAttribute('data-mode') === 'live'",
        `the live shell before the OABC ${status}`,
      );
      await directSignOut('Original synthetic notice');
      await intercept(['*/api/state*', '*/api/oabc/snapshot*']);
      held = await holdPasswordResume();
      await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
      const snapshot = await nextPaused(/\/api\/oabc\/snapshot/, `the OABC snapshot for the ${status}`);
      await interceptor.fulfillAt(snapshot, AUTH_REQUIRED_BODY, status);
      // q3 shares `oabc-lang` as the primary language key; the OABC surface and
      // the sign-in notice follow it even when the legacy key disagrees.
      await assertNormalSignIn(OABC_SIGNED_OUT_NOTICE[oabcLang], `OABC ${status} during a held resume`);
      await releaseCanceledResume(held, `OABC ${status} cancels the resume`);
      await assertSignsInAgain(`the sign-in after the OABC ${status}`);
    }

    // A 403 on the resume read is not a sign-out. Guard 11.6: SIGN_IN with the
    // localized error.
    await setLegacyLanguageForTest(cdp, 'th');
    await directSignOut('Original synthetic notice');
    await intercept(['*/api/state*']);
    held = await holdPasswordResume();
    await interceptor.fulfillAt(held, { error: 'synthetic resume forbidden' }, 403);
    await waitForValue('the resume 403 notice', async () => (await formState()).notice
      === 'เข้าสู่ระบบหรือจับคู่ใหม่เพื่อดำเนินการต่อ synthetic resume forbidden');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 follow-up chunk A, part 2 (guard 11.6): after the first password was
// set, a resume read that fails with 403 or 500 is not a sign-out, but the form
// must stop being the first-password form. It becomes the normal sign-in form
// and keeps the error text, and the next submit goes to login, not to setup.
for (const failure of [
  { status: 403, lang: 'en', body: { error: 'synthetic resume forbidden' }, detail: 'The request could not be completed. Please try again.', notice: 'Sign in or pair again to continue.', submit: 'Sign in' },
  { status: 500, lang: 'th', body: { error: 'synthetic resume failure' }, detail: 'synthetic resume failure', notice: 'เข้าสู่ระบบหรือจับคู่ใหม่เพื่อดำเนินการต่อ', submit: 'เข้าสู่ระบบ' },
] as const) {
  test(`real Chrome G2 adapter FU-A: a ${failure.status} on the resume read after the first password leaves setup mode without a sign-out`, { timeout: 300_000 }, async (t) => {
    if (!findChromeExecutable()) {
      t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
      return;
    }
    let fx: G2BrowserFixture | undefined;
    try {
      fx = await startG2BrowserFixture(`oabc-fu-a-setup-${failure.status}`, [], { setup: false });
      const { cdp, requests } = fx;
      const interceptor = createFetchInterceptor(cdp);
      const readForm = () => evaluateInPage<Record<string, unknown>>(cdp, `(() => {
        const hidden = id => document.getElementById(id).classList.contains('hidden');
        return {
          phase: window.OrcaApp.getAuthPagePhase(),
          setupMode: window.OrcaApp.setupMode,
          needsSetup: window.OrcaApp.auth.needsSetup,
          shellHidden: hidden('shell'),
          authHidden: hidden('auth'),
          pairTabHidden: hidden('tabPair'),
          passwordTabSelected: document.getElementById('tabPassword').getAttribute('aria-selected'),
          passwordFormHidden: hidden('passwordForm'),
          rememberRowHidden: hidden('rememberRow'),
          confirmRowHidden: hidden('confirmRow'),
          setupPcRowHidden: hidden('setupPcNoPasswordRow'),
          forgotHidden: hidden('forgotPasswordWrap'),
          submitText: document.getElementById('passwordSubmit').textContent,
          submitDisabled: document.getElementById('passwordSubmit').disabled,
          autocomplete: document.getElementById('password').autocomplete,
          rulesText: document.getElementById('passwordRules').textContent,
          passwordErrorHidden: hidden('passwordError'),
          noticeHidden: hidden('authNotice'),
          notice: document.getElementById('authNotice').textContent,
          sessionNumber: window.OrcaApp.getAuthSessionNumber(),
          editorAuthLost: window.OrcaApp.editor.auth.lost,
        };
      })()`);
      const count = (suffix: string) => requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith(suffix)).length;

      await setLegacyLanguageForTest(cdp, failure.lang);
      await interceptor.enable(['*/api/state*']);
      // First password: the setup POST really succeeds, then the resume read is held.
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx.password)};
        document.getElementById('passwordConfirm').value = ${JSON.stringify(fx.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      const held = await waitForValue('the held resume read', async () => {
        const index = interceptor.paused.findIndex((entry) => /\/api\/state/.test(entry.url));
        return index >= 0 ? { index } : null;
      });
      assert.equal(count('/api/setup'), 1, 'the first password was sent once');
      const during = await readForm();
      assert.equal(during.phase, 'resume');
      assert.equal(during.setupMode, true, 'the first-password form is still showing while the resume is held');
      const sessionAfterSetup = during.sessionNumber;
      assert.equal(sessionAfterSetup, 1, 'the successful setup raised the session number once');

      await interceptor.fulfillAt(held.index, failure.body, failure.status);
      const expectedNotice = `${failure.notice} ${failure.detail}`;
      await waitForValue(`the resume ${failure.status} notice`, async () => (await readForm()).notice === expectedNotice);
      const afterFailure = await readForm();
      assert.equal(afterFailure.phase, 'signedOut');
      assert.equal(afterFailure.sessionNumber, sessionAfterSetup, 'a failed resume is not a sign-out');
      assert.equal(afterFailure.editorAuthLost, false, 'a failed resume has no auth-loss effect');
      assert.equal(afterFailure.notice, expectedNotice, 'the failed resume keeps its error text');
      assert.notEqual(afterFailure.notice, SIGNED_OUT_NOTICE[failure.lang], 'no sign-out notice');

      // Exercise the next submit before checking the form details. This keeps
      // login-versus-setup routing independently observable on the foundation,
      // even though the stale first-password form is already a failure.
      await interceptor.disable();
      const setupsBefore = count('/api/setup');
      const loginsBefore = count('/api/login');
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForValue(`the next request after resume ${failure.status}`, async () => {
        const loginCount = count('/api/login');
        const setupCount = count('/api/setup');
        return loginCount > loginsBefore || setupCount > setupsBefore ? { loginCount, setupCount } : null;
      });
      assert.equal(count('/api/login'), loginsBefore + 1, 'one login request');
      assert.equal(count('/api/setup'), setupsBefore, 'no second setup request');
      await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", `the sign-in after the resume ${failure.status}`);
      assert.equal(await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()'), sessionAfterSetup + 1, 'the login raised the session number once');

      assert.deepEqual(afterFailure, {
        phase: 'signedOut',
        setupMode: false,
        needsSetup: false,
        shellHidden: true,
        authHidden: false,
        pairTabHidden: false,
        passwordTabSelected: 'true',
        passwordFormHidden: false,
        rememberRowHidden: false,
        confirmRowHidden: true,
        setupPcRowHidden: true,
        forgotHidden: false,
        submitText: failure.submit,
        submitDisabled: false,
        autocomplete: 'current-password',
        rulesText: failure.lang === 'en' ? 'Password 8–128 characters' : 'รหัสผ่าน 8–128 ตัวอักษร',
        passwordErrorHidden: true,
        noticeHidden: false,
        notice: expectedNotice,
        // Guard 11.6: not a sign-out. Same session number, nothing lost.
        sessionNumber: sessionAfterSetup,
        editorAuthLost: false,
      }, `the normal sign-in form after a ${failure.status} on the resume read`);
      fx.readRecorder.assertNone();
    } finally {
      await stopG2BrowserFixture(fx);
    }
  });
}

// Item 283 follow-up chunk A, part 1 (guard 11.7): after a same-page sign-in
// that follows a sign-out or a canceled page leave, the OABC live refresh starts
// again: one snapshot read, one event stream, one timer, reconnect count at
// zero. Never two of anything; an older reply or stream stays inert; nothing
// restarts while the sign-in form is showing.
//
// The probe wraps EventSource and setTimeout before any page script runs so the
// test can count open streams and pending 20 s poll timers in real Chrome.
const LIVE_PROBE_SCRIPT = `(() => {
  const live = window.__live = { sources: [], timers: new Map() };
  const NativeEventSource = window.EventSource;
  window.EventSource = function (url, init) {
    const source = new NativeEventSource(url, init);
    live.sources.push(source);
    return source;
  };
  window.EventSource.prototype = NativeEventSource.prototype;
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  window.setTimeout = function (fn, ms, ...args) {
    if (ms !== 20000) return nativeSetTimeout(fn, ms, ...args);
    const id = nativeSetTimeout(function () { live.timers.delete(id); return fn.apply(this, arguments); }, ms, ...args);
    live.timers.set(id, true);
    return id;
  };
  window.clearTimeout = function (id) { live.timers.delete(id); return nativeClearTimeout(id); };
})()`;

test('real Chrome G2 adapter FU-A: guard 11.7 live refresh restarts once after a same-page sign-in', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-fu-a-live-restart', ['Live restart profile']);
    const { cdp, baseUrl, requests } = fx;
    await activateExistingProfile(baseUrl, fx.cookie, fx.profiles[0].id);
    const realSnapshot = await httpJson(baseUrl, fx.cookie, '/api/oabc/snapshot');
    assert.equal(realSnapshot.status, 200, 'the synthetic OABC snapshot must be readable');
    const interceptor = createFetchInterceptor(cdp);
    let consumed = 0;
    async function nextPaused(pattern: RegExp, label: string): Promise<number> {
      const found = await waitForValue(label, async () => {
        const index = interceptor.paused.findIndex((entry, i) => i >= consumed && pattern.test(entry.url));
        return index >= 0 ? { index } : null;
      });
      consumed = found.index + 1;
      return found.index;
    }
    const snapshotReads = () => requests.filter((entry) => entry.method === 'GET' && /\/api\/oabc\/snapshot/.test(entry.url)).length;
    const counts = () => evaluateInPage<{ created: number; open: number; timers: number }>(cdp, `(() => ({
      created: window.__live.sources.length,
      open: window.__live.sources.filter(source => source.readyState !== 2).length,
      timers: window.__live.timers.size,
    }))()`);
    async function settle(): Promise<void> {
      await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 600))');
    }
    async function expectCounts(expected: { created?: number; open: number; timers: number }, label: string): Promise<void> {
      await waitForValue(label, async () => {
        const actual = await counts();
        return actual.open === expected.open && actual.timers === expected.timers
          && (expected.created === undefined || actual.created === expected.created) ? actual : null;
      });
      // Nothing else arrives afterwards: still exactly the expected numbers.
      await settle();
      const actual = await counts();
      assert.equal(actual.open, expected.open, `${label}: open streams`);
      assert.equal(actual.timers, expected.timers, `${label}: poll timers`);
      if (expected.created !== undefined) assert.equal(actual.created, expected.created, `${label}: streams created`);
    }
    async function signInAgain(label: string): Promise<void> {
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx!.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", label);
    }
    async function homeText(): Promise<string> {
      return evaluateInPage<string>(cdp, "document.getElementById('oabcHome').textContent");
    }
    async function forceStreamError(): Promise<void> {
      await evaluateInPage(cdp, `(() => {
        const open = window.__live.sources.filter(source => source.readyState !== 2);
        open[open.length - 1].dispatchEvent(new Event('error'));
        return true;
      })()`);
    }

    // The page runs the probe from its first script on.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: LIVE_PROBE_SCRIPT });
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "!!window.__live && !!window.OrcaApp && document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')"
        + " && document.getElementById('oabcModeBadge').getAttribute('data-mode') === 'live'",
      'the live shell with the stream probe',
    );
    await expectCounts({ created: 1, open: 1, timers: 1 }, 'the first load runs one stream and one timer');
    assert.match(await homeText(), /Live restart profile/, 'the live Home names the active profile');

    // Two stream errors raise the reconnect count to 2: the next reconnect
    // would wait 4 s unless a restart sets the count back to zero.
    for (const created of [2, 3]) {
      await forceStreamError();
      await waitForValue(`reconnected stream ${created}`, async () => (await counts()).created === created, 8_000);
    }
    await expectCounts({ created: 3, open: 1, timers: 1 }, 'after two forced stream errors');

    // 1. A sign-out by the OABC refresh itself (snapshot 401). It stops the
    // refresh; while the form shows nothing restarts.
    await interceptor.enable(['*/api/oabc/snapshot*']);
    await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
    const rejected = await nextPaused(/\/api\/oabc\/snapshot/, 'the OABC read answered 401');
    await interceptor.fulfillAt(rejected, AUTH_REQUIRED_BODY, 401);
    await waitForExpression(cdp, "window.OrcaApp.getAuthPagePhase() === 'signedOut'", 'the sign-in form after the OABC 401');
    await interceptor.disable();
    await expectCounts({ created: 3, open: 0, timers: 0 }, 'the refresh is stopped after the sign-out');
    const readsWhileSignedOut = snapshotReads();
    await settle();
    assert.equal(snapshotReads(), readsWhileSignedOut, 'no snapshot read while signed out');
    await expectCounts({ created: 3, open: 0, timers: 0 }, 'nothing restarts while signed out');

    // 2. The same-page sign-in restarts it: one read, one stream, one timer.
    // The restart read is held so the test sees exactly one read start and no
    // stream or timer before it is answered.
    await interceptor.enable(['*/api/oabc/snapshot*']);
    const pausedBeforeSignIn = interceptor.paused.length;
    await signInAgain('the same-page sign-in after the OABC 401');
    const firstRestartRead = await nextPaused(/\/api\/oabc\/snapshot/, 'the restart read after the sign-in');
    await settle();
    assert.equal(interceptor.paused.length - pausedBeforeSignIn, 1, 'the restart issues exactly one snapshot read');
    await expectCounts({ created: 3, open: 0, timers: 0 }, 'no stream or timer before the restart read is answered');
    await interceptor.continueAt(firstRestartRead);
    await interceptor.disable();
    await expectCounts({ created: 4, open: 1, timers: 1 }, 'the sign-in restarts one stream and one timer');
    assert.equal(await evaluateInPage<string>(cdp, "document.getElementById('oabcModeBadge').getAttribute('data-mode')"), 'live');
    assert.match(await homeText(), /Live restart profile/, 'the restarted refresh shows live data again');

    // 3. The reconnect count is back at zero: a stream error reconnects after
    // the 1 s base delay, not the 4 s the old count would give.
    const errorAt = Date.now();
    await forceStreamError();
    await waitForValue('the reconnect after the restart', async () => (await counts()).created === 5, 3_000);
    assert.ok(Date.now() - errorAt < 3_000, 'the first reconnect uses the base delay');
    await expectCounts({ created: 5, open: 1, timers: 1 }, 'after the reconnect');

    // 4. A stream from before the restart stays inert: it neither reads nor
    // closes the stream that replaced it.
    const readsBeforeOldStream = snapshotReads();
    await evaluateInPage(cdp, `(() => {
      const old = window.__live.sources[0];
      old.dispatchEvent(new MessageEvent('snapshot-changed', { data: JSON.stringify({ revision: 999999, observedAt: new Date().toISOString() }) }));
      old.dispatchEvent(new Event('error'));
      return true;
    })()`);
    await settle();
    assert.equal(snapshotReads(), readsBeforeOldStream, 'an old stream starts no read');
    await expectCounts({ created: 5, open: 1, timers: 1 }, 'an old stream leaves the live one alone');

    // 5. Sign-out by another source (not the OABC read) leaves the refresh
    // running, so the sign-in changes nothing: never two streams or timers.
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('Direct synthetic sign-out')");
    await waitForExpression(cdp, "window.OrcaApp.getAuthPagePhase() === 'signedOut'", 'the sign-in form after a direct signal');
    // The sign-in writes DATA_DIR, so a live stream may legitimately push one
    // revision event and cause its own read; only streams and timers are counted.
    await signInAgain('the same-page sign-in after a direct signal');
    await settle();
    await expectCounts({ created: 5, open: 1, timers: 1 }, 'a running refresh is not restarted');

    // 6. A page leave the user canceled stops the refresh (beforeunload). A read
    // from before the restart is still in flight when the sign-in restarts it;
    // its late reply, even with a newer revision, must change nothing.
    await interceptor.enable(['*/api/oabc/snapshot*']);
    consumed = interceptor.paused.length;
    await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
    const olderRead = await nextPaused(/\/api\/oabc\/snapshot/, 'the read held across the restart');
    await evaluateInPage(cdp, "window.dispatchEvent(new Event('beforeunload'))");
    await expectCounts({ open: 0, timers: 0 }, 'the canceled page leave stopped the refresh');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('Direct synthetic sign-out')");
    await waitForExpression(cdp, "window.OrcaApp.getAuthPagePhase() === 'signedOut'", 'the sign-in form after the canceled leave');
    await signInAgain('the same-page sign-in after the canceled leave');
    const restartRead = await nextPaused(/\/api\/oabc\/snapshot/, 'the restart read is its own request');
    assert.notEqual(restartRead, olderRead, 'the restart does not reuse the older in-flight read');
    await interceptor.continueAt(restartRead);
    await expectCounts({ open: 1, timers: 1 }, 'the restart after the canceled leave starts one stream and one timer');
    const staleBody = JSON.parse(JSON.stringify(realSnapshot.body));
    staleBody.revision += 1000;
    const activeName = staleBody.home.activeProfile.name;
    if (typeof activeName === 'string') staleBody.home.activeProfile.name = 'Stale held profile';
    else staleBody.home.activeProfile.name = { en: 'Stale held profile', th: 'Stale held profile' };
    await interceptor.fulfillAt(olderRead, staleBody, 200);
    await settle();
    const finalHome = await homeText();
    assert.doesNotMatch(finalHome, /Stale held profile/, 'the older reply is inert');
    assert.match(finalHome, /Live restart profile/, 'the live data stays as the restart read left it');
    await expectCounts({ open: 1, timers: 1 }, 'the older reply starts nothing');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, item 5: a deferred focus effect belongs
// to the view/decision that requested it. A newer view that appears between the
// effect being scheduled and its timer firing must not lose focus to it.
test('real Chrome G2 adapter: a deferred stale focus effect cannot steal focus after a newer view opens', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-focus', ['Focus active', 'Focus fallback']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    const [activeProfile, fallbackProfile] = profiles;
    await activateExistingProfile(baseUrl, cookie, activeProfile.id);
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the reloaded shell for the focus case',
    );
    await openLegacyProfileTab(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(activeProfile.id)}`,
      'the active profile opened by Initial',
    );
    // The active Delete leaves the selection Unknown and opens the fallback; the
    // Unknown-selection hint then offers the Load latest that focuses the heading.
    await clickDeleteConfirm(cdp);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
        + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(fallbackProfile.id)}`,
      'the fallback profile opened after the active Delete',
    );
    await waitForExpression(
      cdp,
      "!!document.querySelector('#profileBar [data-profile=\"load-latest\"]')",
      'the Unknown-selection Load latest hint',
    );
    const focusInterceptor = createFetchInterceptor(cdp);
    await focusInterceptor.enable('*/api/state*');
    await clickSelector(cdp, '#profileBar [data-profile="load-latest"]');
    await waitForValue('the held Load latest for the focus case', async () => focusInterceptor.paused[0] || null);
    // Arm a real DOM observer: the next editor redraw (the Load latest reply)
    // is followed by a new Edit, which advances the record decision revision,
    // and focus is moved to the topbar logout button before the stale scheduled
    // focus timer can run. The Edit schedules no focus of its own.
    await evaluateInPage(cdp, `(() => {
      window.__g2FocusApplied = false;
      window.__g2FocusArmed = true;
      const view = document.getElementById('view');
      const observer = new MutationObserver(() => {
        if (!window.__g2FocusArmed) return;
        window.__g2FocusArmed = false;
        window.__g2FocusApplied = true;
        window.OrcaApp.profile.name = 'edited before the stale focus';
        window.OrcaApp.touch();
        const logout = document.getElementById('logout');
        if (logout) logout.focus();
      });
      observer.observe(view, { childList: true, subtree: true });
      const logout = document.getElementById('logout');
      if (logout) logout.focus();
      return document.activeElement === logout;
    })()`);
    await focusInterceptor.continueAt(0);
    await waitForExpression(cdp, "window.__g2FocusApplied === true", 'the deferred-focus interleave applied the newer edit');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(
      await evaluateInPage<string>(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name`),
      'edited before the stale focus',
      'the newer edit owns the editor',
    );
    assert.equal(
      await evaluateInPage<string>(cdp, "document.activeElement && document.activeElement.id"),
      'logout',
      'a stale focus effect cannot steal focus from the newer view',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.activeElement === document.getElementById('profileEditorTitle')"),
      false,
      'the deferred Load latest focus never lands on a newer editor heading',
    );
    await focusInterceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, item 1 (guard 11.5): the OABC snapshot
// refresh must use the shipped auth adapter, so an older reply never clears
// cached live data or signs out a newer session, while a current 401/403 does.
test('real Chrome G2 adapter: OABC refresh 401 and 403 follow the session number through the shipped page', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-oabc', ['OABC auth profile']);
    const { cdp, baseUrl, cookie } = fx;
    const interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/oabc/snapshot*');
    const realSnapshot = await httpJson(baseUrl, cookie, '/api/oabc/snapshot');
    assert.equal(realSnapshot.status, 200, 'the synthetic OABC snapshot must be readable');
    let consumed = 0;
    async function nextSnapshot(label: string): Promise<number> {
      const found = await waitForValue(label, async () => {
        const index = interceptor.paused.findIndex((entry, i) => i >= consumed && /\/api\/oabc\/snapshot/.test(entry.url));
        return index >= 0 ? { index } : null;
      });
      consumed = found.index + 1;
      return found.index;
    }
    async function fulfill(index: number, body: any, status: number, label: string): Promise<void> {
      try {
        await interceptor.fulfillAt(index, body, status);
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)} for ${interceptor.paused[index]?.method} ${interceptor.paused[index]?.url}`);
      }
    }
    async function signIn(label: string): Promise<void> {
      await evaluateInPage(cdp, `(() => {
        document.getElementById('password').value = ${JSON.stringify(fx!.password)};
        document.getElementById('passwordForm').requestSubmit();
        return true;
      })()`);
      await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", label);
    }
    async function shellHidden(): Promise<boolean> {
      return evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')");
    }
    async function modeBadge(): Promise<string> {
      return evaluateInPage<string>(cdp, "document.getElementById('oabcModeBadge').getAttribute('data-mode') || ''");
    }
    async function homeText(): Promise<string> {
      return evaluateInPage<string>(cdp, "document.getElementById('oabcHome').textContent || ''");
    }

    // A current-session 401 signs out and drops cached live data.
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the reloaded OABC shell',
    );
    const initialSnapshot = await nextSnapshot('the initial OABC snapshot read');
    await fulfill(initialSnapshot, { error: 'current session expired' }, 401, 'initial current 401');
    await waitForValue('a current-session OABC 401 signs out', async () => (await shellHidden()) === true);
    assert.equal(await modeBadge(), 'signed-out', 'the OABC badge no longer claims live data');
    await waitForExpression(
      cdp,
      "!document.getElementById('auth').classList.contains('hidden')",
      'the sign-in form after the current-session OABC 401',
    );
    // A second sign-out signal on an already signed-out page with no resume held
    // leaves the sign-in form alone (the typed value is not reset or replaced).
    await evaluateInPage(cdp, "document.getElementById('password').value = 'typed-and-kept'");
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('second sign-out signal')");
    assert.equal(await evaluateInPage<string>(cdp, "document.getElementById('password').value"), 'typed-and-kept',
      'a second sign-out signal leaves the signed-out sign-in form alone');
    await evaluateInPage(cdp, "document.getElementById('password').value = ''");

    // The sign-in resume shows the shell and its loadHome read is a current
    // session read, so a 403 there signs out too.
    await signIn('the first resumed shell');
    const currentForbidden = await nextSnapshot('the OABC read after sign-in');
    await fulfill(currentForbidden, { error: 'current session forbidden' }, 403, 'current 403');
    await waitForValue('a current-session OABC 403 signs out', async () => (await shellHidden()) === true);
    assert.equal(await modeBadge(), 'signed-out', 'the OABC badge is signed out after the current 403');

    // An old-session 401 must not clear cached live data or sign out.
    await signIn('the second resumed shell');
    const liveRead = await nextSnapshot('the OABC read before the newer sign-in');
    await fulfill(liveRead, realSnapshot.body, 200, 'live snapshot body');
    await waitForValue('live OABC data', async () => (await modeBadge()) === 'live');
    const liveHomeBeforeOld401 = await homeText();
    assert.ok(liveHomeBeforeOld401.trim().length > 0, 'the synthetic snapshot renders live data');
    // A user attention signal is a shipped refresh trigger; hold that read while
    // a newer sign-in replaces the session it started in.
    await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
    const oldUnauthorized = await nextSnapshot('the OABC attention read');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('older session replaced')");
    await signIn('the shell after replacing the older session');
    await fulfill(oldUnauthorized, { error: 'older session expired' }, 401, 'old 401');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await shellHidden(), false, 'an old-session OABC 401 leaves the newer session signed in');
    assert.equal(await modeBadge(), 'live', 'an old-session OABC 401 does not clear live data');
    assert.equal(await homeText(), liveHomeBeforeOld401, 'an old-session OABC 401 leaves the rendered data unchanged');

    // An old-session 403 has the same guard: a fresh document reads the snapshot,
    // the sign-in replaces its session, and the late 403 must stay inert.
    await cdp.send('Page.reload');
    consumed = interceptor.paused.length;
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the second reloaded OABC shell',
    );
    const secondLiveRead = await nextSnapshot('the second document OABC read');
    await fulfill(secondLiveRead, realSnapshot.body, 200, 'second live snapshot body');
    await waitForValue('live OABC data before the old 403', async () => (await modeBadge()) === 'live');
    const liveHomeBeforeOld403 = await homeText();
    await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
    const oldForbidden = await nextSnapshot('the second document attention read');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('older session replaced again')");
    await signIn('the shell after the second older session');
    await fulfill(oldForbidden, { error: 'older session forbidden' }, 403, 'old 403');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await shellHidden(), false, 'an old-session OABC 403 leaves the newer session signed in');
    assert.equal(await modeBadge(), 'live', 'an old-session OABC 403 does not clear live data');
    assert.equal(await homeText(), liveHomeBeforeOld403, 'an old-session OABC 403 leaves the rendered data unchanged');

    // T9 review finding 9: OABC 401/403 while a resume is held. An older reply
    // leaves the resume alone; a current one cancels it, and its late valid
    // reply cannot show the shell. A fresh reload gives OABC a live refresh
    // that is not already stopped by the earlier sign-outs.
    await signIn('the shell before the held-resume OABC cases');
    await evaluateInPage(cdp, 'window.__g2BeforeResumeReload = true');
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "typeof window.__g2BeforeResumeReload === 'undefined' && document.readyState === 'complete' && !!window.OrcaApp && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the shell before the held-resume OABC cases',
    );
    // Let the reload's own snapshot complete, then start a stable attention read.
    for (let index = consumed; index < interceptor.paused.length; index += 1) {
      if (/\/api\/oabc\/snapshot/.test(interceptor.paused[index].url)) {
        try { await interceptor.continueAt(index); } catch { /* stale page request */ }
      }
    }
    consumed = interceptor.paused.length;
    await waitForValue('live OABC data after the reload', async () => (await modeBadge()) === 'live');
    await evaluateInPage(cdp, "document.dispatchEvent(new Event('focus'))");
    const oldResumeSnapshot = await nextSnapshot('the OABC snapshot started before the held resume');
    const resumeInterceptor = createFetchInterceptor(cdp);
    await resumeInterceptor.enable('*/api/state*');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('sign out before the held-resume case')");
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the held resume read during the OABC cases', async () => resumeInterceptor.paused[0] || null);
    await fulfill(oldResumeSnapshot, { error: 'older session expired' }, 401, 'old OABC 401 during a held resume');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.editor.reload.pending && window.OrcaApp.editor.reload.pending.purpose'), 'resume',
      'an older OABC 401 during a held resume leaves the resume ticket live');
    assert.equal(await shellHidden(), true, 'an older OABC 401 during a held resume does not show the shell');
    assert.equal(await modeBadge(), 'live', 'an older OABC 401 during a held resume leaves live data alone');
    // OABC passes its request session number to this same handler for a current
    // snapshot 401/403. With the current number the held resume is canceled.
    const currentNumber = await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()');
    await evaluateInPage(cdp, `window.OrcaApp.handleUnauthorized('current session forbidden', ${currentNumber})`);
    await waitForValue('the current OABC-equivalent signal cancels the held resume', async () => {
      return evaluateInPage<boolean>(cdp, '!window.OrcaApp.editor.reload.pending');
    });
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('auth').classList.contains('hidden')"), false,
      'a current OABC signal during a held resume shows the sign-in form');
    const realState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(realState.status, 200);
    await resumeInterceptor.fulfillAt(0, realState.body);
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await shellHidden(), true, 'a canceled resume reply cannot show the shell');
    await resumeInterceptor.disable();

    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Friday point a / Amendment 5 correction: the first page load is its own
// phase. A current OABC 401/403 during the held first read shows the sign-in
// form, and a page whose first read already failed still shows it. A loading
// page is never treated as a signed-out page.
test('real Chrome G2 adapter guard 11.6: first-load and failed-first-read signals show the sign-in form', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-firstload', ['First-load profile']);
    const { cdp, baseUrl, cookie } = fx;
    const interceptor = createFetchInterceptor(cdp);
    const realState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(realState.status, 200);
    const used = new Set<number>();
    let baseline = 0;
    async function nextPaused(pattern: RegExp, label: string): Promise<number> {
      const found = await waitForValue(label, async () => {
        const index = interceptor.paused.findIndex((entry, i) => i >= baseline && !used.has(i) && pattern.test(entry.url));
        return index >= 0 ? { index } : null;
      });
      used.add(found.index);
      return found.index;
    }
    async function formVisible(label: string): Promise<void> {
      await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden')", label);
    }

    // First load (q3 local-only focus): the shell stays hidden while the first
    // Settings read is held, so the OABC snapshot is not requested yet. A
    // current signal during the held first read still shows the sign-in form,
    // and a late first reply stays inert.
    await interceptor.enable(['*/api/state*', '*/api/oabc/snapshot*']);
    used.clear();
    baseline = interceptor.paused.length;
    await cdp.send('Page.reload');
    const firstState = await nextPaused(/\/api\/state(?:\?|$)/, 'the held first Settings read');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.getAuthPagePhase()'), 'firstLoad',
      'a signed-in page whose first read is still held is in the First load phase');
    assert.equal(
      interceptor.paused.slice(baseline).some((entry) => /\/api\/oabc\/snapshot/.test(entry.url)),
      false,
      'no OABC snapshot is requested while the first Settings read holds the shell hidden',
    );
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('current session expired')");
    await formVisible('the sign-in form after a current signal during the held first read');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'the shell stays hidden during the first load');
    // A late first reply (200) to the canceled read does nothing.
    await interceptor.fulfillAt(firstState, realState.body, 200);
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('auth').classList.contains('hidden')"), false,
      'a late first read cannot take the sign-in form away');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'a late first read cannot show the shell');

    // After the shell becomes visible, a first-load OABC snapshot 401 shows the
    // sign-in form and hides the shell.
    used.clear();
    baseline = interceptor.paused.length;
    await cdp.send('Page.reload');
    const stateForSnapshot = await nextPaused(/\/api\/state(?:\?|$)/, 'the first Settings read before the OABC snapshot');
    await interceptor.fulfillAt(stateForSnapshot, realState.body, 200);
    const firstSnapshot = await nextPaused(/\/api\/oabc\/snapshot/, 'the first-load OABC snapshot');
    await interceptor.fulfillAt(firstSnapshot, { error: 'current session expired' }, 401);
    await formVisible('the sign-in form after the first-load OABC 401');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'the shell stays hidden after the first-load OABC 401');

    // The first read itself fails before any signal: the page shows only the
    // connection error and requests no snapshot while the shell is hidden. A
    // current signal must still give the sign-in form.
    used.clear();
    baseline = interceptor.paused.length;
    await cdp.send('Page.reload');
    const failedState = await nextPaused(/\/api\/state(?:\?|$)/, 'the first read that fails');
    await interceptor.fulfillAt(failedState, { error: 'synthetic first read failure' }, 500);
    await waitForExpression(cdp, "!document.getElementById('boot').classList.contains('hidden')"
      + " && document.getElementById('boot').textContent.length > 0",
      'the connection error after a failed first read');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('auth').classList.contains('hidden')"), true,
      'the failed first read leaves the form hidden');
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 300))');
    assert.equal(
      interceptor.paused.slice(baseline).some((entry) => /\/api\/oabc\/snapshot/.test(entry.url)),
      false,
      'no OABC snapshot is requested after a failed first read while the shell is hidden',
    );
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('current session expired')");
    await formVisible('the sign-in form after a signal on the failed first read');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('boot').classList.contains('hidden')"), true,
      'the connection error is hidden once the form shows');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Review finding 3 / Amendment 5 row 1: a current write 401 on an already
// signed-out page clears that write, keeps draft, proofs and notice, records
// REJECTED and leaves the sign-in form exactly as it was.
test('real Chrome G2 adapter: a signed-out write 401 is REJECTED and leaves the sign-in form alone', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-signedoutwrite', ['Signed-out write profile']);
    const { cdp, profiles } = fx;
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(profiles[0].id)}`,
      'the saved profile opened');
    await renameProfile(cdp, 'draft kept across the signed-out write 401');
    await evaluateInPage(cdp, 'window.OrcaApp.load()');

    const interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/profiles');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the held Save before sign-out', async () => interceptor.paused[0] || null);
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('current session expired')");
    await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden')", 'the sign-in form after sign-out');

    // Build a pairing form state through shipped controls: Pair tab, a typed
    // code that the server rejects, and the shipped lockout.
    await clickSelector(cdp, '#tabPair');
    await waitForExpression(cdp, "document.getElementById('tabPair').getAttribute('aria-selected') === 'true'"
      + " && !document.getElementById('pairForm').classList.contains('hidden')", 'the Pair tab');
    await replaceText(cdp, '#pairCode', 'NOT-A-REAL-CODE');
    await clickSelector(cdp, '#pairSubmit');
    await waitForExpression(cdp, "!document.getElementById('pairError').classList.contains('hidden')"
      + " && document.getElementById('pairError').textContent.length > 0", 'the real wrong-code error');
    await evaluateInPage(cdp, 'window.OrcaApp.showLockout(300)');
    await waitForExpression(cdp, "!document.getElementById('authLockout').classList.contains('hidden')", 'the lockout notice');
    await evaluateInPage(cdp, "document.getElementById('pairCode').focus()");
    const before = await evaluateInPage<any>(cdp, `(() => ({
      tab: document.getElementById('tabPair').getAttribute('aria-selected'),
      code: document.getElementById('pairCode').value,
      error: document.getElementById('pairError').textContent,
      lockout: document.getElementById('authLockout').textContent,
      submitDisabled: document.getElementById('passwordSubmit').disabled,
      focus: document.activeElement && document.activeElement.id,
      draft: window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name,
      base: window.OrcaProfileEditorState.view(window.OrcaApp.editor).base.revision,
      selection: window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision,
    }))()`);

    await interceptor.fulfillAt(0, { error: 'current session expired' }, 401);
    await waitForExpression(
      cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingWrite === null`
        + ` && window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage`
        + ` && window.OrcaProfileEditorState.view(window.OrcaApp.editor).lastMessage.id === 'REJECTED'`,
      'the signed-out write 401 records REJECTED and clears the write',
    );
    const after = await evaluateInPage<any>(cdp, `(() => ({
      tab: document.getElementById('tabPair').getAttribute('aria-selected'),
      code: document.getElementById('pairCode').value,
      error: document.getElementById('pairError').textContent,
      lockout: document.getElementById('authLockout').textContent,
      submitDisabled: document.getElementById('passwordSubmit').disabled,
      focus: document.activeElement && document.activeElement.id,
      draft: window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name,
      base: window.OrcaProfileEditorState.view(window.OrcaApp.editor).base.revision,
      selection: window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision,
      authLost: window.OrcaProfileEditorState.view(window.OrcaApp.editor).auth.lost,
    }))()`);
    assert.deepEqual({
      tab: after.tab, code: after.code, error: after.error, lockout: after.lockout,
      submitDisabled: after.submitDisabled, focus: after.focus,
    }, {
      tab: before.tab, code: before.code, error: before.error, lockout: before.lockout,
      submitDisabled: before.submitDisabled, focus: before.focus,
    }, 'the sign-in form keeps its tab, typed code, error, lockout and focus');
    assert.equal(after.draft, before.draft, 'the draft is kept');
    assert.equal(after.base, before.base, 'the base proof is kept');
    assert.equal(after.selection, before.selection, 'the selection proof is kept');
    assert.equal(after.authLost, true, 'the page is still signed out');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'the shell stays hidden');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Friday point c / guard 11.5: the revoke session number is captured when
// Revoke is pressed, before the confirmation, and an older revoke does not sign
// out a newer session.
test('real Chrome G2 adapter: Revoke this device uses the session number captured at the press', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-revoke', ['Revoke profile']);
    const { cdp, baseUrl, cookie } = fx;
    // listPairedDevices marks isCurrent only for a paired session, so pair this
    // browser and switch its cookie before exercising Revoke this device.
    const pairing = await httpJson(baseUrl, cookie, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(pairing.status, 200);
    const redeemed = await fetch(`${baseUrl}/api/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.body.code, deviceName: 'Synthetic revoke device' }),
    });
    assert.equal(redeemed.status, 200);
    const setCookie = typeof redeemed.headers.getSetCookie === 'function'
      ? redeemed.headers.getSetCookie()[0]
      : redeemed.headers.get('set-cookie') || '';
    const pairedCookie = setCookie.split(';', 1)[0];
    assert.match(pairedCookie, /^orca_session=/);
    const separator = pairedCookie.indexOf('=');
    await cdp.send('Network.setCookie', {
      name: pairedCookie.slice(0, separator),
      value: pairedCookie.slice(separator + 1),
      url: baseUrl,
    });
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the paired-session shell',
    );
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, 'window.OrcaApp.refreshDevices(true)');
    const current = await waitForValue('the current paired device', async () => {
      const list = await evaluateInPage<any[]>(cdp, 'window.OrcaApp.devices()');
      const device = (list || []).find((entry) => entry && entry.isCurrent);
      return device || null;
    });
    const sessionAtPress = await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()');

    // Press Revoke, keep the confirmation open, then sign in again. The dialog
    // was pressed in the older session, so confirming it must not sign out the
    // replacement session by itself.
    const revokePromise = evaluateInPage<any>(cdp, `window.__g2Revoke = window.OrcaApp.revokeDevice(${JSON.stringify(current.id)}).then(() => 'settled', () => 'failed')`);
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal .modal-actions button.danger')", 'the revoke confirmation');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('current session expired before the newer sign-in')");
    await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden')", 'the form before the newer sign-in');
    await evaluateInPage(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the newer session shell');
    const sessionAfterSignIn = await evaluateInPage<number>(cdp, 'window.OrcaApp.getAuthSessionNumber()');
    assert.equal(sessionAfterSignIn, sessionAtPress + 1, 'the sign-in advanced the session number');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await revokePromise;
    await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 250))');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), false,
      'an older revoke confirmed after a newer sign-in does not sign that session out');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.getAuthPagePhase()'), 'signedIn');

    // A fresh paired session proves the same press in the current session does
    // sign out. Pair another device and switch this browser to its cookie.
    const secondPairing = await httpJson(baseUrl, cookie, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(secondPairing.status, 200);
    const secondRedeemed = await fetch(`${baseUrl}/api/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: secondPairing.body.code, deviceName: 'Synthetic current device' }),
    });
    assert.equal(secondRedeemed.status, 200);
    const secondSetCookie = typeof secondRedeemed.headers.getSetCookie === 'function'
      ? secondRedeemed.headers.getSetCookie()[0]
      : secondRedeemed.headers.get('set-cookie') || '';
    const secondCookie = secondSetCookie.split(';', 1)[0];
    const secondSeparator = secondCookie.indexOf('=');
    await cdp.send('Network.setCookie', {
      name: secondCookie.slice(0, secondSeparator),
      value: secondCookie.slice(secondSeparator + 1),
      url: baseUrl,
    });
    await cdp.send('Page.reload');
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the second paired-session shell',
    );
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, 'window.OrcaApp.refreshDevices(true)');
    const currentNow = await waitForValue('the second current paired device', async () => {
      const list = await evaluateInPage<any[]>(cdp, 'window.OrcaApp.devices()');
      const device = (list || []).find((entry) => entry && entry.isCurrent);
      return device || null;
    });
    await setLegacyLanguageForTest(cdp, 'en');
    const revokeNow = evaluateInPage<any>(cdp, `window.__g2RevokeNow = window.OrcaApp.revokeDevice(${JSON.stringify(currentNow.id)}).then(() => 'settled', () => 'failed')`);
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal .modal-actions button.danger')", 'the current revoke confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await revokeNow;
    await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden')", 'the form after the current revoke');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), true,
      'a current revoke signs out');
    assert.equal(await evaluateInPage<string>(cdp, "document.getElementById('authNotice').textContent"),
      'This device was revoked. Pair again from the owner PC, or sign in with your password.',
      'the revoke notice follows the console language');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Review finding 6: every control on the reviewer's list keeps its logical
// keyboard focus across a language re-render.
test('real Chrome G2 adapter: the eleven department controls keep focus across a language switch', { timeout: 240_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-focus11', ['Focus eleven profile']);
    const { cdp, profiles } = fx;
    await openLegacyProfileTab(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profiles[0].id)})`);
    await waitForExpression(cdp, '!!document.querySelector("#deptList [data-dept-card]")', 'the department cards');
    const deptKey = await evaluateInPage<string>(cdp, 'document.querySelector("#deptList [data-dept-card]").getAttribute("data-dept-card")');
    await clickSelector(cdp, `#deptList [data-dept-card="${deptKey}"] summary`);
    await evaluateInPage(cdp, `(() => {
      window.OrcaApp.ui.advancedDepts[${JSON.stringify(deptKey)}] = true;
      const details = document.querySelector(${JSON.stringify(`#deptList [data-dept-card="${deptKey}"] [data-advanced]`)});
      if (details) details.open = true;
      return true;
    })()`);
    await waitForExpression(cdp, `!!document.querySelector('#deptList [data-dept-card="${deptKey}"] [data-advanced]')`
      + ` && document.querySelector('#deptList [data-dept-card="${deptKey}"] [data-advanced]').open`,
      'the open advanced department controls');
    // Reveal the fallback workers list so its Add fallback control exists.
    await clickSelector(cdp, `#deptList [data-dept-card="${deptKey}"] [data-escalation-strategy][value="fallback_list"]`);
    await waitForExpression(cdp, `!!document.querySelector('#deptList [data-dept-card="${deptKey}"] [data-choice-list="escalationWorkers"] [data-add-choice]')`,
      'the fallback workers list');

    const controls: Array<{ label: string; selector: string; match: string }> = [
      { label: 'escalation enabled', selector: '[data-escalation-enabled]', match: '[data-escalation-enabled]' },
      { label: 'strategy increase effort', selector: '[data-escalation-strategy][value="increase_effort"]', match: '[data-escalation-strategy][value="increase_effort"]' },
      { label: 'strategy fallback list', selector: '[data-escalation-strategy][value="fallback_list"]', match: '[data-escalation-strategy][value="fallback_list"]' },
      { label: 'add fallback', selector: '[data-choice-list="escalationWorkers"] [data-add-choice]', match: '[data-choice-list="escalationWorkers"] [data-add-choice]' },
      { label: 'return to design', selector: '[data-return-design]', match: '[data-return-design]' },
      { label: 'coordinator fallback', selector: '[data-coordinator-fallback]', match: '[data-coordinator-fallback]' },
      { label: 'swarm enabled', selector: '[data-swarm-enabled]', match: '[data-swarm-enabled]' },
      { label: 'maximum parallel workers', selector: '[data-step="maxWorkers"][data-delta="1"]', match: '[data-step="maxWorkers"][data-delta="1"]' },
      { label: 'auto-pick enabled', selector: '[data-autopick-enabled]', match: '[data-autopick-enabled]' },
      { label: 'auto-pick preview', selector: '[data-autopick-preview]', match: '[data-autopick-preview]' },
      { label: 'add department rule', selector: '[data-add-dept-rule]', match: '[data-add-dept-rule]' },
    ];
    let lang: 'en' | 'th' = 'en';
    for (const control of controls) {
      await evaluateInPage(cdp, `(() => {
        const node = document.querySelector(${JSON.stringify(`#deptList [data-dept-card="${deptKey}"] ${control.selector}`)});
        if (!node) return false;
        node.scrollIntoView({ block: 'center' });
        node.focus();
        return document.activeElement === node;
      })()`);
      lang = lang === 'en' ? 'th' : 'en';
      await evaluateInPage(cdp, `window.OrcaApp.setLegacyLanguage(${JSON.stringify(lang)})`);
      await evaluateInPage(cdp, 'new Promise(resolve => setTimeout(resolve, 20))');
      const kept = await evaluateInPage<boolean>(cdp, `(() => {
        const active = document.activeElement;
        const card = document.querySelector(${JSON.stringify(`#deptList [data-dept-card="${deptKey}"]`)});
        return !!active && !!card && card.contains(active) && active.matches(${JSON.stringify(control.match)});
      })()`);
      assert.equal(kept, true, `focus stays on ${control.label} across the language switch`);
    }
    assert.equal(await evaluateInPage<boolean>(cdp, `!!document.querySelector('#deptList [data-dept-card="${deptKey}"]')`), true,
      'the department card survives every language switch');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// Item 283 G2D-P2 fix round 2 chunk A, finding 8 (from the chunk B review):
// `noticeComparisonHtml` added VERSION_CHANGED whenever the profile revision
// changed, so every comparison with listed differences claimed "The values
// shown are the same." Amendment 5 / design section 4 replace that with the
// profile and selection sentences, each stating only its own unchanged value.
test('real Chrome G2 adapter: the conflict notice claims equal values only when the values really are equal (EN and TH)', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the G2 adapter browser evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-adapter-version', ['Version profile', 'Other version profile']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    await setLegacyLanguageForTest(cdp, 'en');
    const target = profiles[0];
    const other = profiles[1];
    const EN_VERSION = 'The saved profile has a new version, but its saved values are unchanged.';
    const TH_VERSION = 'โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน';

    async function reloadAndOpen(): Promise<void> {
      await cdp.send('Page.reload');
      await waitForExpression(
        cdp,
        "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
        'the reloaded OABC shell',
      );
      await openLegacyProfileTab(cdp);
      // q3 shares the language key across reloads; start every comparison
      // block in English before switching to Thai explicitly.
      await setLegacyLanguageForTest(cdp, 'en');
      // With two saved profiles Initial may open either saved target; the
      // comparison cases always open the chosen target by its picker entry.
      await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(target.id)})`);
      await waitForExpression(
        cdp,
        `window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`
          + ` && window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(target.id)}`,
        'the saved profile reopened clean',
      );
    }
    async function saveConflict(): Promise<string> {
      await clickSelector(cdp, '#profileBar [data-profile="save"]');
      await waitForProfileConflict(cdp);
      return evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    }

    // A server save that only rewrites `savedAt` changes the opaque revision but
    // not one visible value: this is the equal newer version and must say so.
    await reloadAndOpen();
    await saveExistingProfile(baseUrl, cookie, target.id, target.name);
    const equalEnglish = await saveConflict();
    assert.match(equalEnglish, /The latest profile values match your draft\./);
    assert.ok(equalEnglish.includes(EN_VERSION), `an equal newer version must state that only the proof changed: ${equalEnglish.slice(0, 400)}`);
    await setLegacyLanguageForTest(cdp, 'th');
    const equalThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(equalThai.includes('ค่าโปรไฟล์ล่าสุดตรงกับฉบับร่างของคุณ'), 'the equal comparison keeps its Thai equal-values line');
    assert.ok(equalThai.includes(TH_VERSION), `the Thai equal newer version must label the proof change: ${equalThai.slice(0, 400)}`);

    // A name-only difference is a real difference, so the equal-values sentence
    // must not appear next to the listed name change.
    await reloadAndOpen();
    await saveExistingProfile(baseUrl, cookie, target.id, 'Server rename');
    const nameEnglish = await saveConflict();
    assert.match(nameEnglish, /The name is different\./);
    assert.equal(nameEnglish.includes(EN_VERSION), false, 'a name difference never claims the shown values are the same');
    await setLegacyLanguageForTest(cdp, 'th');
    const nameThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(nameThai.includes('ชื่อแตกต่างกัน'), 'the Thai comparison lists the name difference');
    assert.equal(nameThai.includes(TH_VERSION), false, 'the Thai name difference never claims equal values');

    // A blocklist-only difference lists both rule sets and is not equal either.
    await reloadAndOpen();
    await patchExistingProfile(baseUrl, cookie, target.id, (profile) => {
      profile.blocked = [{ id: 'srv-rule-1', provider: 'claude', model: 'srv-model-1', effort: 'high', reason: 'srv reason one' }];
    });
    const blocklistEnglish = await saveConflict();
    assert.match(blocklistEnglish, /The blocklist differs\./);
    assert.match(blocklistEnglish, /srv-model-1/);
    assert.equal(blocklistEnglish.includes(EN_VERSION), false, 'a blocklist difference never claims equal values');
    await setLegacyLanguageForTest(cdp, 'th');
    const blocklistThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(blocklistThai.includes('รายการบล็อกแตกต่างกัน'), 'the Thai comparison lists the blocklist difference');
    assert.equal(blocklistThai.includes(TH_VERSION), false, 'the Thai blocklist difference never claims equal values');

    // A department value difference (escalation threshold) is a real difference.
    await reloadAndOpen();
    await patchExistingProfile(baseUrl, cookie, target.id, (profile) => {
      const keys = Object.keys(profile.departments || {});
      assert.ok(keys.length > 0, 'the saved profile must carry a department to patch');
      profile.departments[keys[0]].escalation.failThreshold = 3;
    });
    const departmentEnglish = await saveConflict();
    assert.match(departmentEnglish, /This department differs:/);
    assert.match(departmentEnglish, /Rounds before escalating: your draft 2 · latest 3/,
      `the department comparison shows the actual changed threshold: ${departmentEnglish.slice(0, 600)}`);
    assert.equal(departmentEnglish.includes(EN_VERSION), false, 'a department difference never claims equal values');
    await setLegacyLanguageForTest(cdp, 'th');
    const departmentThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(departmentThai.includes('แผนกนี้แตกต่างกัน'), 'the Thai comparison lists the department difference');
    assert.match(departmentThai, /จำนวนรอบก่อนยกระดับ: ฉบับร่างของคุณ 2 · ค่าล่าสุด 3/,
      'the Thai department comparison shows the actual changed threshold');
    assert.equal(departmentThai.includes(TH_VERSION), false, 'the Thai department difference never claims equal values');

    // G2-SEP: a choice list is never flattened into one "/"-joined choice or
    // one comma-joined list, and there is no compact label at all: the old one
    // printed `claude/claude/opus/high` for each item and `.../high, .../medium`
    // for the list. Each choice is its own item with labelled Provider/Agent/
    // Model/Effort fields, and each side of the conflict has its own list. The
    // renderer's slash/newline/placeholder collisions use synthetic values the
    // server would reject; `G2-SEP fix1` in the Node UI suite covers those.
    await setLegacyLanguageForTest(cdp, 'en');
    await reloadAndOpen();
    await patchExistingProfile(baseUrl, cookie, target.id, (profile) => {
      const keys = Object.keys(profile.departments || {});
      assert.ok(keys.length > 0, 'the saved profile must carry a department to patch');
      profile.departments[keys[0]].workers = [
        { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' },
        { provider: 'claude', agent: 'claude', model: 'opus', effort: 'medium' },
      ];
    });
    const choiceEnglish = await saveConflict();
    assert.equal(choiceEnglish.includes('claude/claude/opus/high'), false,
      `no slash-joined choice line survives: ${choiceEnglish.slice(0, 600)}`);
    assert.match(choiceEnglish,
      /Workers\s*Your draft\s*none\s*Latest\s*Provider\s*claude\s*Agent\s*claude\s*Model\s*opus\s*Effort\s*high\s*Provider\s*claude\s*Agent\s*claude\s*Model\s*opus\s*Effort\s*medium/,
      `each choice is its own item with labelled fields: ${choiceEnglish.slice(0, 1000)}`);
    const choiceStructure = await evaluateInPage<{
      departmentName: string;
      lists: number;
      items: number;
      fieldLabels: string[];
      compactLabels: number;
      itemValues: string[][];
    }>(cdp, `(() => {
      const root = document.querySelector('#profileConflict');
      const departmentName = root.querySelector('.profile-conflict-department-name dt');
      const lists = [...root.querySelectorAll('.profile-conflict-choices')];
      const itemValues = lists.map((list) => [...list.querySelectorAll('li')].map(
        (item) => [...item.querySelectorAll('dd')].map((value) => value.textContent)));
      return {
        departmentName: departmentName ? departmentName.textContent : '',
        lists: lists.length,
        items: itemValues.reduce((total, values) => total + values.length, 0),
        fieldLabels: [...root.querySelectorAll('.profile-conflict-field dt')].map((node) => node.textContent),
        compactLabels: root.querySelectorAll('.profile-conflict-choice-label').length,
        itemValues,
      };
    })()`);
    assert.equal(choiceStructure.departmentName, 'Department',
      'the department name is its own labelled field');
    assert.equal(choiceStructure.compactLabels, 0, 'the compact choice label is gone');
    assert.ok(choiceStructure.lists >= 1, `the choice list is a real list (got ${choiceStructure.lists})`);
    assert.equal(choiceStructure.items, 2, 'each choice is its own list item');
    for (const label of ['Provider', 'Agent', 'Model', 'Effort']) {
      assert.ok(choiceStructure.fieldLabels.includes(label), `the choice field ${label} is labelled separately`);
    }
    assert.deepEqual(choiceStructure.itemValues[0],
      [['claude', 'claude', 'opus', 'high'], ['claude', 'claude', 'opus', 'medium']],
      'each choice keeps its own field values in its own item');
    await setLegacyLanguageForTest(cdp, 'th');
    const choiceThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(choiceThai.includes('ผู้ให้บริการ') && choiceThai.includes('เอเจนต์') && choiceThai.includes('โมเดล'),
      'the Thai comparison keeps the labelled fields');
    assert.equal(choiceThai.includes('claude/claude/opus/high'), false,
      'no slash-joined choice line in Thai either');
    const choiceStructureThai = await evaluateInPage<{ itemValues: string[][]; fieldLabels: string[] }>(cdp, `(() => {
      const root = document.querySelector('#profileConflict');
      const lists = [...root.querySelectorAll('.profile-conflict-choices')];
      return {
        itemValues: lists.map((list) => [...list.querySelectorAll('li')].map(
          (item) => [...item.querySelectorAll('dd')].map((value) => value.textContent))),
        fieldLabels: [...root.querySelectorAll('.profile-conflict-field dt')].map((node) => node.textContent),
      };
    })()`);
    assert.deepEqual(choiceStructureThai.itemValues[0],
      [['claude', 'claude', 'opus', 'high'], ['claude', 'claude', 'opus', 'medium']],
      'the Thai comparison keeps the exact field values in their own items');
    for (const label of ['ผู้ให้บริการ', 'เอเจนต์', 'โมเดล']) {
      assert.ok(choiceStructureThai.fieldLabels.includes(label), `the Thai field ${label} is labelled separately`);
    }

    // Review finding 4 / Amendment 5: a profile version-only change plus an
    // Alpha -> Beta selection change gets two independent sentences. The old
    // general "values shown are the same" sentence is gone.
    await setLegacyLanguageForTest(cdp, 'en');
    await activateExistingProfile(baseUrl, cookie, target.id);
    // Restore the target's name first so the opened record and the inspected
    // snapshot use the same visible name, then make a version-only change.
    await saveExistingProfile(baseUrl, cookie, target.id, target.name);
    await reloadAndOpen();
    await saveExistingProfile(baseUrl, cookie, target.id, target.name);
    await activateExistingProfile(baseUrl, cookie, other.id);
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await waitForProfileConflict(cdp);
    const selectionEnglish = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.match(selectionEnglish, /The active profile selection changed\./);
    assert.match(selectionEnglish, /Selection when you acted“Version profile”/);
    assert.match(selectionEnglish, /Latest selection“Other version profile”/);
    assert.match(selectionEnglish, /The saved profile has a new version, but its saved values are unchanged\./);
    assert.equal(selectionEnglish.includes('The version changed. The values shown are the same.'), false,
      'the removed general sentence never appears beside a changed selection');
    assert.equal(selectionEnglish.includes('The active profile selection is unchanged.'), false,
      'a changed selection is never called unchanged');
    await setLegacyLanguageForTest(cdp, 'th');
    const selectionThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(selectionThai.includes('การเลือกโปรไฟล์ที่ใช้งานเปลี่ยนไป'), 'the Thai selection sentence appears');
    assert.ok(selectionThai.includes('โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน'),
      'the Thai profile-version sentence appears');
    assert.equal(selectionThai.includes('รุ่นข้อมูลเปลี่ยน แต่ค่าที่แสดงยังเหมือนเดิม'), false,
      'the removed Thai sentence never appears');

    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 363 build-order piece 1 deferred Chrome cases (design 363-RENDER-SIMPLE):
// PB3 superseded Settings and PB6/P3 browser outcomes on the shipped page.
// ---------------------------------------------------------------------------

test('363 PB3 superseded Settings: fresh follow-up state wins over the old GET and the next Settings save uses it', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for 363 PB3; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-363-pb3', ['PB3 profile']);
    const { cdp, baseUrl, cookie, password } = fx;
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, "(() => { window.OrcaApp.profile.name = 'PB3 saved'; window.OrcaApp.touch(); return true; })()");
    await waitForExpression(cdp, "document.getElementById('dirtyFlag').classList.contains('hidden') === false", 'PB3 dirty draft');
    await clickSelector(cdp, '#legacySurface [data-tab="settings"]');
    await waitForExpression(cdp, "!!document.querySelector('#view [data-settings-form] [name=\"currentPassword\"]')", 'PB3 settings form');
    const staleState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(staleState.status, 200);
    const interceptor = createFetchInterceptor(cdp);
    await interceptor.enable(['*/api/state*', '*/api/profiles*']);
    await evaluateInPage(cdp, "(() => { window.__pb3Load = window.OrcaApp.load(); return true; })()");
    const oldState = await waitPausedG2(interceptor, 0, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'PB3 old pre-Save state GET');
    await evaluateInPage(cdp, "(() => { window.__pb3Save = window.OrcaApp.saveProfile(); return true; })()");
    const savePost = await waitPausedG2(interceptor, oldState + 1, (entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'), 'PB3 Save POST');
    await interceptor.continueAt(savePost);
    const followUp = await waitPausedG2(interceptor, savePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'PB3 follow-up state GET');
    const settingsBefore = await fx.store.getSettings();
    assert.notEqual(staleState.body.settings.coordinatorProvider, 'codex', 'the stale state has the old coordinator baseline');
    assert.notEqual(staleState.body.settings.remoteAccess.mode, 'tailscale-serve', 'the stale state has the old remote mode');
    await fx.store.saveSettings({
      ...settingsBefore,
      coordinatorProvider: 'codex',
      remoteAccess: { ...settingsBefore.remoteAccess, mode: 'tailscale-serve' },
    });
    await interceptor.continueAt(followUp);
    await waitForExpression(
      cdp,
      "document.querySelector('#view [data-settings-form] select[name=\"coordinatorProvider\"]')?.value === 'codex' && document.querySelector('#view input[data-mode][value=\"tailscale-serve\"]')?.checked === true && document.querySelector('#remoteBadge')?.textContent.includes('Tailscale') === true",
      'PB3 fresh follow-up state applied to Settings and badge',
    );
    await waitForExpression(cdp, '!window.OrcaApp.editor.reload.pending', 'PB3 follow-up state settled');
    await interceptor.fulfillAt(oldState, staleState.body, 200);
    await evaluateInPage(cdp, 'window.__pb3Load.then(function() { return true; })');
    assert.equal(
      interceptor.paused.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length,
      2,
      'PB3 issues only the original and follow-up state GETs',
    );
    assert.equal(
      await evaluateInPage<string>(cdp, "document.querySelector('#view [data-settings-form] select[name=\"coordinatorProvider\"]').value"),
      'codex',
      'the late old GET cannot restore the stale coordinator',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#view input[data-mode][value=\"tailscale-serve\"]').checked"),
      true,
      'the late old GET cannot restore the stale remote mode',
    );
    assert.match(await evaluateInPage<string>(cdp, "document.querySelector('#remoteBadge').textContent"), /Tailscale/, 'the badge keeps the fresh server mode');
    await interceptor.disable();
    await replaceText(cdp, '#view [data-settings-form] [name="currentPassword"]', password);
    const requests = fx.requests;
    const settingsPostsBefore = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/settings')).length;
    await clickSelector(cdp, '#view [data-settings-form] button[type="submit"]');
    const settingsSave = await waitForValue('PB3 next Settings save request', async () => {
      const entries = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/settings'));
      return entries.length > settingsPostsBefore ? entries[entries.length - 1] : null;
    });
    await waitForValue('PB3 next Settings save response status', async () => settingsSave.status !== undefined);
    const settingsBody = JSON.parse(settingsSave.postData || '{}');
    assert.equal(settingsBody.coordinatorProvider, 'codex', 'the next Settings save submits the fresh coordinator baseline');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 PB6/P3 browser: held GET and Save overlap in both orders; 400, 409, abort and later edits earn one follow-up with no loop', { timeout: 300_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for 363 PB6/P3; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-363-p3', ['P3 A', 'P3 B']);
    const { cdp, baseUrl, cookie, profiles } = fx;
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    const interceptor = createFetchInterceptor(cdp);
    const resetClean = async (): Promise<void> => {
      await interceptor.disable();
      await evaluateInPage(cdp, 'window.OrcaApp.editor = null; true');
      await evaluateInPage(cdp, 'window.OrcaApp.load().then(() => true)');
      await waitForExpression(
        cdp,
        "window.OrcaApp.profile && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C' && window.OrcaApp.state.profiles.length >= 2",
        'P3 clean editor reset',
      );
    };
    const makeDirty = async (name: string): Promise<void> => {
      await evaluateInPage(cdp, `(() => { window.OrcaApp.profile.name = ${JSON.stringify(name)}; window.OrcaApp.touch(); return true; })()`);
      await waitForExpression(cdp, "document.getElementById('dirtyFlag').classList.contains('hidden') === false", `P3 dirty draft ${name}`);
    };
    const startStateAndSave = async (label: string): Promise<{ preState: number; savePost: number }> => {
      const start = interceptor.paused.length;
      await interceptor.enable(['*/api/state*', '*/api/profiles*']);
      await evaluateInPage(cdp, "(() => { window.__p3Load = window.OrcaApp.load(); return true; })()");
      const preState = await waitPausedG2(interceptor, start, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), `P3 ${label} pre-Save state GET`);
      await evaluateInPage(cdp, "(() => { window.__p3Save = window.OrcaApp.saveProfile(); return true; })()");
      const savePost = await waitPausedG2(interceptor, preState + 1, (entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'), `P3 ${label} Save POST`);
      return { preState, savePost };
    };
    const countStateGetsFrom = (start: number): number => interceptor.paused
      .slice(start)
      .filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length;
    const currentProfileName = (id: string): Promise<string> => evaluateInPage<string>(cdp, `window.OrcaApp.state.profiles.filter(function(item) { return item.id === ${JSON.stringify(id)}; })[0]?.name || ''`);

    // 200 Save-first: follow-up applies fresh Settings; old pre-Save GET is ignored.
    await resetClean();
    const staleBeforeSave = await httpJson(baseUrl, cookie, '/api/state');
    await makeDirty('P3 200-save-first');
    const first = await startStateAndSave('200 save-first');
    await interceptor.continueAt(first.savePost);
    const firstFollow = await waitPausedG2(interceptor, first.savePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'P3 200 save-first follow-up GET');
    assert.equal(countStateGetsFrom(first.savePost + 1), 1, '200 save-first issues one follow-up state GET');
    await interceptor.continueAt(firstFollow);
    await waitForExpression(cdp, '!window.OrcaApp.editor.reload.pending', 'P3 200 save-first follow-up settled');
    await waitForExpression(cdp, `window.OrcaApp.profile && window.OrcaApp.profile.name === 'P3 200-save-first' && window.OrcaApp.state.profiles.some(function(item) { return item.name === 'P3 200-save-first'; })`, 'P3 200 save-first applied');
    await interceptor.fulfillAt(first.preState, staleBeforeSave.body, 200);
    await evaluateInPage(cdp, 'window.__p3Load.then(function() { return true; })');
    assert.equal(await currentProfileName(profiles[0].id), 'P3 200-save-first', 'the old pre-Save GET cannot republish the stale state after 200 save-first');
    assert.equal(countStateGetsFrom(first.savePost + 1), 1, '200 save-first never starts another read');

    // 200 reload-first: pre-Save reply during Save is ignored; Save settlement issues one follow-up.
    await resetClean();
    const staleReloadFirst = await httpJson(baseUrl, cookie, '/api/state');
    await makeDirty('P3 200-reload-first');
    const second = await startStateAndSave('200 reload-first');
    await interceptor.fulfillAt(second.preState, staleReloadFirst.body, 200);
    await evaluateInPage(cdp, 'window.__p3Load.then(function() { return true; })');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft?.name === 'P3 200-reload-first'"), true, 'the pre-Save reply during Save does not restore stale settings/draft');
    await interceptor.continueAt(second.savePost);
    const secondFollow = await waitPausedG2(interceptor, second.savePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'P3 200 reload-first follow-up GET');
    assert.equal(countStateGetsFrom(second.savePost + 1), 1, '200 reload-first issues one follow-up state GET');
    await interceptor.continueAt(secondFollow);
    await waitForExpression(cdp, '!window.OrcaApp.editor.reload.pending', 'P3 200 reload-first follow-up settled');
    await waitForExpression(cdp, `window.OrcaApp.profile && window.OrcaApp.profile.name === 'P3 200-reload-first'`, 'P3 200 reload-first applied');
    assert.equal(countStateGetsFrom(second.savePost + 1), 1, '200 reload-first never loops');

    // 400 failure during an overlapping Save: one follow-up, draft retained, no loop.
    await resetClean();
    await makeDirty('P3 400 draft');
    let start = interceptor.paused.length;
    await interceptor.enable(['*/api/state*', '*/api/profiles*']);
    await evaluateInPage(cdp, "(() => { window.__p3Save = window.OrcaApp.saveProfile(); return true; })()");
    const badSavePost = await waitPausedG2(interceptor, start, (entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'), 'P3 400 Save POST');
    await evaluateInPage(cdp, "(() => { window.__p3DuringLoad = window.OrcaApp.load(); return true; })()");
    const duringState = await waitPausedG2(interceptor, badSavePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'P3 400 during-Save state GET');
    await interceptor.fulfillAt(badSavePost, { error: 'bad request', code: 'INVALID_REQUEST' }, 400);
    const badFollow = await waitPausedG2(interceptor, duringState + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'P3 400 follow-up state GET');
    assert.equal(countStateGetsFrom(badSavePost + 1), 2, '400 overlap has the during-Save read and one follow-up');
    const currentState = await httpJson(baseUrl, cookie, '/api/state');
    await interceptor.fulfillAt(duringState, currentState.body, 200);
    await interceptor.fulfillAt(badFollow, currentState.body, 200);
    await evaluateInPage(cdp, 'window.__p3DuringLoad.then(function() { return true; })');
    await waitForExpression(cdp, '!window.OrcaApp.editor.reload.pending', 'P3 400 follow-up settled');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft && window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name === 'P3 400 draft'", 'P3 400 draft kept');
    assert.equal(countStateGetsFrom(badSavePost + 1), 2, '400 overlap earns no second follow-up');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'D'"), true, '400 keeps the draft dirty');

    // 409 conflict and network abort each issue comparison plus one follow-up, in either reply order.
    for (const outcome of ['409', 'abort'] as const) {
      await resetClean();
      const staleState = await httpJson(baseUrl, cookie, '/api/state');
      await makeDirty(`P3 ${outcome} draft`);
      start = interceptor.paused.length;
      await interceptor.enable(['*/api/state*', '*/api/profiles*']);
      await evaluateInPage(cdp, "(() => { window.__p3Load = window.OrcaApp.load(); return true; })()");
      const preState = await waitPausedG2(interceptor, start, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), `P3 ${outcome} pre-Save GET`);
      await evaluateInPage(cdp, "(() => { window.__p3Save = window.OrcaApp.saveProfile(); return true; })()");
      const savePost = await waitPausedG2(interceptor, preState + 1, (entry) => entry.method === 'POST' && entry.url.endsWith('/api/profiles'), `P3 ${outcome} Save POST`);
      if (outcome === '409') {
        await interceptor.fulfillAt(savePost, { error: 'conflict', code: 'PROFILE_REVISION_CONFLICT' }, 409);
      } else {
        await interceptor.failAt(savePost);
      }
      const compareOrFollow = await waitPausedG2(interceptor, savePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), `P3 ${outcome} comparison GET`);
      const followOrCompare = await waitPausedG2(interceptor, compareOrFollow + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), `P3 ${outcome} follow-up GET`);
      assert.equal(countStateGetsFrom(savePost + 1), 2, `${outcome} has comparison plus one follow-up state read`);
      // Fulfil newer (follow-up) before held older (comparison), then comparison.
      await interceptor.fulfillAt(followOrCompare, staleState.body, 200);
      await interceptor.fulfillAt(compareOrFollow, staleState.body, 200);
      await interceptor.fulfillAt(preState, staleState.body, 200);
      await evaluateInPage(cdp, 'window.__p3Load.then(function() { return true; })');
      await waitForExpression(cdp, "!!document.querySelector('#profileConflict')", `P3 ${outcome} conflict notice`);
      await waitForExpression(cdp, "!window.OrcaApp.editor.reload.pending && window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead === null", `P3 ${outcome} comparison and follow-up settled`);
      assert.equal(countStateGetsFrom(savePost + 1), 2, `${outcome} never loops for another read`);
      assert.equal(await evaluateInPage<string>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name"), `P3 ${outcome} draft`, `${outcome} keeps the user draft`);
    }

    // Later edit before the follow-up reply is not overwritten and starts no new read.
    await resetClean();
    await makeDirty('P3 later-edit saved');
    const later = await startStateAndSave('later edit');
    await interceptor.continueAt(later.savePost);
    const laterFollow = await waitPausedG2(interceptor, later.savePost + 1, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'P3 later-edit follow-up GET');
    await evaluateInPage(cdp, "(() => { window.OrcaApp.profile.name = 'P3 later edit typed'; window.OrcaApp.touch(); return true; })()");
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft && window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name === 'P3 later edit typed'", 'P3 later edit typed');
    await interceptor.continueAt(laterFollow);
    await waitForExpression(cdp, '!window.OrcaApp.editor.reload.pending', 'P3 later-edit follow-up settled');
    await interceptor.continueAt(later.preState);
    await evaluateInPage(cdp, 'window.__p3Load.then(function() { return true; })');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft && window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name === 'P3 later edit typed'", 'P3 later edit kept after follow-up');
    assert.equal(countStateGetsFrom(later.savePost + 1), 1, 'a later edit follow-up earns no further read');
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

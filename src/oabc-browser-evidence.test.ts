import { after, test } from 'node:test';
import { cleanupSuiteTempDir, cleanupSuiteTempDirs, createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  timeoutMs = 45_000,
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
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
  return result.result?.value as T;
}

async function waitForExpression(cdp: CdpClient, expression: string, label: string, timeoutMs = 45_000): Promise<void> {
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
  // A redraw between measuring and pressing moves the control, and the real
  // pointer then lands on its neighbour. Press only once two looks in a row
  // find the control at the same place and on top; give up after 3 seconds.
  let point: { x: number; y: number; hit: boolean } | null = null;
  for (const end = Date.now() + 3_000; ;) {
    const before = point;
    point = await evaluateInPage<{ x: number; y: number; hit: boolean } | null>(cdp, `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return null;
      element.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const top = document.elementFromPoint(x, y);
      return { x, y, hit: !!top && (element.contains(top) || top.contains(element)) };
    })()`);
    if (point && point.hit && before && before.x === point.x && before.y === point.y) break;
    if (Date.now() > end) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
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

/**
 * Writes to the active profile or settings only. The debounced warning refresh
 * is a POST with the profile as its body but writes nothing, so it is the one
 * profile/settings-adjacent request excluded here.
 */
function profileAndSettingsWrites(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter((entry) => {
    if (entry.method !== 'POST' && entry.method !== 'DELETE') return false;
    let pathname: string;
    try {
      pathname = new URL(entry.url, 'http://127.0.0.1').pathname;
    } catch {
      return false;
    }
    if (pathname === '/api/warnings') return false;
    return pathname === '/api/profiles'
      || /^\/api\/profiles\/[^/]+$/.test(pathname)
      || pathname === '/api/active'
      || pathname === '/api/settings';
  });
}

async function waitForProfileConflict(cdp: CdpClient): Promise<void> {
  await waitForExpression(cdp, "!!document.querySelector('#profileConflict')", 'the stale-write conflict notice');
  // Ask the editor, not the text: the notice is Thai unless a test switched it,
  // and its buttons move when the comparison is drawn.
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
      const patterns = (Array.isArray(pattern) ? pattern : [pattern]).map((urlPattern) => ({ urlPattern, requestStage: 'Request' }));
      await cdp.send('Fetch.enable', { patterns });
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
    async disable() {
      active = false;
      passthroughAfter = null;
      try { await cdp.send('Fetch.disable'); } catch { /* already disabled */ }
    },
  };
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

async function openNewTab(browserCdp: CdpClient, port: number, url: string, browserContextId?: string): Promise<{ cdp: CdpClient; targetId: string }> {
  const created = await browserCdp.send('Target.createTarget', { url, ...(browserContextId ? { browserContextId } : {}) }) as { targetId: string };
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

async function startBrokenResponseProxy(upstreamUrl: string, brokenPath: string | string[]): Promise<{ server: Server; url: string }> {
  const upstream = new URL(upstreamUrl);
  const server = createServer((incoming, outgoing) => {
    const upstreamRequest = httpRequest({
      hostname: upstream.hostname,
      port: Number(upstream.port),
      path: incoming.url || '/',
      method: incoming.method,
      headers: { ...incoming.headers, host: upstream.host, origin: upstream.origin },
    }, (upstreamResponse) => {
      const requestPath = new URL(incoming.url || '/', upstreamUrl).pathname;
      const paths = Array.isArray(brokenPath) ? brokenPath : [brokenPath];
      if ((incoming.method === 'POST' || incoming.method === 'DELETE')
          && paths.some((candidate) => candidate.endsWith('/') ? requestPath.startsWith(candidate) : requestPath === candidate)
          && upstreamResponse.statusCode === 200) {
        const chunks: Buffer[] = [];
        upstreamResponse.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        upstreamResponse.on('end', () => {
          const body = Buffer.concat(chunks);
          outgoing.writeHead(200, {
            'content-type': upstreamResponse.headers['content-type'] || 'application/json',
            'cache-control': 'no-store',
            'content-length': String(body.length + 32),
          });
          // Send the complete valid JSON payload but claim more bytes. The
          // server has already committed the write; Chrome sees a live body
          // stream that closes before its declared Content-Length.
          outgoing.end(body);
        });
        return;
      }
      outgoing.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
      upstreamResponse.pipe(outgoing);
    });
    upstreamRequest.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstreamRequest);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string', 'the synthetic response proxy binds a local ephemeral port');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function assertBrowserSessionCookie(cdp: CdpClient, baseUrl: string, expectedCookie: string, label: string): Promise<void> {
  const separator = expectedCookie.indexOf('=');
  assert.ok(separator > 0, `${label}: expected cookie has a name and value`);
  const result = await cdp.send('Network.getAllCookies') as { cookies: Array<{ name: string; value: string; domain: string; path: string }> };
  const hostname = new URL(baseUrl).hostname;
  const matching = result.cookies.filter((cookie) => cookie.name === expectedCookie.slice(0, separator)
    && (cookie.domain === hostname || cookie.domain === `.${hostname}`) && cookie.path === '/');
  assert.equal(matching.length, 1, `${label}: exactly one matching session cookie is in this context`);
  assert.equal(matching[0].value, expectedCookie.slice(separator + 1), `${label}: browser uses the expected session identity`);
}

async function omitNextBrowserProof(cdp: CdpClient, method: 'POST' | 'DELETE', pathSuffix: string, field: string): Promise<void> {
  await evaluateInPage(cdp, `(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if ((init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase() === ${JSON.stringify(method)}
          && new URL(url, location.href).pathname.endsWith(${JSON.stringify(pathSuffix)})) {
        const body = JSON.parse(init.body || '{}');
        delete body[${JSON.stringify(field)}];
        const next = { ...init, body: JSON.stringify(body) };
        window.fetch = original;
        return original(input, next);
      }
      return original(input, init);
    };
    return true;
  })()`);
}

// Item 283 G2 fix round 1: shared synthetic fixture for the new Chrome cases.
// No real Sunday path is read; the options fixtures stay inside DATA_DIR.
interface G2BrowserFixture {
  dataDir: string;
  profileDir: string;
  server: Server;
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

async function startG2BrowserFixture(prefix: string, names: string[]): Promise<G2BrowserFixture> {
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
        models: [{ id: 'opus', efforts: ['high', 'medium'] }, { id: 'sonnet', efforts: ['medium'] }],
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
  let browser: ChromeSession | undefined;
  try {
    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(setup.status, 200, 'the synthetic owner password is accepted');
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);
    const profiles: Array<{ id: string; revision: string; name: string }> = [];
    for (const name of names) profiles.push(await createSavedProfile(baseUrl, cookie, name));
    browser = await launchHeadlessChrome(profileDir);
    const separator = cookie.indexOf('=');
    assert.ok(separator > 0);
    await browser.cdp.send('Network.setCookie', {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(browser.cdp);
    await enablePage(browser.cdp, baseUrl);
    readRecorder.assertNone();
    return {
      dataDir, profileDir, server: started.server, browser, cdp: browser.cdp,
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

test('a browser-evidence fixture startup failure after listen closes the fixture server', async () => {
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

test('real Chrome T11: two editors retain and recover their own stale profile pairs across a restart', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the real profile persistence evidence; set OABC_CHROME_PATH');
    return;
  }

  const dataDir = await createSuiteTempDir('oabc-browser-evidence-data-');
  const profileDir = await createSuiteTempDir('oabc-browser-evidence-chrome-');
  assert.equal(path.resolve(dataDir).startsWith(path.resolve(os.tmpdir())), true, 'DATA_DIR must stay in the OS temp root');
  assert.equal(path.resolve(profileDir).startsWith(path.resolve(os.tmpdir())), true, 'Chrome profile must stay in the OS temp root');

  const password = 'Browser-Evidence-Pass-8841';
  const marker1 = `Evidence-Profile-${Date.now()}-one`;
  const marker2 = `${marker1}-two`;
  const marker3 = `${marker1}-three`;
  const marker4 = `${marker1}-four`;
  const marker5 = `${marker1}-five`;
  const marker5b = `${marker1}-five-b`;
  let server: Server | undefined;
  let browser: ChromeSession | undefined;
  let tab2: CdpClient | undefined;
  let readRecorder: FsReadRecorder | undefined;
  try {
    const store = new Store(dataDir);
    await store.init();

    // All three read-only inputs are synthetic fixtures inside the temporary
    // DATA_DIR. None of the real Sunday files may be opened by this run.
    const fixtureDir = path.join(dataDir, 'sunday-fixtures');
    await mkdir(path.join(fixtureDir, 'readings'), { recursive: true });
    const optionsPath = path.join(fixtureDir, 'departments.json');
    const thresholdsPath = path.join(fixtureDir, 'thresholds.json');
    const latestReadingPath = path.join(fixtureDir, 'readings', 'latest.json');
    assert.notEqual(path.resolve(optionsPath), path.resolve(DEFAULT_OPTIONS_PATH));
    assert.notEqual(path.resolve(thresholdsPath), path.resolve(DEFAULT_SUNDAY_THRESHOLDS_PATH));
    assert.notEqual(path.resolve(latestReadingPath), path.resolve(DEFAULT_SUNDAY_LATEST_READING_PATH));
    await writeFile(optionsPath, JSON.stringify({
      optionsByProvider: {
        claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
        codex: { label: 'Codex', agentIds: ['codex'], models: [{ id: 'gpt-5', efforts: ['low'] }] },
      },
      departments: {
        development: {
          label: 'Development',
          bot: 'Tuesday',
          selected: { agent: 'claude', model: 'opus', effort: 'high' },
          notes: 'fixture only',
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
    const settings = await store.getSettings();
    assert.equal(settings.optionsPath, optionsPath);
    assert.equal(settings.sundayThresholdsPath, thresholdsPath);
    assert.equal(settings.sundayLatestReadingPath, latestReadingPath);

    const cliCalls: string[] = [];
    const cliRunner = createFixtureCliRunner(cliCalls);
    readRecorder = recordRealSundayReads();
    const started = await startServerV2(store, {
      port: 0,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
    });
    server = started.server;
    activeServer = started.server;
    readRecorder.assertNone();
    const baseUrl = `http://${started.host}:${started.port}`;

    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(setup.status, 200, 'a fresh temporary DATA_DIR must accept the synthetic owner password');
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);
    const separator = cookie.indexOf('=');
    assert.ok(separator > 0);

    browser = await launchHeadlessChrome(profileDir);
    const cdp = browser.cdp;
    await cdp.send('Network.setCookie', {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(cdp);
    await enablePage(cdp, baseUrl);
    await openLegacyProfileTab(cdp);

    // 1. Save a profile through the shipped UI and prove it reached the
    //    synthetic DATA_DIR, not just the in-memory editor.
    await renameProfile(cdp, marker1);
    const firstSave = await saveProfile(cdp, requests, saveCount(requests));
    assert.equal(firstSave.method, 'POST');
    assert.equal(firstSave.status, 200, 'the real Save profile click must succeed');
    const profileId = postedProfileId(firstSave);
    assert.match(profileId, /^[a-f0-9-]{36}$/i, 'the save POST body must carry a profile UUID');
    const afterFirstSave = savedById(await savedProfiles(dataDir), profileId);
    assert.equal(afterFirstSave.length, 1, 'exactly one same-ID record is on disk after the first save');
    assert.equal(afterFirstSave[0].name, marker1);
    const stateAfterFirstSave = await (await fetch(`${baseUrl}/api/state`, { headers: { cookie } })).json() as any;
    assert.ok(
      Array.isArray(stateAfterFirstSave.profiles) && stateAfterFirstSave.profiles.some((profile: any) => profile?.name === marker1),
      'the server state must expose the saved profile',
    );
    assert.equal(stateAfterFirstSave.quota?.source, 'sunday-file', 'the synthetic quota fixture must be the source');
    const syncedDepartments = stateAfterFirstSave.departments?.departments;
    assert.ok(Array.isArray(syncedDepartments), 'the synthetic departments fixture must be consumed');
    assert.equal(
      syncedDepartments.filter((entry: any) => entry?.source === 'sunday').length,
      1,
      'the synthetic Sunday department binding must be visible',
    );
    assert.equal(
      syncedDepartments.filter((entry: any) => entry?.source === 'discovered').length,
      1,
      'the fixture bot list must supply the discovered bot',
    );
    readRecorder.assertNone();
    for (const call of cliCalls) {
      assert.match(
        call,
        /^(?:orca (?:bot list --json|account list --json)|tailscale (?:version|status --json|serve status --json|funnel status --json)|cloudflared --version)$/,
        `every CLI call must be a known fixture: ${call}`,
      );
    }

    // 2. Reopen the page: the saved value must come back from disk.
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the reloaded OABC shell',
    );
    await openLegacyProfileTab(cdp);
    await waitForExpression(
      cdp,
      "(() => { const select = document.querySelector('#profileSelect'); return !!select && !select.disabled && select.options.length > 0 && !!select.selectedOptions[0]; })()",
      'the reopened persisted profile picker ready',
    );
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileSelect').selectedOptions[0].textContent"),
      new RegExp(marker1),
      'the reopened page must select the persisted profile',
    );
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), marker1);
    readRecorder.assertNone();

    // 3. A second tab loads the same snapshot.
    const second = await openNewTab(browser.browserCdp, browser.port, `${baseUrl}/index.html`);
    tab2 = second.cdp;
    await tab2.send('Page.enable');
    await tab2.send('Runtime.enable');
    await tab2.send('Network.enable');
    await tab2.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    // The target navigated when it was created; reload it so this tab has its
    // own /api/state revisions and snapshot, exactly like a second editor.
    await tab2.send('Page.reload', { ignoreCache: true });
    await waitForExpression(
      tab2,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the second tab OABC shell',
    );
    await openLegacyProfileTab(tab2);
    assert.equal(await evaluateInPage<string>(tab2, 'window.OrcaApp.profile.name'), marker1);
    readRecorder.assertNone();

    // 4. Edit in tab 1 and save. Tab 2 has no live refresh in the legacy
    //    console, so it keeps the old snapshot until it is reloaded.
    const tab2Requests = recordNetwork(tab2);
    await renameProfile(cdp, marker2);
    const secondSave = await saveProfile(cdp, requests, saveCount(requests));
    assert.equal(secondSave.status, 200);
    assert.equal(postedProfileId(secondSave), profileId, 'tab 1 must POST the same profile id');
    const afterSecondSave = savedById(await savedProfiles(dataDir), profileId);
    assert.equal(afterSecondSave.length, 1, 'the earlier same-ID record must be superseded, not duplicated');
    assert.equal(afterSecondSave[0].name, marker2);
    await delay(1_200);
    assert.equal(
      await evaluateInPage<string>(tab2, 'window.OrcaApp.profile.name'),
      marker1,
      'the second tab must not auto-refresh the legacy profile editor',
    );
    assert.match(
      await evaluateInPage<string>(tab2, "document.querySelector('#profileSelect').selectedOptions[0].textContent"),
      new RegExp(marker1),
    );
    readRecorder.assertNone();

    // 5. Item 283 G1/G2: tab 2 sends the revision it read before tab 1 saved.
    //    The server rejects that stale write with 409, the draft stays, the
    //    notice explains it in EN and TH, and nothing is silently overwritten.
    await renameProfile(tab2, marker3);
    const savesBeforeStale = saveCount(tab2Requests);
    await clickSelector(tab2, '#profileBar [data-profile="save"]');
    const staleSave = await waitForValue('the stale /api/profiles save request', async () => {
      const saves = tab2Requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST');
      if (saves.length <= savesBeforeStale) return null;
      return saves[saves.length - 1];
    });
    await waitForValue('the stale /api/profiles response status', async () => staleSave.status !== undefined);
    assert.equal(staleSave.status, 409, 'a stale tab save must be rejected with 409');
    assert.equal(postedProfileId(staleSave), profileId, 'the stale tab must POST the same profile id');
    const staleSaveBody = JSON.parse(staleSave.postData!) as any;
    assert.equal(typeof staleSaveBody.expectedRevision, 'string', 'the stale tab must prove a revision');
    assert.notEqual(staleSaveBody.expectedRevision, 'create', 'a saved profile is never saved as a new profile');
    await waitForProfileConflict(tab2);
    assert.equal(
      await evaluateInPage<string>(tab2, 'window.OrcaApp.profile.name'),
      marker3,
      'the conflict notice must keep the user draft, not replace it with the server value',
    );
    assert.equal(
      await evaluateInPage<boolean>(tab2, "document.getElementById('dirtyFlag').classList.contains('hidden')"),
      false,
      'the kept draft stays marked as unsaved',
    );
    await setLegacyLanguageForTest(tab2, 'en');
    const conflictEn = await evaluateInPage<string>(tab2, "document.querySelector('#profileConflict').textContent");
    assert.match(conflictEn, /This save was not applied\. Your draft is still here\./, 'EN notice states the save was not applied and the draft is kept');
    assert.match(conflictEn, /Load latest values/, 'EN notice offers loading the latest values');
    assert.equal(thai.test(conflictEn), false, 'the EN conflict notice must not contain Thai');
    await setLegacyLanguageForTest(tab2, 'th');
    const conflictTh = await evaluateInPage<string>(tab2, "document.querySelector('#profileConflict').textContent");
    assert.ok(thai.test(conflictTh), 'TH notice is Thai');
    assert.ok(thai.test(conflictTh), 'TH notice is Thai');
    const afterStaleSave = savedById(await savedProfiles(dataDir), profileId);
    assert.equal(afterStaleSave.length, 1, 'the rejected stale write leaves exactly one same-ID record');
    assert.equal(afterStaleSave[0].name, marker2, 'the rejected stale write never replaces the newer name');
    assert.deepEqual(
      (await savedProfiles(dataDir)).filter((record) => record.id === profileId && record.name === marker3),
      [],
      'the stale tab edit was not persisted',
    );

    // Keyboard reachability: the conflict notice moves focus to the primary
    // recovery action, and Enter on it loads the latest values.
    await waitForExpression(
      tab2,
      "document.activeElement && document.activeElement.getAttribute('data-profile') === 'load-latest'",
      'the Load latest values button focused by keyboard',
    );
    // 200% zoom sanity: a 1280 CSS px viewport rendered at DPR 2.
    await tab2.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 2, mobile: false,
    });
    const zoomedConflict = await evaluateInPage<any>(tab2, `(() => {
      const notice = document.querySelector('#profileConflict');
      const actions = notice && notice.querySelector('.profile-conflict-actions');
      const buttons = notice ? Array.from(notice.querySelectorAll('button')) : [];
      if (!notice || !actions) return { ok: false };
      const noticeRect = notice.getBoundingClientRect();
      const actionsRect = actions.getBoundingClientRect();
      return {
        ok: window.innerWidth === 1280 && noticeRect.width > 0 && noticeRect.height > 0 &&
          noticeRect.left >= -1 && noticeRect.right <= window.innerWidth + 1 &&
          actionsRect.left >= -1 && actionsRect.right <= window.innerWidth + 1 &&
          buttons.length === 2 && buttons.every((button) => {
            const rect = button.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && rect.right <= window.innerWidth + 1;
          }),
        width: noticeRect.width,
      };
    })()`);
    assert.equal(zoomedConflict.ok, true, `the conflict notice must stay readable and clickable at a 1280 CSS px viewport scaled 200% (${JSON.stringify(zoomedConflict)})`);
    await tab2.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await waitForExpression(
      tab2,
      "document.activeElement && document.activeElement.getAttribute('data-profile') === 'load-latest'",
      'the Load latest values button still focused after zoom',
    );
    // Real keyboard activation, not a DOM click.
    await pressEnter(tab2);
    const afterFirstLoad = await waitForValue('the first keyboard Load latest to settle', async () => {
      return evaluateInPage<string>(tab2!, `(() => {
        if (document.querySelector('#modalRoot .modal')) return 'modal';
        const view = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
        if (!view.pendingRead && view.notice.kind === 'R') return 'comparison';
        return '';
      })()`);
    });
    if (afterFirstLoad === 'comparison') {
      await clickSelector(tab2, '#profileConflict [data-profile="load-latest"]');
      await waitForExpression(tab2, "!!document.querySelector('#modalRoot .modal')", 'the explicit discard confirmation');
    }
    await clickSelector(tab2, '#modalRoot .modal .modal-actions button.danger');
    await waitForExpression(
      tab2,
      `!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === ${JSON.stringify(marker2)}`,
      'the latest values after pressing Enter on Load latest values',
    );
    assert.equal(
      await evaluateInPage<boolean>(tab2, "document.getElementById('dirtyFlag').classList.contains('hidden')"),
      true,
      'loading the latest values clears the dirty marker for the replaced draft',
    );
    assert.equal(
      savedById(await savedProfiles(dataDir), profileId)[0].name,
      marker2,
      'loading the latest values never writes the abandoned stale draft',
    );
    // A new save now proves the revision adopted from the latest read.
    await renameProfile(tab2, marker4);
    const fourthSave = await saveProfile(tab2, tab2Requests, saveCount(tab2Requests));
    assert.equal(fourthSave.status, 200, 'a save after Load latest values must succeed');
    assert.equal(savedById(await savedProfiles(dataDir), profileId)[0].name, marker4);

    // 6. Activate conflict: tab 1 is still on marker2. Recover it first, then
    //    let tab 2 activate a different profile, so tab 1's profile revision is
    //    current while its active-selection token is stale.
    const otherName = `${marker1}-other`;
    const otherDraftResponse = await fetch(`${baseUrl}/api/profiles/new`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: otherName }),
    });
    assert.equal(otherDraftResponse.status, 200, 'the synthetic second profile draft is accepted');
    const otherDraft = (await otherDraftResponse.json() as any).profile;
    const otherSaveResponse = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ ...otherDraft, name: otherName, expectedRevision: 'create' }),
    });
    assert.equal(otherSaveResponse.status, 200, 'the synthetic second profile is saved with the create marker');
    const otherId = ((await otherSaveResponse.json() as any).profile as any).id as string;
    assert.match(otherId, /^[a-f0-9-]{36}$/i);

    const tab1SavesBefore = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    const tab1StaleSave = await waitForValue('the first tab stale save request', async () => {
      const saves = requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST');
      if (saves.length <= tab1SavesBefore) return null;
      return saves[saves.length - 1];
    });
    await waitForValue('the first tab stale save response', async () => tab1StaleSave.status !== undefined);
    assert.equal(tab1StaleSave.status, 409, 'tab 1 is stale too until it loads latest');
    await waitForProfileConflict(cdp);
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(
      cdp,
      `!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === ${JSON.stringify(marker4)}`,
      'tab 1 loaded the latest values',
    );

    // Tab 2 learns the new profile from state, opens it (leaving profile A's
    // revision untouched) and activates it.
    await evaluateInPage<boolean>(tab2, 'window.OrcaApp.load()');
    await waitForExpression(tab2, `window.OrcaApp.state.profiles.some((p) => p.id === ${JSON.stringify(otherId)})`, 'tab 2 state with the second profile');
    await evaluateInPage<boolean>(tab2, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(otherId)}); return window.OrcaApp.profile.id === ${JSON.stringify(otherId)}; })()`);
    await waitForExpression(tab2, `window.OrcaApp.profile.id === ${JSON.stringify(otherId)}`, 'tab 2 editing the second profile');

    const tab2ActiveBefore = profileRequests(tab2Requests, 'POST', '/api/active').length;
    await clickSelector(tab2, '#profileBar [data-profile="activate"]');
    const tab2Activate = await waitForValue('tab 2 activate request', async () => {
      const calls = profileRequests(tab2Requests, 'POST', '/api/active');
      return calls.length > tab2ActiveBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('tab 2 activate response', async () => tab2Activate.status !== undefined);
    assert.equal(tab2Activate.status, 200, 'tab 2 activates with current revisions');
    const tab2ActivateBody = JSON.parse(tab2Activate.postData!) as any;
    assert.equal(typeof tab2ActivateBody.expectedRevision, 'string', 'Activate sends the profile revision');
    assert.equal(typeof tab2ActivateBody.expectedActiveRevision, 'string', 'Activate sends the active-selection revision');

    const tab1ActiveBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const tab1StaleActivate = await waitForValue('tab 1 stale activate request', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > tab1ActiveBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('tab 1 stale activate response', async () => tab1StaleActivate.status !== undefined);
    assert.equal(tab1StaleActivate.status, 409, 'stale Activate is rejected with 409');
    await waitForProfileConflict(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /This Activate request did not change the active selection/,
      'the Activate conflict says the selection was not changed',
    );
    assert.equal(
      await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'),
      marker4,
      'the Activate conflict keeps the draft open',
    );
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the cleared Activate conflict');
    const tab1RetryBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const tab1RetryActivate = await waitForValue('tab 1 activate retry request', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > tab1RetryBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('tab 1 activate retry response', async () => tab1RetryActivate.status !== undefined);
    assert.equal(tab1RetryActivate.status, 200, 'Activate succeeds after loading the latest selection');

    // 7. Restart case: a fresh Store has a new in-memory revision key, so every
    //    open editor is stale. The same notice must keep the draft and recover.
    await evaluateInPage<boolean>(tab2, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profileId)}); return window.OrcaApp.profile.id === ${JSON.stringify(profileId)}; })()`);
    await waitForExpression(tab2, `window.OrcaApp.profile.id === ${JSON.stringify(profileId)}`, 'tab 2 back on the first profile');
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    activeServer = undefined;
    await delay(200);
    const restartedStore = new Store(dataDir);
    await restartedStore.init();
    const restarted = await startServerV2(restartedStore, {
      port: started.port,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
    });
    server = restarted.server;
    activeServer = restarted.server;
    assert.equal(restarted.port, started.port, 'the restarted server must keep the same port for the open tabs');

    // T11: the first Activate after a restart uses the pre-restart pair. The
    // comparison shows identical visible data, Keep sends nothing and the
    // reviewed Activate succeeds with the inspected pair.
    const restartActivateBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const restartActivate = await waitForValue('the first post-restart Activate', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > restartActivateBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('the first post-restart Activate response', async () => restartActivate.status !== undefined);
    assert.equal(restartActivate.status, 409, 'the first Activate after a restart conflicts on the stale proof');
    await waitForProfileConflict(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    const restartComparison = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.match(restartComparison, /The latest profile values match your draft\./,
      'the restart comparison shows identical visible data without hiding the conflict');
    await waitForExpression(
      cdp,
      "(() => { const el = document.querySelector('#profileConflict [data-profile=\"keep-draft\"]'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()",
      'the first editor Keep button is painted',
    );
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'",
      'the first editor keeps the reviewed draft after the restart');
    const restartReviewedBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileConflict [data-profile="review-activate"]');
    const restartReviewed = await waitForValue('the reviewed post-restart Activate', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > restartReviewedBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('the reviewed post-restart Activate response', async () => restartReviewed.status !== undefined);
    assert.equal(restartReviewed.status, 200, 'the reviewed Activate after Keep succeeds');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the cleared reviewed Activate notice');

    await renameProfile(tab2, marker5);
    const restartSavesBefore = saveCount(tab2Requests);
    await clickSelector(tab2, '#profileBar [data-profile="save"]');
    const restartSave = await waitForValue('the post-restart stale save request', async () => {
      const saves = tab2Requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST');
      return saves.length > restartSavesBefore ? saves[saves.length - 1] : null;
    });
    await waitForValue('the post-restart stale save response', async () => restartSave.status !== undefined);
    assert.equal(restartSave.status, 409, 'every open editor is stale after a restart');
    await waitForProfileConflict(tab2);
    await setLegacyLanguageForTest(tab2, 'en');
    assert.match(
      await evaluateInPage<string>(tab2, "document.querySelector('#profileConflict').textContent"),
      /This save was not applied/, 'the notice explains the rejected save and the kept draft',
    );
    assert.equal(
      await evaluateInPage<string>(tab2, 'window.OrcaApp.profile.name'),
      marker5,
      'the post-restart conflict keeps the draft',
    );

    // T11 Keep recovery in the second editor: Keep sends nothing, then the
    // reviewed Save proves the inspected revision and succeeds.
    await waitForExpression(
      tab2,
      "(() => { const el = document.querySelector('#profileConflict [data-profile=\"keep-draft\"]'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()",
      'the second editor Keep button is painted',
    );
    await clickSelector(tab2, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(tab2, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'",
      'the second editor keeps the reviewed draft');
    const reviewedSavesBefore = saveCount(tab2Requests);
    await clickSelector(tab2, '#profileConflict [data-profile="review-save"]');
    const reviewedSave = await waitForValue('the reviewed post-restart Save', async () => {
      const saves = tab2Requests.filter((item) => item.url.endsWith('/api/profiles') && item.method === 'POST');
      return saves.length > reviewedSavesBefore ? saves[saves.length - 1] : null;
    });
    await waitForValue('the reviewed post-restart Save response', async () => reviewedSave.status !== undefined);
    assert.equal(reviewedSave.status, 200, 'the reviewed Save after Keep succeeds with the inspected revision');
    await waitForExpression(tab2, "!document.querySelector('#profileConflict')", 'the cleared reviewed Save notice');
    assert.equal(savedById(await savedProfiles(dataDir), profileId)[0].name, marker5,
      'the reviewed Save persists the kept draft');
    await renameProfile(tab2, marker5b);
    const postRestartSave = await saveProfile(tab2, tab2Requests, saveCount(tab2Requests));
    assert.equal(postRestartSave.status, 200, 'a save after the restart recovery succeeds');
    assert.equal(savedById(await savedProfiles(dataDir), profileId)[0].name, marker5b);

    // 8. Delete conflict: tab 1's token is still the pre-restart revision, so the
    //    stale Delete is refused with 409 and the profile stays on disk. After
    //    loading latest, Delete succeeds.
    const deletesBefore = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(profileId)}`).length;
    await clickDeleteConfirm(cdp);
    const staleDelete = await waitForValue('the stale delete request', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(profileId)}`);
      return calls.length > deletesBefore ? calls[calls.length - 1] : null;
    });
    await waitForValue('the stale delete response', async () => staleDelete.status !== undefined);
    assert.equal(staleDelete.status, 409, 'a stale Delete is rejected with 409');
    const staleDeleteBody = JSON.parse(staleDelete.postData!) as any;
    assert.equal(typeof staleDeleteBody.expectedRevision, 'string', 'Delete sends the profile revision');
    assert.equal(typeof staleDeleteBody.expectedActiveRevision, 'string', 'Delete sends the active-selection revision');
    await waitForProfileConflict(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /delete was not applied/i,
      'the Delete conflict says the profile was not removed',
    );
    assert.equal(
      savedById(await savedProfiles(dataDir), profileId)[0].name,
      marker5b,
      'the rejected stale Delete leaves the profile on disk',
    );
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the cleared Delete conflict');
    const deleteBeforeRetry = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(profileId)}`).length;
    await clickDeleteConfirm(cdp);
    const retriedDelete = await waitForValue('the delete retry request', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(profileId)}`);
      return calls.length > deleteBeforeRetry ? calls[calls.length - 1] : null;
    });
    await waitForValue('the delete retry response', async () => retriedDelete.status !== undefined);
    assert.equal(retriedDelete.status, 200, 'Delete succeeds after loading the latest revisions');
    assert.deepEqual(
      savedById(await savedProfiles(dataDir), profileId),
      [],
      'the successful Delete removes the profile from disk',
    );
    readRecorder.assertNone();
  } finally {
    const teardownFailures: string[] = [];
    // A read attempted anywhere in the flow is a hard failure even when the
    // code under test swallowed the guard's refusal.
    try {
      readRecorder?.assertNone();
    } catch (error) {
      teardownFailures.push(error instanceof Error ? error.message : String(error));
    }
    tab2?.close();
    if (browser) {
      browser.cdp.close();
      browser.browserCdp.close();
      const child = browser.child;
      const stop = await browser.close().catch(() => ({ stopped: false, exited: false }));
      if (testChildExitedBeforeStop(child)) {
        teardownFailures.push('headless Chrome exited unexpectedly before teardown');
      }
      if (stop.stopped) {
        browser = undefined;
      } else {
        teardownFailures.push('headless Chrome did not exit');
      }
    } else if (activeChromeChild) {
      // Launch threw before a ChromeSession was returned: tear down the tracked
      // child through the same memoized stop.
      const child = activeChromeChild;
      const stop = await stopTestChild(child).catch(() => ({ stopped: false, exited: false }));
      if (testChildExitedBeforeStop(child)) {
        teardownFailures.push('headless Chrome exited unexpectedly before teardown');
      }
      if (!stop.stopped) teardownFailures.push('headless Chrome did not exit after a failed launch');
    }
    activeChromeChild = undefined;
    if (server?.listening) {
      teardownFailures.push(...await closeFixtureServer(server));
    }
    server = undefined;
    activeServer = undefined;
    readRecorder?.restore();
    readRecorder = undefined;
    // Try each removal once, even when exit is still pending; failures only warn.
    await cleanupSuiteTempDir(profileDir);
    await cleanupSuiteTempDir(dataDir);
    if (teardownFailures.length > 0) throw new Error(teardownFailures.join('; '));
  }
});

test('real Chrome proves captured tokens, conflict ownership, explicit overwrite and unchanged files', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the G2 conflict evidence; set OABC_CHROME_PATH');
    return;
  }

  const dataDir = await createSuiteTempDir('oabc-g2-review-data-');
  const profileDir = await createSuiteTempDir('oabc-g2-review-chrome-');
  let server: Server | undefined;
  let browser: ChromeSession | undefined;
  let readRecorder: FsReadRecorder | undefined;
  try {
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
          models: [
            { id: 'opus', efforts: ['high'] },
            { id: 'sonnet', efforts: ['high', 'medium'] },
            { id: 'haiku', efforts: ['low'] },
          ],
        },
      },
      departments: {},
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
    readRecorder = recordRealSundayReads();
    const started = await startServerV2(store, {
      port: 0,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
    });
    server = started.server;
    activeServer = started.server;
    const baseUrl = `http://${started.host}:${started.port}`;

    const password = 'G2-Review-Pass-7732';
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
    const separator = cookie.indexOf('=');
    assert.ok(separator > 0);

    const profileA = await createSavedProfile(baseUrl, cookie, 'Review A');
    const profileB = await createSavedProfile(baseUrl, cookie, 'Review B');

    browser = await launchHeadlessChrome(profileDir);
    const cdp = browser.cdp;
    await cdp.send('Network.setCookie', {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(cdp);
    await enablePage(cdp, baseUrl);
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profileA.id)}); return window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}`, 'the first review profile');

    const stateBefore = await httpJson(baseUrl, cookie, '/api/state');
    const baseRevision = (stateBefore.body.profiles as any[]).find((entry) => entry.id === profileA.id).revision as string;

    // -----------------------------------------------------------------
    // T1: one press gives at most one write. A held Save blocks a second
    // press with BUSY; releasing it stores the draft and shows the Save
    // result. A later external write makes the next Save conflict.
    // -----------------------------------------------------------------
    const saveInterceptor = createFetchInterceptor(cdp);
    await saveInterceptor.enable('*/api/profiles');
    await renameProfile(cdp, 'queued-one');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the first paused save', async () => saveInterceptor.paused[0] || null);
    assert.equal(
      JSON.parse(saveInterceptor.paused[0].postData!).expectedRevision,
      baseRevision,
      'the held Save carries the revision observed at click time',
    );
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await delay(400);
    assert.equal(saveInterceptor.paused.length, 1, 'a second press while the write is held sends no second write');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice')?.textContent || ''"),
      /Wait for the current action to finish/,
      'the second press answers BUSY',
    );
    await saveInterceptor.continueAt(0);
    await waitForExpression(
      cdp,
      "!!document.querySelector('#profileActionNotice') && document.querySelector('#profileActionNotice').textContent.includes('If this profile is the active one')",
      'the Save result',
    );
    await saveInterceptor.disable();

    // Another client writes the same id, then this editor saves its stale
    // displayed proof: 409, a comparison, and the draft kept.
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-one');
    await renameProfile(cdp, 'queued-two');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'queued-two', 'the conflicted draft is kept');
    const reviewedFirst = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected');
    assert.equal(reviewedFirst.target.profile.name, 'external-one', 'the conflict compares against the concurrent write');

    // -----------------------------------------------------------------
    // T4: Keep my draft is a two-step explicit overwrite. No request is sent
    // on the first click, Settings reload and picker navigation keep the
    // draft/notice, and a concurrent write after the review forces a fresh
    // 409 and a fresh decision.
    // -----------------------------------------------------------------
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict [data-profile=\"review-save\"]')", 'the explicit overwrite decision');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict [data-profile=\"review-save\"]').textContent"),
      /Save my draft over the latest version/,
    );
    const savesBeforeDecision = saveCount(requests);
    await evaluateInPage<boolean>(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'queued-two'", 'the conflict draft after a Settings reload');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profileB.id)}); return window.OrcaApp.profile.id === ${JSON.stringify(profileB.id)}; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileB.id)}`, 'the other profile while the notice is retained');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profileA.id)}); return window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}; })()`);
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'queued-two'", 'the restored conflict draft');
    assert.equal(saveCount(requests), savesBeforeDecision, 'Keep my draft and navigation send no write');

    const reviewedRevision = reviewedFirst.target.revision;
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-two');
    await saveInterceptor.enable('*/api/profiles');
    await clickSelector(cdp, '#profileConflict [data-profile="review-save"]');
    const overwritePaused = await waitForValue('the explicit overwrite save', async () => saveInterceptor.paused[1] || null);
    assert.equal(
      JSON.parse(overwritePaused.postData!).expectedRevision,
      reviewedRevision,
      'the explicit overwrite uses the reviewed snapshot token, not a newer cache revision',
    );
    await saveInterceptor.continueAt(1);
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict')", 'a fresh conflict after a later write');
    const freshReview = await waitForValue('the fresh compared snapshot', async () => {
      const inspected = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected');
      return inspected && inspected.target && inspected.target.present
        && inspected.target.profile.name === 'external-two' ? inspected : null;
    });
    assert.equal(freshReview.target.profile.name, 'external-two',
      'the fresh decision reviews the concurrent write that happened after the first snapshot');
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await clickSelector(cdp, '#profileConflict [data-profile="review-save"]');
    await waitForValue('the second explicit overwrite save', async () => saveInterceptor.paused[2] || null);
    await saveInterceptor.continueAt(2);
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the resolved overwrite conflict');
    assert.equal(
      savedById(await savedProfiles(dataDir), profileA.id)[0].name,
      'queued-two',
      'the explicit overwrite is what persists the kept draft',
    );
    await saveInterceptor.disable();

    // -----------------------------------------------------------------
    // High 2: a slow comparison read must not touch another editor.
    // Create a conflict, pause Load latest's state read, switch to B, edit B,
    // then release: B and its edit must survive.
    // -----------------------------------------------------------------
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-two');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    const stateInterceptor = createFetchInterceptor(cdp);
    await stateInterceptor.enable('*/api/state*');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('the paused recovery state read', async () => stateInterceptor.paused[0] || null);
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.dirty = false;
      window.OrcaApp.switchProfile(${JSON.stringify(profileB.id)});
      window.OrcaApp.profile.name = 'B edited during recovery';
      window.OrcaApp.touch();
      return window.OrcaApp.profile.id === ${JSON.stringify(profileB.id)};
    })()`);
    await stateInterceptor.continueAt(0);
    await delay(700);
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.id'), profileB.id, 'a late recovery read never replaces the new editor');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'B edited during recovery', 'edits made after the stale response request survive');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#profileConflict')"), false, 'a late recovery read never attaches its conflict to another editor');
    await stateInterceptor.disable();

    // Reset to A with a fresh controller and state read, then prove a stale
    // Activate changes neither the profile file nor active-profile.json.
    await evaluateInPage<boolean>(cdp, 'window.OrcaApp.editor = null; true');
    await evaluateInPage<boolean>(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, `window.OrcaApp.state.profiles.some((p) => p.id === ${JSON.stringify(profileA.id)})`, 'the reloaded profile list');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profileA.id)}); return window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)} && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`, 'the clean first profile after the reset');
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-three');
    const recordsBeforeActivate = await savedProfiles(dataDir);
    const profileFile = path.join(dataDir, 'profiles', savedFileFor(recordsBeforeActivate, profileA.id).file);
    const profileBytesBefore = await readFile(profileFile);
    const activeFile = path.join(dataDir, 'active-profile.json');
    const activeBytesBefore = fs.existsSync(activeFile) ? await readFile(activeFile) : null;
    const savesBeforeActivate = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const staleActivate = await waitForValue('the stale activate request', async () => {
      const calls = requests.filter((item) => item.url.endsWith('/api/active') && item.method === 'POST');
      return calls.length ? calls[calls.length - 1] : null;
    });
    await waitForValue('the stale activate response', async () => staleActivate.status !== undefined);
    assert.equal(staleActivate.status, 409, 'a stale Activate is rejected');
    assert.equal(saveCount(requests), savesBeforeActivate, 'a clean stale Activate sends no implicit Save');
    assert.deepEqual(await readFile(profileFile), profileBytesBefore, 'a stale Activate leaves the profile file byte-identical');
    const activeBytesAfter = fs.existsSync(activeFile) ? await readFile(activeFile) : null;
    assert.deepEqual(activeBytesAfter, activeBytesBefore, 'a stale Activate leaves active-profile.json byte-identical');
    await waitForProfileConflict(cdp);

    // Low 8: real keyboard on the focused recovery action, and a scaled
    // 1280 CSS px viewport that still fits the notice.
    await waitForExpression(cdp, "document.activeElement && document.activeElement.getAttribute('data-profile') === 'load-latest'", 'the focused Load latest button');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 2, mobile: false,
    });
    const zoomGeometry = await evaluateInPage<any>(cdp, `(() => {
      const notice = document.querySelector('#profileConflict');
      const actions = notice && notice.querySelector('.profile-conflict-actions');
      if (!notice || !actions) return { ok: false };
      const viewport = window.innerWidth;
      const nr = notice.getBoundingClientRect();
      const ar = actions.getBoundingClientRect();
      const buttons = Array.from(notice.querySelectorAll('button')).map((button) => button.getBoundingClientRect());
      return {
        ok: viewport === 1280 && nr.width > 0 && nr.right <= viewport + 1 && nr.left >= -1 &&
          ar.right <= viewport + 1 && buttons.length === 2 &&
          buttons.every((rect) => rect.width > 0 && rect.height > 0 && rect.right <= viewport + 1),
        viewport,
      };
    })()`);
    assert.equal(zoomGeometry.ok, true, `the conflict notice must fit at a 1280 CSS px viewport scaled 200% (${JSON.stringify(zoomGeometry)})`);
    // Round 2: the same notice must reflow inside a 640 CSS px viewport with
    // both actions reachable, not only at the desktop width.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 640, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    const reflowGeometry = await evaluateInPage<any>(cdp, `(() => {
      const notice = document.querySelector('#profileConflict');
      const actions = notice && notice.querySelector('.profile-conflict-actions');
      if (!notice || !actions) return { ok: false };
      const viewport = window.innerWidth;
      const nr = notice.getBoundingClientRect();
      const buttons = Array.from(notice.querySelectorAll('button')).map((button) => button.getBoundingClientRect());
      return {
        ok: viewport === 640 && nr.width > 0 && nr.left >= -1 && nr.right <= viewport + 1 &&
          buttons.length === 2 && buttons.every((rect) => rect.width > 0 && rect.height > 0 &&
            rect.left >= -1 && rect.right <= viewport + 1),
        viewport, right: nr.right, buttons: buttons.length,
      };
    })()`);
    assert.equal(reflowGeometry.ok, true, `the conflict notice must reflow at a 640 CSS px viewport (${JSON.stringify(reflowGeometry)})`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await waitForExpression(cdp, "document.activeElement && document.activeElement.getAttribute('data-profile') === 'load-latest'", 'the focused Load latest button after zoom');
    await pressEnter(cdp);
    await waitForExpression(cdp, "!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'external-three'", 'real Enter on Load latest values');
    // Finding 8: the notice and its focused button disappear with the
    // successful Load latest, so focus moves to the reopened editor title.
    await waitForExpression(cdp, "document.activeElement && document.activeElement.id === 'profileEditorTitle'", 'focus on the reopened editor after Load latest');

    // Same-server stale Delete before any restart.
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-four');
    const recordsBeforeDelete = await savedProfiles(dataDir);
    const deleteFile = path.join(dataDir, 'profiles', savedFileFor(recordsBeforeDelete, profileA.id).file);
    const deleteBytesBefore = await readFile(deleteFile);
    await clickDeleteConfirm(cdp);
    const staleDelete = await waitForValue('the same-server stale delete request', async () => {
      const calls = requests.filter((item) => item.method === 'DELETE' && item.url.endsWith(`/api/profiles/${encodeURIComponent(profileA.id)}`));
      return calls.length ? calls[calls.length - 1] : null;
    });
    await waitForValue('the same-server stale delete response', async () => staleDelete.status !== undefined);
    assert.equal(staleDelete.status, 409, 'a same-server stale Delete is rejected');
    assert.deepEqual(await readFile(deleteFile), deleteBytesBefore, 'the rejected Delete leaves the profile file unchanged');
    assert.equal(savedById(await savedProfiles(dataDir), profileA.id)[0].name, 'external-four', 'the concurrent name survives');
    await waitForProfileConflict(cdp);
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /delete was not applied/i,
    );

    // Restart recovery through the same explicit Keep my draft decision.
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the resolved delete conflict');
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    activeServer = undefined;
    await delay(200);
    const restartedStore = new Store(dataDir);
    await restartedStore.init();
    const restarted = await startServerV2(restartedStore, {
      port: started.port,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
    });
    server = restarted.server;
    activeServer = restarted.server;
    await renameProfile(cdp, 'restart-draft');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /This save was not applied/,
    );
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await clickSelector(cdp, '#profileConflict [data-profile="review-save"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the restart overwrite resolution');
    assert.equal(
      savedById(await savedProfiles(dataDir), profileA.id)[0].name,
      'restart-draft',
      'the explicit overwrite works after a restart with a new revision key',
    );

    // -----------------------------------------------------------------
    // High 2 (round 2): a held Load latest read is dropped whole when the same
    // editor is edited or "Keep my draft" is chosen while it is in flight. The
    // edit and the overwrite decision survive, and no newer server snapshot is
    // adopted by the late response.
    // -----------------------------------------------------------------
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-five');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    const heldRecovery = createFetchInterceptor(cdp);
    await heldRecovery.enable('*/api/state*');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('the held Load latest read', async () => heldRecovery.paused[0] || null);
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'", 'the overwrite decision while the read is held');
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.profile.name = 'kept while loading';
      window.OrcaApp.touch();
      return true;
    })()`);
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-six');
    await heldRecovery.continueAt(0);
    await delay(900);
    // Round 3: the dropped result changes neither the draft nor the notice: it
    // adds no text, keeps the same decision and never adopts a newer snapshot.
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'kept while loading', 'an edit made while Load latest is held survives');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'"), true, 'the overwrite decision made while loading survives');
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#profileConflict').textContent.includes('Load the latest values again')"),
      false,
      'the dropped read adds no notice text',
    );
    assert.equal(
      await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.profile.name'),
      'external-five',
      'the dropped read never installs a newer reviewed snapshot',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#profileConflict')"), true, 'the dropped read never dismisses the conflict');
    await heldRecovery.disable();
    // The same editor still recovers explicitly, and the successful Load latest
    // hands focus to the reopened editor instead of <body>.
    await clickSelector(cdp, '#profileConflict [data-profile="back-to-comparison"]');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.profile.name === 'external-six'", 'the fresh comparison after a dropped read');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the explicit discard confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'external-six'", 'the explicit Load latest after a dropped read');
    await waitForExpression(cdp, "document.activeElement && document.activeElement.id === 'profileEditorTitle'", 'focus on the reopened editor after Load latest');

    // -----------------------------------------------------------------
    // Medium 6 (round 2): the Delete comparison shows the changed department
    // values, the full blocklist with reasons and Thai labels, and a draft edit
    // redraws the comparison while the conflict is open.
    // -----------------------------------------------------------------
    const reviewDepartment = (workerModel: string, workerEffort: string) => ({
      workers: [{ provider: 'claude', agent: 'claude', model: workerModel, effort: workerEffort }],
      reviewersEnabled: true,
      reviewers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      escalation: {
        enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort',
        maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [],
      },
      coordinatorFallback: false,
      swarm: { enabled: true, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
      autoPick: { enabled: false },
      blocked: [],
    });
    const evidenceRule = (prefix: string, index: number) => ({
      id: `${prefix}-${index}`,
      provider: 'claude',
      model: `${prefix}-model-${index}`,
      effort: 'high',
      reason: `${prefix}-reason-${index}`,
    });
    const savedRules = Array.from({ length: 6 }, (_, index) => evidenceRule('srv', index));
    const draftRules = Array.from({ length: 6 }, (_, index) => evidenceRule('draft', index));
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.dirty = false;
      window.OrcaApp.switchProfile(${JSON.stringify(profileB.id)});
      return window.OrcaApp.profile.id === ${JSON.stringify(profileB.id)};
    })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileB.id)}`, 'the second profile before the department conflict');
    // The other writer adds one department and a six-rule blocklist. The editor
    // this time has never saved, so no lineage entry can mask a picker-cache
    // revision: the Delete proof must be the displayed snapshot itself.
    await patchExistingProfile(baseUrl, cookie, profileB.id, (profile) => {
      profile.departments = { dept_review_02: reviewDepartment('sonnet', 'medium') };
      profile.blocked = savedRules;
    });
    const patchedState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(patchedState.status, 200, 'the patched state must be readable');
    const patchedProfile = (patchedState.body.profiles as any[]).find((entry) => entry.id === profileB.id);
    assert.ok(patchedProfile, 'the patched profile must be listed');
    const departmentKey = Object.keys(patchedProfile.departments || {})[0];
    assert.ok(departmentKey, 'the server department key must be known');
    const serverRules = JSON.parse(JSON.stringify(patchedProfile.blocked)) as any[];
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.profile.departments = { ${JSON.stringify(departmentKey)}: ${JSON.stringify(reviewDepartment('opus', 'high'))} };
      window.OrcaApp.profile.blocked = ${JSON.stringify(serverRules)};
      window.OrcaApp.touch();
      return true;
    })()`);
    const deleteSuffix = `/api/profiles/${encodeURIComponent(profileB.id)}`;
    const deleteCalls = () => profileRequests(requests, 'DELETE', deleteSuffix);
    const bRecords = await savedProfiles(dataDir);
    const bFile = path.join(dataDir, 'profiles', savedFileFor(bRecords, profileB.id).file);
    const bBytesBefore = await readFile(bFile);
    await clickDeleteConfirm(cdp);
    const staleDepartmentDelete = await waitForValue('the stale department Delete response', async () => {
      const calls = deleteCalls();
      const call = calls[calls.length - 1];
      return call && call.status !== undefined ? call : null;
    });
    assert.equal(staleDepartmentDelete.status, 409, 'a Delete of the displayed draft is rejected after the external department patch');
    assert.deepEqual(await readFile(bFile), bBytesBefore, 'the rejected Delete leaves the other writer department on disk');
    await waitForProfileConflict(cdp);
    const departmentComparison = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.match(departmentComparison, /This department differs/);
    assert.match(departmentComparison,
      /WorkersYour draftProviderclaudeAgentclaudeModelopusEfforthighLatestProviderclaudeAgentclaudeModelsonnetEffortmedium/);
    assert.ok(departmentComparison.includes('Departmentdept_'), 'the department name is a separate labelled field');
    assert.equal(/Reviewers/.test(departmentComparison), false, 'an unchanged reviewer value is not reported as a difference');
    assert.equal(/Maximum effort/.test(departmentComparison), false, 'an unchanged maximum effort is not reported as a difference');
    assert.equal(/The blocklist differs/.test(departmentComparison), false, 'equal blocklists are not reported as a difference');
    assert.equal(/The latest profile values match your draft/.test(departmentComparison), false, 'a changed worker model never reads as an identical profile');
    await evaluateInPage<boolean>(cdp, `(() => {
      const dept = window.OrcaApp.profile.departments[${JSON.stringify(departmentKey)}];
      dept.reviewers = [{ provider: 'claude', agent: 'claude', model: 'haiku', effort: 'low' }];
      dept.escalation.maxEffort = 'medium';
      dept.swarm = { enabled: false, maxWorkers: 5, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 10 };
      window.OrcaApp.profile.blocked = ${JSON.stringify(draftRules)};
      window.OrcaApp.profile.name = 'comparison draft';
      window.OrcaApp.touch();
      return true;
    })()`);
    await waitForExpression(cdp, "document.querySelector('#profileConflict').textContent.includes('comparison draft')", 'the redrawn comparison after a draft edit');
    const redrawnComparison = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    for (const prefix of ['srv', 'draft']) {
      for (let index = 0; index < 6; index += 1) {
        assert.ok(redrawnComparison.includes(`${prefix}-model-${index}`), `the full ${prefix} blocklist rule ${index} must be shown`);
        assert.ok(redrawnComparison.includes(`${prefix}-reason-${index}`), `the full ${prefix} blocklist reason ${index} must be shown`);
      }
    }
    assert.equal(/\+[2-9]\b/.test(redrawnComparison), false, 'the blocklist comparison is never truncated');
    await setLegacyLanguageForTest(cdp, 'th');
    const thaiComparison = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    for (const label of ['คนทำ', 'คนตรวจ', 'effort สูงสุด', 'สวอม']) {
      assert.ok(thaiComparison.includes(label), `the Thai comparison must render "${label}"`);
    }
    for (const leaked of ['Workers', 'Reviewers', 'Maximum effort', 'Swarm']) {
      assert.equal(thaiComparison.includes(leaked), false, `the Thai comparison must not keep the English label "${leaked}"`);
    }
    await setLegacyLanguageForTest(cdp, 'en');
    assert.equal(thai.test(await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent")), false, 'the EN comparison is Thai-free');

    // -----------------------------------------------------------------
    // High 1 (round 2): a Settings keep-profile reload that refreshes the
    // picker cannot make ordinary Delete remove the unseen newer record. The
    // reviewed explicit decision is the only way to advance the proof.
    // -----------------------------------------------------------------
    await evaluateInPage<boolean>(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'comparison draft'", 'the conflict draft after a Settings reload');
    assert.equal(
      await evaluateInPage<string>(cdp, `(window.OrcaApp.state.profiles.find((profile) => profile.id === ${JSON.stringify(profileB.id)}) || {}).name`),
      'Review B',
      'the Settings reload refreshes the picker with the newer record',
    );
    const deletesBeforeReloadDelete = deleteCalls().length;
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await delay(500);
    assert.equal(deleteCalls().length, deletesBeforeReloadDelete,
      'a completed comparison blocks the ordinary Delete with no request');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), false,
      'no Delete confirmation opens while the comparison is shown');
    await waitForProfileConflict(cdp);
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await clickSelector(cdp, '#profileConflict [data-profile="review-delete"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the reviewed Delete confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    const reviewedDelete = await waitForValue('the reviewed Delete', async () => {
      const calls = deleteCalls();
      return calls.length > deletesBeforeReloadDelete && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(reviewedDelete.status, 200, 'the reviewed explicit decision deletes exactly the version it showed');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the resolved reviewed delete');
    assert.equal(savedById(await savedProfiles(dataDir), profileB.id).length, 0, 'the reviewed delete removes the record');

    // -----------------------------------------------------------------
    // Round 3 (finding 5): Save and Activate are separate explicit steps.
    // (a) a dirty Activate sends nothing at all, so both files stay
    // byte-identical; the answer is EN/TH save-first text.
    // -----------------------------------------------------------------
    const profileD = await createSavedProfile(baseUrl, cookie, 'Review D');
    await activateExistingProfile(baseUrl, cookie, profileD.id);
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.dirty = false;
      window.OrcaApp.switchProfile(${JSON.stringify(profileA.id)});
      return window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)};
    })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}`, 'the first profile before the dirty activation');
    await renameProfile(cdp, 'A dirty draft');
    const aRecords = await savedProfiles(dataDir);
    const aFile = path.join(dataDir, 'profiles', savedFileFor(aRecords, profileA.id).file);
    const aBytesBefore = await readFile(aFile);
    const activeSelectionFile = path.join(dataDir, 'active-profile.json');
    const activeBytesBeforeActivate = fs.existsSync(activeSelectionFile) ? await readFile(activeSelectionFile) : null;
    const writeOrReadCount = () => requests.filter((item) => item.url.includes('/api/active') ||
      (item.method === 'POST' && item.url.endsWith('/api/profiles')) ||
      item.url.includes('/api/state')).length;
    const writesBeforeDirtyActivate = writeOrReadCount();
    const savesBeforeDirtyActivate = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#profileActionNotice') && document.querySelector('#profileActionNotice').textContent.includes('Save your changes first')",
      'the save-first answer to a dirty Activate',
    );
    await delay(400);
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), false,
      'Round 3: there is no combined Save-and-activate dialog');
    assert.equal(writeOrReadCount(), writesBeforeDirtyActivate,
      'a dirty Activate sends no Save, no Activate and no state read');
    assert.equal(saveCount(requests), savesBeforeDirtyActivate, 'a dirty Activate never saves the profile');
    assert.deepEqual(await readFile(aFile), aBytesBefore, 'a dirty Activate leaves the profile file byte-identical');
    const activeBytesAfterActivate = fs.existsSync(activeSelectionFile) ? await readFile(activeSelectionFile) : null;
    assert.deepEqual(activeBytesAfterActivate, activeBytesBeforeActivate, 'a dirty Activate leaves active-profile.json byte-identical');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#dirtyFlag').classList.contains('hidden')"), false,
      'the refused draft stays marked unsaved');
    const saveFirstEn = await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice').textContent");
    assert.equal(thai.test(saveFirstEn), false, 'the EN save-first answer is Thai-free');
    await setLegacyLanguageForTest(cdp, 'th');
    const saveFirstTh = await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice').textContent");
    assert.match(saveFirstTh, /บันทึกการแก้ไขก่อน/, 'the TH save-first answer is Thai');
    assert.equal(/Save your changes first/.test(saveFirstTh), false, 'the TH answer keeps no English sentence');
    await setLegacyLanguageForTest(cdp, 'en');

    // -----------------------------------------------------------------
    // (b) Save shows its own result and keeps the selection version the user
    // saw. Then another authenticated client activates a different profile.
    // -----------------------------------------------------------------
    const selectionBeforeSave = await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision');
    const savesBeforeOwnResult = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the Save response', async () => saveCount(requests) > savesBeforeOwnResult, 60_000);
    await waitForExpression(
      cdp,
      "!!document.querySelector('#profileActionNotice') && document.querySelector('#profileActionNotice').textContent.includes('If this profile is the active one, the change is already in use')",
      'the Save result text',
    );
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision'), selectionBeforeSave,
      'a Save never refreshes the selection version by itself');
    assert.equal(savedById(await savedProfiles(dataDir), profileA.id)[0].name, 'A dirty draft',
      'the Save persists the draft the user saw');
    const saveResultEn = await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice').textContent");
    assert.equal(thai.test(saveResultEn), false, 'the EN Save result is Thai-free');
    await setLegacyLanguageForTest(cdp, 'th');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice').textContent"),
      /การแก้ไขมีผลแล้ว/,
      'the TH Save result states the active-profile effect',
    );
    await setLegacyLanguageForTest(cdp, 'en');

    const profileE = await createSavedProfile(baseUrl, cookie, 'Review E');
    const winnerSelection = await activateExistingProfile(baseUrl, cookie, profileE.id);
    const activateBeforeRound3 = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const round3Activate = await waitForValue('the Activate after an external activation', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activateBeforeRound3 && calls[calls.length - 1].status !== undefined
        ? calls[calls.length - 1]
        : null;
    }, 60_000);
    assert.equal(round3Activate.status, 409, 'Activate is rejected when another client moved the selection');
    const round3Body = JSON.parse(round3Activate.postData!) as any;
    assert.equal(round3Body.expectedActiveRevision, selectionBeforeSave,
      'Activate sends the selection version the user last saw, not a version the Save produced');
    assert.equal(saveCount(requests), savesBeforeOwnResult + 1, 'Activate sends no Save of its own');
    const winnerState = await httpJson(baseUrl, cookie, '/api/state');
    assert.equal(winnerState.status, 200, 'state is readable after the rejected Activate');
    assert.equal(winnerState.body.active?.id, profileE.id, 'the winner selection is kept');
    assert.equal(winnerState.body.activeRevision, winnerSelection.activeRevision,
      'the rejected Activate leaves the winner selection token intact');
    assert.equal(savedById(await savedProfiles(dataDir), profileA.id)[0].name, 'A dirty draft',
      'the saved profile stays saved after the rejected Activate');
    await waitForProfileConflict(cdp);
    // The text states both outcomes: the selection was not changed by Activate,
    // the saved profile is unaffected, and the newer selection is shown.
    const round3Notice = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.match(round3Notice, /This Activate request did not change the active selection\./);
    assert.match(round3Notice, /It did not change your saved profile\./);
    assert.ok(round3Notice.includes('Review E'), 'the newer selection is shown by name');
    assert.equal(round3Notice.includes(profileE.id), false, 'the newer selection never renders as a bare id');
    assert.doesNotMatch(round3Notice,
      /save (?:was not applied|did not happen|is undone)|your save was not/i,
      'the conflict text never claims the earlier Save was undone or did not happen');
    await setLegacyLanguageForTest(cdp, 'th');
    const round3NoticeTh = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(thai.test(round3NoticeTh), 'the TH Activate conflict is Thai');
    assert.ok(thai.test(round3NoticeTh), 'the TH Activate conflict is Thai');
    assert.ok(round3NoticeTh.includes('Review E'), 'the TH notice keeps the newer selection name');
    assert.equal(/This Activate request did not change/.test(round3NoticeTh), false, 'the TH notice keeps no English body');
    await setLegacyLanguageForTest(cdp, 'en');

    // A reviewed Activate overwrites nothing: it activates with the reviewed
    // selection and profile proofs and sends no Save.
    const savesBeforeReviewedActivate = saveCount(requests);
    const activationsBeforeReviewed = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict [data-profile=\"review-activate\"]')", 'the reviewed Activate decision');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict [data-profile=\"review-activate\"]').textContent"),
      /Activate the reviewed version/,
      'the reviewed Activate names its own action',
    );
    await clickSelector(cdp, '#profileConflict [data-profile="review-activate"]');
    const reviewedActivate = await waitForValue('the reviewed Activate request', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activationsBeforeReviewed && calls[calls.length - 1].status !== undefined
        ? calls[calls.length - 1]
        : null;
    }, 60_000);
    assert.equal(reviewedActivate.status, 200, 'the reviewed Activate succeeds against the reviewed selection');
    assert.equal(saveCount(requests), savesBeforeReviewedActivate, 'the reviewed Activate sends no Save');
    assert.equal((await httpJson(baseUrl, cookie, '/api/state')).body.active?.id, profileA.id,
      'the reviewed Activate selects the reviewed profile');
    assert.equal(savedById(await savedProfiles(dataDir), profileA.id)[0].name, 'A dirty draft',
      'the reviewed Activate leaves the saved contents untouched');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the resolved reviewed Activate');

    // -----------------------------------------------------------------
    // (c) Decision revision: a held Load latest read is dropped whole when the
    // decision changed while it was in flight (Keep, then Back to comparison).
    // With only a boolean comparison this exact sequence adopted the server
    // value and discarded the unsaved draft.
    // -----------------------------------------------------------------
    await saveExistingProfile(baseUrl, cookie, profileA.id, 'external-r3');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'A dirty draft',
      'the conflicted draft stays open');
    const recoveryRead = createFetchInterceptor(cdp);
    await recoveryRead.enable('*/api/state*');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('the held Load latest read before Keep and Back', async () => recoveryRead.paused[0] || null, 60_000);
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'", 'the overwrite decision while the read is held');
    await clickSelector(cdp, '#profileConflict [data-profile="back-to-comparison"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R'", 'back to the comparison while the read is held');
    await recoveryRead.continueAt(0);
    await delay(900);
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'A dirty draft',
      'Keep then Back then release keeps the unsaved draft');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#profileConflict')"), true,
      'the dropped read never dismisses the notice');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'"), false,
      'the dropped read never changes the decision');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.profile.name'), 'external-r3',
      'the dropped read never installs a newer reviewed snapshot');
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#profileConflict').textContent.includes('Load the latest values again')"),
      false,
      'the dropped read adds no notice text',
    );
    await recoveryRead.disable();

    // T6: after deleting the active profile the selection is Unknown. A clean
    // Activate sends nothing and offers Load latest; the explicit read shows
    // the new selection before the next Activate can use it.
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'external-r3'", 'the explicit Load latest before the delete case');
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.switchProfile(${JSON.stringify(profileD.id)});
      return window.OrcaApp.profile.id === ${JSON.stringify(profileD.id)};
    })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileD.id)}`, 'the second profile before the delete case');
    const dActivationsBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const dActivate = await waitForValue('the selection used by the delete case', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > dActivationsBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    }, 60_000);
    assert.equal(dActivate.status, 200, 'a clean Activate on the fresh selection succeeds');
    await clickDeleteConfirm(cdp);
    await waitForExpression(cdp, `!window.OrcaApp.state.profiles.some((profile) => profile.id === ${JSON.stringify(profileD.id)})`, 'the deleted selection profile');
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profileA.id)}`, 'the next profile after deleting the selection');
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === false'), true,
      'the Delete leaves no selection token to reuse');
    const activationsBeforeUnknown = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await delay(500);
    assert.equal(profileRequests(requests, 'POST', '/api/active').length, activationsBeforeUnknown,
      'a clean Activate with Unknown selection sends nothing');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice')?.textContent || ''"),
      /Load the latest values to see which profile is active/,
      'the Unknown selection answer names the explicit recovery',
    );
    await clickSelector(cdp, '#view [data-profile="load-latest"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true", 'the recovered selection');
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const recoveredActivate = await waitForValue('the recovered Activate request', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activationsBeforeUnknown && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    }, 60_000);
    assert.equal(recoveredActivate.status, 200, 'the explicit read lets the next Activate proceed');

    readRecorder.assertNone();
  } finally {
    const teardownFailures: string[] = [];
    try {
      readRecorder?.assertNone();
    } catch (error) {
      teardownFailures.push(error instanceof Error ? error.message : String(error));
    }
    if (browser) {
      browser.cdp.close();
      browser.browserCdp.close();
      const child = browser.child;
      const stop = await browser.close().catch(() => ({ stopped: false, exited: false }));
      if (testChildExitedBeforeStop(child)) {
        teardownFailures.push('headless Chrome exited unexpectedly before teardown');
      }
      if (stop.stopped) browser = undefined;
      else teardownFailures.push('headless Chrome did not exit');
    } else if (activeChromeChild) {
      const child = activeChromeChild;
      const stop = await stopTestChild(child).catch(() => ({ stopped: false, exited: false }));
      if (testChildExitedBeforeStop(child)) {
        teardownFailures.push('headless Chrome exited unexpectedly before teardown');
      }
      if (!stop.stopped) teardownFailures.push('headless Chrome did not exit after a failed launch');
    }
    activeChromeChild = undefined;
    if (server?.listening) {
      teardownFailures.push(...await closeFixtureServer(server));
    }
    server = undefined;
    activeServer = undefined;
    readRecorder?.restore();
    readRecorder = undefined;
    // Try each removal once, even when exit is still pending; failures only warn.
    await cleanupSuiteTempDir(profileDir);
    await cleanupSuiteTempDir(dataDir);
    if (teardownFailures.length > 0) throw new Error(teardownFailures.join('; '));
  }
});

// ---------------------------------------------------------------------------
// Item 283 G2 part 2 fix round 1, finding 1 and decided rule A.
// ---------------------------------------------------------------------------
test('real Chrome G2 fix1: the load ticket is issued at request start, an old Settings reply cannot republish or resume, and sign-in is a resume ticket', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the G2 load-ownership evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix1-load', ['Review A', 'Review B']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const A = profiles[0];
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(A.id)}); return true; })()`);
    await waitForExpression(
      cdp,
      `window.OrcaApp.profile.id === ${JSON.stringify(A.id)} && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'C'`,
      'the clean first profile',
    );
    const oldState = await httpJson(baseUrl, cookie, '/api/state');
    const interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/state*');

    // Hold an older Settings reply at request start.
    await evaluateInPage<boolean>(cdp, '(() => { window.__g2Load = window.OrcaApp.load(); return true; })()');
    await waitForValue('the held Settings read', async () => interceptor.paused[0] || null);
    interceptor.autoContinueAfter(0);
    assert.ok(
      await evaluateInPage<boolean>(cdp, "!!(window.OrcaApp.editor.reload && window.OrcaApp.editor.reload.pending)"),
      'the Settings ticket exists while the request is still held (finding 1)',
    );

    // A second client writes a newer A, this page conflicts, and Load latest
    // adopts the newer displayed copy.
    await saveExistingProfile(baseUrl, cookie, A.id, 'newer-displayed');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "window.OrcaApp.profile.name === 'newer-displayed'", 'the adopted newer displayed value');
    const displayedRevision = await evaluateInPage<string>(
      cdp,
      'window.OrcaProfileEditorState.view(window.OrcaApp.editor).base.revision',
    );

    // Release the old Settings reply after the newer accepted data. At 6098cac
    // the ticket was issued after this fetch, so it republished the old pair.
    await interceptor.fulfillAt(0, oldState.body, 200);
    await evaluateInPage(cdp, 'window.__g2Load');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
      await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'),
      'newer-displayed',
      'a held older Settings reply never replaces the newer displayed profile',
    );
    assert.equal(
      await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).base.revision'),
      displayedRevision,
      'a held older Settings reply never replaces the newer displayed base pair',
    );
    await interceptor.disable();

    // Build a real open comparison, then lose auth while a Settings request is
    // held. The late Settings reply must not show the shell or republish state.
    await saveExistingProfile(baseUrl, cookie, A.id, 'server moved');
    await renameProfile(cdp, 'draft kept');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    await evaluateInPage<boolean>(cdp, '(() => { window.OrcaApp.switchProfile(' + JSON.stringify(profiles[1].id) + '); return true; })()');
    await evaluateInPage<boolean>(cdp, '(() => { window.OrcaApp.switchProfile(' + JSON.stringify(A.id) + '); return true; })()');
    await waitForExpression(cdp, "window.OrcaApp.profile.name === 'draft kept'", 'the retained comparison draft');
    const selectionBefore = await evaluateInPage<string>(
      cdp,
      'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision',
    );
    const freshState = await httpJson(baseUrl, cookie, '/api/state');
    await interceptor.enable('*/api/state*');
    await evaluateInPage<boolean>(cdp, '(() => { window.__g2Load = window.OrcaApp.load(); return true; })()');
    const settingsPause = interceptor.paused.length;
    await waitForValue('the held Settings read before auth loss', async () => interceptor.paused[settingsPause] || null);
    interceptor.autoContinueAfter(settingsPause);
    await evaluateInPage<boolean>(cdp, "window.OrcaApp.handleUnauthorized('expired for the evidence')");
    await waitForExpression(cdp, "document.getElementById('shell').classList.contains('hidden')", 'the hidden shell after auth loss');
    await interceptor.fulfillAt(settingsPause, freshState.body, 200);
    await evaluateInPage(cdp, 'window.__g2Load');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"),
      true,
      'a late Settings reply after auth loss never shows the shell',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.OrcaApp.authenticated'), false,
      'a late Settings reply after auth loss never marks the session authenticated');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name'),
      'draft kept', 'a late Settings reply after auth loss keeps the retained draft');

    // Signing in again on the same page is the app-owned resume event with its
    // own ticket purpose, not a Settings reload.
    interceptor.autoContinueAfter(null);
    const pausedBefore = interceptor.paused.length;
    await evaluateInPage<boolean>(cdp, `(() => {
      document.getElementById('password').value = ${JSON.stringify(fx.password)};
      document.getElementById('passwordForm').requestSubmit();
      return true;
    })()`);
    await waitForValue('the held resume read', async () => interceptor.paused.length > pausedBefore ? interceptor.paused[pausedBefore] : null);
    interceptor.autoContinueAfter(pausedBefore);
    const resumePending = await evaluateInPage<any>(cdp, 'window.OrcaApp.editor.reload && window.OrcaApp.editor.reload.pending');
    assert.ok(resumePending, 'the resume ticket exists while its read is still held');
    assert.equal(resumePending.purpose, 'resume', 'same-page sign-in uses the resume ticket purpose, not settings');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name'),
      'draft kept', 'the resume read never replaces the draft');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'),
      'R', 'the resume read never drops the open notice');
    const resumeState = await httpJson(baseUrl, cookie, '/api/state');
    await interceptor.fulfillAt(pausedBefore, resumeState.body, 200);
    await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'the shell after the matching resume reply');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name'),
      'draft kept', 'the matching resume reply keeps the draft');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'),
      'R', 'the matching resume reply keeps the notice');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.revision'),
      selectionBefore, 'the matching resume reply keeps the displayed selection even when the read differs');
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.OrcaApp.authenticated'), true,
      'the matching valid resume reply restores the session');
    assert.equal(
      requests.filter((entry) => entry.url.endsWith('/api/profiles/new') && entry.method === 'POST').length,
      0,
      'a resume with a record requests no template',
    );
    await interceptor.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// Item 283 G2 part 2 fix round 1, findings 2, 3 and 6 plus the visible row 46.
// ---------------------------------------------------------------------------
test('real Chrome G2 fix1: a form dialog owns focus and refuses profile actions, reducer confirmations close, and a sent Delete locks its target', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the G2 modal evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix1-modal', ['Review A', 'Review B', 'Review C']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const A = profiles[0];
    const B = profiles[1];
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(A.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(A.id)}`, 'the first profile for the modal evidence');
    await renameProfile(cdp, 'guarded draft');

    // Finding 2: the Rename dialog holds keyboard focus.
    await clickSelector(cdp, '#profileBar [data-profile="rename"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input')", 'the rename dialog');
    for (let index = 0; index < 10; index += 1) {
      await pressTab(cdp);
      assert.equal(
        await evaluateInPage<boolean>(cdp, "!!(document.activeElement && document.activeElement.closest('#modalRoot .modal'))"),
        true,
        `Tab ${index + 1} keeps focus inside the form dialog`,
      );
    }
    await pressTab(cdp, true);

    // Every profile action called through the adapter answers BUSY with no
    // request, no new dialog and no reducer event; the picker shows the open
    // record again. Focus was moved to a background Save only by script, which
    // the adapter still refuses.
    const writesBefore = profileAndSettingsWrites(requests).length;
    const templatesBefore = profileRequests(requests, 'POST', '/api/profiles/new').length;
    const editorBefore = await evaluateInPage<string>(cdp, 'JSON.stringify(window.OrcaApp.editor)');
    await evaluateInPage<boolean>(cdp, '(() => { document.querySelector(\'#profileBar [data-profile="save"]\').focus(); return true; })()');
    await pressEnter(cdp);
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.saveProfile();
      window.OrcaApp.activateProfile();
      window.OrcaApp.deleteProfile();
      window.OrcaApp.newProfile();
      window.OrcaApp.copyProfile();
      window.OrcaApp.revertProfile();
      window.OrcaApp.switchProfile(${JSON.stringify(B.id)});
      return true;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
      profileAndSettingsWrites(requests).length,
      writesBefore,
      'no profile button or picker choice writes the active profile or settings while the form dialog is open',
    );
    assert.equal(
      profileRequests(requests, 'POST', '/api/profiles/new').length,
      templatesBefore,
      'no profile button or picker choice requests a template while the form dialog is open',
    );
    assert.equal(await evaluateInPage<string>(cdp, 'JSON.stringify(window.OrcaApp.editor)'), editorBefore,
      'no form-dialog-blocked action dispatches a reducer event');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal input')"), true,
      'the form dialog stays open');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!(document.activeElement && document.activeElement.closest('#modalRoot .modal'))"), true,
      'focus stays inside the form dialog');
    assert.equal(await evaluateInPage<string>(cdp, 'document.querySelector(\'#profileSelect\').value'), A.id,
      'the picker shows the open record again');
    assert.match(
      await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"),
      /Wait for the current action to finish/,
      'the refused actions answer BUSY',
    );
    await clickSelector(cdp, '#modalRoot .modal [data-modal-close]');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed rename dialog');

    // Finding 3: an edit invalidates the exact reducer ticket and the rendered
    // confirmation closes with it.
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the Delete confirmation');
    const deleteLines = await evaluateInPage<string[]>(cdp, "Array.from(document.querySelectorAll('#modalRoot .modal p')).map((node) => node.textContent)");
    assert.ok(deleteLines.length >= 2, 'the Delete confirmation renders the target and selection as separate lines');
    assert.match(deleteLines[1], /Active profile:/, 'the second Delete line is the captured selection');
    await evaluateInPage<boolean>(cdp, `(() => {
      window.OrcaApp.profile.name = 'edited while the dialog was open';
      window.OrcaApp.touch();
      return true;
    })()`);
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the invalidated Delete dialog closes');
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).dialog === null'), true,
      'the reducer owns no invalidated dialog ticket');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name'),
      'edited while the dialog was open', 'the edit that invalidated the dialog is retained');

    // Live safeguard: a confirmed Delete whose request is held locks the target
    // controls until it settles.
    const deleteInterceptor = createFetchInterceptor(cdp);
    await deleteInterceptor.enable('*/api/profiles/*');
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the second Delete confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await waitForValue('the held Delete request', async () => deleteInterceptor.paused[0] || null);
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#profileBar [data-profile=\"rename\"]').disabled"), true,
      'Rename is disabled while the Delete is sent');
    const deptControls = await evaluateInPage<any>(cdp, `(() => {
      const controls = Array.from(document.querySelectorAll('#deptList input, #deptList select, #deptList button, #deptList textarea'));
      return { count: controls.length, allDisabled: controls.every((node) => node.disabled) };
    })()`);
    assert.ok(deptControls.count > 0, 'the department controls are rendered for the lock check');
    assert.equal(deptControls.allDisabled, true, 'every department control is disabled while the Delete is sent');
    await deleteInterceptor.continueAt(0);
    await waitForExpression(cdp, `!window.OrcaApp.state.profiles.some((profile) => profile.id === ${JSON.stringify(A.id)})`, 'the deleted record');
    await deleteInterceptor.disable();

    // Visible row 46: a follow-up Load latest from R settles while Rename is
    // open. Rename stays the only modal, no discard dialog is pending, and the
    // draft and comparison survive.
    const target = B;
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(target.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(target.id)}`, 'the second profile for row 46');
    await saveExistingProfile(baseUrl, cookie, target.id, 'row46 server');
    await renameProfile(cdp, 'row46 draft');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForProfileConflict(cdp);
    const row46State = await httpJson(baseUrl, cookie, '/api/state');
    const stateInterceptor = createFetchInterceptor(cdp);
    await stateInterceptor.enable('*/api/state*');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('the held follow-up Latest', async () => stateInterceptor.paused[0] || null);
    stateInterceptor.autoContinueAfter(0);
    await clickSelector(cdp, '#profileBar [data-profile="rename"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input')", 'the Rename dialog over the held Latest');
    await stateInterceptor.fulfillAt(0, row46State.body, 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await evaluateInPage<number>(cdp, "document.querySelectorAll('#modalRoot .modal').length"), 1,
      'Rename stays the only modal when the held Latest settles');
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).dialog === null'), true,
      'the reducer has no pending discard dialog');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'), 'R',
      'the comparison survives the settled Latest');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.name'), 'row46 draft',
      'the row 46 draft survives');
    await clickSelector(cdp, '#modalRoot .modal [data-modal-close]');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed Rename over the comparison');
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal .modal-actions button.danger')", 'the offered discard dialog after Rename closed');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await waitForExpression(
      cdp,
      "!document.querySelector('#modalRoot .modal') && !document.querySelector('#profileConflict') && window.OrcaApp.profile.name === 'row46 server'",
      'the row 46 discard adopts the latest values',
    );
    await stateInterceptor.disable();

    // A live same-profile reopen during a held Save keeps the pending write and
    // the draft; releasing it saves exactly once.
    const saveInterceptor = createFetchInterceptor(cdp);
    const savesBefore = saveCount(requests);
    await saveInterceptor.enable('*/api/profiles');
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the held Save before reopening the same profile', async () => saveInterceptor.paused[0] || null);
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profiles[2].id)}); return true; })()`);
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(target.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(target.id)}`, 'the reopened owner during a held Save');
    assert.equal(await evaluateInPage<boolean>(cdp, "!!window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingWrite"), true,
      'the held Save is still pending after reopening its owner');
    await saveInterceptor.continueAt(0);
    await waitForValue('the single settled Save', async () => saveCount(requests) > savesBefore, 60_000);
    await saveInterceptor.disable();
    assert.equal(saveCount(requests), savesBefore + 1, 'reopening the owner sends no second write');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// Item 283 G2 part 2 fix round 1, finding 5 / T14 and decided rule C.
// ---------------------------------------------------------------------------
test('real Chrome G2 fix2 T7: six independent comparisons render in both languages with escaping, focus, keyboard and compact density', { timeout: 240_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the T7 comparison matrix; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix2-t7', ['T7 blocklist', 'T7 reason', 'T7 model-effort', 'T7 threshold', 'T7 selection', 'T7 token']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const [blockProfile, reasonProfile, modelProfile, thresholdProfile, selectionProfile, tokenProfile] = profiles;
    const seededReason = '<img src=x onerror=alert(7)> base reason';
    for (const profile of profiles) {
      await patchExistingProfile(baseUrl, cookie, profile.id, (saved) => {
        saved.blocked = [{ id: 't7-base-rule', provider: 'claude', model: 'base-model', effort: 'high', reason: seededReason }];
      });
    }
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForExpression(cdp, "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')", 'T7 fresh snapshot after seeding');
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');

    const assertBothLanguages = async (marker: string, label: string) => {
      await setLegacyLanguageForTest(cdp, 'en');
      let text = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
      assert.ok(text.includes(marker), `${label}: EN comparison includes the independent changed value ${marker}`);
      assert.equal(thai.test(text), false, `${label}: EN comparison contains no Thai text`);
      await setLegacyLanguageForTest(cdp, 'th');
      text = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
      assert.ok(thai.test(text), `${label}: TH comparison includes Thai labels`);
      assert.equal(text.includes('Latest saved on the server'), false, `${label}: TH comparison contains no English heading`);
    };
    const assertDifferentValuesAreNotCalledEqual = async (label: string) => {
      await setLegacyLanguageForTest(cdp, 'en');
      let text = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
      assert.equal(text.includes('The version changed. The values shown are the same.'), false, `${label}: EN comparison does not falsely call different values equal`);
      assert.equal(text.includes('The saved profile has a new version, but its saved values are unchanged.'), false,
        `${label}: EN comparison never calls a changed profile value unchanged`);
      await setLegacyLanguageForTest(cdp, 'th');
      text = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
      assert.equal(text.includes('รุ่นข้อมูลเปลี่ยน แต่ค่าที่แสดงยังเหมือนเดิม'), false, `${label}: TH comparison does not falsely call different values equal`);
      assert.equal(text.includes('โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน'), false,
        `${label}: TH comparison never calls a changed profile value unchanged`);
    };
    const beginSaveComparison = async (profile: { id: string }, label: string, mutate: (saved: any) => void, draftName?: string) => {
      await setLegacyLanguageForTest(cdp, 'en');
      await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(profile.id)})`);
      await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(profile.id)}`, `${label} editor opens`);
      // Lows 3-5: the "not called equal" checks must not depend on a renamed
      // draft. Only the variants that need a draft edit rename it.
      if (draftName) await renameProfile(cdp, draftName);
      await patchExistingProfile(baseUrl, cookie, profile.id, mutate);
      const before = saveCount(requests);
      await clickSelector(cdp, '#profileBar [data-profile="save"]');
      const conflictSave = await waitForValue(`${label} stale Save`, async () => {
        const saves = profileRequests(requests, 'POST', '/api/profiles');
        return saves.length > before && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
      });
      assert.equal(conflictSave.status, 409, `${label} is an independent stale CAS conflict`);
      await waitForProfileConflict(cdp);
      return conflictSave;
    };
    await beginSaveComparison(blockProfile, 'blocklist-only', (saved) => {
      saved.blocked = [...saved.blocked, { id: 't7-added-rule', provider: 'claude', model: 'blocklist-only-model', effort: 'medium', reason: 'blocklist-only reason' }];
    });
    await assertBothLanguages('blocklist-only-model', 'blocklist-only');
    await assertDifferentValuesAreNotCalledEqual('blocklist-only');

    await beginSaveComparison(reasonProfile, 'reason-only', (saved) => {
      saved.blocked[0].reason = '<img src=x onerror=alert(7)> server reason only';
    }, 'reason-only local draft');
    await assertBothLanguages('server reason only', 'reason-only');
    await assertDifferentValuesAreNotCalledEqual('reason-only');
    const escaping = await evaluateInPage<any>(cdp, `(() => ({
      images: document.querySelectorAll('#profileConflict img').length,
      text: document.querySelector('#profileConflict')?.textContent || '',
      html: document.querySelector('#profileConflict')?.innerHTML || '',
      focus: document.activeElement?.getAttribute('data-profile') || ''
    }))()`);
    assert.equal(escaping.images, 0, 'markup-shaped reasons never become live elements');
    assert.ok(escaping.text.includes('<img src=x onerror=alert(7)> server reason only'), 'the reason is displayed as literal text');
    assert.ok(escaping.html.includes('&lt;img'), 'the reason is escaped in the rendered markup');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 900, deviceScaleFactor: 2, mobile: false });
    const compact = await evaluateInPage<any>(cdp, `(() => {
      const box = document.querySelector('#profileConflict').getBoundingClientRect();
      const buttons = Array.from(document.querySelectorAll('#profileConflict button')).map((button) => button.getBoundingClientRect());
      return { width: window.innerWidth, dpr: window.devicePixelRatio, right: Math.max(box.right, ...buttons.map((item) => item.right)), count: buttons.length };
    })()`);
    assert.equal(compact.width, 640, 'the conflict is rendered at 640 CSS px');
    assert.equal(compact.dpr, 2, 'the density fixture uses device scale factor 2');
    assert.ok(compact.count > 0 && compact.right <= 640, 'the complete conflict and its actions fit inside the 640 CSS px viewport');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, "document.querySelector('#profileConflict [data-profile=\"load-latest\"]').focus()");
    await setLegacyLanguageForTest(cdp, 'th');
    assert.equal(await evaluateInPage<string>(cdp, 'document.activeElement?.getAttribute("data-profile") || ""'), 'load-latest',
      'language redraw preserves logical focus on Load latest');
    await setLegacyLanguageForTest(cdp, 'en');
    const t7ReadsBeforeEnter = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length;
    await evaluateInPage(cdp, "document.querySelector('#profileConflict [data-profile=\"load-latest\"]').focus()");
    await pressEnter(cdp);
    await waitForValue('real Enter Load latest response', async () => {
      const reads = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state'));
      return reads.length > t7ReadsBeforeEnter && reads[reads.length - 1].status !== undefined ? reads[reads.length - 1] : null;
    });
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead === null", 'real Enter settles Load latest');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'), 'R',
      'real Enter keeps the comparison available');
    assert.equal(await evaluateInPage<boolean>(cdp, '!!document.querySelector("#modalRoot .modal")'), true,
      'a same-data Load latest asks before discarding the compared draft');
    await evaluateInPage(cdp, "document.querySelector('#modalRoot .modal .modal-actions button:not(.danger)').click()");
    await waitForExpression(cdp, '!document.querySelector("#modalRoot .modal")', 'the explicit cancellation of the Load latest discard dialog');

    await beginSaveComparison(modelProfile, 'model-effort-only', (saved) => {
      const key = Object.keys(saved.departments)[0];
      saved.departments[key].workers = [{ provider: 'claude', agent: 'claude', model: 'sonnet', effort: 'medium' }];
    });
    await assertBothLanguages('sonnet', 'model-effort-only');
    await assertDifferentValuesAreNotCalledEqual('model-effort-only');

    await beginSaveComparison(thresholdProfile, 'threshold-only', (saved) => {
      const key = Object.keys(saved.departments)[0];
      saved.departments[key].escalation.failThreshold += 1;
    });
    await setLegacyLanguageForTest(cdp, 'en');
    let thresholdText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(thresholdText.includes('Rounds before escalating: your draft 2 · latest 3'), 'threshold-only EN comparison shows the complete changed threshold row');
    await assertDifferentValuesAreNotCalledEqual('threshold-only');
    await setLegacyLanguageForTest(cdp, 'th');
    thresholdText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(thresholdText.includes('จำนวนรอบก่อนยกระดับ: ฉบับร่างของคุณ 2 · ค่าล่าสุด 3'), 'threshold-only TH comparison shows the complete changed threshold row');
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'", 'T7 Keep arms the inspected threshold comparison');
    await clickSelector(cdp, '#profileConflict [data-profile="back-to-comparison"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R'", 'T7 Back returns to the threshold comparison');
    await evaluateInPage(cdp, "document.querySelector('#profileConflict [data-profile=\"keep-draft\"]').focus()");
    await pressEnter(cdp);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'K'", 'T7 real Enter on Keep arms the comparison');
    await clickSelector(cdp, '#profileConflict [data-profile="back-to-comparison"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R'", 'T7 Back after keyboard Keep restores the comparison');

    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(selectionProfile.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(selectionProfile.id)}`, 'selection-only editor opens');
    await activateExistingProfile(baseUrl, cookie, tokenProfile.id);
    const activateBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const selectionConflict = await waitForValue('selection-only Activate conflict', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activateBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(selectionConflict.status, 409, 'selection-only conflict comes from the displayed active proof');
    await waitForProfileConflict(cdp);
    const inspectedSelection = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.selection');
    assert.equal(inspectedSelection.activeId, tokenProfile.id, 'comparison displays the externally selected profile');
    await assertBothLanguages(tokenProfile.name, 'selection-only');
    await assertDifferentValuesAreNotCalledEqual('selection-only');

    await beginSaveComparison(tokenProfile, 'token-only', (saved) => { saved.name = saved.name; });
    const tokenText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(tokenText.includes('The saved profile has a new version, but its saved values are unchanged.'),
      'the token-only EN comparison shows the exact profile-only equality row');
    assert.match(tokenText, /The latest profile values match your draft\./,
      'the token-only comparison also matches the unchanged draft');
    assert.equal(tokenText.includes('The name is different.'), false,
      'a version-only change never depends on a renamed draft');
    await setLegacyLanguageForTest(cdp, 'th');
    const tokenThai = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(tokenThai.includes('โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน'), 'the token-only TH comparison shows the exact profile-only equality row');
    assert.equal(tokenThai.includes('การเลือกโปรไฟล์ที่ใช้งานเป็นรุ่นใหม่'), false,
      'no selection-version sentence appears without a selection change');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 fix4: second authenticated client rule split is shown on stale Activate', { timeout: 180_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the two-client stale Activate reproduction; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix4-two-client', ['Alpha']);
    const { cdp, baseUrl, cookie, password, requests, profiles } = fx;
    const [alpha] = profiles;
    const originalReason = 'first\nclaude/opus/high — second';
    await patchExistingProfile(baseUrl, cookie, alpha.id, profile => {
      profile.blocked = [{ id: 'alpha-one', provider: 'claude', model: 'opus', effort: 'high', reason: originalReason }];
    });
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForExpression(cdp, "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')", 'first authenticated client loads Alpha');
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(alpha.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(alpha.id)}`, 'first client opens saved Alpha');

    const login = await fetch(`${baseUrl}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
    });
    assert.equal(login.status, 200, 'second authenticated client logs in independently');
    const secondCookieHeader = typeof login.headers.getSetCookie === 'function'
      ? login.headers.getSetCookie()[0] : login.headers.get('set-cookie') || '';
    const secondCookie = secondCookieHeader.split(';', 1)[0];
    assert.match(secondCookie, /^orca_session=/, 'second client receives its own authenticated session');
    assert.notEqual(secondCookie, cookie, 'the editor and writer are separate authenticated clients');
    const secondState = await httpJson(baseUrl, secondCookie, '/api/state');
    assert.equal(secondState.status, 200, 'second client can read current Alpha');
    const current = secondState.body.profiles.find((entry: any) => entry.id === alpha.id);
    const saved = await httpJson(baseUrl, secondCookie, '/api/profiles', {
      method: 'POST',
      body: JSON.stringify({
        ...current,
        blocked: [
          { id: 'alpha-first', provider: 'claude', model: 'opus', effort: 'high', reason: 'first' },
          { id: 'alpha-second', provider: 'claude', model: 'opus', effort: 'high', reason: 'second' },
        ],
        expectedRevision: current.revision,
      }),
    });
    assert.equal(saved.status, 200, 'second client saves two rules with the same provider/model/effort');
    assert.equal(saved.body.profile.blocked.length, 2, 'the saved state has two ordered rules');
    assert.deepEqual(saved.body.profile.blocked.map((rule: any) => rule.reason), ['first', 'second']);

    const before = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const activate = await waitForValue('first client stale Activate conflict', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > before && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(activate.status, 409, 'stale editor receives the Activate conflict');
    await waitForProfileConflict(cdp);
    const text = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(text.includes('The blocklist differs.'), 'the notice exposes the difference obscured by joined text');
    assert.equal(text.includes('The latest profile values match your draft.'), false, 'stale editor never says the latest rules match');
    assert.equal(text.includes('The saved profile has a new version, but its saved values are unchanged.'), false,
      'stale editor never claims the two-client saved values are unchanged');
    assert.ok(text.includes('first\\nclaude/opus/high — second'),
      'the newline-containing original reason is shown with the newline visible');
    assert.ok(text.includes('first') && text.includes('second'), 'both second-client reasons appear');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});
test('real Chrome G2 fix2 T8: failed checks never claim absence, while a valid absent read confirms Gone', { timeout: 180_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the T8 outcome-evidence cross-check; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix2-t8', ['T8 save', 'T8 delete', 'T8 activate']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const [saveProfileTarget, deleteProfileTarget, activateProfileTarget] = profiles;
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');

    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(saveProfileTarget.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(saveProfileTarget.id)}`, 'T8 Save target');
    await renameProfile(cdp, 'T8 local Save draft');
    await patchExistingProfile(baseUrl, cookie, saveProfileTarget.id, (profile) => { profile.name = 'T8 external Save'; });
    const saveCheck = createFetchInterceptor(cdp);
    await saveCheck.enable('*/api/state*');
    const saveBefore = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    const staleSave = await waitForValue('T8 stale Save response before comparison', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > saveBefore && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(staleSave.status, 409, 'Save conflict starts a comparison read');
    await waitForValue('T8 held Save conflict check', async () => saveCheck.paused[0] || null);
    await saveCheck.fulfillAt(0, { error: 'T8_CHECK_FAILED' }, 503);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'F' && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'failed Save conflict checking ends in F rather than Gone');
    assert.notEqual(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'), 'G',
      'a failed Save check is not false absence');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''"),
      /no longer exists on the server/i, 'the failed Save notice text never claims the target is gone');
    const failedSaveNotice = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice');
    assert.equal(failedSaveNotice.resultId, 'SAVE_CONFLICT', 'the failed Save check keeps its rejection lead');
    assert.match(failedSaveNotice.resultText || '', /not applied/i, 'the failed Save check keeps the rejection text');
    assert.equal(typeof failedSaveNotice.attempted.target.revision, 'string', 'the failed Save check keeps the attempted profile proof');
    assert.equal(typeof failedSaveNotice.attempted.selection.revision, 'string', 'the failed Save check keeps the attempted selection proof');
    assert.ok(savedById(await savedProfiles(fx.dataDir), saveProfileTarget.id)[0], 'the failed Save check does not remove its present target');
    saveCheck.autoContinueAfter(0);
    const saveRetryBefore = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length;
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('T8 Save check retry', async () => {
      const reads = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state'));
      return reads.length > saveRetryBefore && reads[reads.length - 1].status !== undefined ? reads[reads.length - 1] : null;
    });
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.present",
      'valid retry confirms the Save target is present');
    await saveCheck.disable();
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    const saveAbsenceState = await httpJson(baseUrl, cookie, '/api/state');
    const saveAbsenceTarget = (saveAbsenceState.body.profiles as any[]).find((profile) => profile.id === saveProfileTarget.id);
    assert.ok(saveAbsenceTarget, 'the Save absence target is present before another client deletes it');
    assert.equal((await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(saveProfileTarget.id)}`, {
      method: 'DELETE', body: JSON.stringify({ expectedRevision: saveAbsenceTarget.revision, expectedActiveRevision: saveAbsenceState.body.activeRevision }),
    })).status, 200, 'another client removes the reviewed Save target');
    const absentSaveBefore = saveCount(requests);
    await clickSelector(cdp, '#profileConflict [data-profile="review-save"]');
    const absentSave = await waitForValue('T8 Save against a removed target', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > absentSaveBefore && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(absentSave.status, 409, 'Save against a removed target is a missing-target conflict');
    const absentSaveReplay = await httpJson(baseUrl, cookie, '/api/profiles', { method: 'POST', body: absentSave.postData });
    assert.equal(absentSaveReplay.status, 409, 'the Save missing-target replay remains a 409');
    assert.equal(absentSaveReplay.body.currentRevision, null, 'Save missing-target conflict reports currentRevision null');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.present === false",
      'T8 confirms Save target absence only after a valid read');
    const goneSaveText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(goneSaveText.includes('This profile no longer exists on the server. You can duplicate the draft or discard it.'),
      'the confirmed Save absence uses the Gone text');
    assert.equal(goneSaveText.includes('No saved copy was found for this draft.'), false,
      'a saved target that is gone is never described as a never-saved draft');

    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(deleteProfileTarget.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(deleteProfileTarget.id)}`, 'T8 Delete target');
    await renameProfile(cdp, 'T8 local Delete draft');
    await patchExistingProfile(baseUrl, cookie, deleteProfileTarget.id, (profile) => { profile.name = 'T8 external Delete'; });
    const deleteCheck = createFetchInterceptor(cdp);
    await deleteCheck.enable('*/api/state*');
    const deleteBefore = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`).length;
    await clickDeleteConfirm(cdp);
    const staleDelete = await waitForValue('T8 stale Delete response before comparison', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`);
      return calls.length > deleteBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(staleDelete.status, 409, 'Delete conflict starts a comparison read');
    await waitForValue('T8 held Delete conflict check', async () => deleteCheck.paused[0] || null);
    await deleteCheck.fulfillAt(0, { error: 'T8_CHECK_FAILED' }, 503);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'F' && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'failed Delete conflict checking ends in F rather than Gone');
    assert.notEqual(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'), 'G',
      'a failed Delete check is not false absence');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''"),
      /no longer exists on the server/i, 'the failed Delete notice text never claims the target is gone');
    const failedDeleteNotice = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice');
    assert.equal(failedDeleteNotice.resultId, 'DELETE_CONFLICT', 'the failed Delete check keeps its rejection lead');
    assert.match(failedDeleteNotice.resultText || '', /not applied/i, 'the failed Delete check keeps the rejection text');
    assert.equal(typeof failedDeleteNotice.attempted.target.revision, 'string', 'the failed Delete check keeps the attempted profile proof');
    assert.equal(typeof failedDeleteNotice.attempted.selection.revision, 'string', 'the failed Delete check keeps the attempted selection proof');
    assert.ok(savedById(await savedProfiles(fx.dataDir), deleteProfileTarget.id)[0], 'the failed Delete check leaves its present target intact');
    deleteCheck.autoContinueAfter(0);
    const deleteRetryBefore = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length;
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('T8 Delete check retry', async () => {
      const reads = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state'));
      return reads.length > deleteRetryBefore && reads[reads.length - 1].status !== undefined ? reads[reads.length - 1] : null;
    });
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.present",
      'valid retry confirms the Delete target is present');
    await deleteCheck.disable();
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    const deleteAbsenceState = await httpJson(baseUrl, cookie, '/api/state');
    const deleteAbsenceTarget = (deleteAbsenceState.body.profiles as any[]).find((profile) => profile.id === deleteProfileTarget.id);
    assert.ok(deleteAbsenceTarget, 'the Delete absence target is present before another client deletes it');
    assert.equal((await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`, {
      method: 'DELETE', body: JSON.stringify({ expectedRevision: deleteAbsenceTarget.revision, expectedActiveRevision: deleteAbsenceState.body.activeRevision }),
    })).status, 200, 'another client removes the reviewed Delete target');
    const absentDeleteBefore = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`).length;
    await clickSelector(cdp, '#profileConflict [data-profile="review-delete"]');
    await waitForExpression(cdp, '!!document.querySelector("#modalRoot .modal")', 'T8 reviewed Delete asks its normal confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    const absentDelete = await waitForValue('T8 Delete against a removed target', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`);
      return calls.length > absentDeleteBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(absentDelete.status, 409, 'Delete against a removed target is a missing-target conflict');
    const absentDeleteReplay = await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(deleteProfileTarget.id)}`, {
      method: 'DELETE', body: absentDelete.postData,
    });
    assert.equal(absentDeleteReplay.status, 409, 'the Delete missing-target replay remains a 409');
    assert.equal(absentDeleteReplay.body.currentRevision, null, 'Delete missing-target conflict reports currentRevision null');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.present === false",
      'T8 confirms Delete target absence only after a valid read');

    const latest = await httpJson(baseUrl, cookie, '/api/state');
    const target = (latest.body.profiles as any[]).find((profile) => profile.id === activateProfileTarget.id);
    assert.ok(target, 'the T8 Activate target exists before the external Delete');
    const externalDelete = await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(activateProfileTarget.id)}`, {
      method: 'DELETE', body: JSON.stringify({ expectedRevision: target.revision, expectedActiveRevision: latest.body.activeRevision }),
    });
    assert.equal(externalDelete.status, 200, 'the other client removes the Activate target');
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(activateProfileTarget.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(activateProfileTarget.id)}`, 'T8 stale Activate target remains open');
    const activateCheck = createFetchInterceptor(cdp);
    await activateCheck.enable('*/api/state*');
    const activateBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const missingActivate = await waitForValue('T8 Activate 404 response', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activateBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(missingActivate.status, 404, 'missing Activate target does not immediately claim Gone');
    await waitForValue('T8 held Activate 404 check', async () => activateCheck.paused[0] || null);
    await activateCheck.fulfillAt(0, { error: 'T8_CHECK_FAILED' }, 503);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'F' && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'failed check after Activate 404 remains F');
    assert.notEqual(await evaluateInPage<string>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind'), 'G',
      'the failed 404 check is not confirmed absence');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''"),
      /no longer exists on the server/i, 'the failed Activate notice text never claims the target is gone');
    const failedActivateNotice = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice');
    assert.equal(failedActivateNotice.resultId, 'ACTIVATE_REJECTED', 'the failed Activate check keeps its rejection lead');
    assert.match(failedActivateNotice.resultText || '', /did not change the active selection/i,
      'the failed Activate check keeps the rejection text');
    assert.equal(typeof failedActivateNotice.attempted.target.revision, 'string', 'the failed Activate check keeps the attempted profile proof');
    assert.equal(typeof failedActivateNotice.attempted.selection.revision, 'string', 'the failed Activate check keeps the attempted selection proof');
    activateCheck.autoContinueAfter(0);
    const goneRetryBefore = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state')).length;
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForValue('T8 valid absent check after Activate 404', async () => {
      const reads = requests.filter((entry) => entry.method === 'GET' && entry.url.includes('/api/state'));
      return reads.length > goneRetryBefore && reads[reads.length - 1].status !== undefined ? reads[reads.length - 1] : null;
    });
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected.target.present === false",
      'only the valid absent response proves Gone');
    const goneText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.ok(goneText.includes('This profile no longer exists on the server. You can duplicate the draft or discard it.'),
      'the confirmed Activate absence uses the Gone text');
    assert.equal(goneText.includes('No saved copy was found for this draft.'), false,
      'a saved target that is gone is never described as a never-saved draft');
    // T12 Medium 2: edit the Gone draft first, so Duplicate has real content to
    // keep; the old test duplicated an unedited template and proved nothing.
    await evaluateInPage(cdp, `(() => {
      window.OrcaApp.profile.blocked.push({
        id: 'gone-keep-rule', provider: 'claude', model: 'opus', effort: 'high', reason: 'kept through duplicate',
      });
      window.OrcaApp.touch();
      return true;
    })()`);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).draft.blocked.some(rule => rule.id === 'gone-keep-rule')",
      'the Gone draft carries the edited block rule');
    const duplicateBefore = await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.id');
    await clickSelector(cdp, '#profileBar [data-profile="copy"]');
    await waitForExpression(cdp, '!!document.querySelector("#modalRoot .modal input")', 'T12 Duplicate is available after confirmed Gone');
    await replaceText(cdp, '#modalRoot .modal input', 'T12 duplicate after Gone');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.primary');
    await waitForExpression(cdp,
      `window.OrcaApp.profile.id !== ${JSON.stringify(duplicateBefore)} && window.OrcaApp.profile.name === 'T12 duplicate after Gone' && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'N'`,
      'T12 Duplicate stages the Gone draft under a new unsaved id');
    const duplicatedDraft = await evaluateInPage<any>(cdp, `(() => {
      const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
      return { id: v.profileId, rules: (v.draft.blocked || []).map(rule => rule.id), name: v.draft.name };
    })()`);
    assert.ok(duplicatedDraft.rules.includes('gone-keep-rule'), 'Duplicate keeps the edited Gone draft content');
    const duplicateSavesBefore = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    const duplicateSave = await waitForValue('T12 Duplicate Save as create', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > duplicateSavesBefore && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(duplicateSave.status, 200, 'the duplicate saves under the new id');
    const duplicateBody = JSON.parse(duplicateSave.postData!) as any;
    assert.equal(duplicateBody.expectedRevision, 'create', 'the duplicate Save uses the create marker');
    assert.equal(duplicateBody.id, duplicatedDraft.id, 'the duplicate Save posts the staged id');
    assert.ok((duplicateBody.blocked || []).some((rule: any) => rule.id === 'gone-keep-rule'),
      'the duplicate Save posts the edited Gone draft content');
    const savedDuplicate = savedById(await savedProfiles(fx.dataDir), duplicatedDraft.id);
    assert.equal(savedDuplicate.length, 1, 'the duplicate exists as a new saved profile');
    const duplicateFile = JSON.parse(await readFile(path.join(fx.dataDir, 'profiles', savedDuplicate[0].file), 'utf8')) as any;
    assert.ok((duplicateFile.blocked || []).some((rule: any) => rule.id === 'gone-keep-rule'),
      'the duplicate on disk keeps the edited Gone draft content');
    await activateCheck.disable();
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 fix2 T4: a template create collision is reviewed before the colliding draft is saved', { timeout: 120_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the T4 create-collision evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix2-t4', ['T4 existing']);
    const { cdp, requests } = fx;
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, `(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const method = String(init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
        if (method !== 'POST' || url.pathname !== '/api/profiles/new') return original(input, init);
        window.fetch = original;
        const templateResponse = await original(input, init);
        const template = await templateResponse.clone().json();
        const collision = { ...template.profile, name: 'T4 external collision', expectedRevision: 'create' };
        const write = await original('/api/profiles', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(collision),
        });
        window.__t4Collision = { id: template.profile.id, status: write.status };
        return templateResponse;
      };
      return true;
    })()`);
    await clickSelector(cdp, '#profileBar [data-profile="new"]');
    await waitForExpression(cdp, '!!document.querySelector("#modalRoot .modal input")', 'T4 template name prompt');
    await replaceText(cdp, '#modalRoot .modal input', 'T4 colliding draft');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.primary');
    await waitForExpression(cdp,
      "window.__t4Collision && window.__t4Collision.status === 200 && window.OrcaApp.profile.id === window.__t4Collision.id && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'N'",
      'the external client saves the template id before the draft is staged');
    const savesBefore = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    const collisionSave = await waitForValue('T4 create collision Save', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > savesBefore && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(collisionSave.status, 409, 'staging a colliding id does not silently overwrite the external profile');
    await waitForProfileConflict(cdp);
    const conflict = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice');
    assert.equal(conflict.kind, 'R', 'the create collision enters a reviewed conflict');
    assert.equal(conflict.inspected.target.present, true, 'comparison proves the colliding target is present');
    assert.equal(conflict.inspected.target.profile.name, 'T4 external collision', 'comparison shows the colliding saved record');
    assert.equal(await evaluateInPage<string>(cdp, 'window.OrcaApp.profile.name'), 'T4 colliding draft', 'the staged draft remains intact');
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict [data-profile=\"review-save\"]')",
      'T4 Keep opens a separate reviewed Save decision');
    const collisionActions = await evaluateInPage<string[]>(cdp, `Array.from(document.querySelectorAll('#profileConflict button[data-profile]')).map((button) => button.getAttribute('data-profile'))`);
    assert.deepEqual(collisionActions.filter((action) => action?.startsWith('review-')), ['review-save'],
      'a staged create collision offers reviewed Save only');
    const reviewed = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected');
    const reviewedSavesBefore = saveCount(requests);
    await clickSelector(cdp, '#profileConflict [data-profile="review-save"]');
    const reviewedSave = await waitForValue('T4 reviewed create-collision Save', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > reviewedSavesBefore && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(reviewedSave.status, 200, 'the explicit reviewed Save applies the colliding draft');
    assert.equal(JSON.parse(reviewedSave.postData!).expectedRevision, reviewed.target.revision,
      'the reviewed collision uses the inspected profile proof');
    assert.equal(savedById(await savedProfiles(fx.dataDir), conflict.inspected.target.profile.id)[0].name, 'T4 colliding draft',
      'the reviewed draft is the final saved copy');
    await evaluateInPage(cdp, `(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const method = String(init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
        if (method !== 'POST' || url.pathname !== '/api/profiles/new') return original(input, init);
        window.fetch = original;
        const templateResponse = await original(input, init);
        const template = await templateResponse.clone().json();
        const collision = { ...template.profile, name: 'T4 keep saved collision', expectedRevision: 'create' };
        const write = await original('/api/profiles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(collision) });
        window.__t4Discard = { id: template.profile.id, status: write.status };
        return templateResponse;
      };
      return true;
    })()`);
    await clickSelector(cdp, '#profileBar [data-profile="new"]');
    await waitForExpression(cdp, '!!document.querySelector("#modalRoot .modal input")', 'T4 local-discard template prompt');
    await replaceText(cdp, '#modalRoot .modal input', 'T4 staged draft to discard');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.primary');
    await waitForExpression(cdp,
      "window.__t4Discard && window.__t4Discard.status === 200 && window.OrcaApp.profile.id === window.__t4Discard.id && window.OrcaProfileEditorState.view(window.OrcaApp.editor).baseState === 'N'",
      'T4 stages a draft whose id already has an external saved copy');
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await waitForExpression(cdp, '!!document.querySelector("#modalRoot .modal")', 'T4 staged Delete asks to discard the local draft');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
    await waitForExpression(cdp,
      "window.OrcaApp.profile.id !== window.__t4Discard.id && !document.querySelector('#profileConflict')",
      'T4 Discard removes only the staged draft and returns to an editor');
    const discardedCollisionId = await evaluateInPage<string>(cdp, 'window.__t4Discard.id');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(discardedCollisionId)}`).length, 0,
      'discarding the staged draft sends no DELETE to the saved copy');
    assert.equal(savedById(await savedProfiles(fx.dataDir), discardedCollisionId).length, 1,
      'discarding the staged collision leaves the saved profile row intact');
    assert.equal(savedById(await savedProfiles(fx.dataDir), discardedCollisionId)[0].name, 'T4 keep saved collision',
      'discarding the staged collision leaves the saved copy unchanged');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 fix2 T12: a truncated live Save response is ambiguous after the server commits', { timeout: 120_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the T12 broken-stream evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  let streamCdp: CdpClient | undefined;
  let proxyServer: Server | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix2-t12', ['T12 stream Save', 'T12 stream Activate', 'T12 stream Delete']);
    const { baseUrl, cookie, browser, profiles } = fx;
    const [A, B, C] = profiles;
    const proxy = await startBrokenResponseProxy(baseUrl, ['/api/profiles', '/api/active', '/api/profiles/']);
    proxyServer = proxy.server;
    const streamTab = await openNewTab(browser.browserCdp, browser.port, `${proxy.url}/index.html`);
    streamCdp = streamTab.cdp;
    await streamCdp.send('Network.enable');
    await streamCdp.send('Page.enable');
    await streamCdp.send('Runtime.enable');
    await streamCdp.send('Network.setCookie', {
      name: 'orca_session',
      value: cookie.slice(cookie.indexOf('=') + 1),
      url: proxy.url,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(streamCdp);
    const loadingFailures: any[] = [];
    streamCdp.on('Network.loadingFailed', (event) => loadingFailures.push(event));
    await enablePage(streamCdp, proxy.url);
    await openLegacyProfileTab(streamCdp);
    await setLegacyLanguageForTest(streamCdp, 'en');
    await evaluateInPage(streamCdp, `window.OrcaApp.switchProfile(${JSON.stringify(A.id)})`);
    await waitForExpression(streamCdp, `window.OrcaApp.profile.id === ${JSON.stringify(A.id)}`, 'T12 stream profile');
    await renameProfile(streamCdp, 'T12 committed despite broken stream');
    const previousSaves = saveCount(requests);
    await clickSelector(streamCdp, '#profileBar [data-profile="save"]');
    const brokenSave = await waitForValue('T12 browser Save request through the stream proxy', async () => {
      const saves = profileRequests(requests, 'POST', '/api/profiles');
      return saves.length > previousSaves && saves[saves.length - 1].status !== undefined ? saves[saves.length - 1] : null;
    });
    assert.equal(brokenSave.status, 200, 'the browser received response headers from the successful server write');
    await waitForExpression(streamCdp,
      "window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingWrite === null && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R'",
      'the failed body stream becomes an ambiguous result and starts a comparison');
    const saved = savedById(await savedProfiles(fx.dataDir), A.id)[0];
    assert.ok(saved, 'the server committed the Save before the response stream broke');
    assert.equal(saved.name, 'T12 committed despite broken stream', 'the persisted state proves the write may have succeeded');
    assert.equal(saveCount(requests), previousSaves + 1, 'the adapter does not retry a Save after the broken stream');
    await delay(400);
    assert.equal(saveCount(requests), previousSaves + 1, 'no delayed automatic retry follows the ambiguous settlement');
    assert.ok(loadingFailures.some((event) => /CONTENT_LENGTH_MISMATCH|ERR_CONTENT_LENGTH_MISMATCH/i.test(String(event.errorText || ''))),
      `Chrome reports an actual broken response stream: ${JSON.stringify(loadingFailures)}`);
    const unknownSaveText = await evaluateInPage<string>(streamCdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(unknownSaveText.includes('Could not confirm whether the profile was saved. Check the latest values before trying again.'),
      'T12 renders the exact UNKNOWN_SAVE lead after the committed write stream breaks');
    assert.equal(unknownSaveText.includes('This save was not applied.'), false,
      'T12 does not report a possibly committed Save as rejected');
    await clickSelector(streamCdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(streamCdp,
      "!document.querySelector('#profileConflict') || !!document.querySelector('#modalRoot .modal')",
      'T12 Save uncertainty recovery settles or asks before discarding');
    if (await evaluateInPage<boolean>(streamCdp, '!!document.querySelector("#modalRoot .modal")')) {
      await evaluateInPage(streamCdp, "document.querySelector('#modalRoot .modal .modal-actions button:not(.danger)').click()");
    }
    await evaluateInPage(streamCdp, `window.OrcaApp.switchProfile(${JSON.stringify(B.id)})`);
    await waitForExpression(streamCdp, `window.OrcaApp.profile.id === ${JSON.stringify(B.id)}`, 'T12 Activate stream profile');
    const activatesBefore = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(streamCdp, '#profileBar [data-profile="activate"]');
    await waitForValue('T12 broken Activate response', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activatesBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    await waitForExpression(streamCdp,
      "window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingWrite === null && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'R'",
      'a broken Activate stream is classified as an ambiguous committed result');
    const unknownActivateText = await evaluateInPage<string>(streamCdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(unknownActivateText.includes('Could not confirm whether the active selection changed. Check the latest values before trying again.'),
      'T12 renders UNKNOWN_ACTIVATE after the committed Activate stream breaks');
    assert.equal(unknownActivateText.includes('This Activate request did not change the active selection.'), false,
      'T12 does not report a possibly committed Activate as rejected');
    await clickSelector(streamCdp, '#profileConflict [data-profile="load-latest"]');
    if (await evaluateInPage<boolean>(streamCdp, '!!document.querySelector("#modalRoot .modal")')) {
      await evaluateInPage(streamCdp, "document.querySelector('#modalRoot .modal .modal-actions button.danger').click()");
    }
    await waitForExpression(streamCdp, "!document.querySelector('#profileConflict')", 'T12 refreshes the selection proof after ambiguous Activate');
    await evaluateInPage(streamCdp, `window.OrcaApp.switchProfile(${JSON.stringify(C.id)})`);
    await waitForExpression(streamCdp, `window.OrcaApp.profile.id === ${JSON.stringify(C.id)}`, 'T12 Delete stream profile');
    const deletesBefore = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(C.id)}`).length;
    await clickDeleteConfirm(streamCdp);
    const brokenDelete = await waitForValue('T12 broken Delete response', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(C.id)}`);
      return calls.length > deletesBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(brokenDelete.status, 200, 'the server commits Delete before the response stream breaks');
    await waitForExpression(streamCdp,
      "window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingWrite === null && window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G'",
      'a broken Delete stream is reconciled by the resulting absent target read');
    const unknownDeleteText = await evaluateInPage<string>(streamCdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.ok(unknownDeleteText.includes('Could not confirm whether the profile was deleted. Check the latest values before trying again.'),
      'T12 renders UNKNOWN_DELETE after the committed Delete stream breaks');
    assert.equal(unknownDeleteText.includes('This delete was not applied.'), false,
      'T12 does not report a possibly committed Delete as rejected');
    fx.readRecorder.assertNone();
  } finally {
    streamCdp?.close();
    if (proxyServer?.listening) await closeFixtureServer(proxyServer);
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome G2 fix2 T6: known-none and Unknown Delete, failed Latest retry, and clean versus dirty Settings recovery', { timeout: 180_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the T6 recovery evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix2-t6', ['T6 A', 'T6 B', 'T6 C']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const [A, B, C] = profiles;
    await rm(path.join(fx.dataDir, 'active-profile.json'), { force: true });
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');
    await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(A.id)})`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(A.id)}`, 'T6 profile A');
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true',
      'eligible clean Settings reload establishes the known-none selection proof');
    const knownNoneSelection = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection');
    assert.equal(knownNoneSelection.known === true && knownNoneSelection.activeId === null, true,
      `initial state is a known no-selection proof: ${JSON.stringify(knownNoneSelection)}`);

    const deleteA = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(A.id)}`).length;
    await clickDeleteConfirm(cdp);
    const deletedA = await waitForValue('T6 known-none Delete', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(A.id)}`);
      return calls.length > deleteA && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(deletedA.status, 200, 'Delete with a displayed known-none selection succeeds');
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(B.id)}`, 'fallback profile B after deleting A');
    assert.equal(
      await evaluateInPage<boolean>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true && window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.activeId === null'),
      true,
      'deleting a nonactive record retains the known-none selection proof',
    );
    await activateExistingProfile(baseUrl, cookie, B.id);
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.activeId === ${JSON.stringify(B.id)}`,
      'clean Settings reload adopts B before active Delete');
    const deleteActiveB = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(B.id)}`).length;
    await clickDeleteConfirm(cdp);
    const deletedActiveB = await waitForValue('T6 active Delete after known-none', async () => {
      const calls = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(B.id)}`);
      return calls.length > deleteActiveB && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    });
    assert.equal(deletedActiveB.status, 200, 'Delete of the selected profile succeeds after a known selection');
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(C.id)}`, 'fallback profile C after deleting active B');
    assert.equal(
      await evaluateInPage<boolean>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === false'),
      true,
      'deleting the selected profile invalidates selection proof and makes it Unknown',
    );

    const deletesBeforeUnknown = profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(C.id)}`).length;
    await clickSelector(cdp, '#profileBar [data-profile="delete"]');
    await delay(400);
    assert.equal(profileRequests(requests, 'DELETE', `/api/profiles/${encodeURIComponent(C.id)}`).length, deletesBeforeUnknown,
      'Unknown selection blocks Delete before confirmation or request');
    assert.equal(await evaluateInPage<boolean>(cdp, '!!document.querySelector("#modalRoot .modal")'), false,
      'Unknown Delete does not open a confirmation');
    assert.match(await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice')?.textContent || ''"),
      /Load the latest values/, 'Unknown Delete directs the user to explicit recovery');

    const failedLatest = createFetchInterceptor(cdp);
    await failedLatest.enable('*/api/state*');
    await clickSelector(cdp, '#view [data-profile="load-latest"]');
    await waitForValue('T6 first Load latest request', async () => failedLatest.paused[0] || null);
    await failedLatest.fulfillAt(0, { error: 'SYNTHETIC_READ_FAILURE' }, 503);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === false && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'failed Latest leaves selection Unknown and clears the read ticket');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G'"), false,
      'failed Latest never claims the target is gone');
    failedLatest.autoContinueAfter(0);
    await clickSelector(cdp, '#view [data-profile="load-latest"]');
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'retry succeeds and restores the known-none selection');
    await failedLatest.disable();

    await activateExistingProfile(baseUrl, cookie, C.id);
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true && window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.activeId === ${JSON.stringify(C.id)}`,
      'clean Settings reload adopts the externally activated profile C');

    await evaluateInPage(cdp, `(() => { window.OrcaApp.profile.name = 'dirty settings draft'; window.OrcaApp.touch(); return true; })()`);
    const activeC = await httpJson(baseUrl, cookie, '/api/state');
    const activeCRevision = activeC.body.activeRevision;
    await httpJson(baseUrl, cookie, `/api/profiles/${encodeURIComponent(C.id)}`, {
      method: 'DELETE', body: JSON.stringify({ expectedRevision: (activeC.body.profiles as any[]).find((p) => p.id === C.id).revision, expectedActiveRevision: activeCRevision }),
    });
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, "window.OrcaApp.profile.name === 'dirty settings draft' && !window.OrcaProfileEditorState.view(window.OrcaApp.editor).pendingRead",
      'dirty Settings reload preserves the draft and settles');
    assert.equal(await evaluateInPage<boolean>(cdp, `window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.activeId === ${JSON.stringify(C.id)}`), true,
      'dirty Settings reload preserves the displayed selection C after another client deletes it');
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('real Chrome T14: the one OABC-to-Legacy entry works with an owner and a paired session and each proof field is required', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the T14 owner/paired evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  let pairedCdp: CdpClient | undefined;
  let pairedBrowserContextId: string | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix1-t14', ['Owner A', 'Paired B']);
    const { cdp, baseUrl, cookie, requests, profiles, browser } = fx;
    const dataDir = fx.dataDir;
    const ownerProfile = profiles[0];
    const pairedProfile = profiles[1];

    // One document exists: `/` serves OABC. There is no direct Legacy URL; the
    // old console opens only through OABC. This is asserted for both sessions.
    const assertOabcEntry = async (client: CdpClient, label: string) => {
      await waitForExpression(client, "!!document.querySelector('#oabcSurface') && document.getElementById('legacySurface').classList.contains('hidden')", `${label}: OABC is the only page at /`);
    };
    await assertOabcEntry(cdp, 'owner');

    // Create a paired device session through the shipped pairing routes.
    const pairing = await httpJson(baseUrl, cookie, '/api/pairing/create', { method: 'POST', body: '{}' });
    assert.equal(pairing.status, 200, 'the owner creates a pairing code');
    const redeemed = await httpJson(baseUrl, '', '/api/pairing/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: pairing.body.code, deviceName: 'G2 paired evidence' }),
    });
    assert.equal(redeemed.status, 200, 'the paired device redeems the code');
    const context = await browser.browserCdp.send('Target.createBrowserContext') as { browserContextId: string };
    pairedBrowserContextId = context.browserContextId;
    const pairedTab = await openNewTab(browser.browserCdp, browser.port, `${baseUrl}/index.html`, pairedBrowserContextId);
    pairedCdp = pairedTab.cdp;
    await pairedCdp.send('Network.enable');
    await pairedCdp.send('Page.enable');
    await pairedCdp.send('Runtime.enable');
    await pairedCdp.send('Network.setCookie', {
      name: 'orca_session',
      value: redeemed.body.token,
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    await enablePage(pairedCdp, baseUrl);
    const pairedRequests = recordNetwork(pairedCdp);
    await assertBrowserSessionCookie(cdp, baseUrl, cookie, 'owner');
    await assertBrowserSessionCookie(pairedCdp, baseUrl, `orca_session=${redeemed.body.token}`, 'paired');
    await assertOabcEntry(pairedCdp, 'paired');

    const runSession = async (
      client: CdpClient,
      sessionRequests: RecordedRequest[],
      profile: { id: string; name: string },
      label: string,
    ) => {
      await openLegacyProfileTab(client);
      await setLegacyLanguageForTest(client, 'en');
      await evaluateInPage<boolean>(client, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(profile.id)}); return true; })()`);
      await waitForExpression(client, `window.OrcaApp.profile.id === ${JSON.stringify(profile.id)}`, `${label}: the session profile`);

      // Stale Activate: another client writes the same profile first.
      await saveExistingProfile(baseUrl, cookie, profile.id, `${label} stale activate`);
      const activatesBefore = profileRequests(sessionRequests, 'POST', '/api/active').length;
      await clickSelector(client, '#profileBar [data-profile="activate"]');
      const staleActivate = await waitForValue(`${label}: the stale Activate request`, async () => {
        const calls = profileRequests(sessionRequests, 'POST', '/api/active');
        return calls.length > activatesBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
      }, 60_000);
      assert.equal(staleActivate.status, 409, `${label}: stale Activate is rejected`);
      await waitForProfileConflict(client);
      await clickSelector(client, '#profileConflict [data-profile="load-latest"]');
      await waitForExpression(client, "!document.querySelector('#profileConflict')", `${label}: the cleared Activate conflict`);

      // Stale Delete: a newer write makes the displayed profile proof stale.
      await saveExistingProfile(baseUrl, cookie, profile.id, `${label} stale delete`);
      const deletesBefore = profileRequests(sessionRequests, 'DELETE', `/api/profiles/${encodeURIComponent(profile.id)}`).length;
      await clickDeleteConfirm(client);
      const staleDelete = await waitForValue(`${label}: the stale Delete request`, async () => {
        const calls = profileRequests(sessionRequests, 'DELETE', `/api/profiles/${encodeURIComponent(profile.id)}`);
        return calls.length > deletesBefore && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
      }, 60_000);
      assert.equal(staleDelete.status, 409, `${label}: stale Delete is rejected`);
      await waitForProfileConflict(client);
      await clickSelector(client, '#profileConflict [data-profile="load-latest"]');
      await waitForExpression(client, "!document.querySelector('#profileConflict')", `${label}: the cleared Delete conflict`);

      // Save-first: a dirty Activate sends no request at all.
      await renameProfile(client, `${label} dirty`);
      const beforeSaveFirst = sessionRequests.filter((entry) =>
        entry.url.includes('/api/state') || entry.url.endsWith('/api/active') || entry.url.endsWith('/api/profiles')).length;
      await clickSelector(client, '#profileBar [data-profile="activate"]');
      try {
        await waitForExpression(
          client,
          "!!document.querySelector('#profileActionNotice') && document.querySelector('#profileActionNotice').textContent.includes('Save your changes first')",
          `${label}: the save-first answer`,
        );
      } catch (error) {
        const diag = await evaluateInPage<any>(client, `(() => {
          const v = window.OrcaProfileEditorState.view(window.OrcaApp.editor);
          return {
            action: document.querySelector('#profileActionNotice')?.textContent || '',
            conflict: document.querySelector('#profileConflict')?.textContent || '',
            modal: !!document.querySelector('#modalRoot .modal'),
            baseState: v.baseState, dirty: v.dirty, notice: v.notice && v.notice.kind,
            pendingWrite: !!v.pendingWrite, pendingRead: !!v.pendingRead, dialog: !!v.dialog,
            profileName: window.OrcaApp.profile && window.OrcaApp.profile.name,
          };
        })()`);
        throw new Error(`${label}: save-first timeout ${JSON.stringify(diag)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(
        sessionRequests.filter((entry) =>
          entry.url.includes('/api/state') || entry.url.endsWith('/api/active') || entry.url.endsWith('/api/profiles')).length,
        beforeSaveFirst,
        `${label}: a dirty Activate sends no Save, no Activate and no state read`,
      );
      await saveProfile(client, sessionRequests, saveCount(sessionRequests));
    };
    await runSession(cdp, requests, ownerProfile, 'owner');
    await runSession(pairedCdp, pairedRequests, pairedProfile, 'paired');

    // Omit each proof in the browser's actual UI write. These cases used to be
    // route-only checks; now a binding mutation fails the expected stale-409
    // outcome because the server rejects the dropped field with 400 first.
    const prepareOwnerEditor = async () => {
      const isDirty = await evaluateInPage<boolean>(cdp, "!document.getElementById('dirtyFlag').classList.contains('hidden')");
      if (isDirty) {
        await clickSelector(cdp, '#profileBar [data-profile="revert"]');
        await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the omitted-proof draft discard confirmation');
        await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger');
        await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed omitted-proof discard confirmation');
        await waitForExpression(cdp, "document.getElementById('dirtyFlag').classList.contains('hidden')", 'the clean omitted-proof editor');
      }
      const state = await httpJson(baseUrl, cookie, '/api/state');
      assert.equal(state.status, 200, 'the owner can refresh the saved pair between omission cases');
      const saved = (state.body.profiles as any[]).find((entry) => entry.id === ownerProfile.id);
      assert.ok(saved, 'the owner profile remains saved between omission cases');
      await evaluateInPage(cdp, 'window.OrcaApp.load()');
      await waitForExpression(
        cdp,
        `window.OrcaProfileEditorState.view(window.OrcaApp.editor).base.revision === ${JSON.stringify(saved.revision)}`,
        'the fresh owner revision before the next omission',
      );
      await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(ownerProfile.id)}`, 'the owner editor after fresh entry');
    };
    const assertOmittedBrowserWrite = async (method: string, suffix: string, field: string, action: () => Promise<void>) => {
      const matching = profileRequests(requests, method, suffix);
      const persisted = savedById(await savedProfiles(dataDir), ownerProfile.id)[0];
      assert.ok(persisted, 'the owner profile exists before the omitted-proof request');
      const filePath = path.join(dataDir, 'profiles', persisted.file);
      const bytesBefore = await readFile(filePath);
      await action();
      const request = await waitForValue(`${method} ${suffix} with omitted ${field}`, async () => {
        const current = profileRequests(requests, method, suffix);
        if (current.length <= matching.length) return null;
        return current[current.length - 1].status === undefined ? null : current[current.length - 1];
      });
      assert.equal(request.status, 400, `${method} missing ${field} is rejected before the stale-proof result`);
      assert.throws(
        () => assert.equal(request.status, 409, `${method} with ${field} should reach the stale-proof conflict`),
        { name: 'AssertionError' },
        `the stale-proof browser assertion goes red when ${field} is omitted`,
      );
      assert.ok(request.postData, 'the browser records the transmitted mutation body');
      assert.equal(Object.hasOwn(JSON.parse(request.postData!), field), false, `the browser write really omitted ${field}`);
      assert.deepEqual(await readFile(filePath), bytesBefore, 'the omitted proof leaves the saved profile bytes unchanged');
    };
    const staleProfileWrite = async () => saveExistingProfile(baseUrl, cookie, ownerProfile.id, `outside-${Date.now()}`);
    await prepareOwnerEditor();
    await renameProfile(cdp, `local-${Date.now()}`);
    await staleProfileWrite();
    await omitNextBrowserProof(cdp, 'POST', '/api/profiles', 'expectedRevision');
    await assertOmittedBrowserWrite('POST', '/api/profiles', 'expectedRevision', () => clickSelector(cdp, '#profileBar [data-profile="save"]'));

    await prepareOwnerEditor();
    await staleProfileWrite();
    await omitNextBrowserProof(cdp, 'POST', '/api/active', 'expectedRevision');
    await assertOmittedBrowserWrite('POST', '/api/active', 'expectedRevision', () => clickSelector(cdp, '#profileBar [data-profile="activate"]'));

    await prepareOwnerEditor();
    await activateExistingProfile(baseUrl, cookie, pairedProfile.id);
    await omitNextBrowserProof(cdp, 'POST', '/api/active', 'expectedActiveRevision');
    await assertOmittedBrowserWrite('POST', '/api/active', 'expectedActiveRevision', () => clickSelector(cdp, '#profileBar [data-profile="activate"]'));

    const deleteSuffix = `/api/profiles/${encodeURIComponent(ownerProfile.id)}`;
    await prepareOwnerEditor();
    await staleProfileWrite();
    await omitNextBrowserProof(cdp, 'DELETE', deleteSuffix, 'expectedRevision');
    await assertOmittedBrowserWrite('DELETE', deleteSuffix, 'expectedRevision', () => clickDeleteConfirm(cdp));

    await prepareOwnerEditor();
    await activateExistingProfile(baseUrl, cookie, pairedProfile.id);
    await omitNextBrowserProof(cdp, 'DELETE', deleteSuffix, 'expectedActiveRevision');
    await assertOmittedBrowserWrite('DELETE', deleteSuffix, 'expectedActiveRevision', () => clickDeleteConfirm(cdp));

    fx.readRecorder.assertNone();
  } finally {
    pairedCdp?.close();
    if (fx && pairedBrowserContextId) await fx.browser.browserCdp.send('Target.disposeBrowserContext', { browserContextId: pairedBrowserContextId }).catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// Item 283 G2 part 2 fix round 1, finding 5: the three REREVIEW3 findings and
// the real quota-guard input followed immediately by Save.
// ---------------------------------------------------------------------------
test('real Chrome G2 fix1: stale Activate uses displayed/reviewed proofs, dirty Activate after an active Delete sends nothing, and held comparisons never claim absence', { timeout: 300_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the REREVIEW3 evidence; set OABC_CHROME_PATH');
    return;
  }
  let fx: G2BrowserFixture | undefined;
  try {
    fx = await startG2BrowserFixture('oabc-g2-fix1-r3', ['R3 A', 'R3 B', 'R3 C', 'R3 D']);
    const { cdp, baseUrl, cookie, requests, profiles } = fx;
    const [A, B, C, D] = profiles;
    await openLegacyProfileTab(cdp);
    await setLegacyLanguageForTest(cdp, 'en');

    // REREVIEW3 Medium 1: a newer picker cache never supplies a write proof.
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(A.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(A.id)}`, 'the first R3 profile');
    await saveExistingProfile(baseUrl, cookie, A.id, 'external-three');
    await clickDeleteConfirm(cdp);
    await waitForProfileConflict(cdp);
    // Finding 7: an EN/TH toggle keeps focus on the same logical control.
    await evaluateInPage<boolean>(cdp, "(() => { document.querySelector('#profileConflict [data-profile=\"keep-draft\"]').focus(); return true; })()");
    await setLegacyLanguageForTest(cdp, 'th');
    assert.equal(
      await evaluateInPage<string>(cdp, "document.activeElement && document.activeElement.getAttribute('data-profile')"),
      'keep-draft',
      'the language switch keeps focus on Keep my draft',
    );
    await setLegacyLanguageForTest(cdp, 'en');
    await saveExistingProfile(baseUrl, cookie, A.id, 'external-four');
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(
      cdp,
      `(window.OrcaApp.state.profiles.find((entry) => entry.id === ${JSON.stringify(A.id)}) || {}).name === 'external-four'`,
      'the Settings reload refreshes the picker to external-four',
    );
    const activatesBeforeOrdinary = profileRequests(requests, 'POST', '/api/active').length;
    const savesBeforeOrdinary = saveCount(requests);
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(profileRequests(requests, 'POST', '/api/active').length, activatesBeforeOrdinary,
      'a completed comparison blocks ordinary Activate with no request');
    assert.equal(saveCount(requests), savesBeforeOrdinary, 'ordinary Activate sends no Save');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileActionNotice')?.textContent || ''"),
      /Review the latest values in this notice before continuing/,
      'the ordinary Activate is refused with REVIEW_FIRST',
    );
    await clickSelector(cdp, '#profileConflict [data-profile="keep-draft"]');
    await waitForExpression(cdp, "!!document.querySelector('#profileConflict [data-profile=\"review-activate\"]')", 'the reviewed Activate decision');
    const reviewedTarget = await evaluateInPage<any>(cdp, 'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.inspected');
    await clickSelector(cdp, '#profileConflict [data-profile="review-activate"]');
    const reviewedActivate = await waitForValue('the reviewed Activate request', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activatesBeforeOrdinary && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    }, 60_000);
    assert.equal(reviewedActivate.status, 409,
      'the reviewed snapshot is older than the later external write, so its own proof is rejected');
    const reviewedBody = JSON.parse(reviewedActivate.postData!) as any;
    assert.equal(reviewedBody.expectedRevision, reviewedTarget.target.revision,
      'the reviewed Activate proves the inspected profile revision, not the cache');
    assert.equal(reviewedBody.expectedActiveRevision, reviewedTarget.selection.revision,
      'the reviewed Activate proves the inspected selection revision');
    await waitForProfileConflict(cdp);
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the cleared reviewed-Activate conflict');

    // REREVIEW3 Medium 2: after deleting the active profile, a dirty next
    // editor gives SAVE_FIRST with zero requests before any selection check.
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the refreshed picker before the active Delete');
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(D.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(D.id)}`, 'the profile to delete actively');
    const activatesBeforeD = profileRequests(requests, 'POST', '/api/active').length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    const activateD = await waitForValue('the active profile Activate', async () => {
      const calls = profileRequests(requests, 'POST', '/api/active');
      return calls.length > activatesBeforeD && calls[calls.length - 1].status !== undefined ? calls[calls.length - 1] : null;
    }, 60_000);
    assert.equal(activateD.status, 200, 'the profile to delete is active');
    await clickDeleteConfirm(cdp);
    await waitForExpression(
      cdp,
      `!window.OrcaApp.state.profiles.some((entry) => entry.id === ${JSON.stringify(D.id)}) && window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === false`,
      'the active Delete leaves Unknown and opens the fallback',
    );
    await renameProfile(cdp, 'edited after delete');
    const beforeDirtyActivate = requests.filter((entry) => entry.url.includes('/api/state') || entry.url.endsWith('/api/active')).length;
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#profileActionNotice') && document.querySelector('#profileActionNotice').textContent.includes('Save your changes first')",
      'the dirty Activate after an active Delete answers save-first',
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
      requests.filter((entry) => entry.url.includes('/api/state') || entry.url.endsWith('/api/active')).length,
      beforeDirtyActivate,
      'the dirty Activate sends no state read and no Activate',
    );
    await clickSelector(cdp, '#profileBar [data-profile="save"]');
    await waitForValue('the saved fallback draft', async () => saveCount(requests) > 0, 60_000);
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(
      cdp,
      'window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.known === true',
      'the selection recovered by the eligible clean reload',
    );

    // REREVIEW3 Medium 3: while the comparison is held the notice never claims
    // the profile is gone; a valid absent read is what says it is gone.
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(A.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(A.id)}`, 'the profile for the held comparison');
    await saveExistingProfile(baseUrl, cookie, A.id, 'r3-three');
    const heldCompare = createFetchInterceptor(cdp);
    await heldCompare.enable('*/api/state*');
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await waitForValue('the held Activate comparison', async () => heldCompare.paused[0] || null, 60_000);
    const heldText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''");
    assert.match(heldText, /Checking the latest saved values/, 'the held notice says it is checking');
    assert.equal(/no longer exists on the server/i.test(heldText), false,
      'a held comparison never claims the profile is gone');
    const presentState = await httpJson(baseUrl, cookie, '/api/state');
    await heldCompare.fulfillAt(0, presentState.body, 200);
    await waitForProfileConflict(cdp);
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /r3-three/,
      'the valid present read supplies the newer profile comparison',
    );
    await heldCompare.disable();
    await clickSelector(cdp, '#profileConflict [data-profile="load-latest"]');
    await waitForExpression(cdp, "!document.querySelector('#profileConflict')", 'the cleared Activate comparison');

    // Establish Alpha as the displayed selection, then make the saved target
    // stale. While the browser's comparison read is held, select Beta and
    // prove Alpha absent so Gone still compares the independent selection.
    await activateExistingProfile(baseUrl, cookie, A.id);
    await evaluateInPage(cdp, 'window.OrcaApp.load()');
    await waitForExpression(cdp,
      `window.OrcaProfileEditorState.view(window.OrcaApp.editor).selection.activeId === ${JSON.stringify(A.id)}`,
      'the displayed Alpha selection proof');
    await saveExistingProfile(baseUrl, cookie, A.id, 'r3-four');
    const heldAbsence = createFetchInterceptor(cdp);
    await heldAbsence.enable('*/api/state*');
    await clickSelector(cdp, '#profileBar [data-profile="activate"]');
    await waitForValue('the held comparison before the absent read', async () => heldAbsence.paused[0] || null, 60_000);
    assert.equal(
      /no longer exists on the server/i.test(await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict')?.textContent || ''")),
      false,
      'absence is not claimed while the read that could prove it is still held',
    );
    const attemptedSelectionId = await evaluateInPage<string>(cdp,
      'window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.attempted.selection.activeId');
    assert.equal(attemptedSelectionId, A.id, 'the stale Activate captured Alpha as the attempted selection');
    await activateExistingProfile(baseUrl, cookie, B.id);
    const absentState = await httpJson(baseUrl, cookie, '/api/state');
    const absentBody = JSON.parse(JSON.stringify(absentState.body));
    absentBody.profiles = (absentBody.profiles as any[]).filter((entry) => entry.id !== A.id);
    await heldAbsence.fulfillAt(0, absentBody, 200);
    await waitForExpression(cdp, "window.OrcaProfileEditorState.view(window.OrcaApp.editor).notice.kind === 'G'", 'the confirmed gone notice');
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent"),
      /no longer exists on the server/i,
      'a valid absent read is what reports Gone',
    );
    const goneSelectionText = await evaluateInPage<string>(cdp, "document.querySelector('#profileConflict').textContent");
    assert.match(goneSelectionText, /The active profile selection changed\./,
      'real Chrome Gone still compares the attempted Alpha selection with inspected Beta');
    assert.match(goneSelectionText, /Latest selection“R3 B”/, 'real Chrome Gone labels the inspected Beta selection');
    assert.doesNotMatch(goneSelectionText, /The active profile selection is unchanged\./,
      'real Chrome Gone never claims selection equality when the selected ids differ');
    await heldAbsence.disable();

    // A real quota-guard input event followed at once by Save: the synchronous
    // touch must snapshot the new value (department-card.js:604-613).
    await evaluateInPage<boolean>(cdp, `(() => { window.OrcaApp.switchProfile(${JSON.stringify(B.id)}); return true; })()`);
    await waitForExpression(cdp, `window.OrcaApp.profile.id === ${JSON.stringify(B.id)}`, 'the profile for the quota guard');
    await waitForExpression(cdp, "!!document.querySelector('#deptList [data-field=\"quotaGuard\"]')", 'the quota guard input');
    const quotaSavesBefore = saveCount(requests);
    await evaluateInPage<boolean>(cdp, `(() => {
      const input = document.querySelector('#deptList [data-field="quotaGuard"]');
      input.value = '55';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#profileBar [data-profile="save"]').click();
      return true;
    })()`);
    const quotaSave = await waitForValue('the immediate Save after the quota input', async () => {
      const saves = requests.filter((entry) => entry.url.endsWith('/api/profiles') && entry.method === 'POST');
      return saves.length > quotaSavesBefore ? saves[saves.length - 1] : null;
    }, 60_000);
    const quotaBody = JSON.parse(quotaSave.postData!) as any;
    const department = Object.keys(quotaBody.departments || {})[0];
    assert.ok(department, 'the saved profile carries the department the input belonged to');
    assert.equal(
      Object.keys(quotaBody.departments || {}).some((key) => quotaBody.departments[key] && quotaBody.departments[key].swarm
        && quotaBody.departments[key].swarm.quotaGuardMinRemainingPercent === 55),
      true,
      'the Save immediately after the input event carries the new quota guard value',
    );
    await waitForValue('the quota Save response', async () => quotaSave.status !== undefined, 60_000);
    assert.equal(quotaSave.status, 200, 'the quota Save succeeds');
    const disk = await savedProfiles(fx.dataDir);
    const savedB = savedById(disk, B.id)[0];
    assert.ok(savedB, 'the quota profile is on disk');
    const savedProfileBody = JSON.parse(await readFile(path.join(fx.dataDir, 'profiles', savedB.file), 'utf8')) as any;
    assert.equal(
      Object.keys(savedProfileBody.departments || {}).some((key) => savedProfileBody.departments[key] && savedProfileBody.departments[key].swarm
        && savedProfileBody.departments[key].swarm.quotaGuardMinRemainingPercent === 55),
      true,
      `the quota guard value is persisted by the same Save: ${JSON.stringify(Object.keys(savedProfileBody.departments || {}))}`,
    );
    fx.readRecorder.assertNone();
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// Item 363 build-order piece 2 (363-RENDER-SIMPLE.md): draw gate, holds,
// release/deadline/select/picker and RP1-4/7/10-11.
// ---------------------------------------------------------------------------

const S2_H = { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' };
const S2_M = { provider: 'claude', agent: 'claude', model: 'opus', effort: 'medium' };
const S2_S = { provider: 'claude', agent: 'claude', model: 'sonnet', effort: 'medium' };

function s2Skip(t: any): boolean {
  if (findChromeExecutable()) return false;
  t.skip('Chrome is required for the 363 piece 2 browser cases; set OABC_CHROME_PATH');
  return true;
}

async function s2Settle(cdp: CdpClient): Promise<void> {
  await evaluateInPage(cdp, "new Promise(r => setTimeout(() => requestAnimationFrame(() => setTimeout(() => r(true), 60)), 60))");
}

async function s2Key(cdp: CdpClient, key: string, vk: number): Promise<void> {
  const code = key === ' ' ? 'Space' : key;
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}

async function s2Point(cdp: CdpClient, selector: string): Promise<{ x: number; y: number }> {
  const point = await evaluateInPage<{ x: number; y: number } | null>(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `element ${selector} must be visible`);
  return point;
}

async function s2OpenSettings(prefix: string): Promise<G2BrowserFixture> {
  const fx = await startG2BrowserFixture(prefix, ['Probe A']);
  try {
    await openLegacyProfileTab(fx.cdp);
    await setLegacyLanguageForTest(fx.cdp, 'en');
    await clickSelector(fx.cdp, '#legacySurface [data-tab="settings"]');
    await waitForExpression(fx.cdp, "!!document.querySelector('#view [data-settings-form]')", 'the Settings form');
    return fx;
  } catch (error) {
    await stopG2BrowserFixture(fx).catch(() => undefined);
    throw error;
  }
}

async function s2CardFixture(prefix: string, workers: any[]): Promise<{ fx: G2BrowserFixture; deptKey: string; card: string }> {
  const fx = await startG2BrowserFixture(prefix, ['Probe A']);
  try {
    const state = await httpJson(fx.baseUrl, fx.cookie, '/api/state');
    const profile = (state.body.profiles as any[]).find((entry) => entry.id === fx.profiles[0].id);
    assert.ok(profile, 'the fixture profile is readable');
    const deptKey = Object.keys(profile.departments || {})[0];
    assert.ok(deptKey, 'the fixture profile has a department');
    await patchExistingProfile(fx.baseUrl, fx.cookie, fx.profiles[0].id, (d) => {
      d.departments[deptKey].workers = workers;
      d.departments[deptKey].swarm = Object.assign({}, d.departments[deptKey].swarm, { quotaGuardMinRemainingPercent: 30 });
    });
    await fx.cdp.send('Page.reload', { ignoreCache: true });
    await waitForExpression(
      fx.cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'the reloaded fixture shell',
    );
    await openLegacyProfileTab(fx.cdp);
    await setLegacyLanguageForTest(fx.cdp, 'en');
    await evaluateInPage(fx.cdp, `window.OrcaApp.switchProfile(${JSON.stringify(fx.profiles[0].id)}); true`);
    const card = `#deptList [data-dept-card="${deptKey}"]`;
    await waitForExpression(
      fx.cdp,
      `Array.from(document.querySelectorAll('#deptList [data-dept-card]')).some((node) => node.getAttribute('data-dept-card') === ${JSON.stringify(deptKey)})`,
      'the department card',
    );
    await s2Settle(fx.cdp);
    return { fx, deptKey, card };
  } catch (error) {
    await stopG2BrowserFixture(fx).catch(() => undefined);
    throw error;
  }
}

test('363 S2: render gate is packaged, loaded before app and at most 160 lines', async () => {
  const gateFile = path.join(projectRoot, 'public', 'components', 'render-gate.js');
  assert.equal(fs.existsSync(gateFile), true, 'public/components/render-gate.js must exist');
  const gate = fs.readFileSync(gateFile, 'utf8');
  const lines = gate.trimEnd().split(/\r?\n/).length;
  assert.ok(lines <= 160, `render-gate.js is ${lines} lines (limit 160)`);
  assert.match(gate, /\(function \(global\) \{/, 'the helper is a classic script');
  assert.match(gate, /global\.OrcaRenderGate = /, 'the helper exposes OrcaRenderGate');
  assert.equal(gate.includes('import '), false, 'the helper is not a module');
  assert.equal(fs.existsSync(path.join(projectRoot, 'public', 'components', 'redraw.js')), false, 'redraw.js is not brought back');
  const rules: any = await new Function('specifier', 'return import(specifier)')(pathToFileURL(path.join(projectRoot, 'scripts', 'artifact-rules.mjs')).href);
  assert.ok(rules.PUBLIC_FILES.includes('components/render-gate.js'), 'PUBLIC_FILES lists components/render-gate.js');
  const index = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
  const gateTag = '<script src="/components/render-gate.js"></script>';
  const stateTag = '<script src="/components/profile-editor-state.js"></script>';
  assert.ok(index.includes(gateTag), 'index.html loads the render gate');
  assert.ok(index.indexOf(gateTag) < index.indexOf(stateTag), 'the render gate loads before the editor state');
  assert.ok(index.indexOf(stateTag) < index.indexOf('<script src="/app.js"></script>'), 'the state script still loads before app.js');
});

test('363 S2: background holds focused text with Refresh now outside the root, then releases on refresh or blur', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-hold-text');
  const cdp = fx.cdp;
  try {
    const field = '[data-settings-form] [name="optionsPath"]';
    await replaceText(cdp, field, 'synthetic unsaved path');
    await evaluateInPage(cdp, `window.__oldText = document.querySelector(${JSON.stringify(field)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    const held = await evaluateInPage<any>(cdp, `(() => {
      const old = window.__oldText, note = document.querySelector('[data-refresh-pending]'), btn = document.querySelector('[data-refresh-now]');
      return {
        same: old.isConnected && document.querySelector(${JSON.stringify(field)}) === old,
        value: old.value,
        focused: document.activeElement === old,
        noteVisible: !!note && getComputedStyle(note).display !== 'none',
        noteText: note ? note.textContent : '',
        noteInsideView: !!note && document.querySelector('#view').contains(note),
        buttonOutsideView: !!btn && !document.querySelector('#view').contains(btn),
      };
    })()`);
    assert.equal(held.same, true, 'the held root stays mounted');
    assert.equal(held.value, 'synthetic unsaved path');
    assert.equal(held.focused, true);
    assert.equal(held.noteVisible, true);
    assert.match(held.noteText, /Refresh pending\./);
    assert.match(held.noteText, /discards unsaved form text/i);
    assert.equal(held.noteInsideView, false);
    assert.equal(held.buttonOutsideView, true);
    await clickSelector(cdp, '[data-refresh-now]');
    await waitForExpression(cdp, `!window.__oldText.isConnected && !!document.querySelector(${JSON.stringify(field)})`, 'Refresh now replacement');
    assert.notEqual(await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(field)}).value`), 'synthetic unsaved path');
    await replaceText(cdp, field, 'second unsaved');
    await evaluateInPage(cdp, `window.__oldText = document.querySelector(${JSON.stringify(field)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, "window.__oldText.isConnected && document.activeElement === window.__oldText && window.__oldText.value === 'second unsaved'"), true);
    await evaluateInPage(cdp, 'window.__oldText.blur(); true');
    await waitForExpression(cdp, `!window.__oldText.isConnected && !!document.querySelector(${JSON.stringify(field)})`, 'blur releases the text hold');
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, "(() => { const n = document.querySelector('[data-refresh-pending]'); return !n || getComputedStyle(n).display === 'none'; })()"), true);
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2: outside pointer release flushes a held draw and the next click sends once', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-release');
  const cdp = fx.cdp;
  // Phone use is on hold in the UI since 2.1.0; this flow needs the device list.
  await evaluateInPage(cdp, 'window.OrcaSettingsPanel.phoneOnHold = false; window.OrcaApp.renderView(); true');
  await waitForExpression(cdp, "!!document.querySelector('#view [data-refresh-devices]')", 'the device list');
  const held = createFetchInterceptor(cdp);
  try {
    await held.enable('*/api/devices*');
    await evaluateInPage(cdp, "window.__oldRefresh = document.querySelector('#view [data-refresh-devices]'); true");
    const p = await s2Point(cdp, '#view [data-refresh-devices]');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await evaluateInPage(cdp, 'window.OrcaApp.renderView(); true');
    await s2Settle(cdp);
    assert.deepEqual(
      await evaluateInPage(cdp, "({ same: window.__oldRefresh.isConnected, note: (() => { const n = document.querySelector('[data-refresh-pending]'); return !!n && getComputedStyle(n).display !== 'none'; })() })"),
      { same: true, note: true },
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: -20, y: -20, button: 'none', buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: -20, y: -20, button: 'left', clickCount: 1 });
    await waitForExpression(cdp, "!window.__oldRefresh.isConnected && !!document.querySelector('#view [data-refresh-devices]')", 'outside release flush');
    assert.equal(held.paused.length, 0, 'outside release must not click the old button');
    await clickSelector(cdp, '#view [data-refresh-devices]');
    await waitForValue('one next-click request', async () => held.paused.length === 1);
    assert.equal(held.paused.length, 1, 'the next click sends exactly one request');
    await held.fulfillAt(0, { devices: [] }, 200);
    await s2Settle(cdp);
  } finally {
    await held.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2: password deadline clears and announces; ordinary text survives its deadline', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-deadline');
  const cdp = fx.cdp;
  try {
    await evaluateInPage(cdp, 'if (window.OrcaRenderGate) window.OrcaRenderGate.deadlineMs = 400; true');
    const pw = '[data-settings-form] input[name="currentPassword"]';
    const field = '[data-settings-form] [name="optionsPath"]';
    await replaceText(cdp, pw, 'synthetic');
    await evaluateInPage(cdp, `window.__oldPw = document.querySelector(${JSON.stringify(pw)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.deepEqual(
      await evaluateInPage(cdp, "({ same: window.__oldPw.isConnected, value: window.__oldPw.value, focused: document.activeElement === window.__oldPw })"),
      { same: true, value: 'synthetic', focused: true },
      'a filled password holds a background draw',
    );
    await waitForExpression(cdp, `!window.__oldPw.isConnected && !!document.querySelector(${JSON.stringify(pw)})`, 'password deadline draw', 5_000);
    assert.deepEqual(
      await evaluateInPage(cdp, "({ value: window.__oldPw.value, announce: (document.querySelector('[data-render-announce]') || {}).textContent || '' })"),
      { value: '', announce: 'Password cleared after inactivity.' },
    );
    await replaceText(cdp, field, 'synthetic text');
    await evaluateInPage(cdp, `window.__oldText = document.querySelector(${JSON.stringify(field)}); window.OrcaApp.renderView(); true`);
    await delay(900);
    assert.deepEqual(
      await evaluateInPage(cdp, "({ same: window.__oldText.isConnected, value: window.__oldText.value, focused: document.activeElement === window.__oldText })"),
      { same: true, value: 'synthetic text', focused: true },
      'ordinary text focus survives the deadline',
    );
    await evaluateInPage(cdp, 'window.__oldText.blur(); true');
    await waitForExpression(cdp, `!window.__oldText.isConnected && !!document.querySelector(${JSON.stringify(field)})`, 'ordinary text blur flush');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2: an open select holds a background draw until it closes', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, card } = await s2CardFixture('s2-select', [S2_H, S2_M]);
  const cdp = fx.cdp;
  try {
    const sel = `${card} [data-choice-list="workers"] .choice-row[data-index="1"] [data-field="effort"]`;
    const before = await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(sel)}).value`);
    const p = await s2Point(cdp, sel);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(sel)}).matches(':open')`, 'the select opens');
    await evaluateInPage(cdp, `window.__oldSelect = document.querySelector(${JSON.stringify(sel)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(
      await evaluateInPage<boolean>(cdp, `window.__oldSelect.isConnected && document.querySelector(${JSON.stringify(sel)}) === window.__oldSelect && window.__oldSelect.matches(':open')`),
      true,
      'the open select keeps its root mounted',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "(() => { const n = document.querySelector('[data-refresh-pending]'); return !!n && getComputedStyle(n).display !== 'none'; })()"),
      true,
      'the pending note is visible for an open select',
    );
    await s2Key(cdp, 'Escape', 27);
    await waitForExpression(cdp, `!window.__oldSelect.isConnected && !!document.querySelector(${JSON.stringify(sel)}) && !document.querySelector(${JSON.stringify(sel)}).matches(':open')`, 'select close flush');
    assert.equal(await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(sel)}).value`), before);
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2: a background draw refocuses the replacement profile picker with preventScroll', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx } = await s2CardFixture('s2-picker', [S2_H]);
  const cdp = fx.cdp;
  try {
    const result = await evaluateInPage<any>(cdp, `(() => {
      const picker = document.querySelector('#profileSelect');
      picker.focus({ preventScroll: true });
      window.__oldPicker = picker;
      window.__focusCalls = [];
      const original = HTMLElement.prototype.focus;
      window.__restoreFocus = () => { HTMLElement.prototype.focus = original; };
      HTMLElement.prototype.focus = function (opts) {
        if (this.id === 'profileSelect') window.__focusCalls.push(!!(opts && opts.preventScroll));
        return original.apply(this, arguments);
      };
      window.OrcaApp.renderView();
      const now = document.querySelector('#profileSelect');
      return {
        replaced: now !== picker,
        focused: document.activeElement === now,
        value: now ? now.value : null,
        preventScroll: window.__focusCalls[window.__focusCalls.length - 1],
      };
    })()`);
    await evaluateInPage(cdp, 'window.__restoreFocus(); true');
    assert.equal(result.replaced, true, 'the background draw replaced the view');
    assert.equal(result.focused, true, 'the replacement picker is focused');
    assert.equal(result.value, fx.profiles[0].id, 'the replacement picker keeps the current selection');
    assert.equal(result.preventScroll, true, 'focus uses preventScroll');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 RP1/RP2: refused duplicate and blank choices reset and refocus their select', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s2-choices', [S2_H, S2_M]);
  const cdp = fx.cdp;
  try {
    const W = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers`;
    const row = (i: number) => `${card} [data-choice-list="workers"] .choice-row[data-index="${i}"]`;
    const eff = row(1) + ' [data-field="effort"]';
    await evaluateInPage(cdp, `document.querySelector(${JSON.stringify(eff)}).focus(); true`);
    assert.equal(await evaluateInPage<boolean>(cdp, `document.activeElement === document.querySelector(${JSON.stringify(eff)})`), true);
    await s2Key(cdp, 'ArrowUp', 38);
    await s2Settle(cdp);
    const dup = await evaluateInPage<any>(cdp, `({ shown: document.querySelector(${JSON.stringify(eff)}).value, stored: ${W}[1].effort, focused: document.activeElement === document.querySelector(${JSON.stringify(eff)}) })`);
    assert.equal(dup.shown, dup.stored, 'duplicate refusal shows the stored effort');
    assert.equal(dup.stored, 'medium');
    assert.equal(dup.focused, true, 'the refused choice keeps focus on its replacement select');
    const prov = row(0) + ' [data-field="provider"]';
    await evaluateInPage(cdp, `document.querySelector(${JSON.stringify(prov)}).focus(); true`);
    await s2Key(cdp, 'ArrowUp', 38);
    await s2Settle(cdp);
    const blank = await evaluateInPage<any>(cdp, `({ shown: document.querySelector(${JSON.stringify(prov)}).value, stored: ${W}[0].provider, focused: document.activeElement === document.querySelector(${JSON.stringify(prov)}) })`);
    assert.equal(blank.shown, blank.stored, 'blank provider refusal shows the stored provider');
    assert.equal(blank.stored, 'claude');
    assert.equal(blank.focused, true, 'the blank refusal keeps focus on its replacement select');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 RP3/RP4: failed desktop and PC policy switches revert in place while text stays held', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-switches');
  const cdp = fx.cdp;
  const policy = createFetchInterceptor(cdp);
  try {
    const field = '[data-settings-form] [name="optionsPath"]';
    await evaluateInPage(cdp, `(() => {
      window.__rejectAuto = null;
      window.OrcaApp.isDesktop = () => true;
      window.OrcaApp.desktopInvoke = (command) => command === 'desktop_autostart_set'
        ? new Promise((resolve, reject) => { window.__rejectAuto = reject; })
        : Promise.resolve(true);
      window.OrcaApp.renderView();
      return true;
    })()`);
    await waitForExpression(cdp, "!!document.querySelector('#view [data-desktop-autostart]') && document.querySelector('#view [data-desktop-autostart]').checked === true", 'the desktop autostart checkbox');
    await clickSelector(cdp, '#view [data-desktop-autostart]');
    await waitForExpression(cdp, "typeof window.__rejectAuto === 'function'", 'the held autostart call');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#view [data-desktop-autostart]').checked"), false);
    await replaceText(cdp, field, 'synthetic unsaved path');
    await evaluateInPage(cdp, "window.__oldField = document.querySelector('[data-settings-form] [name=\"optionsPath\"]'); window.__rejectAuto(new Error('synthetic')); true");
    await waitForExpression(cdp, "document.querySelector('#view [data-desktop-autostart]').checked === true", 'autostart reverts from stored settings');
    assert.deepEqual(
      await evaluateInPage(cdp, "({ same: window.__oldField.isConnected, value: window.__oldField.value, focused: document.activeElement === window.__oldField })"),
      { same: true, value: 'synthetic unsaved path', focused: true },
      'the held Settings root keeps its text while the failed switch reverts',
    );
    await evaluateInPage(cdp, 'window.__oldField.blur(); true');
    await waitForExpression(cdp, '!window.__oldField.isConnected', 'the held Settings draw flushes on blur');
    await evaluateInPage(cdp, "window.OrcaApp.state.settings.auth = { requirePasswordOnPc: false }; window.OrcaApp.renderView(); true");
    await waitForExpression(cdp, "!!document.querySelector('#view [data-pc-password-policy]') && document.querySelector('#view [data-pc-password-policy]').checked === false", 'the PC policy checkbox off');
    await policy.enable('*/api/auth/pc-policy*');
    await clickSelector(cdp, '#view [data-pc-password-policy]');
    await waitForValue('the held PC policy request', async () => policy.paused.length === 1);
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#view [data-pc-password-policy]').checked"), true);
    await replaceText(cdp, field, 'synthetic pc text');
    await evaluateInPage(cdp, "window.__oldPcField = document.querySelector('[data-settings-form] [name=\"optionsPath\"]'); true");
    await policy.fulfillAt(0, { error: 'synthetic' }, 500);
    await waitForExpression(cdp, "document.querySelector('#view [data-pc-password-policy]').checked === false", 'PC policy reverts from stored settings');
    assert.deepEqual(
      await evaluateInPage(cdp, "({ same: window.__oldPcField.isConnected, value: window.__oldPcField.value, focused: document.activeElement === window.__oldPcField })"),
      { same: true, value: 'synthetic pc text', focused: true },
      'the held Settings root keeps its text while the failed PC policy reverts',
    );
  } finally {
    await policy.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 RP7: two real ArrowDown changes are observed and the second is stored', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s2-rp7', [S2_H, S2_S]);
  const cdp = fx.cdp;
  try {
    const sel = `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-field="effort"]`;
    await evaluateInPage(cdp, `(() => {
      window.OrcaApp.options.optionsByProvider.claude.models.find((m) => m.id === 'opus').efforts = ['high', 'medium', 'low', 'max'];
      window.OrcaApp.renderView();
      return true;
    })()`);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(sel)}).options.length === 5`, 'the four effort options');
    await evaluateInPage(cdp, `window.__changes = [];
      document.addEventListener('change', (event) => { if (event.target.matches('[data-field="effort"]')) window.__changes.push(event.target.value); }, true);
      document.querySelector(${JSON.stringify(sel)}).focus();
      setTimeout(() => { const end = performance.now() + 400; while (performance.now() < end) {} }, 0);
      true`);
    await Promise.all([s2Key(cdp, 'ArrowDown', 40), s2Key(cdp, 'ArrowDown', 40)]);
    await s2Settle(cdp);
    const a = await evaluateInPage<any>(cdp, `({ changes: window.__changes.slice(), stored: window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers[0].effort, shown: document.querySelector(${JSON.stringify(sel)}).value })`);
    assert.equal(a.changes.length, 2, `two real native changes: ${JSON.stringify(a)}`);
    assert.deepEqual(a.changes, ['medium', 'low']);
    assert.equal(a.stored, a.changes[a.changes.length - 1], 'the second change is stored');
    assert.equal(a.shown, a.stored);
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 RP10: quick edits to two identical legacy rows store both changes', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s2-rp10', [S2_H, S2_S]);
  const cdp = fx.cdp;
  try {
    // The real server refuses duplicate saved choices; identical legacy rows
    // are an in-memory draft shape, as in the original probe.
    await evaluateInPage(cdp, `(() => {
      const W = window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers;
      W.splice(0, W.length, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_H)});
      window.OrcaApp.renderView(false);
      return true;
    })()`);
    await s2Settle(cdp);
    const a = await evaluateInPage<any>(cdp, `(() => {
      const row = (i) => ${JSON.stringify(card)} + ' [data-choice-list="workers"] .choice-row[data-index="' + i + '"]';
      const change = (selector, value) => { const element = document.querySelector(selector); element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); };
      change(row(0) + ' [data-field="effort"]', 'medium');
      change(row(1) + ' [data-field="model"]', 'sonnet');
      return window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers.map((w) => w.provider + '/' + w.model + '/' + w.effort);
    })()`);
    assert.deepEqual(a, ['claude/opus/medium', 'claude/sonnet/medium']);
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 RP11: quota guard displays the stored clamp and Discard restores the saved value', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s2-rp11', [S2_H]);
  const cdp = fx.cdp;
  try {
    await clickSelector(cdp, `${card} summary`);
    await s2Settle(cdp);
    const sel = `${card} [data-field="quotaGuard"]`;
    const q = `({ shown: document.querySelector(${JSON.stringify(sel)}).value, stored: window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].swarm.quotaGuardMinRemainingPercent })`;
    assert.equal((await evaluateInPage<any>(cdp, q)).stored, 30);
    await replaceText(cdp, sel, '95');
    await s2Key(cdp, 'Tab', 9);
    await s2Settle(cdp);
    const typed = await evaluateInPage<any>(cdp, q);
    assert.equal(Number(typed.stored), 90, 'the stored guard is clamped to 90');
    assert.equal(Number(typed.shown), 90, 'the quota guard change handler displays the stored clamp');
    await clickSelector(cdp, '#profileBar [data-profile="revert"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal')", 'the discard confirmation');
    await clickSelector(cdp, '#modalRoot .modal .modal-actions button.danger, #modalRoot .modal .modal-actions button.primary');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'the closed discard confirmation');
    await s2Settle(cdp);
    const discarded = await evaluateInPage<any>(cdp, q);
    assert.equal(Number(discarded.stored), 30);
    assert.equal(Number(discarded.shown), 30, 'Discard redraws the saved value');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 round 1: Tab within the Settings form keeps the held draft', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-tab-form');
  const cdp = fx.cdp;
  try {
    const field = '[data-settings-form] [name="sundayLatestReadingPath"]';
    await replaceText(cdp, field, 'synthetic held latest');
    await evaluateInPage(cdp, `window.__oldForm = document.querySelector('[data-settings-form]'); window.__oldField = document.querySelector(${JSON.stringify(field)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    await s2Key(cdp, 'Tab', 9);
    await s2Settle(cdp);
    const held = await evaluateInPage<any>(cdp, `({
      sameForm: window.__oldForm.isConnected,
      sameField: window.__oldField.isConnected,
      value: window.__oldField.value,
      focusInside: window.__oldForm.contains(document.activeElement),
      fieldName: document.activeElement && document.activeElement.getAttribute('name'),
      note: (() => { const n = document.querySelector('[data-refresh-pending]'); return !!n && getComputedStyle(n).display !== 'none'; })(),
    })`);
    assert.equal(held.sameForm, true, 'tabbing to another control keeps the form mounted');
    assert.equal(held.sameField, true, 'the held text field is not replaced');
    assert.equal(held.value, 'synthetic held latest');
    assert.equal(held.focusInside, true, 'focus remains inside the same form');
    assert.equal(held.fieldName, 'coordinatorProvider');
    assert.equal(held.note, true, 'the pending note stays visible');
    await evaluateInPage(cdp, 'document.activeElement.blur(); true');
    await waitForExpression(cdp, "!window.__oldForm.isConnected && !!document.querySelector('[data-settings-form]')", 'leaving the form releases the held draft');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 round 1: an already-satisfied PC policy checkbox sends no write', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-pc-noop');
  const cdp = fx.cdp;
  const policy = createFetchInterceptor(cdp);
  try {
    await evaluateInPage(cdp, 'window.OrcaApp.state.settings.auth = { requirePasswordOnPc: false }; window.OrcaApp.renderView(false); true');
    await waitForExpression(cdp, "!!document.querySelector('#view [data-pc-password-policy]') && document.querySelector('#view [data-pc-password-policy]').checked === false", 'the PC policy checkbox painted off');
    await policy.enable('*/api/auth/pc-policy*');
    const p = await s2Point(cdp, '#view [data-pc-password-policy]');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await evaluateInPage(cdp, "window.__oldPc = document.querySelector('#view [data-pc-password-policy]'); window.OrcaApp.state.settings.auth = { requirePasswordOnPc: true }; window.OrcaApp.renderView(); true");
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, 'window.__oldPc.isConnected'), true, 'the pressed checkbox stays mounted while the newer stored value waits');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await waitForExpression(cdp, "!window.__oldPc.isConnected && !!document.querySelector('#view [data-pc-password-policy]')", 'release flushes the queued draw');
    await s2Settle(cdp);
    assert.equal(policy.paused.length, 0, 'an already-satisfied PC policy sends no request');
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#view [data-pc-password-policy]').checked === true && window.OrcaApp.state.settings.auth.requirePasswordOnPc === true"),
      true,
      'the control and stored state stay on',
    );
  } finally {
    await policy.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S2 round 1: a late quota-policy Save keeps a newer password and the held draft', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const fx = await s2OpenSettings('s2-quota-password');
  const cdp = fx.cdp;
  const save = createFetchInterceptor(cdp);
  const pw = '[data-quota-policy-form] input[name="currentPassword"]';
  try {
    await save.enable('*/api/quota-policy*');
    await replaceText(cdp, pw, 'synthetic first');
    await clickSelector(cdp, '[data-quota-policy-form] [data-save-quota-policy]');
    await waitForValue('the held quota-policy save', async () => save.paused.length === 1);
    await replaceText(cdp, pw, 'synthetic second');
    const body = JSON.parse(save.paused[0].postData || '{}');
    const revision = (typeof body.expectedRevision === 'number' ? body.expectedRevision : 0) + 1;
    await save.fulfillAt(0, { revision, updatedAt: new Date().toISOString(), policy: body.policy || {}, derived: {}, reserveProviders: [] }, 200);
    await s2Settle(cdp);
    const held = await evaluateInPage<any>(cdp, `(() => {
      const input = document.querySelector(${JSON.stringify(pw)});
      const note = document.querySelector('[data-refresh-pending]');
      return {
        value: input ? input.value : null,
        focused: input ? document.activeElement === input : false,
        note: !!note && getComputedStyle(note).display !== 'none',
        saved: window.OrcaApp.state.quotaPolicy && window.OrcaApp.state.quotaPolicy.revision,
      };
    })()`);
    assert.equal(save.paused.length, 1);
    assert.equal(held.saved, revision, 'the save settled');
    assert.equal(held.value, 'synthetic second', 'settlement preserves the newer password');
    assert.equal(held.focused, true);
    assert.equal(held.note, true, 'the newer password still holds the queued draw');
  } finally {
    await save.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------- item 363 piece 3
const S3_ITEM_411_DEFERRED = 'Item 412 q3: OABC Advanced remote access UI is deferred to item 411 in the local-only P3 build';
function s3Skip(t: any): boolean {
  if (findChromeExecutable()) return false;
  t.skip('Chrome is required for the 363 piece 3 browser cases; set OABC_CHROME_PATH');
  return true;
}

function s3WithRemoteMode(body: any, mode: string, activeUrl?: string | null): any {
  const next = JSON.parse(JSON.stringify(body));
  next.status.mode = mode;
  if (activeUrl !== undefined) next.status.activeUrl = activeUrl;
  if (mode === 'off') next.status.activeUrl = null;
  next.status.options = (next.status.options || []).map((option: any) => ({ ...option, active: option.mode === mode }));
  return next;
}

async function s3InstallSnapshotMarker(cdp: CdpClient): Promise<void> {
  await evaluateInPage(cdp, `(() => {
    if (window.__s3SnapshotMarker) return true;
    window.__s3SnapshotMarker = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      const url = String(input && typeof input === 'object' && 'url' in input ? input.url : input);
      if (url.indexOf('/api/oabc/snapshot') === -1) return originalFetch(input, init);
      return originalFetch(input, init).then(function(response) {
        const originalJson = response.json.bind(response);
        Object.defineProperty(response, 'json', {
          configurable: true,
          value: function() {
            return originalJson().then(function(data) {
              const revision = Number.isInteger(data && data.revision) ? data.revision : -1;
              window.__s3LastSnapshotRevision = revision;
              return data;
            });
          },
        });
        return response;
      });
    };
    return true;
  })()`);
}

async function s3WaitPaused(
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

async function s3OpenAdvanced(cdp: CdpClient): Promise<void> {
  await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
  await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')", 'S3 settings categories');
  await clickSelector(cdp, '#oabcComing [data-settings-category="advanced"]');
  await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-remote-access]')", 'S3 Advanced remote panel');
}

async function s3OpenAdvancedWithStatus(
  fx: G2BrowserFixture,
  interceptor: ReturnType<typeof createFetchInterceptor>,
  baseRemote: any,
  mode = 'off',
  activeUrl?: string | null,
): Promise<void> {
  await s3OpenAdvanced(fx.cdp);
  const firstGet = await s3WaitPaused(
    interceptor, 0,
    (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
    'S3 advanced first status GET',
  );
  await interceptor.fulfillAt(firstGet, s3WithRemoteMode(baseRemote, mode, activeUrl), 200);
  await waitForExpression(
    fx.cdp,
    `!!document.querySelector('#oabcComing [data-remote-mode][value="${mode}"]:not(:disabled)')`,
    'S3 advanced status loaded',
  );
}

async function s3CheckStatusAndFulfill(
  fx: G2BrowserFixture,
  interceptor: ReturnType<typeof createFetchInterceptor>,
  baseRemote: any,
  mode: string,
  activeUrl?: string | null,
): Promise<void> {
  const start = interceptor.paused.length;
  await clickSelector(fx.cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
  const paused = await s3WaitPaused(
    interceptor, start,
    (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
    `S3 check status GET (${mode})`,
  );
  await interceptor.fulfillAt(paused, s3WithRemoteMode(baseRemote, mode, activeUrl), 200);
  await waitForExpression(
    fx.cdp,
    "document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false",
    `S3 check status settled (${mode})`,
  );
}

async function s3SignInAgain(cdp: CdpClient, password: string): Promise<void> {
  await evaluateInPage(cdp, `(() => {
    document.getElementById('password').value = ${JSON.stringify(password)};
    document.getElementById('passwordForm').requestSubmit();
    return true;
  })()`);
  await waitForExpression(cdp, "!document.getElementById('shell').classList.contains('hidden')", 'S3 normal sign-in shell');
}

async function s3ResetAdvancedOff(cdp: CdpClient): Promise<void> {
  await clickSelector(cdp, '#oabcSurface [data-page="home"]');
  await waitForExpression(cdp, "!document.getElementById('oabcPageHome').hidden", 'S3 OABC home reset');
  await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
  await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')", 'S3 OABC settings reset');
  const advancedCurrent = await evaluateInPage<boolean>(cdp, "document.querySelector('#oabcComing [data-settings-category=\"advanced\"]').getAttribute('aria-current') === 'page'");
  if (!advancedCurrent) await clickSelector(cdp, '#oabcComing [data-settings-category="advanced"]');
  await waitForExpression(
    cdp,
    "(() => { const radio = document.querySelector('#oabcComing [data-remote-mode][value=\"off\"]'); const check = document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]'); return !!radio && !radio.disabled && radio.checked && !!check && check.disabled === false; })()",
    'S3 OABC advanced off reset',
  );
  assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#oabcComing [data-remote-current-password]')"), false, 'reset Advanced has no password field');
}

test('363 S3 item 412 q3: OABC Advanced remote UI stays deferred to item 411 in local-only mode', { timeout: 120_000 }, async (t) => {
  if (s3Skip(t)) return;
  const fx = await startG2BrowserFixture('s3-deferred-item411', ['S3 deferred profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const snapshot = await httpJson(baseUrl, cookie, '/api/oabc/snapshot');
    assert.equal(snapshot.status, 200);
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvanced(cdp);
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-remote-access-deferred]') && !!document.querySelector('#oabcComing [data-remote-access-deferred-panel]')?.hidden",
      'S3 local-only deferred remote note and hidden panel',
    );
    const deferredNote = await evaluateInPage<string>(
      cdp,
      "document.querySelector('#oabcComing [data-remote-access-deferred]').textContent || ''",
    );
    assert.match(deferredNote, /การเข้าถึงระยะไกลเลื่อนไปในรายการ 411|Remote access is deferred to item 411/);
    assert.equal(
      interceptor.paused.filter((entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access')).length,
      0,
      'entering OABC Advanced in local-only mode sends zero remote status GETs',
    );
    assert.equal(
      interceptor.paused.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/remote-access/mode')).length,
      0,
      'entering OABC Advanced in local-only mode sends zero remote mode POSTs',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "!!document.querySelector('#oabcComing [data-remote-access-deferred-panel] [data-remote-access] [data-remote-status-root]')"),
      true,
      'backend-compatible remote markup remains mounted in hidden state for item 411',
    );
    fx.readRecorder.assertNone();
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 status (rules 1-2): pending choices follow status, each visit reads, snapshot hints read once per mode and newer status wins', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-status', ['S3 status profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    const snapshot = await httpJson(baseUrl, cookie, '/api/oabc/snapshot');
    assert.equal(baseRemote.status, 200);
    assert.equal(snapshot.status, 200);
    await s3InstallSnapshotMarker(cdp);
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvancedWithStatus(fx, interceptor, baseRemote.body, 'off');
    const modePosts = () => interceptor.paused.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/remote-access/mode'));
    const remoteGets = () => interceptor.paused.filter((entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'));
    const heading = () => evaluateInPage<string>(cdp, "document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading')?.textContent || ''");
    const split = await evaluateInPage<any>(cdp, `(() => {
      const statusRoot = document.querySelector('#oabcComing [data-remote-status-root]');
      const formRoot = document.querySelector('#oabcComing [data-remote-form-root]');
      return {
        count: document.querySelectorAll('#oabcComing [data-remote-status-root], #oabcComing [data-remote-form-root]').length,
        statusRoot: !!statusRoot,
        formRoot: !!formRoot,
        modesInForm: formRoot ? formRoot.querySelectorAll('[data-remote-mode]').length : 0,
        modesInStatus: statusRoot ? statusRoot.querySelectorAll('[data-remote-mode]').length : 0,
        badgeInStatus: !!(statusRoot && statusRoot.querySelector('.oabc-access-status .oabc-tag')),
        badgeInForm: !!(formRoot && formRoot.querySelector('.oabc-access-status .oabc-tag')),
        guidanceInStatus: statusRoot ? statusRoot.querySelectorAll('.oabc-access-help').length : 0,
        guidanceInForm: formRoot ? formRoot.querySelectorAll('.oabc-access-help').length : 0,
      };
    })()`);
    assert.deepEqual(
      split,
      {
        count: 2,
        statusRoot: true,
        formRoot: true,
        modesInForm: 4,
        modesInStatus: 0,
        badgeInStatus: true,
        badgeInForm: false,
        guidanceInStatus: 2,
        guidanceInForm: 0,
      },
      'Advanced splits status/badge/links/guidance into the status root and the mode/password form into the form root',
    );
    assert.match(await heading(), /Off/);

    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-serve"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-serve\"]').checked && !!document.querySelector('#oabcComing [data-remote-form-root] [data-remote-current-password]')", 'S3 pending Serve');
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="off"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"off\"]').checked && document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === true", 'S3 current Off clears pending');
    const serveUrl = 'https://node.tailnet.ts.net';
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'tailscale-serve', serveUrl);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-serve\"]').checked && document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === true", 'S3 Serve read wins over old Off pick');
    assert.match(await heading(), /Tailscale Serve/);
    assert.deepEqual(
      await evaluateInPage<any>(cdp, `(() => {
        const statusRoot = document.querySelector('#oabcComing [data-remote-status-root]');
        const formRoot = document.querySelector('#oabcComing [data-remote-form-root]');
        const copy = statusRoot ? statusRoot.querySelector('[data-action="copy-remote-link"]') : null;
        return {
          link: copy ? copy.getAttribute('data-remote-link') : null,
          copyInStatus: !!copy,
          copyInForm: !!(formRoot && formRoot.querySelector('[data-action="copy-remote-link"]')),
          linkInStatusText: !!(statusRoot && statusRoot.textContent.includes(${JSON.stringify(serveUrl)})),
        };
      })()`),
      { link: serveUrl, copyInStatus: true, copyInForm: false, linkInStatusText: true },
      'the fresh Serve reply paints its active link and Copy link in the live status root',
    );
    assert.equal(modePosts().length, 0, 'no mode POST for Serve then current Off then Serve read');

    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'off');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"off\"]').checked", 'S3 off baseline');
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')", 'S3 pending Funnel');
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'tailscale-funnel');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === true", 'S3 matching Funnel read clears pending');
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'off');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"off\"]').checked && document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === true", 'S3 later Off read does not revive Funnel');
    assert.equal(modePosts().length, 0, 'no mode POST for Funnel then Off reads');

    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')", 'S3 third-mode pending Funnel');
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'tailscale-serve');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === false", 'S3 third Serve keeps pending Funnel and enables Save');
    assert.match(await heading(), /Tailscale Serve/);
    assert.equal(modePosts().length, 0, 'no mode POST is sent automatically for a third mode');

    // Leaving and returning starts a new visit GET and each visit reads.
    await clickSelector(cdp, '#oabcSurface [data-page="home"]');
    await waitForExpression(cdp, "!document.getElementById('oabcPageHome').hidden", 'S3 home after leaving Advanced');
    const visitStart = interceptor.paused.length;
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-remote-access]')", 'S3 settings return');
    const visit2Get = await s3WaitPaused(
      interceptor, visitStart,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 second visit GET',
    );
    await interceptor.fulfillAt(visit2Get, s3WithRemoteMode(baseRemote.body, 'off'), 200);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false", 'S3 second visit loaded');

    // Hold an older visit GET, leave and enter again; release the newer reply first.
    await clickSelector(cdp, '#oabcSurface [data-page="home"]');
    await waitForExpression(cdp, "!document.getElementById('oabcPageHome').hidden", 'S3 left before held visit');
    const olderStart = interceptor.paused.length;
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-remote-access]')", 'S3 held visit panel');
    const olderVisitGet = await s3WaitPaused(
      interceptor, olderStart,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 older visit held GET',
    );
    await clickSelector(cdp, '#oabcSurface [data-page="home"]');
    await waitForExpression(cdp, "!document.getElementById('oabcPageHome').hidden", 'S3 left held visit');
    const newerStart = interceptor.paused.length;
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-remote-access]')", 'S3 newer visit panel');
    const newerVisitGet = await s3WaitPaused(
      interceptor, newerStart,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 newer visit GET',
    );
    await interceptor.fulfillAt(newerVisitGet, s3WithRemoteMode(baseRemote.body, 'tailscale-serve'), 200);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading')?.textContent.includes('Tailscale Serve') === true", 'S3 newer status shown');
    await interceptor.fulfillAt(olderVisitGet, s3WithRemoteMode(baseRemote.body, 'off'), 200);
    await s2Settle(cdp);
    assert.match(await heading(), /Tailscale Serve/, 'the late older visit reply cannot overwrite the newer status');

    // A disagreeing snapshot requests one extra status GET per hint mode.
    await interceptor.enable(['*/api/remote-access*', '*/api/oabc/snapshot*']);
    const triggerSnapshot = async (mode: string, nextRevision: number): Promise<void> => {
      const start = interceptor.paused.length;
      await evaluateInPage(cdp, "window.dispatchEvent(new Event('focus')); true");
      const snapIndex = await s3WaitPaused(
        interceptor, start,
        (entry) => entry.method === 'GET' && entry.url.includes('/api/oabc/snapshot'),
        `S3 snapshot GET (${mode})`,
      );
      const nextSnapshot = JSON.parse(JSON.stringify(snapshot.body));
      nextSnapshot.revision = nextRevision;
      nextSnapshot.remoteAccessSummary = { ...(nextSnapshot.remoteAccessSummary || {}), mode };
      await interceptor.fulfillAt(snapIndex, nextSnapshot, 200);
      await waitForValue('S3 snapshot applied', async () => (
        await evaluateInPage<number>(cdp, 'window.__s3LastSnapshotRevision || 0') >= nextRevision ? true : null
      ));
    };
    const beforeHints = remoteGets().length;
    const rev = Number(snapshot.body.revision) || 0;
    await triggerSnapshot('tailscale-funnel', rev + 1);
    const hintGet1 = await s3WaitPaused(
      interceptor, interceptor.paused.length - 1,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 hint status GET 1',
    );
    assert.equal(remoteGets().length, beforeHints + 1, 'one differing snapshot requests one status GET');
    await triggerSnapshot('tailscale-funnel', rev + 2);
    await interceptor.fulfillAt(hintGet1, s3WithRemoteMode(baseRemote.body, 'off'), 200);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false", 'S3 hint read 1 settled');
    assert.equal(remoteGets().length, beforeHints + 1, 'the same hint mode does not request another status GET');
    await triggerSnapshot('off', rev + 3);
    assert.equal(remoteGets().length, beforeHints + 1, 'an agreeing snapshot resets without a read');
    await triggerSnapshot('tailscale-serve', rev + 4);
    const hintGet2 = await s3WaitPaused(
      interceptor, interceptor.paused.length - 1,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 hint status GET 2',
    );
    assert.equal(remoteGets().length, beforeHints + 2, 'a new differing hint mode requests one status GET');
    await interceptor.fulfillAt(hintGet2, s3WithRemoteMode(baseRemote.body, 'off'), 200);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false", 'S3 hint read 2 settled');
    assert.equal(remoteGets().length, beforeHints + 2, 'a status reply never retriggers its own snapshot hint');
    fx.readRecorder.assertNone();
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 locale and same rail (rules 1-2): a saved notice follows EN/TH and the current Settings rail keeps a held read', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-locale-rail', ['S3 locale profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    assert.equal(baseRemote.status, 200);
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvancedWithStatus(fx, interceptor, baseRemote.body, 'off');

    // Clicking the already-current Settings rail keeps the in-flight status read.
    const start = interceptor.paused.length;
    await clickSelector(cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
    const heldGet = await s3WaitPaused(
      interceptor, start,
      (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'),
      'S3 rail held Check status GET',
    );
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await s2Settle(cdp);
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]').disabled"),
      true,
      'clicking the already-current Settings rail entry keeps the in-flight status read',
    );
    assert.equal(
      interceptor.paused.filter((entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access')).length,
      start + 1,
      'the same rail click does not start a second status GET',
    );
    await interceptor.fulfillAt(heldGet, s3WithRemoteMode(baseRemote.body, 'tailscale-serve'), 200);
    await waitForExpression(
      cdp,
      "document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading')?.textContent.includes('Tailscale Serve') === true && document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false",
      'S3 rail held status reply applied and settled',
    );

    // Save successfully, then switch language: the saved notice follows EN/TH.
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')", 'S3 locale pending Funnel');
    await replaceText(cdp, '#oabcComing [data-remote-current-password]', 'S3-Owner-Secret-8811');
    const postStart = interceptor.paused.length;
    await clickSelector(cdp, '#oabcComing [data-action="save-remote-mode"]:not(:disabled)');
    const savedPost = await s3WaitPaused(
      interceptor, postStart,
      (entry) => entry.method === 'POST' && entry.url.endsWith('/api/remote-access/mode'),
      'S3 locale save POST',
    );
    const savedStatus = s3WithRemoteMode(baseRemote.body, 'tailscale-funnel');
    await interceptor.fulfillAt(savedPost, { ok: true, status: savedStatus.status }, 200);
    await waitForExpression(
      cdp,
      "document.querySelector('#oabcComing [data-remote-access] .oabc-notice-info')?.textContent.includes('Remote access mode updated') === true",
      'S3 saved notice EN',
    );
    await clickSelector(cdp, '#oabcLang');
    const thSaved = await evaluateInPage<string>(cdp, "window.OrcaOabc.t('th', 'remoteSaved')");
    assert.notEqual(thSaved, 'Remote access mode updated.', 'the TH notice differs from EN');
    await waitForExpression(
      cdp,
      `document.querySelector('#oabcComing [data-remote-access] .oabc-notice-info')?.textContent === ${JSON.stringify(thSaved)}`,
      'S3 saved notice follows TH',
    );
    fx.readRecorder.assertNone();
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 failed status (rule 7): Save stays disabled with zero POST until status succeeds, keeping password and choice in a held form root', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-failed-status', ['S3 failed status profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvancedWithStatus(fx, interceptor, baseRemote.body, 'off');
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')", 'S3 failed-status pending Funnel');
    const secret = 'S3-Failed-Owner-Secret-9931';
    await replaceText(cdp, '#oabcComing [data-remote-current-password]', secret);
    await evaluateInPage(cdp, "window.__s3OldForm = document.querySelector('#oabcComing [data-remote-form-root]'); window.__s3OldPassword = document.querySelector('#oabcComing [data-remote-current-password]'); true");
    const postCount = () => interceptor.paused.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/api/remote-access/mode')).length;
    const statusStart = interceptor.paused.length;
    await clickSelector(cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
    const failedGet = await s3WaitPaused(interceptor, statusStart, (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'), 'S3 failed status GET');
    await interceptor.fulfillAt(failedGet, { error: 'S3 failed status' }, 500);
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-remote-status-root] .oabc-notice-danger') && document.querySelector('#oabcComing [data-action=\"refresh-remote-access\"]')?.disabled === false",
      'S3 failed status notice in the live status root',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled"), true, 'Save is disabled after a failed status read');
    assert.deepEqual(
      await evaluateInPage<any>(cdp, "({ sameRoot: window.__s3OldForm.isConnected && document.querySelector('#oabcComing [data-remote-form-root]') === window.__s3OldForm, samePassword: window.__s3OldPassword.isConnected, value: document.querySelector('#oabcComing [data-remote-current-password]').value, checked: document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked })"),
      { sameRoot: true, samePassword: true, value: secret, checked: true },
      'the held form root keeps the password and pending choice through a failed status read',
    );
    await evaluateInPage(cdp, "document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').click(); true");
    await s2Settle(cdp);
    assert.equal(postCount(), 0, 'no mode POST while the status read failed');
    await clickSelector(cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
    const recoveredGet = await s3WaitPaused(interceptor, interceptor.paused.length - 1, (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'), 'S3 recovered status GET');
    await interceptor.fulfillAt(recoveredGet, s3WithRemoteMode(baseRemote.body, 'off'), 200);
    await waitForExpression(cdp, "document.querySelector('#oabcComing [data-action=\"save-remote-mode\"]').disabled === false", 'S3 Save re-enabled after status succeeds');
    assert.match(await evaluateInPage<string>(cdp, "document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading').textContent"), /Off/);
    assert.equal(await evaluateInPage<string>(cdp, "document.querySelector('#oabcComing [data-remote-current-password]').value"), secret, 'the password is kept when status recovers');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked"), true, 'the choice is kept when status recovers');
    assert.equal(await evaluateInPage<boolean>(cdp, "window.__s3OldForm.isConnected && document.querySelector('#oabcComing [data-remote-form-root]') === window.__s3OldForm"), true, 'the filled form root stays mounted while status updates beside it');
    assert.equal(postCount(), 0, 'still no mode POST while only status reads succeeded');
    fx.readRecorder.assertNone();
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 round 1: an Off to Serve reply adds the active link in the status root while the form keeps its password', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-link-add', ['S3 link add profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    assert.equal(baseRemote.status, 200);
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvancedWithStatus(fx, interceptor, baseRemote.body, 'off');
    assert.equal(
      await evaluateInPage<boolean>(cdp, "!!document.querySelector('#oabcComing [data-remote-status-root] [data-action=\"copy-remote-link\"]')"),
      false,
      'Off starts with no Copy link in the status root',
    );
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(
      cdp,
      "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')",
      'S3 link-add pending Funnel',
    );
    const secret = 'S3-Link-Owner-Secret-4411';
    await replaceText(cdp, '#oabcComing [data-remote-current-password]', secret);
    await evaluateInPage(cdp, "window.__s3LinkAddPassword = document.querySelector('#oabcComing [data-remote-current-password]'); true");
    const serveUrl = 'https://node.tailnet.ts.net/s3-add';
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'tailscale-serve', serveUrl);
    await waitForExpression(
      cdp,
      `document.querySelector('#oabcComing [data-remote-status-root] [data-action="copy-remote-link"]')?.getAttribute('data-remote-link') === ${JSON.stringify(serveUrl)}`,
      'S3 link added in the status root',
      5_000,
    );
    const after = await evaluateInPage<any>(cdp, `(() => {
      const statusRoot = document.querySelector('#oabcComing [data-remote-status-root]');
      const formRoot = document.querySelector('#oabcComing [data-remote-form-root]');
      const copy = statusRoot ? statusRoot.querySelector('[data-action="copy-remote-link"]') : null;
      const password = document.querySelector('#oabcComing [data-remote-current-password]');
      return {
        statusText: !!statusRoot && statusRoot.textContent.includes(${JSON.stringify(serveUrl)}),
        copyLink: copy ? copy.getAttribute('data-remote-link') : null,
        copyInForm: !!(formRoot && formRoot.querySelector('[data-action="copy-remote-link"]')),
        oldFormMounted: !!(window.__s3LinkAddPassword && window.__s3LinkAddPassword.isConnected),
        samePassword: !!password && password === window.__s3LinkAddPassword,
        password: password ? password.value : null,
        heading: document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading')?.textContent || '',
      };
    })()`);
    assert.equal(after.statusText, true, 'the live status root shows the new active URL');
    assert.equal(after.copyLink, serveUrl, 'Copy link targets the fresh Serve URL');
    assert.equal(after.copyInForm, false, 'the form root does not own the Copy link');
    assert.equal(after.oldFormMounted, true, 'the held form root stays mounted');
    assert.equal(after.samePassword, true, 'the same password field stays mounted');
    assert.equal(after.password, secret, 'the filled password survives the status reply');
    assert.match(after.heading, /Tailscale Serve/);
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 round 1: a Serve to Off reply removes the active link and Copy link while the form keeps its password', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-link-remove', ['S3 link remove profile']);
  const { cdp, baseUrl, cookie } = fx;
  const interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    assert.equal(baseRemote.status, 200);
    const serveUrl = 'https://node.tailnet.ts.net/s3-remove';
    await interceptor.enable('*/api/remote-access*');
    await s3OpenAdvancedWithStatus(fx, interceptor, baseRemote.body, 'tailscale-serve', serveUrl);
    await waitForExpression(
      cdp,
      `document.querySelector('#oabcComing [data-remote-status-root] [data-action="copy-remote-link"]')?.getAttribute('data-remote-link') === ${JSON.stringify(serveUrl)}`,
      'S3 link-remove initial Serve URL in the status root',
    );
    await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
    await waitForExpression(
      cdp,
      "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')",
      'S3 link-remove pending Funnel',
    );
    const secret = 'S3-Remove-Owner-Secret-7731';
    await replaceText(cdp, '#oabcComing [data-remote-current-password]', secret);
    await evaluateInPage(cdp, "window.__s3LinkRemovePassword = document.querySelector('#oabcComing [data-remote-current-password]'); true");
    await s3CheckStatusAndFulfill(fx, interceptor, baseRemote.body, 'off');
    await waitForExpression(
      cdp,
      "document.querySelector('#oabcComing [data-remote-access] .oabc-access-heading')?.textContent.includes('Off') === true && !document.querySelector('#oabcComing [data-remote-access] [data-action=\"copy-remote-link\"]')",
      'S3 link removed from the status root',
      5_000,
    );
    const after = await evaluateInPage<any>(cdp, `(() => {
      const statusRoot = document.querySelector('#oabcComing [data-remote-status-root]');
      const formRoot = document.querySelector('#oabcComing [data-remote-form-root]');
      const password = document.querySelector('#oabcComing [data-remote-current-password]');
      return {
        statusTextHasUrl: !!statusRoot && statusRoot.textContent.includes(${JSON.stringify(serveUrl)}),
        statusHasNoLinkText: !!statusRoot && statusRoot.textContent.includes('No active remote link'),
        copyInStatus: !!(statusRoot && statusRoot.querySelector('[data-action="copy-remote-link"]')),
        copyInForm: !!(formRoot && formRoot.querySelector('[data-action="copy-remote-link"]')),
        oldFormMounted: !!(window.__s3LinkRemovePassword && window.__s3LinkRemovePassword.isConnected),
        samePassword: !!password && password === window.__s3LinkRemovePassword,
        password: password ? password.value : null,
      };
    })()`);
    assert.equal(after.statusTextHasUrl, false, 'the status root no longer shows the former URL');
    assert.equal(after.statusHasNoLinkText, true, 'the status root shows the no-active-link state');
    assert.equal(after.copyInStatus, false, 'Copy link is removed from the status root');
    assert.equal(after.copyInForm, false, 'Copy link is not left behind in the held form root');
    assert.equal(after.oldFormMounted, true, 'the held form root stays mounted');
    assert.equal(after.samePassword, true, 'the same password field stays mounted');
    assert.equal(after.password, secret, 'the filled password survives the Off reply');
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S3 auth 401 (rule 5c): current shell, Check status, Save and snapshot 401s sign in with no local Retry and an empty password; older 401 stays inert', { timeout: 300_000 }, async (t) => {
  if (s3Skip(t)) return;
  t.skip(S3_ITEM_411_DEFERRED);
  return;
  const fx = await startG2BrowserFixture('s3-auth', ['S3 auth profile']);
  const { cdp, baseUrl, cookie, password } = fx;
  let interceptor = createFetchInterceptor(cdp);
  try {
    const baseRemote = await httpJson(baseUrl, cookie, '/api/remote-access');
    await s3OpenAdvanced(cdp);
    await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-remote-mode][value=\"off\"]:not(:disabled)')", 'S3 auth first advanced load');
    const choosePendingAndType = async (label: string): Promise<void> => {
      await clickSelector(cdp, '#oabcComing [data-remote-mode][value="tailscale-funnel"]');
      await waitForExpression(cdp, "document.querySelector('#oabcComing [data-remote-mode][value=\"tailscale-funnel\"]').checked && !!document.querySelector('#oabcComing [data-remote-current-password]')", `S3 auth pending funnel (${label})`);
      await replaceText(cdp, '#oabcComing [data-remote-current-password]', 'S3-Owner-Secret-363-' + label);
    };
    const assertHiddenPasswordEmpty = async (label: string): Promise<void> => {
      assert.equal(
        await evaluateInPage<string | null>(cdp, "document.querySelector('#oabcComing [data-remote-current-password]')?.value ?? ''"),
        '',
        `S3 ${label}: the hidden OABC password is empty`,
      );
    };
    const assertNoLocalRetry = async (label: string): Promise<void> => {
      assert.equal(
        await evaluateInPage<boolean>(cdp, "!!document.querySelector('#oabcComing [data-remote-access] .oabc-notice-danger') || document.querySelector('#oabcComing [data-remote-access]')?.textContent.includes('Retry') === true"),
        false,
        `S3 ${label}: no local error or Retry is shown for a 401`,
      );
    };
    const assertSignedOut = async (label: string): Promise<void> => {
      await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden') && document.getElementById('shell').classList.contains('hidden')", `S3 ${label} sign-in form`);
    };

    // 1. Shell API 401.
    await choosePendingAndType('shell');
    await interceptor.enable('*/api/state*');
    await evaluateInPage(cdp, "(() => { window.__s3Shell = window.OrcaApp.api('/api/state').catch(function(error) { return error && error.status; }); return true; })()");
    const shellGet = await s3WaitPaused(interceptor, 0, (entry) => entry.method === 'GET' && entry.url.includes('/api/state'), 'S3 shell 401 GET');
    await interceptor.fulfillAt(shellGet, { error: 'expired' }, 401);
    await assertSignedOut('shell');
    await assertHiddenPasswordEmpty('shell');
    await interceptor.disable();
    await s3SignInAgain(cdp, password);
    await assertHiddenPasswordEmpty('shell after login');
    await assertNoLocalRetry('shell');
    await s3ResetAdvancedOff(cdp);

    // 2. Check status 401 exits through the shared sign-in path.
    await choosePendingAndType('check');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/remote-access*');
    await clickSelector(cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
    const checkGet = await s3WaitPaused(interceptor, 0, (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'), 'S3 check status 401 GET');
    await interceptor.fulfillAt(checkGet, { error: 'expired' }, 401);
    await assertSignedOut('check');
    await assertNoLocalRetry('check');
    await assertHiddenPasswordEmpty('check');
    await interceptor.disable();
    await s3SignInAgain(cdp, password);
    await assertHiddenPasswordEmpty('check after login');
    await s3ResetAdvancedOff(cdp);

    // 3. Save 401 exits through the shared sign-in path.
    await choosePendingAndType('save');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/remote-access*');
    await clickSelector(cdp, '#oabcComing [data-action="save-remote-mode"]:not(:disabled)');
    const savePost = await s3WaitPaused(interceptor, 0, (entry) => entry.method === 'POST' && entry.url.endsWith('/api/remote-access/mode'), 'S3 save 401 POST');
    await interceptor.fulfillAt(savePost, { error: 'expired' }, 401);
    await assertSignedOut('save');
    await assertNoLocalRetry('save');
    await assertHiddenPasswordEmpty('save');
    await interceptor.disable();
    await s3SignInAgain(cdp, password);
    await assertHiddenPasswordEmpty('save after login');
    await s3ResetAdvancedOff(cdp);

    // 4. Snapshot 401 tears down after the shared auth loss and returns empty.
    await choosePendingAndType('snapshot');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/oabc/snapshot*');
    await evaluateInPage(cdp, "window.dispatchEvent(new Event('focus')); true");
    const snapGet = await s3WaitPaused(interceptor, 0, (entry) => entry.method === 'GET' && entry.url.includes('/api/oabc/snapshot'), 'S3 snapshot 401 GET');
    await interceptor.fulfillAt(snapGet, { error: 'expired' }, 401);
    await assertSignedOut('snapshot');
    await assertHiddenPasswordEmpty('snapshot');
    assert.equal(await evaluateInPage<number>(cdp, "document.getElementById('oabcComing').childNodes.length"), 0, 'S3 snapshot 401 clears the coming surface');
    await interceptor.disable();
    await s3SignInAgain(cdp, password);
    await s3ResetAdvancedOff(cdp);
    await assertNoLocalRetry('snapshot');

    // 5. An older-session 401 on a held Check status does not sign out the newer session.
    await choosePendingAndType('older');
    interceptor = createFetchInterceptor(cdp);
    await interceptor.enable('*/api/remote-access*');
    await clickSelector(cdp, '#oabcComing [data-action="refresh-remote-access"]:not(:disabled)');
    const olderGet = await s3WaitPaused(interceptor, 0, (entry) => entry.method === 'GET' && entry.url.endsWith('/api/remote-access'), 'S3 older request GET');
    await evaluateInPage(cdp, "window.OrcaApp.handleUnauthorized('older session replaced'); true");
    await waitForExpression(cdp, "!document.getElementById('auth').classList.contains('hidden')", 'S3 older replacement sign-in form');
    await s3SignInAgain(cdp, password);
    await interceptor.fulfillAt(olderGet, { error: 'older session expired' }, 401);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('shell').classList.contains('hidden')"), false, 'S3 older 401 leaves the newer session signed in');
    assert.equal(await evaluateInPage<boolean>(cdp, "document.getElementById('auth').classList.contains('hidden')"), true, 'S3 older 401 keeps the sign-in form hidden');
    await assertNoLocalRetry('older');
    await assertHiddenPasswordEmpty('older');
    fx.readRecorder.assertNone();
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

// ---------------------------------------------------------------- item 363 piece 4
function s4Skip(t: any): boolean {
  if (findChromeExecutable()) return false;
  t.skip('Chrome is required for the 363 piece 4 browser cases; set OABC_CHROME_PATH');
  return true;
}

async function s4Down(cdp: CdpClient, point: { x: number; y: number }): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

async function s4Up(cdp: CdpClient, point: { x: number; y: number }): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

async function s4CardFixture(prefix: string, workers: any[]): Promise<{ fx: G2BrowserFixture; deptKey: string; card: string }> {
  const fx = await startG2BrowserFixture(prefix, ['Probe A', 'Probe B']);
  try {
    const state = await httpJson(fx.baseUrl, fx.cookie, '/api/state');
    const profile = (state.body.profiles as any[]).find((entry) => entry.id === fx.profiles[0].id);
    assert.ok(profile, 'the fixture profile is readable');
    const deptKey = Object.keys(profile.departments || {})[0];
    assert.ok(deptKey, 'the fixture profile has a department');
    await patchExistingProfile(fx.baseUrl, fx.cookie, fx.profiles[0].id, (d) => {
      d.departments[deptKey].workers = workers;
      d.departments[deptKey].swarm = Object.assign({}, d.departments[deptKey].swarm, { quotaGuardMinRemainingPercent: 30 });
    });
    await fx.cdp.send('Page.reload', { ignoreCache: true });
    await waitForExpression(fx.cdp, "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')", 'S4 reloaded shell');
    await openLegacyProfileTab(fx.cdp);
    await setLegacyLanguageForTest(fx.cdp, 'en');
    await evaluateInPage(fx.cdp, `window.OrcaApp.switchProfile(${JSON.stringify(fx.profiles[0].id)}); true`);
    const card = `#deptList [data-dept-card="${deptKey}"]`;
    await waitForExpression(fx.cdp, `Array.from(document.querySelectorAll('#deptList [data-dept-card]')).some((node) => node.getAttribute('data-dept-card') === ${JSON.stringify(deptKey)})`, 'S4 department card');
    await s2Settle(fx.cdp);
    return { fx, deptKey, card };
  } catch (error) {
    await stopG2BrowserFixture(fx).catch(() => undefined);
    throw error;
  }
}

test('363 S4: preview guard keeps the 160-line gate and adds no detached mount registry', async () => {
  const gateFile = path.join(projectRoot, 'public', 'components', 'render-gate.js');
  assert.equal(fs.existsSync(gateFile), true, 'public/components/render-gate.js must exist');
  const gate = fs.readFileSync(gateFile, 'utf8');
  assert.equal(gate.trimEnd().split(/\r?\n/).length, 160, 'the piece 2 helper stays at 160 lines');
  assert.equal(fs.existsSync(path.join(projectRoot, 'public', 'components', 'redraw.js')), false, 'redraw.js is not brought back');
  const appSource = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  const cardSource = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'department-card.js'), 'utf8');
  assert.doesNotMatch(appSource, /OrcaRedraw|redrawApi|autopickPreviewMounts|previewMountRegistry/);
  assert.doesNotMatch(cardSource, /autopickPreviewMounts|previewMountRegistry/);
});

test('363 S4 RP6: held Show/Hide sends nothing when the fresh state already satisfies it', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx } = await s2CardFixture('s4-rp6', [S2_H]);
  const cdp = fx.cdp;
  const interceptor = createFetchInterceptor(cdp);
  try {
    await clickSelector(cdp, '#legacySurface [data-tab="departments"]');
    await waitForExpression(cdp, "!!document.querySelector('#view [data-toggle-dept]')", 'S4 departments panel');
    await interceptor.enable('*/api/departments/config*');
    const key = await evaluateInPage<string>(cdp, "document.querySelector('#view [data-toggle-dept]').getAttribute('data-toggle-dept')");
    const point = await s2Point(cdp, '#view [data-toggle-dept]');
    await evaluateInPage(cdp, "window.__s4Toggle = document.querySelector('#view [data-toggle-dept]'); true");
    await s4Down(cdp, point);
    await evaluateInPage(cdp, `(() => { const c = window.OrcaApp.departmentsConfig(); c.hidden = [${JSON.stringify(key)}]; window.OrcaApp.config = c; window.OrcaApp.renderView(); return true; })()`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, "window.__s4Toggle.isConnected && document.querySelector('#view [data-toggle-dept]') === window.__s4Toggle"), true, 'the held Show/Hide stays mounted while fresh state waits');
    await s4Up(cdp, point);
    await s2Settle(cdp);
    const after = await evaluateInPage<any>(cdp, "({ hidden: window.OrcaApp.departmentsConfig().hidden, text: document.querySelector('#view [data-toggle-dept]').textContent, hiddenAttr: document.querySelector('#view [data-toggle-dept]').getAttribute('data-hidden') })");
    assert.equal(interceptor.paused.length, 0, 'an already-satisfied Show/Hide sends no write');
    assert.deepEqual(after.hidden, [key]);
    assert.match(after.text, /Hidden/);
    assert.equal(after.hiddenAttr, 'true');
    await clickSelector(cdp, '#view [data-toggle-dept]');
    await waitForValue('S4 next Show/Hide POST', async () => interceptor.paused.length === 1 ? true : null);
    assert.deepEqual(JSON.parse(interceptor.paused[0].postData || '{}').config.hidden, [], 'the next click sends the real next hidden state');
    await interceptor.continueAt(0);
    await s2Settle(cdp);
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 RP8: held Move resolves the painted row after a reorder and moves it effectively', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-rp8', [S2_H, S2_M, S2_S]);
  const cdp = fx.cdp;
  try {
    const W = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers`;
    const moveSel = `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-move="1"]`;
    await evaluateInPage(cdp, `window.__s4Move = document.querySelector(${JSON.stringify(moveSel)}); true`);
    const point = await s2Point(cdp, moveSel);
    await s4Down(cdp, point);
    await evaluateInPage(cdp, `${W}.splice(0, 3, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4Move.isConnected && document.querySelector(${JSON.stringify(moveSel)}) === window.__s4Move`), true, 'the held Move stays mounted while the reordered list waits');
    await s4Up(cdp, point);
    await s2Settle(cdp);
    const models = await evaluateInPage<string[]>(cdp, `${W}.map((w) => w.model + '/' + w.effort)`);
    assert.deepEqual(models, ['opus/medium', 'sonnet/medium', 'opus/high'], 'the painted opus/high row moves one effective step from its fresh position');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 rule 7: held blocked Remove follows the painted rule after reorder and rejects a vanished rule', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx } = await s2CardFixture('s4-blocked-remove', [S2_H]);
  const cdp = fx.cdp;
  const interceptor = createFetchInterceptor(cdp);
  const A = { id: 'r-a', provider: 'claude', model: 'opus', effort: 'high', reason: 'alpha' };
  const B = { id: 'r-b', provider: 'claude', model: 'sonnet', effort: 'medium', reason: 'beta' };
  try {
    await clickSelector(cdp, '#legacySurface [data-tab="blocked"]');
    await waitForExpression(cdp, "!!document.querySelector('#blockedTitle')", 'S4 blocked tab');
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([A, B])}; window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#view [data-remove-global-rule]').length === 2", 'S4 two global rules');
    await interceptor.enable('*/api/settings*');
    const point = await s2Point(cdp, '#view [data-remove-global-rule]');
    await evaluateInPage(cdp, "window.__s4Remove = document.querySelector('#view [data-remove-global-rule]'); true");
    await s4Down(cdp, point);
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([B, A])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, "window.__s4Remove.isConnected && document.querySelector('#view [data-remove-global-rule]') === window.__s4Remove"), true, 'the held blocked Remove stays mounted while the reordered list waits');
    await s4Up(cdp, point);
    await waitForValue('S4 blocked remove POST', async () => interceptor.paused.length === 1 ? true : null);
    assert.deepEqual(JSON.parse(interceptor.paused[0].postData || '{}').globalBlocked, [B], 'the painted alpha rule is removed from fresh state, not the painted index');
    await interceptor.fulfillAt(0, { settings: { globalBlocked: [B] } }, 200);
    await s2Settle(cdp);
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([A, B])}; window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#view [data-remove-global-rule]').length === 2", 'S4 two global rules again');
    const point2 = await s2Point(cdp, '#view [data-remove-global-rule]');
    await evaluateInPage(cdp, "window.__s4Remove2 = document.querySelector('#view [data-remove-global-rule]'); true");
    await s4Down(cdp, point2);
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([B])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    await s4Up(cdp, point2);
    await s2Settle(cdp);
    assert.equal(interceptor.paused.length, 1, 'a vanished blocked rule target sends no write');
    assert.equal(await evaluateInPage<number>(cdp, "document.querySelectorAll('#view [data-remove-global-rule]').length"), 1, 'current blocked values are shown');
    assert.deepEqual(await evaluateInPage<string[]>(cdp, 'window.OrcaApp.state.settings.globalBlocked.map((r) => r.id)'), ['r-b']);
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 rule 7: held related rule and choice Remove follow the painted target and reject a vanished one', { timeout: 180_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-related-remove', [S2_H, S2_M, S2_S]);
  const cdp = fx.cdp;
  const R1 = { id: 'd-r1', provider: 'claude', model: 'opus', effort: 'high', reason: 'one' };
  const R2 = { id: 'd-r2', provider: 'claude', model: 'sonnet', effort: 'medium', reason: 'two' };
  try {
    const W = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers`;
    const D = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}]`;
    await clickSelector(cdp, `${card} summary`);
    await s2Settle(cdp);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R1, R2])}; window.OrcaApp.renderDepartmentCard(${JSON.stringify(deptKey)}, false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 2", 'S4 two dept rules');
    const choiceRemove = `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-remove]`;
    const point1 = await s2Point(cdp, choiceRemove);
    await evaluateInPage(cdp, `window.__s4ChoiceRemove = document.querySelector(${JSON.stringify(choiceRemove)}); true`);
    await s4Down(cdp, point1);
    await evaluateInPage(cdp, `${W}.splice(0, 3, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4ChoiceRemove.isConnected && document.querySelector(${JSON.stringify(choiceRemove)}) === window.__s4ChoiceRemove`), true, 'the held choice Remove stays mounted');
    await s4Up(cdp, point1);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${W}.map((w) => w.model + '/' + w.effort)`), ['opus/medium', 'sonnet/medium'], 'the painted opus/high row is removed from fresh state');
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-choice-list=\"workers\"] .choice-row:not([data-placeholder])').length === 2", 'S4 two workers after remove');
    const choiceRemove2 = `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-remove]`;
    const point2 = await s2Point(cdp, choiceRemove2);
    await evaluateInPage(cdp, `window.__s4ChoiceRemove2 = document.querySelector(${JSON.stringify(choiceRemove2)}); true`);
    await s4Down(cdp, point2);
    await evaluateInPage(cdp, `${W}.splice(0, 2, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    await s4Up(cdp, point2);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${W}.map((w) => w.model)`), ['sonnet'], 'a vanished choice target leaves the fresh list intact');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 2", 'S4 dept rules after choice edits');
    const ruleRemove = '#deptList [data-remove-dept-rule]';
    const point3 = await s2Point(cdp, ruleRemove);
    await evaluateInPage(cdp, `window.__s4RuleRemove = document.querySelector(${JSON.stringify(ruleRemove)}); true`);
    await s4Down(cdp, point3);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R2, R1])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4RuleRemove.isConnected && document.querySelector(${JSON.stringify(ruleRemove)}) === window.__s4RuleRemove`), true, 'the held rule Remove stays mounted');
    await s4Up(cdp, point3);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${D}.blocked.map((r) => r.id)`), ['d-r2'], 'the painted first rule is removed from fresh reordered state');
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R1, R2])}; window.OrcaApp.renderDepartmentCard(${JSON.stringify(deptKey)}, false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 2", 'S4 dept rules again');
    const point4 = await s2Point(cdp, ruleRemove);
    await evaluateInPage(cdp, `window.__s4RuleRemove2 = document.querySelector(${JSON.stringify(ruleRemove)}); true`);
    await s4Down(cdp, point4);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R2])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    await s4Up(cdp, point4);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${D}.blocked.map((r) => r.id)`), ['d-r2'], 'a vanished rule target leaves fresh state intact');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 RP5: a worker edit clears the Auto-pick preview', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, card } = await s2CardFixture('s4-rp5', [S2_H, S2_S]);
  const cdp = fx.cdp;
  try {
    await clickSelector(cdp, `${card} summary`);
    await s2Settle(cdp);
    await clickSelector(cdp, `${card} [data-autopick-preview]`);
    const resultSel = `${card} [data-autopick-result]`;
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('opus')`, 'S4 RP5 preview result');
    await clickSelector(cdp, `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-remove]`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('opus')`), false, 'a worker edit clears the stale preview');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 RP9 (200 and 500): a pending preview cleared on leave returns blank and ignores the late reply', { timeout: 180_000 }, async (t) => {
  if (s2Skip(t)) return;
  for (const status of [200, 500] as const) {
    const { fx, card } = await s4CardFixture('s4-rp9-' + status, [S2_H]);
    const cdp = fx.cdp;
    const interceptor = createFetchInterceptor(cdp);
    try {
      await clickSelector(cdp, `${card} summary`);
      await s2Settle(cdp);
      await interceptor.enable('*/api/autopick/preview*');
      const resultSel = `${card} [data-autopick-result]`;
      const resultText = `(() => { const box = document.querySelector(${JSON.stringify(resultSel)}); return box ? box.textContent : null; })()`;
      const reply = status === 200 ? { ordered: [S2_H], ineligibleItems: [], reasons: [] } : { error: 'synthetic preview failure' };
      await clickSelector(cdp, `${card} [data-autopick-preview]`);
      await waitForValue(`S4 RP9 ${status} first preview`, async () => interceptor.paused.length === 1 ? true : null);
      await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('Calculating')`, `S4 RP9 ${status} calculating`);
      await evaluateInPage(cdp, `window.__s4Preview1 = document.querySelector(${JSON.stringify(resultSel)}); true`);
      await clickSelector(cdp, '#legacySurface [data-tab="blocked"]');
      await waitForExpression(cdp, "!!document.querySelector('#blockedTitle')", `S4 RP9 ${status} left profile`);
      assert.equal(await evaluateInPage<boolean>(cdp, 'window.__s4Preview1.isConnected'), false, 'the preview host left with its card');
      await interceptor.fulfillAt(0, reply, status);
      await s2Settle(cdp);
      assert.equal(await evaluateInPage<string>(cdp, 'window.__s4Preview1.textContent'), '', 'the late reply does not touch the cleared detached host');
      await clickSelector(cdp, '#legacySurface [data-tab="profile"]');
      await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(resultSel)})`, `S4 RP9 ${status} return profile`);
      await s2Settle(cdp);
      assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'returning after leave shows a blank preview');
      await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(fx.profiles[1].id)}); true`);
      await waitForExpression(cdp, `!!window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(fx.profiles[1].id)} && !!document.querySelector('#deptList [data-dept-card] [data-autopick-result]')`, `S4 RP9 ${status} other profile`);
      await s2Settle(cdp);
      const other = await evaluateInPage<string>(cdp, "(() => { const box = document.querySelector('#deptList [data-dept-card] [data-autopick-result]'); return box ? box.textContent : null; })()");
      assert.equal(other, '', 'another profile shows a blank preview');
      await evaluateInPage(cdp, `window.OrcaApp.switchProfile(${JSON.stringify(fx.profiles[0].id)}); true`);
      await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(resultSel)})`, `S4 RP9 ${status} back profile`);
      await s2Settle(cdp);
      await clickSelector(cdp, `${card} summary`);
      await s2Settle(cdp);
      const start = interceptor.paused.length;
      await clickSelector(cdp, `${card} [data-autopick-preview]`);
      await waitForValue(`S4 RP9 ${status} second preview`, async () => interceptor.paused.length === start + 1 ? true : null);
      await evaluateInPage(cdp, `window.__s4Preview2 = document.querySelector(${JSON.stringify(resultSel)}); true`);
      await clickSelector(cdp, '#legacySurface [data-tab="blocked"]');
      await waitForExpression(cdp, "!!document.querySelector('#blockedTitle')", `S4 RP9 ${status} second leave`);
      await clickSelector(cdp, '#legacySurface [data-tab="profile"]');
      await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(resultSel)})`, `S4 RP9 ${status} second return`);
      await s2Settle(cdp);
      assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'a pending preview is cleared on leave');
      await interceptor.fulfillAt(start, reply, status);
      await s2Settle(cdp);
      assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'a late reply does not paint the returned blank preview');
      assert.equal(await evaluateInPage<string>(cdp, 'window.__s4Preview2.textContent'), '', 'the late reply does not touch the cleared detached host');
      fx.readRecorder.assertNone();
    } finally {
      await interceptor.disable().catch(() => undefined);
      await stopG2BrowserFixture(fx);
    }
  }
});

test('363 S4 rule 7: held duplicate-row Move rejects a changed painted list', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-dup-move', [S2_H, S2_S]);
  const cdp = fx.cdp;
  try {
    const W = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers`;
    await evaluateInPage(cdp, `${W}.splice(0, 2, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(card + ' [data-choice-list="workers"] .choice-row[data-index="3"]')}) !== null`, 'S4 duplicate rows painted');
    const moveSel = `${card} [data-choice-list="workers"] .choice-row[data-index="1"] [data-move="1"]`;
    await evaluateInPage(cdp, `window.__s4DupMove = document.querySelector(${JSON.stringify(moveSel)}); true`);
    const point = await s2Point(cdp, moveSel);
    await s4Down(cdp, point);
    await evaluateInPage(cdp, `${W}.splice(0, 4, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4DupMove.isConnected && document.querySelector(${JSON.stringify(moveSel)}) === window.__s4DupMove`), true, 'the held duplicate Move stays mounted while the changed list waits');
    await s4Up(cdp, point);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${W}.map((w) => w.model + '/' + w.effort)`), ['opus/high', 'opus/medium', 'opus/high', 'sonnet/medium'], 'an ambiguous duplicate Move keeps the fresh order');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
    assert.equal(await evaluateInPage<boolean>(cdp, `document.querySelector(${JSON.stringify(moveSel)}) !== window.__s4DupMove`), true, 'the changed list is repainted');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 rule 7: held duplicate-choice control rejects a singleton survivor after the painted duplicate leaves', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-dup-survivor', [S2_H, S2_S]);
  const cdp = fx.cdp;
  try {
    const W = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}].workers`;
    await evaluateInPage(cdp, `${W}.splice(0, 2, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(card + ' [data-choice-list="workers"] .choice-row[data-index="3"]')}) !== null`, 'S4 duplicate rows painted for survivor test');
    const moveSel = `${card} [data-choice-list="workers"] .choice-row[data-index="0"] [data-move="1"]`;
    await evaluateInPage(cdp, `window.__s4SurvivorMove = document.querySelector(${JSON.stringify(moveSel)}); true`);
    const point = await s2Point(cdp, moveSel);
    await s4Down(cdp, point);
    await evaluateInPage(cdp, `${W}.splice(0, 4, ${JSON.stringify(S2_H)}, ${JSON.stringify(S2_M)}, ${JSON.stringify(S2_S)}); window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4SurvivorMove.isConnected && document.querySelector(${JSON.stringify(moveSel)}) === window.__s4SurvivorMove`), true, 'the held duplicate Move stays mounted while the singleton list waits');
    await s4Up(cdp, point);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${W}.map((w) => w.model + '/' + w.effort)`), ['opus/high', 'opus/medium', 'sonnet/medium'], 'an ambiguous painted duplicate keeps the fresh singleton list');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
    assert.equal(await evaluateInPage<boolean>(cdp, `document.querySelector(${JSON.stringify(moveSel)}) !== window.__s4SurvivorMove`), true, 'the changed singleton list is repainted');
  } finally {
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 rule 7: held blocked Remove rejects a changed tuple under the same rule ID in global and department lists', { timeout: 180_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-rule-tuple-change', [S2_H]);
  const cdp = fx.cdp;
  const interceptor = createFetchInterceptor(cdp);
  const G = { id: 'g-change-1', provider: 'claude', model: 'opus', effort: 'high', reason: 'painted' };
  const G2 = { id: 'g-change-1', provider: 'claude', model: '*', effort: '*', reason: 'broadened' };
  const D = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}]`;
  const R = { id: 'd-change-1', provider: 'claude', model: 'opus', effort: 'high', reason: 'painted' };
  const R2 = { id: 'd-change-1', provider: 'claude', model: '*', effort: '*', reason: 'broadened' };
  try {
    await clickSelector(cdp, '#legacySurface [data-tab="blocked"]');
    await waitForExpression(cdp, "!!document.querySelector('#blockedTitle')", 'S4 blocked tab for changed tuple');
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([G])}; window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#view [data-remove-global-rule]').length === 1", 'S4 one global rule before tuple change');
    await interceptor.enable('*/api/settings*');
    const globalRule = '#view [data-remove-global-rule]';
    const point1 = await s2Point(cdp, globalRule);
    await evaluateInPage(cdp, `window.__s4ChangedGlobal = document.querySelector(${JSON.stringify(globalRule)}); true`);
    await s4Down(cdp, point1);
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([G2])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4ChangedGlobal.isConnected && document.querySelector(${JSON.stringify(globalRule)}) === window.__s4ChangedGlobal`), true, 'the held changed-tuple global Remove stays mounted');
    await s4Up(cdp, point1);
    await s2Settle(cdp);
    assert.equal(interceptor.paused.length, 0, 'a changed tuple under the same global rule ID sends no write');
    assert.deepEqual(await evaluateInPage<any[]>(cdp, "window.OrcaApp.state.settings.globalBlocked.map((r) => ({ id: r.id, provider: r.provider, model: r.model, effort: r.effort }))"), [{ id: 'g-change-1', provider: 'claude', model: '*', effort: '*' }], 'the broadened global rule stays in fresh state');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
    assert.equal(await evaluateInPage<boolean>(cdp, `document.querySelector(${JSON.stringify(globalRule)}) !== window.__s4ChangedGlobal`), true, 'the changed global list is repainted');

    await clickSelector(cdp, '#legacySurface [data-tab="profile"]');
    await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(card)})`, 'S4 profile card for changed department tuple');
    await clickSelector(cdp, `${card} summary`);
    await s2Settle(cdp);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R])}; window.OrcaApp.renderDepartmentCard(${JSON.stringify(deptKey)}, false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 1", 'S4 one dept rule before tuple change');
    const deptRule = '#deptList [data-remove-dept-rule]';
    const point2 = await s2Point(cdp, deptRule);
    await evaluateInPage(cdp, `window.__s4ChangedDept = document.querySelector(${JSON.stringify(deptRule)}); true`);
    await s4Down(cdp, point2);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R2])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4ChangedDept.isConnected && document.querySelector(${JSON.stringify(deptRule)}) === window.__s4ChangedDept`), true, 'the held changed-tuple department Remove stays mounted');
    await s4Up(cdp, point2);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<any[]>(cdp, `${D}.blocked.map((r) => ({ id: r.id, provider: r.provider, model: r.model, effort: r.effort }))`), [{ id: 'd-change-1', provider: 'claude', model: '*', effort: '*' }], 'the broadened department rule stays in fresh state');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);
    assert.equal(await evaluateInPage<boolean>(cdp, `document.querySelector(${JSON.stringify(deptRule)}) !== window.__s4ChangedDept`), true, 'the changed department list is repainted');
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 rule 7: same-tuple blocked rules resolve by stable ID in department and global lists', { timeout: 180_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-same-tuple-rules', [S2_H]);
  const cdp = fx.cdp;
  const interceptor = createFetchInterceptor(cdp);
  const D = `window.OrcaApp.profile.departments[${JSON.stringify(deptKey)}]`;
  const R1 = { id: 'd-same-1', provider: 'claude', model: 'opus', effort: 'high', reason: 'same' };
  const R2 = { id: 'd-same-2', provider: 'claude', model: 'opus', effort: 'high', reason: 'same' };
  const A = { id: 'g-same-1', provider: 'claude', model: 'opus', effort: 'high', reason: 'same' };
  const B = { id: 'g-same-2', provider: 'claude', model: 'opus', effort: 'high', reason: 'same' };
  try {
    await clickSelector(cdp, `${card} summary`);
    await s2Settle(cdp);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R1, R2])}; window.OrcaApp.renderDepartmentCard(${JSON.stringify(deptKey)}, false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 2", 'S4 two same-tuple dept rules');
    const deptRule = '#deptList [data-remove-dept-rule]';
    const point1 = await s2Point(cdp, deptRule);
    await evaluateInPage(cdp, `window.__s4SameDept = document.querySelector(${JSON.stringify(deptRule)}); true`);
    await s4Down(cdp, point1);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R2, R1])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4SameDept.isConnected && document.querySelector(${JSON.stringify(deptRule)}) === window.__s4SameDept`), true, 'the held same-tuple rule Remove stays mounted');
    await s4Up(cdp, point1);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${D}.blocked.map((r) => r.id)`), ['d-same-2'], 'the painted rule id is removed from fresh reordered state');
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R1])}; window.OrcaApp.renderDepartmentCard(${JSON.stringify(deptKey)}, false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#deptList [data-remove-dept-rule]').length === 1", 'S4 one dept rule before vanish');
    const point2 = await s2Point(cdp, deptRule);
    await evaluateInPage(cdp, `window.__s4SameDept2 = document.querySelector(${JSON.stringify(deptRule)}); true`);
    await s4Down(cdp, point2);
    await evaluateInPage(cdp, `${D}.blocked = ${JSON.stringify([R2])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    await s4Up(cdp, point2);
    await s2Settle(cdp);
    assert.deepEqual(await evaluateInPage<string[]>(cdp, `${D}.blocked.map((r) => r.id)`), ['d-same-2'], 'a vanished rule id does not remove a same-tuple rule with another id');
    assert.match(await evaluateInPage<string>(cdp, "document.getElementById('toast').textContent"), /Changed since this view\. Check and try again\./);

    await clickSelector(cdp, '#legacySurface [data-tab="blocked"]');
    await waitForExpression(cdp, "!!document.querySelector('#blockedTitle')", 'S4 blocked tab for same-tuple global rules');
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([A, B])}; window.OrcaApp.renderView(false); true`);
    await waitForExpression(cdp, "document.querySelectorAll('#view [data-remove-global-rule]').length === 2", 'S4 two same-tuple global rules');
    await interceptor.enable('*/api/settings*');
    const globalRule = '#view [data-remove-global-rule]';
    const point3 = await s2Point(cdp, globalRule);
    await evaluateInPage(cdp, `window.__s4SameGlobal = document.querySelector(${JSON.stringify(globalRule)}); true`);
    await s4Down(cdp, point3);
    await evaluateInPage(cdp, `window.OrcaApp.state.settings.globalBlocked = ${JSON.stringify([B, A])}; window.OrcaApp.renderView(); true`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<boolean>(cdp, `window.__s4SameGlobal.isConnected && document.querySelector(${JSON.stringify(globalRule)}) === window.__s4SameGlobal`), true, 'the held same-tuple global Remove stays mounted');
    await s4Up(cdp, point3);
    await waitForValue('S4 same-tuple global remove POST', async () => interceptor.paused.length === 1 ? true : null);
    assert.deepEqual(JSON.parse(interceptor.paused[0].postData || '{}').globalBlocked.map((r: any) => r.id), ['g-same-2'], 'the painted global rule id is removed from fresh reordered state');
    await interceptor.fulfillAt(0, { settings: { globalBlocked: [B] } }, 200);
    await s2Settle(cdp);
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

test('363 S4 preview: a worker edit in another card clears the mounted preview', { timeout: 120_000 }, async (t) => {
  if (s2Skip(t)) return;
  const { fx, deptKey, card } = await s2CardFixture('s4-cross-preview', [S2_H]);
  const cdp = fx.cdp;
  const interceptor = createFetchInterceptor(cdp);
  const otherKey = await evaluateInPage<string>(cdp, `Object.keys(window.OrcaApp.profile.departments).filter((key) => key !== ${JSON.stringify(deptKey)})[0]`);
  assert.ok(otherKey, 'the fixture profile has a second department');
  const cardB = `#deptList [data-dept-card="${otherKey}"]`;
  try {
    await evaluateInPage(cdp, `(() => {
      const p = window.OrcaApp.profile;
      p.departments[${JSON.stringify(otherKey)}].workers = ${JSON.stringify([S2_H, S2_S])};
      window.OrcaApp.renderView(false);
      return true;
    })()`);
    await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(cardB)}) && document.querySelectorAll('#deptList [data-dept-card]').length >= 2`, 'S4 two department cards');
    await clickSelector(cdp, `${card} summary`);
    await clickSelector(cdp, `${cardB} summary`);
    await s2Settle(cdp);
    await interceptor.enable('*/api/autopick/preview*');
    const resultSel = `${card} [data-autopick-result]`;
    const resultText = `(() => { const box = document.querySelector(${JSON.stringify(resultSel)}); return box ? box.textContent : null; })()`;
    await clickSelector(cdp, `${card} [data-autopick-preview]`);
    await waitForValue('S4 cross-card preview', async () => interceptor.paused.length === 1 ? true : null);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('Calculating')`, 'S4 cross-card calculating');
    await clickSelector(cdp, `${cardB} [data-choice-list="workers"] .choice-row[data-index="0"] [data-remove]`);
    await s2Settle(cdp);
    await interceptor.fulfillAt(0, { ordered: [S2_H], ineligibleItems: [], reasons: [] }, 200);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'the late reply leaves the mounted preview blank, not Calculating');

    await clickSelector(cdp, `${card} [data-autopick-preview]`);
    await waitForValue('S4 cross-card settled preview', async () => interceptor.paused.length === 2 ? true : null);
    await interceptor.fulfillAt(1, { ordered: [S2_H], ineligibleItems: [], reasons: [] }, 200);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('opus')`, 'S4 cross-card settled preview output');
    await clickSelector(cdp, `${cardB} [data-choice-list="workers"] .choice-row[data-index="0"] [data-remove]`);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'settled preview output is cleared by an edit in another card without waiting for a redraw');

    // Two preview activations: starting a second card's preview clears the first
    // card's Calculating indicator and the held first reply stays inert.
    await evaluateInPage(cdp, `(() => {
      const app = window.OrcaApp;
      app.profile.departments[${JSON.stringify(otherKey)}].workers = ${JSON.stringify([S2_H, S2_S])};
      app.ui.advancedDepts[${JSON.stringify(deptKey)}] = true;
      app.ui.advancedDepts[${JSON.stringify(otherKey)}] = true;
      app.renderView(false);
      return true;
    })()`);
    await waitForExpression(cdp, `!!document.querySelector(${JSON.stringify(card + ' [data-advanced][open] [data-autopick-preview]')}) && !!document.querySelector(${JSON.stringify(cardB + ' [data-advanced][open] [data-autopick-preview]')})`, 'S4 two-card preview buttons');
    await s2Settle(cdp);
    const resultSelB = `${cardB} [data-autopick-result]`;
    const base = interceptor.paused.length;
    await clickSelector(cdp, `${card} [data-autopick-preview]`);
    await waitForValue('S4 two-card first preview', async () => interceptor.paused.length === base + 1 ? true : null);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSel)}).textContent.includes('Calculating')`, 'S4 two-card first calculating');
    await clickSelector(cdp, `${cardB} [data-autopick-preview]`);
    await waitForValue('S4 two-card second preview', async () => interceptor.paused.length === base + 2 ? true : null);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSelB)}).textContent.includes('Calculating')`, 'S4 two-card second calculating');
    assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'starting the second card preview clears the first card Calculating indicator');
    await interceptor.fulfillAt(base + 1, { ordered: [S2_H], ineligibleItems: [], reasons: [] }, 200);
    await waitForExpression(cdp, `document.querySelector(${JSON.stringify(resultSelB)}).textContent.includes('opus')`, 'S4 two-card second preview result');
    await interceptor.fulfillAt(base, { ordered: [S2_S], ineligibleItems: [], reasons: [] }, 200);
    await s2Settle(cdp);
    assert.equal(await evaluateInPage<string>(cdp, resultText), '', 'the held first reply leaves the first card blank, not Calculating');
    assert.equal(await evaluateInPage<boolean>(cdp, `document.querySelector(${JSON.stringify(resultSelB)}).textContent.includes('opus')`), true, 'the second card keeps its preview result after the held first reply');
  } finally {
    await interceptor.disable().catch(() => undefined);
    await stopG2BrowserFixture(fx);
  }
});

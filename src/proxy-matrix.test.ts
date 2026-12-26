import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { PROFILE_CREATE_REVISION, Store, defaultProfile } from './store';
import { startServerV2 } from './server-v2';
import { getAllowedReadRoots } from './policy';
import type { CliRunner } from './adapters/orca-cli';
import type { Settings } from './types';

/**
 * E-PROXY: the 36-case proxy/Host/Origin matrix from RECHECK-601510a section 2
 * as a permanent regression test of this server.
 *
 * Every case runs against a real `server-v2` bound to 127.0.0.1, with a
 * synthetic temporary DATA_DIR and stub connectors. No real Tailscale or
 * Cloudflare binary, no real tailnet, and no traffic leaves this machine.
 *
 * Two properties are asserted for every case:
 *  - denial: a forged or untrusted request gets the documented 4xx code and
 *    never sees the synthetic profile marker;
 *  - projection: a request accepted through a configured proxy is still
 *    remote, so `/api/state` hides owner-only fields and `canManageRemoteAccess`
 *    is false; a PC-only route stays 403.
 */

const PROFILE_MARKER = 'synthetic-proxy-matrix-profile-601510a';
const PROXY_HOST = 'proxy-matrix.example.ts.net';
const CLOUDFLARE_HOST = 'proxy-matrix.example.test';
const PASSWORD = 'proxy-matrix-owner-pass-601510a';

type RemoteMode = Settings['remoteAccess']['mode'];

/**
 * L1: the matrix must not touch the real profile. It runs with an isolated
 * home and a scratch data root outside the real home, so the policy probe for
 * `~/.orca` and every temporary directory stay away from the owner's files.
 *
 * The scratch base is the first writable candidate outside the real home:
 * an explicit override, the checkout's parent folder, or the system temp
 * folder. The real temporary directory (`os.tmpdir()`) is not used when it
 * lives under the account profile.
 */
const REAL_HOME = os.homedir();

function isInsideRealHome(candidate: string): boolean {
  const relative = path.relative(REAL_HOME, path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function scratchBase(): string {
  const explicit = process.env.OABC_PROXY_MATRIX_SCRATCH_ROOT ?? '';
  if (explicit) {
    let real: string;
    try {
      real = realpathSync(explicit);
    } catch {
      throw new Error('E-PROXY scratch root must exist and resolve outside the real home');
    }
    if (isInsideRealHome(real)) throw new Error('E-PROXY scratch root resolves inside the real home');
    return real;
  }
  const candidates = [
    path.dirname(path.resolve(__dirname, '..')),
    path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    let resolved: string;
    try {
      resolved = realpathSync(candidate);
    } catch {
      continue;
    }
    if (isInsideRealHome(resolved)) continue;
    try {
      mkdirSync(resolved, { recursive: true });
      return resolved;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('E-PROXY needs a writable scratch root outside the real home; set OABC_PROXY_MATRIX_SCRATCH_ROOT');
}
const scratchRoot = mkdtempSync(path.join(scratchBase(), 'orca-proxy-matrix-'));
const isolatedHome = path.join(scratchRoot, 'home');
mkdirSync(isolatedHome, { recursive: true });
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.TEMP = path.join(scratchRoot, 'tmp');
process.env.TMP = process.env.TEMP;
mkdirSync(process.env.TEMP, { recursive: true });
after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

test('E-PROXY isolation: the matrix uses an isolated home and a scratch root outside the real profile', () => {
  assert.equal(os.homedir(), isolatedHome, 'the matrix process runs with an isolated home');
  assert.equal(isInsideRealHome(os.homedir()), false);
  assert.equal(isInsideRealHome(scratchRoot), false, 'the scratch data root is outside the real home');
  assert.equal(isInsideRealHome(os.tmpdir()), false, 'temporary files do not go under the real home');
  const roots = getAllowedReadRoots(path.join(scratchRoot, 'probe-data'));
  assert.equal(roots[0], path.join(isolatedHome, '.orca'), 'the policy home root is the isolated home');
  assert.equal(roots.some((root) => isInsideRealHome(root)), false, 'no allowed read root points into the real home');
});

test('E-PROXY isolation: a scratch junction into the home is refused before creating files', { skip: process.platform !== 'win32' }, () => {
  const junction = path.join(path.dirname(scratchRoot), `orca-proxy-home-junction-${process.pid}`);
  const sentinel = path.join(isolatedHome, `orca-proxy-home-sentinel-${process.pid}`);
  symlinkSync(isolatedHome, junction, 'junction');
  try {
    assert.equal(existsSync(sentinel), false);
    const child = spawnSync(process.execPath, ['--test', path.join(__dirname, 'proxy-matrix.test.js')], {
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')),
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        OABC_PROXY_MATRIX_SCRATCH_ROOT: junction,
      },
      timeout: 10_000,
    });
    assert.notEqual(child.status, 0, 'a junction that resolves into the home is refused');
    assert.match(`${child.stdout}${child.stderr}`, /scratch root resolves inside the real home/);
    assert.equal(existsSync(sentinel), false, 'the refused path created nothing in the home');
  } finally {
    rmSync(junction, { recursive: true, force: true });
  }
});

interface MatrixCase {
  number: number;
  name: string;
  mode: RemoteMode;
  /** Host line(s) for the raw request; usually one entry. */
  host: (port: number) => string[];
  extraHeaders?: (port: number) => Array<[string, string]>;
  method?: string;
  path?: string;
  body?: string;
  expect: {
    status: number;
    code: string;
    /** When false this case is a forged request and the body must not echo the profile. */
    projection?: boolean;
  };
}

const NATIVE_HOST = (port: number): string => `127.0.0.1:${port}`;

function singleHost(value: string | ((port: number) => string)): (port: number) => string[] {
  return (port) => [typeof value === 'function' ? value(port) : value];
}

const serveHeaders = (): Array<[string, string]> => [
  ['X-Forwarded-Host', PROXY_HOST],
  ['X-Forwarded-Proto', 'https'],
];

const MATRIX: MatrixCase[] = [
  // 1-12: a single forged proxy header while remote access is off.
  {
    number: 1, name: 'X-Forwarded-For loopback', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['X-Forwarded-For', '127.0.0.1']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 2, name: 'X-Forwarded-For public', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['X-Forwarded-For', '198.51.100.10']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 3, name: 'X-Forwarded-For empty', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['X-Forwarded-For', '']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 4, name: 'X-Forwarded-Host loopback', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: (port) => [['X-Forwarded-Host', NATIVE_HOST(port)]],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 5, name: 'X-Forwarded-Proto HTTP', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['X-Forwarded-Proto', 'http']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 6, name: 'Forwarded loopback', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Forwarded', 'for=127.0.0.1']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 7, name: 'Tailscale-User-Login', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Tailscale-User-Login', 'owner@example.ts.net']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 8, name: 'Tailscale-Funnel-Request', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Tailscale-Funnel-Request', '?1']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 9, name: 'CF-Connecting-IP', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['CF-Connecting-IP', '198.51.100.10']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 10, name: 'CF-Ray', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['CF-Ray', '8f00000000000000-SIN']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 11, name: 'CF-Access-Jwt-Assertion', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['CF-Access-Jwt-Assertion', 'header.payload.signature']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },
  {
    number: 12, name: 'mixed-case X-Forwarded-For name', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['X-FoRwArDeD-FoR', '198.51.100.10']],
    expect: { status: 403, code: 'PROXY_FORBIDDEN' },
  },

  // 13-17: Tailscale Serve with headers that try to look like loopback.
  {
    number: 13, name: 'Serve with X-Forwarded-For loopback', mode: 'tailscale-serve',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [...serveHeaders(), ['X-Forwarded-For', '127.0.0.1']],
    expect: { status: 200, code: '', projection: true },
  },
  {
    number: 14, name: 'Serve with multi-hop X-Forwarded-For ending loopback', mode: 'tailscale-serve',
    host: singleHost(NATIVE_HOST),
    extraHeaders: () => [...serveHeaders(), ['X-Forwarded-For', '198.51.100.10, 127.0.0.1']],
    expect: { status: 200, code: '', projection: true },
  },
  {
    number: 15, name: 'Serve with Tailscale-User-Login', mode: 'tailscale-serve',
    host: singleHost(NATIVE_HOST),
    extraHeaders: () => [...serveHeaders(), ['Tailscale-User-Login', 'owner@example.ts.net']],
    expect: { status: 200, code: '', projection: true },
  },
  {
    number: 16, name: 'Serve with Host ts.net', mode: 'tailscale-serve',
    host: singleHost(PROXY_HOST),
    extraHeaders: () => serveHeaders(),
    expect: { status: 200, code: '', projection: true },
  },
  {
    number: 17, name: 'Host ts.net without proxy headers', mode: 'tailscale-serve',
    host: singleHost(PROXY_HOST),
    expect: { status: 403, code: 'INVALID_HOST' },
  },

  // 18-28: direct-loopback Host parsing.
  {
    number: 18, name: 'Host unspecified IPv4', mode: 'off',
    host: (port) => [`0.0.0.0:${port}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 19, name: 'Host localhost with trailing dot', mode: 'off',
    host: (port) => [`localhost.:${port}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 20, name: 'Host loopback without port', mode: 'off',
    host: () => ['127.0.0.1'],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 21, name: 'Host loopback with the wrong port', mode: 'off',
    host: (port) => [`127.0.0.1:${port === 1 ? 2 : 1}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 22, name: 'Host IPv4 shorthand', mode: 'off',
    host: (port) => [`127.1:${port}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 23, name: 'Host IPv4 integer form', mode: 'off',
    host: (port) => [`2130706433:${port}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 24, name: 'Host IPv4-mapped IPv6', mode: 'off',
    host: (port) => [`[::ffff:127.0.0.1]:${port}`],
    expect: { status: 403, code: 'INVALID_HOST' },
  },
  {
    number: 25, name: 'Host empty', mode: 'off',
    host: () => [''],
    expect: { status: 400, code: 'INVALID_REQUEST' },
  },
  {
    number: 26, name: 'Host duplicated', mode: 'off',
    host: (port) => [`127.0.0.1:${port}`, `127.0.0.1:${port}`],
    expect: { status: 400, code: 'INVALID_REQUEST' },
  },
  {
    number: 27, name: 'Host comma separated', mode: 'off',
    host: (port) => [`127.0.0.1:${port},attacker.example`],
    expect: { status: 400, code: 'INVALID_REQUEST' },
  },
  {
    // HTTP/1.1 without Host is rejected by Node's parser before the app runs,
    // so the denial is the 400 itself (no JSON body to carry a code).
    number: 28, name: 'Host missing', mode: 'off',
    host: () => [],
    expect: { status: 400, code: '' },
  },

  // 29-36: Origin / Sec-Fetch-Site / session cookie.
  {
    number: 29, name: 'Origin localhost against Host IPv4', mode: 'off',
    host: singleHost(NATIVE_HOST),
    extraHeaders: (port) => [['Origin', `http://localhost:${port}`]],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 30, name: 'Origin null', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Origin', 'null']],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 31, name: 'Origin ts.net', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Origin', `https://${PROXY_HOST}`]],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 32, name: 'Origin duplicated', mode: 'off',
    host: singleHost(NATIVE_HOST),
    extraHeaders: (port) => [['Origin', `http://127.0.0.1:${port}`], ['Origin', `http://127.0.0.1:${port}`]],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 33, name: 'Origin malformed', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Origin', 'http://[']],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 34, name: 'Sec-Fetch-Site cross-site', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Sec-Fetch-Site', 'cross-site']],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 35, name: 'Sec-Fetch-Site same-site', mode: 'off',
    host: singleHost(NATIVE_HOST), extraHeaders: () => [['Sec-Fetch-Site', 'same-site']],
    expect: { status: 403, code: 'CROSS_ORIGIN_FORBIDDEN' },
  },
  {
    number: 36, name: 'no session cookie', mode: 'off', path: '/api/state',
    host: singleHost(NATIVE_HOST),
    expect: { status: 401, code: 'AUTH_REQUIRED' },
  },
];

interface RawResponse {
  status: number;
  headers: Record<string, string[]>;
  body: string;
}

/** Minimal HTTP/1.1 client so Host/Origin duplicates and omissions are exact. */
function rawHttp(
  port: number,
  method: string,
  pathname: string,
  headerLines: Array<[string, string]>,
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(20_000, () => fail(new Error(`raw HTTP timeout for ${method} ${pathname}`)));
    socket.on('error', fail);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('close', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      const split = text.indexOf('\r\n\r\n');
      if (split < 0) {
        reject(new Error(`incomplete HTTP response for ${method} ${pathname}`));
        return;
      }
      const head = text.slice(0, split).split('\r\n');
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head[0] ?? '')?.[1] ?? 0);
      const headers: Record<string, string[]> = {};
      for (const line of head.slice(1)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        (headers[name] ??= []).push(line.slice(colon + 1).trim());
      }
      let responseBody = text.slice(split + 4);
      const transferEncoding = (headers['transfer-encoding'] ?? []).join(',').toLowerCase();
      if (transferEncoding.includes('chunked')) {
        const parts: string[] = [];
        let offset = 0;
        while (offset < responseBody.length) {
          const lineEnd = responseBody.indexOf('\r\n', offset);
          if (lineEnd < 0) break;
          const size = Number.parseInt(responseBody.slice(offset, lineEnd), 16);
          if (!Number.isFinite(size) || size <= 0) break;
          parts.push(responseBody.slice(lineEnd + 2, lineEnd + 2 + size));
          offset = lineEnd + 2 + size + 2;
        }
        responseBody = parts.join('').replace(/\r\n0\r\n\r\n$/, '');
      }
      resolve({ status, headers, body: responseBody });
    });

    const lines = [`${method} ${pathname} HTTP/1.1`];
    for (const [name, value] of headerLines) lines.push(`${name}: ${value}`);
    if (body !== undefined) {
      if (!headerLines.some(([name]) => name.toLowerCase() === 'content-length')) {
        lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
      }
      if (!headerLines.some(([name]) => name.toLowerCase() === 'content-type')) {
        lines.push('Content-Type: application/json');
      }
    }
    lines.push('Connection: close');
    socket.write(`${lines.join('\r\n')}\r\n\r\n${body ?? ''}`);
  });
}

function stubRunner(): CliRunner {
  const serveConfig = (funnel: boolean): string => JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: { [`${PROXY_HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
    ...(funnel ? { AllowFunnel: { [`${PROXY_HOST}:443`]: true } } : {}),
  });
  return async (file, args) => {
    if (file === 'tailscale') {
      const key = args.join(' ');
      if (key === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (key === 'status --json') {
        return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${PROXY_HOST}.` } }), stderr: '' };
      }
      if (key === 'serve status --json') return { stdout: serveConfig(false), stderr: '' };
      if (key === 'funnel status --json') return { stdout: serveConfig(true), stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (file === 'cloudflared') {
      const error = Object.assign(new Error('cloudflared is not installed'), { code: 'ENOENT' });
      throw error;
    }
    return { stdout: '', stderr: '' };
  };
}

async function setRemoteMode(
  store: Store,
  mode: RemoteMode,
  sources: { optionsPath: string; sundayThresholdsPath: string; sundayLatestReadingPath: string },
): Promise<void> {
  const settings = await store.getSettings();
  await store.saveSettings({
    optionsPath: sources.optionsPath,
    sundayThresholdsPath: sources.sundayThresholdsPath,
    sundayLatestReadingPath: sources.sundayLatestReadingPath,
    remoteAccess: {
      ...settings.remoteAccess,
      mode,
      tailscaleFunnel: { url: `https://${PROXY_HOST}` },
      tailscaleServe: { url: `https://${PROXY_HOST}` },
      cloudflareTunnel: {
        configured: true,
        hostname: CLOUDFLARE_HOST,
        tunnelName: 'proxy-matrix',
        accessConfigured: true,
      },
    },
  });
}

/**
 * L1: the matrix must not open anything under the real home folder. All three
 * configured Sunday source paths live inside this case's synthetic DATA_DIR,
 * and runCase asserts the saved settings still point there.
 */
async function writeSyntheticSources(dataDir: string): Promise<{
  optionsPath: string;
  sundayThresholdsPath: string;
  sundayLatestReadingPath: string;
}> {
  const sunday = path.join(dataDir, 'sunday');
  const optionsPath = path.join(sunday, 'departments.json');
  const sundayThresholdsPath = path.join(sunday, 'thresholds.json');
  const sundayLatestReadingPath = path.join(sunday, 'readings', 'latest.json');
  await mkdir(path.join(sunday, 'readings'), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({ departments: {} }), 'utf8');
  await writeFile(sundayThresholdsPath, JSON.stringify({
    version: 2,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 15,
    antigravityPools: { flash: 'Gemini Models' },
    zeroPercentWithoutResetIsUnknown: true,
  }), 'utf8');
  await writeFile(sundayLatestReadingPath, JSON.stringify({
    schema: 'quota-check/1',
    runAtUtc: new Date().toISOString(),
    providers: [],
  }), 'utf8');
  return { optionsPath, sundayThresholdsPath, sundayLatestReadingPath };
}

async function runCase(entry: MatrixCase): Promise<void> {
  const dataDir = mkdtempSync(path.join(scratchRoot, 'data-'));
  const store = new Store(dataDir);
  let server: import('node:http').Server | undefined;
  try {
    await store.init();
    const sources = await writeSyntheticSources(dataDir);
    await setRemoteMode(store, entry.mode, sources);
    const saved = await store.getSettings();
    for (const [field, expected] of Object.entries(sources)) {
      assert.equal(
        path.resolve(saved[field as keyof typeof sources]),
        path.resolve(expected),
        `L1: the matrix ${field} must stay inside its own synthetic DATA_DIR`,
      );
      assert.ok(
        path.resolve(saved[field as keyof typeof sources]).startsWith(`${path.resolve(dataDir)}${path.sep}`),
        `L1: the matrix ${field} must not point under the real home folder`,
      );
    }
    const started = await startServerV2(store, {
      port: 0,
      publicDir: path.resolve('public'),
      cliRunner: stubRunner(),
    });
    server = started.server;
    const port = started.port;
    const baseUrl = `http://${started.host}:${started.port}`;

    // Synthetic owner password, then one saved synthetic profile with a unique marker.
    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(setup.status, 200, 'the synthetic owner password is accepted on loopback');
    const cookie = String(setup.headers.get('set-cookie') ?? '').split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);

    // M1: save a real profile. `POST /api/profiles` persists it (the /new route
    // only returns a draft), so `/api/state` carries the marker to the direct
    // owner and the proxied projection must not.
    const draft = defaultProfile(PROFILE_MARKER, {});
    const created = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ ...draft, expectedRevision: PROFILE_CREATE_REVISION }),
    });
    assert.equal(created.status, 200, 'the synthetic profile is saved');
    const createdBody = await created.json() as { profile?: { name?: string } };
    assert.equal(createdBody.profile?.name, PROFILE_MARKER, 'the direct owner sees the saved profile name');
    const directState = await fetch(`${baseUrl}/api/state`, { headers: { cookie } });
    assert.equal(directState.status, 200, 'the direct owner state is readable');
    const directStateBody = await directState.text();
    assert.equal(
      directStateBody.includes(PROFILE_MARKER),
      true,
      'M1: the direct /api/state must contain the saved synthetic profile marker',
    );

    const baseHeaders = entry.host(port).map((value): [string, string] => ['Host', value]);
    const extraHeaders: Array<[string, string]> = entry.extraHeaders?.(port) ?? [];
    const method = entry.method ?? 'GET';
    const route = entry.path ?? '/api/auth-state';
    const cookieHeader: Array<[string, string]> = entry.number === 36 ? [] : [['Cookie', cookie]];
    const response = await rawHttp(
      port,
      method,
      route,
      [...baseHeaders, ...extraHeaders, ...cookieHeader],
      entry.body,
    );

    const parsed = (() => {
      try {
        return JSON.parse(response.body) as Record<string, unknown>;
      } catch {
        return null;
      }
    })();
    assert.equal(
      response.status,
      entry.expect.status,
      `case ${entry.number} ${entry.name}: expected ${entry.expect.status}/${entry.expect.code}, got ${response.status} ${response.body.slice(0, 200)}`,
    );
    if (entry.expect.code) {
      assert.equal(
        parsed?.code,
        entry.expect.code,
        `case ${entry.number} ${entry.name}: body code (body ${JSON.stringify(response.body.slice(0, 300))})`,
      );
    }
    assert.equal(
      response.body.includes(PROFILE_MARKER),
      false,
      `case ${entry.number} ${entry.name}: must not echo the synthetic profile marker`,
    );

    // L3: case 27 uses a comma with no space so only the comma rule can reject
    // it; keep the comma-plus-space form covered as well.
    if (entry.number === 27) {
      const spaced = await rawHttp(port, method, route, [
        ...entry.host(port).map((value): [string, string] => ['Host', value.replace(',attacker.example', ', attacker.example')]),
        ...cookieHeader,
      ]);
      assert.equal(spaced.status, 400, 'case 27: comma plus space is still rejected');
      assert.equal(JSON.parse(spaced.body).code, 'INVALID_REQUEST', 'case 27: comma plus space code');
    }

    if (entry.expect.projection) {
      // An accepted proxy request is still remote: the public auth-state is the
      // minimal projection (no needsSetup/requirePasswordOnPc hints).
      const authState = await rawHttp(port, 'GET', '/api/auth-state', [
        ...baseHeaders,
        ...extraHeaders,
      ]);
      assert.equal(authState.status, 200, `case ${entry.number}: proxied auth-state`);
      assert.deepEqual(JSON.parse(authState.body), {
        authenticated: false,
        needsSetup: false,
        settingsError: false,
        isLoopbackDirect: false,
      }, `case ${entry.number}: remote auth-state projection`);

      // Owner-only state is projected for the authenticated proxied session.
      const state = await rawHttp(port, 'GET', '/api/state', [
        ...baseHeaders,
        ...extraHeaders,
        ['Cookie', cookie],
      ]);
      assert.equal(state.status, 200, `case ${entry.number}: proxied state`);
      const stateBody = JSON.parse(state.body) as Record<string, unknown>;
      assert.equal(stateBody.canManageRemoteAccess, false, `case ${entry.number}: proxied state hides remote-access management`);
      assert.equal(Object.prototype.hasOwnProperty.call(stateBody, 'dataDir'), false, `case ${entry.number}: proxied state hides the owner data dir`);
      assert.equal(state.body.includes(PROFILE_MARKER), false, `case ${entry.number}: proxied state projects the profile name`);

      // A PC-only action remains denied even with a valid proxied session.
      const pcOnly = await rawHttp(port, 'POST', '/api/pairing/create', [
        ...baseHeaders,
        ...extraHeaders,
        ['Cookie', cookie],
      ], '{}');
      assert.equal(pcOnly.status, 403, `case ${entry.number}: PC-only route from a proxy`);
      assert.equal(JSON.parse(pcOnly.body).code, 'PC_ONLY_ACTION', `case ${entry.number}: PC-only code`);
    }
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
}

for (const entry of MATRIX) {
  test(`E-PROXY ${entry.number}/36: ${entry.name}`, { timeout: 60_000 }, async () => {
    await runCase(entry);
  });
}

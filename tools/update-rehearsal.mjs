#!/usr/bin/env node
// Rehearses the in-app update on this Windows PC with a throwaway app, before a release.
//
//   npm run build                              once, before the rehearsal
//   node tools/update-rehearsal.mjs            build, run every check, clean up
//   node tools/update-rehearsal.mjs --keep     leave the work folder for a closer look
//
// It builds two versions (0.0.1 and 0.0.2) of a separate app, "OABC Update Rehearsal",
// signs them with a key made for this run and thrown away after it, and serves them from
// 127.0.0.1. The installed OABC, its data, its port and the real signing key are not used:
// the cargo feature `rehearsal` gives the app its own data folder and port, and its product
// name, identifier and executable name are its own too.
//
// Checks: 1. a changed installer is refused and the app keeps running
//         2. a good installer is installed and the app comes back by itself
//         3. the data folder is still there afterwards
//         4. the installed OABC was not changed

import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NAME = 'OABC Update Rehearsal';
export const EXE = 'oabc-update-rehearsal';
export const APP_PORT = 34170;
export const FEED_PORT = 34171;
const nap = (ms) => new Promise((done) => { setTimeout(done, ms); });

export function overlay(version, pubkey) {
  return {
    productName: NAME,
    mainBinaryName: EXE,
    version,
    identifier: 'com.orca.oabc.rehearsal',
    // The release hooks pin the real executable; this build must not add itself to that file.
    build: { beforeBuildCommand: null, beforeBundleCommand: null },
    plugins: {
      updater: {
        pubkey,
        endpoints: [`http://127.0.0.1:${FEED_PORT}/latest.json`],
        dangerousInsecureTransportProtocol: true,
      },
    },
  };
}

export function manifest(version, signature) {
  return {
    version,
    notes: 'rehearsal',
    pub_date: new Date().toISOString(),
    platforms: { 'windows-x86_64': { signature, url: `http://127.0.0.1:${FEED_PORT}/setup.exe` } },
  };
}

/** One changed byte in the middle: the size stays the same, the signature no longer fits. */
export function tampered(bytes) {
  const copy = Buffer.from(bytes);
  copy[copy.length >> 1] ^= 1;
  return copy;
}

export function feed() {
  const state = { latest: null, setup: null, served: 0 };
  const server = http.createServer((request, response) => {
    if (request.url === '/latest.json' && state.latest) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(state.latest));
    } else if (request.url === '/setup.exe' && state.setup) {
      response.on('finish', () => { state.served += 1; });
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': state.setup.length });
      response.end(state.setup);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  const open = new Promise((done, fail) => { server.once('error', fail); server.listen(FEED_PORT, '127.0.0.1', done); });
  return { state, open, close: () => server.close() };
}

async function healthy() {
  try {
    const response = await fetch(`http://127.0.0.1:${APP_PORT}/api/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function until(what, seconds, test) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await test()) return;
    await nap(1000);
  }
  throw new Error(`Timed out after ${seconds}s: ${what}`);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This rehearsal only runs on Windows.');
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.isAbsolute(local)) throw new Error('LOCALAPPDATA is not set.');
  const keep = process.argv.includes('--keep');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oabc-update-rehearsal-'));
  const target = path.join(work, 'target');
  const installed = path.join(local, NAME);
  const exe = path.join(installed, `${EXE}.exe`);
  const data = path.join(local, `${NAME} Data`);
  const note = path.join(data, 'rehearsal-note.txt');
  const real = path.join(local, 'Orca Agentic Bot Console', 'orca-console.exe');
  const digest = (file) => (fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'not installed');
  for (const folder of [installed, data]) {
    if (fs.existsSync(folder)) throw new Error(`"${path.basename(folder)}" is left from an earlier rehearsal. Uninstall ${NAME} and remove that folder first.`);
  }
  if (await healthy()) throw new Error(`Port ${APP_PORT} is already in use.`);
  // Without a build, src-tauri/build.rs packs a stub that only prints an error.
  if (!fs.existsSync(path.join(root, 'dist', 'server-v2.js'))) throw new Error('Run npm run build first.');

  const results = [];
  const pass = (text) => { results.push(text); console.log(`PASS  ${text}`); };
  const cargo = (args, env = {}) => new Promise((done, fail) => {
    const child = spawn('cargo', ['tauri', ...args], { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
    child.once('error', fail);
    child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`cargo tauri ${args[0]} ended with ${code}`))));
  });
  // Only processes started from this app's own executable name.
  const stop = () => run('taskkill', ['/F', '/T', '/IM', `${EXE}.exe`]).catch(() => {});
  const versionOf = async () => {
    if (!fs.existsSync(exe)) return '';
    const { stdout } = await run('powershell', ['-NoProfile', '-Command', '(Get-Item -LiteralPath $env:OABC_REHEARSAL_EXE).VersionInfo.ProductVersion'], { env: { ...process.env, OABC_REHEARSAL_EXE: exe } });
    return stdout.trim();
  };
  const launch = () => { const child = spawn(exe, ['--minimized'], { detached: true, stdio: 'ignore' }); child.unref(); };
  const server = feed();
  const before = digest(real);

  try {
    await server.open;
    const keyFile = path.join(work, 'throwaway.key');
    const password = randomBytes(18).toString('hex');
    await cargo(['signer', 'generate', '--ci', '-w', keyFile, '-p', password]);
    const pubkey = fs.readFileSync(`${keyFile}.pub`, 'utf8').trim();
    const env = { CARGO_TARGET_DIR: target, TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyFile, 'utf8').trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
    const setups = {};
    for (const version of ['0.0.1', '0.0.2']) {
      const config = path.join(work, `tauri.rehearsal.${version}.json`);
      fs.writeFileSync(config, JSON.stringify(overlay(version, pubkey)));
      await cargo(['build', '--no-binary-patching', '--features', 'rehearsal', '--config', config], env);
      setups[version] = path.join(target, 'release', 'bundle', 'nsis', `${NAME}_${version}_x64-setup.exe`);
    }
    const good = fs.readFileSync(setups['0.0.2']);
    const latest = manifest('0.0.2', fs.readFileSync(`${setups['0.0.2']}.sig`, 'utf8').trim());

    await run(setups['0.0.1'], ['/S']);
    if (!(await versionOf()).startsWith('0.0.1')) throw new Error('Version 0.0.1 did not install.');

    Object.assign(server.state, { latest, setup: tampered(good) });
    launch();
    await until('the first version to start', 180, healthy);
    fs.writeFileSync(note, 'kept');
    await until('the changed installer to be downloaded', 120, async () => server.state.served > 0);
    await nap(20000);
    if (!(await versionOf()).startsWith('0.0.1')) throw new Error('A changed installer was installed.');
    if (!(await healthy())) throw new Error('The app stopped after refusing a changed installer.');
    pass('a changed installer is refused and the app keeps running');

    await stop();
    await until('the first version to close', 30, async () => !(await healthy()));
    server.state.setup = good;
    launch();
    await until('the update to 0.0.2', 300, async () => (await versionOf()).startsWith('0.0.2'));
    await until('the updated app to open by itself', 180, healthy);
    pass('a good installer is installed and the app comes back by itself');

    if (fs.readFileSync(note, 'utf8') !== 'kept' || !fs.existsSync(path.join(data, 'profiles'))) throw new Error('The data folder changed during the update.');
    pass('the data folder is still there afterwards');

    if (digest(real) !== before) throw new Error('The installed OABC changed.');
    pass('the installed OABC was not changed');
    console.log(`\nAll ${results.length} checks passed.`);
  } finally {
    await stop();
    server.close();
    const uninstall = path.join(installed, 'uninstall.exe');
    if (fs.existsSync(uninstall)) await run(uninstall, ['/S']).catch((error) => console.error(`Uninstall ${NAME} by hand: ${error.message}`));
    for (let i = 0; i < 20 && fs.existsSync(exe); i += 1) await nap(1000);
    if (path.basename(data) === `${NAME} Data`) fs.rmSync(data, { recursive: true, force: true });
    if (keep) console.log(`Work folder kept: ${path.basename(work)} in the temp folder`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`FAIL  ${error.message}`); process.exitCode = 1; });
}

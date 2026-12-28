#!/usr/bin/env node
// Checks a finished Windows installer before anyone installs or publishes it.
//
//   node tools/check-installer.mjs <setup.exe>                      size, SHA-256 and signature
//   node tools/check-installer.mjs <setup.exe> --app <app.exe>      also look for the builder's home folder
//   node tools/check-installer.mjs <setup.exe> --signed 2.1.0       fail unless it is signed for that version
//
// It only reads. The signing key and its password are never needed: a signature is checked
// with the public key that is already in src-tauri/tauri.conf.json.

import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const PREFIX = 'trusted comment: ';

const lines = (text) => Buffer.from(text.trim(), 'base64').toString('utf8').split(/\r?\n/);

/** Tauri's `.sig` is a base64 minisign signature. Returns why it fails, or its trusted comment. */
export function checkSignature(bytes, signature, pubkey) {
  const key = Buffer.from(lines(pubkey)[1] ?? '', 'base64');
  const [, body, trusted, seal] = lines(signature);
  const signed = Buffer.from(body ?? '', 'base64');
  const global = Buffer.from(seal ?? '', 'base64');
  if (key.length !== 42) return { ok: false, reason: 'the public key cannot be read' };
  if (signed.length !== 74 || global.length !== 64 || !trusted?.startsWith(PREFIX)) return { ok: false, reason: 'the signature cannot be read' };
  if (signed.subarray(0, 2).toString() !== 'ED') return { ok: false, reason: 'the signature type is not supported' };
  if (!signed.subarray(2, 10).equals(key.subarray(2, 10))) return { ok: false, reason: 'signed with another key' };
  const publicKey = createPublicKey({ key: Buffer.concat([SPKI, key.subarray(10)]), format: 'der', type: 'spki' });
  const comment = trusted.slice(PREFIX.length);
  const digest = createHash('blake2b512').update(bytes).digest();
  if (!verify(null, digest, publicKey, signed.subarray(10))) return { ok: false, reason: 'the file is not the one that was signed' };
  if (!verify(null, Buffer.concat([signed.subarray(10), Buffer.from(comment)]), publicKey, global)) return { ok: false, reason: 'the signed note was changed' };
  return { ok: true, version: /(?:^|\t)version:([^\t]+)/.exec(comment)?.[1] ?? null };
}

/** True when a folder path is inside the bytes, in either slash style, as UTF-8 or UTF-16. */
export function holdsPath(bytes, folder) {
  const wanted = [folder, folder.replaceAll('\\', '/'), folder.replaceAll('\\', '\\\\')];
  return wanted.some((text) => bytes.includes(Buffer.from(text, 'utf8')) || bytes.includes(Buffer.from(text, 'utf16le')));
}

function main() {
  const args = process.argv.slice(2);
  const option = (name) => {
    const at = args.indexOf(name);
    if (at < 0) return null;
    const [, value] = args.splice(at, 2);
    if (!value) throw new Error(`${name} needs a value.`);
    return value;
  };
  const app = option('--app');
  const wanted = option('--signed');
  if (args.length !== 1) throw new Error('Give the path of one installer.');
  const [file] = args;
  const bytes = fs.readFileSync(file);
  const { version, plugins } = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  let failed = false;
  const say = (ok, text) => { failed ||= !ok; console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`); };

  console.log(`FILE  ${path.basename(file)}`);
  console.log(`SIZE  ${bytes.length} bytes`);
  console.log(`SHA   ${createHash('sha256').update(bytes).digest('hex')}`);
  say(bytes.subarray(0, 2).toString() === 'MZ' && path.basename(file).includes(`_${version}_`), `a Windows program named for version ${version}`);
  if (app) say(!holdsPath(fs.readFileSync(app), os.homedir()), "the app does not hold the builder's home folder");
  if (fs.existsSync(`${file}.sig`)) {
    const result = checkSignature(bytes, fs.readFileSync(`${file}.sig`, 'utf8'), plugins.updater.pubkey);
    const right = result.ok && (!wanted || result.version === wanted);
    say(right, result.ok ? `signed with the owner's key, for version ${result.version ?? 'not stated'}` : `signature: ${result.reason}`);
  } else if (wanted) {
    say(false, 'no .sig file beside the installer');
  } else {
    console.log('NOTE  not signed yet');
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

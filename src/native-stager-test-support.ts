import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { NativeStagerConfig } from './store';
import { createSuiteTempDir } from './test-temp-dirs';

/**
 * Test-only stand-in for the Tauri `--stage-pre-v2-backup` entry point. It
 * implements the manifest contract (dated/profiles directories plus exclusive
 * temp publication) so legacy-migration tests can exercise the same Node
 * hand-off without a packaged desktop executable.
 */
const NATIVE_STAGER_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { input += chunk; });",
  "process.stdin.on('end', () => {",
  "  try {",
  "    const manifest = JSON.parse(input);",
  "    const dated = path.join(manifest.dataDir, 'backups', manifest.datedDir);",
  "    const profiles = path.join(dated, 'profiles');",
  "    fs.mkdirSync(profiles, { recursive: true });",
  "    for (const entry of manifest.entries) {",
  "      const directory = entry.directory === 'profiles' ? profiles : dated;",
  "      const temp = path.join(directory, entry.tempName);",
  "      fs.writeFileSync(temp, Buffer.from(entry.contentsHex, 'hex'), { flag: 'wx' });",
  "      fs.renameSync(temp, path.join(directory, entry.fileName));",
  "    }",
  "    process.stdout.write(JSON.stringify({ ok: true }));",
  "  } catch {",
  "    process.stdout.write(JSON.stringify({ ok: false, error: 'STAGING_IO' }));",
  "    process.exitCode = 1;",
  "  }",
  "});",
].join('\n');

export async function createNativeStagerConfig(): Promise<NativeStagerConfig> {
  const dir = await createSuiteTempDir('orca-native-stager-');
  const script = path.join(dir, 'native-stager.cjs');
  await fsp.writeFile(script, NATIVE_STAGER_SCRIPT, 'utf8');
  return { command: process.execPath, args: [script] };
}

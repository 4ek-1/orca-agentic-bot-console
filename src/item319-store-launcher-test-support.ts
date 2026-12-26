import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { TestContext } from 'node:test';
import { Store, defaultProfile } from './store';
import type { Profile } from './types';
import { saveProfileForFixture } from './store-test-support';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

/**
 * Item 319 W2 Store-to-launcher acceptance support (test build only).
 *
 * The manifest below pins the 33 allowlisted `.py` blobs of Orca-System
 * revision d046e6571acef31538ca0e8efc76cf1976961663 as read with
 * `git cat-file blob` (never normalized). Fixtures live under a fresh
 * createSuiteTempDir root; evidence is sanitized and written outside the
 * checkout only when ORCA_W2_EVIDENCE_DIR is set.
 */

export const ITEM319_W2_REVISION = 'd046e6571acef31538ca0e8efc76cf1976961663';

export interface Item319W2ManifestEntry {
  path: string;
  sha256: string;
}

export const ITEM319_W2_MANIFEST: ReadonlyArray<Item319W2ManifestEntry> = [
  { path: 'tools/common/system_root.py', sha256: 'd33a6c644b0fea47791f041461d664816d2a01ffba4745e57338d113fd057437' },
  { path: 'tools/model-profile/check-dispatch.py', sha256: 'cf4b91ee8d28a16691447edc5c8c3e1f5972e0464a07d0ce55994cf74afedf42' },
  { path: 'tools/model-profile/launch-worker.py', sha256: '675320a178bdf5ddff0dd0a5a14d4803ce9210e679d44fbad4fcd97366d4944a' },
  { path: 'tools/model-profile/manage-soul.py', sha256: '4b18fe625605335951efb9f87fd32b58174e335c4a355ad55dbcf83d81e5429e' },
  { path: 'tools/model-profile/model_profile/__init__.py', sha256: '3c2f84c570072d459f2499d11e25e7a292c3213ac822e6aad09348a5a6f67919' },
  { path: 'tools/model-profile/model_profile/arguments.py', sha256: '2fbce30abe7842e75d6a04d95899f0a758bb12e719b450597534fedd26b12739' },
  { path: 'tools/model-profile/model_profile/audit.py', sha256: '56bd43af166d4732d793f017b49354ea75eff61932fb895f028f3db8a0868ee1' },
  { path: 'tools/model-profile/model_profile/capacity.py', sha256: 'f444af1bca35f68e867b9072bfea9cd851d607e20639a8a7142f33aa586bf05f' },
  { path: 'tools/model-profile/model_profile/choice.py', sha256: '603a96444b0dec35272d907ba26e0a7b928c73934a8b869b2ad95030a39ca380' },
  { path: 'tools/model-profile/model_profile/command.py', sha256: '7fa18b4cb238805ad0a8f8302691f8a59713c4593fe2fb19422b44ad5a2e1e4b' },
  { path: 'tools/model-profile/model_profile/envelope.py', sha256: '24814998a2055aa11cfebbef91dfc36dd41db23efe5da01120e4d3ff04cce96a' },
  { path: 'tools/model-profile/model_profile/escalation.py', sha256: 'e28c5a33cc0dad79f8d1a767769b13940651ffee4c66289068259ff611185889' },
  { path: 'tools/model-profile/model_profile/fallback.py', sha256: '514c5b8f707203b495caf17c69263d36afc39a3df267e93813ba401198177143' },
  { path: 'tools/model-profile/model_profile/gates.py', sha256: '671c3f988bcd27af89c778a808b191a4eaa4f94c22a8d9104cdde65691ef0d04' },
  { path: 'tools/model-profile/model_profile/launcher_cli.py', sha256: '0c85d0e58e0f0e0518e17ba8ab98013951ccce660f1a793730b631a16eb6bdea' },
  { path: 'tools/model-profile/model_profile/models.py', sha256: '4855a432fc214cb4c564bcbc0e3a6d4fbf0083e256625586a00511ce74687ee0' },
  { path: 'tools/model-profile/model_profile/orca.py', sha256: '7496f65b9a3428040ec63f9a13ad3c5ec13c59738faa5af0f24030a0a48d737f' },
  { path: 'tools/model-profile/model_profile/policy_audit.py', sha256: '3a6f25342cf2070b377799ee0145fd11df040f2ee479f377d8d885e19e005d80' },
  { path: 'tools/model-profile/model_profile/profile.py', sha256: '98762479f98f030379ec63b7b18eadd0595fb346607c80d7bb930feb18ed8984' },
  { path: 'tools/model-profile/model_profile/quota.py', sha256: 'e4380de7d3165c30c1377f8769099826d958f730b72ed30c540c5d77d32a8091' },
  { path: 'tools/model-profile/model_profile/ranking.py', sha256: '6b33ea3ccbfb2c0c295ebc5277843595b8ab42334fd40fc1ae982882988ffd6a' },
  { path: 'tools/model-profile/model_profile/redaction.py', sha256: 'b1ecc96c7af772fa5e7929b18ec0f46c3b3b2725e410bd6973ecb6c70a17334c' },
  { path: 'tools/model-profile/model_profile/resolver_cli.py', sha256: '20b6ab5dd95fbf7e7e34bfb271f6e59bd30568ec65815577336e9cf1344fbeaa' },
  { path: 'tools/model-profile/model_profile/result.py', sha256: 'ffe75eb0f94039759cca8749f3fa11abef499e4538abe580704cfebc30bec12a' },
  { path: 'tools/model-profile/model_profile/runtime.py', sha256: '0cb99c9e658e31766d70de7c5a17365c9e33920060065a4c5d2192f2374ea95e' },
  { path: 'tools/model-profile/model_profile/selection.py', sha256: '82dc4b08358c16fabc8b67254d120d975dc14b4d6873ab8dbb884c35d1d0ff66' },
  { path: 'tools/model-profile/model_profile/settings.py', sha256: 'd6c14959542b0d16842a61099c8f1c00bb683976f4f46e1938ebc250502c644f' },
  { path: 'tools/model-profile/model_profile/snapshot.py', sha256: '1820711c1fe2a234ece88b913c5055bbf1ef62fa149c796ad68e933d0150510f' },
  { path: 'tools/model-profile/model_profile/worktrees.py', sha256: 'ab3f4a5a1f1870716c8858a0737785f400137dbda4f97e1527d1755de02fd518' },
  { path: 'tools/model-profile/output_sanitizer.py', sha256: 'fc41ea3e67cf8880da33b5df3c51a71b92ac7e0f639d6e1537271553a24049bd' },
  { path: 'tools/model-profile/resolve-model.py', sha256: '84806b0def1577c160c5d56498040a59dae79ae6f570a8a73d0aca67b2718dc6' },
  { path: 'tools/model-profile/restore-model-profile.py', sha256: '6c871b61e3a27d250c202e789ff0c2e0e17eeff8dae495dbc240c328b9c896ed' },
  { path: 'tools/model-profile/verify-real-dispatch.py', sha256: '5f140e15edb669e1a05b00a7f9c8b5a2b9474a380b6e952215674a3b04679f2e' },
];

export const ITEM319_W2_CHOICE_A = {
  provider: 'codex', agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium',
} as const;
export const ITEM319_W2_CHOICE_B = {
  provider: 'claude', agent: 'claude', model: 'claude-sonnet-5-5', effort: 'high',
} as const;

export const ITEM319_W2_BOT_NAMES = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
] as const;

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DRIVER_PATH = path.join(PROJECT_ROOT, 'src', 'fixtures', 'item319-launcher-driver.py');
const MAX_CHILD_OUTPUT = 1024 * 1024;
const MATRIX_DEADLINE_MS = 10 * 60 * 1000;

let matrixDeadlineAt: number | null = null;
let recordedPythonVersion: string | null = null;
const activeItem319W2Children = new Set<() => void>();

/** One matrix-wide deadline; the first matrix case starts the ten-minute budget. */
export function item319W2EnsureMatrixDeadline(): number {
  if (matrixDeadlineAt === null) matrixDeadlineAt = Date.now() + MATRIX_DEADLINE_MS;
  return matrixDeadlineAt;
}

export function item319W2RemainingMatrixMs(): number {
  return item319W2EnsureMatrixDeadline() - Date.now();
}

export function item319W2RecordedPythonVersion(): string | null {
  return recordedPythonVersion;
}

/** Cancel every running child process tree owned by the current matrix. */
export function cancelActiveItem319W2ProcessTree(): void {
  for (const cancel of Array.from(activeItem319W2Children)) {
    try { cancel(); } catch { /* keep cancelling the remaining trees */ }
  }
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeCrlf(data: Buffer): Buffer {
  const out: number[] = [];
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] === 13 && data[index + 1] === 10) {
      out.push(10);
      index += 1;
    } else {
      out.push(data[index]);
    }
  }
  return Buffer.from(out);
}

function normalizePathForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideItem319W2(child: string, parent: string): boolean {
  const normalizedChild = normalizePathForCompare(child);
  const normalizedParent = normalizePathForCompare(parent);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith(path.sep) ? normalizedParent : normalizedParent + path.sep;
  return normalizedChild.startsWith(prefix);
}

function minimalWindowsEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR']) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  return env;
}

function lstatNoReparse(target: string): fs.Stats {
  const stat = fs.lstatSync(target);
  const maybeLink = stat as fs.Stats & { isJunction?: () => boolean };
  if (stat.isSymbolicLink() || maybeLink.isJunction?.()) {
    throw new Error(`ITEM319_W2_SOURCE_LINK: refusing symlink/reparse source path ${path.basename(target)}`);
  }
  return stat;
}

function ensureNoReparseUnder(root: string, relative: string): void {
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  let current = path.resolve(root);
  lstatNoReparse(current);
  for (const part of parts) {
    current = path.join(current, part);
    const stat = lstatNoReparse(current);
    if (part !== parts[parts.length - 1]) {
      if (!stat.isDirectory()) throw new Error(`ITEM319_W2_SOURCE_LINK: source segment is not a directory (${part})`);
    } else if (!stat.isFile()) {
      throw new Error(`ITEM319_W2_SOURCE_LINK: source entry is not a regular file (${part})`);
    }
  }
  if (normalizePathForCompare(fs.realpathSync(path.join(root, relative))) !== normalizePathForCompare(path.join(root, relative))) {
    throw new Error('ITEM319_W2_SOURCE_LINK: source path realpath differs from its resolved path');
  }
}

export interface Item319W2Tooling {
  python: string;
  pythonVersion: string;
  modelProfileDir: string;
  sourceRoot: string;
  driverPath: string;
}

export type Item319W2ToolingResult =
  | ({ ok: true } & Item319W2Tooling)
  | { ok: false; skipReason: string };

/** Resolve Python and the model-profile source; required mode turns missing tooling into FAIL. */
export function resolveItem319W2Tooling(): Item319W2ToolingResult {
  const required = process.env.ORCA_W2_REQUIRE_LAUNCHER === '1';
  const skipReasons: string[] = [];
  const requiredErrors: string[] = [];

  let python: string | null = null;
  let pythonVersion: string | null = null;
  const rawPython = (process.env.PYTHON || '').trim();
  if (!rawPython) {
    skipReasons.push('MISSING_PYTHON: PYTHON is not set');
    requiredErrors.push('MISSING_PYTHON: PYTHON is not set');
  } else if (!path.isAbsolute(rawPython) || !fs.existsSync(rawPython) || !fs.statSync(rawPython).isFile()) {
    skipReasons.push('MISSING_PYTHON: PYTHON executable does not exist');
    requiredErrors.push('MISSING_PYTHON: PYTHON executable does not exist');
  } else {
    const probe = spawnSync(rawPython, ['-I', '-B', '-X', 'utf8', '-c', 'import sys; print(sys.version_info[:3])'], {
      cwd: path.dirname(rawPython),
      env: minimalWindowsEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    if (probe.error) {
      const code = (probe.error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        skipReasons.push('MISSING_PYTHON: PYTHON executable could not be spawned');
        requiredErrors.push('MISSING_PYTHON: PYTHON executable could not be spawned');
      } else if (code === 'ETIMEDOUT') {
        throw new Error('Item 319 W2: Python probe timed out after 5 seconds');
      } else {
        throw new Error(`Item 319 W2: Python probe failed (${code || probe.error.name})`);
      }
    } else if (probe.status !== 0 || !/^\(\d+,\s*\d+,\s*\d+\)/.test((probe.stdout || '').trim())) {
      throw new Error('Item 319 W2: Python probe did not print sys.version_info');
    } else {
      python = rawPython;
      pythonVersion = (probe.stdout || '').trim();
      recordedPythonVersion = pythonVersion;
    }
  }

  let modelProfileDir: string | null = null;
  let sourceRoot: string | null = null;
  const rawDir = (process.env.ORCA_MODEL_PROFILE_DIR || '').trim();
  if (!rawDir) {
    skipReasons.push('MISSING_LAUNCHER: ORCA_MODEL_PROFILE_DIR is not set');
    requiredErrors.push('MISSING_LAUNCHER: ORCA_MODEL_PROFILE_DIR is not set');
  } else {
    const dir = path.resolve(rawDir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory() || !fs.existsSync(path.join(dir, 'launch-worker.py'))) {
      skipReasons.push('MISSING_LAUNCHER: launcher source directory or launch-worker.py is missing');
      requiredErrors.push('MISSING_LAUNCHER: launcher source directory or launch-worker.py is missing');
    } else {
      const root = path.resolve(dir, '..', '..');
      const expectedDir = path.resolve(root, 'tools', 'model-profile');
      if (normalizePathForCompare(expectedDir) !== normalizePathForCompare(dir)) {
        throw new Error('Item 319 W2: ORCA_MODEL_PROFILE_DIR is not in the expected tools/model-profile layout');
      }
      const gitHead = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000,
      });
      if (!gitHead.error && gitHead.status === 0) {
        const head = (gitHead.stdout || '').trim().toLowerCase();
        if (head !== ITEM319_W2_REVISION) {
          throw new Error('Item 319 W2: launcher source revision does not match the pinned revision');
        }
      }
      modelProfileDir = dir;
      sourceRoot = root;
    }
  }

  if (!fs.existsSync(DRIVER_PATH) || !fs.statSync(DRIVER_PATH).isFile()) {
    throw new Error('Item 319 W2: launcher driver fixture is missing');
  }
  if (required && requiredErrors.length > 0) {
    throw new Error(requiredErrors[0]);
  }
  if (skipReasons.length > 0 || !python || !pythonVersion || !modelProfileDir || !sourceRoot) {
    return { ok: false, skipReason: skipReasons.join('; ') };
  }
  return { ok: true, python, pythonVersion, modelProfileDir, sourceRoot, driverPath: DRIVER_PATH };
}

export interface StagedItem319W2Source {
  mode: 'source' | 'git-blobs';
  files: ReadonlyArray<Item319W2ManifestEntry>;
}

/** Copy only the 33 manifest files into R/tools with raw bytes and verify hashes. */
export function stageItem319W2Sources(tooling: Item319W2Tooling, R: string): StagedItem319W2Source {
  lstatNoReparse(tooling.sourceRoot);
  for (const entry of ITEM319_W2_MANIFEST) {
    ensureNoReparseUnder(tooling.sourceRoot, entry.path);
  }
  const sourceBuffers = new Map<string, Buffer>();
  const mismatches: Item319W2ManifestEntry[] = [];
  for (const entry of ITEM319_W2_MANIFEST) {
    const sourceFile = path.join(tooling.sourceRoot, ...entry.path.split('/'));
    if (!fs.existsSync(sourceFile)) {
      throw new Error(`MISSING_LAUNCHER: staged copy is missing ${entry.path}`);
    }
    const bytes = fs.readFileSync(sourceFile);
    if (sha256(bytes) === entry.sha256) {
      sourceBuffers.set(entry.path, bytes);
    } else if (sha256(normalizeCrlf(bytes)) === entry.sha256) {
      mismatches.push(entry);
    } else {
      throw new Error(`Item 319 W2 hash mismatch for ${entry.path}`);
    }
  }
  let mode: 'source' | 'git-blobs' = 'source';
  if (mismatches.length > 0) {
    mode = 'git-blobs';
    const lsTree = spawnSync('git', [
      '-C', tooling.sourceRoot, 'ls-tree', '-r', ITEM319_W2_REVISION,
      '--', 'tools/model-profile', 'tools/common/system_root.py',
    ], { cwd: tooling.sourceRoot, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    if (lsTree.error || lsTree.status !== 0) {
      throw new Error('Item 319 W2 hash mismatch and raw Git blobs are unavailable');
    }
    const oids = new Map<string, string>();
    for (const line of (lsTree.stdout || '').split(/\r?\n/)) {
      const match = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
      if (match) oids.set(match[2], match[1]);
    }
    for (const entry of ITEM319_W2_MANIFEST) {
      const oid = oids.get(entry.path);
      if (!oid) throw new Error(`MISSING_LAUNCHER: raw blob is missing for ${entry.path}`);
      const blob = spawnSync('git', ['-C', tooling.sourceRoot, 'cat-file', 'blob', oid], {
        cwd: tooling.sourceRoot, windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024,
      });
      if (blob.error || blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) {
        throw new Error(`MISSING_LAUNCHER: cannot read raw blob for ${entry.path}`);
      }
      if (sha256(blob.stdout) !== entry.sha256) {
        throw new Error(`Item 319 W2 hash mismatch for raw blob ${entry.path}`);
      }
      sourceBuffers.set(entry.path, blob.stdout);
    }
  }
  for (const entry of ITEM319_W2_MANIFEST) {
    const bytes = sourceBuffers.get(entry.path);
    if (!bytes || sha256(bytes) !== entry.sha256) {
      throw new Error(`Item 319 W2 hash mismatch for ${entry.path}`);
    }
    const destination = path.join(R, ...entry.path.split('/'));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination)) {
      lstatNoReparse(destination);
    }
    fs.writeFileSync(destination, bytes);
    const staged = fs.readFileSync(destination);
    if (sha256(staged) !== entry.sha256) {
      throw new Error(`Item 319 W2 staged copy hash mismatch for ${entry.path}`);
    }
  }
  return { mode, files: ITEM319_W2_MANIFEST };
}

export interface Item319W2Root {
  R: string;
  storeDir: string;
  botsDir: string;
  homeDir: string;
  emptyBinDir: string;
  auditDir: string;
  builderAuditDir: string;
  capturesDir: string;
  evidenceDir: string;
  toolsDir: string;
  latestPath: string;
  optionsPath: string;
  boundThresholdsPath: string;
  overrideThresholdsPath: string;
  fallbackThresholdsPath: string;
  p05ThresholdsPath: string;
  activeProfilePath: string;
  systemRootConfigPath: string;
}

/** Create a fresh suite temp root and register teardown immediately. */
export async function createItem319W2Root(t: TestContext, prefix = 'orca-console-319-w2-'): Promise<Item319W2Root> {
  const R = await createSuiteTempDir(prefix);
  t.after(async () => {
    await cleanupSuiteTempDir(R);
  });
  const root: Item319W2Root = {
    R,
    storeDir: path.join(R, 'store'),
    botsDir: path.join(R, 'bots'),
    homeDir: path.join(R, 'home'),
    emptyBinDir: path.join(R, 'empty-bin'),
    auditDir: path.join(R, 'audit'),
    builderAuditDir: path.join(R, 'builder-audit'),
    capturesDir: path.join(R, 'captures'),
    evidenceDir: path.join(R, 'evidence'),
    toolsDir: path.join(R, 'tools'),
    latestPath: path.join(R, 'latest.json'),
    optionsPath: path.join(R, 'options.json'),
    boundThresholdsPath: path.join(R, 't-bound.json'),
    overrideThresholdsPath: path.join(R, 't-override.json'),
    fallbackThresholdsPath: path.join(R, 'fallback-thresholds.json'),
    p05ThresholdsPath: path.join(R, 't-p05.json'),
    activeProfilePath: path.join(R, 'store', 'active-profile.json'),
    systemRootConfigPath: path.join(R, 'system-root.json'),
  };
  for (const dir of [
    root.storeDir, root.botsDir, root.homeDir, root.emptyBinDir, root.auditDir,
    root.builderAuditDir, root.capturesDir, root.evidenceDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return root;
}

export interface Item319W2QuotaOptions {
  status?: string;
  windows?: Record<string, number>;
}

export interface Item319W2FixtureOptions {
  reserveProvider?: 'codex' | 'claude';
  boundStop?: [number, number, number, number];
  boundReserve?: [number, number];
  codexQuota?: Item319W2QuotaOptions;
  claudeQuota?: Item319W2QuotaOptions;
  latestRunAtUtc?: string;
  useP05Thresholds?: boolean;
  profileName?: string;
}

export interface Item319W2Fixture extends Item319W2Root {
  store: Store;
  profile: Profile;
  saved: Profile;
  id: string;
  projection: any;
  profileHash: string;
  thresholdHashes: {
    bound: string;
    override: string;
    fallback: string;
    p05: string;
    boundBytes: Buffer;
  };
  snapshotHash: string;
  optionsHash: string;
  staged: StagedItem319W2Source;
  wasAllowedRoot: string | undefined;
}

function isoUtcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function quotaWindows(used: Record<string, number> | undefined): Record<string, any> {
  const result: Record<string, any> = {};
  const defaults: Record<string, number> = { fiveHour: 300, weekly: 10080, monthly: 43200, extra: 1440 };
  for (const [key, value] of Object.entries(used || {})) {
    result[key] = { usedPercent: value, windowMinutes: defaults[key] ?? 1440 };
  }
  return result;
}

function thresholdDoc(
  stop: { fiveHour: number; weekly: number; monthly: number; exhausted: number },
  reserve: { fiveHour: number; weekly: number },
  reserveProvider: 'codex' | 'claude',
  quotaCheckCommand?: string[],
): Record<string, any> {
  const doc: Record<string, any> = {
    gates: { stop, reserve },
    reserveProvider,
    antigravityPools: { flash: 'Gemini Models', argon: 'Claude and GPT models' },
    maxCacheAgeMinutes: 15,
  };
  if (quotaCheckCommand) doc.quotaCheckCommand = quotaCheckCommand;
  return doc;
}

function buildFixtureProfile(name: string): Profile {
  const profile = defaultProfile(name, ['systems']);
  const department = profile.departments.systems;
  department.workers = [
    { ...ITEM319_W2_CHOICE_A },
    { ...ITEM319_W2_CHOICE_B },
  ];
  department.reviewersEnabled = false;
  department.reviewers = [];
  department.coordinatorFallback = false;
  department.autoPick = { enabled: false };
  department.escalation = { ...department.escalation, enabled: false };
  department.swarm = { ...department.swarm, enabled: false };
  department.blocked = [];
  profile.blocked = [];
  return profile;
}

/** Create one Store fixture row with fixtures, projection verification and source staging. */
export async function createItem319W2Fixture(
  t: TestContext,
  tooling: Item319W2Tooling,
  options: Item319W2FixtureOptions = {},
): Promise<Item319W2Fixture> {
  const root = await createItem319W2Root(t);
  const previousAllowedRoot = process.env.ORCA_CONSOLE_ALLOWED_READ_ROOTS;
  process.env.ORCA_CONSOLE_ALLOWED_READ_ROOTS = root.R;
  t.after(() => {
    if (previousAllowedRoot === undefined) delete process.env.ORCA_CONSOLE_ALLOWED_READ_ROOTS;
    else process.env.ORCA_CONSOLE_ALLOWED_READ_ROOTS = previousAllowedRoot;
  });

  const reserveProvider = options.reserveProvider ?? 'claude';
  const boundStop = options.boundStop ?? [90, 95, 98, 100];
  const boundReserve = options.boundReserve ?? [65, 75];

  fs.writeFileSync(root.optionsPath, JSON.stringify({
    optionsByProvider: {
      codex: { label: 'Codex', agentIds: ['codex'], models: [{ id: 'gpt-6.2-sol', efforts: ['medium'] }] },
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'claude-sonnet-5-5', efforts: ['high'] }] },
    },
    departments: {},
  }, null, 2));

  for (const day of ITEM319_W2_BOT_NAMES) {
    const botDir = path.join(root.botsDir, day);
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(botDir, 'bot.json'), JSON.stringify({ agent: reserveProvider }));
  }

  const codexStatus = options.codexQuota?.status ?? 'ready';
  const codexWindows = options.codexQuota?.windows ?? { fiveHour: 10, weekly: 10, monthly: 10 };
  const claudeStatus = options.claudeQuota?.status ?? 'ready';
  const claudeWindows = options.claudeQuota?.windows ?? { fiveHour: 10, weekly: 10, monthly: 10 };
  const summary: Record<string, number> = {};
  for (const status of [codexStatus, claudeStatus]) {
    summary[status] = (summary[status] ?? 0) + 1;
  }
  summary.total = 2;
  const latestDoc = {
    schema: 'quota-check/1',
    runAtUtc: options.latestRunAtUtc ?? isoUtcNow(),
    providers: [
      { key: 'codex', status: codexStatus, windows: quotaWindows(codexWindows) },
      { key: 'claude', status: claudeStatus, windows: quotaWindows(claudeWindows) },
    ],
    summary,
  };
  fs.writeFileSync(root.latestPath, JSON.stringify(latestDoc, null, 2));

  const boundDoc = thresholdDoc({
    fiveHour: boundStop[0], weekly: boundStop[1], monthly: boundStop[2], exhausted: boundStop[3],
  }, { fiveHour: boundReserve[0], weekly: boundReserve[1] }, reserveProvider);
  const overrideDoc = thresholdDoc(
    { fiveHour: 80, weekly: 85, monthly: 88, exhausted: 100 },
    { fiveHour: 55, weekly: 60 }, reserveProvider,
  );
  const boundText = JSON.stringify(boundDoc, null, 2);
  const overrideText = JSON.stringify(overrideDoc, null, 2);
  fs.writeFileSync(root.boundThresholdsPath, boundText);
  fs.writeFileSync(root.overrideThresholdsPath, overrideText);
  fs.writeFileSync(root.fallbackThresholdsPath, boundText + '\n');
  const p05Doc = thresholdDoc(
    { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 },
    { fiveHour: 65, weekly: 75 }, reserveProvider,
    [tooling.python, '-I', '-B', '-c', 'raise SystemExit(97)'],
  );
  fs.writeFileSync(root.p05ThresholdsPath, JSON.stringify(p05Doc, null, 2));
  fs.writeFileSync(root.systemRootConfigPath, JSON.stringify({ systemRoot: root.R }));

  const staged = stageItem319W2Sources(tooling, root.R);

  // §3.1 Store order: new Store(R/store), init(), saveSettings(),
  // saveProfileForFixture(), setActive(saved).
  const store = new Store(root.storeDir);
  await store.init();
  const bindThresholds = options.useP05Thresholds ? root.p05ThresholdsPath : root.boundThresholdsPath;
  await store.saveSettings({
    optionsPath: root.optionsPath,
    sundayLatestReadingPath: root.latestPath,
    sundayThresholdsPath: bindThresholds,
    coordinatorProvider: reserveProvider,
  });
  const profile = buildFixtureProfile(options.profileName ?? 'W2 fixture A');
  const saved = await saveProfileForFixture(store, profile);
  await store.setActive(saved);

  const activeBytes = fs.readFileSync(root.activeProfilePath);
  const projection = JSON.parse(activeBytes.toString('utf8'));
  const expectedSources = {
    optionsPath: root.optionsPath,
    sundayLatestReadingPath: root.latestPath,
    sundayThresholdsPath: bindThresholds,
  };
  if (projection.schemaVersion !== 2) throw new Error('Item 319 W2 projection schemaVersion is not 2');
  if (projection.id !== saved.id) throw new Error('Item 319 W2 projection id does not match the saved profile');
  for (const [key, value] of Object.entries(expectedSources)) {
    if (projection.sources?.[key] !== value) {
      throw new Error(`Item 319 W2 projection sources.${key} does not match Store settings`);
    }
  }
  const thresholdHashes = {
    bound: sha256(boundText),
    override: sha256(overrideText),
    fallback: sha256(fs.readFileSync(root.fallbackThresholdsPath)),
    p05: sha256(fs.readFileSync(root.p05ThresholdsPath)),
    boundBytes: Buffer.from(boundText),
  };
  return {
    ...root,
    store,
    profile,
    saved,
    id: saved.id,
    projection,
    profileHash: sha256(activeBytes),
    thresholdHashes,
    snapshotHash: sha256(fs.readFileSync(root.latestPath)),
    optionsHash: sha256(fs.readFileSync(root.optionsPath)),
    staged,
    wasAllowedRoot: previousAllowedRoot,
  };
}

export interface Item319W2ProcessOutcome {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputLimit: boolean;
  errorCode: string | null;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function spawnBounded(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxStdout?: number; maxStderr?: number },
): Promise<Item319W2ProcessOutcome> {
  return new Promise((resolve) => {
    const maxStdout = options.maxStdout ?? MAX_CHILD_OUTPUT;
    const maxStderr = options.maxStderr ?? MAX_CHILD_OUTPUT;
    const matrixRemaining = item319W2RemainingMatrixMs();
    const effectiveTimeoutMs = Math.max(1, Math.min(options.timeoutMs, matrixRemaining));
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        status: null, signal: null, stdout: '', stderr: '', timedOut: false, outputLimit: false,
        errorCode: (error as NodeJS.ErrnoException).code ?? null,
      });
      return;
    }
    const cancelChild = (): void => { killTree(child.pid); };
    activeItem319W2Children.add(cancelChild);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stderrLength = 0;
    let timedOut = false;
    let outputLimit = false;
    let settled = false;
    const finish = (outcome: Item319W2ProcessOutcome): void => {
      if (settled) return;
      settled = true;
      activeItem319W2Children.delete(cancelChild);
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, effectiveTimeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutLength += chunk.length;
      if (stdoutLength > maxStdout) {
        outputLimit = true;
        killTree(child.pid);
      } else {
        stdoutChunks.push(chunk);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLength += chunk.length;
      if (stderrLength > maxStderr) {
        outputLimit = true;
        killTree(child.pid);
      } else {
        stderrChunks.push(chunk);
      }
    });
    child.on('error', (error) => {
      finish({
        status: null, signal: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut, outputLimit, errorCode: (error as NodeJS.ErrnoException).code ?? null,
      });
    });
    child.on('close', (code, signal) => {
      finish({
        status: code,
        signal: signal ?? null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut, outputLimit,
        errorCode: timedOut ? 'ETIMEDOUT' : (outputLimit ? 'OUTPUT_LIMIT' : null),
      });
    });
  });
}

/** Run another helper process under the same matrix deadline and tree cancellation. */
export function runItem319W2BoundedProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxStdout?: number; maxStderr?: number },
): Promise<Item319W2ProcessOutcome> {
  return spawnBounded(command, args, options);
}

export interface Item319W2GuardReceipt {
  schema: string;
  mode: string;
  phase: string;
  defaultOpenAttempts: number;
  outsideOpenAttempts: number;
  processAttempts: number;
  socketAttempts: number;
  sourceWriteAttempts?: number;
  botFilesRead?: string[];
  profileSha256?: string;
  thresholdsSha256?: string;
  snapshotSha256?: string;
}

export interface Item319W2InvocationFailure {
  stage: string;
  message: string;
  receiptMissing?: boolean;
}

export interface Item319W2InvocationRecord {
  label: string;
  mode: 'launcher' | 'resolver' | 'guard-check';
  args: string[];
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorCode: string | null;
  stdout: string;
  stderr: string;
  receipt: Item319W2GuardReceipt | null;
  driverResult: any;
  elapsedMs: number;
  startedAtMs: number;
  endedAtMs: number;
  staleFlag: boolean;
  failure: Item319W2InvocationFailure | null;
}

export class Item319W2DriverError extends Error {
  readonly record: Item319W2InvocationRecord;

  constructor(message: string, record: Item319W2InvocationRecord) {
    super(message);
    this.name = 'Item319W2DriverError';
    this.record = record;
  }
}

function requiredStringArray(args: string[]): string[] {
  return args.slice();
}

export function deriveItem319W2ErrorCode(stderr: string): string | null {
  if (stderr.includes('Model launcher error: active profile changed.')) return 'profile-changed';
  if (stderr.includes('Model launcher error: quota thresholds changed.')) return 'thresholds-changed';
  if (stderr.includes('Model launcher error: input is invalid.')) return 'invalid-input';
  if (stderr.includes('configured quota thresholds file is missing or unreadable')) return 'snapshot-age-limit';
  if (stderr.includes("Sunday's quota refresh") && stderr.includes('could not run (PermissionError)')) {
    return 'snapshot-refresh-unavailable';
  }
  if (stderr.startsWith('Model profile error:')) return 'invalid-input';
  return null;
}

export function buildW2DriverEnv(root: Pick<Item319W2Root, 'R' | 'homeDir' | 'emptyBinDir' | 'auditDir' | 'systemRootConfigPath'>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = minimalWindowsEnv();
  env.HOME = root.homeDir;
  env.USERPROFILE = root.homeDir;
  env.TEMP = root.R;
  env.TMP = root.R;
  env.TMPDIR = root.R;
  env.PATH = root.emptyBinDir;
  env.ORCA_SYSTEM_ROOT = root.R;
  env.ORCA_SYSTEM_ROOT_FILE = root.systemRootConfigPath;
  env.MODEL_SELECTION_AUDIT_DIR = root.auditDir;
  return env;
}

export async function runItem319W2Driver(
  tooling: Item319W2Tooling,
  root: Pick<Item319W2Root, 'R' | 'homeDir' | 'emptyBinDir' | 'auditDir' | 'systemRootConfigPath' | 'capturesDir'>,
  options: { label: string; mode: 'launcher' | 'resolver' | 'guard-check'; args: string[] },
): Promise<Item319W2InvocationRecord> {
  const receiptPath = path.join(root.capturesDir, 'receipt.json');
  fs.rmSync(receiptPath, { force: true });
  const argv = ['-I', '-B', '-X', 'utf8', tooling.driverPath, root.R, options.mode, ...options.args];
  const started = Date.now();
  const makeFailureRecord = (
    message: string,
    failure: Item319W2InvocationFailure,
    extras: {
      outcome?: Item319W2ProcessOutcome;
      receipt?: Item319W2GuardReceipt | null;
      driverResult?: any;
      elapsedMs?: number;
    } = {},
  ): Item319W2DriverError => {
    const elapsedMs = extras.elapsedMs ?? (Date.now() - started);
    const record: Item319W2InvocationRecord = {
      label: options.label,
      mode: options.mode,
      args: requiredStringArray(options.args),
      exitCode: typeof extras.driverResult?.exitCode === 'number'
        ? extras.driverResult.exitCode
        : (extras.outcome?.status ?? null),
      signal: extras.outcome?.signal ?? null,
      timedOut: extras.outcome?.timedOut ?? false,
      errorCode: null,
      stdout: '',
      stderr: '',
      receipt: extras.receipt ?? null,
      driverResult: extras.driverResult ?? null,
      elapsedMs,
      startedAtMs: started,
      endedAtMs: started + elapsedMs,
      staleFlag: false,
      failure,
    };
    return new Item319W2DriverError(message, record);
  };
  if (item319W2RemainingMatrixMs() <= 0) {
    throw makeFailureRecord('Item 319 W2 matrix timeout after 10 minutes', {
      stage: 'matrix-deadline',
      message: 'matrix deadline exceeded before invocation',
    });
  }
  const outcome = await spawnBounded(tooling.python, argv, {
    cwd: root.R,
    env: buildW2DriverEnv(root),
    timeoutMs: 30_000,
  });
  const elapsedMs = Date.now() - started;
  if (outcome.timedOut) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: timeout after 30s (process tree terminated)`, {
      stage: 'timeout',
      message: 'child process timed out or crossed the matrix deadline and its process tree was terminated',
    }, { outcome, elapsedMs });
  }
  if (outcome.outputLimit) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: child stdout/stderr exceeded 1 MiB`, {
      stage: 'output-limit',
      message: 'child stdout or stderr exceeded 1 MiB',
    }, { outcome, elapsedMs });
  }
  if (outcome.errorCode) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: child spawn failed (${outcome.errorCode})`, {
      stage: 'spawn',
      message: `child spawn failed (${outcome.errorCode})`,
    }, { outcome, elapsedMs });
  }
  if (!fs.existsSync(receiptPath)) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: guard receipt is missing`, {
      stage: 'receipt-missing',
      message: 'guard receipt is missing',
      receiptMissing: true,
    }, { outcome, elapsedMs });
  }
  let receipt: Item319W2GuardReceipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: guard receipt is unreadable`, {
      stage: 'receipt-unreadable',
      message: 'guard receipt is unreadable',
      receiptMissing: true,
    }, { outcome, elapsedMs });
  }
  for (const key of ['defaultOpenAttempts', 'outsideOpenAttempts', 'processAttempts', 'socketAttempts'] as const) {
    if (typeof receipt[key] !== 'number' || !Number.isInteger(receipt[key]) || receipt[key] < 0) {
      throw makeFailureRecord(`Item 319 W2 ${options.label}: guard receipt counter ${key} is invalid`, {
        stage: 'receipt-counter',
        message: `guard receipt counter ${key} is invalid`,
      }, { outcome, receipt, elapsedMs });
    }
  }
  if (receipt.schema !== 'orca-w2-guard-receipt/1' || receipt.mode !== options.mode || typeof receipt.phase !== 'string' || !receipt.phase) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: guard receipt shape is invalid`, {
      stage: 'receipt-shape',
      message: 'guard receipt shape is invalid',
    }, { outcome, receipt, elapsedMs });
  }
  let driverResult: any;
  try {
    driverResult = JSON.parse(outcome.stdout.trim());
  } catch {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: driver result JSON is unreadable (status ${outcome.status})`, {
      stage: 'driver-result-unreadable',
      message: 'driver result JSON is unreadable',
    }, { outcome, receipt, elapsedMs });
  }
  if (driverResult?.error) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: driver failed (${driverResult.error.type})`, {
      stage: 'driver-error',
      message: `driver failed (${driverResult.error.type})`,
    }, { outcome, receipt, driverResult, elapsedMs });
  }
  if (outcome.status !== driverResult.exitCode) {
    throw makeFailureRecord(`Item 319 W2 ${options.label}: driver exit status ${outcome.status} != CLI exit ${driverResult.exitCode}`, {
      stage: 'exit-status',
      message: 'driver exit status does not match CLI exit code',
    }, { outcome, receipt, driverResult, elapsedMs });
  }
  if (options.mode === 'launcher') {
    if (!fs.existsSync(root.auditDir)) {
      throw makeFailureRecord(`Item 319 W2 ${options.label}: audit dir missing`, {
        stage: 'cli-audit',
        message: 'audit dir missing',
      }, { outcome, receipt, driverResult, elapsedMs });
    }
    const written = fs.readdirSync(root.auditDir).filter((name) => name.toLowerCase().endsWith('.jsonl'));
    if (written.length > 0) {
      throw makeFailureRecord(`Item 319 W2 ${options.label}: CLI wrote an audit JSONL in dry-run`, {
        stage: 'cli-audit',
        message: 'CLI wrote an audit JSONL in dry-run',
      }, { outcome, receipt, driverResult, elapsedMs });
    }
  }
  return {
    label: options.label,
    mode: options.mode,
    args: requiredStringArray(options.args),
    exitCode: driverResult.exitCode,
    signal: outcome.signal,
    timedOut: false,
    errorCode: deriveItem319W2ErrorCode(driverResult.stderr || ''),
    stdout: driverResult.stdout || '',
    stderr: driverResult.stderr || '',
    receipt,
    driverResult,
    elapsedMs,
    startedAtMs: started,
    endedAtMs: started + elapsedMs,
    staleFlag: false,
    failure: null,
  };
}

export function assertZeroGuardCounters(record: Item319W2InvocationRecord): void {
  const receipt = record.receipt;
  if (!receipt) throw new Error(`Item 319 W2 ${record.label}: guard receipt is missing`);
  if (receipt.defaultOpenAttempts !== 0 || receipt.outsideOpenAttempts !== 0
    || receipt.processAttempts !== 0 || receipt.socketAttempts !== 0) {
    throw new Error(`Item 319 W2 ${record.label}: guard counters were not zero`);
  }
}

export function readW2BuilderAuditRecords(root: Pick<Item319W2Root, 'builderAuditDir'>): any[] {
  if (!fs.existsSync(root.builderAuditDir)) return [];
  const records: any[] = [];
  for (const name of fs.readdirSync(root.builderAuditDir).filter((entry) => entry.toLowerCase().endsWith('.jsonl')).sort()) {
    const text = fs.readFileSync(path.join(root.builderAuditDir, name), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch { throw new Error('Item 319 W2 builder audit JSONL is unreadable'); }
    }
  }
  return records;
}

export function assertW2CliAuditEmpty(root: Pick<Item319W2Root, 'auditDir'>): void {
  if (!fs.existsSync(root.auditDir)) return;
  const files = fs.readdirSync(root.auditDir).filter((entry) => entry.toLowerCase().endsWith('.jsonl'));
  if (files.length > 0) throw new Error('Item 319 W2 CLI wrote audit JSONL in dry-run');
}

export function item319W2Sha256(data: Buffer | string): string {
  return sha256(data);
}

export function item319W2ResolveProfilePath(root: Item319W2Root): string {
  return root.activeProfilePath;
}

// ---------------------------------------------------------------------------
// Sanitized evidence
// ---------------------------------------------------------------------------

interface SanitizeContext {
  rootPaths: string[];
  ids: string[];
  pythonPaths: string[];
}

function sanitizeString(value: string, context: SanitizeContext): string {
  let text = value;
  for (const id of context.ids) {
    if (id) text = text.split(id).join('<fixture-id>');
  }
  for (let index = 0; index < context.rootPaths.length; index += 1) {
    const pathValue = context.rootPaths[index];
    if (!pathValue) continue;
    const replacement = index === 0 ? '<fixture>' : '<fixture-root>';
    const withBackslashes = pathValue.replace(/\//g, '\\');
    const withSlashes = pathValue.replace(/\\/g, '/');
    for (const variant of new Set([pathValue, withBackslashes, withSlashes])) {
      text = text.split(variant).join(replacement);
      if (process.platform === 'win32') {
        text = text.split(variant.toLowerCase()).join(replacement);
      }
    }
  }
  for (const pythonPath of context.pythonPaths) {
    if (!pythonPath) continue;
    const base = path.basename(pythonPath);
    for (const variant of new Set([pythonPath, pythonPath.replace(/\\/g, '/')])) {
      text = text.split(variant).join('<python>');
    }
    text = text.split(path.dirname(pythonPath)).join('<python-dir>');
    if (base) text = text.split(base).join('<python-exe>');
  }
  text = text.split(PROJECT_ROOT).join('<repo>');
  text = text.split(PROJECT_ROOT.replace(/\\/g, '/')).join('<repo>');
  // Any remaining absolute host path is reduced to a placeholder.
  text = text.replace(/[A-Za-z]:[\\/][^\s"'`,;)]*/g, '<path>');
  text = text.replace(/\\\\[^\s"'`,;)]+/g, '<path>');
  return text;
}

function sanitizeValue(value: any, context: SanitizeContext): any {
  if (typeof value === 'string') return sanitizeString(value, context);
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, context));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'error' && entry && typeof entry === 'object' && typeof (entry as any).stack === 'string') {
        continue;
      }
      out[key] = sanitizeValue(entry, context);
    }
    return out;
  }
  return value;
}

function allowlistCandidate(row: any): any {
  if (!row || typeof row !== 'object') return null;
  return {
    provider: row.provider ?? null,
    agent: row.agent ?? null,
    model: row.model ?? null,
    launchModel: row.launchModel ?? null,
    effort: row.effort ?? null,
    family: row.family ?? null,
    quota: row.quota ?? null,
  };
}

function allowlistExcluded(row: any): any {
  if (!row || typeof row !== 'object') return null;
  return {
    provider: row.provider ?? null,
    model: row.model ?? null,
    effort: row.effort ?? null,
    family: row.family ?? null,
    reason: row.reason ?? null,
  };
}

function allowlistEnvelope(envelope: any): any {
  if (!envelope || typeof envelope !== 'object') return null;
  const result = envelope.result && typeof envelope.result === 'object' ? envelope.result : {};
  return {
    schema: envelope.schema ?? null,
    resolvedAt: envelope.resolvedAt ?? null,
    inputs: {
      department: envelope.inputs?.department ?? null,
      role: envelope.inputs?.role ?? null,
      makerProvider: envelope.inputs?.makerProvider ?? null,
      makerModel: envelope.inputs?.makerModel ?? null,
      skip: Array.isArray(envelope.inputs?.skip) ? envelope.inputs.skip : null,
      failedRounds: envelope.inputs?.failedRounds ?? null,
    },
    profile: {
      id: envelope.profile?.id ?? null,
      name: envelope.profile?.name ?? null,
      sha256: envelope.profile?.sha256 ?? null,
    },
    thresholds: { sha256: envelope.thresholds?.sha256 ?? null },
    snapshot: {
      timestamp: envelope.snapshot?.timestamp ?? null,
      sha256: envelope.snapshot?.sha256 ?? null,
      status: envelope.snapshot?.status ?? null,
      summary: envelope.snapshot?.summary ?? null,
    },
    freshness: {
      fresh: envelope.freshness?.fresh ?? null,
      limitMinutes: envelope.freshness?.limitMinutes ?? null,
    },
    department: envelope.department ?? null,
    role: envelope.role ?? null,
    maker: envelope.maker
      ? { provider: envelope.maker.provider ?? null, model: envelope.maker.model ?? null }
      : null,
    result: {
      department: result.department ?? null,
      role: result.role ?? null,
      candidates: Array.isArray(result.candidates) ? result.candidates.slice(0, 3).map(allowlistCandidate) : [],
      excluded: Array.isArray(result.excluded) ? result.excluded.slice(0, 3).map(allowlistExcluded) : [],
      choiceReport: result.choiceReport ?? null,
    },
  };
}

function allowlistResolverResult(result: any): any {
  if (!result || typeof result !== 'object') return null;
  return {
    department: result.department ?? null,
    role: result.role ?? null,
    candidates: Array.isArray(result.candidates) ? result.candidates.map(allowlistCandidate) : [],
    excluded: Array.isArray(result.excluded) ? result.excluded.map(allowlistExcluded) : [],
    choiceReport: result.choiceReport ?? null,
  };
}

function allowlistAuditRecord(record: any): any {
  const copy = { ...record };
  return copy;
}

let evidenceInitialized = false;
let evidenceSummary: any = null;
const evidenceCases = new Map<string, any>();

function validateEvidenceDir(): string | null {
  const raw = (process.env.ORCA_W2_EVIDENCE_DIR || '').trim();
  if (!raw) return null;
  if (!path.isAbsolute(raw)) {
    throw new Error('ORCA_W2_EVIDENCE_DIR must be an absolute path');
  }
  const resolved = path.resolve(raw);
  if (isPathInsideItem319W2(resolved, PROJECT_ROOT)) {
    throw new Error('ORCA_W2_EVIDENCE_DIR must be outside the repository checkout');
  }
  try {
    fs.mkdirSync(resolved, { recursive: true });
    const probe = path.join(resolved, `.w2-write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'probe');
    fs.rmSync(probe, { force: true });
  } catch {
    throw new Error('ORCA_W2_EVIDENCE_DIR is not writable');
  }
  return resolved;
}

function updateEvidenceSummaryDir(evidenceDir: string, caseRecord: any): void {
  if (!evidenceInitialized) {
    evidenceInitialized = true;
    evidenceSummary = {
      schema: 'orca-w2-summary/1',
      runId: `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      revision: ITEM319_W2_REVISION,
      manifest: ITEM319_W2_MANIFEST,
      stagedFileCount: ITEM319_W2_MANIFEST.length,
      required: process.env.ORCA_W2_REQUIRE_LAUNCHER === '1',
      pythonVersion: recordedPythonVersion,
      cases: [],
      counts: { pass: 0, fail: 0, skip: 0 },
    };
  }
  evidenceSummary.pythonVersion = recordedPythonVersion ?? evidenceSummary.pythonVersion ?? null;
  evidenceCases.set(caseRecord.caseId, caseRecord);
  const cases = Array.from(evidenceCases.values()).sort((a, b) => a.caseId.localeCompare(b.caseId));
  evidenceSummary.cases = cases;
  evidenceSummary.counts = {
    pass: cases.filter((entry) => entry.verdict === 'PASS').length,
    fail: cases.filter((entry) => entry.verdict === 'FAIL').length,
    skip: cases.filter((entry) => entry.verdict === 'SKIP').length,
  };
  fs.writeFileSync(path.join(evidenceDir, 'summary.json'), JSON.stringify(evidenceSummary, null, 2));
}

export class Item319W2CaseContext {
  readonly caseId: string;
  readonly tooling: Item319W2Tooling | null;
  readonly invocations: Item319W2InvocationRecord[] = [];
  readonly fixtures: Item319W2Fixture[] = [];
  readonly evidenceDirs: string[] = [];
  readonly extra: Record<string, any> = {};
  readonly startedAt = new Date().toISOString();
  cancelled = false;

  constructor(caseId: string, tooling: Item319W2Tooling | null) {
    this.caseId = caseId;
    this.tooling = tooling;
  }

  cancel(): void {
    this.cancelled = true;
    cancelActiveItem319W2ProcessTree();
  }

  async fixture(t: TestContext, options: Item319W2FixtureOptions = {}): Promise<Item319W2Fixture> {
    if (!this.tooling) throw new Error('Item 319 W2 tooling is unavailable for this case');
    if (this.cancelled) throw new Error('Item 319 W2 matrix timeout after 10 minutes');
    const fixture = await createItem319W2Fixture(t, this.tooling, options);
    this.fixtures.push(fixture);
    this.evidenceDirs.push(fixture.evidenceDir);
    return fixture;
  }

  registerRoot(root: Item319W2Root): void {
    this.evidenceDirs.push(root.evidenceDir);
  }

  async invoke(root: Item319W2Root, options: { label: string; mode: 'launcher' | 'resolver' | 'guard-check'; args: string[] }): Promise<Item319W2InvocationRecord> {
    if (this.cancelled || item319W2RemainingMatrixMs() <= 0) {
      this.cancelled = true;
      const now = Date.now();
      const failure: Item319W2InvocationFailure = {
        stage: 'matrix-deadline',
        message: 'matrix deadline exceeded before invocation',
      };
      const record: Item319W2InvocationRecord = {
        label: options.label, mode: options.mode, args: options.args.slice(),
        exitCode: null, signal: null, timedOut: true, errorCode: null,
        stdout: '', stderr: '', receipt: null, driverResult: null,
        elapsedMs: 0, startedAtMs: now, endedAtMs: now, staleFlag: false, failure,
      };
      this.invocations.push(record);
      throw new Error('Item 319 W2 matrix timeout after 10 minutes');
    }
    if (!this.tooling) {
      const now = Date.now();
      const failure: Item319W2InvocationFailure = {
        stage: 'tooling-unavailable',
        message: 'tooling is unavailable for this case',
      };
      const record: Item319W2InvocationRecord = {
        label: options.label, mode: options.mode, args: options.args.slice(),
        exitCode: null, signal: null, timedOut: false, errorCode: null,
        stdout: '', stderr: '', receipt: null, driverResult: null,
        elapsedMs: 0, startedAtMs: now, endedAtMs: now, staleFlag: false, failure,
      };
      this.invocations.push(record);
      throw new Item319W2DriverError(failure.message, record);
    }
    try {
      const record = await runItem319W2Driver(this.tooling, root, options);
      this.invocations.push(record);
      return record;
    } catch (error) {
      if (error instanceof Item319W2DriverError) {
        this.invocations.push(error.record);
      } else {
        const now = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        const failure: Item319W2InvocationFailure = { stage: 'driver-call', message };
        const record: Item319W2InvocationRecord = {
          label: options.label, mode: options.mode, args: options.args.slice(),
          exitCode: null, signal: null, timedOut: false, errorCode: null,
          stdout: '', stderr: '', receipt: null, driverResult: null,
          elapsedMs: 0, startedAtMs: now, endedAtMs: now, staleFlag: false, failure,
        };
        this.invocations.push(record);
      }
      throw error;
    }
  }
}

function sanitizeContextFor(ctx: Item319W2CaseContext): SanitizeContext {
  const rootPaths: string[] = [];
  const ids: string[] = [];
  const pythonPaths: string[] = ctx.tooling ? [ctx.tooling.python] : [];
  for (const fixture of ctx.fixtures) {
    rootPaths.push(fixture.R);
    ids.push(fixture.id);
  }
  for (const record of ctx.invocations) {
    for (const arg of record.args) {
      if (typeof arg === 'string' && fs.existsSync(arg) && path.isAbsolute(arg)) {
        if (ctx.tooling && (path.dirname(arg) === ctx.tooling.modelProfileDir
          || path.dirname(arg) === path.join(ctx.tooling.modelProfileDir, 'model_profile'))) {
          continue;
        }
        const parent = path.dirname(arg);
        if (!rootPaths.includes(parent) && parent.split(path.sep).length > 2) rootPaths.push(parent);
      }
    }
  }
  return { rootPaths, ids, pythonPaths };
}

function allowlistedResolverStdout(raw: string, context: SanitizeContext): string {
  if (!raw || !raw.trim()) return '';
  try {
    const parsed = JSON.parse(raw);
    return JSON.stringify(sanitizeValue(allowlistResolverResult(parsed), context));
  } catch {
    return '';
  }
}

function buildInvocationEvidence(record: Item319W2InvocationRecord, ctx: Item319W2CaseContext, context: SanitizeContext): any {
  const driver = record.driverResult || {};
  const receipt = record.receipt;
  const envelope = driver.envelope || null;
  const rejected = driver.rejectedEnvelope || null;
  const stdoutEvidence = record.mode === 'resolver'
    ? allowlistedResolverStdout(record.stdout, context)
    : sanitizeString(record.stdout, context);
  const evidence: any = {
    caseId: ctx.caseId,
    invocationId: record.label,
    mode: record.mode,
    argv: record.args.map((arg) => sanitizeString(arg, context)),
    exitCode: record.exitCode,
    signal: record.signal,
    timedOut: record.timedOut,
    errorCode: record.errorCode,
    stdout: stdoutEvidence,
    stderr: sanitizeString(record.stderr, context),
    resolved: driver.resolved ? sanitizeValue(driver.resolved, context) : null,
    rawFileHashes: {
      profileSha256: envelope?.profile?.sha256 ?? rejected?.profile?.sha256 ?? receipt?.profileSha256 ?? null,
      thresholdsSha256: envelope?.thresholds?.sha256 ?? rejected?.thresholds?.sha256 ?? receipt?.thresholdsSha256 ?? null,
      snapshotSha256: envelope?.snapshot?.sha256 ?? rejected?.snapshot?.sha256 ?? receipt?.snapshotSha256 ?? null,
    },
    guard: receipt ? {
      defaultOpenAttempts: receipt.defaultOpenAttempts,
      outsideOpenAttempts: receipt.outsideOpenAttempts,
      processAttempts: receipt.processAttempts,
      socketAttempts: receipt.socketAttempts,
      sourceWriteAttempts: receipt.sourceWriteAttempts ?? 0,
      botFilesRead: receipt.botFilesRead ?? [],
      phase: receipt.phase,
      receiptMissing: false,
    } : {
      defaultOpenAttempts: null,
      outsideOpenAttempts: null,
      processAttempts: null,
      socketAttempts: null,
      sourceWriteAttempts: null,
      botFilesRead: [],
      phase: null,
      receiptMissing: true,
    },
    evidenceKind: driver.evidenceKind ?? null,
    replay: Boolean(driver.replay),
    builderDetail: driver.builderDetail ?? null,
    guardCheck: driver.guardCheck ? sanitizeValue(driver.guardCheck, context) : null,
    failure: record.failure ? sanitizeValue(record.failure, context) : null,
    elapsedMs: record.elapsedMs,
  };
  return evidence;
}

function buildEnvelopeEvidence(ctx: Item319W2CaseContext, context: SanitizeContext): any {
  const entries: any[] = [];
  for (const record of ctx.invocations) {
    const driver = record.driverResult || {};
    if (driver.envelope) {
      entries.push({ invocationId: record.label, kind: 'launcher-envelope', envelope: sanitizeValue(allowlistEnvelope(driver.envelope), context) });
    }
    if (driver.rejectedEnvelope) {
      entries.push({ invocationId: record.label, kind: 'rejected-saved-envelope', envelope: sanitizeValue(allowlistEnvelope(driver.rejectedEnvelope), context) });
    }
    if (driver.resolverResult) {
      entries.push({ invocationId: record.label, kind: 'resolver-result', result: sanitizeValue(allowlistResolverResult(driver.resolverResult), context) });
    }
  }
  return { schema: 'orca-w2-case-envelopes/1', caseId: ctx.caseId, envelopes: entries };
}

function publishItem319W2Case(ctx: Item319W2CaseContext, verdict: 'PASS' | 'FAIL' | 'SKIP', error?: unknown, extraSummary?: Record<string, any>): void {
  const evidenceDir = validateEvidenceDir();
  const context = sanitizeContextFor(ctx);
  const invocations = ctx.invocations.map((record) => buildInvocationEvidence(record, ctx, context));
  const envelopes = buildEnvelopeEvidence(ctx, context);
  const auditRecords: any[] = [];
  for (const fixture of ctx.fixtures) {
    for (const record of readW2BuilderAuditRecords(fixture)) {
      auditRecords.push(sanitizeValue(allowlistAuditRecord(record), context));
    }
  }
  let failure: any = null;
  if (verdict === 'FAIL' && error) {
    failure = {
      type: error instanceof Error ? error.name : typeof error,
      message: sanitizeString(error instanceof Error ? error.message : String(error), context).slice(0, 500),
    };
  }
  const caseResult = {
    schema: 'orca-w2-case-result/1',
    caseId: ctx.caseId,
    verdict,
    startedAt: ctx.startedAt,
    finishedAt: new Date().toISOString(),
    invocationCount: invocations.length,
    invocations,
    hashes: Object.fromEntries(ctx.fixtures.map((fixture, index) => [`fixture${index + 1}`, {
      profileSha256: fixture.profileHash,
      boundThresholdsSha256: fixture.thresholdHashes.bound,
      overrideThresholdsSha256: fixture.thresholdHashes.override,
      fallbackThresholdsSha256: fixture.thresholdHashes.fallback,
      snapshotSha256: fixture.snapshotHash,
      optionsSha256: fixture.optionsHash,
    }])),
    sourceStagedMode: ctx.fixtures[0]?.staged.mode ?? null,
    sourceManifestMatches: ctx.fixtures.length > 0,
    pythonVersion: ctx.tooling?.pythonVersion ?? recordedPythonVersion ?? null,
    ...(sanitizeValue(ctx.extra, context) as Record<string, any>),
    ...(extraSummary ? sanitizeValue(extraSummary, context) : {}),
    failure,
  };
  const caseSummary = {
    caseId: ctx.caseId,
    verdict,
    invocationCount: invocations.length,
    invocationIds: invocations.map((entry) => entry.invocationId),
    exitCodes: invocations.map((entry) => entry.exitCode),
    evidenceKinds: Array.from(new Set(invocations.map((entry) => entry.evidenceKind).filter(Boolean))),
    hashes: caseResult.hashes,
    sourceStagedMode: caseResult.sourceStagedMode,
    pythonVersion: caseResult.pythonVersion,
    failure,
    ...(sanitizeValue(ctx.extra, context) as Record<string, any>),
    ...(extraSummary ? sanitizeValue(extraSummary, context) : {}),
  };
  const artifactText = {
    result: JSON.stringify(caseResult, null, 2),
    envelopes: JSON.stringify(envelopes, null, 2),
    audit: auditRecords.map((record) => JSON.stringify(record)).join('\n') + (auditRecords.length ? '\n' : ''),
  };
  for (const tempEvidenceDir of ctx.evidenceDirs) {
    try {
      const caseDir = path.join(tempEvidenceDir, ctx.caseId);
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(path.join(caseDir, 'result.json'), artifactText.result);
      fs.writeFileSync(path.join(caseDir, 'envelope.json'), artifactText.envelopes);
      fs.writeFileSync(path.join(caseDir, 'audit.jsonl'), artifactText.audit);
    } catch { /* temp evidence is best-effort; the external dir is authoritative */ }
  }
  if (evidenceDir) {
    const caseDir = path.join(evidenceDir, ctx.caseId);
    fs.mkdirSync(caseDir, { recursive: true });
    fs.writeFileSync(path.join(caseDir, 'result.json'), artifactText.result);
    fs.writeFileSync(path.join(caseDir, 'envelope.json'), artifactText.envelopes);
    fs.writeFileSync(path.join(caseDir, 'audit.jsonl'), artifactText.audit);
    updateEvidenceSummaryDir(evidenceDir, caseSummary);
  }
}

async function runCaseWithMatrixDeadline(
  ctx: Item319W2CaseContext,
  fn: (ctx: Item319W2CaseContext) => Promise<void>,
): Promise<void> {
  const deadline = item319W2EnsureMatrixDeadline();
  const timeoutError = (): Error => new Error('Item 319 W2 matrix timeout after 10 minutes');
  let matrixTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();
    await Promise.race([
      (async () => {
        await fn(ctx);
        if (Date.now() > deadline) throw timeoutError();
      })(),
      new Promise<never>((_, reject) => {
        matrixTimer = setTimeout(() => {
          ctx.cancel();
          reject(timeoutError());
        }, remaining);
      }),
    ]);
    publishItem319W2Case(ctx, 'PASS');
  } catch (error) {
    try {
      publishItem319W2Case(ctx, 'FAIL', error);
    } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    if (matrixTimer) clearTimeout(matrixTimer);
  }
}

/** Run one W2 case: resolve tooling or SKIP, execute, record sanitized evidence. */
export async function withItem319W2Case(
  t: TestContext,
  caseId: string,
  fn: (ctx: Item319W2CaseContext) => Promise<void>,
): Promise<void> {
  item319W2EnsureMatrixDeadline();
  let toolingResult: Item319W2ToolingResult;
  try {
    toolingResult = resolveItem319W2Tooling();
  } catch (error) {
    const ctx = new Item319W2CaseContext(caseId, null);
    try {
      validateEvidenceDir();
      publishItem319W2Case(ctx, 'FAIL', error);
    } catch { /* preserve the tooling failure */ }
    throw error;
  }
  if (!toolingResult.ok) {
    const skipReason = `Item 319 W2 Store-to-launcher skip: ${toolingResult.skipReason}`;
    if (process.env.ORCA_W2_EVIDENCE_DIR) {
      try {
        const evidenceDir = validateEvidenceDir();
        if (evidenceDir) {
          const caseSummary = {
            caseId, verdict: 'SKIP', invocationCount: 0, invocationIds: [], exitCodes: [],
            reason: skipReason, pythonVersion: recordedPythonVersion,
          };
          const caseDir = path.join(evidenceDir, caseId);
          fs.mkdirSync(caseDir, { recursive: true });
          fs.writeFileSync(path.join(caseDir, 'result.json'), JSON.stringify({ schema: 'orca-w2-case-result/1', ...caseSummary, failure: null }, null, 2));
          fs.writeFileSync(path.join(caseDir, 'envelope.json'), JSON.stringify({ schema: 'orca-w2-case-envelopes/1', caseId, envelopes: [] }, null, 2));
          fs.writeFileSync(path.join(caseDir, 'audit.jsonl'), '');
          updateEvidenceSummaryDir(evidenceDir, caseSummary);
        }
      } catch { /* skip evidence must not hide the skip */ }
    }
    t.skip(skipReason);
    return;
  }
  const { ok: _ok, ...tooling } = toolingResult;
  const ctx = new Item319W2CaseContext(caseId, tooling);
  // Validate the evidence directory up front so an unwritable path fails the case.
  validateEvidenceDir();
  await runCaseWithMatrixDeadline(ctx, fn);
}

/** Run a matrix case that does not require Python (R01), still recording its verdict. */
export async function withItem319W2StandaloneCase(
  t: TestContext,
  caseId: string,
  fn: (ctx: Item319W2CaseContext) => Promise<void>,
): Promise<void> {
  const ctx = new Item319W2CaseContext(caseId, null);
  validateEvidenceDir();
  await runCaseWithMatrixDeadline(ctx, fn);
}

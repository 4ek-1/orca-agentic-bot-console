import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createSuiteTempDir } from './test-temp-dirs';
import type { BackupRootCapability } from './oabc-backup';
import type { BackupProtectedRoots, BackupSameDiskProbe } from './oabc-backup-folder';

const localRequire = createRequire(__filename);
const aclPath = localRequire.resolve('./oabc-backup-acl');
const realAcl = localRequire('./oabc-backup-acl') as typeof import('./oabc-backup-acl');
const backupPath = localRequire.resolve('./oabc-backup');
delete localRequire.cache[backupPath];
const fixtureAcl = {
  ...realAcl,
  inspectBackupRootAcl(request: Parameters<typeof realAcl.inspectBackupRootAcl>[0]) {
    let nativeRealPath = request.root;
    try {
      nativeRealPath = fs.realpathSync.native(request.root);
    } catch {
      // Missing roots fail inside inspectBackupRootLocation before the probe.
    }
    const facts = { driveType: 'Fixed', filesystem: 'NTFS', nativeRealPath };
    return realAcl.inspectBackupRootLocation(request, () => facts);
  },
};
localRequire.cache[aclPath] = {
  id: aclPath,
  filename: aclPath,
  loaded: true,
  exports: fixtureAcl,
  children: [],
  paths: [],
} as unknown as NodeModule;
const folderModule = localRequire('./oabc-backup-folder') as typeof import('./oabc-backup-folder');
const {
  SAME_DISK_DEADLINE_MS,
  backupFolderFromSettings,
  confirmBackupFolderCreation,
  createConfirmedBackupFolder,
  probeWindowsReparsePoints,
  readBackupFolderSetting,
  resolveBackupFolderForUse,
  resolveTrustedDiskProbePowerShell,
  resolveTrustedWindowsPowerShell,
  validateBackupFolder,
} = folderModule;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })));
});

async function tmpDir(prefix = 'orca-backup-folder-'): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

const notSameDisk: BackupSameDiskProbe = () => false;
const childProcessModule = localRequire('node:child_process') as {
  execFile: (...args: any[]) => any;
  execFileSync: (...args: any[]) => any;
};

async function withMockedDiskProbe<T>(stdout: string,
  run: (captured: { letters: string[]; script: string; file: string; env: Record<string, string | undefined>; calls: number }) => Promise<T>,
  options: { fail?: boolean } = {}): Promise<T> {
  const originalExecFile = childProcessModule.execFile;
  const captured = { letters: [] as string[], script: '', file: '', env: {} as Record<string, string | undefined>, calls: 0 };
  childProcessModule.execFile = (file: string, args: string[], callOptions: unknown, callback: unknown) => {
    const env = (callOptions as { env?: Record<string, string | undefined> } | undefined)?.env ?? {};
    captured.file = String(file);
    captured.env = { ...env };
    captured.calls += 1;
    captured.letters = String(env.ORCA_LETTERS ?? '').split(',').filter(Boolean);
    captured.script = Array.isArray(args) ? String(args[args.length - 1] ?? '') : '';
    if (typeof callback === 'function') {
      const cb = callback as (error: Error | null, stdout: string, stderr: string) => void;
      if (options.fail) cb(new Error('probe process failed'), '', '');
      else cb(null, stdout, '');
    }
    return {};
  };
  try {
    return await run(captured);
  } finally {
    childProcessModule.execFile = originalExecFile;
  }
}

interface DiskEvidenceOptions {
  readonly busType?: string;
  readonly uniqueId?: string;
  readonly model?: string;
  readonly manufacturer?: string;
  readonly serial?: string;
  readonly pnp?: string;
  readonly interfaceType?: string;
  readonly storagePresent?: boolean;
  readonly storageModel?: string;
  readonly storageManufacturer?: string;
}

function diskEvidence(letter: string, diskNumber: number, options: DiskEvidenceOptions = {}): string {
  const storagePresent = options.storagePresent ?? true;
  const busType = options.busType ?? 'NVMe';
  const interfaceType = options.interfaceType ?? (busType.toUpperCase() === 'IDE' ? 'IDE' : 'SCSI');
  const uniqueId = options.uniqueId ?? `eui.synthetic-${letter.toLowerCase()}`;
  const model = options.model ?? `SYNTHETIC DISK ${letter}`;
  const manufacturer = options.manufacturer ?? 'SYNTHETIC MANUFACTURER';
  const serial = options.serial ?? `SYNTH-SERIAL-${letter}`;
  const pnp = options.pnp ?? `SYNTH\\DISK_${letter}_0\\0`;
  const storageModel = options.storageModel ?? (storagePresent ? `SYNTH STORAGE MODEL ${letter}` : '');
  const storageManufacturer = options.storageManufacturer ?? (storagePresent ? 'SYNTH STORAGE VENDOR' : '');
  return `${letter}=${diskNumber}|${busType}|${uniqueId}|${model}|${manufacturer}|${serial}`
    + `|${pnp}|${interfaceType}|${storagePresent ? '1' : '0'}|${storageModel}|${storageManufacturer}`;
}

function productionDiskFixture(fixture: FolderFixture): {
  readonly folderLetter: string; readonly botLetter: string; readonly roots: BackupProtectedRoots;
} {
  const folderLetter = path.parse(fixture.backup).root.slice(0, 1).toUpperCase();
  const botLetter = folderLetter === 'Q' ? 'R' : 'Q';
  return {
    folderLetter,
    botLetter,
    roots: { ...fixture.roots, botHomes: [`${botLetter}:\\bots-a`] },
  };
}

interface FolderFixture {
  readonly base: string;
  readonly storage: string;
  readonly backup: string;
  readonly bots: string;
  readonly install: string;
  readonly shared: string;
  readonly checkout: string;
  readonly roots: BackupProtectedRoots;
}

async function makeFixture(): Promise<FolderFixture> {
  const base = await tmpDir();
  const protectedRoot = path.join(base, 'protected');
  const bots = path.join(protectedRoot, 'bots');
  const install = path.join(protectedRoot, 'install');
  const shared = path.join(protectedRoot, 'shared');
  const checkout = path.join(protectedRoot, 'checkout');
  const storage = path.join(base, 'storage');
  const backup = path.join(storage, 'backup');
  await mkdir(bots, { recursive: true });
  await mkdir(install, { recursive: true });
  await mkdir(shared, { recursive: true });
  await mkdir(checkout, { recursive: true });
  await mkdir(backup, { recursive: true });
  const roots: BackupProtectedRoots = {
    botHomes: [bots],
    install: [install],
    sharedOrSynced: [shared],
    checkout: [checkout],
  };
  return { base, storage, backup, bots, install, shared, checkout, roots };
}

async function writeSettings(dataDir: string, content: unknown): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  await writeFile(path.join(dataDir, 'settings.json'), text, 'utf8');
}

test('reads backup.folder from machine-local settings and fails closed otherwise', async () => {
  const dataDir = await tmpDir();
  const selected = path.join(dataDir, 'selected-folder');
  await writeSettings(dataDir, {
    schemaVersion: 2,
    auth: { requirePasswordOnPc: true },
    backup: { enabled: false, folder: selected },
  });
  assert.deepEqual(readBackupFolderSetting(dataDir), { ok: true, folder: selected });

  assert.deepEqual(backupFolderFromSettings({}), { ok: false, reason: 'folder-unset' });
  assert.deepEqual(backupFolderFromSettings({ backup: null }), { ok: false, reason: 'folder-unset' });
  assert.deepEqual(backupFolderFromSettings({ backup: { folder: null } }), { ok: false, reason: 'folder-unset' });
  assert.deepEqual(backupFolderFromSettings({ backup: { folder: '' } }), { ok: false, reason: 'folder-invalid' });
  assert.deepEqual(backupFolderFromSettings({ backup: { folder: 7 } }), { ok: false, reason: 'folder-invalid' });
  assert.deepEqual(backupFolderFromSettings({ backup: 'invalid' }), { ok: false, reason: 'folder-invalid' });
  assert.deepEqual(backupFolderFromSettings(null), { ok: false, reason: 'settings-unreadable' });
  assert.deepEqual(backupFolderFromSettings([]), { ok: false, reason: 'settings-unreadable' });

  const missingData = await tmpDir();
  assert.deepEqual(readBackupFolderSetting(missingData), { ok: false, reason: 'settings-unreadable' });
  const corruptData = await tmpDir();
  await writeSettings(corruptData, '{not json');
  assert.deepEqual(readBackupFolderSetting(corruptData), { ok: false, reason: 'settings-unreadable' });
  assert.deepEqual(readBackupFolderSetting(''), { ok: false, reason: 'settings-unreadable' });
});

test('valid existing folder is accepted with a backup root capability', async () => {
  const fixture = await makeFixture();
  const result = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.code, 'ok');
  assert.equal(result.folder, fixture.backup);
  assert.equal(result.root, fs.realpathSync(fixture.backup));
  assert.deepEqual(result.warnings, []);
  const capability: BackupRootCapability = result.capability;
  assert.equal(capability.root, fs.realpathSync(fixture.backup));
});

test('same physical disk is refused and a confirmed different disk is accepted', async () => {
  const fixture = await makeFixture();
  const seen: Array<{ folder: string; botHome: string }> = [];
  const sameDiskProbe: BackupSameDiskProbe = (folder, botHome) => {
    seen.push({ folder, botHome });
    return botHome === fixture.bots;
  };
  const same = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: fixture.roots,
    sameDiskProbe,
  });
  assert.equal(same.ok, false);
  if (same.ok) return;
  assert.equal(same.code, 'same-physical-disk');
  assert.equal(same.warnings.length, 0);
  assert.equal(same.code.includes(fixture.base), false);
  if (same.code === 'same-physical-disk') {
    assert.equal(same.reason, 'same-physical-disk');
    assert.equal(same.reason.includes(fixture.base), false);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].folder, fs.realpathSync(fixture.backup));
  assert.equal(seen[0].botHome, fixture.bots);

  const different = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(different.ok, true);
  if (different.ok) {
    assert.equal(different.code, 'ok');
    assert.deepEqual(different.warnings, []);
  }
});

test('failed, rejecting or inconclusive disk probe fails closed', async () => {
  const fixture = await makeFixture();
  const probes: Array<{ name: string; probe: BackupSameDiskProbe }> = [
    { name: 'throws', probe: () => { throw new Error(`probe unavailable ${fixture.base}`); } },
    { name: 'rejects', probe: () => Promise.reject(new Error(`probe rejected ${fixture.base}`)) },
    { name: 'undefined', probe: (() => undefined) as unknown as BackupSameDiskProbe },
    { name: 'string', probe: (() => 'yes') as unknown as BackupSameDiskProbe },
  ];
  for (const item of probes) {
    const result = await validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: fixture.roots,
      sameDiskProbe: item.probe,
    });
    assert.equal(result.ok, false, item.name);
    if (result.ok) continue;
    assert.equal(result.code, 'disk-probe-unavailable', item.name);
    assert.deepEqual(result.warnings, [], item.name);
    assert.equal(result.code.includes(fixture.base), false, item.name);
    if (result.code === 'disk-probe-unavailable') {
      assert.equal(result.reason, 'disk-probe-unavailable', item.name);
      assert.equal(result.reason.includes(fixture.base), false, item.name);
    }
  }
});

test('unavailable disk probe is bounded by one 5000 ms deadline and fails closed', async () => {
  assert.ok(SAME_DISK_DEADLINE_MS >= 5000);
  const fixture = await makeFixture();
  const started = Date.now();
  const result = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: fixture.roots,
    sameDiskProbe: () => new Promise<boolean>(() => undefined),
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'disk-probe-unavailable');
  assert.deepEqual(result.warnings, []);
  assert.ok(elapsed < SAME_DISK_DEADLINE_MS + 2000, `slow probe took ${elapsed}ms`);
  assert.ok(elapsed >= SAME_DISK_DEADLINE_MS - 100, `slow probe returned before deadline: ${elapsed}ms`);
});

test('every bot root must be confirmed on a different physical disk', async () => {
  const fixture = await makeFixture();
  const secondBot = path.join(fixture.base, 'protected', 'bots-second');
  await mkdir(secondBot, { recursive: true });
  const roots: BackupProtectedRoots = { ...fixture.roots, botHomes: [fixture.bots, secondBot] };
  const calls: string[] = [];
  const allDifferent = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
    sameDiskProbe: (_folder, botHome) => {
      calls.push(botHome);
      return false;
    },
  });
  assert.equal(allDifferent.ok, true);
  assert.deepEqual(calls.sort(), [fixture.bots, secondBot].sort());

  const oneSame = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
    sameDiskProbe: (_folder, botHome) => botHome === secondBot,
  });
  assert.equal(oneSame.ok, false);
  if (!oneSame.ok) assert.equal(oneSame.code, 'same-physical-disk');

  const oneUnavailable = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
    sameDiskProbe: (_folder, botHome) => {
      if (botHome === secondBot) throw new Error('probe unavailable');
      return false;
    },
  });
  assert.equal(oneUnavailable.ok, false);
  if (!oneUnavailable.ok) assert.equal(oneUnavailable.code, 'disk-probe-unavailable');
});

test('production disk probe rejects virtual, file-backed and ambiguous physical backing', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const folderLine = diskEvidence(folderLetter, 0);
  const badBackings: Array<{ name: string; folderLine: string; botLine: string }> = [
    {
      name: 'file-backed virtual disk',
      folderLine,
      botLine: diskEvidence(botLetter, 1, { busType: 'File Backed Virtual' }),
    },
    {
      name: 'virtual folder disk',
      folderLine: diskEvidence(folderLetter, 0, { busType: 'Virtual' }),
      botLine: diskEvidence(botLetter, 1, { busType: 'SATA' }),
    },
    {
      name: 'spaces backing',
      folderLine,
      botLine: diskEvidence(botLetter, 1, { busType: 'Spaces' }),
    },
    {
      name: 'ambiguous RAID bus',
      folderLine,
      botLine: diskEvidence(botLetter, 1, { busType: 'RAID' }),
    },
    {
      name: 'SCSI bus with unverified physical backing',
      folderLine: diskEvidence(folderLetter, 0, { busType: 'SCSI', interfaceType: 'SCSI' }),
      botLine: diskEvidence(botLetter, 1, { busType: 'SCSI', interfaceType: 'SCSI' }),
    },
    {
      name: 'SAS bus with unverified physical backing',
      folderLine,
      botLine: diskEvidence(botLetter, 1, { busType: 'SAS', interfaceType: 'SAS' }),
    },
    {
      name: 'missing unique ID',
      folderLine,
      botLine: diskEvidence(botLetter, 1, { busType: 'SATA', uniqueId: '   ' }),
    },
  ];
  for (const item of badBackings) {
    const result = await withMockedDiskProbe(`${item.folderLine}\n${item.botLine}\n`, () => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }));
    assert.equal(result.ok, false, item.name);
    if (!result.ok) assert.equal(result.code, 'disk-probe-unavailable', item.name);
  }
});

test('production disk probe requires strictly one valid record per requested drive', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const validFolder = diskEvidence(folderLetter, 0, { busType: 'NVMe' });
  const validBot = diskEvidence(botLetter, 1, { busType: 'SATA' });
  const otherBot = diskEvidence(botLetter, 2, { busType: 'SATA' });
  const malformedOutputs: Array<{ name: string; stdout: string }> = [
    {
      name: 'conflicting duplicate',
      stdout: `${validFolder}\n${validBot}\n${otherBot}\n`,
    },
    {
      name: 'identical duplicate',
      stdout: `${validFolder}\n${validBot}\n${validBot}\n`,
    },
    {
      name: 'malformed extra record',
      stdout: `${validFolder}\n${validBot}\n${botLetter}=\n`,
    },
    {
      name: 'unexpected letter',
      stdout: `${validFolder}\n${validBot}\n${diskEvidence('Z', 2, { busType: 'SATA' })}\n`,
    },
    {
      name: 'missing record',
      stdout: `${validFolder}\n`,
    },
    {
      name: 'empty line',
      stdout: `${validFolder}\n\n${validBot}\n`,
    },
    {
      name: 'old disk-number-only format',
      stdout: `${folderLetter}=0\n${botLetter}=1\n`,
    },
    {
      name: 'legacy three-field format',
      stdout: `${folderLetter}=0|NVMe|disk-folder\n${botLetter}=1|SATA|disk-bot\n`,
    },
    {
      name: 'disk number above Windows UInt32 range',
      stdout: `${diskEvidence(folderLetter, 0).replace(`${folderLetter}=0`, `${folderLetter}=4294967296`)}\n${validBot}\n`,
    },
    {
      name: 'NUL in unique ID',
      stdout: `${diskEvidence(folderLetter, 0, { uniqueId: 'disk\u0000folder' })}\n${validBot}\n`,
    },
    {
      name: 'control character in bus type',
      stdout: `${diskEvidence(folderLetter, 0, { busType: 'NV\u0000Me' })}\n${validBot}\n`,
    },
    {
      name: 'C1 control character in manufacturer',
      stdout: `${validFolder}\n${diskEvidence(botLetter, 1, { manufacturer: 'BAD\u0085VENDOR' })}\n`,
    },
    {
      name: 'pipe injected into serial',
      stdout: `${validFolder}\n${diskEvidence(botLetter, 1, { serial: 'SER|IAL' })}\n`,
    },
  ];
  for (const item of malformedOutputs) {
    const result = await withMockedDiskProbe(item.stdout, () => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }));
    assert.equal(result.ok, false, item.name);
    if (!result.ok) assert.equal(result.code, 'disk-probe-unavailable', item.name);
  }
});

test('production disk probe deduplicates mixed-case bot drive letters and accepts confirmed physical disks', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter } = productionDiskFixture(fixture);
  const roots: BackupProtectedRoots = {
    ...fixture.roots,
    botHomes: [`${botLetter}:\\bots-a`, `${botLetter.toLowerCase()}:\\bots-b`],
  };
  const stdout = `${diskEvidence(folderLetter, 0, { busType: 'NVMe' })}\n${diskEvidence(botLetter, 1, { busType: 'SATA' })}\n`;
  const result = await withMockedDiskProbe(stdout, (captured) => validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
  }).then((validation) => ({ validation, captured: [...captured.letters] })));
  assert.deepEqual(result.captured, [folderLetter, botLetter]);
  assert.equal(result.validation.ok, true);
  if (result.validation.ok) {
    assert.equal(result.validation.code, 'ok');
    assert.deepEqual(result.validation.warnings, []);
  }

  const sameStdout = `${diskEvidence(folderLetter, 0, { uniqueId: 'SYNTH-SHARED' })}\n`
    + `${diskEvidence(botLetter, 1, { uniqueId: 'synth-shared' })}\n`;
  const same = await withMockedDiskProbe(sameStdout, () => validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
  }));
  assert.equal(same.ok, false);
  if (!same.ok) assert.equal(same.code, 'same-physical-disk');
});

test('disk probe invokes only the drive-qualified system PowerShell with a sanitized environment', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows disk probe only');
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const stdout = `${diskEvidence(folderLetter, 0, { busType: 'NVMe' })}\n${diskEvidence(botLetter, 1, { busType: 'SATA' })}\n`;
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = `${path.join(fixture.base, 'poisoned-path')}${path.delimiter}${previousPath ?? ''}`;
    const result = await withMockedDiskProbe(stdout, (captured) => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }).then((validation) => ({ validation, file: captured.file, env: { ...captured.env } })));
    assert.equal(result.validation.ok, true, JSON.stringify(result.validation));
    const expected = resolveTrustedDiskProbePowerShell();
    assert.ok(expected);
    assert.equal(result.file.toLowerCase(), expected.toLowerCase());
    assert.match(result.file, /^[A-Za-z]:[\\/].*[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    assert.equal(result.env.ORCA_LETTERS, `${folderLetter},${botLetter}`);
    assert.ok(result.env.PATH);
    assert.equal(result.env.PATH.includes('poisoned-path'), false);
    const trustedRoot = path.win32.resolve(process.env.SystemRoot || process.env.WINDIR || '');
    for (const entry of String(result.env.PATH).split(path.delimiter)) {
      assert.equal(entry.toLowerCase().startsWith(trustedRoot.toLowerCase()), true, entry);
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('disk probe resolves a trusted PowerShell only from a valid drive-qualified SystemRoot', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows disk probe only');
  const trusted = resolveTrustedDiskProbePowerShell();
  assert.ok(trusted);
  assert.match(trusted, /^[A-Za-z]:[\\/].*[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(resolveTrustedDiskProbePowerShell({ SystemRoot: '\\Windows' }), null);
  assert.equal(resolveTrustedDiskProbePowerShell({ SystemRoot: 'Windows' }), null);
  assert.equal(resolveTrustedDiskProbePowerShell({ WINDIR: '\\\\server\\share\\Windows' }), null);
  assert.equal(resolveTrustedDiskProbePowerShell({ SystemRoot: 'C:\\Windows\\..\\Windows' }), null);
  const emptyRoot = await tmpDir('orca-disk-probe-missing-');
  assert.equal(resolveTrustedDiskProbePowerShell({ SystemRoot: emptyRoot }), null);
});

test('disk probe script restricts PSModulePath to system modules and module-qualifies every cmdlet', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const stdout = `${diskEvidence(folderLetter, 0, { busType: 'NVMe' })}\n${diskEvidence(botLetter, 1, { busType: 'SATA' })}\n`;
  const result = await withMockedDiskProbe(stdout, async (captured) => ({
    validation: await validateBackupFolder({ folder: fixture.backup, protectedRoots: roots }),
    script: captured.script,
    env: { ...captured.env },
  }));
  assert.equal(result.validation.ok, true, JSON.stringify(result.validation));
  const trusted = resolveTrustedWindowsPowerShell();
  assert.ok(trusted);
  const expectedModulePath = [
    path.win32.join(trusted.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    path.win32.join(trusted.systemRoot, 'System32'),
  ].join(';');
  assert.equal(
    String(result.env.PSModulePath).toLowerCase(),
    expectedModulePath.toLowerCase(),
    'child PSModulePath must contain only the system module directories',
  );
  assert.equal(expectedModulePath.toLowerCase().includes('documents'), false);
  const modulePathAssignment = '$env:PSModulePath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules;$env:SystemRoot\\System32"';
  const assignmentIndex = result.script.indexOf(modulePathAssignment);
  assert.ok(assignmentIndex >= 0, 'disk probe must assign a fixed system-only PSModulePath before any cmdlet');
  const qualifiedCmdlets = [
    'CimCmdlets\\Get-CimInstance -ClassName Win32_LogicalDiskToPartition',
    'CimCmdlets\\Get-CimInstance -ClassName Win32_DiskDrive',
    'Storage\\Get-Disk -ErrorAction Stop',
    'Microsoft.PowerShell.Core\\Where-Object { $_ }',
  ];
  for (const cmdlet of qualifiedCmdlets) {
    const index = result.script.indexOf(cmdlet);
    assert.ok(index > assignmentIndex, `expected ${cmdlet} after the PSModulePath assignment`);
  }
  const unqualified = /(^|[^\\A-Za-z0-9_-])(?:Get-CimInstance|Get-Disk|Get-Partition|Where-Object|ConvertTo-Json|Write-Output|ConvertFrom-Json)\b/;
  assert.equal(unqualified.test(result.script), false, 'disk probe must not call an unqualified cmdlet');
});

test('reparse probe script restricts PSModulePath and module-qualifies its cmdlets', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows reparse probe only');
  const fixture = await makeFixture();
  const trusted = resolveTrustedWindowsPowerShell();
  assert.ok(trusted);
  const originalExecFileSync = childProcessModule.execFileSync;
  const captured = { file: '', script: '', env: {} as Record<string, string | undefined>, calls: 0 };
  childProcessModule.execFileSync = (file: string, args: string[], callOptions: unknown) => {
    captured.file = String(file);
    captured.script = Array.isArray(args) ? String(args[args.length - 1] ?? '') : '';
    captured.env = { ...((callOptions as { env?: Record<string, string | undefined> } | undefined)?.env ?? {}) };
    captured.calls += 1;
    return '0\n';
  };
  try {
    const verdicts = probeWindowsReparsePoints([fixture.backup]);
    assert.deepEqual(verdicts, [true]);
    assert.equal(captured.calls, 1);
    assert.equal(captured.file.toLowerCase(), trusted.path.toLowerCase());
  } finally {
    childProcessModule.execFileSync = originalExecFileSync;
  }
  const expectedModulePath = [
    path.win32.join(trusted.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    path.win32.join(trusted.systemRoot, 'System32'),
  ].join(';');
  assert.equal(String(captured.env.PSModulePath).toLowerCase(), expectedModulePath.toLowerCase());
  const modulePathAssignment = '$env:PSModulePath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules;$env:SystemRoot\\System32"';
  const assignmentIndex = captured.script.indexOf(modulePathAssignment);
  assert.ok(assignmentIndex >= 0);
  assert.ok(captured.script.indexOf('Microsoft.PowerShell.Utility\\ConvertFrom-Json') > assignmentIndex);
  assert.ok(captured.script.indexOf('Microsoft.PowerShell.Utility\\Write-Output') > assignmentIndex);
  const unqualified = /(^|[^\\A-Za-z0-9_-])(?:ConvertFrom-Json|Write-Output)\b/;
  assert.equal(unqualified.test(captured.script), false);
});

test('independent system-directory provenance rejects a fake SystemRoot before PowerShell spawn', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows provenance check only');
  const fixture = await makeFixture();
  const fakeRoot = path.join(fixture.base, 'FakeWindows');
  const fakePowerShellDir = path.join(fakeRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  await mkdir(fakePowerShellDir, { recursive: true });
  await writeFile(path.join(fakePowerShellDir, 'powershell.exe'), 'MZ', 'utf8');
  const previousRoot = process.env.SystemRoot;
  const previousWindir = process.env.WINDIR;
  const originalExecFileSync = childProcessModule.execFileSync;
  let syncSpawns = 0;
  childProcessModule.execFileSync = () => {
    syncSpawns += 1;
    return '0\n';
  };
  try {
    process.env.SystemRoot = fakeRoot;
    process.env.WINDIR = fakeRoot;
    assert.equal(resolveTrustedWindowsPowerShell(), null);
    assert.equal(resolveTrustedDiskProbePowerShell(), null);
    assert.equal(probeWindowsReparsePoints([fixture.backup]), null);
    assert.equal(syncSpawns, 0, 'provenance rejection must not spawn PowerShell');

    const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
    const stdout = `${diskEvidence(folderLetter, 0, { busType: 'NVMe' })}\n${diskEvidence(botLetter, 1, { busType: 'SATA' })}\n`;
    const disk = await withMockedDiskProbe(stdout, (captured) => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }).then((validation) => ({ validation, calls: captured.calls })));
    assert.equal(disk.validation.ok, false);
    if (!disk.validation.ok) assert.equal(disk.validation.code, 'disk-probe-unavailable');
    assert.equal(disk.calls, 0, 'disk probe must not spawn PowerShell when provenance fails');
  } finally {
    childProcessModule.execFileSync = originalExecFileSync;
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    if (previousWindir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = previousWindir;
  }
});

test('native reparse-attribute check fails closed on system components before PowerShell spawn', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows native attribute check only');
  const fixture = await makeFixture();
  const trusted = resolveTrustedWindowsPowerShell();
  assert.ok(trusted);
  const baseOptions = {
    systemRoot: () => trusted.systemRoot,
    systemDirectory: () => path.win32.join(trusted.systemRoot, 'System32'),
  };
  const originalExecFileSync = childProcessModule.execFileSync;
  let spawns = 0;
  childProcessModule.execFileSync = () => {
    spawns += 1;
    return '0\n';
  };
  try {
    const inspected: string[] = [];
    const reparseLeaf = trusted.path;
    const rejectedLeaf = probeWindowsReparsePoints([fixture.backup], {
      ...baseOptions,
      fileAttributes: (target) => {
        inspected.push(target);
        return target.toLowerCase() === reparseLeaf.toLowerCase() ? 0x400 : 0x20;
      },
    });
    assert.equal(rejectedLeaf, null);
    assert.ok(inspected.some((entry) => entry.toLowerCase() === reparseLeaf.toLowerCase()));
    assert.equal(spawns, 0);

    const reparseAncestor = path.win32.join(trusted.systemRoot, 'System32');
    const rejectedAncestor = probeWindowsReparsePoints([fixture.backup], {
      ...baseOptions,
      fileAttributes: (target) => (
        target.toLowerCase() === reparseAncestor.toLowerCase() ? 0x410 : 0x20
      ),
    });
    assert.equal(rejectedAncestor, null);
    assert.equal(spawns, 0);

    const unavailable = probeWindowsReparsePoints([fixture.backup], {
      ...baseOptions,
      fileAttributes: () => null,
    });
    assert.equal(unavailable, null);
    assert.equal(spawns, 0);

    const mismatchedDirectory = probeWindowsReparsePoints([fixture.backup], {
      ...baseOptions,
      systemDirectory: () => path.win32.join(trusted.systemRoot, 'SysWOW64'),
      fileAttributes: () => 0x20,
    });
    assert.equal(mismatchedDirectory, null);
    assert.equal(spawns, 0);

    const mismatchedRoot = probeWindowsReparsePoints([fixture.backup], {
      ...baseOptions,
      systemRoot: () => 'D:\\FakeWindows',
      systemDirectory: () => 'D:\\FakeWindows\\System32',
      fileAttributes: () => 0x20,
    });
    assert.equal(mismatchedRoot, null);
    assert.equal(spawns, 0);
  } finally {
    childProcessModule.execFileSync = originalExecFileSync;
  }
});

test('native node:ffi failures reject fail-closed without falling back to strict checks', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows native attribute check only');
  const fixture = await makeFixture();
  const trusted = resolveTrustedWindowsPowerShell();
  assert.ok(trusted);
  const systemDirectory = path.win32.join(trusted.systemRoot, 'System32');
  const makeNativeFfi = (behaviors: {
    attributes?: (target: string) => unknown;
    directory?: () => unknown;
  }) => ({
    dlopen(_dll: string, definitions: Record<string, { arguments: string[]; return: string }>) {
      assert.ok(definitions.GetFileAttributesW);
      assert.ok(definitions.GetSystemDirectoryW);
      return {
        lib: {},
        functions: {
          GetFileAttributesW(buffer: unknown) {
            const target = Buffer.isBuffer(buffer)
              ? buffer.toString('utf16le').replace(/\u0000+$/u, '')
              : '';
            return behaviors.attributes ? behaviors.attributes(target) : 0x10;
          },
          GetSystemDirectoryW(buffer: unknown, capacity: unknown) {
            const value = behaviors.directory ? behaviors.directory() : systemDirectory;
            if (typeof value !== 'string') return typeof value === 'number' ? value : 0;
            const bytes = Buffer.from(`${value}\u0000`, 'utf16le');
            if (Buffer.isBuffer(buffer)) {
              bytes.copy(buffer, 0, 0, Math.min(bytes.length, Number(capacity) * 2));
            }
            return value.length;
          },
        },
      };
    },
  });
  const failingLoaders: Array<{ name: string; loadFfiModule: () => unknown }> = [
    {
      name: 'permission error while loading node:ffi',
      loadFfiModule: () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    },
    {
      name: 'runtime error while binding kernel32',
      loadFfiModule: () => ({
        dlopen() {
          throw new Error('dlopen failed');
        },
      }),
    },
    {
      name: 'invalid attribute result',
      loadFfiModule: () => makeNativeFfi({ attributes: () => 0xffffffff }),
    },
    {
      name: 'attribute read throws',
      loadFfiModule: () => makeNativeFfi({
        attributes: () => {
          throw new Error('GetFileAttributesW failed');
        },
      }),
    },
    {
      name: 'reparse point on leaf',
      loadFfiModule: () => makeNativeFfi({
        attributes: (target) => (
          target.toLowerCase() === trusted.path.toLowerCase() ? 0x400 : 0x10
        ),
      }),
    },
    {
      name: 'reparse point on ancestor',
      loadFfiModule: () => makeNativeFfi({
        attributes: (target) => (
          target.toLowerCase() === systemDirectory.toLowerCase() ? 0x410 : 0x10
        ),
      }),
    },
    {
      name: 'mismatched GetSystemDirectoryW',
      loadFfiModule: () => makeNativeFfi({
        directory: () => path.win32.join(trusted.systemRoot, 'SysWOW64'),
      }),
    },
    {
      name: 'unavailable GetSystemDirectoryW',
      loadFfiModule: () => makeNativeFfi({ directory: () => 0 }),
    },
  ];
  const originalExecFileSync = childProcessModule.execFileSync;
  let spawns = 0;
  childProcessModule.execFileSync = () => {
    spawns += 1;
    return '0\n';
  };
  try {
    for (const failing of failingLoaders) {
      assert.equal(
        resolveTrustedWindowsPowerShell(process.env, { loadFfiModule: failing.loadFfiModule }),
        null,
        failing.name,
      );
      assert.equal(
        resolveTrustedDiskProbePowerShell(process.env, { loadFfiModule: failing.loadFfiModule }),
        null,
        failing.name,
      );
      assert.equal(
        probeWindowsReparsePoints([fixture.backup], { loadFfiModule: failing.loadFfiModule }),
        null,
        failing.name,
      );
    }
    assert.equal(spawns, 0, 'native failures must fail closed with zero PowerShell spawns');
  } finally {
    childProcessModule.execFileSync = originalExecFileSync;
  }
});

test('missing node:ffi builtin (Node 22) falls back to strict root, lstat and realpath checks', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows Node 22 fallback check only');
  const fixture = await makeFixture();
  const trusted = resolveTrustedWindowsPowerShell();
  assert.ok(trusted);
  const missingBuiltin = (): unknown => {
    throw Object.assign(new Error('No such built-in module: node:ffi'), {
      code: 'ERR_UNKNOWN_BUILTIN_MODULE',
    });
  };
  const fallback = resolveTrustedWindowsPowerShell(process.env, { loadFfiModule: missingBuiltin });
  assert.ok(fallback);
  assert.equal(fallback.path.toLowerCase(), trusted.path.toLowerCase());
  assert.equal(fallback.systemRoot.toLowerCase(), trusted.systemRoot.toLowerCase());
  assert.equal(
    resolveTrustedDiskProbePowerShell(process.env, { loadFfiModule: missingBuiltin })?.toLowerCase(),
    trusted.path.toLowerCase(),
  );

  const originalExecFileSync = childProcessModule.execFileSync;
  const captured = { file: '', script: '', env: {} as Record<string, string | undefined>, calls: 0 };
  childProcessModule.execFileSync = (file: string, args: string[], callOptions: unknown) => {
    captured.file = String(file);
    captured.script = Array.isArray(args) ? String(args[args.length - 1] ?? '') : '';
    captured.env = { ...((callOptions as { env?: Record<string, string | undefined> } | undefined)?.env ?? {}) };
    captured.calls += 1;
    return '0\n';
  };
  try {
    const verdicts = probeWindowsReparsePoints([fixture.backup], { loadFfiModule: missingBuiltin });
    assert.deepEqual(verdicts, [true]);
    assert.equal(captured.calls, 1);
    assert.equal(captured.file.toLowerCase(), trusted.path.toLowerCase());
    const expectedModulePath = [
      path.win32.join(trusted.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      path.win32.join(trusted.systemRoot, 'System32'),
    ].join(';');
    assert.equal(String(captured.env.PSModulePath).toLowerCase(), expectedModulePath.toLowerCase());
    assert.ok(captured.script.includes('$env:PSModulePath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules;$env:SystemRoot\\System32"'));
    assert.ok(captured.script.includes('Microsoft.PowerShell.Utility\\ConvertFrom-Json'));
    assert.ok(captured.script.includes('Microsoft.PowerShell.Utility\\Write-Output'));

    const fakeRoot = path.join(fixture.base, 'FakeWindows');
    const fakePowerShellDir = path.join(fakeRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    await mkdir(fakePowerShellDir, { recursive: true });
    await writeFile(path.join(fakePowerShellDir, 'powershell.exe'), 'MZ', 'utf8');
    const previousRoot = process.env.SystemRoot;
    const previousWindir = process.env.WINDIR;
    try {
      process.env.SystemRoot = fakeRoot;
      process.env.WINDIR = fakeRoot;
      assert.equal(resolveTrustedWindowsPowerShell(process.env, { loadFfiModule: missingBuiltin }), null);
      assert.equal(probeWindowsReparsePoints([fixture.backup], { loadFfiModule: missingBuiltin }), null);
    } finally {
      if (previousRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousRoot;
      if (previousWindir === undefined) delete process.env.WINDIR;
      else process.env.WINDIR = previousWindir;
    }
    assert.equal(captured.calls, 1, 'GLOBALROOT mismatch must reject before spawning PowerShell');

    const malformedRoot = path.join(fixture.base, 'MalformedWindows');
    await mkdir(path.join(malformedRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), {
      recursive: true,
    });
    assert.equal(
      resolveTrustedWindowsPowerShell({ SystemRoot: malformedRoot }, {
        loadFfiModule: missingBuiltin,
        systemRoot: () => malformedRoot,
      }),
      null,
      'fallback must still require lstat regular-file checks on every component',
    );
  } finally {
    childProcessModule.execFileSync = originalExecFileSync;
  }
});

test('disk probe fails closed without spawning when SystemRoot is relative or unavailable', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows disk probe only');
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const stdout = `${diskEvidence(folderLetter, 0, { busType: 'NVMe' })}\n${diskEvidence(botLetter, 1, { busType: 'SATA' })}\n`;
  const previousRoot = process.env.SystemRoot;
  const previousWindir = process.env.WINDIR;
  try {
    process.env.SystemRoot = '\\Windows';
    const relative = await withMockedDiskProbe(stdout, (captured) => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }).then((result) => ({ result, calls: captured.calls })));
    assert.equal(relative.result.ok, false);
    if (!relative.result.ok) assert.equal(relative.result.code, 'disk-probe-unavailable');
    assert.equal(relative.calls, 0);

    const missingRoot = await tmpDir('orca-disk-probe-missing-root-');
    process.env.SystemRoot = missingRoot;
    delete process.env.WINDIR;
    const missing = await withMockedDiskProbe(stdout, (captured) => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }).then((result) => ({ result, calls: captured.calls })));
    assert.equal(missing.result.ok, false);
    if (!missing.result.ok) assert.equal(missing.result.code, 'disk-probe-unavailable');
    assert.equal(missing.calls, 0);
  } finally {
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    if (previousWindir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = previousWindir;
  }
});

test('production disk probe resolves Disk #0 IDE and Disk #1 NVMe extended WMI records', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const folderRecord = diskEvidence(folderLetter, 0, {
    busType: 'IDE',
    interfaceType: 'IDE',
    storagePresent: false,
    uniqueId: 'IDE\\DISK_SYNTHETIC_DRIVE_0\\0',
    model: 'SYNTHETIC IDE DRIVE',
    manufacturer: 'SYNTHETIC DRIVE VENDOR',
    serial: 'WD-SYNTH00000001',
    pnp: 'IDE\\DISK_SYNTHETIC_DRIVE_0\\0',
  });
  const botRecord = diskEvidence(botLetter, 1, {
    busType: 'NVMe',
    interfaceType: 'SCSI',
    uniqueId: 'eui.0000000000000002',
    model: 'SYNTHETIC NVME DRIVE',
    manufacturer: 'SYNTHETIC NVME VENDOR',
    serial: 'SYNTH-NVME-SERIAL-1',
    pnp: 'SYNTH\\DISK_NVME_1\\0',
    storageModel: 'SYNTHETIC NVME STORAGE MODEL',
    storageManufacturer: 'SYNTHETIC STORAGE VENDOR',
  });
  const result = await withMockedDiskProbe(`${folderRecord}\n${botRecord}\n`, () => validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
  }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.code, 'ok');
    assert.equal(result.folder, fixture.backup);
    assert.equal(result.root, fs.realpathSync(fixture.backup));
    assert.deepEqual(result.warnings, []);
  }
});

test('production disk probe rejects virtual disk metadata fields even on physical buses', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const folderRecord = diskEvidence(folderLetter, 0, {
    busType: 'IDE',
    interfaceType: 'IDE',
    storagePresent: false,
    model: 'SYNTHETIC IDE DRIVE',
    serial: 'WD-SYNTH00000001',
    pnp: 'IDE\\DISK_SYNTHETIC_DRIVE_0\\0',
  });
  const virtualRecords: Array<{ name: string; record: string }> = [
    {
      name: 'Msft Virtual Disk in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'Msft Virtual Disk' }),
    },
    {
      name: 'VHD in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'File Backed VHD' }),
    },
    {
      name: 'VHDX in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'IDE', model: 'Fixed VHDX Disk' }),
    },
    {
      name: 'VirtualBox in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'VBOX HARDDISK' }),
    },
    {
      name: 'VMware in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'NVMe', model: 'VMware Virtual disk SCSI Disk Device' }),
    },
    {
      name: 'Storage Spaces in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'Storage Spaces Disk' }),
    },
    {
      name: 'RAID array in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'RAID Array Volume' }),
    },
    {
      name: 'HYPER-V in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'HYPER-V VIRTUAL HARDDISK' }),
    },
    {
      name: 'embedded VHD substring in WMI model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', model: 'MyVHDXImageDisk' }),
    },
    {
      name: 'virtual marker in unique ID',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', uniqueId: 'file-backed-vhd-id' }),
    },
    {
      name: 'virtual marker in WMI manufacturer',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', manufacturer: 'MSFT' }),
    },
    {
      name: 'VirtualBox in WMI manufacturer',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', manufacturer: 'VirtualBox Guest' }),
    },
    {
      name: 'virtual marker in WMI serial',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', serial: 'SER-VHD-001' }),
    },
    {
      name: 'VirtualBox in PNP',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', pnp: 'SCSI\\DISK&VEN_VBOX&PROD_HARDDISK' }),
    },
    {
      name: 'VMware in PNP',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', pnp: 'SCSI\\DISK&VEN_VMWARE&PROD_VIRTUAL_DISK' }),
    },
    {
      name: 'virtual marker in WMI interface type',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', interfaceType: 'VIRTUAL' }),
    },
    {
      name: 'Msft Virtual Disk in storage model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', storagePresent: true, storageModel: 'Msft Virtual Disk' }),
    },
    {
      name: 'VMware in storage manufacturer',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', storagePresent: true, storageManufacturer: 'VMware, Inc.' }),
    },
    {
      name: 'Storage Spaces in storage model',
      record: diskEvidence(botLetter, 1, { busType: 'SATA', storagePresent: true, storageModel: 'Storage Spaces' }),
    },
  ];
  for (const item of virtualRecords) {
    const result = await withMockedDiskProbe(`${folderRecord}\n${item.record}\n`, () => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }));
    assert.equal(result.ok, false, item.name);
    if (!result.ok) assert.equal(result.code, 'disk-probe-unavailable', item.name);
  }
});

test('production disk probe rejects same physical disk by number or shared identifier', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const folderRecord = diskEvidence(folderLetter, 0, {
    busType: 'IDE',
    interfaceType: 'IDE',
    storagePresent: false,
    uniqueId: 'eui.synthetic-folder-id',
    model: 'SYNTHETIC IDE DRIVE',
    serial: 'WD-SYNTH00000001',
    pnp: 'IDE\\DISK_SYNTHETIC_DRIVE_0\\0',
  });
  const sameNumber = diskEvidence(botLetter, 0, {
    busType: 'NVMe',
    interfaceType: 'SCSI',
    uniqueId: 'eui.synthetic-bot-id',
    model: 'SYNTHETIC NVME DRIVE',
    serial: 'SYNTH-NVME-SERIAL-1',
    pnp: 'SYNTH\\DISK_NVME_1\\0',
  });
  const sameId = diskEvidence(botLetter, 1, {
    busType: 'NVMe',
    interfaceType: 'SCSI',
    uniqueId: 'EUI.SYNTHETIC-FOLDER-ID',
    model: 'SYNTHETIC NVME DRIVE',
    serial: 'SYNTH-NVME-SERIAL-1',
    pnp: 'SYNTH\\DISK_NVME_1\\0',
  });
  for (const record of [sameNumber, sameId]) {
    const result = await withMockedDiskProbe(`${folderRecord}\n${record}\n`, () => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'same-physical-disk');
      assert.deepEqual(result.warnings, []);
    }
  }
});

test('production disk probe rejects malformed extended WMI records', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const folderRecord = diskEvidence(folderLetter, 0, {
    busType: 'IDE',
    interfaceType: 'IDE',
    storagePresent: false,
    model: 'SYNTHETIC IDE DRIVE',
    serial: 'WD-SYNTH00000001',
    pnp: 'IDE\\DISK_SYNTHETIC_DRIVE_0\\0',
  });
  const malformed: Array<{ name: string; record: string }> = [
    {
      name: 'empty model',
      record: diskEvidence(botLetter, 1, { model: '' }),
    },
    {
      name: 'empty WMI manufacturer',
      record: diskEvidence(botLetter, 1, { manufacturer: '   ' }),
    },
    {
      name: 'empty serial',
      record: diskEvidence(botLetter, 1, { serial: '   ' }),
    },
    {
      name: 'empty PNP',
      record: diskEvidence(botLetter, 1, { pnp: '   ' }),
    },
    {
      name: 'empty WMI interface',
      record: diskEvidence(botLetter, 1, { interfaceType: '   ' }),
    },
    {
      name: 'empty unique ID',
      record: diskEvidence(botLetter, 1, { uniqueId: '   ' }),
    },
    {
      name: 'invalid storage-present flag',
      record: diskEvidence(botLetter, 1).replace('|1|', '|true|'),
    },
    {
      name: 'storage-present disk with empty storage model',
      record: diskEvidence(botLetter, 1, { storagePresent: true, storageModel: '' }),
    },
    {
      name: 'omitted storage disk with storage model',
      record: diskEvidence(botLetter, 1, { storagePresent: false, storageModel: 'SHOULD-BE-EMPTY' }),
    },
    {
      name: 'omitted storage disk with storage manufacturer',
      record: diskEvidence(botLetter, 1, { storagePresent: false, storageManufacturer: 'SHOULD-BE-EMPTY' }),
    },
    {
      name: 'control character in PNP',
      record: diskEvidence(botLetter, 1, { pnp: 'SYNTH\\DISK\u0000' }),
    },
    {
      name: 'too many fields',
      record: `${diskEvidence(botLetter, 1)}|extra`,
    },
  ];
  for (const item of malformed) {
    const result = await withMockedDiskProbe(`${folderRecord}\n${item.record}\n`, () => validateBackupFolder({
      folder: fixture.backup,
      protectedRoots: roots,
    }));
    assert.equal(result.ok, false, item.name);
    if (!result.ok) assert.equal(result.code, 'disk-probe-unavailable', item.name);
  }
});

test('Windows probe producer fails closed on provider errors and validates raw properties', async () => {
  const fixture = await makeFixture();
  const { folderLetter, botLetter, roots } = productionDiskFixture(fixture);
  const failed = await withMockedDiskProbe('', () => validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: roots,
  }), { fail: true });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'disk-probe-unavailable');

  const stdout = `${diskEvidence(folderLetter, 0)}\n${diskEvidence(botLetter, 1)}\n`;
  const inspected = await withMockedDiskProbe(stdout, async (captured) => ({
    validation: await validateBackupFolder({ folder: fixture.backup, protectedRoots: roots }),
    script: captured.script,
  }));
  assert.equal(inspected.validation.ok, true);
  const script = inspected.script;
  assert.ok(script.includes('Win32_LogicalDiskToPartition'));
  assert.ok(script.includes('Win32_DiskDrive'));
  assert.ok(script.includes('Get-Disk -ErrorAction Stop'));
  assert.ok(script.includes('^Disk #([0-9]+), Partition #([0-9]+)$'));
  assert.ok(script.includes('[uint64]'));
  assert.ok(script.includes('4294967295'));
  assert.ok(script.includes('duplicate storage disk number'));
  assert.ok(script.includes('Assert-SafeField'));
  assert.ok(script.includes('$wmi.Manufacturer'));
  assert.ok(script.includes('$storage.Model'));
  assert.ok(script.includes('$storage.Manufacturer'));
  assert.ok(script.includes('Assert-SafeField $rel.Dependent.DeviceID'));
  assert.ok(script.includes('Assert-SafeField $rel.Antecedent.DeviceID'));
  assert.ok(script.includes('Get-UInt32Number $partitionText "partition index"'));
  assert.ok(script.includes('if (-not $uniqueId) { throw "missing storage unique id" }'));
  assert.ok(script.includes('} else {\n    $busType = $wmiInterface\n'
    + '    if ($wmiPnp) { $uniqueId = $wmiPnp } elseif ($wmiSerial) { $uniqueId = $wmiSerial }\n  }'));
  assert.equal(script.includes('Dependent.DeviceID).Trim()'), false);
  assert.equal(script.includes('Antecedent.DeviceID).Trim()'), false);
  assert.equal(script.includes('catch'), false);
  assert.equal(script.includes('VEN_NVME'), false);
  assert.equal(script.includes('-replace'), false);
  assert.equal(script.includes('[int]'), false);
});

test('validation rechecks directory identity and checkout after the disk advice', async () => {
  const fixture = await makeFixture();
  const checkoutChange = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: fixture.roots,
    sameDiskProbe: async () => {
      await mkdir(path.join(fixture.backup, '.git'), { recursive: true });
      return true;
    },
  });
  assert.equal(checkoutChange.ok, false);
  if (!checkoutChange.ok) assert.equal(checkoutChange.code, 'checkout-refused');

  const fixture2 = await makeFixture();
  const replacedChange = await validateBackupFolder({
    folder: fixture2.backup,
    protectedRoots: fixture2.roots,
    sameDiskProbe: async () => {
      await rename(fixture2.backup, path.join(fixture2.storage, 'backup-replaced'));
      await mkdir(fixture2.backup, { recursive: true });
      return false;
    },
  });
  assert.equal(replacedChange.ok, false);
  if (!replacedChange.ok) {
    assert.equal(replacedChange.code, 'folder-invalid');
    assert.equal(replacedChange.reason, 'root-changed');
  }
});

test('missing folder validates the nearest existing parent and is created only on explicit confirmation', async () => {
  const fixture = await makeFixture();
  const missing = path.join(fixture.storage, 'new-backup');
  const validation = await validateBackupFolder({
    folder: missing,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(validation.ok, false);
  if (validation.ok) return;
  assert.equal(validation.code, 'folder-missing');
  assert.equal(validation.folder, missing);
  assert.equal(validation.parent, fixture.storage);
  assert.equal(typeof validation.parentIdentity, 'string');
  assert.equal(fs.existsSync(missing), false);

  const unconfirmed = await createConfirmedBackupFolder({
    folder: missing,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
    confirmCreate: false,
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.code, 'folder-missing');
  assert.equal(fs.existsSync(missing), false);

  const wrongType = await createConfirmedBackupFolder({
    folder: missing,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
    confirmCreate: 'true' as never,
  });
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) assert.equal(wrongType.code, 'folder-missing');
  assert.equal(fs.existsSync(missing), false);

  const confirmed = await createConfirmedBackupFolder({
    folder: missing,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
    confirmCreate: true,
  });
  assert.equal(confirmed.ok, true);
  if (!confirmed.ok) return;
  assert.equal(confirmed.code, 'ok');
  assert.equal(confirmed.root, fs.realpathSync(missing));
  assert.equal(fs.existsSync(missing), true);
});

test('confirmation binds the validated parent and rechecks checkout before creating', async () => {
  const fixture = await makeFixture();
  const missing = path.join(fixture.storage, 'new-backup');
  const options = { folder: missing, protectedRoots: fixture.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview = await validateBackupFolder(options);
  assert.equal(preview.ok, false);
  if (preview.ok) return;
  assert.equal(preview.code, 'folder-missing');
  await rename(fixture.storage, path.join(fixture.base, 'storage-replaced'));
  await mkdir(fixture.storage, { recursive: true });
  const replaced = await confirmBackupFolderCreation(preview, options);
  assert.equal(replaced.ok, false);
  if (!replaced.ok) {
    assert.equal(replaced.code, 'folder-invalid');
    assert.equal(replaced.reason, 'parent-changed');
  }
  assert.equal(fs.existsSync(missing), false);

  const fixture2 = await makeFixture();
  const missing2 = path.join(fixture2.storage, 'new-backup');
  const options2 = { folder: missing2, protectedRoots: fixture2.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview2 = await validateBackupFolder(options2);
  assert.equal(preview2.ok, false);
  if (preview2.ok) return;
  assert.equal(preview2.code, 'folder-missing');
  await mkdir(path.join(fixture2.storage, '.git'), { recursive: true });
  const checkout = await confirmBackupFolderCreation(preview2, options2);
  assert.equal(checkout.ok, false);
  if (!checkout.ok) assert.equal(checkout.code, 'checkout-refused');
  assert.equal(fs.existsSync(missing2), false);

  const fixture3 = await makeFixture();
  const nested = path.join(fixture3.storage, 'new-backup', 'nested');
  const options3 = { folder: nested, protectedRoots: fixture3.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview3 = await validateBackupFolder(options3);
  assert.equal(preview3.ok, false);
  if (preview3.ok) return;
  assert.equal(preview3.code, 'folder-missing');
  const created = await confirmBackupFolderCreation(preview3, options3);
  assert.equal(created.ok, true);
  assert.equal(fs.existsSync(nested), true);
});

test('multi-component creation rechecks parent identity and checkout for each component', async () => {
  const fixture = await makeFixture();
  const first = path.join(fixture.storage, 'one');
  const missing = path.join(first, 'two');
  const options = { folder: missing, protectedRoots: fixture.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview = await validateBackupFolder(options);
  assert.equal(preview.ok, false);
  if (preview.ok) return;
  assert.equal(preview.code, 'folder-missing');
  const originalLstat = fs.lstatSync as (target: fs.PathLike, opts?: fs.StatOptions) => fs.Stats | fs.BigIntStats;
  const mutableFs = fs as unknown as { lstatSync: typeof fs.lstatSync };
  let replaced = false;
  mutableFs.lstatSync = ((target: fs.PathLike, lstatOptions?: fs.StatOptions) => {
    const stats = originalLstat.call(fs, target, lstatOptions);
    const isBig = Boolean(lstatOptions && (lstatOptions as { bigint?: boolean }).bigint);
    if (!replaced && isBig && String(target) === first) {
      replaced = true;
      fs.renameSync(first, `${first}-old`);
      fs.mkdirSync(first);
    }
    return stats;
  }) as typeof fs.lstatSync;
  let parentChanged;
  try {
    parentChanged = await confirmBackupFolderCreation(preview, options);
  } finally {
    mutableFs.lstatSync = originalLstat as typeof fs.lstatSync;
  }
  assert.equal(replaced, true);
  assert.equal(parentChanged.ok, false);
  if (!parentChanged.ok) {
    assert.equal(parentChanged.code, 'folder-invalid');
    assert.equal(parentChanged.reason, 'parent-changed');
  }
  assert.equal(fs.existsSync(missing), false);

  const fixture2 = await makeFixture();
  const first2 = path.join(fixture2.storage, 'one');
  const missing2 = path.join(first2, 'two');
  const options2 = { folder: missing2, protectedRoots: fixture2.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview2 = await validateBackupFolder(options2);
  assert.equal(preview2.ok, false);
  if (preview2.ok) return;
  assert.equal(preview2.code, 'folder-missing');
  const originalMkdir = fs.mkdirSync as (target: fs.PathLike, opts?: fs.MakeDirectoryOptions) => string | undefined;
  const mutableFs2 = fs as unknown as { mkdirSync: typeof fs.mkdirSync };
  let injected = false;
  mutableFs2.mkdirSync = ((target: fs.PathLike, mkdirOptions?: fs.MakeDirectoryOptions) => {
    const result = originalMkdir.call(fs, target, mkdirOptions);
    if (!injected && String(target) === first2) {
      injected = true;
      originalMkdir.call(fs, path.join(first2, '.git'));
    }
    return result;
  }) as typeof fs.mkdirSync;
  let checkoutDuring;
  try {
    checkoutDuring = await confirmBackupFolderCreation(preview2, options2);
  } finally {
    mutableFs2.mkdirSync = originalMkdir as typeof fs.mkdirSync;
  }
  assert.equal(injected, true);
  assert.equal(checkoutDuring.ok, false);
  if (!checkoutDuring.ok) assert.equal(checkoutDuring.code, 'checkout-refused');
  assert.equal(fs.existsSync(missing2), false);
});

test('confirmation validates current protected roots before mkdir and keeps the previewed path', async () => {
  const fixture = await makeFixture();
  const first = path.join(fixture.storage, 'one');
  const missing = path.join(first, 'two');
  const options = { folder: missing, protectedRoots: fixture.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview = await validateBackupFolder(options);
  assert.equal(preview.ok, false);
  if (preview.ok) return;
  assert.equal(preview.code, 'folder-missing');
  const invalidRoots = await confirmBackupFolderCreation(preview, {
    confirmCreate: true,
    protectedRoots: {} as never,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(invalidRoots.ok, false);
  if (!invalidRoots.ok) {
    assert.equal(invalidRoots.code, 'folder-invalid');
    assert.equal(invalidRoots.reason, 'invalid-root');
  }
  assert.equal(fs.existsSync(first), false);

  const fixture2 = await makeFixture();
  const missing2 = path.join(fixture2.storage, 'new-backup');
  const other = path.join(fixture2.storage, 'other-backup');
  const options2 = { folder: missing2, protectedRoots: fixture2.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview2 = await validateBackupFolder(options2);
  assert.equal(preview2.ok, false);
  if (preview2.ok) return;
  assert.equal(preview2.code, 'folder-missing');
  const widened = { ...options2, folder: other };
  const created = await confirmBackupFolderCreation(preview2, widened);
  assert.equal(created.ok, true);
  assert.equal(fs.existsSync(missing2), true);
  assert.equal(fs.existsSync(other), false);
});

test('confirmation accepts a missing folder named with a leading double dot', async () => {
  const fixture = await makeFixture();
  const odd = path.join(fixture.storage, '..backup');
  const options = { folder: odd, protectedRoots: fixture.roots, sameDiskProbe: notSameDisk, confirmCreate: true };
  const preview = await validateBackupFolder(options);
  assert.equal(preview.ok, false);
  if (preview.ok) return;
  assert.equal(preview.code, 'folder-missing');
  const created = await confirmBackupFolderCreation(preview, options);
  assert.equal(created.ok, true);
  assert.equal(fs.existsSync(odd), true);
});

test('missing folder is refused when its nearest existing parent is inside a checkout or overlaps protected roots', async () => {
  const fixture = await makeFixture();
  const repo = path.join(fixture.base, 'repo');
  await mkdir(path.join(repo, '.git'), { recursive: true });
  const insideRepo = path.join(repo, 'missing', 'nested');
  const checkoutResult = await validateBackupFolder({
    folder: insideRepo,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(checkoutResult.ok, false);
  if (!checkoutResult.ok) assert.equal(checkoutResult.code, 'checkout-refused');
  assert.equal(fs.existsSync(insideRepo), false);

  const createInCheckout = await createConfirmedBackupFolder({
    folder: insideRepo,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
    confirmCreate: true,
  });
  assert.equal(createInCheckout.ok, false);
  if (!createInCheckout.ok) assert.equal(createInCheckout.code, 'checkout-refused');
  assert.equal(fs.existsSync(insideRepo), false);

  const missingInBots = path.join(fixture.bots, 'new-backup');
  const botsResult = await validateBackupFolder({
    folder: missingInBots,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(botsResult.ok, false);
  if (!botsResult.ok) {
    assert.equal(botsResult.code, 'folder-invalid');
    assert.equal(botsResult.reason, 'acl-capability-unavailable');
  }
  assert.equal(fs.existsSync(missingInBots), false);

  const missingInCheckout = path.join(fixture.checkout, 'new-backup');
  const protectedCheckoutResult = await validateBackupFolder({
    folder: missingInCheckout,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(protectedCheckoutResult.ok, false);
  if (!protectedCheckoutResult.ok) {
    assert.equal(protectedCheckoutResult.code, 'folder-invalid');
    assert.equal(protectedCheckoutResult.reason, 'acl-capability-unavailable');
  }
  assert.equal(fs.existsSync(missingInCheckout), false);
});

test('folder inside any Git checkout is refused, including a folder that became a checkout', async () => {
  const fixture = await makeFixture();
  const dirRepo = path.join(fixture.base, 'dir-repo');
  const dirRepoFolder = path.join(dirRepo, 'nested', 'backup');
  await mkdir(path.join(dirRepo, '.git'), { recursive: true });
  await mkdir(dirRepoFolder, { recursive: true });
  const inDirCheckout = await validateBackupFolder({
    folder: dirRepoFolder,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(inDirCheckout.ok, false);
  if (!inDirCheckout.ok) assert.equal(inDirCheckout.code, 'checkout-refused');

  const fileRepo = path.join(fixture.base, 'file-repo');
  await mkdir(fileRepo, { recursive: true });
  await writeFile(path.join(fileRepo, '.git'), 'gitdir: placeholder\n', 'utf8');
  const inFileCheckout = await validateBackupFolder({
    folder: fileRepo,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(inFileCheckout.ok, false);
  if (!inFileCheckout.ok) assert.equal(inFileCheckout.code, 'checkout-refused');

  const becomes = path.join(fixture.storage, 'becomes-checkout');
  await mkdir(becomes, { recursive: true });
  const before = await validateBackupFolder({
    folder: becomes,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(before.ok, true);
  await mkdir(path.join(becomes, '.git'), { recursive: true });
  const after = await validateBackupFolder({
    folder: becomes,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(after.ok, false);
  if (!after.ok) assert.equal(after.code, 'checkout-refused');
});

test('folder containing an unrelated checkout outside protected roots is allowed', async () => {
  const fixture = await makeFixture();
  const container = path.join(fixture.storage, 'container');
  await mkdir(path.join(container, 'unrelated', '.git'), { recursive: true });
  const result = await validateBackupFolder({
    folder: container,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.code, 'ok');
});

test('overlap with protected roots is refused in both directions', async () => {
  const fixture = await makeFixture();
  const botHome = await validateBackupFolder({
    folder: fixture.bots,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(botHome.ok, false);
  if (!botHome.ok) {
    assert.equal(botHome.code, 'folder-invalid');
    assert.equal(botHome.reason, 'acl-capability-unavailable');
  }

  const sharedChild = path.join(fixture.shared, 'nested');
  await mkdir(sharedChild, { recursive: true });
  const inShared = await validateBackupFolder({
    folder: sharedChild,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(inShared.ok, false);
  if (!inShared.ok && inShared.code === 'folder-invalid') assert.equal(inShared.reason, 'acl-capability-unavailable');

  const inInstall = path.join(fixture.install, 'nested');
  await mkdir(inInstall, { recursive: true });
  const installResult = await validateBackupFolder({
    folder: inInstall,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(installResult.ok, false);
  if (!installResult.ok && installResult.code === 'folder-invalid') {
    assert.equal(installResult.reason, 'acl-capability-unavailable');
  }

  const inCheckout = path.join(fixture.checkout, 'nested');
  await mkdir(inCheckout, { recursive: true });
  const checkoutResult = await validateBackupFolder({
    folder: inCheckout,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(checkoutResult.ok, false);
  if (!checkoutResult.ok && checkoutResult.code === 'folder-invalid') {
    assert.equal(checkoutResult.reason, 'acl-capability-unavailable');
  }

  const holder = path.join(fixture.storage, 'holder');
  const nestedBot = path.join(holder, 'bot');
  await mkdir(nestedBot, { recursive: true });
  const holderRoots: BackupProtectedRoots = {
    botHomes: [nestedBot],
    install: [fixture.install],
    sharedOrSynced: [],
    checkout: [fixture.checkout],
  };
  const containing = await validateBackupFolder({
    folder: holder,
    protectedRoots: holderRoots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(containing.ok, false);
  if (!containing.ok && containing.code === 'folder-invalid') {
    assert.equal(containing.reason, 'acl-capability-unavailable');
  }
});

test('installed app with no checkout uses the install root as protected checkout', async () => {
  const fixture = await makeFixture();
  const rootsWithoutCheckout: BackupProtectedRoots = {
    botHomes: [fixture.bots],
    install: [fixture.install],
    sharedOrSynced: [fixture.shared],
    checkout: [],
  };
  const valid = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: rootsWithoutCheckout,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.code, 'ok');

  const inInstall = path.join(fixture.install, 'nested');
  await mkdir(inInstall, { recursive: true });
  const refused = await validateBackupFolder({
    folder: inInstall,
    protectedRoots: rootsWithoutCheckout,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.code, 'folder-invalid');
    assert.equal(refused.reason, 'acl-capability-unavailable');
  }
});

test('invalid folders and incomplete protected roots fail closed', async () => {
  const fixture = await makeFixture();
  const cases: Array<{ folder: unknown; reason: string }> = [
    { folder: 'relative-backup-folder', reason: 'not-absolute' },
    { folder: '', reason: 'empty-path' },
    { folder: `${fixture.storage}${path.sep}..${path.sep}escaped`, reason: 'traversal' },
    { folder: '\\\\server\\share\\folder', reason: 'unc-path' },
  ];
  for (const item of cases) {
    const result = await validateBackupFolder({
      folder: item.folder,
      protectedRoots: fixture.roots,
      sameDiskProbe: notSameDisk,
    });
    assert.equal(result.ok, false);
    if (!result.ok && result.code === 'folder-invalid') {
      assert.equal(result.reason, item.reason);
    } else {
      assert.fail('expected folder-invalid');
    }
  }
  const filePath = path.join(fixture.storage, 'not-a-folder.txt');
  await writeFile(filePath, 'test data\n', 'utf8');
  const fileResult = await validateBackupFolder({
    folder: filePath,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(fileResult.ok, false);
  if (!fileResult.ok) assert.equal(fileResult.code, 'folder-invalid');

  const missingSet = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: {} as never,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(missingSet.ok, false);
  if (!missingSet.ok && missingSet.code === 'folder-invalid') {
    assert.equal(missingSet.reason, 'invalid-root');
  }

  const emptyBots = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: { ...fixture.roots, botHomes: [] },
    sameDiskProbe: notSameDisk,
  });
  assert.equal(emptyBots.ok, false);
  if (!emptyBots.ok && emptyBots.code === 'folder-invalid') {
    assert.equal(emptyBots.reason, 'invalid-root');
  }

  const inherited = Object.create({ checkout: [] as string[] }) as Record<string, unknown>;
  inherited.botHomes = fixture.roots.botHomes;
  inherited.install = fixture.roots.install;
  inherited.sharedOrSynced = fixture.roots.sharedOrSynced;
  const inheritedResult = await validateBackupFolder({
    folder: fixture.backup,
    protectedRoots: inherited as unknown as BackupProtectedRoots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(inheritedResult.ok, false);
  if (!inheritedResult.ok && inheritedResult.code === 'folder-invalid') {
    assert.equal(inheritedResult.reason, 'invalid-root');
  }
});

test('resolveBackupFolderForUse returns folder-required for unset, invalid, missing or refused folders', async () => {
  const fixture = await makeFixture();
  const unsetData = await tmpDir();
  const unset = await resolveBackupFolderForUse({
    dataDir: unsetData,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(unset.ok, false);
  if (!unset.ok) {
    assert.equal(unset.code, 'folder-required');
    assert.equal(unset.reason, 'settings-unreadable');
  }

  const emptyData = await tmpDir();
  await writeSettings(emptyData, { schemaVersion: 2 });
  const empty = await resolveBackupFolderForUse({
    dataDir: emptyData,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.code, 'folder-required');
    assert.equal(empty.reason, 'folder-unset');
  }

  const invalidData = await tmpDir();
  await writeSettings(invalidData, { backup: { folder: 'relative-path' } });
  const invalid = await resolveBackupFolderForUse({
    dataDir: invalidData,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.code, 'folder-required');
    assert.equal(invalid.reason, 'folder-invalid');
  }

  const missingFolder = path.join(fixture.storage, 'not-created');
  const missingData = await tmpDir();
  await writeSettings(missingData, { backup: { folder: missingFolder } });
  const missing = await resolveBackupFolderForUse({
    dataDir: missingData,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'folder-required');
    assert.equal(missing.reason, 'folder-missing');
  }
  assert.equal(fs.existsSync(missingFolder), false);

  const repo = path.join(fixture.base, 'repo');
  const repoFolder = path.join(repo, 'folder');
  await mkdir(path.join(repo, '.git'), { recursive: true });
  await mkdir(repoFolder, { recursive: true });
  const checkoutData = await tmpDir();
  await writeSettings(checkoutData, { backup: { folder: repoFolder } });
  const checkout = await resolveBackupFolderForUse({
    dataDir: checkoutData,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(checkout.ok, false);
  if (!checkout.ok) {
    assert.equal(checkout.code, 'folder-required');
    assert.equal(checkout.reason, 'checkout-refused');
  }
});

test('resolveBackupFolderForUse accepts a confirmed different disk and rejects same or unavailable disk', async () => {
  const fixture = await makeFixture();
  const dataDir = await tmpDir();
  await writeSettings(dataDir, { backup: { folder: fixture.backup } });
  const result = await resolveBackupFolderForUse({
    dataDir,
    protectedRoots: fixture.roots,
    sameDiskProbe: notSameDisk,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.folder, fixture.backup);
  assert.equal(result.root, fs.realpathSync(fixture.backup));
  assert.equal(result.capability.root, fs.realpathSync(fixture.backup));
  assert.deepEqual(result.warnings, []);

  const same = await resolveBackupFolderForUse({
    dataDir,
    protectedRoots: fixture.roots,
    sameDiskProbe: () => true,
  });
  assert.equal(same.ok, false);
  if (!same.ok) {
    assert.equal(same.code, 'folder-required');
    assert.equal(same.reason, 'same-physical-disk');
  }

  const unavailable = await resolveBackupFolderForUse({
    dataDir,
    protectedRoots: fixture.roots,
    sameDiskProbe: () => Promise.reject(new Error('probe rejected')),
  });
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.equal(unavailable.code, 'folder-required');
    assert.equal(unavailable.reason, 'disk-probe-unavailable');
  }
});

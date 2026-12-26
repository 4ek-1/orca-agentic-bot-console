// P3 fix round 14, chunk B1 (finding 5 / L-C): the portable backup artifact
// must not carry a profile UUID in any hex casing through any field, including
// structured values that the shared Legacy editor contract copies verbatim.
//
// These tests cover the three stored-field shapes the review named: a profile
// UUID stored as a blocklist rule id, a UUID embedded in a PC-only source path,
// and a UUID embedded in an owner-entered reason. Each export is requested once
// as the direct PC owner (session cookie) and once as a paired remote device
// (proxy headers + bearer pass), because the PC export keeps source paths while
// the paired export drops them.

import { afterEach, test } from 'node:test';
import { saveProfileForFixture } from './store-test-support';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store, defaultProfile } from './store';
import { createServerV2 } from './server-v2';
import { opaqueDisplayId } from './oabc-live-read';
import { saveDepartmentsConfig, type DepartmentsConfig } from './adapters/departments';
import type { CliRunner } from './adapters/orca-cli';
import type { DepartmentProfile } from './types';

const PASSWORD = 'correct-horse-battery';
const dirs: string[] = [];
const servers: Server[] = [];
const proxyHeaders = {
  'x-forwarded-host': 'test-node.example.ts.net',
  'x-forwarded-proto': 'https',
  'x-forwarded-for': '198.51.100.10',
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeRunner(): CliRunner {
  return async (file, args) => {
    if (file === 'orca') return { stdout: JSON.stringify({ ok: true, result: { bots: [] } }), stderr: '' };
    if (file === 'tailscale') {
      if (args[0] === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'test-node.example.ts.net.' } }),
          stderr: '',
        };
      }
      if ((args[0] === 'serve' || args[0] === 'funnel') && args.includes('status')) return { stdout: '{}', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (file === 'cloudflared') throw new Error('cloudflared is not installed');
    throw new Error(`unexpected command in test: ${file}`);
  };
}

async function tempStore(): Promise<Store> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-console-14b1-'));
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  return store;
}

async function setRemoteMode(store: Store): Promise<void> {
  const settings = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...settings.remoteAccess,
      mode: 'tailscale-funnel',
      tailscaleFunnel: { url: 'https://test-node.example.ts.net' },
      tailscaleServe: { url: 'https://test-node.example.ts.net' },
    },
  });
}

async function setupPassword(base: string): Promise<string> {
  const response = await fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function pairPhone(base: string, desktopCookie: string, name: string): Promise<string> {
  const pairing = await (await fetch(`${base}/api/pairing/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: desktopCookie },
    body: '{}',
  })).json() as { code: string };
  const redeemed = await fetch(`${base}/api/pairing/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...proxyHeaders },
    body: JSON.stringify({ code: pairing.code, deviceName: name }),
  });
  assert.equal(redeemed.status, 200);
  return ((await redeemed.json()) as { token: string }).token;
}

async function start(store: Store): Promise<string> {
  const server = createServerV2(store, { publicDir: path.resolve('public'), cliRunner: fakeRunner() });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function exportBoth(store: Store): Promise<{ pc: string; paired: string }> {
  await setRemoteMode(store);
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Invoice phone');
  const pc = await fetch(`${base}/api/backup/export`, { headers: { cookie: desktop } });
  assert.equal(pc.status, 200);
  const paired = await fetch(`${base}/api/backup/export`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
  });
  assert.equal(paired.status, 200);
  return { pc: await pc.text(), paired: await paired.text() };
}

function departmentWithGuardPercent(guardPercent: number): DepartmentProfile {
  return {
    workers: [],
    reviewersEnabled: false,
    reviewers: [],
    escalation: {
      enabled: true, failThreshold: 2, strategy: 'increase_effort', maxEffort: 'high',
      escalationWorkers: [], returnToDesignOnFailure: true,
    },
    coordinatorFallback: false,
    swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: guardPercent },
    autoPick: { enabled: false },
    blocked: [],
  };
}

function assertNoProfileUuid(text: string, profileId: string, where: string): void {
  assert.equal(
    text.toLowerCase().includes(profileId.toLowerCase()),
    false,
    `${where} export never carries any hex casing of the profile UUID: ${profileId}`,
  );
}

test('P3-14B1 L-C: a profile UUID stored as a blocklist rule id is opaque in PC and paired export', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Rule id profile', ['Engineering']));
  const mixedCaseId = profile.id.toUpperCase();
  const opaqueId = opaqueDisplayId(profile.id, 'prof');
  await saveProfileForFixture(store, {
    ...profile,
    blocked: [{ id: mixedCaseId, provider: 'x', model: '*', effort: '*' }],
  });
  await store.setActive({ ...profile, blocked: [{ id: mixedCaseId, provider: 'x', model: '*', effort: '*' }] });
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [{ id: mixedCaseId, provider: 'x', model: '*', effort: '*', reason: 'owner rule' }],
  });

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    assertNoProfileUuid(text, profile.id, where);
    const backup = JSON.parse(text) as any;
    assert.equal(backup.settings.globalBlocked[0].id, opaqueId, `${where} settings blocklist rule id is opaque`);
    assert.equal(backup.profiles[0].blocked[0].id, opaqueId, `${where} profile blocklist rule id is opaque`);
    assert.equal(backup.profiles[0].id, opaqueId, `${where} profile id is opaque`);
    assert.equal(backup.activeProfile.id, opaqueId, `${where} active profile id is opaque`);
    assert.equal(backup.activeProfile.blocked[0].id, opaqueId, `${where} active blocklist rule id is opaque`);
  }
});

test('P3-14B1 L-C: a profile UUID embedded in a source path is opaque in PC export and absent from paired export', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Source path profile', ['Engineering']));
  await store.setActive(profile);
  const mixedCaseId = profile.id.toUpperCase();
  const opaqueId = opaqueDisplayId(profile.id, 'prof');
  const uuidDir = path.join(store.root, mixedCaseId);
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    optionsPath: path.join(uuidDir, 'departments.json'),
    sundayThresholdsPath: path.join(uuidDir, 'thresholds.json'),
    sundayLatestReadingPath: path.join(uuidDir, 'readings', 'latest.json'),
  });

  const { pc, paired } = await exportBoth(store);
  assertNoProfileUuid(pc, profile.id, 'PC');
  assertNoProfileUuid(paired, profile.id, 'paired');
  const pcBackup = JSON.parse(pc) as any;
  assert.equal(pcBackup.settings.optionsPath.includes(opaqueId), true, 'the PC source path keeps the opaque reference');
  assert.equal(pcBackup.settings.sundayThresholdsPath.includes(mixedCaseId), false);
  assert.equal(pcBackup.activeProfile.sources.optionsPath.includes(opaqueId), true,
    'the active source provenance uses the same opaque reference');
  const pairedBackup = JSON.parse(paired) as any;
  assert.equal(Object.prototype.hasOwnProperty.call(pairedBackup.settings, 'optionsPath'), false,
    'the paired export still drops source paths');
});

test('P3-14B1 L-C: a profile UUID embedded in a reason is opaque in PC and paired export', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Reason profile', ['Engineering']));
  await store.setActive(profile);
  const mixedCaseId = profile.id.toUpperCase();
  const opaqueId = opaqueDisplayId(profile.id, 'prof');
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [{
      id: 'blk-reason',
      provider: 'x',
      model: '*',
      effort: '*',
      reason: `owner typed ${mixedCaseId} into the reason`,
    }],
  });
  await store.setActive(profile);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    assertNoProfileUuid(text, profile.id, where);
    const backup = JSON.parse(text) as any;
    assert.equal(backup.settings.globalBlocked[0].reason.includes(opaqueId), true,
      `${where} reason uses the same opaque projection`);
    assert.equal(backup.settings.globalBlocked[0].id, 'blk-reason', 'a non-UUID rule id still round-trips');
  }
});

test('P3-14B2 L-C: a department key equal to a profile UUID and its own opaque value stay distinct in PC and paired export', async () => {
  const store = await tempStore();
  const created = await saveProfileForFixture(store, defaultProfile('Department key profile', []));
  const rawKey = created.id.toUpperCase();
  const opaqueKey = opaqueDisplayId(created.id, 'prof');
  const profile = await saveProfileForFixture(store, {
    ...created,
    departments: {
      [rawKey]: {
        workers: [], reviewersEnabled: false, reviewers: [],
        escalation: {
          enabled: true, failThreshold: 2, strategy: 'increase_effort', maxEffort: 'high',
          escalationWorkers: [], returnToDesignOnFailure: true,
        },
        coordinatorFallback: false,
        swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
        autoPick: { enabled: false },
        blocked: [],
      },
      [opaqueKey]: {
        workers: [], reviewersEnabled: false, reviewers: [],
        escalation: {
          enabled: true, failThreshold: 2, strategy: 'increase_effort', maxEffort: 'high',
          escalationWorkers: [], returnToDesignOnFailure: true,
        },
        coordinatorFallback: false,
        swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
        autoPick: { enabled: false },
        blocked: [],
      },
    },
  });
  await store.setActive(profile);
  const config: DepartmentsConfig = {
    version: 1,
    hidden: [rawKey, opaqueKey],
    overrides: {
      [rawKey]: { label: 'UUID department' },
      [opaqueKey]: { label: 'Opaque department' },
    },
    custom: [
      { key: rawKey, label: 'UUID department' },
      { key: opaqueKey, label: 'Opaque department' },
    ],
    discoveredBotsCache: null,
  };
  await saveDepartmentsConfig(path.join(store.root, 'departments-config.json'), config);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    assertNoProfileUuid(text, created.id, where);
    const backup = JSON.parse(text) as any;
    const customKeys = backup.departmentsConfig.custom.map((entry: any) => entry.key);
    assert.equal(customKeys.length, 2, `${where} keeps both custom departments`);
    assert.equal(new Set(customKeys).size, 2, `${where} projected department keys never collide`);
    assert.equal(customKeys.includes(opaqueKey), true, `${where} keeps the pre-existing opaque key`);
    assert.equal(customKeys.some((key: string) => key.startsWith(`${opaqueKey}_`)), true,
      `${where} gives the projected UUID key a deterministic distinct value`);
    assert.deepEqual(Object.keys(backup.departmentsConfig.overrides).sort(), [...customKeys].sort(),
      `${where} override keys follow the department key mapping`);
    assert.deepEqual([...backup.departmentsConfig.hidden].sort(), [...customKeys].sort(),
      `${where} hidden references follow the department key mapping`);
    assert.deepEqual(Object.keys(backup.profiles[0].departments).sort(), [...customKeys].sort(),
      `${where} saved profile department keys follow the department key mapping`);
    assert.deepEqual(Object.keys(backup.activeProfile.departments).sort(), [...customKeys].sort(),
      `${where} active profile department keys follow the department key mapping`);
  }
});

test('P3-14B2 L-C: backup export leaves UUID-shaped values unrelated to any profile byte-for-byte', async () => {
  const store = await tempStore();
  await saveProfileForFixture(store, defaultProfile('Scoped uuid profile', ['Engineering']));
  const unrelated = '0b9d5c1e-2f3a-4b5c-8d7e-9f0011223344';
  const truncated = unrelated.slice(0, 35);
  const longerHex = `${unrelated}ffff`;
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [{
      id: truncated,
      provider: unrelated,
      model: longerHex,
      effort: '*',
    }],
  });

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    assert.deepEqual(backup.settings.globalBlocked[0], {
      id: truncated,
      provider: unrelated,
      model: longerHex,
      effort: '*',
    }, `${where} leaves unrelated UUID-shaped structured values byte-for-byte`);
    assert.equal(text.includes(unrelated), true, `${where} keeps the unrelated UUID`);
    assert.equal(text.includes(truncated), true, `${where} keeps the truncated UUID-like rule id`);
    assert.equal(text.includes(longerHex), true, `${where} keeps the longer hex string`);
  }
});

test('P3-14B L2: an exported profile UUID masks only complete tokens and longer hex values stay byte-for-byte', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Token boundary profile', ['Engineering']));
  await store.setActive(profile);
  const id = profile.id.toLowerCase();
  const upperId = id.toUpperCase();
  const opaqueId = opaqueDisplayId(id, 'prof');
  // The registered UUID is only a substring of each of these longer hex
  // tokens, so the documented contract keeps the whole value byte-for-byte.
  const trailingHex = `${id}f`;
  const leadingHex = `a${id}`;
  const bothHex = `0${upperId}9`;
  // A non-hex character on either side makes it a complete UUID token.
  const prefixed = `x${id}`;
  const suffixed = `${id}z`;
  // A truncated UUID is not a complete token and must stay byte-for-byte.
  const truncated = id.slice(0, 35);
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [
      { id: trailingHex, provider: leadingHex, model: bothHex, effort: '*' },
      {
        id: prefixed,
        provider: suffixed,
        model: truncated,
        effort: '*',
        reason: `owner typed ${upperId} in the reason`,
      },
    ],
  });
  await store.setActive(profile);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    const [longerHex, completeToken] = backup.settings.globalBlocked;
    assert.equal(longerHex.id, trailingHex,
      `${where} keeps a registered UUID followed by a hex digit byte-for-byte`);
    assert.equal(longerHex.provider, leadingHex,
      `${where} keeps a registered UUID preceded by a hex digit byte-for-byte`);
    assert.equal(longerHex.model, bothHex,
      `${where} keeps a registered UUID between hex digits byte-for-byte`);
    assert.equal(text.includes(leadingHex), true, `${where} keeps the leading-hex value`);
    assert.equal(text.includes(trailingHex), true, `${where} keeps the trailing-hex value`);
    assert.equal(text.includes(bothHex), true, `${where} keeps the both-sides-hex value`);

    assert.equal(completeToken.id, `x${opaqueId}`,
      `${where} masks a UUID after a non-hex prefix`);
    assert.equal(completeToken.provider, `${opaqueId}z`,
      `${where} masks a UUID before a non-hex suffix`);
    assert.equal(completeToken.model, truncated, `${where} keeps a truncated UUID byte-for-byte`);
    assert.equal(completeToken.reason.includes(opaqueId), true,
      `${where} masks a complete UUID embedded in a reason`);
    assert.equal(completeToken.reason.toLowerCase().includes(id), false,
      `${where} reason never carries the raw profile UUID`);
    assert.equal(text.includes(prefixed), false, `${where} never echoes the prefixed raw UUID`);
    assert.equal(text.includes(suffixed), false, `${where} never echoes the suffixed raw UUID`);
  }
});

test('P3-14B L2: a blocklist reason masks a complete UUID but keeps a longer hex token byte-for-byte', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Reason token profile', ['Engineering']));
  await store.setActive(profile);
  const id = profile.id.toLowerCase();
  const upperId = id.toUpperCase();
  const opaqueId = opaqueDisplayId(id, 'prof');
  // A registered UUID glued to another hex character is only a substring of a
  // longer hex token; reason sanitization must keep the whole token intact.
  const longerHexReason = `support log ${id}f stayed unchanged`;
  // A complete UUID token in ordinary prose is still opaque on every export.
  const proseReason = `owner typed ${upperId} into the reason`;
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [
      { id: 'blk-longer-hex', provider: 'x', model: '*', effort: '*', reason: longerHexReason },
      { id: 'blk-prose-uuid', provider: 'x', model: '*', effort: '*', reason: proseReason },
    ],
  });
  await store.setActive(profile);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    const [longerHexRule, proseRule] = backup.settings.globalBlocked;
    assert.equal(longerHexRule.reason, longerHexReason,
      `${where} keeps a longer hex token in a blocklist reason byte-for-byte`);
    assert.equal(proseRule.reason, `owner typed ${opaqueId} into the reason`,
      `${where} masks a complete UUID embedded in ordinary prose`);
    assert.equal(proseRule.reason.toLowerCase().includes(id), false,
      `${where} prose reason never carries the raw profile UUID`);
    assert.equal(text.includes(longerHexReason), true, `${where} keeps the longer-hex reason value`);
    assert.equal(text.includes(proseReason), false, `${where} never echoes the raw prose reason`);
  }
});

test('P3-14B L2: a UUID-shaped profile display name is scrubbed from a reason as an ordinary identifier', async () => {
  const store = await tempStore();
  const created = await saveProfileForFixture(store, defaultProfile('UUID-shaped name profile', []));
  // This UUID-shaped value is a display name, not a saved/active profile UUID,
  // so free-text redaction must keep the plain-substring behavior even when the
  // name is glued to hexadecimal characters.
  const displayName = 'aaaaaaaa-1111-4bbb-8ccc-dddddddddddd';
  const profile = await saveProfileForFixture(store, { ...created, name: displayName });
  await store.setActive(profile);
  const opaqueName = `Profile (${opaqueDisplayId(created.id, 'prof')})`;
  const reason = `support log 0${displayName}9 stays owner text`;
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [{ id: 'blk-uuid-name', provider: 'x', model: '*', effort: '*', reason }],
  });

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    assert.equal(backup.settings.globalBlocked[0].reason, `support log 0${opaqueName}9 stays owner text`,
      `${where} scrubs a UUID-shaped display name embedded in a reason`);
    assert.equal(backup.settings.globalBlocked[0].reason.includes(displayName), false,
      `${where} never echoes the UUID-shaped display name`);
    assert.equal(text.includes(displayName), false, `${where} export never carries the UUID-shaped display name`);
  }
});

test('P3-14B L2: a department key equal to the actual profile UUID never shadows the profile reason marker', async () => {
  const store = await tempStore();
  const created = await saveProfileForFixture(store, defaultProfile('Department shadow profile', []));
  const id = created.id.toLowerCase();
  const upperId = id.toUpperCase();
  const opaqueId = opaqueDisplayId(id, 'prof');
  const profile = await saveProfileForFixture(store, {
    ...created,
    // Registering the department key first must not turn the actual profile
    // UUID into a generic department identifier for reason sanitization.
    departments: { [id]: departmentWithGuardPercent(31) },
  });
  await store.setActive(profile);
  const longerHexReason = `support log a${upperId}9 stayed unchanged`;
  const proseReason = `owner typed ${upperId} into the reason`;
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [
      { id: 'blk-dept-longer-hex', provider: 'x', model: '*', effort: '*', reason: longerHexReason },
      { id: 'blk-dept-prose-uuid', provider: 'x', model: '*', effort: '*', reason: proseReason },
    ],
  });

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    const [longerHexRule, proseRule] = backup.settings.globalBlocked;
    assert.equal(longerHexRule.reason, longerHexReason,
      `${where} keeps an uppercase actual UUID adjacent to a hex digit byte-for-byte`);
    assert.equal(proseRule.reason, `owner typed ${opaqueId} into the reason`,
      `${where} a same-spelling department key does not shadow the profile marker`);
    assert.equal(proseRule.reason.includes(opaqueId), true,
      `${where} a complete actual UUID uses the profile projection`);
    assert.equal(proseRule.reason.includes(opaqueId.replace('prof_', 'dept_')), false,
      `${where} a complete actual UUID never uses the department projection`);
  }
});

test('P3-14B L2: paired live state keeps substring redaction while backups keep a longer hex reason byte-for-byte', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Live state token profile', []));
  await store.setActive(profile);
  const id = profile.id.toLowerCase();
  const upperId = id.toUpperCase();
  const opaqueId = opaqueDisplayId(id, 'prof');
  // A real profile UUID glued to another hex character is one longer hex token.
  // Live `/api/state` keeps the foundation's unrestricted substring matcher, so
  // it still redacts the raw UUID; the portable artifact preserves it.
  const longerHexReason = `support log a${upperId}9 stayed unchanged`;
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [
      { id: 'blk-live-longer-hex', provider: 'x', model: '*', effort: '*', reason: longerHexReason },
    ],
  });

  await setRemoteMode(store);
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'State phone');

  const live = await fetch(`${base}/api/state`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
  });
  assert.equal(live.status, 200);
  const liveText = await live.text();
  const liveState = JSON.parse(liveText) as any;
  assert.equal(liveState.settings.globalBlocked[0].reason.includes(opaqueId), true,
    'paired live state still projects the raw profile UUID');
  assert.equal(liveState.settings.globalBlocked[0].reason.toLowerCase().includes(id), false,
    'paired live state redacts the raw profile UUID even inside a longer hex token');
  assert.equal(liveText.includes(longerHexReason), false,
    'paired live state never echoes the longer hex reason');

  const pc = await fetch(`${base}/api/backup/export`, { headers: { cookie: desktop } });
  assert.equal(pc.status, 200);
  const paired = await fetch(`${base}/api/backup/export`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
  });
  assert.equal(paired.status, 200);
  for (const [where, text] of [['PC', await pc.text()], ['paired', await paired.text()]] as const) {
    const backup = JSON.parse(text) as any;
    assert.equal(backup.settings.globalBlocked[0].reason, longerHexReason,
      `${where} backup keeps the longer hex reason byte-for-byte`);
  }
});

test('P3-14B3 L-C: five stored departments survive with distinct export keys and correct references in PC and paired export', async () => {
  const store = await tempStore();
  const oldAlpha = 'legacy-alpha-team';
  const oldBeta = 'legacy-beta-team';
  const custom = 'custom-qa';
  const alphaOpaque = opaqueDisplayId(oldAlpha, 'dept');
  const betaOpaque = opaqueDisplayId(oldBeta, 'dept');
  const created = await saveProfileForFixture(store, defaultProfile('Five department profile', []));
  const departments: Record<string, DepartmentProfile> = {
    [oldAlpha]: departmentWithGuardPercent(11),
    [oldBeta]: departmentWithGuardPercent(12),
    [custom]: departmentWithGuardPercent(13),
    [alphaOpaque]: departmentWithGuardPercent(14),
    [betaOpaque]: departmentWithGuardPercent(15),
  };
  const profile = await saveProfileForFixture(store, { ...created, departments });
  await store.setActive(profile);
  const allRaw = [oldAlpha, oldBeta, custom, alphaOpaque, betaOpaque];
  const config: DepartmentsConfig = {
    version: 1,
    hidden: allRaw,
    overrides: Object.fromEntries(allRaw.map((key) => [key, { label: 'Hidden department' }])),
    custom: [
      { key: custom, label: 'Custom QA' },
      { key: alphaOpaque, label: 'Alpha opaque' },
      { key: betaOpaque, label: 'Beta opaque' },
    ],
    discoveredBotsCache: null,
  };
  await saveDepartmentsConfig(path.join(store.root, 'departments-config.json'), config);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    for (const [mapName, map] of [
      ['saved profile', backup.profiles[0].departments],
      ['active profile', backup.activeProfile.departments],
    ] as const) {
      const keys = Object.keys(map);
      assert.equal(keys.length, 5, `${where} ${mapName} keeps all five departments`);
      assert.equal(new Set(keys).size, 5, `${where} ${mapName} uses five distinct keys`);
      const counts = keys.map((key) => map[key].swarm.quotaGuardMinRemainingPercent).sort((left, right) => left - right);
      assert.deepEqual(counts, [11, 12, 13, 14, 15], `${where} ${mapName} keeps every department record`);
      assert.equal(map[custom].swarm.quotaGuardMinRemainingPercent, 13, `${where} ${mapName} custom reference points at its record`);
      assert.equal(map[alphaOpaque].swarm.quotaGuardMinRemainingPercent, 14, `${where} ${mapName} alpha opaque key points at its record`);
      assert.equal(map[betaOpaque].swarm.quotaGuardMinRemainingPercent, 15, `${where} ${mapName} beta opaque key points at its record`);
      const oldAlphaKey = keys.find((key) => key.startsWith(`${alphaOpaque}_`));
      const oldBetaKey = keys.find((key) => key.startsWith(`${betaOpaque}_`));
      assert.ok(oldAlphaKey, `${where} ${mapName} keeps the legacy alpha department under a distinct key`);
      assert.ok(oldBetaKey, `${where} ${mapName} keeps the legacy beta department under a distinct key`);
      assert.equal(map[oldAlphaKey!].swarm.quotaGuardMinRemainingPercent, 11, `${where} ${mapName} legacy alpha record survives`);
      assert.equal(map[oldBetaKey!].swarm.quotaGuardMinRemainingPercent, 12, `${where} ${mapName} legacy beta record survives`);
    }
    const profileKeys = Object.keys(backup.profiles[0].departments);
    assert.deepEqual(
      backup.departmentsConfig.custom.map((entry: any) => entry.key),
      [custom, alphaOpaque, betaOpaque],
      `${where} custom references stay on the custom records`,
    );
    assert.deepEqual([...backup.departmentsConfig.hidden].sort(), [...profileKeys].sort(),
      `${where} hidden references use the same allocation`);
    assert.deepEqual(Object.keys(backup.departmentsConfig.overrides).sort(), [...profileKeys].sort(),
      `${where} override references use the same allocation`);
    assert.deepEqual(Object.keys(backup.activeProfile.departments).sort(), [...profileKeys].sort(),
      `${where} active references use the same allocation`);
  }
});

test('P3-14B4 L-C: an empty stored department key is collision-safe in PC and paired export', async () => {
  const store = await tempStore();
  const emptyOpaque = opaqueDisplayId('', 'dept');
  const created = await saveProfileForFixture(store, defaultProfile('Empty key profile', []));
  // The store accepts an empty department key (and a whitespace-only key);
  // both must take part in the export allocation like any other identity.
  const departments: Record<string, DepartmentProfile> = {
    '': departmentWithGuardPercent(21),
    '   ': departmentWithGuardPercent(22),
    [emptyOpaque]: departmentWithGuardPercent(23),
  };
  const profile = await saveProfileForFixture(store, { ...created, departments });
  await store.setActive(profile);
  const config: DepartmentsConfig = {
    version: 1,
    hidden: [emptyOpaque],
    overrides: {
      '': { label: 'Empty key' },
      '   ': { label: 'Whitespace key' },
      [emptyOpaque]: { label: 'Generated key' },
    },
    custom: [{ key: emptyOpaque, label: 'Generated key' }],
    discoveredBotsCache: null,
  };
  await saveDepartmentsConfig(path.join(store.root, 'departments-config.json'), config);

  const { pc, paired } = await exportBoth(store);
  for (const [where, text] of [['PC', pc], ['paired', paired]] as const) {
    const backup = JSON.parse(text) as any;
    for (const [mapName, map] of [
      ['saved profile', backup.profiles[0].departments],
      ['active profile', backup.activeProfile.departments],
    ] as const) {
      const keys = Object.keys(map);
      assert.equal(keys.length, 3, `${where} ${mapName} keeps the empty, whitespace and generated keys`);
      assert.equal(new Set(keys).size, 3, `${where} ${mapName} uses three distinct keys`);
      const guards = keys.map((key) => map[key].swarm.quotaGuardMinRemainingPercent).sort((left, right) => left - right);
      assert.deepEqual(guards, [21, 22, 23], `${where} ${mapName} keeps every department record`);
      assert.equal(map[emptyOpaque].swarm.quotaGuardMinRemainingPercent, 23,
        `${where} ${mapName} keeps the custom department that owns the generated value`);
      const emptyKey = keys.find((key) => key.startsWith(`${emptyOpaque}_`));
      assert.ok(emptyKey, `${where} ${mapName} gives the empty key a distinct collision-safe value`);
      assert.equal(map[emptyKey!].swarm.quotaGuardMinRemainingPercent, 21,
        `${where} ${mapName} keeps the record stored under the empty key`);
      const whitespaceKey = keys.find((key) => key !== emptyOpaque && key !== emptyKey);
      assert.ok(whitespaceKey, `${where} ${mapName} keeps the whitespace-only key`);
      assert.equal(map[whitespaceKey!].swarm.quotaGuardMinRemainingPercent, 22,
        `${where} ${mapName} keeps the record stored under the whitespace key`);
    }
    const profileKeys = Object.keys(backup.profiles[0].departments);
    assert.deepEqual(backup.departmentsConfig.custom.map((entry: any) => entry.key), [emptyOpaque]);
    assert.deepEqual([...backup.departmentsConfig.hidden].sort(), [emptyOpaque]);
    assert.deepEqual(Object.keys(backup.departmentsConfig.overrides).sort(), [...profileKeys].sort(),
      `${where} override references include the empty and whitespace keys`);
  }
});


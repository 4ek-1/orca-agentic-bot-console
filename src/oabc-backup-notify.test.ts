import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  BACKUP_EVENT_RING_LIMIT,
  BACKUP_NOTIFY_FALLBACK_CODE,
  BACKUP_NOTIFY_FALLBACK_DUE_KEY,
  BackupNotifySink,
  readBackupWindowsNotificationsSetting,
  type BackupEventInput,
  type BackupNotification,
} from './oabc-backup-notify';

const localRequire = createRequire(__filename);

function fixedClock(start = '2026-12-21T03:00:00.000Z'): () => Date {
  let tick = 0;
  return () => new Date(Date.parse(start) + tick++ * 1000);
}

function knownBots(...ids: string[]): (botId: string) => boolean {
  const known = new Set(ids);
  return (botId) => known.has(botId);
}

test('bounded event ring keeps the newest events in recording order', () => {
  const sink = new BackupNotifySink({ maxEvents: 3, now: fixedClock() });
  for (let index = 1; index <= 5; index += 1) {
    const kind = index % 2 === 0 ? 'incomplete' : 'failed';
    sink.record({ kind, dueKey: `2026-12-2${index}`, code: kind === 'failed' ? 'pack-failed' : 'pack-partial' });
  }
  const status = sink.status();
  assert.deepEqual(status.events.map((event) => event.seq), [3, 4, 5]);
  assert.deepEqual(status.events.map((event) => event.code), ['pack-failed', 'pack-partial', 'pack-failed']);
  assert.equal(status.latest?.seq, 5);
  assert.deepEqual(status.summary, { total: 3, failed: 2, incomplete: 1, affectedBots: 0 });
  assert.equal(sink.status().events.length <= 3, true);
});

test('default event ring is bounded by the exported limit', () => {
  const sink = new BackupNotifySink({ now: fixedClock() });
  assert.equal(BACKUP_EVENT_RING_LIMIT, 100);
  const count = BACKUP_EVENT_RING_LIMIT + 5;
  for (let index = 1; index <= count; index += 1) {
    sink.record({ kind: 'failed', dueKey: '2026-12-21', code: 'pack-failed' });
  }
  const events = sink.status().events;
  assert.equal(events.length, BACKUP_EVENT_RING_LIMIT);
  assert.equal(events[0].seq, 6);
  assert.equal(events[events.length - 1].seq, count);
});

test('events stay ordered and latest outcome per bot tracks only that bot', () => {
  const sink = new BackupNotifySink({ now: fixedClock('2026-12-21T03:00:00.000Z'), isKnownBotId: knownBots('bot-a', 'bot-b') });
  const first = sink.record({ kind: 'failed', dueKey: '2026-12-20', botId: 'bot-a', code: 'pack-failed' });
  const second = sink.record({ kind: 'incomplete', dueKey: '2026-12-20', botId: 'bot-b', code: 'pack-partial' });
  const third = sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot-a', code: 'pack-partial' });
  const status = sink.status();
  assert.deepEqual(status.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(first?.at, '2026-12-21T03:00:00.000Z');
  assert.equal(second?.at, '2026-12-21T03:00:01.000Z');
  assert.equal(third?.at, '2026-12-21T03:00:02.000Z');
  assert.equal(status.latest?.seq, 3);
  assert.deepEqual(Object.keys(status.latestByBot).sort(), ['bot-a', 'bot-b']);
  assert.equal(status.latestByBot['bot-a'].seq, 3);
  assert.equal(status.latestByBot['bot-a'].kind, 'incomplete');
  assert.equal(status.latestByBot['bot-a'].dueKey, '2026-12-21');
  assert.equal(status.latestByBot['bot-b'].seq, 2);
  assert.equal(status.summary.affectedBots, 2);
  assert.equal(status.summary.failed, 1);
  assert.equal(status.summary.incomplete, 2);
});

test('generic-only payload drops extra fields and never leaks paths or values', () => {
  const delivered: BackupNotification[] = [];
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot-a') });
  sink.registerDeliveryAdapter({ deliver(notification) { delivered.push(notification); } });
  const leakedInput = {
    kind: 'failed',
    dueKey: '2026-12-21',
    botId: 'bot-a',
    code: 'pack-failed',
    path: '../private/notes.txt',
    filePath: 'C:/temp/private/notes.txt',
    omitted: ['../private/notes.txt'],
    matchedText: 'api_key=not-a-real-value',
    value: 42,
  } as unknown as BackupEventInput;
  const event = sink.record(leakedInput);
  assert.ok(event);
  assert.deepEqual(Object.keys(event).sort(), ['at', 'botId', 'code', 'dueKey', 'kind', 'seq']);
  const serialized = JSON.stringify(sink.status());
  assert.equal(serialized.includes('../private'), false);
  assert.equal(serialized.includes('C:/temp'), false);
  assert.equal(serialized.includes('notes.txt'), false);
  assert.equal(serialized.includes('api_key'), false);
  assert.equal(serialized.includes('not-a-real-value'), false);
  assert.equal(delivered.length, 1);
  assert.deepEqual(Object.keys(delivered[0]).sort(), ['at', 'botId', 'code', 'dueKey', 'kind', 'seq', 'type']);
  assert.equal(delivered[0].type, 'backupFailure');
  assert.equal(JSON.stringify(delivered).includes('private'), false);
  assert.equal(JSON.stringify(delivered).includes('not-a-real-value'), false);
});

test('token-shaped filenames and arbitrary tokens never survive status or delivery', () => {
  const delivered: BackupNotification[] = [];
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot-a', 'bot:local-1') });
  sink.registerDeliveryAdapter({ deliver(notification) { delivered.push(notification); } });
  const event = sink.record({
    kind: 'failed',
    dueKey: 'scheduler-token-2026',
    botId: '../private/notes.txt',
    code: 'notes.txt',
  });
  assert.ok(event);
  assert.equal(event.code, BACKUP_NOTIFY_FALLBACK_CODE);
  assert.equal(event.dueKey, BACKUP_NOTIFY_FALLBACK_DUE_KEY);
  assert.equal(event.botId, null);
  const serialized = JSON.stringify(sink.status());
  assert.equal(serialized.includes('notes.txt'), false);
  assert.equal(serialized.includes('scheduler-token'), false);
  assert.deepEqual(sink.status().latestByBot, {});
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].code, BACKUP_NOTIFY_FALLBACK_CODE);
  assert.equal(delivered[0].dueKey, BACKUP_NOTIFY_FALLBACK_DUE_KEY);
  assert.equal(delivered[0].botId, null);
  assert.equal(JSON.stringify(delivered).includes('notes.txt'), false);
  const invalidDate = sink.record({ kind: 'incomplete', dueKey: '2026-13-40', botId: 'bot-a', code: 'pack-partial' });
  assert.equal(invalidDate?.dueKey, BACKUP_NOTIFY_FALLBACK_DUE_KEY);
  const colonBot = sink.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot:local-1', code: 'pack-failed' });
  assert.equal(colonBot?.botId, 'bot:local-1');
  assert.equal(sink.status().latestByBot['bot:local-1'].kind, 'failed');
  const badOutcome = sink.recordBotOutcome({
    kind: 'ok',
    dueKey: 'token-shaped-date',
    botId: 'bot:local-1',
    code: 'private/notes.txt',
  });
  assert.ok(badOutcome);
  assert.equal(badOutcome.code, BACKUP_NOTIFY_FALLBACK_CODE);
  assert.equal(badOutcome.dueKey, BACKUP_NOTIFY_FALLBACK_DUE_KEY);
  assert.equal(JSON.stringify(sink.status()).includes('private/notes.txt'), false);
});

test('Windows drive-relative and path-shaped bot IDs never survive status or delivery', () => {
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot:local-1') });
  const delivered: BackupNotification[] = [];
  sink.registerDeliveryAdapter({
    deliver(notification) {
      delivered.push(notification);
    },
  });
  const rejected = ['C:foo', 'C:', '\\\\server\\share', '..', 'a/b'];
  for (const botId of rejected) {
    const event = sink.record({ kind: 'failed', dueKey: '2026-12-21', botId, code: 'pack-failed' });
    assert.ok(event);
    assert.equal(event.botId, null);
  }
  const status = sink.status();
  assert.equal(status.events.length, rejected.length);
  assert.deepEqual(status.latestByBot, {});
  assert.equal(status.latest?.botId, null);
  assert.equal(delivered.length, rejected.length);
  assert.equal(delivered.every((item) => item.botId === null), true);
  const serialized = JSON.stringify(status);
  const serializedDelivered = JSON.stringify(delivered);
  for (const botId of rejected) {
    const escaped = JSON.stringify(botId).slice(1, -1);
    assert.equal(serialized.includes(escaped), false);
    assert.equal(serializedDelivered.includes(escaped), false);
  }
  assert.equal(sink.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'C:foo' }), null);
  assert.equal(sink.recordBotOutcome({ kind: 'skipped', dueKey: '2026-12-21', botId: 'C:' }), null);
  const kept = sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot:local-1', code: 'pack-partial' });
  assert.equal(kept?.botId, 'bot:local-1');
});

test('only resolver-approved bot IDs survive every recording path and delivery', () => {
  const delivered: BackupNotification[] = [];
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot:local-1') });
  sink.registerDeliveryAdapter({ deliver(notification) { delivered.push(notification); } });
  const unknown = ['fixture-notes.txt', 'fixture:notes.txt', 'synthetic-private-token'];
  for (const botId of unknown) {
    const event = sink.record({ kind: 'failed', dueKey: '2026-12-21', botId, code: 'pack-failed' });
    assert.ok(event);
    assert.equal(event.botId, null);
    assert.equal(sink.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId }), null);
  }
  let status = sink.status();
  assert.equal(status.latest?.botId, null);
  assert.deepEqual(status.latestByBot, {});
  assert.equal(delivered.length, unknown.length);
  assert.equal(delivered.every((item) => item.botId === null), true);
  const serialized = JSON.stringify(status);
  const serializedDelivered = JSON.stringify(delivered);
  for (const botId of unknown) {
    assert.equal(serialized.includes(botId), false);
    assert.equal(serializedDelivered.includes(botId), false);
  }
  const known = sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot:local-1', code: 'pack-partial' });
  assert.ok(known);
  assert.equal(known.botId, 'bot:local-1');
  const knownOutcome = sink.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'bot:local-1' });
  assert.ok(knownOutcome);
  status = sink.status();
  assert.equal(status.latest?.botId, 'bot:local-1');
  assert.equal(status.latestByBot['bot:local-1'].kind, 'ok');
  assert.equal(delivered[delivered.length - 1].botId, 'bot:local-1');
});

test('missing, false or throwing resolver omits IDs after the lexical filter', () => {
  const noResolver = new BackupNotifySink({ now: fixedClock() });
  const delivered: BackupNotification[] = [];
  noResolver.registerDeliveryAdapter({ deliver(notification) { delivered.push(notification); } });
  const generic = noResolver.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot:local-1', code: 'pack-failed' });
  assert.ok(generic);
  assert.equal(generic.botId, null);
  assert.equal(noResolver.status().latest?.botId, null);
  assert.deepEqual(noResolver.status().latestByBot, {});
  assert.equal(delivered[0].botId, null);
  assert.equal(noResolver.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'bot:local-1' }), null);
  let calls = 0;
  const rejecting = new BackupNotifySink({
    now: fixedClock(),
    isKnownBotId: (botId) => {
      calls += 1;
      if (botId === 'bot:throws') throw new Error('resolver failed');
      return false;
    },
  });
  const unknown = rejecting.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot:local-1', code: 'pack-failed' });
  assert.equal(unknown?.botId, null);
  const thrown = rejecting.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot:throws', code: 'pack-failed' });
  assert.equal(thrown?.botId, null);
  const callsBeforeInvalid = calls;
  const invalid = rejecting.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'C:foo', code: 'pack-failed' });
  assert.equal(invalid?.botId, null);
  assert.equal(calls, callsBeforeInvalid);
  assert.equal(rejecting.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'bot:local-1' }), null);
  assert.deepEqual(rejecting.status().latestByBot, {});
});

test('ok and skipped outcomes update latest per-bot status while failures stay in the ring', () => {
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot-a', 'bot-b') });
  const failed = sink.record({ kind: 'failed', dueKey: '2026-12-20', botId: 'bot-a', code: 'pack-failed' });
  assert.ok(failed);
  assert.equal(sink.status().latestByBot['bot-a'].kind, 'failed');
  const ok = sink.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'bot-a' });
  assert.ok(ok);
  assert.equal(ok.code, 'backup-ok');
  let status = sink.status();
  assert.equal(status.latestByBot['bot-a'].kind, 'ok');
  assert.equal(status.latestByBot['bot-a'].dueKey, '2026-12-21');
  assert.equal(status.latestByBot['bot-a'].seq, ok.seq);
  assert.equal(status.events.length, 1);
  assert.equal(status.events[0].seq, failed.seq);
  assert.equal(status.events[0].code, 'pack-failed');
  const incomplete = sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot-b', code: 'pack-partial' });
  assert.ok(incomplete);
  const skipped = sink.recordBotOutcome({ kind: 'skipped', dueKey: '2026-12-21', botId: 'bot-b' });
  assert.ok(skipped);
  assert.equal(skipped.code, 'backup-skipped');
  status = sink.status();
  assert.equal(status.latestByBot['bot-b'].kind, 'skipped');
  assert.equal(status.events.length, 2);
  const laterFailure = sink.record({ kind: 'failed', dueKey: '2026-12-22', botId: 'bot-a', code: 'backup-failed' });
  assert.ok(laterFailure);
  status = sink.status();
  assert.equal(status.latestByBot['bot-a'].kind, 'failed');
  assert.equal(status.latestByBot['bot-a'].seq, laterFailure.seq);
  assert.equal(status.events.length, 3);
  assert.deepEqual(status.events.map((event) => event.kind), ['failed', 'incomplete', 'failed']);
  assert.equal(sink.recordBotOutcome({ kind: 'failed' as 'ok', dueKey: '2026-12-22', botId: 'bot-a' }), null);
  assert.equal(sink.recordBotOutcome({ kind: 'ok', dueKey: '2026-12-22', botId: '../private' }), null);
});

test('unsafe known field values fall back to generic tokens', () => {
  const sink = new BackupNotifySink({ now: fixedClock() });
  const event = sink.record({
    kind: 'incomplete',
    dueKey: '../private/due-key',
    botId: 'C:/temp/bot-home',
    code: 'matched api_key=not-a-real-value',
  });
  assert.ok(event);
  assert.equal(event.dueKey, BACKUP_NOTIFY_FALLBACK_DUE_KEY);
  assert.equal(event.botId, null);
  assert.equal(event.code, BACKUP_NOTIFY_FALLBACK_CODE);
  assert.equal(event.kind, 'incomplete');
  const status = sink.status();
  assert.deepEqual(status.latestByBot, {});
  assert.equal(JSON.stringify(status).includes('private'), false);
  assert.equal(JSON.stringify(status).includes('api_key'), false);
  assert.equal(sink.record({ kind: 'other' as 'failed', dueKey: '2026-12-21', code: 'x' }), null);
  assert.equal(sink.status().events.length, 1);
});

test('adapter failure or rejection never loses the in-app record', async () => {
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot-a') });
  const delivered: BackupNotification[] = [];
  const removeThrowing = sink.registerDeliveryAdapter({
    deliver() {
      throw new Error('sync delivery failure');
    },
  });
  const removeRejecting = sink.registerDeliveryAdapter({
    deliver() {
      return Promise.reject(new Error('async delivery failure'));
    },
  });
  const removeHealthy = sink.registerDeliveryAdapter({
    deliver(notification) {
      delivered.push(notification);
    },
  });
  const event = sink.record({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot-a', code: 'pack-failed' });
  assert.ok(event);
  const status = sink.status();
  assert.equal(status.events.length, 1);
  assert.equal(status.events[0].code, 'pack-failed');
  assert.equal(status.latestByBot['bot-a'].seq, event.seq);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].code, 'pack-failed');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sink.status().events.length, 1);
  removeThrowing();
  removeRejecting();
  removeHealthy();
  sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot-a', code: 'pack-partial' });
  assert.equal(delivered.length, 1);
  assert.equal(sink.status().events.length, 2);
});

test('recording works with no delivery adapter registered', () => {
  const sink = new BackupNotifySink({ now: fixedClock(), isKnownBotId: knownBots('bot-a') });
  const event = sink.record({ kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot-a', code: 'pack-partial' });
  assert.ok(event);
  const status = sink.status();
  assert.equal(status.events.length, 1);
  assert.equal(status.summary.incomplete, 1);
  assert.equal(status.summary.affectedBots, 1);
  assert.equal(status.latest?.botId, 'bot-a');
});

test('Windows failed/incomplete switch is distinct and default off', () => {
  const sink = new BackupNotifySink({ now: fixedClock() });
  assert.equal(sink.isWindowsNotificationsEnabled(), false);
  assert.equal(sink.status().windowsNotificationsEnabled, false);
  sink.setWindowsNotificationsReader(() => true);
  assert.equal(sink.isWindowsNotificationsEnabled(), true);
  assert.equal(sink.status().windowsNotificationsEnabled, true);
  sink.setWindowsNotificationsReader(() => {
    throw new Error('settings unreadable');
  });
  assert.equal(sink.isWindowsNotificationsEnabled(), false);
  assert.equal(sink.status().windowsNotificationsEnabled, false);
  sink.setWindowsNotificationsReader(() => false);
  assert.equal(sink.isWindowsNotificationsEnabled(), false);
  const injected = new BackupNotifySink({ now: fixedClock(), readWindowsNotificationsEnabled: () => true });
  assert.equal(injected.status().windowsNotificationsEnabled, true);
  const event = injected.record({ kind: 'failed', dueKey: '2026-12-21', code: 'pack-failed' });
  assert.equal(event?.code, 'pack-failed');
  assert.equal(injected.status().events.length, 1);
});

test('persisted Windows notification setting reader defaults off and fails closed', () => {
  assert.equal(readBackupWindowsNotificationsSetting(undefined), false);
  assert.equal(readBackupWindowsNotificationsSetting(null), false);
  assert.equal(readBackupWindowsNotificationsSetting({}), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: null }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: [] }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: {} }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: { notifyWindowsOnFailure: 'true' } }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: { notifyWindowsOnFailure: 1 } }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: { notifyWindowsOnFailure: false } }), false);
  assert.equal(readBackupWindowsNotificationsSetting({ backup: { notifyWindowsOnFailure: true } }), true);
  const throwing = Object.defineProperty({}, 'backup', {
    get() { throw new Error('settings unreadable'); },
  });
  assert.equal(readBackupWindowsNotificationsSetting(throwing), false);
});

test('status is in-memory and empty after a restart', () => {
  const modulePath = localRequire.resolve('./oabc-backup-notify');
  const original = localRequire.cache[modulePath];
  try {
    delete localRequire.cache[modulePath];
    const first = localRequire('./oabc-backup-notify') as typeof import('./oabc-backup-notify');
    first.recordBackupEvent({ kind: 'failed', dueKey: '2026-12-21', botId: 'bot-a', code: 'pack-failed' });
    assert.equal(first.getBackupStatus().events.length, 1);
    assert.equal(first.getBackupStatus().latest?.botId, null);
    delete localRequire.cache[modulePath];
    const restarted = localRequire('./oabc-backup-notify') as typeof import('./oabc-backup-notify');
    const status = restarted.getBackupStatus();
    assert.deepEqual(status.events, []);
    assert.equal(status.latest, null);
    assert.deepEqual(status.latestByBot, {});
    assert.deepEqual(status.summary, { total: 0, failed: 0, incomplete: 0, affectedBots: 0 });
    assert.equal(status.windowsNotificationsEnabled, false);
  } finally {
    if (original) localRequire.cache[modulePath] = original;
    else delete localRequire.cache[modulePath];
  }
});

test('module-level sink records, delivers, reads switch and unregisters', () => {
  const modulePath = localRequire.resolve('./oabc-backup-notify');
  const original = localRequire.cache[modulePath];
  try {
    delete localRequire.cache[modulePath];
    const notify = localRequire('./oabc-backup-notify') as typeof import('./oabc-backup-notify');
    const delivered: BackupNotification[] = [];
    const remove = notify.registerBackupDeliveryAdapter({
      deliver(item) {
        delivered.push(item);
      },
    });
    notify.setBackupWindowsNotificationsReader(() => true);
    assert.equal(notify.isBackupWindowsNotificationsEnabled(), true);
    notify.setBackupKnownBotIdResolver((botId) => botId === 'bot-a');
    const event = notify.recordBackupEvent({
      kind: 'incomplete',
      dueKey: '2026-12-21',
      botId: 'bot-a',
      code: 'pack-partial',
    });
    assert.ok(event);
    assert.equal(event.botId, 'bot-a');
    assert.equal(notify.getBackupStatus().events.length, 1);
    assert.equal(delivered.length, 1);
    remove();
    notify.recordBackupEvent({ kind: 'failed', dueKey: '2026-12-21', code: 'backup-failed' });
    assert.equal(delivered.length, 1);
    assert.equal(notify.getBackupStatus().events.length, 2);
    const outcome = notify.recordBackupOutcome({ kind: 'ok', dueKey: '2026-12-21', botId: 'bot-a' });
    assert.ok(outcome);
    assert.equal(notify.getBackupStatus().latestByBot['bot-a'].kind, 'ok');
    assert.equal(notify.getBackupStatus().events.length, 2);
    notify.setBackupWindowsNotificationsReader(null);
    assert.equal(notify.isBackupWindowsNotificationsEnabled(), false);
  } finally {
    if (original) localRequire.cache[modulePath] = original;
    else delete localRequire.cache[modulePath];
  }
});

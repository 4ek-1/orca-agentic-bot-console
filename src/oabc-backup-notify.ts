// OABC B2 (b) backup notification sink and queryable status.
// Events carry generic codes only: never values, paths or matched text.
// Status and the event ring are in memory only; a restart starts empty.
// No Windows native delivery is implemented here.

import { isValidBackupBotId } from './oabc-backup';

export const BACKUP_EVENT_RING_LIMIT = 100;
export const BACKUP_NOTIFY_FALLBACK_CODE = 'backup-attention';
export const BACKUP_NOTIFY_FALLBACK_DUE_KEY = 'unknown';

export const BACKUP_NOTIFY_CODES = [
  'backup-attention',
  'backup-failed',
  'backup-incomplete',
  'backup-ok',
  'backup-skipped',
  'pack-failed',
  'pack-partial',
] as const;

export type BackupNotifyCode = (typeof BACKUP_NOTIFY_CODES)[number];
export type BackupEventKind = 'failed' | 'incomplete';
export type BackupOutcomeKind = 'ok' | 'skipped';
export type BackupBotOutcomeKind = BackupEventKind | BackupOutcomeKind;

export interface BackupEventInput {
  readonly kind: BackupEventKind;
  readonly dueKey: string;
  readonly botId?: string | null;
  readonly code: string;
}

export interface BackupBotOutcomeInput {
  readonly kind: BackupOutcomeKind;
  readonly dueKey: string;
  readonly botId: string;
  readonly code?: string;
}

export interface BackupEvent {
  readonly seq: number;
  readonly kind: BackupEventKind;
  readonly dueKey: string;
  readonly botId: string | null;
  readonly code: string;
  readonly at: string;
}

export interface BackupBotOutcome {
  readonly botId: string;
  readonly seq: number;
  readonly kind: BackupBotOutcomeKind;
  readonly dueKey: string;
  readonly code: string;
  readonly at: string;
}

export interface BackupNotifySummary {
  readonly total: number;
  readonly failed: number;
  readonly incomplete: number;
  readonly affectedBots: number;
}

export interface BackupNotifyStatus {
  readonly events: readonly BackupEvent[];
  readonly latest: BackupEvent | null;
  readonly latestByBot: Readonly<Record<string, BackupBotOutcome>>;
  readonly summary: BackupNotifySummary;
  readonly windowsNotificationsEnabled: boolean;
}

export interface BackupNotification {
  readonly type: 'backupFailure';
  readonly seq: number;
  readonly kind: BackupEventKind;
  readonly dueKey: string;
  readonly botId: string | null;
  readonly code: string;
  readonly at: string;
}

export interface BackupDeliveryAdapter {
  deliver(notification: BackupNotification): void | Promise<void>;
}

export interface BackupNotifyOptions {
  readonly maxEvents?: number;
  readonly now?: () => Date | number | string;
  readonly readWindowsNotificationsEnabled?: () => boolean;
  readonly isKnownBotId?: BackupKnownBotIdResolver;
}

export type BackupNotifyTimeSource = () => Date | number | string;
export type BackupWindowsNotificationsReader = () => boolean;
export type BackupKnownBotIdResolver = (botId: string) => boolean;

const ALLOWED_CODES: ReadonlySet<string> = new Set(BACKUP_NOTIFY_CODES);
const DUE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
// Reuse the validated bot-ID shape and reject Windows drive-relative prefixes.
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;

function normalizeDueKey(value: unknown): string {
  if (typeof value !== 'string') return BACKUP_NOTIFY_FALLBACK_DUE_KEY;
  const match = DUE_KEY_PATTERN.exec(value);
  if (!match) return BACKUP_NOTIFY_FALLBACK_DUE_KEY;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return BACKUP_NOTIFY_FALLBACK_DUE_KEY;
  }
  return value;
}

function normalizeCode(value: unknown, fallback: BackupNotifyCode): string {
  return typeof value === 'string' && ALLOWED_CODES.has(value) ? value : fallback;
}

function normalizeBotId(value: unknown, isKnownBotId: BackupKnownBotIdResolver | null): string | null {
  if (!isValidBackupBotId(value)) return null;
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(value)) return null;
  if (!isKnownBotId) return null;
  try {
    return isKnownBotId(value) === true ? value : null;
  } catch {
    return null;
  }
}

function isoAt(now: BackupNotifyTimeSource): string {
  try {
    const value = now();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  } catch {
    // Fall back to the wall clock below.
  }
  return new Date().toISOString();
}

function readSwitch(reader: BackupWindowsNotificationsReader | null): boolean {
  if (!reader) return false;
  try {
    return reader() === true;
  } catch {
    return false;
  }
}

/**
 * Reads the persisted machine-local backup notification switch from a full
 * `Settings` document. Missing, malformed or unreadable values fail closed OFF.
 */
export function readBackupWindowsNotificationsSetting(settings: unknown): boolean {
  try {
    if (settings === null || typeof settings !== 'object') return false;
    const backup = (settings as { backup?: unknown }).backup;
    if (backup === null || typeof backup !== 'object' || Array.isArray(backup)) return false;
    return (backup as { notifyWindowsOnFailure?: unknown }).notifyWindowsOnFailure === true;
  } catch {
    return false;
  }
}

export class BackupNotifySink {
  private readonly maxEvents: number;
  private readonly events: BackupEvent[] = [];
  private readonly latestByBot = new Map<string, BackupBotOutcome>();
  private readonly adapters = new Set<BackupDeliveryAdapter>();
  private now: BackupNotifyTimeSource;
  private windowsReader: BackupWindowsNotificationsReader | null;
  private knownBotIdResolver: BackupKnownBotIdResolver | null;
  private nextSeq = 1;

  constructor(options: BackupNotifyOptions = {}) {
    const requested = typeof options.maxEvents === 'number' && Number.isFinite(options.maxEvents)
      ? Math.floor(options.maxEvents) : BACKUP_EVENT_RING_LIMIT;
    this.maxEvents = Math.max(1, Math.min(requested, BACKUP_EVENT_RING_LIMIT));
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.windowsReader = typeof options.readWindowsNotificationsEnabled === 'function'
      ? options.readWindowsNotificationsEnabled : null;
    this.knownBotIdResolver = typeof options.isKnownBotId === 'function' ? options.isKnownBotId : null;
  }

  setClock(now: BackupNotifyTimeSource | null): void {
    this.now = typeof now === 'function' ? now : () => new Date();
  }

  setWindowsNotificationsReader(reader: BackupWindowsNotificationsReader | null): void {
    this.windowsReader = typeof reader === 'function' ? reader : null;
  }

  setKnownBotIdResolver(resolver: BackupKnownBotIdResolver | null): void {
    this.knownBotIdResolver = typeof resolver === 'function' ? resolver : null;
  }

  isWindowsNotificationsEnabled(): boolean {
    return readSwitch(this.windowsReader);
  }

  registerDeliveryAdapter(adapter: BackupDeliveryAdapter): () => void {
    if (!adapter || typeof adapter.deliver !== 'function') {
      throw new TypeError('backup delivery adapter must provide deliver(notification)');
    }
    this.adapters.add(adapter);
    return () => {
      this.adapters.delete(adapter);
    };
  }

  record(input: BackupEventInput): BackupEvent | null {
    if (!input || typeof input !== 'object') return null;
    if (input.kind !== 'failed' && input.kind !== 'incomplete') return null;
    const dueKey = normalizeDueKey(input.dueKey);
    const code = normalizeCode(input.code, BACKUP_NOTIFY_FALLBACK_CODE);
    const botId = normalizeBotId(input.botId, this.knownBotIdResolver);
    const event: BackupEvent = Object.freeze({
      seq: this.nextSeq,
      kind: input.kind,
      dueKey,
      botId,
      code,
      at: isoAt(this.now),
    });
    this.nextSeq += 1;
    this.events.push(event);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    if (botId) {
      const outcome: BackupBotOutcome = Object.freeze({
        botId,
        seq: event.seq,
        kind: event.kind,
        dueKey: event.dueKey,
        code: event.code,
        at: event.at,
      });
      this.latestByBot.set(botId, outcome);
    }
    this.deliver(event);
    return event;
  }

  recordBotOutcome(input: BackupBotOutcomeInput): BackupBotOutcome | null {
    if (!input || typeof input !== 'object') return null;
    if (input.kind !== 'ok' && input.kind !== 'skipped') return null;
    const botId = normalizeBotId(input.botId, this.knownBotIdResolver);
    if (!botId) return null;
    const dueKey = normalizeDueKey(input.dueKey);
    const defaultCode = input.kind === 'ok' ? 'backup-ok' : 'backup-skipped';
    const code = input.code === undefined ? defaultCode : normalizeCode(input.code, BACKUP_NOTIFY_FALLBACK_CODE);
    const outcome: BackupBotOutcome = Object.freeze({
      botId,
      seq: this.nextSeq,
      kind: input.kind,
      dueKey,
      code,
      at: isoAt(this.now),
    });
    this.nextSeq += 1;
    this.latestByBot.set(botId, outcome);
    return outcome;
  }

  status(): BackupNotifyStatus {
    const events = Object.freeze([...this.events]);
    const latestByBot = Object.freeze(Object.fromEntries(this.latestByBot));
    const affectedBots = new Set<string>();
    let failed = 0;
    let incomplete = 0;
    for (const event of events) {
      if (event.kind === 'failed') failed += 1;
      else incomplete += 1;
      if (event.botId) affectedBots.add(event.botId);
    }
    const summary: BackupNotifySummary = Object.freeze({
      total: events.length,
      failed,
      incomplete,
      affectedBots: affectedBots.size,
    });
    const latest = events.length > 0 ? events[events.length - 1] : null;
    return Object.freeze({
      events,
      latest,
      latestByBot,
      summary,
      windowsNotificationsEnabled: readSwitch(this.windowsReader),
    });
  }

  private deliver(event: BackupEvent): void {
    if (this.adapters.size === 0) return;
    const notification: BackupNotification = Object.freeze({
      type: 'backupFailure',
      seq: event.seq,
      kind: event.kind,
      dueKey: event.dueKey,
      botId: event.botId,
      code: event.code,
      at: event.at,
    });
    for (const adapter of [...this.adapters]) {
      try {
        const pending = adapter.deliver(notification);
        if (pending && typeof (pending as Promise<void>).catch === 'function') {
          (pending as Promise<void>).catch(() => undefined);
        }
      } catch {
        // A failed delivery adapter never loses the in-app status record.
      }
    }
  }
}

const defaultBackupNotifySink = new BackupNotifySink();

export function recordBackupEvent(input: BackupEventInput): BackupEvent | null {
  return defaultBackupNotifySink.record(input);
}

export function recordBackupOutcome(input: BackupBotOutcomeInput): BackupBotOutcome | null {
  return defaultBackupNotifySink.recordBotOutcome(input);
}

export function getBackupStatus(): BackupNotifyStatus {
  return defaultBackupNotifySink.status();
}

export function registerBackupDeliveryAdapter(adapter: BackupDeliveryAdapter): () => void {
  return defaultBackupNotifySink.registerDeliveryAdapter(adapter);
}

export function setBackupWindowsNotificationsReader(reader: BackupWindowsNotificationsReader | null): void {
  defaultBackupNotifySink.setWindowsNotificationsReader(reader);
}

export function setBackupKnownBotIdResolver(resolver: BackupKnownBotIdResolver | null): void {
  defaultBackupNotifySink.setKnownBotIdResolver(resolver);
}

export function isBackupWindowsNotificationsEnabled(): boolean {
  return defaultBackupNotifySink.isWindowsNotificationsEnabled();
}

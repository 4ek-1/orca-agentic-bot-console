// OABC · read-only view of what each Orca bot is doing and what it asks its owner.
//
// Reads `orca bot item list` for every bot in the discovered roster and turns
// it into one bounded answer for the PC owner. It never writes an item: Orca
// accepts an answer only from its own app, so the one action here is asking
// Orca to show the chat that is waiting (`orca bot chats open … --focus`).
//
// Item titles and questions are free text written by a bot, so the caller must
// be the PC owner (direct loopback). Nothing here is cached on disk or logged,
// and every string is bounded and stripped of control characters.

import { createHash } from 'node:crypto';
import { listBots, parseCliJson, type CliRunner, type DiscoveredBot } from './adapters/orca-cli';
import { opaqueDisplayId } from './oabc-live-read';

export const OABC_BOT_WORK_SCHEMA_VERSION = 1;
/** Statuses the new home page shows; closed and planned items are left out. */
const ITEM_STATUSES = 'needs-you,in-progress,waiting';
const ITEM_PAGE = 50;
const MAX_BOTS = 40;
const MAX_ASKS = 50;
const MAX_QUESTIONS = 6;
const MAX_OPTIONS = 8;
const PARALLEL_READS = 3;
const ITEM_TIMEOUT_MS = 8_000;
/** A page reload right after another one reuses the same answer. */
const CACHE_MS = 5_000;

export type BotWorkStatus = 'needs-you' | 'in-progress' | 'waiting' | 'idle' | 'paused' | 'unknown';
export type BotWorkState = 'ready' | 'partial' | 'unsupported' | 'unavailable';

export interface BotWorkQuestion {
  text: string;
  options: Array<{ label: string; detail: string | null; recommended: boolean }>;
  /** True when the owner may choose more than one option. */
  multi: boolean;
}

export interface BotWorkAsk {
  /** Opaque key; the raw chat id never leaves the server. */
  key: string;
  botId: string;
  botName: string;
  number: number;
  title: string;
  context: string | null;
  questions: BotWorkQuestion[];
  askedAt: string | null;
  canOpen: boolean;
}

export interface BotWorkBot {
  id: string;
  name: string;
  status: BotWorkStatus;
  /** Title of the newest item behind `status`; null when idle or unknown. */
  doing: string | null;
  counts: { needsYou: number; inProgress: number; waiting: number };
}

export interface BotWorkSnapshot {
  schemaVersion: typeof OABC_BOT_WORK_SCHEMA_VERSION;
  observedAt: string;
  state: BotWorkState;
  bots: BotWorkBot[];
  asks: BotWorkAsk[];
  /** True when the caps above left something out. */
  truncated: boolean;
}

export interface BotWorkReadOptions {
  /** Owner-visible name resolver; without one every bot keeps its opaque label. */
  displayName?: (bot: DiscoveredBot, opaqueId: string) => string | null;
  /** Skips the short cache (the owner pressed "read again"). */
  fresh?: boolean;
}

interface RawItem {
  number: number;
  title: string;
  status: 'needs-you' | 'in-progress' | 'waiting';
  chatId: string | null;
  context: string | null;
  questions: BotWorkQuestion[];
  askedAt: number | null;
  lastActivityAt: number;
}

interface RawBotWork {
  bot: DiscoveredBot;
  /** null when this bot's items could not be read. */
  items: RawItem[] | null;
  more: boolean;
  unsupported: boolean;
}

interface RawRead {
  at: number;
  rosterFailed: boolean;
  truncated: boolean;
  bots: RawBotWork[];
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** One bounded line or paragraph: no control or bidi-override characters, never longer than `max`. */
export function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const clean = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim();
  const points = Array.from(clean);
  return points.length > max ? `${points.slice(0, max - 1).join('').trimEnd()}…` : clean;
}

export function timestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 8.64e15 ? value : null;
}

/** Orca prints `in_progress` with `--json` and takes `in-progress` as a flag; both are accepted. */
function itemStatus(value: unknown): RawItem['status'] | null {
  const word = typeof value === 'string' ? value.replace(/_/g, '-') : '';
  if (word === 'needs-you' || word === 'waiting' || word === 'in-progress') return word;
  return word === 'working' ? 'in-progress' : null;
}

/** An id that is safe to hand back to the CLI as one positional argument. */
function safeChatId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,199}$/.test(value) ? value : null;
}

function parseQuestions(value: unknown): BotWorkQuestion[] {
  if (!Array.isArray(value)) return [];
  const questions: BotWorkQuestion[] = [];
  for (const entry of value.slice(0, MAX_QUESTIONS)) {
    const decision = record(entry);
    const line = text(decision?.question, 400);
    if (!decision || !line) continue;
    const replies = Array.isArray(decision.replies) ? decision.replies : [];
    questions.push({
      text: line,
      multi: decision.multi === true,
      options: replies.slice(0, MAX_OPTIONS).flatMap((raw) => {
        const reply = record(raw);
        const label = text(reply?.label, 120);
        return reply && label
          ? [{ label, detail: text(reply.detail, 240) || null, recommended: reply.recommended === true }]
          : [];
      }),
    });
  }
  return questions;
}

/**
 * Normalizes `orca bot item list --json`. The command is hidden from Orca's
 * help, so its shape can change: a missing `items` array is a failed read
 * (`null`), while an entry this version does not understand is skipped.
 */
export function parseBotItems(payload: unknown): { items: RawItem[]; more: boolean } | null {
  const root = record(payload);
  if (!root || root.ok === false) return null;
  const result = record(root.result) ?? root;
  if (!Array.isArray(result.items)) return null;
  const items: RawItem[] = [];
  for (const entry of result.items) {
    const item = record(entry);
    const status = itemStatus(item?.status);
    if (!item || !status || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)) continue;
    const question = status === 'needs-you' ? record(item.question) : null;
    const questions = parseQuestions(question?.decisions);
    // Without separate question lines the whole comment is the question.
    const context = question ? text(questions.length ? question.gist : question.text, 1_200) : '';
    items.push({
      number: item.number,
      title: text(item.title, 200) || `#${item.number}`,
      status,
      chatId: safeChatId(record(item.chat)?.id),
      context: context || null,
      questions,
      askedAt: timestamp(record(question?.asked)?.at),
      lastActivityAt: timestamp(item.lastActivityAt) ?? 0,
    });
  }
  items.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { items, more: typeof result.nextCursor === 'string' && result.nextCursor !== '' };
}

/** True when this Orca is too old (or too new) to know the item command. */
export function isUnknownCommand(error: unknown): boolean {
  const failure = record(error);
  const words = [failure?.message, failure?.stdout, failure?.stderr].filter((part) => typeof part === 'string').join('\n');
  return /unknown (command|option|flag)/i.test(words);
}

async function readBot(runner: CliRunner, bot: DiscoveredBot): Promise<RawBotWork> {
  try {
    const { stdout } = await runner(
      'orca',
      // `--bot=<name>` keeps a name that starts with a dash from reading as a flag.
      ['bot', 'item', 'list', `--bot=${bot.name}`, '--status', ITEM_STATUSES, '--limit', String(ITEM_PAGE), '--json'],
      { timeoutMs: ITEM_TIMEOUT_MS },
    );
    const parsed = parseBotItems(parseCliJson(stdout));
    return { bot, items: parsed?.items ?? null, more: parsed?.more ?? false, unsupported: false };
  } catch (error) {
    return { bot, items: null, more: false, unsupported: isUnknownCommand(error) };
  }
}

export async function mapLimited<T, R>(values: readonly T[], limit: number, run: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await run(values[index]);
    }
  }));
  return results;
}

const askKey = (bot: DiscoveredBot, item: RawItem): string =>
  `ask_${createHash('sha256').update(`${bot.id}\n${item.number}`).digest('hex').slice(0, 16)}`;

function statusOf(work: RawBotWork): BotWorkStatus {
  // A question can wait on the owner even while the bot is paused.
  if (work.items?.some((item) => item.status === 'needs-you')) return 'needs-you';
  if (work.bot.paused) return 'paused';
  if (!work.items) return 'unknown';
  if (work.items.some((item) => item.status === 'in-progress')) return 'in-progress';
  return work.items.length ? 'waiting' : 'idle';
}

export class OabcBotWorkService {
  private last: RawRead | null = null;
  private running: Promise<RawRead> | null = null;

  constructor(private readonly runner: CliRunner, private readonly now: () => number = Date.now) {}

  private load(fresh: boolean): Promise<RawRead> {
    // One read at a time: several open tabs never multiply the CLI calls.
    if (this.running) return this.running;
    if (!fresh && this.last && this.now() - this.last.at < CACHE_MS) return Promise.resolve(this.last);
    this.running = this.read().then((result) => {
      this.last = result;
      return result;
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async read(): Promise<RawRead> {
    let roster: DiscoveredBot[];
    try {
      roster = await listBots(this.runner);
    } catch {
      return { at: this.now(), rosterFailed: true, truncated: false, bots: [] };
    }
    const bots = await mapLimited(roster.slice(0, MAX_BOTS), PARALLEL_READS, (bot) => readBot(this.runner, bot));
    return {
      at: this.now(),
      rosterFailed: false,
      truncated: roster.length > MAX_BOTS || bots.some((work) => work.more),
      bots,
    };
  }

  async readSnapshot(options: BotWorkReadOptions = {}): Promise<BotWorkSnapshot> {
    const raw = await this.load(options.fresh === true);
    const failed = raw.bots.filter((work) => !work.items);
    const state: BotWorkState = raw.rosterFailed
      ? 'unavailable'
      : failed.length === 0
        ? 'ready'
        : failed.length < raw.bots.length
          ? 'partial'
          : failed.every((work) => work.unsupported) ? 'unsupported' : 'unavailable';
    const asks: Array<BotWorkAsk & { at: number }> = [];
    const bots = raw.bots.map((work): BotWorkBot => {
      const id = opaqueDisplayId(work.bot.id, 'bot');
      const name = options.displayName?.(work.bot, id) || `Bot (${id})`;
      const status = statusOf(work);
      const items = work.items ?? [];
      const count = (wanted: RawItem['status']): number => items.filter((item) => item.status === wanted).length;
      for (const item of items) {
        if (item.status !== 'needs-you') continue;
        asks.push({
          key: askKey(work.bot, item),
          botId: id,
          botName: name,
          number: item.number,
          title: item.title,
          context: item.context,
          questions: item.questions,
          askedAt: item.askedAt === null ? null : new Date(item.askedAt).toISOString(),
          canOpen: item.chatId !== null,
          at: item.askedAt ?? item.lastActivityAt,
        });
      }
      return {
        id,
        name,
        status,
        doing: items.find((item) => item.status === status)?.title ?? null,
        counts: { needsYou: count('needs-you'), inProgress: count('in-progress'), waiting: count('waiting') },
      };
    });
    // The question that has waited longest comes first.
    asks.sort((a, b) => a.at - b.at);
    return {
      schemaVersion: OABC_BOT_WORK_SCHEMA_VERSION,
      observedAt: new Date(raw.at).toISOString(),
      state,
      bots,
      asks: asks.slice(0, MAX_ASKS).map(({ at: _at, ...ask }) => ask),
      truncated: raw.truncated || asks.length > MAX_ASKS,
    };
  }

  /**
   * Shows the chat behind one listed question in the Orca window. Only a key
   * from the last read works, so a request can never name a chat of its own.
   */
  async openChat(key: string): Promise<'opened' | 'not-found' | 'failed'> {
    for (const work of this.last?.bots ?? []) {
      const item = work.items?.find((entry) => entry.status === 'needs-you' && askKey(work.bot, entry) === key);
      if (!item) continue;
      if (!item.chatId) return 'not-found';
      try {
        const { stdout } = await this.runner(
          'orca',
          ['bot', 'chats', 'open', item.chatId, `--bot=${work.bot.name}`, '--focus', '--json'],
          { timeoutMs: ITEM_TIMEOUT_MS },
        );
        const reply = record(parseCliJson(stdout));
        return reply && reply.ok !== false ? 'opened' : 'failed';
      } catch {
        return 'failed';
      }
    }
    return 'not-found';
  }
}

const services = new WeakMap<object, OabcBotWorkService>();

/** One service for each server, keyed by its data store. */
export function oabcBotWork(owner: object, runner: CliRunner, now?: () => number): OabcBotWorkService {
  let service = services.get(owner);
  if (!service) {
    service = new OabcBotWorkService(runner, now);
    services.set(owner, service);
  }
  return service;
}

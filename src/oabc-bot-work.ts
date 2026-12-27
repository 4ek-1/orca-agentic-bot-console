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
/** Most of a command is waiting for other processes, so a few side by side finish sooner. */
const PARALLEL_READS = 4;
const ITEM_TIMEOUT_MS = 8_000;
/** A page reload right after another one reuses the same answer. */
const CACHE_MS = 5_000;
/** How long an answer may be shown while a newer one is being read. */
const KEEP_MS = 30 * 60_000;

/** `reading`: asked for, no answer yet (only while `pending`). */
export type BotWorkStatus = 'needs-you' | 'in-progress' | 'waiting' | 'idle' | 'paused' | 'unknown' | 'reading';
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
  /** True while bots are still being read: ask again soon for the rest. */
  pending: boolean;
  /** True when the caps above left something out. */
  truncated: boolean;
  /** The last good answer, only while Orca cannot be reached. Kept in this process only. */
  last?: Pick<BotWorkSnapshot, 'observedAt' | 'bots' | 'asks'>;
}

/** What a phone may know about bot work: names, states and counts. No titles, questions, numbers or keys. */
export interface PhoneSummary {
  schemaVersion: typeof OABC_BOT_WORK_SCHEMA_VERSION;
  observedAt: string;
  state: BotWorkState;
  /** Things waiting for the owner, over every bot. */
  waiting: number;
  bots: PhoneBot[];
  pending: boolean;
  truncated: boolean;
  last?: { observedAt: string; waiting: number; bots: PhoneBot[] };
}

interface PhoneBot { name: string | null; status: BotWorkStatus; waiting: number }

/** Built field by field, so nothing new in the snapshot can reach a phone by accident. */
export function phoneSummary(snapshot: BotWorkSnapshot, showNames: boolean): PhoneSummary {
  const rows = (list: BotWorkBot[]): PhoneBot[] => list.map((bot) => ({
    name: showNames && bot.name !== `Bot (${bot.id})` ? bot.name : null,
    status: bot.status,
    waiting: bot.counts.needsYou,
  }));
  const total = (list: PhoneBot[]): number => list.reduce((sum, bot) => sum + bot.waiting, 0);
  const bots = rows(snapshot.bots);
  const before = snapshot.last ? rows(snapshot.last.bots) : null;
  return {
    schemaVersion: snapshot.schemaVersion,
    observedAt: snapshot.observedAt,
    state: snapshot.state,
    waiting: total(bots),
    bots,
    pending: snapshot.pending,
    truncated: snapshot.truncated,
    ...(snapshot.last && before
      ? { last: { observedAt: snapshot.last.observedAt, waiting: total(before), bots: before } }
      : {}),
  };
}

export interface BotWorkReadOptions {
  /** Owner-visible name resolver; without one every bot keeps its opaque label. */
  displayName?: (bot: DiscoveredBot, opaqueId: string) => string | null;
  /** Skips the short cache (the owner pressed "read again"). */
  fresh?: boolean;
  /** Answers at once with what is known, and reads the rest behind it. */
  now?: boolean;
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

/** One pass over every bot. */
export interface PerBotRead<T> {
  at: number;
  rosterFailed: boolean;
  /** True when a bot or a page of its items was left out. */
  truncated: boolean;
  bots: T[];
  /** Every bot of the pass in Orca's order, answered or not. */
  roster: DiscoveredBot[];
  pending: boolean;
}

/**
 * Reads one item list for each bot, which takes one Orca command for each. One
 * pass at a time: several open tabs never multiply the commands. `soon` answers
 * from memory while a pass is running, so a page can fill in bot by bot.
 * Answers live in this process only.
 */
export class PerBotReads<T extends { bot: DiscoveredBot; more: boolean; unsupported: boolean }> {
  private known = new Map<string, { at: number; value: T }>();
  private roster: { at: number; bots: DiscoveredBot[] } | null = null;
  private listed: Promise<void> = Promise.resolve();
  private last: PerBotRead<T> | null = null;
  private running: Promise<PerBotRead<T>> | null = null;

  constructor(
    private readonly runner: CliRunner,
    private readonly readOne: (bot: DiscoveredBot) => Promise<T>,
    private readonly failed: (value: T) => boolean,
    private readonly now: () => number,
    private readonly cacheMs: number,
  ) {}

  /** Waits for a whole pass. */
  full(fresh: boolean): Promise<PerBotRead<T>> {
    if (this.running) return this.running;
    if (!fresh && this.last && this.now() - this.last.at < this.cacheMs) return Promise.resolve(this.last);
    return this.start();
  }

  /** Answers with what is known, after starting a pass when the last one is old. */
  async soon(fresh = false): Promise<PerBotRead<T>> {
    if (!this.running && !fresh && this.last && this.now() - this.last.at < this.cacheMs) return this.last;
    const pass = this.running ?? this.start();
    if (!this.roster || this.now() - this.roster.at >= KEEP_MS) await this.listed;
    if (!this.running || !this.roster) return this.last && !this.running ? this.last : pass;
    const now = this.now();
    const bots: T[] = [];
    let at = now;
    const roster = this.roster.bots.slice(0, MAX_BOTS);
    for (const bot of roster) {
      const entry = this.known.get(bot.id);
      if (!entry || this.failed(entry.value) || now - entry.at >= KEEP_MS) continue;
      bots.push({ ...entry.value, bot });
      at = Math.min(at, entry.at);
    }
    return { at, rosterFailed: false, truncated: false, bots, roster, pending: true };
  }

  /** The newest answer of each bot, for looking up something the page listed. */
  answers(): T[] {
    return [...this.known.values()].map((entry) => entry.value);
  }

  private start(): Promise<PerBotRead<T>> {
    const roster = listBots(this.runner).then((bots) => {
      this.roster = { at: this.now(), bots };
      return bots;
    }, () => {
      this.roster = null;
      return null;
    });
    this.listed = roster.then(() => undefined);
    this.running = roster.then((bots) => this.pass(bots)).then((result) => {
      this.last = result;
      return result;
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(roster: DiscoveredBot[] | null): Promise<PerBotRead<T>> {
    if (!roster) {
      this.known.clear();
      return { at: this.now(), rosterFailed: true, truncated: false, bots: [], roster: [], pending: false };
    }
    const bots = await mapLimited(roster.slice(0, MAX_BOTS), PARALLEL_READS, async (bot) => {
      const value = await this.readOne(bot);
      this.known.set(bot.id, { at: this.now(), value });
      return value;
    });
    const ids = new Set(roster.map((bot) => bot.id));
    for (const id of this.known.keys()) if (!ids.has(id)) this.known.delete(id);
    return {
      at: this.now(),
      rosterFailed: false,
      truncated: roster.length > MAX_BOTS || bots.some((value) => value.more),
      bots,
      roster: bots.map((value) => value.bot),
      pending: false,
    };
  }
}

/** One word for how a pass went; a pass that is still running counts what it has. */
export function readState<T extends { unsupported: boolean }>(raw: PerBotRead<T>, failed: readonly T[]): BotWorkState {
  if (raw.rosterFailed) return 'unavailable';
  if (failed.length === 0) return 'ready';
  if (failed.length < raw.bots.length) return 'partial';
  return failed.every((value) => value.unsupported) ? 'unsupported' : 'unavailable';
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
  private readonly reads: PerBotReads<RawBotWork>;
  private good: PerBotRead<RawBotWork> | null = null;

  constructor(private readonly runner: CliRunner, now: () => number = Date.now) {
    this.reads = new PerBotReads(runner, (bot) => readBot(runner, bot), (work) => !work.items, now, CACHE_MS);
  }

  async readSnapshot(options: BotWorkReadOptions = {}): Promise<BotWorkSnapshot> {
    const raw = await (options.now ? this.reads.soon(options.fresh) : this.reads.full(options.fresh === true));
    const snapshot = this.build(raw, options);
    if (!raw.pending && (snapshot.state === 'ready' || snapshot.state === 'partial')) this.good = raw;
    if (snapshot.state !== 'unavailable' || raw.pending || !this.good) return snapshot;
    // Orca is closed, so nothing here can be opened from the page.
    const { observedAt, bots, asks } = this.build(this.good, options);
    return { ...snapshot, last: { observedAt, bots, asks: asks.map((ask) => ({ ...ask, canOpen: false })) } };
  }

  private build(raw: PerBotRead<RawBotWork>, options: BotWorkReadOptions): BotWorkSnapshot {
    const state = readState(raw, raw.bots.filter((work) => !work.items));
    const nameOf = (bot: DiscoveredBot): { id: string; name: string } => {
      const id = opaqueDisplayId(bot.id, 'bot');
      return { id, name: options.displayName?.(bot, id) || `Bot (${id})` };
    };
    const asks: Array<BotWorkAsk & { at: number }> = [];
    const answered = new Map(raw.bots.map((work): [string, BotWorkBot] => {
      const { id, name } = nameOf(work.bot);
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
      return [work.bot.id, {
        id,
        name,
        status,
        doing: items.find((item) => item.status === status)?.title ?? null,
        counts: { needsYou: count('needs-you'), inProgress: count('in-progress'), waiting: count('waiting') },
      }];
    }));
    const bots = raw.roster.map((bot): BotWorkBot => answered.get(bot.id)
      ?? { ...nameOf(bot), status: 'reading', doing: null, counts: { needsYou: 0, inProgress: 0, waiting: 0 } });
    // The question that has waited longest comes first.
    asks.sort((a, b) => a.at - b.at);
    return {
      schemaVersion: OABC_BOT_WORK_SCHEMA_VERSION,
      observedAt: new Date(raw.at).toISOString(),
      state,
      bots,
      asks: asks.slice(0, MAX_ASKS).map(({ at: _at, ...ask }) => ask),
      pending: raw.pending,
      truncated: raw.truncated || asks.length > MAX_ASKS,
    };
  }

  /**
   * Shows the chat behind one listed question in the Orca window. Only a key
   * from the newest reads works, so a request can never name a chat of its own.
   */
  async openChat(key: string): Promise<'opened' | 'not-found' | 'failed'> {
    for (const work of this.reads.answers()) {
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

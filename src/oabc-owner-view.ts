// OABC · what the PC owner's own page needs on top of the opaque API answers.
//
// Three read-only views, all for the signed-in owner on the PC (direct
// loopback) and never for a phone, a proxy or a backup file:
//   1. names    – which real department, bot, agent and model stands behind each
//                 opaque id of `/api/state`. Without it the owner cannot tell two
//                 models apart, and a profile that holds a model outside the
//                 public vocabulary cannot be saved (the save route rejects
//                 display placeholders on purpose). The page puts the real ids
//                 back before it saves; the save route still checks every value
//                 against the real catalog, so nothing opaque reaches the disk.
//   2. projects – `orca repo list`, names only. Folder paths stay on the server.
//   3. reports  – items the bots closed as done, with their own closing note.
//
// Nothing here writes a file, and nothing is cached on disk or logged.

import { createHash } from 'node:crypto';
import { listBots, parseCliJson, type CliRunner, type DiscoveredBot } from './adapters/orca-cli';
import { isUnknownCommand, mapLimited, record, text, timestamp } from './oabc-bot-work';
import { opaqueDisplayId } from './oabc-live-read';

export const OABC_OWNER_VIEW_SCHEMA_VERSION = 1;
const MAX_NAMES = 500;
const MAX_BOTS = 40;
const MAX_PROJECTS = 200;
const REPORTS_PER_BOT = 30;
const MAX_REPORTS = 200;
const PARALLEL_READS = 3;
const TIMEOUT_MS = 8_000;
const CACHE_MS = 5_000;

export type OwnerListState = 'ready' | 'partial' | 'unsupported' | 'unavailable';

// ---------------------------------------------------------------------------
// 1. Names
// ---------------------------------------------------------------------------

export interface OwnerNamesInput {
  departments: ReadonlyArray<{ key: string; label: unknown; bot?: unknown }>;
  /** `optionsByProvider` of the real catalog, or null when it cannot be read. */
  catalog: Record<string, unknown> | null;
  /** Choices already saved in a profile: a model may have left the catalog since. */
  saved: ReadonlyArray<{ provider?: unknown; agent?: unknown; model?: unknown }>;
  /** The same projections `/api/state` answers with. */
  project: {
    department(rawKey: string): string;
    provider(raw: string): string;
    agent(raw: string): string;
    model(raw: string): string;
  };
}

export interface OwnerProviderNames {
  /** Real provider key, or null when two real keys share one public key. */
  id: string | null;
  /** Public id to real id; null when two real ids share one public id. */
  agents: Record<string, string | null>;
  models: Record<string, string | null>;
}

export interface OwnerNames {
  schemaVersion: typeof OABC_OWNER_VIEW_SCHEMA_VERSION;
  departments: Record<string, { label: string | null; bot: string | null }>;
  providers: Record<string, OwnerProviderNames>;
  /** Display only: saved ids that the catalog no longer offers. */
  retired: Record<string, string>;
}

/** An id the page can send back unchanged: one line, bounded, no control characters. */
function plainId(value: unknown): string | null {
  return typeof value === 'string' && value !== '' && value.length <= 200 && value === text(value, 200) && !value.includes('\n')
    ? value
    : null;
}

/** A response map without a prototype, so a key such as `__proto__` is only a key. */
function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function remember(map: Record<string, string | null>, publicId: string, raw: string): void {
  if (!publicId || Object.keys(map).length >= MAX_NAMES) return;
  if (!(publicId in map)) map[publicId] = raw;
  // Two real ids behind one public id: refuse to guess which one is meant.
  else if (map[publicId] !== raw) map[publicId] = null;
}

export function buildOwnerNames(input: OwnerNamesInput): OwnerNames {
  const { project } = input;
  const departments = dictionary<{ label: string | null; bot: string | null }>();
  for (const entry of input.departments.slice(0, MAX_NAMES)) {
    departments[project.department(entry.key)] = {
      label: text(entry.label, 80) || null,
      bot: text(entry.bot, 80) || null,
    };
  }
  const providers = dictionary<OwnerProviderNames>();
  for (const [rawProvider, value] of Object.entries(input.catalog ?? {})) {
    const entry = record(value);
    const provider = plainId(rawProvider);
    if (!entry || !provider) continue;
    const publicProvider = project.provider(rawProvider);
    if (publicProvider in providers) {
      providers[publicProvider].id = null;
      continue;
    }
    const names: OwnerProviderNames = { id: provider, agents: dictionary(), models: dictionary() };
    for (const agent of Array.isArray(entry.agentIds) ? entry.agentIds : []) {
      const raw = plainId(agent);
      if (raw) remember(names.agents, project.agent(raw), raw);
    }
    for (const model of Array.isArray(entry.models) ? entry.models : []) {
      const raw = plainId(record(model)?.id);
      if (raw) remember(names.models, project.model(raw), raw);
    }
    providers[publicProvider] = names;
  }
  const retired = dictionary<string>();
  for (const choice of input.saved) {
    const raw = plainId(choice.model);
    if (!raw || Object.keys(retired).length >= MAX_NAMES) continue;
    const provider = typeof choice.provider === 'string' ? project.provider(choice.provider) : '';
    const publicId = project.model(raw);
    if (publicId && !(provider in providers && publicId in providers[provider].models)) retired[publicId] = raw;
  }
  return { schemaVersion: OABC_OWNER_VIEW_SCHEMA_VERSION, departments, providers, retired };
}

// ---------------------------------------------------------------------------
// 2 and 3. Projects and reports
// ---------------------------------------------------------------------------

export interface OwnerProject {
  id: string;
  name: string;
  kind: 'git' | 'folder';
}

export interface OwnerReport {
  key: string;
  botId: string;
  botName: string;
  number: number;
  title: string;
  note: string | null;
  closedAt: string | null;
}

export interface OwnerProjects {
  schemaVersion: typeof OABC_OWNER_VIEW_SCHEMA_VERSION;
  observedAt: string;
  state: OwnerListState;
  projects: OwnerProject[];
  truncated: boolean;
}

export interface OwnerReports {
  schemaVersion: typeof OABC_OWNER_VIEW_SCHEMA_VERSION;
  observedAt: string;
  state: OwnerListState;
  reports: OwnerReport[];
  /** Bots whose finished work could not be read. */
  unread: string[];
  truncated: boolean;
}

/** `orca repo list --json`; null when the answer has no list at all. */
export function parseProjects(payload: unknown): { projects: OwnerProject[]; truncated: boolean } | null {
  const root = record(payload);
  if (!root || root.ok === false) return null;
  const result = record(root.result) ?? root;
  if (!Array.isArray(result.repos)) return null;
  const projects: OwnerProject[] = [];
  let truncated = false;
  for (const value of result.repos) {
    const repo = record(value);
    if (!repo || typeof repo.id !== 'string' || typeof repo.hiddenAt === 'number') continue;
    if (projects.length >= MAX_PROJECTS) {
      truncated = true;
      break;
    }
    const id = opaqueDisplayId(repo.id, 'proj');
    projects.push({
      id,
      // Never fall back to the path: it holds the owner's folder and account name.
      name: text(repo.displayName, 80) || `Project (${id})`,
      kind: repo.kind === 'folder' ? 'folder' : 'git',
    });
  }
  return { projects, truncated };
}

interface RawReport {
  number: number;
  title: string;
  note: string | null;
  closedAt: number | null;
}

/** Closed items of `orca bot item list --status done --json`; null when the answer has no list. */
export function parseReports(payload: unknown): { reports: RawReport[]; more: boolean } | null {
  const root = record(payload);
  if (!root || root.ok === false) return null;
  const result = record(root.result) ?? root;
  if (!Array.isArray(result.items)) return null;
  const reports: RawReport[] = [];
  for (const value of result.items) {
    const item = record(value);
    if (!item || item.status !== 'done' || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)) continue;
    reports.push({
      number: item.number,
      title: text(item.title, 200) || `#${item.number}`,
      note: text(item.closeNote, 2_000) || null,
      closedAt: timestamp(item.closedAt) ?? timestamp(item.updatedAt),
    });
  }
  return { reports, more: typeof result.nextCursor === 'string' && result.nextCursor !== '' };
}

/** One read at a time, reused for a few seconds, so open tabs never multiply CLI calls. */
class SharedRead<T extends { at: number }> {
  private last: T | null = null;
  private running: Promise<T> | null = null;

  constructor(private readonly run: () => Promise<T>, private readonly now: () => number) {}

  get(fresh: boolean): Promise<T> {
    if (this.running) return this.running;
    if (!fresh && this.last && this.now() - this.last.at < CACHE_MS) return Promise.resolve(this.last);
    this.running = this.run().then((value) => {
      this.last = value;
      return value;
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }
}

interface RawProjects {
  at: number;
  state: OwnerListState;
  projects: OwnerProject[];
  truncated: boolean;
}

interface RawBotReports {
  bot: DiscoveredBot;
  reports: RawReport[] | null;
  more: boolean;
  unsupported: boolean;
}

interface RawReports {
  at: number;
  rosterFailed: boolean;
  truncated: boolean;
  bots: RawBotReports[];
}

export type OwnerBotName = (bot: DiscoveredBot, opaqueId: string) => string | null;

export class OabcOwnerListService {
  private readonly projects: SharedRead<RawProjects>;
  private readonly reports: SharedRead<RawReports>;

  constructor(private readonly runner: CliRunner, private readonly now: () => number = Date.now) {
    this.projects = new SharedRead(() => this.loadProjects(), now);
    this.reports = new SharedRead(() => this.loadReports(), now);
  }

  private async loadProjects(): Promise<RawProjects> {
    try {
      const { stdout } = await this.runner('orca', ['repo', 'list', '--json'], { timeoutMs: TIMEOUT_MS });
      const parsed = parseProjects(parseCliJson(stdout));
      if (parsed) return { at: this.now(), state: 'ready', ...parsed };
      return { at: this.now(), state: 'unavailable', projects: [], truncated: false };
    } catch (error) {
      return { at: this.now(), state: isUnknownCommand(error) ? 'unsupported' : 'unavailable', projects: [], truncated: false };
    }
  }

  private async readBot(bot: DiscoveredBot): Promise<RawBotReports> {
    try {
      const { stdout } = await this.runner(
        'orca',
        ['bot', 'item', 'list', `--bot=${bot.name}`, '--status', 'done', '--limit', String(REPORTS_PER_BOT), '--json'],
        { timeoutMs: TIMEOUT_MS },
      );
      const parsed = parseReports(parseCliJson(stdout));
      return { bot, reports: parsed?.reports ?? null, more: parsed?.more ?? false, unsupported: false };
    } catch (error) {
      return { bot, reports: null, more: false, unsupported: isUnknownCommand(error) };
    }
  }

  private async loadReports(): Promise<RawReports> {
    let roster: DiscoveredBot[];
    try {
      roster = await listBots(this.runner);
    } catch {
      return { at: this.now(), rosterFailed: true, truncated: false, bots: [] };
    }
    const bots = await mapLimited(roster.slice(0, MAX_BOTS), PARALLEL_READS, (bot) => this.readBot(bot));
    return {
      at: this.now(),
      rosterFailed: false,
      truncated: roster.length > MAX_BOTS || bots.some((entry) => entry.more),
      bots,
    };
  }

  async readProjects(fresh = false): Promise<OwnerProjects> {
    const raw = await this.projects.get(fresh);
    return {
      schemaVersion: OABC_OWNER_VIEW_SCHEMA_VERSION,
      observedAt: new Date(raw.at).toISOString(),
      state: raw.state,
      projects: raw.projects,
      truncated: raw.truncated,
    };
  }

  async readReports(botName: OwnerBotName, fresh = false): Promise<OwnerReports> {
    const raw = await this.reports.get(fresh);
    const failed = raw.bots.filter((entry) => !entry.reports);
    const state: OwnerListState = raw.rosterFailed
      ? 'unavailable'
      : failed.length === 0
        ? 'ready'
        : failed.length < raw.bots.length
          ? 'partial'
          : failed.every((entry) => entry.unsupported) ? 'unsupported' : 'unavailable';
    const nameOf = (bot: DiscoveredBot): { id: string; name: string } => {
      const id = opaqueDisplayId(bot.id, 'bot');
      return { id, name: botName(bot, id) || `Bot (${id})` };
    };
    const all = raw.bots.flatMap((entry) => {
      const { id, name } = nameOf(entry.bot);
      return (entry.reports ?? []).map((report) => ({
        at: report.closedAt ?? 0,
        report: {
          key: `rep_${createHash('sha256').update(`${entry.bot.id}\n${report.number}`).digest('hex').slice(0, 16)}`,
          botId: id,
          botName: name,
          number: report.number,
          title: report.title,
          note: report.note,
          closedAt: report.closedAt === null ? null : new Date(report.closedAt).toISOString(),
        },
      }));
    }).sort((a, b) => b.at - a.at);
    return {
      schemaVersion: OABC_OWNER_VIEW_SCHEMA_VERSION,
      observedAt: new Date(raw.at).toISOString(),
      state,
      reports: all.slice(0, MAX_REPORTS).map((entry) => entry.report),
      unread: failed.map((entry) => nameOf(entry.bot).name),
      truncated: raw.truncated || all.length > MAX_REPORTS,
    };
  }
}

const services = new WeakMap<object, OabcOwnerListService>();

/** One service for each server, keyed by its data store. */
export function oabcOwnerLists(owner: object, runner: CliRunner, now?: () => number): OabcOwnerListService {
  let service = services.get(owner);
  if (!service) {
    service = new OabcOwnerListService(runner, now);
    services.set(owner, service);
  }
  return service;
}

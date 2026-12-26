/**
 * OABC rules renderer / rule composer (DESIGN §12.2, §12.8 row 2A).
 *
 * Composes a deterministic, canonical SOUL.md from the private draft,
 * template body, generated Paths (b), protected How I work heading, selected
 * shared groups, work rules, Never (a/b) and the locked Group 8 suffix.
 *
 * The private Markdown grammar and final SOUL checks live in
 * `oabc-rules-store.ts` (`scanRulesMarkdown`) and are shared by every entry
 * point. The renderer never touches a bot home, ledger, route or publishes
 * anything.
 */

import {
  RulesMarkdownError,
  LOCKED_GROUP_CANONICAL_SHA256,
  RULES_DEFAULT_TEMPLATE_HEADINGS,
  computeSourceRevision,
  markdownEofLine,
  scanRulesMarkdown,
  sha256CanonicalJson,
  sha256HexBytes,
  transportRulesMarkdown,
  type LoadedRulesStore,
  type RulesBlockKind,
  type RulesGroupCatalogEntry,
  type RulesHeadingRecord,
  type RulesMarkdownErrorReason,
  type RulesMarkdownKind,
  type RulesMarkdownScan,
  type RulesTemplateCatalogEntry,
} from './oabc-rules-store';
import { inspectLocalPathSpelling } from './oabc-path-guard';

export const RULES_DELIMITER_TOKENS = {
  title: '<!-- oabc:title -->',
  preface: '<!-- oabc:preface -->',
  role: '<!-- oabc:role -->',
  work: '<!-- oabc:work -->',
  never: '<!-- oabc:never -->',
} as const;

export type PrivateSectionName = keyof typeof RULES_DELIMITER_TOKENS;
export const PRIVATE_SECTION_ORDER: readonly PrivateSectionName[] = [
  'title',
  'preface',
  'role',
  'work',
  'never',
];

export const PATHS_HEADING = '## Paths (b)';
export const HOW_I_WORK_HEADING = '## How I work';
export const NEVER_HEADING = '## Never (a/b)';
export const GROUP8_EXACT_HEADING = '## Cleanup after every job';
const GROUP8_FIRST_HEADING = { level: 2, text: 'Cleanup after every job' };
const PATHS_FIRST_HEADING = { level: 2, text: 'Paths (b)' };
const HOW_I_WORK_FIRST_HEADING = { level: 2, text: 'How I work' };
const NEVER_FIRST_HEADING = { level: 2, text: 'Never (a/b)' };

export const MACHINE_BINDING_TOKENS = {
  ORCA_JOBS_DIR: '<ORCA_JOBS_DIR>',
  ORCA_BACKUP_DIR: '<ORCA_BACKUP_DIR>',
  WORKSPACE_ROOT: '<WORKSPACE_ROOT>',
  ORCA_LAUNCHER_PATH: '<ORCA_LAUNCHER_PATH>',
} as const;

export type MachineBindingToken = keyof typeof MACHINE_BINDING_TOKENS;

/** Tokens emitted symbolically in the Paths table and retained in rule text. */
export const SYMBOLIC_PATH_TOKENS: readonly MachineBindingToken[] = [
  'ORCA_JOBS_DIR',
  'ORCA_BACKUP_DIR',
  'WORKSPACE_ROOT',
];

/**
 * Documented literal-example placeholders (RULE-TEXTS "Placeholders and
 * protected literals" and SATURDAY-RULE-SECTION §B). They are literal
 * examples supplied at use time and are never substituted by the renderer.
 */
export const LITERAL_EXAMPLE_TOKENS: readonly string[] = [
  '<name>',
  '<id>',
  '<job folder>',
  '<round>',
  '<model>',
  '<effort>',
  '<uuid>',
  '<item>',
  '<slug>',
  '<type>',
  '<what>',
  '<yyyymmdd>',
];

const LITERAL_EXAMPLE_SET = new Set(LITERAL_EXAMPLE_TOKENS);

export type RulesRenderErrorCode =
  | 'RULE_SCHEMA_INVALID'
  | 'RULE_DIGEST_MISMATCH'
  | 'RULE_LOCKED_GROUP'
  | 'OPEN_RULE'
  | 'PLACEHOLDER_UNRESOLVED';

export type RulesRenderSource = 'private' | 'template' | `group:${string}` | 'soul';

export interface RulesRenderDiagnostic {
  readonly reason: RulesMarkdownErrorReason;
  readonly line: number;
  readonly source: RulesRenderSource;
}

export class RulesRenderError extends Error {
  readonly code: RulesRenderErrorCode;
  readonly detail?: string;
  readonly diagnostic?: RulesRenderDiagnostic;
  readonly line?: number;

  constructor(
    code: RulesRenderErrorCode,
    message: string,
    detail?: string,
    diagnostic?: RulesRenderDiagnostic,
    line?: number,
  ) {
    super(message);
    this.name = 'RulesRenderError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
    if (diagnostic !== undefined) this.diagnostic = diagnostic;
    if (line !== undefined) this.line = line;
  }
}

export interface PrivateRuleSections {
  /** Canonical private Markdown including the delimiters (for botSha256). */
  readonly raw: string;
  readonly title: string;
  readonly preface: string;
  readonly role: string;
  readonly work: string;
  readonly never: string;
}

export interface RulesMachineBindings {
  ORCA_JOBS_DIR: string;
  ORCA_BACKUP_DIR: string;
  WORKSPACE_ROOT: string;
  ORCA_LAUNCHER_PATH?: string;
  /** Optional camelCase aliases accepted for callers that do not use token keys. */
  jobsDir?: string;
  backupDir?: string;
  workspaceRoot?: string;
  launcherPath?: string;
}

export interface RenderSkillManifestEntry {
  path: string;
  version: string;
  rawSha256: string;
}

export interface RenderRulesInput {
  store: LoadedRulesStore;
  templateId: string;
  privateMarkdown: string | Uint8Array;
  bindings: RulesMachineBindings;
  skillManifest?: readonly RenderSkillManifestEntry[];
  /** Release gates that are still open must refuse rendering. */
  openGates?: readonly string[];
}

export interface RenderedRulesSoul {
  readonly soul: string;
  readonly bytes: Buffer;
  readonly renderedSha256: string;
  readonly sourceRevision: string;
  readonly botSha256: string;
  readonly catalogSha256: string;
  readonly conflictsSha256: string;
  readonly templateId: string;
  readonly templateSha256: string;
  readonly groups: readonly { id: string; sha256: string }[];
  readonly machineValuesSha256: string;
  readonly skillManifestSha256: string;
  readonly sections: PrivateRuleSections;
}

export type RenderRulesResult =
  | { ok: true; result: RenderedRulesSoul }
  | {
      ok: false;
      code: RulesRenderErrorCode;
      message: string;
      detail?: string;
      diagnostic?: RulesRenderDiagnostic;
      line?: number;
    };

function invalid(message: string, detail?: string): never {
  throw new RulesRenderError('RULE_SCHEMA_INVALID', message, detail);
}

function renderDiagnosticError(
  reason: RulesMarkdownErrorReason,
  line: number,
  source: RulesRenderSource,
  message = `markdown ${reason}`,
): RulesRenderError {
  return new RulesRenderError('RULE_SCHEMA_INVALID', message, undefined, { reason, line, source });
}

function mapMarkdownErrorToRender(error: unknown, source: RulesRenderSource): RulesRenderError {
  if (error instanceof RulesRenderError) return error;
  if (error instanceof RulesMarkdownError) {
    return renderDiagnosticError(error.reason, error.line, source);
  }
  throw error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// ---------------------------------------------------------------------------
// Prepared pieces and composition helpers
// ---------------------------------------------------------------------------

export interface RulesAssemblyPiece {
  readonly source?: RulesRenderSource;
  readonly text: string;
  readonly headings: readonly RulesHeadingRecord[];
  readonly firstBlock: RulesBlockKind;
  readonly lastBlock: RulesBlockKind;
}

export interface AssembledRulesHeading extends RulesHeadingRecord {
  readonly source: RulesRenderSource;
}

interface PreparedPiece extends RulesAssemblyPiece {
  source: RulesRenderSource;
  headings: RulesHeadingRecord[];
  lineOffset: number;
  allowSubstitution: boolean;
}

type ExpectedHeading = AssembledRulesHeading;

function canonicalLines(canonical: string): string[] {
  if (canonical === '\n') return [];
  return canonical.slice(0, -1).split('\n');
}

function trimBlankEdgeLines(lines: readonly string[]): { start: number; end: number; text: string } {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start += 1;
  while (end > start && lines[end - 1] === '') end -= 1;
  return { start, end, text: lines.slice(start, end).join('\n') };
}

function scanPiece(kind: RulesMarkdownKind, input: string | Uint8Array, source: RulesRenderSource): RulesMarkdownScan {
  try {
    return scanRulesMarkdown(input, kind);
  } catch (error) {
    throw mapMarkdownErrorToRender(error, source);
  }
}

function transportPiece(input: unknown, source: RulesRenderSource): string {
  try {
    return transportRulesMarkdown(input);
  } catch (error) {
    throw mapMarkdownErrorToRender(error, source);
  }
}

function pieceFromSoulText(
  text: string,
  source: RulesRenderSource,
  lineOffset: number,
  allowSubstitution: boolean,
): PreparedPiece {
  if (text === '') {
    return {
      source,
      text: '',
      headings: [],
      firstBlock: null,
      lastBlock: null,
      lineOffset,
      allowSubstitution,
    };
  }
  const scan = scanPiece('soul', text, source);
  return {
    source,
    text,
    headings: scan.headings.slice(),
    firstBlock: scan.firstBlock,
    lastBlock: scan.lastBlock,
    lineOffset,
    allowSubstitution,
  };
}

function pieceFromPrivateSection(
  section: NonNullable<RulesMarkdownScan['sections']>[PrivateSectionName],
): PreparedPiece {
  const offset = section.trimmedStartLine - 1;
  const headings = section.headings.map((heading) => ({
    level: heading.level,
    text: heading.text,
    line: heading.line - offset,
  }));
  return {
    source: 'private',
    text: section.text,
    headings,
    firstBlock: section.text === '' ? null : section.firstBlock,
    lastBlock: section.text === '' ? null : section.lastBlock,
    lineOffset: section.trimmedStartLine,
    allowSubstitution: true,
  };
}

function pieceFromTemplateBody(canonical: string, scan: RulesMarkdownScan): PreparedPiece {
  const lines = canonicalLines(canonical);
  const rawBody = lines.slice(1);
  const trimmed = trimBlankEdgeLines(rawBody);
  const text = trimmed.text;
  const lineOffset = 2 + trimmed.start;
  if (text === '') {
    return {
      source: 'template',
      text: '',
      headings: [],
      firstBlock: null,
      lastBlock: null,
      lineOffset,
      allowSubstitution: true,
    };
  }
  const bodyScan = scanPiece('soul', text, 'template');
  const expectedHeadings = scan.headings.slice(1).map((heading) => ({
    level: heading.level,
    text: heading.text,
    line: heading.line - 1 - trimmed.start,
  }));
  compareHeadingSequences(expectedHeadings, bodyScan.headings, 'template', lineOffset);
  return {
    source: 'template',
    text,
    headings: bodyScan.headings.map((heading) => ({ ...heading })),
    firstBlock: bodyScan.firstBlock,
    lastBlock: bodyScan.lastBlock,
    lineOffset,
    allowSubstitution: true,
  };
}

function pieceFromGroup(
  id: string,
  canonical: string,
  scan: RulesMarkdownScan,
): PreparedPiece {
  const lines = canonicalLines(canonical);
  const trimmed = trimBlankEdgeLines(lines);
  const text = trimmed.text;
  const lineOffset = 1 + trimmed.start;
  const headings = scan.headings.map((heading) => ({
    level: heading.level,
    text: heading.text,
    line: heading.line - trimmed.start,
  }));
  return {
    source: `group:${id}`,
    text,
    headings,
    firstBlock: text === '' ? null : scan.firstBlock,
    lastBlock: text === '' ? null : scan.lastBlock,
    lineOffset,
    allowSubstitution: id !== '8',
  };
}

function compareHeadingSequences(
  expected: readonly RulesHeadingRecord[],
  actual: readonly RulesHeadingRecord[],
  source: RulesRenderSource,
  lineOffset: number,
): void {
  const max = Math.max(expected.length, actual.length);
  for (let index = 0; index < max; index += 1) {
    const exp = expected[index];
    const act = actual[index];
    if (exp && act && exp.level === act.level && exp.text === act.text && exp.line === act.line) continue;
    let line: number;
    if (act) line = act.line + lineOffset - 1;
    else {
      const lastLine = actual.length > 0 ? actual[actual.length - 1].line : 0;
      line = lastLine + lineOffset;
    }
    throw renderDiagnosticError('FINAL_HEADINGS', line, source);
  }
}

function substitutePiece(piece: PreparedPiece, launcherPath: string | undefined): PreparedPiece {
  if (!piece.allowSubstitution || launcherPath === undefined) return piece;
  const token = MACHINE_BINDING_TOKENS.ORCA_LAUNCHER_PATH;
  if (!piece.text.includes(token)) return piece;
  const nextText = piece.text.split(token).join(launcherPath);
  let scan: RulesMarkdownScan;
  try {
    scan = scanRulesMarkdown(nextText, 'soul');
  } catch (error) {
    if (error instanceof RulesMarkdownError) {
      throw renderDiagnosticError(error.reason, error.line + piece.lineOffset - 1, piece.source);
    }
    throw error;
  }
  compareHeadingSequences(piece.headings, scan.headings, piece.source, piece.lineOffset);
  if (scan.firstBlock !== piece.firstBlock || scan.lastBlock !== piece.lastBlock) {
    throw renderDiagnosticError('FINAL_HEADINGS', piece.lineOffset, piece.source);
  }
  const cleanText = scan.canonical === '\n' ? '' : scan.canonical.slice(0, -1);
  return {
    ...piece,
    text: cleanText,
    headings: scan.headings.map((heading) => ({ ...heading })),
  };
}

/**
 * Production piece assembler used by `renderRulesSoul` and the direct
 * boundary-composition tests. Joins non-empty pieces with `\n\n`, or
 * `\n\n* * *\n\n` between a list-ending left piece and a list-starting right
 * piece, and returns the expected absolute heading records from piece metadata.
 */
export function assembleRulesMarkdownPieces(pieces: readonly RulesAssemblyPiece[]): {
  assembled: string;
  expectedHeadings: AssembledRulesHeading[];
} {
  let assembled = '';
  const expectedHeadings: AssembledRulesHeading[] = [];
  let previous: RulesAssemblyPiece | null = null;
  for (const piece of pieces) {
    if (piece.text === '') continue;
    let startLine: number;
    if (previous === null) {
      startLine = 1;
      assembled = piece.text;
    } else {
      const separator = previous.lastBlock === 'list' && piece.firstBlock === 'list'
        ? '\n\n* * *\n\n'
        : '\n\n';
      assembled += separator;
      startLine = assembled.split('\n').length;
      assembled += piece.text;
    }
    for (const heading of piece.headings) {
      expectedHeadings.push({
        level: heading.level,
        text: heading.text,
        line: startLine + heading.line - 1,
        source: piece.source ?? 'soul',
      });
    }
    previous = piece;
  }
  return { assembled, expectedHeadings };
}

// ---------------------------------------------------------------------------
// Delimiters, OPEN rules, tokens and protected headings
// ---------------------------------------------------------------------------

/**
 * Parse the canonical private Markdown draft with the shared grammar checker.
 * Delimiters are stripped from the returned section bodies; `raw` keeps the
 * canonical input including the delimiters.
 */
export function parsePrivateRuleSections(input: string | Uint8Array): PrivateRuleSections {
  let scan: RulesMarkdownScan;
  try {
    scan = scanRulesMarkdown(input, 'private');
  } catch (error) {
    throw mapMarkdownErrorToRender(error, 'private');
  }
  const sections = scan.sections!;
  return {
    raw: scan.canonical,
    title: sections.title.text,
    preface: sections.preface.text,
    role: sections.role.text,
    work: sections.work.text,
    never: sections.never.text,
  };
}

function stripMarkdownListPrefixes(line: string): string {
  let current = line.trimStart();
  for (;;) {
    if (current.startsWith('>')) {
      current = current.slice(1).trimStart();
      continue;
    }
    const match = /^(?:[-+*](?:[ \t]+|$)|\d{1,9}[.)](?:[ \t]+|$))/.exec(current);
    if (!match) return current;
    current = current.slice(match[0].length).trimStart();
  }
}

/** ASCII case-insensitive `OPEN:` line check after trimming whitespace/list prefixes. */
export function isOpenRuleLine(line: string): boolean {
  return /^OPEN[ \t]*:/i.test(stripMarkdownListPrefixes(line));
}

function linesOf(text: string): string[] {
  if (text === '') return [];
  return text.split('\n');
}

function assertNoOpenRule(label: string, text: string, lineOffset: number): void {
  const lines = linesOf(text);
  for (let index = 0; index < lines.length; index += 1) {
    if (isOpenRuleLine(lines[index])) {
      throw new RulesRenderError(
        'OPEN_RULE',
        `${label} contains an OPEN rule`,
        label,
        undefined,
        lineOffset + index,
      );
    }
  }
}

const ANGLE_TOKEN_PATTERN = /<[^<>\r\n]+>/g;

function assertKnownTokens(
  label: string,
  text: string,
  allowed: ReadonlySet<string>,
  lineOffset: number,
): void {
  const lines = linesOf(text);
  for (let index = 0; index < lines.length; index += 1) {
    const tokens = lines[index].match(ANGLE_TOKEN_PATTERN) ?? [];
    for (const token of tokens) {
      if (allowed.has(token)) continue;
      throw new RulesRenderError(
        'PLACEHOLDER_UNRESOLVED',
        `${label} contains an unresolved placeholder`,
        token,
        undefined,
        lineOffset + index,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Machine bindings and path table
// ---------------------------------------------------------------------------

function bindingValue(bindings: RulesMachineBindings, token: MachineBindingToken): unknown {
  if (!isPlainObject(bindings)) return undefined;
  if (Object.prototype.hasOwnProperty.call(bindings, token)) {
    return (bindings as unknown as Record<string, unknown>)[token];
  }
  const alias: Record<MachineBindingToken, keyof RulesMachineBindings> = {
    ORCA_JOBS_DIR: 'jobsDir',
    ORCA_BACKUP_DIR: 'backupDir',
    WORKSPACE_ROOT: 'workspaceRoot',
    ORCA_LAUNCHER_PATH: 'launcherPath',
  };
  return (bindings as Record<string, unknown>)[alias[token] as string];
}

function validateMachinePath(token: MachineBindingToken, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RulesRenderError('PLACEHOLDER_UNRESOLVED', `${token} binding is missing`, token);
  }
  if (value !== value.normalize('NFC')) {
    throw new RulesRenderError('PLACEHOLDER_UNRESOLVED', `${token} binding is not NFC`, token);
  }
  if (/[\r\n"'`|<>]/.test(value)) {
    throw new RulesRenderError('PLACEHOLDER_UNRESOLVED', `${token} binding contains a forbidden character`, token);
  }
  const inspected = inspectLocalPathSpelling(value);
  if (!inspected.ok) {
    throw new RulesRenderError('PLACEHOLDER_UNRESOLVED', `${token} binding is not a safe local path`, token);
  }
  if (inspected.value.absolutePath !== value) {
    throw new RulesRenderError('PLACEHOLDER_UNRESOLVED', `${token} binding is not a canonical local path`, token);
  }
  return value;
}

function buildPathsSection(bindings: RulesMachineBindings): string {
  const values = new Map<MachineBindingToken, string>();
  for (const token of SYMBOLIC_PATH_TOKENS) {
    values.set(token, validateMachinePath(token, bindingValue(bindings, token)));
  }
  const rows = SYMBOLIC_PATH_TOKENS.map((token) =>
    `| \`${MACHINE_BINDING_TOKENS[token]}\` | \`${values.get(token)!}\` |`);
  return [
    PATHS_HEADING,
    '',
    '| Placeholder | Verified value |',
    '|---|---|',
    ...rows,
  ].join('\n');
}

function computeMachineValuesDigest(used: Map<MachineBindingToken, string>): string {
  const map: Record<string, string> = {};
  for (const token of [...used.keys()].sort()) {
    map[token] = used.get(token)!;
  }
  return sha256CanonicalJson(map);
}

function computeSkillManifestDigest(entries: readonly RenderSkillManifestEntry[] | undefined): string {
  if (entries === undefined) return sha256CanonicalJson([]);
  if (!Array.isArray(entries)) invalid('skillManifest must be an array');
  const normalized: RenderSkillManifestEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) invalid('skillManifest entry must be an object');
    const path = entry.path;
    const version = entry.version;
    const rawSha256 = entry.rawSha256;
    if (typeof path !== 'string' || path.length === 0 || path.includes('\\') || path.startsWith('/')
      || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
      invalid('skillManifest entry has an unsafe relative path');
    }
    if (typeof version !== 'string' || version.length === 0 || /[\r\n]/.test(version)) {
      invalid('skillManifest entry has an invalid version');
    }
    if (!isSha256(rawSha256)) invalid('skillManifest entry has an invalid rawSha256');
    const key = path.normalize('NFC');
    if (seen.has(key)) invalid('skillManifest contains a duplicate path');
    seen.add(key);
    normalized.push({ path, version, rawSha256 });
  }
  normalized.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return sha256CanonicalJson(normalized);
}

function catalogHeadingToHeading(heading: string): { level: number; text: string } | null {
  const match = /^(#{1,6}) (.+)$/.exec(heading);
  if (!match) return null;
  return { level: match[1].length, text: match[2] };
}

function findTemplate(store: LoadedRulesStore, templateId: string): RulesTemplateCatalogEntry {
  if (!isPlainObject(store) || typeof templateId !== 'string' || templateId.length === 0) {
    invalid('render request is invalid');
  }
  const catalog = store.catalog;
  if (!isPlainObject(catalog) || !Array.isArray(catalog.templates)) {
    invalid('rules store catalog templates are missing');
  }
  const template = catalog.templates.find((entry) => entry.id === templateId);
  if (!template) invalid(`unknown role template ${templateId}`);
  if (!Array.isArray(template.groups)) invalid(`role template ${templateId} groups are invalid`);
  return template;
}

function selectedCatalogGroups(
  store: LoadedRulesStore,
  template: RulesTemplateCatalogEntry,
): RulesGroupCatalogEntry[] {
  const catalog = store.catalog;
  if (!isPlainObject(catalog) || !Array.isArray(catalog.groups)) {
    invalid('rules store catalog groups are missing');
  }
  const group8 = catalog.groups.find((group) => group.id === '8');
  if (!group8) {
    throw new RulesRenderError('RULE_LOCKED_GROUP', 'locked group 8 is missing');
  }
  if (group8.heading !== GROUP8_EXACT_HEADING) {
    throw new RulesRenderError('RULE_LOCKED_GROUP', 'locked group 8 heading does not match the required heading');
  }
  if (group8.sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
    throw new RulesRenderError('RULE_DIGEST_MISMATCH', 'locked group 8 digest does not match the pinned canonical digest');
  }
  const wanted = new Set<string>(template.groups);
  wanted.add('8');
  return catalog.groups.filter((group) => wanted.has(group.id));
}

interface PreparedTemplate {
  canonical: string;
  sha256: string;
  piece: PreparedPiece;
}

function prepareTemplate(
  store: LoadedRulesStore,
  template: RulesTemplateCatalogEntry,
): PreparedTemplate {
  const raw = store.templates[template.id];
  const canonical = transportPiece(raw, 'template');
  const bytes = Buffer.from(canonical, 'utf8');
  const sha256 = sha256HexBytes(bytes);
  const scan = scanPiece('template', canonical, 'template');
  const expectedDefaultHeading = RULES_DEFAULT_TEMPLATE_HEADINGS[template.id];
  if (expectedDefaultHeading !== undefined && canonical.split('\n')[0] !== expectedDefaultHeading) {
    throw renderDiagnosticError('HEADING_POSITION', 1, 'template');
  }
  if (sha256 !== template.sha256) {
    throw new RulesRenderError('RULE_DIGEST_MISMATCH', `role template ${template.id} digest does not match the catalog`);
  }
  return { canonical, sha256, piece: pieceFromTemplateBody(canonical, scan) };
}

interface PreparedGroup {
  entry: RulesGroupCatalogEntry;
  canonical: string;
  sha256: string;
  piece: PreparedPiece;
}

function prepareGroup(store: LoadedRulesStore, entry: RulesGroupCatalogEntry): PreparedGroup {
  const source: RulesRenderSource = `group:${entry.id}`;
  const raw = store.groups[entry.id];
  const canonical = transportPiece(raw, source);
  const bytes = Buffer.from(canonical, 'utf8');
  const sha256 = sha256HexBytes(bytes);
  if (entry.id === '8' && sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
    throw new RulesRenderError('RULE_DIGEST_MISMATCH', 'locked group 8 digest does not match the pinned canonical digest');
  }
  const scan = scanPiece('group', canonical, source);
  const required = catalogHeadingToHeading(entry.heading);
  const first = scan.headings[0];
  if (!required || !first || first.line !== 1 || first.level !== required.level || first.text !== required.text) {
    throw renderDiagnosticError('HEADING_POSITION', 1, source);
  }
  if (sha256 !== entry.sha256) {
    throw new RulesRenderError('RULE_DIGEST_MISMATCH', `group ${entry.id} digest does not match the catalog`);
  }
  return {
    entry,
    canonical,
    sha256,
    piece: pieceFromGroup(entry.id, canonical, scan),
  };
}

function firstDifferingTailLine(actualCanonical: string, expectedSuffix: string, expectedStartLine: number): number {
  const actualLines = canonicalLines(actualCanonical);
  const expectedLines = canonicalLines(expectedSuffix);
  const startIndex = expectedStartLine - 1;
  for (let index = 0; index < expectedLines.length; index += 1) {
    const lineNumber = expectedStartLine + index;
    const actualLine = actualLines[startIndex + index];
    if (actualLine === undefined) return actualLines.length + 1;
    if (actualLine !== expectedLines[index]) return lineNumber;
  }
  if (actualLines.length > startIndex + expectedLines.length) {
    return expectedStartLine + expectedLines.length;
  }
  return actualLines.length + 1;
}

function lockedGroupError(line: number, message: string): RulesRenderError {
  return new RulesRenderError(
    'RULE_LOCKED_GROUP',
    message,
    undefined,
    { reason: 'FINAL_GROUP8', line, source: 'soul' },
  );
}

function finalHeadingsError(line: number, message: string): RulesRenderError {
  return new RulesRenderError(
    'RULE_SCHEMA_INVALID',
    message,
    undefined,
    { reason: 'FINAL_HEADINGS', line, source: 'soul' },
  );
}

function validateFinalRenderedSoul(
  finalScan: RulesMarkdownScan,
  canonicalSoul: string,
  expectedHeadings: readonly ExpectedHeading[],
  roleHeading: { level: number; text: string },
  group8Canonical: string,
): void {
  const actual = finalScan.headings;
  const eofLine = markdownEofLine(canonicalSoul);

  const expectedGroup8 = expectedHeadings.find((heading) => heading.source === 'group:8');
  if (!expectedGroup8) {
    throw lockedGroupError(eofLine, 'rendered SOUL is missing the locked Group 8 heading');
  }
  const group8Matches = actual.filter(
    (heading) => heading.level === expectedGroup8.level && heading.text === expectedGroup8.text,
  );
  if (group8Matches.length === 0) {
    throw lockedGroupError(eofLine, 'rendered SOUL must contain the locked Group 8 heading');
  }
  if (group8Matches.length > 1) {
    const extra = group8Matches.find((heading) => heading.line !== expectedGroup8.line) ?? group8Matches[1];
    throw lockedGroupError(extra.line, 'rendered SOUL must contain the locked Group 8 heading exactly once');
  }
  if (!canonicalSoul.endsWith(group8Canonical)) {
    const line = firstDifferingTailLine(canonicalSoul, group8Canonical, expectedGroup8.line);
    throw lockedGroupError(line, 'locked Group 8 must be the final suffix of rendered SOUL');
  }

  const max = Math.max(expectedHeadings.length, actual.length);
  for (let index = 0; index < max; index += 1) {
    const exp = expectedHeadings[index];
    const act = actual[index];
    if (!exp && act) {
      throw finalHeadingsError(act.line, 'rendered SOUL contains an unexpected heading');
    }
    if (exp && !act) {
      throw finalHeadingsError(eofLine, 'rendered SOUL is missing an expected heading');
    }
    if (
      exp.level !== act.level
      || exp.text !== act.text
      || exp.line !== act.line
    ) {
      throw finalHeadingsError(act.line, 'rendered SOUL heading does not match the expected sequence');
    }
  }

  // Only template/group headings are barred from repeating the role text, at any level.
  // The sequence check above already proved that actual[index] matches expectedHeadings[index].
  const repeatedRole = actual.find((heading, index) => {
    const { source } = expectedHeadings[index];
    return heading.text === roleHeading.text && (source === 'template' || source.startsWith('group:'));
  });
  if (repeatedRole) {
    throw finalHeadingsError(repeatedRole.line, 'rendered SOUL repeats the protected role heading');
  }
  // Each protected heading is counted by exact (level, text), from every source.
  const protectedHeadings = [
    PATHS_FIRST_HEADING,
    roleHeading,
    HOW_I_WORK_FIRST_HEADING,
    NEVER_FIRST_HEADING,
  ];
  for (const protectedHeading of protectedHeadings) {
    const matches = actual.filter(
      (heading) => heading.level === protectedHeading.level && heading.text === protectedHeading.text,
    );
    if (matches.length === 0) {
      throw finalHeadingsError(eofLine, 'rendered SOUL is missing a protected heading');
    }
    if (matches.length > 1) {
      throw finalHeadingsError(matches[1].line, 'rendered SOUL contains a duplicate protected heading');
    }
  }
  if (actual.filter((heading) => heading.level === 1).length !== 1) {
    const extraH1 = actual.filter((heading) => heading.level === 1)[1];
    throw finalHeadingsError(extraH1 ? extraH1.line : eofLine, 'rendered SOUL must contain exactly one H1 heading');
  }
}

export interface ValidateRenderedSoulExpectation {
  readonly expectedHeadings: readonly (RulesHeadingRecord & { source?: RulesRenderSource })[];
  readonly roleHeading: { level: number; text: string };
  readonly group8Canonical: string | Uint8Array;
}

/**
 * Direct final-validator entry point used by the renderer and focused tests.
 * It scans the complete candidate bytes as `soul`, checks the canonical
 * invariant, the exact heading sequence/positions and the locked Group 8
 * suffix. Throws `RulesRenderError` with a grammar or FINAL_* diagnostic.
 */
export function validateRenderedRulesSoul(
  input: string | Uint8Array,
  expectation: ValidateRenderedSoulExpectation,
): RulesMarkdownScan {
  let scan: RulesMarkdownScan;
  try {
    scan = scanRulesMarkdown(input, 'soul');
  } catch (error) {
    throw mapMarkdownErrorToRender(error, 'soul');
  }
  const inputBytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  if (!inputBytes.equals(Buffer.from(scan.canonical, 'utf8'))) {
    throw finalHeadingsError(1, 'rendered SOUL canonical invariant failed');
  }
  const group8Canonical = typeof expectation.group8Canonical === 'string'
    ? expectation.group8Canonical
    : Buffer.from(expectation.group8Canonical).toString('utf8');
  const expectedHeadings: ExpectedHeading[] = expectation.expectedHeadings.map((heading) => ({
    level: heading.level,
    text: heading.text,
    line: heading.line,
    source: heading.source ?? 'soul',
  }));
  validateFinalRenderedSoul(scan, scan.canonical, expectedHeadings, expectation.roleHeading, group8Canonical);
  return scan;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render the canonical SOUL.md bytes, rendered SHA-256 and combined source
 * revision. Throws `RulesRenderError` with a stable code on refusal.
 */
export function renderRulesSoul(input: RenderRulesInput): RenderedRulesSoul {
  if (!isPlainObject(input)) invalid('render request must be an object');
  if (!isPlainObject(input.store)) invalid('render request is missing the verified rules store');
  if (typeof input.templateId !== 'string') invalid('render request is missing templateId');
  if (input.openGates !== undefined) {
    if (!Array.isArray(input.openGates)) invalid('openGates must be an array');
    if (input.openGates.some((gate) => typeof gate !== 'string' || gate.trim() !== '')) {
      throw new RulesRenderError('OPEN_RULE', 'a release gate is still open');
    }
  }

  const store = input.store;
  if (!isSha256(store.catalogSha256) || !isSha256(store.conflictsSha256)) {
    invalid('rules store digests are missing');
  }
  const template = findTemplate(store, input.templateId);
  const groupEntries = selectedCatalogGroups(store, template);

  // Markdown order: template, selected groups in catalog order, private.
  const templatePrepared = prepareTemplate(store, template);
  const groupPrepared = groupEntries.map((entry) => prepareGroup(store, entry));

  let privateScan: RulesMarkdownScan;
  try {
    privateScan = scanRulesMarkdown(input.privateMarkdown, 'private');
  } catch (error) {
    throw mapMarkdownErrorToRender(error, 'private');
  }
  const privateSections = privateScan.sections!;
  const parsedSections: PrivateRuleSections = {
    raw: privateScan.canonical,
    title: privateSections.title.text,
    preface: privateSections.preface.text,
    role: privateSections.role.text,
    work: privateSections.work.text,
    never: privateSections.never.text,
  };
  const roleHeadingRecord = privateSections.role.headings[0];
  if (!roleHeadingRecord) invalid('private role section is missing its heading');
  const roleHeading = { level: roleHeadingRecord.level, text: roleHeadingRecord.text };

  const privatePieces: Record<PrivateSectionName, PreparedPiece> = {
    title: pieceFromPrivateSection(privateSections.title),
    preface: pieceFromPrivateSection(privateSections.preface),
    role: pieceFromPrivateSection(privateSections.role),
    work: pieceFromPrivateSection(privateSections.work),
    never: pieceFromPrivateSection(privateSections.never),
  };

  const groupBySource = new Map(groupPrepared.map((group) => [`group:${group.entry.id}`, group]));
  const contentBeforeSubstitution = [
    privatePieces.title.text,
    privatePieces.preface.text,
    templatePrepared.piece.text,
    privatePieces.role.text,
    privatePieces.work.text,
    privatePieces.never.text,
    ...groupPrepared.map((group) => group.canonical),
  ].join('\n');

  // OPEN rules in every source, with the first offending source line.
  assertNoOpenRule('private Markdown', privatePieces.title.text, privatePieces.title.lineOffset);
  assertNoOpenRule('private Markdown', privatePieces.preface.text, privatePieces.preface.lineOffset);
  assertNoOpenRule('private Markdown', privatePieces.role.text, privatePieces.role.lineOffset);
  assertNoOpenRule('private Markdown', privatePieces.work.text, privatePieces.work.lineOffset);
  assertNoOpenRule('private Markdown', privatePieces.never.text, privatePieces.never.lineOffset);
  assertNoOpenRule('role template', templatePrepared.piece.text, templatePrepared.piece.lineOffset);
  for (const group of groupPrepared) {
    assertNoOpenRule(`group ${group.entry.id}`, group.canonical, 1);
  }

  // Token registry across all content that will be emitted.
  const allowedInputTokens = new Set<string>([
    ...Object.values(MACHINE_BINDING_TOKENS),
    ...LITERAL_EXAMPLE_TOKENS,
  ]);
  const privateSectionLabels: Record<PrivateSectionName, string> = {
    title: 'private title',
    preface: 'private preface',
    role: 'private role',
    work: 'private work',
    never: 'private Never',
  };
  for (const name of PRIVATE_SECTION_ORDER) {
    const piece = privatePieces[name];
    assertKnownTokens(privateSectionLabels[name], piece.text, allowedInputTokens, piece.lineOffset);
  }
  assertKnownTokens(
    'role template',
    templatePrepared.piece.text,
    allowedInputTokens,
    templatePrepared.piece.lineOffset,
  );
  for (const group of groupPrepared) {
    assertKnownTokens(`group ${group.entry.id}`, group.canonical, allowedInputTokens, 1);
  }

  const usedMachineValues = new Map<MachineBindingToken, string>();
  const pathsSection = buildPathsSection(input.bindings);
  for (const token of SYMBOLIC_PATH_TOKENS) {
    usedMachineValues.set(token, validateMachinePath(token, bindingValue(input.bindings, token)));
  }
  let launcherPath: string | undefined;
  if (contentBeforeSubstitution.includes(MACHINE_BINDING_TOKENS.ORCA_LAUNCHER_PATH)) {
    launcherPath = validateMachinePath(
      'ORCA_LAUNCHER_PATH',
      bindingValue(input.bindings, 'ORCA_LAUNCHER_PATH'),
    );
    usedMachineValues.set('ORCA_LAUNCHER_PATH', launcherPath);
  }

  const pathsPiece = pieceFromSoulText(pathsSection, 'soul', 1, false);
  const howPiece = pieceFromSoulText(HOW_I_WORK_HEADING, 'soul', 1, false);
  const sharedGroups = groupPrepared.filter((group) => group.entry.id !== '8');
  const group8 = groupBySource.get('group:8');
  if (!group8) throw new RulesRenderError('RULE_LOCKED_GROUP', 'locked group 8 is missing');

  const orderedPieces: PreparedPiece[] = [
    privatePieces.title,
    privatePieces.preface,
    templatePrepared.piece,
    pathsPiece,
    privatePieces.role,
    howPiece,
    ...sharedGroups.map((group) => group.piece),
    privatePieces.work,
    privatePieces.never,
    group8.piece,
  ];

  const substitutedPieces = orderedPieces.map((piece) => substitutePiece(piece, launcherPath));
  const { assembled, expectedHeadings } = assembleRulesMarkdownPieces(substitutedPieces);

  let soul: string;
  try {
    soul = transportRulesMarkdown(assembled);
  } catch (error) {
    throw mapMarkdownErrorToRender(error, 'soul');
  }
  const bytes = Buffer.from(soul, 'utf8');

  let finalScan: RulesMarkdownScan;
  try {
    finalScan = scanRulesMarkdown(bytes, 'soul');
  } catch (error) {
    throw mapMarkdownErrorToRender(error, 'soul');
  }
  if (finalScan.canonical !== soul) {
    throw finalHeadingsError(1, 'rendered SOUL canonical invariant failed');
  }
  validateFinalRenderedSoul(finalScan, soul, expectedHeadings, roleHeading, group8.canonical);

  assertNoOpenRule('rendered SOUL', soul, 1);
  const allowedRenderedTokens = new Set<string>([
    ...SYMBOLIC_PATH_TOKENS.map((token) => MACHINE_BINDING_TOKENS[token]),
    ...LITERAL_EXAMPLE_TOKENS,
  ]);
  assertKnownTokens('rendered SOUL', soul, allowedRenderedTokens, 1);

  const renderedSha256 = sha256HexBytes(bytes);
  const skillManifestSha256 = computeSkillManifestDigest(input.skillManifest);
  const machineValuesSha256 = computeMachineValuesDigest(usedMachineValues);
  const botSha256 = sha256HexBytes(Buffer.from(parsedSections.raw, 'utf8'));
  const selectedForRevision = groupEntries.map((group) => ({ id: group.id, sha256: group.sha256 }));
  const sourceRevision = computeSourceRevision({
    catalogSha256: store.catalogSha256,
    conflictsSha256: store.conflictsSha256,
    templateId: template.id,
    templateSha256: templatePrepared.sha256,
    groups: selectedForRevision,
    botSha256,
    machineValuesSha256,
    skillManifestSha256,
  });

  return {
    soul,
    bytes,
    renderedSha256,
    sourceRevision,
    botSha256,
    catalogSha256: store.catalogSha256,
    conflictsSha256: store.conflictsSha256,
    templateId: template.id,
    templateSha256: templatePrepared.sha256,
    groups: selectedForRevision,
    machineValuesSha256,
    skillManifestSha256,
    sections: parsedSections,
  };
}

/** Non-throwing wrapper returning the stable `{ok:false,code}` result. */
export function renderRulesSoulSafe(input: RenderRulesInput): RenderRulesResult {
  try {
    return { ok: true, result: renderRulesSoul(input) };
  } catch (error) {
    if (error instanceof RulesRenderError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.detail ? { detail: error.detail } : {}),
        ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
        ...(error.line !== undefined ? { line: error.line } : {}),
      };
    }
    throw error;
  }
}

/** Alias with an explicit descriptive name used by callers/docs. */
export const renderRulesMarkdown = renderRulesSoul;
/** Alias matching the combined source revision terminology in DESIGN §12.2. */
export const computeRulesSourceRevision = computeSourceRevision;

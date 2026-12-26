/**
 * OABC rules & templates store (DESIGN §12.2, chunk 1B).
 *
 * - Canonical Markdown and strict/canonical JSON bytes.
 * - Closed catalog schema 1 with locked group 8 cleanup membership/content.
 * - Packaged defaults provenance verification and locked runtime seeding.
 * - Combined source revision hash for later preview/apply chunks.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { withProcessLock } from './oabc-locks';
import { isLexicallyContained, resolveLocalRoot } from './oabc-path-guard';
import {
  CONFLICTS_SCHEMA_VERSION,
  RulesConflictError,
  isSha256Hex,
  validateConflictsBundle,
  type ConflictsBundle,
} from './oabc-rules-conflicts';

export const RULES_CATALOG_SCHEMA_VERSION = 1;
export const RULES_DEFAULTS_MANIFEST_SCHEMA_VERSION = 1;
export const RULES_RENDERER_SCHEMA_VERSION = 2;
export const LOCKED_GROUP_ID = '8';
/** Pinned canonical SHA-256 of the locked group 8 Markdown bytes. */
export const LOCKED_GROUP_CANONICAL_SHA256 =
  '1330377b01b38f51972da1339c2759786cba9b0a5b911728bd54cfe105f70d53';

export const RULES_MAX_FILE_BYTES = 1024 * 1024;
export const RULES_MAX_FILES = 256;
export const RULES_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export const RULES_REQUIRED_GROUPS = [
  { id: '1', heading: '### Quota checks', locked: false },
  { id: '2', heading: '### Launcher', locked: false },
  { id: '3', heading: '### Swarm', locked: false },
  { id: '4', heading: '### Inter-bot messages', locked: false },
  { id: '5', heading: '### Model choice in reports', locked: false },
  { id: '6', heading: '### Reports where asked', locked: false },
  { id: '7', heading: '### Rule changes', locked: false },
  { id: '8', heading: '## Cleanup after every job', locked: true },
  { id: '9', heading: '### Worktree location', locked: false },
  { id: '10', heading: '### Quota gates', locked: false },
] as const;

/**
 * Exact base-commit (`5bce5ba`) headings accepted only while classifying or
 * upgrading an already-installed store. New/current writes stay strict.
 */
export const RULES_LEGACY_GROUP_HEADINGS: Readonly<Record<string, string>> = {
  '2': '### Launcher (POL-1)',
  '8': '## Cleanup after every job (owner rule, 2026-11-30, permanent)',
};
export const RULES_LEGACY_DEFAULT_TEMPLATE_HEADINGS: Readonly<Record<string, string>> = {
  'main-coordinator': '# Main coordinator',
};

export const RULES_TEMPLATE_ROLES = ['department', 'main-coordinator'] as const;
export type RulesTemplateRole = (typeof RULES_TEMPLATE_ROLES)[number];
export const RULES_DEFAULT_TEMPLATE_IDS = [
  'main-coordinator',
  'systems',
  'development',
  'design',
  'security',
  'research',
  'resources',
] as const;

export const RULES_DEFAULT_TEMPLATE_HEADINGS: Readonly<Record<string, string>> = {
  'main-coordinator': '# Main Coordinator',
  systems: '# Systems',
  development: '# Development',
  design: '# Design',
  security: '# Security',
  research: '# Research',
  resources: '# Resources',
};

function expectedDefaultTemplateRole(id: string): RulesTemplateRole {
  return id === 'main-coordinator' ? 'main-coordinator' : 'department';
}

const TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type RulesStoreErrorCode =
  | 'RULE_SCHEMA_INVALID'
  | 'RULE_DIGEST_MISMATCH'
  | 'RULE_LOCKED_GROUP'
  | 'RULE_STORE_INCOMPLETE'
  | 'RULES_DEFAULTS_UNAVAILABLE'
  | 'RULES_LOCK_FAILED'
  | 'RULES_LIMIT_EXCEEDED'
  | 'RULES_ROLLBACK_FAILED';

export type RulesMarkdownErrorReason =
  | 'INPUT_TYPE'
  | 'BYTE_LIMIT'
  | 'ENCODING'
  | 'BOM'
  | 'CONTROL'
  | 'TAB'
  | 'DELIMITER'
  | 'HEADING_SYNTAX'
  | 'HEADING_POSITION'
  | 'HEADING_IN_CONTAINER'
  | 'INDENTATION'
  | 'QUOTE'
  | 'LIST_SYNTAX'
  | 'LIST_CONTINUATION'
  | 'THEMATIC_BREAK'
  | 'SETEXT_OR_EMPTY_LIST'
  | 'INLINE_CODE'
  | 'LINK_SYNTAX'
  | 'HTML_OR_ANGLE'
  | 'FENCE_SYNTAX'
  | 'FENCE_UNCLOSED'
  | 'FINAL_HEADINGS'
  | 'FINAL_GROUP8';

export class RulesMarkdownError extends Error {
  readonly reason: RulesMarkdownErrorReason;
  readonly line: number;

  constructor(reason: RulesMarkdownErrorReason, line: number) {
    super(`markdown ${reason}`);
    this.name = 'RulesMarkdownError';
    this.reason = reason;
    this.line = line;
  }
}

export type RulesBlockKind = 'heading' | 'paragraph' | 'list' | 'fence' | 'break' | null;
export type RulesMarkdownKind = 'private' | 'template' | 'group' | 'soul';

export interface RulesHeadingRecord {
  readonly level: number;
  readonly text: string;
  readonly line: number;
}

export interface RulesPrivateSectionScan {
  readonly markerLine: number;
  readonly firstBodyLine: number;
  readonly leadingBlankLines: number;
  readonly trimmedStartLine: number;
  readonly body: string;
  readonly text: string;
  readonly headings: readonly RulesHeadingRecord[];
  readonly firstBlock: RulesBlockKind;
  readonly lastBlock: RulesBlockKind;
}

export interface RulesMarkdownScan {
  readonly canonical: string;
  readonly headings: readonly RulesHeadingRecord[];
  readonly firstBlock: RulesBlockKind;
  readonly lastBlock: RulesBlockKind;
  readonly sections?: Readonly<Record<'title' | 'preface' | 'role' | 'work' | 'never', RulesPrivateSectionScan>>;
}

export interface RulesMarkdownDiagnostic {
  readonly reason: RulesMarkdownErrorReason;
  readonly line: number;
  readonly source?: string;
}

export interface RulesStoreErrorDetails {
  readonly rollbackFailed?: boolean;
  readonly backupId?: string;
  readonly rollbackFailures?: readonly string[];
  readonly cause?: unknown;
}

export class RulesStoreError extends Error {
  readonly code: RulesStoreErrorCode;
  readonly diagnostic?: RulesMarkdownDiagnostic;
  readonly rollbackFailed?: boolean;
  readonly backupId?: string;
  readonly rollbackFailures?: readonly string[];
  readonly cause?: unknown;

  constructor(
    code: RulesStoreErrorCode,
    message: string,
    diagnostic?: RulesMarkdownDiagnostic,
    details?: RulesStoreErrorDetails,
  ) {
    super(message);
    this.name = 'RulesStoreError';
    this.code = code;
    if (diagnostic !== undefined) this.diagnostic = diagnostic;
    if (details?.rollbackFailed !== undefined) this.rollbackFailed = details.rollbackFailed;
    if (details?.backupId !== undefined) this.backupId = details.backupId;
    if (details?.rollbackFailures !== undefined) this.rollbackFailures = [...details.rollbackFailures];
    if (details?.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: details.cause,
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }
  }
}

export interface RulesGroupCatalogEntry {
  id: string;
  heading: string;
  locked: boolean;
  sha256: string;
}

export interface RulesTemplateCatalogEntry {
  id: string;
  role: RulesTemplateRole;
  groups: string[];
  sha256: string;
}

export interface RulesCatalog {
  schemaVersion: 1;
  groups: RulesGroupCatalogEntry[];
  templates: RulesTemplateCatalogEntry[];
  conflicts: { version: number; sha256: string };
}

export interface RulesDefaultsManifest {
  schemaVersion: 1;
  sourceRevision: string;
  catalogSha256: string;
}

export interface LoadedRulesStore {
  catalog: RulesCatalog;
  conflicts: ConflictsBundle;
  groups: Record<string, string>;
  templates: Record<string, string>;
  catalogSha256: string;
  conflictsSha256: string;
  /** Packaged defaults manifest sourceRevision (the catalog SHA-256). */
  sourceRevision: string;
}

export interface SourceRevisionInput {
  catalogSha256: string;
  conflictsSha256: string;
  templateId: string;
  templateSha256: string;
  groups: Array<{ id: string; sha256: string }>;
  botSha256: string;
  machineValuesSha256: string;
  skillManifestSha256: string;
}

export interface RulesStoreOptions {
  dataDir: string;
  /**
   * Test/packaging seam only: overrides the directory containing the bundled
   * module. Runtime callers never pass request/env/cwd data here.
   */
  moduleDir?: string;
}

// ---------------------------------------------------------------------------
// Canonical bytes
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertClosedObject(
  value: unknown,
  keys: readonly string[],
  label: string,
  code: RulesStoreErrorCode = 'RULE_SCHEMA_INVALID',
): Record<string, unknown> {
  if (!isPlainObject(value)) throw new RulesStoreError(code, `${label} must be an object`);
  if (Object.getOwnPropertySymbols(value).length !== 0) {
    throw new RulesStoreError(code, `${label} has an unknown field`);
  }
  const actual = Object.getOwnPropertyNames(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new RulesStoreError(code, `${label} has missing or unknown fields`);
  }
  return value;
}

function assertWellFormedString(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} is not well-formed Unicode`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} is not well-formed Unicode`);
    }
  }
}

function assertNoControlsOrBom(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0xfeff) throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} contains a byte-order mark`);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} contains a control character`);
    }
  }
}

function decodeStrictUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} is not valid UTF-8`);
  }
}

function splitOriginalStringLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      lines.push(text.slice(start, index));
      if (text.charCodeAt(index + 1) === 0x0a) index += 1;
      start = index + 1;
    } else if (code === 0x0a) {
      lines.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function splitOriginalByteLines(bytes: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (byte === 0x0d) {
      lines.push(bytes.subarray(start, index));
      if (bytes[index + 1] === 0x0a) index += 1;
      start = index + 1;
    } else if (byte === 0x0a) {
      lines.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  return lines;
}

function assertWellFormedLine(line: string, lineNumber: number): void {
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = line.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new RulesMarkdownError('ENCODING', lineNumber);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RulesMarkdownError('ENCODING', lineNumber);
    }
  }
}

function assertLineCharacters(line: string, lineNumber: number): void {
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === 0x09) throw new RulesMarkdownError('TAB', lineNumber);
    if (code === 0xfeff) throw new RulesMarkdownError('BOM', lineNumber);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      throw new RulesMarkdownError('CONTROL', lineNumber);
    }
  }
}

interface MarkdownTransport {
  readonly canonical: string;
  readonly eofLine: number;
}

/** EOF = the line after the last real line; the empty segment after a final line ending is not a line. */
export function markdownEofLine(input: string | Uint8Array): number {
  if (typeof input === 'string') {
    const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
    return splitOriginalStringLines(text).length + 1;
  }
  const hasBom = input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf;
  return splitOriginalByteLines(hasBom ? input.subarray(3) : input).length + 1;
}

function transportMarkdown(input: unknown): MarkdownTransport {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) {
    throw new RulesMarkdownError('INPUT_TYPE', 1);
  }
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > RULES_MAX_FILE_BYTES) {
      throw new RulesMarkdownError('BYTE_LIMIT', 1);
    }
  } else if (input.length > RULES_MAX_FILE_BYTES) {
    throw new RulesMarkdownError('BYTE_LIMIT', 1);
  }

  const originalLines: string[] = [];
  let eofLine: number;
  if (typeof input === 'string') {
    let text = input;
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    eofLine = markdownEofLine(input);
    for (const [index, line] of splitOriginalStringLines(text).entries()) {
      const lineNumber = index + 1;
      assertWellFormedLine(line, lineNumber);
      assertLineCharacters(line, lineNumber);
      originalLines.push(line);
    }
  } else {
    let bytes: Uint8Array = input;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bytes = bytes.subarray(3);
    }
    eofLine = markdownEofLine(input);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (const [index, bytesLine] of splitOriginalByteLines(bytes).entries()) {
      const lineNumber = index + 1;
      let line: string;
      try {
        line = decoder.decode(bytesLine);
      } catch {
        throw new RulesMarkdownError('ENCODING', lineNumber);
      }
      assertWellFormedLine(line, lineNumber);
      assertLineCharacters(line, lineNumber);
      originalLines.push(line);
    }
  }

  const canonicalLines = originalLines.map((line) => line.normalize('NFC').replace(/ +$/, ''));
  const joined = canonicalLines.join('\n');
  const canonical = `${joined.replace(/\n+$/, '')}\n`;
  if (Buffer.byteLength(canonical, 'utf8') > RULES_MAX_FILE_BYTES) {
    throw new RulesMarkdownError('BYTE_LIMIT', 1);
  }
  return { canonical, eofLine };
}

/** Transport-only canonicalization (no grammar checks); throws RulesMarkdownError. */
export function transportRulesMarkdown(input: unknown): string {
  return transportMarkdown(input).canonical;
}

function mapMarkdownErrorToStore(error: unknown, source?: string): RulesStoreError {
  if (error instanceof RulesStoreError) return error;
  if (error instanceof RulesMarkdownError) {
    const code: RulesStoreErrorCode = error.reason === 'BYTE_LIMIT'
      ? 'RULES_LIMIT_EXCEEDED'
      : 'RULE_SCHEMA_INVALID';
    return new RulesStoreError(
      code,
      error.message,
      source === undefined
        ? { reason: error.reason, line: error.line }
        : { reason: error.reason, line: error.line, source },
    );
  }
  throw error;
}

/** §12.2 canonical Markdown bytes decoded from strict UTF-8. */
export function canonicalizeMarkdown(input: string | Uint8Array): string {
  try {
    return transportMarkdown(input).canonical;
  } catch (error) {
    throw mapMarkdownErrorToStore(error, 'markdown');
  }
}

export function canonicalizeMarkdownBytes(input: string | Uint8Array): Buffer {
  return Buffer.from(canonicalizeMarkdown(input), 'utf8');
}

export function sha256HexBytes(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new RulesStoreError('RULE_SCHEMA_INVALID', 'JSON number is not finite');
  if (Object.is(value, -0)) return '0';
  return JSON.stringify(value);
}

function canonicalSerialize(value: unknown, label: string): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return canonicalNumber(value);
  if (typeof value === 'string') {
    assertWellFormedString(value, label);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item, label)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      assertWellFormedString(key, `${label} key`);
      const item = value[key];
      if (item === undefined) throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} has an undefined value`);
      parts.push(`${JSON.stringify(key)}:${canonicalSerialize(item, label)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} contains a non-JSON value`);
}

/** RFC 8785 canonical JSON text (no trailing LF). */
export function canonicalJsonSerialize(value: unknown): string {
  return canonicalSerialize(value, 'JSON');
}

/** §12.2 encoded canonical JSON bytes: UTF-8, no BOM, one trailing LF. */
export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(`${canonicalJsonSerialize(value)}\n`, 'utf8');
}

export function sha256CanonicalJson(value: unknown): string {
  return sha256HexBytes(canonicalJsonBytes(value));
}

// ---------------------------------------------------------------------------
// Strict JSON parsing (duplicate keys including post-NFC collisions)
// ---------------------------------------------------------------------------

class JsonParser {
  private index = 0;

  constructor(private readonly text: string) {}

  parse(): unknown {
    this.skipWhitespace();
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.index !== this.text.length) this.fail('unexpected trailing JSON content');
    return value;
  }

  private fail(message: string): never {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', message);
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') this.index += 1;
      else break;
    }
  }

  private parseValue(depth: number): unknown {
    if (depth > 64) this.fail('JSON nesting is too deep');
    if (this.index >= this.text.length) this.fail('unexpected end of JSON');
    const ch = this.text[this.index];
    if (ch === '{') return this.parseObject(depth + 1);
    if (ch === '[') return this.parseArray(depth + 1);
    if (ch === '"') return this.parseString();
    if (ch === 't') return this.parseLiteral('true', true);
    if (ch === 'f') return this.parseLiteral('false', false);
    if (ch === 'n') return this.parseLiteral('null', null);
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
    this.fail('invalid JSON value');
  }

  private parseLiteral<T>(word: string, value: T): T {
    if (this.text.slice(this.index, this.index + word.length) !== word) this.fail('invalid JSON literal');
    this.index += word.length;
    return value;
  }

  private parseNumber(): number {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(this.text.slice(this.index));
    if (!match) this.fail('invalid JSON number');
    this.index += match[0].length;
    const number = Number(match[0]);
    if (!Number.isFinite(number)) this.fail('JSON number is not finite');
    return Object.is(number, -0) ? 0 : number;
  }

  private parseString(): string {
    if (this.text[this.index] !== '"') this.fail('invalid JSON string');
    this.index += 1;
    let result = '';
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      const code = ch.charCodeAt(0);
      if (ch === '"') {
        this.index += 1;
        assertWellFormedString(result, 'JSON string');
        return result.normalize('NFC');
      }
      if (code < 0x20) this.fail('JSON string contains a control character');
      if (ch === '\\') {
        this.index += 1;
        if (this.index >= this.text.length) this.fail('unterminated JSON escape');
        const escape = this.text[this.index];
        this.index += 1;
        switch (escape) {
          case '"': result += '"'; break;
          case '\\': result += '\\'; break;
          case '/': result += '/'; break;
          case 'b': result += '\b'; break;
          case 'f': result += '\f'; break;
          case 'n': result += '\n'; break;
          case 'r': result += '\r'; break;
          case 't': result += '\t'; break;
          case 'u': {
            const hex = this.text.slice(this.index, this.index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid JSON unicode escape');
            this.index += 4;
            result += String.fromCharCode(parseInt(hex, 16));
            break;
          }
          default: this.fail('invalid JSON escape');
        }
        continue;
      }
      result += ch;
      this.index += 1;
    }
    this.fail('unterminated JSON string');
  }

  private parseArray(depth: number): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === ']') {
      this.index += 1;
      return result;
    }
    while (true) {
      this.skipWhitespace();
      result.push(this.parseValue(depth));
      this.skipWhitespace();
      const ch = this.text[this.index];
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === ']') {
        this.index += 1;
        return result;
      }
      this.fail('invalid JSON array');
    }
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.index += 1;
    const result: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.index] === '}') {
      this.index += 1;
      return result;
    }
    while (true) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') this.fail('invalid JSON object key');
      const key = this.parseString();
      if (seen.has(key)) this.fail('duplicate JSON object key');
      seen.add(key);
      this.skipWhitespace();
      if (this.text[this.index] !== ':') this.fail('invalid JSON object');
      this.index += 1;
      this.skipWhitespace();
      const value = this.parseValue(depth);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const ch = this.text[this.index];
      if (ch === ',') {
        this.index += 1;
        continue;
      }
      if (ch === '}') {
        this.index += 1;
        return result;
      }
      this.fail('invalid JSON object');
    }
  }
}

export interface StrictJsonOptions {
  maxBytes?: number;
  requireCanonical?: boolean;
  /** Reject CR bytes and any non-canonical line ending (runtime store files). */
  rejectCrlf?: boolean;
}

/**
 * Strict UTF-8 JSON decode, duplicate-key rejection (including post-NFC key
 * collisions), NFC normalization of all keys/strings and optional canonical
 * byte verification. A UTF-8 BOM is rejected for JSON.
 */
export function parseStrictJsonBytes(bytes: Uint8Array, options: StrictJsonOptions = {}): unknown {
  const maxBytes = options.maxBytes ?? RULES_MAX_FILE_BYTES;
  if (bytes.length > maxBytes) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', 'JSON exceeds the file size limit');
  }
  const text = decodeStrictUtf8(bytes, 'JSON');
  if (text.startsWith('\uFEFF')) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'JSON must not start with a byte-order mark');
  }
  const parsed = new JsonParser(text).parse();
  if (options.requireCanonical !== false) {
    const canonical = canonicalJsonBytes(parsed);
    const raw = Buffer.from(bytes);
    if (options.rejectCrlf) {
      if (raw.includes(0x0d) || !raw.equals(canonical)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'JSON bytes are not canonical (LF required)');
      }
    } else {
      // Repository checkouts on Windows may have CRLF line endings; raw CR/LF
      // cannot occur inside JSON strings, so accepting CRLF only for the final
      // line terminator keeps canonical content while tolerating Git EOL rules.
      const lfOnly = Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8');
      if (!raw.equals(canonical) && !lfOnly.equals(canonical)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'JSON bytes are not canonical');
      }
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Catalog and template group helpers
// ---------------------------------------------------------------------------

function validateSha(value: unknown, label: string): string {
  if (!isSha256Hex(value)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} must be a lowercase SHA-256 hex digest`);
  }
  return value as string;
}

function validateTemplateId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !TEMPLATE_ID_PATTERN.test(value)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} must be an ASCII slug`);
  }
  return value;
}

function validateRawGroupReferences(groups: unknown, label: string): string[] {
  if (!Array.isArray(groups)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} groups must be an array`);
  }
  const known = new Set<string>(RULES_REQUIRED_GROUPS.map((entry) => entry.id));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of groups) {
    if (typeof rawId !== 'string' || !known.has(rawId)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} has an unknown group reference`);
    }
    if (seen.has(rawId)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} has a duplicate group reference`);
    }
    seen.add(rawId);
    result.push(rawId);
  }
  return result;
}

function orderGroupIds(ids: string[], insertLocked: boolean): string[] {
  const set = new Set(ids);
  if (insertLocked) set.add(LOCKED_GROUP_ID);
  const order = new Map<string, number>(RULES_REQUIRED_GROUPS.map((entry, index) => [entry.id, index]));
  return [...set].sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
}

/**
 * Sanitize a template's selected groups. Group 8 is always inserted once and
 * the selection is returned in catalog order (1..10).
 */
export function sanitizeTemplateGroups(groups: unknown): string[] {
  const ids = validateRawGroupReferences(groups, 'template');
  return orderGroupIds(ids, true);
}

/**
 * Apply an explicit template group edit. An old/custom selection that never
 * had group 8 gets it inserted; an explicit attempt to remove group 8 from a
 * selection that had it is refused.
 */
export function setTemplateGroups(
  template: Pick<RulesTemplateCatalogEntry, 'groups'>,
  nextGroups: unknown,
): string[] {
  if (!isPlainObject(template) || !Array.isArray(template.groups)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'template groups must be an array');
  }
  const previous = validateRawGroupReferences(template.groups, 'template');
  const next = validateRawGroupReferences(nextGroups, 'template');
  if (previous.includes(LOCKED_GROUP_ID) && !next.includes(LOCKED_GROUP_ID)) {
    throw new RulesStoreError('RULE_LOCKED_GROUP', 'group 8 is locked and cannot be removed');
  }
  return orderGroupIds(next, true);
}

export function assertNoLockedGroupRemoval(
  previousCatalog: Pick<RulesCatalog, 'templates'>,
  proposedCatalog: Pick<RulesCatalog, 'templates'>,
): void {
  const previousTemplates = new Map(previousCatalog.templates.map((entry) => [entry.id, entry]));
  for (const proposed of proposedCatalog.templates) {
    const previous = previousTemplates.get(proposed.id);
    if (!previous || !previous.groups.includes(LOCKED_GROUP_ID)) continue;
    const raw = validateRawGroupReferences(proposed.groups, `template ${proposed.id}`);
    if (!raw.includes(LOCKED_GROUP_ID)) {
      throw new RulesStoreError('RULE_LOCKED_GROUP', 'group 8 is locked and cannot be removed');
    }
  }
}

/**
 * Closed-schema catalog validation/sanitization. All ten groups are required
 * and auto-insertion applies to template group selections (custom/old
 * templates missing group 8 get it once, in catalog order).
 */
export function sanitizeCatalog(
  value: unknown,
  options: { allowLegacyHeadings?: boolean } = {},
): RulesCatalog {
  const catalog = assertClosedObject(
    value,
    ['schemaVersion', 'groups', 'templates', 'conflicts'],
    'rules catalog',
  );
  if (catalog.schemaVersion !== RULES_CATALOG_SCHEMA_VERSION) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unsupported rules catalog schemaVersion');
  }
  if (!Array.isArray(catalog.groups)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules catalog groups must be an array');
  }
  if (catalog.groups.length !== RULES_REQUIRED_GROUPS.length) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules catalog must contain groups 1 through 10');
  }
  const groups: RulesGroupCatalogEntry[] = catalog.groups.map((rawGroup, index) => {
    const required = RULES_REQUIRED_GROUPS[index];
    const group = assertClosedObject(
      rawGroup,
      ['id', 'heading', 'locked', 'sha256'],
      `rules catalog group ${index + 1}`,
    );
    if (group.id !== required.id) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules catalog groups must be ordered 1 through 10');
    }
    const allowedHeading = typeof group.heading === 'string'
      && (group.heading === required.heading
        || (options.allowLegacyHeadings === true
          && group.heading === RULES_LEGACY_GROUP_HEADINGS[required.id]));
    if (!allowedHeading) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules group ${required.id} heading does not match the required heading`);
    }
    if (group.locked !== required.locked) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules group ${required.id} locked flag is invalid`);
    }
    return {
      id: required.id,
      heading: group.heading as string,
      locked: required.locked,
      sha256: validateSha(group.sha256, `rules group ${required.id}`),
    };
  });
  if (!Array.isArray(catalog.templates) || catalog.templates.length === 0) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules catalog templates must be a non-empty array');
  }
  const templateIds = new Set<string>();
  const templates: RulesTemplateCatalogEntry[] = catalog.templates.map((rawTemplate, index) => {
    const template = assertClosedObject(
      rawTemplate,
      ['id', 'role', 'groups', 'sha256'],
      `rules template ${index}`,
    );
    const id = validateTemplateId(template.id, `rules template ${index} id`);
    if (templateIds.has(id)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `duplicate rules template id ${id}`);
    }
    templateIds.add(id);
    if (template.role !== 'department' && template.role !== 'main-coordinator') {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules template ${id} role is invalid`);
    }
    return {
      id,
      role: template.role,
      groups: sanitizeTemplateGroups(template.groups),
      sha256: validateSha(template.sha256, `rules template ${id}`),
    };
  });
  const conflicts = assertClosedObject(
    catalog.conflicts,
    ['version', 'sha256'],
    'rules catalog conflicts',
  );
  if (!Number.isSafeInteger(conflicts.version) || (conflicts.version as number) < 1) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules catalog conflicts version is invalid');
  }
  return {
    schemaVersion: RULES_CATALOG_SCHEMA_VERSION,
    groups,
    templates,
    conflicts: {
      version: conflicts.version as number,
      sha256: validateSha(conflicts.sha256, 'rules catalog conflicts'),
    },
  };
}

function validatePackagedDefaultsCatalog(catalog: RulesCatalog): void {
  const ids = catalog.templates.map((entry) => entry.id).sort();
  const expected = [...RULES_DEFAULT_TEMPLATE_IDS].sort();
  if (ids.length !== expected.length || ids.some((id, index) => id !== expected[index])) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'packaged catalog must contain the default templates');
  }
  for (const template of catalog.templates) {
    const expectedRole = expectedDefaultTemplateRole(template.id);
    if (template.role !== expectedRole) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `default template ${template.id} role is invalid`);
    }
    if (template.groups.length !== RULES_REQUIRED_GROUPS.length) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `default template ${template.id} must select groups 1 through 10`);
    }
  }
}

function validateConflicts(value: unknown): ConflictsBundle {
  try {
    return validateConflictsBundle(value);
  } catch (error) {
    if (error instanceof RulesConflictError) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', error.message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Combined source revision (§12.2)
// ---------------------------------------------------------------------------

export function computeSourceRevision(input: SourceRevisionInput): string {
  const raw = assertClosedObject(
    input,
    [
      'catalogSha256',
      'conflictsSha256',
      'templateId',
      'templateSha256',
      'groups',
      'botSha256',
      'machineValuesSha256',
      'skillManifestSha256',
    ],
    'source revision input',
  );
  const catalogSha256 = validateSha(raw.catalogSha256, 'source revision catalogSha256');
  const conflictsSha256 = validateSha(raw.conflictsSha256, 'source revision conflictsSha256');
  const templateSha256 = validateSha(raw.templateSha256, 'source revision templateSha256');
  const botSha256 = validateSha(raw.botSha256, 'source revision botSha256');
  const machineValuesSha256 = validateSha(raw.machineValuesSha256, 'source revision machineValuesSha256');
  const skillManifestSha256 = validateSha(raw.skillManifestSha256, 'source revision skillManifestSha256');
  if (typeof raw.templateId !== 'string' || !TEMPLATE_ID_PATTERN.test(raw.templateId)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'source revision templateId must be an ASCII slug');
  }
  if (!Array.isArray(raw.groups)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'source revision groups must be an array');
  }
  const known = new Set<string>(RULES_REQUIRED_GROUPS.map((entry) => entry.id));
  const seen = new Set<string>();
  const groups: Array<{ id: string; sha256: string }> = [];
  for (const rawGroup of raw.groups) {
    const group = assertClosedObject(rawGroup, ['id', 'sha256'], 'source revision group');
    if (typeof group.id !== 'string' || !known.has(group.id)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'source revision has an unknown group');
    }
    if (seen.has(group.id)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'source revision has a duplicate group');
    }
    seen.add(group.id);
    groups.push({ id: group.id, sha256: validateSha(group.sha256, `source revision group ${group.id}`) });
  }
  if (!seen.has(LOCKED_GROUP_ID)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'source revision selected groups must include group 8');
  }
  const order = new Map<string, number>(RULES_REQUIRED_GROUPS.map((entry, index) => [entry.id, index]));
  groups.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
  return sha256CanonicalJson({
    rendererSchema: RULES_RENDERER_SCHEMA_VERSION,
    catalogSha256,
    conflictsSha256,
    templateId: raw.templateId,
    templateSha256,
    groups,
    botSha256,
    machineValuesSha256,
    skillManifestSha256,
  });
}

// ---------------------------------------------------------------------------
// Markdown structure checks
// ---------------------------------------------------------------------------

const PRIVATE_SECTION_ORDER: readonly ('title' | 'preface' | 'role' | 'work' | 'never')[] = [
  'title',
  'preface',
  'role',
  'work',
  'never',
];

const PRIVATE_SECTION_MARKERS: Readonly<Record<string, 'title' | 'preface' | 'role' | 'work' | 'never'>> = {
  '<!-- oabc:title -->': 'title',
  '<!-- oabc:preface -->': 'preface',
  '<!-- oabc:role -->': 'role',
  '<!-- oabc:work -->': 'work',
  '<!-- oabc:never -->': 'never',
};

const STORE_RESERVED_HEADING_TEXTS = new Set([
  'Paths (b)',
  'How I work',
  'Never (a/b)',
  'Cleanup after every job',
]);

const HEADING_FORBIDDEN_CHARS = /[#`\\*_&\[\]<>]/;

function parseStrictAtxHeading(line: string): { level: number; text: string } | null {
  if (!line.startsWith('#')) return null;
  let level = 0;
  while (level < line.length && line[level] === '#') level += 1;
  if (level < 1 || level > 6) return null;
  if (line[level] !== ' ') return null;
  const text = line.slice(level + 1);
  if (text.length === 0) return null;
  if (text[0] === ' ' || text[text.length - 1] === ' ') return null;
  if (HEADING_FORBIDDEN_CHARS.test(text)) return null;
  return { level, text };
}

function isThematicBreakPattern(line: string): boolean {
  return /^([*_-])(?: *\1){2,}$/.test(line);
}

function isRow7ThematicBreak(line: string): boolean {
  if (!isThematicBreakPattern(line)) return false;
  // `- ---` family: an item marker followed by a dash, with two adjacent dashes anywhere, is LIST_SYNTAX.
  return !(line.startsWith('- -') && line.includes('--'));
}

function isHeadingInContainer(line: string): boolean {
  const length = line.length;
  let index = 0;
  for (;;) {
    while (index < length && line[index] === ' ') index += 1;
    if (index >= length) return false;
    if (line[index] === '>') {
      index += 1;
      if (index < length && line[index] === ' ') index += 1;
      continue;
    }
    const character = line[index];
    if (character === '-' || character === '+' || character === '*') {
      if (index + 1 === length) return false;
      if (line[index + 1] === ' ') {
        index += 2;
        continue;
      }
      break;
    }
    if (character >= '0' && character <= '9') {
      let cursor = index;
      while (cursor < length && line[cursor] >= '0' && line[cursor] <= '9') cursor += 1;
      const digits = cursor - index;
      if (digits >= 1 && digits <= 9 && cursor < length && (line[cursor] === '.' || line[cursor] === ')')) {
        if (cursor + 1 === length) return false;
        if (line[cursor + 1] === ' ') {
          index = cursor + 2;
          continue;
        }
      }
      break;
    }
    break;
  }
  if (index >= length || line[index] !== '#') return false;
  let hashes = 0;
  while (index + hashes < length && line[index + hashes] === '#') hashes += 1;
  if (hashes < 1 || hashes > 6) return false;
  const after = index + hashes;
  return after === length || line[after] === ' ';
}

function textStartsWithBlockMarker(text: string): boolean {
  if (text.length === 0) return true;
  if (text[0] === ' ') return true;
  if (text[0] === '>') return true;
  if (text.startsWith('```') || text.startsWith('~~~')) return true;
  if (/^#{1,6}(?: |$)/.test(text)) return true;
  if (isThematicBreakPattern(text)) return true;
  if (/^=+$/.test(text) || /^-+$/.test(text)) return true;
  if (/^(?:[-+*]|[0-9]{1,9}[.)])(?: |$)/.test(text)) return true;
  return false;
}

const ALLOWED_BARE_ANGLE_TOKENS = ['<ORCA_JOBS_DIR>', '<ORCA_BACKUP_DIR>', '<WORKSPACE_ROOT>'] as const;

function assertValidInlineLine(text: string, lineNumber: number): void {
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === '`') {
      let runLength = 0;
      while (text[index + runLength] === '`') runLength += 1;
      let backslashes = 0;
      for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) backslashes += 1;
      if (runLength > 1) throw new RulesMarkdownError('INLINE_CODE', lineNumber);
      if (backslashes % 2 === 1) {
        index += 1;
        continue;
      }
      let closing = -1;
      let scan = index + 1;
      while (scan < text.length) {
        if (text[scan] === '`') {
          let closeRun = 0;
          while (text[scan + closeRun] === '`') closeRun += 1;
          if (closeRun === 1) {
            closing = scan;
            break;
          }
          scan += closeRun;
        } else {
          scan += 1;
        }
      }
      if (closing <= index + 1) throw new RulesMarkdownError('INLINE_CODE', lineNumber);
      index = closing + 1;
      continue;
    }
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (character === '[') throw new RulesMarkdownError('LINK_SYNTAX', lineNumber);
    if (character === '<') {
      let matched = false;
      for (const token of ALLOWED_BARE_ANGLE_TOKENS) {
        if (text.startsWith(token, index)) {
          index += token.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      throw new RulesMarkdownError('HTML_OR_ANGLE', lineNumber);
    }
    index += 1;
  }
}

interface ScopeState {
  headings: RulesHeadingRecord[];
  firstBlock: RulesBlockKind;
  lastBlock: RulesBlockKind;
  lastNonBlankKind: Exclude<RulesBlockKind, null> | null;
  blankSinceLastNonBlank: boolean;
}

function createScopeState(): ScopeState {
  return {
    headings: [],
    firstBlock: null,
    lastBlock: null,
    lastNonBlankKind: null,
    blankSinceLastNonBlank: false,
  };
}

function recordBlock(scope: ScopeState, kind: Exclude<RulesBlockKind, null>): void {
  if (scope.firstBlock === null) scope.firstBlock = kind;
  scope.lastBlock = kind;
  scope.lastNonBlankKind = kind;
  scope.blankSinceLastNonBlank = false;
}

interface MutablePrivateSection {
  name: 'title' | 'preface' | 'role' | 'work' | 'never';
  markerLine: number;
  lines: string[];
  scope: ScopeState;
  seenNonBlank: boolean;
  requiredHeadingSeen: boolean;
}

function trimBlankLinesWithOffset(lines: readonly string[]): { start: number; end: number; text: string } {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start += 1;
  while (end > start && lines[end - 1] === '') end -= 1;
  return { start, end, text: lines.slice(start, end).join('\n') };
}

function canonicalLinesFromText(canonical: string): string[] {
  if (canonical === '\n') return [];
  return canonical.slice(0, -1).split('\n');
}

function scanCanonicalMarkdown(
  canonical: string,
  kind: RulesMarkdownKind,
  physicalEofLine?: number,
): RulesMarkdownScan {
  const lines = canonicalLinesFromText(canonical);
  const eofLine = physicalEofLine ?? markdownEofLine(canonical);
  let fence: { openLine: number } | null = null;

  const processFenceBody = (line: string, lineNumber: number): void => {
    if (fence === null) return;
    if (line === '```') {
      fence = null;
      return;
    }
    if (/^ {0,3}`{3,}/.test(line)) throw new RulesMarkdownError('FENCE_SYNTAX', lineNumber);
  };

  if (kind === 'private') {
    const sections: Partial<Record<'title' | 'preface' | 'role' | 'work' | 'never', RulesPrivateSectionScan>> = {};
    const allHeadings: RulesHeadingRecord[] = [];
    let nextMarkerIndex = 0;
    let current: MutablePrivateSection | null = null;

    const addHeading = (scope: ScopeState, heading: RulesHeadingRecord): void => {
      scope.headings.push(heading);
      allHeadings.push(heading);
    };

    const finalizeCurrent = (): void => {
      if (current === null) return;
      if ((current.name === 'title' || current.name === 'role' || current.name === 'never')
        && !current.requiredHeadingSeen) {
        throw new RulesMarkdownError('HEADING_POSITION', current.markerLine);
      }
      const trimmed = trimBlankLinesWithOffset(current.lines);
      sections[current.name] = {
        markerLine: current.markerLine,
        firstBodyLine: current.markerLine + 1,
        leadingBlankLines: trimmed.start,
        trimmedStartLine: current.markerLine + 1 + trimmed.start,
        body: current.lines.join('\n'),
        text: trimmed.text,
        headings: current.scope.headings.slice(),
        firstBlock: current.scope.firstBlock,
        lastBlock: current.scope.lastBlock,
      };
    };

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const lineNumber = index + 1;

      if (line.includes('<!-- oabc:')) {
        const markerName = PRIVATE_SECTION_MARKERS[line];
        if (fence !== null) {
          if (markerName !== undefined) throw new RulesMarkdownError('FENCE_UNCLOSED', fence.openLine);
          throw new RulesMarkdownError('DELIMITER', lineNumber);
        }
        if (markerName === undefined) throw new RulesMarkdownError('DELIMITER', lineNumber);
        if (markerName !== PRIVATE_SECTION_ORDER[nextMarkerIndex]) {
          throw new RulesMarkdownError('DELIMITER', lineNumber);
        }
        finalizeCurrent();
        current = {
          name: markerName,
          markerLine: lineNumber,
          lines: [],
          scope: createScopeState(),
          seenNonBlank: false,
          requiredHeadingSeen: false,
        };
        nextMarkerIndex += 1;
        continue;
      }

      if (nextMarkerIndex === 0) {
        if (line === '') continue;
        throw new RulesMarkdownError('DELIMITER', lineNumber);
      }

      if (current === null) throw new RulesMarkdownError('DELIMITER', lineNumber);
      current.lines.push(line);

      if (fence !== null) {
        processFenceBody(line, lineNumber);
        continue;
      }

      if (line === '') {
        current.scope.blankSinceLastNonBlank = true;
        continue;
      }

      const wasFirstNonBlank = !current.seenNonBlank;
      current.seenNonBlank = true;

      if (line[0] === ' ') {
        if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
        throw new RulesMarkdownError('INDENTATION', lineNumber);
      }

      if (line[0] === '#') {
        const heading = parseStrictAtxHeading(line);
        if (heading === null) throw new RulesMarkdownError('HEADING_SYNTAX', lineNumber);
        if (!wasFirstNonBlank) throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        if (current.name === 'title') {
          if (heading.level !== 1 || STORE_RESERVED_HEADING_TEXTS.has(heading.text)) {
            throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
          }
          current.requiredHeadingSeen = true;
        } else if (current.name === 'role') {
          if (heading.level !== 2 || STORE_RESERVED_HEADING_TEXTS.has(heading.text)) {
            throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
          }
          current.requiredHeadingSeen = true;
        } else if (current.name === 'never') {
          if (heading.level !== 2 || heading.text !== 'Never (a/b)') {
            throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
          }
          current.requiredHeadingSeen = true;
        } else {
          throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        }
        const record: RulesHeadingRecord = { level: heading.level, text: heading.text, line: lineNumber };
        addHeading(current.scope, record);
        recordBlock(current.scope, 'heading');
        continue;
      }

      if (line[0] === '~' && line.startsWith('~~~')) {
        throw new RulesMarkdownError('FENCE_SYNTAX', lineNumber);
      }
      if (line[0] === '`') {
        let run = 0;
        while (line[run] === '`') run += 1;
        if (run >= 3) {
          const info = line.slice(run);
          if (run !== 3 || (info !== '' && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(info))) {
            throw new RulesMarkdownError('FENCE_SYNTAX', lineNumber);
          }
          fence = { openLine: lineNumber };
          recordBlock(current.scope, 'fence');
          continue;
        }
      }

      if (line === '* * *') {
        recordBlock(current.scope, 'break');
        continue;
      }
      if (isRow7ThematicBreak(line)) throw new RulesMarkdownError('THEMATIC_BREAK', lineNumber);
      if (/^=+$/.test(line)) throw new RulesMarkdownError('SETEXT_OR_EMPTY_LIST', lineNumber);
      if (line === '-') throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
      if (/^-+$/.test(line)) throw new RulesMarkdownError('SETEXT_OR_EMPTY_LIST', lineNumber);

      if (line[0] === '>') {
        if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
        throw new RulesMarkdownError('QUOTE', lineNumber);
      }
      if (/^[+*](?: |$)/.test(line) || /^[0-9]{1,9}[.)](?: |$)/.test(line)) {
        if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
        throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
      }
      if (line.startsWith('- ')) {
        if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
        const text = line.slice(2);
        if (text.length === 0 || text[0] === ' ' || textStartsWithBlockMarker(text)) {
          throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
        }
        assertValidInlineLine(text, lineNumber);
        if (current.scope.lastNonBlankKind !== 'list') recordBlock(current.scope, 'list');
        current.scope.lastNonBlankKind = 'list';
        current.scope.blankSinceLastNonBlank = false;
        continue;
      }

      if (current.scope.lastNonBlankKind === 'list' && !current.scope.blankSinceLastNonBlank) {
        throw new RulesMarkdownError('LIST_CONTINUATION', lineNumber);
      }
      assertValidInlineLine(line, lineNumber);
      const continuingParagraph = current.scope.lastNonBlankKind === 'paragraph'
        && !current.scope.blankSinceLastNonBlank;
      if (!continuingParagraph) recordBlock(current.scope, 'paragraph');
      current.scope.lastNonBlankKind = 'paragraph';
      current.scope.blankSinceLastNonBlank = false;
    }

    if (fence !== null) throw new RulesMarkdownError('FENCE_UNCLOSED', fence.openLine);
    if (nextMarkerIndex < PRIVATE_SECTION_ORDER.length) throw new RulesMarkdownError('DELIMITER', eofLine);
    finalizeCurrent();

    const orderedSections = PRIVATE_SECTION_ORDER.map((name) => sections[name]!);
    const firstBlock = orderedSections.find((section) => section.firstBlock !== null)?.firstBlock ?? null;
    const lastBlock = [...orderedSections].reverse().find((section) => section.lastBlock !== null)?.lastBlock ?? null;
    return {
      canonical,
      headings: allHeadings,
      firstBlock,
      lastBlock,
      sections: {
        title: sections.title!,
        preface: sections.preface!,
        role: sections.role!,
        work: sections.work!,
        never: sections.never!,
      },
    };
  }

  const scope = createScopeState();
  let groupFirstLevel = 0;
  let startIndex = 0;

  if (kind === 'template' || kind === 'group') {
    if (lines.length === 0) throw new RulesMarkdownError('HEADING_POSITION', 1);
    const firstLine = lines[0];
    if (firstLine.includes('<!-- oabc:')) throw new RulesMarkdownError('DELIMITER', 1);
    if (!firstLine.startsWith('#')) throw new RulesMarkdownError('HEADING_POSITION', 1);
    const firstHeading = parseStrictAtxHeading(firstLine);
    if (firstHeading === null) throw new RulesMarkdownError('HEADING_SYNTAX', 1);
    if (kind === 'template' && firstHeading.level !== 1) {
      throw new RulesMarkdownError('HEADING_POSITION', 1);
    }
    groupFirstLevel = firstHeading.level;
    scope.headings.push({ level: firstHeading.level, text: firstHeading.text, line: 1 });
    recordBlock(scope, 'heading');
    startIndex = 1;
  }

  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;

    if (line.includes('<!-- oabc:')) throw new RulesMarkdownError('DELIMITER', lineNumber);

    if (fence !== null) {
      processFenceBody(line, lineNumber);
      continue;
    }

    if (line === '') {
      scope.blankSinceLastNonBlank = true;
      continue;
    }

    if (line[0] === ' ') {
      if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
      throw new RulesMarkdownError('INDENTATION', lineNumber);
    }

    if (line[0] === '#') {
      const heading = parseStrictAtxHeading(line);
      if (heading === null) throw new RulesMarkdownError('HEADING_SYNTAX', lineNumber);
      if (kind === 'template') {
        if (heading.level === 1) throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        if (STORE_RESERVED_HEADING_TEXTS.has(heading.text)) {
          throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        }
      } else if (kind === 'group') {
        if (heading.level <= groupFirstLevel) throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        if (STORE_RESERVED_HEADING_TEXTS.has(heading.text)) {
          throw new RulesMarkdownError('HEADING_POSITION', lineNumber);
        }
      }
      scope.headings.push({ level: heading.level, text: heading.text, line: lineNumber });
      recordBlock(scope, 'heading');
      continue;
    }

    if (line[0] === '~' && line.startsWith('~~~')) {
      throw new RulesMarkdownError('FENCE_SYNTAX', lineNumber);
    }
    if (line[0] === '`') {
      let run = 0;
      while (line[run] === '`') run += 1;
      if (run >= 3) {
        const info = line.slice(run);
        if (run !== 3 || (info !== '' && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(info))) {
          throw new RulesMarkdownError('FENCE_SYNTAX', lineNumber);
        }
        fence = { openLine: lineNumber };
        recordBlock(scope, 'fence');
        continue;
      }
    }

    if (line === '* * *') {
      recordBlock(scope, 'break');
      continue;
    }
    if (isRow7ThematicBreak(line)) throw new RulesMarkdownError('THEMATIC_BREAK', lineNumber);
    if (/^=+$/.test(line)) throw new RulesMarkdownError('SETEXT_OR_EMPTY_LIST', lineNumber);
    if (line === '-') throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
    if (/^-+$/.test(line)) throw new RulesMarkdownError('SETEXT_OR_EMPTY_LIST', lineNumber);

    if (line[0] === '>') {
      if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
      throw new RulesMarkdownError('QUOTE', lineNumber);
    }
    if (/^[+*](?: |$)/.test(line) || /^[0-9]{1,9}[.)](?: |$)/.test(line)) {
      if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
      throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
    }
    if (line.startsWith('- ')) {
      if (isHeadingInContainer(line)) throw new RulesMarkdownError('HEADING_IN_CONTAINER', lineNumber);
      const text = line.slice(2);
      if (text.length === 0 || text[0] === ' ' || textStartsWithBlockMarker(text)) {
        throw new RulesMarkdownError('LIST_SYNTAX', lineNumber);
      }
      assertValidInlineLine(text, lineNumber);
      if (scope.lastNonBlankKind !== 'list') recordBlock(scope, 'list');
      scope.lastNonBlankKind = 'list';
      scope.blankSinceLastNonBlank = false;
      continue;
    }

    if (scope.lastNonBlankKind === 'list' && !scope.blankSinceLastNonBlank) {
      throw new RulesMarkdownError('LIST_CONTINUATION', lineNumber);
    }
    assertValidInlineLine(line, lineNumber);
    const continuingParagraph = scope.lastNonBlankKind === 'paragraph' && !scope.blankSinceLastNonBlank;
    if (!continuingParagraph) recordBlock(scope, 'paragraph');
    scope.lastNonBlankKind = 'paragraph';
    scope.blankSinceLastNonBlank = false;
  }

  if (fence !== null) throw new RulesMarkdownError('FENCE_UNCLOSED', fence.openLine);

  return {
    canonical,
    headings: scope.headings,
    firstBlock: scope.firstBlock,
    lastBlock: scope.lastBlock,
  };
}

/**
 * Pure Markdown grammar scanner shared by the store and the renderer.
 * Throws `RulesMarkdownError` with `{ reason, line }` on refusal.
 */
export function scanRulesMarkdown(input: string | Uint8Array, kind: RulesMarkdownKind): RulesMarkdownScan {
  const transport = transportMarkdown(input);
  return scanCanonicalMarkdown(transport.canonical, kind, transport.eofLine);
}

function parseRequiredHeadingLine(heading: string): { level: number; text: string } {
  const parsed = parseStrictAtxHeading(heading);
  if (!parsed) throw new RulesStoreError('RULE_SCHEMA_INVALID', 'required group heading is invalid');
  return parsed;
}

function validateGroupHeadingMetadata(
  id: string,
  text: string,
  requiredHeading: string,
): void {
  let scan: RulesMarkdownScan;
  try {
    scan = scanCanonicalMarkdown(text, 'group');
  } catch (error) {
    throw mapMarkdownErrorToStore(error, `group:${id}`);
  }
  validateGroupHeadingMetadataFromScan(id, scan, requiredHeading);
}

function validateGroupHeadingMetadataFromScan(
  id: string,
  scan: RulesMarkdownScan,
  requiredHeading: string,
): void {
  const required = parseRequiredHeadingLine(requiredHeading);
  const first = scan.headings[0];
  if (!first || first.line !== 1 || first.level !== required.level || first.text !== required.text) {
    throw mapMarkdownErrorToStore(new RulesMarkdownError('HEADING_POSITION', 1), `group:${id}`);
  }
}

function validateTemplateHeadingMetadata(
  id: string,
  role: RulesTemplateRole,
  text: string,
  scan: RulesMarkdownScan,
  options: { allowLegacyHeadings?: boolean } = {},
): void {
  const expectedDefaultHeading = RULES_DEFAULT_TEMPLATE_HEADINGS[id];
  if (expectedDefaultHeading !== undefined) {
    if (role !== expectedDefaultTemplateRole(id)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `default template ${id} role mismatch`);
    }
    const firstLine = text.split('\n')[0];
    const acceptedHeading = firstLine === expectedDefaultHeading
      || (options.allowLegacyHeadings === true
        && firstLine === RULES_LEGACY_DEFAULT_TEMPLATE_HEADINGS[id]);
    if (!acceptedHeading) {
      throw mapMarkdownErrorToStore(new RulesMarkdownError('HEADING_POSITION', 1), `template:${id}`);
    }
  }
  const first = scan.headings[0];
  if (!first || first.line !== 1 || first.level !== 1) {
    throw mapMarkdownErrorToStore(new RulesMarkdownError('HEADING_POSITION', 1), `template:${id}`);
  }
}

function validateGroupMarkdown(id: string, text: string, requiredHeading: string): void {
  validateGroupHeadingMetadata(id, text, requiredHeading);
}

function validateTemplateMarkdown(
  id: string,
  role: RulesTemplateRole,
  text: string,
  options: { allowLegacyHeadings?: boolean } = {},
): void {
  let scan: RulesMarkdownScan;
  try {
    scan = scanCanonicalMarkdown(text, 'template');
  } catch (error) {
    throw mapMarkdownErrorToStore(error, `template:${id}`);
  }
  validateTemplateHeadingMetadata(id, role, text, scan, options);
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isLinkStat(stat: Stats): boolean {
  const maybeJunction = (stat as Stats & { isJunction?: () => boolean }).isJunction;
  return stat.isSymbolicLink() || (typeof maybeJunction === 'function' && maybeJunction.call(stat));
}

function assertOrdinaryDirectory(directory: string, label: string, missingCode: RulesStoreErrorCode): void {
  const stat = lstatOrNull(directory);
  if (!stat) throw new RulesStoreError(missingCode, `${label} directory is missing`);
  if (isLinkStat(stat) || !stat.isDirectory()) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} must be an ordinary directory`);
  }
}

function readBoundedFile(
  filePath: string,
  label: string,
  missingCode: RulesStoreErrorCode,
  source?: string,
): Buffer {
  const stat = lstatOrNull(filePath);
  if (!stat) throw new RulesStoreError(missingCode, `${label} is missing`);
  if (isLinkStat(stat) || !stat.isFile()) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `${label} must be an ordinary file`);
  }
  const sizeDiagnostic: RulesMarkdownDiagnostic = source === undefined
    ? { reason: 'BYTE_LIMIT', line: 1 }
    : { reason: 'BYTE_LIMIT', line: 1, source };
  if (stat.size > RULES_MAX_FILE_BYTES) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `${label} exceeds the file size limit`, sizeDiagnostic);
  }
  const bytes = readFileSync(filePath);
  if (bytes.length > RULES_MAX_FILE_BYTES) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `${label} exceeds the file size limit`, sizeDiagnostic);
  }
  return bytes;
}

function readCanonicalJsonFile(
  filePath: string,
  label: string,
  missingCode: RulesStoreErrorCode,
  options: Omit<StrictJsonOptions, 'requireCanonical'> = {},
): { value: unknown; rawBytesLength: number } {
  const bytes = readBoundedFile(filePath, label, missingCode);
  const value = parseStrictJsonBytes(bytes, { requireCanonical: true, ...options });
  return { value, rawBytesLength: bytes.length };
}

function readMarkdownFile(
  filePath: string,
  label: string,
  missingCode: RulesStoreErrorCode,
  source: string,
): { text: string; bytes: Buffer; sha256: string; rawBytesLength: number } {
  const raw = readBoundedFile(filePath, label, missingCode, source);
  let text: string;
  try {
    text = transportMarkdown(raw).canonical;
  } catch (error) {
    throw mapMarkdownErrorToStore(error, source);
  }
  const bytes = Buffer.from(text, 'utf8');
  return { text, bytes, sha256: sha256HexBytes(bytes), rawBytesLength: raw.length };
}

function pathsFor(rulesDir: string) {
  return {
    root: rulesDir,
    catalog: path.join(rulesDir, 'catalog.json'),
    conflicts: path.join(rulesDir, 'conflicts.json'),
    manifest: path.join(rulesDir, 'defaults-manifest.json'),
    groupsDir: path.join(rulesDir, 'groups'),
    templatesDir: path.join(rulesDir, 'templates'),
  };
}

function assertStoreLimits(fileCount: number, totalBytes: number): void {
  const diagnostic: RulesMarkdownDiagnostic = { reason: 'BYTE_LIMIT', line: 1 };
  if (fileCount > RULES_MAX_FILES) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `rules store exceeds ${RULES_MAX_FILES} files`, diagnostic);
  }
  if (totalBytes > RULES_MAX_TOTAL_BYTES) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `rules store exceeds ${RULES_MAX_TOTAL_BYTES} total bytes`, diagnostic);
  }
}

function validateStoreFiles(
  rulesDir: string,
  catalog: RulesCatalog,
  options: {
    packaged: boolean; catalogBytesLength: number; enforceLockedPin?: boolean;
    allowLegacyHeadings?: boolean;
  },
): LoadedRulesStore {
  const enforceLockedPin = options.enforceLockedPin !== false;
  const paths = pathsFor(rulesDir);
  assertOrdinaryDirectory(paths.groupsDir, 'rules groups', options.packaged ? 'RULES_DEFAULTS_UNAVAILABLE' : 'RULE_STORE_INCOMPLETE');
  assertOrdinaryDirectory(paths.templatesDir, 'rules templates', options.packaged ? 'RULES_DEFAULTS_UNAVAILABLE' : 'RULE_STORE_INCOMPLETE');

  // Runtime store JSON must already be canonical UTF-8, no BOM and LF-only.
  const jsonOptions: Omit<StrictJsonOptions, 'requireCanonical'> = options.packaged ? {} : { rejectCrlf: true };
  const { value: conflictsRaw, rawBytesLength: conflictsBytesLength } = readCanonicalJsonFile(
    paths.conflicts,
    'conflicts.json',
    options.packaged ? 'RULES_DEFAULTS_UNAVAILABLE' : 'RULE_STORE_INCOMPLETE',
    jsonOptions,
  );
  const conflicts = validateConflicts(conflictsRaw);
  const conflictsSha256 = sha256CanonicalJson(conflicts);
  if (conflicts.version !== catalog.conflicts.version || conflictsSha256 !== catalog.conflicts.sha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'conflicts digest or version does not match the catalog');
  }

  // Aggregate limits count raw on-disk bytes for catalog.json, conflicts.json,
  // all groups and templates before any BOM/CRLF/whitespace normalization.
  let fileCount = 2;
  let totalBytes = options.catalogBytesLength + conflictsBytesLength;
  assertStoreLimits(fileCount, totalBytes);

  const missingCode: RulesStoreErrorCode = options.packaged ? 'RULES_DEFAULTS_UNAVAILABLE' : 'RULE_STORE_INCOMPLETE';
  const groups: Record<string, string> = {};
  for (const entry of catalog.groups) {
    if (enforceLockedPin && entry.id === LOCKED_GROUP_ID && entry.sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
      throw new RulesStoreError(
        'RULE_DIGEST_MISMATCH',
        'locked group 8 digest does not match the pinned canonical digest',
      );
    }
    const file = readMarkdownFile(
      path.join(paths.groupsDir, `${entry.id}.md`),
      `groups/${entry.id}.md`,
      missingCode,
      `group:${entry.id}`,
    );
    if (enforceLockedPin && entry.id === LOCKED_GROUP_ID && file.sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
      throw new RulesStoreError(
        'RULE_DIGEST_MISMATCH',
        'locked group 8 digest does not match the pinned canonical digest',
      );
    }
    let groupScan: RulesMarkdownScan;
    try {
      groupScan = scanCanonicalMarkdown(file.text, 'group');
    } catch (error) {
      throw mapMarkdownErrorToStore(error, `group:${entry.id}`);
    }
    validateGroupHeadingMetadataFromScan(entry.id, groupScan, entry.heading);
    if (file.sha256 !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', `group ${entry.id} digest does not match the catalog`);
    }
    fileCount += 1;
    totalBytes += file.rawBytesLength;
    assertStoreLimits(fileCount, totalBytes);
    groups[entry.id] = file.text;
  }

  const templates: Record<string, string> = {};
  for (const entry of catalog.templates) {
    const file = readMarkdownFile(
      path.join(paths.templatesDir, `${entry.id}.md`),
      `templates/${entry.id}.md`,
      missingCode,
      `template:${entry.id}`,
    );
    let templateScan: RulesMarkdownScan;
    try {
      templateScan = scanCanonicalMarkdown(file.text, 'template');
    } catch (error) {
      throw mapMarkdownErrorToStore(error, `template:${entry.id}`);
    }
    validateTemplateHeadingMetadata(entry.id, entry.role, file.text, templateScan, {
      allowLegacyHeadings: options.allowLegacyHeadings === true,
    });
    if (file.sha256 !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', `template ${entry.id} digest does not match the catalog`);
    }
    fileCount += 1;
    totalBytes += file.rawBytesLength;
    assertStoreLimits(fileCount, totalBytes);
    templates[entry.id] = file.text;
  }

  const catalogSha256 = sha256CanonicalJson(catalog);
  return {
    catalog,
    conflicts,
    groups,
    templates,
    catalogSha256,
    conflictsSha256,
    sourceRevision: catalogSha256,
  };
}

// ---------------------------------------------------------------------------
// Packaged defaults
// ---------------------------------------------------------------------------

/**
 * Resolve the packaged defaults directory strictly relative to the bundled
 * module's directory (`<moduleDir>/../bot-system/templates/rules`). Never uses
 * cwd, environment overrides or request input.
 */
export function resolveDefaultsRulesDir(moduleDir: string = __dirname): string {
  return path.resolve(moduleDir, '..', 'bot-system', 'templates', 'rules');
}

export function resolveRuntimeRulesDir(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'dataDir is required');
  }
  return path.join(dataDir, 'rules');
}

/**
 * Verify defaults-manifest provenance, the canonical catalog, conflicts bundle
 * and every canonical Markdown digest before returning packaged defaults.
 */
export function loadPackagedDefaults(options: { moduleDir?: string } = {}): LoadedRulesStore {
  const rulesDir = resolveDefaultsRulesDir(options.moduleDir);
  const missing: RulesStoreErrorCode = 'RULES_DEFAULTS_UNAVAILABLE';
  assertOrdinaryDirectory(rulesDir, 'packaged rules defaults', missing);
  const paths = pathsFor(rulesDir);

  const { value: manifestRaw } = readCanonicalJsonFile(paths.manifest, 'defaults-manifest.json', missing);
  const manifestRecord = assertClosedObject(
    manifestRaw,
    ['schemaVersion', 'sourceRevision', 'catalogSha256'],
    'defaults manifest',
  );
  if (manifestRecord.schemaVersion !== RULES_DEFAULTS_MANIFEST_SCHEMA_VERSION) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unsupported defaults manifest schemaVersion');
  }
  const manifest: RulesDefaultsManifest = {
    schemaVersion: RULES_DEFAULTS_MANIFEST_SCHEMA_VERSION,
    sourceRevision: validateSha(manifestRecord.sourceRevision, 'defaults manifest sourceRevision'),
    catalogSha256: validateSha(manifestRecord.catalogSha256, 'defaults manifest catalogSha256'),
  };
  if (manifest.sourceRevision !== manifest.catalogSha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'defaults manifest sourceRevision does not match catalogSha256');
  }

  const { value: catalogRaw, rawBytesLength: catalogBytesLength } = readCanonicalJsonFile(
    paths.catalog,
    'catalog.json',
    missing,
  );
  const catalog = sanitizeCatalog(catalogRaw);
  if (canonicalJsonSerialize(catalogRaw) !== canonicalJsonSerialize(catalog)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'packaged catalog must already include locked group 8 and catalog order');
  }
  validatePackagedDefaultsCatalog(catalog);
  const catalogSha256 = sha256CanonicalJson(catalog);
  if (catalogSha256 !== manifest.catalogSha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'catalog digest does not match the defaults manifest');
  }

  const loaded = validateStoreFiles(rulesDir, catalog, { packaged: true, catalogBytesLength });
  loaded.catalogSha256 = catalogSha256;
  loaded.sourceRevision = manifest.sourceRevision;
  return loaded;
}

// ---------------------------------------------------------------------------
// Runtime store load / seed / save
// ---------------------------------------------------------------------------

function loadRuntimeStoreAt(
  rulesDir: string,
  options: { enforceLockedPin?: boolean; allowLegacyHeadings?: boolean } = {},
): LoadedRulesStore {
  const missing: RulesStoreErrorCode = 'RULE_STORE_INCOMPLETE';
  assertOrdinaryDirectory(rulesDir, 'runtime rules store', missing);
  const paths = pathsFor(rulesDir);
  const { value: catalogRaw, rawBytesLength: catalogBytesLength } = readCanonicalJsonFile(
    paths.catalog,
    'catalog.json',
    missing,
    { rejectCrlf: true },
  );
  const catalog = sanitizeCatalog(catalogRaw, {
    allowLegacyHeadings: options.allowLegacyHeadings === true,
  });
  const loaded = validateStoreFiles(rulesDir, catalog, {
    packaged: false,
    catalogBytesLength,
    enforceLockedPin: options.enforceLockedPin !== false,
    allowLegacyHeadings: options.allowLegacyHeadings === true,
  });
  loaded.catalogSha256 = sha256CanonicalJson(catalog);
  loaded.sourceRevision = loaded.catalogSha256;
  return loaded;
}

/** Load and fully verify an existing runtime `<DATA_DIR>/rules/` store. */
export function loadRulesStore(options: { dataDir: string }): LoadedRulesStore {
  return loadRuntimeStoreAt(resolveRuntimeRulesDir(options.dataDir));
}

function directoryState(rulesDir: string): 'absent' | 'existing' {
  const stat = lstatOrNull(rulesDir);
  if (!stat) return 'absent';
  if (isLinkStat(stat) || !stat.isDirectory()) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'runtime rules store must be an ordinary directory');
  }
  const entries = readdirSync(rulesDir);
  return entries.length === 0 ? 'absent' : 'existing';
}

function writeNewFile(filePath: string, bytes: Buffer, created: string[]): void {
  writeFileSync(filePath, bytes, { flag: 'wx' });
  created.push(filePath);
}

/**
 * Seed `<DATA_DIR>/rules/` under the process lock only when the store is
 * absent (directory missing or empty). An existing incomplete or tampered
 * store is refused without overwriting any file.
 */
export async function seedRulesStore(options: RulesStoreOptions): Promise<LoadedRulesStore> {
  const rulesDir = resolveRuntimeRulesDir(options.dataDir);
  const lockRoot = path.join(options.dataDir, 'locks');
  const locked = await withProcessLock(
    { root: lockRoot, name: 'rules-store', kind: 'process' },
    async () => {
      if (directoryState(rulesDir) === 'existing') {
        // Existing store: verify only; never overwrite or repair silently.
        return loadRuntimeStoreAt(rulesDir);
      }
      const defaults = loadPackagedDefaults({ moduleDir: options.moduleDir });
      const paths = pathsFor(rulesDir);
      const createdFiles: string[] = [];
      const createdDirs: string[] = [];
      const ensureDir = (directory: string) => {
        if (!lstatOrNull(directory)) {
          mkdirSync(directory, { recursive: false });
          createdDirs.push(directory);
        }
      };
      try {
        ensureDir(rulesDir);
        ensureDir(paths.groupsDir);
        ensureDir(paths.templatesDir);
        writeNewFile(paths.catalog, canonicalJsonBytes(defaults.catalog), createdFiles);
        writeNewFile(paths.conflicts, canonicalJsonBytes(defaults.conflicts), createdFiles);
        for (const entry of defaults.catalog.groups) {
          writeNewFile(path.join(paths.groupsDir, `${entry.id}.md`), Buffer.from(defaults.groups[entry.id], 'utf8'), createdFiles);
        }
        for (const entry of defaults.catalog.templates) {
          writeNewFile(
            path.join(paths.templatesDir, `${entry.id}.md`),
            Buffer.from(defaults.templates[entry.id], 'utf8'),
            createdFiles,
          );
        }
      } catch (error) {
        for (const file of createdFiles.reverse()) {
          try { unlinkSync(file); } catch { /* best-effort cleanup of files we created */ }
        }
        for (const directory of createdDirs.reverse()) {
          try { rmSync(directory, { recursive: false, force: false }); } catch { /* non-empty or already removed */ }
        }
        throw error;
      }
      return loadRuntimeStoreAt(rulesDir);
    },
  );
  if (!locked.ok) {
    throw new RulesStoreError('RULES_LOCK_FAILED', 'rules store lock could not be acquired');
  }
  return locked.value;
}

export interface SaveRulesStoreInput extends RulesStoreOptions {
  catalog: unknown;
  conflicts?: unknown;
  groups?: Record<string, string | Uint8Array>;
  templates?: Record<string, string | Uint8Array>;
}

function writeFileAtomically(filePath: string, bytes: Buffer, pending: Array<{ temp: string; target: string }>): void {
  const temp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(temp, bytes, { flag: 'wx' });
  pending.push({ temp, target: filePath });
}

/**
 * Save a complete sanitized rules store under lock. Group 8 membership/content
 * is locked: removal or content change is refused before any file is written.
 */
export async function saveRulesStore(input: SaveRulesStoreInput): Promise<LoadedRulesStore> {
  const rulesDir = resolveRuntimeRulesDir(input.dataDir);
  const lockRoot = path.join(input.dataDir, 'locks');
  const locked = await withProcessLock(
    { root: lockRoot, name: 'rules-store', kind: 'process' },
    async () => {
      const existing = loadRuntimeStoreAt(rulesDir);
      // Save must not silently reinsert a removed locked group 8. Inspect the
      // raw proposed catalog first; load/sanitize still inserts group 8 for
      // legacy/custom templates, but an explicit save-time removal is refused.
      if (isPlainObject(input.catalog) && Array.isArray(input.catalog.templates)) {
        for (const rawTemplate of input.catalog.templates) {
          if (!isPlainObject(rawTemplate)) continue;
          const rawGroups = validateRawGroupReferences(rawTemplate.groups, 'template');
          if (!rawGroups.includes(LOCKED_GROUP_ID)) {
            throw new RulesStoreError('RULE_LOCKED_GROUP', 'group 8 is locked and cannot be removed');
          }
        }
      }
      const rawCatalog = sanitizeCatalog(input.catalog);

      const conflicts = input.conflicts === undefined ? existing.conflicts : validateConflicts(input.conflicts);
      if (input.conflicts !== undefined) {
        const patternsChanged =
          canonicalJsonSerialize(existing.conflicts.patterns) !== canonicalJsonSerialize(conflicts.patterns);
        if (patternsChanged) {
          if (!Number.isSafeInteger(conflicts.version) || conflicts.version <= existing.conflicts.version) {
            throw new RulesStoreError(
              'RULE_SCHEMA_INVALID',
              'conflicts version must be incremented as an integer when conflicts are edited',
            );
          }
        } else if (conflicts.version !== existing.conflicts.version) {
          throw new RulesStoreError(
            'RULE_SCHEMA_INVALID',
            'conflicts version must not change without conflict edits',
          );
        }
      }
      const conflictsSha256 = sha256CanonicalJson(conflicts);
      if (conflicts.version !== rawCatalog.conflicts.version || conflictsSha256 !== rawCatalog.conflicts.sha256) {
        throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'conflicts digest or version does not match the catalog');
      }

      const providedGroups = input.groups ?? {};
      const providedTemplates = input.templates ?? {};
      if (!isPlainObject(providedGroups) || !isPlainObject(providedTemplates)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'group and template maps must be objects');
      }
      const knownGroupIds = new Set(rawCatalog.groups.map((entry) => entry.id));
      for (const key of Object.keys(providedGroups)) {
        if (!knownGroupIds.has(key)) {
          throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unknown group file in save input');
        }
      }
      const knownTemplateIds = new Set(rawCatalog.templates.map((entry) => entry.id));
      for (const key of Object.keys(providedTemplates)) {
        if (!knownTemplateIds.has(key)) {
          throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unknown template file in save input');
        }
      }

      const proposedGroup8 = rawCatalog.groups.find((group) => group.id === LOCKED_GROUP_ID);
      if (!proposedGroup8 || proposedGroup8.sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
        throw new RulesStoreError('RULE_LOCKED_GROUP', 'locked group 8 digest does not match the pinned canonical digest');
      }

      const groups: Record<string, string> = {};
      for (const entry of rawCatalog.groups) {
        const supplied = providedGroups[entry.id];
        const raw = supplied === undefined ? existing.groups[entry.id] : supplied;
        let text: string;
        try {
          text = transportMarkdown(raw).canonical;
        } catch (error) {
          throw mapMarkdownErrorToStore(error, `group:${entry.id}`);
        }
        const sha256 = sha256HexBytes(Buffer.from(text, 'utf8'));
        if (entry.id === LOCKED_GROUP_ID && sha256 !== LOCKED_GROUP_CANONICAL_SHA256) {
          throw new RulesStoreError('RULE_LOCKED_GROUP', 'group 8 content is locked');
        }
        let groupScan: RulesMarkdownScan;
        try {
          groupScan = scanCanonicalMarkdown(text, 'group');
        } catch (error) {
          throw mapMarkdownErrorToStore(error, `group:${entry.id}`);
        }
        validateGroupHeadingMetadataFromScan(entry.id, groupScan, entry.heading);
        if (sha256 !== entry.sha256) {
          throw new RulesStoreError('RULE_DIGEST_MISMATCH', `group ${entry.id} digest does not match the catalog`);
        }
        groups[entry.id] = text;
      }

      const templates: Record<string, string> = {};
      for (const entry of rawCatalog.templates) {
        const supplied = providedTemplates[entry.id];
        const hasFallback = Object.prototype.hasOwnProperty.call(existing.templates, entry.id);
        const fallback = existing.templates[entry.id];
        if (supplied === undefined && !hasFallback) {
          throw new RulesStoreError('RULE_STORE_INCOMPLETE', `template ${entry.id} content is missing`);
        }
        const raw = supplied === undefined ? fallback : supplied;
        let text: string;
        try {
          text = transportMarkdown(raw).canonical;
        } catch (error) {
          throw mapMarkdownErrorToStore(error, `template:${entry.id}`);
        }
        const sha256 = sha256HexBytes(Buffer.from(text, 'utf8'));
        let templateScan: RulesMarkdownScan;
        try {
          templateScan = scanCanonicalMarkdown(text, 'template');
        } catch (error) {
          throw mapMarkdownErrorToStore(error, `template:${entry.id}`);
        }
        validateTemplateHeadingMetadata(entry.id, entry.role, text, templateScan);
        if (sha256 !== entry.sha256) {
          throw new RulesStoreError('RULE_DIGEST_MISMATCH', `template ${entry.id} digest does not match the catalog`);
        }
        templates[entry.id] = text;
      }

      const paths = pathsFor(rulesDir);
      const outgoing: Array<{ target: string; bytes: Buffer; source?: string }> = [
        { target: paths.catalog, bytes: canonicalJsonBytes(rawCatalog) },
        { target: paths.conflicts, bytes: canonicalJsonBytes(conflicts) },
      ];
      for (const entry of rawCatalog.groups) {
        outgoing.push({
          target: path.join(paths.groupsDir, `${entry.id}.md`),
          bytes: Buffer.from(groups[entry.id], 'utf8'),
          source: `group:${entry.id}`,
        });
      }
      for (const entry of rawCatalog.templates) {
        outgoing.push({
          target: path.join(paths.templatesDir, `${entry.id}.md`),
          bytes: Buffer.from(templates[entry.id], 'utf8'),
          source: `template:${entry.id}`,
        });
      }
      if (outgoing.length > RULES_MAX_FILES) {
        throw new RulesStoreError(
          'RULES_LIMIT_EXCEEDED',
          `rules store exceeds ${RULES_MAX_FILES} files`,
          { reason: 'BYTE_LIMIT', line: 1 },
        );
      }
      let outgoingTotalBytes = 0;
      for (const entry of outgoing) {
        if (entry.bytes.length > RULES_MAX_FILE_BYTES) {
          throw new RulesStoreError(
            'RULES_LIMIT_EXCEEDED',
            `${path.basename(entry.target)} exceeds the file size limit`,
            entry.source === undefined
              ? { reason: 'BYTE_LIMIT', line: 1 }
              : { reason: 'BYTE_LIMIT', line: 1, source: entry.source },
          );
        }
        outgoingTotalBytes += entry.bytes.length;
        if (outgoingTotalBytes > RULES_MAX_TOTAL_BYTES) {
          throw new RulesStoreError(
            'RULES_LIMIT_EXCEEDED',
            `rules store exceeds ${RULES_MAX_TOTAL_BYTES} total bytes`,
            { reason: 'BYTE_LIMIT', line: 1 },
          );
        }
      }

      const pending: Array<{ temp: string; target: string }> = [];
      const published: Array<{ target: string; backup: string | null }> = [];
      try {
        for (const entry of outgoing) {
          writeFileAtomically(entry.target, entry.bytes, pending);
        }
        // Publish each staged file over its target. Existing targets are backed
        // up by copy, never moved away, so a persistent destination rename
        // failure leaves the incumbent in place. Rollback restores backup
        // copies without relying on rename, preserving the exact prior state.
        for (const file of pending) {
          let backup: string | null = null;
          if (lstatOrNull(file.target) !== null) {
            backup = `${file.target}.${process.pid}.${Math.random().toString(16).slice(2)}.bak`;
            copyFileSync(file.target, backup);
          }
          try {
            renameSync(file.temp, file.target);
          } catch (renameError) {
            if (backup !== null) {
              try { unlinkSync(backup); } catch { /* best-effort backup cleanup */ }
            }
            throw renameError;
          }
          published.push({ target: file.target, backup });
        }
      } catch (error) {
        for (const entry of [...published].reverse()) {
          if (entry.backup !== null) {
            let restored = false;
            try {
              copyFileSync(entry.backup, entry.target);
              restored = true;
            } catch { /* best-effort rollback */ }
            if (restored) {
              try { unlinkSync(entry.backup); } catch { /* best-effort backup cleanup */ }
            }
          } else {
            try { unlinkSync(entry.target); } catch { /* target may be missing */ }
          }
        }
        for (const file of pending) {
          try { unlinkSync(file.temp); } catch { /* temp already renamed or missing */ }
        }
        throw error;
      }
      for (const entry of published) {
        if (entry.backup !== null) {
          try { unlinkSync(entry.backup); } catch { /* best-effort backup cleanup */ }
        }
      }
      const loaded = loadRuntimeStoreAt(rulesDir);
      loaded.catalogSha256 = sha256CanonicalJson(rawCatalog);
      loaded.sourceRevision = loaded.catalogSha256;
      return loaded;
    },
  );
  if (!locked.ok) {
    throw new RulesStoreError('RULES_LOCK_FAILED', 'rules store lock could not be acquired');
  }
  return locked.value;
}

// ---------------------------------------------------------------------------
// Installed rule status and safe upgrade (item 190, e8207)
// ---------------------------------------------------------------------------

export const RULES_UPGRADE_BACKUP_SCHEMA_VERSION = 1;
export const RULES_BACKUP_DIR_NAME = 'rules-backups';
export const RULES_UPGRADE_BACKUP_PAYLOAD_DIR = 'payload';
export const RULES_UPGRADE_BACKUP_MANIFEST_FILE = 'backup-manifest.json';
export const RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION = 1;
export const RULES_UPGRADE_TRANSACTION_FILE = 'rules-upgrade-transaction.json';

const RULES_BACKUP_ID_PATTERN = /^rules-[0-9]+-[0-9a-f]{16}$/;

export function resolveRulesBackupRoot(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'dataDir is required');
  }
  return path.join(dataDir, RULES_BACKUP_DIR_NAME);
}

export type InstalledRulesUpgradeReason =
  | 'locked-group-digest-mismatch'
  | 'group-digest-mismatch'
  | 'template-digest-mismatch'
  | 'template-missing'
  | 'conflicts-mismatch'
  | 'interrupted-publication'
  | 'incomplete-committed-publication';

export interface InstalledRulesStatusError {
  readonly code: RulesStoreErrorCode;
  readonly message: string;
  readonly diagnostic?: RulesMarkdownDiagnostic;
}

export interface InstalledRulesRecoveryReference {
  readonly backupId: string;
  readonly manifestSha256: string;
  readonly state: 'publishing' | 'committed';
  readonly backupVerified: boolean;
}

interface InstalledRulesStatusBase {
  readonly needsUpgrade: boolean;
  readonly installedCatalogSha256: string | null;
  readonly bundledCatalogSha256: string | null;
  readonly reasons: readonly InstalledRulesUpgradeReason[];
  readonly customTemplateIds: readonly string[];
  readonly error: InstalledRulesStatusError | null;
  readonly recovery: InstalledRulesRecoveryReference | null;
}

export type InstalledRulesStatus =
  | (InstalledRulesStatusBase & { readonly status: 'absent' })
  | (InstalledRulesStatusBase & { readonly status: 'current'; readonly needsUpgrade: false; readonly store: LoadedRulesStore })
  | (InstalledRulesStatusBase & { readonly status: 'upgrade-needed'; readonly needsUpgrade: true })
  | (InstalledRulesStatusBase & { readonly status: 'recovery-needed'; readonly needsUpgrade: true; readonly recovery: InstalledRulesRecoveryReference })
  | (InstalledRulesStatusBase & { readonly status: 'invalid'; readonly needsUpgrade: false })
  | (InstalledRulesStatusBase & { readonly status: 'defaults-unavailable'; readonly needsUpgrade: false });

export interface RulesUpgradeBackup {
  readonly backupId: string;
  readonly path: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly sourceCatalogSha256: string;
}

export interface UpgradeInstalledRulesResult {
  readonly status: 'absent' | 'current' | 'upgraded';
  readonly changed: boolean;
  readonly backup: RulesUpgradeBackup | null;
  readonly store: LoadedRulesStore | null;
  readonly previousCatalogSha256: string | null;
  readonly catalogSha256: string;
  readonly updatedFiles: readonly string[];
  readonly preservedFiles: readonly string[];
  readonly recoveredFromBackupId: string | null;
}

interface TrustedRulesPaths {
  readonly root: string;
  readonly rootExists: boolean;
  readonly rulesDir: string;
  readonly backupRoot: string;
  readonly lockRoot: string;
  readonly journalPath: string;
}

interface RulesUpgradeTransactionRecord {
  readonly schemaVersion: 1;
  readonly state: 'publishing' | 'committed';
  readonly backupId: string;
  readonly backupManifestSha256: string;
  readonly previousCatalogSha256: string;
  readonly targetCatalogSha256: string;
  readonly updatedFiles: readonly string[];
}

interface RulesBackupManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface RulesBackupManifestRecord {
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly sourceCatalogSha256: string;
  readonly directories: readonly string[];
  readonly files: readonly RulesBackupManifestEntry[];
}

interface VerifiedRulesBackup {
  readonly backupDir: string;
  readonly payloadDir: string;
  readonly manifestPath: string;
  readonly manifest: RulesBackupManifestRecord;
  readonly manifestSha256: string;
}

interface OrdinaryRulesTree {
  readonly files: string[];
  readonly directories: string[];
}

function sanitizeRulesStatusMessage(message: string, redactPaths: readonly string[]): string {
  let sanitized = message;
  const candidates = redactPaths
    .filter((value) => typeof value === 'string' && value.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const candidate of candidates) {
    sanitized = sanitized.split(candidate).join('<data-dir>');
    const resolved = path.resolve(candidate);
    if (resolved !== candidate) sanitized = sanitized.split(resolved).join('<data-dir>');
  }
  sanitized = sanitized.replace(/[A-Za-z]:[\\/][^\s'"]*/g, '<path>');
  sanitized = sanitized.replace(/\\\\[^\s'"]+/g, '<path>');
  sanitized = sanitized.replace(/(^|[\s(])\/(?:[^\s'"]+)/g, '$1<path>');
  return sanitized.length > 0 ? sanitized : 'rules store inspection failed';
}

function installedStatusError(
  error: unknown,
  redactPaths: readonly string[] = [],
): InstalledRulesStatusError {
  if (error instanceof RulesStoreError) {
    const message = sanitizeRulesStatusMessage(error.message, redactPaths);
    return error.diagnostic === undefined
      ? { code: error.code, message }
      : { code: error.code, message, diagnostic: error.diagnostic };
  }
  if (error instanceof RulesMarkdownError) {
    const mapped = mapMarkdownErrorToStore(error);
    const message = sanitizeRulesStatusMessage(mapped.message, redactPaths);
    return mapped.diagnostic === undefined
      ? { code: mapped.code, message }
      : { code: mapped.code, message, diagnostic: mapped.diagnostic };
  }
  return {
    code: 'RULE_SCHEMA_INVALID',
    message: 'rules store inspection failed',
  };
}

function safeErrorCause(error: unknown): Error {
  let code: string | undefined;
  if (error instanceof RulesStoreError) {
    code = error.code;
  } else if (error !== null && typeof error === 'object') {
    const candidate = (error as { code?: unknown }).code;
    if (typeof candidate === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(candidate)) code = candidate;
  }
  return new Error(code === undefined ? 'rules upgrade operation failed' : `rules upgrade operation failed (${code})`);
}

function isPathInsideDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isContainedCanonical(root: string, candidate: string): boolean {
  return isLexicallyContained(root, candidate) && isPathInsideDirectory(root, candidate);
}

function assertTrustedDirectoryContained(
  root: string,
  directory: string,
  label: string,
  mustExist: boolean,
): string {
  const resolved = resolveLocalRoot(directory, {
    mustExist,
    rejectLinkInAncestors: true,
  });
  if (!resolved.ok) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules ${label} directory is unsafe (${resolved.reason})`);
  }
  if (!isContainedCanonical(root, resolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules ${label} directory escapes the trusted data directory`);
  }
  return resolved.realPath;
}

function resolveTrustedRulesPaths(dataDir: string): TrustedRulesPaths {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'dataDir is required');
  }
  const rootResult = resolveLocalRoot(dataDir, {
    rejectLinkInAncestors: true,
  });
  if (!rootResult.ok) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `trusted data directory is unsafe (${rootResult.reason})`);
  }
  const root = rootResult.realPath;
  const rulesDir = path.join(root, 'rules');
  const backupRoot = path.join(root, RULES_BACKUP_DIR_NAME);
  const lockRoot = path.join(root, 'locks');
  assertTrustedDirectoryContained(root, rulesDir, 'rules', false);
  assertTrustedDirectoryContained(root, backupRoot, 'backup', false);
  assertTrustedDirectoryContained(root, lockRoot, 'lock', false);
  return {
    root,
    rootExists: rootResult.exists,
    rulesDir,
    backupRoot,
    lockRoot,
    journalPath: path.join(root, RULES_UPGRADE_TRANSACTION_FILE),
  };
}

function isSafeRelativeStorePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return false;
  if (value.includes('\\') || value.startsWith('/') || value.endsWith('/')) return false;
  const segments = value.split('/');
  return segments.every((segment) =>
    segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.includes(':')
    && !segment.includes('\\'));
}

function sortDirectoriesByDepth(directories: readonly string[]): string[] {
  return [...directories].sort((left, right) => {
    const depth = left.split('/').length - right.split('/').length;
    return depth !== 0 ? depth : left.localeCompare(right);
  });
}

function sortDirectoriesDeepestFirst(directories: readonly string[]): string[] {
  return [...directories].sort((left, right) => {
    const depth = right.split('/').length - left.split('/').length;
    return depth !== 0 ? depth : right.localeCompare(left);
  });
}

function walkOrdinaryRulesTree(
  root: string,
  prefix = '',
  output: OrdinaryRulesTree = { files: [], directories: [] },
): OrdinaryRulesTree {
  const directory = prefix === '' ? root : path.join(root, ...prefix.split('/'));
  const names = readdirSync(directory, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    const fullPath = path.join(directory, name);
    if (!isPathInsideDirectory(root, fullPath)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules store path escapes its root');
    }
    const stat = lstatSync(fullPath);
    if (isLinkStat(stat)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules store path ${relative} must not be a link`);
    }
    if (stat.isDirectory()) {
      output.directories.push(relative);
      walkOrdinaryRulesTree(root, relative, output);
    } else if (stat.isFile()) {
      output.files.push(relative);
    } else {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules store path ${relative} must be an ordinary file or directory`);
    }
  }
  return output;
}

function fsyncDirectoryBestEffort(directory: string): void {
  if (process.platform === 'win32') {
    // Windows does not expose a reliable portable directory fsync through Node;
    // keep the safe fallback while the file data and marker were already fsynced.
    return;
  }
  let fd: number | null = null;
  try {
    fd = openSync(directory, 'r');
    fsyncSync(fd);
  } catch {
    // Best effort only: some filesystems do not support directory fsync.
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* best-effort cleanup */ }
    }
  }
}

function fsyncRuleTreeDirectoriesBestEffort(root: string, directories: readonly string[]): void {
  for (const relative of sortDirectoriesDeepestFirst(directories)) {
    const target = path.join(root, ...relative.split('/'));
    if (isPathInsideDirectory(root, target)) fsyncDirectoryBestEffort(target);
  }
  fsyncDirectoryBestEffort(root);
}

function writeNewFileDurable(filePath: string, bytes: Buffer): void {
  const fd = openSync(filePath, 'wx');
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    try { closeSync(fd); } catch { /* best-effort cleanup */ }
  }
}

function writeFileAtomicallyDurable(filePath: string, bytes: Buffer): void {
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeNewFileDurable(temp, bytes);
    renameSync(temp, filePath);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* best-effort cleanup */ }
    throw error;
  }
  fsyncDirectoryBestEffort(path.dirname(filePath));
}

function validateRulesUpgradeTransaction(value: unknown): RulesUpgradeTransactionRecord {
  const record = assertClosedObject(
    value,
    [
      'schemaVersion',
      'state',
      'backupId',
      'backupManifestSha256',
      'previousCatalogSha256',
      'targetCatalogSha256',
      'updatedFiles',
    ],
    'rules upgrade transaction',
  );
  if (record.schemaVersion !== RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unsupported rules upgrade transaction schemaVersion');
  }
  if (record.state !== 'publishing' && record.state !== 'committed') {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules upgrade transaction state is invalid');
  }
  if (typeof record.backupId !== 'string' || !RULES_BACKUP_ID_PATTERN.test(record.backupId)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules upgrade transaction backupId is invalid');
  }
  const backupManifestSha256 = validateSha(record.backupManifestSha256, 'rules upgrade transaction backupManifestSha256');
  const previousCatalogSha256 = validateSha(record.previousCatalogSha256, 'rules upgrade transaction previousCatalogSha256');
  const targetCatalogSha256 = validateSha(record.targetCatalogSha256, 'rules upgrade transaction targetCatalogSha256');
  if (!Array.isArray(record.updatedFiles) || record.updatedFiles.length === 0) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules upgrade transaction updatedFiles must be a non-empty array');
  }
  const updatedFiles: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of record.updatedFiles) {
    if (!isSafeRelativeStorePath(rawPath) || seen.has(rawPath)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules upgrade transaction updatedFiles contains an invalid path');
    }
    seen.add(rawPath);
    updatedFiles.push(rawPath);
  }
  return {
    schemaVersion: RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION,
    state: record.state,
    backupId: record.backupId,
    backupManifestSha256,
    previousCatalogSha256,
    targetCatalogSha256,
    updatedFiles,
  };
}

function readRulesUpgradeTransaction(journalPath: string): RulesUpgradeTransactionRecord | null {
  const stat = lstatOrNull(journalPath);
  if (stat === null) return null;
  if (isLinkStat(stat) || !stat.isFile()) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules upgrade transaction record must be an ordinary file');
  }
  const { value } = readCanonicalJsonFile(
    journalPath,
    RULES_UPGRADE_TRANSACTION_FILE,
    'RULE_STORE_INCOMPLETE',
    { rejectCrlf: true },
  );
  return validateRulesUpgradeTransaction(value);
}

function writeRulesUpgradeTransaction(
  journalPath: string,
  record: RulesUpgradeTransactionRecord,
): void {
  writeFileAtomicallyDurable(journalPath, canonicalJsonBytes(record));
}

function validateRulesBackupManifest(value: unknown): RulesBackupManifestRecord {
  const record = assertClosedObject(
    value,
    ['schemaVersion', 'createdAt', 'sourceCatalogSha256', 'directories', 'files'],
    'rules backup manifest',
  );
  if (record.schemaVersion !== RULES_UPGRADE_BACKUP_SCHEMA_VERSION) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'unsupported rules backup manifest schemaVersion');
  }
  if (typeof record.createdAt !== 'string' || record.createdAt.length === 0 || record.createdAt.length > 64) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest createdAt is invalid');
  }
  const sourceCatalogSha256 = validateSha(record.sourceCatalogSha256, 'rules backup manifest sourceCatalogSha256');
  if (!Array.isArray(record.directories)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest directories must be an array');
  }
  const directories: string[] = [];
  const seenDirectories = new Set<string>();
  for (const rawDirectory of record.directories) {
    if (!isSafeRelativeStorePath(rawDirectory) || seenDirectories.has(rawDirectory)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest directories contains an invalid path');
    }
    seenDirectories.add(rawDirectory);
    directories.push(rawDirectory);
  }
  if (!Array.isArray(record.files)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest files must be an array');
  }
  const files: RulesBackupManifestEntry[] = [];
  const seenFiles = new Set<string>();
  for (const rawFile of record.files) {
    const file = assertClosedObject(rawFile, ['path', 'sha256', 'bytes'], 'rules backup manifest file');
    if (!isSafeRelativeStorePath(file.path) || seenFiles.has(file.path) || seenDirectories.has(file.path)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest files contains an invalid path');
    }
    if (!Number.isSafeInteger(file.bytes) || (file.bytes as number) < 0) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest file bytes is invalid');
    }
    const sha256 = validateSha(file.sha256, 'rules backup manifest file sha256');
    seenFiles.add(file.path);
    files.push({ path: file.path, sha256, bytes: file.bytes as number });
  }
  for (const pathValue of [...directories, ...files.map((entry) => entry.path)]) {
    const segments = pathValue.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const parent = segments.slice(0, index).join('/');
      if (!seenDirectories.has(parent)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest is missing a parent directory');
      }
    }
  }
  return {
    schemaVersion: RULES_UPGRADE_BACKUP_SCHEMA_VERSION,
    createdAt: record.createdAt,
    sourceCatalogSha256,
    directories,
    files,
  };
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function verifyRulesBackupForRecovery(
  trustedRoot: string,
  backupRoot: string,
  backupId: string,
  expectedManifestSha256: string | null,
): VerifiedRulesBackup {
  if (!RULES_BACKUP_ID_PATTERN.test(backupId)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup id is invalid');
  }
  const backupRootResolved = resolveLocalRoot(backupRoot, {
    mustExist: true,
    rejectLinkInAncestors: true,
  });
  if (!backupRootResolved.ok) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', `rules backup directory is unsafe (${backupRootResolved.reason})`);
  }
  if (!isContainedCanonical(trustedRoot, backupRootResolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup directory escapes the trusted data directory');
  }
  const backupDir = path.join(backupRootResolved.realPath, backupId);
  if (!isContainedCanonical(backupRootResolved.realPath, backupDir)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup id escapes the backup directory');
  }
  const backupDirResolved = resolveLocalRoot(backupDir, {
    mustExist: true,
    rejectLinkInAncestors: true,
  });
  if (!backupDirResolved.ok || !backupDirResolved.isDirectory) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules backup directory is missing or unsafe');
  }
  if (!isContainedCanonical(backupRootResolved.realPath, backupDirResolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup directory escapes the backup root');
  }
  const manifestPath = path.join(backupDirResolved.realPath, RULES_UPGRADE_BACKUP_MANIFEST_FILE);
  const manifestStat = lstatOrNull(manifestPath);
  if (manifestStat === null) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules backup manifest is missing');
  }
  if (isLinkStat(manifestStat) || !manifestStat.isFile()) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest must be an ordinary file');
  }
  const manifestBytes = readBoundedFile(manifestPath, 'rules backup manifest', 'RULE_STORE_INCOMPLETE');
  const manifestSha256 = sha256HexBytes(manifestBytes);
  if (expectedManifestSha256 !== null && manifestSha256 !== expectedManifestSha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules backup manifest digest does not match the transaction');
  }
  const manifestValue = parseStrictJsonBytes(manifestBytes, { requireCanonical: true, rejectCrlf: true });
  const manifest = validateRulesBackupManifest(manifestValue);
  const payloadDir = path.join(backupDirResolved.realPath, RULES_UPGRADE_BACKUP_PAYLOAD_DIR);
  const payloadResolved = resolveLocalRoot(payloadDir, {
    mustExist: true,
    rejectLinkInAncestors: true,
  });
  if (!payloadResolved.ok || !payloadResolved.isDirectory) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules backup payload directory is missing or unsafe');
  }
  if (!isContainedCanonical(backupDirResolved.realPath, payloadResolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup payload directory escapes the backup directory');
  }
  const tree = walkOrdinaryRulesTree(payloadResolved.realPath);
  if (!sameStringSet(tree.directories, manifest.directories) || !sameStringSet(tree.files, manifest.files.map((entry) => entry.path))) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules backup payload inventory does not match the manifest');
  }
  for (const entry of manifest.files) {
    const source = path.join(payloadResolved.realPath, ...entry.path.split('/'));
    if (!isPathInsideDirectory(payloadResolved.realPath, source)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup payload path escapes its root');
    }
    const stat = lstatOrNull(source);
    if (stat === null || isLinkStat(stat) || !stat.isFile()) {
      throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules backup payload file is missing or unsafe');
    }
    const bytes = readFileSync(source);
    if (bytes.length !== entry.bytes || sha256HexBytes(bytes) !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules backup payload file digest does not match the manifest');
    }
  }
  return {
    backupDir: backupDirResolved.realPath,
    payloadDir: payloadResolved.realPath,
    manifestPath,
    manifest,
    manifestSha256,
  };
}

function ensureOrdinaryBackupRoot(trustedRoot: string, backupRoot: string): string {
  const resolved = resolveLocalRoot(backupRoot, { rejectLinkInAncestors: true });
  if (!resolved.ok) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules backup root is unsafe (${resolved.reason})`);
  }
  if (!isContainedCanonical(trustedRoot, resolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup root escapes the trusted data directory');
  }
  if (!resolved.exists) {
    mkdirSync(backupRoot, { recursive: false });
    const created = resolveLocalRoot(backupRoot, { mustExist: true, rejectLinkInAncestors: true });
    if (!created.ok || !created.isDirectory) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup root could not be verified');
    }
    if (!isContainedCanonical(trustedRoot, created.realPath)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup root escapes the trusted data directory');
    }
    return created.realPath;
  }
  return resolved.realPath;
}

function createVerifiedRulesBackup(
  paths: TrustedRulesPaths,
  sourceCatalogSha256: string,
): RulesUpgradeBackup {
  const rulesReal = assertTrustedDirectoryContained(paths.root, paths.rulesDir, 'rules', true);
  const backupRootReal = ensureOrdinaryBackupRoot(paths.root, paths.backupRoot);
  const tree = walkOrdinaryRulesTree(rulesReal);
  let backupId: string | null = null;
  let backupDir: string | null = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidateId = `rules-${Date.now()}-${randomBytes(8).toString('hex')}`;
    const candidateDir = path.join(backupRootReal, candidateId);
    try {
      mkdirSync(candidateDir, { recursive: false });
      backupId = candidateId;
      backupDir = candidateDir;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (backupId === null || backupDir === null) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'could not reserve a unique rules backup directory');
  }
  const reservedDir = backupDir;
  try {
    const reservedResolved = resolveLocalRoot(reservedDir, {
      mustExist: true,
      rejectLinkInAncestors: true,
    });
    if (!reservedResolved.ok || !reservedResolved.isDirectory) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup directory could not be verified');
    }
    if (!isContainedCanonical(backupRootReal, reservedResolved.realPath)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup directory escapes the backup root');
    }
    const payloadDir = path.join(reservedResolved.realPath, RULES_UPGRADE_BACKUP_PAYLOAD_DIR);
    mkdirSync(payloadDir, { recursive: false });
    const payloadResolved = resolveLocalRoot(payloadDir, {
      mustExist: true,
      rejectLinkInAncestors: true,
    });
    if (!payloadResolved.ok || !payloadResolved.isDirectory) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup payload directory could not be verified');
    }
    if (!isContainedCanonical(reservedResolved.realPath, payloadResolved.realPath)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup payload directory escapes the backup directory');
    }
    const payloadRoot = payloadResolved.realPath;
    for (const relative of sortDirectoriesByDepth(tree.directories)) {
      const destination = path.join(payloadRoot, ...relative.split('/'));
      if (!isPathInsideDirectory(payloadRoot, destination)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup path escapes its root');
      }
      if (lstatOrNull(destination) === null) mkdirSync(destination, { recursive: false });
      const stat = lstatOrNull(destination);
      if (stat === null || isLinkStat(stat) || !stat.isDirectory()) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup directory could not be verified');
      }
    }
    const manifestEntries: RulesBackupManifestEntry[] = [];
    for (const relative of tree.files) {
      const source = path.join(rulesReal, ...relative.split('/'));
      const destination = path.join(payloadRoot, ...relative.split('/'));
      if (!isPathInsideDirectory(rulesReal, source) || !isPathInsideDirectory(payloadRoot, destination)) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup path escapes its root');
      }
      const sourceStat = lstatSync(source);
      if (isLinkStat(sourceStat) || !sourceStat.isFile()) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules backup source ${relative} must be an ordinary file`);
      }
      const bytes = readFileSync(source);
      const sha256 = sha256HexBytes(bytes);
      if (lstatOrNull(destination) !== null) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules backup destination ${relative} already exists`);
      }
      writeFileAtomicallyDurable(destination, bytes);
      const storedStat = lstatOrNull(destination);
      if (storedStat === null || isLinkStat(storedStat) || !storedStat.isFile()) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules backup file ${relative} is missing after copy`);
      }
      const storedBytes = readFileSync(destination);
      if (storedBytes.length !== bytes.length || sha256HexBytes(storedBytes) !== sha256) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules backup verification failed for ${relative}`);
      }
      manifestEntries.push({ path: relative, sha256, bytes: bytes.length });
    }
    const copiedTree = walkOrdinaryRulesTree(payloadRoot);
    if (
      !sameStringSet(copiedTree.directories, tree.directories)
      || !sameStringSet(copiedTree.files, tree.files)
    ) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup inventory verification failed');
    }
    const manifest: RulesBackupManifestRecord = {
      schemaVersion: RULES_UPGRADE_BACKUP_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      sourceCatalogSha256,
      directories: tree.directories,
      files: manifestEntries,
    };
    const manifestBytes = canonicalJsonBytes(manifest);
    const manifestPath = path.join(reservedResolved.realPath, RULES_UPGRADE_BACKUP_MANIFEST_FILE);
    if (lstatOrNull(manifestPath) !== null) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest already exists');
    }
    writeFileAtomicallyDurable(manifestPath, manifestBytes);
    if (!readFileSync(manifestPath).equals(manifestBytes)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup manifest verification failed');
    }
    const manifestSha256 = sha256HexBytes(manifestBytes);
    // Run the exact recovery reader against the freshly written backup before
    // any journal record or installed file is touched.
    verifyRulesBackupForRecovery(paths.root, paths.backupRoot, backupId, manifestSha256);
    // Flush the complete backup tree bottom-up: payload directories (including
    // empty nested directories), the payload root, the unique backup directory
    // entry, rules-backups, and its parent in the trusted data root.
    fsyncRuleTreeDirectoriesBestEffort(payloadRoot, tree.directories);
    fsyncDirectoryBestEffort(reservedResolved.realPath);
    fsyncDirectoryBestEffort(backupRootReal);
    fsyncDirectoryBestEffort(path.dirname(backupRootReal));
    return {
      backupId,
      path: reservedResolved.realPath,
      manifestPath,
      manifestSha256,
      files: tree.files,
      directories: tree.directories,
      sourceCatalogSha256,
    };
  } catch (error) {
    try { rmSync(reservedDir, { recursive: true, force: false }); } catch { /* best-effort cleanup of the reserved backup dir */ }
    throw error;
  }
}

function prevalidateRulesRecoveryReplay(
  rulesRoot: string,
  currentTree: OrdinaryRulesTree,
  backupFiles: ReadonlyMap<string, RulesBackupManifestEntry>,
  backupDirectories: ReadonlySet<string>,
  backupId: string,
): void {
  const currentFiles = new Set(currentTree.files);
  const currentDirectories = new Set(currentTree.directories);
  const targetFor = (relative: string): string => {
    const target = path.join(rulesRoot, ...relative.split('/'));
    if (!isPathInsideDirectory(rulesRoot, target)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery path escapes the rules root', undefined, { backupId });
    }
    return target;
  };
  for (const relative of currentTree.files) {
    const stat = lstatOrNull(targetFor(relative));
    if (stat === null || isLinkStat(stat) || !stat.isFile()) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery file is unsafe', undefined, { backupId });
    }
  }
  for (const relative of currentTree.directories) {
    const stat = lstatOrNull(targetFor(relative));
    if (stat === null || isLinkStat(stat) || !stat.isDirectory()) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery directory is unsafe', undefined, { backupId });
    }
  }
  for (const relative of sortDirectoriesByDepth([...backupDirectories])) {
    const stat = lstatOrNull(targetFor(relative));
    if (stat === null) continue;
    if (isLinkStat(stat)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery directory is unsafe', undefined, { backupId });
    }
    if (stat.isDirectory()) continue;
    // An ordinary live file where the backup needs a directory is removed by
    // the unmatched-file phase before the directory is created.
    if (stat.isFile() && !backupFiles.has(relative) && currentFiles.has(relative)) continue;
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery target conflicts with a backup directory', undefined, { backupId });
  }
  for (const entry of backupFiles.values()) {
    const stat = lstatOrNull(targetFor(entry.path));
    if (stat === null) continue;
    if (isLinkStat(stat)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery file target is unsafe', undefined, { backupId });
    }
    if (stat.isFile()) continue;
    // An ordinary live directory where the backup expects a file is removed
    // by the extra-directory phase before the file is written.
    if (stat.isDirectory() && !backupDirectories.has(entry.path) && currentDirectories.has(entry.path)) continue;
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery target conflicts with a backup file', undefined, { backupId });
  }
}

function recoverInterruptedRulesTransaction(
  paths: TrustedRulesPaths,
  transaction: RulesUpgradeTransactionRecord,
  verified: VerifiedRulesBackup,
  options: { persistJournal?: boolean } = {},
): void {
  if (verified.manifest.sourceCatalogSha256 !== transaction.previousCatalogSha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules backup catalog digest does not match the transaction', undefined, {
      backupId: transaction.backupId,
    });
  }
  const persistJournal = options.persistJournal === true;
  const backupFiles = new Map(verified.manifest.files.map((entry) => [entry.path, entry]));
  const backupDirectories = new Set(verified.manifest.directories);
  const rulesResolved = resolveLocalRoot(paths.rulesDir, { rejectLinkInAncestors: true });
  if (!rulesResolved.ok) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', `rules store recovery target is unsafe (${rulesResolved.reason})`, undefined, {
      backupId: transaction.backupId,
    });
  }
  if (!isContainedCanonical(paths.root, rulesResolved.realPath)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules store recovery target escapes the trusted data directory', undefined, {
      backupId: transaction.backupId,
    });
  }
  let rulesRoot: string | null = null;
  let currentTree: OrdinaryRulesTree = { files: [], directories: [] };
  if (rulesResolved.exists) {
    if (!rulesResolved.isDirectory) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules store recovery target is not a directory', undefined, {
        backupId: transaction.backupId,
      });
    }
    rulesRoot = assertTrustedDirectoryContained(paths.root, paths.rulesDir, 'rules', true);
    currentTree = walkOrdinaryRulesTree(rulesRoot);
    prevalidateRulesRecoveryReplay(
      rulesRoot,
      currentTree,
      backupFiles,
      backupDirectories,
      transaction.backupId,
    );
  }
  if (persistJournal) writeRulesUpgradeTransaction(paths.journalPath, transaction);
  if (rulesRoot === null) {
    mkdirSync(paths.rulesDir, { recursive: false });
    rulesRoot = assertTrustedDirectoryContained(paths.root, paths.rulesDir, 'rules', true);
    currentTree = { files: [], directories: [] };
  }

  for (const relative of currentTree.files) {
    if (backupFiles.has(relative)) continue;
    const target = path.join(rulesRoot, ...relative.split('/'));
    if (!isPathInsideDirectory(rulesRoot, target)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery path escapes the rules root');
    }
    try {
      unlinkSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    fsyncDirectoryBestEffort(path.dirname(target));
  }
  // Remove extra directories before writing backup files so a live directory
  // occupying a path that the backup stores as a file cannot block replay.
  for (const relative of sortDirectoriesDeepestFirst(currentTree.directories)) {
    if (backupDirectories.has(relative)) continue;
    const target = path.join(rulesRoot, ...relative.split('/'));
    if (!isPathInsideDirectory(rulesRoot, target)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery path escapes the rules root');
    }
    const stat = lstatOrNull(target);
    if (stat === null) continue;
    if (isLinkStat(stat) || !stat.isDirectory()) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery directory is unsafe');
    }
    let entries: string[];
    try {
      entries = readdirSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (entries.length !== 0) {
      throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules recovery directory is not empty');
    }
    try {
      rmdirSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    fsyncDirectoryBestEffort(path.dirname(target));
  }
  for (const relative of sortDirectoriesByDepth(verified.manifest.directories)) {
    const target = path.join(rulesRoot, ...relative.split('/'));
    if (!isPathInsideDirectory(rulesRoot, target)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery path escapes the rules root');
    }
    const stat = lstatOrNull(target);
    if (stat === null) {
      mkdirSync(target, { recursive: false });
    } else if (isLinkStat(stat) || !stat.isDirectory()) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery directory is unsafe');
    }
  }
  for (const entry of verified.manifest.files) {
    const source = path.join(verified.payloadDir, ...entry.path.split('/'));
    const target = path.join(rulesRoot, ...entry.path.split('/'));
    if (!isPathInsideDirectory(verified.payloadDir, source) || !isPathInsideDirectory(rulesRoot, target)) {
      throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules recovery path escapes its root');
    }
    const bytes = readFileSync(source);
    if (bytes.length !== entry.bytes || sha256HexBytes(bytes) !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules recovery payload digest does not match the manifest');
    }
    writeFileAtomicallyDurable(target, bytes);
    const restoredBytes = readFileSync(target);
    if (restoredBytes.length !== entry.bytes || sha256HexBytes(restoredBytes) !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'rules recovery restoration verification failed');
    }
  }
  const restoredTree = walkOrdinaryRulesTree(rulesRoot);
  if (
    !sameStringSet(restoredTree.directories, verified.manifest.directories)
    || !sameStringSet(restoredTree.files, verified.manifest.files.map((entry) => entry.path))
  ) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'restored rules store inventory does not match the backup');
  }
  for (const entry of verified.manifest.files) {
    const target = path.join(rulesRoot, ...entry.path.split('/'));
    const stat = lstatOrNull(target);
    if (stat === null || isLinkStat(stat) || !stat.isFile()) {
      throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'restored rules file is missing or unsafe');
    }
    const bytes = readFileSync(target);
    if (bytes.length !== entry.bytes || sha256HexBytes(bytes) !== entry.sha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'restored rules file digest does not match the backup');
    }
  }
  const restored = loadRuntimeStoreAt(rulesRoot, {
    enforceLockedPin: false,
    allowLegacyHeadings: true,
  });
  if (restored.catalogSha256 !== transaction.previousCatalogSha256) {
    throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'restored rules catalog digest does not match the transaction');
  }
  // Flush every restored directory (including parents of recreated empty
  // directories and restored files) before clearing the journal marker.
  fsyncRuleTreeDirectoriesBestEffort(rulesRoot, verified.manifest.directories);
  try {
    unlinkSync(paths.journalPath);
    fsyncDirectoryBestEffort(path.dirname(paths.journalPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'restored rules store could not clear the transaction record', undefined, {
        backupId: transaction.backupId,
      });
    }
  }
}

function compareInstalledRulesWithBundled(
  installed: LoadedRulesStore,
  bundled: LoadedRulesStore,
): { reasons: InstalledRulesUpgradeReason[]; customTemplateIds: string[] } {
  const reasons: InstalledRulesUpgradeReason[] = [];
  const installedGroups = new Map(installed.catalog.groups.map((entry) => [entry.id, entry]));
  let groupMismatch = false;
  let lockedMismatch = false;
  for (const entry of bundled.catalog.groups) {
    const found = installedGroups.get(entry.id);
    if (!found || found.sha256 !== entry.sha256) {
      if (entry.id === LOCKED_GROUP_ID) lockedMismatch = true;
      else groupMismatch = true;
    }
  }
  if (groupMismatch) reasons.push('group-digest-mismatch');
  if (lockedMismatch) reasons.push('locked-group-digest-mismatch');

  const bundledTemplateIds = new Set(bundled.catalog.templates.map((entry) => entry.id));
  const installedTemplates = new Map(installed.catalog.templates.map((entry) => [entry.id, entry]));
  let templateMismatch = false;
  let templateMissing = false;
  for (const entry of bundled.catalog.templates) {
    const found = installedTemplates.get(entry.id);
    if (!found) {
      templateMissing = true;
      continue;
    }
    if (
      found.role !== entry.role
      || found.sha256 !== entry.sha256
      || canonicalJsonSerialize(found.groups) !== canonicalJsonSerialize(entry.groups)
    ) {
      templateMismatch = true;
    }
  }
  if (templateMismatch) reasons.push('template-digest-mismatch');
  if (templateMissing) reasons.push('template-missing');

  if (
    installed.catalog.conflicts.version !== bundled.catalog.conflicts.version
    || installed.catalog.conflicts.sha256 !== bundled.catalog.conflicts.sha256
    || installed.conflictsSha256 !== bundled.conflictsSha256
  ) {
    reasons.push('conflicts-mismatch');
  }
  const customTemplateIds = installed.catalog.templates
    .filter((entry) => !bundledTemplateIds.has(entry.id))
    .map((entry) => entry.id);
  return { reasons, customTemplateIds };
}

function committedStoreMatchesTarget(rulesDir: string, targetCatalogSha256: string): boolean {
  try {
    if (directoryState(rulesDir) === 'absent') return false;
    const loaded = loadRuntimeStoreAt(rulesDir);
    return loaded.catalogSha256 === targetCatalogSha256;
  } catch {
    return false;
  }
}

/**
 * Inspect the installed runtime rules store without throwing. Older stores
 * whose bundled-derived digests no longer match the current packaged defaults
 * return `status: 'upgrade-needed'`; an interrupted publication returns
 * `status: 'recovery-needed'` with an opaque `recovery.backupId` reference and
 * leaves all old data untouched.
 */
export function inspectInstalledRules(options: RulesStoreOptions): InstalledRulesStatus {
  const redactPaths: string[] = [];
  if (options !== null && typeof options === 'object' && typeof options.dataDir === 'string') {
    redactPaths.push(options.dataDir);
  }
  let paths: TrustedRulesPaths;
  try {
    paths = resolveTrustedRulesPaths(options.dataDir);
    redactPaths.push(paths.root, paths.rulesDir, paths.backupRoot, paths.lockRoot, paths.journalPath);
  } catch (error) {
    return {
      status: 'invalid',
      needsUpgrade: false,
      installedCatalogSha256: null,
      bundledCatalogSha256: null,
      reasons: [],
      customTemplateIds: [],
      error: installedStatusError(error, redactPaths),
      recovery: null,
    };
  }
  let bundled: LoadedRulesStore;
  try {
    bundled = loadPackagedDefaults({ moduleDir: options.moduleDir });
  } catch (error) {
    return {
      status: 'defaults-unavailable',
      needsUpgrade: false,
      installedCatalogSha256: null,
      bundledCatalogSha256: null,
      reasons: [],
      customTemplateIds: [],
      error: installedStatusError(error, redactPaths),
      recovery: null,
    };
  }
  try {
    const transaction = readRulesUpgradeTransaction(paths.journalPath);
    const committedIncomplete = transaction !== null
      && transaction.state === 'committed'
      && !committedStoreMatchesTarget(paths.rulesDir, transaction.targetCatalogSha256);
    if (transaction !== null && (transaction.state === 'publishing' || committedIncomplete)) {
      let backupVerified = false;
      try {
        verifyRulesBackupForRecovery(
          paths.root,
          paths.backupRoot,
          transaction.backupId,
          transaction.backupManifestSha256,
        );
        backupVerified = true;
      } catch {
        backupVerified = false;
      }
      return {
        status: 'recovery-needed',
        needsUpgrade: true,
        installedCatalogSha256: transaction.previousCatalogSha256,
        bundledCatalogSha256: bundled.catalogSha256,
        reasons: [transaction.state === 'committed' ? 'incomplete-committed-publication' : 'interrupted-publication'],
        customTemplateIds: [],
        error: null,
        recovery: {
          backupId: transaction.backupId,
          manifestSha256: transaction.backupManifestSha256,
          state: transaction.state,
          backupVerified,
        },
      };
    }
    if (directoryState(paths.rulesDir) === 'absent') {
      return {
        status: 'absent',
        needsUpgrade: false,
        installedCatalogSha256: null,
        bundledCatalogSha256: bundled.catalogSha256,
        reasons: [],
        customTemplateIds: [],
        error: null,
        recovery: null,
      };
    }
    assertTrustedDirectoryContained(paths.root, paths.rulesDir, 'rules', true);
    const installed = loadRuntimeStoreAt(paths.rulesDir, {
      enforceLockedPin: false,
      allowLegacyHeadings: true,
    });
    const comparison = compareInstalledRulesWithBundled(installed, bundled);
    if (comparison.reasons.length === 0) {
      return {
        status: 'current',
        needsUpgrade: false,
        installedCatalogSha256: installed.catalogSha256,
        bundledCatalogSha256: bundled.catalogSha256,
        reasons: [],
        customTemplateIds: comparison.customTemplateIds,
        error: null,
        recovery: null,
        store: installed,
      };
    }
    return {
      status: 'upgrade-needed',
      needsUpgrade: true,
      installedCatalogSha256: installed.catalogSha256,
      bundledCatalogSha256: bundled.catalogSha256,
      reasons: comparison.reasons,
      customTemplateIds: comparison.customTemplateIds,
      error: null,
      recovery: null,
    };
  } catch (error) {
    return {
      status: 'invalid',
      needsUpgrade: false,
      installedCatalogSha256: null,
      bundledCatalogSha256: bundled.catalogSha256,
      reasons: [],
      customTemplateIds: [],
      error: installedStatusError(error, redactPaths),
      recovery: null,
    };
  }
}

interface RulesRefreshFile {
  readonly relative: string;
  readonly target: string;
  readonly bytes: Buffer;
  readonly source?: string;
}

function buildRefreshFiles(bundled: LoadedRulesStore, installed: LoadedRulesStore, rulesDir: string): {
  catalog: RulesCatalog;
  files: RulesRefreshFile[];
} {
  const paths = pathsFor(rulesDir);
  const bundledTemplateIds = new Set(bundled.catalog.templates.map((entry) => entry.id));
  const customTemplates = installed.catalog.templates.filter((entry) => !bundledTemplateIds.has(entry.id));
  const catalog = sanitizeCatalog({
    schemaVersion: RULES_CATALOG_SCHEMA_VERSION,
    groups: bundled.catalog.groups.map((entry) => ({ ...entry })),
    templates: [
      ...bundled.catalog.templates.map((entry) => ({ ...entry, groups: [...entry.groups] })),
      ...customTemplates.map((entry) => ({ ...entry, groups: [...entry.groups] })),
    ],
    conflicts: { ...bundled.catalog.conflicts },
  });
  const files: RulesRefreshFile[] = [];
  const add = (relative: string, target: string, bytes: Buffer, source?: string) => {
    files.push(source === undefined ? { relative, target, bytes } : { relative, target, bytes, source });
  };
  add('catalog.json', paths.catalog, canonicalJsonBytes(catalog));
  add('conflicts.json', paths.conflicts, canonicalJsonBytes(bundled.conflicts));
  for (const entry of catalog.groups) {
    add(
      `groups/${entry.id}.md`,
      path.join(paths.groupsDir, `${entry.id}.md`),
      Buffer.from(bundled.groups[entry.id], 'utf8'),
      `group:${entry.id}`,
    );
  }
  for (const entry of bundled.catalog.templates) {
    add(
      `templates/${entry.id}.md`,
      path.join(paths.templatesDir, `${entry.id}.md`),
      Buffer.from(bundled.templates[entry.id], 'utf8'),
      `template:${entry.id}`,
    );
  }
  return { catalog, files };
}

function validateRefreshFiles(files: readonly RulesRefreshFile[]): void {
  const diagnostic: RulesMarkdownDiagnostic = { reason: 'BYTE_LIMIT', line: 1 };
  if (files.length > RULES_MAX_FILES) {
    throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `rules store exceeds ${RULES_MAX_FILES} files`, diagnostic);
  }
  let totalBytes = 0;
  for (const file of files) {
    const withSource: RulesMarkdownDiagnostic = file.source === undefined
      ? diagnostic
      : { reason: 'BYTE_LIMIT', line: 1, source: file.source };
    if (file.bytes.length > RULES_MAX_FILE_BYTES) {
      throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `${file.relative} exceeds the file size limit`, withSource);
    }
    totalBytes += file.bytes.length;
    if (totalBytes > RULES_MAX_TOTAL_BYTES) {
      throw new RulesStoreError('RULES_LIMIT_EXCEEDED', `rules store exceeds ${RULES_MAX_TOTAL_BYTES} total bytes`, diagnostic);
    }
  }
}

function publishRefreshFiles(
  paths: TrustedRulesPaths,
  files: readonly RulesRefreshFile[],
  expectedCatalogSha256: string,
  backup: RulesUpgradeBackup,
  previousCatalogSha256: string,
): LoadedRulesStore {
  const transaction: RulesUpgradeTransactionRecord = {
    schemaVersion: RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION,
    state: 'publishing',
    backupId: backup.backupId,
    backupManifestSha256: backup.manifestSha256,
    previousCatalogSha256,
    targetCatalogSha256: expectedCatalogSha256,
    updatedFiles: files.map((file) => file.relative),
  };
  let journalWritten = false;
  const pending: Array<{ temp: string; target: string; relative: string }> = [];
  const published: Array<{
    target: string;
    relative: string;
    backup: string | null;
    originalSha256: string | null;
  }> = [];
  try {
    writeRulesUpgradeTransaction(paths.journalPath, transaction);
    journalWritten = true;
    for (const file of files) {
      const temp = `${file.target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      pending.push({ temp, target: file.target, relative: file.relative });
      writeNewFileDurable(temp, file.bytes);
    }
    for (const file of pending) {
      const stat = lstatOrNull(file.target);
      let backupPath: string | null = null;
      let originalSha256: string | null = null;
      if (stat !== null) {
        if (isLinkStat(stat) || !stat.isFile()) {
          throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules file ${file.relative} must be an ordinary file`);
        }
        originalSha256 = sha256HexBytes(readFileSync(file.target));
        backupPath = `${file.target}.${process.pid}.${randomBytes(6).toString('hex')}.bak`;
        copyFileSync(file.target, backupPath);
        if (sha256HexBytes(readFileSync(backupPath)) !== originalSha256) {
          try { unlinkSync(backupPath); } catch { /* best-effort backup cleanup */ }
          throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules file backup copy verification failed');
        }
      }
      try {
        renameSync(file.temp, file.target);
      } catch (renameError) {
        if (backupPath !== null) {
          try { unlinkSync(backupPath); } catch { /* best-effort backup cleanup */ }
        }
        throw renameError;
      }
      fsyncDirectoryBestEffort(path.dirname(file.target));
      published.push({
        target: file.target,
        relative: file.relative,
        backup: backupPath,
        originalSha256,
      });
    }
    const loaded = loadRuntimeStoreAt(paths.rulesDir);
    if (loaded.catalogSha256 !== expectedCatalogSha256) {
      throw new RulesStoreError('RULE_DIGEST_MISMATCH', 'upgraded rules catalog digest mismatch');
    }
    writeRulesUpgradeTransaction(paths.journalPath, { ...transaction, state: 'committed' });
    for (const entry of published) {
      if (entry.backup !== null) {
        try { unlinkSync(entry.backup); } catch { /* best-effort backup cleanup */ }
      }
    }
    try {
      unlinkSync(paths.journalPath);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        // The durable committed record is left for cleanup; it never triggers restore.
      }
    }
    return loaded;
  } catch (error) {
    const rollbackFailures: string[] = [];
    const rollbackDirtyDirs = new Set<string>();
    for (const entry of [...published].reverse()) {
      rollbackDirtyDirs.add(path.dirname(entry.target));
      try {
        if (entry.originalSha256 !== null && entry.backup !== null) {
          let restored = false;
          try {
            const backupBytes = readFileSync(entry.backup);
            if (sha256HexBytes(backupBytes) !== entry.originalSha256) {
              rollbackFailures.push(entry.relative);
            } else {
              writeFileAtomicallyDurable(entry.target, backupBytes);
              const restoredBytes = readFileSync(entry.target);
              if (sha256HexBytes(restoredBytes) === entry.originalSha256) {
                restored = true;
              } else {
                rollbackFailures.push(entry.relative);
              }
            }
          } catch {
            rollbackFailures.push(entry.relative);
          }
          if (restored) {
            try {
              unlinkSync(entry.backup);
              rollbackDirtyDirs.add(path.dirname(entry.backup));
            } catch { /* leftover backup copy */ }
          }
        } else {
          let removed = false;
          try {
            unlinkSync(entry.target);
            removed = true;
          } catch (unlinkError) {
            if ((unlinkError as NodeJS.ErrnoException).code === 'ENOENT') removed = true;
          }
          let absent = false;
          try {
            absent = lstatOrNull(entry.target) === null;
          } catch {
            absent = false;
          }
          if (!removed || !absent) rollbackFailures.push(entry.relative);
        }
      } catch {
        rollbackFailures.push(entry.relative);
      }
    }
    for (const file of pending) {
      rollbackDirtyDirs.add(path.dirname(file.temp));
      try { unlinkSync(file.temp); } catch { /* temp already renamed or missing */ }
    }
    // Persist restored files, backup-copy cleanup and new-file removals before
    // clearing the recovery journal.
    for (const directory of rollbackDirtyDirs) fsyncDirectoryBestEffort(directory);
    if (journalWritten && rollbackFailures.length === 0) {
      try {
        unlinkSync(paths.journalPath);
        fsyncDirectoryBestEffort(path.dirname(paths.journalPath));
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          rollbackFailures.push(RULES_UPGRADE_TRANSACTION_FILE);
        }
      }
    }
    if (rollbackFailures.length > 0) {
      throw new RulesStoreError(
        'RULES_ROLLBACK_FAILED',
        `rules upgrade rollback was incomplete; recovery backup ${backup.backupId} is required`,
        undefined,
        {
          rollbackFailed: true,
          backupId: backup.backupId,
          rollbackFailures,
          cause: safeErrorCause(error),
        },
      );
    }
    throw error;
  }
}

/**
 * Safely refresh an installed runtime rules store to the current packaged
 * defaults under the rules-store process lock. The trusted data root, rules
 * directory and backup directory are canonical-path validated before the lock
 * or store is opened. A verified full-store backup (including custom files,
 * empty directories and any top-level `backup-manifest.json`) is written to
 * `<DATA_DIR>/rules-backups/<unique-id>/payload/` before publication. A
 * durable transaction record is flushed before the first publish rename; an
 * interrupted publication is reported by `inspectInstalledRules` and restored
 * cleanly from that backup on the next upgrade. Publish or verification failure
 * rolls back and verifies every restored byte; incomplete rollback is reported
 * with `rollbackFailed` and the opaque `backupId` recovery reference.
 */
export async function upgradeInstalledRules(options: RulesStoreOptions): Promise<UpgradeInstalledRulesResult> {
  const initialPaths = resolveTrustedRulesPaths(options.dataDir);
  const bundled = loadPackagedDefaults({ moduleDir: options.moduleDir });
  if (!initialPaths.rootExists) {
    return {
      status: 'absent',
      changed: false,
      backup: null,
      store: null,
      previousCatalogSha256: null,
      catalogSha256: bundled.catalogSha256,
      updatedFiles: [],
      preservedFiles: [],
      recoveredFromBackupId: null,
    };
  }
  const locked = await withProcessLock(
    { root: initialPaths.lockRoot, name: 'rules-store', kind: 'process' },
    async () => {
      const paths = resolveTrustedRulesPaths(options.dataDir);
      if (paths.lockRoot !== initialPaths.lockRoot) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'trusted data directory changed during lock acquisition');
      }
      let recoveredFromBackupId: string | null = null;
      const transaction = readRulesUpgradeTransaction(paths.journalPath);
      if (transaction !== null) {
        let needsRecovery = transaction.state === 'publishing';
        if (transaction.state === 'committed') {
          if (committedStoreMatchesTarget(paths.rulesDir, transaction.targetCatalogSha256)) {
            try {
              unlinkSync(paths.journalPath);
              fsyncDirectoryBestEffort(path.dirname(paths.journalPath));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          } else {
            needsRecovery = true;
          }
        }
        if (needsRecovery) {
          try {
            const verified = verifyRulesBackupForRecovery(
              paths.root,
              paths.backupRoot,
              transaction.backupId,
              transaction.backupManifestSha256,
            );
            recoverInterruptedRulesTransaction(paths, transaction, verified);
            recoveredFromBackupId = transaction.backupId;
          } catch (error) {
            if (error instanceof RulesStoreError && error.backupId !== undefined) throw error;
            if (error instanceof RulesStoreError) {
              throw new RulesStoreError(error.code, error.message, error.diagnostic, {
                backupId: transaction.backupId,
                cause: safeErrorCause(error),
              });
            }
            throw new RulesStoreError(
              'RULE_STORE_INCOMPLETE',
              `rules store recovery failed; recovery backup ${transaction.backupId} is required`,
              undefined,
              { backupId: transaction.backupId, cause: safeErrorCause(error) },
            );
          }
        }
      }
      const storePaths = resolveTrustedRulesPaths(options.dataDir);
      const rulesDir = storePaths.rulesDir;
      if (directoryState(rulesDir) === 'absent') {
        return {
          status: 'absent' as const,
          changed: false,
          backup: null,
          store: null,
          previousCatalogSha256: null,
          catalogSha256: bundled.catalogSha256,
          updatedFiles: [],
          preservedFiles: [],
          recoveredFromBackupId,
        };
      }
      assertTrustedDirectoryContained(storePaths.root, rulesDir, 'rules', true);
      const installed = loadRuntimeStoreAt(rulesDir, {
        enforceLockedPin: false,
        allowLegacyHeadings: true,
      });
      const comparison = compareInstalledRulesWithBundled(installed, bundled);
      if (comparison.reasons.length === 0) {
        const current = loadRuntimeStoreAt(rulesDir);
        const bundledRelative = new Set<string>([
          'catalog.json',
          'conflicts.json',
          ...bundled.catalog.groups.map((entry) => `groups/${entry.id}.md`),
          ...bundled.catalog.templates.map((entry) => `templates/${entry.id}.md`),
        ]);
        const preservedFiles = walkOrdinaryRulesTree(rulesDir).files
          .filter((relative) => !bundledRelative.has(relative));
        return {
          status: 'current' as const,
          changed: false,
          backup: null,
          store: current,
          previousCatalogSha256: installed.catalogSha256,
          catalogSha256: current.catalogSha256,
          updatedFiles: [],
          preservedFiles,
          recoveredFromBackupId,
        };
      }

      const refresh = buildRefreshFiles(bundled, installed, rulesDir);
      validateRefreshFiles(refresh.files);
      for (const file of refresh.files) {
        const stat = lstatOrNull(file.target);
        if (stat !== null && (isLinkStat(stat) || !stat.isFile())) {
          throw new RulesStoreError('RULE_SCHEMA_INVALID', `rules file ${file.relative} must be an ordinary file`);
        }
      }
      const sourceFiles = walkOrdinaryRulesTree(rulesDir).files;
      const refreshRelative = new Set(refresh.files.map((file) => file.relative));
      const preservedFiles = sourceFiles.filter((relative) => !refreshRelative.has(relative));
      const backup = createVerifiedRulesBackup(storePaths, installed.catalogSha256);
      const expectedCatalogSha256 = sha256CanonicalJson(refresh.catalog);
      const store = publishRefreshFiles(
        storePaths,
        refresh.files,
        expectedCatalogSha256,
        backup,
        installed.catalogSha256,
      );
      return {
        status: 'upgraded' as const,
        changed: true,
        backup,
        store,
        previousCatalogSha256: installed.catalogSha256,
        catalogSha256: store.catalogSha256,
        updatedFiles: refresh.files.map((file) => file.relative),
        preservedFiles,
        recoveredFromBackupId,
      };
    },
  );
  if (!locked.ok) {
    throw new RulesStoreError('RULES_LOCK_FAILED', 'rules store lock could not be acquired');
  }
  return locked.value;
}

export interface RestoreInstalledRulesResult {
  readonly status: 'restored';
  readonly backupId: string;
  readonly manifestSha256: string;
  readonly restoredCatalogSha256: string;
  readonly restoredFiles: readonly string[];
  readonly restoredDirectories: readonly string[];
}

async function restoreVerifiedRulesBackup(
  options: RulesStoreOptions,
  backupId: string,
): Promise<RestoreInstalledRulesResult> {
  if (typeof backupId !== 'string' || !RULES_BACKUP_ID_PATTERN.test(backupId)) {
    throw new RulesStoreError('RULE_SCHEMA_INVALID', 'rules backup id is invalid');
  }
  const initialPaths = resolveTrustedRulesPaths(options.dataDir);
  if (!initialPaths.rootExists) {
    throw new RulesStoreError('RULE_STORE_INCOMPLETE', 'rules backup directory is missing or unsafe');
  }
  const locked = await withProcessLock(
    { root: initialPaths.lockRoot, name: 'rules-store', kind: 'process' },
    async () => {
      const paths = resolveTrustedRulesPaths(options.dataDir);
      if (paths.lockRoot !== initialPaths.lockRoot) {
        throw new RulesStoreError('RULE_SCHEMA_INVALID', 'trusted data directory changed during lock acquisition');
      }
      if (readRulesUpgradeTransaction(paths.journalPath) !== null) {
        throw new RulesStoreError(
          'RULE_STORE_INCOMPLETE',
          'rules upgrade transaction is pending; run apply to recover before restoring a backup',
        );
      }
      // Restoring an explicitly selected backup has no journal digest to
      // compare against; the verified reader still validates the manifest,
      // payload inventory and every payload digest before any write.
      const verified = verifyRulesBackupForRecovery(paths.root, paths.backupRoot, backupId, null);
      const transaction: RulesUpgradeTransactionRecord = {
        schemaVersion: RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION,
        state: 'publishing',
        backupId,
        backupManifestSha256: verified.manifestSha256,
        previousCatalogSha256: verified.manifest.sourceCatalogSha256,
        targetCatalogSha256: verified.manifest.sourceCatalogSha256,
        updatedFiles: ['catalog.json'],
      };
      recoverInterruptedRulesTransaction(paths, transaction, verified, { persistJournal: true });
      return {
        status: 'restored' as const,
        backupId,
        manifestSha256: verified.manifestSha256,
        restoredCatalogSha256: verified.manifest.sourceCatalogSha256,
        restoredFiles: verified.manifest.files.map((entry) => entry.path),
        restoredDirectories: [...verified.manifest.directories],
      };
    },
  );
  if (!locked.ok) {
    throw new RulesStoreError('RULES_LOCK_FAILED', 'rules store lock could not be acquired');
  }
  return locked.value;
}

export interface RulesMigrationCliOptions {
  readonly dataDir: string;
  readonly argv?: readonly string[];
  readonly moduleDir?: string;
}

export interface RulesMigrationCliResult {
  readonly exitCode: number;
  readonly output: string;
}

function rulesMigrationUsageLines(): string[] {
  return [
    'Owner-local offline rules store migration (default report-only).',
    'usage: DATA_DIR=<data-folder> node dist/oabc-rules-store.js [--check|--dry-run]',
    '       DATA_DIR=<data-folder> node dist/oabc-rules-store.js --apply',
    '       DATA_DIR=<data-folder> node dist/oabc-rules-store.js --restore <backupId>',
  ];
}

type ParsedRulesMigrationArgs =
  | { readonly ok: true; readonly mode: 'check' | 'apply' | 'help' }
  | { readonly ok: true; readonly mode: 'restore'; readonly backupId: string }
  | { readonly ok: false };

function parseRulesMigrationArgs(argv: readonly string[]): ParsedRulesMigrationArgs {
  let mode: 'check' | 'apply' | 'restore' | null = null;
  let backupId: string | null = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      help = true;
      continue;
    }
    if (argument === '--check' || argument === '--dry-run') {
      if (mode !== null) return { ok: false };
      mode = 'check';
      continue;
    }
    if (argument === '--apply') {
      if (mode !== null) return { ok: false };
      mode = 'apply';
      continue;
    }
    if (argument === '--restore' || argument.startsWith('--restore=')) {
      if (mode !== null) return { ok: false };
      const value = argument === '--restore' ? argv[index + 1] : argument.slice('--restore='.length);
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) return { ok: false };
      backupId = value;
      mode = 'restore';
      if (argument === '--restore') index += 1;
      continue;
    }
    return { ok: false };
  }
  if (help) return { ok: true, mode: 'help' };
  if (mode === null) return { ok: true, mode: 'check' };
  if (mode === 'restore') {
    return backupId === null ? { ok: false } : { ok: true, mode: 'restore', backupId };
  }
  return { ok: true, mode };
}

function rulesMigrationRedactions(options: RulesMigrationCliOptions): string[] {
  const paths: string[] = [];
  if (typeof options.dataDir === 'string' && options.dataDir.length > 0) paths.push(options.dataDir);
  if (typeof options.moduleDir === 'string' && options.moduleDir.length > 0) paths.push(options.moduleDir);
  return paths;
}

function sanitizedRulesCliError(error: unknown, redactPaths: readonly string[]): InstalledRulesStatusError {
  const sanitized = installedStatusError(error, redactPaths);
  return {
    code: sanitized.code,
    message: sanitizeRulesStatusMessage(sanitized.message, redactPaths),
    ...(sanitized.diagnostic === undefined ? {} : { diagnostic: sanitized.diagnostic }),
  };
}

function rulesMigrationFailurePayload(
  mode: string,
  status: string,
  error: unknown,
  redactPaths: readonly string[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ok: false,
    mode,
    status,
    error: sanitizedRulesCliError(error, redactPaths),
  };
  if (error instanceof RulesStoreError) {
    if (error.backupId !== undefined && RULES_BACKUP_ID_PATTERN.test(error.backupId)) {
      payload.backupId = error.backupId;
    }
    if (error.rollbackFailed !== undefined) payload.rollbackFailed = error.rollbackFailed;
    if (error.rollbackFailures !== undefined) {
      payload.rollbackFailures = error.rollbackFailures.filter((entry) =>
        typeof entry === 'string'
        && entry.length > 0
        && entry.length <= 255
        && !entry.includes('\\')
        && !entry.startsWith('/')
        && entry.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..'));
    }
  }
  return payload;
}

/**
 * Owner-local/offline migration entrypoint for the installed rules store.
 *
 * Default (`--check` / `--dry-run`, or no arguments) is strictly report-only
 * and returns sanitized JSON. `--apply` invokes `upgradeInstalledRules`;
 * `--restore <backupId>` restores an existing verified backup through the
 * recovery path. Output never includes raw filesystem paths or store content.
 */
export async function runRulesMigrationCli(
  options: RulesMigrationCliOptions,
): Promise<RulesMigrationCliResult> {
  const argv = options !== null && typeof options === 'object' && Array.isArray(options.argv)
    ? options.argv
    : [];
  const redactPaths = options !== null && typeof options === 'object'
    ? rulesMigrationRedactions(options)
    : [];
  const invalidArguments = (code: string, message: string): RulesMigrationCliResult => ({
    exitCode: 2,
    output: JSON.stringify({
      ok: false,
      mode: 'invalid-arguments',
      status: 'invalid-arguments',
      error: { code, message },
    }),
  });
  if (options !== null && typeof options === 'object' && options.argv !== undefined && !Array.isArray(options.argv)) {
    return invalidArguments('INVALID_ARGUMENTS', 'rules migration arguments are invalid');
  }
  const parsed = parseRulesMigrationArgs(argv);
  if (!parsed.ok) {
    return invalidArguments(
      'INVALID_ARGUMENTS',
      'rules migration arguments are invalid; use --check, --apply or --restore <backupId>',
    );
  }
  if (parsed.mode === 'help') {
    return {
      exitCode: 0,
      output: JSON.stringify({
        ok: true,
        mode: 'help',
        status: 'help',
        usage: rulesMigrationUsageLines(),
      }),
    };
  }
  if (
    options === null
    || typeof options !== 'object'
    || typeof options.dataDir !== 'string'
    || options.dataDir.length === 0
  ) {
    return invalidArguments('DATA_DIR_REQUIRED', 'DATA_DIR is required');
  }
  const storeOptions: RulesStoreOptions = options.moduleDir === undefined
    ? { dataDir: options.dataDir }
    : { dataDir: options.dataDir, moduleDir: options.moduleDir };

  if (parsed.mode === 'check') {
    try {
      const status = inspectInstalledRules(storeOptions);
      const error = status.error === null
        ? null
        : {
            code: status.error.code,
            message: sanitizeRulesStatusMessage(status.error.message, redactPaths),
            ...(status.error.diagnostic === undefined ? {} : { diagnostic: status.error.diagnostic }),
          };
      const failing = status.status === 'invalid' || status.status === 'defaults-unavailable';
      return {
        exitCode: failing ? 1 : 0,
        output: JSON.stringify({
          ok: !failing,
          mode: 'check',
          status: status.status,
          needsUpgrade: status.needsUpgrade,
          installedCatalogSha256: status.installedCatalogSha256,
          bundledCatalogSha256: status.bundledCatalogSha256,
          reasons: status.reasons,
          customTemplateIds: status.customTemplateIds,
          error,
          recovery: status.recovery,
        }),
      };
    } catch (error) {
      return {
        exitCode: 1,
        output: JSON.stringify(rulesMigrationFailurePayload('check', 'invalid', error, redactPaths)),
      };
    }
  }

  if (parsed.mode === 'apply') {
    try {
      const result = await upgradeInstalledRules(storeOptions);
      return {
        exitCode: 0,
        output: JSON.stringify({
          ok: true,
          mode: 'apply',
          status: result.status,
          changed: result.changed,
          previousCatalogSha256: result.previousCatalogSha256,
          catalogSha256: result.catalogSha256,
          updatedFiles: result.updatedFiles,
          preservedFiles: result.preservedFiles,
          recoveredFromBackupId: result.recoveredFromBackupId,
          backup: result.backup === null
            ? null
            : {
                backupId: result.backup.backupId,
                manifestSha256: result.backup.manifestSha256,
                fileCount: result.backup.files.length,
                directoryCount: result.backup.directories.length,
              },
        }),
      };
    } catch (error) {
      return {
        exitCode: 1,
        output: JSON.stringify(rulesMigrationFailurePayload('apply', 'failed', error, redactPaths)),
      };
    }
  }

  if (parsed.mode !== 'restore') {
    return {
      exitCode: 1,
      output: JSON.stringify(rulesMigrationFailurePayload('check', 'invalid', new RulesStoreError('RULE_SCHEMA_INVALID', 'rules migration mode is invalid'), redactPaths)),
    };
  }
  try {
    const result = await restoreVerifiedRulesBackup(storeOptions, parsed.backupId);
    return {
      exitCode: 0,
      output: JSON.stringify({
        ok: true,
        mode: 'restore',
        status: result.status,
        backupId: result.backupId,
        manifestSha256: result.manifestSha256,
        restoredCatalogSha256: result.restoredCatalogSha256,
        restoredFiles: result.restoredFiles,
        restoredDirectories: result.restoredDirectories,
      }),
    };
  } catch (error) {
    return {
      exitCode: 1,
      output: JSON.stringify(rulesMigrationFailurePayload('restore', 'failed', error, redactPaths)),
    };
  }
}

if (require.main === module) {
  const primary = process.env.DATA_DIR;
  const secondary = process.env.ORCA_CONSOLE_DATA_DIR;
  const dataDir = typeof primary === 'string' && primary.length > 0
    ? primary
    : typeof secondary === 'string' && secondary.length > 0
      ? secondary
      : '';
  runRulesMigrationCli({ dataDir, argv: process.argv.slice(2) })
    .then((result) => {
      process.stdout.write(`${result.output}\n`);
      process.exitCode = result.exitCode;
    })
    .catch(() => {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        mode: 'check',
        status: 'invalid',
        error: { code: 'RULES_CLI_FAILED', message: 'rules migration failed' },
      })}\n`);
      process.exitCode = 1;
    });
}

// Re-export for callers that validate a listener/UI bundle alongside the store.
export { CONFLICTS_SCHEMA_VERSION };

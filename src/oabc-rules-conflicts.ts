/**
 * OABC rule conflict patterns and matcher (DESIGN §12.1).
 *
 * The conflict bundle is a closed, digest-pinned data file shipped beside the
 * rules catalog. Matching is deliberately literal: canonical Markdown lines
 * are compared by exact line / exact substring with no regex or case folding.
 */

export const CONFLICTS_SCHEMA_VERSION = 1;
export const CONFLICTS_MAX_PATTERNS = 32;
export const CONFLICTS_MAX_TEXT_BYTES = 512;

export type ConflictScope = 'department' | 'all';
export type ConflictMatchMode = 'line' | 'contains';
export type ConflictRole = 'department' | 'main-coordinator';
export type ConflictSource = 'current' | 'proposed';

export interface ConflictMessage {
  en: string;
  th: string;
}

export interface ConflictPattern {
  id: string;
  scope: ConflictScope;
  match: ConflictMatchMode;
  text: string;
  message: ConflictMessage;
}

export interface ConflictsBundle {
  schemaVersion: 1;
  version: number;
  patterns: ConflictPattern[];
}

export interface ConflictCandidate {
  source: ConflictSource;
  label: string;
  role: ConflictRole;
  text: string | Uint8Array;
}

export interface ConflictMatch {
  patternId: string;
  source: ConflictSource;
  label: string;
  line: number;
  message: ConflictMessage;
  snippet: string;
}

export class RulesConflictError extends Error {
  readonly code: 'RULE_SCHEMA_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'RulesConflictError';
    this.code = 'RULE_SCHEMA_INVALID';
  }
}

function invalid(message: string): never {
  throw new RulesConflictError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertClosedObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`${label} must be an object`);
  if (Object.getOwnPropertySymbols(value).length !== 0) invalid(`${label} has an unknown field`);
  const actual = Object.getOwnPropertyNames(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    invalid(`${label} has missing or unknown fields`);
  }
  return value;
}

function assertWellFormedString(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalid(`${label} is not well-formed Unicode`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      invalid(`${label} is not well-formed Unicode`);
    }
  }
}

function assertNoControlsOrBom(value: string, label: string, allowNewline: boolean): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0xfeff) invalid(`${label} contains a byte-order mark`);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      if (allowNewline) continue;
      if (code === 0x0a || code === 0x0d) invalid(`${label} must be a single line`);
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      invalid(`${label} contains a control character`);
    }
  }
}

function assertSingleLine(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(`${label} must be a non-empty string`);
  assertWellFormedString(value, label);
  assertNoControlsOrBom(value, label, false);
  if (value.normalize('NFC') !== value) invalid(`${label} must be NFC`);
  if (Buffer.byteLength(value, 'utf8') > CONFLICTS_MAX_TEXT_BYTES) {
    invalid(`${label} exceeds ${CONFLICTS_MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  return value;
}

function assertSingleLineMessage(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(`${label} must be a non-empty string`);
  assertWellFormedString(value, label);
  if (value.includes('\n') || value.includes('\r')) invalid(`${label} must be a single line`);
  assertNoControlsOrBom(value, label, false);
  if (value.normalize('NFC') !== value) invalid(`${label} must be NFC`);
  if (Buffer.byteLength(value, 'utf8') > CONFLICTS_MAX_TEXT_BYTES) {
    invalid(`${label} exceeds ${CONFLICTS_MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  return value;
}

const PATTERN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Closed-schema validation for `conflicts.json`. Unknown fields, duplicate IDs,
 * out-of-range values and non-single-line/long texts are rejected.
 */
export function validateConflictsBundle(value: unknown): ConflictsBundle {
  const bundle = assertClosedObject(
    value,
    ['schemaVersion', 'version', 'patterns'],
    'conflicts bundle',
  );
  if (bundle.schemaVersion !== CONFLICTS_SCHEMA_VERSION) {
    invalid('unsupported conflicts schemaVersion');
  }
  if (!Number.isSafeInteger(bundle.version) || (bundle.version as number) < 1) {
    invalid('conflicts version must be a positive integer');
  }
  if (!Array.isArray(bundle.patterns)) invalid('conflicts patterns must be an array');
  if (bundle.patterns.length > CONFLICTS_MAX_PATTERNS) {
    invalid(`conflicts patterns exceed ${CONFLICTS_MAX_PATTERNS}`);
  }
  const seen = new Set<string>();
  const patterns: ConflictPattern[] = bundle.patterns.map((rawPattern, index) => {
    const pattern = assertClosedObject(
      rawPattern,
      ['id', 'scope', 'match', 'text', 'message'],
      `conflicts pattern ${index}`,
    );
    if (typeof pattern.id !== 'string' || !PATTERN_ID_PATTERN.test(pattern.id)) {
      invalid(`conflicts pattern ${index} id must be an ASCII identifier`);
    }
    if (seen.has(pattern.id)) invalid(`duplicate conflicts pattern id ${pattern.id}`);
    seen.add(pattern.id);
    if (pattern.scope !== 'department' && pattern.scope !== 'all') {
      invalid(`conflicts pattern ${pattern.id} has an unsupported scope`);
    }
    if (pattern.match !== 'line' && pattern.match !== 'contains') {
      invalid(`conflicts pattern ${pattern.id} has an unsupported match mode`);
    }
    const text = assertSingleLine(pattern.text, `conflicts pattern ${pattern.id} text`);
    const message = assertClosedObject(
      pattern.message,
      ['en', 'th'],
      `conflicts pattern ${pattern.id} message`,
    );
    const en = assertSingleLineMessage(message.en, `conflicts pattern ${pattern.id} message.en`);
    const th = assertSingleLineMessage(message.th, `conflicts pattern ${pattern.id} message.th`);
    return {
      id: pattern.id,
      scope: pattern.scope,
      match: pattern.match,
      text,
      message: { en, th },
    };
  });
  return {
    schemaVersion: CONFLICTS_SCHEMA_VERSION,
    version: bundle.version as number,
    patterns,
  };
}

export function isSha256Hex(value: unknown): boolean {
  return typeof value === 'string' && HEX_SHA256_PATTERN.test(value);
}

function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    // `ignoreBOM: true` keeps a leading U+FEFF visible so it is handled here.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    invalid('text is not valid UTF-8');
  }
}

/**
 * §12.2 canonical Markdown for conflict matching: strict UTF-8, one leading
 * BOM stripped, CRLF/CR -> LF, NFC, trailing space/TAB trimmed per line and a
 * single trailing LF. Control characters other than TAB/CR/LF are rejected.
 */
export function canonicalizeConflictText(input: string | Uint8Array): string {
  let text: string;
  if (typeof input === 'string') {
    assertWellFormedString(input, 'conflict text');
    text = input;
    if (text.startsWith('\uFEFF')) text = text.slice(1);
  } else if (input instanceof Uint8Array) {
    let bytes = input;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bytes = bytes.subarray(3);
    }
    text = decodeStrictUtf8(bytes);
  } else {
    invalid('conflict text must be a string or bytes');
  }
  if (text.includes('\uFEFF')) invalid('conflict text contains a byte-order mark');
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      invalid('conflict text contains a control character');
    }
  }
  text = text.replace(/\r\n?/g, '\n').normalize('NFC');
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n');
  return `${text.replace(/\n+$/, '')}\n`;
}

/**
 * Literal line/substring matcher. `department`-scoped patterns only apply to
 * department-role texts; `all` patterns apply to every role. Results are in
 * line order and then pattern order, with 1-based line numbers.
 */
export function matchConflicts(
  bundle: ConflictsBundle,
  candidates: ConflictCandidate | ConflictCandidate[],
): ConflictMatch[] {
  const validated = validateConflictsBundle(bundle);
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const matches: ConflictMatch[] = [];
  for (const candidate of list) {
    if (!isPlainObject(candidate)) invalid('conflict candidate must be an object');
    const candidateRecord = candidate as unknown as Record<string, unknown>;
    const source = candidateRecord.source;
    const label = candidateRecord.label;
    const role = candidateRecord.role;
    if (source !== 'current' && source !== 'proposed') invalid('conflict source is invalid');
    if (role !== 'department' && role !== 'main-coordinator') invalid('conflict role is invalid');
    if (typeof label !== 'string' || label.length === 0) invalid('conflict label must be non-empty');
    const canonical = canonicalizeConflictText(candidateRecord.text as string | Uint8Array);
    const lines = canonical.slice(0, -1).split('\n');
    const activePatterns = validated.patterns.filter(
      (pattern) => pattern.scope === 'all' || role === 'department',
    );
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const pattern of activePatterns) {
        const hit = pattern.match === 'line' ? line === pattern.text : line.includes(pattern.text);
        if (!hit) continue;
        matches.push({
          patternId: pattern.id,
          source,
          label,
          line: index + 1,
          message: { en: pattern.message.en, th: pattern.message.th },
          snippet: line,
        });
      }
    }
  }
  return matches;
}

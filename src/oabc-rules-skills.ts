/**
 * OABC skill projection and collision evaluator (DESIGN §12.4, §12.8 row 2A).
 *
 * Read-only in chunk 2A: verifies up to one packaged skill manifest (strict
 * schema, safe relative paths, raw SHA-256 hashes and SKILL.md YAML), validates
 * the `skill-deploy-ledger.json` schema 1 shape, inspects the local target
 * under the pinned bot home and returns create / replace / unchanged or refuses
 * with `SKILL_COLLISION`. It never writes a bot home, ledger or staging file.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inspectLocalPathSpelling } from './oabc-path-guard';
import { sha256CanonicalJson } from './oabc-rules-store';

export const SKILL_MANIFEST_SCHEMA_VERSION = 1 as const;
export const SKILL_DEPLOY_LEDGER_SCHEMA_VERSION = 1 as const;
export const SKILL_COLLISION = 'SKILL_COLLISION' as const;

// DESIGN §3 limits reused for packaged skills / plans.
export const SKILL_MAX_FILE_BYTES = 1024 * 1024;
export const SKILL_MAX_FILES = 256;
export const SKILL_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATH_SEGMENT_MAX = 255;
const PATH_MAX = 4096;

export type SkillProjectionErrorCode = 'RULE_SCHEMA_INVALID';

export class SkillProjectionError extends Error {
  readonly code: SkillProjectionErrorCode;

  constructor(message: string) {
    super(message);
    this.name = 'SkillProjectionError';
    this.code = 'RULE_SCHEMA_INVALID';
  }
}

function invalid(message: string): never {
  throw new SkillProjectionError(message);
}

class SkillPathTypeConflictError extends SkillProjectionError {
  constructor(message: string) {
    super(message);
    this.name = 'SkillPathTypeConflictError';
  }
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

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

function isWellFormedString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function assertSingleLineString(value: unknown, label: string, maxLength = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    invalid(`${label} must be a non-empty single-line string`);
  }
  if (!isWellFormedString(value)) invalid(`${label} is not well-formed Unicode`);
  if (value !== value.normalize('NFC')) invalid(`${label} must be NFC`);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      invalid(`${label} must be a single line without control characters`);
    }
  }
  return value;
}

function normalizePathKey(relativePath: string): string {
  return relativePath.normalize('NFC').toLowerCase();
}

function registerPathAndDetectTypeConflict(
  seenFiles: Set<string>,
  seenDirs: Set<string>,
  seenDirSpellings: Map<string, string>,
  pathKey: string,
  relativePath: string,
): 'file-where-directory' | 'directory-where-file' | 'case-colliding-directory' | null {
  if (seenDirs.has(pathKey)) return 'file-where-directory';
  const segments = pathKey.split('/');
  const rawSegments = relativePath.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const ancestor = segments.slice(0, index).join('/');
    if (seenFiles.has(ancestor)) return 'directory-where-file';
  }
  for (let index = 1; index < rawSegments.length; index += 1) {
    const dirKey = segments.slice(0, index).join('/');
    const dirSpelling = rawSegments.slice(0, index).join('/');
    const existing = seenDirSpellings.get(dirKey);
    if (existing !== undefined && existing !== dirSpelling) return 'case-colliding-directory';
  }
  seenFiles.add(pathKey);
  for (let index = 1; index < segments.length; index += 1) {
    const dirKey = segments.slice(0, index).join('/');
    const dirSpelling = rawSegments.slice(0, index).join('/');
    seenDirs.add(dirKey);
    if (!seenDirSpellings.has(dirKey)) seenDirSpellings.set(dirKey, dirSpelling);
  }
  return null;
}

function validateRelativeSkillPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > PATH_MAX) {
    invalid(`${label} must be a non-empty relative path`);
  }
  if (!isWellFormedString(value)) invalid(`${label} is not well-formed Unicode`);
  if (value !== value.normalize('NFC')) invalid(`${label} must be NFC`);
  if (value.includes('\\')) invalid(`${label} must use forward slashes`);
  if (value.startsWith('/')) invalid(`${label} must be relative`);
  if (value.includes(':')) invalid(`${label} must not contain a drive or stream separator`);
  if (/[\u0000-\u001f\u007f<>"|?*`]/.test(value)) invalid(`${label} contains a forbidden character`);
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      invalid(`${label} contains an unsafe path segment`);
    }
    if (segment.length > PATH_SEGMENT_MAX) invalid(`${label} has an overlong segment`);
    if (/[. ]$/.test(segment)) invalid(`${label} has a trailing dot or space segment`);
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) {
      invalid(`${label} contains a reserved device-name segment`);
    }
    if (/~\d/.test(segment)) invalid(`${label} contains an 8.3 short-name segment`);
  }
  return value;
}

function validateSkillName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SKILL_NAME_PATTERN.test(value) || value === '.' || value === '..') {
    invalid(`${label} must be an ASCII skill slug`);
  }
  if (value.endsWith('.')) invalid(`${label} must not end with a dot`);
  return value;
}

function contentToBytes(content: unknown, label: string): Buffer {
  if (typeof content === 'string') {
    if (Buffer.byteLength(content, 'utf8') > SKILL_MAX_FILE_BYTES) {
      invalid(`${label} exceeds the file size limit`);
    }
    return Buffer.from(content, 'utf8');
  }
  if (content instanceof Uint8Array) {
    if (content.length > SKILL_MAX_FILE_BYTES) invalid(`${label} exceeds the file size limit`);
    return Buffer.from(content);
  }
  invalid(`${label} content must be a string or UTF-8 bytes`);
}

function decodeStrictUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    invalid('SKILL.md is not valid UTF-8');
  }
}

function unquoteYamlScalar(raw: string, label: string): string {
  let value = raw.trim();
  if (value.length === 0) invalid(`${label} must not be empty`);
  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value[0];
    if (value.length < 2 || !value.endsWith(quote)) invalid(`${label} has an unterminated quoted value`);
    value = value.slice(1, -1);
    if (quote === '"') {
      value = value.replace(/\\(["\\])/g, '$1');
    }
  }
  if (/^[|>&*!%@`]/.test(value)) invalid(`${label} uses an unsupported YAML construct`);
  if (!isWellFormedString(value)) invalid(`${label} is not well-formed Unicode`);
  if (value.normalize('NFC') !== value) invalid(`${label} must be NFC`);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      invalid(`${label} contains a control character`);
    }
  }
  if (value.length === 0) invalid(`${label} must not be empty`);
  return value;
}

interface ParsedSkillYaml {
  name: string;
  description: string;
}

/**
 * Closed SKILL.md frontmatter parser: UTF-8, LF/CRLF tolerated for parsing,
 * one `---` delimited header, only `name` and `description`, no duplicate keys,
 * unknown fields, hooks, includes or block scalar constructs.
 */
export function parseSkillYaml(bytes: Uint8Array | string): ParsedSkillYaml {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  if (buffer.length > SKILL_MAX_FILE_BYTES) invalid('SKILL.md exceeds the file size limit');
  if (buffer.includes(0x00)) invalid('SKILL.md contains a NUL byte');
  let text = decodeStrictUtf8(buffer);
  if (text.startsWith('\uFEFF')) invalid('SKILL.md must not contain a byte-order mark');
  if (text.includes('\uFEFF')) invalid('SKILL.md must not contain a byte-order mark');
  text = text.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines[0] !== '---') invalid('SKILL.md must start with YAML frontmatter');
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      end = index;
      break;
    }
  }
  if (end === -1) invalid('SKILL.md YAML frontmatter is not closed');
  const values = new Map<string, string>();
  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === '') continue;
    if (/^[ \t]/.test(line)) invalid('SKILL.md YAML frontmatter must not use indentation or block values');
    if (line.trimStart().startsWith('#')) invalid('SKILL.md YAML frontmatter comments are not allowed');
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!match) invalid('SKILL.md YAML frontmatter is malformed');
    const key = match[1];
    if (key !== 'name' && key !== 'description') {
      invalid(`SKILL.md YAML frontmatter has an unknown field ${key}`);
    }
    if (values.has(key)) invalid(`SKILL.md YAML frontmatter has a duplicate field ${key}`);
    const value = unquoteYamlScalar(match[2] ?? '', `SKILL.md YAML ${key}`);
    values.set(key, value);
  }
  const name = values.get('name');
  const description = values.get('description');
  if (name === undefined || description === undefined) {
    invalid('SKILL.md YAML frontmatter requires name and description');
  }
  return { name, description };
}

// ---------------------------------------------------------------------------
// Packaged skill manifest
// ---------------------------------------------------------------------------

export interface PackagedSkillFileInput {
  path: string;
  content: string | Uint8Array;
  rawSha256: string;
}

export interface PackagedSkillInput {
  name: string;
  version: string;
  provenance: string;
  files: readonly PackagedSkillFileInput[];
}

export interface PackagedSkillManifestInput {
  schemaVersion: 1;
  skills: readonly PackagedSkillInput[];
}

export interface VerifiedSkillPackageFile {
  readonly path: string;
  readonly rawSha256: string;
  readonly bytes: number;
}

export interface VerifiedSkillPackage {
  readonly name: string;
  readonly version: string;
  readonly provenance: string;
  readonly files: readonly VerifiedSkillPackageFile[];
  readonly digest: string;
}

export interface VerifiedSkillManifest {
  readonly schemaVersion: 1;
  readonly skills: readonly VerifiedSkillPackage[];
}

function hashSkillFileList(files: readonly VerifiedSkillPackageFile[]): string {
  return sha256CanonicalJson(
    files.map((file) => ({ path: file.path, rawSha256: file.rawSha256 })),
  );
}

/**
 * Verify a packaged skill manifest closed schema, safe relative paths (no
 * traversal, link/alias or case/NFC duplicates), file limits, raw hashes and
 * SKILL.md YAML. At most one skill is accepted for the pilot.
 */
export function verifyPackagedSkillManifest(raw: unknown): VerifiedSkillManifest {
  const manifest = assertClosedObject(raw, ['schemaVersion', 'skills'], 'skill manifest');
  if (manifest.schemaVersion !== SKILL_MANIFEST_SCHEMA_VERSION) {
    invalid('unsupported skill manifest schemaVersion');
  }
  if (!Array.isArray(manifest.skills)) invalid('skill manifest skills must be an array');
  if (manifest.skills.length > 1) invalid('at most one packaged skill may be evaluated');
  let totalBytes = 0;
  let totalFiles = 0;
  const skills: VerifiedSkillPackage[] = [];
  for (let skillIndex = 0; skillIndex < manifest.skills.length; skillIndex += 1) {
    const rawSkill = assertClosedObject(
      manifest.skills[skillIndex],
      ['name', 'version', 'provenance', 'files'],
      `packaged skill ${skillIndex}`,
    );
    const name = validateSkillName(rawSkill.name, `packaged skill ${skillIndex} name`);
    const version = assertSingleLineString(rawSkill.version, `packaged skill ${name} version`, 128);
    const provenance = assertSingleLineString(rawSkill.provenance, `packaged skill ${name} provenance`, 512);
    if (!Array.isArray(rawSkill.files) || rawSkill.files.length === 0) {
      invalid(`packaged skill ${name} files must be a non-empty array`);
    }
    const seenPaths = new Set<string>();
    const seenFiles = new Set<string>();
    const seenDirs = new Set<string>();
    const seenDirSpellings = new Map<string, string>();
    const files: VerifiedSkillPackageFile[] = [];
    let skillMdBytes: Buffer | null = null;
    for (let fileIndex = 0; fileIndex < rawSkill.files.length; fileIndex += 1) {
      const rawFile = assertClosedObject(
        rawSkill.files[fileIndex],
        ['path', 'content', 'rawSha256'],
        `packaged skill ${name} file ${fileIndex}`,
      );
      const relativePath = validateRelativeSkillPath(rawFile.path, `packaged skill ${name} file ${fileIndex} path`);
      const pathKey = normalizePathKey(relativePath);
      if (seenPaths.has(pathKey)) {
        invalid(`packaged skill ${name} has a duplicate or alias-colliding path ${relativePath}`);
      }
      const typeConflict = registerPathAndDetectTypeConflict(
        seenFiles,
        seenDirs,
        seenDirSpellings,
        pathKey,
        relativePath,
      );
      if (typeConflict === 'case-colliding-directory') {
        invalid(`packaged skill ${name} has case-colliding parent directories at ${relativePath}`);
      }
      if (typeConflict !== null) {
        throw new SkillPathTypeConflictError(
          `packaged skill ${name} has a file/directory type conflict at ${relativePath}`,
        );
      }
      seenPaths.add(pathKey);
      if (!isSha256(rawFile.rawSha256)) {
        invalid(`packaged skill ${name} file ${relativePath} has an invalid rawSha256`);
      }
      const bytes = contentToBytes(rawFile.content, `packaged skill ${name} file ${relativePath}`);
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      if (actualSha !== rawFile.rawSha256) {
        invalid(`packaged skill ${name} file ${relativePath} rawSha256 does not match its content`);
      }
      totalFiles += 1;
      totalBytes += bytes.length;
      if (totalFiles > SKILL_MAX_FILES) invalid(`skill manifest exceeds ${SKILL_MAX_FILES} files`);
      if (totalBytes > SKILL_MAX_TOTAL_BYTES) invalid(`skill manifest exceeds ${SKILL_MAX_TOTAL_BYTES} total bytes`);
      if (relativePath === 'SKILL.md') skillMdBytes = bytes;
      files.push({ path: relativePath, rawSha256: actualSha, bytes: bytes.length });
    }
    if (skillMdBytes === null) invalid(`packaged skill ${name} must contain SKILL.md`);
    const yaml = parseSkillYaml(skillMdBytes);
    if (yaml.name !== name) invalid(`packaged skill ${name} SKILL.md YAML name does not match its folder`);
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    skills.push({
      name,
      version,
      provenance,
      files,
      digest: hashSkillFileList(files),
    });
  }
  return { schemaVersion: SKILL_MANIFEST_SCHEMA_VERSION, skills };
}

/** Canonical manifest digest used in the combined source revision. */
export function skillManifestDigest(manifest: VerifiedSkillManifest): string {
  const entries: Array<{ path: string; version: string; rawSha256: string }> = [];
  for (const skill of manifest.skills) {
    for (const file of skill.files) {
      entries.push({ path: `skills/${skill.name}/${file.path}`, version: skill.version, rawSha256: file.rawSha256 });
    }
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return sha256CanonicalJson(entries);
}

/** Entries for the renderer's sourceRevision skill list (relative paths). */
export function skillManifestEntries(manifest: VerifiedSkillManifest): Array<{ path: string; version: string; rawSha256: string }> {
  const entries: Array<{ path: string; version: string; rawSha256: string }> = [];
  for (const skill of manifest.skills) {
    for (const file of skill.files) {
      entries.push({ path: `skills/${skill.name}/${file.path}`, version: skill.version, rawSha256: file.rawSha256 });
    }
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

// ---------------------------------------------------------------------------
// Deploy ledger schema 1
// ---------------------------------------------------------------------------

export interface SkillLedgerFile {
  path: string;
  rawSha256: string;
}

export interface SkillLedgerSkill {
  name: string;
  owner: string;
  version: string;
  files: SkillLedgerFile[];
}

export interface SkillDeployLedgerEntry {
  sourceRevision: string;
  soulRawSha256: string;
  skills: SkillLedgerSkill[];
  lastTransactionId: string;
}

export interface SkillDeployLedger {
  schemaVersion: 1;
  entries: Record<string, SkillDeployLedgerEntry>;
}

export function skillLedgerTargetKey(localMachineId: string, orcaBotId: string): string {
  if (typeof localMachineId !== 'string' || localMachineId.length === 0
    || typeof orcaBotId !== 'string' || orcaBotId.length === 0) {
    invalid('ledger target identity is invalid');
  }
  return `${localMachineId}/${orcaBotId}`;
}

export function validateSkillDeployLedger(raw: unknown): SkillDeployLedger {
  const ledger = assertClosedObject(raw, ['schemaVersion', 'entries'], 'skill deploy ledger');
  if (ledger.schemaVersion !== SKILL_DEPLOY_LEDGER_SCHEMA_VERSION) {
    invalid('unsupported skill deploy ledger schemaVersion');
  }
  if (!isPlainObject(ledger.entries)) invalid('skill deploy ledger entries must be an object');
  const entries: Record<string, SkillDeployLedgerEntry> = {};
  for (const [key, rawEntry] of Object.entries(ledger.entries)) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 512 || /[\u0000-\u001f\u007f]/.test(key)) {
      invalid('skill deploy ledger has an invalid target key');
    }
    const entry = assertClosedObject(
      rawEntry,
      ['sourceRevision', 'soulRawSha256', 'skills', 'lastTransactionId'],
      `skill deploy ledger entry ${key}`,
    );
    if (!isSha256(entry.sourceRevision)) invalid(`skill deploy ledger entry ${key} sourceRevision is invalid`);
    if (!isSha256(entry.soulRawSha256)) invalid(`skill deploy ledger entry ${key} soulRawSha256 is invalid`);
    const lastTransactionId = assertSingleLineString(
      entry.lastTransactionId,
      `skill deploy ledger entry ${key} lastTransactionId`,
      256,
    );
    if (!Array.isArray(entry.skills)) invalid(`skill deploy ledger entry ${key} skills must be an array`);
    const seenSkillNames = new Set<string>();
    const skills: SkillLedgerSkill[] = [];
    for (let index = 0; index < entry.skills.length; index += 1) {
      const rawSkill = assertClosedObject(
        entry.skills[index],
        ['name', 'owner', 'version', 'files'],
        `skill deploy ledger entry ${key} skill ${index}`,
      );
      const name = validateSkillName(rawSkill.name, `skill deploy ledger entry ${key} skill ${index} name`);
      const nameKey = name.normalize('NFC').toLowerCase();
      if (seenSkillNames.has(nameKey)) invalid(`skill deploy ledger entry ${key} has a duplicate skill ${name}`);
      seenSkillNames.add(nameKey);
      const owner = assertSingleLineString(rawSkill.owner, `skill deploy ledger entry ${key} skill ${name} owner`, 128);
      const version = assertSingleLineString(rawSkill.version, `skill deploy ledger entry ${key} skill ${name} version`, 128);
      if (!Array.isArray(rawSkill.files) || rawSkill.files.length === 0) {
        invalid(`skill deploy ledger entry ${key} skill ${name} files must be a non-empty array`);
      }
      const seenPaths = new Set<string>();
      const seenFiles = new Set<string>();
      const seenDirs = new Set<string>();
      const seenDirSpellings = new Map<string, string>();
      const files: SkillLedgerFile[] = [];
      for (let fileIndex = 0; fileIndex < rawSkill.files.length; fileIndex += 1) {
        const rawFile = assertClosedObject(
          rawSkill.files[fileIndex],
          ['path', 'rawSha256'],
          `skill deploy ledger entry ${key} skill ${name} file ${fileIndex}`,
        );
        const filePath = validateRelativeSkillPath(
          rawFile.path,
          `skill deploy ledger entry ${key} skill ${name} file ${fileIndex} path`,
        );
        const pathKey = normalizePathKey(filePath);
        if (seenPaths.has(pathKey)) {
          invalid(`skill deploy ledger entry ${key} skill ${name} has a duplicate or alias path ${filePath}`);
        }
        const typeConflict = registerPathAndDetectTypeConflict(
          seenFiles,
          seenDirs,
          seenDirSpellings,
          pathKey,
          filePath,
        );
        if (typeConflict === 'case-colliding-directory') {
          invalid(`skill deploy ledger entry ${key} skill ${name} has case-colliding parent directories at ${filePath}`);
        }
        if (typeConflict !== null) {
          throw new SkillPathTypeConflictError(
            `skill deploy ledger entry ${key} skill ${name} has a file/directory type conflict at ${filePath}`,
          );
        }
        seenPaths.add(pathKey);
        if (!isSha256(rawFile.rawSha256)) {
          invalid(`skill deploy ledger entry ${key} skill ${name} file ${filePath} rawSha256 is invalid`);
        }
        files.push({ path: filePath, rawSha256: rawFile.rawSha256 });
      }
      files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      skills.push({ name, owner, version, files });
    }
    skills.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    entries[key] = {
      sourceRevision: entry.sourceRevision,
      soulRawSha256: entry.soulRawSha256,
      skills,
      lastTransactionId,
    };
  }
  return { schemaVersion: SKILL_DEPLOY_LEDGER_SCHEMA_VERSION, entries };
}

// ---------------------------------------------------------------------------
// Read-only local target evaluation
// ---------------------------------------------------------------------------

export type SkillCollisionReason =
  | 'link-or-reparse'
  | 'hardlink'
  | 'orca-linked'
  | 'alias-collision'
  | 'path-uncheckable'
  | 'custom-skill'
  | 'reserved-by-other'
  | 'missing-local-folder'
  | 'missing-local-file'
  | 'extra-local-entry'
  | 'inventory-changed'
  | 'hash-mismatch'
  | 'package-paths-changed'
  | 'file-too-large'
  | 'path-type-conflict';

export type SkillProjectionStatus = 'create' | 'replace' | 'unchanged';

export interface SkillFileAction {
  /** Relative path under the bot home, e.g. skills/<name>/SKILL.md. */
  readonly path: string;
  /** Relative path under the skill folder. */
  readonly relativePath: string;
  readonly status: SkillProjectionStatus;
  readonly action: SkillProjectionStatus;
  readonly rawSha256: string;
  readonly oldRawSha256?: string;
}

export interface SkillLedgerUpdatePlan {
  readonly needed: boolean;
  readonly skill: SkillLedgerSkill | null;
}

export interface SkillProjectionSuccess {
  readonly ok: true;
  readonly status: SkillProjectionStatus;
  readonly decision: SkillProjectionStatus;
  readonly code: 'SKILL_CREATE' | 'SKILL_REPLACE' | 'SKILL_UNCHANGED' | 'SKILL_NONE';
  readonly skillName: string | null;
  readonly version: string | null;
  readonly files: readonly SkillFileAction[];
  readonly changedFiles: readonly string[];
  readonly ledgerUpdate: SkillLedgerUpdatePlan;
  readonly manifestSha256: string;
}

export interface SkillProjectionCollision {
  readonly ok: false;
  readonly status: 'collision';
  readonly decision: 'collision';
  readonly code: typeof SKILL_COLLISION;
  readonly reason: SkillCollisionReason;
  readonly message: string;
  readonly path?: string;
}

export type SkillProjectionResult = SkillProjectionSuccess | SkillProjectionCollision;

export interface SkillEntryInspection {
  reparsePoint?: boolean;
  orcaLinked?: boolean;
  hardlink?: boolean;
  verified?: boolean;
}

export type SkillInspectEntry = (absolutePath: string, stats: fs.Stats) => SkillEntryInspection | void;

export interface EvaluateSkillProjectionInput {
  /** Raw or verified packaged manifest (`{schemaVersion:1, skills:[...]}`). */
  manifest: unknown;
  /** Parsed skill-deploy-ledger.json schema 1; null/undefined means empty. */
  ledger?: unknown;
  localMachineId: string;
  orcaBotId: string;
  /** Approved physical bot home (trusted binding input, never HTTP input). */
  physicalHome: string;
  /** Optional native reparse / Orca-link inspection hook. */
  inspectEntry?: SkillInspectEntry;
}

function collision(reason: SkillCollisionReason, message: string, collisionPath?: string): SkillProjectionCollision {
  return {
    ok: false,
    status: 'collision',
    decision: 'collision',
    code: SKILL_COLLISION,
    reason,
    message,
    ...(collisionPath ? { path: collisionPath } : {}),
  };
}

function isLinkStat(stat: fs.Stats): boolean {
  const maybeJunction = (stat as fs.Stats & { isJunction?: () => boolean }).isJunction;
  return stat.isSymbolicLink() || (typeof maybeJunction === 'function' && maybeJunction.call(stat));
}

function lstatSafe(target: string): fs.Stats | null | 'uncheckable' {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return 'uncheckable';
  }
}

/**
 * Apply the §12.4 row-1 checks to an existing path. Returns a refusal when the
 * entry is a link/junction/reparse point, hardlink, Orca-linked folder or the
 * native hook could not positively verify it.
 */
function inspectExistingEntry(
  absolutePath: string,
  stat: fs.Stats,
  inspectEntry?: SkillInspectEntry,
): SkillProjectionCollision | null {
  if (isLinkStat(stat)) {
    return collision('link-or-reparse', 'skill path contains a symlink, junction or reparse point', absolutePath);
  }
  if (inspectEntry === undefined) {
    return collision('path-uncheckable', 'native skill path inspection is unavailable', absolutePath);
  }
  let raw: unknown;
  try {
    raw = inspectEntry(absolutePath, stat);
  } catch {
    return collision('path-uncheckable', 'native skill path inspection failed', absolutePath);
  }
  if (!isPlainObject(raw)) {
    return collision('path-uncheckable', 'native skill path inspection returned no valid evidence', absolutePath);
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'verified') && raw.verified !== true) {
    return collision('path-uncheckable', 'native skill path inspection was not verified', absolutePath);
  }
  let verdictCount = 0;
  for (const key of ['reparsePoint', 'orcaLinked', 'hardlink'] as const) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      if (typeof raw[key] !== 'boolean') {
        return collision('path-uncheckable', 'native skill path inspection verdict is invalid', absolutePath);
      }
      verdictCount += 1;
    }
  }
  if (verdictCount === 0) {
    return collision('path-uncheckable', 'native skill path inspection returned no verdict', absolutePath);
  }
  if (raw.orcaLinked === true) {
    return collision('orca-linked', 'skill path is an Orca-linked folder', absolutePath);
  }
  if (raw.reparsePoint === true) {
    return collision('link-or-reparse', 'skill path is a reparse point', absolutePath);
  }
  if (raw.hardlink === true) {
    return collision('hardlink', 'skill path is a hardlink', absolutePath);
  }
  if (stat.isFile() && stat.nlink > 1) {
    return collision('hardlink', 'skill file has more than one hard link', absolutePath);
  }
  return null;
}

function readDirectorySafe(directory: string): string[] | 'uncheckable' {
  try {
    return fs.readdirSync(directory).sort();
  } catch {
    return 'uncheckable';
  }
}

function hashFileReadOnly(
  absolutePath: string,
  relativePath: string,
  stat: fs.Stats,
): { rawSha256: string } | SkillProjectionCollision {
  if (stat.size > SKILL_MAX_FILE_BYTES) {
    return collision('file-too-large', 'local skill file exceeds the size limit', absolutePath);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(absolutePath);
  } catch {
    return collision('path-uncheckable', 'local skill file could not be read', absolutePath);
  }
  if (bytes.length > SKILL_MAX_FILE_BYTES) {
    return collision('file-too-large', 'local skill file exceeds the size limit', absolutePath);
  }
  return { rawSha256: createHash('sha256').update(bytes).digest('hex') };
}

function validatePhysicalHome(physicalHome: string, inspectEntry?: SkillInspectEntry): SkillProjectionCollision | null {
  const inspected = inspectLocalPathSpelling(physicalHome);
  if (!inspected.ok) {
    return collision('path-uncheckable', 'bot home is not a safe local path');
  }
  if (inspected.value.absolutePath !== physicalHome) {
    return collision('path-uncheckable', 'bot home is not a canonical local path');
  }
  const root = path.parse(physicalHome).root;
  const relative = physicalHome.slice(root.length);
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = lstatSafe(current);
    if (stat === null) return collision('path-uncheckable', 'bot home path is missing', current);
    if (stat === 'uncheckable') return collision('path-uncheckable', 'bot home path could not be inspected', current);
    const inspectedEntry = inspectExistingEntry(current, stat, inspectEntry);
    if (inspectedEntry) return inspectedEntry;
  }
  const homeStat = lstatSafe(physicalHome);
  if (homeStat === null || homeStat === 'uncheckable' || !homeStat.isDirectory()) {
    return collision('path-uncheckable', 'bot home is not an inspectable directory', physicalHome);
  }
  return null;
}

interface LocalTargetState {
  readonly homeExists: boolean;
  readonly skillsDirExists: boolean;
  readonly skillFolderExists: boolean;
}

function inspectExistingSkillsReadOnly(
  skillsDir: string,
  inspectEntry?: SkillInspectEntry,
): SkillProjectionCollision | null {
  const walk = (directory: string): SkillProjectionCollision | null => {
    const entries = readDirectorySafe(directory);
    if (entries === 'uncheckable') {
      return collision('path-uncheckable', 'skills folder could not be listed', directory);
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry);
      const entryKey = entry.normalize('NFC').toLowerCase();
      if (seen.has(entryKey)) {
        return collision('alias-collision', 'skills folder contains an alias-colliding entry', absolutePath);
      }
      seen.add(entryKey);
      const rawStat = lstatSafe(absolutePath);
      if (rawStat === 'uncheckable') {
        return collision('path-uncheckable', 'skill entry could not be inspected', absolutePath);
      }
      if (rawStat === null) {
        return collision('inventory-changed', 'skill entry disappeared during inspection', absolutePath);
      }
      const entryProblem = inspectExistingEntry(absolutePath, rawStat, inspectEntry);
      if (entryProblem) return entryProblem;
      if (rawStat.isDirectory()) {
        if (entry !== entry.normalize('NFC')) {
          return collision('alias-collision', 'skill directory name is not NFC', absolutePath);
        }
        const nested = walk(absolutePath);
        if (nested) return nested;
        continue;
      }
      if (!rawStat.isFile()) {
        return collision('path-uncheckable', 'skills folder contains an unsupported entry type', absolutePath);
      }
      if (entry !== entry.normalize('NFC')) {
        return collision('alias-collision', 'skill file name is not NFC', absolutePath);
      }
    }
    return null;
  };
  return walk(skillsDir);
}

/**
 * Evaluate one packaged skill (or none) against ledger schema 1 and the
 * read-only local target state. Returns `create`, `replace`, `unchanged` or a
 * `SKILL_COLLISION` refusal following the §12.4 first-matching-row table.
 */
export function evaluateSkillProjection(input: EvaluateSkillProjectionInput): SkillProjectionResult {
  if (!isPlainObject(input)) invalid('skill projection request must be an object');
  let verified: VerifiedSkillManifest;
  try {
    verified = verifyPackagedSkillManifest(input.manifest);
  } catch (error) {
    if (error instanceof SkillPathTypeConflictError) {
      return collision('path-type-conflict', error.message);
    }
    throw error;
  }
  let ledger: SkillDeployLedger;
  try {
    ledger = input.ledger === undefined || input.ledger === null
      ? { schemaVersion: SKILL_DEPLOY_LEDGER_SCHEMA_VERSION as 1, entries: {} }
      : validateSkillDeployLedger(input.ledger);
  } catch (error) {
    if (error instanceof SkillPathTypeConflictError) {
      return collision('path-type-conflict', error.message);
    }
    throw error;
  }
  const targetKey = skillLedgerTargetKey(input.localMachineId, input.orcaBotId);
  const ledgerEntry = ledger.entries[targetKey];
  const manifestSha256 = skillManifestDigest(verified);
  if (typeof input.physicalHome !== 'string' || input.physicalHome.length === 0) invalid('physicalHome is required');

  // Row 1 (any ledger/local state, including SOUL-only plans): links,
  // junctions, hardlinks, Orca-linked folders, alias collisions and
  // uncheckable paths are still inspected read-only.
  const homeProblem = validatePhysicalHome(input.physicalHome, input.inspectEntry);
  if (homeProblem) return homeProblem;

  const skillsDir = path.join(input.physicalHome, 'skills');
  const homeEntries = readDirectorySafe(input.physicalHome);
  if (homeEntries === 'uncheckable') {
    return collision('path-uncheckable', 'bot home could not be listed', input.physicalHome);
  }
  const skillsAliases = homeEntries.filter((entry) => entry.normalize('NFC').toLowerCase() === 'skills' && entry !== 'skills');
  if (skillsAliases.length > 0) {
    return collision('alias-collision', 'skills folder name collides with an alias', path.join(input.physicalHome, skillsAliases[0]));
  }
  let skillsStat: fs.Stats | null = null;
  if (homeEntries.includes('skills')) {
    const rawSkillsStat = lstatSafe(skillsDir);
    if (rawSkillsStat === 'uncheckable') return collision('path-uncheckable', 'skills folder could not be inspected', skillsDir);
    if (rawSkillsStat === null) return collision('path-uncheckable', 'skills folder disappeared during inspection', skillsDir);
    const entryProblem = inspectExistingEntry(skillsDir, rawSkillsStat, input.inspectEntry);
    if (entryProblem) return entryProblem;
    if (!rawSkillsStat.isDirectory()) {
      return collision('path-uncheckable', 'skills entry is not a directory', skillsDir);
    }
    skillsStat = rawSkillsStat;
  }

  if (verified.skills.length === 0) {
    if (skillsStat !== null) {
      const skillsProblem = inspectExistingSkillsReadOnly(skillsDir, input.inspectEntry);
      if (skillsProblem) return skillsProblem;
    }
    return {
      ok: true,
      status: 'unchanged',
      decision: 'unchanged',
      code: 'SKILL_NONE',
      skillName: null,
      version: null,
      files: [],
      changedFiles: [],
      ledgerUpdate: { needed: false, skill: null },
      manifestSha256,
    };
  }
  const skill = verified.skills[0];

  let targetAlias: string | null = null;
  if (skillsStat) {
    const skillsEntries = readDirectorySafe(skillsDir);
    if (skillsEntries === 'uncheckable') return collision('path-uncheckable', 'skills folder could not be listed', skillsDir);
    for (const entry of skillsEntries) {
      if (entry.normalize('NFC').toLowerCase() === skill.name.normalize('NFC').toLowerCase() && entry !== skill.name) {
        targetAlias = entry;
        break;
      }
    }
    if (targetAlias) {
      return collision('alias-collision', 'skill folder name collides with an alias', path.join(skillsDir, targetAlias));
    }
  }

  const skillFolder = path.join(skillsDir, skill.name);
  let targetStat: fs.Stats | null = null;
  if (skillsStat) {
    const rawStat = lstatSafe(skillFolder);
    if (rawStat === 'uncheckable') return collision('path-uncheckable', 'skill folder could not be inspected', skillFolder);
    targetStat = rawStat;
    if (rawStat) {
      const entryProblem = inspectExistingEntry(skillFolder, rawStat, input.inspectEntry);
      if (entryProblem) return entryProblem;
    }
  }

  const skillNameKey = skill.name.normalize('NFC').toLowerCase();
  const ledgerSkillMatch = ledgerEntry?.skills.find(
    (entry) => entry.name.normalize('NFC').toLowerCase() === skillNameKey,
  ) ?? null;
  if (ledgerSkillMatch !== null && ledgerSkillMatch.name !== skill.name) {
    return collision(
      'alias-collision',
      'skill name collides with an aliased entry reserved in the ledger',
      skillFolder,
    );
  }
  const ledgerSkill = ledgerSkillMatch;
  const state: LocalTargetState = {
    homeExists: true,
    skillsDirExists: skillsStat !== null,
    skillFolderExists: targetStat !== null,
  };

  const relativePlanPath = (relativePath: string) => `skills/${skill.name}/${relativePath}`;

  // Row 2 / row 4: not in ledger or owned by someone else.
  if (ledgerSkill === null || ledgerSkill.owner !== 'oabc') {
    if (targetStat !== null) {
      return collision('custom-skill', 'a custom skill with the same name already exists', skillFolder);
    }
    if (ledgerSkill !== null) {
      return collision('reserved-by-other', 'skill name is reserved in the ledger by another owner');
    }
    if (state.skillsDirExists && targetAlias) {
      return collision('alias-collision', 'skill folder name collides with an alias', skillFolder);
    }
  } else {
    // Row 5 / 6 / 7 / 8 for OABC-owned skills.
    if (targetStat === null) {
      return collision('missing-local-folder', 'OABC-owned skill folder is missing', skillFolder);
    }
    if (!targetStat.isDirectory()) {
      return collision('inventory-changed', 'OABC-owned skill path is not a directory', skillFolder);
    }
    if (input.inspectEntry !== undefined) {
      // Already checked the folder above; keep the inspection hook result.
    }

    const expectedFiles = new Map(ledgerSkill.files.map((file) => [file.path, file.rawSha256]));
    const allowedDirs = new Set<string>();
    for (const filePath of expectedFiles.keys()) {
      const parts = filePath.split('/');
      for (let index = 1; index < parts.length; index += 1) {
        allowedDirs.add(parts.slice(0, index).join('/'));
      }
    }
    const actualFiles = new Map<string, string>();
    const seenEntries = new Set<string>();
    const walk = (directory: string, prefix: string): SkillProjectionCollision | null => {
      const entries = readDirectorySafe(directory);
      if (entries === 'uncheckable') {
        return collision('path-uncheckable', 'skill folder could not be listed', directory);
      }
      for (const entry of entries) {
        const relativePath = prefix ? `${prefix}/${entry}` : entry;
        const absolutePath = path.join(directory, entry);
        const entryKey = relativePath.normalize('NFC').toLowerCase();
        if (seenEntries.has(entryKey)) {
          return collision('alias-collision', 'skill folder contains an alias-colliding entry', absolutePath);
        }
        seenEntries.add(entryKey);
        const rawStat = lstatSafe(absolutePath);
        if (rawStat === 'uncheckable') {
          return collision('path-uncheckable', 'skill entry could not be inspected', absolutePath);
        }
        if (rawStat === null) {
          return collision('inventory-changed', 'skill entry disappeared during inspection', absolutePath);
        }
        const entryProblem = inspectExistingEntry(absolutePath, rawStat, input.inspectEntry);
        if (entryProblem) return entryProblem;
        if (rawStat.isDirectory()) {
          if (relativePath !== relativePath.normalize('NFC')) {
            return collision('alias-collision', 'skill directory name is not NFC', absolutePath);
          }
          if (!allowedDirs.has(relativePath)) {
            return collision('extra-local-entry', 'skill folder contains an unexpected directory', absolutePath);
          }
          const nested = walk(absolutePath, relativePath);
          if (nested) return nested;
          continue;
        }
        if (!rawStat.isFile()) {
          return collision('path-uncheckable', 'skill folder contains an unsupported entry type', absolutePath);
        }
        if (relativePath !== relativePath.normalize('NFC')) {
          return collision('alias-collision', 'skill file name is not NFC', absolutePath);
        }
        if (!expectedFiles.has(relativePath)) {
          return collision('extra-local-entry', 'skill folder contains an unexpected file', absolutePath);
        }
        const hashed = hashFileReadOnly(absolutePath, relativePath, rawStat);
        if ('ok' in hashed) return hashed;
        actualFiles.set(relativePath, hashed.rawSha256);
      }
      return null;
    };
    const walkProblem = walk(skillFolder, '');
    if (walkProblem) return walkProblem;

    for (const [relativePath, expectedSha] of expectedFiles) {
      const absolutePath = path.join(skillFolder, ...relativePath.split('/'));
      const actualSha = actualFiles.get(relativePath);
      if (actualSha === undefined) {
        return collision('missing-local-file', 'an OABC-owned skill file is missing', absolutePath);
      }
      if (actualSha !== expectedSha) {
        return collision('hash-mismatch', 'an OABC-owned skill file hash changed outside OABC', absolutePath);
      }
    }
    const localInventoryPaths = [...actualFiles.keys()].sort();
    const ledgerInventoryPaths = [...expectedFiles.keys()].sort();
    if (localInventoryPaths.length !== ledgerInventoryPaths.length
      || localInventoryPaths.some((entry, index) => entry !== ledgerInventoryPaths[index])) {
      return collision('inventory-changed', 'local skill inventory does not match the ledger', skillFolder);
    }
  }

  // Verified package for this skill.
  const packagePaths = skill.files.map((file) => file.path).sort();
  const packageHashByPath = new Map(skill.files.map((file) => [file.path, file.rawSha256]));

  if (ledgerSkill === null || ledgerSkill.owner !== 'oabc') {
    // Row 3: absent target, absent ownership record, verified manifest -> create.
    const files: SkillFileAction[] = packagePaths.map((relativePath) => ({
      path: relativePlanPath(relativePath),
      relativePath,
      status: 'create',
      action: 'create',
      rawSha256: packageHashByPath.get(relativePath)!,
    }));
    const ledgerSkillPlan: SkillLedgerSkill = {
      name: skill.name,
      owner: 'oabc',
      version: skill.version,
      files: packagePaths.map((relativePath) => ({
        path: relativePath,
        rawSha256: packageHashByPath.get(relativePath)!,
      })),
    };
    return {
      ok: true,
      status: 'create',
      decision: 'create',
      code: 'SKILL_CREATE',
      skillName: skill.name,
      version: skill.version,
      files,
      changedFiles: files.map((file) => file.path),
      ledgerUpdate: { needed: true, skill: ledgerSkillPlan },
      manifestSha256,
    };
  }

  const ledgerPaths = ledgerSkill.files.map((file) => file.path).sort();
  if (packagePaths.length !== ledgerPaths.length
    || packagePaths.some((entry, index) => entry !== ledgerPaths[index])) {
    return collision('package-paths-changed', 'package adds or removes skill paths in the pilot', skillFolder);
  }

  const ledgerHashByPath = new Map(ledgerSkill.files.map((file) => [file.path, file.rawSha256]));
  const files: SkillFileAction[] = packagePaths.map((relativePath) => {
    const oldRawSha256 = ledgerHashByPath.get(relativePath)!;
    const newRawSha256 = packageHashByPath.get(relativePath)!;
    const action: SkillProjectionStatus = newRawSha256 === oldRawSha256 ? 'unchanged' : 'replace';
    return {
      path: relativePlanPath(relativePath),
      relativePath,
      status: action,
      action,
      rawSha256: newRawSha256,
      oldRawSha256,
    };
  });

  const versionChanged = skill.version !== ledgerSkill.version;
  const anyBytesChanged = files.some((file) => file.status === 'replace');
  const ledgerSkillPlan: SkillLedgerSkill = {
    name: skill.name,
    owner: 'oabc',
    version: skill.version,
    files: packagePaths.map((relativePath) => ({
      path: relativePath,
      rawSha256: packageHashByPath.get(relativePath)!,
    })),
  };

  if (!versionChanged && !anyBytesChanged) {
    return {
      ok: true,
      status: 'unchanged',
      decision: 'unchanged',
      code: 'SKILL_UNCHANGED',
      skillName: skill.name,
      version: skill.version,
      files,
      changedFiles: [],
      ledgerUpdate: { needed: false, skill: ledgerSkillPlan },
      manifestSha256,
    };
  }

  return {
    ok: true,
    status: 'replace',
    decision: 'replace',
    code: 'SKILL_REPLACE',
    skillName: skill.name,
    version: skill.version,
    files,
    changedFiles: files.filter((file) => file.status === 'replace').map((file) => file.path),
    ledgerUpdate: { needed: true, skill: ledgerSkillPlan },
    manifestSha256,
  };
}

/** Non-throwing wrapper: schema/manifest/ledger errors become a stable refusal. */
export function evaluateSkillProjectionSafe(
  input: EvaluateSkillProjectionInput,
): SkillProjectionResult | {
  ok: false;
  status: 'invalid';
  decision: 'invalid';
  code: 'RULE_SCHEMA_INVALID';
  reason: 'invalid-manifest-or-ledger';
  message: string;
} {
  try {
    return evaluateSkillProjection(input);
  } catch (error) {
    if (error instanceof SkillProjectionError) {
      return {
        ok: false,
        status: 'invalid',
        decision: 'invalid',
        code: 'RULE_SCHEMA_INVALID',
        reason: 'invalid-manifest-or-ledger',
        message: error.message,
      };
    }
    throw error;
  }
}

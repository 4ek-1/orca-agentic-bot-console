// OABC P1 local path guard.
//
// Reusable, fail-closed validation for paths that a broker/launcher is about to
// read or write. It works only with local filesystem paths and is intentionally
// strict:
//   - approved roots must be absolute local paths, and the target must be
//     contained in one of them (lexically and after realpath resolution)
//   - approved/protected roots must not sit under a symlink/junction/reparse
//     ancestor (checked with the same native hook used for targets), so an
//     alias cannot be canonicalized into an approved root
//   - traversal, UNC/device paths, alternate data streams, trailing-dot/space
//     aliases, 8.3 short names and duplicate case/Unicode names are rejected
//   - every existing component between the root and the target is inspected:
//     symlinks/junctions and other reparse points are rejected, and regular
//     files with more than one hard link are rejected where detectable
//   - write targets may be missing only when `allowMissingLeaf` is set; every
//     existing ancestor must still be a plain directory
//   - paths inside a protected root (e.g. an approved backup root) are rejected
//   - `runGuardedIo` validates synchronously immediately before the I/O action
//
// Limitations (documented in docs/handbook/oabc-foundations.md):
//   - Node exposes junctions/directory symlinks through `lstat().isSymbolicLink()`
//     but does not expose every Windows reparse tag. An optional
//     `inspectEntry` hook lets a native runner add detection. Whenever a hook is
//     configured its verdict is mandatory and fail-closed: throwing, returning
//     no result or returning malformed evidence refuses the path instead of
//     being treated as clean. Security-sensitive backup/root/walk callers on
//     Windows must also set `requireNativeInspection: true` so that a missing
//     hook refuses the path rather than silently relying on lstat/canonical
//     checks that cannot rule out non-symlink reparse tags (mount points,
//     cloud/dedup tags, ...). Non-Windows platforms rely on POSIX lstat link
//     modes and do not require the hook.
//   - Hard link detection depends on `stat.nlink` being reported by the
//     platform; it is not treated as a guarantee against link-based redirection
//     on filesystems that do not expose link counts.
//   - A path can be replaced between validation and the OS call (TOCTOU).
//     `runGuardedIo` minimises that window and native runners should pass a
//     `revalidate` callback that repeats identity checks immediately before
//     the handle is opened.
//
// Nothing here is wired into routes, the broker or any live action.

import fs from 'node:fs';
import path from 'node:path';

export const PATH_GUARD_MAX_PATH_LENGTH = 4096;
export const PATH_GUARD_MAX_SEGMENT_LENGTH = 255;

const IS_WINDOWS = process.platform === 'win32';
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const WINDOWS_INVALID_CHARS = /[<>"|?*]/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_SHORT_NAME = /~\d/;

export type PathGuardReason =
  | 'invalid-input'
  | 'empty-path'
  | 'too-long'
  | 'control-character'
  | 'not-absolute'
  | 'unc-path'
  | 'device-path'
  | 'ads-stream'
  | 'traversal'
  | 'aliased-spelling'
  | 'short-name'
  | 'invalid-character'
  | 'device-name'
  | 'unsafe-approved-root'
  | 'duplicate-root-alias'
  | 'unsafe-protected-root'
  | 'root-missing'
  | 'root-not-directory'
  | 'outside-approved-root'
  | 'not-found'
  | 'not-directory'
  | 'link'
  | 'reparse-point'
  | 'hardlink'
  | 'alias-collision'
  | 'protected-scope-overlap';

export interface PathGuardFailure {
  ok: false;
  reason: PathGuardReason;
  message: string;
}

export interface PathGuardSuccess {
  ok: true;
  /** Absolute spelling that was validated. */
  absolutePath: string;
  /** Canonical path on disk (equals `absolutePath` for existing components). */
  realPath: string;
  /** Approved root that contained the path. */
  approvedRoot: string;
  /** Path relative to the approved root ('' when the path is the root). */
  relativePath: string;
  exists: boolean;
  isDirectory: boolean;
}

export type PathGuardResult = PathGuardSuccess | PathGuardFailure;

export interface PathGuardEntryInspection {
  /**
   * Explicit native verdict. `true` means any reparse point/tag (junction,
   * symlink, mount point, cloud/dedup, etc.); `false` means the inspector
   * positively verified the entry is not a reparse point.
   */
  reparsePoint: boolean;
  /** Optional evidence marker; when present it must be `true`. */
  verified?: boolean;
}

export type PathGuardInspectEntry = (
  absolutePath: string,
  stats: fs.Stats,
) => PathGuardEntryInspection;

export interface PathGuardInspectionOptions {
  /** Optional native hook for platform reparse tags Node does not expose. */
  inspectEntry?: PathGuardInspectEntry;
  /**
   * Windows only: require an explicit native non-reparse verdict for every
   * existing entry. When `inspectEntry` is absent/unavailable the path fails
   * closed because `lstat`/canonical checks cannot rule out non-symlink
   * reparse tags. On non-Windows platforms this flag is inert.
   */
  requireNativeInspection?: boolean;
}

export interface PathGuardPolicy extends PathGuardInspectionOptions {
  /** Local absolute roots the target must stay inside. Must not be empty. */
  approvedRoots: readonly string[];
  /** Roots that must never be read/written, e.g. backup or install roots. */
  protectedRoots?: readonly string[];
  /** Allow the leaf itself to be missing (for create/write targets). Default false. */
  allowMissingLeaf?: boolean;
}

export interface LocalRootInspection {
  ok: true;
  /** Original absolute spelling after normalisation. */
  absolutePath: string;
  /** Canonical on-disk path when the root exists. */
  realPath: string;
  exists: boolean;
  isDirectory: boolean;
}

export interface LocalRootOptions extends PathGuardInspectionOptions {
  mustExist?: boolean;
  /** Reject links/reparse points in every existing ancestor and the leaf. */
  rejectLinkInAncestors?: boolean;
}

export type LocalRootResult = LocalRootInspection | PathGuardFailure;

export interface RootSeparationResult {
  ok: boolean;
  /** Normalised reason code, never a filesystem path. */
  reason: null | 'overlap' | 'unsafe-root' | 'unsafe-protected-root';
}

export class PathGuardError extends Error {
  readonly reason: PathGuardReason;

  constructor(reason: PathGuardReason, message: string) {
    super(message);
    this.name = 'PathGuardError';
    this.reason = reason;
  }
}

function failure(reason: PathGuardReason, message: string): PathGuardFailure {
  return { ok: false, reason, message };
}

function normalizeCase(value: string): string {
  return IS_WINDOWS ? value.toLowerCase() : value;
}

function normalizeUnicode(value: string): string {
  return value.normalize('NFC');
}

type ReparseInspectionSubject = 'root' | 'root ancestor' | 'path component';

const REPARSE_REJECTION_MESSAGE: Record<ReparseInspectionSubject, string> = {
  root: 'root must not be a reparse point',
  'root ancestor': 'root ancestors must not contain reparse points',
  'path component': 'reparse points are not allowed',
};

/**
 * Applies the optional native reparse inspector with fail-closed semantics.
 *
 * - No hook: allowed only when not in Windows strict mode.
 * - Hook throws, returns no/malformed evidence, or marks the inspection
 *   unverified: refused (`reparse-point`).
 * - Hook explicitly reports `reparsePoint: true`: refused (`reparse-point`).
 * - Hook explicitly reports `reparsePoint: false` (and no `verified !== true`):
 *   clean from the native check.
 */
function inspectNativeEntry(
  absolutePath: string,
  stats: fs.Stats,
  options: PathGuardInspectionOptions,
  subject: ReparseInspectionSubject,
): PathGuardFailure | null {
  const inspectEntry = options.inspectEntry;
  const unavailable = strictNativeInspectionFailure(options, subject);
  if (unavailable) return unavailable;
  if (inspectEntry === undefined) return null;
  if (typeof inspectEntry !== 'function') {
    return failure('reparse-point', `${subject} reparse-point inspection is not callable`);
  }
  let raw: unknown;
  try {
    raw = inspectEntry(absolutePath, stats);
  } catch {
    return failure('reparse-point', `${subject} reparse-point inspection failed`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return failure('reparse-point', `${subject} reparse-point inspection returned no valid verdict`);
  }
  let reparsePoint: unknown;
  let verified: unknown;
  let hasReparsePoint = false;
  let hasVerified = false;
  try {
    hasReparsePoint = Object.prototype.hasOwnProperty.call(raw, 'reparsePoint');
    if (hasReparsePoint) reparsePoint = (raw as { reparsePoint?: unknown }).reparsePoint;
    hasVerified = Object.prototype.hasOwnProperty.call(raw, 'verified');
    if (hasVerified) verified = (raw as { verified?: unknown }).verified;
  } catch {
    return failure('reparse-point', `${subject} reparse-point inspection returned unreadable evidence`);
  }
  if (!hasReparsePoint || typeof reparsePoint !== 'boolean') {
    return failure('reparse-point', `${subject} reparse-point inspection did not return an explicit boolean verdict`);
  }
  if (hasVerified && verified !== true) {
    return failure('reparse-point', `${subject} reparse-point inspection was not verified`);
  }
  if (reparsePoint) {
    return failure('reparse-point', REPARSE_REJECTION_MESSAGE[subject]);
  }
  return null;
}

function canonicalPathsEqual(expected: string, actual: string): boolean {
  return normalizeCase(normalizeUnicode(expected)) === normalizeCase(normalizeUnicode(actual));
}

/**
 * Strict Windows mode requires a callable native inspector before any path is
 * accepted, including paths whose roots/ancestors are missing.
 */
function strictNativeInspectionFailure(
  options: PathGuardInspectionOptions,
  subject: ReparseInspectionSubject,
): PathGuardFailure | null {
  if (!IS_WINDOWS || !options.requireNativeInspection) return null;
  if (options.inspectEntry === undefined) {
    return failure('reparse-point', `${subject} reparse-point inspection is unavailable on Windows`);
  }
  if (typeof options.inspectEntry !== 'function') {
    return failure('reparse-point', `${subject} reparse-point inspection is not callable`);
  }
  return null;
}

/** Resolves one existing component canonically and refuses unexpected results. */
function verifyCanonicalComponent(
  absolutePath: string,
  subject: 'root ancestor' | 'path component',
): PathGuardFailure | null {
  let canonical: string;
  try {
    canonical = fs.realpathSync.native(absolutePath);
  } catch {
    return failure('invalid-input', `${subject} could not be resolved`);
  }
  if (!canonicalPathsEqual(absolutePath, canonical)) {
    return failure('invalid-input', `${subject} resolved to an unexpected canonical path`);
  }
  return null;
}

interface InspectedPath {
  absolutePath: string;
  segments: readonly string[];
}

/**
 * Spelling-only inspection (no filesystem access except `path` parsing).
 * Rejects everything that is not an absolute local path and every alias form
 * that Windows would resolve to the same file under a different name.
 */
export function inspectLocalPathSpelling(input: unknown): { ok: true; value: InspectedPath } | PathGuardFailure {
  if (typeof input !== 'string') return failure('invalid-input', 'path must be a string');
  if (!input.trim()) return failure('empty-path', 'path is empty');
  // Never silently trim a real path: "x " and "x" are different spellings.
  if (input !== input.trim()) return failure('aliased-spelling', 'leading/trailing whitespace is not allowed');
  const trimmed = input;
  if (trimmed.includes('\0')) return failure('control-character', 'path contains a NUL byte');
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return failure('control-character', 'path contains control characters');
  if (trimmed.length > PATH_GUARD_MAX_PATH_LENGTH) return failure('too-long', 'path is too long');

  const spelling = IS_WINDOWS ? trimmed.replace(/\//g, '\\') : trimmed;

  if (IS_WINDOWS) {
    if (spelling.startsWith('\\\\')) {
      const lowered = spelling.slice(2, 4).toLowerCase();
      const device = spelling.startsWith('\\\\?\\')
        || spelling.startsWith('\\\\.\\')
        || lowered === '??'
        || lowered === '.\\';
      return failure(device ? 'device-path' : 'unc-path', 'network and device paths are not allowed');
    }
    if (!/^[A-Za-z]:\\/.test(spelling)) return failure('not-absolute', 'path must be absolute');
  } else {
    if (spelling.startsWith('//')) return failure('unc-path', 'network paths are not allowed');
    if (!spelling.startsWith('/')) return failure('not-absolute', 'path must be absolute');
  }

  const parsed = path.parse(spelling);
  const rootLength = parsed.root.length;
  let rest = spelling.slice(rootLength);
  // Tolerate trailing separators on directories but reject doubled separators.
  while (rest.length > 0 && (rest.endsWith('\\') || rest.endsWith('/'))) rest = rest.slice(0, -1);
  const rawSegments = rest ? rest.split(/[\\/]/) : [];
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '..') return failure('traversal', 'parent traversal is not allowed');
    if (segment === '.' || segment === '') return failure('aliased-spelling', 'aliased path spelling is not allowed');
    if (segment.length > PATH_GUARD_MAX_SEGMENT_LENGTH) return failure('too-long', 'path segment is too long');
    if (segment.includes(':')) return failure('ads-stream', 'alternate data streams are not allowed');
    if (IS_WINDOWS) {
      if (WINDOWS_INVALID_CHARS.test(segment)) return failure('invalid-character', 'path segment contains invalid characters');
      if (/[. ]$/.test(segment)) return failure('aliased-spelling', 'trailing dot or space is not allowed');
      if (WINDOWS_RESERVED_NAME.test(segment)) return failure('device-name', 'reserved device names are not allowed');
      if (WINDOWS_SHORT_NAME.test(segment)) return failure('short-name', '8.3 short names are not allowed');
    }
    segments.push(segment);
  }

  const absolutePath = path.resolve(trimmed);
  return { ok: true, value: { absolutePath, segments } };
}

/**
 * Validates that an input is a usable local root. When `mustExist` is true the
 * root must be an existing directory and must not itself be a link/reparse
 * point. When `rejectLinkInAncestors` is true every existing ancestor below the
 * volume root is inspected and links/reparse points fail closed. On Windows,
 * `requireNativeInspection` makes a missing native reparse inspector fail
 * closed instead of relying on lstat/canonical checks alone.
 */
export function resolveLocalRoot(
  input: unknown,
  options: LocalRootOptions = {},
): LocalRootResult {
  const inspected = inspectLocalPathSpelling(input);
  if (!inspected.ok) return inspected;
  const { absolutePath } = inspected.value;

  const availabilityFailure = strictNativeInspectionFailure(options, 'root');
  if (availabilityFailure) return availabilityFailure;

  // Strict Windows reparse inspection covers every existing ancestor even when
  // the caller did not also request `rejectLinkInAncestors`.
  const inspectAncestors = options.rejectLinkInAncestors === true
    || (IS_WINDOWS && options.requireNativeInspection === true);
  if (inspectAncestors) {
    const ancestorFailure = rejectLinksInAncestors(absolutePath, options);
    if (ancestorFailure) return ancestorFailure;
  }

  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(absolutePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return failure('invalid-input', 'root could not be inspected');
    }
    if (options.mustExist) return failure('root-missing', 'root does not exist');
    const parent = path.dirname(absolutePath);
    if (parent !== absolutePath) {
      const ancestorFailure = rejectLinksInAncestors(parent, options);
      if (ancestorFailure) return ancestorFailure;
    }
    return { ok: true, absolutePath, realPath: absolutePath, exists: false, isDirectory: false };
  }
  if (stats.isSymbolicLink()) return failure('link', 'root must not be a symlink or junction');
  const nativeFailure = inspectNativeEntry(absolutePath, stats, options, 'root');
  if (nativeFailure) return nativeFailure;
  if (!stats.isDirectory()) return failure('root-not-directory', 'root must be a directory');
  let realPath: string;
  try {
    realPath = fs.realpathSync(absolutePath);
  } catch {
    return failure('invalid-input', 'root could not be resolved');
  }
  if (!canonicalPathsEqual(absolutePath, realPath)) {
    return failure('invalid-input', 'root resolved to an unexpected canonical path');
  }
  return { ok: true, absolutePath, realPath, exists: true, isDirectory: true };
}

/** Rejects symlink/junction/reparse points in every existing ancestor and the leaf. */
function rejectLinksInAncestors(
  absolutePath: string,
  options: PathGuardInspectionOptions,
): PathGuardFailure | null {
  const parsed = path.parse(absolutePath);
  const relative = absolutePath.slice(parsed.root.length);
  const segments = relative ? relative.split(path.sep).filter(Boolean) : [];
  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Only a genuinely missing component is allowed; any other inspection
      // failure must not be mistaken for "clean".
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      return failure('invalid-input', 'root ancestors could not be inspected');
    }
    if (stats.isSymbolicLink()) return failure('link', 'root ancestors must not contain links');
    const nativeFailure = inspectNativeEntry(current, stats, options, 'root ancestor');
    if (nativeFailure) return nativeFailure;
    const canonicalFailure = verifyCanonicalComponent(current, 'root ancestor');
    if (canonicalFailure) return canonicalFailure;
  }
  return null;
}

function sameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** True when the two lexical paths are equal or one contains the other. */
export function lexicalPathsOverlap(left: string, right: string): boolean {
  return sameOrInside(left, right) || sameOrInside(right, left);
}

/** True when `child` is `parent` or is contained by it (lexical, case-aware by platform). */
export function isLexicallyContained(parent: string, child: string): boolean {
  return sameOrInside(child, parent);
}

/**
 * Validates a configured root against protected roots (backup/install/etc).
 * Overlap in either direction is unsafe for a protected root: the root must be
 * fully separate, never equal, never an ancestor and never a descendant.
 */
export function checkRootSeparation(
  root: unknown,
  protectedRoots: readonly unknown[] = [],
  options: PathGuardInspectionOptions = {},
): RootSeparationResult {
  const resolveOptions: LocalRootOptions = {
    rejectLinkInAncestors: true,
    inspectEntry: options.inspectEntry,
    requireNativeInspection: options.requireNativeInspection,
  };
  const rootResult = resolveLocalRoot(root, resolveOptions);
  if (!rootResult.ok) return { ok: false, reason: 'unsafe-root' };
  for (const protectedRoot of protectedRoots) {
    const protectedResult = resolveLocalRoot(protectedRoot, resolveOptions);
    if (!protectedResult.ok) return { ok: false, reason: 'unsafe-protected-root' };
    const left = rootResult.realPath;
    const right = protectedResult.realPath;
    if (lexicalPathsOverlap(left, right)) return { ok: false, reason: 'overlap' };
  }
  return { ok: true, reason: null };
}

/**
 * Checks a target path against a policy. All filesystem inspection is
 * synchronous so callers can run it immediately before an I/O action.
 * Configured `inspectEntry` evidence is mandatory/fail-closed; on Windows,
 * `requireNativeInspection` also fails closed when the hook is absent.
 */
export function checkContainedPath(input: unknown, policy: PathGuardPolicy): PathGuardResult {
  if (!policy || !Array.isArray(policy.approvedRoots) || policy.approvedRoots.length === 0) {
    return failure('invalid-input', 'no approved roots configured');
  }

  const inspected = inspectLocalPathSpelling(input);
  if (!inspected.ok) return inspected;
  const { absolutePath } = inspected.value;

  // Validate every approved root first: a misconfigured policy must fail closed.
  const roots: LocalRootInspection[] = [];
  const seenRootAliases = new Set<string>();
  for (const candidate of policy.approvedRoots) {
    const root = resolveLocalRoot(candidate, {
      mustExist: true,
      rejectLinkInAncestors: true,
      inspectEntry: policy.inspectEntry,
      requireNativeInspection: policy.requireNativeInspection,
    });
    if (!root.ok) return failure('unsafe-approved-root', `approved root rejected: ${root.reason}`);
    const aliasKey = normalizeCase(normalizeUnicode(root.realPath));
    if (seenRootAliases.has(aliasKey)) {
      return failure('duplicate-root-alias', 'approved roots contain a duplicate/case alias');
    }
    seenRootAliases.add(aliasKey);
    roots.push(root);
  }

  const protectedRoots: LocalRootInspection[] = [];
  for (const candidate of policy.protectedRoots ?? []) {
    const protectedRoot = resolveLocalRoot(candidate, {
      rejectLinkInAncestors: true,
      inspectEntry: policy.inspectEntry,
      requireNativeInspection: policy.requireNativeInspection,
    });
    if (!protectedRoot.ok) return failure('unsafe-protected-root', `protected root rejected: ${protectedRoot.reason}`);
    protectedRoots.push(protectedRoot);
  }

  const approvedRoot = roots.find((root) => sameOrInside(absolutePath, root.realPath));
  if (!approvedRoot) return failure('outside-approved-root', 'path is outside the approved roots');
  const relativePath = path.relative(approvedRoot.realPath, absolutePath);

  for (const protectedRoot of protectedRoots) {
    if (sameOrInside(absolutePath, protectedRoot.realPath) || sameOrInside(protectedRoot.realPath, absolutePath)) {
      // Never include the protected path in an error message.
      return failure('protected-scope-overlap', 'path overlaps a protected root');
    }
  }

  // Walk the existing components below the approved root.
  let current = approvedRoot.realPath;
  let exists = true;
  let isDirectory = true;
  const listingCache = new Map<string, readonly string[]>();
  const relativeSegments = relativePath ? relativePath.split(path.sep) : [];

  for (let index = 0; index < relativeSegments.length; index += 1) {
    const segment = relativeSegments[index];
    const parent = current;
    const listing = inspectDirectoryNames(parent, listingCache);
    if (!listing.ok) return listing;
    const exactName = listing.names.includes(segment);
    const aliasedName = exactName
      ? null
      : listing.names.find((name) => normalizeCase(normalizeUnicode(name)) === normalizeCase(normalizeUnicode(segment))) ?? null;
    current = path.join(current, segment);

    let stats: fs.Stats | undefined;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return failure('invalid-input', 'path could not be inspected');
      }
      stats = undefined;
    }

    if (!stats) {
      if (index === relativeSegments.length - 1 && policy.allowMissingLeaf) {
        exists = false;
        isDirectory = false;
        break;
      }
      exists = false;
      isDirectory = false;
      return failure('not-found', 'path does not exist');
    }
    if (aliasedName !== null || !exactName) {
      return failure('alias-collision', 'path spelling does not match the on-disk name');
    }

    if (stats.isSymbolicLink()) return failure('link', 'links and junctions are not allowed');
    const nativeFailure = inspectNativeEntry(current, stats, policy, 'path component');
    if (nativeFailure) return nativeFailure;
    const canonicalFailure = verifyCanonicalComponent(current, 'path component');
    if (canonicalFailure) return canonicalFailure;
    if (!stats.isDirectory() && stats.nlink > 1) {
      return failure('hardlink', 'hard-linked files are not allowed');
    }
    if (index < relativeSegments.length - 1 && !stats.isDirectory()) {
      return failure('not-directory', 'path component is not a directory');
    }
    isDirectory = stats.isDirectory();
  }

  // Root itself was already checked as a plain directory.
  if (relativeSegments.length === 0) {
    const rootListing = inspectDirectoryNames(approvedRoot.realPath, listingCache);
    if (!rootListing.ok) return rootListing;
    exists = true;
    isDirectory = true;
  }

  return {
    ok: true,
    absolutePath,
    realPath: path.join(approvedRoot.realPath, relativePath),
    approvedRoot: approvedRoot.realPath,
    relativePath,
    exists,
    isDirectory,
  };
}

interface DirectoryListing {
  ok: true;
  names: readonly string[];
}

function inspectDirectoryNames(
  directory: string,
  cache: Map<string, readonly string[]>,
): DirectoryListing | PathGuardFailure {
  let names = cache.get(directory);
  if (!names) {
    try {
      names = fs.readdirSync(directory);
    } catch {
      return failure('invalid-input', 'directory could not be listed');
    }
    cache.set(directory, names);
  }
  const seen = new Map<string, string>();
  for (const name of names) {
    const key = normalizeCase(normalizeUnicode(name));
    const previous = seen.get(key);
    if (previous !== undefined && previous !== name) {
      return failure('alias-collision', 'directory contains case/Unicode name collisions');
    }
    seen.set(key, name);
  }
  return { ok: true, names };
}

/** Throws `PathGuardError` when the target is not safe; returns the validated path. */
export function assertContainedPath(input: unknown, policy: PathGuardPolicy): PathGuardSuccess {
  const result = checkContainedPath(input, policy);
  if (!result.ok) throw new PathGuardError(result.reason, result.message);
  return result;
}

/**
 * Validates a path and immediately runs the caller's I/O action. The validation
 * result is handed to the action so callers never re-derive the path from
 * unvalidated input.
 */
export async function runGuardedIo<T>(
  input: unknown,
  policy: PathGuardPolicy,
  action: (validated: PathGuardSuccess) => Promise<T> | T,
): Promise<T> {
  const validated = assertContainedPath(input, policy);
  return action(validated);
}

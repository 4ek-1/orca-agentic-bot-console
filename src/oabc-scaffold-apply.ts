// OABC P2 local foundation — isolated project scaffold Apply transaction core.
//
// This module is deliberately unwired: it imports no routes, server, broker,
// scheduler, IPC, Tauri, UI, store or Git code, and it never touches a live
// project path. Every filesystem, trust, lock, owner-confirmation and journal
// effect comes from an injected interface so fixtures can prove the transaction
// behaviour deterministically. `SCAFFOLD_APPLY_CAPABILITY` stays `off`.
//
// Safety rules:
//   - The project root always comes from the trusted resolver; a caller cannot
//     supply a root. The root must be an approved local root, must not overlap
//     a protected root, and must resolve to the same identity and revision at
//     preview and apply time.
//   - The plan binds the verified host/project/repo ids, root identity/revision,
//     template digest, exact normalized touched paths, tracked-backup digest,
//     effective `/backups/` ignore proof, preview collisions and expiry.
//   - Apply is create-only. Any existing target, alias/case collision, link,
//     junction, reparse point, hard link, traversal, absolute/UNC/device/ADS
//     spelling or protected target blocks before a single write.
//   - Owner confirmation is explicit and bound to the preview fingerprint.
//     Apply re-resolves the project, rechecks root/ancestor identity, ignore,
//     tracked backups and every collision under the lock before writing.
//   - Files stage on the target volume. Before any staged object is created, a
//     unique stage reservation (operation, target path, content hash, byte
//     length, reservation id) is durably journaled. Staging is idempotent by
//     that reservation id, so a crash after the object exists but before its
//     identity is journaled still leaves a recovery handle. Rollback asks the
//     provider to release the reservation: it discards only an object the
//     provider can prove belongs to it, treats absence as an idempotent no-op,
//     and retains and reports anything foreign, replaced, ambiguous or
//     unprovable. A rollback that cannot journal a release is recovery-required.
//   - Each created object records its unique identity and bytes in the durable
//     journal, retries are idempotent, and rollback removes only objects whose
//     identity and bytes still match this transaction. A mismatch leaves the
//     object and reports safe conflict.
//   - Every staged object is bound to the exact identity the provider created
//     and is discarded by that identity on any failure. A staged object that
//     cannot be proven (or cannot be removed) is retained and reported, never
//     silently dropped. A rollback that cannot journal a removal or its
//     terminal state is recovery-required, never a completed rollback.

import path from 'node:path';
import {
  portablePathAliasKey,
  sha256Hex,
  validatePortableRelativePath,
} from './oabc-backup';
import { inspectLocalPathSpelling, isLexicallyContained, lexicalPathsOverlap } from './oabc-path-guard';

export const SCAFFOLD_PLAN_SCHEMA_VERSION = 1;
export const SCAFFOLD_JOURNAL_SCHEMA_VERSION = 1;
export const SCAFFOLD_MAX_FILES = 256;
export const SCAFFOLD_MAX_DIRECTORIES = 512;
export const SCAFFOLD_MAX_FILE_BYTES = 1024 * 1024;
export const SCAFFOLD_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const SCAFFOLD_DEFAULT_PLAN_TTL_MS = 10 * 60 * 1000;
export const SCAFFOLD_MAX_PLAN_TTL_MS = 60 * 60 * 1000;
export const SCAFFOLD_BACKUP_DIRECTORY = 'backups';
export const SCAFFOLD_BACKUP_IGNORE_RULE = '/backups/';

/**
 * The capability must remain off until native Windows providers, real owner
 * authorization and integration acceptance exist. This core is fixture-only.
 */
export const SCAFFOLD_APPLY_CAPABILITY = 'off' as const;
export const SCAFFOLD_APPLY_WIRED = false as const;

const IGNORE_FAILURE_REASONS: ReadonlySet<string> = new Set<ScaffoldIgnoreVerificationFailureReason>([
  'missing-required-rule',
  'not-effective',
  'overridden',
  'unsupported',
  'verification-unavailable',
  'verification-failed',
  'cleanup-failed',
]);

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const NONCE_PATTERN = /^[a-f0-9]{16,128}$/;

const ALWAYS_PROTECTED_BASENAMES = new Set([
  'bot.json',
  'run-tool.py',
  'system-root.json',
  'sessions.json',
  'devices.json',
  'pending-pairing.json',
  'security-audit.jsonl',
  '.env',
  '.env.local',
  'credentials.json',
  'secrets.json',
  '.gitignore',
  '.gitattributes',
]);
const ALWAYS_PROTECTED_SEGMENTS = new Set([
  '.git',
  '.orca',
  '.ssh',
  '.aws',
  '.gnupg',
  'system-root',
  'node_modules',
]);
const MANAGED_ADAPTER_BASENAMES = new Set(['agents.md', 'claude.md']);
const PROTECTED_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx']);

export type ScaffoldPlanFailureReason =
  | 'invalid-request'
  | 'invalid-template'
  | 'template-digest-mismatch'
  | 'template-collision'
  | 'template-too-large'
  | 'backup-directory-missing'
  | 'protected-target'
  | 'project-not-found'
  | 'project-ambiguous'
  | 'project-unresolved'
  | 'permission-denied'
  | 'root-not-approved'
  | 'root-not-local'
  | 'protected-root-overlap'
  | 'root-identity-mismatch'
  | 'root-permission-changed'
  | 'revision-mismatch'
  | 'unsafe-path'
  | 'ancestor-not-directory'
  | 'backup-ignore-missing'
  | 'backup-ignore-not-effective'
  | 'backup-tracked'
  | 'collision'
  | 'plan-invalid'
  | 'plan-tampered'
  | 'plan-expired'
  | 'plan-stale'
  | 'plan-replayed'
  | 'confirmation-denied'
  | 'confirmation-expired'
  | 'confirmation-mismatch'
  | 'confirmation-replayed'
  | 'lock-contended'
  | 'lock-failed'
  | 'journal-failed'
  | 'journal-busy'
  | 'resume-conflict'
  | 'engine-failed';

export type ScaffoldApplyCode =
  | 'APPLIED'
  | 'FAILED_ROLLED_BACK'
  | 'ROLLED_BACK'
  | 'ROLLBACK_CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'RECOVERY_REQUIRED';

export type ScaffoldRollbackCode =
  | 'ROLLED_BACK'
  | 'ROLLBACK_CONFLICT'
  | 'ALREADY_ROLLED_BACK'
  | 'NOT_FOUND'
  | 'PRECONDITION_FAILED'
  /**
   * The journal could not prove the rollback outcome (an append or read failed).
   * Effects may be complete, partial or unknown; a retry is required.
   */
  | 'RECOVERY_REQUIRED';

export interface ScaffoldTemplateFile {
  readonly path: string;
  readonly content: string;
  /**
   * `scaffold` entries are ordinary create-only project files. The Orca-managed
   * adapter files (`AGENTS.md`, `CLAUDE.md`) must be explicitly declared with
   * `orca-adapter` and may only sit at the project root.
   */
  readonly role?: 'scaffold' | 'orca-adapter';
}

export interface ScaffoldTemplate {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly directories: readonly string[];
  readonly files: readonly ScaffoldTemplateFile[];
}

export interface ScaffoldProject {
  readonly hostId: string;
  readonly projectId: string;
  readonly repoId: string;
  /** Absolute root supplied by the trusted resolver, never by the caller. */
  readonly root: string;
  readonly rootIdentity: string;
  readonly revision: string;
  /** Repo-relative paths currently tracked by Git, from the trusted resolver. */
  readonly trackedPaths: readonly string[];
  /** Optional trusted ignore overrides applied after `.gitignore` (e.g. global excludes). */
  readonly ignoreOverrides?: readonly string[];
  readonly isProjectRoot: true;
  readonly isSystemRoot?: boolean;
  readonly isBotHome?: boolean;
}

export type ScaffoldResolveResult =
  | { ok: true; project: ScaffoldProject }
  | {
    ok: false;
    reason: 'not-found' | 'ambiguous' | 'permission-denied' | 'unsupported';
    message: string;
  };

export interface ScaffoldProjectResolver {
  resolveProject(input: {
    readonly hostId: string;
    readonly projectId: string;
    readonly repoId: string;
  }): Promise<ScaffoldResolveResult>;
}

export interface ScaffoldObjectObservation {
  readonly kind: 'file' | 'directory' | 'other';
  readonly identity: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly link?: boolean;
  readonly reparse?: boolean;
  readonly hardLinks?: number;
}

export type ScaffoldFsFailureReason =
  | 'missing'
  | 'not-directory'
  | 'not-file'
  | 'permission-denied'
  | 'io-error';

export interface ScaffoldFsFailure {
  readonly ok: false;
  readonly reason: ScaffoldFsFailureReason;
  readonly message: string;
}

export type ScaffoldObserveResult =
  | { readonly ok: true; readonly object: ScaffoldObjectObservation | null }
  | ScaffoldFsFailure;

export type ScaffoldRootResult =
  | { readonly ok: true; readonly identity: string; readonly volumeId: string }
  | ScaffoldFsFailure;

export type ScaffoldListResult =
  | { readonly ok: true; readonly names: readonly string[] }
  | ScaffoldFsFailure;

export type ScaffoldReadResult =
  | {
    readonly ok: true;
    readonly content: string;
    readonly sha256: string;
    readonly identity: string;
  }
  | ScaffoldFsFailure;

export interface ScaffoldIgnoreVerificationRequest {
  readonly directory: typeof SCAFFOLD_BACKUP_DIRECTORY;
  readonly requiredRule: typeof SCAFFOLD_BACKUP_IGNORE_RULE;
  readonly gitignoreText: string;
  readonly overrides: readonly string[];
}

export type ScaffoldIgnoreVerificationFailureReason =
  | 'missing-required-rule'
  | 'not-effective'
  | 'overridden'
  | 'unsupported'
  | 'verification-unavailable'
  | 'verification-failed'
  /** The temporary verification repository could not be removed. */
  | 'cleanup-failed';

export type ScaffoldIgnoreVerification =
  | {
    readonly ok: true;
    readonly matchingRule: typeof SCAFFOLD_BACKUP_IGNORE_RULE;
    readonly verifier: string;
  }
  | {
    readonly ok: false;
    readonly reason: ScaffoldIgnoreVerificationFailureReason;
    readonly message: string;
    /**
     * Present only when cleanup failed after the proof itself already failed.
     * The earlier typed failure is preserved here rather than discarded.
     */
    readonly original?: {
      readonly reason: ScaffoldIgnoreVerificationFailureReason;
      readonly message: string;
    };
  };

/**
 * Trusted, Git-backed ignore proof. The core never parses `.gitignore` itself;
 * an injected verifier must prove the project's own rule with Git semantics and
 * fail closed when those semantics cannot be established.
 */
export interface ScaffoldIgnoreVerifier {
  readonly id: string;
  prove(input: ScaffoldIgnoreVerificationRequest): Promise<ScaffoldIgnoreVerification>;
}

/**
 * Durable stage reservation. The transaction journals it before the provider is
 * asked to create anything, so a process death in the staging window still
 * leaves the provider a durable handle it can be recovered by.
 */
export interface ScaffoldStageReservation {
  readonly reservationId: string;
  readonly transactionId: string;
  /** Project-relative target path the staged object is reserved for. */
  readonly relativePath: string;
  /** Absolute target path the staged object is reserved for. */
  readonly targetPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ScaffoldStageInput {
  readonly targetRoot: string;
  readonly targetPath: string;
  readonly content: string;
  readonly bytes: number;
  readonly sha256: string;
  /**
   * The durable reservation for this stage. `stageFile` must be idempotent by
   * `reservation.reservationId`: a retry returns the same staged object rather
   * than creating a second copy, and the provider retains enough metadata under
   * that id to prove (or refuse to prove) ownership later. Every retry must
   * compare the stored reservation (transaction, relative and absolute target
   * path, hash, byte length) and the current staged object's identity and
   * content with this request before returning anything; a mismatch fails
   * closed and leaves the durable evidence untouched.
   */
  readonly reservation: ScaffoldStageReservation;
  /**
   * Test seam only; production providers never receive it. The provider must
   * call this exactly once, after the staged object and its reservation binding
   * are durably created and **before** it returns `stagedId`/`identity`. It must
   * not catch an error thrown from it: a throw simulates the process dying in
   * the pre-return window, and the transaction must not roll back in-process.
   */
  readonly afterDurableCreate?: () => void;
}

export interface ScaffoldStagedFile {
  readonly stagedId: string;
  /** The reservation the provider bound this object to; must be echoed back. */
  readonly reservationId: string;
  /** Identity that a same-volume publish must preserve at the target name. */
  readonly identity: string;
  readonly volumeId: string;
  readonly sha256: string;
  readonly bytes: number;
}

export type ScaffoldStageResult =
  | { readonly ok: true; readonly staged: ScaffoldStagedFile }
  | ScaffoldFsFailure;

export interface ScaffoldPublishInput {
  readonly staged: ScaffoldStagedFile;
  readonly targetPath: string;
}

export type ScaffoldPublishResult =
  | {
    readonly ok: true;
    readonly identity: string;
    readonly sha256: string;
    readonly bytes: number;
  }
  | ScaffoldFsFailure;

export type ScaffoldCreateDirectoryResult =
  | { readonly ok: true; readonly identity: string }
  | ScaffoldFsFailure;

export type ScaffoldRemoveResult =
  | { readonly ok: true; readonly removed: boolean }
  | { readonly ok: false; readonly reason: 'identity-mismatch' | 'not-empty' | 'io-error'; readonly message: string };

/**
 * Identity-bound discard of a staged object. The provider must only delete the
 * staged object whose identity still equals `identity`; a replaced or foreign
 * staged object is reported as `identity-mismatch` and left in place.
 */
export interface ScaffoldDiscardStagedInput {
  readonly stagedId: string;
  readonly identity: string;
}

/**
 * Reservation-bound release of a staged object.
 *
 * This is the recovery handle that survives a process death before any staged
 * identity was returned or journaled. The provider inspects its own durable
 * reservation metadata and answers one of three ways:
 *
 * - `absent` — no staged object exists for this reservation (idempotent no-op);
 * - `discarded` — an object the provider can prove belongs to this reservation
 *   was removed, and its identity is reported for the journal;
 * - a typed failure — the object exists but is foreign, replaced, ambiguous or
 *   cannot be proven, the provider has no release support, or the operation
 *   failed, so it is retained and surfaced as a recovery conflict.
 *
 * Before deleting anything the provider must prove that the reservation's
 * operation/transaction, project-relative and absolute target path, expected
 * content hash and byte length match the request and its stored metadata, and
 * that the current staged object still has the reserved identity and content.
 * The provider must never delete an object it cannot prove is bound to the
 * reservation, and must not report `absent` while a reserved object survives.
 */
export interface ScaffoldReleaseStageInput {
  readonly reservationId: string;
  /** Operation/transaction the reservation must be bound to. */
  readonly transactionId: string;
  /** Project-relative target path from the journal. */
  readonly relativePath: string;
  /** Absolute target path from the plan. */
  readonly targetPath: string;
  readonly sha256: string;
  /** Reservation byte length from the journal; omitted only for legacy rows. */
  readonly bytes?: number;
  /** Staged identity journaled by the creating process, when it survived. */
  readonly identity?: string;
}

export type ScaffoldReleaseStageFailureReason =
  | 'identity-mismatch'
  | 'ambiguous'
  | 'unsupported'
  | 'io-error';

export type ScaffoldReleaseStageResult =
  | { readonly ok: true; readonly state: 'absent' }
  | { readonly ok: true; readonly state: 'discarded'; readonly identity: string }
  | {
    readonly ok: false;
    readonly reason: ScaffoldReleaseStageFailureReason;
    readonly message: string;
  };

/**
 * Filesystem boundary. Implementations must be local, same-volume, exclusive
 * and identity aware. A publish must preserve the staged object identity.
 */
export interface ScaffoldFilesystem {
  observeRoot(root: string): Promise<ScaffoldRootResult>;
  observe(absolutePath: string): Promise<ScaffoldObserveResult>;
  listDirectory(absolutePath: string): Promise<ScaffoldListResult>;
  readText(absolutePath: string): Promise<ScaffoldReadResult>;
  stageFile(input: ScaffoldStageInput): Promise<ScaffoldStageResult>;
  publishFile(input: ScaffoldPublishInput): Promise<ScaffoldPublishResult>;
  /**
   * Releases one stage reservation. Owned staged objects must not survive a
   * failed apply: every wrong-volume, journal, publish or rollback failure
   * either releases them through this operation or reports a conflict.
   */
  releaseStageReservation(input: ScaffoldReleaseStageInput): Promise<ScaffoldReleaseStageResult>;
  /**
   * Legacy identity-bound discard for journals written before reservations
   * existed (an `intent-file` row with `stagedId`/`stagedIdentity` and no
   * reservation id).
   */
  discardStagedFile(input: ScaffoldDiscardStagedInput): Promise<ScaffoldRemoveResult>;
  createDirectory(absolutePath: string): Promise<ScaffoldCreateDirectoryResult>;
  removeFile(input: {
    readonly path: string;
    readonly identity: string;
    readonly sha256: string;
  }): Promise<ScaffoldRemoveResult>;
  removeDirectory(input: {
    readonly path: string;
    readonly identity: string;
  }): Promise<ScaffoldRemoveResult>;
}

export interface ScaffoldOwnerConfirmation {
  readonly kind: 'scaffold-owner-confirmation';
  readonly ownerId: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly revision: string;
  readonly rootIdentity: string;
  readonly templateDigest: string;
  readonly planFingerprint: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface ScaffoldConfirmationBinding {
  readonly ownerId: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly revision: string;
  readonly rootIdentity: string;
  readonly templateDigest: string;
  readonly planFingerprint: string;
  readonly now: string;
}

export type ScaffoldConsumeResult =
  | { readonly ok: true; readonly consumedAt: string }
  | {
    readonly ok: false;
    readonly reason: 'denied' | 'expired' | 'replayed' | 'mismatch';
  };

/** Trusted owner confirmation authority. Fixtures inject the implementation. */
export interface ScaffoldOwnerAuthority {
  now(): string;
  confirm(plan: ScaffoldPlan, ownerId: string): Promise<ScaffoldOwnerConfirmation | null>;
  consume(
    confirmation: ScaffoldOwnerConfirmation,
    binding: ScaffoldConfirmationBinding,
  ): Promise<ScaffoldConsumeResult>;
}

export interface ScaffoldLockLease {
  release(): Promise<void>;
}

export interface ScaffoldLock {
  acquire(input: {
    readonly hostId: string;
    readonly projectId: string;
    readonly root: string;
    readonly rootIdentity: string;
  }): Promise<ScaffoldLockLease | { readonly contended: true }>;
}

export type ScaffoldJournalKind =
  | 'begin'
  | 'intent-directory'
  | 'created-directory'
  | 'stage-reservation'
  | 'intent-file'
  | 'created-file'
  | 'commit'
  | 'rollback-start'
  | 'released-stage'
  | 'discarded-staged'
  | 'removed-file'
  | 'removed-directory'
  | 'rollback-conflict'
  | 'rolled-back';

export interface ScaffoldJournalRecord {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly transactionId: string;
  readonly planFingerprint: string;
  readonly kind: ScaffoldJournalKind;
  readonly at: string;
  readonly path?: string;
  readonly identity?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly stagedIdentity?: string;
  /** Staged-object id, recorded so a later invocation can discard exactly it. */
  readonly stagedId?: string;
  /** Durable stage reservation id, recorded before the object is created. */
  readonly reservationId?: string;
  readonly detail?: string;
}

export interface ScaffoldJournalAppend {
  readonly transactionId: string;
  readonly planFingerprint: string;
  readonly kind: ScaffoldJournalKind;
  readonly at: string;
  readonly path?: string;
  readonly identity?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly stagedIdentity?: string;
  readonly stagedId?: string;
  readonly reservationId?: string;
  readonly detail?: string;
}

/** Durable journal boundary. `append` must persist before returning. */
export interface ScaffoldJournal {
  read(transactionId: string): Promise<readonly ScaffoldJournalRecord[] | null>;
  append(record: ScaffoldJournalAppend): Promise<ScaffoldJournalRecord>;
}

export interface ScaffoldPlanFile {
  readonly path: string;
  readonly absolutePath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly content: string;
  readonly role: 'scaffold' | 'orca-adapter';
}

export interface ScaffoldPlanDirectory {
  readonly path: string;
  readonly absolutePath: string;
  /** True for a template-declared directory, false for an implied parent. */
  readonly declared: boolean;
}

export interface ScaffoldCollision {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'other';
  readonly identity: string;
  readonly sha256?: string;
}

export interface ScaffoldIgnoreChange {
  readonly path: string;
  readonly kind: 'none';
  readonly matchingRule: string;
}

export interface ScaffoldBackupIgnoreProof {
  readonly directory: typeof SCAFFOLD_BACKUP_DIRECTORY;
  readonly requiredRule: typeof SCAFFOLD_BACKUP_IGNORE_RULE;
  readonly effective: true;
  readonly gitignorePath: string;
  readonly gitignoreSha256: string;
  readonly gitignoreIdentity: string;
  readonly matchingRule: typeof SCAFFOLD_BACKUP_IGNORE_RULE;
  readonly verifier: string;
  readonly overrideDigest: string;
  readonly trackedPathsDigest: string;
}

export interface ScaffoldPlan {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly ownerId: string;
  readonly projectRoot: string;
  readonly rootIdentity: string;
  readonly rootVolumeId: string;
  readonly rootRevision: string;
  readonly template: {
    readonly id: string;
    readonly version: string;
    readonly digest: string;
  };
  readonly files: readonly ScaffoldPlanFile[];
  readonly directories: readonly ScaffoldPlanDirectory[];
  readonly collisions: readonly ScaffoldCollision[];
  readonly ignoreChanges: readonly ScaffoldIgnoreChange[];
  readonly backupIgnore: ScaffoldBackupIgnoreProof;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly fingerprint: string;
  readonly requiresOwnerConfirm: true;
  readonly capability: typeof SCAFFOLD_APPLY_CAPABILITY;
}

export type ScaffoldPlanResult =
  | { readonly ok: true; readonly plan: ScaffoldPlan }
  | { readonly ok: false; readonly reason: ScaffoldPlanFailureReason; readonly message: string };

export interface ScaffoldPlanRequest {
  readonly hostId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly ownerId: string;
  readonly template: ScaffoldTemplate;
  /** Approved roots configured by the owner/policy layer. */
  readonly allowedRoots: readonly string[];
  /** System, backup, install or other roots that must never overlap. */
  readonly protectedRoots?: readonly string[];
  readonly resolver: ScaffoldProjectResolver;
  readonly filesystem: ScaffoldFilesystem;
  readonly ownerAuthority: ScaffoldOwnerAuthority;
  readonly ignoreVerifier?: ScaffoldIgnoreVerifier;
  readonly planTtlMs?: number;
}

/**
 * Deterministic process-interruption seam.
 *
 * These hooks are test seams only; production callers leave them unset. A hook
 * that throws simulates the process dying at that point: `applyScaffold`
 * abandons the transaction immediately, performs **no** in-process rollback and
 * keeps no in-memory handle, returning `RECOVERY_REQUIRED`. A later invocation
 * can only rely on the durable journal and the durable stage reservation.
 */
export interface ScaffoldInterruptionPoint {
  readonly transactionId: string;
  /** Project-relative target path. */
  readonly path: string;
  readonly reservationId: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Present only after the provider returned the staged object. */
  readonly identity?: string;
  readonly stagedId?: string;
}

export interface ScaffoldInterruptionHooks {
  /** Fired after the reservation is durable and before the provider is called. */
  readonly afterStageReserved?: (point: ScaffoldInterruptionPoint) => void;
  /**
   * Passed into `ScaffoldStageInput.afterDurableCreate`, so it fires **inside**
   * the provider after the staged object and its reservation binding are
   * durably created and before `stageFile` returns `stagedId`/`identity`. The
   * point therefore carries no identity or staged id. This is the required
   * pre-return crash seam: a throw or process exit here leaves the transaction
   * with no returned handle and must not trigger in-process cleanup.
   */
  readonly beforeStageReturn?: (point: ScaffoldInterruptionPoint) => void;
  /**
   * Fired after `stageFile` returned a reservation-bound object and the echo,
   * hash and byte checks passed, but before the `intent-file` row is persisted.
   */
  readonly afterStageIdentity?: (point: ScaffoldInterruptionPoint) => void;
  /**
   * Fired after the `intent-file` row is durable, before the publish call.
   */
  readonly afterIntentFile?: (point: ScaffoldInterruptionPoint) => void;
  /**
   * Fired after a publish was verified to preserve the staged identity and
   * bytes, but before its `created-file` result row is persisted.
   */
  readonly afterPublished?: (point: ScaffoldInterruptionPoint) => void;
  /**
   * Fired after the `created-file` row is durable, before the final readback and
   * the irreversible commit row.
   */
  readonly afterCreatedFile?: (point: ScaffoldInterruptionPoint) => void;
}

export interface ScaffoldApplyRequest {
  readonly plan: ScaffoldPlan;
  readonly confirmation: ScaffoldOwnerConfirmation;
  readonly resolver: ScaffoldProjectResolver;
  readonly filesystem: ScaffoldFilesystem;
  readonly ownerAuthority: ScaffoldOwnerAuthority;
  readonly ignoreVerifier?: ScaffoldIgnoreVerifier;
  readonly journal: ScaffoldJournal;
  readonly lock: ScaffoldLock;
  /** Test seam; see `ScaffoldInterruptionHooks`. */
  readonly interruptions?: ScaffoldInterruptionHooks;
}

export interface ScaffoldRollbackRequest {
  readonly plan: ScaffoldPlan;
  readonly resolver: ScaffoldProjectResolver;
  readonly filesystem: ScaffoldFilesystem;
  readonly ownerAuthority: ScaffoldOwnerAuthority;
  readonly journal: ScaffoldJournal;
  readonly lock: ScaffoldLock;
}

export interface ScaffoldConflictReport {
  readonly path: string;
  readonly reason: 'identity-mismatch' | 'bytes-mismatch' | 'not-empty' | 'io-error';
}

export interface ScaffoldApplyResult {
  readonly code: ScaffoldApplyCode;
  readonly planFingerprint: string;
  readonly transactionId: string;
  readonly createdFiles: number;
  readonly createdDirectories: number;
  readonly resumed: boolean;
  readonly rolledBack: boolean;
  readonly conflicts: readonly ScaffoldConflictReport[];
  readonly journal: readonly ScaffoldJournalRecord[];
  readonly reason?: ScaffoldPlanFailureReason;
  readonly message: string;
}

export interface ScaffoldRollbackResult {
  readonly code: ScaffoldRollbackCode;
  readonly planFingerprint: string;
  readonly transactionId: string;
  readonly removedFiles: number;
  readonly removedDirectories: number;
  readonly conflicts: readonly ScaffoldConflictReport[];
  readonly journal: readonly ScaffoldJournalRecord[];
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Default project scaffold template (DESIGN.md §5)
// ---------------------------------------------------------------------------

const DEFAULT_TEMPLATE_FILES: readonly ScaffoldTemplateFile[] = [
  { path: 'README.md', content: '# Project\n\nCreated from the OABC project scaffold.\n' },
  { path: 'Startup.md', content: '# Startup\n\nRead AGENTS.md and .Project/Context.md before work.\n' },
  { path: 'AGENTS.md', role: 'orca-adapter', content: '# Agent adapter\n\nRead the Orca-managed project context index.\n' },
  { path: 'CLAUDE.md', role: 'orca-adapter', content: '# Agent adapter\n\nSee AGENTS.md.\n' },
  { path: '.Project/Context.md', content: '# Context\n\nPublic, shareable project context only.\n' },
  { path: '.Project/Decisions.md', content: '# Decisions\n\n' },
  { path: '.AI/.Skills/orca-console/SKILL.md', content: '# Project skill\n\nProject-local guidance.\n' },
  { path: 'docs/handbook/README.md', content: '# Handbook\n\nProject handbook index.\n' },
];

export const PROJECT_SCAFFOLD_TEMPLATE: ScaffoldTemplate = Object.freeze({
  schemaVersion: 1 as const,
  id: 'project-scaffold',
  version: '1.0.0',
  directories: Object.freeze([
    'src',
    'tests',
    'docs/handbook',
    '.AI/.Skills/orca-console',
    '.Project',
    '.Project/local',
    'data',
    'jobs/active',
    'jobs/archive',
    SCAFFOLD_BACKUP_DIRECTORY,
  ]),
  files: Object.freeze(DEFAULT_TEMPLATE_FILES.map((file) => Object.freeze({ ...file }))),
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function planFailure(reason: ScaffoldPlanFailureReason, message: string): ScaffoldPlanFailureShape {
  return { ok: false, reason, message };
}

function normalizePathForComparison(value: string): string {
  return path.resolve(value);
}

function aliasSetDigest(values: readonly string[]): string {
  return sha256Hex(stableStringify([...values].map(portablePathAliasKey).sort()));
}

function isAliasPrefixOf(parentAlias: string, childAlias: string): boolean {
  return childAlias === parentAlias || childAlias.startsWith(`${parentAlias}/`);
}

function ancestorsOf(relativePath: string): string[] {
  const segments = relativePath.split('/');
  const output: string[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    output.push(segments.slice(0, index).join('/'));
  }
  return output;
}

interface ScaffoldPlanFailureShape {
  readonly ok: false;
  readonly reason: ScaffoldPlanFailureReason;
  readonly message: string;
}

interface NormalizedTemplate {
  readonly ok: true;
  readonly template: ScaffoldTemplate;
  readonly digest: string;
}

interface ValidatedRoots {
  readonly ok: true;
  readonly roots: string[];
}

function normalizeTemplate(raw: ScaffoldTemplate): NormalizedTemplate | ScaffoldPlanFailureShape {
  if (!isPlainObject(raw)) return planFailure('invalid-template', 'template must be an object');
  if (raw.schemaVersion !== 1) return planFailure('invalid-template', 'template schemaVersion must be 1');
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
    return planFailure('invalid-template', 'template id is invalid');
  }
  if (typeof raw.version !== 'string' || !VERSION_PATTERN.test(raw.version)) {
    return planFailure('invalid-template', 'template version is invalid');
  }
  if (!Array.isArray(raw.directories) || raw.directories.length > SCAFFOLD_MAX_DIRECTORIES) {
    return planFailure('invalid-template', 'template directories are invalid');
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > SCAFFOLD_MAX_FILES) {
    return planFailure('invalid-template', 'template files are invalid');
  }

  const directories: string[] = [];
  const directoryAliases = new Set<string>();
  for (const value of raw.directories) {
    const parsed = validatePortableRelativePath(value);
    if (!parsed.ok) return planFailure('invalid-template', `template directory is invalid: ${parsed.reason}`);
    const alias = portablePathAliasKey(parsed.path);
    if (directoryAliases.has(alias)) return planFailure('template-collision', 'template contains a duplicate directory');
    directoryAliases.add(alias);
    directories.push(parsed.path);
  }
  directories.sort();

  const files: ScaffoldTemplateFile[] = [];
  const fileAliases = new Set<string>();
  const allFileAliases: string[] = [];
  let totalBytes = 0;
  for (const rawFile of raw.files) {
    if (!isPlainObject(rawFile)) return planFailure('invalid-template', 'template file entry is invalid');
    const parsedPath = validatePortableRelativePath(rawFile.path);
    if (!parsedPath.ok) return planFailure('invalid-template', `template file path is invalid: ${parsedPath.reason}`);
    if (typeof rawFile.content !== 'string') return planFailure('invalid-template', 'template file content must be text');
    const role: 'scaffold' | 'orca-adapter' = rawFile.role === undefined ? 'scaffold' : rawFile.role as 'scaffold' | 'orca-adapter';
    if (role !== 'scaffold' && role !== 'orca-adapter') {
      return planFailure('invalid-template', 'template file role is invalid');
    }
    const bytes = Buffer.byteLength(rawFile.content, 'utf8');
    if (bytes > SCAFFOLD_MAX_FILE_BYTES) return planFailure('template-too-large', 'template file is too large');
    totalBytes += bytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > SCAFFOLD_MAX_TOTAL_BYTES) {
      return planFailure('template-too-large', 'template is too large');
    }
    const alias = portablePathAliasKey(parsedPath.path);
    if (fileAliases.has(alias)) return planFailure('template-collision', 'template contains a duplicate file');
    if (directoryAliases.has(alias)) return planFailure('template-collision', 'template path is both a file and a directory');
    fileAliases.add(alias);
    allFileAliases.push(alias);
    files.push(Object.freeze({ path: parsedPath.path, content: rawFile.content, role }));
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  // A file can never be an ancestor of another template path.
  for (const alias of allFileAliases) {
    for (const directoryAlias of directoryAliases) {
      if (isAliasPrefixOf(alias, directoryAlias)) {
        return planFailure('template-collision', 'template file is an ancestor of a template directory');
      }
    }
  }
  const prefixes = new Set<string>([...allFileAliases, ...directoryAliases]);
  for (const alias of prefixes) {
    let separator = alias.lastIndexOf('/');
    while (separator > 0) {
      const ancestor = alias.slice(0, separator);
      if (fileAliases.has(ancestor)) {
        return planFailure('template-collision', 'template file is an ancestor of another template path');
      }
      separator = ancestor.lastIndexOf('/');
    }
  }
  if (!directoryAliases.has(portablePathAliasKey(SCAFFOLD_BACKUP_DIRECTORY))) {
    return planFailure('backup-directory-missing', 'template must declare the backups directory');
  }

  const template: ScaffoldTemplate = Object.freeze({
    schemaVersion: 1 as const,
    id: raw.id,
    version: raw.version,
    directories: Object.freeze([...directories]),
    files: Object.freeze(files.map((file) => Object.freeze({ ...file }))),
  });
  const digest = sha256Hex(stableStringify({
    schemaVersion: template.schemaVersion,
    id: template.id,
    version: template.version,
    directories: template.directories,
    files: template.files.map((file) => ({ path: file.path, role: file.role, content: file.content })),
  }));
  return { ok: true, template, digest };
}

/**
 * Protected scaffold targets. The two Orca adapter files are allowed only when
 * the template explicitly declares them with `orca-adapter` at the project
 * root; everything else fails closed even in an absent tree.
 */
export function isProtectedScaffoldTarget(relativePath: string, role: 'scaffold' | 'orca-adapter' = 'scaffold'): boolean {
  const alias = portablePathAliasKey(relativePath);
  const segments = alias.split('/');
  for (const segment of segments) {
    if (ALWAYS_PROTECTED_SEGMENTS.has(segment)) return true;
  }
  const basename = segments[segments.length - 1] ?? '';
  if (ALWAYS_PROTECTED_BASENAMES.has(basename)) return true;
  if (basename.startsWith('.env.')) return true;
  const dot = basename.lastIndexOf('.');
  if (dot > 0 && PROTECTED_EXTENSIONS.has(basename.slice(dot))) return true;
  if (MANAGED_ADAPTER_BASENAMES.has(basename)) {
    return !(role === 'orca-adapter' && segments.length === 1);
  }
  // The backup root is a protected directory; the scaffold creates the
  // directory itself but never writes a payload file below it.
  if (segments.length > 1 && segments[0] === portablePathAliasKey(SCAFFOLD_BACKUP_DIRECTORY)) return true;
  return false;
}

function validateAllowedRoots(raw: readonly string[]): ValidatedRoots | ScaffoldPlanFailureShape {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    return planFailure('root-not-approved', 'approved roots are missing or invalid');
  }
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const inspected = inspectLocalPathSpelling(value);
    if (!inspected.ok) return planFailure('root-not-approved', 'approved root is not a local absolute path');
    const key = portablePathAliasKey(inspected.value.absolutePath);
    if (seen.has(key)) return planFailure('root-not-approved', 'approved roots contain a duplicate alias');
    seen.add(key);
    roots.push(inspected.value.absolutePath);
  }
  return { ok: true, roots };
}

function validateProtectedRoots(raw: readonly string[] | undefined): ValidatedRoots | ScaffoldPlanFailureShape {
  if (raw === undefined) return { ok: true, roots: [] };
  if (!Array.isArray(raw) || raw.length > 64) {
    return planFailure('protected-root-overlap', 'protected roots are invalid');
  }
  const roots: string[] = [];
  for (const value of raw) {
    const inspected = inspectLocalPathSpelling(value);
    if (!inspected.ok) return planFailure('protected-root-overlap', 'protected root is not a local absolute path');
    roots.push(inspected.value.absolutePath);
  }
  return { ok: true, roots };
}

async function verifyBackupIgnore(
  verifier: ScaffoldIgnoreVerifier | undefined,
  gitignoreText: string,
  overrides: readonly string[],
): Promise<ScaffoldIgnoreVerification> {
  if (!verifier || typeof verifier.id !== 'string' || verifier.id.length === 0 ||
      typeof verifier.prove !== 'function') {
    return {
      ok: false,
      reason: 'verification-unavailable',
      message: 'trusted Git-backed ignore verification is unavailable',
    };
  }
  let proof: ScaffoldIgnoreVerification;
  try {
    proof = await verifier.prove({
      directory: SCAFFOLD_BACKUP_DIRECTORY,
      requiredRule: SCAFFOLD_BACKUP_IGNORE_RULE,
      gitignoreText,
      overrides,
    });
  } catch {
    return { ok: false, reason: 'verification-failed', message: 'trusted ignore verification failed' };
  }
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reason: 'verification-failed', message: 'trusted ignore verification returned no proof' };
  }
  if (proof.ok !== true) {
    if (typeof proof.reason !== 'string' || typeof proof.message !== 'string' ||
        !IGNORE_FAILURE_REASONS.has(proof.reason)) {
      return { ok: false, reason: 'verification-failed', message: 'trusted ignore verification returned a malformed failure' };
    }
    if (proof.original !== undefined) {
      const original = proof.original;
      if (!isPlainObject(original) || typeof original.reason !== 'string' ||
          typeof original.message !== 'string' || !IGNORE_FAILURE_REASONS.has(original.reason)) {
        return {
          ok: false,
          reason: 'verification-failed',
          message: 'trusted ignore verification returned a malformed original failure',
        };
      }
    }
    return proof;
  }
  if (proof.matchingRule !== SCAFFOLD_BACKUP_IGNORE_RULE ||
      proof.verifier !== verifier.id || proof.verifier.length === 0) {
    return { ok: false, reason: 'verification-failed', message: 'trusted ignore proof is not the required rule' };
  }
  return proof;
}

function trackedBackupPaths(trackedPaths: readonly string[]): string[] {
  const backupAlias = portablePathAliasKey(SCAFFOLD_BACKUP_DIRECTORY);
  const output: string[] = [];
  for (const value of trackedPaths) {
    const parsed = validatePortableRelativePath(value);
    if (!parsed.ok) continue;
    const alias = portablePathAliasKey(parsed.path);
    if (alias === backupAlias || alias.startsWith(`${backupAlias}/`)) output.push(parsed.path);
  }
  return output;
}

function validateProject(project: ScaffoldProject): string | null {
  if (!isPlainObject(project)) return 'project resolution is invalid';
  if (typeof project.hostId !== 'string' || !ID_PATTERN.test(project.hostId)) return 'host id is invalid';
  if (typeof project.projectId !== 'string' || !ID_PATTERN.test(project.projectId)) return 'project id is invalid';
  if (typeof project.repoId !== 'string' || !ID_PATTERN.test(project.repoId)) return 'repo id is invalid';
  if (typeof project.root !== 'string') return 'project root is invalid';
  if (typeof project.rootIdentity !== 'string' || !project.rootIdentity) return 'root identity is invalid';
  if (typeof project.revision !== 'string' || !REVISION_PATTERN.test(project.revision)) return 'project revision is invalid';
  if (!Array.isArray(project.trackedPaths)) return 'tracked paths are invalid';
  if (project.isProjectRoot !== true) return 'resolved root is not a project root';
  if (project.isSystemRoot === true) return 'resolved root is a system root';
  if (project.isBotHome === true) return 'resolved root is a bot home';
  return null;
}

function buildDirectories(
  template: ScaffoldTemplate,
  root: string,
): { directories: ScaffoldPlanDirectory[]; requiredAliases: Set<string> } {
  const declared = new Set(template.directories.map(portablePathAliasKey));
  const aliases = new Map<string, ScaffoldPlanDirectory>();
  const add = (relativePath: string, isDeclared: boolean): void => {
    const alias = portablePathAliasKey(relativePath);
    const existing = aliases.get(alias);
    if (existing) {
      if (isDeclared && !existing.declared) {
        aliases.set(alias, Object.freeze({
          path: relativePath,
          absolutePath: path.join(root, ...relativePath.split('/')),
          declared: true,
        }));
      }
      return;
    }
    aliases.set(alias, Object.freeze({
      path: relativePath,
      absolutePath: path.join(root, ...relativePath.split('/')),
      declared: isDeclared,
    }));
  };
  for (const directory of template.directories) add(directory, true);
  for (const file of template.files) {
    for (const ancestor of ancestorsOf(file.path)) {
      add(ancestor, declared.has(portablePathAliasKey(ancestor)));
    }
  }
  const directories = [...aliases.values()].sort((left, right) => {
    const depth = left.path.split('/').length - right.path.split('/').length;
    if (depth !== 0) return depth;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
  return { directories, requiredAliases: new Set(directories.map((entry) => portablePathAliasKey(entry.path))) };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export async function createScaffoldPlan(request: ScaffoldPlanRequest): Promise<ScaffoldPlanResult> {
  if (!isPlainObject(request)) return planFailure('invalid-request', 'scaffold request is required');
  if (typeof request.hostId !== 'string' || !ID_PATTERN.test(request.hostId)) {
    return planFailure('invalid-request', 'host id is invalid');
  }
  if (typeof request.projectId !== 'string' || !ID_PATTERN.test(request.projectId)) {
    return planFailure('invalid-request', 'project id is invalid');
  }
  if (typeof request.repoId !== 'string' || !ID_PATTERN.test(request.repoId)) {
    return planFailure('invalid-request', 'repo id is invalid');
  }
  if (typeof request.ownerId !== 'string' || !OWNER_PATTERN.test(request.ownerId)) {
    return planFailure('invalid-request', 'owner id is invalid');
  }

  const normalized = normalizeTemplate(request.template);
  if (!normalized.ok) return normalized;
  const template = normalized.template;
  const templateDigest = normalized.digest;

  const approved = validateAllowedRoots(request.allowedRoots);
  if (!approved.ok) return approved;
  const protectedRoots = validateProtectedRoots(request.protectedRoots);
  if (!protectedRoots.ok) return protectedRoots;

  let resolved: ScaffoldResolveResult;
  try {
    resolved = await request.resolver.resolveProject({
      hostId: request.hostId,
      projectId: request.projectId,
      repoId: request.repoId,
    });
  } catch {
    return planFailure('project-unresolved', 'trusted project resolver failed');
  }
  if (!resolved.ok) {
    if (resolved.reason === 'permission-denied') return planFailure('permission-denied', 'project resolution was denied');
    if (resolved.reason === 'ambiguous') return planFailure('project-ambiguous', 'project resolution is ambiguous');
    if (resolved.reason === 'unsupported') return planFailure('project-unresolved', 'project resolution is unsupported');
    return planFailure('project-not-found', 'project was not found');
  }
  const project = resolved.project;
  const projectProblem = validateProject(project);
  if (projectProblem) return planFailure('project-unresolved', projectProblem);
  if (project.hostId !== request.hostId || project.projectId !== request.projectId || project.repoId !== request.repoId) {
    return planFailure('project-unresolved', 'resolved project identity differs from the request');
  }

  const rootSpelling = inspectLocalPathSpelling(project.root);
  if (!rootSpelling.ok) return planFailure('root-not-local', 'project root is not a local absolute path');
  const projectRoot = rootSpelling.value.absolutePath;
  if (!approved.roots.some((root) => isLexicallyContained(root, projectRoot))) {
    return planFailure('root-not-approved', 'project root is outside the approved roots');
  }
  for (const protectedRoot of protectedRoots.roots) {
    if (lexicalPathsOverlap(projectRoot, protectedRoot)) {
      return planFailure('protected-root-overlap', 'project root overlaps a protected root');
    }
  }

  const rootObservation = await request.filesystem.observeRoot(projectRoot);
  if (!rootObservation.ok) {
    if (rootObservation.reason === 'permission-denied') {
      return planFailure('root-permission-changed', 'project root cannot be read');
    }
    return planFailure('project-unresolved', 'project root cannot be inspected');
  }
  if (rootObservation.identity !== project.rootIdentity) {
    return planFailure('root-identity-mismatch', 'project root identity differs from the trusted resolver');
  }

  const built = buildDirectories(template, projectRoot);

  // Protected paths and template collisions in the final absolute tree.
  for (const directory of built.directories) {
    if (isProtectedScaffoldTarget(directory.path)) {
      return planFailure('protected-target', 'template contains a protected directory target');
    }
    for (const protectedRoot of protectedRoots.roots) {
      if (lexicalPathsOverlap(directory.absolutePath, protectedRoot)) {
        return planFailure('protected-root-overlap', 'template directory overlaps a protected root');
      }
    }
  }

  const files: ScaffoldPlanFile[] = [];
  for (const file of template.files) {
    if (isProtectedScaffoldTarget(file.path, file.role)) {
      return planFailure('protected-target', 'template contains a protected file target');
    }
    const absolutePath = path.join(projectRoot, ...file.path.split('/'));
    const spelling = inspectLocalPathSpelling(absolutePath);
    if (!spelling.ok || !isLexicallyContained(projectRoot, spelling.value.absolutePath)) {
      return planFailure('unsafe-path', 'template file escapes the project root');
    }
    for (const protectedRoot of protectedRoots.roots) {
      if (lexicalPathsOverlap(absolutePath, protectedRoot)) {
        return planFailure('protected-root-overlap', 'template file overlaps a protected root');
      }
    }
    const bytes = Buffer.byteLength(file.content, 'utf8');
    files.push(Object.freeze({
      path: file.path,
      absolutePath,
      bytes,
      sha256: sha256Hex(Buffer.from(file.content, 'utf8')),
      content: file.content,
      role: file.role ?? 'scaffold',
    }));
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  // --- effective backup ignore and tracked status --------------------------
  const gitignorePath = path.join(projectRoot, '.gitignore');
  const gitignore = await request.filesystem.readText(gitignorePath);
  if (!gitignore.ok) {
    if (gitignore.reason === 'permission-denied') {
      return planFailure('backup-ignore-missing', 'project .gitignore cannot be read');
    }
    return planFailure('backup-ignore-missing', 'project must have a readable .gitignore');
  }
  const overrides = Array.isArray(project.ignoreOverrides) ? [...project.ignoreOverrides] : [];
  const ignore = await verifyBackupIgnore(request.ignoreVerifier, gitignore.content, overrides);
  if (!ignore.ok) {
    return planFailure('backup-ignore-not-effective', ignore.message);
  }
  const tracked = trackedBackupPaths(project.trackedPaths);
  if (tracked.length > 0) {
    return planFailure('backup-tracked', 'backup paths are still tracked by Git');
  }

  // --- exact target inspection --------------------------------------------
  const collisions: ScaffoldCollision[] = [];
  const seenTargets = new Set<string>();
  const inspectParentAliases = async (relativePath: string): Promise<ScaffoldPlanResult | null> => {
    const segments = relativePath.split('/');
    let current = projectRoot;
    for (let index = 0; index < segments.length; index += 1) {
      const listing = await request.filesystem.listDirectory(current);
      if (!listing.ok) {
        // Missing components are exactly what create-only apply is meant to
        // create; stop alias inspection at the first missing level.
        if (listing.reason === 'missing') return null;
        if (listing.reason === 'not-directory') {
          return planFailure('ancestor-not-directory', 'project path component is not a directory');
        }
        return planFailure('unsafe-path', 'project directory cannot be listed safely');
      }
      const expected = segments[index];
      const expectedAlias = portablePathAliasKey(expected);
      for (const name of listing.names) {
        if (portablePathAliasKey(name) === expectedAlias && name !== expected) {
          return planFailure('unsafe-path', 'target path is a case/Unicode alias of an existing name');
        }
      }
      current = path.join(current, expected);
    }
    return null;
  };

  const inspectTarget = async (
    relativePath: string,
    kind: 'file' | 'directory',
  ): Promise<ScaffoldPlanResult | null> => {
    const alias = portablePathAliasKey(relativePath);
    if (seenTargets.has(alias)) return planFailure('template-collision', 'target paths contain a duplicate alias');
    seenTargets.add(alias);

    const ancestors = ancestorsOf(relativePath);
    let current = projectRoot;
    for (const ancestor of ancestors) {
      const absolute = path.join(projectRoot, ...ancestor.split('/'));
      const observed = await request.filesystem.observe(absolute);
      if (!observed.ok) {
        if (observed.reason === 'permission-denied') return planFailure('root-permission-changed', 'ancestor cannot be read');
        return planFailure('unsafe-path', 'ancestor cannot be inspected');
      }
      if (observed.object) {
        if (observed.object.link || observed.object.reparse) {
          return planFailure('unsafe-path', 'ancestor is a link, junction or reparse point');
        }
        if ((observed.object.hardLinks ?? 0) > 1) {
          return planFailure('unsafe-path', 'ancestor is hard-linked');
        }
        if (observed.object.kind !== 'directory') {
          return planFailure('ancestor-not-directory', 'ancestor is not a plain directory');
        }
      }
      current = absolute;
    }
    // Every parent directory is already required to be a plain directory.
    void current;

    const absolutePath = path.join(projectRoot, ...relativePath.split('/'));
    const observed = await request.filesystem.observe(absolutePath);
    if (!observed.ok) {
      if (observed.reason === 'permission-denied') return planFailure('root-permission-changed', 'target cannot be read');
      return planFailure('unsafe-path', 'target cannot be inspected');
    }
    if (!observed.object) return null;
    if (observed.object.link || observed.object.reparse) {
      return planFailure('unsafe-path', 'target is a link, junction or reparse point');
    }
    if ((observed.object.hardLinks ?? 0) > 1) {
      return planFailure('unsafe-path', 'target is hard-linked');
    }
    if (observed.object.kind !== kind) {
      collisions.push(Object.freeze({
        path: relativePath,
        kind: observed.object.kind,
        identity: observed.object.identity,
        ...(observed.object.sha256 === undefined ? {} : { sha256: observed.object.sha256 }),
      }));
      return null;
    }
    collisions.push(Object.freeze({
      path: relativePath,
      kind: observed.object.kind,
      identity: observed.object.identity,
      ...(observed.object.sha256 === undefined ? {} : { sha256: observed.object.sha256 }),
    }));
    return null;
  };

  for (const directory of built.directories) {
    const parentAliasProblem = await inspectParentAliases(directory.path);
    if (parentAliasProblem) return parentAliasProblem;
    if (!directory.declared) continue;
    const problem = await inspectTarget(directory.path, 'directory');
    if (problem) return problem;
  }
  for (const file of files) {
    const parentAliasProblem = await inspectParentAliases(file.path);
    if (parentAliasProblem) return parentAliasProblem;
    const problem = await inspectTarget(file.path, 'file');
    if (problem) return problem;
  }

  // --- plan and deterministic binding -------------------------------------
  const now = request.ownerAuthority.now();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) return planFailure('invalid-request', 'trusted clock returned an invalid time');
  const ttl = request.planTtlMs === undefined ? SCAFFOLD_DEFAULT_PLAN_TTL_MS : request.planTtlMs;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > SCAFFOLD_MAX_PLAN_TTL_MS) {
    return planFailure('invalid-request', 'plan lifetime is invalid');
  }
  const expiresAt = new Date(nowMs + ttl).toISOString();
  const createdAt = new Date(nowMs).toISOString();

  const base = {
    schemaVersion: SCAFFOLD_PLAN_SCHEMA_VERSION as 1,
    hostId: project.hostId,
    projectId: project.projectId,
    repoId: project.repoId,
    ownerId: request.ownerId,
    projectRoot,
    rootIdentity: project.rootIdentity,
    rootVolumeId: rootObservation.volumeId,
    rootRevision: project.revision,
    template: { id: template.id, version: template.version, digest: templateDigest },
    files: files.map((file) => ({
      path: file.path,
      // The absolute destination apply will use is part of the confirmed plan.
      // A cloned plan that keeps the fingerprint while changing this target is
      // rejected before any provider effect.
      absolutePath: file.absolutePath,
      bytes: file.bytes,
      sha256: file.sha256,
      role: file.role,
    })),
    directories: built.directories.map((directory) => ({
      path: directory.path,
      absolutePath: directory.absolutePath,
      declared: directory.declared,
    })),
    collisions: collisions.map((collision) => ({
      path: collision.path,
      kind: collision.kind,
      identity: collision.identity,
      ...(collision.sha256 === undefined ? {} : { sha256: collision.sha256 }),
    })),
    ignoreChanges: [{ path: '.gitignore', kind: 'none' as const, matchingRule: ignore.matchingRule }],
    backupIgnore: {
      directory: SCAFFOLD_BACKUP_DIRECTORY,
      requiredRule: SCAFFOLD_BACKUP_IGNORE_RULE,
      effective: true as const,
      gitignorePath,
      gitignoreSha256: gitignore.sha256,
      gitignoreIdentity: gitignore.identity,
      matchingRule: ignore.matchingRule,
      verifier: ignore.verifier,
      overrideDigest: aliasSetDigest(overrides),
      trackedPathsDigest: aliasSetDigest(tracked),
    },
    createdAt,
    expiresAt,
  };
  const fingerprint = sha256Hex(stableStringify(base));
  const planId = `scaffold-${fingerprint.slice(0, 16)}`;

  const plan: ScaffoldPlan = Object.freeze({
    schemaVersion: SCAFFOLD_PLAN_SCHEMA_VERSION,
    planId,
    hostId: base.hostId,
    projectId: base.projectId,
    repoId: base.repoId,
    ownerId: base.ownerId,
    projectRoot,
    rootIdentity: project.rootIdentity,
    rootVolumeId: rootObservation.volumeId,
    rootRevision: project.revision,
    template: Object.freeze(base.template),
    files: Object.freeze(files),
    directories: Object.freeze(built.directories),
    collisions: Object.freeze(collisions),
    ignoreChanges: Object.freeze([Object.freeze({
      path: '.gitignore',
      kind: 'none' as const,
      matchingRule: ignore.matchingRule,
    })]),
    backupIgnore: Object.freeze({
      directory: SCAFFOLD_BACKUP_DIRECTORY,
      requiredRule: SCAFFOLD_BACKUP_IGNORE_RULE,
      effective: true,
      gitignorePath,
      gitignoreSha256: gitignore.sha256,
      gitignoreIdentity: gitignore.identity,
      matchingRule: ignore.matchingRule,
      verifier: ignore.verifier,
      overrideDigest: aliasSetDigest(overrides),
      trackedPathsDigest: aliasSetDigest(tracked),
    }),
    createdAt,
    expiresAt,
    fingerprint,
    requiresOwnerConfirm: true,
    capability: SCAFFOLD_APPLY_CAPABILITY,
  });
  return { ok: true, plan };
}

// ---------------------------------------------------------------------------
// Plan binding and confirmation
// ---------------------------------------------------------------------------

export function computeScaffoldPlanFingerprint(plan: ScaffoldPlan): string {
  const base = {
    schemaVersion: plan.schemaVersion,
    hostId: plan.hostId,
    projectId: plan.projectId,
    repoId: plan.repoId,
    ownerId: plan.ownerId,
    projectRoot: plan.projectRoot,
    rootIdentity: plan.rootIdentity,
    rootVolumeId: plan.rootVolumeId,
    rootRevision: plan.rootRevision,
    template: {
      id: plan.template.id,
      version: plan.template.version,
      digest: plan.template.digest,
    },
    files: plan.files.map((file) => ({
      path: file.path,
      // Bound at preview time and re-derived only from the plan object here:
      // apply preflight, creation, staging, publication and readback all use
      // this same absolute target, so a changed destination invalidates the
      // fingerprint before the first provider call.
      absolutePath: file.absolutePath,
      bytes: file.bytes,
      sha256: file.sha256,
      role: file.role,
    })),
    directories: plan.directories.map((directory) => ({
      path: directory.path,
      absolutePath: directory.absolutePath,
      declared: directory.declared,
    })),
    collisions: plan.collisions.map((collision) => ({
      path: collision.path,
      kind: collision.kind,
      identity: collision.identity,
      ...(collision.sha256 === undefined ? {} : { sha256: collision.sha256 }),
    })),
    ignoreChanges: plan.ignoreChanges,
    backupIgnore: plan.backupIgnore,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
  };
  return sha256Hex(stableStringify(base));
}

export function scaffoldTransactionId(plan: ScaffoldPlan): string {
  return `scaffold-tx-${sha256Hex(`scaffold-tx:${plan.fingerprint}`).slice(0, 32)}`;
}

/**
 * Deterministic stage reservation id, derived from the operation, target path
 * and expected content hash. Determinism makes a retry of the same transaction
 * reuse the same reservation instead of creating a second staged object.
 * `attempt` is greater than zero only after a previous reservation for the path
 * was released, so the new reservation cannot collide with the released id.
 */
export function scaffoldStageReservationId(
  transactionId: string,
  relativePath: string,
  sha256: string,
  attempt = 0,
): string {
  const retrySuffix = attempt > 0 ? `:retry:${attempt}` : '';
  return `stage-res-${sha256Hex(`stage-reservation:${transactionId}:${relativePath}:${sha256}${retrySuffix}`).slice(0, 32)}`;
}

export function scaffoldConfirmationDigest(confirmation: ScaffoldOwnerConfirmation): string {
  return sha256Hex(stableStringify({
    kind: confirmation.kind,
    ownerId: confirmation.ownerId,
    hostId: confirmation.hostId,
    projectId: confirmation.projectId,
    repoId: confirmation.repoId,
    revision: confirmation.revision,
    rootIdentity: confirmation.rootIdentity,
    templateDigest: confirmation.templateDigest,
    planFingerprint: confirmation.planFingerprint,
    nonce: confirmation.nonce,
    issuedAt: confirmation.issuedAt,
    expiresAt: confirmation.expiresAt,
  }));
}

function validatePlanShape(plan: ScaffoldPlan): string | null {
  if (!isPlainObject(plan)) return 'plan is missing';
  if (plan.schemaVersion !== 1) return 'plan schema is unsupported';
  if (typeof plan.fingerprint !== 'string' || !HASH_PATTERN.test(plan.fingerprint)) return 'plan fingerprint is invalid';
  if (plan.capability !== SCAFFOLD_APPLY_CAPABILITY) return 'plan capability is not off';
  if (plan.requiresOwnerConfirm !== true) return 'plan does not require owner confirmation';
  if (typeof plan.projectRoot !== 'string') return 'plan root is invalid';
  if (!Array.isArray(plan.files) || !Array.isArray(plan.directories)) return 'plan paths are invalid';
  for (const file of plan.files) {
    if (typeof file.path !== 'string' || typeof file.content !== 'string' || typeof file.sha256 !== 'string') {
      return 'plan file is invalid';
    }
  }
  return null;
}

function confirmationMismatch(
  plan: ScaffoldPlan,
  confirmation: ScaffoldOwnerConfirmation,
): string | null {
  if (!isPlainObject(confirmation)) return 'confirmation is missing';
  if (confirmation.kind !== 'scaffold-owner-confirmation') return 'confirmation kind is invalid';
  if (confirmation.ownerId !== plan.ownerId) return 'confirmation owner differs from the plan owner';
  if (confirmation.hostId !== plan.hostId) return 'confirmation host differs from the plan host';
  if (confirmation.projectId !== plan.projectId) return 'confirmation project differs from the plan project';
  if (confirmation.repoId !== plan.repoId) return 'confirmation repo differs from the plan repo';
  if (confirmation.revision !== plan.rootRevision) return 'confirmation revision differs from the plan revision';
  if (confirmation.rootIdentity !== plan.rootIdentity) return 'confirmation root differs from the plan root';
  if (confirmation.templateDigest !== plan.template.digest) return 'confirmation template differs from the plan';
  if (confirmation.planFingerprint !== plan.fingerprint) return 'confirmation is not bound to the plan fingerprint';
  if (typeof confirmation.nonce !== 'string' || !NONCE_PATTERN.test(confirmation.nonce)) {
    return 'confirmation nonce is invalid';
  }
  return null;
}

function isTerminal(records: readonly ScaffoldJournalRecord[]): ScaffoldJournalKind | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const kind = records[index].kind;
    if (kind === 'commit' || kind === 'rolled-back' || kind === 'rollback-conflict') return kind;
  }
  return null;
}

function latestCreatedRecords(records: readonly ScaffoldJournalRecord[]): Map<string, ScaffoldJournalRecord> {
  const output = new Map<string, ScaffoldJournalRecord>();
  for (const record of records) {
    if ((record.kind === 'created-file' || record.kind === 'created-directory') && record.path) {
      output.set(record.path, record);
    }
  }
  return output;
}

function hasIntent(records: readonly ScaffoldJournalRecord[], kind: ScaffoldJournalKind, relativePath: string): ScaffoldJournalRecord | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record.kind === kind && record.path === relativePath) return record;
  }
  return null;
}

interface StageReservationRecord {
  readonly path: string;
  readonly reservationId: string;
  readonly sha256: string;
  readonly bytes?: number;
}

/** Latest durable stage reservation for a planned path, if one survived. */
function latestStageReservation(
  records: readonly ScaffoldJournalRecord[],
  relativePath: string,
): StageReservationRecord | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record.kind !== 'stage-reservation') continue;
    if (record.path !== relativePath) continue;
    if (!record.reservationId || !record.sha256) continue;
    return {
      path: record.path,
      reservationId: record.reservationId,
      sha256: record.sha256,
      ...(record.bytes === undefined ? {} : { bytes: record.bytes }),
    };
  }
  return null;
}

function isStageReleased(records: readonly ScaffoldJournalRecord[], reservationId: string): boolean {
  return records.some((record) => record.kind === 'released-stage' && record.reservationId === reservationId);
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

interface UnrecordedEffect {
  readonly kind: 'file' | 'directory';
  readonly path: string;
  readonly identity: string;
  readonly sha256?: string;
}

interface ApplyContext {
  readonly plan: ScaffoldPlan;
  readonly transactionId: string;
  readonly request: ScaffoldApplyRequest;
  readonly now: string;
  readonly records: ScaffoldJournalRecord[];
  /**
   * Objects this invocation created whose created-identity append failed. The
   * identity is known in memory, so rollback can still prove ownership.
   */
  readonly unrecorded: UnrecordedEffect[];
  /**
   * Objects whose ownership cannot be proven (for example an existing directory
   * with an intent but no recorded identity, or a publish that did not preserve
   * the staged identity). They are surfaced as conflicts, never removed.
   */
  readonly unowned: Map<string, ScaffoldConflictReport['reason']>;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Internal signal for a simulated process death. It is never converted into a
 * rollback: the invocation stops with the durable journal exactly as a real
 * crash would leave it.
 */
type ScaffoldInterruptionPhase =
  | 'after-reservation'
  | 'before-stage-return'
  | 'after-stage-identity'
  | 'after-intent-file'
  | 'after-published'
  | 'after-created-file';

class ScaffoldInterruptionSignal extends Error {
  constructor(
    readonly phase: ScaffoldInterruptionPhase,
    readonly point: ScaffoldInterruptionPoint,
    cause: unknown,
  ) {
    super(`simulated process interruption (${phase}) for ${point.path}: ${errorText(cause)}`);
    this.name = 'ScaffoldInterruptionSignal';
  }
}

function fireInterruptionHook(
  hook: ((point: ScaffoldInterruptionPoint) => void) | undefined,
  phase: ScaffoldInterruptionPhase,
  point: ScaffoldInterruptionPoint,
): void {
  if (!hook) return;
  try {
    hook(point);
  } catch (error) {
    throw new ScaffoldInterruptionSignal(phase, point, error);
  }
}

async function appendRecord(
  context: ApplyContext,
  kind: ScaffoldJournalKind,
  fields: Omit<ScaffoldJournalAppend, 'transactionId' | 'planFingerprint' | 'kind' | 'at'> = {},
): Promise<void> {
  const record = await context.request.journal.append({
    transactionId: context.transactionId,
    planFingerprint: context.plan.fingerprint,
    kind,
    at: context.request.ownerAuthority.now(),
    ...fields,
  });
  context.records.push(record);
}

async function inspectObservedUnsafe(
  filesystem: ScaffoldFilesystem,
  absolutePath: string,
): Promise<{ problem: 'permission' | 'unsafe' | 'not-directory' | null; object: ScaffoldObjectObservation | null }> {
  const observed = await filesystem.observe(absolutePath);
  if (!observed.ok) {
    return { problem: observed.reason === 'permission-denied' ? 'permission' : 'unsafe', object: null };
  }
  const object = observed.object;
  if (!object) return { problem: null, object: null };
  if (object.link || object.reparse || (object.hardLinks ?? 0) > 1) return { problem: 'unsafe', object };
  if (object.kind !== 'directory') return { problem: 'not-directory', object };
  return { problem: null, object };
}

async function preflightApply(
  context: ApplyContext,
): Promise<{ ok: true; project: ScaffoldProject } | { ok: false; reason: ScaffoldPlanFailureReason; message: string }> {
  const { plan, request } = context;

  // Trusted resolver must return the exact bound project, root and revision.
  let resolved: ScaffoldResolveResult;
  try {
    resolved = await request.resolver.resolveProject({
      hostId: plan.hostId,
      projectId: plan.projectId,
      repoId: plan.repoId,
    });
  } catch {
    return { ok: false, reason: 'project-unresolved', message: 'trusted project resolver failed' };
  }
  if (!resolved.ok) {
    if (resolved.reason === 'permission-denied') {
      return { ok: false, reason: 'permission-denied', message: 'project resolution was denied' };
    }
    return { ok: false, reason: 'revision-mismatch', message: 'project can no longer be resolved' };
  }
  const project = resolved.project;
  const projectProblem = validateProject(project);
  if (projectProblem) return { ok: false, reason: 'project-unresolved', message: projectProblem };
  if (project.hostId !== plan.hostId || project.projectId !== plan.projectId || project.repoId !== plan.repoId) {
    return { ok: false, reason: 'revision-mismatch', message: 'resolved project identity changed' };
  }
  if (normalizePathForComparison(project.root) !== normalizePathForComparison(plan.projectRoot)) {
    return { ok: false, reason: 'root-identity-mismatch', message: 'project root changed' };
  }
  if (project.rootIdentity !== plan.rootIdentity) {
    return { ok: false, reason: 'root-identity-mismatch', message: 'project root identity changed' };
  }
  if (project.revision !== plan.rootRevision) {
    return { ok: false, reason: 'revision-mismatch', message: 'project revision changed' };
  }

  const root = await request.filesystem.observeRoot(plan.projectRoot);
  if (!root.ok) {
    if (root.reason === 'permission-denied') {
      return { ok: false, reason: 'root-permission-changed', message: 'project root permission changed' };
    }
    return { ok: false, reason: 'project-unresolved', message: 'project root cannot be inspected' };
  }
  if (root.identity !== plan.rootIdentity || root.volumeId !== plan.rootVolumeId) {
    return { ok: false, reason: 'root-identity-mismatch', message: 'project root identity or volume changed' };
  }

  // Recheck effective ignore and tracked backups under the lock.
  const gitignore = await request.filesystem.readText(plan.backupIgnore.gitignorePath);
  if (!gitignore.ok) {
    return { ok: false, reason: 'backup-ignore-missing', message: 'project .gitignore cannot be read' };
  }
  if (gitignore.sha256 !== plan.backupIgnore.gitignoreSha256) {
    return { ok: false, reason: 'backup-ignore-not-effective', message: '.gitignore changed since preview' };
  }
  if (gitignore.identity !== plan.backupIgnore.gitignoreIdentity) {
    return { ok: false, reason: 'backup-ignore-not-effective', message: '.gitignore identity changed since preview' };
  }
  const overrides = Array.isArray(project.ignoreOverrides) ? [...project.ignoreOverrides] : [];
  if (aliasSetDigest(overrides) !== plan.backupIgnore.overrideDigest) {
    return { ok: false, reason: 'backup-ignore-not-effective', message: 'trusted ignore overrides changed' };
  }
  const ignore = await verifyBackupIgnore(request.ignoreVerifier, gitignore.content, overrides);
  if (!ignore.ok || ignore.matchingRule !== plan.backupIgnore.matchingRule ||
      ignore.verifier !== plan.backupIgnore.verifier) {
    return { ok: false, reason: 'backup-ignore-not-effective', message: 'backups/ ignore effectiveness changed' };
  }
  if (aliasSetDigest(trackedBackupPaths(project.trackedPaths)) !== plan.backupIgnore.trackedPathsDigest) {
    return { ok: false, reason: 'backup-tracked', message: 'tracked backup path set changed since preview' };
  }
  if (trackedBackupPaths(project.trackedPaths).length > 0) {
    return { ok: false, reason: 'backup-tracked', message: 'backup paths are tracked by Git' };
  }

  // Recheck every ancestor and target against the current journal state.
  const created = latestCreatedRecords(context.records);
  for (const directory of plan.directories) {
    for (const ancestor of ancestorsOf(directory.path)) {
      const absolute = path.join(plan.projectRoot, ...ancestor.split('/'));
      const inspected = await inspectObservedUnsafe(request.filesystem, absolute);
      if (inspected.problem === 'permission') {
        return { ok: false, reason: 'root-permission-changed', message: 'ancestor permission changed' };
      }
      if (inspected.problem === 'unsafe') {
        return { ok: false, reason: 'unsafe-path', message: 'ancestor is a link, reparse point or hard link' };
      }
      if (inspected.problem === 'not-directory') {
        return { ok: false, reason: 'ancestor-not-directory', message: 'ancestor is not a directory' };
      }
    }
    const observed = await request.filesystem.observe(directory.absolutePath);
    if (!observed.ok) {
      return {
        ok: false,
        reason: observed.reason === 'permission-denied' ? 'root-permission-changed' : 'unsafe-path',
        message: 'directory target cannot be inspected',
      };
    }
    if (!observed.object) continue;
    if (observed.object.link || observed.object.reparse) {
      context.unowned.set(directory.path, 'identity-mismatch');
      return { ok: false, reason: 'unsafe-path', message: 'directory target is a link or reparse point' };
    }
    if (observed.object.kind !== 'directory') {
      context.unowned.set(directory.path, 'identity-mismatch');
      return { ok: false, reason: 'ancestor-not-directory', message: 'directory target is not a directory' };
    }
    if (!directory.declared) continue;
    const record = created.get(directory.path);
    if (!record || record.kind !== 'created-directory' || record.identity !== observed.object.identity) {
      // An unrecorded existing directory (for example after an interrupted
      // create) cannot be proven ours, so it must be retained and surfaced
      // instead of being covered by a rollback claim.
      context.unowned.set(directory.path, 'identity-mismatch');
      return { ok: false, reason: 'collision', message: 'directory target appeared since preview' };
    }
  }
  for (const file of plan.files) {
    const observed = await request.filesystem.observe(file.absolutePath);
    if (!observed.ok) {
      return {
        ok: false,
        reason: observed.reason === 'permission-denied' ? 'root-permission-changed' : 'unsafe-path',
        message: 'file target cannot be inspected',
      };
    }
    if (!observed.object) continue;
    if (observed.object.link || observed.object.reparse) {
      context.unowned.set(file.path, 'identity-mismatch');
      return { ok: false, reason: 'unsafe-path', message: 'file target is a link or reparse point' };
    }
    if ((observed.object.hardLinks ?? 0) > 1) {
      context.unowned.set(file.path, 'identity-mismatch');
      return { ok: false, reason: 'unsafe-path', message: 'file target is hard-linked' };
    }
    const record = created.get(file.path);
    const intent = hasIntent(context.records, 'intent-file', file.path);
    const adopted = !record && intent && intent.stagedIdentity === observed.object.identity &&
      observed.object.kind === 'file' && observed.object.sha256 === file.sha256;
    const owned = record && record.kind === 'created-file' &&
      record.identity === observed.object.identity && record.sha256 === file.sha256;
    if (!adopted && !owned) {
      // The occupant cannot be proven to be this transaction's file.
      context.unowned.set(file.path, 'identity-mismatch');
      return { ok: false, reason: 'collision', message: 'file target appeared since preview' };
    }
  }
  return { ok: true, project };
}

interface RollbackOutcome {
  readonly removedFiles: number;
  readonly removedDirectories: number;
  readonly discardedStaged: number;
  readonly conflicts: readonly ScaffoldConflictReport[];
  /**
   * Non-null when a rollback journal append failed. The journal can no longer
   * prove the rollback outcome, so the caller reports recovery-required instead
   * of a completed rollback.
   */
  readonly journalFailure: string | null;
}

interface RemovalTarget {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly identity: string;
  readonly sha256?: string;
  /**
   * `unrecorded` targets were created by this invocation without a journal row.
   * `intent-published` targets have a durable publish intent but no persisted
   * `created-file` result (a death between publish and result persistence).
   */
  readonly source: 'created-file' | 'created-directory' | 'unrecorded' | 'intent-published';
}

/**
 * Reverse-order, identity-bound rollback.
 *
 * Durable stage reservations are resolved first by the provider (absent,
 * discarded or retained-and-reported), then every journaled created object and
 * every unrecorded but owned effect is visited deepest-first. Objects whose
 * identity, bytes or safety flags no longer match are retained and reported;
 * every journal append failure is captured and surfaced as recovery-required
 * rather than swallowed.
 */
async function performRollback(
  context: ApplyContext,
  detail: string,
): Promise<RollbackOutcome> {
  let journalFailure: string | null = null;
  const conflicts: ScaffoldConflictReport[] = [];
  let removedFiles = 0;
  let removedDirectories = 0;
  let discardedStaged = 0;

  const append = async (
    kind: ScaffoldJournalKind,
    fields: Omit<ScaffoldJournalAppend, 'transactionId' | 'planFingerprint' | 'kind' | 'at'> = {},
  ): Promise<void> => {
    try {
      await appendRecord(context, kind, fields);
    } catch (error) {
      if (journalFailure === null) journalFailure = errorText(error);
    }
  };
  const reportConflict = async (
    relativePath: string,
    reason: ScaffoldConflictReport['reason'],
    journalDetail: string,
  ): Promise<void> => {
    if (!conflicts.some((entry) => entry.path === relativePath && entry.reason === reason)) {
      conflicts.push({ path: relativePath, reason });
    }
    await append('rollback-conflict', { path: relativePath, detail: journalDetail });
  };
  const removeReason = (
    reason: 'identity-mismatch' | 'not-empty' | 'io-error',
  ): ScaffoldConflictReport['reason'] => (
    reason === 'not-empty' ? 'not-empty' : reason === 'identity-mismatch' ? 'identity-mismatch' : 'io-error'
  );

  await append('rollback-start', { detail });

  // Uncertain objects reported by the caller are never removed.
  for (const [relativePath, reason] of context.unowned) {
    await reportConflict(relativePath, reason, 'object ownership is uncertain');
  }

  // --- staged objects -------------------------------------------------------
  // Reservations are the durable handle. They are resolved even when the
  // creating process died before an object identity was returned or journaled,
  // and are journaled as `released-stage` so a retry is idempotent.
  const created = latestCreatedRecords(context.records);
  const createdFilePaths = new Set<string>();
  for (const record of created.values()) {
    if (record.kind === 'created-file' && record.path) createdFilePaths.add(record.path);
  }
  const unrecordedFilePaths = new Set(
    context.unrecorded.filter((effect) => effect.kind === 'file').map((effect) => effect.path),
  );
  const reservations: Array<{
    path: string;
    reservationId: string;
    sha256: string;
    bytes?: number;
    identity?: string;
  }> = [];
  const seenReservations = new Set<string>();
  for (let index = context.records.length - 1; index >= 0; index -= 1) {
    const record = context.records[index];
    if (record.kind !== 'stage-reservation') continue;
    if (!record.path || !record.reservationId || !record.sha256) continue;
    if (seenReservations.has(record.reservationId)) continue;
    seenReservations.add(record.reservationId);
    reservations.push({
      path: record.path,
      reservationId: record.reservationId,
      sha256: record.sha256,
      ...(record.bytes === undefined ? {} : { bytes: record.bytes }),
    });
  }
  // Defensive: an intent row that names a reservation but lost its matching
  // reservation row (journal corruption or a torn append) is still resolved
  // from the intent's own binding. Without a sha it cannot be proved, so it is
  // reported instead of being ignored.
  for (let index = context.records.length - 1; index >= 0; index -= 1) {
    const record = context.records[index];
    if (record.kind !== 'intent-file' || !record.path || !record.reservationId) continue;
    if (seenReservations.has(record.reservationId)) continue;
    if (!record.sha256) {
      await reportConflict(record.path, 'identity-mismatch', 'staged effect without a durable reservation');
      continue;
    }
    seenReservations.add(record.reservationId);
    reservations.push({
      path: record.path,
      reservationId: record.reservationId,
      sha256: record.sha256,
      ...(record.bytes === undefined ? {} : { bytes: record.bytes }),
    });
  }
  for (const reservation of reservations) {
    if (isStageReleased(context.records, reservation.reservationId)) continue;
    const intent = hasIntent(context.records, 'intent-file', reservation.path);
    const journaledIdentity = intent?.reservationId === reservation.reservationId
      ? intent.stagedIdentity
      : undefined;
    const absoluteTargetPath = path.join(context.plan.projectRoot, ...reservation.path.split('/'));
    let released: ScaffoldReleaseStageResult;
    try {
      released = await context.request.filesystem.releaseStageReservation({
        reservationId: reservation.reservationId,
        transactionId: context.transactionId,
        relativePath: reservation.path,
        targetPath: absoluteTargetPath,
        sha256: reservation.sha256,
        ...(reservation.bytes === undefined ? {} : { bytes: reservation.bytes }),
        ...(journaledIdentity === undefined ? {} : { identity: journaledIdentity }),
      });
    } catch (error) {
      await reportConflict(reservation.path, 'io-error', `stage reservation release threw: ${errorText(error)}`);
      continue;
    }
    if (!released.ok) {
      // A foreign, replaced, ambiguous or unprovable object is never removed:
      // it is retained and reported, so no result can claim a complete rollback.
      await reportConflict(
        reservation.path,
        released.reason === 'io-error' ? 'io-error' : 'identity-mismatch',
        `stage reservation retained: ${released.reason}: ${released.message}`,
      );
      continue;
    }
    if (released.state === 'discarded') discardedStaged += 1;
    await append('released-stage', {
      path: reservation.path,
      reservationId: reservation.reservationId,
      sha256: reservation.sha256,
      ...(released.state === 'discarded' ? { identity: released.identity } : {}),
      detail: released.state === 'discarded' ? 'staged object discarded' : 'stage reservation has no object',
    });
  }

  // Legacy identity-bound discard for journals written before reservations.
  const stagedTargets: Array<{ path: string; stagedId: string; identity: string }> = [];
  const seenStaged = new Set<string>();
  for (let index = context.records.length - 1; index >= 0; index -= 1) {
    const record = context.records[index];
    if (record.kind !== 'intent-file' || !record.path || !record.stagedId || !record.stagedIdentity) continue;
    if (record.reservationId) continue;
    if (createdFilePaths.has(record.path) || unrecordedFilePaths.has(record.path)) continue;
    if (seenStaged.has(record.stagedId)) continue;
    seenStaged.add(record.stagedId);
    stagedTargets.push({ path: record.path, stagedId: record.stagedId, identity: record.stagedIdentity });
  }
  for (const target of stagedTargets) {
    let discarded: ScaffoldRemoveResult;
    try {
      discarded = await context.request.filesystem.discardStagedFile({
        stagedId: target.stagedId,
        identity: target.identity,
      });
    } catch (error) {
      await reportConflict(target.path, 'io-error', `staged discard threw: ${errorText(error)}`);
      continue;
    }
    if (!discarded.ok) {
      await reportConflict(
        target.path,
        discarded.reason === 'identity-mismatch' ? 'identity-mismatch' : 'io-error',
        `staged object retained: ${discarded.reason}`,
      );
      continue;
    }
    if (discarded.removed) discardedStaged += 1;
    await append('discarded-staged', {
      path: target.path,
      identity: target.identity,
      stagedIdentity: target.identity,
      stagedId: target.stagedId,
      detail: discarded.removed ? 'staged object removed' : 'staged object already absent',
    });
  }

  // --- created and unrecorded objects, deepest first ------------------------
  const targets: RemovalTarget[] = [];
  const unrecordedPaths = new Set(context.unrecorded.map((effect) => effect.path));
  for (const record of [...created.values()].reverse()) {
    if (!record.path) continue;
    // A later unrecorded effect at the same path carries the newest identity
    // (for example a recreated directory); the stale journal row must not be
    // reported as a conflict for an object that is removed moments later.
    if (unrecordedPaths.has(record.path)) continue;
    if (record.kind === 'created-file') {
      targets.push({ path: record.path, kind: 'file', identity: record.identity ?? '', sha256: record.sha256, source: 'created-file' });
    } else if (record.kind === 'created-directory') {
      targets.push({ path: record.path, kind: 'directory', identity: record.identity ?? '', source: 'created-directory' });
    }
  }
  for (let index = context.unrecorded.length - 1; index >= 0; index -= 1) {
    const effect = context.unrecorded[index];
    targets.push({ path: effect.path, kind: effect.kind, identity: effect.identity, sha256: effect.sha256, source: 'unrecorded' });
  }

  // A publish can complete and its process die before the `created-file` result
  // row is persisted. The durable `intent-file` row carries the staged identity
  // and expected bytes, so a target that still matches both is provably ours and
  // is removed here; anything else at that path is retained and reported. This
  // is the only way an interrupted publish can avoid a false complete-rollback.
  const recordedPaths = new Set<string>([...created.keys(), ...unrecordedPaths]);
  const latestIntents = new Map<string, ScaffoldJournalRecord>();
  for (const record of context.records) {
    if (record.kind === 'intent-file' && record.path) latestIntents.set(record.path, record);
  }
  for (const [relativePath, intent] of latestIntents) {
    if (recordedPaths.has(relativePath)) continue;
    targets.push({
      path: relativePath,
      kind: 'file',
      identity: intent.stagedIdentity ?? '',
      sha256: intent.sha256,
      source: 'intent-published',
    });
  }

  const order = new Map<RemovalTarget, number>();
  targets.forEach((target, index) => order.set(target, index));
  targets.sort((left, right) => {
    const depth = right.path.split('/').length - left.path.split('/').length;
    if (depth !== 0) return depth;
    return (order.get(left) ?? 0) - (order.get(right) ?? 0);
  });

  for (const target of targets) {
    const absolutePath = path.join(context.plan.projectRoot, ...target.path.split('/'));
    let observed: ScaffoldObserveResult;
    try {
      observed = await context.request.filesystem.observe(absolutePath);
    } catch (error) {
      await reportConflict(target.path, 'io-error', `object could not be observed: ${errorText(error)}`);
      continue;
    }
    if (!observed.ok) {
      await reportConflict(target.path, 'io-error', 'object could not be observed');
      continue;
    }
    if (!observed.object) {
      await append(target.kind === 'file' ? 'removed-file' : 'removed-directory', {
        path: target.path,
        detail: target.source === 'unrecorded' ? 'unrecorded effect, already absent' : 'already absent',
      });
      continue;
    }
    if (target.kind === 'file') {
      const safe = observed.object.kind === 'file' && !observed.object.link && !observed.object.reparse &&
        (observed.object.hardLinks ?? 0) <= 1;
      const identityMatches = safe && observed.object.identity === target.identity;
      const bytesMatch = identityMatches && observed.object.sha256 === (target.sha256 ?? '');
      if (!identityMatches || !bytesMatch) {
        await reportConflict(
          target.path,
          identityMatches ? 'bytes-mismatch' : 'identity-mismatch',
          identityMatches ? 'file bytes changed' : 'file identity changed',
        );
        continue;
      }
      let removed: ScaffoldRemoveResult;
      try {
        removed = await context.request.filesystem.removeFile({
          path: absolutePath,
          identity: target.identity,
          sha256: target.sha256 ?? '',
        });
      } catch (error) {
        await reportConflict(target.path, 'io-error', `remove threw: ${errorText(error)}`);
        continue;
      }
      if (removed.ok) {
        removedFiles += 1;
        await append('removed-file', { path: target.path, identity: target.identity });
      } else {
        await reportConflict(target.path, removeReason(removed.reason), removed.reason);
      }
      continue;
    }
    const safe = observed.object.kind === 'directory' && !observed.object.link && !observed.object.reparse &&
      (observed.object.hardLinks ?? 0) <= 1;
    if (!safe || observed.object.identity !== target.identity) {
      await reportConflict(target.path, 'identity-mismatch', 'directory identity or safety flags changed');
      continue;
    }
    let removed: ScaffoldRemoveResult;
    try {
      removed = await context.request.filesystem.removeDirectory({
        path: absolutePath,
        identity: target.identity,
      });
    } catch (error) {
      await reportConflict(target.path, 'io-error', `remove threw: ${errorText(error)}`);
      continue;
    }
    if (removed.ok) {
      removedDirectories += 1;
      await append('removed-directory', { path: target.path, identity: target.identity });
    } else {
      await reportConflict(target.path, removeReason(removed.reason), removed.reason);
    }
  }
  return { removedFiles, removedDirectories, discardedStaged, conflicts, journalFailure };
}

/**
 * Turns a rollback outcome into a result. A journal that cannot prove the
 * outcome is always recovery-required; a rollback is only called complete when
 * every removal was journaled and the terminal `rolled-back` record persisted.
 */
async function finalizeApplyRollback(
  context: ApplyContext,
  outcome: RollbackOutcome,
  reason: ScaffoldPlanFailureReason,
  message: string,
  counters: { readonly createdFiles: number; readonly createdDirectories: number; readonly resumed: boolean },
): Promise<ScaffoldApplyResult> {
  const base = {
    planFingerprint: context.plan.fingerprint,
    transactionId: context.transactionId,
    createdFiles: counters.createdFiles,
    createdDirectories: counters.createdDirectories,
    resumed: counters.resumed,
  };
  if (outcome.journalFailure !== null) {
    return {
      ...base, code: 'RECOVERY_REQUIRED', rolledBack: false,
      conflicts: outcome.conflicts, journal: context.records, reason: 'journal-failed',
      message: `${message}; rollback could not be journaled durably (${outcome.journalFailure}), recovery is required`,
    };
  }
  if (outcome.conflicts.length > 0) {
    try {
      await appendRecord(context, 'rollback-conflict', { detail: message });
    } catch (error) {
      return {
        ...base, code: 'RECOVERY_REQUIRED', rolledBack: false,
        conflicts: outcome.conflicts, journal: context.records, reason: 'journal-failed',
        message: `${message}; the rollback conflict could not be journaled (${errorText(error)}), recovery is required`,
      };
    }
    return {
      ...base, code: 'ROLLBACK_CONFLICT', rolledBack: false,
      conflicts: outcome.conflicts, journal: context.records, reason, message,
    };
  }
  try {
    await appendRecord(context, 'rolled-back', { detail: message });
  } catch (error) {
    return {
      ...base, code: 'RECOVERY_REQUIRED', rolledBack: false,
      conflicts: [], journal: context.records, reason: 'journal-failed',
      message: `${message}; the terminal rollback record could not be persisted (${errorText(error)}), recovery is required`,
    };
  }
  return {
    ...base, code: 'FAILED_ROLLED_BACK', rolledBack: true,
    conflicts: [], journal: context.records, reason, message,
  };
}

export async function applyScaffold(request: ScaffoldApplyRequest): Promise<ScaffoldApplyResult> {
  const emptyJournal: readonly ScaffoldJournalRecord[] = [];
  if (!isPlainObject(request) || !isPlainObject(request.plan) || !isPlainObject(request.confirmation)) {
    return {
      code: 'PRECONDITION_FAILED',
      planFingerprint: '',
      transactionId: '',
      createdFiles: 0,
      createdDirectories: 0,
      resumed: false,
      rolledBack: false,
      conflicts: [],
      journal: emptyJournal,
      reason: 'plan-invalid',
      message: 'scaffold apply request is invalid',
    };
  }
  const plan = request.plan;
  const planProblem = validatePlanShape(plan);
  if (planProblem) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint ?? '', transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'plan-invalid', message: planProblem,
    };
  }
  if (computeScaffoldPlanFingerprint(plan) !== plan.fingerprint) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'plan-tampered', message: 'plan does not match its fingerprint',
    };
  }
  for (const file of plan.files) {
    if (sha256Hex(Buffer.from(file.content, 'utf8')) !== file.sha256 ||
        Buffer.byteLength(file.content, 'utf8') !== file.bytes) {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: emptyJournal, reason: 'plan-tampered', message: 'plan file bytes do not match the binding',
      };
    }
  }
  const mismatch = confirmationMismatch(plan, request.confirmation);
  if (mismatch) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'confirmation-mismatch', message: mismatch,
    };
  }
  const now = request.ownerAuthority.now();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'invalid-request', message: 'trusted clock returned an invalid time',
    };
  }
  if (nowMs >= Date.parse(plan.expiresAt)) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'plan-expired', message: 'plan has expired',
    };
  }
  if (nowMs >= Date.parse(request.confirmation.expiresAt)) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: '',
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'confirmation-expired', message: 'owner confirmation has expired',
    };
  }
  if (plan.collisions.length > 0) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: scaffoldTransactionId(plan),
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'collision', message: 'create-only apply is blocked by existing targets',
    };
  }

  const transactionId = scaffoldTransactionId(plan);
  let lease: ScaffoldLockLease;
  try {
    const acquired = await request.lock.acquire({
      hostId: plan.hostId,
      projectId: plan.projectId,
      root: plan.projectRoot,
      rootIdentity: plan.rootIdentity,
    });
    if ('contended' in acquired) {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: emptyJournal, reason: 'lock-contended', message: 'scaffold lock is contended',
      };
    }
    lease = acquired;
  } catch {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'lock-failed', message: 'scaffold lock could not be acquired',
    };
  }

  let context: ApplyContext | null = null;
  try {
    let records: readonly ScaffoldJournalRecord[] | null;
    try {
      records = await request.journal.read(transactionId);
    } catch {
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: emptyJournal, reason: 'journal-failed', message: 'journal cannot be read',
      };
    }
    const existing = records ? [...records] : [];
    const terminal = isTerminal(existing);
    if (terminal === 'commit' || terminal === 'rolled-back') {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: existing, reason: 'plan-replayed', message: 'plan was already consumed',
      };
    }
    if (terminal === 'rollback-conflict') {
      return {
        code: 'ROLLBACK_CONFLICT', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: existing.filter((record) => record.kind === 'rollback-conflict').map((record) => ({
          path: record.path ?? '',
          reason: 'identity-mismatch' as const,
        })),
        journal: existing, reason: 'plan-replayed', message: 'transaction previously ended in rollback conflict',
      };
    }
    const begin = existing.find((record) => record.kind === 'begin');
    if (begin && begin.detail !== scaffoldConfirmationDigest(request.confirmation)) {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: existing, reason: 'confirmation-replayed', message: 'confirmation does not match the open transaction',
      };
    }
    const resumed = Boolean(begin);

    context = {
      plan,
      transactionId,
      request,
      now,
      records: existing,
      unrecorded: [],
      unowned: new Map(),
    };

    if (existing.length === 0) {
      const consumed = await request.ownerAuthority.consume(request.confirmation, {
        ownerId: plan.ownerId,
        hostId: plan.hostId,
        projectId: plan.projectId,
        repoId: plan.repoId,
        revision: plan.rootRevision,
        rootIdentity: plan.rootIdentity,
        templateDigest: plan.template.digest,
        planFingerprint: plan.fingerprint,
        now,
      });
      if (!consumed.ok) {
        const reason = consumed.reason === 'expired' ? 'confirmation-expired'
          : consumed.reason === 'replayed' ? 'confirmation-replayed'
            : consumed.reason === 'mismatch' ? 'confirmation-mismatch' : 'confirmation-denied';
        return {
          code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
          createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
          conflicts: [], journal: emptyJournal, reason, message: 'owner confirmation was rejected',
        };
      }
    }

    const preflight = await preflightApply(context);
    if (!preflight.ok) {
      if (!resumed && context.records.length === 0) {
        return {
          code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
          createdFiles: 0, createdDirectories: 0, resumed, rolledBack: false,
          conflicts: [], journal: context.records, reason: preflight.reason, message: preflight.message,
        };
      }
      // An open transaction predates this invocation: roll it back safely.
      const rollback = await performRollback(context, preflight.message);
      return finalizeApplyRollback(context, rollback, preflight.reason, preflight.message, {
        createdFiles: 0,
        createdDirectories: 0,
        resumed,
      });
    }

    if (!begin) {
      try {
        await appendRecord(context, 'begin', {
          detail: scaffoldConfirmationDigest(request.confirmation),
          identity: plan.rootIdentity,
          sha256: plan.template.digest,
        });
      } catch {
        return {
          code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
          createdFiles: 0, createdDirectories: 0, resumed, rolledBack: false,
          conflicts: [], journal: context.records, reason: 'journal-failed', message: 'transaction could not start durably',
        };
      }
    }

    let createdFiles = 0;
    let createdDirectories = 0;
    const created = latestCreatedRecords(context.records);

    const failAndRollback = async (
      reason: ScaffoldPlanFailureReason,
      message: string,
    ): Promise<ScaffoldApplyResult> => {
      const current = context as ApplyContext;
      const rollback = await performRollback(current, message);
      return finalizeApplyRollback(current, rollback, reason, message, {
        createdFiles,
        createdDirectories,
        resumed,
      });
    };

    // Directories first, shallowest first.
    for (const directory of plan.directories) {
      const record = created.get(directory.path);
      const observed = await request.filesystem.observe(directory.absolutePath);
      if (!observed.ok) {
        return failAndRollback('root-permission-changed', 'directory target cannot be inspected');
      }
      if (record && record.kind === 'created-directory') {
        if (observed.object && observed.object.kind === 'directory' && observed.object.identity === record.identity &&
            !observed.object.link && !observed.object.reparse) {
          continue;
        }
        if (!observed.object) {
          // The directory was removed externally after being recorded. Recreate
          // it only if it is still required; this is safe and idempotent.
        } else {
          return failAndRollback('resume-conflict', 'recorded directory identity changed');
        }
      } else if (observed.object) {
        // An implied parent that already exists (for example `src`) is not a
        // create operation. A declared target must be absent under create-only.
        if (!directory.declared && observed.object.kind === 'directory' &&
            !observed.object.link && !observed.object.reparse) {
          continue;
        }
        const intent = hasIntent(context.records, 'intent-directory', directory.path);
        if (!intent) {
          context.unowned.set(directory.path, 'identity-mismatch');
          return failAndRollback('collision', 'directory target appeared while applying');
        }
        // An intent without an identity cannot prove ownership of an empty
        // directory after a crash. Fail safe, and surface the directory so the
        // result can never claim a full rollback while it still exists.
        context.unowned.set(directory.path, 'identity-mismatch');
        return failAndRollback('resume-conflict', 'directory exists without a recorded identity');
      }
      try {
        await appendRecord(context, 'intent-directory', { path: directory.path });
      } catch {
        return failAndRollback('journal-failed', 'directory intent could not be persisted');
      }
      let made: ScaffoldCreateDirectoryResult;
      try {
        made = await request.filesystem.createDirectory(directory.absolutePath);
      } catch {
        // A thrown create may still have produced the directory. Its identity is
        // unknown, so the effect is reported rather than silently abandoned.
        context.unowned.set(directory.path, 'io-error');
        return failAndRollback('engine-failed', 'directory creation threw before its identity was known');
      }
      if (!made.ok) {
        return failAndRollback('engine-failed', 'directory could not be created');
      }
      try {
        await appendRecord(context, 'created-directory', { path: directory.path, identity: made.identity });
        createdDirectories += 1;
      } catch {
        // The directory exists and its identity is known in memory even though
        // the journal append failed: register an owned, unrecorded effect so
        // rollback removes exactly that directory instead of leaving it behind.
        context.unrecorded.push({ kind: 'directory', path: directory.path, identity: made.identity });
        return failAndRollback('journal-failed', 'created directory identity could not be persisted');
      }
    }

    // Files next, deterministic template order.
    for (const file of plan.files) {
      if (sha256Hex(Buffer.from(file.content, 'utf8')) !== file.sha256 ||
          Buffer.byteLength(file.content, 'utf8') !== file.bytes) {
        return failAndRollback('plan-tampered', 'plan file bytes changed');
      }
      const record = created.get(file.path);
      const observed = await request.filesystem.observe(file.absolutePath);
      if (!observed.ok) {
        return failAndRollback('root-permission-changed', 'file target cannot be inspected');
      }
      if (record && record.kind === 'created-file') {
        if (observed.object && observed.object.kind === 'file' && observed.object.identity === record.identity &&
            observed.object.sha256 === record.sha256) {
          continue;
        }
        if (observed.object) {
          return failAndRollback('resume-conflict', 'recorded file identity or bytes changed');
        }
        // Missing after a recorded create: recreate below.
      } else if (observed.object) {
        const intent = hasIntent(context.records, 'intent-file', file.path);
        if (intent && intent.stagedIdentity === observed.object.identity &&
            observed.object.kind === 'file' && observed.object.sha256 === file.sha256) {
          try {
            await appendRecord(context, 'created-file', {
              path: file.path,
              identity: observed.object.identity,
              sha256: file.sha256,
            });
            createdFiles += 1;
            continue;
          } catch {
            // The adopted file is ours (its identity matches the intent), but the
            // created record could not be persisted: keep it removable.
            context.unrecorded.push({
              kind: 'file',
              path: file.path,
              identity: observed.object.identity,
              sha256: file.sha256,
            });
            return failAndRollback('journal-failed', 'adopted file identity could not be persisted');
          }
        }
        context.unowned.set(file.path, 'identity-mismatch');
        return failAndRollback('collision', 'file target appeared while applying');
      }

      // The durable reservation precedes any staged effect. A resumed
      // transaction reuses the journaled reservation id so the provider's
      // idempotent stage returns the same object instead of a second copy. A
      // reservation that was already released by a partial rollback gets a new
      // id, so a later rollback can never skip an object it did not release.
      const priorReservation = latestStageReservation(context.records, file.path);
      const priorReleased = priorReservation !== null &&
        isStageReleased(context.records, priorReservation.reservationId);
      let reservationId: string;
      if (priorReservation && !priorReleased) {
        if (priorReservation.sha256 !== file.sha256 ||
            (priorReservation.bytes !== undefined && priorReservation.bytes !== file.bytes)) {
          return failAndRollback('resume-conflict', 'journaled stage reservation no longer matches the plan');
        }
        reservationId = priorReservation.reservationId;
      } else {
        const attempt = context.records.filter(
          (record) => record.kind === 'released-stage' && record.path === file.path,
        ).length;
        reservationId = scaffoldStageReservationId(transactionId, file.path, file.sha256, attempt);
        try {
          await appendRecord(context, 'stage-reservation', {
            path: file.path,
            reservationId,
            sha256: file.sha256,
            bytes: file.bytes,
            detail: 'stage reservation persisted before staging',
          });
        } catch {
          // Nothing has been staged yet: the reservation append failed before
          // any object could exist, so a rollback (which will inspect the
          // journal) is a safe no-op.
          return failAndRollback('journal-failed', 'stage reservation could not be persisted');
        }
      }
      const reservation: ScaffoldStageReservation = {
        reservationId,
        transactionId,
        relativePath: file.path,
        targetPath: file.absolutePath,
        sha256: file.sha256,
        bytes: file.bytes,
      };
      const reservationPoint: ScaffoldInterruptionPoint = {
        transactionId,
        path: file.path,
        reservationId,
        sha256: file.sha256,
        bytes: file.bytes,
      };
      fireInterruptionHook(request.interruptions?.afterStageReserved, 'after-reservation', reservationPoint);

      let staged: ScaffoldStageResult;
      try {
        const afterDurableCreate = request.interruptions?.beforeStageReturn
          ? () => fireInterruptionHook(
            request.interruptions?.beforeStageReturn,
            'before-stage-return',
            reservationPoint,
          )
          : undefined;
        staged = await request.filesystem.stageFile({
          targetRoot: plan.projectRoot,
          targetPath: file.absolutePath,
          content: file.content,
          bytes: file.bytes,
          sha256: file.sha256,
          reservation,
          ...(afterDurableCreate ? { afterDurableCreate } : {}),
        });
      } catch (error) {
        // A simulated death inside the provider (after the durable reservation
        // and staged object exist, before the identity is returned) is not an
        // engine failure: it must not trigger in-process rollback or cleanup.
        if (error instanceof ScaffoldInterruptionSignal) throw error;
        // The reservation is durable, so rollback can ask the provider whether an
        // object exists and discard it only when ownership is provable.
        return failAndRollback('engine-failed', 'file staging threw before its identity was known');
      }
      if (!staged.ok) {
        return failAndRollback('engine-failed', 'file could not be staged');
      }
      if (staged.staged.reservationId !== reservationId ||
          staged.staged.sha256 !== file.sha256 ||
          staged.staged.bytes !== file.bytes ||
          staged.staged.identity.length === 0) {
        // The provider did not bind the object to the durable reservation with
        // the expected identity and bytes, so it cannot prove ownership;
        // rollback surfaces it instead of deleting it.
        return failAndRollback('engine-failed', 'stage provider did not return the reserved stage identity');
      }
      fireInterruptionHook(request.interruptions?.afterStageIdentity, 'after-stage-identity', {
        ...reservationPoint,
        identity: staged.staged.identity,
        stagedId: staged.staged.stagedId,
      });
      if (staged.staged.volumeId !== plan.rootVolumeId) {
        // Rollback releases this exact reservation; a cleanup failure is
        // reported as retention instead of a false rollback claim.
        return failAndRollback('engine-failed', 'staged file is not on the target volume');
      }
      try {
        await appendRecord(context, 'intent-file', {
          path: file.path,
          identity: staged.staged.identity,
          stagedIdentity: staged.staged.identity,
          stagedId: staged.staged.stagedId,
          reservationId,
          sha256: file.sha256,
          bytes: file.bytes,
        });
      } catch {
        return failAndRollback('journal-failed', 'file intent could not be persisted');
      }
      fireInterruptionHook(request.interruptions?.afterIntentFile, 'after-intent-file', {
        ...reservationPoint,
        identity: staged.staged.identity,
        stagedId: staged.staged.stagedId,
      });
      let published: ScaffoldPublishResult;
      try {
        published = await request.filesystem.publishFile({
          staged: staged.staged,
          targetPath: file.absolutePath,
        });
      } catch {
        // A thrown publish may have created the target even though the staged
        // identity was not reported back; surface it instead of leaving it
        // unreported (the staged object itself is still discarded by rollback).
        context.unowned.set(file.path, 'io-error');
        return failAndRollback('engine-failed', 'file publication threw before its identity was known');
      }
      if (!published.ok) {
        return failAndRollback('engine-failed', 'file could not be published');
      }
      if (published.identity !== staged.staged.identity || published.sha256 !== file.sha256) {
        // The provider did not preserve the staged identity, so the target
        // object cannot be proven to belong to this transaction. Surface it as
        // an unowned conflict and leave it in place; rollback still discards
        // the staged copy.
        context.unowned.set(
          file.path,
          published.identity !== staged.staged.identity ? 'identity-mismatch' : 'bytes-mismatch',
        );
        return failAndRollback('engine-failed', 'published file identity or bytes differ from the staged object');
      }
      fireInterruptionHook(request.interruptions?.afterPublished, 'after-published', {
        ...reservationPoint,
        identity: published.identity,
        stagedId: staged.staged.stagedId,
      });
      try {
        await appendRecord(context, 'created-file', {
          path: file.path,
          identity: published.identity,
          sha256: published.sha256,
        });
        createdFiles += 1;
      } catch {
        // The published file exists and its identity is known in memory: keep it
        // as an owned, unrecorded effect so rollback removes exactly it.
        context.unrecorded.push({
          kind: 'file',
          path: file.path,
          identity: published.identity,
          sha256: published.sha256,
        });
        return failAndRollback('journal-failed', 'created file identity could not be persisted');
      }
      fireInterruptionHook(request.interruptions?.afterCreatedFile, 'after-created-file', {
        ...reservationPoint,
        identity: published.identity,
        stagedId: staged.staged.stagedId,
      });
    }

    // Final identity/bytes/safety readback before the irreversible commit record.
    for (const file of plan.files) {
      const observed = await request.filesystem.observe(file.absolutePath);
      if (!observed.ok || !observed.object || observed.object.kind !== 'file' ||
          observed.object.sha256 !== file.sha256 || observed.object.link || observed.object.reparse ||
          (observed.object.hardLinks ?? 0) > 1) {
        return failAndRollback('engine-failed', 'created file failed final readback');
      }
      const record = latestCreatedRecords(context.records).get(file.path);
      if (!record || record.kind !== 'created-file' || record.identity !== observed.object.identity) {
        return failAndRollback('resume-conflict', 'created file identity changed before commit');
      }
    }
    const finalCreated = latestCreatedRecords(context.records);
    for (const directory of plan.directories) {
      const observed = await request.filesystem.observe(directory.absolutePath);
      if (!observed.ok || !observed.object || observed.object.kind !== 'directory') {
        return failAndRollback('engine-failed', 'created directory failed final readback');
      }
      if (observed.object.link || observed.object.reparse || (observed.object.hardLinks ?? 0) > 1) {
        return failAndRollback('unsafe-path', 'created directory became a link, reparse point or hard link');
      }
      const record = finalCreated.get(directory.path);
      if (record && record.kind === 'created-directory' && record.identity !== observed.object.identity) {
        return failAndRollback('resume-conflict', 'created directory identity changed before commit');
      }
      if (directory.declared && (!record || record.kind !== 'created-directory')) {
        return failAndRollback('resume-conflict', 'declared directory has no created identity before commit');
      }
    }

    // The commit record is the irreversible point. Its durability decides the
    // outcome: a failed append must never trigger a destructive rollback of
    // objects that a retry can still commit.
    try {
      await appendRecord(context, 'commit', { detail: 'scaffold committed' });
    } catch (error) {
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles, createdDirectories, resumed, rolledBack: false,
        conflicts: [], journal: context.records, reason: 'journal-failed',
        message: `scaffold objects were created and verified but the commit record could not be persisted (${errorText(error)}), recovery is required`,
      };
    }
    return {
      code: 'APPLIED', planFingerprint: plan.fingerprint, transactionId,
      createdFiles, createdDirectories, resumed, rolledBack: false,
      conflicts: [], journal: context.records, message: 'project scaffold applied',
    };
  } catch (error) {
    if (error instanceof ScaffoldInterruptionSignal) {
      // A simulated process death is not an engine failure: no in-process
      // rollback runs and no in-memory handle is kept. Only the durable journal
      // (including the stage reservation) is left for recovery.
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
        conflicts: [], journal: context ? context.records : emptyJournal, reason: 'engine-failed',
        message: `process interruption ${error.phase} for ${error.point.path} (${error.message}), recovery is required`,
      };
    }
    if (context) {
      const rollback = await performRollback(context, 'unexpected engine failure');
      return finalizeApplyRollback(context, rollback, 'engine-failed', 'unexpected engine failure', {
        createdFiles: 0,
        createdDirectories: 0,
        resumed: false,
      });
    }
    return {
      code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
      createdFiles: 0, createdDirectories: 0, resumed: false, rolledBack: false,
      conflicts: [], journal: emptyJournal, reason: 'engine-failed', message: 'unexpected engine failure',
    };
  } finally {
    try {
      await lease.release();
    } catch {
      // Lock release failures are operational; the journal already records the
      // terminal state and the next invocation will re-enter idempotently.
    }
  }
}

// ---------------------------------------------------------------------------
// Explicit rollback
// ---------------------------------------------------------------------------

export async function rollbackScaffold(request: ScaffoldRollbackRequest): Promise<ScaffoldRollbackResult> {
  const emptyJournal: readonly ScaffoldJournalRecord[] = [];
  if (!isPlainObject(request) || !isPlainObject(request.plan)) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: '', transactionId: '',
      removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
      message: 'rollback request is invalid',
    };
  }
  const plan = request.plan;
  if (computeScaffoldPlanFingerprint(plan) !== plan.fingerprint) {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId: scaffoldTransactionId(plan),
      removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
      message: 'plan does not match its fingerprint',
    };
  }
  const transactionId = scaffoldTransactionId(plan);
  let lease: ScaffoldLockLease;
  try {
    const acquired = await request.lock.acquire({
      hostId: plan.hostId,
      projectId: plan.projectId,
      root: plan.projectRoot,
      rootIdentity: plan.rootIdentity,
    });
    if ('contended' in acquired) {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
        message: 'scaffold lock is contended',
      };
    }
    lease = acquired;
  } catch {
    return {
      code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
      removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
      message: 'scaffold lock could not be acquired',
    };
  }
  try {
    let records: readonly ScaffoldJournalRecord[] | null;
    try {
      records = await request.journal.read(transactionId);
    } catch {
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
        message: 'the scaffold journal cannot be read, so the rollback state is unknown',
      };
    }
    if (!records || records.length === 0) {
      return {
        code: 'NOT_FOUND', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
        message: 'no scaffold transaction journal exists',
      };
    }
    const terminal = isTerminal(records);
    if (terminal === 'rolled-back') {
      return {
        code: 'ALREADY_ROLLED_BACK', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: 0, removedDirectories: 0, conflicts: [], journal: records,
        message: 'scaffold transaction was already rolled back',
      };
    }
    if (terminal === 'commit') {
      return {
        code: 'PRECONDITION_FAILED', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: 0, removedDirectories: 0, conflicts: [], journal: records,
        message: 'committed scaffold transactions cannot be rolled back',
      };
    }
    const context: ApplyContext = {
      plan,
      transactionId,
      request: {
        plan,
        confirmation: {} as ScaffoldOwnerConfirmation,
        resolver: request.resolver,
        filesystem: request.filesystem,
        ownerAuthority: request.ownerAuthority,
        journal: request.journal,
        lock: request.lock,
      },
      now: request.ownerAuthority.now(),
      records: [...records],
      unrecorded: [],
      unowned: new Map(),
    };
    const rollback = await performRollback(context, 'explicit rollback');
    if (rollback.journalFailure !== null) {
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: rollback.removedFiles, removedDirectories: rollback.removedDirectories,
        conflicts: rollback.conflicts, journal: context.records,
        message: `rollback could not be journaled durably (${rollback.journalFailure}), recovery is required`,
      };
    }
    if (rollback.conflicts.length > 0) {
      try {
        await appendRecord(context, 'rollback-conflict', { detail: 'explicit rollback conflict' });
      } catch (error) {
        return {
          code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
          removedFiles: rollback.removedFiles, removedDirectories: rollback.removedDirectories,
          conflicts: rollback.conflicts, journal: context.records,
          message: `the rollback conflict could not be journaled (${errorText(error)}), recovery is required`,
        };
      }
      return {
        code: 'ROLLBACK_CONFLICT', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: rollback.removedFiles, removedDirectories: rollback.removedDirectories,
        conflicts: rollback.conflicts, journal: context.records,
        message: 'rollback left conflicting objects untouched',
      };
    }
    try {
      await appendRecord(context, 'rolled-back', { detail: 'explicit rollback' });
    } catch (error) {
      return {
        code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
        removedFiles: rollback.removedFiles, removedDirectories: rollback.removedDirectories,
        conflicts: [], journal: context.records,
        message: `the terminal rollback record could not be persisted (${errorText(error)}), recovery is required`,
      };
    }
    return {
      code: 'ROLLED_BACK', planFingerprint: plan.fingerprint, transactionId,
      removedFiles: rollback.removedFiles, removedDirectories: rollback.removedDirectories,
      conflicts: [], journal: context.records,
      message: 'scaffold rollback completed',
    };
  } catch {
    return {
      code: 'RECOVERY_REQUIRED', planFingerprint: plan.fingerprint, transactionId,
      removedFiles: 0, removedDirectories: 0, conflicts: [], journal: emptyJournal,
      message: 'rollback failed unexpectedly, so the rollback state is unknown',
    };
  } finally {
    try {
      await lease.release();
    } catch { /* see applyScaffold */ }
  }
}

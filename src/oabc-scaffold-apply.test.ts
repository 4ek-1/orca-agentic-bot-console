import { after, test } from 'node:test';
import { createSuiteTempDir, registerSuiteTempDir, cleanupSuiteTempDirs } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sha256Hex } from './oabc-backup';
import { createGitScaffoldIgnoreVerifier, type GitScaffoldIgnoreVerifierOptions } from './oabc-scaffold-ignore-git';
import {
  PROJECT_SCAFFOLD_TEMPLATE,
  SCAFFOLD_APPLY_CAPABILITY,
  SCAFFOLD_BACKUP_DIRECTORY,
  SCAFFOLD_BACKUP_IGNORE_RULE,
  applyScaffold,
  computeScaffoldPlanFingerprint,
  createScaffoldPlan,
  isProtectedScaffoldTarget,
  rollbackScaffold,
  scaffoldConfirmationDigest,
  scaffoldStageReservationId,
  scaffoldTransactionId,
  type ScaffoldApplyRequest,
  type ScaffoldApplyResult,
  type ScaffoldConfirmationBinding,
  type ScaffoldConflictReport,
  type ScaffoldConsumeResult,
  type ScaffoldCreateDirectoryResult,
  type ScaffoldDiscardStagedInput,
  type ScaffoldFilesystem,
  type ScaffoldIgnoreVerifier,
  type ScaffoldIgnoreVerificationRequest,
  type ScaffoldInterruptionHooks,
  type ScaffoldInterruptionPoint,
  type ScaffoldJournal,
  type ScaffoldJournalAppend,
  type ScaffoldJournalRecord,
  type ScaffoldListResult,
  type ScaffoldLock,
  type ScaffoldLockLease,
  type ScaffoldObjectObservation,
  type ScaffoldObserveResult,
  type ScaffoldOwnerAuthority,
  type ScaffoldOwnerConfirmation,
  type ScaffoldPlan,
  type ScaffoldPlanFile,
  type ScaffoldPlanRequest,
  type ScaffoldPlanResult,
  type ScaffoldProject,
  type ScaffoldProjectResolver,
  type ScaffoldPublishInput,
  type ScaffoldPublishResult,
  type ScaffoldReadResult,
  type ScaffoldReleaseStageInput,
  type ScaffoldReleaseStageResult,
  type ScaffoldRemoveResult,
  type ScaffoldResolveResult,
  type ScaffoldRollbackResult,
  type ScaffoldRootResult,
  type ScaffoldStageInput,
  type ScaffoldStageResult,
  type ScaffoldTemplate,
  type ScaffoldTemplateFile,
} from './oabc-scaffold-apply';

const ROOT = path.resolve('fake-project-root');
const PARENT = path.dirname(ROOT);

function createTestGitScaffoldIgnoreVerifier(
  options: GitScaffoldIgnoreVerifierOptions = {},
) {
  return createGitScaffoldIgnoreVerifier({
    ...options,
    createTemporaryRoot: options.createTemporaryRoot
      ?? (() => createSuiteTempDir('orca-scaffold-ignore-')),
  });
}

after(async () => {
  await cleanupSuiteTempDirs();
});

interface FakeObject {
  readonly kind: 'file' | 'directory' | 'other';
  identity: string;
  content?: string;
  sha256?: string;
  size?: number;
}

interface FakeUnsafe {
  readonly link?: boolean;
  readonly reparse?: boolean;
  readonly hardLinks?: number;
}

function keyOf(value: string): string {
  return path.resolve(value).toLowerCase();
}

interface FakeStagedObject {
  identity: string;
  content: string;
  sha256: string;
  bytes: number;
  volumeId: string;
}

interface FakeStageReservation {
  readonly transactionId: string;
  readonly relativePath: string;
  readonly targetPath: string;
  readonly sha256: string;
  readonly bytes: number;
  /** Identity the provider created and still believes it owns. */
  readonly identity: string;
  readonly volumeId: string;
}

class FakeFilesystem implements ScaffoldFilesystem {
  readonly volumeId = 'volume-1';
  readonly objects = new Map<string, FakeObject>();
  readonly display = new Map<string, string>();
  readonly unsafe = new Map<string, FakeUnsafe>();
  /** Staged objects keyed by staged id (the reservation id in the new flow). */
  readonly staged = new Map<string, FakeStagedObject>();
  /** Provider-side reservation metadata, the proof used for a safe release. */
  readonly reservations = new Map<string, FakeStageReservation>();
  /** Legacy identity-based discards. */
  readonly discarded: string[] = [];
  /** Reservation ids actually discarded by a reservation release. */
  readonly released: string[] = [];
  private nextIdentity = 1;
  /** Observable counter, so a rejected stage can prove it created nothing. */
  get identityCounter(): number {
    return this.nextIdentity;
  }
  publishCount = 0;
  failPublishAt = 0;
  throwPublishAt = 0;
  failStageAt = 0;
  throwStageAt = 0;
  stageCount = 0;
  createCount = 0;
  throwCreateAt = 0;
  discardCount = 0;
  failDiscard = false;
  releaseCount = 0;
  failRelease = false;
  releaseUnsupported = false;
  throwReleaseAt = 0;
  /** Simulates a provider that creates the object and dies before returning it. */
  throwAfterStageCreate = false;
  stageVolumeId = 'volume-1';
  /** Simulates a provider whose staged object identity is replaced at rest. */
  stageStoredIdentityOverride?: string;
  /** Simulates a staged object replaced with different bytes under the same id. */
  stageStoredShaOverride?: string;
  /** Simulates a provider that does not echo the reservation it was given. */
  stageReservationEchoOverride?: string;
  /** Simulates a publish that reports (and leaves) a different identity. */
  publishIdentityOverride?: string;
  failRemove = false;
  onPublish?: (targetPath: string) => void;
  onObserve?: (absolutePath: string) => void;
  onCreateDirectory?: (absolutePath: string) => void;
  onStageFile?: (reservationId: string) => void;

  constructor(root: string) {
    this.setObject(root, { kind: 'directory', identity: 'root-1' });
  }

  private setObject(absolutePath: string, object: FakeObject): void {
    const key = keyOf(absolutePath);
    this.objects.set(key, object);
    this.display.set(key, path.resolve(absolutePath));
  }

  addFile(relativePath: string, content: string, identity = `file-${this.nextIdentity++}`): FakeObject {
    const object: FakeObject = {
      kind: 'file',
      identity,
      content,
      sha256: sha256Hex(Buffer.from(content, 'utf8')),
      size: Buffer.byteLength(content, 'utf8'),
    };
    this.setObject(path.join(ROOT, ...relativePath.split('/')), object);
    return object;
  }

  addDirectory(relativePath: string, identity = `dir-${this.nextIdentity++}`): FakeObject {
    const object: FakeObject = { kind: 'directory', identity };
    this.setObject(path.join(ROOT, ...relativePath.split('/')), object);
    return object;
  }

  markUnsafe(relativePath: string, unsafe: FakeUnsafe): void {
    this.unsafe.set(keyOf(path.join(ROOT, ...relativePath.split('/'))), unsafe);
  }

  snapshot(): Map<string, string> {
    const output = new Map<string, string>();
    for (const [key, object] of this.objects) {
      output.set(key, `${object.kind}|${object.identity}|${object.sha256 ?? ''}|${object.content ?? ''}`);
    }
    return output;
  }

  async observeRoot(root: string): Promise<ScaffoldRootResult> {
    const object = this.objects.get(keyOf(root));
    if (!object || object.kind !== 'directory') {
      return { ok: false, reason: 'missing', message: 'root missing' };
    }
    return { ok: true, identity: object.identity, volumeId: this.volumeId };
  }

  async observe(absolutePath: string): Promise<ScaffoldObserveResult> {
    this.onObserve?.(absolutePath);
    const key = keyOf(absolutePath);
    const object = this.objects.get(key);
    if (!object) return { ok: true, object: null };
    const unsafe = this.unsafe.get(key);
    const observation: ScaffoldObjectObservation = {
      kind: object.kind,
      identity: object.identity,
      ...(object.sha256 === undefined ? {} : { sha256: object.sha256 }),
      ...(object.size === undefined ? {} : { size: object.size }),
      ...(unsafe ?? {}),
    };
    return { ok: true, object: observation };
  }

  async listDirectory(absolutePath: string): Promise<ScaffoldListResult> {
    const key = keyOf(absolutePath);
    const object = this.objects.get(key);
    if (!object) return { ok: false, reason: 'missing', message: 'directory missing' };
    if (object.kind !== 'directory') return { ok: false, reason: 'not-directory', message: 'not a directory' };
    const prefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
    const names: string[] = [];
    for (const childKey of this.objects.keys()) {
      if (!childKey.startsWith(prefix)) continue;
      const remainder = childKey.slice(prefix.length);
      if (remainder.includes(path.sep)) continue;
      const display = this.display.get(childKey);
      if (display) names.push(path.basename(display));
    }
    return { ok: true, names };
  }

  async readText(absolutePath: string): Promise<ScaffoldReadResult> {
    const object = this.objects.get(keyOf(absolutePath));
    if (!object) return { ok: false, reason: 'missing', message: 'file missing' };
    if (object.kind !== 'file' || object.content === undefined) {
      return { ok: false, reason: 'not-file', message: 'not a file' };
    }
    return {
      ok: true,
      content: object.content,
      sha256: object.sha256 ?? sha256Hex(Buffer.from(object.content, 'utf8')),
      identity: object.identity,
    };
  }

  async stageFile(input: ScaffoldStageInput): Promise<ScaffoldStageResult> {
    this.stageCount += 1;
    if (this.throwStageAt === this.stageCount) throw new Error('injected stage throw');
    if (this.failStageAt === this.stageCount) {
      return { ok: false, reason: 'io-error', message: 'injected stage failure' };
    }
    const reservationId = input.reservation.reservationId;
    if (!input.reservation.transactionId ||
        !input.reservation.relativePath ||
        path.resolve(input.reservation.targetPath) !== path.resolve(input.targetPath) ||
        input.reservation.sha256 !== input.sha256 ||
        input.reservation.bytes !== input.bytes) {
      return { ok: false, reason: 'io-error', message: 'stage request disagrees with its durable reservation' };
    }
    const existing = this.staged.get(reservationId);
    const reservation = this.reservations.get(reservationId);
    if (existing) {
      // Idempotent retry: the same reservation may only return the same object.
      // Every stored binding (transaction, relative/absolute path, hash, byte
      // length, identity and content) must still match the retry request; a
      // replaced or rebound reservation fails closed and leaves evidence intact.
      if (!reservation ||
          !reservation.identity ||
          !existing.identity ||
          reservation.transactionId !== input.reservation.transactionId ||
          reservation.relativePath !== input.reservation.relativePath ||
          path.resolve(reservation.targetPath) !== path.resolve(input.targetPath) ||
          reservation.sha256 !== input.sha256 ||
          reservation.bytes !== input.bytes ||
          reservation.identity !== existing.identity ||
          existing.sha256 !== input.sha256 ||
          existing.bytes !== input.bytes ||
          existing.content !== input.content) {
        return { ok: false, reason: 'io-error', message: 'stage reservation is bound to a different transaction, path, identity or content' };
      }
      return {
        ok: true,
        staged: Object.freeze({
          stagedId: reservationId,
          reservationId: this.stageReservationEchoOverride ?? reservationId,
          identity: existing.identity,
          volumeId: existing.volumeId,
          sha256: existing.sha256,
          bytes: existing.bytes,
        }),
      };
    }
    if (reservation) {
      // Reservation-only state: a durable binding survives but its staged object
      // does not. That is unproven, so nothing is created or rebound and the
      // existing evidence is retained for recovery to inspect and report.
      return { ok: false, reason: 'io-error', message: 'stage reservation has no staged object bound to it' };
    }
    const identity = `staged-${this.nextIdentity++}`;
    // The reservation proves the identity the provider created; a replacement at
    // rest is deliberately left at a different identity so recovery detects it.
    this.staged.set(reservationId, {
      identity: this.stageStoredIdentityOverride ?? identity,
      content: input.content,
      sha256: this.stageStoredShaOverride ?? input.sha256,
      bytes: input.bytes,
      volumeId: this.stageVolumeId,
    });
    this.reservations.set(reservationId, {
      transactionId: input.reservation.transactionId,
      relativePath: input.reservation.relativePath,
      targetPath: input.targetPath,
      sha256: input.sha256,
      bytes: input.bytes,
      identity,
      volumeId: this.stageVolumeId,
    });
    this.onStageFile?.(reservationId);
    if (this.throwAfterStageCreate) {
      // The object exists, but the provider never returns its identity.
      throw new Error('injected stage throw after creating the object');
    }
    input.afterDurableCreate?.();
    return {
      ok: true,
      staged: Object.freeze({
        stagedId: reservationId,
        reservationId: this.stageReservationEchoOverride ?? reservationId,
        identity,
        volumeId: this.stageVolumeId,
        sha256: input.sha256,
        bytes: input.bytes,
      }),
    };
  }

  async publishFile(input: ScaffoldPublishInput): Promise<ScaffoldPublishResult> {
    this.publishCount += 1;
    if (this.throwPublishAt === this.publishCount) throw new Error('injected publish throw');
    if (this.failPublishAt === this.publishCount) {
      return { ok: false, reason: 'io-error', message: 'injected publish failure' };
    }
    const existing = this.objects.get(keyOf(input.targetPath));
    if (existing) return { ok: false, reason: 'not-file', message: 'target exists' };
    let staged: FakeStagedObject | undefined;
    for (const [id, candidate] of this.staged) {
      if (id === input.staged.stagedId) {
        staged = candidate;
        this.staged.delete(id);
        this.reservations.delete(id);
        break;
      }
    }
    if (!staged) return { ok: false, reason: 'io-error', message: 'staged file missing' };
    const identity = this.publishIdentityOverride ?? staged.identity;
    this.setObject(input.targetPath, {
      kind: 'file',
      identity,
      content: staged.content,
      sha256: staged.sha256,
      size: staged.bytes,
    });
    this.onPublish?.(input.targetPath);
    // A provider reports the object it published; the hook above simulates an
    // external swap after that write, which the transaction must detect.
    return {
      ok: true,
      identity,
      sha256: staged.sha256,
      bytes: staged.bytes,
    };
  }

  async releaseStageReservation(input: ScaffoldReleaseStageInput): Promise<ScaffoldReleaseStageResult> {
    this.releaseCount += 1;
    if (this.throwReleaseAt === this.releaseCount) throw new Error('injected release throw');
    if (this.releaseUnsupported) {
      return { ok: false, reason: 'unsupported', message: 'release is unsupported by this provider' };
    }
    if (this.failRelease) return { ok: false, reason: 'io-error', message: 'injected release failure' };
    const reservation = this.reservations.get(input.reservationId);
    const staged = this.staged.get(input.reservationId);
    if (!staged) {
      if (reservation) {
        // A durable binding without its staged object is unproven, so it is
        // retained and reported rather than claimed as an idempotent absence.
        return { ok: false, reason: 'ambiguous', message: 'stage reservation has no staged object bound to it' };
      }
      // Neither binding nor object exists: absence is an idempotent no-op.
      return { ok: true, state: 'absent' };
    }
    if (!reservation) {
      return { ok: false, reason: 'ambiguous', message: 'no reservation binding exists for the staged object' };
    }
    if (!reservation.identity || !staged.identity) {
      return { ok: false, reason: 'ambiguous', message: 'stage reservation identity is not proven' };
    }
    // The durable reservation must still prove the operation/transaction and
    // both target-path spellings this recovery was derived from.
    if (reservation.transactionId !== input.transactionId ||
        reservation.relativePath !== input.relativePath ||
        path.resolve(reservation.targetPath) !== path.resolve(input.targetPath)) {
      return { ok: false, reason: 'ambiguous', message: 'reservation transaction or target path changed' };
    }
    if (reservation.sha256 !== input.sha256) {
      return { ok: false, reason: 'ambiguous', message: 'reservation content hash changed' };
    }
    if (input.bytes !== undefined && reservation.bytes !== input.bytes) {
      return { ok: false, reason: 'ambiguous', message: 'reservation byte length changed' };
    }
    if (staged.identity !== reservation.identity) {
      return {
        ok: false,
        reason: 'identity-mismatch',
        message: `staged identity ${staged.identity} is not the reserved identity`,
      };
    }
    if (input.identity !== undefined && staged.identity !== input.identity) {
      return { ok: false, reason: 'identity-mismatch', message: 'staged identity differs from the journaled identity' };
    }
    if (staged.sha256 !== reservation.sha256 || staged.bytes !== reservation.bytes ||
        sha256Hex(Buffer.from(staged.content, 'utf8')) !== reservation.sha256) {
      return { ok: false, reason: 'ambiguous', message: 'staged object content differs from the reservation' };
    }
    this.staged.delete(input.reservationId);
    this.reservations.delete(input.reservationId);
    this.released.push(input.reservationId);
    return { ok: true, state: 'discarded', identity: staged.identity };
  }

  async discardStagedFile(input: ScaffoldDiscardStagedInput): Promise<ScaffoldRemoveResult> {
    this.discardCount += 1;
    if (this.failDiscard) return { ok: false, reason: 'io-error', message: 'injected discard failure' };
    const staged = this.staged.get(input.stagedId);
    if (!staged) return { ok: true, removed: false };
    if (staged.identity !== input.identity) {
      return { ok: false, reason: 'identity-mismatch', message: 'staged identity changed' };
    }
    this.staged.delete(input.stagedId);
    this.discarded.push(input.stagedId);
    return { ok: true, removed: true };
  }

  async createDirectory(absolutePath: string): Promise<ScaffoldCreateDirectoryResult> {
    this.createCount += 1;
    if (this.throwCreateAt === this.createCount) throw new Error('injected create throw');
    if (this.objects.has(keyOf(absolutePath))) {
      return { ok: false, reason: 'io-error', message: 'directory exists' };
    }
    const identity = `dir-${this.nextIdentity++}`;
    this.setObject(absolutePath, { kind: 'directory', identity });
    this.onCreateDirectory?.(absolutePath);
    return { ok: true, identity };
  }

  async removeFile(input: { path: string; identity: string; sha256: string }): Promise<ScaffoldRemoveResult> {
    if (this.failRemove) return { ok: false, reason: 'io-error', message: 'injected remove failure' };
    const object = this.objects.get(keyOf(input.path));
    if (!object || object.kind !== 'file') return { ok: false, reason: 'identity-mismatch', message: 'not the created file' };
    if (object.identity !== input.identity || object.sha256 !== input.sha256) {
      return { ok: false, reason: 'identity-mismatch', message: 'identity or bytes changed' };
    }
    this.objects.delete(keyOf(input.path));
    this.display.delete(keyOf(input.path));
    return { ok: true, removed: true };
  }

  async removeDirectory(input: { path: string; identity: string }): Promise<ScaffoldRemoveResult> {
    if (this.failRemove) return { ok: false, reason: 'io-error', message: 'injected remove failure' };
    const key = keyOf(input.path);
    const object = this.objects.get(key);
    if (!object || object.kind !== 'directory') return { ok: false, reason: 'identity-mismatch', message: 'not the created directory' };
    if (object.identity !== input.identity) return { ok: false, reason: 'identity-mismatch', message: 'identity changed' };
    const prefix = `${key}${path.sep}`;
    for (const childKey of this.objects.keys()) {
      if (childKey.startsWith(prefix)) return { ok: false, reason: 'not-empty', message: 'directory is not empty' };
    }
    this.objects.delete(key);
    this.display.delete(key);
    return { ok: true, removed: true };
  }
}

class FakeJournal implements ScaffoldJournal {
  private readonly records = new Map<string, ScaffoldJournalRecord[]>();
  readonly failOnce = new Set<string>();
  failAll = false;

  seed(record: ScaffoldJournalRecord): void {
    const list = this.records.get(record.transactionId) ?? [];
    list.push(record);
    this.records.set(record.transactionId, list);
  }

  async read(transactionId: string): Promise<readonly ScaffoldJournalRecord[] | null> {
    const list = this.records.get(transactionId);
    return list ? [...list] : null;
  }

  async append(input: ScaffoldJournalAppend): Promise<ScaffoldJournalRecord> {
    if (this.failAll) throw new Error('journal unavailable');
    if (this.failOnce.has(input.kind)) {
      this.failOnce.delete(input.kind);
      throw new Error(`injected journal failure: ${input.kind}`);
    }
    const list = this.records.get(input.transactionId) ?? [];
    const record: ScaffoldJournalRecord = Object.freeze({
      schemaVersion: 1,
      sequence: list.length,
      ...input,
    });
    list.push(record);
    this.records.set(input.transactionId, list);
    return record;
  }
}

class FakeResolver implements ScaffoldProjectResolver {
  failure: ScaffoldResolveResult | null = null;
  constructor(public project: ScaffoldProject) {}

  async resolveProject(): Promise<ScaffoldResolveResult> {
    if (this.failure) return this.failure;
    return { ok: true, project: this.project };
  }
}

class FakeLock implements ScaffoldLock {
  contended = false;
  held = false;
  async acquire(): Promise<ScaffoldLockLease | { contended: true }> {
    if (this.contended) return { contended: true };
    this.held = true;
    return {
      release: async () => {
        this.held = false;
      },
    };
  }
}

class FakeOwnerAuthority implements ScaffoldOwnerAuthority {
  nowMs = Date.parse('2026-12-07T10:00:00.000Z');
  denyConfirm = false;
  denyConsume = false;
  private counter = 0;
  private readonly tokens = new Map<string, { confirmation: ScaffoldOwnerConfirmation; consumed: boolean }>();

  now(): string {
    return new Date(this.nowMs).toISOString();
  }

  async confirm(plan: ScaffoldPlan, ownerId: string): Promise<ScaffoldOwnerConfirmation | null> {
    if (this.denyConfirm) return null;
    this.counter += 1;
    const nonce = this.counter.toString(16).padStart(32, '0');
    const confirmation: ScaffoldOwnerConfirmation = Object.freeze({
      kind: 'scaffold-owner-confirmation',
      ownerId,
      hostId: plan.hostId,
      projectId: plan.projectId,
      repoId: plan.repoId,
      revision: plan.rootRevision,
      rootIdentity: plan.rootIdentity,
      templateDigest: plan.template.digest,
      planFingerprint: plan.fingerprint,
      nonce,
      issuedAt: this.now(),
      expiresAt: new Date(this.nowMs + 5 * 60 * 1000).toISOString(),
    });
    this.tokens.set(nonce, { confirmation, consumed: false });
    return confirmation;
  }

  async consume(
    confirmation: ScaffoldOwnerConfirmation,
    binding: ScaffoldConfirmationBinding,
  ): Promise<ScaffoldConsumeResult> {
    if (this.denyConsume) return { ok: false, reason: 'denied' };
    const stored = this.tokens.get(confirmation.nonce);
    if (!stored) return { ok: false, reason: 'mismatch' };
    if (Date.parse(binding.now) >= Date.parse(confirmation.expiresAt)) return { ok: false, reason: 'expired' };
    if (stored.consumed) return { ok: false, reason: 'replayed' };
    if (stored.confirmation.planFingerprint !== binding.planFingerprint ||
        stored.confirmation.ownerId !== binding.ownerId ||
        stored.confirmation.revision !== binding.revision ||
        stored.confirmation.templateDigest !== binding.templateDigest) {
      return { ok: false, reason: 'mismatch' };
    }
    stored.consumed = true;
    return { ok: true, consumedAt: binding.now };
  }
}

interface Fixture {
  readonly filesystem: FakeFilesystem;
  readonly journal: FakeJournal;
  readonly resolver: FakeResolver;
  readonly owner: FakeOwnerAuthority;
  readonly lock: FakeLock;
  readonly ignoreVerifier: ScaffoldIgnoreVerifier;
  readonly interruptions: FakeInterruptionHooks;
}

class FakeInterruptionHooks implements ScaffoldInterruptionHooks {
  /** Number of upcoming reserved-stage hooks that throw (0 = disabled). */
  interruptAfterReservation = 0;
  /** Number of upcoming pre-return provider hooks that throw (0 = disabled). */
  interruptBeforeStageReturn = 0;
  /** Number of upcoming post-return identity hooks that throw (0 = disabled). */
  interruptAfterStageIdentity = 0;
  /** Number of upcoming post-intent hooks that throw (0 = disabled). */
  interruptAfterIntentFile = 0;
  /** Number of upcoming post-publish hooks that throw (0 = disabled). */
  interruptAfterPublished = 0;
  /** Number of upcoming post-created-file hooks that throw (0 = disabled). */
  interruptAfterCreatedFile = 0;
  readonly calls: string[] = [];

  afterStageReserved = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`reserved:${point.path}:${point.reservationId}`);
    if (this.interruptAfterReservation > 0) {
      this.interruptAfterReservation -= 1;
      throw new Error('simulated process death after the reservation');
    }
  };

  beforeStageReturn = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`before-return:${point.path}:${point.reservationId}:${point.identity ?? 'unreturned'}`);
    if (this.interruptBeforeStageReturn > 0) {
      this.interruptBeforeStageReturn -= 1;
      throw new Error('simulated process death inside the stage provider before the identity was returned');
    }
  };

  afterStageIdentity = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`identity:${point.path}:${point.reservationId}:${point.identity ?? 'unknown'}`);
    if (this.interruptAfterStageIdentity > 0) {
      this.interruptAfterStageIdentity -= 1;
      throw new Error('simulated process death after the stage identity was returned');
    }
  };

  afterIntentFile = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`intent:${point.path}:${point.reservationId}:${point.identity ?? 'unknown'}`);
    if (this.interruptAfterIntentFile > 0) {
      this.interruptAfterIntentFile -= 1;
      throw new Error('simulated process death after the intent row was persisted');
    }
  };

  afterPublished = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`published:${point.path}:${point.reservationId}:${point.identity ?? 'unknown'}`);
    if (this.interruptAfterPublished > 0) {
      this.interruptAfterPublished -= 1;
      throw new Error('simulated process death after publication');
    }
  };

  afterCreatedFile = (point: ScaffoldInterruptionPoint): void => {
    this.calls.push(`created-file:${point.path}:${point.reservationId}:${point.identity ?? 'unknown'}`);
    if (this.interruptAfterCreatedFile > 0) {
      this.interruptAfterCreatedFile -= 1;
      throw new Error('simulated process death after the created-file result was persisted');
    }
  };
}

function makeFixture(options: {
  readonly template?: ScaffoldTemplate;
  readonly gitignore?: string | null;
  readonly trackedPaths?: readonly string[];
  readonly ignoreOverrides?: readonly string[];
  readonly rootIdentity?: string;
  readonly revision?: string;
  readonly systemRoot?: boolean;
  readonly botHome?: boolean;
  readonly ignoreVerifier?: ScaffoldIgnoreVerifier;
} = {}): Fixture {
  const filesystem = new FakeFilesystem(ROOT);
  if (options.gitignore !== null) {
    filesystem.addFile('.gitignore', options.gitignore ?? '/backups/\n');
  }
  const project: ScaffoldProject = {
    hostId: 'host-1',
    projectId: 'project-1',
    repoId: 'repo-1',
    root: ROOT,
    rootIdentity: options.rootIdentity ?? 'root-1',
    revision: options.revision ?? 'rev-1',
    trackedPaths: options.trackedPaths ?? [],
    ...(options.ignoreOverrides === undefined ? {} : { ignoreOverrides: options.ignoreOverrides }),
    isProjectRoot: true,
    ...(options.systemRoot ? { isSystemRoot: true } : {}),
    ...(options.botHome ? { isBotHome: true } : {}),
  };
  return {
    filesystem,
    journal: new FakeJournal(),
    resolver: new FakeResolver(project),
    owner: new FakeOwnerAuthority(),
    lock: new FakeLock(),
    ignoreVerifier: options.ignoreVerifier ?? createTestGitScaffoldIgnoreVerifier(),
    interruptions: new FakeInterruptionHooks(),
  };
}

function planRequest(fixture: Fixture, overrides: Partial<ScaffoldPlanRequest> = {}): ScaffoldPlanRequest {
  return {
    hostId: 'host-1',
    projectId: 'project-1',
    repoId: 'repo-1',
    ownerId: 'owner-1',
    template: PROJECT_SCAFFOLD_TEMPLATE,
    allowedRoots: [PARENT],
    protectedRoots: [path.join(PARENT, 'system-root')],
    resolver: fixture.resolver,
    filesystem: fixture.filesystem,
    ownerAuthority: fixture.owner,
    ignoreVerifier: fixture.ignoreVerifier,
    ...overrides,
  };
}

async function createPlan(fixture: Fixture, overrides: Partial<ScaffoldPlanRequest> = {}): Promise<ScaffoldPlan> {
  const result: ScaffoldPlanResult = await createScaffoldPlan(planRequest(fixture, overrides));
  if (!result.ok) throw new Error(`unexpected plan failure: ${result.reason}: ${result.message}`);
  return result.plan;
}

async function expectPlanFailure(
  fixture: Fixture,
  overrides: Partial<ScaffoldPlanRequest>,
  reason: string,
): Promise<void> {
  const result = await createScaffoldPlan(planRequest(fixture, overrides));
  assert.equal(result.ok, false, `expected ${reason}`);
  if (!result.ok) assert.equal(result.reason, reason);
}

async function confirmPlan(fixture: Fixture, plan: ScaffoldPlan): Promise<ScaffoldOwnerConfirmation> {
  const confirmation = await fixture.owner.confirm(plan, plan.ownerId);
  if (!confirmation) throw new Error('confirmation denied');
  return confirmation;
}

async function applyPlan(
  fixture: Fixture,
  plan: ScaffoldPlan,
  confirmation?: ScaffoldOwnerConfirmation,
): Promise<ScaffoldApplyResult> {
  const request: ScaffoldApplyRequest = {
    plan,
    confirmation: confirmation ?? await confirmPlan(fixture, plan),
    resolver: fixture.resolver,
    filesystem: fixture.filesystem,
    ownerAuthority: fixture.owner,
    ignoreVerifier: fixture.ignoreVerifier,
    journal: fixture.journal,
    lock: fixture.lock,
    interruptions: fixture.interruptions,
  };
  return applyScaffold(request);
}

function template(
  files: readonly ScaffoldTemplateFile[],
  directories: readonly string[] = ['backups'],
): ScaffoldTemplate {
  return { schemaVersion: 1, id: 'custom-template', version: '1.0.0', directories, files };
}

function seedBegin(fixture: Fixture, plan: ScaffoldPlan, confirmation: ScaffoldOwnerConfirmation): void {
  fixture.journal.seed({
    schemaVersion: 1,
    sequence: 0,
    transactionId: scaffoldTransactionId(plan),
    planFingerprint: plan.fingerprint,
    kind: 'begin',
    at: fixture.owner.now(),
    detail: scaffoldConfirmationDigest(confirmation),
    identity: plan.rootIdentity,
    sha256: plan.template.digest,
  });
}

function seedCreatedFile(
  fixture: Fixture,
  plan: ScaffoldPlan,
  relativePath: string,
  content: string,
  identity: string,
): void {
  fixture.journal.seed({
    schemaVersion: 1,
    sequence: 1,
    transactionId: scaffoldTransactionId(plan),
    planFingerprint: plan.fingerprint,
    kind: 'created-file',
    at: fixture.owner.now(),
    path: relativePath,
    identity,
    sha256: sha256Hex(Buffer.from(content, 'utf8')),
  });
}

function journalKinds(result: { journal: readonly ScaffoldJournalRecord[] }): string[] {
  return result.journal.map((record) => record.kind);
}

function seedIntentFile(
  fixture: Fixture,
  plan: ScaffoldPlan,
  relativePath: string,
  identity: string,
  stagedId: string,
  sha256: string,
): void {
  fixture.journal.seed({
    schemaVersion: 1,
    sequence: 2,
    transactionId: scaffoldTransactionId(plan),
    planFingerprint: plan.fingerprint,
    kind: 'intent-file',
    at: fixture.owner.now(),
    path: relativePath,
    identity,
    stagedIdentity: identity,
    stagedId,
    sha256,
  });
}

function reservationIdFor(plan: ScaffoldPlan, relativePath: string, sha256: string): string {
  return scaffoldStageReservationId(scaffoldTransactionId(plan), relativePath, sha256);
}

async function rollbackPlan(
  fixture: Fixture,
  plan: ScaffoldPlan,
): Promise<ScaffoldRollbackResult> {
  return rollbackScaffold({
    plan,
    resolver: fixture.resolver,
    filesystem: fixture.filesystem,
    ownerAuthority: fixture.owner,
    journal: fixture.journal,
    lock: fixture.lock,
  });
}

// ---------------------------------------------------------------------------
// Fresh-process recovery fixture
// ---------------------------------------------------------------------------

interface ChildDurableObject {
  readonly kind: 'file' | 'directory' | 'other';
  identity: string;
  content?: string;
  sha256?: string;
  size?: number;
}

interface ChildDurableStaged {
  identity: string;
  content: string;
  sha256: string;
  bytes: number;
  volumeId: string;
}

interface ChildDurableReservation {
  readonly transactionId: string;
  readonly relativePath: string;
  readonly targetPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly identity: string;
  readonly volumeId: string;
}

interface ChildDurableState {
  readonly root: string;
  readonly volumeId: string;
  nextIdentity: number;
  objects: Record<string, ChildDurableObject>;
  staged: Record<string, ChildDurableStaged>;
  reservations: Record<string, ChildDurableReservation>;
  released: string[];
  journal: ScaffoldJournalRecord[];
  readonly plan: ScaffoldPlan;
  readonly confirmation: ScaffoldOwnerConfirmation;
  readonly now: string;
}

interface ChildDurableOutput {
  readonly result: ScaffoldApplyResult | ScaffoldRollbackResult;
  readonly state: ChildDurableState;
}

const RECOVERY_CHILD_SCRIPT = path.join(__dirname, 'oabc-scaffold-apply-recovery.fixtures.js');

function serializeDurableState(
  fixture: Fixture,
  plan: ScaffoldPlan,
  confirmation: ScaffoldOwnerConfirmation,
): ChildDurableState {
  const objects: Record<string, ChildDurableObject> = {};
  for (const [key, object] of fixture.filesystem.objects) objects[key] = { ...object };
  const staged: Record<string, ChildDurableStaged> = {};
  for (const [key, object] of fixture.filesystem.staged) staged[key] = { ...object };
  const reservations: Record<string, ChildDurableReservation> = {};
  for (const [key, object] of fixture.filesystem.reservations) reservations[key] = { ...object };
  return {
    root: ROOT,
    volumeId: fixture.filesystem.volumeId,
    nextIdentity: 1000,
    objects,
    staged,
    reservations,
    released: [...fixture.filesystem.released],
    journal: [],
    plan: JSON.parse(JSON.stringify(plan)) as ScaffoldPlan,
    confirmation: { ...confirmation },
    now: fixture.owner.now(),
  };
}

function runRecoveryChild(
  action: 'apply' | 'rollback',
  statePath: string,
  outputPath?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const args = [RECOVERY_CHILD_SCRIPT, action, statePath];
    if (outputPath) args.push(outputPath);
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Caller-visible text (a result message, a journal `detail`, a journal `path`)
 * must stay bounded to project-relative, human-readable facts:
 *
 * - no absolute path of this machine (fixture root, parent, drive or UNC form);
 * - no provider staging/temporary name (`.tmp`, `.partial`, `.staging`);
 * - no internal transaction/reservation key (`scaffold-tx-…`, `stage-res-…`);
 * - no scaffold file body (the bytes being written are never echoed back).
 *
 * The root and parent checks are kept first, so a leak of the fixture layout
 * is always reported with its own precise label rather than a generic one.
 */
function assertPathFree(text: string, label: string): void {
  assert.equal(text.includes(ROOT), false, `${label} must not contain the absolute project root`);
  assert.equal(text.includes(PARENT), false, `${label} must not contain the project parent path`);
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false, `${label} must not contain an absolute drive path`);
  assert.equal(text.includes('\\\\'), false, `${label} must not contain a UNC path`);
  assert.equal(/\.(tmp|partial|staging)\b/i.test(text), false, `${label} must not contain a provider temp name`);
  assert.equal(/(^|[^A-Za-z0-9_-])(scaffold-tx-|stage-res-)/.test(text), false,
    `${label} must not contain an internal transaction or reservation key`);
  for (const file of PROJECT_SCAFFOLD_TEMPLATE.files) {
    assert.equal(text.includes(file.content), false,
      `${label} must not echo the content of ${file.path}`);
  }
}

/**
 * A caller-visible path field must be a project-relative portable path. This
 * rejects absolute, drive-rooted, UNC and traversal forms, including traversal
 * segments in the middle of an otherwise relative path (for example
 * `safe/../../escape`). Diagnostics use a fixed label, never the rejected value.
 */
function assertRelativeProjectPath(value: string, label: string): void {
  assertPathFree(value, label);
  assert.equal(path.isAbsolute(value), false, `${label} must be project-relative`);
  assert.equal(path.win32.isAbsolute(value), false, `${label} must be project-relative`);
  assert.equal(/^[A-Za-z]:/.test(value), false, `${label} must not be drive-rooted`);
  const segments = value.replace(/\\/g, '/').split('/');
  assert.equal(
    segments.includes('..'),
    false,
    `${label} must stay inside the project`,
  );
}

function assertJournalPathFree(journal: readonly ScaffoldJournalRecord[], label: string): void {
  for (const record of journal) {
    assertPathFree(record.detail ?? '', `${label} journal detail`);
    assertRelativeProjectPath(record.path ?? '', `${label} journal path`);
  }
}

/**
 * Asserts the complete caller-visible surface of one actual result object: its
 * message, every journal `detail`/`path` and every conflict path. Conflict
 * paths are additionally required to remain project-relative. Takes the
 * returned value, so it cannot pass on a literal or a test name.
 */
function assertResultSurfacePathFree(
  result: {
    readonly message: string;
    readonly journal: readonly ScaffoldJournalRecord[];
    readonly conflicts: readonly ScaffoldConflictReport[];
  },
  label: string,
): void {
  assertPathFree(result.message, `${label} result message`);
  assertJournalPathFree(result.journal, label);
  for (const conflict of result.conflicts) {
    assertRelativeProjectPath(conflict.path, `${label} conflict path`);
  }
}

async function matrixRow(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    throw new Error(`[crash window: ${name}] ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

test('preview lists exact normalized paths, ignore proof and a stable binding', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);

  assert.equal(plan.capability, SCAFFOLD_APPLY_CAPABILITY);
  assert.equal(plan.capability, 'off');
  assert.equal(plan.requiresOwnerConfirm, true);
  assert.equal(plan.rootRevision, 'rev-1');
  assert.equal(plan.rootIdentity, 'root-1');
  assert.equal(plan.backupIgnore.effective, true);
  assert.equal(plan.backupIgnore.matchingRule, '/backups/');
  assert.equal(plan.backupIgnore.verifier, 'git-check-ignore-v1');
  assert.equal(plan.backupIgnore.gitignoreSha256, sha256Hex(Buffer.from('/backups/\n', 'utf8')));
  assert.equal(plan.backupIgnore.gitignoreIdentity, fixture.filesystem.objects.get(keyOf(path.join(ROOT, '.gitignore')))?.identity);
  assert.equal(plan.ignoreChanges.length, 1);
  assert.equal(plan.ignoreChanges[0].kind, 'none');
  assert.equal(plan.collisions.length, 0);
  assert.equal(computeScaffoldPlanFingerprint(plan), plan.fingerprint);

  const filePaths = plan.files.map((file) => file.path);
  assert.deepEqual(filePaths, [...filePaths].sort());
  assert.ok(filePaths.includes('README.md'));
  assert.ok(filePaths.includes('Startup.md'));
  assert.ok(filePaths.includes('AGENTS.md'));
  assert.ok(filePaths.includes('CLAUDE.md'));
  assert.ok(filePaths.every((value) => !value.includes('\\') && !value.startsWith('/')));
  assert.equal(plan.files.find((file) => file.path === 'AGENTS.md')?.role, 'orca-adapter');

  const directoryPaths = plan.directories.map((directory) => directory.path);
  for (const required of ['src', 'tests', 'docs', 'docs/handbook', '.Project', '.Project/local', 'data', 'jobs/active', 'jobs/archive', 'backups']) {
    assert.ok(directoryPaths.includes(required), required);
  }
  assert.ok(plan.directories.every((directory) => !directory.path.includes('\\')));

  const second = await createPlan(fixture);
  assert.equal(second.fingerprint, plan.fingerprint);
});

test('template path spelling and collision rejections fail closed', async () => {
  const cases: Array<{ readonly name: string; readonly template: ScaffoldTemplate; readonly reason: string }> = [
    { name: 'traversal', template: template([{ path: '../escape.md', content: 'x' }]), reason: 'invalid-template' },
    { name: 'absolute', template: template([{ path: 'C:/absolute.md', content: 'x' }]), reason: 'invalid-template' },
    { name: 'unc', template: template([{ path: '\\\\server\\share\\x.md', content: 'x' }]), reason: 'invalid-template' },
    { name: 'device', template: template([{ path: '\\\\?\\C:\\x.md', content: 'x' }]), reason: 'invalid-template' },
    { name: 'ads', template: template([{ path: 'notes.md:stream', content: 'x' }]), reason: 'invalid-template' },
    { name: 'backslash', template: template([{ path: 'docs\\x.md', content: 'x' }]), reason: 'invalid-template' },
    { name: 'reserved-name', template: template([{ path: 'con.md', content: 'x' }]), reason: 'invalid-template' },
    {
      name: 'case alias',
      template: template([
        { path: 'README.md', content: 'a' },
        { path: 'readme.md', content: 'b' },
      ]),
      reason: 'template-collision',
    },
    {
      name: 'file and directory',
      template: template([{ path: 'src', content: 'a' }], ['backups', 'src']),
      reason: 'template-collision',
    },
    {
      name: 'file as ancestor',
      template: template([
        { path: 'docs', content: 'a' },
        { path: 'docs/readme.md', content: 'b' },
      ]),
      reason: 'template-collision',
    },
    { name: 'missing backups dir', template: template([{ path: 'README.md', content: 'a' }], []), reason: 'backup-directory-missing' },
    { name: 'too large', template: template([{ path: 'big.md', content: 'x'.repeat(1024 * 1024 + 1) }]), reason: 'template-too-large' },
  ];

  for (const entry of cases) {
    const fixture = makeFixture();
    await expectPlanFailure(fixture, { template: entry.template }, entry.reason);
  }

  assert.equal(isProtectedScaffoldTarget('bot.json'), true);
  assert.equal(isProtectedScaffoldTarget('AGENTS.md'), true);
  assert.equal(isProtectedScaffoldTarget('AGENTS.md', 'orca-adapter'), false);
  assert.equal(isProtectedScaffoldTarget('docs/AGENTS.md', 'orca-adapter'), true);
  assert.equal(isProtectedScaffoldTarget('backups/daily/file.json'), true);
  assert.equal(isProtectedScaffoldTarget('.gitignore'), true);
});

test('approved root and trusted resolution rules', async () => {
  {
    const fixture = makeFixture();
    await expectPlanFailure(fixture, { allowedRoots: [path.join(PARENT, 'elsewhere')] }, 'root-not-approved');
  }
  {
    const fixture = makeFixture();
    await expectPlanFailure(fixture, { protectedRoots: [ROOT] }, 'protected-root-overlap');
  }
  {
    const fixture = makeFixture({ systemRoot: true });
    await expectPlanFailure(fixture, {}, 'project-unresolved');
  }
  {
    const fixture = makeFixture({ botHome: true });
    await expectPlanFailure(fixture, {}, 'project-unresolved');
  }
  {
    const fixture = makeFixture();
    fixture.resolver.failure = { ok: false, reason: 'permission-denied', message: 'denied' };
    await expectPlanFailure(fixture, {}, 'permission-denied');
  }
  {
    const fixture = makeFixture({ rootIdentity: 'root-other' });
    await expectPlanFailure(fixture, {}, 'root-identity-mismatch');
  }
  {
    const fixture = makeFixture({ revision: 'bad revision!' });
    await expectPlanFailure(fixture, {}, 'project-unresolved');
  }
});

test('effective /backups/ ignore, overrides and tracked backups are enforced', async () => {
  {
    const fixture = makeFixture({ gitignore: null });
    await expectPlanFailure(fixture, {}, 'backup-ignore-missing');
  }
  {
    const fixture = makeFixture({ gitignore: 'node_modules/\n' });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // The project file requirement is case-sensitive and anchored: Git on a
    // case-insensitive host would otherwise accept /Backups/.
    const fixture = makeFixture({ gitignore: '/Backups/\n' });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // Trusted overrides can never satisfy the project's own .gitignore rule.
    const fixture = makeFixture({ gitignore: 'node_modules/\n', ignoreOverrides: ['/backups/'] });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // A non-canonical pattern that Git might honour is not accepted as proof of
    // the required project rule.
    const fixture = makeFixture({ gitignore: '/backups/\n[b]ackups/\n' });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // Unsupported bytes fail closed instead of being guessed at.
    const fixture = makeFixture({ gitignore: '/backups/\0\n' });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    const fixture = makeFixture({ gitignore: '/backups/\n!backups/\n' });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    const fixture = makeFixture({ gitignore: '/backups/\n', ignoreOverrides: ['!backups/'] });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // An override that merely participates in the proof is also rejected; it
    // must not obscure which project rule protects the directory.
    const fixture = makeFixture({ gitignore: '/backups/\n', ignoreOverrides: ['/backups/'] });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    // An unavailable verifier fails closed rather than trusting a local parser.
    const fixture = makeFixture({ gitignore: '/backups/\n', ignoreVerifier: {
      id: 'unavailable',
      prove: async () => ({ ok: false, reason: 'verification-unavailable', message: 'not available' }),
    } });
    await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
  }
  {
    const fixture = makeFixture({ trackedPaths: ['backups/daily/manifest.json'] });
    await expectPlanFailure(fixture, {}, 'backup-tracked');
  }
  {
    // A root-level negation of a nested backup path does not unignore the
    // directory itself; the directory rule remains effective.
    const fixture = makeFixture({ gitignore: '/backups/\n!backups/daily\n' });
    const plan = await createPlan(fixture);
    assert.equal(plan.backupIgnore.effective, true);
  }
});

test('protected targets are rejected but root adapter files are template-owned', async () => {
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'bot.json', content: '{}' }]) }, 'protected-target');
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'run-tool.py', content: 'x' }]) }, 'protected-target');
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'system-root.json', content: '{}' }]) }, 'protected-target');
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'AGENTS.md', content: 'x' }]) }, 'protected-target');
  // A non-adapter CLAUDE.md is protected exactly like a non-adapter AGENTS.md.
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'CLAUDE.md', content: 'x' }]) }, 'protected-target');
  await expectPlanFailure(
    makeFixture(),
    { template: template([{ path: 'nested/AGENTS.md', role: 'orca-adapter', content: 'x' }]) },
    'protected-target',
  );
  await expectPlanFailure(
    makeFixture(),
    { template: template([{ path: 'nested/CLAUDE.md', role: 'orca-adapter', content: 'x' }]) },
    'protected-target',
  );
  await expectPlanFailure(makeFixture(), { template: template([{ path: '.gitignore', content: '/backups/' }]) }, 'protected-target');
  await expectPlanFailure(makeFixture(), { template: template([{ path: 'backups/data.json', content: '{}' }]) }, 'protected-target');

  const plan = await createPlan(makeFixture(), {
    template: template([
      { path: 'AGENTS.md', role: 'orca-adapter', content: '# agents' },
      { path: 'CLAUDE.md', role: 'orca-adapter', content: '# claude' },
    ]),
  });
  // Both adapter exceptions are honoured at the project root and both are
  // asserted explicitly, not implied by one another.
  assert.equal(plan.files.find((file) => file.path === 'AGENTS.md')?.role, 'orca-adapter');
  assert.equal(plan.files.find((file) => file.path === 'CLAUDE.md')?.role, 'orca-adapter');
  assert.equal(isProtectedScaffoldTarget('CLAUDE.md'), true);
  assert.equal(isProtectedScaffoldTarget('CLAUDE.md', 'orca-adapter'), false);
  assert.equal(isProtectedScaffoldTarget('docs/CLAUDE.md', 'orca-adapter'), true);
  assert.equal(isProtectedScaffoldTarget('AGENTS.md'), true);
  assert.equal(isProtectedScaffoldTarget('AGENTS.md', 'orca-adapter'), false);
  assert.equal(isProtectedScaffoldTarget('docs/AGENTS.md', 'orca-adapter'), true);
});

// ---------------------------------------------------------------------------
// Collisions and preconditions
// ---------------------------------------------------------------------------

test('existing targets are previewed as collisions and never overwritten', async () => {
  const fixture = makeFixture();
  const existing = fixture.filesystem.addFile('README.md', 'owner content');
  fixture.filesystem.addDirectory('src');

  const plan = await createPlan(fixture);
  assert.equal(plan.collisions.length, 2);
  assert.deepEqual(plan.collisions.map((entry) => entry.path).sort(), ['README.md', 'src']);

  const before = fixture.filesystem.snapshot();
  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(result.reason, 'collision');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md')))?.content, 'owner content');
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md')))?.identity, existing.identity);
  assert.equal(fixture.journal.read(scaffoldTransactionId(plan)) instanceof Promise, true);
});

test('links, reparse points and hard links block preview', async () => {
  for (const unsafe of [{ link: true }, { reparse: true }, { hardLinks: 2 }]) {
    const fixture = makeFixture();
    fixture.filesystem.addFile('README.md', 'target');
    fixture.filesystem.markUnsafe('README.md', unsafe);
    await expectPlanFailure(fixture, {}, 'unsafe-path');
  }
  {
    const fixture = makeFixture();
    fixture.filesystem.addDirectory('docs');
    fixture.filesystem.markUnsafe('docs', { reparse: true });
    await expectPlanFailure(fixture, {}, 'unsafe-path');
  }
});

test('target collisions that appear after preview block apply before any write', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  fixture.filesystem.addFile('README.md', 'intruder');
  const before = fixture.filesystem.snapshot();

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(result.reason, 'collision');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
});

test('an ancestor file that appears after preview blocks apply', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  fixture.filesystem.addFile('docs', 'not a directory');
  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(result.reason, 'ancestor-not-directory');
});

test('on-disk case aliases of planned paths are rejected', async () => {
  {
    const fixture = makeFixture();
    fixture.filesystem.addDirectory('Docs');
    await expectPlanFailure(fixture, {}, 'unsafe-path');
  }
  {
    const fixture = makeFixture();
    fixture.filesystem.addFile('Readme.md', 'existing alias');
    await expectPlanFailure(fixture, {}, 'unsafe-path');
  }
});

test('on-disk Unicode normalization aliases of planned paths are rejected', async () => {
  // U+00E9 (composed) versus U+0065 U+0301 (decomposed): the same name after
  // NFKC folding, and two distinct byte spellings on disk.
  const composed = 'Caf\u00e9.md';
  const decomposed = 'Cafe\u0301.md';
  assert.notEqual(composed, decomposed);
  assert.notEqual(Buffer.from(composed, 'utf8').toString('hex'), Buffer.from(decomposed, 'utf8').toString('hex'));

  {
    const fixture = makeFixture();
    fixture.filesystem.addFile(decomposed, 'existing decomposed alias');
    const result = await createScaffoldPlan(planRequest(fixture, {
      template: template([{ path: composed, content: 'x' }]),
    }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'unsafe-path');
      assert.match(result.message, /case\/Unicode alias/);
    }
  }
  {
    const composedDirectory = 'donn\u00e9es';
    const decomposedDirectory = 'donne\u0301es';
    const fixture = makeFixture();
    fixture.filesystem.addDirectory(decomposedDirectory);
    const result = await createScaffoldPlan(planRequest(fixture, {
      template: template([{ path: 'README.md', content: 'x' }], ['backups', composedDirectory]),
    }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'unsafe-path');
      assert.match(result.message, /case\/Unicode alias/);
    }
  }
  {
    // A decomposed template spelling is not NFC and is rejected up front.
    const fixture = makeFixture();
    const result = await createScaffoldPlan(planRequest(fixture, {
      template: template([{ path: decomposed, content: 'x' }]),
    }));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'invalid-template');
      assert.match(result.message, /not-nfc/);
    }
  }
});

test('root, revision and permission changes between preview and apply are rejected', async () => {
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.project = { ...fixture.resolver.project, revision: 'rev-2' };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.reason, 'revision-mismatch');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.project = { ...fixture.resolver.project, rootIdentity: 'root-2' };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'root-identity-mismatch');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.filesystem.objects.get(keyOf(ROOT))!.identity = 'root-2';
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'root-identity-mismatch');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.failure = { ok: false, reason: 'permission-denied', message: 'denied' };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'permission-denied');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.filesystem.addFile('.gitignore', '/backups/\n# changed\n');
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'backup-ignore-not-effective');
  }
  {
    // The same bytes under a replaced .gitignore identity still invalidate the
    // preview proof.
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.filesystem.addFile('.gitignore', '/backups/\n', 'file-replaced');
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'backup-ignore-not-effective');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.project = { ...fixture.resolver.project, ignoreOverrides: ['/backups/'] };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'backup-ignore-not-effective');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.project = { ...fixture.resolver.project, trackedPaths: ['backups/x'] };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'backup-tracked');
  }
});

test('plan expiry, tampering and confirmation binding are rejected', async () => {
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture, { planTtlMs: 1000 });
    fixture.owner.nowMs += 2000;
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.reason, 'plan-expired');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const tampered: ScaffoldPlan = { ...plan, files: plan.files.map((file, index) => index === 0 ? { ...file, content: 'evil' } : file) };
    const result = await applyPlan(fixture, tampered);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.reason, 'plan-tampered');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const forged: ScaffoldOwnerConfirmation = { ...confirmation, planFingerprint: 'a'.repeat(64) };
    const result = await applyPlan(fixture, plan, forged);
    assert.equal(result.reason, 'confirmation-mismatch');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const expired: ScaffoldOwnerConfirmation = { ...confirmation, expiresAt: '2026-12-07T09:00:00.000Z' };
    const result = await applyPlan(fixture, plan, expired);
    assert.equal(result.reason, 'confirmation-expired');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    fixture.owner.denyConsume = true;
    const result = await applyPlan(fixture, plan, confirmation);
    assert.equal(result.reason, 'confirmation-denied');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    await fixture.owner.consume(confirmation, {
      ownerId: plan.ownerId,
      hostId: plan.hostId,
      projectId: plan.projectId,
      repoId: plan.repoId,
      revision: plan.rootRevision,
      rootIdentity: plan.rootIdentity,
      templateDigest: plan.template.digest,
      planFingerprint: plan.fingerprint,
      now: fixture.owner.now(),
    });
    const result = await applyPlan(fixture, plan, confirmation);
    assert.equal(result.reason, 'confirmation-replayed');
  }
});

// ---------------------------------------------------------------------------
// Apply, rollback, retry
// ---------------------------------------------------------------------------

test('a changed absolute target path after confirmation fails before any provider effect', async () => {
  // The same plan with its original confirmation still applies, and the
  // canonical fingerprint is stable for it.
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    assert.equal(computeScaffoldPlanFingerprint(plan), plan.fingerprint);
    const result = await applyPlan(fixture, plan, confirmation);
    assert.equal(result.code, 'APPLIED');
  }
  // A cloned file target keeps the relative path, bytes, hash and fingerprint,
  // but points somewhere else. The fingerprint must now disagree.
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const before = fixture.filesystem.snapshot();
    const stageCount = fixture.filesystem.stageCount;
    const createCount = fixture.filesystem.createCount;
    const publishCount = fixture.filesystem.publishCount;
    const tampered: ScaffoldPlan = {
      ...plan,
      files: plan.files.map((file, index) => index === 0
        ? { ...file, absolutePath: path.join(PARENT, 'outside.md') }
        : file),
    };
    assert.notEqual(computeScaffoldPlanFingerprint(tampered), plan.fingerprint);

    const result = await applyPlan(fixture, tampered, confirmation);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.reason, 'plan-tampered');
    assert.equal(result.message, 'plan does not match its fingerprint');
    assert.equal(result.rolledBack, false);
    assert.equal(result.createdFiles, 0);
    assert.equal(result.createdDirectories, 0);
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.journal, []);
    assert.equal(fixture.filesystem.stageCount, stageCount);
    assert.equal(fixture.filesystem.createCount, createCount);
    assert.equal(fixture.filesystem.publishCount, publishCount);
    assert.deepEqual(fixture.filesystem.snapshot(), before, 'no provider effect may occur');
    assert.deepEqual(fixture.filesystem.released, []);
    assertResultSurfacePathFree(result, 'tampered file absolute target');
  }
  // Directory targets are bound the same way.
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const before = fixture.filesystem.snapshot();
    const createCount = fixture.filesystem.createCount;
    const tampered: ScaffoldPlan = {
      ...plan,
      directories: plan.directories.map((entry, index) => index === 0
        ? { ...entry, absolutePath: path.join(PARENT, 'outside-directory') }
        : entry),
    };
    assert.notEqual(computeScaffoldPlanFingerprint(tampered), plan.fingerprint);

    const result = await applyPlan(fixture, tampered, confirmation);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.reason, 'plan-tampered');
    assert.equal(result.message, 'plan does not match its fingerprint');
    assert.equal(fixture.filesystem.createCount, createCount);
    assert.equal(fixture.filesystem.stageCount, 0);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'tampered directory absolute target');
  }
  // Rollback compares the same canonical fingerprint before its first effect.
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const applied = await applyPlan(fixture, plan, confirmation);
    assert.equal(applied.code, 'APPLIED');
    const before = fixture.filesystem.snapshot();
    const tampered: ScaffoldPlan = {
      ...plan,
      files: plan.files.map((file, index) => index === 0
        ? { ...file, absolutePath: path.join(PARENT, 'outside.md') }
        : file),
    };
    const result = await rollbackPlan(fixture, tampered);
    assert.equal(result.code, 'PRECONDITION_FAILED');
    assert.equal(result.message, 'plan does not match its fingerprint');
    assert.equal(result.removedFiles, 0);
    assert.equal(result.removedDirectories, 0);
    assert.deepEqual(result.journal, []);
    assert.deepEqual(fixture.filesystem.snapshot(), before, 'rollback must have no effect');
    assertResultSurfacePathFree(result, 'tampered absolute target rollback');
  }
});

test('successful apply is create-only and leaves bytes outside the plan unchanged', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'unrelated owner bytes');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const result = await applyPlan(fixture, plan);

  assert.equal(result.code, 'APPLIED');
  assert.equal(result.rolledBack, false);
  assert.equal(result.createdFiles, plan.files.length);
  assert.equal(result.createdDirectories, plan.directories.length);
  assert.equal(fixture.lock.held, false);
  assert.deepEqual(journalKinds(result).slice(0, 1), ['begin']);
  assert.ok(journalKinds(result).includes('commit'));

  for (const file of plan.files) {
    const object = fixture.filesystem.objects.get(keyOf(file.absolutePath));
    assert.ok(object, file.path);
    assert.equal(object.content, file.content);
    assert.equal(object.identity, result.journal.find((record) => record.kind === 'created-file' && record.path === file.path)?.identity);
  }
  for (const directory of plan.directories) {
    assert.equal(fixture.filesystem.objects.get(keyOf(directory.absolutePath))?.kind, 'directory');
  }

  const after = fixture.filesystem.snapshot();
  for (const [key, value] of before) {
    assert.equal(after.get(key), value, `pre-existing object changed: ${key}`);
  }
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'notes.md')))?.content, 'unrelated owner bytes');

  const replay = await applyPlan(fixture, plan);
  assert.equal(replay.code, 'PRECONDITION_FAILED');
  assert.equal(replay.reason, 'plan-replayed');
});

test('partial write failure rolls back only this transaction and preserves prior bytes', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep me');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  fixture.filesystem.failPublishAt = 3;

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.ok(result.createdFiles > 0);
  assert.equal(journalKinds(result).includes('rolled-back'), true);

  const after = fixture.filesystem.snapshot();
  assert.deepEqual(after, before);
});

test('an identity swap is detected, leaves the foreign file and reports safe conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  let swapped = false;
  fixture.filesystem.onPublish = (targetPath) => {
    if (swapped || path.basename(targetPath).toLowerCase() !== 'readme.md') return;
    swapped = true;
    const object = fixture.filesystem.objects.get(keyOf(targetPath));
    if (object) {
      object.identity = 'foreign-identity';
      object.content = 'foreign bytes';
      object.sha256 = sha256Hex(Buffer.from('foreign bytes', 'utf8'));
    }
  };

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].path, 'README.md');
  assert.equal(result.conflicts[0].reason, 'identity-mismatch');
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md')))?.content, 'foreign bytes');
  // Other files created by the transaction were removed.
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'Startup.md'))), undefined);
});

test('an interrupted transaction resumes idempotently and never duplicates work', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const readme = plan.files.find((file) => file.path === 'README.md');
  assert.ok(readme);
  const identity = 'staged-interrupted';
  fixture.filesystem.addFile('README.md', readme.content, identity);
  seedBegin(fixture, plan, confirmation);
  seedCreatedFile(fixture, plan, 'README.md', readme.content, identity);

  const result = await applyPlan(fixture, plan, confirmation);
  assert.equal(result.code, 'APPLIED');
  assert.equal(result.resumed, true);
  const createdReadmeCount = result.journal.filter((record) => record.kind === 'created-file' && record.path === 'README.md').length;
  assert.equal(createdReadmeCount, 1);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md')))?.identity, identity);
});

test('explicit rollback removes only matching identities and reports conflict otherwise', async () => {
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const readme = plan.files.find((file) => file.path === 'README.md');
    assert.ok(readme);
    fixture.filesystem.addFile('README.md', readme.content, 'owned-1');
    seedBegin(fixture, plan, confirmation);
    seedCreatedFile(fixture, plan, 'README.md', readme.content, 'owned-1');

    const result = await rollbackScaffold({
      plan,
      resolver: fixture.resolver,
      filesystem: fixture.filesystem,
      ownerAuthority: fixture.owner,
      journal: fixture.journal,
      lock: fixture.lock,
    });
    assert.equal(result.code, 'ROLLED_BACK');
    assert.equal(result.removedFiles, 1);
    assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md'))), undefined);

    const again = await rollbackScaffold({
      plan,
      resolver: fixture.resolver,
      filesystem: fixture.filesystem,
      ownerAuthority: fixture.owner,
      journal: fixture.journal,
      lock: fixture.lock,
    });
    assert.equal(again.code, 'ALREADY_ROLLED_BACK');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const readme = plan.files.find((file) => file.path === 'README.md');
    assert.ok(readme);
    fixture.filesystem.addFile('README.md', readme.content, 'foreign-1');
    seedBegin(fixture, plan, confirmation);
    seedCreatedFile(fixture, plan, 'README.md', readme.content, 'owned-1');

    const result = await rollbackScaffold({
      plan,
      resolver: fixture.resolver,
      filesystem: fixture.filesystem,
      ownerAuthority: fixture.owner,
      journal: fixture.journal,
      lock: fixture.lock,
    });
    assert.equal(result.code, 'ROLLBACK_CONFLICT');
    assert.equal(result.conflicts.length, 1);
    assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md')))?.identity, 'foreign-1');
  }
});

test('existing implied parent directories are reused and do not count as collisions', async () => {
  const fixture = makeFixture();
  const docs = fixture.filesystem.addDirectory('docs');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  assert.equal(plan.collisions.length, 0);
  assert.equal(plan.directories.find((directory) => directory.path === 'docs')?.declared, false);

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'APPLIED');
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'docs')))?.identity, docs.identity);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'docs/handbook')))?.kind, 'directory');
  for (const [key, value] of before) {
    if (key === keyOf(path.join(ROOT, 'docs'))) continue;
    assert.equal(fixture.filesystem.snapshot().get(key), value);
  }
});

test('unrelated tracked paths do not block, but tracked backup paths do', async () => {
  {
    const fixture = makeFixture({ trackedPaths: ['src/app.ts'] });
    const plan = await createPlan(fixture);
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'APPLIED');
  }
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.resolver.project = { ...fixture.resolver.project, trackedPaths: ['backups/daily/x.json'] };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.reason, 'backup-tracked');
  }
});

test('a journal failure before effects leaves the tree untouched', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  fixture.journal.failOnce.add('begin');
  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'RECOVERY_REQUIRED');
  assert.equal(result.reason, 'journal-failed');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
});

test('lock contention blocks without a journal or effects', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  fixture.lock.contended = true;
  const before = fixture.filesystem.snapshot();
  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(result.reason, 'lock-contended');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
});

// ---------------------------------------------------------------------------
// Created-object identity, staged lifecycle and journal uncertainty
// ---------------------------------------------------------------------------

test('a created directory whose identity cannot be journaled is removed, not left behind', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  fixture.journal.failOnce.add('created-directory');

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.equal(result.reason, 'journal-failed');
  assert.deepEqual(fixture.filesystem.snapshot(), before, 'the unrecorded directory must be removed');
  assert.equal(journalKinds(result).includes('created-directory'), false);
  assert.equal(journalKinds(result).at(-1), 'rolled-back');
  assert.equal(journalKinds(result).filter((kind) => kind === 'removed-directory').length, 1);
});

test('a created directory that cannot be journaled or removed is surfaced as a conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  fixture.journal.failOnce.add('created-directory');
  fixture.filesystem.failRemove = true;

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [['.AI', 'io-error']]);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, '.AI')))?.kind, 'directory');
  assert.equal(journalKinds(result).includes('rolled-back'), false);
});

test('an interrupted directory create without a recorded identity is surfaced instead of rolled back', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  seedBegin(fixture, plan, confirmation);
  fixture.journal.seed({
    schemaVersion: 1,
    sequence: 1,
    transactionId: scaffoldTransactionId(plan),
    planFingerprint: plan.fingerprint,
    kind: 'intent-directory',
    at: fixture.owner.now(),
    path: 'src',
  });
  // The declared directory exists but its identity was never journaled
  // (simulated crash between createDirectory and the created-directory append).
  fixture.filesystem.addDirectory('src', 'dir-crashed');

  const result = await applyPlan(fixture, plan, confirmation);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [['src', 'identity-mismatch']]);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'src')))?.identity, 'dir-crashed');
  assert.equal(journalKinds(result).includes('rolled-back'), false);
});

test('an interrupted file publish with a foreign identity is surfaced as a conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  seedBegin(fixture, plan, confirmation);
  seedIntentFile(fixture, plan, first.path, 'staged-owned', 'stage-1', first.sha256);
  fixture.filesystem.addFile(first.path, first.content, 'foreign-1');

  const result = await applyPlan(fixture, plan, confirmation);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.ok(result.conflicts.some((conflict) => conflict.path === first.path && conflict.reason === 'identity-mismatch'));
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity, 'foreign-1');
  assert.equal(journalKinds(result).includes('rolled-back'), false);
});

test('a staged file on the wrong volume is discarded before any rollback claim', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const before = fixture.filesystem.snapshot();
  fixture.filesystem.stageVolumeId = 'volume-2';

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.equal(fixture.filesystem.staged.size, 0, 'no staged object may survive');
  assert.equal(fixture.filesystem.released.length, 1);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
});

test('a journal failure while recording a staged file discards the staged object', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const before = fixture.filesystem.snapshot();
  fixture.journal.failOnce.add('intent-file');

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.equal(result.reason, 'journal-failed');
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assert.equal(journalKinds(result).includes('intent-file'), false);
  assertResultSurfacePathFree(result, 'row 6 staged-intent journal failure');
});

test('a publication failure discards the staged object before claiming rollback', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const before = fixture.filesystem.snapshot();
  fixture.filesystem.failPublishAt = 1;

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assert.ok(journalKinds(result).includes('released-stage'));
  assertResultSurfacePathFree(result, 'row 8/10 publication failure discard');
});

test('a replaced staged identity is retained and reported, never silently deleted', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const firstFile = plan.files[0].path;
  fixture.filesystem.failPublishAt = 1;
  fixture.filesystem.stageStoredIdentityOverride = 'foreign-staged';

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[firstFile, 'identity-mismatch']]);
  assert.equal(fixture.filesystem.staged.size, 1);
  assert.equal([...fixture.filesystem.staged.values()][0]?.identity, 'foreign-staged');
  assert.equal(fixture.filesystem.released.length, 0);
  assert.equal(journalKinds(result).includes('rolled-back'), false);
});

test('a staged cleanup failure is recovery-relevant and never a rollback claim', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const firstFile = plan.files[0].path;
  fixture.filesystem.failPublishAt = 1;
  fixture.filesystem.failRelease = true;

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[firstFile, 'io-error']]);
  assert.equal(fixture.filesystem.staged.size, 1, 'the owned staged object is retained and reported');
  assert.match(result.message, /file could not be published/);
});

test('a publish that does not preserve the staged identity leaves an unowned target reported as a conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const firstFile = plan.files[0];
  fixture.filesystem.publishIdentityOverride = 'foreign-target';

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  // The foreign target is retained, so its ancestors cannot be emptied either;
  // every retained object is reported rather than hidden by a rollback claim.
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [
    [firstFile.path, 'identity-mismatch'],
    ['.AI/.Skills/orca-console', 'not-empty'],
    ['.AI/.Skills', 'not-empty'],
    ['.AI', 'not-empty'],
  ]);
  assert.equal(fixture.filesystem.objects.get(keyOf(firstFile.absolutePath))?.identity, 'foreign-target');
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md'))), undefined);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.equal(journalKinds(result).includes('commit'), false);
});

test('a rollback journal failure is recovery-required and a retry completes the rollback', async () => {
  for (const kind of ['rollback-start', 'removed-file', 'rolled-back'] as const) {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const before = fixture.filesystem.snapshot();
    fixture.filesystem.failPublishAt = 3;
    fixture.journal.failOnce.add(kind);

    const result = await applyPlan(fixture, plan, confirmation);
    assert.equal(result.code, 'RECOVERY_REQUIRED', kind);
    assert.equal(result.rolledBack, false, kind);
    assert.equal(result.reason, 'journal-failed', kind);
    assert.equal(journalKinds(result).includes('rolled-back'), false, kind);
    assert.deepEqual(fixture.filesystem.snapshot(), before, kind);
    assert.equal(fixture.filesystem.staged.size, 0, kind);
    assertResultSurfacePathFree(result, `row 13 rollback journal failure (${kind})`);

    const retry = await rollbackPlan(fixture, plan);
    assert.equal(retry.code, 'ROLLED_BACK', kind);
    assert.equal(retry.removedFiles, 0, kind);
    assert.equal(retry.conflicts.length, 0, kind);
    assert.ok(journalKinds(retry).includes('rolled-back'), kind);
    assertResultSurfacePathFree(retry, `row 13 rollback journal retry (${kind})`);
  }
});

test('an explicit rollback whose terminal journal record fails is recovery-required until retried', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const readme = plan.files.find((file) => file.path === 'README.md');
  assert.ok(readme);
  fixture.filesystem.addFile('README.md', readme.content, 'owned-1');
  seedBegin(fixture, plan, confirmation);
  seedCreatedFile(fixture, plan, 'README.md', readme.content, 'owned-1');
  fixture.journal.failOnce.add('rolled-back');

  const result = await rollbackPlan(fixture, plan);
  assert.equal(result.code, 'RECOVERY_REQUIRED');
  assert.equal(result.removedFiles, 1);
  assert.equal(journalKinds(result).includes('rolled-back'), false);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md'))), undefined);
  assertResultSurfacePathFree(result, 'row 14 explicit terminal journal failure');

  const retry = await rollbackPlan(fixture, plan);
  assert.equal(retry.code, 'ROLLED_BACK');
  assert.equal(retry.removedFiles, 0);
  assertResultSurfacePathFree(retry, 'row 14 explicit terminal journal retry');
  const again = await rollbackPlan(fixture, plan);
  assert.equal(again.code, 'ALREADY_ROLLED_BACK');
  assertResultSurfacePathFree(again, 'row 14 explicit terminal journal repeated');
});

test('an interrupted transaction discards exactly the staged identity journaled for it', async () => {
  {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const readme = plan.files.find((file) => file.path === 'README.md');
    assert.ok(readme);
    seedBegin(fixture, plan, confirmation);
    seedIntentFile(fixture, plan, 'README.md', 'staged-owned', 'stage-1', readme.sha256);
    fixture.filesystem.staged.set('stage-1', {
      identity: 'staged-owned',
      content: readme.content,
      sha256: readme.sha256,
      bytes: readme.bytes,
      volumeId: fixture.filesystem.volumeId,
    });

    const result = await rollbackPlan(fixture, plan);
    assert.equal(result.code, 'ROLLED_BACK');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.deepEqual(fixture.filesystem.discarded, ['stage-1']);
    assert.ok(journalKinds(result).includes('discarded-staged'));
  }
  {
    // A staged object whose identity no longer matches the journal is retained.
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const readme = plan.files.find((file) => file.path === 'README.md');
    assert.ok(readme);
    seedBegin(fixture, plan, confirmation);
    seedIntentFile(fixture, plan, 'README.md', 'staged-owned', 'stage-1', readme.sha256);
    fixture.filesystem.staged.set('stage-1', {
      identity: 'foreign-staged',
      content: readme.content,
      sha256: readme.sha256,
      bytes: readme.bytes,
      volumeId: fixture.filesystem.volumeId,
    });

    const result = await rollbackPlan(fixture, plan);
    assert.equal(result.code, 'ROLLBACK_CONFLICT');
    assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [['README.md', 'identity-mismatch']]);
    assert.equal(fixture.filesystem.staged.get('stage-1')?.identity, 'foreign-staged');
  }
});

test('an interruption after the durable reservation but before staging is recovered as an absent reservation', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptAfterReservation = 1;

  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assert.equal(interrupted.rolledBack, false);
  assert.equal(interrupted.reason, 'engine-failed');
  assert.equal(fixture.filesystem.stageCount, 0, 'the reservation append precedes any staging');
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.equal(fixture.filesystem.released.length, 0);
  assert.equal(journalKinds(interrupted).includes('stage-reservation'), true);
  assert.equal(journalKinds(interrupted).includes('intent-file'), false);
  assert.equal(journalKinds(interrupted).includes('rollback-start'), false,
    'an interruption is not an in-process rollback');
  const reservationRow = interrupted.journal.find((record) => record.kind === 'stage-reservation');
  assert.equal(reservationRow?.path, first.path);
  assert.equal(reservationRow?.reservationId, reservationId);
  assert.equal(reservationRow?.sha256, first.sha256);
  assert.equal(reservationRow?.bytes, first.bytes);

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLED_BACK');
  assert.equal(recovered.conflicts.length, 0);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.released, [], 'nothing was staged, so nothing is discarded');
  const releasedRow = recovered.journal.find((record) => record.kind === 'released-stage');
  assert.equal(releasedRow?.reservationId, reservationId);
  assert.equal(releasedRow?.path, first.path);
  assert.equal(releasedRow?.identity, undefined);
  assert.equal(releasedRow?.detail, 'stage reservation has no object');
  assert.equal(journalKinds(recovered).includes('rolled-back'), true);
  assert.deepEqual(fixture.filesystem.snapshot(), before, 'the exact pre-apply tree is restored');
  assertResultSurfacePathFree(interrupted, 'row 2 reserved-before-stage interruption');
  assertResultSurfacePathFree(recovered, 'row 2 reserved-before-stage recovery');

  const again = await rollbackPlan(fixture, plan);
  assert.equal(again.code, 'ALREADY_ROLLED_BACK');
  assertResultSurfacePathFree(again, 'row 2 reserved-before-stage repeated rollback');
});

test('an interruption after the staged object exists but before its identity is journaled is recovered from the reservation', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;

  const interrupted = await applyPlan(fixture, plan, confirmation);
  // The provider created the object, but the process never journaled or kept
  // its identity. The only durable handle is the reservation.
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assert.notEqual(interrupted.code, 'FAILED_ROLLED_BACK');
  assert.equal(interrupted.rolledBack, false);
  assert.equal(interrupted.reason, 'engine-failed');
  assert.equal(fixture.filesystem.staged.size, 1, 'the staged artifact survives the interruption');
  const staged = fixture.filesystem.staged.get(reservationId);
  assert.ok(staged);
  assert.equal(journalKinds(interrupted).includes('intent-file'), false);
  assert.equal(journalKinds(interrupted).includes('created-file'), false);
  assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
  const reservationRow = interrupted.journal.find((record) => record.kind === 'stage-reservation');
  assert.equal(reservationRow?.reservationId, reservationId);
  assert.equal(reservationRow?.bytes, first.bytes);

  // A fresh invocation uses only the durable journal and the provider metadata.
  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLED_BACK');
  assert.notEqual(recovered.code, 'ROLLBACK_CONFLICT');
  assert.equal(recovered.conflicts.length, 0);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  const releasedRow = recovered.journal.find((record) => record.kind === 'released-stage');
  assert.equal(releasedRow?.reservationId, reservationId);
  assert.equal(releasedRow?.identity, staged.identity);
  assert.equal(releasedRow?.detail, 'staged object discarded');
  assert.equal(journalKinds(recovered).at(-1), 'rolled-back');
  assert.deepEqual(fixture.filesystem.snapshot(), before, 'no staged artifact and no project object survives');

  const again = await rollbackPlan(fixture, plan);
  assert.equal(again.code, 'ALREADY_ROLLED_BACK');
  assert.equal(fixture.filesystem.releaseCount, 1, 'a released reservation is not inspected twice');
});

test('a fresh child process recovers a pre-return stage death from the durable reservation', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  const directory = await createSuiteTempDir('orca-scaffold-recovery-');
  try {
    const statePath = path.join(directory, 'state.json');
    await writeFile(statePath, JSON.stringify(serializeDurableState(fixture, plan, confirmation)), 'utf8');

    const crashedProcess = await runRecoveryChild('apply', statePath);
    assert.equal(crashedProcess.code, 77, `the child must die inside stageFile: ${crashedProcess.stderr}`);
    const crashed = JSON.parse(await readFile(statePath, 'utf8')) as ChildDurableState;

    assert.equal(crashed.journal.filter((record) => record.kind === 'stage-reservation').length, 1);
    assert.equal(crashed.journal.some((record) => record.kind === 'intent-file'), false);
    assert.equal(crashed.journal.some((record) => record.kind === 'created-file'), false);
    assert.equal(crashed.journal.some((record) => record.kind === 'rollback-start'), false,
      'the dying transaction process must not run rollback or cleanup');
    assert.equal(Object.keys(crashed.staged).length, 1, 'the staged artifact survives the process death');
    assert.equal(crashed.staged[reservationId]?.content, first.content);
    assert.equal(crashed.staged[reservationId]?.sha256, first.sha256);
    assert.deepEqual(crashed.released, []);
    const stagedIdentity = crashed.staged[reservationId]?.identity;
    assert.ok(stagedIdentity);

    // A reservation whose durable operation binding changed cannot be released
    // by a fresh process: the object is retained and reported, not deleted.
    const tamperedPath = path.join(directory, 'tampered-state.json');
    const tampered = JSON.parse(JSON.stringify(crashed)) as ChildDurableState;
    const ownedReservation = tampered.reservations[reservationId];
    assert.ok(ownedReservation);
    tampered.reservations[reservationId] = { ...ownedReservation, transactionId: 'scaffold-tx-foreign' };
    await writeFile(tamperedPath, JSON.stringify(tampered), 'utf8');
    const tamperedOutputPath = path.join(directory, 'tampered-result.json');
    const tamperedProcess = await runRecoveryChild('rollback', tamperedPath, tamperedOutputPath);
    assert.equal(tamperedProcess.code, 0, tamperedProcess.stderr);
    const tamperedOutput = JSON.parse(await readFile(tamperedOutputPath, 'utf8')) as ChildDurableOutput;
    assert.equal(tamperedOutput.result.code, 'ROLLBACK_CONFLICT');
    assert.deepEqual(tamperedOutput.result.conflicts.map((conflict) => [conflict.path, conflict.reason]),
      [[first.path, 'identity-mismatch']]);
    assert.equal(tamperedOutput.state.staged[reservationId]?.identity, stagedIdentity);
    assert.deepEqual(tamperedOutput.state.released, []);
    assert.equal(tamperedOutput.state.journal.some((record) => record.kind === 'rolled-back'), false);
    assertResultSurfacePathFree(tamperedOutput.result, 'row 17 child tampered-state recovery');

    // A genuinely fresh process, with only the serialized journal and provider
    // state, proves the binding and discards exactly the reserved object.
    const recoveredPath = path.join(directory, 'recovered-result.json');
    const recoveredProcess = await runRecoveryChild('rollback', statePath, recoveredPath);
    assert.equal(recoveredProcess.code, 0, recoveredProcess.stderr);
    const recovered = JSON.parse(await readFile(recoveredPath, 'utf8')) as ChildDurableOutput;
    const rollbackResult = recovered.result as ScaffoldRollbackResult;
    assert.equal(rollbackResult.code, 'ROLLED_BACK');
    assert.equal(rollbackResult.conflicts.length, 0);
    assert.deepEqual(recovered.state.released, [reservationId]);
    assert.equal(Object.keys(recovered.state.staged).length, 0);
    const releasedRow = recovered.state.journal.find((record) => record.kind === 'released-stage');
    assert.equal(releasedRow?.reservationId, reservationId);
    assert.equal(releasedRow?.identity, stagedIdentity);
    assert.equal(releasedRow?.detail, 'staged object discarded');
    assert.equal(recovered.state.journal.at(-1)?.kind, 'rolled-back');
    assert.ok(rollbackResult.removedDirectories > 0);
    for (const directoryEntry of plan.directories) {
      assert.equal(recovered.state.objects[keyOf(directoryEntry.absolutePath)], undefined, directoryEntry.path);
    }
    for (const file of plan.files) {
      assert.equal(recovered.state.objects[keyOf(file.absolutePath)], undefined, file.path);
    }
    assertResultSurfacePathFree(rollbackResult, 'row 4 fresh child process recovery');
    // The provider's serialized staged record holds the artifact itself (its
    // content and hashes) but must never reference the project layout.
    for (const entry of Object.values(crashed.staged)) {
      const serialized = JSON.stringify(entry);
      assert.equal(serialized.includes(ROOT), false, 'the serialized staged record must not contain the project root');
      assert.equal(serialized.includes(PARENT), false, 'the serialized staged record must not contain the project parent');
    }

    // Repeated recovery is idempotent and cannot delete or report twice.
    const againPath = path.join(directory, 'again-result.json');
    const againProcess = await runRecoveryChild('rollback', statePath, againPath);
    assert.equal(againProcess.code, 0, againProcess.stderr);
    const again = JSON.parse(await readFile(againPath, 'utf8')) as ChildDurableOutput;
    assert.equal(again.result.code, 'ALREADY_ROLLED_BACK');
    assert.deepEqual(again.state.released, [reservationId]);
    assertResultSurfacePathFree(again.result, 'row 4 fresh child process repeated recovery');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a serialized reservation-only stage state stays fail-closed in a fresh process', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  const directory = await createSuiteTempDir('orca-scaffold-reservation-only-');
  try {
    // A real child creates the staged object and reservation, then dies inside
    // the provider. Only its serialized state crosses the process boundary.
    const crashedPath = path.join(directory, 'crashed.json');
    await writeFile(crashedPath, JSON.stringify(serializeDurableState(fixture, plan, confirmation)), 'utf8');
    const crashedProcess = await runRecoveryChild('apply', crashedPath);
    assert.equal(crashedProcess.code, 77, `the child must die inside stageFile: ${crashedProcess.stderr}`);
    const crashed = JSON.parse(await readFile(crashedPath, 'utf8')) as ChildDurableState;
    assert.equal(Object.keys(crashed.staged).length, 1);
    const binding = crashed.reservations[reservationId];
    assert.ok(binding);

    // Remove only the staged object from an independent serialized copy. The
    // durable reservation binding, journal and identity counter stay as they
    // were written by the first process.
    const reservationOnly = JSON.parse(JSON.stringify(crashed)) as ChildDurableState;
    delete reservationOnly.staged[reservationId];
    const statePath = path.join(directory, 'reservation-only.json');
    await writeFile(statePath, JSON.stringify(reservationOnly), 'utf8');
    const nextIdentity = reservationOnly.nextIdentity;
    const released = [...reservationOnly.released];

    const outputPath = path.join(directory, 'reservation-only-result.json');
    const retriedProcess = await runRecoveryChild('apply', statePath, outputPath);
    assert.equal(retriedProcess.code, 2, retriedProcess.stderr);
    const retried = JSON.parse(await readFile(outputPath, 'utf8')) as ChildDurableOutput;
    assert.equal(retried.result.code, 'ROLLBACK_CONFLICT');
    assert.equal(retried.state.staged[reservationId], undefined, 'no staged object may be created');
    assert.deepEqual(retried.state.reservations[reservationId], binding,
      'the serialized binding must be preserved');
    assert.equal(retried.state.nextIdentity, nextIdentity, 'no identity may be generated');
    assert.deepEqual(retried.state.released, released);
    assert.equal(retried.state.journal.some((record) => record.kind === 'released-stage'), false);
    assert.equal(retried.state.journal.some((record) => record.kind === 'rolled-back'), false);
    assert.equal(retried.state.journal.some((record) => record.kind === 'rollback-conflict'), true);
    assert.equal(retried.state.objects[keyOf(first.absolutePath)], undefined);
    assertResultSurfacePathFree(retried.result, 'serialized reservation-only retry');

    // The terminal conflict keeps a second fresh process fail-closed.
    const againPath = path.join(directory, 'reservation-only-again.json');
    const againProcess = await runRecoveryChild('apply', statePath, againPath);
    assert.equal(againProcess.code, 2, againProcess.stderr);
    const again = JSON.parse(await readFile(againPath, 'utf8')) as ChildDurableOutput;
    assert.equal(again.result.code, 'ROLLBACK_CONFLICT');
    assert.equal((again.result as ScaffoldApplyResult).reason, 'plan-replayed');
    assert.equal(again.state.staged[reservationId], undefined);
    assert.deepEqual(again.state.reservations[reservationId], binding);
    assert.equal(again.state.nextIdentity, nextIdentity);
    assert.deepEqual(again.state.released, released);
    assertResultSurfacePathFree(again.result, 'serialized reservation-only repeated retry');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stage retries fail closed when the durable reservation or staged object no longer matches', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly mutate: (fixture: Fixture, reservationId: string) => void;
  }> = [
    {
      name: 'transaction',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { transactionId: string }).transactionId = 'scaffold-tx-foreign';
      },
    },
    {
      name: 'relative path',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { relativePath: string }).relativePath = 'foreign/path.md';
      },
    },
    {
      name: 'absolute target path',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { targetPath: string }).targetPath = path.join(ROOT, 'foreign.md');
      },
    },
    {
      name: 'content hash',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { sha256: string }).sha256 = 'f'.repeat(64);
      },
    },
    {
      name: 'byte length',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { bytes: number }).bytes += 1;
      },
    },
    {
      name: 'replaced stage identity',
      mutate: (fixture, reservationId) => {
        const staged = fixture.filesystem.staged.get(reservationId);
        assert.ok(staged);
        staged.identity = 'foreign-staged';
      },
    },
    {
      name: 'replaced stage content',
      mutate: (fixture, reservationId) => {
        const staged = fixture.filesystem.staged.get(reservationId);
        assert.ok(staged);
        staged.content = 'foreign bytes';
      },
    },
  ];

  for (const testCase of cases) {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const first = plan.files[0];
    const reservationId = reservationIdFor(plan, first.path, first.sha256);
    fixture.interruptions.interruptBeforeStageReturn = 1;
    const interrupted = await applyPlan(fixture, plan, confirmation);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED', testCase.name);
    assertResultSurfacePathFree(interrupted, `row 16 stage retry interrupted (${testCase.name})`);
    const staged = fixture.filesystem.staged.get(reservationId);
    assert.ok(staged, testCase.name);
    const evidence = { ...staged };
    testCase.mutate(fixture, reservationId);

    const retried = await applyPlan(fixture, plan, confirmation);
    assert.equal(retried.code, 'ROLLBACK_CONFLICT', testCase.name);
    assert.equal(retried.rolledBack, false, testCase.name);
    assert.ok(retried.conflicts.some((conflict) => conflict.path === first.path), testCase.name);
    assert.ok(fixture.filesystem.staged.get(reservationId), `${testCase.name}: the staged evidence must be preserved`);
    assert.deepEqual(fixture.filesystem.released, [], testCase.name);
    assert.equal(journalKinds(retried).includes('rolled-back'), false, testCase.name);
    assert.equal(journalKinds(retried).includes('rollback-conflict'), true, testCase.name);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined, testCase.name);
    if (testCase.name !== 'replaced stage identity' && testCase.name !== 'replaced stage content') {
      assert.equal(fixture.filesystem.staged.get(reservationId)?.identity, evidence.identity, testCase.name);
    }
    assertResultSurfacePathFree(retried, `row 16 stage retry (${testCase.name})`);
  }
});

/**
 * Builds the crash window where a durable stage reservation survives but its
 * staged object does not: interrupt the first apply inside the stage provider,
 * then optionally delete only the staged entry. The reservation binding, the
 * journal and every created directory remain exactly as the provider left them.
 */
async function seedStageRetryState(options: { readonly removeStaged: boolean }): Promise<{
  fixture: Fixture;
  plan: ScaffoldPlan;
  confirmation: ScaffoldOwnerConfirmation;
  first: ScaffoldPlanFile;
  reservationId: string;
}> {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assertResultSurfacePathFree(interrupted, 'stage retry seed interruption');
  assert.ok(fixture.filesystem.staged.get(reservationId));
  assert.ok(fixture.filesystem.reservations.get(reservationId));
  if (options.removeStaged) fixture.filesystem.staged.delete(reservationId);
  return { fixture, plan, confirmation, first, reservationId };
}

test('a reservation-only stage binding fails closed and retains all durable evidence', async () => {
  const { fixture, plan, confirmation, first, reservationId } = await seedStageRetryState({
    removeStaged: true,
  });
  const binding = { ...fixture.filesystem.reservations.get(reservationId)! };
  const identityCounter = fixture.filesystem.identityCounter;
  const stageCount = fixture.filesystem.stageCount;
  const createCount = fixture.filesystem.createCount;
  const publishCount = fixture.filesystem.publishCount;

  const retried = await applyPlan(fixture, plan, confirmation);
  assert.equal(retried.code, 'ROLLBACK_CONFLICT');
  assert.equal(retried.rolledBack, false);
  assert.deepEqual(retried.conflicts.map((conflict) => [conflict.path, conflict.reason]),
    [[first.path, 'identity-mismatch']]);
  assert.equal(fixture.filesystem.staged.has(reservationId), false, 'no staged object may be recreated');
  assert.deepEqual(fixture.filesystem.reservations.get(reservationId), binding,
    'the durable reservation binding is preserved exactly');
  assert.equal(fixture.filesystem.identityCounter, identityCounter, 'no new identity may be generated');
  assert.equal(fixture.filesystem.stageCount, stageCount + 1, 'the retry reaches the provider exactly once');
  assert.equal(fixture.filesystem.createCount, createCount, 'no directory may be created on the retry');
  assert.equal(fixture.filesystem.publishCount, publishCount, 'nothing may be published');
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined);
  assert.deepEqual(fixture.filesystem.released, []);
  assert.equal(journalKinds(retried).includes('released-stage'), false,
    'an unproven reservation may not be reported as released');
  assert.equal(journalKinds(retried).includes('rolled-back'), false);
  assert.equal(journalKinds(retried).includes('rollback-conflict'), true);
  assertResultSurfacePathFree(retried, 'reservation-only retry');

  // A repeated call remains fail-closed and still changes no provider state.
  const objectsBefore = fixture.filesystem.snapshot();
  const repeated = await applyPlan(fixture, plan, confirmation);
  assert.equal(repeated.code, 'ROLLBACK_CONFLICT');
  assert.equal(repeated.reason, 'plan-replayed');
  assert.equal(fixture.filesystem.staged.has(reservationId), false);
  assert.deepEqual(fixture.filesystem.reservations.get(reservationId), binding);
  assert.equal(fixture.filesystem.identityCounter, identityCounter);
  assert.deepEqual(fixture.filesystem.snapshot(), objectsBefore);
  assert.deepEqual(fixture.filesystem.released, []);
  assertResultSurfacePathFree(repeated, 'reservation-only repeated retry');
});

test('reservation-only bindings that disagree with the retry request are rejected and preserved', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly mutate: (fixture: Fixture, reservationId: string) => void;
  }> = [
    {
      name: 'transaction id',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { transactionId: string }).transactionId = 'scaffold-tx-foreign';
      },
    },
    {
      name: 'relative path',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { relativePath: string }).relativePath = 'foreign/path.md';
      },
    },
    {
      name: 'absolute target path',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { targetPath: string }).targetPath = path.join(ROOT, 'foreign.md');
      },
    },
    {
      name: 'content hash',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { sha256: string }).sha256 = 'f'.repeat(64);
      },
    },
    {
      name: 'byte length',
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { bytes: number }).bytes += 1;
      },
    },
  ];

  for (const testCase of cases) {
    const { fixture, plan, confirmation, first, reservationId } = await seedStageRetryState({
      removeStaged: true,
    });
    testCase.mutate(fixture, reservationId);
    const mutatedBinding = { ...fixture.filesystem.reservations.get(reservationId)! };
    const identityCounter = fixture.filesystem.identityCounter;
    const stageCount = fixture.filesystem.stageCount;
    const createCount = fixture.filesystem.createCount;
    const publishCount = fixture.filesystem.publishCount;

    const retried = await applyPlan(fixture, plan, confirmation);
    assert.equal(retried.code, 'ROLLBACK_CONFLICT', testCase.name);
    assert.equal(retried.rolledBack, false, testCase.name);
    assert.ok(retried.conflicts.some((conflict) => conflict.path === first.path), testCase.name);
    assert.equal(fixture.filesystem.staged.has(reservationId), false,
      `${testCase.name}: no staged object may be created`);
    assert.deepEqual(fixture.filesystem.reservations.get(reservationId), mutatedBinding,
      `${testCase.name}: the mismatched binding must be preserved`);
    assert.equal(fixture.filesystem.identityCounter, identityCounter,
      `${testCase.name}: no new identity may be generated`);
    assert.equal(fixture.filesystem.stageCount, stageCount + 1, testCase.name);
    assert.equal(fixture.filesystem.createCount, createCount,
      `${testCase.name}: no directory may be created`);
    assert.equal(fixture.filesystem.publishCount, publishCount,
      `${testCase.name}: nothing may be published`);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined, testCase.name);
    assert.deepEqual(fixture.filesystem.released, [], testCase.name);
    assert.equal(journalKinds(retried).includes('released-stage'), false, testCase.name);
    assert.equal(journalKinds(retried).includes('rolled-back'), false, testCase.name);
    assert.equal(journalKinds(retried).includes('rollback-conflict'), true, testCase.name);
    assertResultSurfacePathFree(retried, `reservation-only mismatch (${testCase.name})`);
  }
});

test('missing or empty stage identities are rejected without creating, replacing or discarding evidence', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly removeStaged: boolean;
    readonly mutate: (fixture: Fixture, reservationId: string) => void;
  }> = [
    {
      name: 'empty reserved identity with an object present',
      removeStaged: false,
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { identity: string }).identity = '';
      },
    },
    {
      name: 'missing reserved identity with an object present',
      removeStaged: false,
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        delete (reservation as { identity?: string }).identity;
      },
    },
    {
      name: 'empty reserved identity without an object',
      removeStaged: true,
      mutate: (fixture, reservationId) => {
        const reservation = fixture.filesystem.reservations.get(reservationId);
        assert.ok(reservation);
        (reservation as { identity: string }).identity = '';
      },
    },
    {
      name: 'empty staged identity with a matching binding',
      removeStaged: false,
      mutate: (fixture, reservationId) => {
        const staged = fixture.filesystem.staged.get(reservationId);
        assert.ok(staged);
        staged.identity = '';
      },
    },
  ];

  for (const testCase of cases) {
    const { fixture, plan, confirmation, first, reservationId } = await seedStageRetryState({
      removeStaged: testCase.removeStaged,
    });
    testCase.mutate(fixture, reservationId);
    const binding = { ...fixture.filesystem.reservations.get(reservationId)! };
    const stagedEvidence = fixture.filesystem.staged.get(reservationId);
    const stagedBefore = stagedEvidence === undefined ? undefined : { ...stagedEvidence };
    const identityCounter = fixture.filesystem.identityCounter;
    const stageCount = fixture.filesystem.stageCount;
    const createCount = fixture.filesystem.createCount;
    const publishCount = fixture.filesystem.publishCount;

    const retried = await applyPlan(fixture, plan, confirmation);
    assert.equal(retried.code, 'ROLLBACK_CONFLICT', testCase.name);
    assert.equal(retried.rolledBack, false, testCase.name);
    assert.ok(retried.conflicts.some((conflict) => conflict.path === first.path), testCase.name);
    assert.deepEqual(fixture.filesystem.reservations.get(reservationId), binding,
      `${testCase.name}: the binding must be preserved`);
    if (stagedBefore === undefined) {
      assert.equal(fixture.filesystem.staged.has(reservationId), false, testCase.name);
    } else {
      assert.deepEqual(fixture.filesystem.staged.get(reservationId), stagedBefore,
        `${testCase.name}: the staged evidence must be preserved`);
    }
    assert.equal(fixture.filesystem.identityCounter, identityCounter,
      `${testCase.name}: no new identity may be generated`);
    assert.equal(fixture.filesystem.stageCount, stageCount + 1, testCase.name);
    assert.equal(fixture.filesystem.createCount, createCount,
      `${testCase.name}: no directory may be created`);
    assert.equal(fixture.filesystem.publishCount, publishCount,
      `${testCase.name}: nothing may be published`);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined, testCase.name);
    assert.deepEqual(fixture.filesystem.released, [], testCase.name);
    assert.equal(journalKinds(retried).includes('released-stage'), false, testCase.name);
    assert.equal(journalKinds(retried).includes('rolled-back'), false, testCase.name);
    assertResultSurfacePathFree(retried, `stage identity rejection (${testCase.name})`);
  }
});

test('an interruption after the stage identity is returned but before the intent row is recovered', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptAfterStageIdentity = 1;

  const interrupted = await applyPlan(fixture, plan);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assert.equal(interrupted.rolledBack, false);
  assert.equal(fixture.filesystem.staged.size, 1);
  assert.equal(journalKinds(interrupted).includes('intent-file'), false);
  assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
  assert.equal(journalKinds(interrupted).includes('stage-reservation'), true);

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLED_BACK');
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assertResultSurfacePathFree(interrupted, 'row 5 post-identity interruption');
  assertResultSurfacePathFree(recovered, 'row 5 post-identity recovery');
});

test('an unsupported release retains the staged object and reports a bounded conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  const staged = fixture.filesystem.staged.get(reservationId);
  assert.ok(staged);
  fixture.filesystem.releaseUnsupported = true;

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLBACK_CONFLICT');
  assert.deepEqual(recovered.conflicts.map((conflict) => [conflict.path, conflict.reason]),
    [[first.path, 'identity-mismatch']]);
  assert.equal(recovered.removedFiles, 0);
  assert.equal(fixture.filesystem.staged.get(reservationId)?.identity, staged.identity);
  assert.deepEqual(fixture.filesystem.released, []);
  assert.equal(journalKinds(recovered).includes('released-stage'), false);
  assert.equal(journalKinds(recovered).includes('rolled-back'), false);
  assertResultSurfacePathFree(recovered, 'row 15 unsupported release');
  assertResultSurfacePathFree(interrupted, 'row 15 unsupported release interrupted apply');

  fixture.filesystem.releaseUnsupported = false;
  const retried = await rollbackPlan(fixture, plan);
  assert.equal(retried.code, 'ROLLED_BACK');
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assert.equal(fixture.filesystem.staged.size, 0);
  assertResultSurfacePathFree(retried, 'row 15 unsupported release retry');
});

test('a death after publication but before the created-file result removes the proven target', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const first = plan.files[0];
  fixture.interruptions.interruptAfterPublished = 1;

  const interrupted = await applyPlan(fixture, plan);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assert.equal(interrupted.rolledBack, false);
  assert.equal(journalKinds(interrupted).includes('intent-file'), true);
  assert.equal(journalKinds(interrupted).includes('created-file'), false,
    'the process died before the result row was persisted');
  assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
  const stagedIdentity = fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity;
  assert.ok(stagedIdentity);
  assert.equal(fixture.filesystem.staged.size, 0, 'publish consumed the stage');
  assert.equal(fixture.filesystem.released.length, 0);

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLED_BACK');
  assert.equal(recovered.removedFiles, 1);
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined,
    'the published target was proven by its intent identity and removed');
  assert.equal(journalKinds(recovered).includes('removed-file'), true);
  assert.equal(journalKinds(recovered).at(-1), 'rolled-back');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assertResultSurfacePathFree(interrupted, 'row 9 post-publish interruption');
  assertResultSurfacePathFree(recovered, 'row 9 post-publish recovery');
});

test('a post-publish readback change keeps the target and never claims a complete rollback', async () => {
  for (const replacement of ['identity', 'bytes'] as const) {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const first = plan.files[0];
    fixture.interruptions.afterCreatedFile = (point) => {
      if (point.path !== first.path) return;
      const object = fixture.filesystem.objects.get(keyOf(first.absolutePath));
      assert.ok(object);
      if (replacement === 'identity') object.identity = 'foreign-published';
      else object.sha256 = 'f'.repeat(64);
    };

    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'ROLLBACK_CONFLICT', replacement);
    assert.equal(result.rolledBack, false, replacement);
    assert.deepEqual(result.conflicts[0], {
      path: first.path,
      reason: replacement === 'identity' ? 'identity-mismatch' : 'bytes-mismatch',
    }, replacement);
    for (const conflict of result.conflicts.slice(1)) {
      assert.equal(conflict.reason, 'not-empty', 'a retained foreign file keeps its ancestors reported');
    }
    const retained = fixture.filesystem.objects.get(keyOf(first.absolutePath));
    assert.ok(retained, replacement);
    if (replacement === 'identity') assert.equal(retained.identity, 'foreign-published');
    else assert.equal(retained.sha256, 'f'.repeat(64));
    assert.equal(journalKinds(result).includes('commit'), false, replacement);
    assert.equal(journalKinds(result).includes('rolled-back'), false, replacement);
    assert.equal(journalKinds(result).includes('created-file'), true, replacement);
    assertResultSurfacePathFree(result, `${replacement} post-publish readback`);
  }
});

test('a death after the created-file result resumes to APPLIED without a second stage', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  fixture.interruptions.interruptAfterCreatedFile = 1;

  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  assert.equal(interrupted.rolledBack, false);
  assert.equal(journalKinds(interrupted).includes('created-file'), true);
  assert.equal(journalKinds(interrupted).includes('commit'), false);
  const firstIdentity = fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity;
  assert.ok(firstIdentity);

  const retried = await applyPlan(fixture, plan, confirmation);
  assert.equal(retried.code, 'APPLIED');
  assert.equal(retried.resumed, true);
  assert.equal(fixture.filesystem.stageCount, plan.files.length,
    'the adopted file is not staged again; the remaining files stage once each');
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity, firstIdentity,
    'the created-file identity is preserved by the resume');
  assert.equal(
    retried.journal.filter((record) => record.kind === 'stage-reservation' && record.path === first.path).length,
    1,
    'an adopted file keeps its single durable reservation',
  );
  assert.equal(journalKinds(retried).at(-1), 'commit');
  assertResultSurfacePathFree(interrupted, 'row 11 post-result interruption');
  assertResultSurfacePathFree(retried, 'row 11 post-result resume');
});

test('the crash-window matrix maps every durable window to truthful recovery code and effects', async () => {
  await matrixRow('reservation append failure', async () => {
    const fixture = makeFixture();
    fixture.filesystem.addFile('notes.md', 'keep');
    const before = fixture.filesystem.snapshot();
    const plan = await createPlan(fixture);
    fixture.journal.failOnce.add('stage-reservation');
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.reason, 'journal-failed');
    assert.equal(fixture.filesystem.stageCount, 0);
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(journalKinds(result).includes('stage-reservation'), false);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'crash-window row 1 (reservation append failure)');
  });

  await matrixRow('reservation durable, stage never created', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.interruptions.interruptAfterReservation = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(fixture.filesystem.stageCount, 0);
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(journalKinds(interrupted).includes('stage-reservation'), true);
    assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
    assertResultSurfacePathFree(interrupted, 'crash-window row 2 (reservation durable, stage never created)');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLED_BACK');
    assert.deepEqual(fixture.filesystem.released, []);
    assert.equal(journalKinds(recovered).includes('released-stage'), true);
    assertResultSurfacePathFree(recovered, 'crash-window row 2 (reservation durable, stage never created) recovery');
  });

  await matrixRow('stage creation throws after a partial durable create', async () => {
    const fixture = makeFixture();
    fixture.filesystem.addFile('notes.md', 'keep');
    const before = fixture.filesystem.snapshot();
    const plan = await createPlan(fixture);
    fixture.filesystem.throwAfterStageCreate = true;
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.rolledBack, true);
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.deepEqual(fixture.filesystem.released, [reservationIdFor(plan, plan.files[0].path, plan.files[0].sha256)]);
    assert.equal(journalKinds(result).includes('intent-file'), false);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'crash-window row 3 (stage creation throws after a partial durable create)');
  });

  await matrixRow('process death inside the provider before the identity is returned', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.interruptions.interruptBeforeStageReturn = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(interrupted.rolledBack, false);
    assert.equal(fixture.filesystem.staged.size, 1);
    assert.equal(journalKinds(interrupted).includes('intent-file'), false);
    assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
    assertResultSurfacePathFree(interrupted, 'crash-window row 4 (process death inside the provider before the identity is returned)');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLED_BACK');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(fixture.filesystem.released.length, 1);
    assertResultSurfacePathFree(recovered, 'crash-window row 4 (process death inside the provider before the identity is returned) recovery');
  });

  await matrixRow('process death after the identity was returned, before the intent row', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.interruptions.interruptAfterStageIdentity = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(fixture.filesystem.staged.size, 1);
    assert.equal(journalKinds(interrupted).includes('intent-file'), false);
    assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
    assertResultSurfacePathFree(interrupted, 'crash-window row 5 (process death after the identity was returned, before the intent row)');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLED_BACK');
    assert.equal(fixture.filesystem.staged.size, 0);
    assertResultSurfacePathFree(recovered, 'crash-window row 5 (process death after the identity was returned, before the intent row) recovery');
  });

  await matrixRow('intent persistence failure', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const before = fixture.filesystem.snapshot();
    fixture.journal.failOnce.add('intent-file');
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.reason, 'journal-failed');
    assert.equal(journalKinds(result).includes('intent-file'), false);
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'crash-window row 6 (intent persistence failure)');
  });

  await matrixRow('process death after the intent row, before publication', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const before = fixture.filesystem.snapshot();
    fixture.interruptions.interruptAfterIntentFile = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(interrupted.rolledBack, false);
    assert.equal(journalKinds(interrupted).includes('intent-file'), true);
    assert.equal(journalKinds(interrupted).includes('created-file'), false);
    assert.equal(journalKinds(interrupted).includes('rollback-start'), false);
    assert.equal(fixture.filesystem.staged.size, 1);
    assertResultSurfacePathFree(interrupted, 'crash-window row 7 (process death after the intent row, before publication)');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLED_BACK');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(fixture.filesystem.released.length, 1);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assert.equal(journalKinds(recovered).at(-1), 'rolled-back');
    assertResultSurfacePathFree(recovered, 'crash-window row 7 (process death after the intent row, before publication) recovery');
  });

  await matrixRow('publication failure', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const before = fixture.filesystem.snapshot();
    fixture.filesystem.failPublishAt = 1;
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(journalKinds(result).includes('released-stage'), true);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'crash-window row 8 (publication failure)');
  });

  await matrixRow('publish completed, result row never persisted', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const first = plan.files[0];
    fixture.interruptions.interruptAfterPublished = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(journalKinds(interrupted).includes('intent-file'), true);
    assert.equal(journalKinds(interrupted).includes('created-file'), false);
    assert.ok(fixture.filesystem.objects.get(keyOf(first.absolutePath)));
    assertResultSurfacePathFree(interrupted, 'crash-window row 9 (publish completed, result row never persisted)');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLED_BACK');
    assert.equal(recovered.removedFiles, 1);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined);
    assert.equal(journalKinds(recovered).at(-1), 'rolled-back');
    assertResultSurfacePathFree(recovered, 'crash-window row 9 (publish completed, result row never persisted) recovery');
  });

  await matrixRow('result persistence failure after publication', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const first = plan.files[0];
    const before = fixture.filesystem.snapshot();
    fixture.journal.failOnce.add('created-file');
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.reason, 'journal-failed');
    assert.equal(journalKinds(result).includes('created-file'), false);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'crash-window row 10 (result persistence failure after publication)');
  });

  await matrixRow('process death after the result row, before commit', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    fixture.interruptions.interruptAfterCreatedFile = 1;
    const interrupted = await applyPlan(fixture, plan, confirmation);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assert.equal(journalKinds(interrupted).includes('created-file'), true);
    assert.equal(journalKinds(interrupted).includes('commit'), false);
    assertResultSurfacePathFree(interrupted, 'crash-window row 11 (process death after the result row, before commit)');
    const retried = await applyPlan(fixture, plan, confirmation);
    assert.equal(retried.code, 'APPLIED');
    assert.equal(journalKinds(retried).at(-1), 'commit');
    assertResultSurfacePathFree(retried, 'crash-window row 11 (process death after the result row, before commit) resume');
  });

  await matrixRow('post-publish readback identity change', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const first = plan.files[0];
    fixture.interruptions.afterCreatedFile = (point) => {
      if (point.path !== first.path) return;
      const object = fixture.filesystem.objects.get(keyOf(first.absolutePath));
      assert.ok(object);
      object.identity = 'foreign-readback';
    };
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'ROLLBACK_CONFLICT');
    assert.equal(result.rolledBack, false);
    assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity, 'foreign-readback');
    assert.equal(journalKinds(result).includes('commit'), false);
    assert.equal(journalKinds(result).includes('rolled-back'), false);
    assertResultSurfacePathFree(result, 'crash-window row 12 (post-publish readback identity change)');
  });

  await matrixRow('release journal append failure', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.interruptions.interruptBeforeStageReturn = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assertResultSurfacePathFree(interrupted, 'crash-window row 13 (release journal append failure)');
    fixture.journal.failOnce.add('released-stage');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'RECOVERY_REQUIRED');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(journalKinds(recovered).includes('rolled-back'), false);
    assertResultSurfacePathFree(recovered, 'crash-window row 13 (release journal append failure) failed append');
    const retried = await rollbackPlan(fixture, plan);
    assert.equal(retried.code, 'ROLLED_BACK');
    assert.equal(journalKinds(retried).includes('released-stage'), true);
    assertResultSurfacePathFree(retried, 'crash-window row 13 (release journal append failure) retry');
  });

  await matrixRow('rollback terminal journal failure', async () => {
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.interruptions.interruptBeforeStageReturn = 1;
    const interrupted = await applyPlan(fixture, plan);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
    assertResultSurfacePathFree(interrupted, 'crash-window row 14 (rollback terminal journal failure)');
    fixture.journal.failOnce.add('rolled-back');
    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'RECOVERY_REQUIRED');
    assert.equal(journalKinds(recovered).includes('rolled-back'), false);
    assertResultSurfacePathFree(recovered, 'crash-window row 14 (rollback terminal journal failure) failed terminal');
    const retried = await rollbackPlan(fixture, plan);
    assert.equal(retried.code, 'ROLLED_BACK');
    assert.equal(journalKinds(retried).at(-1), 'rolled-back');
    assertResultSurfacePathFree(retried, 'crash-window row 14 (rollback terminal journal failure) retry');
  });
});

test('the path-free assertion surface rejects every leak class it claims to cover', () => {
  const record = (overrides: Partial<ScaffoldJournalRecord>): ScaffoldJournalRecord => ({
    schemaVersion: 1,
    sequence: 0,
    transactionId: 'scaffold-tx-fixture',
    planFingerprint: 'fixture-fingerprint',
    kind: 'rolled-back',
    at: '2026-12-07T10:00:00.000Z',
    ...overrides,
  });
  const surface = (overrides: {
    readonly message?: string;
    readonly journal?: readonly ScaffoldJournalRecord[];
    readonly conflicts?: readonly ScaffoldConflictReport[];
  } = {}) => ({
    message: overrides.message ?? 'project scaffold applied',
    journal: overrides.journal ?? [record({})],
    conflicts: overrides.conflicts ?? [],
  });

  // Positive control: a bounded, project-relative surface passes.
  assertResultSurfacePathFree(surface(), 'control');

  // Each rejection below is the same helper the 17 crash scenarios call, so a
  // leak of that class in any of them fails the focused suite.
  assert.throws(
    () => assertResultSurfacePathFree(surface({ message: `failed at ${ROOT}` }), 'control'),
    /must not contain the absolute project root/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(surface({ journal: [record({ detail: `read ${PARENT}` })] }), 'control'),
    /must not contain the project parent path/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(surface({ journal: [record({ path: 'C:\\leak\\README.md' })] }), 'control'),
    /must not contain an absolute drive path/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(surface({ journal: [record({ detail: 'read \\\\server\\share\\README.md' })] }), 'control'),
    /must not contain a UNC path/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(surface({ journal: [record({ detail: 'staged at README.md.partial' })] }), 'control'),
    /must not contain a provider temp name/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(surface({ journal: [record({ detail: 'reservation stage-res-abc failed' })] }), 'control'),
    /must not contain an internal transaction or reservation key/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(
      surface({ journal: [record({ detail: PROJECT_SCAFFOLD_TEMPLATE.files[0].content })] }),
      'control',
    ),
    /must not echo the content of README.md/,
  );
  // POSIX/root-relative absolute path: assertPathFree accepts it, so this
  // malformed input actually reaches the path.isAbsolute containment guard.
  assert.throws(
    () => assertResultSurfacePathFree(
      surface({ conflicts: [{ path: '/leak/README.md', reason: 'io-error' }] }),
      'control',
    ),
    /must be project-relative/,
  );
  // Traversal segments in the middle of an otherwise relative journal path.
  assert.throws(
    () => assertResultSurfacePathFree(
      surface({ journal: [record({ path: 'safe/../../escape.md' })] }),
      'control',
    ),
    /must stay inside the project/,
  );
  // Traversal segments in the middle of an otherwise relative conflict path.
  assert.throws(
    () => assertResultSurfacePathFree(
      surface({ conflicts: [{ path: 'safe/../../escape.md', reason: 'io-error' }] }),
      'control',
    ),
    /must stay inside the project/,
  );
  assert.throws(
    () => assertResultSurfacePathFree(
      surface({ conflicts: [{ path: '../escape.md', reason: 'io-error' }] }),
      'control',
    ),
    /must stay inside the project/,
  );
});

test('a same-id foreign or replaced staged object is retained and reported, never released', async () => {
  for (const replacement of ['identity', 'bytes'] as const) {
    const fixture = makeFixture();
    fixture.filesystem.addFile('notes.md', 'keep');
    const before = fixture.filesystem.snapshot();
    const plan = await createPlan(fixture);
    const confirmation = await confirmPlan(fixture, plan);
    const first = plan.files[0];
    const reservationId = reservationIdFor(plan, first.path, first.sha256);
    fixture.interruptions.interruptBeforeStageReturn = 1;
    const interrupted = await applyPlan(fixture, plan, confirmation);
    assert.equal(interrupted.code, 'RECOVERY_REQUIRED', replacement);

    const staged = fixture.filesystem.staged.get(reservationId);
    assert.ok(staged, replacement);
    const ownedIdentity = staged.identity;
    if (replacement === 'identity') {
      staged.identity = 'foreign-staged';
    } else {
      // Same id and identity, but the bytes are no longer the reserved bytes.
      staged.sha256 = 'f'.repeat(64);
    }

    const recovered = await rollbackPlan(fixture, plan);
    assert.equal(recovered.code, 'ROLLBACK_CONFLICT', replacement);
    assert.equal(recovered.removedFiles, 0, replacement);
    assert.equal(recovered.removedDirectories, plan.directories.length, replacement);
    assert.deepEqual(
      recovered.conflicts.map((conflict) => [conflict.path, conflict.reason]),
      [[first.path, 'identity-mismatch']],
      replacement,
    );
    assert.equal(fixture.filesystem.staged.size, 1, replacement);
    assert.equal(fixture.filesystem.staged.get(reservationId)?.identity,
      replacement === 'identity' ? 'foreign-staged' : ownedIdentity, replacement);
    if (replacement === 'bytes') {
      assert.equal(fixture.filesystem.staged.get(reservationId)?.sha256, 'f'.repeat(64), replacement);
    }
    assert.deepEqual(fixture.filesystem.released, [], replacement);
    assert.equal(journalKinds(recovered).filter((kind) => kind === 'released-stage').length, 0, replacement);
    assert.equal(journalKinds(recovered).includes('rolled-back'), false,
      `${replacement}: no complete rollback may be claimed while the staged artifact survives`);
    assert.deepEqual(fixture.filesystem.snapshot(), before, replacement);
    assertResultSurfacePathFree(interrupted, `row 17 same-id foreign ${replacement} interrupted apply`);
    assertResultSurfacePathFree(recovered, `row 17 same-id foreign ${replacement} recovery`);
  }
});

test('a missing journaled staged identity is still recovered from the reservation', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  const staged = fixture.filesystem.staged.get(reservationId);
  assert.ok(staged);

  // An intent row that survived without an identity (for example a torn legacy
  // append) is not required for a safe release.
  fixture.journal.seed({
    schemaVersion: 1,
    sequence: interrupted.journal.length,
    transactionId: scaffoldTransactionId(plan),
    planFingerprint: plan.fingerprint,
    kind: 'intent-file',
    at: fixture.owner.now(),
    path: first.path,
    stagedId: reservationId,
    reservationId,
    sha256: first.sha256,
    bytes: first.bytes,
  });

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLED_BACK');
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  const releasedRow = recovered.journal.find((record) => record.kind === 'released-stage');
  assert.equal(releasedRow?.identity, staged.identity);
  assert.equal(journalKinds(recovered).at(-1), 'rolled-back');

  {
    // Even an intent row whose reservation row was lost is resolved from its
    // own binding; ignoring it could leave a staged artifact behind.
    const lost = makeFixture();
    const lostPlan = await createPlan(lost);
    const lostConfirmation = await confirmPlan(lost, lostPlan);
    const readme = lostPlan.files.find((file) => file.path === 'README.md');
    assert.ok(readme);
    const lostReservation = reservationIdFor(lostPlan, 'README.md', readme.sha256);
    seedBegin(lost, lostPlan, lostConfirmation);
    lost.journal.seed({
      schemaVersion: 1,
      sequence: 1,
      transactionId: scaffoldTransactionId(lostPlan),
      planFingerprint: lostPlan.fingerprint,
      kind: 'intent-file',
      at: lost.owner.now(),
      path: 'README.md',
      stagedId: lostReservation,
      reservationId: lostReservation,
      sha256: readme.sha256,
      bytes: readme.bytes,
    });
    lost.filesystem.staged.set(lostReservation, {
      identity: 'staged-owned',
      content: readme.content,
      sha256: readme.sha256,
      bytes: readme.bytes,
      volumeId: lost.filesystem.volumeId,
    });
    lost.filesystem.reservations.set(lostReservation, {
      transactionId: scaffoldTransactionId(lostPlan),
      relativePath: 'README.md',
      targetPath: readme.absolutePath,
      sha256: readme.sha256,
      bytes: readme.bytes,
      identity: 'staged-owned',
      volumeId: lost.filesystem.volumeId,
    });

    const retried = await rollbackPlan(lost, lostPlan);
    assert.equal(retried.code, 'ROLLED_BACK');
    assert.equal(lost.filesystem.staged.size, 0);
    assert.deepEqual(lost.filesystem.released, [lostReservation]);
  }
});

test('an unprovable reservation leaves the staged object retained as a recovery conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  const staged = fixture.filesystem.staged.get(reservationId);
  assert.ok(staged);

  // The provider lost the metadata that bound the object to the reservation, so
  // it can no longer prove ownership; the object must be retained.
  fixture.filesystem.reservations.delete(reservationId);

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLBACK_CONFLICT');
  assert.deepEqual(recovered.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[first.path, 'identity-mismatch']]);
  assert.equal(fixture.filesystem.staged.get(reservationId)?.identity, staged.identity);
  assert.deepEqual(fixture.filesystem.released, []);
  assert.equal(journalKinds(recovered).includes('rolled-back'), false);
  assertResultSurfacePathFree(interrupted, 'row 17 unprovable reservation interrupted apply');
  assertResultSurfacePathFree(recovered, 'row 17 unprovable reservation recovery');

  // Restoring the provider proof lets the same journal complete idempotently.
  fixture.filesystem.reservations.set(reservationId, {
    transactionId: scaffoldTransactionId(plan),
    relativePath: first.path,
    targetPath: first.absolutePath,
    sha256: first.sha256,
    bytes: first.bytes,
    identity: staged.identity,
    volumeId: fixture.filesystem.volumeId,
  });
  const retried = await rollbackPlan(fixture, plan);
  assert.equal(retried.code, 'ROLLED_BACK');
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assert.equal(fixture.filesystem.staged.size, 0);
  assertResultSurfacePathFree(retried, 'row 17 unprovable reservation retry');
});

test('a release journal failure is recovery-required and a retry completes the rollback', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  fixture.journal.failOnce.add('released-stage');

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'RECOVERY_REQUIRED');
  assert.equal(journalKinds(recovered).includes('rolled-back'), false);
  assert.equal(fixture.filesystem.staged.size, 0, 'the owned object was discarded');
  assert.deepEqual(fixture.filesystem.released, [reservationId]);

  const retried = await rollbackPlan(fixture, plan);
  assert.equal(retried.code, 'ROLLED_BACK');
  const releasedRow = retried.journal.find((record) => record.kind === 'released-stage');
  assert.equal(releasedRow?.detail, 'stage reservation has no object');
  assert.equal(journalKinds(retried).at(-1), 'rolled-back');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
});

test('a stage provider that creates the object and then throws is recovered by the reservation', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.filesystem.throwAfterStageCreate = true;

  const result = await applyPlan(fixture, plan);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.rolledBack, true);
  assert.equal(result.reason, 'engine-failed');
  assert.equal(journalKinds(result).includes('intent-file'), false, 'the identity was never returned or journaled');
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assertResultSurfacePathFree(result, 'row 3 provider throw after durable create');
});

test('a throwing release is a conflict and the retained object is reported', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  fixture.filesystem.throwReleaseAt = 1;

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLBACK_CONFLICT');
  assert.deepEqual(recovered.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[first.path, 'io-error']]);
  assert.equal(fixture.filesystem.staged.size, 1);
  assert.deepEqual(fixture.filesystem.released, []);
  assert.equal(journalKinds(recovered).includes('rolled-back'), false);
  assertResultSurfacePathFree(interrupted, 'row 15 throwing release interrupted apply');
  assertResultSurfacePathFree(recovered, 'row 15 throwing release');

  const retried = await rollbackPlan(fixture, plan);
  assert.equal(retried.code, 'ROLLED_BACK');
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assertResultSurfacePathFree(retried, 'row 15 throwing release retry');
});

test('a release failure is a conflict until the provider can prove and discard the object', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  fixture.filesystem.failRelease = true;

  const recovered = await rollbackPlan(fixture, plan);
  assert.equal(recovered.code, 'ROLLBACK_CONFLICT');
  assert.deepEqual(recovered.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[first.path, 'io-error']]);
  assert.equal(fixture.filesystem.staged.size, 1);
  assert.deepEqual(fixture.filesystem.released, []);
  assert.equal(journalKinds(recovered).includes('rolled-back'), false);
  assertResultSurfacePathFree(interrupted, 'row 15 release failure interrupted apply');
  assertResultSurfacePathFree(recovered, 'row 15 release failure');

  fixture.filesystem.failRelease = false;
  const retried = await rollbackPlan(fixture, plan);
  assert.equal(retried.code, 'ROLLED_BACK');
  assert.equal(fixture.filesystem.staged.size, 0);
  assert.deepEqual(fixture.filesystem.released, [reservationId]);
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assertResultSurfacePathFree(retried, 'row 15 release failure retry');
});

test('the reservation is journaled before staging and a provider that ignores it is cleaned up', async () => {
  {
    // A failed reservation append creates no staged object at all.
    const fixture = makeFixture();
    fixture.filesystem.addFile('notes.md', 'keep');
    const before = fixture.filesystem.snapshot();
    const plan = await createPlan(fixture);
    fixture.journal.failOnce.add('stage-reservation');

    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.reason, 'journal-failed');
    assert.equal(fixture.filesystem.stageCount, 0, 'staging must not start without a durable reservation');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.equal(journalKinds(result).includes('stage-reservation'), false);
    assert.equal(journalKinds(result).at(-1), 'rolled-back');
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'row 1 reservation-before-staging failed append');
  }
  {
    // A provider that does not echo the reservation cannot prove ownership; the
    // durable reservation still releases the object it created.
    const fixture = makeFixture();
    fixture.filesystem.addFile('notes.md', 'keep');
    const before = fixture.filesystem.snapshot();
    const plan = await createPlan(fixture);
    const first = plan.files[0];
    const reservationId = reservationIdFor(plan, first.path, first.sha256);
    fixture.filesystem.stageReservationEchoOverride = 'stage-res-foreign';

    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'FAILED_ROLLED_BACK');
    assert.equal(result.reason, 'engine-failed');
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.deepEqual(fixture.filesystem.released, [reservationId]);
    assert.equal(journalKinds(result).includes('intent-file'), false);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'row 1 reservation-echo mismatch cleanup');
  }
});

test('a retry after an interruption reuses the reservation idempotently and applies', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const reservationId = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;

  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');
  const stagedIdentity = fixture.filesystem.staged.get(reservationId)?.identity;
  assert.ok(stagedIdentity);
  assert.equal(fixture.filesystem.stageCount, 1);

  const retried = await applyPlan(fixture, plan, confirmation);
  assert.equal(retried.code, 'APPLIED');
  assert.equal(retried.resumed, true);
  assert.equal(retried.createdFiles, plan.files.length);
  assert.equal(fixture.filesystem.stageCount, 1 + plan.files.length,
    'the interrupted file reuses its reservation; other files stage once');
  assert.equal(fixture.filesystem.staged.size, 0, 'published objects are consumed');
  assert.equal(fixture.filesystem.released.length, 0);
  assert.equal(
    retried.journal.filter((record) => record.kind === 'stage-reservation').length,
    plan.files.length,
    'no duplicate reservation is appended on resume',
  );
  assert.equal(
    retried.journal.filter((record) => record.kind === 'stage-reservation' && record.path === first.path).length,
    1,
  );
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath))?.identity, stagedIdentity);
  assert.equal(journalKinds(retried).at(-1), 'commit');
});

test('a resumed apply after a released reservation uses a new reservation and cannot leak a stage', async () => {
  const fixture = makeFixture();
  fixture.filesystem.addFile('notes.md', 'keep');
  const before = fixture.filesystem.snapshot();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  const firstReservation = reservationIdFor(plan, first.path, first.sha256);
  fixture.interruptions.interruptBeforeStageReturn = 1;
  const interrupted = await applyPlan(fixture, plan, confirmation);
  assert.equal(interrupted.code, 'RECOVERY_REQUIRED');

  // A partial rollback releases the reservation but cannot persist its terminal row.
  fixture.journal.failOnce.add('rolled-back');
  const partial = await rollbackPlan(fixture, plan);
  assert.equal(partial.code, 'RECOVERY_REQUIRED');
  assert.deepEqual(fixture.filesystem.released, [firstReservation]);
  assert.equal(fixture.filesystem.staged.size, 0);

  // Resume: the released reservation must not be reused for a new staged object.
  fixture.filesystem.failPublishAt = 1;
  const resumed = await applyPlan(fixture, plan, confirmation);
  assert.equal(resumed.code, 'FAILED_ROLLED_BACK');
  const reservationRows = resumed.journal.filter(
    (record) => record.kind === 'stage-reservation' && record.path === first.path,
  );
  assert.equal(reservationRows.length, 2);
  const secondReservation = reservationRows[1]?.reservationId;
  assert.ok(secondReservation);
  assert.notEqual(secondReservation, firstReservation);
  assert.deepEqual(fixture.filesystem.released, [firstReservation, secondReservation]);
  assert.equal(fixture.filesystem.staged.size, 0, 'the new reservation is released by the failed resume');
  assert.deepEqual(fixture.filesystem.snapshot(), before);
  assert.equal(journalKinds(resumed).includes('rolled-back'), true);
});

test('a throwing provider operation surfaces an uncertain effect instead of a rollback claim', async () => {
  {
    // A thrown create: the directory may exist with an identity we never learn.
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    fixture.filesystem.throwCreateAt = 1;
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'ROLLBACK_CONFLICT');
    assert.equal(result.rolledBack, false);
    assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [['.AI', 'io-error']]);
    assert.equal(journalKinds(result).includes('rolled-back'), false);
    assertResultSurfacePathFree(result, 'row 8 throwing create');
  }
  {
    // A thrown publish: the target may exist, but the staged object is still
    // discarded by exact identity.
    const fixture = makeFixture();
    const plan = await createPlan(fixture);
    const first = plan.files[0].path;
    const before = fixture.filesystem.snapshot();
    fixture.filesystem.throwPublishAt = 1;
    const result = await applyPlan(fixture, plan);
    assert.equal(result.code, 'ROLLBACK_CONFLICT');
    assert.equal(result.rolledBack, false);
    assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [[first, 'io-error']]);
    assert.equal(fixture.filesystem.staged.size, 0);
    assert.deepEqual(fixture.filesystem.snapshot(), before);
    assertResultSurfacePathFree(result, 'row 8 throwing publish');
  }
});

test('a commit record that cannot be persisted is recovery-required and retries to APPLIED', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  fixture.journal.failOnce.add('commit');

  const result = await applyPlan(fixture, plan, confirmation);
  assert.equal(result.code, 'RECOVERY_REQUIRED');
  assert.equal(result.rolledBack, false);
  assert.equal(result.reason, 'journal-failed');
  assert.match(result.message, /commit record could not be persisted/);
  assert.equal(journalKinds(result).includes('commit'), false);
  assert.equal(journalKinds(result).includes('rolled-back'), false);
  for (const file of plan.files) {
    assert.ok(fixture.filesystem.objects.get(keyOf(file.absolutePath)), file.path);
  }

  const retry = await applyPlan(fixture, plan, confirmation);
  assert.equal(retry.code, 'APPLIED');
  assert.equal(retry.resumed, true);
  assert.ok(journalKinds(retry).includes('commit'));
  assert.equal(retry.createdFiles, 0);
});

test('an adopted file whose created record cannot be persisted is removed by its intent identity', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  const confirmation = await confirmPlan(fixture, plan);
  const first = plan.files[0];
  seedBegin(fixture, plan, confirmation);
  seedIntentFile(fixture, plan, first.path, 'staged-owned', 'stage-1', first.sha256);
  fixture.filesystem.addFile(first.path, first.content, 'staged-owned');
  fixture.journal.failOnce.add('created-file');

  const result = await applyPlan(fixture, plan, confirmation);
  assert.equal(result.code, 'FAILED_ROLLED_BACK');
  assert.equal(result.reason, 'journal-failed');
  assert.equal(result.rolledBack, true);
  assert.equal(fixture.filesystem.objects.get(keyOf(first.absolutePath)), undefined);
  assert.equal(journalKinds(result).includes('created-file'), false);
  assert.equal(journalKinds(result).includes('rolled-back'), true);
  assertResultSurfacePathFree(result, 'row 10 created-file append failure companion');
});

test('a same-kind directory identity replacement blocks commit and is reported as a conflict', async () => {
  const fixture = makeFixture();
  const plan = await createPlan(fixture);
  let replaced = false;
  fixture.filesystem.onCreateDirectory = (absolutePath) => {
    if (replaced || path.basename(absolutePath).toLowerCase() !== 'src') return;
    replaced = true;
    const object = fixture.filesystem.objects.get(keyOf(absolutePath));
    if (object) object.identity = 'foreign-directory';
  };

  const result = await applyPlan(fixture, plan);
  assert.equal(replaced, true, 'the replacement hook must run');
  assert.equal(result.code, 'ROLLBACK_CONFLICT');
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.conflicts.map((conflict) => [conflict.path, conflict.reason]), [['src', 'identity-mismatch']]);
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'src')))?.identity, 'foreign-directory');
  assert.equal(fixture.filesystem.objects.get(keyOf(path.join(ROOT, 'README.md'))), undefined);
  assert.equal(journalKinds(result).includes('commit'), false);
  assert.equal(journalKinds(result).includes('rolled-back'), false);
  assertResultSurfacePathFree(result, 'row 12 directory identity replacement');
});

// ---------------------------------------------------------------------------
// Git verifier: inherited configuration isolation and cleanup contract
// ---------------------------------------------------------------------------

function ignoreProofInput(
  gitignoreText: string,
  overrides: readonly string[] = [],
): ScaffoldIgnoreVerificationRequest {
  return {
    directory: SCAFFOLD_BACKUP_DIRECTORY,
    requiredRule: SCAFFOLD_BACKUP_IGNORE_RULE,
    gitignoreText,
    overrides,
  };
}

const HOSTILE_GIT_ENVIRONMENT_KEYS = [
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_EXEC_PATH',
  'GIT_NAMESPACE',
  'GIT_TEMPLATE_DIR',
  'HOME',
  'XDG_CONFIG_HOME',
] as const;

const VERIFIER_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_ATTR_NOSYSTEM',
  'GIT_OPTIONAL_LOCKS',
  'GIT_TERMINAL_PROMPT',
  'GIT_TEMPLATE_DIR',
]);

async function withHostileGitEnvironment<T>(action: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const key of HOSTILE_GIT_ENVIRONMENT_KEYS) {
    previous.set(key, process.env[key]);
    process.env[key] = key === 'GIT_CONFIG_NOSYSTEM' ? '0' : 'hostile-value';
  }
  try {
    return await action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('the Git verifier runs Git with only an allowlisted private environment', async () => {
  const observed: NodeJS.ProcessEnv[] = [];
  const verifier = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => {
      observed.push({ ...command.environment });
      if (command.args.includes('check-ignore')) {
        return { stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n` };
      }
      return { stdout: '' };
    },
  });

  const result = await withHostileGitEnvironment(() =>
    verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`)));
  assert.equal(result.ok, true);
  assert.equal(observed.length, 2, 'init and check-ignore each run once');

  const roots = new Set<string>();
  for (const environment of observed) {
    roots.add(String(environment.HOME));
    for (const key of Object.keys(environment)) {
      assert.ok(VERIFIER_ENVIRONMENT_KEYS.has(key.toUpperCase()), `unexpected inherited variable: ${key}`);
    }
    for (const hostile of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_EXEC_PATH']) {
      assert.equal(environment[hostile], undefined, `hostile variable leaked: ${hostile}`);
    }
    assert.notEqual(environment.GIT_TEMPLATE_DIR, 'hostile-value');
    assert.equal(environment.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(environment.GIT_CONFIG_SYSTEM, environment.GIT_CONFIG_GLOBAL);
    assert.equal(environment.XDG_CONFIG_HOME, environment.HOME);
    assert.notEqual(environment.HOME, 'hostile-value');
  }
  assert.equal(roots.size, 1, 'both Git calls share one private root');
});

test('hostile inherited Git config cannot change case, exclude or winning-rule behaviour', async () => {
  const verifier = createTestGitScaffoldIgnoreVerifier();
  const baseline = await verifier.prove(ignoreProofInput(
    `${SCAFFOLD_BACKUP_IGNORE_RULE}\nBACKUPS/\n`,
  ));
  assert.deepEqual(baseline, {
    ok: true,
    matchingRule: SCAFFOLD_BACKUP_IGNORE_RULE,
    verifier: 'git-check-ignore-v1',
  });

  const underHostileEnvironment = await withHostileGitEnvironment(() =>
    verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\nBACKUPS/\n`)));
  assert.deepEqual(underHostileEnvironment, baseline, 'hostile env changed the winning rule');

  // A case variant is still rejected when the host asks Git to ignore case.
  const caseVariant = await withHostileGitEnvironment(() =>
    verifier.prove(ignoreProofInput('/Backups/\n')));
  assert.equal(caseVariant.ok, false);

  // A trusted override is still rejected under the same hostile environment.
  const overridden = await withHostileGitEnvironment(() =>
    verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`, ['!backups/'])));
  assert.equal(overridden.ok, false);
  if (!overridden.ok) assert.equal(overridden.reason, 'overridden');
});

test('ambiguous or malformed Git output fails closed', async () => {
  const cases: ReadonlyArray<{ readonly label: string; readonly stdout: string; readonly reason: string }> = [
    {
      label: 'two records for one path',
      stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`,
      reason: 'unsupported',
    },
    { label: 'missing tab', stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE} ${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
    { label: 'empty output', stdout: '', reason: 'unsupported' },
    { label: 'foreign source', stdout: `.git/info/exclude:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
    { label: 'line not in project file', stdout: `.gitignore:2:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
    { label: 'non-numeric line', stdout: `.gitignore:x:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
    { label: 'empty pattern', stdout: `.gitignore:1:\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
    { label: 'non-canonical pattern', stdout: `.gitignore:1:[b]ackups/\t${SCAFFOLD_BACKUP_DIRECTORY}/\n`, reason: 'unsupported' },
  ];
  for (const entry of cases) {
    const verifier = createTestGitScaffoldIgnoreVerifier({
      runGit: async (command) => (command.args.includes('check-ignore')
        ? { stdout: entry.stdout }
        : { stdout: '' }),
    });
    const result = await verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
    assert.equal(result.ok, false, entry.label);
    if (!result.ok) assert.equal(result.reason, entry.reason, entry.label);
  }

  const noMatch = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => {
      if (!command.args.includes('check-ignore')) return { stdout: '' };
      throw Object.assign(new Error('not ignored'), { code: 1 });
    },
  });
  const noMatchResult = await noMatch.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
  assert.equal(noMatchResult.ok, false);
  if (!noMatchResult.ok) assert.equal(noMatchResult.reason, 'not-effective');

  const unavailable = createTestGitScaffoldIgnoreVerifier({
    runGit: async () => { throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' }); },
  });
  const unavailableResult = await unavailable.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
  assert.equal(unavailableResult.ok, false);
  if (!unavailableResult.ok) assert.equal(unavailableResult.reason, 'unsupported');
});

test('the verifier removes its temporary repository before returning', async () => {
  let temporaryRoot: string | null = null;
  const verifier = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => {
      temporaryRoot = path.dirname(command.args[1]);
      if (command.args.includes('check-ignore')) {
        return { stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n` };
      }
      return { stdout: '' };
    },
  });

  const result = await verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
  assert.equal(result.ok, true);
  assert.ok(temporaryRoot);
  await assert.rejects(
    stat(temporaryRoot),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
});

test('a cleanup that reports success but leaves the repository is rejected', async () => {
  let temporaryRoot: string | null = null;
  const verifier = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => {
      temporaryRoot = path.dirname(command.args[1]);
      if (command.args.includes('check-ignore')) {
        return { stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n` };
      }
      return { stdout: '' };
    },
    removeTemporaryRoot: async () => undefined,
  });

  try {
    const result = await verifier.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'cleanup-failed');
      assert.match(result.message, /still exists/);
    }
  } finally {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('a cleanup failure is a typed failure and never a successful proof', async () => {
  let observedRoot: string | null = null;
  const cleanupDenied = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => (command.args.includes('check-ignore')
      ? { stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n` }
      : { stdout: '' }),
    removeTemporaryRoot: async (root) => {
      observedRoot = root;
      registerSuiteTempDir(root);
      throw Object.assign(new Error('directory is busy'), { code: 'EBUSY' });
    },
  });
  const denied = await cleanupDenied.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
  assert.ok(observedRoot);
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.reason, 'cleanup-failed');
    assert.match(denied.message, /EBUSY/);
    assert.equal(denied.original, undefined);
  }

  const bothFail = createTestGitScaffoldIgnoreVerifier({
    runGit: async (command) => {
      if (!command.args.includes('check-ignore')) return { stdout: '' };
      throw Object.assign(new Error('not ignored'), { code: 1 });
    },
    removeTemporaryRoot: async (root) => {
      registerSuiteTempDir(root);
      throw Object.assign(new Error('directory is busy'), { code: 'EPERM' });
    },
  });
  const failure = await bothFail.prove(ignoreProofInput(`${SCAFFOLD_BACKUP_IGNORE_RULE}\n`));
  assert.equal(failure.ok, false);
  if (!failure.ok) {
    assert.equal(failure.reason, 'cleanup-failed');
    assert.match(failure.message, /EPERM/);
    assert.deepEqual(failure.original, {
      reason: 'not-effective',
      message: 'Git does not ignore backups/',
    });
  }

  // The core propagates the typed cleanup failure and writes no plan.
  const fixture = makeFixture({
    gitignore: `${SCAFFOLD_BACKUP_IGNORE_RULE}\n`,
    ignoreVerifier: createTestGitScaffoldIgnoreVerifier({
      runGit: async (command) => (command.args.includes('check-ignore')
        ? { stdout: `.gitignore:1:${SCAFFOLD_BACKUP_IGNORE_RULE}\t${SCAFFOLD_BACKUP_DIRECTORY}/\n` }
        : { stdout: '' }),
      removeTemporaryRoot: async (root) => { registerSuiteTempDir(root); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); },
    }),
  });
  await expectPlanFailure(fixture, {}, 'backup-ignore-not-effective');
});

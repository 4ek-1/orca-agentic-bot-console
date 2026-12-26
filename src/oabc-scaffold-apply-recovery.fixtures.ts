// Chunk 14 fixture-only helper: a real child process that owns only serialized
// durable state.
//
// The focused test spawns this script twice. The first run applies a scaffold
// and calls `process.exit` from inside `stageFile`, after the staged object and
// its reservation binding are durable but before the identity is returned. The
// second run constructs a brand-new provider and transaction from the same JSON
// file and rolls the transaction back. No Map, object, closure or pending stage
// handle is shared between the runs.
//
// This file matches the production `*.fixtures.ts` exclusion, so it is compiled
// into `dist-test` only and never ships.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './oabc-backup';
import {
  applyScaffold,
  rollbackScaffold,
  type ScaffoldApplyResult,
  type ScaffoldCreateDirectoryResult,
  type ScaffoldDiscardStagedInput,
  type ScaffoldFilesystem,
  type ScaffoldIgnoreVerification,
  type ScaffoldIgnoreVerifier,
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
} from './oabc-scaffold-apply';

interface DurableObject {
  readonly kind: 'file' | 'directory' | 'other';
  identity: string;
  content?: string;
  sha256?: string;
  size?: number;
}

interface DurableStaged {
  identity: string;
  content: string;
  sha256: string;
  bytes: number;
  volumeId: string;
}

interface DurableReservation {
  readonly transactionId: string;
  readonly relativePath: string;
  readonly targetPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly identity: string;
  readonly volumeId: string;
}

interface DurableState {
  readonly root: string;
  readonly volumeId: string;
  nextIdentity: number;
  objects: Record<string, DurableObject>;
  staged: Record<string, DurableStaged>;
  reservations: Record<string, DurableReservation>;
  released: string[];
  journal: ScaffoldJournalRecord[];
  readonly plan: ScaffoldPlan;
  readonly confirmation: ScaffoldOwnerConfirmation;
  readonly now: string;
}

interface DurableOutput {
  readonly result: ScaffoldRollbackResult | ScaffoldApplyResult;
  readonly state: DurableState;
}

function keyOf(value: string): string {
  return path.resolve(value).toLowerCase();
}

class DurableFilesystem implements ScaffoldFilesystem {
  private readonly objects = new Map<string, DurableObject>();
  private readonly staged = new Map<string, DurableStaged>();
  private readonly reservations = new Map<string, DurableReservation>();

  constructor(
    private readonly state: DurableState,
    private readonly save: () => Promise<void>,
  ) {
    this.objects.clear();
    for (const [key, object] of Object.entries(state.objects)) this.objects.set(key, object);
    this.staged.clear();
    for (const [key, staged] of Object.entries(state.staged)) this.staged.set(key, staged);
    this.reservations.clear();
    for (const [key, reservation] of Object.entries(state.reservations)) this.reservations.set(key, reservation);
  }

  private persist(): void {
    this.state.objects = Object.fromEntries(this.objects);
    this.state.staged = Object.fromEntries(this.staged);
    this.state.reservations = Object.fromEntries(this.reservations);
  }

  private async commit(): Promise<void> {
    this.persist();
    await this.save();
  }

  async observeRoot(root: string): Promise<ScaffoldRootResult> {
    const object = this.objects.get(keyOf(root));
    if (!object || object.kind !== 'directory') {
      return { ok: false, reason: 'missing', message: 'root missing' };
    }
    return { ok: true, identity: object.identity, volumeId: this.state.volumeId };
  }

  async observe(absolutePath: string): Promise<ScaffoldObserveResult> {
    const object = this.objects.get(keyOf(absolutePath));
    if (!object) return { ok: true, object: null };
    const observation: ScaffoldObjectObservation = {
      kind: object.kind,
      identity: object.identity,
      ...(object.sha256 === undefined ? {} : { sha256: object.sha256 }),
      ...(object.size === undefined ? {} : { size: object.size }),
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
      names.push(path.basename(childKey));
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
        return {
          ok: false,
          reason: 'io-error',
          message: 'stage reservation is bound to a different transaction, path, identity or content',
        };
      }
      return {
        ok: true,
        staged: Object.freeze({
          stagedId: reservationId,
          reservationId,
          identity: existing.identity,
          volumeId: existing.volumeId,
          sha256: existing.sha256,
          bytes: existing.bytes,
        }),
      };
    }
    if (reservation) {
      // Reservation-only state: the binding survived but its staged object did
      // not. It is unproven, so no object is created and no binding replaced.
      return { ok: false, reason: 'io-error', message: 'stage reservation has no staged object bound to it' };
    }
    const identity = `staged-${this.state.nextIdentity++}`;
    this.staged.set(reservationId, {
      identity,
      content: input.content,
      sha256: input.sha256,
      bytes: input.bytes,
      volumeId: this.state.volumeId,
    });
    this.reservations.set(reservationId, {
      transactionId: input.reservation.transactionId,
      relativePath: input.reservation.relativePath,
      targetPath: input.targetPath,
      sha256: input.sha256,
      bytes: input.bytes,
      identity,
      volumeId: this.state.volumeId,
    });
    // Durable before the seam fires.
    await this.commit();
    input.afterDurableCreate?.();
    return {
      ok: true,
      staged: Object.freeze({
        stagedId: reservationId,
        reservationId,
        identity,
        volumeId: this.state.volumeId,
        sha256: input.sha256,
        bytes: input.bytes,
      }),
    };
  }

  async publishFile(input: ScaffoldPublishInput): Promise<ScaffoldPublishResult> {
    const existing = this.objects.get(keyOf(input.targetPath));
    if (existing) return { ok: false, reason: 'not-file', message: 'target exists' };
    const staged = this.staged.get(input.staged.stagedId);
    if (!staged) return { ok: false, reason: 'io-error', message: 'staged file missing' };
    this.staged.delete(input.staged.stagedId);
    this.reservations.delete(input.staged.stagedId);
    this.objects.set(keyOf(input.targetPath), {
      kind: 'file',
      identity: staged.identity,
      content: staged.content,
      sha256: staged.sha256,
      size: staged.bytes,
    });
    await this.commit();
    return { ok: true, identity: staged.identity, sha256: staged.sha256, bytes: staged.bytes };
  }

  async releaseStageReservation(input: ScaffoldReleaseStageInput): Promise<ScaffoldReleaseStageResult> {
    const reservation = this.reservations.get(input.reservationId);
    const staged = this.staged.get(input.reservationId);
    if (!staged) {
      if (reservation) {
        return { ok: false, reason: 'ambiguous', message: 'stage reservation has no staged object bound to it' };
      }
      return { ok: true, state: 'absent' };
    }
    if (!reservation) {
      return { ok: false, reason: 'ambiguous', message: 'no reservation binding exists for the staged object' };
    }
    if (!reservation.identity || !staged.identity) {
      return { ok: false, reason: 'ambiguous', message: 'stage reservation identity is not proven' };
    }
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
      return { ok: false, reason: 'identity-mismatch', message: 'staged identity is not the reserved identity' };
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
    this.state.released.push(input.reservationId);
    this.persist();
    await this.save();
    return { ok: true, state: 'discarded', identity: staged.identity };
  }

  async discardStagedFile(input: ScaffoldDiscardStagedInput): Promise<ScaffoldRemoveResult> {
    const staged = this.staged.get(input.stagedId);
    if (!staged) return { ok: true, removed: false };
    if (staged.identity !== input.identity) {
      return { ok: false, reason: 'identity-mismatch', message: 'staged identity changed' };
    }
    this.staged.delete(input.stagedId);
    await this.commit();
    return { ok: true, removed: true };
  }

  async createDirectory(absolutePath: string): Promise<ScaffoldCreateDirectoryResult> {
    if (this.objects.has(keyOf(absolutePath))) {
      return { ok: false, reason: 'io-error', message: 'directory exists' };
    }
    const identity = `dir-${this.state.nextIdentity++}`;
    this.objects.set(keyOf(absolutePath), { kind: 'directory', identity });
    await this.commit();
    return { ok: true, identity };
  }

  async removeFile(input: { path: string; identity: string; sha256: string }): Promise<ScaffoldRemoveResult> {
    const key = keyOf(input.path);
    const object = this.objects.get(key);
    if (!object || object.kind !== 'file') return { ok: false, reason: 'identity-mismatch', message: 'not the created file' };
    if (object.identity !== input.identity || object.sha256 !== input.sha256) {
      return { ok: false, reason: 'identity-mismatch', message: 'identity or bytes changed' };
    }
    this.objects.delete(key);
    await this.commit();
    return { ok: true, removed: true };
  }

  async removeDirectory(input: { path: string; identity: string }): Promise<ScaffoldRemoveResult> {
    const key = keyOf(input.path);
    const object = this.objects.get(key);
    if (!object || object.kind !== 'directory') {
      return { ok: false, reason: 'identity-mismatch', message: 'not the created directory' };
    }
    if (object.identity !== input.identity) {
      return { ok: false, reason: 'identity-mismatch', message: 'identity changed' };
    }
    const prefix = `${key}${path.sep}`;
    for (const childKey of this.objects.keys()) {
      if (childKey.startsWith(prefix)) return { ok: false, reason: 'not-empty', message: 'directory is not empty' };
    }
    this.objects.delete(key);
    await this.commit();
    return { ok: true, removed: true };
  }
}

class DurableJournal implements ScaffoldJournal {
  constructor(
    private readonly state: DurableState,
    private readonly save: () => Promise<void>,
  ) {}

  async read(transactionId: string): Promise<readonly ScaffoldJournalRecord[] | null> {
    const records = this.state.journal.filter((record) => record.transactionId === transactionId);
    return records.length > 0 ? [...records] : null;
  }

  async append(input: ScaffoldJournalAppend): Promise<ScaffoldJournalRecord> {
    const list = this.state.journal.filter((record) => record.transactionId === input.transactionId);
    const record: ScaffoldJournalRecord = Object.freeze({
      schemaVersion: 1,
      sequence: list.length,
      ...input,
    });
    this.state.journal.push(record);
    await this.save();
    return record;
  }
}

class DurableOwnerAuthority implements ScaffoldOwnerAuthority {
  constructor(private readonly nowIso: string) {}

  now(): string {
    return this.nowIso;
  }

  async confirm(): Promise<ScaffoldOwnerConfirmation | null> {
    return null;
  }

  async consume(): Promise<{ ok: true; consumedAt: string }> {
    return { ok: true, consumedAt: this.nowIso };
  }
}

class DurableResolver implements ScaffoldProjectResolver {
  constructor(
    private readonly project: ScaffoldProject,
  ) {}

  async resolveProject(): Promise<ScaffoldResolveResult> {
    return { ok: true, project: this.project };
  }
}

class DurableLock implements ScaffoldLock {
  async acquire(): Promise<ScaffoldLockLease> {
    return { release: async () => undefined };
  }
}

class DurableIgnoreVerifier implements ScaffoldIgnoreVerifier {
  readonly id = 'git-check-ignore-v1';

  async prove(): Promise<ScaffoldIgnoreVerification> {
    return { ok: true, matchingRule: '/backups/', verifier: this.id };
  }
}

async function loadState(statePath: string): Promise<DurableState> {
  return JSON.parse(await readFile(statePath, 'utf8')) as DurableState;
}

async function saveState(statePath: string, state: DurableState): Promise<void> {
  await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
}

async function main(): Promise<void> {
  const action = process.argv[2] ?? '';
  const statePath = process.argv[3] ?? '';
  const outputPath = process.argv[4] ?? '';
  if (!action || !statePath) throw new Error('usage: <apply|rollback> <state-path> [output-path]');

  const state = await loadState(statePath);
  const save = async () => saveState(statePath, state);
  const filesystem = new DurableFilesystem(state, save);
  const journal = new DurableJournal(state, save);
  const ownerAuthority = new DurableOwnerAuthority(state.now);
  const resolver = new DurableResolver({
    hostId: state.plan.hostId,
    projectId: state.plan.projectId,
    repoId: state.plan.repoId,
    root: state.plan.projectRoot,
    rootIdentity: state.plan.rootIdentity,
    revision: state.plan.rootRevision,
    trackedPaths: [],
    isProjectRoot: true,
  });
  const lock = new DurableLock();

  if (action === 'apply') {
    const result = await applyScaffold({
      plan: state.plan,
      confirmation: state.confirmation,
      resolver,
      filesystem,
      ownerAuthority,
      ignoreVerifier: new DurableIgnoreVerifier(),
      journal,
      lock,
      interruptions: {
        beforeStageReturn: () => {
          // The provider persisted the staged object and reservation before
          // calling this seam. Exiting here is a genuine process death: the
          // transaction never runs rollback, cleanup or a finally block.
          process.exit(77);
        },
      },
    });
    const output: DurableOutput = { result, state };
    await saveState(statePath, state);
    if (outputPath) await writeFile(outputPath, JSON.stringify(output), 'utf8');
    process.stdout.write(JSON.stringify(output));
    process.exit(result.code === 'RECOVERY_REQUIRED' ? 78 : 2);
  }

  if (action === 'rollback') {
    const result = await rollbackScaffold({
      plan: state.plan,
      resolver,
      filesystem,
      ownerAuthority,
      journal,
      lock,
    });
    const output: DurableOutput = { result, state };
    await saveState(statePath, state);
    if (outputPath) await writeFile(outputPath, JSON.stringify(output), 'utf8');
    process.stdout.write(JSON.stringify(output));
    process.exit(0);
  }

  throw new Error(`unknown action: ${action}`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

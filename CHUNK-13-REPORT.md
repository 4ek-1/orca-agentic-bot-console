# Chunk 13 — History/Reports archive and INDEX core (fix round 8, current)

- Branch: `item-190-p2-chunk13-history-reports`
- Round-2 checkpoint: `112b60d` (`Fix Chunk 13 volume proof, journal recovery and owned temporaries`)
- Scope: `src/oabc-archive-index.ts`, `src/oabc-archive-index.test.ts`,
  `docs/handbook/known-issues.md`, and this report. No UI, route, store schema, P1,
  live `DATA_DIR`, network, push, or merge work is included.
- This is fix round 8; the round-0/1/2/3/4/5/6/7 report history is preserved below and the
  round-8 evidence additions and verification are appended at the end. No reviewer verdict
  file was edited.
- Fix round 8 closes `CHUNK-13-REVIEW-10-A.md` by asserting the persisted INDEX failure
  journal and direct journal-store nonpublication, and by adding a nonthrowing post-remove
  replacement case. `CHUNK-13-REVIEW-10-C.md` remains `PASS`. The fixture/local-only,
  unwired, capability-OFF scope is unchanged.

## Review history

Round 0 was audited by `CHUNK-13-REVIEW.md`; round 1 was audited by the three scoped
audits in `CHUNK-13-REVIEW-4-A.md`, `CHUNK-13-REVIEW-4-B.md`, `CHUNK-13-REVIEW-4-C.md`
and consolidated by `CHUNK-13-REVIEW-4.md` (`NEEDS_CHANGES`, seven findings). All seven
findings were closed in round 2. Round 2 was audited by `CHUNK-13-REVIEW-5-A.md`
(`NEEDS_CHANGES`, temporary ownership), `CHUNK-13-REVIEW-5-B.md` (`PASS`, state machine
and integrity) and `CHUNK-13-REVIEW-5-C.md` (`NEEDS_CHANGES`, four findings). Round 3
closed 5A's finding and 5C's four findings without changing the 5B-verified behavior.
Round 3 was audited by `CHUNK-13-REVIEW-6-A.md` (`NEEDS_CHANGES`, temporary cleanup and
uncertain creation reporting) and `CHUNK-13-REVIEW-6-C.md` (`NEEDS_CHANGES`, three
recovery-effect findings; 5C-4 `PASS`). Round 4 closes those findings. The reviewer
verdicts themselves are unchanged.

## Round-2 changes

1. **Actual source volume.** Commit now asks the provider for the volume identity of the
   actual source directory (`preview.sourcePath`), not its parent, and compares it with
   the destination volume before creating archive/month directories or moving. After the
   rename it re-checks the destination directory, and it re-checks the INDEX target
   before publication and the published INDEX file after publication. A mismatch returns
   `VOLUME_MISMATCH`; a pre-move mismatch leaves no archive directory, move or INDEX.
2. **`indexing` crash recovery.** A persisted `indexing` phase with the source absent and
   the destination present now resumes the INDEX/complete step directly. The commit only
   writes `moved` when the persisted phase is not `indexing`, so a crash-retry never
   issues the illegal `indexing -> moved`. The index write is skipped or repaired
   idempotently and the terminal journal becomes `complete`.
3. **Rejection ordering, retry and timestamps.** The full planned phase sequence is
   validated before `archive/`/`archive/YYYY-MM` creation, folder rename or INDEX writes,
   so an illegal persisted phase has no filesystem effect and no journal write. Retry
   from persisted `failed` records `moving` once; retry from persisted `moving` records
   no second `moving`. Journal `updatedAt` is parsed as a real calendar instant through
   `archiveClosedAtInstant`, so regex-shaped impossible dates fail closed.
4. **Item state/action.** `evaluateArchiveItemStateGate` is shared by preview and the
   commit re-read. Non-record, `null`, `{}`, missing/unknown status and `status:
   "unknown"` return `ITEM_STATE_UNKNOWN`; `open`/`closing` return `ITEM_NOT_CLOSED`.
   Every one carries `ARCHIVE_FINISH_IN_ORCA_ACTION`. Commit validates this gate before
   comparing the version, so malformed input is never shadowed as `ITEM_CHANGED`.
5. **Owned temporary objects.** Journal and INDEX temporaries use a unique name derived
   from the key plus `crypto.randomUUID()`, are created with an exclusive-create
   primitive (`wx` in the Node provider), and record the object identity
   (`dev:ino`) plus `nlink` at creation. Cleanup re-reads identity, type, hardlink count
   and realpath and removes only the exact owned object. A pre-existing regular file or
   hardlink, a replacement between creation and cleanup, or an unprovable owner is left
   untouched and reported as failure; cleanup errors are reported, never swallowed.
6. **Journal root binding.** `createFileArchiveJournalStore(fileSystem, approvedJobsRoot)`
   derives `<jobs>/archive/.journal`. A caller-supplied directory is accepted only when
   it equals that subpath and uses the `.journal` basename. Load/save reject hardlinked,
   aliased, wrong-type and external destinations before writing.
7. **Post-move truthfulness.** `ArchiveBlocked` may now carry `effects`
   (`moved`, `indexUpdated`, current source/destination/INDEX existence, journal phase and
   the exact retry/recovery action). Every failure after the folder rename or INDEX
   publication returns this report instead of a generic "nothing happened" block.
   Failure-journal and cleanup errors are appended to the message instead of being
   dropped.

## Retry and rejection write-boundary map

| Boundary | Writes before it | On rejection/failure |
|---|---|---|
| Preview | none | read-only; no directory, move, INDEX or journal |
| Commit request/digest/version/key/confirmation/state re-read | none | typed block, no effects |
| Root, `active`/`archive`/month parent and inventory inspection | none | typed block, no effects |
| Journal load, schema/preview binding | none | `JOURNAL_UNAVAILABLE`, no effects |
| Planned phase validation | none | illegal plan rejected before directories/journal |
| Pre-move volume proof (actual source vs destination) | none | `VOLUME_MISMATCH`, no effects |
| `ensureDirectory(archive)` and `ensureDirectory(month)` | archive/month dirs | preparatory only; move not started |
| Journal `prepared`/`moving` save | journal temp + record | failure before rename has no move; temp cleanup is reported |
| Folder rename `active -> archive/YYYY-MM` | moved folder | failure results report `moved`/source/destination state |
| Destination inventory + destination volume | none | post-move effects report |
| Journal `moved`/`indexing` save | journal record | post-move effects report |
| INDEX volume check, archive scan and rebuild | none | post-move effects report |
| INDEX temp create/fsync/rename | INDEX temp + INDEX | failures report `published`/`indexUpdated` truthfully |
| INDEX readback + published-volume check | none | post-publication effects report |
| Journal `complete` save | journal record | terminal failure reports move+INDEX effects and retry action |

A persisted `indexing` retry enters at "INDEX volume check" and never replays the rename.

## Test registration and traceability

`package.json` registers `test:oabc-archive-index` and includes
`dist-test/oabc-archive-index.test.js` in `test:all`, so the focused suite runs inside
`npm test`. The focused suite grew from 41 to 49 tests, all in
`src/oabc-archive-index.test.ts`.

| Finding | Regression test(s) |
|---|---|
| 1 actual source volume | `commit proves the actual source directory volume before moving and again before INDEX` (source identity differs from its parent while the parent matches the destination; asserts no move, no archive dir, no INDEX, no journal; post-move destination and INDEX mismatches) |
| 2 `indexing` recovery | `a crash-retry from a persisted indexing journal resumes INDEX and complete legally` (injected process stop leaves persisted `indexing`, source absent, destination present; retry writes only `complete`) |
| 3 rejection ordering/retry/timestamps | `journal corruption and illegal phase transitions fail closed without preparatory writes` (no archive dir, no journal saves); `a retry never duplicates a moving record and INDEX temps are cleaned up` (retry from `failed` writes `moving` once; retry from persisted `moving` writes none); `journal timestamps must be real calendar instants, not regex shapes` |
| 4 item state/action | `unknown, malformed and non-closed item states block preview and commit with the Orca action` (open, closing, unknown, unknown-status, null, `{}`, non-record; preview + commit; no effects); existing `every non-confirmed close receipt blocks preview and commit with the Orca action` |
| 5 owned temporaries | `journal temporaries are unique, exclusively created and only the owned object is removed` (preexisting file, hardlink, replacement, cleanup failure); `INDEX temporaries are unique, exclusively created and never overwrite or remove foreign objects` (preexisting file, hardlink, cleanup failure); `a failed journal publication cleans up its owned temp file` |
| 6 journal root binding | `the journal store is bound to the approved jobs root and rejects escapes` (UNC/traversal root, external directory, missing `.journal` basename); `the journal store rejects hardlinked, aliased and wrong-type destinations before writing` |
| 7 post-move truthfulness | `post-move and post-INDEX failures report completed effects and the retry action` (readback failure and terminal journal failure with recovery); `a failed failure-journal write is reported instead of silently swallowed`; existing `destination byte corruption is detected as an integrity failure`; volume post-move assertions |

## Verification (run sequentially in this worktree)

| Command | Result | Exit |
|---|---|---|
| `npm run test:oabc-archive-index` | 49 tests, 49 pass, 0 fail, 0 skipped (≈1.1 s) | 0 |
| `npm run build:test` | clean `dist-test` and `tsc -p tsconfig.test.json` | 0 |
| `npm run build` | `production artifact check OK` | 0 |
| `npm pack --dry-run` | `production package check OK (63 entries: 27 dist, 26 public, 6 scripts, 4 root)`, `dist/oabc-archive-index.js` included | 0 |
| `git diff --check` | no whitespace errors; only Git LF→CRLF working-copy warnings | 0 |
| `npm test` | 548 tests, 547 pass, 0 fail, 1 skipped (≈14.5 s) | 0 |

The single skip is **“verification rejects a symlinked manifest.sha256”** in
`oabc-backup.test.js`, skipped by the environment with `link creation unavailable: EPERM`.
It is unrelated to Chunk 13. The focused Chunk 13 suite is present in the `npm test`
output and all 49 cases pass there as well.

## Corrected claims

- Volume identity is now tied to the actual source directory, not a parent; the previous
  claim could pass for a mounted source under a same-volume parent.
- A persisted `indexing` journal is recoverable; the earlier code would wedge on an
  illegal `indexing -> moved`.
- Illegal journal plans no longer create `archive/` or the month directory first.
- Unknown/malformed item states now carry the Orca action in preview and commit, and the
  commit re-read validates state before version.
- Temporary publication objects are unique and exclusively created; the previous code
  could truncate or unlink a pre-existing regular file/hardlink at a deterministic temp
  path.
- The journal store is bound to the approved jobs root and its exact
  `<jobs>/archive/.journal` subpath.
- Post-move blocked results state completed effects and a retry action; failure-journal
  and cleanup errors are no longer silently ignored.

## Deferred / residuals

- Native Windows H02/H04 guarantees (ACL inspection, reparse-tag/handle-level proof,
  handle-relative operations), native filesystem races/TOCTOU between proof and rename,
  and power-loss directory-entry durability remain deferred. These are deterministic
  fixture tests; they do not prove native behavior.
- The Node provider only flushes file data before rename; directory `fsync` is not
  performed.
- Volume identity, object identity, `nlink` and realpath results are provider-supplied;
  the core trusts the injected provider for those observations.
- Runtime acquisition of Orca close receipts, item mutations, the live archive, the
  History/Reports UI viewer/inert rendering contract, and `§7` History version
  store/revert are not part of this chunk.
- No push or merge was performed. Merge remains blocked until a complete independent
  review passes.

# Fix round 3 (Review 5A/5B/5C)

Round 3 starts from `112b60d`. Audit 5B is `PASS`; its state-machine, receipt,
collision, digest, timestamp and content-integrity behavior is preserved. Audit 5A and
5C found four concrete issues, all closed here. The fixture/local-only, unwired,
capability-OFF scope is unchanged.

## Round-3 changes

1. **Fail-closed temporary ownership (5A, 5C-1).** `proveTemporaryOwnership` now
   requires a regular non-reparse file, `nlink === 1`, a non-empty `identity`, and a
   realpath equal to the pathname before an object can be treated as owned. A missing
   identity or link count is `unproven-*`, never assumed. `removeOwnedTemporary` now
   requires the current identity to be present and exactly equal to the recorded
   identity plus `nlink === 1`; the size fallback is deleted. Cleanup is a
   discriminated outcome (`ok` or typed reason) so journal and INDEX callers can
   distinguish removed/absent from unowned, unproven identity, unproven link count,
   unreadable, unsupported and cleanup failure.
2. **Journal cleanup details preserved (5C-2).** The durable store now throws an
   exported, bounded `ArchiveJournalStoreError` with `code`
   (`journal-unavailable` / `temporary-unowned` / `temporary-unremoved`) and
   `temporaryRetained`. `saveJournal` maps it to a typed `journalFailure` field on
   `ArchiveBlocked` and a bounded message; `journalFailureNote` keeps the retained
   unowned/unremoved detail for failure-journal writes. Messages contain no path or
   record content.
3. **Truthful prior effects (5C-3).** Effects are seeded from a persisted `moved`,
   `indexing` or `complete` phase and from verified `sourceExists === false &&
   destinationExists === true`. `currentEffects` reports `moved` when that state is
   observed even if the boolean was not set earlier, and `recoveryAction` distinguishes
   no effect / moved-only / moved+INDEX. A `complete` replay returns
   `moved: true, indexUpdated: true` and reports those completed effects on repair
   failure.
4. **Existing journal identity binding (5C-4).** `load` records the observed object
   identity per key (including an explicit "observed absent" state). `save` requires
   the exact loaded identity and a safe single link before replacing; a same-size
   ordinary replacement at the correct key path is rejected and left untouched.

## Round-3 source and test traceability

Source lines are in the current working tree (fix-round-3 edits, uncommitted).

| Review item | Source | Regression test(s) |
|---|---|---|
| 5A temporary identity / same-size replacement | `src/oabc-archive-index.ts:884-931` (`proveTemporaryOwnership`), `:939-970` (`removeOwnedTemporary`), journal caller `:1247-1268`, INDEX caller `:2555-2576` | `journal temporary ownership requires a proven identity and single link at creation and cleanup` (`src/oabc-archive-index.test.ts:1889`): missing identity at creation, link-count uncertainty at creation, missing identity at cleanup, same-size replacement, link-count uncertainty at cleanup; `INDEX temporary ownership requires a proven identity and single link at creation and cleanup` (`:2060`) covers the same five cases through commit |
| 5C-1 fail-closed cleanup (both stores) | `:846-873` typed ownership/cleanup types, `:884-931`, `:939-1001` | same two regressions above; existing `journal temporaries are unique, exclusively created and only the owned object is removed` (`:1719`) and `INDEX temporaries ...` (`:1804`) remain green |
| 5C-2 typed journal cleanup propagation | `:419-446` (`ArchiveJournalFailure`, `ArchiveJournalStoreError`), `:1003-1017` mapping, `:1247-1270` store throws, `:3171-3222` (`saveJournal`, `journalFailureNote`, tag), `:3234-3244`, `:3279-3390` failure-journal call sites | `journal cleanup failures stay typed at the transaction boundary` (`:2240`): initial `prepared` write with retained temp → `JOURNAL_UNAVAILABLE` + `journalFailure.kind = temporary-unremoved`, and move failure + failed-record temp retained → `WRITE_FAILED` with the same bounded detail |
| 5C-3 prior effects on recovery | `:2922-2965` effect seeding, `currentEffects`, recovery action; `:2984-3046` complete replay; `:3071-3077` verified prior move; `:3244` rename flag; `:3374-3390` terminal journal failure | `retries report prior move and index effects instead of claiming none` (`:2372`): persisted `moving` failure, persisted `indexing` failure, complete replay repair error; `a repeated commit is idempotent and does not duplicate INDEX rows` (`:692`) and `a crash-retry from a persisted indexing journal resumes INDEX and complete legally` (`:1605`) now assert the completed prior move/INDEX effects |
| 5C-4 loaded journal identity | `:1130-1220` (`observedJournal`, `assertJournalFile`, `load` binding), `:1231-1274` (`save` comparison and post-rename binding) | `an existing journal record is bound to the identity loaded before save` (`:2322`): save, load, equal-size replacement, identity change → `/unexpected journal destination/`; replacement bytes survive |
| 5B PASS behavior preserved | state transitions `:2716-2780`; receipt/state gate `:2060-2110`; digest binding `:2155-2260`, `:2830-2845`; journal validation `:2662-2800`; content validation `:648-665`, `:1431-1520`; collision paths unchanged | Existing 5B regressions remain green: `journal corruption and illegal phase transitions...` (`:1491`), `a retry never duplicates a moving record...` (`:1525`), `journal timestamps...` (`:1663`), `unknown, malformed and non-closed item states...` (`:1682`), `previewDigest binds INDEX...` (`:1364`), `destination byte corruption...` (`:874`) |

## Round-3 verification (run sequentially in this worktree)

The canonical Sunday launcher is not present in this isolated worktree or the accessible
workspace, so the six required commands were executed directly and sequentially with the
same intent as `-FailedRounds 3`. No commit was made. No reviewer file was edited.

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run test:oabc-archive-index` | `tests 54`, `pass 54`, `fail 0`, `skipped 0`, `duration_ms 1393.3843` | 0 |
| 2 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `total files: 63`; package `orca-console-2.0.0.tgz`; 63 entries vs 63 in round 2 | 0 |
| 5 | `git diff --check` | no whitespace errors; only Git LF→CRLF working-copy warnings for the two edited TypeScript files | 0 |
| 6 | `npm test` | `tests 553`, `pass 552`, `fail 0`, `skipped 1`, `duration_ms 14438.5301` | 0 |

Named skip (same as round 2, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (60.1105ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

Transient runs: before the recorded sequence, one intermediate focused run exposed three
failures — a load-of-absent journal wrongly treated as "present" during the new identity
binding, an `ArchiveJournalStore` injected where the fixture helper expects
`MemoryJournal`, and a persisted-`moving` fixture that renamed before creating the month
directory. All three were corrected in the test/core edits above. The recorded six-command
sequence then ran once, in order, with no reruns. `git diff --check` was rerun after the
report and handbook edits and exited 0 again.

## Round-3 residual native limits

Unchanged and still deferred: native Windows H02/H04 ACL inspection, reparse-tag/handle-level
proofs and handle-relative operations; native filesystem TOCTOU races between observation
and unlink/rename; directory-entry `fsync` and power-loss durability of rename pairs; and
native volume/object identity on platforms other than the fixture provider. `identity`,
`nlink`, `realpath` and `volumeIdentity` remain provider-supplied and trusted by the core.
The new tests are deterministic fixture injections, not native proofs. Runtime Orca
close/receipt acquisition, live `DATA_DIR`, the History/Reports UI viewer/inert rendering
contract and `§7` History version store/revert remain outside this chunk. The capability
remains OFF and unwired; no push or merge was performed.


# Fix round 4 (Review 6A / 6C corrections)

Round 4 starts from the round-3 uncommitted tree over `112b60d`. Review 5B remains
`PASS` and its state-machine, receipt, collision, digest, timestamp and
content-integrity behavior is unchanged. Review 5C-4 journal identity binding remains
in place. The fixture/local-only, unwired, capability-OFF scope is unchanged. The
reviewer verdict files were not edited.

## Round-4 changes

1. **Truthful temporary cleanup semantics (6A finding 1, 6C finding 4).** Journal and
   INDEX cleanup now share a typed, path-free `ArchiveTemporaryState`:
   `unsupported-removal`, `unproven-owner`, `unproven-identity`, `unproven-links`,
   `unreadable`, `removal-failed`, `removed`, `absent`, `existence-unknown` and
   `not-created`. Unsupported removal after an owned temp was created maps to
   `temporary-unremoved` with `temporaryRetained: true`, never to
   `temporary-unowned`/`false`. `temporaryRetained` is only `false` when removal or
   absence is proven. `ArchiveJournalFailure`, `ArchiveJournalStoreError` and
   `ArchiveBlocked` (`temporaryState` for INDEX writes) carry the typed detail through
   both the live and failure-journal paths; messages stay bounded and path-free.
2. **Uncertain creation reporting (6A finding 2).** A failed exclusive create no longer
   collapses to "unreadable". A non-`EEXIST` failure is observed with `lstat`: a partial
   object was reported as retained with unproven ownership in round 4 (round 6 corrects
   this to unknown ownership with observed path presence and never a retained claim); a
   proven-absent result reports `temporaryRetained: false` and `state: absent`; an
   unobservable result is `existence-unknown`, unknown retention. `EEXIST` remains
   an unowned foreign object that is left untouched. Both stores are covered.
3. **Indexing retry effect (6C-2).** A successful `writeIndexAtomically` (including
   `updated: false` for an already-matching `INDEX.md`) now sets
   `effectState.indexUpdated = true` before terminal journaling. A repeated terminal
   journal failure reports `indexUpdated: true`, `indexExists: true` and the
   already-archived retry action instead of claiming the INDEX is unconfirmed; the retry
   success reports `moved: true, indexUpdated: true`.
4. **Complete replay repair truth (6C-3).** A persisted `complete` phase no longer
   seeds `indexUpdated: true` unconditionally. `currentEffects` reports the INDEX as
   present only when it is observed; when the INDEX is missing and repair fails before
   publication it reports `indexUpdated: false`, `indexExists: false`, the unchanged
   `complete` phase and a repair-specific action. `recoveryAction` distinguishes a
   complete-journal repair failure from an uncompleted journal. The complete-replay
   verification, scan and repair failure exits use explicit repair/verification actions.
5. **Post-move retry effects (6C-4).** Every failure on a retry that has already proven
   a prior move (source absent, destination present, or a persisted `moved`/`indexing`/
   `complete` phase) now returns `currentEffects`: source/destination/INDEX existence,
   journal phase, prior `moved`/`indexUpdated` effects and a retry action. This covers
   source/destination inspection, destination inventory verification, illegal planned
   phase, the pre-move volume check on the retry path, and `ensureDirectory` failures.
   Pre-move failure blocks keep their lean shape and wording (for example the original
   fresh `VOLUME_MISMATCH` message and `effects: undefined`).
6. **Preserved 5B/5C-4 behavior.** No state-machine, receipt, collision, digest,
   timestamp, content-integrity or journal identity-binding code was changed. The
   existing 5B and 5C-4 regressions remain green.

## Round-4 source and test traceability

Source lines are in the current uncommitted working tree after the round-4 edits.

| Review item | Source | Regression test(s) |
|---|---|---|
| 6A-1 / 6C-4 unsupported cleanup is retained, not unowned | `src/oabc-archive-index.ts:361-377` (`ArchiveTemporaryState`), `:446-473` (`ArchiveJournalFailure` / `ArchiveJournalStoreError`), `:1079-1092` (`cleanupState`), `:1103-1115` (`journalFailureMessage`), journal store `:1343-1381`, INDEX store `:2654-2685` | `journal cleanup reports unsupported removal as a retained unremoved object, not unowned` (`src/oabc-archive-index.test.ts:2422`); `failure-journal unsupported removal retains its temp and reports typed detail` (`:2462`); `INDEX temporary cleanup distinguishes unsupported removal, partial creation and an absent object` (`:2242`). Each asserts the full typed result plus the actual retained temp path/bytes. |
| 6A-2 uncertain creation / partial object | `:924-1007` (`proveTemporaryOwnership`, `createOwnedTemporary`), journal store `:1343-1354`, INDEX store `:2654-2670` | `journal creation failures model unknown existence instead of assuming retention` (`:2520`) covers partial-object retention (`temporary-unowned`, retained, `unproven-owner`, bytes survive) and a proven pre-write failure (`journal-unavailable`, not retained, `absent`, no leftovers); the INDEX test (`:2242`) covers partial (`unproven-owner`) and proven-absent (`absent`) creation. |
| 6C-2 indexing retry with matching INDEX | `:3510-3527` (failure detail plus `effectState.indexUpdated = true` on success), `:3045-3087` (`recoveryAction` / `currentEffects`) | `an indexing retry with an already-matching INDEX reports updated effects before terminal journaling` (`:2829`): first terminal failure leaves `indexing`; retry with matching INDEX and a repeated terminal failure asserts `moved/indexUpdated/sourceExists/destinationExists/indexExists/journalPhase` and the non-contradictory action; the final retry succeeds with `moved: true, indexUpdated: true`. Existing `post-move and post-INDEX failures ...` terminal retry now also asserts both effects. |
| 6C-3 complete replay with failed INDEX repair | `:3034-3043` (no unconditional complete seed), `:3066-3087` (observed INDEX), `:3120-3184` (complete replay explicit actions) | Existing `retries report prior move and index effects instead of claiming none` (`:2640`) complete-replay block now asserts `indexUpdated: false`, `indexExists: false`, `sourceExists: false`, `destinationExists: true`, `journalPhase: complete` and a repair-specific action that does not claim the archive state. |
| 6C-4 post-move retry exits | `:3106-3115` (`movedBlocked`), `:3197-3235` (inspections), `:3249-3303` (destination verify, planned phase, volume, ensureDirectory) | `post-move retry failures report prior movement, current existence and the retry action` (`:2893`) covers a destination inventory failure after a verified move, a retry-path volume mismatch and an `ensureDirectory` failure, asserting full truth fields and the retry wording. |
| 5B PASS preserved | State machine, receipt gate, digest binding, journal validation and content validation untouched | All prior 5B tests remain green in the 60-test focused run. |
| 5C-4 identity binding preserved | `observedJournal` / `assertJournalFile` / load-save binding untouched | `an existing journal record is bound to the identity loaded before save` (`:2590`) remains green. |

## Round-4 verification (run sequentially in this worktree)

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-archive-index.test.js` | `tests 60`, `pass 60`, `fail 0`, `skipped 0`, `duration_ms 1653.6037` | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `total files: 63`; package `orca-console-2.0.0.tgz` | 0 |
| 5 | `git diff --check` | no whitespace errors; only Git LF→CRLF working-copy warnings for the report and two TypeScript files | 0 |
| 6 | `npm test` | `tests 559`, `pass 558`, `fail 0`, `skipped 1`, `duration_ms 14367.6365` | 0 |

Named skip (same environment limitation as prior rounds, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (61.0151ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

## Round-4 corrected claims and limits

- Unsupported removal is now reported as a retained, unremoved temporary with a typed
  `unsupported-removal` state; it is never reported as `temporary-unowned` or
  `temporaryRetained: false`.
- A partially created temporary is never cleaned; round 6 reports it with unknown ownership
  (`temporaryRetained: null`) and the separately observed path presence, not as an owned
  retention. A proven pre-write failure reports no retention.
- An `indexing` retry whose verified `INDEX.md` already matches reports the INDEX as
  present/updated before and after terminal journaling.
- A `complete` replay with a missing, unrepairable INDEX reports the INDEX as missing
  and asks for repair instead of claiming the archive state.
- Post-move retry failures report prior/current effects, source/destination/INDEX
  existence, journal phase and the retry action; they no longer claim that no move was
  attempted when the folder is already at the destination.

Unchanged deferred limits: native Windows H02/H04 ACL inspection, reparse-tag and
handle-level proofs, handle-relative operations, directory-entry `fsync` and power-loss
durability of the rename pair, native filesystem TOCTOU races between observation and
unlink/rename, and native volume/object identity on every platform. `identity`, `nlink`,
`realpath` and `volumeIdentity` remain provider-supplied. The core is fixture/local
only, capability OFF and unwired; no live `DATA_DIR`, route, UI, store schema or P1
change, no push, no merge, and no commit was performed.

# Fix round 5 (Review 7A findings, Review 7C observations)

Round 5 starts from the round-4 uncommitted tree over `112b60d`. Review 7A returned
`NEEDS_CHANGES` with three findings about temporary ownership and outcome truth; all
three are closed here. Review 7C returned `PASS`; its four non-blocking observations
(shape-mismatch exits, complete-replay wording, and two test-assertion polish notes) are
incorporated where they affect truthfulness or coverage. Review 5B behavior and the
Review 5C-4 journal identity binding are unchanged. The fixture/local-only, unwired,
capability-OFF scope is unchanged. Reviewer verdict files were not edited.

## Round-5 changes

1. **Unknown existence is no longer asserted as retained (7A-1).** `temporaryRetained`
   is nullable on `ArchiveJournalFailure`, `ArchiveJournalStoreError` and
   `ArchiveBlocked`. A failed `lstat` during creation or cleanup returns `null` with
   `existence-unknown`; a journal kind `temporary-retention-unknown` carries that
   uncertainty through the transaction result. Round 5 intended `true` for an observed
   exact owned object and `false` for observed absence, but its creation branch still
   returned `true` for unproven objects; round 6 corrects that branch (see the round-6
   section). Both the journal and INDEX paths are covered through `commitArchiveMove`,
   not only through the store.
2. **Cleanup observes before and after mutation (7A-2).** `removeOwnedTemporary` now
   calls `observeTemporary` before any removal, so unsupported removal reports the
   observed present/absent/unreadable state instead of assuming retention. It observes
   again after `remove()`:
   - exact object still present → `removal-failed`, `temporaryRetained: true`;
   - path absent after the call resolved → `removed`, `false`;
   - path absent after the call threw → `absent`, `false`, and the message says absence
     without proof of removal;
   - post-remove `lstat` failure → `existence-unknown`, `null`;
   - a foreign replacement or missing identity → `unproven-owner`/`unproven-identity`,
     `null` (the exact owned object was not observed).
3. **Absence is not described as removal (7A-3).** Already-absent cleanup is a distinct
   message (`the temporary object was already absent`). A rename or remove that throws
   after the object is gone is reported as `absent` with `no removal is proven`; the
   original publication/write error is still the returned failure code. If the INDEX
   rename published the expected bytes and then threw, the result remains `WRITE_FAILED`
   but observes the INDEX content and reports `published: true`, `indexUpdated: true`
   with `temporaryState: absent`.
4. **Generic journal-store failures are uncertainty.** A non-`ArchiveJournalStoreError`
   throw no longer maps to `journal-unavailable`/`not-created`. It reports
   `temporary-retention-unknown`, `temporaryRetained: null`,
   `temporaryState: existence-unknown`, with no filesystem claim. A store that writes a
   record and then throws is covered as an effect followed by uncertainty.
5. **Retry/post-move exits are exhaustive and typed (7C-1).** The four post-preview shape
   exits (`DESTINATION_EXISTS`, `SOURCE_MISSING` twice, non-directory archive
   destination) now use `movedBlocked`, so they carry `effects` when a prior move is
   proven. A single deterministic test exercises every retry/post-move exit listed in
   the table below.

## Round-5 outcome semantics (corrected in round 6)

The `temporaryPathPresent` column is the observed pathname presence. It is tracked
separately from `temporaryRetained`, which is exact owned retention only.

| Observation | `temporaryState` | `temporaryRetained` | `temporaryPathPresent` | Claim |
|---|---|---|---|---|
| exact owned object present, removal unsupported | `unsupported-removal` | `true` | `true` | observed to remain; removal unsupported |
| exact owned object present, `remove` threw | `removal-failed` | `true` | `true` | observed to remain |
| exact owned object present, identity matches but `nlink !== 1` during cleanup | `unproven-links` | `true` | `true` | exact identity observed; link count unproven |
| path absent before any removal | `absent` | `false` | `false` | already absent |
| path absent after `remove` resolved | `removed` | `false` | `false` | removal proven |
| path absent after `remove`/rename threw | `absent` | `false` | `false` | absent, removal not proven |
| `lstat` failed before or after removal | `existence-unknown` | `null` | `null` | unknown; never retained or absent |
| path present but identity/owner differs | `unproven-owner` / `unproven-identity` | `null` | `true` | exact owned object not observed |
| create unsupported, path observed absent | `not-created` | `false` | `false` | provider cannot create; absence observed |
| create unsupported, foreign object observed | `unproven-owner` | `null` | `true` | provider cannot create; foreign object observed and preserved |
| create unsupported, path unreadable | `existence-unknown` | `null` | `null` | provider cannot create; presence unknown |
| create threw, object observed at the temp path | `uncertain-effect` | `null` | `true` | object may remain; ownership unknown |
| create returned a non-regular/reparse object | `unproven-owner` | `null` | `true` | no ownership claim |
| create returned missing/blank identity | `unproven-identity` | `null` | `true` | no ownership claim |
| create returned missing or non-1 link count | `unproven-links` | `null` | `true` | no ownership claim |
| create threw, `lstat` failed | `existence-unknown` | `null` | `null` | unknown |
| create threw `EEXIST`, path observed absent | `absent` | `false` | `false` | our object was never created; absence observed |
| create threw `EEXIST`, foreign object observed | `unproven-owner` | `null` | `true` | foreign object preserved, not ours |
| create threw `EEXIST`, path unreadable | `existence-unknown` | `null` | `null` | not ours; presence unknown |
| generic injected store threw | `existence-unknown` | `null` | `null` | no filesystem evidence |

## Round-5 retry/post-move exit map

Source lines are in the current uncommitted working tree.

| Exit | Source | Executable assertion |
|---|---|---|
| Complete replay destination inventory | `src/oabc-archive-index.ts:3270` | `retry and post-move exits...` complete-replay verify case |
| Complete replay archive scan | `:3288` | same test, complete-replay scan case |
| Complete replay INDEX repair | `:3311` | `retries report prior move and index effects instead of claiming none` |
| Both source and destination present | `:3374` | `retry and post-move exits...` both-present case |
| Neither present | `:3377` | same test, neither-present case |
| Source not a directory | `:3381` | same test, source-non-directory case |
| Destination not a directory | `:3384` | same test, destination-non-directory case |
| Source inventory verification | `:3393` | same test, source-inventory case |
| Destination inventory verification | `:3403` | same test and `post-move retry failures...` |
| Illegal planned phase | `:3411` | same test, persisted `indexing` with a live source |
| Pre-move volume mismatch | `:3428` | `commit proves the actual source directory volume...` |
| `ensureDirectory(archive)` | `:3445` | `post-move retry failures...` ensure-archive case |
| `ensureDirectory(month)` | `:3455` | `retry and post-move exits...` ensure-month case |
| Source/destination inspection | `:3353` / `:3362` | same test, two unreadable-inspection cases |
| `moving` journal write | `:3537` | `journal failure outcomes...` generic-store-after-effect subcase (the named `journal cleanup failures...` test fails earlier on the `prepared` save at `:3534`) |
| `moved` journal write | `:3587` | `retry and post-move exits...` moved-journal case |
| `indexing` journal write | `:3598` | same test, indexing-journal case |
| INDEX volume mismatch | `:3610` | same test, index-volume case |
| Post-move archive scan | `:3625` | same test, scan-failure case |
| INDEX rebuild omitted the item | `:3646` | same test, rebuild-case |
| INDEX write/publication | `:3660` | `INDEX failure outcomes...` and prior INDEX tests |
| Published INDEX volume | `:3681` | `retry and post-move exits...` published-volume case |
| Terminal `complete` journal write | `:3691` | `post-move and post-INDEX failures...` |

## Round-5 traceability

| Review item | Source | Regression test(s) |
|---|---|---|
| 7A-1 unknown `lstat` asserted retained | `:361-371` (`ArchiveTemporaryState`), `:448-489` (`temporary-retention-unknown`, nullable retention), `:956-1035` (creation), `:1197-1210` (`journalFailureOf`) | `journal failure outcomes distinguish absent, unreadable and retention-unknown cleanup` (`src/oabc-archive-index.test.ts:2596`): unknown `lstat` after a partial create asserts `temporary-retention-unknown`, `null`, `existence-unknown`, exact temp bytes/entries; `INDEX failure outcomes...` (`:2817`) asserts the same through the INDEX result. |
| 7A-2 cleanup conflated unobservable with retained/absent | `:1043-1145` (`observeTemporary`, `removeOwnedTemporary`), `:1460-1505` (journal mapping), `:2777-2827` (INDEX mapping) | `journal failure outcomes...` covers unsupported present/absent/unreadable, remove-succeeds-then-throws, post-remove `lstat` failure, ordinary remove failure observed present, and already-absent; `INDEX failure outcomes...` covers the same eight outcomes with exact `.INDEX.*` entries and temp bytes. |
| 7A-3 absent temporary described as removed | `:1166-1175` (`describeCleanupOutcome`), `:1214-1233` (`journalFailureMessage`), `:1487-1505` (journal throw), `:2819-2827` (INDEX message) | Absent subcases assert `/already absent/`, `/reported absent without proof of removal/`, `temporaryState: absent`, `temporaryRetained: false`, and no leftover temp. The journal rename-success-then-throw subcase asserts the published `.json` record and its `prepared` phase; the INDEX publication case asserts `published`/`indexUpdated` with the observed bytes. |
| 7A generic store fallback claimed `not-created` | `:1197-1210` | `journal failure outcomes...` generic-store-after-effect case asserts `temporary-retention-unknown`, `null`, `existence-unknown`, not `not-created`, plus the written marker bytes. |
| 7C-1 post-preview shape exits lacked effects | `:3374-3384` | `retry and post-move exits...` shape cases assert `effects` presence/absence and codes. |
| 7C-2 complete-replay stale wording | `:3311-3329` | Unchanged behavior; the existing repair test asserts the missing-INDEX action, and the complete-replay verify/scan cases now pin the observed effects. |
| 7C-3 minor assertion polish | Tests only | Existing failure-journal throw-remove case now asserts `temporaryRetained: true` and `removal-failed`; public `temporaryState` leak checks are exercised through messages that contain no path or record content. |
| 5B/5C-4 preserved | State machine, receipt gate, digest, validation and journal identity binding untouched | All prior 5B and `an existing journal record is bound...` tests remain green. |

## Round-5 verification (run sequentially in this worktree)

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-archive-index.test.js` | `tests 63`, `pass 63`, `fail 0`, `skipped 0`, `duration_ms 2217.5941` | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `total files: 63`; `orca-console-2.0.0.tgz`; package size 563.4 kB | 0 |
| 5 | `git diff --check` | no whitespace errors; LF→CRLF working-copy warnings only | 0 |
| 6 | `npm test` | `tests 562`, `pass 561`, `fail 0`, `skipped 1`, `duration_ms 14385.5494` | 0 |

Named skip (same environment limitation as prior rounds, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (44.3834ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

## Round-5 residuals

- Native Windows ACL/reparse-tag/handle-level proofs, handle-relative operations,
  directory-entry `fsync`, power-loss durability of the rename pair, native filesystem
  TOCTOU races, and native volume/object identity on every platform remain deferred.
  `identity`, `nlink`, `realpath` and `volumeIdentity` are provider-supplied; the core
  trusts those observations. These are deterministic fixture tests, not native proofs.
- A replacement between observation and mutation cannot be excluded by path-based
  checks; the tests inject the observed states deterministically.
- No live `DATA_DIR`, route, UI, store schema or P1 change, no capability wiring, no
  push, no merge, and no commit was performed.


# Fix round 6 (Review 8A findings 1–3, Review 8C findings 1–5)

Round 6 starts from the round-5 uncommitted tree over `112b60d`. `CHUNK-13-REVIEW-8-A.md`
returned `NEEDS_CHANGES` for creation ownership, discarded provider errors and missing
branch coverage; `CHUNK-13-REVIEW-8-C.md` returned `NEEDS_CHANGES` for journal
`unproven-links` collapse, post-INDEX `INTEGRITY_MISMATCH` effects, complete-replay INDEX
wording, a non-directory destination `moved` claim, and retry-matrix assertion gaps.
All findings are closed here. Reviewer verdict files and earlier report sections are
unchanged except for the round-5 wording corrections noted above. The core remains
fixture-only, capability OFF and unwired.

## Round-6 changes

1. **Ownership is separate from path presence (8A-1, 8C-1).** An exclusive create is no
   longer treated as ownership evidence by itself. `proveTemporaryOwnership` returns
   `retained: null` for a non-regular/reparse object, a missing or non-1 link count, a
   missing/blank identity, an unreadable `realpath`, or a pathname that resolves
   elsewhere. A generic create throw now observes the path and returns
   `state: uncertain-effect`, `retained: null`, `pathPresent: true`; a non-`EEXIST`
   throw with an observed-absent path returns `absent`/`false`/`false`. `EEXIST` is
   observed and distinguishes absent, foreign/present, and unreadable; round 7 corrected the
   round-6 wording here: `retained` is `false` only for observed absence, `null` for a
   present foreign object or an unreadable path. `true` is now returned only by cleanup
   after the recorded identity was observed at the path.
2. **Path presence is a separate public fact.** `ArchiveBlocked` and
   `ArchiveJournalFailure` carry `temporaryPathPresent` (`true`/`false`/`null`) next to
   `temporaryRetained`. Unknown ownership is never collapsed to `true` or `false`;
   journal mapping checks `state === 'absent'` first, then `reason === 'unowned'`, then
   `retained === null`. The round-5 `unproven-links` collapse to
   `temporaryRetained: false` is gone: creation reports `temporary-retention-unknown`
   with `null` and `pathPresent: true`, and cleanup after proven identity reports
   `temporary-unremoved` with `true`.
3. **Uncertain create effects are explicit (8A-3).** A generic create throw that may
   have written the path returns `RECOVERY_REQUIRED` through the INDEX surface with a
   bounded action that says the object was left untouched and ownership is unproven.
   Nothing is removed without an exact identity. The journal surface reports
   `temporary-unowned` / `temporary-retention-unknown` with the same unknown ownership.
4. **Original provider errors are preserved (8A-2).** Create, publication and remove
   errors are kept in a module-private `WeakMap` keyed by the failure object
   (`archiveFailureCauses` / `archiveFailureCause`) and on
   `ArchiveJournalStoreError.causes`; tests assert object identity. The public payload
   exposes only a bounded `providerError` (`name`/`code` tokens matching
   `^[A-Za-z][A-Za-z0-9_.-]{0,39}$`), never the provider message, stack, arguments or an
   absolute path. A real cause is never replaced by the generic classification.
5. **Post-INDEX publication state is verified (8C-2).** `writeIndexAtomically` now
   returns `publicationState` (`verified`, `mismatched`, `unverified`, `not-published`)
   and the public result carries `indexPublication`. `effects.indexUpdated` becomes
   `true` only for a verified expected-content readback; a readback failure or mismatch
   reports the INDEX as present but not updated, with content-mismatch/unverified
   actions. The generic "already in their archive state" action is reserved for a
   verified publication.
6. **Complete replay reports the observed INDEX (8C-3).** A failed repair no longer
   forces `indexUpdated: true` from the terminal journal when the observed INDEX is
   missing, mismatching or unreadable. The action distinguishes missing
   (`indexExists === false`), existing-but-unverified/mismatching (`true`) and
   unobservable (`null`). A verified published-then-threw repair reports
   `indexPublication: verified` and the expected-content action.
7. **`moved` is tri-state and observation-bound (8C-4).** `ArchiveEffectReport.moved` is
   `boolean | null`. It is `true` only when the source is observed absent and the
   destination is observed as a directory; a non-directory, foreign or unreadable
   destination yields `null` with a conflict/unknown action; a live source yields
   `false`. The destination-not-a-directory branch now always reports effects and says
   the item is not reported as moved. `ArchiveCommitSuccess.moved` remains boolean.
8. **Retry/post-move coverage is exhaustive (8C-5, 8C-11).** The new and extended cases
   assert full `effects` fields, `indexPublication`, `journalFailure`, persisted journal
   phase, exact INDEX bytes, temp leftovers and journal bytes, and reject generic
   `/retry/i`-only checks. The report exit map and persisted-state table below are
   updated with the exact tests.

## Round-6 retry/post-move exit map

Source symbols are used instead of line numbers so the map survives edits. Every return
after journal load in `commitArchiveMove` is listed; "full" means the test asserts the
blocked `effects` fields named in the state table.

| # | Exit | Emitted result | Executable test |
|---|---|---|---|
| 1 | `journal.load` throws | `JOURNAL_UNAVAILABLE`, no effects | Earlier journal tests |
| 2 | corrupt/mismatched journal | `JOURNAL_UNAVAILABLE`, no effects | `journal corruption and illegal phase transitions...` |
| 3 | complete replay `verifyInventoryAt` fails | `INTEGRITY_MISMATCH` + full effects + verify action | `retry and post-move exits...` complete-replay verify subcase |
| 4 | complete replay `performScan` fails | code + full effects + rebuild action | same test, complete-replay scan subcase |
| 5 | complete replay `writeIndexAtomically` fails before publish | `WRITE_FAILED` + full effects + missing/exists/unknown action | `retries report prior move and index effects...` missing-INDEX; `retry and post-move exits...` mismatching and partial-temp subcases |
| 6 | complete replay repair published then threw | `WRITE_FAILED`, `indexPublication: verified`, `indexUpdated: true` | same test, verified-repair subcase |
| 7 | complete replay INDEX readback unverified/mismatched | `INTEGRITY_MISMATCH`, `indexUpdated: false`, `indexPublication` set | `post-move and post-INDEX failures...` readback subcase (same branch shape) |
| 8 | complete replay success | `already-archived`, `moved: true`, `indexUpdated: true` | Earlier idempotency tests |
| 9 | source inspection fails | `movedBlocked`; `moved: null` when unreadable | `retry and post-move exits...` source-inspection subcase |
| 10 | destination inspection fails | `moved: null`, `destinationExists: null` | same test, destination-inspection subcase |
| 11 | both source and destination exist | `DESTINATION_EXISTS`; full effects with `moved: false` on a persisted `moved` retry | same test, fresh and persisted-`moved` subcases |
| 12 | neither exists | `SOURCE_MISSING`; full effects with `moved: false` on a persisted `moved` retry | same test, fresh and persisted-`moved` subcases |
| 13 | source is not a directory | `SOURCE_MISSING`, pre-effect block (fresh) | same test, source-non-directory subcase |
| 14 | destination exists but is not a directory | `INTEGRITY_MISMATCH`; full effects, `moved: null`, "not reported as moved" action | same test, persisted-`moving` and fresh same-path subcases |
| 15 | source inventory verification fails | typed block, no effects (fresh) | same test, source-inventory subcase |
| 16 | retry destination inventory fails | full effects | `post-move retry failures...` first subcase |
| 17 | illegal planned phase | `JOURNAL_UNAVAILABLE`; full effects, `moved: false` with a live source | `retry and post-move exits...` persisted-`indexing` subcase |
| 18 | pre-move volume mismatch | `VOLUME_MISMATCH`; full effects on retry | `commit proves the actual source directory volume...`, `post-move retry failures...` |
| 19 | `ensureDirectory(archive)` fails | full effects on retry | `post-move retry failures...` ensure-archive subcase |
| 20 | `ensureDirectory(month)` fails | full effects on retry | `retry and post-move exits...` ensure-month subcase |
| 21 | `saveJournal('prepared')` fails | `JOURNAL_UNAVAILABLE` + typed `journalFailure` | `journal creation failures...`, `journal failure outcomes...` |
| 22 | `saveJournal('moving')` fails | `JOURNAL_UNAVAILABLE` + typed `journalFailure` | `journal failure outcomes...` generic-store-after-effect subcase |
| 23 | folder `rename` throws | `WRITE_FAILED` + journal-failure tag, no effects | `journal cleanup failures...`, `a failed failure-journal write...` |
| 24 | post-move `destinationVerify` fails | `INTEGRITY_MISMATCH` + full effects + failure journal | `destination byte corruption is detected as an integrity failure` |
| 25 | post-move `movedVolume` mismatch | `VOLUME_MISMATCH` + full effects + failure journal | volume post-move test |
| 26 | `saveJournal('moved')` fails | `JOURNAL_UNAVAILABLE` + typed failure, full effects | `retry and post-move exits...` moved-journal and file-store-cleanup subcases |
| 27 | `saveJournal('indexing')` fails | `JOURNAL_UNAVAILABLE` + typed failure, full effects | `retry and post-move exits...` indexing-journal subcase |
| 28 | `indexVolume` mismatch | `VOLUME_MISMATCH` + full effects, `journalPhase: failed` | same test, index-volume subcase |
| 29 | post-move `performScan` fails | code + full effects, `journalPhase: failed` | same test, scan-failure subcase |
| 30 | rebuilt INDEX omits the item | `INDEX_REBUILD_FAILED` + full effects | same test, rebuild subcase |
| 31 | `writeIndexAtomically` fails | `indexPublication` + full effects + typed temp state | `INDEX failure outcomes...` (ten subcases incl. replacement-after-remove), `post-move and post-INDEX failures...`, `retry and post-move exits...` partial-temp subcase |
| 32 | published INDEX volume mismatch | `VOLUME_MISMATCH`, `indexUpdated: true`, full effects | same test, published-volume subcase |
| 33 | terminal `saveJournal('complete')` fails | `JOURNAL_UNAVAILABLE` + full effects + typed journal failure | `post-move and post-INDEX failures...`, `retry and post-move exits...` terminal file-store subcase |
| 34 | success | `archived`/`already-archived`, `moved: true`, `indexUpdated: true` | Earlier commit/idempotency tests |

## Round-6 persisted-state table

| Persisted / observed state | `moved` | `indexUpdated` | `sourceExists` / `destinationExists` / `indexExists` | `journalPhase` | Action / verdict | Exact test |
|---|---|---|---|---|---|---|
| `moving`, source gone, destination a directory, INDEX absent | `true` | `false` | `false` / `true` / `false` | `moving` | "INDEX is not confirmed" | `retries report prior move...`, `retry and post-move exits...` |
| `indexing`, matching INDEX, terminal save fails | `true` | `true` | `false` / `true` / `true` | `indexing` | "already in their archive state" | `an indexing retry with an already-matching INDEX...` |
| `indexing`, missing INDEX, INDEX write fails | `true` | `false` | `false` / `true` / `false` | `failed` | "INDEX is not confirmed" | `retries report prior move...` |
| `indexing`, mismatching INDEX, write fails before publish | `true` | `false` | `false` / `true` / `true` | `failed` | content-mismatch republish action | `INDEX failure outcomes...` mismatch-before-publish subcase |
| post-move readback mismatch | `true` | `false` | `false` / `true` / `true` | `failed` | content-mismatch republish action; not "already archived" | `post-move and post-INDEX failures...` |
| `complete`, matching INDEX | `true` | `true` | `false` / `true` / `true` | `complete` | `ok: true`, `already-archived` | earlier idempotency tests |
| `complete`, missing unrepairable INDEX | `true` | `false` | `false` / `true` / `false` | `complete` | "INDEX is missing and could not be repaired" | `retries report prior move...` |
| `complete`, existing mismatching unrepairable INDEX | `true` | `false` | `false` / `true` / `true` | `complete` | "exists and could not be verified", never "missing" | `retry and post-move exits...` mismatching-repair subcase |
| `complete`, repair create throws with partial temp | `true` | `false` | `false` / `true` / `true` | `complete` | exists/unverified + unknown temp ownership | same test, partial-temp subcase |
| `complete`, repair published then threw | `true` | `true` | `false` / `true` / `true` | `complete` | expected-content published action | same test, verified-repair subcase |
| destination replaced by a non-directory | `null` | `false` | `false` / `true` / `false` | `moving` or `null` | conflict; "not reported as moved" | same test, persisted and fresh same-path subcases |
| destination unreadable after a persisted move | `null` | `false` | `false` / `null` / `false` | `moved` | unknown/conflict action | same test, destination-inspection subcase |
| source unreadable after a persisted move | `null` | `false` | `null` / `true` / `false` | `moved` | unknown/conflict action | same test, source-inspection subcase |
| persisted `indexing` with a live source | `false` | `false` | `true` / `false` / `false` | `indexing` | "No archive effect completed" | same test, persisted-`indexing` subcase |
| both present on a persisted `moved` retry | `false` | `false` | `true` / `true` / `false` | `moved` | "No archive effect completed" | same test, both-present subcase |
| neither present on a persisted `moved` retry | `false` | `false` | `false` / `false` / `false` | `moved` | "No archive effect completed" | same test, neither-present subcase |

## Round-6 journal and INDEX branch map

Both public surfaces exercise the same shared ownership core and assert state, entries and
bytes. Journal assertions go through `createFileArchiveJournalStore.save` and, for
transaction-level facts, `commitArchiveMove`; INDEX assertions go through
`commitArchiveMove`.

| Outcome | Journal executable assertion | INDEX executable assertion |
|---|---|---|
| create unsupported, path observed absent | `journal creation failures...` unsupported-create case (`journal-unavailable`, `not-created`, `false`, `pathPresent: false`, no temp) | `INDEX temporary cleanup...` unsupported-create case (`WRITE_FAILED`, `not-created`, `false`, no `.INDEX.*`) |
| create unsupported, foreign path present | `journal creation failures...` unsupported-foreign case (`temporary-retention-unknown`, `unproven-owner`, `null`, `pathPresent: true`, foreign bytes) | `INDEX temporary cleanup...` unsupported-foreign case (`RECOVERY_REQUIRED`, same state, foreign bytes) |
| create unsupported, path unreadable | `journal creation failures...` unsupported-unreadable case (`temporary-retention-unknown`, `existence-unknown`, `null`, `pathPresent: null`, no entry) | `INDEX temporary cleanup...` unsupported-unreadable case (`RECOVERY_REQUIRED`, same state, no `.INDEX.*`) |
| create throws before effect | `journal creation failures...` proven-absent case (`journal-unavailable`, `absent`, `false`, `pathPresent: false`, no `.json.tmp`, cause identity) | `INDEX temporary cleanup...` proven-absent case (`WRITE_FAILED`, `absent`, `false`, no `.INDEX.*`) |
| create throws after partial effect | `journal creation failures...` partial case (`temporary-unowned`, `uncertain-effect`, `null`, `pathPresent: true`, exact partial bytes) | `INDEX temporary cleanup...` partial case (`RECOVERY_REQUIRED`, same state, exact bytes) |
| create throws after full effect | `journal temporary ownership...` transaction-level unproven-links cases | `INDEX temporary cleanup...` full-content case (`RECOVERY_REQUIRED`, full row bytes) |
| replacement between create throw and observation | `journal creation failures...` replacement subcase (`temporary-unowned`, `uncertain-effect`, `null`, `pathPresent: true`, replacement bytes preserved) | `INDEX temporary cleanup...` replacement subcase (`RECOVERY_REQUIRED`, replacement bytes preserved) |
| non-regular/reparse creation | `journal temporary ownership...` non-regular case | `INDEX temp ownership...` non-regular case |
| missing/blank identity creation | `journal temporary ownership...` missing-identity case | `INDEX temp ownership...` missing/blank identity subcases |
| missing/non-1 link count creation | `journal temporary ownership...` missing-link and hardlinked cases (`null`, `true`) | `INDEX temp ownership...` missing-link and hardlinked subcases |
| EEXIST absent | `journal creation failures...` EEXIST absent case (`absent`, `false`, `pathPresent: false`) | `INDEX temporary cleanup...` EEXIST absent case |
| EEXIST present foreign | `journal creation failures...` EEXIST foreign case (`unproven-owner`, `null`, `pathPresent: true`, bytes) | same INDEX EEXIST foreign case (`RECOVERY_REQUIRED`, `null`, `true`, action) |
| EEXIST unreadable | `journal creation failures...` EEXIST unreadable case (`existence-unknown`, `null`, `pathPresent: null`) | same INDEX EEXIST unreadable case (`RECOVERY_REQUIRED`, `null`, `null`) |
| cleanup unsupported removal | `journal cleanup reports unsupported removal...` (`unsupported-removal`, `true`, bytes) | `INDEX temporary cleanup...` unsupported-present case |
| cleanup remove throws with owned object present | `journal cleanup failures...` (`removal-failed`, `true`, bytes) | `INDEX failure outcomes...` ordinary remove failure |
| cleanup identity matches but link count unproven | `journal temporary ownership...` transaction-level cleanup case (`temporary-unremoved`, `true`, `pathPresent: true`, bytes) | `INDEX temp ownership...` cleanup link-count subcase (`true`) |
| cleanup absent before removal | `journal failure outcomes...` / `journal temporary ownership...` | `INDEX temporary cleanup...` already-absent case |
| cleanup removed (proven) | `journal cleanup failures...` (remove resolved, absence observed) | `INDEX failure outcomes...` rename published-then-threw cleanup |
| cleanup absent after throw (not proven) | `journal failure outcomes...` unlink-then-throw and rename-then-throw | `INDEX failure outcomes...` unlink-then-throw and published-then-threw |
| cleanup unreadable/unknown | `journal failure outcomes...` post-remove lstat and unsupported-unreadable | `INDEX failure outcomes...` post-remove lstat and unsupported-unreadable |
| cleanup foreign replacement before removal | `journal temporary ownership...` same-size replacement (`true` bytes preserved) | `INDEX temp ownership...` same-size replacement |
| cleanup replacement after the pre-remove check | `journal failure outcomes...` replacement-after-pre-remove-check (`unproven-owner`, `null`, `true`, exact bytes, cause) | `INDEX failure outcomes...` replacement-after-pre-remove-check (`RECOVERY_REQUIRED`, `unproven-owner`, `null`, `true`, exact bytes, cause) |
| publication verified | journal rename-success-then-throw keeps the published record | `INDEX failure outcomes...` published-then-threw (`verified`, `indexUpdated: true`) |
| publication mismatched/unverified | journal typed failure keeps kind/state | `post-move and post-INDEX failures...` readback mismatch (`mismatched`, `indexUpdated: false`); `INDEX failure outcomes...` mismatch-before-publish |
| terminal save cleanup unknown | `retry and post-move exits...` terminal file-store subcase (`temporary-unowned`, `null`, `pathPresent: true`, partial bytes) | n/a (INDEX has no terminal journal) |

## Round-6 traceability

| Review item | Change | Regression test(s) |
|---|---|---|
| 8A-1 creation ownership without evidence | `proveTemporaryOwnership` / `createOwnedTemporary`, `temporaryPathPresent` on both failure shapes, `true` only from identity-bound cleanup | `INDEX temporary ownership...` (missing/blank identity, missing and hard link, non-regular, cleanup link count), `journal temporary ownership...` (same plus transaction-level unknown/known retention); replacement-after-create-throw subcases in `INDEX temporary cleanup...` and `journal creation failures...` prove the replacement is untouched and unowned |
| 8A-2 original errors discarded | `ArchiveJournalStoreError.causes`, `WeakMap` cause registry, `providerError` sanitizer, rebuilt cause propagation through `blocked()` and journal failures | `INDEX failure outcomes...` publication+cleanup sentinel subcase (identity of both causes, serialized output free of messages/root path); `journal creation failures...` and `journal temporary ownership...` publication sentinel subcases |
| 8A-3 missing branch coverage | new create/EEXIST/mismatch/terminal cases and byte assertions | table above; focused suite count unchanged at 63 because the new branches are subcases of named transaction tests |
| 8C-1 journal `unproven-links` collapse | journal mapping order (`absent` → `unowned` → `null` → `false`), transaction-level `temporaryPathPresent` | `journal temporary ownership...` creation transaction (`temporary-retention-unknown`, `null`, `unproven-links`, `true`, bytes) and cleanup transaction (`temporary-unremoved`, `true`, bytes) |
| 8C-2 post-INDEX `INTEGRITY_MISMATCH` | `publicationState`/`indexPublication`, verified-only `indexUpdated`, explicit mismatch/unverified actions | `post-move and post-INDEX failures...` (exact content-mismatch action, `indexUpdated: false`, persisted row bytes, no temp); `INDEX failure outcomes...` published-then-threw (`verified`) |
| 8C-3 complete replay mismatching INDEX | `currentEffects` option suppresses complete-phase inference on failed repair; observed-index action branches | `retry and post-move exits...` three complete-repair subcases (mismatching, verified-published, partial temp), persisted stale bytes and `complete` journal |
| 8C-4 non-directory destination moved claim | destination-directory guard, tri-state `moved`, explicit conflict action | `retry and post-move exits...` persisted and fresh same-path non-directory subcases; `LINK_OR_REPARSE` still rejects symlinks/reparse points |
| 8C-5 retry/post-move gaps | full effects assertions, persisted-state checks, correct exit-map mapping | table above, including terminal file-store cleanup, `moved`/`indexing` save cleanup, both/neither-present persisted retries, destination-byte effects |
| 8C-11 INDEX mismatch before publish | mismatching publication state and existing-file action | `INDEX failure outcomes...` mismatch-before-publish subcase (stale bytes, `mismatched`, `indexExists: true`, no "missing") |
| 5B/5C-4 preserved | state machine, receipt gate, digest, validation and journal identity binding untouched | all prior 5B and `an existing journal record is bound...` tests remain green |

## Round-6 verification (run sequentially in this worktree)

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-archive-index.test.js` | `tests 63`, `pass 63`, `fail 0`, `skipped 0`, `duration_ms 2766.3333` | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `total files: 63`; `orca-console-2.0.0.tgz`; package size 566.5 kB | 0 |
| 5 | `git diff --check` | exit 0; only Git LF→CRLF working-copy warnings for the report and the two TypeScript files | 0 |
| 6 | `npm test` | `tests 562`, `pass 561`, `fail 0`, `skipped 1`, `duration_ms 14551.7404` | 0 |

Named skip (same environment limitation as prior rounds, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (58.9705ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

## Round-6 residuals and limits

- Native Windows H02/H04 ACL inspection, reparse-tag and handle-level proofs,
  handle-relative operations, directory-entry `fsync`, power-loss durability of the
  rename pair, native TOCTOU races between observation and mutation, and native
  volume/object identity on every platform remain deferred. `identity`, `nlink`,
  `realpath` and `volumeIdentity` are provider-supplied; the core trusts those
  observations. The new tests are deterministic fixtures, not native proofs.
- No atomic creation evidence is available from the current provider, so a generic
  create throw can never be promoted to ownership; adding such a provider hook later
  would be required before an uncertain create could be removed safely.
- `moved` is `null` whenever the destination is not observed as a directory or either
  path is unreadable. Directory identity beyond kind/containment/realpath is not
  recorded in the journal, so `true` does not prove a native object identity for the
  destination directory.
- No live `DATA_DIR`, route, UI, store schema or P1 change, no capability wiring, no
  push, no merge, and no commit was performed.

# Fix round 7 (Review 9A findings 1–3, Review 9C post-remove residual)

Round 7 starts from the round-6 uncommitted tree over `112b60d`. `CHUNK-13-REVIEW-9-A.md`
returned `NEEDS_CHANGES` for EEXIST retention without observed absence, unsupported creation
claiming unobserved absence, and post-remove replacement losing known presence.
`CHUNK-13-REVIEW-9-C.md` returned `PASS` with the same post-remove replacement as residual 1.
All three 9A findings and that residual are closed here. Reviewer verdict files are unchanged.
The core remains fixture-only, capability OFF and unwired.

## Round-7 changes

1. **Operation ownership and path presence are independent facts.** `createOwnedTemporary`
   and `removeOwnedTemporary` report `retained` (the exact object created/owned by this
   attempt) separately from `pathPresent` (an object observed at the path). The preserved
   states are:
   - observed absent: `retained: false`, `pathPresent: false`, `absent`/`not-created`;
   - present but foreign/unproven: `retained: null`, `pathPresent: true`,
     `unproven-owner`;
   - owned and observed present: `retained: true`, `pathPresent: true`,
     `unsupported-removal`/`removal-failed`;
   - unreadable: `retained: null`, `pathPresent: null`, `existence-unknown`.
   “Created nothing” is no longer expressed by claiming absence or false retention.
2. **EEXIST uses the observed lstat outcome.** The exclusive-create conflict observes the
   path: absence is reported only when absence was observed (`absent`/false/false), a foreign
   object is reported present and unowned (`unproven-owner`/null/true) and is never removed,
   and a failed observation is `existence-unknown`/null/null. The public error stays bounded
   and path-free. In the journal store the present case remains `temporary-unowned`; the
   unreadable case is now `temporary-retention-unknown`. In the INDEX store both unknown
   ownership cases report `RECOVERY_REQUIRED` with the observed-presence/unknown action;
   observed absence remains `WRITE_FAILED`.
3. **Unsupported exclusive creation is observed, not assumed.** A missing provider
   capability proves only that no create was attempted. The path is observed: an
   observed-absent path stays `not-created`/false/false, a preexisting foreign object is
   `unproven-owner`/null/true and is preserved, and an unreadable path is
   `existence-unknown`/null/null. The journal maps the present case to
   `temporary-retention-unknown` with observed presence, and the INDEX maps both unknown
   cases to `RECOVERY_REQUIRED`.
4. **Post-remove foreign presence is preserved.** If a foreign object replaces the owned
   temporary between the pre-remove ownership check and the post-remove observation,
   `removeOwnedTemporary` now reports `unproven-owner`, `pathPresent: true`,
   `retained: null`, `removed: false` and `failure: cleanup-failed` (or `unowned` when no
   remove error was injected). The replacement bytes are preserved, no delete is attempted,
   and the remove error cause stays attached. It is no longer collapsed into
   `existence-unknown`/`pathPresent: null`.
5. **Messages and mappings stay truthful.** `describeTempFailure` distinguishes unsupported
   creation with an observed object, an unobserved path and an observed-absent path.
   `journalFailureMessage` says an object was observed at the temporary path when
   `temporaryPathPresent === true` and ownership is unproven, instead of claiming that
   whether anything remains is unknown. Cleanup, `journalFailure`, `ArchiveBlocked` and
   retry mappings are otherwise unchanged and continue to distinguish removed, absent,
   retained, unsupported removal and unknown.

## Round-7 presence/ownership truth table

| Observed provider state | Creation result | Cleanup result | `retained` | `pathPresent` | Never claimed |
|---|---|---|---|---|---|
| path absent | `absent` / `not-created` | `absent` (or `removed` when remove resolved) | `false` | `false` | retained, owned |
| exact owned object present | `ok` (ownership proven) | `unsupported-removal` / `removal-failed` | `true` | `true` | absent, removed |
| foreign object present (EEXIST, unsupported create, post-remove replacement) | `unproven-owner` | `unproven-owner` | `null` | `true` | owned, retained, absent, removed |
| lstat fails / path unreadable | `existence-unknown` | `existence-unknown` | `null` | `null` | present, absent, retained, removed |
| generic create throw after a possible write | `uncertain-effect` | n/a | `null` | `true` | owned, absent |

## Round-7 9A finding mapping

| Review item | Source location (current tree) | Executable assertions (current tree) |
|---|---|---|
| 9A-1 EEXIST false retention | `createOwnedTemporary` EEXIST branch `src/oabc-archive-index.ts:1223-1240`; INDEX ownership mapping `:3154`; journal mapping `src/oabc-archive-index.ts:1776-1810` | Journal EEXIST cases in `journal creation failures...` (`src/oabc-archive-index.test.ts:3368-3497`: absent false/false, foreign null/true with exact bytes and directory entry, unreadable null/null with no entry); INDEX EEXIST cases in `INDEX temporary cleanup...` (`:2850-2955`: foreign `RECOVERY_REQUIRED`/null/true, unreadable `RECOVERY_REQUIRED`/null/null, observed-presence action); older foreign-preservation cases updated at `:1736-1766` (`journal temporaries...`) and `:1828-1884` (`INDEX temporaries...`) |
| 9A-2 unsupported creation claimed unobserved absence | `createOwnedTemporary` unsupported branch `src/oabc-archive-index.ts:1199-1215`; `describeTempFailure` `:1434-1456` | Journal unsupported cases in `journal creation failures...` (`src/oabc-archive-index.test.ts:3185-3304`: observed-absent not-created/false/false with no entry; preexisting foreign unproven-owner/null/true with exact bytes and one entry; unreadable existence-unknown/null/null with no entry); INDEX unsupported cases in `INDEX temporary cleanup...` (`:2748-2860`: same three states, `WRITE_FAILED` only for observed absence, `RECOVERY_REQUIRED` for foreign/unreadable, exact bytes and entries) |
| 9A-3 post-remove replacement lost known presence | `removeOwnedTemporary` post-remove foreign branch `src/oabc-archive-index.ts:1411-1423`; `describeCleanupOutcome` `:1461-1490`; `journalFailureMessage` `:1516-1541` | Journal `journal failure outcomes...` replacement-after-pre-remove-check (`src/oabc-archive-index.test.ts:3728-3770`: `temporary-retention-unknown`, `unproven-owner`, null/true, exact replacement bytes, directory entry, remove sentinel cause, path-free); INDEX `INDEX failure outcomes...` replacement-after-pre-remove-check (`:4079-4126`: `RECOVERY_REQUIRED`, `unproven-owner`, null/true, exact replacement bytes, directory entry, remove sentinel cause, observed-presence action, path-free) |
| 9C residual 1 post-remove foreign collapsed to unknown | same `removeOwnedTemporary` branch `src/oabc-archive-index.ts:1411-1423` | same two replacement tests above; both assert `pathPresent: true` and `retained: null`, not `existence-unknown`/`null` |

## Round-7 regression coverage

- EEXIST observed absence, foreign present object and unreadable path: journal
  `journal creation failures...` and INDEX `INDEX temporary cleanup...`.
- Unsupported exclusive creation with an observed-absent path, a preexisting foreign object
  and an unreadable lstat: journal `journal creation failures...` and INDEX
  `INDEX temporary cleanup...`.
- Foreign replacement after the pre-remove ownership check and before the post-remove
  observation, including injected remove error: journal `journal failure outcomes...` and
  INDEX `INDEX failure outcomes...`. Both assert exact foreign bytes, exact directory
  entries, `pathPresent: true`, `retained: null`, `unproven-owner`, the preserved error cause
  and path-free messages.
- Updated assertions that previously encoded false absence/retention: journal
  `journal temporaries...` (preexisting foreign `retained: false` → `null`), INDEX
  `INDEX temporaries...` (`WRITE_FAILED` → `RECOVERY_REQUIRED` for EEXIST present foreign and
  hardlink cases).
- Existing owned cleanup, already-absent, partial/generic create, unlink-then-throw,
  unsupported removal, publication-then-throw and terminal-journal cases remain green.

## Round-7 verification (run sequentially in this worktree)

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-archive-index.test.js` | `tests 63`, `pass 63`, `fail 0`, `skipped 0`, `duration_ms 3043.7232` | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `total files: 63`; `orca-console-2.0.0.tgz`; package size `566.9 kB`; unpacked `1.7 MB`; shasum `f273e6a747a6a3778ca013197e7097c3720c0894` | 0 |
| 5 | `git diff --check` | exit 0; only Git LF→CRLF working-copy warnings for the report and the two TypeScript files | 0 |
| 6 | `npm test` | `tests 562`, `pass 561`, `fail 0`, `skipped 1`, `duration_ms 14472.6389` | 0 |

Named skip (same environment limitation as prior rounds, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (60.2337ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

## Model choice

This escalated worker round ran on provider `opencode-go`, model
`deepseek-v4.1-flash-high` (DeepSeek V4.1 Flash 1017, high reasoning). The launcher selected a
reasoning model because the round required precise fixture-contract reasoning across the
journal and INDEX surfaces plus exact source/test traceability, not new capability or model
training. No other model was consulted.

## Round-7 residuals and limits

- Native Windows ACL/owner inspection, reparse-tag and handle-level proofs, handle-relative
  operations, directory-entry `fsync`, power-loss durability of the rename pair, native
  filesystem TOCTOU races between observation and mutation, native volume/object identity on
  every platform, atomic publication and live-data acceptance remain deferred to item 231.
  The new replacement and unreadable cases are deterministic fixtures; they do not prove
  native behavior.
- `identity`, `nlink`, `realpath` and `volumeIdentity` remain provider-supplied observations.
- No live `DATA_DIR`, route, UI, store schema or P1 change, no capability wiring, no push, no
  merge, and no commit was performed.

# Fix round 8 (Review 10A persisted-failure and nonpublication evidence)

Round 8 starts from the round-7 uncommitted tree over `112b60d`. `CHUNK-13-REVIEW-10-A.md`
returned `NEEDS_CHANGES` solely because the new INDEX failure fixtures did not read the
persisted failure journal, and because the direct journal-store cases proved temporary
entries rather than explicit nonpublication. `CHUNK-13-REVIEW-10-C.md` remains `PASS`.
No production source change was necessary: the core already saves the
`failed`/`index-write` record at `src/oabc-archive-index.ts:4128-4158` and the failures
observed by these assertions are fixture-injected. Reviewer verdict files are unchanged.
The core remains fixture-only, capability OFF and unwired.

Starting identity matched Review 10A: HEAD `112b60d323db29e85181b59d40a89234b254cd14`.
`src/oabc-archive-index.ts` is unchanged at SHA-256
`F627186755A6211AC29B636FFB86B81F8751C6A5F68E3BC8DDB66C876D3D8F33`; the test file moved
from `C4F87E8E92F1AF24E0B8ED274622046AE79A01A1DD55B4D2CC94AA50A64EC204` to
`2BD59DCCB1D35020B83EC2404EF3E07CB6E58B9059C1E9754C79D9B05C597E45`, and this report now
contains the round-8 evidence and verification sections below.

## Round-8 changes (tests and report only)

1. **Persisted INDEX failure journal.** `INDEX temporary cleanup...` and
   `INDEX failure outcomes...` now wrap the transaction journal with
   `createFileArchiveJournalStore` and a `MemoryJournal` adapter, so every targeted INDEX
   failure writes a real `.journal/<idempotencyKey>.json` record before the public result
   returns. The `assertFailedJournal` helper
   (`src/oabc-archive-index.test.ts:2589-2610`, repeated at `:4012-4033`) reads those bytes,
   asserts the text is exactly `JSON.stringify(parsed, null, 2) + "\n"`, asserts the
   directory contains exactly the one final journal file (no `.json.tmp`), and asserts the
   parsed record: `phase: "failed"`, `lastError: "index-write"`, the preview's
   `idempotencyKey`, `previewDigest`, `itemId`, `itemNumber`, `itemVersion`, `sourcePath`,
   `destinationPath`, `month`, `indexPath`, `row` and `inventory`, plus a real ISO
   `updatedAt`. The existing public-result assertions continue to prove
   `temporaryState`/`temporaryRetained`/`temporaryPathPresent`, `indexPublication` and the
   observed `.INDEX.*` entries for all six creation states.
2. **Direct journal-store nonpublication.** The direct `createFileArchiveJournalStore.save`
   cases in `journal creation failures...` assert the destination
   `<idempotencyKey>.json` is absent both before and after the call, then assert the exact
   `.journal` directory entries via `assertNoJournalPublished`
   (`src/oabc-archive-index.test.ts:3201-3210`). Absent and unreadable states must leave no
   entry; foreign-present states must leave exactly the preserved foreign `.json.tmp`
   entry. The same destination-absence and exact-entry evidence is asserted for the
   post-remove replacement cases in `journal failure outcomes...`, which also record the
   pre-call destination state (`journalPresentBefore`).
3. **Nonthrowing post-remove replacement.** New deterministic subcases make `remove`
   replace the owned temporary with a foreign object and return normally, in both the
   journal path (`journal failure outcomes...:3869-3910`) and the INDEX path
   (`INDEX failure outcomes...:4299-4348`). Both assert known presence
   (`temporaryPathPresent: true`), unproven ownership (`temporaryRetained: null`,
   `unproven-owner`), `removed`/deletion not claimed, exact foreign bytes and directory
   entries, and no overwrite. The journal path proves no failure journal was published;
   the INDEX path proves the `failed`/`index-write` journal was persisted and that the
   month INDEX remained unpublished. The existing throwing-replacement subcases
   (`:3823-3867`, `:4246-4297`) remain separate and unchanged in intent.
4. **No foreign evidence is deleted or overwritten.** The new assertions only read the
   destination journal and directory entries; the foreign temporary object is still
   preserved in all fixture cases.

## Review 10A requirement map

| Review 10A requirement | Exact assertions (current tree) |
|---|---|
| Indexed unsupported creation, observed absent: persisted `failed`/`index-write` journal | `INDEX temporary cleanup...` `src/oabc-archive-index.test.ts:2777-2806`: result `WRITE_FAILED`/`not-created`/false/false/`not-published`, no `.INDEX.*`, `assertFailedJournal` exact bytes and parsed preview-bound record |
| Indexed unsupported creation, foreign object present: persisted journal and preserved evidence | `:2808-2852`: result `RECOVERY_REQUIRED`/`unproven-owner`/null/true, exact foreign bytes and one `.INDEX.*` entry, `assertFailedJournal` |
| Indexed unsupported creation, unreadable path: persisted journal and unknown presence | `:2854-2889`: result `RECOVERY_REQUIRED`/`existence-unknown`/null/null, no `.INDEX.*`, `assertFailedJournal` |
| Indexed EEXIST, observed absent: persisted journal | `:2893-2925`: result `WRITE_FAILED`/`absent`/false/false with bounded `EEXIST` provider code, no `.INDEX.*`, `assertFailedJournal` |
| Indexed EEXIST, foreign object present: persisted journal and preserved evidence | `:2926-2967`: result `RECOVERY_REQUIRED`/`unproven-owner`/null/true, bounded `EEXIST`, exact foreign bytes and one `.INDEX.*` entry, `assertFailedJournal` |
| Indexed EEXIST, unreadable path: persisted journal and unknown presence | `:2968-3007`: result `RECOVERY_REQUIRED`/`existence-unknown`/null/null, bounded `EEXIST`, no `.INDEX.*`, `assertFailedJournal` |
| Indexed post-remove foreign replacement (throwing remove): persisted journal | `INDEX failure outcomes...:4246-4297`: `RECOVERY_REQUIRED`/`unproven-owner`/null/true, preserve sentinel cause, exact replacement bytes/entry, `assertFailedJournal` |
| Indexed post-remove foreign replacement (nonthrowing remove): persisted journal | `:4299-4348`: same state/presence and bytes, no remove cause required, `assertFailedJournal`; no `.INDEX.md` publication |
| Direct journal-store unsupported creation: nonpublication | `journal creation failures...` `:3250-3278` (absent, entries `[]`), `:3280-3333` (foreign, exact foreign temp entry and bytes), `:3335-3380` (unreadable, entries `[]`); destination `<key>.json` absent before and after each |
| Direct journal-store EEXIST: nonpublication | `:3446-3483` (absent, entries `[]`), `:3484-3529` (foreign, exact entry/bytes), `:3530-3581` (unreadable, entries `[]`); destination absent before and after, bounded provider code retained |
| Direct journal-store post-remove replacement: nonpublication | `journal failure outcomes...:3823-3867` (throwing) and `:3869-3910` (nonthrowing): `journalPresentBefore === false`, destination still absent, exact `.journal` entry is only the preserved replacement temp, bytes preserved |
| Nonthrowing replacement is distinct from the throwing case | Throwing coverage retained at `:3823-3867` and `:4246-4297`; new nonthrowing cases at `:3869-3910` and `:4299-4348` |
| No source defect demonstrated | No `src/oabc-archive-index.ts` change in round 8; the failure record is written by the existing `saveJournal('failed', 'index-write')` path and the assertions pass |

Focused and full counts are unchanged because the six creation states and replacement arms
are subcases of the existing named transaction tests: 63 focused tests and 562 full tests.

## Round-8 verification (six sequential commands, final tree)

| # | Exact command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | `clean-dist.mjs dist-test && tsc -p tsconfig.test.json`; no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-archive-index.test.js` | `tests 63`, `pass 63`, `fail 0`, `skipped 0`, `duration_ms 2886.8862` | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (63 entries: 27 dist, 26 public, 6 scripts, 4 root)`; `dist/oabc-archive-index.js` included; package size `566.9 kB`; unpacked `1.7 MB`; shasum `f273e6a747a6a3778ca013197e7097c3720c0894` | 0 |
| 5 | `git diff --check` | no whitespace errors; only Git LF→CRLF working-copy warnings for the report and the two TypeScript files | 0 |
| 6 | `npm test` | `tests 562`, `pass 561`, `fail 0`, `skipped 1`, `duration_ms 14162.1743` | 0 |

Named skip (same environment limitation as prior rounds, unrelated to Chunk 13):
`﹣ verification rejects a symlinked manifest.sha256 (55.5281ms) # link creation unavailable: EPERM`
in `dist-test/oabc-backup.test.js`.

`git diff --check` was rerun after this report edit and exited 0 with the same LF→CRLF
working-copy warnings only. No build, test or package input changed in that edit.

## Model choice

This escalated worker round ran on provider `opencode-go`, model
`deepseek-v4.1-flash-high` (DeepSeek V4.1 Flash 1017, high reasoning). The launcher selected
a reasoning model because the round required exact fixture-contract reasoning over durable
journal bytes, directory-entry evidence and ownership/presence state, not new capability or
model training. No other model was consulted.

## Round-8 residuals and limits

- Native Windows ACL/owner inspection, reparse-tag and handle-level proofs, handle-relative
  operations, directory-entry `fsync`, power-loss durability of the rename pair, native
  filesystem TOCTOU races between observation and mutation, native volume/object identity on
  every platform, atomic publication and live-data acceptance remain deferred to item 231.
  These are deterministic fixture assertions; they do not prove native behavior.
- `identity`, `nlink`, `realpath` and `volumeIdentity` remain provider-supplied observations.
- No live `DATA_DIR`, route, UI, store schema or P1 change, no capability wiring, no push, no
  merge, and no commit was performed. Review 10A and 10C artifacts are unchanged.

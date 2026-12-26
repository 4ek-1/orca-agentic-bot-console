# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 7)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold Apply transaction core`)
- Round-7 base tree: the uncommitted fix-round-6 tree on the same baseline.
- Scope: the two fixture stage providers, the confirmed-plan fingerprint, focused
  regressions, the path-free assertion helpers and this report, plus the mandated
  `npm test` count lines in the handbook and skill. No runtime, route, server,
  UI, store, IPC, Tauri, network, live-project, other-chunk or P1 change is
  included.
- No commit, push, merge or live-project write was made. The capability stays
  `off` and unwired.

## Review history

Round 7 addresses the remaining local contract findings in
`P2/tuesday/CHUNK-14-REVIEW-9-A.md` (reservation-only retry),
`P2/tuesday/CHUNK-14-REVIEW-9-C.md` (confirmed-plan absolute target binding) and
`P2/tuesday/CHUNK-14-REVIEW-9-B.md` (path-free assertion coverage and
containment). All reviewer artifacts and earlier report sections are preserved
unchanged below.

| Review | Verdict | Round-7 disposition |
|---|---|---|
| `CHUNK-14-REVIEW.md` (round 1) | NEEDS_CHANGES | Fixed in round 2 (Git verifier) — unchanged |
| `CHUNK-14-REVIEW-2.md` | NEEDS_CHANGES | Fixed in round 2 — unchanged |
| `CHUNK-14-REVIEW-3.md` | NEEDS_CHANGES (declared incomplete) | State-machine audit continued in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-A.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-B.md` | PASS (bounded to the Git verifier) | Preserved; verifier untouched |
| `CHUNK-14-REVIEW-4-C.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-5-A.md` | NEEDS_CHANGES | Addressed in rounds 4–5 — unchanged |
| `CHUNK-14-REVIEW-6-A.md` | NEEDS_CHANGES | Addressed in round 5 — unchanged |
| `CHUNK-14-REVIEW-7-A.md` | NEEDS_CHANGES | Addressed in round 6 — unchanged |
| `CHUNK-14-REVIEW-9-A.md` | NEEDS_CHANGES | **Addressed this round:** reservation-only bindings are inspected and fail closed in both providers |
| `CHUNK-14-REVIEW-9-B.md` | NEEDS_CHANGES | **Addressed this round:** missing returned-result assertions, Row 10 traceability, traversal containment, absolute-path negative control |
| `CHUNK-14-REVIEW-9-C.md` | NEEDS_CHANGES | **Addressed this round:** confirmed-plan fingerprint binds every absolute target path |

## Round-7 changes

### 1. Reservation-only stage state fails closed in both providers

`src/oabc-scaffold-apply.test.ts` (`FakeFilesystem.stageFile`, `:249-338`) and
`src/oabc-scaffold-apply-recovery.fixtures.ts` (`DurableFilesystem.stageFile`,
`:179-257`) now read the durable reservation binding **before** deciding that a
first-use stage is allowed:

1. When the staged object exists, every stored binding field (transaction id,
   relative path, absolute target path, hash, byte length), the staged identity,
   the staged hash, byte length and content must match the request. A missing or
   empty identity is unproven and fails closed. An exact retry still returns the
   same identity.
2. When the staged object is absent but the reservation binding exists, the
   provider returns a bounded, path-free `io-error`
   (`stage reservation has no staged object bound to it`). It does **not**
   allocate an identity, create a staged object, replace the binding, or report
   success.
3. Only when both the reservation binding and the staged object are absent does
   normal first-use staging create the object and binding.

The matching `releaseStageReservation` in both providers now distinguishes a
durable binding without its object (retained as `ambiguous`) from true absence
(`absent` only when neither map entry exists), and rejects missing/empty
identities as unproven (`:387-399` in the test provider, `:281-290` in the
recovery fixture). This keeps the core's rollback honouring the same evidence:
a reservation-only retry journals `rollback-conflict`, never `released-stage`
or a successful terminal rollback, and leaves the binding and any staged entry
exactly as stored.

`FakeFilesystem` also exposes a read-only `identityCounter` getter
(`src/oabc-scaffold-apply.test.ts:120`) so the regressions can prove that no
identity is generated on rejection. The serialized child state already exposes
`nextIdentity`.

### 2. Confirmed-plan fingerprint binds absolute targets

`src/oabc-scaffold-apply.ts` now includes `absolutePath` for every planned file
and directory in **both** canonical fingerprint bases:

- plan creation: `src/oabc-scaffold-apply.ts:1428-1441`;
- recomputation: `computeScaffoldPlanFingerprint`, `:1513-1557`.

Every apply comparison (`:2368`) and rollback comparison (`:2963`) still runs
the same canonical `stableStringify` fingerprint before any provider call. A
plan whose `files[i].absolutePath` or `directories[i].absolutePath` changes
while retaining the confirmed fingerprint and confirmation therefore returns
`PRECONDITION_FAILED` / `plan-tampered` with no stage, create, publish, journal
or lock effect. Relative-path, root, root-identity, volume and protected-root
validation are unchanged, and result messages stay path-free.

### 3. Path-free assertion fixes from Review 9B

- `assertResultSurfacePathFree` is now called on the Row 16 `interrupted`
  result (`:2408`) and on `again.result` in the fresh-process child test
  (`:2268`).
- Row 10's real `created-file` append-failure companion
  (`an adopted file whose created record cannot be persisted is removed by its
  intent identity`, `:3600`) now calls the helper at `:3617`. The round-6 table
  wrongly cited `:1786` (the Row 8 publication-failure test); the corrected
  traceability is below.
- New `assertRelativeProjectPath` (`:982`) is applied to every journal
  `record.path` (`assertJournalPathFree`, `:995`) and every conflict `path`
  (`:1008`). It rejects absolute paths (POSIX and Windows), drive-rooted
  forms, UNC forms (through `assertPathFree`), and any `..` segment wherever it
  appears, so a traversal such as `safe/../../escape.md` cannot hide behind a
  plausible prefix. Diagnostics use a fixed label and never echo the rejected
  value.
- Negative control 8 now uses `/leak/README.md`, which passes `assertPathFree`
  and specifically reaches the `path.isAbsolute` guard. New controls cover
  mid-path traversal in a journal `record.path` and in `conflict.path`.

## Regression coverage (round 7)

All positions are in `src/oabc-scaffold-apply.test.ts` unless stated.

| Requirement | Test | Exact assertions |
|---|---|---|
| Changed absolute file target after confirmation | `a changed absolute target path after confirmation fails before any provider effect` (`:1503`) | same plan applies `APPLIED`; tampered file plan has a different `computeScaffoldPlanFingerprint`; apply returns `PRECONDITION_FAILED` / `plan-tampered` / exact message, empty journal/conflicts, `rolledBack false`, counters unchanged, provider snapshot unchanged (`:1546`); directory target analogue rejects with no create (`:1570`); rollback with a tampered file target rejects before effects (`:1593`) |
| Serialized reservation-only state across processes | `a serialized reservation-only stage state stays fail-closed in a fresh process` (`:2274`) | crash child exits `77` with one binding and one staged object; a copy with only the staged entry deleted keeps `nextIdentity` and `released`; fresh apply exits `2`, returns `ROLLBACK_CONFLICT`, leaves reservation binding exactly equal, creates no staged object, no identity, no `released-stage`/`rolled-back`, journals `rollback-conflict` (`:2317`); repeated fresh apply is `plan-replayed` with the same preserved state (`:2330`) |
| Reservation-only state does not create or overwrite | `a reservation-only stage binding fails closed and retains all durable evidence` (`:2458`) | retry is `ROLLBACK_CONFLICT`, `rolledBack false`, exact conflict, staged absent, binding deep-equal, identity counter and create/publish/stage counters unchanged beyond the one provider call, target absent, `released` empty, no `released-stage`/`rolled-back`, `rollback-conflict` present (`:2486`); repeat is `plan-replayed` and provider state is unchanged (`:2498`) |
| Reservation-only mismatch per request-bound field | `reservation-only bindings that disagree with the retry request are rejected and preserved` (`:2501`) | transaction id, relative path, absolute target path, hash and byte length each yield `ROLLBACK_CONFLICT`, preserve the mutated binding, create no staged object, generate no identity, and change no create/publish/target state (`:2579`) |
| Missing/empty identity | `missing or empty stage identities are rejected without creating, replacing or discarding evidence` (`:2583`) | empty reserved identity with object, missing reserved identity with object, empty reserved identity without object, and empty staged identity each return `ROLLBACK_CONFLICT`, preserve the binding and staged evidence exactly, generate no identity, create no object/directory and publish nothing (`:2663`) |
| Existing exact retry and released-reservation/new-ID behaviour | existing `a retry after an interruption reuses the reservation idempotently and applies` (`:3474`); `a resumed apply after a released reservation uses a new reservation and cannot leak a stage` (`:3509`); Row 16 mutation loop (`:2336`) | unchanged and passing; the seven existing staged-object mutation cases still fail closed |
| Path-free failure surface | every new call above plus the existing helper controls | `assertResultSurfacePathFree` on each actual result; no root, parent, drive, UNC, temp, internal-key, template-content or target path is exposed |
| Omitted result assertions / Row 10 / traversal / `path.isAbsolute` | `the path-free assertion surface rejects every leak class it claims to cover` (`:3065`) | one positive control and eleven negative controls, including POSIX absolute `/leak/README.md` reaching `path.isAbsolute`, journal `safe/../../escape.md`, conflict `safe/../../escape.md`, and conflict `../escape.md` |

## Path-free assertion surface (reconciled counts)

Current helper lines: `assertPathFree` `:962`, `assertRelativeProjectPath`
`:982`, `assertJournalPathFree` `:995`, `assertResultSurfacePathFree` `:1008`,
`matrixRow` `:1023`. The crash-window matrix test spans `:2824-3063` and the
negative-control test spans `:3065-3153`.

- **14** `matrixRow` invocations, containing **24** `assertResultSurfacePathFree`
  calls (all returned results covered).
- **77** non-control `assertResultSurfacePathFree` call sites.
- **12** control calls = 1 positive + **11** negative controls.
- **89** total call sites (excluding the helper definition).

Row 16 now asserts both returned results: `interrupted` at `:2408` and
`retried` at `:2426`. Row 4/17's child test asserts `tamperedOutput.result`
(`:2227`), `rollbackResult` (`:2252`) and `again.result` (`:2268`). Row 10's
companion is the adopted-created-file test at `:3600`, asserted at `:3617`; the
round-6 citation `:1786` is the Row 8 publication-failure test and is corrected
here. Negative controls: root in message (`:3091`), parent in detail (`:3095`),
drive path in journal path (`:3099`), UNC in detail (`:3103`), temp name
(`:3107`), internal key (`:3111`), template content (`:3115`), POSIX absolute
conflict path reaching `path.isAbsolute` (`:3124`), journal mid-path traversal
(`:3132`), conflict mid-path traversal (`:3140`), leading conflict traversal
(`:3147`).

## Crash-window traceability (current line numbers)

The matrix test is `:2824`; every line below is an
`assertResultSurfacePathFree(actualResult, …)` call unless stated otherwise.

| # | `matrixRow` invocation | Current assertions | Named companion (current lines) |
|---|---|---|---|
| 1 | `:2825` | `:2838` | reservation-before-staging (`:3433`): `:3450`, `:3470` |
| 2 | `:2841` | `:2851`, `:2856` | reserved-before-stage recovery (`:2088`): `:2127`, `:2128`, `:2132` |
| 3 | `:2859` | `:2872` | provider creates then throws (`:3355`): `:3372` |
| 4 | `:2875` | `:2885`, `:2890` | child test (`:2181`): `:2227`, `:2252`, `:2268` |
| 5 | `:2893` | `:2902`, `:2906` | post-identity interruption (`:2667`): `:2689`, `:2690` |
| 6 | `:2909` | `:2920` | staged-intent journal failure (`:1901`): `:1914` |
| 7 | `:2923` | `:2935`, `:2942` | *(none named)* |
| 8 | `:2945` | `:2955` | publication-failure discard (`:1917`): `:1929`; throwing provider (`:3545`): `:3556`, `:3572` |
| 9 | `:2958` | `:2968`, `:2974` | post-publish death (`:2726`): `:2754`, `:2755` |
| 10 | `:2977` | `:2989` | **created-file append failure (`:3600`): `:3617`** (corrected from `:1786`) |
| 11 | `:2992` | `:3001`, `:3005` | post-created-file resume (`:2792`): `:2820`, `:2821` |
| 12 | `:3008` | `:3024` | post-publish readback (`:2758`): `:2788`; directory identity (`:3620`): `:3640` |
| 13 | `:3027` | `:3033`, `:3039`, `:3043` | rollback journal failure (`:1987`): `:2003`, `:2010` |
| 14 | `:3046` | `:3052`, `:3057`, `:3061` | explicit terminal failure (`:2014`): `:2030`, `:2035`, `:2038` |

Rows 15–17 remain dedicated scenarios, not `matrixRow` calls:

| # | Scenarios (current lines) | Current assertions |
|---|---|---|
| 15 | unsupported release (`:2693`), throwing release (`:3375`), release failure (`:3402`) | `:2715`, `:2716`, `:2723`; `:3392`, `:3393`, `:3399`; `:3421`, `:3422`, `:3430` |
| 16 | staged-object mutation loop (`:2336`), reservation-only exact (`:2458`), reservation-only mismatch (`:2501`), missing/empty identity (`:2583`) | `:2408`, `:2426`; `:2486`, `:2498`; `:2579`; `:2663` |
| 17 | same-id replacement (`:3155`), unprovable reservation (`:3286`), serialized reservation-only (`:2274`) | `:3198`, `:3199`; `:3308`, `:3309`, `:3325`; `:2317`, `:2330` |

## Main known-issues linkage

The coordinator-authored entry exists in the P2 mainline handbook working tree
at:

- Path: `item-190-p1-foundation/docs/handbook/known-issues.md`
- Section: **25. P2 local transaction cores: native provider acceptance
  (follow-up item 231)**
- Lines: 302–304 on branch `item-190-p1-foundation` (the P1 foundation / P2
  mainline integration worktree; the entry is currently an uncommitted working
  tree change there).

It states that the History/Reports archive and project scaffold apply cores are
fixture-only, injected-provider, capability OFF and unwired; that item 231 must
provide and accept native Windows ACL/owner, handle-relative identity and
reparse/hardlink protection, replacement-race/cross-process lock handling,
durable journal and directory-entry flush, and atomic publish/recovery before
either capability or live project data is used; and that local transaction
ownership, cleanup, result/effect truthfulness and regression evidence remain
P2 merge requirements **not** deferred by item 231. This round does not modify,
rewrite or relocate that entry. `origin/main` does not yet contain section 25,
so the P1 foundation worktree is recorded as the verified source of truth rather
than claiming a committed `main` blob.

## Model choice

Pasted from the canonical launcher's resolver `choiceReport` (development
department, worker role, `-FailedRounds 7`):

```text
Model choice
- Skipped antigravity/claude-sonnet-5-5 (effort high): stop gate reached.
- Chosen opencodeGo/opencode-go/deepseek-v4.1-flash-high (effort high).
- Escalated opencodeGo/opencode-go/deepseek-v4.1-flash from low to high (round 7 of 2 failures, max high).
```

The dispatch audit record for `ctx_a2dc5f0472b3` confirms
`escalation.applied = true`, `fromEffort = low`, `toEffort = high`,
`failedRounds = 7`, `maxEffort = high`.

## Verification (fix round 7 — final sequence)

Commands were run sequentially from the repository root on the final tree.
Focused staging/fingerprint runs are listed after the six required checks.

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test`, `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 71 tests, 71 pass, 0 fail, 0 skipped, 18322.1419 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files, 562.6 kB packed / 1.7 MB unpacked; `dist/oabc-scaffold-apply.js` 111.1 kB, `dist/oabc-scaffold-ignore-git.js` 15.2 kB | 0 |
| 5 | `git diff --check` | no whitespace errors; two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 570 tests, 569 pass, 0 fail, 1 skipped, 19966.0131 ms | 0 |

Environment skip (unchanged, named):

- Test: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

Focused staging and fingerprint runs:

| Command | Result | Exit |
|---|---|---|
| `node --test --test-name-pattern "reservation-only\|missing or empty stage identities\|stage retries fail closed" dist-test/oabc-scaffold-apply.test.js` | 5 tests, 5 pass, 0 fail, 0 skipped (both fixture providers and the serialized child case) | 0 |
| `node --test --test-name-pattern "changed absolute target path\|path-free assertion surface" dist-test/oabc-scaffold-apply.test.js` | 2 tests, 2 pass, 0 fail, 0 skipped | 0 |

No transient failure occurred. The six commands ran in this order on the final
code, test and documentation tree; only this report's prose (durations and
traceability wording) was adjusted afterwards. The focused suite grew from 66
to 71 tests and the full suite from 565 to 570 (five new tests: changed absolute
target, serialized reservation-only, reservation-only exact, reservation-only
mismatch, missing/empty identity).

## Changed files (fix round 7)

- `src/oabc-scaffold-apply.ts` — absolute file/directory targets included in
  both canonical plan fingerprint bases (creation and recomputation).
- `src/oabc-scaffold-apply.test.ts` — reservation-only and identity checks in
  `FakeFilesystem.stageFile` / `releaseStageReservation`, `identityCounter`,
  hardened `assertRelativeProjectPath` / journal and conflict validation,
  corrected negative control 8 plus two mid-path traversal controls, the omitted
  Row 16 / child / Row 10 assertions, five new tests, and the current-report
  line references.
- `src/oabc-scaffold-apply-recovery.fixtures.ts` — matching reservation-only,
  identity and release checks in `DurableFilesystem`.
- `docs/handbook/setup-run-test-build.md`, `.agents/skills/orca-console/SKILL.md`
  — full-suite count 565 → 570.
- `CHUNK-14-REPORT.md` — this round-7 section; round-6 and earlier content
  preserved verbatim below.

## Limits and deferred native guarantees (fix round 7)

- Capability remains **OFF** (`SCAFFOLD_APPLY_CAPABILITY = 'off'`) and unwired
  (`SCAFFOLD_APPLY_WIRED = false`); no route, server, UI, store, IPC, Tauri,
  network, live-project effect or Git commit/push uses the core.
- These fixture tests prove local contract behaviour only. They do **not** prove
  native Windows ACL/owner checks, handle-relative identity, reparse/hardlink
  and TOCTOU resistance, `fsync`/power-loss durability, atomic publish,
  cross-process concurrency/quiescence or H04 acceptance. Those remain deferred
  to item 231 as recorded in the linked main known-issues entry.
- The serialized child test proves a state-machine boundary over a JSON state
  file; it does not inherit or model native filesystem crash durability.
- No reviewer report was edited.

---

## Historical appendix — fix-round-6 report (preserved verbatim after this line)

# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 6)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold Apply transaction core`)
- Round-6 base tree: the uncommitted fix-round-5 tree on the same baseline.
- Scope: the focused test's path-free assertion surface and this report, plus the
  mandated test-count lines in the handbook/skill. `src/oabc-scaffold-apply.ts`,
  the recovery child fixture, `src/oabc-scaffold-ignore-git.ts`,
  `scripts/artifact-rules.mjs` and `package.json` are **not edited this round**,
  so no implementation behaviour changes and no new capability, route, UI,
  store, live-project, network, other-chunk or P1 change is included.
- No commit, push, merge or live-project write was made. The capability stays
  `off`; the core stays fixture-only and unwired.

## Review history

Round 6 addresses the finding in `P2/tuesday/CHUNK-14-REVIEW-7-A.md` (verdict
NEEDS_CHANGES: the report overstates path-free assertions across the new crash
matrix rows and its audit is incomplete). All reviewer artifacts and the
round-1..5 report content below are preserved unchanged.

| Review | Verdict | Round-6 disposition |
|---|---|---|
| `CHUNK-14-REVIEW.md` (round 1) | NEEDS_CHANGES | Fixed in round 2 (Git verifier) — unchanged |
| `CHUNK-14-REVIEW-2.md` | NEEDS_CHANGES | Fixed in round 2 — unchanged |
| `CHUNK-14-REVIEW-3.md` | NEEDS_CHANGES (declared incomplete) | State-machine audit continued in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-A.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-B.md` | PASS (bounded to the Git verifier) | Preserved; verifier untouched |
| `CHUNK-14-REVIEW-4-C.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-5-A.md` | NEEDS_CHANGES | Addressed in rounds 4–5 — unchanged |
| `CHUNK-14-REVIEW-6-A.md` | NEEDS_CHANGES | Addressed in round 5 — unchanged |
| `CHUNK-14-REVIEW-7-A.md` | NEEDS_CHANGES | **Addressed this round:** executable path-free assertions on every one of the 14 `matrixRow` rows and the 3 dedicated scenarios, exact traceability, bounded capability/wiring audit |

## Round-6 correction of the round-5 claim

The fix-round-5 section below says (in the paragraph after its matrix table)
that "Path-free assertions cover `result.message`, every journal `detail` and
every relative journal `path` in the new rows." That was **overstated**. At that
point only one of the fourteen `matrixRow` invocations (row 1, `reservation
append failure`) called a path-free helper, plus four dedicated tests (the child
process messages/journal, unsupported release, stage-retry and post-publish
readback). The reviewer is correct that separate tests checking some scenarios
are not coverage of every row.

The corrected, executable claim is:

> All 14 named `matrixRow` invocations and all 3 dedicated scenarios (report rows
> 15–17) now call `assertResultSurfacePathFree` on **every result object they
> return**, and the same helper is applied in every companion test that the
> matrix table names. A negative-control test proves the helper rejects each
> leak class it claims. That is 64 assertion call sites across the 17 scenarios
> and their companion tests.

The matrix has **14 `matrixRow` calls** (rows 1–14, all inside the single test
`the crash-window matrix maps every durable window to truthful recovery code and
effects`, `src/oabc-scaffold-apply.test.ts:2392-2631`) and **3 further scenarios
expressed as dedicated tests** (rows 15–17). The 17 are crash scenarios, not 17
`matrixRow` calls; the tables below keep that distinction explicit.

## Assertion surface (executable, actual objects)

All positions are in `src/oabc-scaffold-apply.test.ts`.

| Helper | Line | What it checks |
|---|---|---|
| `assertPathFree(text, label)` | 942 | Rejects, in caller-visible text: the absolute fixture root, the project parent, **any** absolute drive path (`C:\`, `C:/`), a UNC path, a provider temp name (`.tmp`/`.partial`/`.staging`), an internal transaction/reservation key (`scaffold-tx-…`, `stage-res-…`) and any scaffold template file body |
| `assertJournalPathFree(journal, label)` | 956 | Applies `assertPathFree` to every record's `detail` and relative `path` |
| `assertResultSurfacePathFree(result, label)` | 969 | Takes the **actual returned** `ScaffoldApplyResult`/`ScaffoldRollbackResult`: its `message`, every journal `detail`/`path`, and every conflict `path`; conflict paths must also be project-relative and must not start with `..` |
| `matrixRow(name, run)` | 986 | Names the failing crash window; it is not an assertion by itself |

Provider-side serialized detail is asserted in the fresh-process test:
`src/oabc-scaffold-apply.test.ts:2122-2128` requires each serialized staged
record written by the child to contain neither the project root nor its parent
(the staged record legitimately holds the artifact content and hashes).
`src/oabc-scaffold-apply.ts` is unchanged this round, so no message, journal
field or provider value was altered to make an assertion pass.

Negative control: `the path-free assertion surface rejects every leak class it
claims to cover` (`:2633-2703`) builds real `ScaffoldJournalRecord` objects and
passes them through the same helper. One positive control passes; nine negative
controls assert a throw for root-in-message, parent-in-detail, drive-path in
journal `path`, UNC in detail, temp name in detail, internal key in detail,
template content in detail, absolute conflict path and `..`-escaping conflict
path. The coverage below therefore cannot be satisfied by static messages or by
a no-op helper.

## Crash-window coverage map (round 6)

Matrix test: `src/oabc-scaffold-apply.test.ts:2392`. Every line below is an
`assertResultSurfacePathFree(actualResult, …)` call unless stated otherwise.

| # | Crash/failure window | `matrixRow` invocation | Path-free assertion locations |
|---|---|---|---|
| 1 | Reservation append fails before any stage | :2393 | :2406 (apply result). Companion `the reservation is journaled before staging and a provider that ignores it is cleaned up` (:2983): :3000, :3020 |
| 2 | Reservation durable, `stageFile` never called | :2409 | :2419 (apply), :2424 (rollback). Companion `an interruption after the durable reservation…` (:1957): :1996, :1997, :2001 |
| 3 | Stage creation throws after a partial durable create | :2427 | :2440. Companion `a stage provider that creates the object and then throws…` (:2905): :2922 |
| 4 | Process death inside the provider before the identity return | :2443 | :2453 (apply), :2458 (rollback). Child test (:2050): :2096 (tampered child result), :2121 (recovered child result), :2122-:2128 (serialized staged provider record) |
| 5 | Identity returned, death before `intent-file` | :2461 | :2470, :2474. Companion `an interruption after the stage identity is returned…` (:2235): :2257, :2258 |
| 6 | `intent-file` append fails | :2477 | :2488. Companion `a journal failure while recording a staged file…` (:1770): :1783 |
| 7 | Death after the intent row, before publication | :2491 | :2503, :2510 |
| 8 | Publication fails or throws | :2513 | :2523. Companions `a publication failure discards the staged object…` (:1786): :1798; `a throwing provider operation…` (:3095): :3106, :3122 |
| 9 | Publish completed, `created-file` result row never persisted | :2526 | :2536, :2542. Companion `a death after publication but before the created-file result…` (:2294): :2322, :2323 |
| 10 | `created-file` append fails after publication | :2545 | :2557. Companion (`created-row` variant) :1786 → :1798 |
| 11 | Death after `created-file`, before final readback/commit | :2560 | :2569, :2573. Companion `a death after the created-file result resumes to APPLIED…` (:2360): :2388, :2389 |
| 12 | Post-publish readback identity/bytes change | :2576 | :2592. Companion `a post-publish readback change…` (:2326): :2356; directory analogue `a same-kind directory identity replacement…` (:3169): :3189 |
| 13 | Release journal append fails after a successful discard | :2595 | :2601, :2607, :2611. Companion `a rollback journal failure is recovery-required…` (:1856): :1872, :1879 |
| 14 | Rollback terminal append fails | :2614 | :2620, :2625, :2629. Companion `an explicit rollback whose terminal journal record fails…` (:1883): :1899, :1904, :1907 |

Rows 15–17 are dedicated scenarios, not `matrixRow` calls:

| # | Crash/failure window | Dedicated test(s) | Path-free assertion locations |
|---|---|---|---|
| 15 | Release unsupported / provider failure / throwing | `an unsupported release retains the staged object…` (:2261); `a throwing release is a conflict…` (:2925); `a release failure is a conflict until the provider can prove…` (:2952) | :2283, :2284, :2291; :2942, :2943, :2949; :2971, :2972, :2980 |
| 16 | Same reservation ID rebound/replaced on retry | `stage retries fail closed when the durable reservation or staged object no longer matches` (:2142) | :2231 inside the per-case loop (transaction, relative path, absolute path, hash, bytes, replaced identity, replaced content) |
| 17 | Foreign/same-ID replacement during recovery | `a same-id foreign or replaced staged object is retained…` (:2705); `an unprovable reservation leaves the staged object retained…` (:2836); child tampered-state case (:2096) | :2748, :2749; :2858, :2859, :2875; :2096 |

Every one of the 17 scenarios therefore exercises path-free behaviour on actual
returned result objects (and, for row 4, on the child's serialized result and
provider record). The remaining limits are stated below and are unchanged.

## Capability and wiring audit (bounded)

This is a bounded source audit of the current working tree, not a native or
release audit.

- The flag default is OFF: `SCAFFOLD_APPLY_CAPABILITY = 'off' as const` and
  `SCAFFOLD_APPLY_WIRED = false as const` (`src/oabc-scaffold-apply.ts:65-66`),
  and `validatePlanShape` rejects any plan carrying another capability
  (`src/oabc-scaffold-apply.ts:1590`).
- Searched terms across the repository (`rg`, excluding `node_modules`/`dist*`):
  `oabc-scaffold-apply`, `SCAFFOLD_APPLY_CAPABILITY`, `SCAFFOLD_APPLY_WIRED`,
  `applyScaffold`, `createScaffoldPlan`, `rollbackScaffold`, over `src/`,
  `public/`, `src-tauri/`, `scripts/`, `package.json`, `docs/` and `.agents/`.
- Call sites found:
  - `src/oabc-scaffold-apply.test.ts:9-61` — the focused test (fixture only).
  - `src/oabc-scaffold-apply-recovery.fixtures.ts:17-50` — the fixture-only
    child process (it imports `applyScaffold`, `rollbackScaffold` and types);
    `tsconfig.json:13` excludes `src/**/*.fixtures.ts` from the production
    build, so it compiles into `dist-test` only and never ships.
  - `src/oabc-scaffold-ignore-git.ts:27-33` — the Git verifier imports two
    constants and three types from the core; the verifier itself is imported
    only by the focused test (`src/oabc-scaffold-apply.test.ts:8`), and the core
    receives it by injection.
  - `package.json:24, 33` — `test:all` / `test:oabc-scaffold-apply` register the
    compiled test file only.
  - `scripts/artifact-rules.mjs:30-31` — package allowlist entries for the two
    compiled modules; listing a compiled file does not wire or enable it.
  - `docs/handbook/setup-run-test-build.md:83` — lists the test file in the
    `npm test` file set.
- No caller exists in `public/` (UI), `src/routes.ts`/`src/server-v2.ts`
  (routes/server), `src/oabc-store.ts` (store), `src-tauri/` (IPC/Tauri) or any
  P1 module. Nothing calls `applyScaffold`, `createScaffoldPlan` or
  `rollbackScaffold` outside the focused test.
- Not claimed: this is not a complete native Windows ACL, handle-identity,
  `fsync` durability, atomic-publish, concurrency or H04 acceptance audit, and
  it does not re-audit the bounded Git verifier PASS of review 4B.

## Verification (fix round 6 — final sequence)

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test`, `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 66 tests, 66 pass, 0 fail, 0 skipped, 15248.3303 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files, 562.3 kB packed / 1.7 MB unpacked; `dist/oabc-scaffold-apply.js` 110.3 kB, `dist/oabc-scaffold-ignore-git.js` 15.2 kB | 0 |
| 5 | `git diff --check 8a1f7ce` | no whitespace errors; two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 565 tests, 564 pass, 0 fail, 1 skipped, 17632.1215 ms | 0 |

The six commands ran in this order on the final code, test and documentation
tree. The focused suite therefore runs 66 tests (the 65 of round 5 plus the
negative-control test); the full suite runs 565 (564 pass + 1 skip). The single
skip is unchanged:

- Name: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

Development runs of `build:test` and the focused suite occurred while iterating.
The recorded sequence was rerun on the finished tree after a comment-only edit,
so every value above comes from that final sequential pass. No transient failure
occurred.

## Changed files (fix round 6)

- `src/oabc-scaffold-apply.test.ts` — `assertPathFree` widened to every leak
  class, new `assertResultSurfacePathFree` over actual result objects,
  `assertResultSurfacePathFree` calls in all 14 `matrixRow` rows, in the 3
  dedicated scenarios (rows 15–17) and in every companion test named by the
  matrix, serialized staged-record path checks in the child test, and the
  negative-control test (66 focused tests).
- `docs/handbook/setup-run-test-build.md`, `.agents/skills/orca-console/SKILL.md`
  — test count 564 → 565.
- `CHUNK-14-REPORT.md` — this round-6 section; round-5 and earlier content
  preserved below.

## Limits and deferred native guarantees (fix round 6)

- Capability remains **OFF** and unwired (audit above). No runtime, route, UI,
  store, IPC, Tauri, network, live-project path or Git commit/push uses the
  core.
- The assertions bound the caller-visible surface (message, journal detail and
  relative path, conflict path, serialized staged record). They do not prove
  that a future production provider cannot place a path into an error string it
  composes: the core passes `errorText(error)` through, so a provider that
  embeds a path in a thrown error or failure message would surface it. That
  provider obligation remains unenforced and untested natively.
- Fixture and child-process evidence still does not prove Windows filesystem
  durability, ACL/owner identity, `fsync`, atomic same-volume publish,
  reparse/TOCTOU race resistance, staging-area reaping, real concurrency or H04
  acceptance.
- No reviewer report was edited.

---

## Historical appendix — fix-round-5 report (preserved verbatim after this line)

# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 5)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold Apply transaction core`)
- Round-5 base tree: the uncommitted fix-round-4 tree on the same baseline.
- Scope: the scaffold core, its focused test, a new fixture-only child-process
  recovery helper, the handbook/skill test count and this report. No runtime,
  route, UI, store, live project, network, other chunk or P1 change is included.
- No commit, push, merge or live-project write was made. The capability stays
  `off`; the core stays fixture-only and unwired.

## Review history

Round 5 addresses the single finding in `P2/tuesday/CHUNK-14-REVIEW-6-A.md`
following `CHUNK-14-FIX-5-SPEC.md`: the previous `afterStageCreated` hook fired
after `stageFile` had already returned the staged identity, and the recovery
test reused the same fixture Maps in the same process. All reviewer artifacts
and the round-1..4 report content below are preserved unchanged.

| Review | Verdict | Round-5 disposition |
|---|---|---|
| `CHUNK-14-REVIEW.md` (round 1) | NEEDS_CHANGES | Fixed in round 2 (Git verifier) — unchanged |
| `CHUNK-14-REVIEW-2.md` | NEEDS_CHANGES | Fixed in round 2 — unchanged |
| `CHUNK-14-REVIEW-3.md` | NEEDS_CHANGES (declared incomplete) | State-machine audit continued in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-A.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-B.md` | PASS (bounded to the Git verifier) | Preserved; verifier untouched |
| `CHUNK-14-REVIEW-4-C.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-5-A.md` | NEEDS_CHANGES | Addressed in round 4, completed here with the required proof |
| `CHUNK-14-REVIEW-6-A.md` | NEEDS_CHANGES | Addressed this round: provider-side pre-return seam and genuine child-process recovery |

The round-4 report claim that `afterStageCreated` fired "before the identity is
retained" was inaccurate: the hook ran after `stageFile` returned and received
`identity` and `stagedId`. That hook is removed. The pre-return seam now runs
**inside** the provider, before the result object exists to the transaction.

## Round-5 changes

### 1. The interruption seam is inside the stage provider, before the return

`ScaffoldStageInput` now carries a test-only callback:

```ts
interface ScaffoldStageInput {
  // ...
  readonly afterDurableCreate?: () => void;
}
```

The core supplies it only from `ScaffoldInterruptionHooks.beforeStageReturn`.
The provider contract is explicit: call it exactly once, after the staged
object and its reservation binding are durably created and **before** returning
`stagedId`/`identity`; never catch an error from it. The point delivered to the
hook has no `identity` or `stagedId`, because the transaction has not received
them.

- A throw from the hook propagates through `stageFile` as an internal
  `ScaffoldInterruptionSignal`. The `stageFile` catch block rethrows that signal
  instead of converting it into `failAndRollback`, so the interrupted invocation
  performs no rollback, cleanup or staged-handle retention. The outer catch
  returns `RECOVERY_REQUIRED` with the durable journal.
- A child process exits (`process.exit(77)`) from the same callback in the
  fresh-process test, after the provider persisted the staged object and
  reservation. This is a real process death, not an exception path.
- The old post-return hook is replaced by `afterStageIdentity` (identity
  returned and echo/hash/byte checked, before `intent-file`) so both sides of the
  return boundary remain independently testable.
- `afterIntentFile`, `afterPublished` and `afterCreatedFile` cover the intent,
  publication and result-row windows without changing production behaviour.

### 2. Genuinely fresh-process recovery proof

New helper `src/oabc-scaffold-apply-recovery.fixtures.ts` matches the
production `*.fixtures.ts` exclusion, so it compiles into `dist-test` only and
never ships. The focused test `a fresh child process recovers a pre-return stage
death from the durable reservation`:

1. Serializes the plan, confirmation, project objects, provider reservations,
   staged objects and journal to a JSON durable state file.
2. Spawns `node dist-test/oabc-scaffold-apply-recovery.fixtures.js apply <state>`.
   The child constructs a brand-new provider, journal, resolver, owner authority
   and lock from that file. Its provider persists the staged object and
   reservation, then calls the pre-return seam and exits `77`.
3. The parent asserts the exit code, the reservation row, the absence of
   `intent-file`, `created-file`, `rollback-start` and releases, and that the
   staged content/bytes survive.
4. A second independent child (`rollback`) constructs another provider and
   transaction from the serialized state and returns `ROLLED_BACK`, with the
   exact reservation released, staged store empty, `released-stage` identity
   equal to the created identity, directories removed, and a final
   `rolled-back` row.
5. A third child returns `ALREADY_ROLLED_BACK`, proving repeated recovery is
   idempotent.
6. A tampered copy of the same state (reservation `transactionId` changed) is
   recovered by a child as `ROLLBACK_CONFLICT`; the staged object and its
   evidence survive, `released` stays empty and no `rolled-back` row appears.

No Map, object, closure or pending-stage handle crosses a process boundary:
only the JSON file does. The child's provider and journal are constructed from
that file after the first process is gone.

### 3. Provider binding and idempotency rules

`ScaffoldStageReservation` now carries both `relativePath` and absolute
`targetPath`; `ScaffoldReleaseStageInput` carries `transactionId`,
`relativePath`, `targetPath`, `sha256`, optional `bytes` and the journaled
`identity`. `ScaffoldReleaseStageFailureReason` adds `unsupported`.

Recovery deletes only after the provider proves all of the following against its
own durable metadata and the current staged object:

- operation/transaction id equals the journaled transaction;
- project-relative and absolute target path equal the plan/journal path;
- expected content hash and byte length equal the reservation and staged object;
- the staged object's identity equals the reserved identity (and the journaled
  identity when present), and its content hashes to the reserved hash.

`stageFile` retries now compare stored reservation metadata (transaction,
relative path, absolute path, hash, bytes) and the current staged object
(identity, hash, bytes, content) with every request. Any mismatch returns a
bounded failure without mutating or deleting the durable evidence. The core
also rejects a provider result whose echoed reservation, hash, bytes or
identity do not match the request.

### 4. Published target completed before its result row

A process can die after `publishFile` completed (the staged object is consumed
and the target exists) but before the `created-file` row is persisted. Rollback
now reconciles every latest `intent-file` row without a `created-file` or
unrecorded effect: it observes the target and removes it only when the target
identity equals the intent's staged identity and its hash equals the expected
hash, with link/reparse/hard-link safety checks. A mismatch retains the target
and reports `identity-mismatch`/`bytes-mismatch`; an absent target is recorded
as an owned no-op. Therefore a rollback can no longer claim completion while a
published target from this transaction survives.

## Crash-window matrix (round 5)

Every row is an executable assertion in `src/oabc-scaffold-apply.test.ts`
(either a dedicated test or a named row of `the crash-window matrix maps every
durable window to truthful recovery code and effects`), except the child rows
which are spawned processes. "Store" means the fixture's provider
`objects`/`staged`/`reservations` maps; in the child test it means the same
entries serialized on disk.

| # | Crash/failure window | Executable row | Truthful result and durable effects |
|---|---|---|---|
| 1 | Reservation append fails before any stage | matrix row `reservation append failure`; `the reservation is journaled before staging and a provider that ignores it is cleaned up` | `FAILED_ROLLED_BACK`, `reason: journal-failed`, `stageCount 0`, no `stage-reservation`, no stage, tree restored |
| 2 | Reservation durable, `stageFile` never called | matrix row `reservation durable, stage never created`; `an interruption after the durable reservation but before staging is recovered as an absent reservation` | `RECOVERY_REQUIRED`; no step; fresh rollback `ROLLED_BACK`, `released-stage` detail `stage reservation has no object`, no conflict |
| 3 | Stage creation throws after partial durable creation | matrix row `stage creation throws after a partial durable create`; `a stage provider that creates the object and then throws is recovered by the reservation` | in-process `FAILED_ROLLED_BACK` only after reservation release; `staged.size 0`, no `intent-file`, tree restored |
| 4 | Process death inside provider after create, before identity return | **child-process test**; matrix row `process death inside the provider before the identity is returned` | child exits `77`, reservation exists, no intent/created/rollback rows, staged artifact survives; fresh child rollback `ROLLED_BACK` and discards it |
| 5 | Identity returned, death before `intent-file` | matrix row `process death after the identity was returned, before the intent row`; `an interruption after the stage identity is returned but before the intent row is recovered` | `RECOVERY_REQUIRED`, staged artifact survives, no `intent-file`/`rollback-start`; rollback `ROLLED_BACK`, reservation released |
| 6 | `intent-file` append fails | matrix row `intent persistence failure`; `a journal failure while recording a staged file discards the staged object` | `FAILED_ROLLED_BACK`, no `intent-file`, reservation released, `staged.size 0`, tree restored |
| 7 | Process death after the intent row, before publication | matrix row `process death after the intent row, before publication` | `RECOVERY_REQUIRED`, `intent-file` present, no `created-file`/`rollback-start`, staged artifact survives; rollback discards the reservation, target stays absent, tree restored |
| 8 | Publication fails or throws | matrix row `publication failure`; `a publication failure discards the staged object before claiming rollback`; `a throwing provider operation surfaces an uncertain effect instead of a rollback claim` | failure: `FAILED_ROLLED_BACK` after release, no target; throw: `ROLLBACK_CONFLICT` (`io-error`), staged discarded, target uncertainty reported |
| 9 | Publish completed, `created-file` result row never persisted | matrix row `publish completed, result row never persisted`; `a death after publication but before the created-file result removes the proven target` | `RECOVERY_REQUIRED`, `intent-file` present, `created-file` absent, target present; rollback proves intent identity/hash, removes the target, `removedFiles 1`, final `rolled-back` |
| 10 | `created-file` append fails after publication | matrix row `result persistence failure after publication`; `a publication failure discards the staged object before claiming rollback` (created-row variant) | `FAILED_ROLLED_BACK`; published target tracked as owned unrecorded effect and removed; no `created-file` row; tree restored |
| 11 | Death after `created-file`, before final readback/commit | matrix row `process death after the result row, before commit`; `a death after the created-file result resumes to APPLIED without a second stage` | `RECOVERY_REQUIRED`; retry `APPLIED`/`resumed`, no second stage for the adopted file, one reservation per path, `commit` last |
| 12 | Post-publish readback identity/bytes change | matrix row `post-publish readback identity change`; `a post-publish readback change keeps the target and never claims a complete rollback` (identity and bytes); `a same-kind directory identity replacement blocks commit and is reported as a conflict` (directory analogue) | `ROLLBACK_CONFLICT`, target retained with foreign identity or changed bytes and the matching `identity-mismatch`/`bytes-mismatch` reason, `not-empty` ancestors reported, no `commit`/`rolled-back` |
| 13 | Release journal append fails after a successful discard | matrix row `release journal append failure`; `a release journal failure is recovery-required and a retry completes the rollback` | `RECOVERY_REQUIRED` (staged already gone), no terminal row; retry `ROLLED_BACK` with idempotent `released-stage` |
| 14 | Rollback terminal append fails | matrix row `rollback terminal journal failure`; `an explicit rollback whose terminal journal record fails is recovery-required until retried` | `RECOVERY_REQUIRED`, no `rolled-back`; retry `ROLLED_BACK` |
| 15 | Release unsupported / provider failure / unreadable | `an unsupported release retains the staged object and reports a bounded conflict`; `a release failure is a conflict until the provider can prove and discard the object`; `a throwing release is a conflict and the retained object is reported` | `ROLLBACK_CONFLICT` (`identity-mismatch`/`io-error`), staged object retained, `released` empty, no terminal row; retry after proof `ROLLED_BACK` |
| 16 | Same reservation ID rebound/replaced on retry | `stage retries fail closed when the durable reservation or staged object no longer matches` (transaction, both paths, hash, bytes, replaced identity, replaced content) | `ROLLBACK_CONFLICT`, staged evidence preserved, no release/terminal row, path-free bounded messages |
| 17 | Foreign/same-ID replacement during recovery | `a same-id foreign or replaced staged object is retained and reported, never released`; `an unprovable reservation leaves the staged object retained as a recovery conflict`; child tampered-state case | `ROLLBACK_CONFLICT`, exact foreign identity/content retained, no `rolled-back`; proof restored then `ROLLED_BACK` |

Rows 1–17 assert result codes and journal rows; every row also asserts actual
store entries (objects/staged/reservations) or the serialized child state.
Path-free assertions cover `result.message`, every journal `detail` and every
relative journal `path` in the new rows.

## Verification (fix round 5 — final sequence)

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test`, `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 65 tests, 65 pass, 0 fail, 0 skipped, 16837.2719 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files, 562.3 kB packed / 1.7 MB unpacked; `dist/oabc-scaffold-apply.js` 110.3 kB, `dist/oabc-scaffold-ignore-git.js` 15.2 kB | 0 |
| 5 | `git diff --check 8a1f7ce` | no whitespace errors; two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 564 tests, 563 pass, 0 fail, 1 skipped, 17766.2505 ms | 0 |

The six commands ran in this order on the final code, test, helper and
documentation tree. Earlier development runs had the same counts and exit
codes; only this report's prose was adjusted after the final sequence. No
transient failure occurred.

The single skip is unchanged:

- Name: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

## Changed files (fix round 5)

- `src/oabc-scaffold-apply.ts` — provider-side `afterDurableCreate` seam and
  interruption-signal rethrow, `beforeStageReturn`/`afterStageIdentity`/
  `afterIntentFile`/`afterPublished`/`afterCreatedFile` hooks, reservation `relativePath`,
  release transaction/target binding, stricter staged-result checks, `unsupported`
  release reason, and intent-proven published-target reconciliation in rollback.
- `src/oabc-scaffold-apply.test.ts` — provider pre-return and post-return seams,
  fresh child-process recovery, binding/idempotency matrix, unsupported release,
  publish-before-result recovery, post-publish readback, result-resume and the
  17-row crash-window matrix (65 focused tests).
- `src/oabc-scaffold-apply-recovery.fixtures.ts` — new fixture-only child
  process (compiled to `dist-test` only; excluded from production).
- `docs/handbook/setup-run-test-build.md`, `.agents/skills/orca-console/SKILL.md`
  — test count 556 → 564.
- `CHUNK-14-REPORT.md` — this round-5 section; round-4 and earlier content
  preserved below.

## Limits and deferred native guarantees (fix round 5)

- Capability remains **OFF** (`SCAFFOLD_APPLY_CAPABILITY = 'off'`) and unwired
  (`SCAFFOLD_APPLY_WIRED = false`); no route, server, UI, store, IPC, Tauri,
  network, live-project path or Git commit/push uses the core.
- The child proof is a real OS process boundary over a JSON durable-state file.
  It proves the state machine's cross-process recovery, not Windows filesystem
  durability. Native identity, ACL/owner semantics, `fsync`, atomic same-volume
  publish, reparse/TOCTOU race resistance, staging-area reaping, real
  concurrency and H04 acceptance remain deferred and unproven.
- The provider contract still carries obligations the fixture can only model:
  durable reservation metadata, atomic/durable journal appends, no `absent`
  answer while a reserved object survives, and no reuse of a reservation id
  across transactions. Any provider that violates them can defeat recovery; the
  core reports what the provider proves and never silently deletes unproven
  evidence.
- No reviewer report was edited.

---

## Historical appendix — fix-round-4 report (preserved verbatim after this line)

# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 4)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold apply transaction core`)
- Round-4 base tree: the uncommitted fix-round-3 tree on the same baseline.
- Scope: the scaffold core, its focused test, the handbook/skill test count and
  this report. `src/oabc-scaffold-ignore-git.ts`, `scripts/artifact-rules.mjs`
  and the `package.json` registrations are unchanged in this round, so review
  4B's bounded PASS (Git verifier) is preserved. No runtime, route, UI, store,
  live project, network, other chunk or P1 change is included.
- No commit, push, merge or live-project write was made. Capability stays
  `off`; the core stays fixture-only and unwired.

## Review history

Round 4 addresses the single finding in `P2/tuesday/CHUNK-14-REVIEW-5-A.md`
following `P2/tuesday/CHUNK-14-FIX-4-SPEC.md`: a process interruption after the
staged object exists but before its identity is journaled lost the only cleanup
handle. All earlier review files and the round-1..3 report content below are
preserved unchanged.

| Review | Verdict | Round-4 disposition |
|---|---|---|
| `CHUNK-14-REVIEW.md` (round 1) | NEEDS_CHANGES | Project rule + case-insensitive matching fixed in round 2 (Git verifier) — unchanged |
| `CHUNK-14-REVIEW-2.md` | NEEDS_CHANGES | Env isolation + typed cleanup fixed in round 2 — unchanged |
| `CHUNK-14-REVIEW-3.md` | NEEDS_CHANGES (declared incomplete) | State-machine audit continued in round 3 — unchanged |
| `CHUNK-14-REVIEW-4-A.md` | NEEDS_CHANGES | Addressed in round 3; round-4 reservation supersedes its in-memory stage handle |
| `CHUNK-14-REVIEW-4-B.md` | PASS (bounded to the Git verifier) | Preserved; no verifier or artifact change |
| `CHUNK-14-REVIEW-4-C.md` | NEEDS_CHANGES | Addressed in round 3 — unchanged |
| `CHUNK-14-REVIEW-5-A.md` | NEEDS_CHANGES | Addressed: durable reservation before staging, reservation-bound recovery, interruption regressions |

## Round-4 changes

### 1. A durable stage reservation precedes every staged object

`applyScaffold` now appends a `stage-reservation` journal row **before** it
calls the stage provider for a file. The row is bound to the operation, the
project-relative target path, the expected content hash, the byte length and a
deterministic reservation id:

```
reservationId = "stage-res-" + sha256Hex(
  "stage-reservation:" + transactionId + ":" + relativePath + ":" + sha256
).slice(0, 32)
```

The id is unique per transaction/path/content but deterministic, so a retry of
the same work reuses the same reservation instead of creating a second staged
object. If a previous reservation for the path was already released by a
partial rollback, the new reservation id adds `:retry:<n>` (`n` = released rows
for that path), so a later rollback can never skip an object whose reservation
it did not release.

`intent-file` keeps `stagedId`/`stagedIdentity` and now also carries
`reservationId` and `bytes`, so downstream readers see the same handle. The
`stage-reservation` row is what survives a crash before `intent-file` is
written, so it is the only handle required for recovery.

### 2. The provider contract is idempotent and reservation-recoverable

`ScaffoldFilesystem` gained:

```ts
stageFile(input: ScaffoldStageInput): Promise<ScaffoldStageResult>;
  // input.reservation = { reservationId, transactionId, targetPath, sha256, bytes }
releaseStageReservation(input: ScaffoldReleaseStageInput): Promise<ScaffoldReleaseStageResult>;
  // input = { reservationId, sha256, bytes?, identity? }
```

- `stageFile` must be **idempotent by `reservation.reservationId`**: a retry
  returns the same staged object (same identity) rather than a second copy, and
  the provider retains the reservation metadata needed to prove ownership later.
- `ScaffoldStagedFile` must echo `reservationId`; the core rejects a provider
  response that does not match the durable reservation (the object is then
  handled by reservation release, not adopted).
- `releaseStageReservation` is the recovery operation. It inspects the
  provider's own durable reservation and returns exactly one of:
  - `{ ok: true, state: 'absent' }` — no object exists; idempotent no-op;
  - `{ ok: true, state: 'discarded', identity }` — an object the provider can
    prove belongs to that reservation was removed;
  - `{ ok: false, reason: 'identity-mismatch' | 'ambiguous' | 'io-error' }` —
    an object exists but is foreign, replaced, ambiguous or unprovable, so it is
    retained and reported.
- `discardStagedFile({ stagedId, identity })` is retained only as the legacy
  path for pre-reservation journals (`intent-file` with `stagedId` and
  `stagedIdentity`, no `reservationId`).
- Defensively, an `intent-file` row that names a reservation but lost its
  matching `stage-reservation` row (journal corruption or a torn append) is
  still resolved from the intent's own sha/bytes; without a sha it is reported
  as a conflict, never ignored.

The core never assumes a native guarantee the fixture cannot test: ownership is
proved by the injected provider, and anything it cannot prove becomes a
recovery conflict rather than a deletion.

### 3. Recovery semantics for every crash/retry branch

Rollback (`performRollback`) starts with `rollback-start`, reports unowned
conflicts, then resolves every durable reservation newest-first:

| Durable state | Provider answer | Core action | Result contribution |
|---|---|---|---|
| reservation, no object (crash after reservation, before staging) | `absent` | journal `released-stage` detail `stage reservation has no object` | no conflict; rollback may complete |
| reservation + object created, identity never returned/journaled | `discarded` | journal `released-stage` with the discarded identity | no conflict; rollback may complete |
| reservation + same-id foreign identity | `identity-mismatch` | retain; journal `rollback-conflict` | `ROLLBACK_CONFLICT` |
| reservation + same-id replaced bytes | `ambiguous` | retain; journal `rollback-conflict` | `ROLLBACK_CONFLICT` |
| reservation + object but provider metadata lost | `ambiguous` | retain; journal `rollback-conflict` | `ROLLBACK_CONFLICT` |
| release throws / provider `io-error` | — | retain; journal `rollback-conflict` | `ROLLBACK_CONFLICT` |
| release succeeded but its journal append failed | — | `RollbackOutcome.journalFailure` | `RECOVERY_REQUIRED` (never `FAILED_ROLLED_BACK`) |
| reservation already journaled `released-stage` | — (not called) | skip | idempotent retry |

`FAILED_ROLLED_BACK` is still returned only when every reservation and every
created/unrecorded object was proved, removed/discarded, journaled, and the
terminal `rolled-back` row persisted. A surviving staged artifact always yields
`ROLLBACK_CONFLICT` (or `RECOVERY_REQUIRED`), never a complete-rollback claim.
When a publish consumes the staged object the reservation resolves `absent`, so
a later rollback journals an idempotent no-op.

### 4. Deterministic interruption seam

`ScaffoldApplyRequest` has an optional, test-only `interruptions` seam:

```ts
afterStageReserved?(point)   // reservation durable, provider not yet called
afterStageCreated?(point)    // provider created the object, identity not yet retained/journaled
```

A hook that throws is treated as a **simulated process death**: the invocation
stops immediately, performs **no** in-process rollback, keeps no in-memory
staged handle, and returns `RECOVERY_REQUIRED` with the durable journal. The
fixture provider also has a `throwAfterStageCreate` mode that creates the object
and throws before returning its identity, covering "identity never returned" in
the same process. Production callers leave the seam unset.

### 5. Regression coverage (45 → 57 focused tests)

New tests (all in `src/oabc-scaffold-apply.test.ts`):

1. `an interruption after the durable reservation but before staging is recovered as an absent reservation`
2. `an interruption after the staged object exists but before its identity is journaled is recovered from the reservation`
3. `a same-id foreign or replaced staged object is retained and reported, never released`
4. `a missing journaled staged identity is still recovered from the reservation`
5. `an unprovable reservation leaves the staged object retained as a recovery conflict`
6. `a release journal failure is recovery-required and a retry completes the rollback`
7. `a stage provider that creates the object and then throws is recovered by the reservation`
8. `a throwing release is a conflict and the retained object is reported`
9. `a release failure is a conflict until the provider can prove and discard the object`
10. `the reservation is journaled before staging and a provider that ignores it is cleaned up`
11. `a retry after an interruption reuses the reservation idempotently and applies`
12. `a resumed apply after a released reservation uses a new reservation and cannot leak a stage`

Updated existing regressions for the new path: wrong-volume staging asserts the
reservation was released; publication failure asserts the `released-stage` row;
staged cleanup failure uses `failRelease`; the replaced staged identity is
looked up by reservation rather than a synthetic staged id.

## Round-4 traceability map

All names below are in `src/oabc-scaffold-apply.test.ts`. Each asserts the exact
result code/effects, journal rows and retained filesystem entries.

| Required regression | Test(s) | Exact assertions |
|---|---|---|
| Interruption after the stage object exists, before identity is returned/appended | `an interruption after the staged object exists but before its identity is journaled is recovered from the reservation` | interrupted apply: `RECOVERY_REQUIRED`, not `FAILED_ROLLED_BACK`, `staged.size === 1`, no `intent-file`/`created-file`/`rollback-start`; fresh rollback: `ROLLED_BACK`, `released === [reservationId]`, `released-stage.identity` equals the created identity, detail `staged object discarded`, last row `rolled-back`, snapshot equals pre-apply; second rollback `ALREADY_ROLLED_BACK` and `releaseCount === 1` |
| Interruption after reservation, before stage creation | `an interruption after the durable reservation but before staging is recovered as an absent reservation` | `stageCount === 0`, `staged.size === 0`; reservation row has path/id/sha/bytes; fresh rollback `ROLLED_BACK`, no conflict, `released === []`, `released-stage` detail `stage reservation has no object`, identity absent, snapshot restored |
| Same-ID foreign replacement | `a same-id foreign or replaced staged object is retained and reported, never released` | for `identity` and `bytes`: `ROLLBACK_CONFLICT`, conflict `[path,'identity-mismatch']`, `removedFiles === 0`, all created directories removed, staged entry retained with exact foreign identity / replaced sha, `released === []`, no `released-stage`, no `rolled-back`, project snapshot restored |
| Unknown/missing identity | `a missing journaled staged identity is still recovered from the reservation`; `an unprovable reservation leaves the staged object retained as a recovery conflict` | missing identity: `ROLLED_BACK`, reserved object discarded, `released-stage.identity` equals the provider identity, and the same holds for an `intent-file` row whose `stage-reservation` row was lost. Unprovable: `ROLLBACK_CONFLICT`, object retained, no `rolled-back`; after restoring provider proof a retry is `ROLLED_BACK` and discards it |
| Retries/idempotency | `a retry after an interruption reuses the reservation idempotently and applies`; `a resumed apply after a released reservation uses a new reservation and cannot leak a stage`; release journal/typed-failure tests | resume: `APPLIED`, `resumed: true`, exactly one `stage-reservation` row per path, no duplicate reservation, staged consumed by publish; released-reservation resume: two distinct reservation ids, both released, `FAILED_ROLLED_BACK` with `staged.size === 0` and snapshot restored; release append failure: `RECOVERY_REQUIRED` then `ROLLED_BACK`; typed release/throw: `ROLLBACK_CONFLICT` then `ROLLED_BACK` |
| Reservation precedes staging | `the reservation is journaled before staging and a provider that ignores it is cleaned up` | failed `stage-reservation` append: `FAILED_ROLLED_BACK`, `stageCount === 0`, no staged object, tree restored; provider that does not echo the reservation: `FAILED_ROLLED_BACK`, no `intent-file`, reservation released, tree restored |
| Identity never returned by the provider | `a stage provider that creates the object and then throws is recovered by the reservation` | `FAILED_ROLLED_BACK`, no `intent-file`, `released === [reservationId]`, `staged.size === 0`, snapshot restored |

## Effect and journal semantics (round 4 additions)

| Row | Written when | Proven by the row |
|---|---|---|
| `stage-reservation` | before `stageFile` for a file | operation, path, expected sha256/bytes, reservation id |
| `released-stage` | during rollback | the reservation was inspected; `detail` says whether an owned object was discarded (with its identity) or no object existed |
| `intent-file` | after staging, before publish | adds `reservationId`/`bytes` to the staged id/identity |

Result mapping additions: a reservation conflict is `ROLLBACK_CONFLICT`; a
failed release journal append, or a failed terminal record, is
`RECOVERY_REQUIRED`; `FAILED_ROLLED_BACK` requires a persisted `released-stage`
(or no reservation object) and a persisted terminal row.

## Provider boundary semantics and deferred native limits

Provider obligations this round relies on (fixture-tested, not native-tested):

- `stageFile` is idempotent by reservation id and returns the reservation id it
  bound; a retry returns the same object identity.
- `releaseStageReservation` can prove an object belongs to the reservation. The
  core deletes only when the provider says `discarded`; `absent` is a no-op;
  every other answer is retained and reported. The provider must not report
  `absent` while a reserved object survives.
- The journal provider's `append` is atomic and durable before returning. A
  torn/ambiguous append is treated as uncertainty (`RECOVERY_REQUIRED`), but the
  provider must exclude duplicated or torn rows.
- Reservation metadata survives process death and is not shared between
  transactions; reservation ids are unique per transaction/path/content.

Deferred to a native provider / later integration (unchanged as unproven):
Windows ACL/owner identity, `fsync` durability, atomic same-volume publish,
reparse/TOCTOU race resistance, real multi-process concurrency, staging-area
reaping by the OS, and H04 acceptance. The fixture proves the state machine and
its result semantics only.

## Verification (fix round 4 — final sequence)

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test`, `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 57 tests, 57 pass, 0 fail, 0 skipped, 10158.3399 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files, 561.8 kB packed / 1.7 MB unpacked; `dist/oabc-scaffold-apply.js` 107.6 kB, `dist/oabc-scaffold-ignore-git.js` 15.2 kB | 0 |
| 5 | `git diff --check 8a1f7ce` | no whitespace errors; two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 556 tests, 555 pass, 0 fail, 1 skipped, 14732.1777 ms | 0 |

The single skip is unchanged:

- Name: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

Development runs: the focused suite and `build:test` ran repeatedly while
iterating, and the full suite ran more than once while collecting counts. The
values above are from one sequential pass over the final code, test and
handbook tree, in the order shown; only this report's prose changed afterwards.
No transient failure occurred.

## Changed files (fix round 4)

- `src/oabc-scaffold-apply.ts` — durable stage reservation (journal row before
  staging), idempotent reservation-keyed staging, `releaseStageReservation`
  contract and echo check, reservation-bound rollback with absent/discarded/
  conflict semantics, released-reservation retry ids, interruption seam. The
  legacy identity-bound staged discard is retained for pre-reservation journals.
- `src/oabc-scaffold-apply.test.ts` — 12 new regressions (57 focused tests),
  reservation-aware fixture (`reservations`, `released`, idempotent
  `stageFile`, `releaseStageReservation`, interruption hooks, provider-throw and
  release-failure knobs) and the updated existing assertions.
- `docs/handbook/setup-run-test-build.md`, `.agents/skills/orca-console/SKILL.md`
  — test count 544 → 556.
- `CHUNK-14-REPORT.md` — this section; round-3 and round-2 content preserved
  below.

## Limits (fix round 4)

- Capability remains **OFF** and unwired; no runtime path, route, UI, store,
  live-project effect, network call, Git commit/push, merge or dependency is
  added.
- Fixtures prove the reservation state machine, not native crash durability,
  ACL/owner semantics or concurrency.
- No reviewer report was edited.

---

## Historical appendix — fix-round-3 report (preserved verbatim)

# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 3)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold apply transaction core`)
- Round-3 base tree: the uncommitted fix-round-2 tree on the same baseline.
- Scope: the scaffold core, its focused test, the handbook/skill test count and
  this report. `src/oabc-scaffold-ignore-git.ts`, `scripts/artifact-rules.mjs`
  and the `package.json` registrations are unchanged in this round, so review
  4B's bounded PASS (Git verifier) is preserved. No runtime, route, UI, store,
  live project, network, other chunk or P1 change is included.
- No commit, push, merge or live-project write was made. The round was executed
  under the fix-round-3 contract (`-FailedRounds 3`, no commit).

## Review history

Round 3 addresses `P2/tuesday/CHUNK-14-REVIEW-4-A.md` (findings 1–4) and
`P2/tuesday/CHUNK-14-REVIEW-4-C.md` (findings 1–2), following
`P2/tuesday/CHUNK-14-FIX-3-SPEC.md`. Review 4B is a bounded PASS on the Git
verifier and its behaviour is untouched in this round.

| Review | Verdict | Round-3 disposition |
|---|---|---|
| `CHUNK-14-REVIEW.md` (round 1) | NEEDS_CHANGES | Project rule + case-insensitive matching fixed in round 2 (Git verifier) — unchanged |
| `CHUNK-14-REVIEW-2.md` | NEEDS_CHANGES | Env isolation + typed cleanup fixed in round 2 — unchanged |
| `CHUNK-14-REVIEW-3.md` | NEEDS_CHANGES (review declared itself incomplete) | Full state-machine audit continued below (round 3) |
| `CHUNK-14-REVIEW-4-A.md` | NEEDS_CHANGES | Addressed: created-directory identity, staged lifecycle, rollback journal uncertainty, final directory identity |
| `CHUNK-14-REVIEW-4-B.md` | PASS (bounded to the Git verifier) | Preserved; no verifier or artifact change |
| `CHUNK-14-REVIEW-4-C.md` | NEEDS_CHANGES | Addressed: Unicode normalization evidence, protected `CLAUDE.md`, traceability map, accurate semantics |

## Round-3 changes

### 1. A created directory can no longer escape rollback (review 4A finding 1)

`createDirectory` is now separated from its journaling. The provider is called
after `intent-directory` is persisted; if the `created-directory` append then
fails, the identity the provider just returned is kept as an **owned,
unrecorded effect** in `ApplyContext.unrecorded`, and rollback removes exactly
that directory by identity. The result is `FAILED_ROLLED_BACK` only when the
directory was actually removed and the terminal record persisted.

Where ownership cannot be proven, the effect is surfaced instead of hidden:

- A **declared** directory that exists with an `intent-directory` record but no
  `created-directory` record (crash between create and record) is left in place,
  registered in `ApplyContext.unowned` and returned as
  `ROLLBACK_CONFLICT`/`resume-conflict` with the path in `conflicts`.
- A **throwing** `createDirectory` (unknown whether it produced anything) is
  likewise surfaced as an `io-error` conflict.
- The same unowned registration covers the in-run TOCTOU branches (a directory
  or file that appears after preflight), so a resumed rollback can never claim
  completeness over a foreign occupant.

Deterministic failure injection: `FakeJournal.failOnce.add('created-directory')`
fails the append *after* the directory exists. The regression asserts the
directory is removed and exactly one `removed-directory` row was written; a
second case with `failRemove` asserts `ROLLBACK_CONFLICT` with
`[['.AI', 'io-error']]` and the directory retained.

### 2. Staged files have an identity-bound cleanup/recovery contract (review 4A finding 2)

- New filesystem operation `discardStagedFile({ stagedId, identity })`. The
  provider must delete only the staged object whose identity still equals
  `identity`; a replaced object is `identity-mismatch` and is left in place.
- `intent-file` now journals `stagedId` as well as `stagedIdentity`, so a later
  invocation can discard exactly the staged object. A new journal kind
  `discarded-staged` records every successful discard (removed or already
  absent).
- `ApplyContext.pendingStaged` covers the window between `stageFile` and the
  `intent-file` append (nothing is journaled yet). Rollback merges journal
  intent rows and in-memory staged handles, deduplicated by `stagedId`, and
  skips the staged copy when the same path already has a created or unrecorded
  file effect (publish consumed it).
- Every post-stage failure now runs through that cleanup: wrong volume, journal
  failure recording the intent, publication failure or throw, publish that does
  not preserve the staged identity, `created-file` append failure, and any
  unexpected throw. A discard failure or staged identity mismatch is retained
  and reported as a conflict; the result is then `ROLLBACK_CONFLICT`, never
  `FAILED_ROLLED_BACK`.
- A publish that reports (or leaves) a different identity/bytes than the staged
  object is treated as an **unowned target**: the object is left in place and
  reported, and its still-occupied ancestors are reported `not-empty`. No result
  claims rollback while that object exists.

Regression coverage: wrong volume, intent journal failure, publication failure,
replaced staged identity, staged cleanup failure, publication identity
replacement, explicit-rollback discard of a journaled staged id, and retention
of a replaced staged id during explicit rollback.

### 3. Rollback journal failures are surfaced, never swallowed (review 4A finding 3)

- Every rollback append (`rollback-start`, `removed-file`, `removed-directory`,
  `discarded-staged`, `rollback-conflict`, `rolled-back`) goes through one helper
  that captures the first failure in `RollbackOutcome.journalFailure`; nothing is
  caught and discarded silently any more.
- `finalizeApplyRollback` returns `RECOVERY_REQUIRED` (`rolledBack: false`,
  conflicts still surfaced, `reason: 'journal-failed'`) whenever
  `journalFailure` is set, and also when the terminal `rolled-back` or
  `rollback-conflict` append fails. `FAILED_ROLLED_BACK` is returned only when
  every removal and the terminal record persisted.
- `ScaffoldRollbackCode` gained `RECOVERY_REQUIRED`; `rollbackScaffold` applies
  the same rule, and a journal read failure or unexpected rollback failure now
  returns `RECOVERY_REQUIRED` instead of `PRECONDITION_FAILED`.
- The **commit** append is now its own guarded step: a failed commit append
  returns `RECOVERY_REQUIRED` and does **not** roll back verified objects that a
  retry can still commit. This removes the earlier catch-path hazard where a
  possibly durable commit was followed by a destructive rollback.

Deterministic coverage: `failOnce` on `rollback-start`, `removed-file` and
`rolled-back` during a partial-write failure — each asserts
`RECOVERY_REQUIRED`, `rolledBack: false`, no `rolled-back` row and a fully
restored tree, then a retry through `rollbackScaffold` completes as `ROLLED_BACK`
with no removals. A failed explicit terminal record retries to `ROLLED_BACK` and
then `ALREADY_ROLLED_BACK`. A failed commit append retries to `APPLIED`
(`resumed: true`, no duplicate work).

### 4. Final directory identity verification before commit (review 4A finding 4)

The pre-commit readback now mirrors the file check for every directory: kind
must be `directory`, it must not be a link/reparse point or hard-linked, the
observed identity must equal the journaled `created-directory` identity, and
every declared directory must already have a created record. Files additionally
re-check link/reparse/hard-link flags in the final readback. A mismatch calls
`failAndRollback('resume-conflict', …)`, which rollback reports as
`ROLLBACK_CONFLICT` with the path.

Regression: the fixture mutates a created directory (`src`) to
`foreign-directory` through a `createDirectory` hook — a same-kind replacement.
Commit is blocked, the result is `ROLLBACK_CONFLICT` with
`[['src', 'identity-mismatch']]`, no `commit`/`rolled-back` row is written, and
the foreign directory plus its ancestors are retained while the created files
are removed.

### 5. Unicode normalization alias coverage (review 4C finding 1)

The former `on-disk case/Unicode aliases of planned paths are rejected` test
only used `Docs` and `Readme.md`, i.e. case variants; it is renamed to
`on-disk case aliases of planned paths are rejected`. A new test exercises a
genuine normalization alias: NFC `Café.md` (U+00E9) versus on-disk NFD
`Cafe\u0301.md` (U+0065 U+0301), and NFC directory `données` versus NFD
`donne\u0301es`. Both assert the exact result `{ ok: false, reason:
'unsafe-path' }` and the `case/Unicode alias` message. The same test asserts a
decomposed **template** spelling is rejected up front as
`invalid-template`/`not-nfc`, so composed/decomposed spellings cannot reach the
mirror at all.

### 6. Protected `CLAUDE.md` is covered explicitly (review 4C finding 2)

`isProtectedScaffoldTarget` treats both Orca adapters alike (root-level
`role: 'orca-adapter'` only). The test now asserts:

- non-adapter `CLAUDE.md` → `protected-target` (plan-level, exact reason);
- `nested/CLAUDE.md` declared `orca-adapter` → `protected-target`;
- unit assertions `isProtectedScaffoldTarget('CLAUDE.md') === true`,
  `('CLAUDE.md', 'orca-adapter') === false`, `('docs/CLAUDE.md',
  'orca-adapter') === true`, plus the same three for `AGENTS.md`;
- a positive plan where **both** `AGENTS.md` and `CLAUDE.md` are present with
  `role: 'orca-adapter'`.

So the adapter exception is supported for both names, and both are asserted
explicitly rather than inferred.

### 7. Additional uncertainty windows closed in the same class

- Throwing `stageFile` / `createDirectory` / `publishFile` register an `io-error`
  unowned effect (the provider may have created something whose identity it
  never returned) instead of returning a clean rollback.
- An adopted file (intent identity matches an existing target) whose
  `created-file` append fails is registered as an owned unrecorded effect and is
  removed by its intent identity.
- Rollback prefers the newest identity at a path: a stale `created-*` row for a
  path with a later unrecorded effect is skipped, so a successfully recreated
  object cannot also be reported as a conflict.
- Preflight registers `unowned` for unsafe/foreign occupants of planned paths so
  a resumed rollback reports them.

## Effect and journal semantics (round 3)

Journal rows written by an apply, in order, and what each proves:

| Row | Written when | Proven by the row |
|---|---|---|
| `begin` | after locked preflight, before any effect | transaction identity, confirmation digest, root identity, template digest |
| `intent-directory` | immediately before `createDirectory` | a create *may* have happened; no identity |
| `created-directory` | after `createDirectory` returns | exact created directory identity |
| `intent-file` | after staging, before publish | target path, staged id, staged identity, expected sha256 |
| `created-file` | after a verified publish | exact created file identity and bytes |
| `discarded-staged` | during rollback | a staged identity was removed or was already absent |
| `removed-file` / `removed-directory` | during rollback | the recorded identity was removed (or already absent) |
| `rollback-conflict` | during rollback | a path was retained and why (conflict detail) |
| `rolled-back` | last row of a completed rollback | the rollback outcome |
| `commit` | after the final readback | the irreversible success point |

Result mapping (apply):

| Situation | Code | `rolledBack` |
|---|---|---|
| every effect reversed and journaled, terminal row persisted | `FAILED_ROLLED_BACK` | `true` |
| any retained/foreign/uncertain object (conflict) | `ROLLBACK_CONFLICT` | `false` |
| any rollback append failure (intent, removal, discard, conflict or terminal) | `RECOVERY_REQUIRED` | `false` |
| commit row could not be persisted (objects verified and kept) | `RECOVERY_REQUIRED` | `false` |
| journal unreadable / unexpected failure before effects | `RECOVERY_REQUIRED` | `false` |
| request/plan/preflight rejection with no effects and no journal | `PRECONDITION_FAILED` | `false` |

`RECOVERY_REQUIRED` always carries the journal read so far and any conflicts; a
retry (apply resume or `rollbackScaffold`) re-enters idempotently because no
terminal row was written.

## Regression traceability map (fix round 3)

All names below are in `src/oabc-scaffold-apply.test.ts`.
`expectPlanFailure` asserts both `ok === false` and the exact reason.

| Requirement / finding | Regression test(s) | Exact assertion |
|---|---|---|
| 4A-1 created directory without journaled identity | `a created directory whose identity cannot be journaled is removed, not left behind` | `FAILED_ROLLED_BACK`, `rolledBack: true`, snapshot equals pre-apply, one `removed-directory`, last row `rolled-back` |
| 4A-1 removal of that directory also fails | `a created directory that cannot be journaled or removed is surfaced as a conflict` | `ROLLBACK_CONFLICT`, `[['.AI','io-error']]`, `.AI` retained, no `rolled-back` |
| 4A-1 crash window (declared dir, no identity) | `an interrupted directory create without a recorded identity is surfaced instead of rolled back` | `ROLLBACK_CONFLICT`, `[['src','identity-mismatch']]`, `src` retained |
| 4A-1 crash window (file target foreign) | `an interrupted file publish with a foreign identity is surfaced as a conflict` | `ROLLBACK_CONFLICT`, conflict on the file path, foreign bytes retained |
| 4A-1 throwing create/publish | `a throwing provider operation surfaces an uncertain effect instead of a rollback claim` | `ROLLBACK_CONFLICT` with `io-error`, staged object discarded, tree restored for the publish case |
| 4A-2 wrong volume | `a staged file on the wrong volume is discarded before any rollback claim` | `FAILED_ROLLED_BACK`, `staged.size === 0`, one discard, snapshot equals pre-apply |
| 4A-2 journal failure at staging | `a journal failure while recording a staged file discards the staged object` | `FAILED_ROLLED_BACK`, `reason: 'journal-failed'`, `staged.size === 0`, no `intent-file` row |
| 4A-2 publication failure | `a publication failure discards the staged object before claiming rollback` | `FAILED_ROLLED_BACK`, `staged.size === 0`, `discarded-staged` present |
| 4A-2 staged identity replacement | `a replaced staged identity is retained and reported, never silently deleted` | `ROLLBACK_CONFLICT`, `identity-mismatch`, staged object retained, nothing discarded |
| 4A-2 staged cleanup failure | `a staged cleanup failure is recovery-relevant and never a rollback claim` | `ROLLBACK_CONFLICT`, `io-error`, staged object retained |
| 4A-2 publish identity replacement | `a publish that does not preserve the staged identity leaves an unowned target reported as a conflict` | `ROLLBACK_CONFLICT`, target `identity-mismatch` + `not-empty` ancestors, no commit, staged empty |
| 4A-2 explicit-rollback staged cleanup | `an interrupted transaction discards exactly the staged identity journaled for it` | `ROLLED_BACK`, discarded `['stage-1']`, `discarded-staged` row; replaced identity → `ROLLBACK_CONFLICT` retained |
| 4A-3 rollback intent/removal/terminal journal failures | `a rollback journal failure is recovery-required and a retry completes the rollback` | for `rollback-start`, `removed-file`, `rolled-back`: `RECOVERY_REQUIRED`, `rolledBack: false`, no `rolled-back` row, tree restored, retry `ROLLED_BACK` with 0 removals |
| 4A-3 explicit terminal journal failure | `an explicit rollback whose terminal journal record fails is recovery-required until retried` | `RECOVERY_REQUIRED` (1 removed), retry `ROLLED_BACK`, then `ALREADY_ROLLED_BACK` |
| 4A-3 commit append failure | `a commit record that cannot be persisted is recovery-required and retries to APPLIED` | `RECOVERY_REQUIRED` with all files kept, no `commit`/`rolled-back`, retry `APPLIED`/`resumed` |
| 4A-4 same-kind directory replacement | `a same-kind directory identity replacement blocks commit and is reported as a conflict` | `ROLLBACK_CONFLICT`, `[['src','identity-mismatch']]`, no commit, files removed, foreign dir retained |
| 4C-1 Unicode normalization alias | `on-disk Unicode normalization aliases of planned paths are rejected` | file and directory composed/decomposed aliases → `unsafe-path` with `case/Unicode alias`; decomposed template → `invalid-template`/`not-nfc` |
| 4C-1 renamed case-only test | `on-disk case aliases of planned paths are rejected` | `unsafe-path` for `Docs` / `Readme.md` (no longer claims Unicode) |
| 4C-2 protected `CLAUDE.md` | `protected targets are rejected but root adapter files are template-owned` | `CLAUDE.md` and `nested/CLAUDE.md` adapter → `protected-target`; both adapter exceptions present and asserted; unit assertions for both basenames |
| Adopted file journal failure | `an adopted file whose created record cannot be persisted is removed by its intent identity` | `FAILED_ROLLED_BACK`, file removed, no `created-file` row |
| Round-1/2 behaviour preserved | 27 earlier tests incl. `the Git verifier runs Git with only an allowlisted private environment`, `hostile inherited Git config …`, `ambiguous or malformed Git output fails closed`, cleanup tests | unchanged (verifier file untouched) |

Total focused suite: 45 tests (27 from rounds 1–2 + 18 new in round 3).

## Contract and source audit (round 3, implementer self-audit)

This remains a static trace by the implementer; it is not an independent review
and does not replace native/H04 acceptance.

- **Plan binding**: unchanged from round 2 — host/project/repo/owner ids, root
  path/identity/volume, revision, template id/version/digest, every file
  path/bytes/sha256/role, every directory and declared flag, collisions, ignore
  change, `.gitignore` path/hash/identity, matching rule, verifier id, override
  digest, tracked-backup digest and expiry are covered by the fingerprint, which
  `applyScaffold` recomputes together with every file hash before any effect.
- **Apply state machine**: request → plan shape/capability → fingerprint → file
  bytes → confirmation binding → clock/expiry → collision gate → lock → journal
  read → terminal/replay/begin-digest checks → owner-confirmation consume (new
  transaction only) → preflight re-resolution/root/ignore/tracked/ancestor/target
  checks (which now also register unowned objects) → `begin` → directories
  (intent, create, created-or-unrecorded) → files (stage, pending, intent,
  publish, created-or-unowned-or-unrecorded) → final identity/bytes/safety
  readback → `commit`. Any failure after an effect calls `performRollback` and
  `finalizeApplyRollback`; the lock is released in `finally`.
- **Rollback**: staged objects first by exact identity, then all created and
  unrecorded objects deepest-first; only objects whose identity (and file bytes,
  and link/reparse/hard-link flags) still match this transaction are removed.
  Mismatches, unowned registrations and unremovable objects are retained and
  reported. Journal append failures are surfaced as recovery-required. Committed
  transactions refuse rollback; replay and interrupted transactions resume
  idempotently.
- **Wiring and capability**: `SCAFFOLD_APPLY_CAPABILITY` is `'off'`,
  `SCAFFOLD_APPLY_WIRED` is `false`, and a repository-wide search finds the core
  imported only by `src/oabc-scaffold-ignore-git.ts` (type-only) and
  `src/oabc-scaffold-apply.test.ts`. No route, UI, store, server, network, Git
  commit/push or live-project path uses it.

Remaining gaps and provider contracts (unchanged or newly explicit):

- Fixtures only; no native filesystem provider exists, so Windows ACL/owner
  identity, atomic publish, reparse-race resistance, crash windows and durable
  journal/`fsync` behavior are unproven.
- The journal provider must make `append` atomic and durable. A partially
  durable append is treated as uncertainty (recovery-required) by this core, but
  the provider must still exclude duplicated or torn rows.
- **Crash windows that only a provider can close**: a crash between `stageFile`
  and the `intent-file` append leaves a staged object whose id/identity was never
  journaled; a crash between `createDirectory` and the `created-directory`
  append leaves a directory with only an intent. In-process failures are fully
  handled (owned removal or surfaced conflict); after a process crash the staged
  object can only be reclaimed by a per-transaction staging area that the native
  layer creates and reaps, and the directory is surfaced as a conflict rather
  than adopted.
- Git proof remains limited to the exact top-level `backups/` directory against
  the project's own `.gitignore` plus trusted override text; nested
  `.gitignore`, `.git/info/exclude` and unknown future Git output formats are
  not inspected (unknown output fails closed).
- No performance, resource-exhaustion, multi-process concurrency or H04
  acceptance testing was performed.

## Verification (fix round 3 — final sequence, run once each in this order)

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test`, then `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 45 tests, 45 pass, 0 fail, 0 skipped, 7803.9146 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files, 560.2 kB packed / 1.7 MB unpacked; includes `dist/oabc-scaffold-apply.js` (97.0 kB) and `dist/oabc-scaffold-ignore-git.js` (15.2 kB) | 0 |
| 5 | `git diff --check 8a1f7ce` | no whitespace errors; two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 544 tests, 543 pass, 0 fail, 1 skipped, 14555.1029 ms | 0 |

The single skip in the full run is unchanged from rounds 1–2:

- Name: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

Reruns and transients: during development the focused suite and `build:test`
ran repeatedly while iterating; two development-time assertion mismatches were
corrected before the recorded sequence (the NFC error-message expectation had to
match `not-nfc`, and the publish-replacement expectation had to include the
`not-empty` ancestors retained by the foreign file). During the first pass the
six commands also ran once before the report and handbook text was written; the
values above are from the final pass on the final code/test/documentation tree,
run once each, sequentially, in the order shown, with no rerun and no transient
failure. `Blocker 3: settings.lock recovers from a killed owner while respecting
a live lock owner` passed (646.6775 ms).

## Changed files (fix round 3)

- `src/oabc-scaffold-apply.ts` — staged discard contract (`discardStagedFile`,
  `stagedId`/`discarded-staged` journal fields), unrecorded/unowned effect
  tracking, journal-failure-aware rollback, guarded commit append, final
  directory identity/safety readback, preflight unowned registration.
- `src/oabc-scaffold-apply.test.ts` — 18 new regressions (45 total) and the
  case-only test rename; fixture gains staged/identity/discard/throwing hooks.
- `docs/handbook/setup-run-test-build.md`, `.agents/skills/orca-console/SKILL.md`
  — 14 files / 544 tests.
- `CHUNK-14-REPORT.md` — this report (round-2 content preserved below).
- Unchanged in this round: `src/oabc-scaffold-ignore-git.ts`,
  `scripts/artifact-rules.mjs`, `package.json` (round-1/2 state).

## Limits (fix round 3)

- Capability remains **OFF** and unwired; no runtime path, route, UI, store,
  live-project effect, network call, Git commit/push, merge or dependency is
  added.
- Tests are deterministic fixtures plus a locally installed Git; they do not
  establish native H04 acceptance, ACL/owner semantics, crash durability or
  concurrency.
- No reviewer report was edited.

---

## Historical appendix — fix-round-2 report (preserved verbatim)

# Chunk 14 — Isolated project scaffold Apply transaction core (fix round 2)

- Branch: `item-190-p2-chunk14-scaffold-apply`
- Baseline commit: `8a1f7cebfb374cec525e915f9fdbc0d0f249a85f`
  (`Add isolated project scaffold apply transaction core`)
- Scope: the scaffold core, its focused test, the Git-backed ignore verifier,
  artifact/test registration, the handbook/skill test count, and this report.
  No runtime, route, UI, store, live project, network, other chunk or P1 change
  is included.
- No commit, push, merge or live-project write was made.

## Review history

This round addresses the two findings in `P2/tuesday/CHUNK-14-REVIEW-2.md`:

1. The verifier inherited `process.env` and removed only five Git variables.
2. Cleanup errors were suppressed in `finally`, so a proof could outlive its
   temporary repository.

`CHUNK-14-SPEC.md`, `CHUNK-14-REVIEW.md`, `CHUNK-14-REVIEW-2.md` and
`CHUNK-14-FIX-2-SPEC.md` are present under `P2/tuesday/` in this worktree. No
reviewer report was edited or rewritten. The round-1 report statement that the
temporary repository was removed "in `finally`" implied a guarantee the code
did not provide; it is superseded by the typed cleanup contract below.

## Round-2 changes

### 1. Git configuration isolation is allowlist-based

`src/oabc-scaffold-ignore-git.ts` no longer copies `process.env`. It builds the
child environment from scratch:

- Only these host variables may be inherited: `PATH`, `PATHEXT`, `SystemRoot`,
  `windir`, `ComSpec`, `SystemDrive`, `TEMP`, `TMP`, `TMPDIR`. They are the
  variables needed to start a process and find temporary storage; none changes
  Git configuration, repository discovery or ignore matching. Keys are matched
  case-insensitively, so Windows `Path` is handled.
- A defense-in-depth pass removes every remaining `GIT_*` key that is not one
  of the verifier's own variables.
- The verifier then sets exactly: `HOME=<private root>`,
  `XDG_CONFIG_HOME=<private root>`, `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_SYSTEM=<private empty file>`,
  `GIT_CONFIG_GLOBAL=<private empty file>`, `GIT_ATTR_NOSYSTEM=1`,
  `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0` and
  `GIT_TEMPLATE_DIR=<private template dir>`.

Consequently `GIT_CONFIG_COUNT`, numbered `GIT_CONFIG_KEY_n`/
`GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG`, system/global
config paths, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`,
`GIT_OBJECT_DIRECTORY`, `GIT_COMMON_DIR`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
`GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`, `GIT_EXEC_PATH`,
`GIT_NAMESPACE`, `GIT_TEMPLATE_DIR` (inherited), `HOME` and `XDG_CONFIG_HOME`
(inherited) cannot reach Git. Command-line `-c core.ignoreCase=false` and
`-c core.excludesFile=` remain as a second layer, and the private empty config
plus `GIT_CONFIG_NOSYSTEM=1` disable the machine's real configuration.

### 2. Cleanup failure is never swallowed

- The verifier restructures `prove` so the private root, proof and cleanup are
  explicit phases. Cleanup runs after every path, including failures.
- A new typed failure reason `cleanup-failed` is added to
  `ScaffoldIgnoreVerificationFailureReason`. When cleanup throws, the verifier
  returns that failure; when the proof had already failed, the earlier typed
  failure is preserved in `original: { reason, message }`.
- Cleanup must also be *observably* complete: after the remover resolves the
  verifier `lstat`s the root and returns `cleanup-failed` if it still exists or
  removal cannot be confirmed. A proof is therefore never returned while the
  private root is still present at the post-cleanup check.
- The core's `verifyBackupIgnore` validates the reason and `original` shape at
  runtime; malformed failure objects still map to `verification-failed`. Plan
  creation/apply map any verifier failure to `backup-ignore-not-effective` and
  write nothing.
- `runGit` and `removeTemporaryRoot` options are test seams only; production
  code leaves them unset.

### 3. Ambiguous Git output fails closed

`parseRule` now requires exactly one non-empty record with a non-empty source,
a canonical positive line number and a non-empty pattern. Multiple records,
missing tabs, a foreign source, an unrecorded project line, a non-numeric line
or an empty pattern return `unsupported` instead of guessing. Exit code `1`
from `check-ignore` remains `not-effective`; any other execution failure is
`unsupported`.

## Regression tests

The focused scaffold suite grew from 21 to 27 tests. New cases:

- **Git verifier runs Git with only an allowlisted private environment**:
  injects hostile `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0`,
  `GIT_CONFIG_VALUE_0`, `GIT_CONFIG_PARAMETERS`, config paths, discovery
  variables and `HOME`/`XDG_CONFIG_HOME`; captures both Git invocations
  (`init`, `check-ignore`) and asserts every environment key is allowlisted,
  the hostile keys are absent, both calls share one private root, and Git is
  pointed at the private empty config.
- **Hostile inherited Git config cannot change case, exclude or winning-rule
  behaviour**: with the same hostile environment, the proof is byte-identical
  to the clean baseline, a `/Backups/` case variant still fails, and an
  override that cancels the rule still fails as `overridden`. Exclude
  configuration is covered structurally by the previous test (no
  `GIT_CONFIG_*` reaches Git) and by the pinned empty `core.excludesFile=`.
- **Ambiguous or malformed Git output fails closed**: eight malformed-output
  cases plus exit-code `1` (`not-effective`) and spawn failure (`unsupported`).
- **The verifier removes its temporary repository before returning**: the
  captured root is `ENOENT` after a successful proof.
- **A cleanup that reports success but leaves the repository is rejected**:
  the post-cleanup existence check returns `cleanup-failed`.
- **A cleanup failure is a typed failure and never a successful proof**:
  cleanup throws (`EBUSY`) after a valid proof, and a second case has both
  `check-ignore` fail and cleanup throw (`EPERM`), asserting `cleanup-failed`
  with `original: { reason: 'not-effective', message: 'Git does not ignore
  backups/' }`. A fixture-level plan also fails
  `backup-ignore-not-effective`, proving core propagation.

Existing round-1 coverage remains: project-file `/backups/` requirement,
case-sensitive anchored matching, overrides that satisfy/obscure/win, NUL
bytes, unavailable verifier, `.gitignore` identity replacement and override
injection between preview and apply.

## Contract and source audit (implementer self-audit)

The following paths were traced statically in this round; this is not an
independent review and does not replace native/H04 acceptance.

- **Plan binding**: `createScaffoldPlan` binds host/project/repo/owner IDs,
  project root, root identity and volume, revision, template ID/version/digest,
  every file path/bytes/sha256/role, every directory and declared flag,
  collisions, ignore changes, `.gitignore` path/hash/identity, matching rule,
  verifier ID, override digest, tracked-backup digest and expiry. The
  fingerprint covers all of them, and `applyScaffold` recomputes it and
  re-hashes file content before any effect.
- **Trust boundaries**: project/root/host identity, lock, owner authority and
  filesystem are injected. The caller-supplied root is never trusted: the
  resolver's root must be inside approved roots, must not overlap protected
  roots, and must match the observed root identity. Both preview and apply
  reject links, junctions/reparse points, hard links, aliases/case collisions,
  protected targets (`bot.json`, `AGENTS.md`, `CLAUDE.md`, `.gitignore`, system
  roots, backup paths, etc.) and traversal/absolute/UNC/ADS spellings.
- **Apply state machine**: request → plan shape/capability → fingerprint →
  file bytes → confirmation binding → clock/expiry → collision gate → lock →
  journal read → terminal/replay/begin-digest checks → owner confirmation
  consume (new transaction only) → preflight re-resolution/root/ignore/tracked/
  ancestor/target checks under the lock → `begin` → directories (intent,
  create, created) → files (intent, stage, publish, created) → final
  identity/bytes readback → `commit`. Every failure after an effect calls
  `performRollback`; the lock is released in `finally`.
- **Rollback**: journal-driven reverse order, only files/directories whose
  observed identity (and file bytes) still equal this transaction's record are
  removed; mismatches remain and are reported as conflicts. Committed
  transactions refuse rollback; replay and interrupted transactions resume
  idempotently.
- **Wiring and capability**: `SCAFFOLD_APPLY_CAPABILITY` is `'off'` and
  `SCAFFOLD_APPLY_WIRED` is `false`; plan shape rejects any other capability.
  A repository-wide source grep finds no import of the core or verifier outside
  the verifier itself and the focused test. No route, UI, store, server,
  network, Git commit/push or live-project path uses them.

Remaining audit gaps and provider contracts:

- Fixtures only; no native filesystem provider exists, so Windows ACL/owner
  identity, atomic publish, reparse-race resistance, crash windows and durable
  journal/`fsync` behavior are unproven.
- The journal provider must make `append` atomic and durable. If a `commit`
  append were only partially durable and then threw, the current catch path
  would attempt rollback; the provider contract must exclude that state (or
  report it as recovery-required).
- Git proof is limited to the exact top-level `backups/` directory against the
  project's own `.gitignore` plus trusted override text. `.git/info/exclude`,
  real global excludes, nested `.gitignore` files and future Git output formats
  are not inspected; the isolated config disables system/global sources and
  unknown output fails closed. The verifier also trusts its `gitPath` option
  (or `PATH` resolution) to select the Git executable; a hostile executable is
  outside this contract.
- No performance, resource-exhaustion, multi-process concurrency or H04
  acceptance testing was performed. Cleanup confirmation is a post-removal
  `lstat` check, not an OS-level quarantine; a process that recreates the
  unique temp path after the check is outside this contract.

## Verification (final sequence, run once each in this order)

Full stdout/stderr for each command was captured in the session; the table
records the decisive output lines and exit codes.

| # | Command | Result | Exit |
|---|---|---|---|
| 1 | `npm run build:test` | clean `dist-test` then `tsc -p tsconfig.test.json`, no diagnostics | 0 |
| 2 | `node --test dist-test/oabc-scaffold-apply.test.js` | 27 tests, 27 pass, 0 fail, 0 skipped, 5007.8652 ms | 0 |
| 3 | `npm run build` | `production artifact check OK` | 0 |
| 4 | `npm pack --dry-run` | `production package check OK (64 entries: 28 dist, 26 public, 6 scripts, 4 root)`; 64 files; includes `dist/oabc-scaffold-ignore-git.js` (15.2 kB) | 0 |
| 5 | `git diff --check 8a1f7ce` | no whitespace errors; only two LF→CRLF working-copy warnings (`oabc-scaffold-apply.ts`, `.test.ts`) | 0 |
| 6 | `npm test` | 526 tests, 525 pass, 0 fail, 1 skipped, 14722.4928 ms | 0 |

The single skip in the fresh full run is:

- Name: `verification rejects a symlinked manifest.sha256`
- File: `src/oabc-backup.test.ts` (compiled `dist-test/oabc-backup.test.js`)
- Reason: `link creation unavailable: EPERM`

No command was rerun and no transient failure occurred in this round's final
sequence. (`build:test` also ran during development before this sequence; one
such run failed with a TypeScript literal-widening error in the new test helper,
which was corrected before the recorded run. That was a development iteration,
not a rerun of the recorded sequence.) The earlier round's transient
`settings.lock` EPERM did not recur;
`Blocker 3: settings.lock recovers from a killed owner while respecting a live
lock owner` passed (652.4046 ms).

## Changed files

- `src/oabc-scaffold-apply.ts` — typed `cleanup-failed` failure and runtime
  failure-shape validation.
- `src/oabc-scaffold-apply.test.ts` — six new verifier isolation/cleanup tests.
- `src/oabc-scaffold-ignore-git.ts` (new in the round-1 working tree) —
  allowlisted environment, strict proof parsing, typed cleanup contract.
- `scripts/artifact-rules.mjs` — `dist/oabc-scaffold-ignore-git.js` allowlist
  entry (round 1, unchanged).
- `package.json` — `test:oabc-scaffold-apply` and `test:all` registration
  (round 1, unchanged).
- `docs/HANDBOOK.md`, `docs/handbook/setup-run-test-build.md`,
  `.agents/skills/orca-console/SKILL.md` — 14 files / 526 tests.
- `CHUNK-14-REPORT.md` — this report.

## Limits

- Capability remains **OFF** and unwired; the verifier is injected and this
  change adds no runtime path, route, UI, store, live-project effect, network
  call, Git commit/push, merge or dependency.
- Tests are deterministic fixtures and a locally installed Git; they do not
  establish native H04 acceptance, ACL/owner semantics, crash durability or
  concurrency.
- No reviewer report was edited.

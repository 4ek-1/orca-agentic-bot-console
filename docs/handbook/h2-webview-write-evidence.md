# H2 local Tauri/WebView2 test host: profile write evidence (item 283)

This note records the write evidence for the OABC/Legacy surfaces that runs on
top of the H1 test host (`docs/handbook/h1-webview-test-host.md`). It is a local
test host only: nothing is installed, the release config is not edited, and every
data path points at a synthetic fixture. The base is `a1f08e6` (the G2 follow-up
merge). G2 being merged does not make this a pilot or release build; see
"What this does not cover".

## What runs

The same host, scripts and overlay as H1, plus:

- `tools/h1-orca-cli-probe.mjs` repeats the server's own `execFile('orca', ...)`
  lookup with a given PATH and reports one JSON line (`reachable`, `code`) that
  echoes the fresh nonce the host writes to its stdin.
- `tools/h1-webview-write-evidence.mjs` drives the live WebView2 window through
  its loopback-only DevTools port with real mouse clicks and typed text. It
  performs Save, Activate, Delete and a stale write, and asserts the synthetic
  files in DATA_DIR on disk. Its `--phase restart` mode re-attaches after the
  app restarts and asserts the persisted profile and selection.
- `tools/h1-test-host.ps1 -WriteEvidence` runs the read evidence, then the write
  evidence, stops the app through the shell exit path, relaunches the built app
  against the same DATA_DIR, runs the restart evidence, and stops it again.

```powershell
npm run build
pwsh -File tools/h1-test-host.ps1 -EvidenceDir <evidence-folder> -WriteEvidence
```

`-SelfTestOrcaCliProbe` is the legacy proof knob for step 1: it probes the
caller's real PATH and exits `1` when the CLI is reachable, exactly as a leaked
run would. `-SelfTestGuards` is the current control: it exercises every
fail-closed guard (CLI gate, caller preload environment, relative PATH, CDP
ownership, delete evidence, report completeness) without building or launching
anything, and exits `0` only when every guard refuses its broken input.

## Step 1: the real Orca CLI is unreachable

`src/adapters/orca-cli.ts` resolves `orca` through the OS lookup (`execFile`), so
PATH is the only lookup the server uses for that CLI; there is no embedded path
or second resolver. Before the build, the host now:

1. drops every PATH entry that contains `orca.exe`, `orca.cmd`, `orca.bat`,
   `orca.com` or `orca.ps1`;
2. drops every empty, relative and drive-relative PATH entry, because a relative
   entry resolves against the child's working directory and the backend runs
   with the repository root as its working directory, not the caller's;
3. removes `NODE_OPTIONS`, `NODE_PATH` and `NODE_REPL_EXTERNAL_MODULE` from the
   host environment and from the probe's own child environment, so a caller's
   Node preload/loader cannot run before any entry point in the probe, the
   drivers, the app or the backend; the run fails if any is still set;
4. runs `tools/h1-orca-cli-probe.mjs` with that sanitized PATH from **both** the
   caller's directory and the backend's working directory, using the same Node
   `execFile('orca', ...)` call the server makes;
5. records the `orca-cli-unreachable` check and aborts before starting the build
   unless every probe exits `0` and its stdout carries **exactly one** JSON
   object with a well-formed explicit
   `{"reachable":false,"code":"ENOENT","message":"..."}`, the probe marker and
   the fresh random nonce the host wrote to the probe's stdin (the nonce must
   appear exactly once in the output). Non-object and unparsable stdout lines are
   skipped (accepted residual) and a result line with a duplicate member name is
   not accepted. A reachable CLI, a null or malformed result, a canned result
   from a preload, a probe that did not run, a timeout, any other error code or a
   result that reports `NODE_OPTIONS` present fails the run.

Run 3 removed 2 PATH entries (the installed Orca app's `resources\bin` on this
machine) and the probe answered
`{"reachable":false,"code":"ENOENT","message":"spawn orca ENOENT"}` from both
directories, each echoing a different host-issued nonce. The restart cycle
inherits the same sanitized environment; the host also checks
`restart-child-path-sanitized` and `restart-child-node-preload-cleared` before
relaunching. Every inherited `WEBVIEW2_*` variable is removed before the first
child and only `WEBVIEW2_USER_DATA_FOLDER` (this run's h1test profile) and
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (the loopback debugging port) are set.
The host reads the WebView2 registry policy read-only and stops if a user-data
or browser-folder override applies, and it checks that every path variable
resolves inside `.h1-runtime-<run-id>` before the build and again before the
restart. The restart side adds
`restart-webview2-inherited-variables-cleared`,
`restart-webview2-registry-policy-read-only`,
`restart-webview2-additional-arguments-only-debug-port` and
`restart-synthetic-runtime-paths`.

Proof controls (`-SelfTestGuards`):

| Broken input | Guard result |
|---|---|
| A synthetic `orca.exe` on PATH answers `reachable:true` | gate fails (`selftest-gate-rejects-reachable-cli`) |
| The caller sets `NODE_OPTIONS` to a missing preload | the child environment has no preload variable, the probe runs and echoes the nonce (`selftest-node-preload-env-stripped-from-child`, `selftest-gate-strips-caller-preload`) |
| The same missing preload is forced into the probe (simulated leak) | Node exits `1`, no result, gate fails (`selftest-gate-rejects-probe-that-did-not-run`) |
| A preload prints a well-formed `ENOENT` and exits `0` before the probe entry point, forced into the probe | no nonce, gate fails (`selftest-gate-rejects-forged-enoent-preload`) |
| The same forged preload is set in the caller environment | the sanitized probe runs, the nonce matches and the forged marker is absent (`selftest-gate-accepts-probe-despite-forged-preload`) |
| A benign preload reaches the probe and leaves `NODE_OPTIONS` set | the probe reports `nodeOptionsPresent=true`, gate fails (`selftest-gate-rejects-inherited-preload-that-runs`) |
| A fabricated result with the wrong nonce, two result objects, or a string `reachable` | rejected by the shape guard (`selftest-probe-rejects-forged-nonce`, `selftest-probe-rejects-two-results`, `selftest-probe-rejects-string-reachable`) |
| The same relative PATH (`.`) finds the sentinel from one directory and not the other | before sanitizing the two directories disagree; after dropping `.` both report `ENOENT` (`selftest-relative-path-*`) |
| A foreign loopback HTTP listener on the CDP port | ownership check refuses it (`selftest-foreign-cdp-listener-refused`) |
| An inherited `WEBVIEW2_USER_DATA_FOLDER` / `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` | detected and removed; only the two needed variables remain (`selftest-webview2-inherited-variables-*`, `selftest-webview2-only-needed-variables-set`) |
| A WebView2 policy `UserDataFolder`/`BrowserExecutableFolder` for `*` or an Orca app | refused; an unrelated app passes and an unreadable key fails closed (`selftest-webview2-policy-*`) |
| A decoy `USERPROFILE` outside the synthetic runtime | the resolved-path check fails (`selftest-synthetic-runtime-paths-rejects-decoy`), while an inside path passes |
| A synthetic `backend-stderr.log` present / absent | copied to evidence / reported absent (`selftest-backend-stderr-*`) |

The earlier `-SelfTestOrcaCliProbe` run (evidence `selftest-orca-probe/`) is the
older reachable-CLI proof; it is kept but the guard self-test above is the
current one.

Quota warning attribution: the isolated run's Sunday quota fallback warning that
`orca account list` failed comes from the deterministic fake runner, which
throws `ENOENT` without spawning any process. It is a visible consequence of the
fake provider, not evidence that a real executable lookup happened. The
independent probe is the evidence for native lookup.

Tailscale and Cloudflare stay on the deterministic fake provider
(`ORCA_CONSOLE_DESKTOP_DEV=1`, `ORCA_CONSOLE_REMOTE_ACCESS=fake`). The PATH
filter checks only Orca filenames; it does not prove that the Tailscale or
Cloudflare executables are absent from PATH, so this note makes no such claim.

## Write flows (fix1 run, `h2fix1-2/`, exit `0`)

All steps are real input in the WebView2 window; each result is asserted on the
synthetic files, not only in the page.

| Flow | What the driver did | Disk assertion |
|---|---|---|
| Save | renamed the synthetic profile, clicked Save profile | one file for the id holds the new name; save answered `200` |
| Activate | clicked Use this profile | `active-profile.json` exists with that id; `/api/state` reports the same active id |
| Create | New prompt filled, Create, Save | a new profile file for the new id is written; its actual pathname is captured |
| Delete | clicked Delete and confirmed | the captured pathname is observed **absent** (an invalid or unreadable file at that path would still count as present), the profile directory and `active-profile.json` were present before the delete, and the original profile file is still intact afterwards |
| Conflict | a separate Node HTTP client (not another window) saved `H2 External Write`, then the editor pressed Save with the stale draft | first save answered `409`; notice shows both names (comparison); Keep retains `H2 Conflict Reviewed`; the reviewed write then succeeds; the check asserts the profile contents and a unique id, not a particular filename; selection is still the same profile |

Screenshots: `h2-writes-01-oabc-settings-read-only.png` through
`h2-writes-08-conflict-resolved.png`.

The host does not accept the driver's exit code alone. After each driver it
checks `webview2-write-evidence-complete` / `webview2-restart-evidence-complete`:
the report root must be **one JSON object** (a singleton top-level array is
rejected before any enumeration, never unwrapped), `checks` must be a JSON
array, and no object may repeat a member name (`"ok":false,"ok":true` is
ambiguous and fails). The file must be newer than that driver's start, carry the
expected `phase` as a string, and contain every required named check for that
phase exactly once, each with `ok` the boolean `true`. A report that is `null`,
an array, a number or an empty object fails, as does a removed or duplicated
check, a missing or wrong phase, a stale file, or `ok` written as the string
`"false"`/`"true"` or the number `1`. `-SelfTestGuards` proves each of those
rejections (including the singleton-array and duplicate-member cases) and the
self-test itself fails if a control is accidentally accepted.

OABC surface: the settings page is a preview and exposes no profile write
controls (`#oabcSurface [data-profile]` count is 0, its Save button is disabled
and says it is a preview). Legacy is the surface that owns Save/Activate/Delete,
so the OABC side is recorded as "the action does not exist there", not as an
untested write.

## Restart and normal exit

After the write evidence the host stops the first cycle with `WM_QUIT` to the
verified window thread. The shell's `RunEvent::Exit` stops the backend; the host
checked that both ports were free and no test WebView2 process remained, then
launched `src-tauri\target\debug\orca-console.exe` (same synthetic DATA_DIR, same
synthetic home) in a new kill-on-close job. Before the restart driver attaches,
the host re-runs the same CDP ownership check as cycle one: the listener PID must
be a `msedgewebview2.exe` whose command line carries this run's test profile,
and the listening address must be loopback. A foreign listener is refused
(`selftest-foreign-cdp-listener-refused` proves the check rejects one).

Restart evidence 5/5 (`h2-restart-01-legacy-after-restart.png`): the profile list
has `H2 Conflict Reviewed`, it is still the active selection,
`active-profile.json` still names it, the picker shows the name with the active
marker, and the Legacy editor's Save/Activate/Delete controls are present.

Both cycles ended with the job empty (no app, backend, cargo or WebView2 process),
both ports released, and the runtime folder with its WebView2 profile removed.
"Normal exit" here is the shell exit path (`WM_QUIT` -> `RunEvent::Exit`), the
same path H1 used; the tray-Quit click is still not covered.

## Real app isolation in this run

Before/after comparisons (names, sizes, mtimes only; no file content opened):
the real console folders were unchanged (440 entries before and after), the HKCU
Run key was unchanged (10 entries), and the one pre-existing `orca-console.exe`
process was still alive. No `com.orca.console.h1test` folder leaked into the real
Local/Roaming folders. The test app was never installed, focused, signalled or
stopped; only processes created inside the run's job objects were ever signalled.

The comparison rule is the H1 one: any change in `.orca\console-data` or
`%APPDATA%\com.orca.oabc` fails the run and is never excused; only the real
`%LOCALAPPDATA%\com.orca.oabc\EBWebView` folder may be tolerated, and only
while the owner app is running and the run also proves every WebView2 process it
started used the separate h1test profile. The snapshot cannot attribute a file
to a process, and the owner is not asked to close the app. See
[`h1-webview-test-host.md`](./h1-webview-test-host.md) for the exact rule and its
limit.

## Results, fix round 1 (13 Dec 2026)

- Host checks: **34 passed, 0 failed** (`h2fix1-2/h1-host-summary.json`).
- Read evidence (H1 driver): **16 passed, 0 failed**.
- Write evidence: **17 passed, 0 failed**.
- Restart evidence: **5 passed, 0 failed**.
- Guard self-test: **23 passed, 0 failed** (`h2fix1-selftest-3/`), including the
  preload-failure gate control, the reviewer's two-directory relative-PATH case,
  a refused foreign CDP listener, the delete-path controls, and the removed-check,
  wrong-phase and stale-report completeness controls.

The earlier run 3 (host 31, write 15, restart 5) is kept as supplied evidence. The
fix-round run adds the fail-closed CLI gate, relative-PATH agreement, restart CDP
ownership, delete-path evidence and host-side report completeness. The run 1/run 2
history (driver fixes only) is unchanged.

## Results, fix round 2 (13 Dec 2026)

- Host checks: **36 passed, 0 failed** (`h2fix2-1/h1-host-summary.json`), two more
  than fix round 1: `node-preload-environment-cleared` and
  `restart-child-node-preload-cleared`.
- Read evidence (H1 driver): **16 passed, 0 failed**. Write evidence: **17 passed,
  0 failed**. Restart evidence: **5 passed, 0 failed**.
- Guard self-test: **41 passed, 0 failed** (`h2fix2-selftest-2/`), including the
  new caller-preload, forged-preload, nonce, two-result, string-`reachable`,
  non-object-report, missing-phase, mistyped-`ok`, duplicate-name and
  null-checks controls.
- Mutation controls (`h2fix2-negative-controls.json`, one deliberately broken
  guard per run): every new control was shown failing — provenance removal,
  nonce-count removal, preload stripping removal, object requirement removal,
  boolean-`ok` removal, duplicate detection removal, phase requirement removal,
  and a no-op environment clear in a normal host run.

## Results, step 2 (13 Dec 2026): strict reports and evidence rule

- Full `-WriteEvidence` run (`h2step2-1/`, exit `0`): host checks **38 passed,
  0 failed**; read 16/16, write 17/17, restart 5/5. The restart became healthy;
  the PID-based product fault is fixed separately and this run does not call the
  original reviewer failure fixed (see the H2 diagnosis entry in known-issues).
- Guard self-test (`h2step2-selftest-4/`): **58 passed, 0 failed**. New controls
  reject: a singleton top-level array, root `null`/number/array, `checks` as an
  object or number, duplicate top-level member and duplicate `ok` member names,
  duplicate check names, string/number `ok`, missing/wrong phase, a stale report,
  an empty Node-variable seed, a counted snapshot mismatch, and every branch of
  the real-folder evidence rule.
- The real folders were unchanged in the run (440/440); the owner app was open;
  every test WebView2 process (6 in each cycle) used the h1test profile.
- `npm test`: 1,202 tests, 1,201 passed, 1 skipped, 0 failed, exit `0`
  (`logs/h2-step2-2.log`). `cargo test`: 66 passed, 0 failed, exit `0`
  (`logs/h2-step2-cargo.log`).

## Results, item 283 H2 combine (13 Dec 2026)

After merging the server-lock branch, a full `-WriteEvidence` run
(`H2-evidence/h2combine-1/`, exit `0`) again passed 38/0 with read 16/16,
write 17/17 and restart 5/5; the restart started from a leftover `server.lock`
that the host now records as `marked=true, judgedBy=pipe`. The guard self-test
passed 58/0 and a 3-cycle `-DiagnoseRestart` passed 3/3 in 50 s, with the
`lock-names-current-pid` probe refusing an unmarked own-PID record and
reclaiming a marked one. The acceptance `npm test` run is green (1,212 tests,
1,211 passed, 1 skipped, 0 failed, `logs/h2-combine-3.log`) and `cargo test`
passed 68; two earlier runs on the same code failed only in loaded-machine
legacy-lock timing and every failing test passed alone (see
`ITEM283-H2-COMBINE-REPORT.md`).

## Results, H2 environment fix (13 Dec 2026)

A full `-WriteEvidence` run (`H2-evidence/h2fixenv-3/`, `logs/h2-fix-env-host-3.log`)
passed **46 host checks, 0 failed**, read 16/16, write 17/17 and restart 5/5. All
four pre-launch environment checks and all three restart-side environment checks
passed; the synthetic `backend-stderr.log` (128 bytes) was copied to the evidence
before the runtime folder was removed. The guard self-test passed **70/0**
(`H2-evidence/h2fixenv-selftest-3/`, `logs/h2-fix-env-selftest-3.log`) with the
new broken-input controls listed above. The run had no port or timing clash with
the chunk C tests, left no process or runtime folder, and the owner's real
folders, Run key and running app were unchanged. No product code changed.

## Checks run with this chunk

- `npm test` (default full suite, no overrides, one run): 1202 tests, 1201 passed,
  1 skipped, 0 failed, exit `0`. Full output in `logs/h2-fix2-1.log`.
- `cargo test` in `src-tauri`: 66 passed, 0 failed, exit `0`. Full output in
  `logs/h2-fix2-cargo.log`.

## What this does not cover

- **No product change:** the write evidence exercises the shipped G2 editor; it
  does not add or change product behaviour.
- **Not the tray-Quit click:** shutdown used `WM_QUIT` to the app thread, which
  runs `RunEvent::Exit` and stops the backend. The tray menu item itself was not
  clicked.
- **OABC writes:** the OABC surface has no profile write action in this build, so
  there is nothing to write there; its live snapshot and read-only pages are
  covered by H1.
- **No simultaneous owner-app run:** the real app was not launched next to the
  test host during these runs. The separate identifier/product name is the
  isolation mechanism; the before/after process and folder checks are evidence,
  not a coexistence proof.
- **Revision key:** the revision HMAC key is in memory, so a restart makes every
  captured revision stale by design. The restart evidence reads the saved state
  but does not re-exercise Save/Activate/Delete after the restart; the Chrome
  suites cover the stale-token recovery paths separately.
- **Not tested:** installer/bundle, updater download/install, autostart toggling,
  remote/mobile clients, long soak, performance, and the full theme matrix.
- **Zoom and keyboard limits** are the H1 ones: the 150%/200% frames are an
  emulated viewport reflow, and keyboard events are CDP-injected.
- **Residuals from the review that are documentation-only or out of scope:** the
  first Save HTTP assertion correlates a GET and a POST by URL/method
  independently, so a GET `200` at the same route could satisfy the HTTP part
  (the on-disk assertion is separate protection); the delete/active checks accept
  any valid profile name for the original file rather than a filename pattern;
  the host's real-app before/after comparison is names/sizes/mtimes only, so it
  cannot say which process wrote a WebView2 file (the tolerance also requires the
  separate h1test-profile proof, and the owner is not asked to close the app); the
  probe's stdout parser skips non-object lines, so extra text beside the one real
  result is ignored; required report check names are matched without case
  sensitivity; deliberately forged reports or programs are outside the host's
  scope; and the two Settings screenshots in the older evidence were redacted by
  painting over the absolute fixture paths, which is cosmetic evidence editing,
  not a product change.

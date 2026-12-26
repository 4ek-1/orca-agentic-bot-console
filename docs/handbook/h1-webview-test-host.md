# H1 local Tauri/WebView2 test host (item 283)

This note records the desktop evidence for the OABC/Legacy surfaces on
foundation `8d90ac7` and the later runs. It is a local test host only: nothing is
installed, the release config is not edited, and every data path points at a
synthetic fixture. The read-only evidence is H1; profile write evidence (Save,
Activate, Delete, conflict recovery, restart) is H2 and is recorded in
[`h2-webview-write-evidence.md`](./h2-webview-write-evidence.md).

## What runs

- `src-tauri/tauri.h1test.conf.json` is a test-only Tauri overlay. It changes
  `productName` to `Orca Console H1 Test`, `identifier` to
  `com.orca.console.h1test`, disables bundling, and points the updater at a
  closed loopback endpoint (`http://127.0.0.1:9/...`).
- `tools/h1-test-host.ps1` takes an exclusive worktree lock, builds a new runtime
  folder for that run, starts `cargo tauri dev --no-watch -c tauri.h1test.conf.json`
  inside a Windows Job Object, and runs the checks.
- `tools/h1-webview-evidence.mjs` drives the running WebView2 through its
  loopback-only DevTools port. It only reads the page and sends input; it never
  calls Save, Activate, Delete or a backup route. The H2 write driver
  (`tools/h1-webview-write-evidence.mjs`, `-WriteEvidence`) is the only script
  that performs profile writes, against synthetic fixtures.

Run it from PowerShell (the script never installs packages):

```powershell
npm run build
pwsh -File tools/h1-test-host.ps1 -EvidenceDir <evidence-folder>
```

Optional: `-Port`, `-CdpPort`.

`-WriteEvidence` runs the H2 write/restart evidence. The restart app's own
stdout/stderr (`tauri-restart.log`, `tauri-restart.err.log`) are copied to the
evidence folder before the runtime folder is removed, and the state the restart
starts from is recorded in `restart-preconditions.json` (leftover
`server.lock`/`settings.lock` PID and liveness, whether the record is marked
with `lockVersion`/`lockName`, whether it is judged by the pipe or the legacy
PID, lock-like entries, port listeners). If the restart never becomes healthy,
`restart-failure-capture.json` records the app's exit state, job members and the
same lock state. The shell starts Node with stdout null but pipes its stderr
into the bounded, redacted `<DATA_DIR>/logs/backend-stderr.log`; the host copies
that `backend-stderr.log` into the evidence before deleting the runtime, so the
backend's own error text is preserved. `-DiagnoseRestart`
starts the backend itself for targeted lock and port scenarios and repeats the
quit/restart cycle
(`-DiagnoseCycles`, default 15; `-DiagnoseHealthSeconds`, default 90) without
changing timeouts or forcing an exit. It writes `restart-diagnostic.json` and
captures each cycle's app stdout/stderr. The `lock-names-current-pid` scenario
runs the same synthetic lock through the product: an unmarked record naming the
starting backend's own live PID must be refused, and a marked record naming that
same PID must be reclaimed because the owner pipe decides it.

`-FailAfterStart` throws on purpose right after the app is up. It exists to prove
the cleanup path: the finished run must still leave no test process, no
listening port and no runtime folder. `-HealthTimeoutSeconds` and
`-HealthProbePort` are failure-path knobs: pointing the probe at a closed port
with a short timeout forces the "app is running but never healthy" case.

## Isolation proof recorded by the run

| Concern | Test-host value |
|---|---|
| Installed app | Never installed; `bundle.active` is false and `--no-bundle`/dev is used |
| Windows app identity | `productName` = `Orca Console H1 Test`, `identifier` = `com.orca.console.h1test` (not the real `com.orca.oabc`) |
| DATA_DIR | `<repo>/.h1-runtime-<run-id>/data` via `DATA_DIR` and `ORCA_CONSOLE_DATA_DIR`; the run id is a timestamp plus PID, so every run has its own new folder |
| Synthetic fixtures | `<repo>/.h1-runtime-<run-id>/data/fixtures` — inside DATA_DIR, so `validateAllowedReadPath` accepts them |
| WebView2 profile | `<repo>/.h1-runtime-<run-id>/home/AppData/Local/com.orca.console.h1test` |
| Synthetic home | `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, `HOME`, `HOMEDRIVE`/`HOMEPATH` all point inside `.h1-runtime-<run-id>/home`; `TMPDIR` and `XDG_DATA_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME` are cleared |
| WebView2 environment | Every inherited `WEBVIEW2_*` variable is removed before the first child; only `WEBVIEW2_USER_DATA_FOLDER` (the h1test profile above) and `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (`--remote-debugging-port=<CdpPort>`) are set; `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` stays unset. Caller values are restored afterwards |
| WebView2 registry policy | `HKCU`/`HKLM` `Software\Policies\Microsoft\Edge\WebView2` is read only. A `UserDataFolder` or `BrowserExecutableFolder` value applying to this app stops the run; an unreadable key fails closed; nothing is written |
| Port | `4317` (health/UI) and loopback-only DevTools `9225`; both are checked free before start |
| Updater | Test overlay endpoint on `127.0.0.1:9`; `desktop.autoCheckUpdates` is false |
| Autostart | `desktop.autoStart` is false; the HKCU Run key is snapshotted before and after (entry names plus an "mentions orca" flag, never the values) and must be unchanged |
| Read paths | `optionsPath`, `sundayThresholdsPath`, `sundayLatestReadingPath` point inside `.h1-runtime-<run-id>/data/fixtures` |
| Inherited allowlist | `ORCA_CONSOLE_ALLOWED_READ_ROOTS` is cleared for the run and restored afterwards |
| Orca CLI / tunnels | `ORCA_CONSOLE_DESKTOP_DEV=1` and `ORCA_CONSOLE_REMOTE_ACCESS=fake` force the deterministic fake runner for the server's injected CLI runner (remote access, bot list, quota). The app/backend environment also gets a **PATH without any directory that exposes an `orca` binary**; empty and relative (including drive-relative) PATH entries are dropped too, because a relative entry resolves against the child's own working directory — the backend runs with the repository root as its working directory, not the caller's. `NODE_OPTIONS`, `NODE_PATH` and `NODE_REPL_EXTERNAL_MODULE` are removed from the host environment and from the probe's child, so a caller preload/loader cannot run before the probe, the drivers, the app or the backend; the run fails if one is still set. `tools/h1-orca-cli-probe.mjs` repeats the server's own `execFile('orca', ...)` lookup with that PATH from both the caller's and the backend's working directory; the run fails before the build unless every probe exits `0` and its stdout carries exactly one JSON object with a well-formed explicit `ENOENT` (`reachable=false`, `code=ENOENT`, non-empty message), the probe marker and the fresh nonce the host wrote to the probe's stdin (present exactly once). Non-object and unparsable stdout lines are skipped (accepted residual); a result line with a duplicate member name is not accepted. A reachable CLI, a null/malformed result, a preload's canned result, a probe that did not run, or any other error code fails the run. The PATH filter only checks Orca filenames: it does not prove that the Tailscale or Cloudflare executables are absent from PATH. Those providers stay on the deterministic fake (`ORCA_CONSOLE_REMOTE_ACCESS=fake`), not on a PATH proof. |
| Live-install marker | Not written: explicit `DATA_DIR` plus a debug/dev build keeps the fake provider |

The synthetic `USERPROFILE`/`LOCALAPPDATA` is the key check: `os.homedir()` and
Tauri's app-data resolution both land inside `.h1-runtime-<run-id>`, so an accidental
`~/.orca`, `%LOCALAPPDATA%`, or user-profile read cannot reach owner data. Before
the first child starts, a resolved-path check fails the run when any of the path
variables above (including `WEBVIEW2_USER_DATA_FOLDER`) resolves outside
`.h1-runtime-<run-id>`, and the same check runs again before the restart app. So a
decoy folder in the caller's environment cannot reach the app, backend or WebView2.

Before and after the run the script records, without opening any file content:
the real console folders (names, sizes, mtimes — `.orca/console-data`,
`%LOCALAPPDATA%\com.orca.oabc`, `%APPDATA%\com.orca.oabc`), the HKCU Run
entries (names plus "mentions orca"), and every existing `orca-console.exe`
process (PID, path, start time). It also checks that no `com.orca.console.h1test`
folder leaked into the real `%LOCALAPPDATA%` or `%APPDATA%`.

The folder comparison has two classes (check `real-app-data-unchanged`):

- **`.orca\console-data` and `%APPDATA%\com.orca.oabc`:** any added, removed
  or changed entry fails the run, whether or not the owner app was running. If
  the owner was using the app during the run, the run records that and is
  repeated; it is never excused.
- **Only `%LOCALAPPDATA%\com.orca.oabc\EBWebView`** (the real app's WebView2
  folder): a change is listed by name in the check detail and in
  `isolation-webview2-tolerated-differences.json` and does not fail the run, but
  only while the owner's app is running **and** only when the run also proves
  `test-webview2-processes-use-h1test-profile`: every `msedgewebview2.exe` that
  is a member of this run's job carries the separate h1test profile folder. If
  the owner app is not running, or that proof is missing, a change there fails
  too.

The snapshot compares names/sizes/mtimes only; it cannot tell which process
wrote a file. The owner is not asked to close the app. The evidence rule is a
test-host check for our own mistakes and broken runs, not a defence against a
deliberately forged report or program.

The process baseline requires every `orca-console.exe` process that existed
before the run to still exist afterwards, whatever its path; if one is missing,
`pre-existing-console-processes-alive` fails. Unrelated Node or WebView2 processes
may start or exit freely, and the check does not fail for them. This comparison is
evidence only — it never decides what may be stopped.

### Ports and the CDP listener

Both `4317` and `9225` must be free before `cargo tauri dev` starts; a foreign
listener aborts the run instead of being probed. After start, the script requires
the listener on `9225` to be one of the `msedgewebview2.exe` processes whose
command line carries this run's `.h1-runtime-<run-id>` profile, and the listening address
to be `127.0.0.1`/`::1`. The same ownership check runs again before the restart
driver attaches after the app is relaunched, so a foreign process that acquired
the port between cycles is refused too. The evidence driver attaches only to a
page target under the test base URL; it has no "any page" fallback, so a browser
debugging on the same port is never driven.

### Worktree lock and job ownership

The script opens `.h1-test-host.lock` in the worktree root with `FileShare.None`
before the first mutation and holds that handle through cleanup. A file lock is
machine-wide, so it also excludes an invocation in another Windows session (a
`Local\` named mutex would not). A second invocation exits at once with exit code
`2` and `another H1 test host holds the worktree lock; nothing was changed`: it
creates no evidence folder, no runtime folder, deletes nothing and stops nothing.
If the lock file cannot be opened for another reason the exit code is `3`. The OS
releases the handle when the process ends, so a crash cannot leave a stale guard.

Ownership is by construction, not by inspection:

- `cargo tauri dev` is created **suspended**, assigned to an anonymous Job Object
  with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and only then resumed. No process it
  creates can exist outside that job, so cleanup never has to guess which process
  belongs to the run. If the assignment fails, the script terminates the
  suspended process, checks `TerminateProcess`, waits on the process handle until
  it signals exit and reads its exit code; only then does it close the handles and
  report that the process exited. If the exit cannot be confirmed it keeps the
  handle and says so instead.
- Cleanup posts `WM_QUIT` only through retained kernel identities. It takes the
  job's PID list, calls `OpenProcess` on a member, and confirms with
  `IsProcessInJob` that the handle is really a member of this job; it finds a
  visible top-level window of that process, calls `OpenThread` on the window's
  thread, and confirms with `GetProcessIdOfThread` that the thread still belongs
  to that verified process. The process and thread handles stay open across
  `PostThreadMessage(WM_QUIT)` and are closed only afterwards, so a recycled PID
  or thread ID cannot be addressed. The shell's `RunEvent::Exit` then stops the
  backend and WebView2; the script waits up to 15 s, calls `TerminateJobObject` if
  the job is still not empty, and closes the job handle (kill-on-close is the
  final backstop). If any verification step cannot be confirmed, nothing is
  posted, `TerminateJobObject` ends the job, and `graceful-quit-posted` records
  that the graceful check did not run. A process outside the job is never
  signalled, whatever its name, path, command line, parent or start time; the
  script contains no lookup by any of those.
- Membership is read with `QueryInformationJobObject`. Member PIDs and names are
  written to the evidence folder for reading only; they are not used to decide
  what to stop.

Deletion follows the same rule:

- Every run uses its own new `.h1-runtime-<run-id>` folder, created exclusively
  (`CreateDirectory` fails if the leaf exists — there is no `-Force` and no
  check-then-create window), and removes only that folder, and only after its job
  has no live process. If the folder already exists the run stops before writing
  anything and never reuses it. A pre-existing `.h1-runtime*` folder is never
  deleted; the run reports it and leaves it in place.
- The script never deletes build output. `src-tauri/target` is left in place; the
  person running the host removes it by hand after checking that no build is
  using it.

### Failure path

Everything after the lock runs inside `try/finally`. On any error (health timeout,
missing app window, a failed check, `-FailAfterStart`) the `finally` block stops
only job members: when a member process and its window thread can both be verified
through held handles it posts `WM_QUIT`, otherwise it skips the post and goes
straight to `TerminateJobObject`, waits for the job to report zero live processes,
closes the job handle, verifies the ports are free, compares the before/after
snapshots, writes `h1-host-summary.json` and `h1-test-host.log`, removes this run's
own runtime folder, and restores the caller's environment. If the job cannot be
proven empty, the runtime folder is kept and the job checks stay failed. No other
process is signalled.

The summary records 29 checks for a complete read-only run: `worktree-lock`,
`pre-existing-runtimes-untouched`, `orca-cli-unreachable`,
`webview2-inherited-variables-cleared`, `webview2-registry-policy-read-only`,
`synthetic-runtime-paths-before-first-child`,
`webview2-additional-arguments-only-debug-port`, `ports-free-before-start`,
`cargo-in-job-before-resume`, `startup-health`, `health-loopback`,
`job-members-app-and-backend`, `cdp-listener-is-test-webview2`,
`test-webview2-processes-use-h1test-profile`,
`state-options-loaded`, `state-thresholds-loaded`, `webview2-evidence`,
`graceful-quit-posted`, `job-empty-after-cleanup`, `ports-released`,
`no-test-webview2-process`, `real-app-data-unchanged`,
`pre-existing-console-processes-alive`, `run-key-unchanged`,
`no-leaked-h1test-profile-outside-runtime`, `runtime-folder-cleanup`,
`test-webview2-profile-removed`, `node-preload-environment-cleared` and
`backend-stderr-evidence`. A full
`-WriteEvidence` run records those 29 plus 14 write/restart checks
(`webview2-write-evidence`, `webview2-write-evidence-complete`,
`graceful-quit-posted-first-cycle`, `job-empty-after-cleanup-first-cycle`,
`first-cycle-no-leftover-process-or-listener`, `restart-child-path-sanitized`,
`restart-child-node-preload-cleared`, `restart-app-in-job-before-resume`,
`restart-health`, `restart-job-members-app-and-backend`,
`restart-cdp-listener-is-test-webview2`,
`restart-test-webview2-processes-use-h1test-profile`,
`webview2-restart-evidence`, `webview2-restart-evidence-complete`) plus
`restart-webview2-inherited-variables-cleared`,
`restart-webview2-registry-policy-read-only`,
`restart-webview2-additional-arguments-only-debug-port` and
`restart-synthetic-runtime-paths` and
`restart-preflight-removal-lists-kept-separate`, for 48. Every mode - the normal launch, the
restart, `-SelfTestOrcaCliProbe` and `-SelfTestGuards` - runs the same shared
preflight before its first child, and a failed clearance or resolved-path check
stops the run before any child is created. A
run that stops earlier records only the checks it reached.

Each preflight records the names present immediately before clearance as well
as the names removed. `restart-preflight-removal-lists-kept-separate` compares
both expected sets with the recorded removals by name, checks the first launch's
snapshots remain unchanged, and checks the restart entry is separate. A normal
restart after the first clearance therefore expects an empty Node preload set;
the self-test also supplies a wrong name and requires failure. The complete
summary is constructed by `New-H1HostSummary`, which both the artifact and the
self-test call. Its emitted nested legacy members are checked as JSON arrays
for zero, one and two entries. `-SelfTestGuards` also proves changed first-launch
lists, a merged restart entry, and individually wrong restart sets fail. A
self-test run records `selfTestCallerDecoyTrace` (caller value presence and the
removed variable names only, never the values) separately from the built-in
decoy control.

Each snapshot comparison is independent: a file-metadata mismatch is recorded
as a failed `real-app-data-unchanged` check, and the process and Run-key
snapshots still run (their own failures are recorded separately). Comparison
results are counted (`@(...).Count -eq 0`), never passed as an array to the
boolean `Check` parameter.

Run-key snapshots are captured as arrays. A zero-row snapshot is compared like
any other, and an unreadable before or after snapshot records `run-key-unchanged`
as failed instead of being skipped. Other checks that cannot run are recorded as
failed too: shutdown/post-check exceptions and a failed job cleanup.

## Results, round 4 (13 Dec 2026): restart list expectations and summary guard

The ordinary `-WriteEvidence` H2 run uses the shipped restart path after the
first preflight has cleared Node preload variables. The final summary records
**48 passed, 0 failed**; the restart WebView2 evidence records **5 passed,
0 failed**. The restart removal check passed with its captured empty Node
preload presence set, and cleanup released ports 4317/9225 and removed this
run's synthetic runtime. Full host output is in the external batch log
`chunk3-h2-host.log` and evidence is in `chunk3-h2-normal/`.

`-SelfTestGuards` records **94 passed, 0 failed**. Two mutation runs each
restored the former scalar-producing `if` form at one summary assignment; both
made `selftest-removal-lists-stay-json-arrays` fail (93 passed, 1 failed).
Removing the Unicode-property classification made `G2-SEP fix2` fail in the
Node UI suite. Removing latest-side choice rendering also made that test fail
at the latest-side assertion, and disabling the changed-selection branch made
it fail at the labelled selection assertions. The standard full suite completed with 1,216
tests: 1,215 passed, 1 skipped, 0 failed; the first full run had two stale
selection-sentence assertions and one resume timing failure. The two assertions
were updated for labelled fields, and the resume test passed alone without a
timeout change before the successful full rerun. Full test output is in the
external batch log `chunk3-npm-final.log`.

## Results, round 3 (12 Dec 2026): handle-verified graceful quit

Run on the script revision in this commit (based on `febd175`). Evidence is in
the `round3-*` subfolders of the H1 evidence folder.

Normal run (`round3-normal/`, exit `0`): **21 passed, 0 failed**; WebView2
evidence **16 passed, 0 failed**. The job held the cargo launcher, `cargo-tauri`,
the app, the Node backend and the WebView2 processes. Cleanup recorded
`WM_QUIT posted to window 'Orca Console' on thread <tid> of pid <pid>; process
confirmed in this job by IsProcessInJob, thread confirmed by
GetProcessIdOfThread, both handles held until after the post`, and the job
reported zero live processes on the next poll. Both ports were free, no WebView2
process using the test profile remained, and the runtime folder with its profile
was removed. The real data folders (422 entries before and after), the HKCU Run
key (10 entries) and the pre-existing console process list were unchanged. The
script left `src-tauri/target` in place.

Proof runs:

| Run | Evidence | Result |
| --- | --- | --- |
| Two overlapping runs | `round3-overlap/` | First run exit `0` with 21/0; second started 5 s later exited `2` with `another H1 test host holds the worktree lock; nothing was changed` and created no evidence folder |
| `-FailAfterStart` | `round3-forced-failure/` | Exit `1` with the forced error recorded, 17 passed, 0 failed, job empty, no leftover process, listener or runtime folder; real data, Run key and console processes unchanged |

The exclusive runtime create was probed directly: the first
`CreateDirectoryExclusive` call returned `true`, a second call on the same path
returned `false`, the folder was empty after the second call, and removing it
left nothing behind.

## Results, round 2 (12 Dec 2026): ownership by construction (previous revision)

Run on the script revision based on `634948f`. That revision still had
`-RemoveBuildOutput` and `-KeepRuntime` and picked the graceful window by PID;
both flags and that PID-only selection are gone from the current revision, so the
22-check count and the build-output lines below belong to that earlier revision.
All evidence is in `round2-*` subfolders of the H1 evidence folder.

Normal run (`round2-normal/`, exit `0`): **22 passed, 0 failed**; WebView2
evidence **16 passed, 0 failed**.

- The job held the cargo launcher, `cargo-tauri`, the app, the Node backend, the
  WebView2 processes and the console hosts at the health check
  (`job-members-after-health.json`).
- `WM_QUIT` went to the app's own window (title `Orca Console`) and the job
  reported zero live processes on the next poll; both ports were free, no
  WebView2 process using the test profile remained, and this run's runtime folder
  was removed. `src-tauri/target` was kept because `-RemoveBuildOutput` was not
  passed.
- Real data, the HKCU Run key and the pre-existing console processes were
  unchanged.

Proof runs:

| Run | Evidence | Result |
| --- | --- | --- |
| Two overlapping runs | `round2-overlap/` | First run exit `0` after 72 s with 22/0; second started 5 s later exited `2` after 0.36 s with `another H1 test host holds the worktree lock; nothing was changed` and created no evidence folder |
| Forced health timeout | `round2-health-timeout/` | App built and running as a job member but the probe pointed at closed port 4319 for 60 s: exit `1`, 15 passed, 1 failed (`startup-health`). Cleanup posted `WM_QUIT` to the app window, the job emptied, no app/backend/WebView2 process, no listener and no runtime folder was left |
| `-FailAfterStart` | `round2-forced-failure/` | Exit `1` with the forced error recorded, 18 passed, 0 failed, job empty, no leftover process, port or runtime folder |
| Pre-existing runtime folder and target | `round2-standin-preproof/` | A `.h1-runtime-preproof` folder with a marker file existed before the run and survived with identical content; run used `-RemoveBuildOutput` and kept `src-tauri/target` (4067 files) with `kept: target pre-existed this run`; host 22/0, exit `0` |
| Foreign stand-ins | `round2-standin-preproof/` | A synthetic `orca-console.exe` (in a scratch `src-tauri\target\debug` tree) and a synthetic `node.exe` whose command line names this worktree's `dist\server.js` were alive before, during and after the run with unchanged PID and start time. The host's own `pre-existing-console-processes-alive` counted the `orca-console.exe` stand-in (1 pre-existing console process) and passed |

**The foreign stand-in matches a name and a relative layout, not the absolute
path.** No same-absolute-path coexistence was achieved. A second *live* process
from the test app's own executable path cannot coexist with the run: the app's
single-instance plugin forwards the newer instance and exits it (measured: the
second instance exited within seconds, the first kept the port). A *suspended*
process at that path is no substitute: while suspended the image is not mapped,
so `Win32_Process` reports no executable path, and holding the app image open
makes cargo's relink fail with `Access is denied` (both measured; logs in
`round2-standin-preproof/attempt-1-suspended-image/`). The stand-in used in
`round2-standin-preproof/` is a synthetic `orca-console.exe` in a scratch tree at
a different absolute executable path; it shares the executable name and the
relative `src-tauri\target\debug` shape only. What that run proves is therefore
name/layout equality plus the source audit
(`round2-standin-preproof/source-audit.txt`) showing the script has no code that
selects a process by executable path, name, command line, parent or start time —
not that a foreign process at the test app's exact path was left alone.

## Results, round 1 (12 Dec 2026, base `8d90ac7`, previous script revision)

These are the surface/WebView2 results from the previous revision; they are kept
for the UI evidence only. The process-ownership code they ran under (parent-chain
walk, exe-path and start-time matching, named mutex guard) has since been removed.

This is the round-1 normal run; its logs and snapshots are in the
`normal-run-round1` subfolder of the H1 evidence folder.

Host checks: 20 passed, 0 failed.

- startup: `GET http://127.0.0.1:4317/api/health` returned
  `{"ok":true,"version":"2.0.0","mode":"off","port":4317,"bindHost":"127.0.0.1"}`
  with a loopback-only listener.
- fixtures: `/api/state` reported an empty `optionsError` and one synthetic
  department from `departments.json`. `quota.thresholdsLoaded = true` proves the
  synthetic thresholds file was read, but the gate numbers shown are the
  quota-policy defaults (`src/adapters/quota.ts`; this run displayed
  `highFiveHour` 50 and `maxCacheAgeMinutes` 15), not the fixture's
  `highFiveHour` 80 or `maxCacheAgeMinutes` 30. The synthetic reading has no
  providers, so quota stayed `unavailable` with a "reading stale" error and no
  units; the run does not claim a usable quota reading.
- process shape: the Node backend was a child of the test shell; WebView2 ran
  with `--user-data-dir` inside the run's runtime folder; the CDP listener PID
  belonged to that WebView2 group.
- clean shutdown: the shell event loop was exited with `WM_QUIT` (the app's
  `RunEvent::Exit` path); the backend, WebView2 children and both listener ports
  were gone afterwards, with no test process left.
- real data: the snapshotted real folders were identical before and after; no
  real-app process disappeared; the HKCU Run key was unchanged and no
  `com.orca.console.h1test` folder appeared in the real Local/Roaming folders.

WebView2 evidence: 16 passed, 0 failed.

- OABC surface loaded in WebView2 (EN then TH), Legacy surface loaded (EN then
  TH), and the EN/TH control changed the rendered language.
- The Legacy surface's own `window.OrcaApp.state` showed the fixture department and
  `quota.thresholdsLoaded = true`; the OABC surface's live snapshot
  (`/api/oabc/snapshot`) loaded.
- `Tab` and `Shift+Tab` key events injected through CDP moved focus through the
  OABC surface; `Tab` moved focus through the Legacy surface.
- 100% screenshots were captured from the live window. The 150% and 200% frames
  are **emulated**: the CSS viewport was resized to the geometry a real 200%
  browser zoom gives at the measured base size (half width, half height) with
  device scale factor 2, then measured (`innerWidth`/`innerHeight` halved,
  `devicePixelRatio` 2) and captured. This reflows the layout, unlike page-scale
  magnification. It is not produced by a real browser-zoom shortcut.
- The CDP network log recorded zero non-GET requests and zero profile
  Save/Activate/Delete calls during the run.

Screenshots and raw logs live outside the repository in the H1 evidence folder
for this item (`01-oabc-en-100.png` through `07-oabc-emulated-200-reflow.png`,
`h1-webview-evidence.json`, `h1-host-summary.json`, isolation snapshots, and the
tauri/dev log files).

### Failure, overlap and timeout proofs (round 1, previous revision)

The earlier `-FailAfterStart` run (previous script revision) exited `1` with
`error = "forced failure (cleanup proof): -FailAfterStart was passed"` and its
`finally` block passed every cleanup check: the app exited after `WM_QUIT`, the
recorded backend and cargo PIDs were gone, no `orca-console.exe` from this
worktree and no WebView2 using the H1 profile remained, both ports were free (no
`LISTEN`), the real folders, Run key and real-app process list were unchanged,
and the runtime folder was removed. Its summary and log are in
`forced-failure/`. These round-1 runs used the removed parent-chain and
exe-path ownership code; the round-2 table above supersedes them.

**Overlapping invocations.** While the first invocation was compiling, a second
invocation was started with a separate evidence folder. The second exited `2`
after 0.29 s with `another H1 test host holds the worktree guard; nothing was
changed`, and its evidence folder was not created. The first invocation then
completed normally: host checks 20/0, WebView2 evidence 16/0, no runtime folder
left and `src-tauri/target` kept. The result is recorded in
`overlap-proof/` (`overlap-result.json`, both stdout/stderr logs and the first
run's full evidence).

**Health timeout before the app is recorded.** A temporary copy of the script in
`tools/` pointed the health wait at closed loopback port `4319` and cut it to 60
seconds (the copy was deleted afterwards). The app was built and running but
never healthy. The run exited `1` with `startup-health` failed (13 passed, 1
failed), then found the app as a descendant of the recorded cargo PID, stopped
it with `WM_QUIT`, and passed `stopped-unrecorded-app-by-path`, the process,
port, WebView2 and runtime checks, and the real-data/process/Run-key
comparisons. No `orca-console.exe`, test backend, listener or runtime folder
remained. That summary and log are in `health-timeout-proof-round1/`.

## Results, step 2 (13 Dec 2026): strict results and the WebView2 evidence rule

Run on the script revision in this commit (HEAD `fa0f504` plus step 2). Evidence
is in `H2-evidence/h2step2-1/`; the transcript is `logs/h2-step2-1.log`.

- Full `-WriteEvidence` run: exit `0`, host checks **38 passed, 0 failed**
  (`h2step2-1/h1-host-summary.json`). Read evidence 16/16, write evidence 17/17,
  restart evidence 5/5. The restart became healthy in this run; the PID-based
  product fault described in the H2 diagnosis is fixed separately (the original
  reviewer failure is not proven to be that fault), and this run does not call
  that failure fixed.
- Guard self-test: **58 passed, 0 failed** (`h2step2-selftest-4/`, run with
  `-SelfTestReportDir` pointing at the full run's reports). Every new control was
  shown rejecting its broken input: a singleton top-level array, a root null /
  number / empty array, `checks` as an object or number, duplicate top-level and
  `ok` member names, duplicate check names, string/number `ok`, missing/wrong
  phase, stale report, an empty Node variable seed, a changed file (counted, not
  thrown), and each evidence-rule branch (console-data change, Roaming change,
  Local non-WebView2 change, WebView2 change with the owner app closed, and
  WebView2 change without the h1test proof all fail; WebView2 change with the
  owner app running plus the proof is tolerated and named).
- In this run the real folders were unchanged (440 before / 440 after), the owner
  app was running, every test WebView2 process carried the h1test profile, and
  the HKCU Run key (10 entries) and the pre-existing console process were
  unchanged.
- `npm test` once: 1,202 tests, 1,201 passed, 1 skipped, 0 failed, exit `0`
  (`logs/h2-step2-2.log`). `cargo test`: 66 passed, 0 failed, exit `0`
  (`logs/h2-step2-cargo.log`).

## Results, item 283 H2 combine (13 Dec 2026)

The server-lock branch (`item-190-p1-foundation`, `4a3adf0`) is merged into this
worktree. Evidence is in `H2-evidence/h2combine-1/`,
`H2-evidence/h2combine-selftest-1/` and `H2-evidence/h2combine-diag-1/`;
transcripts are `logs/h2-combine-host-1.log`, `logs/h2-combine-selftest-1.log`
and `logs/h2-combine-diag-1.log`.

- Full `-WriteEvidence` run: exit `0`, **38 passed, 0 failed**; read 16/16,
  write 17/17, restart 5/5. The restart precondition record now reports the
  leftover `server.lock` as `marked=true, judgedBy=pipe` with its named PID
  already dead, and the restarted backend got a different PID.
- Guard self-test: **58 passed, 0 failed**, run against that full run's reports.
- A 3-cycle `-DiagnoseRestart` finished in 50 s (well under the 5-minute
  diagnostic limit): 3/3 healthy restarts without a forced quit, and the
  `lock-names-current-pid` probe printed `REFUSED_SELF_PID_LOCK` for an older
  unmarked record and `ACQUIRED_MARKED_SELF_PID_LOCK` for a marked one, so the
  lock fix is proved from the product path. Both a fresh and an aged malformed
  record failed closed.
- `npm test` is timing-sensitive on a loaded machine: two runs on this same
  code failed only in `store.test.js` legacy-lock timing (the 3 s process
  creation-time query and the live-owner wait); both failing tests passed alone
  in 2.6 s and 13 s. The acceptance run passed: **1,212 tests, 1,211 passed,
  1 skipped, 0 failed**, exit `0` (`logs/h2-combine-3.log`; the two red runs are
  `logs/h2-combine-1.log` and `logs/h2-combine-2.log`). `cargo test`: 68
  passed, 0 failed (`logs/h2-combine-cargo-1.log`).

## Results, item 283 H2 env fix (13 Dec 2026)

Evidence is in `H2-evidence/h2fixenv-3/`; transcripts are
`logs/h2-fix-env-host-3.log` and `logs/h2-fix-env-selftest-3.log`.

- Full `-WriteEvidence` run: exit `0`, **46 passed, 0 failed**; read 16/16,
  write 17/17, restart 5/5. `webview2-inherited-variables-cleared`,
  `webview2-registry-policy-read-only`, `synthetic-runtime-paths-before-first-child`
  and `webview2-additional-arguments-only-debug-port` passed before the build;
  the three restart-side environment checks passed before the restart app.
  `backend-stderr-evidence` recorded the synthetic `backend-stderr.log`
  (128 bytes) copied before the runtime was removed.
- Guard self-test: **70 passed, 0 failed**. New controls proved the broken input
  is rejected: WebView2 variables inherited and then really removed, only the
  two needed values set, a policy `UserDataFolder`/`BrowserExecutableFolder`
  override refused while an unrelated app and an unreadable key behave as
  specified, a decoy folder outside the runtime rejected while an inside path is
  accepted, and the backend-stderr copy plus its absent case.
- The run had no port or timing clash with another maker's chunk C tests. The
  owner app stayed running and untouched; the real console folders (440
  entries), HKCU Run key (10 entries) and the one pre-existing console process
  were unchanged, both cycles ended with an empty job, both ports were released,
  and the runtime folder and h1test profile were removed. The worktree lock was
  released and no `.h1-runtime*` folder was left.

## Accepted residuals (item 283, last H1 review)

- Folder swap: cleanup trusts the "this run created it" flag and the runtime path, not the folder identity. If something moves the run's runtime folder away and puts another folder at the same path while the run is in progress, cleanup deletes the new folder.
- Zero ID sentinel: the process/thread ID comparison does not explicitly reject 0 (the failure value) from both ID getters.
- ~~The real `orca` CLI is still reachable through the ordinary `PATH`.~~ Closed in H2: the app/backend PATH drops every entry that exposes an `orca` binary, and the probe fails the run if the CLI is still reachable (see the H2 note).
- Probe stdout acceptance is looser than "exactly one object": the host skips
  non-object and unparsable lines, so extra text/number/array lines next to the
  real probe result are ignored. The nonce-proven result still has to be the only
  JSON object.
- Required report check names are matched without case sensitivity, so a check
  written `ONE` satisfies the required name `one` (the producers currently agree
  on spelling).
- Save HTTP correlation remains weaker than its label: a GET status and a POST
  request can be matched independently by URL; the on-disk assertion is separate.
- The before/after folder snapshot compares names/sizes/mtimes only, so it cannot
  attribute a WebView2 change to a process; the tolerance therefore rests on the
  separate proof that every test WebView2 process used the h1test folder. A
  deliberately forged report or program is outside the host's scope.

## What this does not cover

- **Writes:** the H1 driver did not write. Save, Activate, Delete, the stale-write
  409/comparison/Keep/reviewed-write path and an app restart are covered by H2
  (`h2-webview-write-evidence.md`) on the G2 editor; the older G2 gap note is out
  of date because G2 is merged in the base H2 runs on.
- **No tray-Quit path:** shutdown used `WM_QUIT` to the app thread, not the
  tray menu item. It still exercises the shell's `RunEvent::Exit` backend
  stop, but the tray click itself is not covered.
- **Zoom is emulated:** the shipped shell uses wry's default
  `zoom_hotkeys_enabled = false` and has no zoom UI, so no real browser-zoom
  level was measured. The 150%/200% frames are a reflowed emulated viewport,
  labelled as such. `Ctrl+Plus` itself is not measurable through CDP; the
  statement that it does nothing comes from the wry source, not from a probe.
- **Keyboard input is CDP-injected:** `Tab`/`Shift+Tab` were sent through
  `Input.dispatchKeyEvent`, not as OS-level keyboard input, and only those two
  keys were tested. Enter, Space and Escape were not exercised.
- **Options/thresholds surface coverage:** the synthetic options and thresholds
  files are asserted on `/api/state` and on the Legacy surface's
  `window.OrcaApp.state`.
  The OABC surface does not render the Sunday options/thresholds files (its home
  and pages read the live `/api/oabc/snapshot` and `quota-policy.json`), so its
  check only proves the live snapshot loaded.
- **No coexistence run:** the step 2 runs took place while the owner's real app was
  already open; the host neither launched, focused, signalled nor stopped it. The
  real-app WebView2 tolerance was not triggered by a real change in that run (the
  snapshot was unchanged); its branches are proved by `-SelfTestGuards` with
  synthetic snapshots, not by a live owner write.
- **Same absolute executable path:** not proven. A second live instance of the
  test app itself cannot run next to the host (its single-instance plugin
  forwards and exits it), and an exact-path suspended image blocks cargo's relink,
  so the foreign-process proof uses a synthetic `orca-console.exe`/`node.exe` pair
  at a different absolute path as described above. That proves matching names and
  relative layout, not same-path coexistence. Real PID or thread-ID reuse was not
  reproduced; the current graceful code holds the process and thread handles and
  verifies membership/ownership before posting, so it does not address a recycled
  ID by number alone.
- **Not tested:** installer/bundle, updater download/install, autostart
  toggling, remote/mobile clients, long soak or performance, and the full theme
  matrix.
- The first cargo/dev build can take minutes; the script waits up to 15 minutes
  for health by default. Build output stays in `<repo>/src-tauri/target`; the
  script never deletes it, so remove it by hand after checking that no build is
  using it.

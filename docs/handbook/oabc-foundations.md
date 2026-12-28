# OABC P1 foundation APIs — path guard, git guard, locks, flags, operations, backups

Index: [`docs/HANDBOOK.md`](../HANDBOOK.md) · Architecture: [`architecture.md`](./architecture.md)

สถานะ: **P1 foundation APIs ถูกเรียกโดย B2 backend และ Part F UI แล้ว** — path guard/git guard/locks/flags/backup/
retention/restore ถูกใช้ผ่าน B2 write, backup settings, scheduler, notification, retention runtime และ
HTTP routes ใน `src/oabc-write-routes.ts`/`src/routes.ts` (46 routes) และถูกผูกกับ UI ใน legacy Settings
(`public/components/settings-panel.js`/`public/app.js`, item 389 + item 391) (feature flags ทั้ง 11 ตัวยัง default OFF;
Windows notification switch ถูกบันทึกผ่าน `backup.notifyWindowsOnFailure` แล้ว แต่ native OS toast delivery ยังไม่ผูก).
`src/adapters/quota.ts` และ quota-check ที่ใช้งานจริงไม่ถูกแก้.
รายละเอียด scheduler/settings/state/route และข้อจำกัดที่เหลือของ B2 อยู่ใน
[`architecture.md`](./architecture.md) และ [`known-issues.md`](./known-issues.md).

**ขอบเขตแพลตฟอร์ม:** รุ่นนี้รองรับเฉพาะ Windows เท่านั้น; Linux และ Android **ยังไม่ได้ทดสอบและ
ไม่รองรับในรุ่นนี้**. คำอธิบาย `O_TMPFILE`/`linkat`/POSIX ด้านล่างเป็นสัญญาของโค้ด ไม่ใช่หลักฐานว่า
แพลตฟอร์มเหล่านั้นผ่านการทดสอบหรือพร้อมใช้งาน.

ที่มา: item 190 (OABC) P1 Tuesday. ไฟล์ที่เพิ่มในชุดนี้:

| ไฟล์ | หน้าที่ |
|---|---|
| `src/oabc-path-guard.ts` | ตรวจ path ในเครื่องแบบ fail-closed ก่อน I/O (approved roots, protected roots, links, hardlinks, alias) |
| `src/oabc-git-guard.ts` | ตรวจ structured Git operation และกัน `git clean -x`/`-X` ใน scope ที่ทับ backup root |
| `src/oabc-locks.ts` | cross-process lock + scheduler lock พร้อม stale recovery ที่ปลอดภัย |
| `src/oabc-feature-flags.ts` | closed catalog ของ feature flags ใหม่ ค่าเริ่มต้น OFF ทั้งหมด |
| `src/oabc-operations.ts` | typed operation registry แบบ default-deny (ไม่มี raw path/shell) |
| `src/oabc-backup.ts` | schema-1 backup manifest + canonical `manifest.sha256`, allowlisted content filter และ staged same-volume snapshot writer (B2 ใช้ `createBotBackupPack`/`createBotTouchedPack` แล้ว; `validateBackupRoot` ตรวจ path/root/protected roots แล้วเรียก `src/oabc-backup-acl.ts` ซึ่งบังคับ fixed local NTFS และ complete protected-root set; capability ใช้ได้เฉพาะ exact object ที่ลงทะเบียนใน unexported in-process WeakSet และหมดอายุใน 5 นาที; `publishFence` ตรวจ B2 lease ก่อน/หลัง rename) |
| `src/oabc-backup-acl.ts` | backup-root location boundary: ตรวจว่า root เป็น plain local directory บน fixed local NTFS (ปฏิเสธ UNC, mapped/network/subst, removable และ volume root) และไม่ทับ protected-root set ที่ครบ (`botHomes`, `install`, `sharedOrSynced`, `checkout`); ไม่มี caller ACL inspector/signer/key/override; คืน `acl-capability-unavailable` เมื่อตรวจไม่ได้ |
| `src/oabc-backup-retention.ts` | pure retention policy/planner: ตรวจ verified manifest, timezone/cadence, protection markers และคืน candidate/reason โดยไม่ลบไฟล์ (B2 runtime prune/cleaner อยู่ใน `src/oabc-backup-retention-run.ts` และเรียก planner นี้) |
| `src/oabc-backup-restore.ts` | pure verified restore planner: full/partial scope, destination mapping, exact inventory, absent markers และ typed transaction/result contracts (ไม่ mutate filesystem; B2 write/recovery routes เรียก planner นี้ผ่าน `oabc-write-routes.ts`/`oabc-bot-recovery.ts`) |
| `src/oabc-backup-test-support.ts` | test-only (dist-test) in-memory ACL-module stub + I/O fault injector (ไม่มี key/signature); exclude จาก production build/npm pack/Tauri |
| `src/oabc-foundations.test.ts` | unit/fixture tests 63 เคส (รันแยกด้วย `npm run test:oabc-foundations`; ดูหมายเหตุ flake ใน `setup-run-test-build.md`) |
| `src/oabc-backup.test.ts` | unit/fixture tests 48 เคส (รันแยกด้วย `npm run test:oabc-backup`) |
| `src/oabc-backup-retention.test.ts` | retention tests 31 เคส (approval timestamps, future-dated, protection, timezone, windows, ties, corrupt manifests, astronomical year 0000/0001 และ expanded local year 10000) |
| `src/oabc-backup-restore.test.ts` | restore tests 40 เคส (inventory, archive incl. NFKC-aliased archive extensions ทั้ง source/destination/markers รวม archive-named source marker ที่ถูก map ไป safe destination, scope, alias-aware mapping/destination, protected paths incl. NFKC-aliased source/destination/markers, absent markers incl. include-only partial filtering และ case/NFKC alias, length-changing NFKC file/marker mapping, volume root) |
| `src-tauri/src/oabc_file_swap.rs` | narrow Windows child helper for `ReplaceFileW` / `MoveFileExW` only (raw result, path checks; เรียกผ่าน `ORCA_CONSOLE_OABC_SWAP_HELPER` โดย B2 writer/recovery หลังตรวจ SHA-256 pin, flags default OFF) |

### Native Windows file swap helper

`src-tauri/src/oabc_file_swap.rs` is the private child command
`orca-console.exe --oabc-file-swap <absolute-root>`; the desktop shell exports
its own executable path as `ORCA_CONSOLE_OABC_SWAP_HELPER` from
`server_manager::spawn_server`. One JSON request is read from stdin (maximum
64 KiB) and one JSON reply is printed to stdout. Unknown request fields are
rejected.

- `{"op":"swap","target":"...","stage":"...","kept":"..."}` calls
  `ReplaceFileW(target, stage, kept, 0, null, null)`.
- `{"op":"move","source":"...","destination":"..."}` calls
  `MoveFileExW(source, destination, 0)`.

All three or two names are `/`-separated components relative to the root.
The reply is `{"kind":"called","raw":<Win32 BOOL>,"last_error":<code|null>}`
(raw call result and immediate error code, with no outcome, delete, rollback or
hash decision in the helper) or `{"kind":"rejected","reason":"..."}` when path
validation refuses before the call. Exit status is 1 for missing root,
oversized or unreadable stdin and invalid JSON; a parsed request that produces
a reply exits 0. The server reads the files back and decides done / untouched /
conflict itself; B2 writer/recovery invokes the helper through
`ORCA_CONSOLE_OABC_SWAP_HELPER` or, when `OABC_ENABLE_P3_LOCAL=1` and that variable is unset,
auto-resolves `src-tauri/target/release/orca-console.exe` then
`src-tauri/target/debug/orca-console.exe` (regular non-symlink executable), selecting the first
candidate that passes both path trust and SHA-256 pin verification (skipping an unpinned/mismatched
release when debug matches the pin); all write/restore flags stay OFF by default.
The helper must match a SHA-256 pin from `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` or the pin manifest
`oabc-swap-helper-pin.json` at the app root / `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE` (generated by
`scripts/oabc-swap-helper-pin.mjs`; Tauri `beforeBundleCommand` regenerates it from the built release
executable and bundles it as `server/oabc-swap-helper-pin.json`; `scripts/tauri-build.mjs` passes
`--no-binary-patching` so the bundler does not rewrite the executable after that hook, keeping the
packaged executable byte-identical to the pin, and Authenticode signing in `tauri.conf.json`, the
`tauri.windows.conf.json` overlay (including malformed overlays and JSON5/TOML variants such as
`Tauri.windows.toml`) or launcher CLI `--config`/`-c` overrides (including malformed/unreadable override files) is rejected fail-closed because it would rewrite the executable after
the hook). The launcher also rejects Cargo output redirection fail-closed: env names matching
`^CARGO_.*TARGET` (including `CARGO_BUILD_TARGET_DIR`), CLI `--target`/`-t`/`--target-dir`, and
`.cargo/config.toml`/`.cargo/config` in the repo root, `src-tauri/`, every parent directory of
those up to the filesystem root, `CARGO_HOME` or the user cargo home that set `build.target-dir`
or `build.target` (unreadable/invalid config, including duplicate TOML table declarations, also fails closed).
The opt-in strict install check (`ORCA_CONSOLE_OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL=1`)
covers the helper and every ancestor plus the pin manifest and every ancestor, checks all groups
in the current Windows token and broad groups against Allow write ACEs with privileged-owner
validation, and fails closed on non-Windows unless paths are root-owned without write bits.
Write confirm and interrupted recovery preflight the helper path as a regular non-symlink
executable and its pin before creating any checkpoint or marker; a missing/unsafe/not-runnable/
unverified helper fails closed with route reply `409 SWAP_HELPER_UNAVAILABLE` (`reason`
`helper-missing`/`helper-unsafe`/`helper-not-runnable`/`helper-unverified`/`helper-unresponsive`,
the last when an executable passes path validation but fails the protocol probe, outcome
`helper-unavailable`) and zero marker or checkpoint writes.

Before calling Win32, the child validates every component against traversal,
control and Windows-forbidden characters including `~`, trailing dot/space,
reserved device names (including superscript digits), and path aliases between
operands. It walks every ancestor and operand with `symlink_metadata`
immediately before the call, rejecting reparse points; the stage and swap
target must be regular single-link leaves and the kept or move destination
must be absent. Link count and the Win32 volume serial plus file id come from
the same `GetFileInformationByHandle` leaf query, and existing operands with
equal identity are rejected as `same-path` without reopening them. This catches
parent junctions, hard-linked targets and short-name aliases, but the accepted
gap remains: a writer can substitute a pathname between the final check and
the Win32 call, and symbolic links were not exercised in tests. Tests cover
nested swap/undo, create/undo, sharing error 32, late writes through an old
handle, replacement before the call, occupied create destination, a create
race injected after validation against the real native move, parent junction,
hard-linked target, 8.3 short-name alias when the drive creates one, direct
identity comparison, name/alias validation, protocol JSON and dispatch flags
(14 tests).

---

## 1. Path guard (`src/oabc-path-guard.ts`)

### API

```ts
inspectLocalPathSpelling(input): { ok: true; value: { absolutePath, segments } } | PathGuardFailure
resolveLocalRoot(input, { mustExist?, rejectLinkInAncestors?, inspectEntry?, requireNativeInspection? }): LocalRootResult
checkContainedPath(input, policy): PathGuardResult
assertContainedPath(input, policy): PathGuardSuccess          // throws PathGuardError
runGuardedIo(input, policy, action): Promise<T>                // validate แล้วเรียก action ทันที
checkRootSeparation(root, protectedRoots, { inspectEntry?, requireNativeInspection? }): RootSeparationResult
lexicalPathsOverlap(a, b): boolean
```

```ts
interface PathGuardPolicy {
  approvedRoots: string[];          // absolute local roots, ต้องมีอย่างน้อย 1
  protectedRoots?: string[];        // ห้ามอ่าน/เขียน เช่น backup root / install root
  allowMissingLeaf?: boolean;       // อนุญาตให้ leaf ยังไม่มี (สำหรับ create/write) ค่าเริ่มต้น false
  inspectEntry?: (absolutePath, stats: FileStatsLike) => { reparsePoint: boolean; verified?: true };
  requireNativeInspection?: boolean; // Windows strict mode: ต้องมี native inspector; inert บน non-Windows
}
```

`inspectEntry` ที่ตั้งค่าต้องคืน `reparsePoint` เป็น boolean อย่างชัดเจน (และถ้ามี `verified` ต้องเป็น `true`)
เท่านั้น; hook ที่ throw, คืน `void`/ค่าผิดรูป, ไม่มี `reparsePoint` หรือ `verified !== true` จะถูกปฏิเสธเป็น
`reparse-point` แบบ fail closed (ไม่ถือว่า clean). `requireNativeInspection: true` เป็น Windows strict mode:
ทุก existing entry (รวม ancestor และ missing-root path) ต้องมี callable `inspectEntry` มิฉะนั้นปฏิเสธ
`reparse-point`; บน non-Windows flag นี้ไม่มีผล. Production callers ยังไม่เปิด strict mode เพราะยังไม่มี
native inspector และการเปิดจะ fail closed ทุก path บน Windows.

`PathGuardSuccess` คืน `absolutePath` (spelling ที่ตรวจแล้ว), `realPath`, `approvedRoot`,
`relativePath`, `exists`, `isDirectory`. Failure คืน `reason` แบบ stable (ไม่ใส่ path จริงในข้อความ)
เช่น `traversal`, `unc-path`, `device-path`, `ads-stream`, `aliased-spelling`, `short-name`,
`link`, `reparse-point`, `hardlink`, `alias-collision`, `outside-approved-root`,
`protected-scope-overlap`.

### กฎที่บังคับ

- ต้องเป็น absolute local path; ปฏิเสธ relative, UNC (`\\server\...`, `//server/...`) และ
  device path (`\\?\...`, `\\.\...`, `\??\...`)
- ปฏิเสธ `..`, `.` segment, ตัวคั่นซ้ำ, ช่องว่างหัว/ท้าย (ไม่ trim ให้เงียบๆ), NUL/control characters,
  path ยาวเกิน 4096, segment ยาวเกิน 255
- Windows: ปฏิเสธ alternate data stream (`:`), trailing dot/space, reserved device names
  (`CON`, `NUL`, `COM1`…), และ 8.3 short names (`PROGRA~1`)
- approved root ต้องมีจริง เป็น directory ไม่ใช่ link และ **ห้ามอยู่ใต้ symlink/junction/reparse
  ancestor** (ตรวจทุก ancestor ที่มีอยู่, รวมถึงผ่าน `inspectEntry` hook) — alias ไม่ถูก canonicalize
  ให้กลายเป็น root ที่อนุมัติ; root ซ้ำ/alias กันเอง (case/Unicode) ทำให้ policy ถูกปฏิเสธ
  (`duplicate-root-alias`)
- ทุก component ที่มีอยู่ระหว่าง root ถึง target: ปฏิเสธ symlink/junction (`link`) และ reparse point
  ที่ hook ตรวจได้ (`reparse-point`); ไฟล์ปกติที่ `nlink > 1` ถูกปฏิเสธ (`hardlink`)
- ชื่อบนดิสก์ต้องตรงแบบ exact กับ spelling ที่ขอ (ไม่ใช่แค่ case-insensitive ตรงกัน) — กัน
  alias/case collision และ directory ที่มีชื่อชนกันหลัง normalize (`alias-collision`)
- target ต้องไม่อยู่ใน/เท่ากับ protected root; ถ้าเป็น ancestor ของ protected root ก็ถูกปฏิเสธ
  (`protected-scope-overlap`) เพื่อไม่ให้เขียนทับโฟลเดอร์ที่ป้องกันไว้
- `checkRootSeparation` ใช้ตรวจค่าตั้งต้น (เช่น backup root vs install root): เท่ากันหรือบรรจุกัน
  ทั้งสองทางถือว่า overlap; ทั้ง root และ protected root ต้องไม่ถูกเข้าถึงผ่าน link/reparse
  ancestor (ใช้ hook ตัวเดียวกับ path guard ได้)

### การใช้ก่อน I/O

```ts
await runGuardedIo(userPath, policy, async (safe) => {
  // ใช้ safe.realPath เท่านั้น; ห้าม resolve จาก input เดิมอีก
});
```

`runGuardedIo` ตรวจแบบ synchronous แล้วเรียก action ทันทีเพื่อลดช่องว่าง TOCTOU. ข้อจำกัด:
Node ไม่เปิด reparse tag ทุกชนิด — native runner ควรส่ง `inspectEntry` เพิ่ม (contract แบบ fail-closed ข้างต้น);
บน Windows callers ที่ต้องการ strict ตั้ง `requireNativeInspection: true` เพื่อปฏิเสธเมื่อ hook ไม่มี/ใช้ไม่ได้.
และไฟล์อาจถูกสลับหลังตรวจได้ (native runner ควรเปิด handle แล้วตรวจ identity ซ้ำอีกชั้น).

---

## 2. Git guard (`src/oabc-git-guard.ts`)

### API

```ts
interface GitOperationRequest {
  tool: 'git';
  operation: string;                 // รองรับเฉพาะ 'clean'
  cwd: string;
  root?: string;
  pathspecs?: string[];
  flags?: string[];                  // '-fdx' ถูกขยายเป็น ['-f','-d','-x']
}

evaluateGitOperation(request, { backupRoots, managedPolicy? }): GitGuardResult
assertGitOperation(request, options): GitGuardSuccess              // throws GitGuardError
assertManagedCleanup(request, { backupRoots, managedPolicy? }): GitGuardSuccess
DEFAULT_MANAGED_CLEANUP_POLICY  // operations: ['clean'], flags: ['-f','-d','-n','--force','--dry-run']
```

`GitGuardSuccess` คืน `cwd`, `root`, `scope`, `pathspecs`, normalized `flags`, `dryRun`,
`ignoredCleanup` และ `execution` (`{ file: 'git', args, cwd }`) ซึ่งเป็น executable/arguments/cwd
ชุดเดียวกับที่ตรวจแล้ว — executor ต้องใช้ `execution` ตรงๆ ห้ามประกอบคำสั่งใหม่จาก input.
Failure คืน `reason` + `detail` (เป็น path-guard reason code เท่านั้น ไม่มี path จริง).

### กฎที่บังคับ

- รับเฉพาะ **structured object** ที่มี key `tool/operation/cwd/root/pathspecs/flags`; key อื่น
  (เช่น `command`, `argv`, `shell`) ถูกปฏิเสธเป็น `invalid-request`; operation ที่มีช่องว่าง/
  metacharacter เป็น `raw-command`
- flags อนุญาตเฉพาะ `-f`, `-d`, `-n`, `-x`, `-X`, `--force`, `--dry-run`; flag อื่นหรือ flag
  ที่มีช่องว่าง/metacharacter ถูกปฏิเสธ
- `cwd` ต้องเป็น directory จริง, spelling leaf ตรงบนดิสก์; root ต้อง resolve ได้ (ระบุมา หรือ
  เดินขึ้นไปหา `.git`) และต้องมี `cwd` อยู่ข้างใน; `.git` ต้องไม่ใช่ link
- pathspec ต้องเป็น relative literal ที่มีอยู่จริง, ไม่มี `..`, absolute, drive, ADS, glob
  (`*?[]`), หรือ link/hardlink; **resolve เทียบกับ `cwd` จริงของ process** (ไม่ใช่ worktree root)
  เหมือนที่ Git ทำ — request ด้วย `cwd` = `repo/sub` และ pathspec `backups` ตรวจ `repo/sub/backups`;
  ต้องอยู่ใต้ worktree root เสมอ; ถ้า resolve ไม่ได้ → `pathspec-unresolved` / `pathspec-escapes-root`
- `execution.args` ใส่ `--` ก่อน pathspec เสมอ เพื่อไม่ให้ pathspec ถูกอ่านเป็น flag
- `backupRoots` **ต้องไม่ว่าง** และทุก root ต้องเป็น local absolute ที่ปลอดภัย (ปฏิเสธ UNC/
  device/reparse ใน ancestors) มิฉะนั้น fail closed `backup-roots-unresolved`
- `clean` ที่ scope อยู่ภายใน backup root → บล็อกทุกกรณี
- `clean` ที่มี `-x`/`-X` (เดี่ยวหรือรวม เช่น `-fdx`) และ scope ทับ backup root (root อยู่ข้างใน
  scope, scope อยู่ข้างใน root, หรือเท่ากัน) → `protected-scope-overlap`
- dry-run ที่มี `-x` ใน scope คุ้มครองก็ถูกบล็อก (เข้มกว่า necessary แต่ตั้งใจ)
- Managed cleanup ใช้ allowlist เพิ่ม: operation ต้องอยู่ใน `operations` และทุก flag ต้องอยู่ใน
  `flags`; default policy **ไม่มี `-x`/`-X`** ดังนั้น managed cleanup ลบ ignored files ไม่ได้เลย
  แม้นอก protected scope

### ขอบเขตความรับผิดชอบ

Guard นี้บังคับเฉพาะ process ที่ OABC broker/launcher spawn. Git ที่รันตรงจาก terminal, IDE หรือ
process อื่นอยู่นอกการควบคุมและยังต้องอยู่ใต้กฎกลาง Cleanup / Git (`DESIGN.md` §3, §6). Guard
ไม่ได้รับประกันว่า repo ไม่มี `backups/` ที่ tracked; pre-commit/audit ตาม §6 ยังต้องทำแยก.
broker ต้อง resolve backup roots จากค่าตั้งต้น/ที่ตั้งค่าไว้จริง (อย่า hardcode path ในโค้ด) และ
ปฏิเสธถ้าอ่านค่าไม่ได้.

---

## 3. Process / scheduler lock (`src/oabc-locks.ts`)

### API

```ts
acquireProcessLock({ root, name, kind?, label?, timeoutMs?, pollIntervalMs?,
                     staleGraceMs? }): Promise<AcquireLockResult>
withProcessLock(options, task): Promise<{ ok: true; value } | AcquireLockFailure>
acquireSchedulerLock({ root, cadenceKey, ... }): Promise<AcquireLockResult>
schedulerLockName(cadenceKey): string | null      // 'scheduler-<cadence>'
defaultLockRoot(): string                         // suggestion เท่านั้น
```

**ไม่มี** `platform`/`io`/`now`/`sleep`/`isProcessAlive` ใน public options: production ผูกกับ
filesystem จริง, `process.platform`, `Date.now()` และ process table จริงเสมอ. unknown runtime
property ทุกตัว (รวม field เก่าเหล่านี้) ถูกปฏิเสธด้วย `INVALID_INPUT` **ก่อน** แตะ lock ใด ๆ.

`src/oabc-locks.ts` เป็นโมดูล production เดียว: ไม่มี runtime parameter, ไม่มี exported
runtime/test helper และผูกกับ `node:fs/promises`, `process.platform`, `Date.now()`,
`setTimeout` และ `process.kill` จริงผ่านค่าคงที่ภายในโมดูล.deterministic retry tests ไม่ได้
inject ผ่าน API เลย — test build (`dist-test/`) รัน child process ที่ patch global จริง
(fs/clock/timer/platform) ชั่วคราวแล้วเรียก production module ตัวจริง; production `dist/`
ไม่มี test helper หรือ runtime-taking entry point ใด ๆ (ดู `src/build-artifacts.test.ts`)

Lease มี `lockPath`, `name`, `kind`, `label`, `pid`, `token`, `assertOwned()`, `release()`.
ผลลัพธ์ failure: `INVALID_INPUT`, `LOCKED` (พร้อม `holder`), `LOCK_TIMEOUT`, `WRITE_FAILED`,
`LOCK_UNSAFE` (อ่าน/พิสูจน์ guard หรือ claim ไม่ได้ — fail closed), และ `RELEASE_FAILED`
(cleanup ไม่สมบูรณ์; มี `reason`, `retryable: false`, และ `actionMayHaveRun` เมื่อ task รันแล้ว).

`release()` คืน `{ ok: true }` หรือ `{ ok: false, code: 'NOT_OWNER' | 'RELEASE_FAILED', reason,
retryable: false, cause?, message }` แทน boolean เดิม:
`NOT_OWNER`/`not-owner` เฉพาะเมื่อ lock record **อ่านได้** แล้วหายไปหรือเป็นของเจ้าอื่น;
ถ้า record อ่านไม่ได้ (directory/EACCES/link) จะเป็น `RELEASE_FAILED`/`lock-unreadable`
และไม่ลบหลักฐาน. `withProcessLock` จะไม่คืน `{ ok: true, value }` ถ้า release ไม่สำเร็จ และ
ถ้า task โยน error พร้อมกับ cleanup ล้มเหลว จะ **ไม่ throw task error ธรรมดา** แต่คืน
`RELEASE_FAILED` พร้อม `retryable: false`, `actionMayHaveRun: true` และ `cause` เป็น error เดิม
เพื่อไม่ให้ผู้เรียก retry action ที่อาจเปลี่ยน state ไปแล้ว; ถ้า release สำเร็จจะโยน task error
ตามเดิม.

### ความปลอดภัย

- ไฟล์ `<root>/<name>.lock` เก็บ `{schemaVersion:1, pid, token, kind, label, createdAt}`;
  ไฟล์เป็น mode `0o600` (Windows อาจไม่บังคับ)
- การยึด/ตรวจ/กู้ stale/ปล่อย เกิดใต้ guard file `<lock>.guard` ที่สร้างด้วย `O_EXCL` ชั่วคราว
  และใช้ schema เดียวกับ lock record (pid/token/kind/label/createdAt) ทำให้ guard ที่ยังมีเจ้าของ
  มีชีวิตถูก parse ได้สม่ำเสมอและ **ห้ามกู้ตามอายุ**
- **ทุกการลบ guard** (กู้ stale และ release ของเจ้าของ) ต้องถือ claim file `<lock>.guard.claim`
  ที่สร้างด้วย `O_EXCL` ก่อนเสมอ จึงมีผู้ลบได้ทีละราย; ภายใต้ claim จะอ่าน guard ซ้ำและลบได้เฉพาะ
  เมื่อไบต์ยัง **ตรงกับ record ที่ตัดสินไว้ทุกไบต์** และลบที่ path เดิมโดยตรง (ไม่ rename) —
  เนื่องจาก guard creation ต้องให้ path ว่างและทุก compliant process ลบ guard ได้เฉพาะเมื่อถือ
  claim จึงไม่มีใครติดตั้ง replacement ระหว่างการตรวจกับ unlink ได้
- **claim ห้ามถูกกู้/ลบอัตโนมัติ** แม้เจ้าของ PID จะตาย: ไม่มี compare-and-swap บนไฟล์บนแพลตฟอร์มนี้
  (สองผู้กู้ที่แข่งกันอาจติดตั้ง claim ใหม่แล้วถูกลบโดยอีกฝ่าย) ดังนั้นถ้า claim ตาย/เสียจะ **fail closed**
  (`LOCK_UNSAFE`, reason `stale-claim`/`unreadable-claim`) โดยไม่แตะ guard/claim; recovery path คือให้
  operator ยืนยันว่าไม่มี process ถือ lock อยู่จริง แล้วลบ `<root>/<name>.lock.guard.claim`
  (และ `.guard` ที่ค้างถ้ามี) ด้วยมือ
- **ก่อนสร้าง guard ทุกครั้ง** `withGuard` ต้อง acquire/release claim ให้สำเร็จก่อน (preflight)
  ถ้า claim ถูกถืออยู่จะรอจนครบ deadline; ถ้า claim ตาย/อ่านไม่ได้จะปฏิเสธ acquisition ทันที
  (`LOCK_UNSAFE`) เพื่อไม่ให้เกิด lease ที่ guard ของมันจะปล่อยไม่ได้
- release ที่หา claim ไม่ได้ (ถูกถืออยู่เกิน deadline หรือพิสูจน์ไม่ได้) จะ **ไม่สร้าง/ไม่ลบ guard**
  และคืน `RELEASE_FAILED` (`claim-contended`/`claim-unprovable`); lock record ยังคงอยู่ ไม่ใช่
  รายงานว่าปล่อยสำเร็จ
- **เวลาที่ release ใช้ได้** เท่ากับ `timeoutMs` ที่ใช้ตอน acquire แต่ไม่ต่ำกว่า 1 วินาที และไม่มีคิวรับประกันลำดับ:
  ถ้ามีผู้รอวนถามถี่มาก (หรือผู้เรียกใหม่ราว 20 ครั้งต่อวินาที) release อาจแย่ง claim ไม่ทันและ lock จะค้างจนกว่า
  process นั้นจบ ผู้เรียกจริงทุกตัวในแอปใช้ `timeoutMs: 0` คือลองครั้งเดียวไม่วนรอ จำลองที่ 4 ครั้งต่อวินาที
  บนดิสก์ที่ช้าแล้วปล่อยได้ทุกครั้ง · โค้ดใหม่ที่จะให้วนรอ lock ต้องให้เวลา release มากพอ หรือเพิ่มคิวก่อน
- lock ของ PID ที่ยังมีชีวิต **ห้ามถูกลบตามอายุ**; กู้ได้เฉพาะเมื่อพิสูจน์ว่า PID ตายแล้ว
  หรือ lock record ที่ **อ่านได้แต่ parse ไม่ได้** และอายุเกิน `staleGraceMs` (ค่าเริ่มต้น 5 วินาที)
- **guard/claim/lock ที่อ่านไม่ได้ (EACCES, EISDIR, symlink หรือ error อื่น) จะ fail closed**
  (`LOCK_UNSAFE`) โดยไม่ลบหลักฐาน; เฉพาะ `ENOENT` ที่ถือเป็น release race และทุก retry loop
  ถูกจำกัดด้วย deadline ของผู้เรียก
- error ที่เป็น **transient I/O ของ Windows** เฉพาะ `EPERM`, `EACCES`, `EBUSY` (delete-pending
  หรือ sharing violation) และเฉพาะบน `process.platform === 'win32'` เท่านั้นที่ถูก retry แบบมี
  ขอบเขต (สูงสุด ~750 ms และไม่เกิน 100 ครั้ง) สำหรับ read/stat/สร้างไฟล์/ลบไฟล์ของตัวเอง;
  `EAGAIN`, `EMFILE`, `ENFILE`, `EIO` และ error อื่น **ไม่ถูก retry**; ถ้ายังค้างจะ fail closed
  ตามเดิม. การ retry ไม่เคยใช้ตัดสิน ownership และไม่ลบไฟล์ที่ยังอ่านไม่ได้
- deterministic retry tests รันใน child process ของ test build (`dist-test/`) โดย patch
  global fs/clock/timer/platform จริงชั่วคราวแล้วเรียก production module: transient หนึ่งครั้ง
  แล้วสำเร็จ, persistent จนหมด budget แล้ว fail closed พร้อมเก็บหลักฐาน, และ
  EIO/EAGAIN/EMFILE/ENFILE หรือ non-Windows ไม่ถูก retry. ไม่มี injection API ใน production;
  การพยายามส่ง field เก่า (`io`/`platform`/`now`/`sleep`/`isProcessAlive`) คืน `INVALID_INPUT`
  ก่อนทำ lock action
- `acquireProcessLock` ส่งต่อ `GuardReleaseError.taskError` เป็น `cause` ในผล `RELEASE_FAILED`
  ของ acquisition ด้วย (`actionMayHaveRun: false` เพราะงานยังไม่เริ่ม) และคง fixture lock/claim/
  guard ที่เป็นหลักฐานไว้
- `release()` ลบเฉพาะเมื่อ bytes ตรงกับ record ของ lease ตัวเอง: record ที่อ่านได้แล้วหายไปหรือ
  เป็นของเจ้าอื่นคืน `NOT_OWNER` (`not-owner`); record ที่อ่านไม่ได้คืน `RELEASE_FAILED`
  (`lock-unreadable`) และคงหลักฐานไว้ (directory/EACCES) โดยไม่วินิจฉัยผิดว่าเสีย ownership
- `withProcessLock` ปล่อย lock ใน `finally` แม้ task โยน error; ถ้า cleanup ล้มเหลวจะคืน
  `RELEASE_FAILED` (`cause` = task error เดิม, `actionMayHaveRun: true`) ไม่ใช่ success และไม่ throw
  task error ธรรมดาที่อาจทำให้ผู้เรียก retry; ถ้า cleanup สำเร็จจะโยน task error ตามเดิม

ข้อจำกัด: PID reuse ทำให้ lock ของ owner ที่ตายแล้วดูเหมือนยังมีชีวิต (จะรอจน timeout แทนการกู้);
process ที่ถูก kill ระหว่างถือ lock ทิ้งไฟล์ไว้ให้ contender ถัดไปกู้; แต่ถ้า crash ระหว่างถือ claim
หรือ claim/guard ไฟล์เสียหาย/อ่านไม่ได้ การกู้จะ fail closed (`LOCK_UNSAFE`) จนกว่า operator จะตรวจ
และลบ claim/guard ด้วยมือ (แลกกับความปลอดภัยของ ownership); release ที่ล้มเหลวไม่ retry อัตโนมัติ
และ lock record อาจค้างจน process เดิมจบ. Transient I/O retry ช่วยลด false fail-closed จาก
Windows delete-pending/AV แต่ถ้า error ค้างเกิน budget จะยัง fail closed (ไม่ลบหลักฐาน) และไม่มี
DACL เฉพาะสำหรับ lock directory (ตาม known issue เดิมเรื่อง named-pipe guard); ยังไม่มี
heartbeat/watchdog.

---

## 4. Feature flags (`src/oabc-feature-flags.ts`)

Closed catalog, **ทุกตัวค่าเริ่มต้น OFF**; โมดูลนี้ไม่มี environment/file input และ `defaultValue` เป็น `false`
ทั้ง 11 ตัว. การอ่าน environment มีเฉพาะ startup entrypoint `src/server.ts` (`applyOabcP3LocalStartupFlags`)
ซึ่งเปิดได้เมื่อ `OABC_ENABLE_P3_LOCAL === '1'` เท่านั้น (ค่า unset/`''`/`'0'`/`'true'`/`'1 '` ฯลฯ คงทุก flag OFF):
เปิดเฉพาะ 8 ตัว `brokerInvoke`, `backupRun`, `backupRestore`, `backupPurge`, `schedulerBackup`,
`profileActivate`, `quotaPolicyWrite`, `rulesApply`; คง `updateInstall` (H-2), `gitManagedCleanup`
และ `projectScaffold` เป็น `false` เสมอ. Startup entrypoint เรียก `setOabcFeatureFlags(...)` ตามค่านี้เท่านั้น:

| Flag | Write | ใช้กับ |
|---|---|---|
| `brokerInvoke` | – | เปิดใช้ tool broker โดยรวม (ต้องเปิดก่อนทุก operation) |
| `backupRun`, `backupRestore`, `backupPurge` | ✓ | งาน backup |
| `schedulerBackup` | ✓ | scheduler ของ backup |
| `gitManagedCleanup` | ✓ | managed git cleanup |
| `profileActivate` | ✓ | เปลี่ยน active profile |
| `quotaPolicyWrite` | ✓ | เขียน `quota-policy.json` |
| `rulesApply` | ✓ | apply rules/templates |
| `projectScaffold` | ✓ | scaffold project |
| `updateInstall` | ✓ | update install/rollback |

API: `createFeatureFlags(overrides?)`, `defaultFeatureFlags()`, `FeatureFlags.isEnabled/assertEnabled/list/
enabledWriteFlags`, `listOabcFeatureFlags()`, `WRITE_CAPABLE_FLAG_IDS`. Unknown flag อ่านเป็น
disabled และ `assertEnabled` โยน `UNKNOWN_FLAG`; override ที่ไม่ใช่ boolean/ไม่รู้จักถูกปฏิเสธ.
`defaultFeatureFlags().enabledWriteFlags()` ต้องเป็น `[]` เสมอ. B2 ใช้ `schedulerBackup`
(settings/status/scheduled slots), `backupRun` (manual retry), `backupRestore`/`rulesApply`
(write/restore/recovery/keep ตาม kind) และ `isOabcSecretApprovalEnabled` (approval route เปิดเมื่อมี
`rulesApply`/`backupRestore`/`backupRun` อย่างใดอย่างหนึ่ง); โดย default ทุก flag ยัง OFF เว้นแต่เริ่ม server ด้วย
`OABC_ENABLE_P3_LOCAL=1` ตามด้านบน.

---

## 5. Operation registry (`src/oabc-operations.ts`)

### API

```ts
new OperationRegistry()
registry.register(definition)        // throws OperationRegistryError
registry.has/get/list()
registry.decide({ id, args }, { flags, ownerPc, transport, confirm? }): OperationDecision
registry.assertAllowed(request, context)   // throws OperationDeniedError
createDefaultOperationRegistry()
OABC_PROPOSED_OPERATIONS
```

`OperationDecision` ที่อนุญาตมี `code: 'ALLOWED'`, `operation`, frozen `normalizedArgs`.
ที่ปฏิเสธมี `code` เช่น `unknown-operation`, `transport-not-allowed`, `broker-disabled`,
`flag-disabled` (พร้อม `flag`), `owner-pc-required`, `confirmation-required`,
`forbidden-argument`, `unexpected-argument`, `missing-argument`, `invalid-argument`.

### Registration rules

- ID ต้องเป็น `lower.dotted` pattern (`profile.activate`), duplicate ไม่ได้
- definition มี key ปิดเท่านั้น (`id/kind/transports/summary/args/requiredFlags/ownerPcOnly/
  confirmation`); ใส่ `handler`/`script`/field แปลกปลอมไม่ได้
- kind: `read`/`write`/`native`/`scheduler`; write-like ต้อง `ownerPcOnly: true` และ
  `confirmation: 'preview' | 'reauth'`; read ต้อง `confirmation: 'none'`
- ทุก operation ต้องมี `brokerInvoke` ใน `requiredFlags`; read มีได้แค่ flag นี้
- args เป็น typed schema ปิด: `id`, `string`, `enum`, `integer`, `boolean`, `idArray`
  **ไม่มี type สำหรับ path**; ชื่อ arg ที่ลงท้าย/ขึ้นต้นด้วย path/file/dir/cwd/root/shell/
  command/argv/env/script/url ถูกปฏิเสธตั้งแต่ registration
- `scheduler` transport ใช้ได้เฉพาะ kind `native`/`scheduler`; kind `scheduler` ใช้ transport นี้ตัวเดียว

### Invocation rules

ทุกข้อต้องผ่าน: operation รู้จัก → request มีแค่ `id`/`args` → transport ตรง → `brokerInvoke` เปิด →
flag เฉพาะ operation เปิดครบ → owner PC (write-like) → confirm (preview/reauth) → args ตรง schema.
args ที่เป็น object/array ซ้อน ถูกปฏิเสธ; string/id ที่มี `/`, `\`, `..` หรือ control characters
ถูกปฏิเสธ; ชื่อ arg ต้องตรงและครบ; unknown key ถูกปฏิเสธ.

`OABC_PROPOSED_OPERATIONS` มี 7 รายการ (`profile.read`, `profile.activate`, `quota.write`,
`backup.run`, `backup.restore`, `git.cleanup`, `scheduler.backup`) — ทุก write-like มี flag
เฉพาะที่ default OFF. **Default registry อนุญาตศูนย์ operation** เพราะ `brokerInvoke` ปิดอยู่.

---

## 6. แนวทางผูกใน P3 (planned; operation registry ยังไม่ผูก — B2 routes ใช้ `runOabcRoute`/`withOabcJobLock` แทน และ flags ยัง default OFF)

> สถานะปัจจุบัน: B2 backend ใช้ `runOabcRoute` (loopback PC-only, JSON content-type, flag allowlist,
> owner reauth + credential recheck ใต้ settings guard) และ `withOabcJobLock` (lock เดียวกับ
> `backup-snapshot` lock ของ B1b) แทน operation registry; ข้อ 1–6 ด้านล่างยังเป็นแผนสำหรับ
> broker/launcher/registry ที่ยังไม่ผูก และไม่ใช่คำอธิบายว่า B2 ไม่มี production route.

1. Route/IPC ต้องระบุ operation ID และเรียก `OperationRegistry.decide` ก่อนทำงาน; ห้ามรับ raw
   path, shell, argv จาก HTTP/WebView
2. Gate เดิมต้องอยู่ครบ: PC-only/loopback, owner session, revision/CAS, preview/confirm;
   `ownerPc` และ `confirm` ต้องมาจากหลักฐานจริง ไม่ใช่ body
3. Broker/launcher ที่ได้ path จาก entity ID ต้องเรียก `runGuardedIo` ทุกครั้งก่อน I/O และใช้
   `checkRootSeparation` ตอนตั้งค่า backup root
4. Git cleanup ต้องเรียก `assertManagedCleanup` ด้วย backup roots ที่ resolve จาก settings/
   `system-root.json`; ถ้าอ่านไม่ได้ให้ fail closed
5. Scheduler/backup entrypoint เดียวใช้ `acquireSchedulerLock` ตาม cadence และ
   `acquireProcessLock` สำหรับ run lock; release ใน `finally`
6. เปิด action ทีละตัวด้วย flag override ที่ owner PC ยืนยันแล้วเท่านั้น และเพิ่ม audit event
   (event ID, actor, operation, status, reason code) โดยไม่บันทึก path/token

---

## 7. Backup manifests และ safe snapshots (`src/oabc-backup.ts`)

B2 backend เรียก modules เหล่านี้แล้วผ่าน `src/oabc-write-routes.ts`/`src/routes.ts` และ
`src/oabc-backup-schedule.ts` (feature flags default OFF; Part F UI ผูกกับ routes เหล่านี้ผ่าน legacy
Settings panel แล้ว รวมทั้ง redacted line diff + truncation flags, `GET /api/oabc/bots`,
`GET /api/oabc/backup/packs` และ `backup.notifyWindowsOnFailure` ที่ persist จริง; Windows native OS toast
delivery ยังไม่ผูก).
ขอบเขตของ §7 คือ schema/hash verification + snapshot creation; retention planner (§8) และ verified
restore planner (§9) ยังเป็น pure modules แยก, ส่วน runtime prune/cleaner อยู่ใน
`src/oabc-backup-retention-run.ts` และ write/recovery transaction อยู่ใน
`src/oabc-bot-write.ts`/`src/oabc-bot-recovery.ts`.

```ts
interface BackupManifest {
  schemaVersion: 1;
  backupId: string;                 // [a-z0-9][a-z0-9._-]{7,63}
  category: BackupCategory;         // daily-bots | pre-change | update | pre-delete | migration | git-bundles
  createdAt: string;                // ISO UTC ที่มี millisecond และลงท้าย Z เท่านั้น
  reason: string;                   // 1..500, ไม่มี control characters
  source: { kind: 'local' | 'imported' | 'mixed' };
  bytes: number;                    // ต้องเท่ากับผลรวม files[].bytes
  files: { path: string; bytes: number; sha256: string }[];
  missingOptional: string[];
  exporterVersion: string;
  consistency: 'stable' | 'partial'; // partial เมื่อ missingOptional ไม่ว่างเท่านั้น
  local?: { rootPath?: string; machineId?: string }; // machine-private, ไม่ออก portable export
}
```

API หลัก:

```ts
validatePortableRelativePath(value): { ok, path } | failure
parseBackupManifest(raw): { ok: true; manifest } | { ok: false; reason }
canonicalManifestJson(manifest): string        // fixed key order, files/missingOptional sorted
manifestSha256(manifest): string               // sha256 ของ canonical UTF-8 bytes
projectPortableManifest(manifest): BackupManifest // ตัด local ออก; caller ต้อง hash ใหม่
verifyPayloadInventory(manifestFiles, actual): { ok } | { ok: false; reason }
serializeSnapshotFiles(inputs): { ok, files } | { ok: false; reason }
validateBackupRoot({ root, protectedRoots }): Promise<{ ok, capability } | failure>
createBackupSnapshot(options): Promise<result>
createBotTouchedPack(options): Promise<result> // B1b exact-touched bot checkpoint (reuses daily bot-pack rules)
verifyBackupSnapshot({ capability, category, backupId }): Promise<result>
verifySnapshotDirectory(capability, directory): Promise<{ manifest, manifestSha256 }>
verifySnapshotDirectorySync(capability, directory): { manifest, manifestSha256 }
reverifyLocalCopyUnderLock({ capability, localCopy, operationLock }): Promise<{ ok, verifiedCopy } | failure>
openVerifiedBackupReader({ capability, localCopy, operationLock }): Promise<{ ok, reader } | failure>
readVerifiedBackupFile(reader, relativePath): Promise<{ ok, relativePath, bytes, sha256 } | failure>
reader.close(): void
```

- Manifest parser เป็น strict allowlist ทั้ง root/file/source/local; unknown field, schema ผิด,
  category นอก enum, `createdAt` ไม่ canonical, `bytes` ไม่ตรง inventory, hash รูปแบบผิด,
  `missingOptional` ทับไฟล์จริง, duplicate/case/Unicode alias และ absolute/backslash/traversal/
  ADS/reserved-name path ถูกปฏิเสธ. Path ใน manifest ต้องเป็น NFC relative แบบ POSIX.
- `manifest.json` เขียนเป็น canonical JSON (ไม่มี trailing newline) และ `manifest.sha256` เก็บ
  lowercase hex + newline. `verifySnapshotDirectory` บังคับให้ bytes ของ manifest เป็น canonical
  จริง, hash ตรง, inventory ตรงเป๊ะ (ไม่มีไฟล์เกิน/ขาด) และไม่มี entry นอกรายการ
  `manifest.json`, `manifest.sha256`, `payload/`.
- Content filter รับเฉพาะ kind `markdown` (`.md`/`.markdown`), `text` (`.txt`) และ
  `settings-json` (`.json` ผ่าน parsed-settings allowlist: `language`, `theme`, `notifications`,
  `backup`). ปฏิเสธ dotfile ทุกตัว, ชื่อ/ส่วน path ที่เกี่ยวกับ auth/session/pairing/password/
  credential/secret/token/device/audit, นามสกุล credential/archive/log/cache, UTF-8 ไม่ถูกต้อง,
  control characters, JSON ที่มี duplicate keys, secret patterns (private key block, AWS/GitHub/
  Slack/OpenAI-style token, JWT, Telegram bot token, `password:`/`token:` assignment) และไฟล์/ชุด
  ที่ใหญ่เกินเพดาน.
  ผิดเงื่อนไข ⇒ fail closed ก่อนสร้าง staging ใด ๆ และ snapshot เดิมไม่ถูกแตะ.
- `validateBackupRoot` ตรวจ path shape/root/protected-root ก่อนแล้วเรียก `src/oabc-backup-acl.ts`.
  โมดูล ACL ไม่มี caller-provided ACL inspector/signer/key/override; field เก่าที่อ้าง ACL injection
  (`aclInspector`, `allowSyntheticAcl`) ถูกปฏิเสธ ไม่ใช่ถูกนำมาใช้. Boundary ตรวจว่า root เป็น
  plain local directory ที่มี spelling canonical บน fixed local NTFS (ปฏิเสธ UNC, mapped/network/subst,
  removable และ volume root) และต้องได้ protected-root set ที่ครบทุกหมวด (`botHomes`, `install`,
  `sharedOrSynced`, `checkout`) จึงจะตรวจ overlap ผ่าน; การละเว้นเซตหรือถูก protected root ทับถูกปฏิเสธ
  ด้วย `invalid-root` เมื่อ request ขาดเซตหรือรายการบังคับว่าง. `inspectBackupRootLocation(request, probe)` เป็น helper
  สำหรับทดสอบการปฏิเสธ volume และไม่สามารถ mint capability ได้. Capability เป็น exact frozen object
  ที่ `validateBackupRoot` สร้างและเพิ่มลง unexported in-process `WeakSet` เท่านั้น; object literal,
  spread clone หรือ JSON/serialized copy ใช้ไม่ได้ (ไม่ใช่ object เดิม) และหมดอายุใน 5 นาที.
  Synthetic success มีเฉพาะใน `dist-test/`: `src/oabc-backup-test-support.ts` แทน `oabc-backup-acl`
  ใน require cache ด้วย in-memory stub (ไม่มี key/signature) **ก่อน** โหลด `oabc-backup`; ไฟล์นี้ถูก
  exclude จาก production `tsconfig`, `dist/`, npm pack และ Tauri inputs. Root ต้องมีอยู่ เป็น directory,
  ไม่อยู่ใต้ link/reparse และไม่ overlap protected roots.
- `manifest.json`/`manifest.sha256` ถูก guard ด้วย contained-path + lstat (regular file,
  `nlink <= 1`, hash ≤256 bytes, manifest ≤2 MiB) ก่อนอ่าน; payload walk ปฏิเสธ link/hardlink
  และบังคับเพดานต่อไฟล์/รวม/จำนวนก่อน `readFile`. `verifyBackupSnapshot` ต้องได้
  `manifest.backupId` และ `manifest.category` ตรงกับค่าที่ขอ จึงจะคืน success.
- Verifier ที่ export รับเฉพาะ exact root capability จาก `validateBackupRoot` และ directory; path-string
  verifier ที่ปิดอยู่ในโมดูลไม่ mint proof. `reverifyLocalCopyUnderLock` ใช้ capability check เดียวกับ
  `verifyBackupSnapshot` (รวม expiry และ root identity), หา snapshot เดิมจาก category/ID แล้วเทียบ
  directory path, ID และ manifest digest กับ sealed contract. `operationLock` ต้องเป็น `LockLease` จริง;
  `assertOwned()` ต้องคืน `true` ก่อนและหลัง verification มิฉะนั้นผล fail-closed.
- `openVerifiedBackupReader` ตรวจ capability (รวม expiry) และ verify pack ทั้งชุดหนึ่งครั้งภายใต้ lease.
  Reader bind กับ lease, identity ของ backup folder และ manifest digest. การหมดอายุห้านาทีมีผลตอน open
  เท่านั้น; reader ที่เริ่มแล้วทำงานต่อได้ตราบใดที่ lease ยังถืออยู่และ folder identity ไม่เปลี่ยน.
  `readVerifiedBackupFile(reader, path)` เช็ก lease และ folder identity, อ่านไฟล์ครั้งเดียว, hash buffer
  ที่จะคืนและเทียบ manifest โดยไม่ verify pack ซ้ำ. Reader หยุดเมื่อ lease หายหรือ `close()` ถูกเรียก.
  B2 ต้องเขียน buffer ที่คืนตรงๆ และห้ามเปิด source path ซ้ำ.
- Accepted limits: no-follow ตรวจไฟล์และ ancestors ซ้ำ แต่ยังไม่มี directory-handle-relative walk
  ที่ปิด race กับ local process ซึ่งตั้งใจสลับ ancestor ระหว่าง checks. Hand-copied packs ไม่มี
  provenance proof; การ verify พิสูจน์ความครบ/ความถูกต้องของ manifest และ payload ไม่ได้พิสูจน์ที่มาของ pack.
- `createBackupSnapshot` ทำงานใต้ process lock `backup-snapshot` ใน `<root>/.staging/locks`,
  สร้าง attempt `<root>/.staging/<UTC>--<slug>--<id>.partial`, เขียน payload/manifest/hash ด้วย
  `wx` + fsync, reread + hash ทุกไฟล์, แล้ว rename ไป `<root>/<category>/<UTC>--<slug>--<id>`.
  Staging อยู่ volume เดียวกับ root เสมอ (ไม่มี fallback ไปไดรฟ์/root อื่น), target ที่มีอยู่แล้ว
  ไม่ถูกเขียนทับ และถ้าล้มเหลวจะลบเฉพาะ `.partial` ของ attempt นี้เท่านั้น—ไม่ลบ snapshot ที่ publish
  แล้วหรือ known-good. หลัง publish จะ verify ซ้ำ; ถ้า fail จะรายงานและ **คงไดเรกทอรีไว้** เพื่อ
  ตรวจสอบ ไม่ลบอัตโนมัติ.
- `createBotTouchedPack` ใช้กฎเดียวกับ bot pack รายวัน (JSON/script/ข้อความ UTF-8 ที่ปลอดภัย, exclusions, เพดาน, ชื่อ, secret scan และ approvals): รับรายการไฟล์ที่แตะตรงตัว + `missingOptional`; เซตที่มีแต่ absent ผ่านได้แต่ต้องพิสูจน์ absence บนดิสก์จาก bot home ลงมาทีละ component ก่อน publish (เฉพาะ ENOENT; existing ทุก casing, link, non-folder parent หรือ error อื่น บล็อกทั้ง checkpoint), เซตว่างถูกปฏิเสธ; ไฟล์ที่มีอยู่แต่รวมไม่ได้หรือถูก exclude ทำให้ทั้ง checkpoint ล้มเหลวโดยไม่ publish และไม่เปิดไฟล์ auth/credential; `createBackupSnapshot` สำหรับ Console settings ไม่เปลี่ยน.
- **Manual recovery after a killed writer:** ถ้าโปรเซสถูก kill ระหว่าง staging จะเหลือ
  `.staging/<UTC>--<slug>--<id>.partial` (อาจมี payload บางส่วน) และ lock ที่กู้ได้เมื่อ PID ตาย.
  Retry ด้วย `backupId`/timestamp เดิมจะ fail closed ด้วย `TARGET_EXISTS`/`staging-exists` และ
  **ไม่เขียนทับหรือลบ `.partial` ให้อัตโนมัติ**; operator ต้องตรวจแล้วลบ `.partial` ด้วยมือก่อน
  retry. `.partial` ที่ค้างไม่ถูกนับเป็น backup ที่สมบูรณ์. หลักฐาน Windows ใน
  `src/oabc-fs-evidence.test.ts`; Linux/Android ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้.

---

## 8. Retention policy และ planner (`src/oabc-backup-retention.ts`)

Pure module: ไม่ import filesystem/clock/route/broker/scheduler/UI และไม่ลบ/ย้าย/เขียนไฟล์ใด ๆ.
ผู้เรียกต้องส่ง `now` เป็น canonical ISO UTC เอง.

```ts
interface RetentionPolicy {
  schemaVersion: 1;
  timeZone: string;            // IANA timezone ที่ตรึงไว้ใน policy
  weekStartsOn: 'monday';
  dailyKeepDays: number;       // default 14 (1..365)
  weeklyCheckpoints: number;   // default 4 (0..52)
  preChangeKeepDays: number;   // default 7
  updateCheckpoints: number;   // default 3 (1..20)
  preDeleteKeepDays: number;   // default 7
  migrationKeepDays: number;   // default 30
}

validateRetentionPolicy(raw): { ok, policy } | { ok: false, reason }
createRetentionPolicy({ timeZone, ...overrides }): RetentionPolicy
planRetention(policy, observed, { now }): { ok, plan } | { ok: false, reason }
retentionDayKey(createdAt, timeZone): string
retentionWeekKey(createdAt, timeZone): string
```

- ใช้ `createdAt` จาก manifest ที่ parse ผ่าน schema-1 และ `manifestSha256` ตรงกับ canonical digest
  เท่านั้น; manifest หาย/เสีย/ digest ไม่ตรง ถูกจัดเป็น `unverified-manifest` และ **preserve**
  ไม่เป็น candidate. `category`/`backupId` ที่ไม่ตรงกับ manifest คืน `identity-mismatch`
- ปฏิเสธ policy ที่มี unknown field, timezone ผิด, `weekStartsOn` ไม่ใช่ `monday` หรือ count
  นอกช่วง; ไม่มี default timezone แบบเงียบ ๆ
- daily-bots: เก็บ latest 1 ต่อวันใน **N วันสำเร็จล่าสุด** (distinct calendar days ใน policy
  timezone) และ latest 1 ต่อสัปดาห์ใน N สัปดาห์ล่าสุด (สัปดาห์เริ่มจันทร์) — union ของทั้งสอง;
  การเลือกวัน/สัปดาห์เรียงด้วยเลขปี/เดือน/วัน (ไม่เรียง string) จึงรองรับ local year 10000 ที่มาก่อน
  ตามตัวอักษรแต่มาหลังตามเวลา
- pre-change: เก็บ snapshot ใน N วันล่าสุด (เรียงแบบ numeric เดียวกัน) และ latest 1 ต่อ `scope` เสมอ
- update: เก็บ N ชุดล่าสุดตามจำนวน (ไม่ใช้ age/smoke time) เรียง `createdAt` UTC แล้ว `backupId`
  ตัดสินเมื่อเวลาเท่ากัน; ชุดเกินเป็น `manual-purge-candidate` ไม่ใช่ auto-prune
- pre-delete/migration: approval flag ต้องมาคู่กับ timestamp แบบ canonical ISO UTC
  (`ownerApproved` + `ownerApprovedAt`, `acceptanceApproved` + `acceptanceApprovedAt`); flag `true`
  ไม่มี timestamp, timestamp ไม่มี flag, timestamp ผิดรูป หรือ timestamp ก่อน `createdAt` คืน
  `invalid-input`. วัด window จาก **approval timestamp** ไม่ใช่ `createdAt`: อนุมัติล่าสุดบน
  snapshot เก่ายัง keep, อนุมัติเก่าเกิน window เป็น manual-purge candidate, ไม่มี approval เป็น preserve
- snapshot ที่ `createdAt` อยู่ในอนาคต (`> now`) ถูก **preserve** ด้วย reason `future-dated` และไม่กิน
  daily/pre-change window หรือ update count slot
- git-bundles: เก็บ latest ต่อ `ref`; ชุดเก่าเป็น preserve จนกว่า `alternativeRestoreProven`
  จึงเป็น manual-purge candidate
- protection markers ที่ preserve เสมอ: `pinned`, `in-use`, `known-good`, `d2-held`,
  `unknown-legacy`, `update-required`, `journal-referenced`
- category ที่ไม่รู้จัก/legacy รายงาน `unknown-category` ก่อน reason กลาง `unverified-manifest`
  (category มาจาก caller จึงระบุได้อย่างปลอดภัย); `retentionDayKey`/`retentionWeekKey` อ่าน `era`
  จาก `Intl.DateTimeFormat` ด้วย จึงแปลงปีก่อนคริสตกาล (year-of-era 1 BC = astronomical year 0000)
  เป็นเลขปี astronomical และคงปีสี่หลักสำหรับปีต่ำกว่า 100 ด้วย `setUTCFullYear`; วัน/สัปดาห์ของ
  ปี 0000 จึงไม่ชนกับปี 0001 และสัปดาห์ที่ลากจากปี 0000 ไปก่อนหน้าใช้ spelling `-0001-MM-DD`;
  key เหล่านี้เป็น spelling สำหรับแสดงผล/จับคู่เท่านั้น ลำดับวัน/สัปดาห์ใช้ `compareCalendarParts`
  (year → month → day) ไม่เปรียบเทียบ string เพราะ local year 10000 เช่น `Pacific/Kiritimati`
  (UTC+14) จะเรียงก่อน `9999` ตามตัวอักษรแต่ต้องมาหลังตามเวลา
- `autoPruneCandidates` มีเฉพาะ `daily-bots`/`pre-change`; ไม่มี purge implementation ในชุดนี้

## 9. Verified restore planner (`src/oabc-backup-restore.ts`)

Pure module: ตรวจและคืน plan เท่านั้น ไม่มี stage/swap/journal/rollback จริง และไม่แตะ path ใด ๆ.

```ts
planVerifiedRestore(request): { ok: true; plan } | { ok: false; reason }
isProtectedRestorePath(portablePath): boolean
```

ลำดับการตรวจก่อนคืน plan:

1. revision: `expectedRevision === currentRevision` และรูปแบบถูกต้อง; ไม่ตรงเป็น `stale-revision`
2. source: `backupId` + `manifestSha256` + `category` ตรงกับ manifest schema-1; digest ผิดเป็น
   `digest-mismatch`; `archive` ที่ไม่ใช่ boolean คืน `invalid-source`; archive/`archive: true` และ
   นามสกุล archive ใน manifest inventory, source marker path ของ absent markers (ก่อน apply mapping),
   destination path หรือ absent-marker destination ถูกปฏิเสธ
   (`archive-not-supported`); การตรวจนามสกุล archive ทำหลัง normalize basename ด้วย
   `portablePathAliasKey` (NFKC + lowercase) จึงกัน compatibility spelling เช่น `foo．ｚｉｐ`
   ที่ alias เป็น `foo.zip`;
   `portable-pack` หรือ manifest source `imported`/`mixed` ต้องมี `ownerApproved: true`
3. payload inventory ต้องตรง manifest เป๊ะ (จำนวน/ขนาด/hash/path alias) และอยู่ใต้เพดาน
   ต่อไฟล์/รวม/จำนวน
4. path ที่เกี่ยวกับ auth/session/pairing/password/credential/secret/token/device/audit,
   dotfile และ Orca-managed path ถูกปฏิเสธ (`protected-source-path`)
5. `allowedScopes` ต้องไม่ว่าง; ทุกไฟล์ที่เลือกต้องอยู่ใน scope; partial `include` ต้องเลือกไฟล์จริง
6. `mappings` ตรวจ overlap แบบ pairwise ด้วย `portablePathAliasKey` (case/Unicode/component prefix)
   ไม่พึ่ง adjacency หรือ string prefix แบบ case-sensitive; ต้อง unique, ครอบทุกไฟล์ และให้
   destination portable path ที่ unique; destination inventory ที่มี file/directory ขัดกันเอง
   (file เป็น ancestor ของ entry อื่น) ถูกปฏิเสธ; restored operation ที่ชน prefix กับ operation อื่น
   หรือเป็น ancestor ของ existing destination entry (แม้ไม่มี implicit directory entry) ถูกปฏิเสธ
   แบบ alias-aware; การตัด prefix ไป destination ทำที่ขอบเขต path component ที่ alias ตรงกัน
   (ไม่ slice ตาม `from.length`) และคง spelling เดิมของ suffix เช่น alias ที่ NFKC เปลี่ยนความยาว
   (`ﬁ` ↔ `fi`) ยังคงได้ `notes.md` ครบ ทั้ง restored files และ absent markers; ถ้าไม่มีขอบเขต
   component ที่ alias ตรงกันจะ fail closed (`mapping-uncovered`)
7. destinationRoot/protectedDestinationRoots ตรวจแบบ local path spelling + lexical overlap; volume
   root ที่ไม่มี path segment (เช่น `C:\`) เป็น `invalid-destination-root`; destination relative path
   ที่สะกดเป็น auth/Orca-managed/dotfile ก็ถูกปฏิเสธ; native runner ยังต้องตรวจ real path/reparse ซ้ำ
8. absent markers: รวม `manifest.missingOptional` และ `absentMarkers` ที่ผู้เรียกส่งมา; ใน partial mode
   `manifest.missingOptional` ถูกกรองให้เหลือเฉพาะ path ใน active `include` เท่านั้น โดยเทียบ
   component prefix แบบ alias-aware (`portablePathAliasKey`: NFKC + case-insensitive) ไม่ใช้
   `allowedScopes` เป็นตัวกรองเพิ่ม (optional path นอก include ถูกเพิกเฉย ไม่ทำให้ plan ล้มและไม่หลุด
   เข้า plan) จากนั้น marker ทุกตัวยังต้องอยู่ใน `allowedScopes` แบบ fail-closed และอยู่ใน active
   partial scope; `absentMarkers` ที่ผู้เรียกส่งมาซึ่งอยู่นอก scope ถูกปฏิเสธแบบ fail-closed;
   หลังกรอง partial scope และตรวจ scope แล้ว marker source path ที่ลงท้ายนามสกุล archive ถูกปฏิเสธ
   ก่อน apply mapping (destination mapping ไม่สามารถกลบ archive spelling ได้); จากนั้น
   marker ถูก map เป็น destination path ก่อน แล้วจึงตรวจ protected path/root/roots, dedup/equality/
   prefix collision ด้วย alias key และ collision กับ restored operation
9. plan ผูก `backupId`, `sourceDigest`, `revision`, `scope`, operations และ absent markers ด้วย
   `fingerprint` (sha256) และมี ordered transaction steps: lock-source, verify-source,
   pre-restore-snapshot, record-absent-markers, stage-payload, verify-staged, journal, swap,
   readback, rollback
10. typed contracts สำหรับ native integration: `RestoreResultContract`, `RestoreJournalEntry`,
    `PreRestoreSnapshotRequest` — เป็น type เท่านั้น ยังไม่มี implementation/wiring

**Marker semantics (decision 2026-12-07).** `manifest.missingOptional` และ `absentMarkers` เป็น
source-absence metadata ของ pure P1 planner เท่านั้น ใช้บันทึกว่า verified source snapshot ไม่มี path
ใด ไม่ใช่คำสั่งเกี่ยวกับ destination และ planner **ไม่นำ marker ไปเปรียบเทียบกับ
`destinationInventory`**. การเทียบดังกล่าวเป็นหน้าที่ของ B2 write/recovery runtime:
marker อย่างเดียวห้ามลบหรือเขียนทับไฟล์ destination ที่มีอยู่จริง; ถ้า marker ชนกับไฟล์ปลายทาง ต้องแสดง
collision ใน restore preview, ขอ explicit owner confirmation และมี verified pre-restore snapshot
ก่อนเริ่ม transaction (implemented ใน `src/oabc-bot-recovery.ts`/`src/oabc-write-routes.ts` ผ่าน
`planVerifiedRestore`). Planner ยังเป็น pure และไม่ mutate filesystem.

## 10. การทดสอบ

```sh
npm run test:oabc-foundations       # test build + node --test build-artifacts + foundations
npm run test:oabc-backup            # test build + production build + backup/folder/retention/retention-run/schedule/settings/restore
npm run test:oabc-backup-retention  # retention planner only
npm run test:oabc-backup-restore    # restore planner only
npm run test:oabc-backup-schedule   # B2 scheduler/job/routes suite
npm run test:oabc-backup-settings   # machine-local backup settings suite
npm run test:oabc-backup-folder     # folder validator suite
npm run test:oabc-backup-notify     # in-memory notify sink suite
npm run test:oabc-preview-diff      # bounded redacted preview line diff suite
npm run test:oabc-list-notify-routes # /api/oabc/bots, /api/oabc/backup/packs and persisted notify switch routes suite
npm run test:oabc-bot-write         # write/recovery/routes suite
npm run test:oabc-ui                # legacy + OABC UI tests และ Part F backup UI suite
npm run test:oabc-part-f-ui         # Part F backup UI/WebView VM test file only
npm test                            # production build + test build + 51 ไฟล์ (50 dist-test + tools/oabc-visual-cleanup.test.mjs; ดู full-run-final.log ล่าสุดใน `item-395-oabc-p2-fixes` และ setup-run-test-build.md)
```

ขอบเขตที่ทดสอบแล้ว: traversal/UNC/device/ADS/short-name/trailing dot-space/relative/root หาย/
root เป็นไฟล์/root ซ้ำ/root ใต้ linked ancestor, junction escape, hardlink, case alias,
protected overlap, reparse hook ทั้ง target และ root ancestors, `runGuardedIo` ไม่เรียก action
เมื่อ path ผิด; git `-x`/`-X`/`-fdx`/combined กับ backup ใน repo, pathspec resolve ตาม cwd
(รวม same-named root/nested), execution args/cwd, backup นอก repo, backup roots ว่าง/UNC/ผ่าน link,
raw command/unknown flags, cwd/root/pathspec resolve ไม่ได้, managed allowlist, ข้อความ error
ไม่มี path จริง; lock acquire/release/ownership/contention/waiter, live owner และ live guard
ไม่ถูก reap แม้เกิน grace, valid dead-PID guard กู้ได้ แต่ corrupt/อ่านไม่ได้จะ fail closed และ
ไม่ถูกลบ, guard/claim ที่เป็น directory หรืออ่านไม่ได้ fail closed ภายใน deadline, dead claim
ปฏิเสธ acquisition ก่อนสร้าง guard, live claim ที่ค้างเกิน timeout ไม่ให้ lease, competing stale
reclaimers ไม่ double-acquire/ไม่ลบ owner, guard replacement ที่ติดตั้ง ณ barrier ที่ child
acknowledge ไม่ถูกแตะ, release ใต้ claim contention รายงาน `RELEASE_FAILED` และไม่ลบอะไร,
`withProcessLock` รายงาน `RELEASE_FAILED`/`actionMayHaveRun` แทน success, throwing task +
claim contention คืน `RELEASE_FAILED` พร้อม `cause` เดิม (ไม่ throw task error ธรรมดา),
combined acquisition error + guard cleanup failure คง `cause` ไว้ที่ wrapper,
Windows transient retry เฉพาะ EPERM/EACCES/EBUSY (ไม่รวม EAGAIN/EMFILE/ENFILE/EIO) พร้อม
injected-I/O tests ที่พิสูจน์ retry count/budget/evidence,
release แยก read ได้แต่หาย/foreign (`NOT_OWNER`) จาก lock record ที่เป็น directory/อ่านไม่ได้
(`RELEASE_FAILED`/`lock-unreadable`) และไม่ลบหลักฐาน, scheduler cadence, cross-process holder +
crash recovery, invalid options; flags default
OFF/unknown/override; registry default deny ทุก operation, registration unsafe, owner/confirm/
transport/flag gates, argument path/shell rejection และ catalog invariants;
backup schema-1 parsing/canonical hash (file order, duplicate/case/Unicode/prefix alias, partial
consistency, portable projection), exact payload inventory, content filter (kinds/settings/names/
UTF-8/BOM/escaped duplicate keys/secrets), manifest metadata scan, root validation with exact
in-process capability registry (object literal/clone/JSON copy and legacy ACL injection rejected),
snapshot stage/publish/verify, identity mismatch,
target no-overwrite, filter rejection ก่อน staging, symlink/hardlink/oversize guards, lock
contention, cleanup เฉพาะ attempt ที่ล้มเหลว และ tamper detection;
retention policy ranges/unknown field/timezone, daily 14-day + weekly 4-week windows, Bangkok
timezone boundary, determinism `createdAt`/`backupId` ties, protection markers ทั้ง 7,
missing/corrupt/digest-mismatch manifests (preserve), pre-change recent + latest-per-scope,
update count-based manual purge, pre-delete/migration approval timestamp consistency +
pre-creation rejection + window from approval, future-dated preservation without consuming
windows/count slots, unknown-category precedence, year-below-100 day/week keys, astronomical
ปี 0000/0001 day/week keys + สัปดาห์ข้ามปีศูนย์ + retention decisions แยกวัน/สัปดาห์,
Pacific/Kiritimati local year 10000 (UTC 9999-12-31) ต้องชนะ local 9999-12-31 ทั้ง daily และ
pre-change, D2, git
bundle refs, auto-prune เฉพาะ daily/pre-change, determinism/immutability;
restore full/partial scope, exact inventory (missing/extra/size/hash), archive extension families
ทั้ง source/destination และ NFKC-aliased archive extensions (`．`, `ｚｉｐ`, `ＴＢＺ２` ฯลฯ) ใน
source inventory, destination mapping และ manifest/request absent markers, non-boolean archive,
source archive และ portable-pack approval, stale
revision, backupId/digest mismatch, protected auth/Orca-managed paths, scope allowlist/empty
selection, non-adjacent/case/Unicode mapping overlap, mapping uncovered/duplicate destination,
destination file/directory/alias/prefix conflicts (รวม inventory ขัดกันเองและ restored file
เป็น ancestor ของ existing entry), volume root rejection, protected destination roots,
out-of-scope/remapped/case-alias absent markers และ plan immutability/fingerprint binding.

---

## 11. Installed rules status and safe upgrade (`src/oabc-rules-store.ts`, e8207 / item 391)

`inspectInstalledRules(options)` (synchronous, non-throwing) returns safe installed-store status:
`absent` (missing/safely missing data root or rules dir), `current` (bundled digests match; includes the loaded store),
`upgrade-needed` (old bundled-derived digests differ: `locked-group-digest-mismatch`, `group-digest-mismatch`,
`template-digest-mismatch`, `template-missing`, `conflicts-mismatch`), `recovery-needed` (interrupted publication with
opaque `recovery { backupId, manifestSha256, state: 'publishing'|'committed', backupVerified }`), `invalid`
(unsafe/linked path, invalid store/journal) or `defaults-unavailable`; errors are sanitized without raw filesystem paths.

`upgradeInstalledRules(options)` (async, under the rules-store process lock) validates the trusted data root, rules tree
and backup root before locking/opening, returns `absent` without creating anything when the data root is missing, and
otherwise: recovers an interrupted journal from its verified backup first; writes a verified full-store backup to
`<DATA_DIR>/rules-backups/<backupId>/payload/` with a bounded `backup-manifest.json` (includes custom files, empty
directories and any top-level `backup-manifest.json`); stages and swaps refreshed bundled defaults while preserving custom
files/settings; flushes a durable `rules-upgrade-transaction.json` (`publishing` then `committed`) before publication; and
rolls back + verifies every restored byte on publish/verification failure. Incomplete rollback throws
`RULES_ROLLBACK_FAILED` with `rollbackFailed`, opaque `backupId` and `rollbackFailures`, and the transaction remains for a
later recovery. Result: `{ status: 'absent'|'current'|'upgraded', changed, backup, store, previousCatalogSha256,
catalogSha256, updatedFiles, preservedFiles, recoveredFromBackupId }`. There is no HTTP route or UI for this API yet;
offline owner-local CLI `node dist/oabc-rules-store.js` (`DATA_DIR`/`ORCA_CONSOLE_DATA_DIR`; default
`--check`/`--dry-run` report-only, `--apply`, `--restore <backupId>`, `--help`; sanitized JSON, exit 0/1/2) is
available. `rulesApply` stays default OFF.

---

## 12. Known limitations (สรุป)

- B2 backend ถูกผูก production และ Part F UI (item 389 + item 391) ผูกกับ backup settings/status/preview/approval/recovery routes แล้ว รวมทั้ง `GET /api/oabc/bots`, `GET /api/oabc/backup/packs` และ `backup.notifyWindowsOnFailure` ที่ persist จริง แต่ feature flags ทั้ง 11 ตัวยัง default OFF และ operation registry ยังไม่มี handler (ไม่ใช่ route).
- Windows native OS toast delivery ยังไม่ผูก: switch การแจ้งเตือน Windows อ่าน/บันทึกผ่าน `backup.notifyWindowsOnFailure` (`GET/POST /api/oabc/backup/settings`, default OFF, ต้องยืนยันรหัสผ่านเจ้าของ, ค่าอยู่รอดหลังรีเฟรช) และ `GET /api/oabc/backup/status` สะท้อน `windowsNotificationsEnabled`; แต่ backend notify ยังเป็น in-memory ring และไม่มีการส่ง toast จริง.
- Backend gaps เดิม 3 ข้อถูกปิดใน item 391 (`cf59ac75`): (1) preview/write/recovery routes คืน bounded redacted `lineDiff` ต่อไฟล์ (`available/reason/hunks/truncated/redactedLines`; `binary`/`unreadable`/`changed`/`too-large`/`limit`) พร้อม top-level `diffTruncated`/`omissionsTruncated`/`manifestTruncated`; `binding.physicalHome` เป็น opaque `home_<64 hex>` token และ Rules diff mask paths เป็น `[path:...]`/`[path]`; preview อาจตอบ `409 unsafe-label`/`soul-changed`; (2) `GET /api/oabc/bots` และ `GET /api/oabc/backup/packs?botId=&category=` ให้ selector ที่ปลอดภัย (resolved/unresolved, complete/partial/createdAt/backupId/manifestSha256, skipped reasons; safe `409 folder-unset|folder-unavailable|checkout-refused|folder-missing|folder-invalid`); (3) Windows switch persist จริง. UI แสดง redacted line diff, redacted-line marker แบบเฉพาะเลขบรรทัด (ไม่มีข้อความลับ), truncated warnings, local bots และ verified packs selectors; approved/name secret omissions และค่าจับคู่ secret ยังไม่ถูก render เลย.
- `inspectInstalledRules`/`upgradeInstalledRules` (e8207) เป็น library API ยังไม่มี route/UI; ผลของ upgrade ต้องรันด้วยโค้ดภายใน backend เท่านั้น และ `rulesApply` ยัง default OFF.
- Notify ring/latest outcome เป็น in-memory (restart ว่าง) และ schedule state `oabc-write/backup-schedule-state.json` เป็น best-effort (เขียนไม่ได้/ใหญ่เกินเงียบๆ; `unresolvedPublication` ไม่ persist).
- Path guard: reparse tags ที่ Node ไม่เปิดเผยต้องอาศัย native `inspectEntry`; ตรวจ hardlink ได้
  เท่าที่ `nlink` รายงาน; ยังมี TOCTOU ระหว่างตรวจกับ open (native runner ต้องตรวจ identity ซ้ำ)
- Git guard: คุมเฉพาะ process ที่ broker/launcher spawn; ไม่คุม Git จาก terminal/IDE; ไม่รองรับ
  glob pathspec; backup roots ต้องถูกส่งเข้ามาจริง (ไม่มี built-in path)
- Locks: PID reuse, การ kill กลางทาง, การไม่มี DACL ของ lock directory และการไม่มี heartbeat
  เป็นข้อจำกัดที่บันทึกไว้; claim ที่ค้าง/เสียจะ fail closed และต้องให้ operator ลบด้วยมือหลังยืนยัน
  ว่าไม่มีผู้ถือ lock (ไม่มี auto-reaper ของ claim เพื่อรักษา ownership); B2 job lock และ B1b
  snapshot lock ใช้ module นี้.
- Operation registry: เป็น catalog/authorization layer เท่านั้น ยังไม่มี handler และไม่ควรถือว่า
  แทน Gate 0–3/owner auth ได้
- Backup: `src/oabc-backup-acl.ts` ตรวจ fixed local NTFS และ complete protected-root set
  (`botHomes`, `install`, `sharedOrSynced`, `checkout`) และถูกเรียกโดย B2 แล้ว; ตรวจไม่ได้หรือเซตไม่ครบ
  คืน `acl-capability-unavailable`/`folder-required`. Capability ที่ใช้ในเทสต์มาจาก in-memory
  ACL-module stub ซึ่งแทน `oabc-backup-acl` เฉพาะ `dist-test/` และไม่อยู่ใน `dist/`/npm pack/Tauri.
  `oabc-backup-retention.ts` และ `oabc-backup-restore.ts` ยังเป็น pure planner; runtime prune/cleaner
  (`oabc-backup-retention-run.ts`) และ write/recovery (`oabc-bot-write.ts`/`oabc-bot-recovery.ts`)
  อยู่นอก planner. ข้อจำกัด: destination/protected-root checks ของ planner เป็น lexical;
  `manifest.sha256` เป็น integrity check ไม่ใช่ signature/provenance; publish ใช้ `rename` หลัง pre-check
  ใต้ process lock + B2 lease fence (process ที่แข่งนอก lock ยังเป็น TOCTOU ที่เหลือ); filter เป็น
  allowlist แบบ conservative; ขนาด/จำนวนไฟล์มีเพดานตายตัว; cleaner มี accepted gap ระหว่าง final check
  กับ unlink; native swap helper ยังมี accepted pathname-substitution gap และ symbolic links ยังไม่ทดสอบ.

## P3 3A DATA_DIR containment and the `opendir` residual (`src/path-containment.ts`)

The snapshot/live-read path reuses the P1 path guard rather than trusting string prefixes: `src/path-containment.ts`
rejects aliased `DATA_DIR` roots and any symlink/junction component below the root (including intra-root links),
opens content files first and then verifies the opened handle with a strict `dev + ino` identity plus the post-open
final path (inode-0 filesystems fail closed), and stats the change fingerprint only after a fresh containment check
because holding an open Windows read handle would block a concurrent atomic rename. `listContainedDirectory` records
the directory's `dev + ino` identity and canonical path with `lstat` before `fs.promises.opendir`, re-verifies them
immediately after the open and again after iteration, and discards every name when the directory changed or became a
link/reparse point; each entry is re-validated with `Dirent.isSymbolicLink()`, per-entry `lstat` and `realpath`
containment. The recursive `fs.watch` is only a change *hint* for `refresh()`, which re-enumerates through
`listContainedDirectory`, so a missed event can delay but never bypass containment.

**Residual boundary:** Node.js `fs.promises.opendir` does not expose the opened directory's descriptor, and there is
no cross-platform `fdopendir` (Windows has no POSIX directory file descriptor at all). A local writer that swaps the
directory for a link between the pre-open `lstat` and `opendir`, then swaps it back before the post-open `lstat`, can
still make iteration read one directory while both identity checks see another. The race is narrowed to that
swap-back sequence and all collected names are discarded if the post-iteration identity differs, but enumeration is
not cryptographically bound to an opened handle. Closing it fully needs a native
`fdopendir`/`GetFileInformationByHandle`-on-the-open-handle layer or an explicit trust boundary on the `DATA_DIR`
ACL, which this chunk does not add. Non-symlink/non-junction reparse points that the Node/Windows runtime does not
surface through `lstat().isSymbolicLink()` remain an OS-API limitation. The authoritative description of the
residual, and its accept/reject rationale, is in [`known-issues.md`](known-issues.md) (M4 / M4 opendir residual).

## P3 3A snapshot display contract

`GET /api/oabc/snapshot` exposes only allowlist-safe display data. `home.activeProfile`, `projects[]` and `bots[]` IDs are always deterministic opaque `<prefix>_<8-char sha256>` values (`bot_`, `proj_`, `mach_`, `prof_`); project `id` is `<mach_hash>--<proj_hash>` and remains the value the UI uses for selection. Untrusted display text is never echoed through a character-set filter: by default `bot.name` and `profile.name` return only an exact match on a small explicit allowlist of generic words and otherwise become `Bot (<opaqueId>)` / `Profile (<opaqueId>)`; `specialty` falls back to `Configured specialty`; department warnings map known `DepartmentsWarningCode` values to fixed English labels with `Advisory notice` as fallback. Provider overrides use a public product allowlist with `Provider` as fallback. `agent` is limited to a small public-product allowlist (unknown internal slugs become `agent`). Project titles/details use only opaque IDs. Raw internal IDs, filesystem paths, warning text and tokens are never serialized.

Round 10B extends this for a request made directly on the PC only (`loopbackDirect && !isRemote`): the real bot display name and active-profile name are shown. Remote/proxy views (even with a valid paired-device token), the service default and backup export keep the opaque labels above, and IDs stay opaque everywhere. A showable name must pass a fail-closed candidate gate (no path, URL/e-mail, secret-shaped token, opaque id, underscore or hyphenated digit slug) and is then scrubbed through the shared free-text identifier projection with its own value excluded, so an embedded agent slug or pool/group id is still redacted. A name that exactly equals another registered identifier is not excluded and falls back to the opaque label. The snapshot raw quota rows also carry projected live percentages (`fiveHourUsedPercent`, `weeklyUsedPercent`, `monthlyUsedPercent`, `usageStatus`, `progress`, `label`, `detail`) from the sanitized quota adapter, and the revision fingerprint includes the three configured Sunday source files after `validateAllowedReadPath`, so a readings-only bot write moves the revision/SSE like a DATA_DIR write.

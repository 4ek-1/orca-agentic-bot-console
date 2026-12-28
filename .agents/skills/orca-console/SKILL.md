---
name: orca-console
description: Work on the Orca Console repository (local web console + Windows Tauri shell). Use when changing code, tests, REST routes, data files, security gates, build/release, or docs in this repo.
---

# Orca Console — AI skill

อ่าน [`docs/HANDBOOK.md`](../../../docs/HANDBOOK.md) (ดัชนี) ก่อนเริ่มงานทุกครั้ง แล้วเปิดไฟล์หัวข้อ
ใน `docs/handbook/` ที่เกี่ยวกับงาน (architecture, security, setup-run-test-build, release,
changing-features, known-issues) คู่มือนั้นคือความจริงของระบบ

## ขั้นตอนทำงาน

1. อ่านดัชนี `docs/HANDBOOK.md` แล้วเปิดไฟล์หัวข้อใน `docs/handbook/` ที่เกี่ยวกับงาน
   และอ่านไฟล์จริงที่จะแก้ (อย่าเดาจาก `docs/design/` อย่างเดียว)
2. หาเส้นทางข้อมูล: `src/types.ts` → `src/migration.ts` → `src/policy.ts` → `src/store.ts`
   → `src/routes.ts` → `src/server-v2.ts` → `public/app.js` → `src-tauri/src/*`
3. แก้ให้เข้ากับรูปแบบเดิม และเพิ่ม/แก้เทสต์ในไฟล์หมวดเดียวกัน
4. รันเทสต์ทั้งสองชุด (ด้านล่าง) และ smoke test ถ้าแตะ server/desktop
5. อัปเดตเอกสารตามกฎด้านล่างใน commit เดียวกัน

## คำสั่ง

```sh
npm install
npm start                 # web: build + node dist/server.js (127.0.0.1:3000, env PORT/DATA_DIR)
# PowerShell local OABC P3 opt-in (item 403; exact '1' only; updateInstall/gitManagedCleanup/projectScaffold stay OFF):
#   $env:OABC_ENABLE_P3_LOCAL = '1'; npm start
# ก่อน migrate ข้อมูล pre-v2 ด้วย npm start แบบ standalone: ตั้ง ORCA_CONSOLE_NATIVE_STAGER
# ให้ OABC executable ที่ build แล้ว (เช่น src-tauri/target/release/orca-console.exe)
# ไม่งั้น startup fail-closed (NATIVE_STAGER_UNAVAILABLE; data ที่เป็น v2 แล้วเริ่มได้)
# backup เผยแพร่แบบ no-replace; Linux/Android ต้องมี O_TMPFILE + procfs ที่ใช้งานได้
npm run reset-password    # รีเซ็ตรหัสผ่านบนคอมหลักแบบออฟไลน์ (ต้องปิดเซิร์ฟเวอร์ก่อน; exit 6 ถ้ารันอยู่; ล้าง sessions/pending pairing, คงมือถือที่จับคู่)
DATA_DIR=<folder> node dist/oabc-rules-store.js --check   # offline rules migration (default report-only; --dry-run/--apply/--restore <backupId>)
npm run build && npm run tauri:dev   # desktop dev (ต้องมี Rust + VS Build Tools + tauri-cli v2)
npm test                  # build + node --test ไฟล์ทั้งหมด (ดู package.json test:all)
cd src-tauri && cargo test           # Rust tests (จำนวนขึ้นกับ target/cfg)
npm run tauri:build:unsigned   # local installer, no signing key
npm run tauri:build            # build and sign in one go (needs TAURI_SIGNING_PRIVATE_KEY)
# Release: build with tauri:build:unsigned, then sign the copy on the owner's PC with `cargo tauri signer sign --private-key-path`.
# An agent may run it when the owner says so, but never opens, prints, copies or sends the key or its password; if a password must be typed, stop. Check with node tools/check-installer.mjs (--app before, --signed <v> after).
# Output is Orca Agentic Bot Console_<v>_x64-setup.exe + .exe.sig (no .nsis.zip). Copy to a no-space name before signing
# (GitHub turns spaces into dots), latest.json platforms["windows-x86_64"] = {signature: .sig CONTENT, url: .../releases/download/v<v>/Orca-Agentic-Bot-Console_<v>_x64-setup.exe}.
# Upload 3 files to Release v<v>. Before a release run the in-app update rehearsal on Windows: node tools/update-rehearsal.mjs. See docs/handbook/release.md
```

Smoke test แบบไม่แตะข้อมูลจริง: ตั้ง `DATA_DIR` เป็นโฟลเดอร์ temp และ `PORT` อื่น
แล้วเปิด `http://127.0.0.1:<port>/api/health` ให้ได้ `200`

## กฎความปลอดภัยที่ห้ามทำแตก

- เซิร์ฟเวอร์ bind `127.0.0.1` เสมอ และ static file ต้องอยู่ใต้ `public/` หลัง `realpathSync`
- Gate 0–3 ใน `src/server-v2.ts`: Host allowlist + proxy trust, Origin/Sec-Fetch-Site, auth/loopback-only (`loopback-bypass` เฉพาะ PC เมื่อ `requirePasswordOnPc === false` และ settings ปกติ; ห้าม bypass จากระยะไกล/proxy),
  Content-Type `application/json` สำหรับ route ที่เปลี่ยนข้อมูล (ยังบังคับครบแม้ปิดรหัสบนคอม; ยกเว้น 6 `OPTIONAL_BODY_ROUTE_IDS` เมื่อไม่มี body/header)
- PC-only: `setup`, `auth/pc-policy`, `pairing/create`, `pairing/pending`, `devices/revoke-all`, `remote-access/mode`,
  ฟิลด์ `auth`/path/remote/server/desktop ของ settings, backup import ที่มี settings, การเพิกถอน pass ของอุปกรณ์อื่น,
  ตัวเลือกเพิกถอนอุปกรณ์ใน change-password, bulk device revoke ใน logout
- **Zero HTTP / Zero WebView IPC password reset:** ห้ามเพิ่ม HTTP route หรือ Tauri IPC command สำหรับรีเซ็ตรหัสผ่าน — ทำได้เฉพาะผ่าน Native System Tray (`MENU_RESET_PASSWORD`, หยุด backend ก่อนแล้วรีสตาร์ตกลับบนพอร์ตเดิม) หรือ `npm run reset-password` แบบออฟไลน์ (ใช้ `DATA_DIR` > `ORCA_CONSOLE_DATA_DIR` > `./data`, ยึด `server.lock` และออกด้วย exit `6` หาก backend ยังรันอยู่; อ่าน/ยืนยันล้าง `sessions.json` และลบ `pending-pairing.json` แบบ fail-closed ใน transaction พร้อมรายงาน `ROLLBACK_PARTIAL`/`ROLLBACK_FAILED` ตามจริง, คง `devices.json`, คืนค่า `requirePasswordOnPc = true`, cooldown 60 วิ / 3 ใน 15 นาที ผ่าน `security-audit.jsonl` แบบตรวจ schema strict + ทุก writer ไม่เขียนทับบรรทัดเสีย + คงประวัติในหน้าต่าง 15 นาทีเมื่อ rotate)
- คำขอ proxy ต้องผ่าน Gate 0 ตาม mode + HTTPS + hostname; `off` และ proxy ที่ยืนยันไม่ได้ตอบ `403`.
  Tailscale ใช้ rightmost `X-Forwarded-For`; Cloudflare ใช้ `CF-Connecting-IP` ก่อน แล้วค่อยใช้ hop ขวาสุด.
  Cloudflare ต้องเปิด Protect with Access ใน connector ให้ตรวจ audience ของแอป และบังคับ HTTPS ที่ edge.
- Rate limit/login+pairing+change-password+pc-policy: 5 ครั้งใน 10 นาที → ล็อก 15 นาที (+ progressive delay, bucket ระยะไกล); `POST /api/auth/pc-policy` ปฏิเสธ ON→OFF เมื่อยังไม่มีรหัสผ่าน (`PASSWORD_NOT_SET`) ภายใน `settings.lock`
- เก็บเฉพาะ hash: session/device token และ `pending-pairing.json` เก็บเฉพาะ SHA-256 hash (ลบแบบ fail-closed `unlinkSync` ก่อนออก pass/ยืนยันยกเลิก),
  ห้าม log/เขียน raw token หรือรหัสผ่าน
- Backup export ห้ามมี `passwordHash`/`passwordSalt`/`sessions.json`/`devices.json`/`pending-pairing.json`/`security-audit.jsonl`/`settings.backup`.
  Remote state/settings/backup ตัด source paths ออก และ `/api/state`/settings/backup export ตัด `settings.backup` ทั้งก้อน; `Store.importBackup` ไม่รับ `backup` จากไฟล์ที่นำเข้าและคงค่าของเครื่องนี้. Settings patch ระยะไกลทิ้งฟิลด์ path ทั้งสาม.
  Import คง credential, `auth.requirePasswordOnPc`, โหมดและค่าประตูที่เปิดอยู่ รวมถึง paths ที่ไม่มีในไฟล์สำรอง.
- OABC path guard: `inspectEntry` ต้องคืน `{reparsePoint: boolean, verified?: true}` ชัดเจนและ fail-closed
  (throw/ไม่มีผล/หลักฐานผิดรูป/unverified → `reparse-point`); Windows strict mode `requireNativeInspection: true`
  ปฏิเสธทุก entry เมื่อไม่มี callable hook (inert บน non-Windows) — production callers ยังไม่เปิด strict เพราะยังไม่มี
  native inspector. native updater เปิดเป็นค่าเริ่มต้นตั้งแต่ 2.1.0
  (`ORCA_CONSOLE_ENABLE_NATIVE_UPDATER` ค่าอื่นที่ไม่ใช่ `1` = ปิด: ไม่มี plugin, คืน `UPDATER_SUSPENDED`, ไม่แตะ feed); ต้องถามเจ้าของก่อนติดตั้งและปิด backend ใน `on_before_exit`. M-4 quota write ต้องมี
  `expectedRelationRevision` (64 hex จาก `GET /api/quota-policy`/`/api/state`) และ flag `quotaPolicyWrite` (default OFF);
  relation change → `409 REVISION_CONFLICT` + `currentRelationRevision`, อ่าน relation/CLI ไม่ได้ → `503 RELATION_STATE_UNAVAILABLE`.
- OABC backup root capability ต้องมาจาก `validateBackupRoot` และ exact object ใน unexported
  in-process WeakSet เท่านั้น; object literal/clone/serialized copy ใช้ไม่ได้. `src/oabc-backup-acl.ts`
  ตรวจ plain local directory บน fixed local NTFS (ปฏิเสธ UNC/mapped/network/subst/removable/volume root)
  และต้องได้ protected-root set ครบ (`botHomes`, `install`, `sharedOrSynced`, `checkout`) โดยไม่ทับ
  มิฉะนั้นคืน `acl-capability-unavailable`; ห้ามเพิ่ม caller ACL inspector/signer/key/override;
  injected-probe helper ใช้ทดสอบ volume เท่านั้นและ mint capability ไม่ได้; test ACL stub อยู่ `dist-test/` เท่านั้น.
- OABC retention (`oabc-backup-retention.ts`) และ restore (`oabc-backup-restore.ts`) เป็น pure
  planner: ไม่มี `node:fs`, ไม่ลบ/เขียน/stage/swap, ใช้ verified manifest `createdAt`/digest และ
  caller-supplied `now`/revision เท่านั้น. auto-prune candidate มีเฉพาะ daily/pre-change; update
  เกินจำนวนเป็น manual purge; pinned/in-use/known-good/D2/legacy/update-required/journal-referenced
  ต้อง preserve เสมอ. pre-delete/migration ต้องมี approval flag คู่ canonical ISO-UTC timestamp
  และวัด window จาก approval; future-dated snapshot ถูก preserve โดยไม่กิน window/count.
  Restore ต้องปฏิเสธ archive extension (หลัง normalize basename ด้วย NFKC+lowercase จึงกัน
  `foo．ｚｉｐ` alias) ทั้งใน source inventory, absent-marker source path ก่อน apply mapping,
  destination path และ mapped marker destination, รวมถึง non-boolean archive, portable pack ที่ไม่ได้รับ owner
  approval, protected auth/Orca-managed path, volume root, stale revision, alias-aware mapping
  overlap และ destination conflict ทุกชนิด; absent markers ต้องถูก map เป็น destination space.
  absent markers เป็น source-absence metadata ของ pure planner และไม่ถูกเทียบกับ destination
  inventory; B2 `oabc-bot-recovery.ts`/`oabc-write-routes.ts` เรียก planner แล้วและทำ runtime
  transaction: แสดง marker/destination collision ใน preview, ขอ explicit owner confirmation และมี
  verified pre-restore snapshot ก่อนลบ/เขียนทับ — marker อย่างเดียวห้ามลบหรือเขียนทับไฟล์ที่มีอยู่;
  removal ทำได้เฉพาะ path ที่อยู่ใน `missingOptional` ของ checkpoint เดิม.
- OABC B2 backend (item 371 + item 391, merge `cf59ac75`): machine-local `settings.json` `backup` (`enabled:false`, `time:'03:00'`, `cadence:'daily'|'weekly'` Monday, `retentionDays` 1..365 default 14, `folder:null`, `extraSharedRoots:[]`, `notifyWindowsOnFailure:false` persisted and reflected in status `windowsNotificationsEnabled`) is the only source of schedule/folder settings; flags `schedulerBackup`/`backupRun`/`backupRestore`/`backupPurge`/`rulesApply` stay default OFF. Routes (52 total in `API_ROUTES`; `POST /api/oabc/owner-reauth` issues single-use 30s session+credential+operation grants returned as `x-oabc-reauth` for sensitive reads/previews; `/api/oabc/snapshot` and `/api/oabc/events` are direct-loopback only; backup folder disk separation is fail-closed same-physical-disk/disk-probe-unavailable): `GET|POST /api/oabc/backup/settings` (POST partial patch persists `notifyWindowsOnFailure`; owner `currentPassword` + recheck), `POST /api/oabc/backup/retry`, `GET /api/oabc/backup/status`, `GET /api/oabc/bots` (safe resolved/unresolved local bot list, flag any of rulesApply/backupRestore/backupRun/schedulerBackup, `502 BOT_LIST_FAILED` on read failure), `GET /api/oabc/backup/packs?botId=&category=` (server-verified packs with `backupId/botId/category/createdAt/complete/partial/manifestSha256` + `skipped[{category,backupId,reason}]`; safe `409 folder-unset|folder-unavailable|checkout-refused|folder-missing|folder-invalid|packs-unavailable`, `400` bad query), and `POST /api/oabc/write/{preview,confirm,recover/preview,recover/confirm,keep,secret-approval}` + `GET /api/oabc/write/interrupted`. Preview/recovery `diff[]` now carries bounded redacted `lineDiff {available, reason?: binary|unreadable|changed|too-large|limit, hunks[{oldStart,oldLines,newStart,newLines,lines[{type,oldLine,newLine,text?,redacted?,textTruncated?}]}], truncated, redactedLines}` with redacted lines having no `text`, plus top-level `diffTruncated`/`omissionsTruncated`/`manifestTruncated`; `binding.physicalHome` is opaque `home_<64 hex>`, binding scope/destinations/mappings hold only safe paths, Rules diff masks configured paths to `[path:*]`/`[path]`, and previews may return `409 unsafe-label`/`soul-changed`. All these routes are `access:'auth'`, `loopbackOnly:true` (PC-only); POST requires JSON (≤16 KiB), feature flag (else `403 FEATURE_DISABLED`), owner `currentPassword` + credential recheck under the settings guard where applicable, and the B2 job lock (`<DATA_DIR>/locks/oabc-b2-job.lock`) before the B1b `backup-snapshot` lock (`<backup root>/.staging/locks/`). Secret approval skips the wrapper lock (`lock:false`) but its handler acquires the same B2 job lock before the settings guard/credential recheck and can return `409 busy`. Initial lock-acquisition contention returns `busy` with no changes to bot files, markers, packs or job completion data (a scheduled tick can still update its due key and transient status while attempting the lock); after a run starts lease loss or a qualifying busy result preserves completed outcomes/retention/`unresolvedPublication` and can leave a published pack in place on failed rollback. The slot is not marked complete only for `publish-unresolved` or lease loss detected before finalization; for a scheduled run, `finalizeJobResult` can record `lastOutcome` and attempt persistence while still owning the lease, then a later `RELEASE_FAILED` turns the reply into `busy/lock-release-failed` while preserving `lastOutcome`, so the next tick can report `slot-done`. Write confirm/recovery preflight the swap helper before creating a checkpoint or marker and answer `409 SWAP_HELPER_UNAVAILABLE` (`reason: helper-missing|helper-unsafe|helper-not-runnable|helper-unverified|helper-unresponsive`, `outcomeCode: helper-unavailable`) without writing; a helper needs a matching SHA-256 pin from `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` or `oabc-swap-helper-pin.json` at the app root / `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE` (generated by `scripts/oabc-swap-helper-pin.mjs`; Tauri `beforeBundleCommand` regenerates and bundles it as `server/oabc-swap-helper-pin.json`, and `scripts/tauri-build.mjs` passes `--no-binary-patching` so the bundler does not rewrite the executable after that hook (packaged bytes match the pin) while rejecting Authenticode signing fail-closed; auto-resolution skips an unpinned/mismatched release when debug matches); handler task exceptions answer sanitized `500 INTERNAL_ERROR` rather than `LOCK_FAILED`; failing bot discovery in backup retry surfaces `folder-required` (`folder-unset`/`folder-invalid`) when the folder is the blocking cause; CLI `server.lock` errors distinguish live contention from malformed JSON. P3-7 route-walk skips `oabc-events` SSE (covered by the separate two-field frame test in `src/server-v2.test.ts`), checks both `validateOk` and `validateError` are callable on non-SSE fixtures, then invokes only the validator matching the response; while OABC flags are OFF the disabled fixture's `validateOk` fails any 2xx and `validateError` checks the explicit `403 {ok:false, code:'FEATURE_DISABLED', error}`. Never bypass flags/Gates.
  Folder validation always refuses any folder inside a Git checkout and protected-root overlap; shared/synced roots are OneDrive env (`OneDrive`, `OneDriveConsumer`, `OneDriveCommercial`) + owner `extraSharedRoots` (no Dropbox/Google detection), missing folder validates parent and creates only with `confirmCreate:true`, same-disk and unprovable disk separation are refused fail-closed (`same-physical-disk`/`disk-probe-unavailable`, no warning). Folder-dependent operations need a valid folder (`folder-required` otherwise); Keep and secret approval do not require a configured backup folder. State lives in `<DATA_DIR>/oabc-write/` (`secret-approvals.json`, `interrupted/<bot-id>.json`, `backup-schedule-state.json` best-effort); the in-memory notify ring is capped at 100 entries, `latestByBot` is a separate uncapped map, and there is no Windows native delivery with switch default OFF; cleaner accepted gap is writer/path substitution between final check and unlink; publish fence checks the B2 lease before/after rename and reports `unresolvedPublication {category, backupId, botId}` if rollback after lease loss fails (slot not marked complete for this unresolved-publication case; identifiers are not persisted across restart). Scheduled run catches up only the latest local slot under the settings mutation guard; manual retry catches job throws into a failed event. Update `architecture.md` (§2.1/§4.2/§5), `known-issues.md`, `security.md`, `oabc-foundations.md`, `design/09` and setup/test docs with any B2 contract change.
- OABC Part F UI (items 389 + 391; first merge `a5bbe4d`): legacy Settings backup workspace `public/components/settings-panel.js` + `public/app.js` API/state are wired to the B2 routes (`GET|POST /api/oabc/backup/settings`, `GET /api/oabc/backup/status`, `POST /api/oabc/backup/retry`, `GET /api/oabc/write/interrupted`, `GET /api/oabc/bots`, `GET /api/oabc/backup/packs?botId=&category=`, `POST /api/oabc/write/{preview,confirm,recover/preview,recover/confirm,keep,secret-approval}`); `public/oabc.js` only corrects notification default copy (backup-failure and Windows switches default OFF, verified quota stop remains ON) and that OABC preview stays synthetic. All 11 production flags stay default OFF; capability disabled state is tracked per flag (`settingsDisabled`/`statusDisabled` from `schedulerBackup`, `rulesDisabled` from `rulesApply`, `restoreDisabled` from `backupRestore`/interrupted listing, `retryDisabled` from `backupRun`, `approvalDisabled` from the server approval gate, `localBotsDisabled` from bots list, `verifiedPacksDisabled` from packs list) so one `403 FEATURE_DISABLED` never disables unrelated controls. UI covers backup settings (enable/03:00/daily|weekly Monday/14-day/folder, clear checkout refusal, fail-closed same-disk refusal, explicit `confirmCreate:true` creation), status (failed/incomplete/busy events, safe omissions with truncation warning even for zero rows, retention, `unresolvedPublication` with opaque IDs only, retry details preserved), preview/recovery rendering the real bounded redacted line diff (context/add/remove with line numbers, `[redacted line hidden]` line-number-only marker with text dropped at normalization, `textTruncated`, `redactedLines`, per-file truncation, localized unavailable reasons binary/unreadable/changed/too-large/limit, top-level `diffTruncated`/`omissionsTruncated`/`manifestTruncated` warnings, localized `409 unsafe-label`/`soul-changed`), local bots selector (resolved/unresolved + reason, safe options fill `data-backup-preview-bot`, loading/empty/disabled/error), verified pack selector for "Choose another verified copy" (complete/partial, createdAt, backupId, skipped count/reasons, selection fills marker category/backupId, safe `folder-unset`/`folder-unavailable`/`checkout-refused`/`folder-missing`/`folder-invalid`/`FEATURE_DISABLED` fallbacks), matched secret lines/values never rendered and name matches not approvable, eligible text-omission approval via owner-password modal with password cleared immediately and never stored (status approval queues one fresh status load behind any active load via `queueIfLoading`, no overlapping GET), all three interrupted-write choices (`restore-named`, `restore-other`, `keep`; unreadable marker/checkpoint disables only named restore; recovery preview needs fresh password and explicit unchecked removal), and the persisted Windows notification switch `backup.notifyWindowsOnFailure` (read from settings GET default OFF, owner-password modal + POST backup settings + top-level `currentPassword`, saved/error notice, cancel/failure revert, survives refresh via settings/status; native Windows OS toast delivery is still not wired and the copy says so). No new public asset was added so `scripts/artifact-rules.mjs` allowlists are unchanged. `src/oabc-part-f-ui.test.ts` now has 12 tests; `src/oabc-ui.test.ts` has 101 tests (real headless-Chrome flow updated for persisted switch/env, bots selector, redacted line diff and verified pack selector); `src/oabc-preview-diff.ts`/`src/oabc-list-notify-routes.ts`/`src/oabc-path-guard.ts` tests are registered in `test:all` (now 51 test files = 50 `dist-test` + `tools/oabc-visual-cleanup.test.mjs`) and focused `test:oabc-preview-diff`/`test:oabc-list-notify-routes`/`test:oabc-path-guard`; UI pair passes 113 tests. `full-run-f1-merge.log` recorded a load/timing flake in `oabc-foundations.test.js` (`withProcessLock` release contention `RELEASE_FAILED`/`claim-contended`, full run 1942 pass/1 fail, standalone 61/61 pass). Update `README.md`, `known-issues.md`, `architecture.md` (§2.3/§5), `oabc-foundations.md` (§11), `setup-run-test-build.md`, `design/09`, `design/01`, `design/04` and this skill with any Part F UI change.
- หน้าหลัก `/` คือ `public/next.html` + `public/next/` แยกจากหน้าเดิม (`/index.html`) ทั้งหมด ข้อความต้องผ่าน `tr()` ใน `next/lang.js` อ่าน
  `.agents/skills/oabc-pixel-ui/SKILL.md` ก่อนแก้หน้าตา. งานบอทมาจาก `src/oabc-bot-work.ts`
  (`GET /api/oabc/bot-work`, `POST /api/oabc/bot-work/open`, PC-only, `no-store`), ชื่อจริง โปรเจกต์ รายงานจาก `src/oabc-owner-view.ts`; ข้อความจากบอทต้อง escape
  และห้ามส่งคำตอบแทนเจ้าของ. การแก้โปรไฟล์ผ่าน `next/edit.js` กับ reducer เดิมเท่านั้น และต้องแปลง id ทึบเป็นของจริงก่อนส่ง. ไฟล์ใหม่ต้องเพิ่มใน `scripts/artifact-rules.mjs`.
  มือถือใช้ `GET /api/phone-summary` เท่านั้น (สถานะ จำนวน และชื่อบอทเฉพาะเครื่องที่จับคู่) ห้ามเพิ่มข้อความของบอทในนั้น.
- OABC P2 shell อยู่ใน `public/oabc.js` + `public/oabc.css` (scope `#oabcSurface`) และใช้
  `public/oabc-home-preview.json` แบบ read-only preview: ห้ามเพิ่ม `/api/*`, event stream,
  external navigation, item deep link หรือ answer write ให้ Home ใน chunks 1–2. Projects/Bots/Tools
  และ Settings ส่วนอื่นเป็น synthetic-only read surfaces; Settings มีห้าหมวดตาม §9 และ notification
  draft แบบ session-only (ค่าเริ่มต้น backup failure + verified quota stop, ไม่มี persist/OS toast);
  Settings > Advanced > Access (chunk 12) เป็น surface เดียวที่ต่อ route จริง: อ่าน
  `GET /api/remote-access` และเปลี่ยนโหมดผ่าน `POST /api/remote-access/mode` ซึ่งเป็น auth + PC-only
  route เดิม — ห้ามเพิ่ม adapter, route หรือ bypass ใหม่; remote caller ดูสถานะได้อย่างเดียว. แอปมือถือ
  เป็น Coming soon ที่ไม่มี action, pairing/remember-login ห้ามแก้ และคอนโซลเดิมต้องเข้าถึงได้;
  Projects มี fixture search/selection/detail และ Bots
  มี fixture list/detail/read-only tabs; History/Reports ใช้ timeline, filters, diff และ archive report
  preview จาก fixture เท่านั้น, ไม่อ่าน store/Orca และไม่มี revert/archive write; Help ใช้ typed
  fixed-content issue preview กับ boolean optional fields, fail-closed validator, inert preview ของ
  exact planned GitHub URL และ UTF-8/percent-encoded 2,000-byte boundary; local copy/review เท่านั้น,
  no persistence, network หรือ GitHub navigation ใน P2. Settings กลับไปหน้าตั้งค่าเดิมได้.
  คอนโซลเดิมต้องเข้าถึงได้
  ผ่าน `#legacySurface` เสมอ และ `npm run test:oabc-ui` (รวม `dist-test/oabc-ui.test.js` และ
  `dist-test/oabc-part-f-ui.test.js` ของ Part F UI) ต้องผ่าน. ใช้ `npm run test:oabc-visual`
  สำหรับ 104-capture screenshot matrix (รวม scaffold/template previews และ access modes) และ automated key pass
  รวม Tab/Shift+Tab wrap, Escape/focus restore, Ctrl+K, notification dedup และ migration/setup-skip
  E2E บน fixture server/temporary DATA_DIR.
- OABC brand assets อยู่ใต้ `public/assets/brand/` (SVG/PNG) และ `public/assets/fonts/`
  (Space Grotesk + SIL OFL) เท่านั้น; Windows icon/tray อยู่ `src-tauri/icons/` ตาม
  `TAURI_ICON_FILES` และ `bundle.icon` ต้องตรง exact. ห้ามเพิ่ม/เปลี่ยนชื่อ/ลบ asset
  โดยไม่อัปเดต `scripts/artifact-rules.mjs`, verifier และ `npm run test:brand-assets`;
  accent ของ logo คือ `#FF5C16` เท่านั้น ห้ามมี teal `#14B8A6` ตกค้าง.
- OABC rules Markdown (item 339 / 2A): `src/oabc-rules-store.ts`
  `scanRulesMarkdown(input, kind)` is the one shared grammar for private,
  template, group and soul text (transport checks UTF-8/BOM/control/TAB/1 MiB;
  grammar rejects indentation, quotes, other list markers, links, raw HTML,
  malformed ATX and unclosed fences; accepts `- ` lists, single-backtick spans,
  closed backtick fences and literal `* * *`). Renderer uses it for every piece,
  inserts `\n\n* * *\n\n` between list/list pieces, scans the complete final
  SOUL bytes once and verifies expected headings plus pinned Group 8 suffix
  before returning bytes; `RULES_RENDERER_SCHEMA_VERSION` is 2 and render/store
  errors expose `diagnostic { reason, line[, source] }`.
  Installed rules status/upgrade API (item 391 / e8207): `inspectInstalledRules(options)` is
  non-throwing with status `absent|current|upgrade-needed|recovery-needed|invalid|defaults-unavailable`,
  sanitized errors and opaque recovery `{backupId, manifestSha256, state, backupVerified}`;
  `upgradeInstalledRules(options)` runs under the rules-store process lock, returns read-only
  `absent` for a missing root, recovers interrupted journals from verified backups, writes a verified
  full-store backup under `<DATA_DIR>/rules-backups/<backupId>/payload/` with `backup-manifest.json`
  (custom files/empty dirs/top-level manifest preserved), flushes durable
  `rules-upgrade-transaction.json` before publish, refreshes bundled defaults preserving
  custom/private data/settings, rolls back verified bytes or reports `RULES_ROLLBACK_FAILED` with
  `rollbackFailed` and opaque `backupId`, and returns
  `{status, changed, backup, store, previousCatalogSha256, catalogSha256, updatedFiles, preservedFiles, recoveredFromBackupId}`.
  Offline owner-local CLI: `DATA_DIR=<folder> node dist/oabc-rules-store.js [--check|--dry-run|--apply|--restore <backupId>]` (default report-only, sanitized JSON). No HTTP route/UI yet; `rulesApply` remains default OFF. Do not make `loadRulesStore` overwrite a stale store; wire an explicit upgrade call before enabling `rulesApply`.
- `init` migration, setup, การเปลี่ยนรหัสผ่าน, `setRequirePasswordOnPc`, `resetPassword`, การตรวจ credential ก่อนออก session และการเขียน settings ใช้คิว `settings.json` + cross-process `settings.lock` (serialize การยึด/ตรวจซ้ำ/กู้ stale lock เมื่อ PID ตาย/ปล่อย ใต้ `withLockGuard` ร่วมกับ `server.lock`: Windows ใช้ kernel exclusive named pipe ที่ OS ปลดเมื่อโปรเซสตาย; แพลตฟอร์มอื่นเตรียม temp dir + `owner.json` `{ pid, instanceId }` แล้ว `rename` เป็น `guardDir` แบบ atomic ไม่เกิด guard ว่าง, ไม่ลบเจ้าของที่ยังมีชีวิตตามอายุไฟล์, ผูก stale recovery กับ `instanceId` เดิมด้วย monotonic claim + re-read และกู้คืน legacy ownerless guard ด้วย external claim นอก `guardDir`)
  ร่วมกันต่อ DATA_DIR. การออก session ที่ยืนยันรหัสเดิมแข่งกับการเปลี่ยนรหัสผ่านหรือรีเซ็ตต้องถูกปฏิเสธหลัง revoke.
- Logout ปกติเพิกถอน per-device pass ของผู้เรียกบน server. ผู้เรียกระยะไกลใช้ pass ของตนเพื่อเพิกถอนเครื่องตนเองได้.
- change-password ที่ติ๊ก `signOutAllDevices`: ออกจากระบบทุกเครื่องรวมผู้เรียก ไม่สร้างเซสชันใหม่
  และไม่คืน raw token ใน JSON body (UI พากลับหน้า login)
- อ่านไฟล์ภายนอกได้เฉพาะ `.json` ใต้ allowed roots ผ่าน `validateAllowedReadPath`
- รุ่น Windows ที่ติดตั้งใช้ backend จาก resource bundle และ Node จาก Program Files ที่ Windows ระบุ.
  IPC ของ WebView `main` ที่ origin ของ backend มีเฉพาะ Rust wrappers ที่ UI ใช้ (dynamic capability ไม่มี static file).
  installer เป็น per-user NSIS ที่ `%LOCALAPPDATA%\<productName>`; ตอนนี้ productName `Orca Agentic Bot Console`,
  identifier `com.orca.oabc`, updater endpoint `4ek-1/orca-agentic-bot-console`, executable ยังชื่อ `orca-console.exe`,
  pubkey เป็น public key ของ OABC updater keypair v2.0.0, data dir ยัง `%USERPROFILE%\.orca\console-data`; native updater เปิดเป็นค่าเริ่มต้น
  และต้องตรวจ NSIS upgrade identity/migration จาก `com.orca.console`.
  WebView2 ใช้ `downloadBootstrapper` และ Tray เลือก `tray-16/24/32.png` ตาม system DPI.
- ห้าม commit secret, key, token, อีเมลจริง, IP จริง หรือ path ผู้ใช้จริง

## กฎการอัปเดต (บังคับ)

**ทุกการแก้โค้ดต้องอัปเดตไฟล์หัวข้อใน `docs/handbook/` ที่เกี่ยวข้องและดัชนี `docs/HANDBOOK.md`
เมื่อข้อมูลเดิมกลายเป็นผิด และอัปเดตไฟล์สกิลนี้เมื่อคำแนะนำสั้นๆ เปลี่ยน**
ถ้าพฤติกรรม/สัญญาเปลี่ยน ต้องอัปเดต `docs/design/` ที่เกี่ยวข้อง (`01`, `03`, `04`) ด้วย
และ `README.md` เมื่อสิ่งที่ผู้ใช้เห็นเปลี่ยน

รายละเอียดทั้งหมดอยู่ใน `AGENTS.md` — ถ้าไม่แน่ใจ ให้ยึด HANDBOOK เป็นแหล่งความจริง


## Profile editor

`public/components/profile-editor-state.js` is the single owner of profile drafts, notices and tickets; `public/app.js` only renders `view` and runs effects. One press is at most one write, every write proves the displayed/inspected revisions, and a hung write blocks later writes until reload (unsaved edits are then lost). The auth session number (Amendment 4) lives in `app.js` page memory; a current/unknown 401 signs out and cancels a held resume, an older one settles only its own ticket, and OABC refresh sends 401/403 through the same adapter. Read after Save (item 363 piece 1): an ordinary Settings reload outstanding at Save dispatch with the current cache generation, or started during Save, earns one tagged ordinary follow-up read at matching settlement (success, 400, 409 or network/status 0), issued after notices/comparison; auth loss cancels it, a tagged follow-up cannot earn another read, later edits stay protected, Save replies never set selection, and Delete never earns an automatic read. `App.load` and `runEditorReload` share that validated/apply/supplementary runner. Draw gate (item 363 piece 2): `public/components/render-gate.js` (`OrcaRenderGate`, classic script listed in `PUBLIC_FILES`, loaded before `profile-editor-state.js`/`app.js`) queues one background paint per root (default background; local navigation/edit/discard/language/`Refresh now` pass `background === false` as direct draws from stored values), holds for focused ordinary text (owned by its form while focus moves to another control inside it, released on leaving/submit/reset/refresh/page exit)/filled password/active pointer/key/IME/`select:open` with subtree occupancy blocking ancestor replacement, releases through window capture events/blur/hidden/removed targets and later-task rechecks, uses one two-minute inactivity deadline per waiting root (renews on activity in the root, clears and announces a filled password at expiry, expires stale transient holds, still respects ordinary text focus, rechecks visibility return, no polling loop), and shows a body-level `Refresh pending.`/`Refresh now` note outside replaceable roots. It never captures/restores DOM values or stores passwords. `app.js` routes `#view`, `#quotaStrip`, `#warnings`, `#profileConflict`, department cards and replies through the gate; picker focus restores with `preventScroll`; failed desktop/PC-policy/legacy remote-mode writes and quota-guard clamp update controls from stored settings in place while a held root stays mounted; an already-satisfied PC-policy intent sends no write, and a successful quota-policy Save clears only the unedited submitted password so newer typing survives; refused blank/duplicate choices redraw from stored state and refocus the edited row/field. Advanced status split and OABC auth cleanup (item 363 piece 3): OABC Home/coming pages draw through `OrcaRenderGate` (background replies/snapshots, direct navigation/language/edits); Advanced keeps `[data-remote-status-root]` (heading/status tabs/notices plus connection-status card with Tailscale badge, active link/Copy link, Cloudflare details and guidance) apart from `[data-remote-form-root]` (mode fieldset, password field and actions) both `display: contents`, so status, EN/TH notice keys and authoritative active-link add/removal update while a held form root keeps its password. State keeps pending mode, notice key, visit/request sequence and snapshot-hint fields but no password; every visit/Check status reads, differing snapshot hints issue one extra GET per hint mode with latest pending hint/reset on agreement, newest current visit/session reply wins and Save start invalidates older GETs. Check status/Save use `OrcaApp.api` and 401 exits through shared sign-in with no local Retry; failed status disables Save with zero POST keeping choice/password and syncing held controls in place; local validation fails closed with no POST; refused/failed mode writes clear pending choice and sync radios to stored mode; success clears an unedited password and stores `remoteSaved` as a key; leaving/Back/Legacy/sign-out/current 401/stop clear credentials. `applyAuthLossUi` cancels queued gate work and clears auth/legacy/OABC passwords once before hiding, notifies `onAuthLoss` (OABC resets remote pending mode/status/password), OABC snapshot teardown follows `handleUnauthorized`, older 401s stay inert, login/setup/pair clears auth fields, and tab leave/logout clear managed passwords. Blocked, Departments, choice and preview guards (item 363 piece 4): global/department blocked-rule Remove controls carry a stable `data-target-rule-id` plus JSON tuple, duplicate occurrence and painted-list proof (`data-target-rule`/`data-target-occurrence`/`data-target-proof`/`data-target-index`), and choice rows carry `data-choice-key`/`data-choice-occurrence` plus the list's `data-choice-proof`; remove, held Move and select change handlers resolve the painted rule by ID against fresh state and verify the matched fresh rule still has the painted tuple (a vanished ID, duplicate ID or tuple changed under the same ID never falls back to another rule; legacy rules without an ID use tuple+proof) and resolve a choice row by a tuple unique on both painted and fresh sides after reorder, using position for ambiguous tuples on either side only while the painted list still matches fresh state. Otherwise reject, show `Changed since this view. Check and try again.`, keep the fresh order and repaint; a held Move applies the painted move direction from the fresh position. Departments Show/Hide reads its intended hidden state from painted `data-hidden`, sends no write when fresh `hidden` already matches (keeping other keys) and resets the live Add Department form after save; blocked-panel resets its live rule form. Auto-pick preview is kept in `App.ui.autopickPreview` (token/dept/profile/html) only while current, resolved from a live result host with no detached mount registry: leaving the profile tab, switching profile, applying state, `showOabc` leaving Legacy, `App.touch` edits or a new preview clears the record and blanks the mounted result host in its card (so pending or settled output does not stay stuck), so late 200/500 replies are ignored and returning or another profile shows blank; `render-gate.js` stays 160 lines and `redraw.js` stays absent. Focused Chrome cases are appended to `src/oabc-browser-evidence.test.ts`; never edit `src/oabc-g2-adapter-browser.test.ts` for this work and never bring back `redraw.js`. `src/oabc-g2-adapter-browser.test.ts` is the high-risk adapter Chrome suite. Update the reducer tests, UI/browser evidence and `docs/design/08-profile-editor-state.md` with any contract change.

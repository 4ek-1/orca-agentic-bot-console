# Orca Console — Known issues and open work

Index: [`docs/HANDBOOK.md`](../HANDBOOK.md)

รายการเหล่านี้ **ยังไม่บล็อก PR ปัจจุบัน** แต่ต้องตัดสินใจ/แก้ก่อนใช้งานจริงเต็มรูปแบบ
เมื่อแก้ข้อใดเสร็จ ให้ลบข้อนั้นออกจากไฟล์นี้และอัปเดต design doc ที่เกี่ยวข้อง

---

## 0. ขอบเขตแพลตฟอร์มของรุ่นนี้

**รุ่นนี้รองรับเฉพาะ Windows เท่านั้น** (โปรแกรมเดสก์ท็อป Windows/Tauri + WebView2 และหน้าเว็บที่รันบน
Windows เครื่องเดียวกัน). **Linux และ Android ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้**. ข้อความด้านล่าง
ที่อธิบายเส้นทางโค้ด `O_TMPFILE`/`linkat`, POSIX หรือพฤติกรรมบน Linux/Android เป็นสัญญาของโค้ด
เท่านั้น ไม่ใช่หลักฐานว่าแพลตฟอร์มเหล่านั้นผ่านการทดสอบ ผ่าน build หรือพร้อมใช้งาน; ห้ามเขียนหรือ
ตีความว่า Linux/Android ผ่านในรุ่นนี้.

## 1. Security headers / CSP

server ส่ง `Content-Security-Policy` พร้อม `frame-ancestors 'none'` แล้ว และ
`src-tauri/tauri.conf.json` ตั้ง `app.security.csp` ให้สอดคล้องกัน (inline style ยังอนุญาตผ่าน
`style-src 'unsafe-inline'` เพราะ component สร้าง `style="..."`). ยังไม่ได้ส่ง
`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` — เพิ่มได้โดยไม่กระทบ CSP ปัจจุบัน.

## 2. อายุ per-device pass ฝั่งเซิร์ฟเวอร์ (หลัง 2.0.0)

Cookie ของเครื่องที่จับคู่มีอายุ 365 วัน. Per-device pass ฝั่งเซิร์ฟเวอร์ยังใช้งานได้จนกว่าจะถูกเพิกถอน
ผ่านการออกจากระบบหรือการจัดการอุปกรณ์. งานหลัง 2.0.0 คือเพิ่มอายุ pass ที่เซิร์ฟเวอร์และย้ายข้อมูลของอุปกรณ์เดิม.

## 3. ขอบเขต token ใน JSON ของ login/setup/pairing

`POST /api/login`, `POST /api/setup` และ `POST /api/pairing/redeem` ใน `src/routes.ts`
คืน `token` ใน body พร้อม cookie
ฝั่ง browser ใช้ cookie แต่ token ใน body อาจรั่วผ่าน log/extension/XSS ได้
ต้องตัดสินใจว่าจะคงไว้สำหรับ API client หรือเอาออก
(`POST /api/change-password` ไม่คืน `token` ใน body อีกต่อไป — ดู [`security.md`](./security.md) §2)

## 4. `logout allPasswordSessions` จากมือถือ

แก้แล้ว: `POST /api/logout` ที่มี `{ allPasswordSessions: true }` หรือ `{ allDevices: true }`
จากผู้เรียกระยะไกล (ไม่ใช่ direct loopback) ตอบ `403 REMOTE_BULK_LOGOUT_FORBIDDEN` และไม่แตะ store.
บนเครื่องคอมหลัก (direct loopback) bulk revoke ยังต้องยืนยันรหัสผ่านเจ้าของ (`currentPassword`)
ทุกครั้ง แม้จะมาจาก cookie หรือ loopback auto-login; ไม่มี/ผิดได้ `403 OWNER_REAUTH_REQUIRED` /
`401 OWNER_REAUTH_FAILED` โดยไม่เพิกถอน. ผู้เรียกระยะไกลออกจากระบบได้เฉพาะ session/per-device pass
ของตนเอง และการออกจากระบบเดี่ยวบนคอมหลักยังไม่ต้องใช้รหัสผ่าน.

## 5. normalize `departmentsConfig` ตอน import

`importBackup` เขียน `payload.departmentsConfig` ดิบลงไฟล์ (ไม่ผ่าน `normalizeDepartmentsConfig`
เหมือน `POST /api/departments/config`) backup ที่ผิดรูปอาจทำให้ config เพี้ยน ควร normalize ก่อนเขียน

## 6. ไม่มี Job Object สำหรับ `node.exe` เมื่อ kill แรง

Tauri ปิด child ตอนออกจากโปรแกรม/ติดตั้งอัปเดต แต่ถ้าโปรเซส Orca Console ถูก force-kill
`node.exe` อาจค้างและยึดพอร์ต เปิดครั้งถัดไปจะเจอ “เริ่มเซิร์ฟเวอร์ไม่สำเร็จ” (W5 ข้อ 10)
ทางแก้คือ Job Object ที่มี `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`

## 7. Tailscale Funnel จริง + QR มือถือจริงยังไม่ทดสอบ

เทสต์ทั้งหมดใช้ fake CLI ต้องทดสอบ Funnel/Serve/Cloudflare Named Tunnel บนเครื่องจริง
และสแกน QR ด้วยมือถือจริง (ระหว่างพัฒนาห้ามเปิด Funnel ค้างไว้)
Cloudflare ต้องเปิด Protect with Access ใน connector สำหรับ audience ที่กำหนด และบังคับ HTTPS ที่ edge.
สถานะใน Orca แสดงค่าที่ผู้ดูแลยืนยันเกี่ยวกับนโยบาย Access และสถานะโปรเซสในเครื่อง.

## 8. Node.js จากตัวจัดการเวอร์ชัน (nvm / fnm / Volta / scoop) หรือโฟลเดอร์อื่นขึ้น Dialog “ต้องติดตั้ง Node.js 22”

โปรแกรม Windows (Tauri) ตรวจหา `node.exe` เฉพาะที่โฟลเดอร์ `Program Files\nodejs\node.exe` ที่ได้จาก Win32 API `SHGetFolderPathW(CSIDL_PROGRAM_FILES)` เพื่อปิดความเสี่ยง `PATH`/`cwd` hijack (`src-tauri/src/server_manager.rs:47-74`) และไม่อ่าน `PATH` หรือ `%ProgramFiles%`
ดังนั้นการติดตั้งผ่านตัวจัดการเวอร์ชัน (`nvm-windows`, `fnm`, `Volta`, `scoop`, `mise`), รุ่น 32-bit (`Program Files (x86)`) หรือโฟลเดอร์กำหนดเองที่อยู่เฉพาะบน `PATH`/โฟลเดอร์อื่นจะแสดง Dialog “ต้องติดตั้ง Node.js 22 LTS” (หากตัวจัดการเวอร์ชันวางหรือเชื่อม symlink/junction ของ `node.exe` ไว้ที่ตำแหน่งมาตรฐาน `Program Files\nodejs\node.exe` จริง การตรวจจะผ่านได้ตามปกติ)
**ทางแก้ชั่วคราว:** ติดตั้งตัวติดตั้งมาตรฐาน 64-bit จาก <https://nodejs.org/> ในตำแหน่งเริ่มต้น (`C:\Program Files\nodejs\`)

## 9. ข้อสังเกตจากการเดินตรวจแอปจริง (sweep) — ยังไม่แก้

- เทสต์ `Blocker 3: settings.lock recovers ...` อาจล้มด้วย `EPERM` เป็นครั้งคราวบน Windows (หน่วงจากการเปิด/ลบ `settings.lock` ซ้ำเร็ว ๆ); รันซ้ำผ่าน
- รีโหลดหน้าเว็บกลับไปแท็บ “โปรไฟล์” เสมอ (ไม่จำแท็บปัจจุบัน)

## 10. H5-5 (อัปเดตเซ็นแล้ว→เซ็นแล้ว)

2.0.0 ปิดอัปเดตในแอปไว้ จึงต้องติดตั้ง 2.1.0 ทับด้วยมือหนึ่งครั้ง. ก่อนปล่อย 2.1.0 ใช้ตัวซ้อม `tools/update-rehearsal.mjs` (ดู `release.md`);
การอัปเดตด้วยไฟล์ที่ปล่อยจริงตรวจได้ครั้งแรกตอนมีรุ่นใหม่กว่า 2.1.0.

## 11. Cloudflare Access JWT ยังไม่ได้ตรวจที่ origin

Cloudflare Named Tunnel ควรเปิด Protect with Access สำหรับ audience ของแอปและบังคับ HTTPS ที่ edge.

## 13. บันทึก audit ล้มเหลวหลังเปลี่ยนนโยบายรหัสผ่านบน PC

`Store.setRequirePasswordOnPc()` เขียน `settings.json` ก่อน แล้วเรียก `appendSecurityAudit()` โดยไม่ตรวจผล `false` และไม่คืนค่า settings เดิมเมื่อเขียน audit ไม่สำเร็จ (`src/store.ts`, ราวบรรทัด 1095–1148). ผลคือ API อาจรายงานว่าสำเร็จทั้งที่ไม่มี audit record; ควรทำให้การเปลี่ยนนโยบายกับ audit เป็น transaction หรือคืนข้อผิดพลาดและ rollback.

## 14. การยืนยันทางกายภาพของ CLI เชื่อ flag ที่เรียกได้จากโปรเซสในเครื่อง

`src/reset-password-cli.ts` ยอมรับ `--yes-physical-confirm` โดยตรงเพื่อข้าม TTY และ prompt. Tauri เรียก flag นี้หลังเจ้าของยืนยันผ่าน native dialog และ `server.lock` ป้องกันการรีเซ็ตขณะ backend ทำงาน แต่โปรเซสอื่นบนเครื่องเดียวกันสามารถเรียก CLI ด้วย flag นี้ได้โดยตรง (และ CLI แบบ manual ยังรันภายใต้ environment ของผู้เรียก). นี่เป็นข้อจำกัดใน threat model ของเครื่องที่ผู้โจมตีรันโปรเซสได้อยู่แล้ว ไม่ใช่เส้นทาง HTTP หรือการ bypass auth จากระยะไกล; ควรทำให้ขอบเขตนี้ชัดในคู่มือก่อนใช้งานจริง.

## 15. Named-pipe lock ไม่มี DACL ระบุไว้

ควรจำกัดสิทธิ์การเข้าถึง IPC ที่ใช้ประสาน lock บน Windows. การเข้าถึงผ่านเครือข่ายขึ้นกับการตั้งค่า SMB และสิทธิ์ของ Windows; จากการตรวจนี้ไม่พบหลักฐานว่าประเด็นนี้มีผลต่อการยืนยันตัวตนหรือการเข้าถึงจากอินเทอร์เน็ต.

## 16. Lock ไม่ครอบคลุมไฟล์ sessions, devices และ pending pairing

`settings.lock` คุ้มครองการเปลี่ยน `settings.json`; settings mutations ก็มีคิวร่วมกันต่อ data directory ภายในโปรเซสแล้ว. อย่างไรก็ตาม การอ่าน/เขียน `sessions.json` ใช้เพียง session mutation queue ในโปรเซส, ส่วน `devices.json` และ `pending-pairing.json` ยังไม่มี lock ข้ามโปรเซสที่สอดคล้องกัน. หากหลายโปรเซสเขียน DATA_DIR เดียวกัน การเปลี่ยนแปลงของไฟล์เหล่านี้อาจชนกันหรือเขียนทับกัน.

## 17. การเขียน `settings.json` ยังขาด file hardening บางส่วน

`Store.atomicWrite()` เขียนไฟล์ชั่วคราวแล้ว rename ทับเป้าหมาย (`src/store.ts`, ราวบรรทัด 310–314) แต่ไม่ได้ `fsync` ข้อมูล/โฟลเดอร์, ไม่กำหนด permission `0o600` ให้ไฟล์ชั่วคราว และไม่มีการตรวจ symlink ของ `settings.json` ก่อนเขียน. พิจารณาเพิ่มมาตรการเหล่านี้เพื่อให้ทนต่อไฟดับและป้องกันไฟล์ที่ถูกแทนด้วย symlink.

## 18. `readSecurityAudit()` เก็บ unknown fields จากบรรทัดที่ผ่าน validation

`isValidSecurityAuditEntry()` ตรวจชนิดและค่าของฟิลด์ที่รู้จัก แต่ `readSecurityAudit()` เพิ่ม object ที่ parse ได้ลงผลลัพธ์ตรง ๆ (`src/store.ts`, ราวบรรทัด 1025–1054). ดังนั้นฟิลด์ส่วนเกินที่ไม่อยู่ใน schema จะถูกส่งต่อและอาจถูกเขียนกลับเมื่อ audit ถูก persist; ควรสร้าง entry ใหม่จาก allowlist ของฟิลด์ที่รู้จัก.

## 19. รายการ proxy headers ใน design ไม่ตรงกับโค้ด

`src/server-v2.ts` มี `tailscale-funnel-request` ใน `PROXY_HEADERS` (ราวบรรทัด 53–64) แต่ `docs/design/01-architecture.md` §1.1.1 ยังไม่มี header นี้ในรายการ (ราวบรรทัด 133). อัปเดต design ให้ตรงกับโค้ดเมื่อแก้เอกสารรอบถัดไป.

## 21. OABC P1 stores: quota policy ผูก production บางส่วนแล้ว (อัปเดต P3)

`Store.readProjectBindings`/`readQuotaPolicy` และ `Store.writeQuotaPolicy` ถูกเพิ่มพร้อมเทสต์แล้ว และรอบ P3 นี้ **ผูก `quota-policy.json` เข้ากับ production แล้วบางส่วน**: `GET /api/quota-policy` (อ่าน snapshot + derived reserve providers + live coordinators), `POST /api/quota-policy` (loopback-only + owner re-auth ที่ตรวจ proof ซ้ำใต้ settings mutation guard ผ่าน `writeQuotaPolicy`), `getQuotaSnapshot` ใช้เกณฑ์/`maxCacheAgeMinutes` จาก policy และแนบ `cacheAgeMinutes`/`latestReadingStale`, `reorderByQuota` รับ `reserveProviders`/`coordinatorProviders`/`policy` จากผู้เรียก และใช้กฎ Grill Me 2.1–2.3. รอบ Fix 1 (P3 Chunk 2) แก้เพิ่ม: โหมด `custom` แปลง `reserveFor.bots` เป็น provider ทุกครั้งและชุดว่างคงเป็นว่าง (ไม่ fallback `thresholds.reserveProvider`), `allCoordinators` ใช้เฉพาะบอทที่ผูกกับแผนกใน `departments.json` (ไม่ใช่ทุกบอทใน `orca bot list`), กฎ 2.3 ใช้ชุด coordinator จริงและประเมินสวิตช์ 2.1/2.2 ก่อน, ตัวเลือกโหมดขั้นสูงใน Settings รักษา draft ที่ยังไม่บันทึกข้าม re-render, และ `accountMismatch` ตรวจจริงจาก `accountMatch` ของซันเดย์หรือ `usageMetadata` ของ CLI. `src/adapters/quota.ts` จึงไม่ใช่ quota-check ที่ไม่ถูกแก้อีกต่อไป. **ยังเหลือ:** project bindings ยังไม่มี route/broker, `resolveEffectiveProfile` ยังไม่มีผู้เรียกใน production, และ per-provider `overrides` ใน policy ยังไม่ถูกใช้โดย adapter (ใช้เฉพาะ shared defaults). ผู้อ่านที่ใช้ API นี้ต้องเช็ก `status: 'blocked'` (reason `invalid-context` / `bindings-corrupt` / `binding-profile-missing` / `active-profile-missing` / `active-profile-unresolvable`) และต้องไม่ตีความเป็น inheritance; `writeProjectBindings`/`upsertProjectBinding`/`removeProjectBinding` **บังคับ** `expectedRevision` แบบ CAS ทุกครั้ง (missing/invalid ⇒ `INVALID_INPUT`, stale ⇒ `REVISION_CONFLICT` ไม่เขียน) และ `writeQuotaPolicy` จะเก็บ bytes ของไฟล์เสียแบบ `Buffer` ตรงตัวไว้ใน `quota-policy.corrupt-*.json` ก่อน `overwriteCorrupt` เสมอ (ถ้าคัดลอกไม่ตรง/ไม่ได้จริงจะ fail closed). รอบ item 395 (M-4): `GET /api/quota-policy` และ `GET /api/state` (`quotaPolicy`) คืน `relationRevision` (SHA-256 64 hex ของ Orca relation + bot agent state), `POST /api/quota-policy` ต้องมี `expectedRelationRevision` (64 hex; missing/ผิดรูป `400 INVALID_INPUT`, stale `409 REVISION_CONFLICT` + `currentRelationRevision`/`currentRevision`, relation/bot source อ่านไม่ได้ `503 RELATION_STATE_UNAVAILABLE`) และถูก gate ด้วย flag `quotaPolicyWrite` (default OFF); legacy Settings ส่ง relation revision จาก state และอัปเดตจาก response หลังบันทึก.

## 22. OABC foundations ถูกผูกกับ B2 backend แล้ว (flags OFF) และข้อจำกัดที่เหลือ

`src/oabc-path-guard.ts`, `src/oabc-git-guard.ts`, `src/oabc-locks.ts`, `src/oabc-feature-flags.ts`,
`src/oabc-operations.ts`, `src/oabc-backup.ts`, `src/oabc-backup-retention.ts`,
`src/oabc-backup-restore.ts` และโมดูล B2 (`src/oabc-write.ts`, `src/oabc-backup-folder.ts`,
`src/oabc-backup-settings.ts`, `src/oabc-backup-retention-run.ts`, `src/oabc-backup-notify.ts`,
`src/oabc-backup-schedule.ts`, `src/oabc-secret-approvals.ts`, `src/oabc-bot-write.ts`,
`src/oabc-bot-recovery.ts`, `src/oabc-write-routes.ts`, `src/oabc-rules-target.ts`) ถูกเรียกใช้โดย
B2 routes/scheduler/write runtime ใน production แล้ว แต่ **feature flags ทุกตัวยัง default OFF**
(`defaultFeatureFlags().enabledWriteFlags()` เป็น `[]`) และ operation registry ยังไม่ผูก handler
(`OABC_PROPOSED_OPERATIONS` 7 รายการไม่ใช่ route). รายละเอียด B2 backend อยู่หัวข้อถัดไป; ข้อจำกัดที่เหลือ:

- Path guard อาศัย `fs.lstat`/`readdir`; reparse tag ที่ Node ไม่เปิดเผยต้องใช้ native `inspectEntry`
  เพิ่ม และยังมี TOCTOU ระหว่างตรวจกับ open — native runner ต้องเปิด handle แล้วตรวจ identity ซ้ำ.
  `inspectEntry` ที่ตั้งไว้เป็น fail-closed (throw/ไม่คืนผล/หลักฐานผิดรูป/unverified → ปฏิเสธ `reparse-point`)
  และ Windows strict mode (`requireNativeInspection: true`) ปฏิเสธทุก entry เมื่อไม่มี callable native hook;
  production callers ยังไม่เปิด strict mode เพราะยังไม่มี native inspector ใน Node/server (ถ้าเปิดจะ fail closed
  ทุก path) — ต้องต่อ native inspector ก่อนเปิดใช้กับ backup/root/walk callers. การตรวจ hardlink ได้เท่าที่ `nlink` รายงาน.
- Git guard คุมเฉพาะ process ที่ broker/launcher spawn; Git จาก terminal/IDE/process อื่นอยู่นอก
  การควบคุม และยังต้องพึ่งกฎกลาง + pre-commit/audit ตาม `DESIGN.md` §6. Guard ไม่รองรับ glob
  pathspec และต้องได้รับ backup roots ที่ resolve แล้วจริง (ไม่มี path ฝังในโค้ด).
- Lock ยังไม่มี heartbeat/watchdog และมีข้อจำกัดเรื่อง PID reuse, การถูก kill กลางทาง และ DACL
  ของ lock directory (เทียบข้อ 15). Guard removal ทุกทางต้องถือ claim file `<lock>.guard.claim`
  และ re-read/linked-byte proof ก่อน unlink. Claim ที่เจ้าของตายหรือเสียหาย **ไม่ถูกกู้อัตโนมัติ**
  (fail closed) เพราะไม่มี compare-and-swap ที่พิสูจน์ได้บนแพลตฟอร์มนี้; recovery path คือ operator
  ยืนยันว่าไม่มีผู้ถือ lock แล้วลบ claim/guard ที่ค้างด้วยมือ. Guard bytes ที่อ่านไม่ได้/ผิดรูปก็
  fail closed ไม่ถูกลบอัตโนมัติ (พิสูจน์ ownership ไม่ได้) และ read error ที่ไม่ใช่ ENOENT
  (EACCES/EISDIR/link) คืน `LOCK_UNSAFE` ภายใน deadline โดยไม่แตะหลักฐาน. ก่อนสร้าง guard ทุกครั้ง
  ต้อง preflight claim; ถ้า claim ตาย/ค้างเกิน timeout จะไม่มี lease ใหม่. `release()` และ
  `withProcessLock` คืน `RELEASE_FAILED` (`retryable: false`, `actionMayHaveRun` ตามกรณี,
  `cause` = task error เดิมเมื่อ task โยน error ด้วย) แทน success เมื่อ cleanup ไม่สมบูรณ์.
  Acquisition wrapper ส่งต่อ cause นี้ด้วย (`actionMayHaveRun: false`). Windows transient I/O
  เฉพาะ `EPERM`/`EACCES`/`EBUSY` จาก delete-pending/AV เท่านั้นที่ถูก retry แบบมีขอบเขต ~750 ms
  (≤100 ครั้ง); `EAGAIN`/`EMFILE`/`ENFILE`/`EIO` และ non-Windows ไม่ถูก retry; ถ้าค้างเกิน budget
  ยังต้องกู้ด้วยมือ. Public `AcquireLockOptions` ไม่มี platform/io/clock/liveness override แล้ว;
  property แปลกปลอมถูกปฏิเสธ `INVALID_INPUT` ก่อน lock action. Production `dist/` ไม่มี
  test helper หรือ runtime-taking entry point; deterministic tests รันใน test build
  (`dist-test/`) ด้วย child process ที่ patch global จริงชั่วคราวแล้วเรียก production module.
  `npm run build` และ Tauri `beforeBuildCommand` รัน `scripts/verify-production-dist.mjs`
  ซึ่งตรวจ dist/public root + ancestor chain (trust boundary: volume root และ ordinary directory
  ancestors), forbidden name ทุก path component (รวม directory ว่าง), exact production dist
  allowlist (26 ไฟล์ + `adapters/`), public allowlist (23 ไฟล์ + `assets/`, `assets/brand/`,
  `assets/fonts/`, `components/`) และ `src-tauri/icons/` allowlist (8 ไฟล์), path แบบ
  normalized relative, อ่านและสแกน identifier ต้องห้ามในทุกไฟล์ regular/textual (static key,
  key-import, signing/verification, proof และ test ACL/lock hook) และ fail closed เมื่อพบ
  symlink/reparse, ไฟล์หาย/เกิน, entry ผิดชนิด หรือไฟล์อ่านไม่ได้; `bundle.icon` ใน
  `tauri.conf.json` ต้องตรงกับรายการ icon ที่อนุมัติแบบ exact; argument/import/traversal/
  filesystem errors ถูกแปลงเป็น stable reason code โดยไม่มี absolute path หรือ raw stack trace.
  `prepack` รัน `scripts/verify-production-package.mjs` (ไม่เรียก `npm pack` จึงไม่ recurse)
  ตรวจ `package.json.files` แบบ exact และ layout dist/public/scripts/root files ให้ตรง 59-entry
  allowlist ก่อน npm pack; อ่านและสแกน identifier ต้องห้ามในทุกไฟล์ที่อนุญาต (dist, public,
  scripts, root files) และ fail closed เมื่อ entry ไม่ใช่ regular file หรืออ่านไม่ได้.
  checker/verifier สร้าง pattern จาก fragment เพื่อให้ source ของตัวเองไม่มี identifier ต่อเนื่อง
  จึงถูกสแกนเหมือนไฟล์อื่นโดยไม่มีข้อยกเว้นรายไฟล์. Tauri `beforeBuildCommand` เรียก checker นี้ด้วย.
  `src/build-artifacts.test.ts` ตรวจ dist/public/Tauri/npm pack ซ้ำอีกชั้น: Tauri resource map
  ต้อง exact, regression public มี extra file, nested extra file, link/reparse และ forbidden
  content ใน script ชื่อปกติ, regression prepack มี forbidden content ใน packaged script/root file,
  ไฟล์ packaged ที่อ่านไม่ได้หรือไม่ใช่ regular file, และ regression จะรัน `npm pack` จริง
  แตก tarball แล้วเทียบทุก entry กับ allowlist พร้อมสแกนเนื้อหาทุก entry ใน archive
  (ไม่พึ่งชื่อจาก `npm pack --dry-run`). ยังไม่มี native binary/decompiler scan ของ historical key
  bytes.
  `release()` แยก record ที่อ่านได้แต่หาย/เป็นของอื่น (`NOT_OWNER`) จาก record ที่อ่านไม่ได้/
  เป็น directory (`RELEASE_FAILED`/`lock-unreadable`) และไม่ลบหลักฐาน. B2 ใช้ lock นี้กับ
  job lock `<DATA_DIR>/locks/oabc-b2-job.lock` และ `backup-snapshot` lock ใต้ backup root
  `.staging/locks/`; ยังคงข้อจำกัด PID reuse / description ด้านบน.
- Operation registry เป็นเพียง catalog/authorization layer ไม่มี handler และไม่แทน Gate 0–3,
  owner session หรือ revision/CAS. การเปิด action ทีละตัวต้องมี owner-PC override + audit ใน P3.
- OABC backup foundation (`src/oabc-backup.ts`) now backs the B2 write/scheduler runtime:
  `validateBackupRoot` requires the complete protected-root set and delegates fixed-local-NTFS checks to
  `src/oabc-backup-acl.ts`; it has no caller inspector/signer/key/override. Capability use requires
  the exact object in an unexported in-process WeakSet. Test capabilities come from the in-memory
  ACL-module stub in `dist-test/` only (no key/signature), excluded from `dist/`, npm pack and Tauri.
  `src/oabc-backup-retention.ts` และ `src/oabc-backup-restore.ts` ยังเป็น pure planner;
  runtime prune/cleaner อยู่ใน `src/oabc-backup-retention-run.ts` และ write/recovery runtime อยู่ใน
  `src/oabc-bot-write.ts`/`src/oabc-bot-recovery.ts`/`src/oabc-write-routes.ts`. ข้อจำกัดที่เหลือ:
  `manifest.sha256` เป็น integrity ไม่ใช่ signature หรือ provenance; staging อยู่ volume เดียวกับ
  root และ publish ใช้ `rename` หลัง pre-check ใต้ process lock (process ที่ไม่ปฏิบัติตาม lock
  ยังเป็น TOCTOU ที่เหลือ); filter เป็น allowlist แบบ conservative (อาจปฏิเสธเนื้อหาที่ถูกต้องถ้าตรง
  secret pattern) และมีเพดานขนาด/จำนวนไฟล์ตายตัว; capability expiry ~5 นาทีและผูกกับ folder identity;
  `reverifyLocalCopyUnderLock` ตรวจ ownership ก่อน/หลัง verification แต่ไม่ใช่ durable journal.
- **Low (B2 a0), exact-touched checkpoint alias collision:** exact mode visits only caller-listed paths, so
  its sibling count cannot see unlisted on-disk siblings that alias by NFKC/case (for example `file.md`
  beside the U+FB01 ligature spelling). The daily bot pack omits both as `alias-collision`, while the
  touched checkpoint can publish the listed file; saved bytes are still exact and this is tracked for a
  later B2 change.
- **Low (B2 a0), missingOptional names:** `isBackupExcludedPath` applies folder-name rules to file names,
  so an absent file named `log`, `temp` or `cache` is refused although the daily bot pack accepts such a
  file. This fails closed and is tracked for a later B2 change.
- Native Windows file swap helper (`src-tauri/src/oabc_file_swap.rs`) เป็น private child command
  (`--oabc-file-swap <root>`, JSON stdin/stdout) สำหรับ `ReplaceFileW`/`MoveFileExW` เท่านั้น;
  B2 writer/recovery เรียกผ่าน `ORCA_CONSOLE_OABC_SWAP_HELPER` (desktop shell ตั้งให้เองและตรวจ
  SHA-256 pin เทียบกับ manifest ที่ bundle ไว้ที่ `server/oabc-swap-helper-pin.json`; standalone
  ที่ตั้ง `OABC_ENABLE_P3_LOCAL=1` จะ auto-resolve `src-tauri/target/{release,debug}/orca-console.exe`
  ตามลำดับโดยเลือก candidate แรกที่ผ่านทั้ง path validation และ SHA-256 pin จาก
  `oabc-swap-helper-pin.json` ที่ app root / `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE` /
  `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256`; manifest สร้างด้วย `scripts/oabc-swap-helper-pin.mjs`)
  และ flag ยัง default OFF. confirm/recovery preflight ตรวจ helper path (regular non-symlink
  executable) และ pin ก่อนสร้าง checkpoint/marker; helper ไม่พร้อมคืน
  `SWAP_HELPER_UNAVAILABLE` (`reason` `helper-missing`/`helper-unsafe`/`helper-not-runnable`/
  `helper-unverified`/`helper-unresponsive`) โดยไม่แตะ marker หรือสร้าง checkpoint.
  Helper ตรวจ component/alias/device name, reparse point ของทุก ancestor, single-link leaf และ
  เทียบ volume serial + file id ของ operand ที่มีอยู่จาก handle query เดียวกันก่อนเรียก Win32;
  accepted gap ยังคงเป็นช่องว่าง pathname substitution ระหว่างตรวจครั้งสุดท้ายกับ call,
  ยังไม่ได้ทดสอบ symbolic link และ helper ไม่มี marker/outcome/rollback/cleanup ในตัว
  (decision/rollback/marker อยู่ใน Node `oabc-bot-write.ts`/`oabc-bot-recovery.ts`).
- **Low (M2 scope), swap helper บน ReFS:** `GetFileInformationByHandle` คืน 64-bit file index
  ที่ Microsoft ไม่รับประกันความไม่ซ้ำบน ReFS ดังนั้น operand สองตัวที่ต่างกันแต่มี index ตรงกันบน
  volume ReFS อาจถูกปฏิเสธเป็น `same-path` ก่อนมีการแก้ไขใด ๆ. การแก้ NTFS alias แบบแคบผ่านตาม
  พฤติกรรมที่ขอ; ReFS ยังไม่ได้ทดสอบ (ดู Microsoft documentation ของ `BY_HANDLE_FILE_INFORMATION`).
- **Swap helper preflight / lock diagnostics (item 412):** write confirm and interrupted recovery
  preflight the resolved helper (`ORCA_CONSOLE_OABC_SWAP_HELPER`, or auto-resolved
  `src-tauri/target/{release,debug}/orca-console.exe` when `OABC_ENABLE_P3_LOCAL=1`, selecting the
  first candidate that passes path trust and pin verification) as a regular non-symlink
  executable with a matching SHA-256 pin before creating a checkpoint or marker; failures return
  `SWAP_HELPER_UNAVAILABLE` (`reason` `helper-missing`/`helper-unsafe`/`helper-not-runnable`/
  `helper-unverified`/`helper-unresponsive`) with no marker/checkpoint. Route handler task
  exceptions return sanitized `500 INTERNAL_ERROR` instead of `LOCK_FAILED`. CLI server-lock
  failures distinguish live contention (`already-running`) from malformed/corrupt `server.lock`
  (`lock-corrupt`) and unavailable storage (`lock-unavailable`). Backup retry with failing bot
  discovery reports `folder-required` (`folder-unset`/`folder-invalid`) when the folder is the
  blocking cause. Manual backup retry resolves local bots through the real local CLI runner
  (`localBotsCliRunner`) instead of the built-in fake remote-access provider, so standalone local
  P3 runs can discover bots while injected test runners stay untouched; an injected swap runner is
  compared against the internal production helper identity so test runners are still recognized as
  injected after the helper-preflight change. The pin publisher and runtime manifest loader also
  reject Windows reparse points on the manifest and all ancestor directories (fail-closed trusted
  PowerShell attribute probe), the publisher holds an exclusive per-manifest `<manifest>.lock`
  writer lockfile in the verified directory across read/merge/probe/atomic rename (refused when
  already held, verified regular/non-reparse, removed in `finally`) and refuses a manifest whose
  fingerprint changed after it was read, and the Orca CLI child PATH rejects entries containing
  `path.delimiter` plus Windows reparse-point components/executables while deduplicating probe
  component keys by exact inspected spelling (no case folding); same-user tamper resistance still
  depends on a protected installation, manifest and startup environment. The generated manifest is
  gitignored and not committed; Tauri's `beforeBundleCommand` rebuilds it from the built release
  executable and bundles it as `server/oabc-swap-helper-pin.json` for the desktop launcher.
  `scripts/tauri-build.mjs` always passes `--no-binary-patching` so the bundler does not rewrite the
  executable's bundle-type marker after that hook (NSIS is the only shipped target), keeping the
  packaged executable byte-identical to the pin; Authenticode signing configured in
  `bundle.windows` would rewrite the executable after the hook and is rejected fail-closed by both
  the launcher and `verify-production-dist.mjs` — including the `tauri.windows.conf.json` platform
  overlay (malformed/non-object overlays and `tauri.windows.conf.json5`/`tauri.windows.conf.toml`/`Tauri.windows.toml` also fail closed) and
  launcher CLI `--config`/`-c` overrides (inline or file, including malformed/unreadable override files) — see re-pin after signing if it is ever enabled.
- **S3/N1 swap-helper launch boundary (Windows `CreateProcessW` + current-user install):**
  Node.js exposes no spawn-by-handle `CreateProcessW` API, so after final verification
  `src/oabc-bot-write.ts` launches the helper by pathname. The runtime hashes the helper from one
  open read-only/`O_NOFOLLOW` descriptor, keeps that descriptor open across `spawn()`, runs the
  Windows reparse-point chain probe and pin comparison before the final fast path/identity
  re-check (the final **pre-spawn** check), and re-checks descriptor + pathname
  `dev`/`ino`/`size`/`mtimeNs` identity immediately after `spawn()` returns (killing the child on
  mismatch) before closing the descriptor in a `finally` block in both launch paths; the
  post-spawn check can only detect a mismatch present when it runs. A narrow pathname-replacement
  window between the final pre-spawn check and `CreateProcessW` selecting the image during
  `spawn()` remains for a same-user writer and cannot be closed in pure Node.js. The shipped NSIS
  installer uses `installMode: "currentUser"` (`%LOCALAPPDATA%`), so the helper, the bundled
  `server/oabc-swap-helper-pin.json` manifest and the startup environment all sit inside the same
  user's write boundary; the pin and reparse/identity checks detect stale/corrupt/unpinned or
  redirected helpers but are not a defense against a same-user attacker with write access. True
  tamper resistance requires a protected per-machine installation, manifest and startup
  environment; opt-in `ORCA_CONSOLE_OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL=1` enables a
  fail-closed protected-install check over the helper and EVERY ancestor directory up to the
  volume root plus the pin manifest and every ancestor: on Windows it probes all groups in the
  current token (`WindowsIdentity.GetCurrent().Groups`) and broad groups against Allow
  write/delete/ACL-change ACEs, and requires owners to be privileged OS SIDs
  (SYSTEM/Administrators/TrustedInstaller) and not the current user or an enabled token group; on
  non-Windows it requires root-owned, non-link paths with no owner/group/other write bits and
  fails closed when protection cannot be verified (the default current-user/temp layout is
  rejected; invalid non-empty flag values also fail closed). `scripts/tauri-build.mjs` rejects
  Cargo target/output-directory overrides fail-closed (any env var matching `^CARGO_.*TARGET`
  including `CARGO_TARGET_DIR`/`CARGO_BUILD_TARGET`/`CARGO_BUILD_TARGET_DIR`, CLI
  `--target`/`-t`/`--target-dir`, and `.cargo/config.toml`/`.cargo/config` in the repo root,
  `src-tauri/`, every parent directory of those up to the filesystem root, `CARGO_HOME` or the
  user cargo home setting `build.target-dir`/`build.target`; unreadable/non-regular/invalid Cargo
  configs, including duplicate TOML table redeclarations, also fail closed) so `beforeBundleCommand` can only
  pin the default `src-tauri/target/release/orca-console.exe` and never a stale binary from
  another output directory. `.gitignore` covers the full `.env*` family (with `!.env.example`
  preserved).

## OABC B2 backend: scheduler, machine-local backup settings/state, retention, notifications and write routes (item 371)

B2 backend ถูก merge แล้ว (branch `build-371-b4` รวม `src/oabc-backup-schedule.ts`, `src/routes.ts`,
`src/oabc-write-routes.ts`, `src/server-v2.ts`, `src/oabc-backup.ts` publish fence และ test/artifact
registration) และ **Part F UI (item 389) ถูก merge ต่อใน `a5bbe4d`** โดยผูก legacy Settings panel
(`public/app.js`/`public/components/settings-panel.js`) กับ backup settings/status/preview/approval/recovery
routes (ดูหัวข้อ “OABC Part F UI (item 389)” ท้ายไฟล์) **item 391 (merge `cf59ac75`) ปิด backend gaps เดิม 3 ข้อ**
(redacted line diff + truncation flags, `GET /api/oabc/bots`/`GET /api/oabc/backup/packs`, persisted
`backup.notifyWindowsOnFailure`) และเพิ่ม `inspectInstalledRules`/`upgradeInstalledRules` (e8207) แต่ **feature flags
ทั้ง 11 ตัวยัง default OFF** และ Windows native OS toast delivery ยังไม่ผูก. สรุปพฤติกรรมจริง:

- **Machine-local settings:** `settings.json` `backup {enabled:false, time:'03:00', cadence:'daily'|'weekly', retentionDays:14 (1..365), folder:null, extraSharedRoots:[], notifyWindowsOnFailure:false}`. `enabled:true` ต้องมี folder ที่ validator ยอมรับ; supplied-but-malformed `backup` ถูกปฏิเสธ (ไม่ default ทับ). Shared/synced protected roots มาจาก `OneDrive`/`OneDriveConsumer`/`OneDriveCommercial` env ที่ตั้งอยู่ + `backup.extraSharedRoots` ของเจ้าของ (ไม่ตรวจ Dropbox/Google Drive); root/env ผิดรูปหรือ protected-root set ไม่ครบ → `folder-required` fail closed. Folder ใดๆ ใต้ Git checkout ถูกปฏิเสธเสมอ; folder ที่ไม่ทับ protected roots/ไม่ใช่ checkout ผ่านได้; missing folder ตรวจ nearest existing parent และสร้างเฉพาะ `confirmCreate:true`; same-disk และ disk probe ที่ไม่สามารถพิสูจน์ว่าแยก physical disk ได้เป็น fail-closed (`folder-invalid` reason `same-physical-disk` หรือ `disk-probe-unavailable`; ไม่มี warning `same-disk` แล้ว; probe deadline 5000 ms; probe ฝั่ง Windows fuse `Win32_LogicalDiskToPartition` + `Win32_DiskDrive` กับ `Get-Disk` โดยรวม bus `IDE` และปฏิเสธ virtual-disk markers/same-disk/checkout ตามเดิม). การอ่าน/บันทึก backup settings เป็น direct owner PC และต้องยืนยันตัวตนเจ้าของ (`x-oabc-reauth` grant สำหรับ sensitive read, `currentPassword` + recheck สำหรับ POST ตามหัวข้อ H-1/M-1 ด้านล่าง). `notifyWindowsOnFailure` ถูก persist ใน settings (default `false`, ไม่อยู่ใน portable export), POST เป็น partial patch ที่คงค่าเดิมถ้าไม่ส่งมา และสะท้อนใน status `windowsNotificationsEnabled`.
- **Routes (46 ใน `API_ROUTES`, ทุก B2 route เป็น auth + `loopbackOnly:true`):** write routes: `POST /api/oabc/write/preview` (flag `rulesApply` หรือ `backupRestore` ตาม kind), `POST /api/oabc/write/confirm` (flag `rulesApply`/`backupRestore` ตาม `binding.kind`; ต้องมี `currentPassword` + credential recheck ใต้ settings guard), `GET /api/oabc/write/interrupted` (flag `backupRestore`; ไม่ต้อง `currentPassword`), `POST /api/oabc/write/recover/preview|confirm` และ `POST /api/oabc/write/keep` (flag `backupRestore`; ต้องมี `currentPassword` + credential recheck ใต้ settings guard), `POST /api/oabc/write/secret-approval` (ต้อง `currentPassword`; เปิดเมื่อ `rulesApply`/`backupRestore`/`backupRun` 任一 ON; outer `lock:false` แต่ handler ยึด B2 job lock ก่อน settings guard/recheck จึงคืน `409 busy` ได้เมื่อ contention); backup routes `GET /api/oabc/backup/settings` + `POST /api/oabc/backup/settings` (flag `schedulerBackup`; POST ต้อง `currentPassword` + recheck; GET/POST path/folder แสดงเฉพาะ direct owner PC; สำเร็จ `{ok:true, settings, folder}` โดย `settings.notifyWindowsOnFailure` persist จริง; POST อาจได้ `403` reauth/`429 RATE_LIMITED`), `POST /api/oabc/backup/retry` (flag `backupRun`; ต้อง `currentPassword` + recheck; ใช้ B2 job lock เดียวกับ scheduled; missing password ได้ `403 OWNER_PASSWORD_REQUIRED`; สำเร็จ `{ok:true}`; `409 write-dir-unavailable` เมื่อ approval store ใช้งานไม่ได้), `GET /api/oabc/backup/status` (flag `schedulerBackup`; สำเร็จ `{ok:true, status, schedule}` โดย `status.windowsNotificationsEnabled` อ่าน switch ที่ bind จาก settings), `GET /api/oabc/bots` (flag `rulesApply`/`backupRestore`/`backupRun`/`schedulerBackup` ใดก็ได้ ON; คืน `{ok:true, bots:[{botId,name,status:'resolved'|'unresolved',reason?}]}` เฉพาะ safe fields, `502 BOT_LIST_FAILED` เมื่ออ่านรายการไม่ได้), `GET /api/oabc/backup/packs?botId=&category=` (flag `backupRestore`/`backupRun`/`schedulerBackup`; คืน `{ok:true, packs:[{backupId,botId,category,createdAt,complete,partial,manifestSha256}], skipped:[{category,backupId,reason}]}` เฉพาะ pack ที่ verify ผ่านจริง; `400 INVALID_INPUT` สำหรับ query ผิด, `409 folder-unset|folder-unavailable|checkout-refused|folder-missing|folder-invalid|packs-unavailable` โดยไม่คืน raw path). Mutating routes เป็น JSON content-type (415) + body limit 16 KiB (413); flag ปิดตอบ `403 FEATURE_DISABLED` โดยไม่แตะ state; remote/proxy ได้ `403` (loopbackOnly/`PC_ONLY_ACTION`). P3-7 route walk ข้าม `oabc-events` SSE (ตรวจ two-field frame allowlist แยกใน test เดียวกันในไฟล์เดิม), ตรวจว่า `validateOk`/`validateError` เป็น callable ทั้งคู่สำหรับ non-SSE fixture แล้วจึงเรียกเฉพาะ validator ที่ตรงกับ response (2xx → `validateOk`, declared 4xx → `validateError`); default-off OABC fixture ทำให้ `validateOk` ล้มเหลวกับทุก 2xx และ `validateError` ตรวจ explicit `403 {ok:false, code:'FEATURE_DISABLED', error}`. Initial lock-acquisition contention คืน `busy` โดยไม่เปลี่ยน bot files/marker/packs หรือ job completion data (`lastOutcome`/per-bot completion) — scheduled tick อาจอัปเดต `dueKey` และ transient status ระหว่างพยายาม lock; หลัง run เริ่มแล้ว lease loss/qualifying busy result คง completed outcomes, retention และ `unresolvedPublication` ไว้ในผล/status และ pack อาจยังอยู่ถ้า rollback หลัง publish ล้มเหลว; slot ไม่ถูก mark complete เฉพาะ `publish-unresolved` หรือ lease loss ที่ตรวจพบก่อน finalization เท่านั้น — scheduled run อาจให้ `finalizeJobResult` บันทึก `lastOutcome` และพยายาม persist ขณะยังถือ lease แล้ว `RELEASE_FAILED` ที่ตามมาเปลี่ยน reply เป็น `busy/lock-release-failed` โดยคง `lastOutcome` ไว้ sehingga tick ถัดไปอาจรายงาน `slot-done`.
- **Machine-local B2 state (`<DATA_DIR>`):** `<DATA_DIR>/oabc-write/secret-approvals.json` เก็บเฉพาะ approval keys (bot ID + portable path + scanner revision + SHA-256 ของ matched line(s); ไม่เก็บ matched text/ค่า secret); `<DATA_DIR>/oabc-write/interrupted/<bot-id>.json` marker `{"v":1,"before":"<backupId>:<manifestSha256>"}`; `<DATA_DIR>/oabc-write/backup-schedule-state.json` completion state (`v:1`, `lastOutcome`, `lastCompleteDays`, `bots` แบบไม่มี paths/omissions, `retention`); B2 job lock `<DATA_DIR>/locks/oabc-b2-job.lock` (+ guard/claim) และ B1b snapshot lock ใต้ `<backup root>/.staging/locks/`. Kept copies ใช้ short key `<botHome>/.oabc-kept/<checkpoint>/<f|m><zero-based index>/<time>-<uuid>.part` resolve จาก verified manifest `files`/`missingOptional`. `settings.backup` เป็น machine-local: portable export และ `/api/state`/settings ระยะไกลตัดทั้ง `backup`; `Store.importBackup` ไม่รับ `backup` จากไฟล์ที่นำเข้าและคงค่าของเครื่องนี้.
- **Scheduler/lifecycle:** `OabcBackupScheduler` เริ่มเฉพาะหลัง HTTP `listening`; tick แรกทันทีและทุก 60 วินาที (test override `oabcBackupIntervalMs`); `server.close()` หยุด timer + drain active tick ก่อน original close callback; failed listen ปิด server/release ownership โดย scheduler ไม่ start. Due slot เป็น local time: daily ที่ `backup.time` (ค่าเริ่มต้น 03:00) หรือ weekly ที่วันจันทร์ local; catch up เฉพาะ latest slot, retry slot ที่ไม่มี `lastOutcome`; scheduled ต้องมีทั้ง `schedulerBackup` flag และ `backup.enabled`; re-read settings/retention ใต้ settings mutation guard. Manual retry ใช้ `runOabcBackupJob` เดียวกันและจับ job throw เป็น failed event/delivery.
- **Retention/cleaner:** scheduled job รัน cleaner ก่อน prune เมื่อ `backup.enabled` (schedule off ยังเก็บ kept versions และยังทำ verified pre-change checkpoint ก่อน write ทุกครั้ง). `retentionDays` คุม daily window; weekly checkpoints = 4 (วันจันทร์) คงที่; pre-change 7 วัน + latest per scope; partial never replaces complete; marker-referenced packs/pre-change <7 วัน/all candidates when marker reference unknown ถูก protect. Prune ลบเฉพาะ `daily-bots`/`pre-change`, oldest first, reverify ด้วย `reverifyLocalCopyUnderLock` ก่อนลบแต่ละ pack, หยุด batch ทันทีเมื่อ verify/lock failure (pack ที่ลบไปแล้วยังคงอยู่เพราะ verified ก่อนลบแต่ละตัว; รายงาน deleted/skipped/failed ครบ), full disk/disk check error ไม่ลบอะไร, skip bot ที่มี marker (อ่านได้หรือไม่ก็ตาม), skip pack ที่ยังมี kept files ใต้ id นั้น, skip owner ที่ไม่อยู่ใน bot list. Cleaner ลบเฉพาะ kept file ที่ทั้งชื่อเวลาและ mtime ≥7 วัน, checkpoint pack verify ได้และ bytes ตรง, ผ่าน path/link/identity recheck; ถ้า `oabc-write` linked/อ่านไม่ได้ prune/cleaner ไม่ทำอะไร. Accepted gap: writer/path substitution ระหว่าง final check กับ unlink ของ cleaner.
- **Notifications/unresolved publish:** `src/oabc-backup-notify.ts` เก็บ event ring สูงสุด 100 รายการ, `latestByBot` Map แยกต่างหากที่ไม่มีเพดาน 100 รายการ (เก็บเฉพาะ known bot ID/outcome) และ summary ที่คำนวณจาก event ring ในหน่วยความจำ; generic codes/known bot IDs เท่านั้น; adapter ที่ลงทะเบียนผ่าน `registerBackupDeliveryAdapter` รับ event (error/reject ของ adapter ไม่ทำให้ in-app record หาย); Windows notification switch อ่าน/บันทึกผ่าน `backup.notifyWindowsOnFailure` (`GET/POST /api/oabc/backup/settings`, default OFF, ต้องยืนยันรหัสผ่านเจ้าของเมื่อเปลี่ยน, ค่าอยู่รอดหลังรีเฟรช; status แสดง `windowsNotificationsEnabled`) แต่ยังไม่มี Windows native OS toast delivery. Publish fence: B2 lease ถูกตรวจก่อนและหลัง rename — lease หายก่อน rename ไม่ publish; lease หายหลัง rename พยายาม rollback กลับ staging; ถ้า rollback ไม่สำเร็จ pack ยังอยู่และคืน `unresolvedPublication {category, backupId, botId}` (route/result รายงาน `busy` + reason `publish-unresolved`, slot ไม่ถูก mark complete, completed work/retention ใน run ยังถูกเก็บในผล); manual retry คง reply `ok:false` นี้แม้ release lock ล้มเหลว.
- **ข้อจำกัดที่เหลือ:** flags OFF ทั้งหมดจนกว่าจะมี installed proof/owner เปิด; Part F UI (item 389 + 391) ผูกกับ routes แล้ว (ดูหัวข้อ “OABC Part F UI (item 389)” ท้ายไฟล์) แต่ Windows native OS toast delivery ยังไม่ผูก; notify ring/latest/summary และ `unresolvedPublication` ของ scheduler status อยู่ในหน่วยความจำ (restart เริ่มว่าง/ไม่ persist unresolvedPublication); `backup-schedule-state.json` เขียนแบบ best-effort (เขียนไม่ได้/ใหญ่เกินเงียบๆ คงในหน่วยความจำ; โหลดไม่ได้เริ่ม state ว่าง; persisted bot records ไม่มี omissions/paths; omissions หลัง restart ว่างจนมี run ใหม่); scheduler catch up เฉพาะ latest slot; `oabc-backup-acl.ts` ยังอาศัย local NTFS/fixed-root checks และ capability WeakSet; manifest hash เป็น integrity ไม่ใช่ signature/provenance; native swap helper ยังมี accepted pathname-substitution gap และ symbolic links ยังไม่ทดสอบ; cleaner accepted gap ข้างต้น; test suite ที่บันทึกไว้ (`full-run-b2-merge.log`) มี `1931 total, 1908 pass, 0 fail, 23 skipped` (มี warning temp dir ค้าง 1 รายการจาก suite check ซึ่งไม่เปลี่ยนผลรวม); หลัง Part F UI merge (`full-run-f1-merge.log`) `npm test` ได้ `1942 pass, 1 fail` จาก `oabc-foundations.test.js:678` (`withProcessLock` release ใต้ live claim contention, `RELEASE_FAILED`/`claim-contended` — load/timing flake; standalone `node --test dist-test/oabc-foundations.test.js` ผ่าน 61/61; หลัง item 391 merge `test:all` มี 50 ไฟล์ = 49 `dist-test` + `tools/oabc-visual-cleanup.test.mjs`).

## 23. OABC brand assets: splash/social wiring

ภาพ splash และ social preview ใช้โลโก้ใหม่แล้ว (2.1.0).
ไฟล์ brand, PNG/ICO และชุด tray อยู่ครบและถูกตรวจแบบ exact allowlist แล้ว. Tray เลือก
`tray-16/24/32.png` ตาม system DPI แล้ว (chunk 18) แต่ยังไม่มี UI splash runtime ที่ใช้
`OABC-splash-*.svg/png`.
`docs/brand/github-social-preview.png` เป็น asset พร้อมตั้งค่ารูป repo แต่ยังไม่ถูกอัปโหลดเพราะ
release/live gate ยังปิด. Space Grotesk ถูกแนบพร้อม SIL OFL สำหรับงาน brand เท่านั้น; UI ยังใช้
Inter ตาม `DESIGN-UXUI.md` §1. การผูก splash/สังคมออนไลน์เป็นงาน P4 หลัง rename.

## 24. OABC P2 shell chunks 1–2: preview-only Home and read-only surfaces

`#oabcSurface` และ Home ในรอบนี้ใช้ fixture สังเคราะห์ `public/oabc-home-preview.json`
เท่านั้น: ยังไม่อ่าน `orca bot item list/show`, ไม่มี refresh-after-Orca, ไม่มี polling
stale/last-good และไม่มีการเปิด external navigation หรือ item deep link. ปุ่ม `Open in Orca`
จึงแสดงคำแนะนำและใช้ `Copy item number` เป็น fallback; `Answer in app` เป็น Coming soon
แบบ disabled. Projects, Bots, Tools และ Settings ใน chunk 2 แสดงข้อมูลสังเคราะห์แบบอ่านอย่างเดียว;
Settings ยังมีทางไปคอนโซลเดิม (`#legacySurface`) สำหรับตั้งค่าที่ทำงานจริง.
ธีม/ภาษาของ OABC shell ไม่ซิงก์กับคอนโซลเดิม (ซึ่งยังเป็นธีมมืด/ไทย) และเก็บใน
`localStorage` ของเบราว์เซอร์. การอ่าน Orca จริง, Answer capability, palette ครบทุกประเภท,
Setup/History และ notification/backup scheduler เป็นงาน chunk ถัดไปของ UI (B2 backend scheduler/settings/status routes มีแล้วแต่ flag OFF; **Part F UI (item 389) ผูก backup settings/status/preview/approval/recovery routes เข้ากับ legacy Settings panel แล้ว**; ดูหัวข้อ OABC B2 backend และ OABC Part F UI). คำสั่ง Language & Theme
ใน Ctrl+K เปิด Settings และชี้ไปยังปุ่มภาษา/ธีมในส่วนหัว; การเลือกภาษาหรือธีมยังทำผ่านปุ่มเหล่านั้น.

## OABC P2 chunk 2: read-only surfaces

Projects มี search, selection และ detail จาก fixture สังเคราะห์; Bots มีรายชื่อ, เลือกบอท,
หน้า detail และแท็บ Identity/Skills/Memory/Models/Backup แบบอ่านอย่างเดียว. Tools และ Settings
ก็ใช้ข้อมูลตัวอย่าง. ข้อมูลเหล่านี้ไม่ใช่สถานะจริงของ Orca, profile, tool, backup หรือ remote access.
ไม่มี project/bot selection จากแหล่งจริง. Projects/Bots มี fixed scaffold/template preview เท่านั้น;
Apply disabled, ไม่มี filesystem write, transaction, Settings write, migration หรือ setup wizard ใหม่.
Run tool และ cleanup ยังไม่ทำงาน. ใช้
คอนโซลเดิมผ่าน fallback สำหรับ setup/Tailscale/mobile และการตั้งค่าที่เขียนได้. History/Reports
แสดง timeline, filters, diff และ report preview จาก fixture เท่านั้น; ไม่อ่าน store/Orca และไม่มี revert,
archive write หรือ attachment/close transaction. Help มี issue draft preview แบบ local ที่ประกอบจาก allowlist คงที่และ optional
boolean fields เท่านั้น; ไม่มี free text, logs, machine data, persistence, external navigation หรือ
submit action. ปุ่ม Open GitHub ยัง disabled จนตรวจ endpoint และ handoff. P2 transaction chunks
ต้องเพิ่ม fixtures และ E2E ก่อนเปิด operations.

## 25. H-2 native updater gate: เปิดเป็นค่าเริ่มต้นตั้งแต่ 2.1.0

เดิม native updater ปิดไว้ระหว่างย้าย identity จาก `com.orca.console` เป็น `com.orca.oabc`. ตั้งแต่ 2.1.0 ไม่ตั้ง
`ORCA_CONSOLE_ENABLE_NATIVE_UPDATER` หรือตั้งเป็น `1` = เปิด; ค่าอื่นทั้งหมด (รวมค่าว่าง, `0`, `true`) = ปิด: plugin ไม่ถูก register,
`desktop_prompt_update_check` คืน `UPDATER_SUSPENDED: ...`, tray แสดง dialog แจ้ง และไม่มีการเรียก feed.

- เจ้าของกดยืนยันในหน้าต่างของ Windows ก่อนติดตั้งทุกครั้ง; ไม่มีการติดตั้งเอง. การเช็กเบื้องหลังแค่บอกว่ามีรุ่นใหม่ และเช็กไม่สำเร็จจะเงียบ.
- plugin เปิดตัวติดตั้งแล้วจบโปรแกรมทันที จึงต้องปิด backend ใน `on_before_exit`; โค้ดหลัง `download_and_install` ไม่ทำงานเมื่อสำเร็จ.
- ยังไม่มี rotation ของกุญแจเซ็น (H07) และการกู้คืนเมื่อตัวติดตั้งถูกขัดกลางทาง (H08). ถ้าเกิดขึ้นให้ติดตั้งไฟล์จากหน้า Release ทับ ข้อมูลไม่หาย.

## 26. M-2/M-3/M-4/M-5 ปรับปรุงสัญญาหลัง item 395 (สรุป)

- **M-3 backup folder disk separation:** `validateBackupFolder` ปฏิเสธ `same-physical-disk` และ `disk-probe-unavailable`
  แบบ fail-closed (ไม่ใช่คำเตือน), production disk probe รัน PowerShell ครั้งเดียวที่ fuse `Win32_LogicalDiskToPartition`
  + `Win32_DiskDrive` กับ `Get-Disk` (bus ที่ยอมรับคือ IDE/ATA/SATA/NVME/USB/SD/MMC รวม `IDE` physical drives)
  ตรวจ disk number/uniqueId/model/manufacturer/serial/PNP/interface ของทุก bot root และปฏิเสธ virtual-disk markers
  (deadline 5000 ms; virtual/same-disk/checkout ยังคง strict refusal); `folder.warnings` ว่างสำหรับผลผ่าน (test-only injection ได้เฉพาะใน test/runtime fixture).
- **M-2 path guard:** `inspectEntry` ต้องคืน `{ reparsePoint: boolean, verified?: true }` อย่างชัดเจนและ fail-closed;
  `requireNativeInspection: true` เป็น Windows strict mode (inert บน non-Windows) — ยังไม่เปิดใน production callers
  เพราะยังไม่มี native inspector (ดูข้อ 22).
- **M-4 quota policy:** `GET /api/quota-policy` และ `GET /api/state` (`quotaPolicy`) คืน `relationRevision` (SHA-256 64 hex
  ของ Orca relation + bot agent state); `POST /api/quota-policy` ต้องส่ง `expectedRelationRevision` (Missing/ผิดรูป 400,
  stale 409 `REVISION_CONFLICT` + `currentRelationRevision`, source/CLI อ่านไม่ได้ 503 `RELATION_STATE_UNAVAILABLE`) และ
  route ถูก gate ด้วย flag `quotaPolicyWrite` (default OFF); legacy Settings ส่ง relation revision และอัปเดตจาก response.
- **M-5 rules migration CLI:** `DATA_DIR=<folder> node dist/oabc-rules-store.js [--check|--dry-run|--apply|--restore <backupId>]`
  เป็น offline/owner-local entrypoint (default report-only, sanitized JSON, ไม่มี HTTP route/UI; `rulesApply` ยัง default OFF).
- **H-1/M-1 live reads:** `/api/oabc/snapshot` และ `/api/oabc/events` เป็น direct-loopback only (`403 PC_ONLY_ACTION`);
  sensitive OABC reads/previews ต้องมี single-use operation-bound grant จาก `POST /api/oabc/owner-reauth`
  (`x-oabc-reauth`, TTL 30s, ผูก session + credential + operation) หรือ preview ส่ง `currentPassword`;
  UI prompt owner password ครั้งเดียวต่อหน้าและเก็บใน memory เท่านั้น (ล้างเมื่อ auth loss/logout/เปลี่ยนแท็บ).

## สถานะความสอดคล้องกับ design

หลังนำเข้าเอกสาร design รอบล่าสุด (`06712b0`, `d0e3ed4`, `b20ebba`) และทำรอบต่อยอด P1–P4 + fix round 1–2 บน branch นี้:

- **ตรงตามแบบแล้ว:** ตัวเลือก “ต้องใช้รหัสผ่านเมื่อเปิดบนเครื่องคอมหลัก” (`settings.auth.requirePasswordOnPc`, ค่าเริ่มต้น `true`), `POST /api/auth/pc-policy` (PC-only + ปฏิเสธ ON→OFF เมื่อยังไม่มีรหัสผ่าน + ยืนยันรหัสเดิมใต้ shared rate limit/semaphore), `loopback-bypass` เฉพาะ PC เมื่อปิดและ settings ปกติ (Gate 0–3 ยังบังคับ 100%), รีเซ็ตรหัสผ่านแบบ Zero HTTP / Zero WebView IPC ผ่าน System Tray (`"รีเซ็ตรหัสผ่าน…"`) + Native Dialog (หยุด backend ก่อนรีเซ็ตและสตาร์ตกลับบนพอร์ตเดิม) และ `npm run reset-password` (ใช้ `DATA_DIR` > `ORCA_CONSOLE_DATA_DIR` > `./data` เดียวกับเว็บ, ยึดสิทธิ์ออฟไลน์ผ่าน `server.lock` และปฏิเสธด้วย exit `6` หาก backend ยังรันอยู่, อ่าน/ยืนยันการล้าง `sessions.json` และลบ `pending-pairing.json` แบบ fail-closed ใน transaction พร้อมรายงาน `ROLLBACK_PARTIAL`/`ROLLBACK_FAILED` ตามจริง, คง `devices.json` ตามคำตัดสินเจ้าของ D5, cooldown 60 วิ / 3 ครั้งใน 15 นาที ผ่าน `security-audit.jsonl` แบบตรวจ schema strict + ทุก writer ไม่เขียนทับบรรทัดเสีย + คงประวัติในหน้าต่าง 15 นาทีเมื่อ rotate, serialize การยึด/กู้ stale `settings.lock`/`server.lock` ใต้ OS guard `withLockGuard`), ปุ่ม radio โหมดระยะไกลใน `public/components/settings-panel.js` เลือกตามโหมดจริงจากเซิร์ฟเวอร์เมื่อเปิดหน้า, บันทึก provenance ของ Nayuki QR subset (`89a7a08`) ใน `THIRD_PARTY_NOTICES.txt` + `public/components/qr-svg.js`, และ UI ไม่มี secure-context-only API (`navigator.clipboard` / `crypto.randomUUID` / `crypto.subtle`)
- **ส่วนต่างที่จงใจคงพฤติกรรมเข้มกว่าของโค้ด (`40cf1bb`) เหนือข้อความบางจุดใน `docs/design/`:**
  1. `POST /api/settings` จากระยะไกล (`src/routes.ts`): ตัด `SOURCE_PATH_FIELDS` ออกจาก patch เสมอแทนการตอบ `403` เพื่อให้ฟอร์มมือถือบันทึกฟิลด์อื่นได้โดยไม่เกิด race ทับ path ของคอมหลัก (C1) และตัด paths ออกจาก `/api/state`, ผลบันทึก settings และ `/api/backup/export` ระยะไกล (C7)
  2. `GET /api/state` (`src/routes.ts`): ส่ง `dataDir` บนคอมหลักเป็นข้อความ placeholder `%USERPROFILE%\.orca\console-data` ไม่ใช่ `ctx.store.root` จริง
  3. `POST /api/change-password` เมื่อติ๊ก `signOutAllDevices` (`src/routes.ts`): ออกจากระบบทุกเครื่อง**รวมผู้เรียก**โดยไม่สร้างเซสชันใหม่และไม่คืน raw token ใน JSON body (UI พากลับหน้าล็อกอิน)
  4. `POST /api/logout` ปกติ (`src/routes.ts`): เพิกถอน per-device pass ของผู้เรียกใน `devices.json` ทันที (C2) และ `DELETE /api/devices/:id` อนุญาตให้ระยะไกลเพิกถอนเฉพาะเครื่องตนเองเท่านั้น (C8)

หากพบข้อที่ design กับโค้ดไม่ตรงกันเพิ่มเติม ให้บันทึกในไฟล์นี้พร้อมระบุไฟล์และบรรทัดของทั้งสองฝั่งก่อนแก้ฝั่งใดฝ่ายหนึ่ง

## OABC P2 chunk 6: Settings preview

Settings มีหมวด General, Models & Quota, Backup, Notifications และ Advanced ตาม SETTINGS-CATALOG.
ค่า notification เริ่มเปิดเฉพาะ backup failure และ verified quota stop; การเปลี่ยน switch และ
Restore preview defaults ทำเฉพาะ state ในหน้านี้ ไม่มี persistence, OS toast, scheduler หรือ live
settings write ใน UI รอบนี้ (B2 backend ภายหลังมี scheduler/settings/status routes แต่ flag OFF;
Part F UI item 389 ผูก backup workspace เข้ากับ legacy Settings panel ไม่ใช่ OABC preview นี้).
ปุ่ม Save ยัง disabled; งาน migration และ settings transaction ยังค้างใน P2.

**Item 412 chunk q3 update:** the disabled P2 Save footer and `2.1.0-demo` Help copy are gone.
OABC Settings/Tools/Home now signpost and deep-focus the real backup workspace
(`open-backup-workspace`; Backup Settings, Restore preview, Bot Rules) and defer the Advanced remote
surface to item 411 in hidden state. Snapshot reading waits for the authenticated shell, Help uses
the actual `OrcaApp.health.version`, and the shared language preference uses `oabc-lang` with the
`orca-legacy-lang` mirror plus dynamic `<html lang>`. `src/oabc-ui.test.ts` holds the focused cases.

## OABC P2 chunk 7: project scaffold and bot template previews

Projects และ Bots แสดง fixed synthetic file manifests พร้อมรายการ protected paths และ collision
notes. Preview ไม่อ่าน/เขียน filesystem และปุ่ม Apply disabled. การเปิด transaction ต้องมี verified
scope/revision, preview collisions, owner confirmation และ verified pre-change snapshot ก่อนเขียน.
ใช้ `npm run test:oabc-visual` เพื่อ capture ทั้งสอง dialog ที่ 1440×900/390×844 ใน EN/TH และ
light/dark พร้อม keyboard focus wrap/Escape assertions. Saturday ยังต้องทำ visual comparison
กับ Wednesday R2 และตรวจ manual focus; screen reader, forced colors, reduced motion และ
320 px ที่ 200% zoom ยังค้าง.

## OABC P2 chunk 8: generic notification preview

Settings › Notifications now offers only two synthetic preview actions: backup failure and verified
quota stop. The messages are fixed and generic; resource and transition IDs never enter the toast.
The same type/resource/transition is deduplicated in memory, and turning a category off disables its
preview action. No Windows toast, persistence, scheduler, live quota/backup source, analytics or OS
permission query runs in this UI chunk (the later B2 backend has an in-memory notify sink and scheduler
behind default-OFF flags, with no Windows native delivery; the later Part F UI item 389 wires the legacy
Settings backup workspace to those B2 routes while this OABC notification preview remains synthetic and
its switches remain session-only). Real event transitions and
native permission-denied behavior remain for later E2E work.

## OABC P2 chunk 9: migration and setup-skip E2E

`npm run test:oabc-ui` boots the Store/server against a unique temporary `DATA_DIR` seeded with
schema-v1 settings and valid synthetic credentials. It verifies the pre-v2 snapshot, schema-v2
migration, `health` 200, setup skipped for an existing password, rejection of repeat setup,
successful login with the migrated password, and availability of both legacy and OABC surfaces.
The test removes its temporary directory in `finally`; it does not read user data. This covers local
migration and existing-login compatibility only; it adds no migration UI, cross-device import/export,
or persistent OABC preference stores.

## OABC P2 chunk 10: Help issue URL preview boundary

Help now serializes the fixed, typed issue draft to the exact planned public endpoint
`https://github.com/4ek-1/orca-agentic-bot-console/issues/new` and displays the URL as inert text.
It counts the complete percent-encoded URL as UTF-8 bytes against the 2,000-byte cap. The pure
measurement rejects any other origin/path or query shape; over-limit drafts expose copy-redacted-draft
and blank-issue fallback metadata, while both full and blank GitHub navigation remain disabled in P2.
There is no request, prefetch, upload, external navigation, draft persistence or audit-log write.

## OABC P2 chunk 12: Remote Access surface

Settings > Advanced > Access now renders all four existing doors (Off, Tailscale Serve, Tailscale
Funnel, Cloudflare Named Tunnel + Access), the saved/current and preferred modes, Tailscale/Cloudflare
status, the server-reported verified active link (never fabricated from a saved hostname), validated Cloudflare hostname/tunnel labels, refresh, and localized EN/TH
guidance. Status reads use `GET /api/remote-access`; mode changes use the existing auth + PC-only
`POST /api/remote-access/mode` and `applyRemoteAccessMode` only. Enabling a trust/exposure mode
(Tailscale Serve, Tailscale Funnel or Cloudflare) requires the owner's `currentPassword` for that
action: OABC shows a password field only while such a mode is selected, and the legacy console opens
a per-action modal prompt; neither caches or persists the value. `POST /api/settings` requires the
same proof for every request carrying one of those modes or changing Serve/Funnel/Cloudflare trust
fields while such a mode is active (no read-then-write comparison), so an interleaved `off` switch
cannot be overwritten back to an exposed mode without proof. Remote callers see the page read-only
(`canManageRemoteAccess === false`); there is no new adapter, route, bypass, public navigation or
Quick Tunnel support.

**Item 412 chunk q3 (local-only focus) update:** this OABC Advanced remote surface stays in the code
and backend routes are unchanged for item 411, but the local-only main view now hides it behind
`data-remote-access-deferred-panel hidden` and a deferred note; entering Advanced no longer issues
`GET /api/remote-access` or mode writes until that future item re-enables the surface.
The legacy Settings remote controls remain available in the current console.

Pairing and remember-login were not changed. The paired mobile app and multiple-machines cards are
Coming soon with no actions, and the legacy/current console remains reachable from the page. Focused
tests inject a fixture `CliRunner` and a temporary `DATA_DIR` to prove the route rejects remote
switches and Quick Tunnel input before any CLI work, while never running Tailscale or Cloudflare.
A deterministic headless-Chrome CDP test now clicks the real Save control in both shipped UIs
(OABC and legacy) for `tailscale-funnel` and a configured `cloudflare-tunnel`, proving the empty
password/cancel rejection leaves the mode untouched and a typed owner password is submitted as
`currentPassword` with `200` and never cached. The visual matrix still mocks the remote-status
response for screenshots; live Tailscale/Cloudflare E2E, 200% zoom, forced colors, screen-reader and
mobile-app pairing remain deferred. This chunk did not touch the Chunk 11 restore transaction.


## OABC P2 chunk 13: History/Reports archive and INDEX transaction core

`src/oabc-archive-index.ts` is a pure, injected-filesystem transaction core for moving
`jobs/active/item-<number>-<slug>/` to `jobs/archive/YYYY-MM/item-<number>-<slug>/` and rebuilding
the derived `INDEX.md`. Preview is bound by a canonical digest over the particle inventory, the exact
INDEX before/after content and added/removed rows, collision state and quarantine. Commit requires an
owner confirmation bound to that digest, re-reads the Orca item state, rejects any close receipt other
than `confirmed` with `Finish closing the item in Orca, then use Archive Existing Closed Item.`, and
records a validated journal. The registered fixture suite is
`npm run test:oabc-archive-index` and is part of `npm test`.

Fixture-only limits and known work:

- Containment is enforced against the approved jobs root, and every root/active/archive/month parent
  is inspected for links/reparse points, including same-volume junctions that resolve inside the root.
  `nlink > 1` is rejected where the provider exposes it, and case/Unicode (NFC) alias names fail closed.
- Dot-prefixed entries are inspected rather than skipped: `archive/.journal` and exact
  `.INDEX.<64hex>.tmp` month temporaries are the only permitted internal artifacts; other dot entries
  are quarantined in archive folders or fail closed inside an item folder.
- Volume identity is proven for the actual source directory (not its parent) against the destination
  volume before any move, then re-checked for the destination directory and the published/measured
  INDEX target. If the provider cannot prove equality, commit blocks with `VOLUME_MISMATCH` instead of
  claiming lexical same-volume atomicity.
- Journal records are schema/phase/transition/calendar-instant validated and bound to the preview. The
  planned transitions are validated before archive/month directories, rename or INDEX writes, so an
  illegal persisted phase has no filesystem effect. A crash-retry from a persisted `indexing` phase
  (source absent, destination present) resumes the INDEX/complete step legally and idempotently instead
  of issuing `indexing -> moved`; `moving` is never duplicated on retry.
- Unknown, malformed and non-record Orca item states are typed `ITEM_STATE_UNKNOWN`, and open/closing
  states `ITEM_NOT_CLOSED`; every such result carries the `Finish closing the item in Orca, then use
  Archive Existing Closed Item.` action in both preview and the commit re-read, with no move, INDEX or
  journal effect.
- Journal and INDEX temporaries use unique names and exclusive creation. A failed exclusive write is
  observed: a generic throw that may have written the path is reported as an uncertain, unowned effect
  (`temporaryRetained: null`) with observed `temporaryPathPresent`, never as an owned retention; a
  partial object is preserved untouched. A failure proven to leave no object reports
  `temporaryRetained: false`, `temporaryPathPresent: false`, and a path that cannot be read reports
  `temporaryRetained: null` with `existence-unknown`. `EEXIST` observes the path and distinguishes
  absent, foreign/present and unreadable: only observed absence reports `temporaryRetained: false` and
  `temporaryPathPresent: false`, a present foreign object reports `temporaryRetained: null` with
  `temporaryPathPresent: true`, and an unreadable path reports both as `null`. Unsupported exclusive
  creation likewise observes the path instead of assuming absence: an observed-absent path is
  `not-created` with false/false, while a preexisting foreign or unreadable path reports unknown
  ownership with present/unknown presence. Creation records a mandatory non-empty object identity
  plus an observed single-link count; cleanup removes only
  when the current path identity is present and exactly matches the recorded identity with a safe link
  count. A missing identity or link count, a non-regular/reparse object, a same-size replacement, a
  pre-existing file/hardlink, a link or an unreadable object is left untouched and reported as a typed
  ownership/cleanup failure. Size equality is never used as ownership proof. Cleanup first observes the
  path, distinguishes already-absent from successfully removed, reports `retained: true` only when the
  exact owned identity is observed present, `retained: false` only when absence is observed, and
  `retained: null` when ownership or the path cannot be proven. A foreign object observed after the
  remove call (a replacement installed between the pre-remove ownership check and the post-remove
  observation) is reported as `unproven-owner` with `temporaryPathPresent: true` and
  `temporaryRetained: null`; the replacement bytes are preserved, it is never deleted, and any remove
  error is retained internally. A remove that unlinks and then throws is reported as absent without
  proof of removal; a post-remove observation failure is unknown, never
  retained. Unsupported removal observes the path before reporting, so an absent temp is not called
  retained. A generic injected journal-store failure is reported as
  `temporary-retention-unknown` with `existence-unknown`, not `not-created`.
- The file journal store is derived from the approved jobs root as `<jobs>/archive/.journal`; an
  explicit directory is only accepted when it equals that subpath. Hardlinked, aliased, wrong-type and
  external destinations are rejected before writes. A loaded journal record is bound to its observed
  identity; save requires that exact identity and a safe link count, so an ordinary single-link
  replacement at the same key is rejected instead of being overwritten.
- Journal records are written with unique temporary files; `moving` is written once per attempt and a
  failed publication removes only its owned temp file. The Node fixture provider flushes file data
  before rename. Failed temp creation or cleanup is propagated as a bounded `ArchiveJournalStoreError`
  / `journalFailure` result (including the typed temporary state, observed path presence, and nullable
  retention) so a caller can distinguish a plain journal write failure from a retained unowned/unremoved
  temporary; no path, provider message or record content is included. The original provider errors are
  retained internally for tests and diagnostics and exposed only as sanitized `name`/`code` fields.
  INDEX failures carry the same bounded `temporaryState` / `temporaryRetained` /
  `temporaryPathPresent` plus an `indexPublication` state: `verified` when the expected bytes were
  observed, `mismatched` when the INDEX path holds different content, `unverified` when it could not be
  read back, and `not-published` when nothing was installed. `effects.indexUpdated` is true only for a
  verified expected-content publication; a readback mismatch or failure reports the INDEX as present
  but not updated with a content-mismatch/unverified action. Failures after the folder rename or INDEX
  publication report whether the move/INDEX completed, including effects completed by an earlier
  invocation resumed from `moving`, `indexing` or `complete`; a retry never claims that no archive
  effect occurred when the source is absent and the destination is present. The reported `moved` is
  tri-state: true only when the source is observed absent and the destination is observed as a
  directory, false when the source is observed present or both paths are absent, and null when the
  destination is a foreign/non-directory object or either path cannot be read. A successful INDEX write
  counts as updated/present even when the verified file already matched. A `complete` replay only
  reports the INDEX as present when it is observed; a missing INDEX that failed repair is reported as
  missing, an existing mismatching/unreadable INDEX as present-but-unverified, each with a repair
  action. Failure journal and cleanup errors are surfaced, not swallowed.
- Native Windows ACL/reparse-tag/handle guarantees, directory-entry `fsync`, power-loss durability of
  the rename pair, native volume identity on every platform and native filesystem races remain
  deferred. The core does not prove native H02/H04 behavior; the tests are deterministic fixtures only.
- `FINAL_REPORT.md` content is hashed and validated but never rendered. Titles and opaque IDs reject
  inline/reference Markdown links, images, HTML and script schemes. A future History viewer must still
  render every field as inert text and must not re-enable active markup.
- The §7 History version store, runtime Orca close/receipt acquisition, UI viewer/revert, live
  `DATA_DIR`, network and native restore are not part of this chunk.

## OABC P2 chunk 18: Tauri/WebView2 setup verification

`src-tauri` ถูกตรวจและเพิ่ม contract tests (`src/setup_contract.rs`) สำหรับ install identity,
per-user NSIS, explicit WebView2 bootstrapper, updater feed pin และการไม่มี static capability.
พฤติกรรมที่แก้ในรอบนี้: clippy `match_like_matches_macro`; ตรวจขอบเขต `dwNumEntries` ของ
`GetExtendedTcpTable` ก่อนสร้าง slice; จำกัด `node --version` ไว้ 5 วินาทีโดย deadline เริ่มก่อน
`spawn()` และครอบทั้งการรอ child และการเก็บ stdout (อ่าน stdout ใน thread แยก + `recv_timeout`,
poll นอนไม่เกินเวลาที่เหลือ, kill child ที่ค้างแล้ว reap แบบ bounded ไม่เกิน 200 ms และไม่เรียก
`wait()` แบบไม่จำกัดเมื่อ `kill()` ล้มเหลว; child ที่ทิ้ง descendant ถือ stdout ไว้จะ exit และถูก reap
ไปแล้ว จึงมีเพียง `recv_timeout` ที่หมดเวลาโดยไม่ kill/reap descendant และไม่ join reader thread;
OS `spawn()`/scheduler latency และช่วง reap ~200 ms อาจทำให้เกิน deadline, descendant/reader thread
อาจอยู่ต่อหลัง probe จบ และไม่ใช่ hard real-time guarantee) พร้อม
เทสต์ regression ของ inherited stdout;
เพิ่มเทสต์ยืนยันการตัด `NODE_*`/`OPENSSL_*`; Tray เลือก `tray-16/24/32.png` ตาม system DPI; และ
แก้ test fixtures ที่ bind `0.0.0.0`/LAN interface (ต้นเหตุ Windows Firewall prompt) ให้ใช้
loopback-only table assertions แทน พร้อม contract test สแกนทุก `bind` ใน `src-tauri/src`.

อัปเดต identity เป็น OABC แล้ว (item 190 h2): `productName` = `Orca Agentic Bot Console`,
identifier = `com.orca.oabc` และ updater endpoint ชี้ `4ek-1/orca-agentic-bot-console`; ติดตั้งแบบ per-user NSIS
`currentUser` ที่ `%LOCALAPPDATA%\Orca Agentic Bot Console`. executable ยังชื่อ `orca-console.exe`,
`plugins.updater.pubkey` เปลี่ยนเป็น public key ของ OABC updater keypair v2.0.0 (item 190 v2 build) และข้อมูลผู้ใช้ยังอยู่ที่ `%USERPROFILE%\.orca\console-data` เดิม.
**เครื่องที่มีรุ่นก่อนเปลี่ยนชื่อ:** ตัวติดตั้งจับคู่รุ่นเดิมด้วย `productName`. 2.0.0 ที่ปล่อยใน repo นี้ใช้ชื่อ `Orca Agentic Bot Console` อยู่แล้ว
2.1.0 และการอัปเดตในแอปจึงลงทับที่เดิม. แต่รุ่นที่สร้างก่อนเปลี่ยนชื่อ (`Orca Console`, `com.orca.console`, `%LOCALAPPDATA%\Orca Console`)
เป็นคนละแอป จึงอยู่ข้างกัน พบจริงเมื่อติดตั้ง 2.1.0 บนเครื่องที่มีรุ่นนั้น แม้ตัวเก่าจะขึ้นเลข 2.0.0 เหมือนกัน. ทั้งสองตัวใช้ข้อมูลที่
`%USERPROFILE%\.orca\console-data` ชุดเดียวกัน จึงไม่ต้องย้ายข้อมูล แต่ห้ามเปิดพร้อมกัน (`server.lock` จะปฏิเสธตัวที่เปิดทีหลัง).
ทำครั้งเดียวต่อเครื่อง: ลองตัวใหม่ให้แน่ใจก่อน ปิดทั้งสองตัว (โปรแกรมชื่อ `orca-console.exe` เหมือนกัน) สำรองข้อมูล แล้วถอน “Orca Console”
จากรายการแอปของ Windows โดยไม่ติ๊กช่องลบข้อมูล. การเปิดพร้อม Windows ของตัวเก่าไม่ย้ายตาม ให้เปิดใหม่ในตัวใหม่.
ตัวติดตั้งไม่ถอนตัวเก่าให้เอง เพราะรุ่นนั้นไม่เคยอยู่ในหน้า Release ของ repo นี้.
เช่นเดียวกัน
signed update/rotation (H07), การ interrupt installer/bridge/reboot/recovery (H08), auto-install,
WebView2 zoom/keyboard/200% และ screen-reader คู่มือยังไม่ได้ทดสอบในรอบ local นี้. security headers อื่น (§1),
Job Object (§6) และข้อจำกัดการค้นหา Node (§8) ยังคงเดิม;
native Windows acceptance ยังเป็นของ item 231 (§25).

## 25. P2 local transaction cores: native provider acceptance (follow-up item 231)

The History/Reports archive and project scaffold apply cores are fixture-only, use injected providers, and remain capability OFF and unwired in P2. This is non-blocking only while no live filesystem operation is reachable. Before enabling either capability or touching live project data, item 231 must provide and accept the native Windows guarantees: ACL and owner checks; handle-relative identity and reparse/hardlink protection; replacement-race and cross-process lock/quiescence handling; durable journal and directory-entry flush behavior across crashes; and atomic publish/recovery behavior under the supported filesystems. These fixture suites do not establish those OS-level properties. Local transaction ownership, cleanup, result/effect truthfulness, and regression evidence remain P2 merge requirements and are not deferred by item 231.

## 26. OABC P3 chunk 1C: live-install marker, `DATA_DIR` and checkout trust boundary

Remote access (`tailscale` / `cloudflared`) is selected by the Node backend only when all of
these hold (`src/remote-access.ts`):

1. No test/dev/harness signal: `NODE_ENV=test|development|dev`, `VITEST`, `JEST_WORKER_ID`,
   `ORCA_CONSOLE_TEST=1`, `node --test`, a `*.test.js` entrypoint, `TAURI_DEV`,
   `TAURI_ENV_DEBUG`, `ORCA_CONSOLE_DEV=1` or `ORCA_CONSOLE_DESKTOP_DEV=1`.
2. `DATA_DIR` / `ORCA_CONSOLE_DATA_DIR` (or `./data`) contains a `live-install.json`
   marker. `src/remote-access.ts` requires the marker to be a regular non-symlink file and
   accepts any parsed JSON object whose `live` property is `true` — extra fields are allowed,
   so the predicate is `live === true`, not an exact-document match. The desktop writer in
   `src-tauri/src/server_manager.rs` stamps `{ "live": true, "createdBy": "orca-console-desktop" }`,
   which satisfies that predicate. On Windows the Node read path also walks every component
   of the marker path (`lstat().isSymbolicLink()` plus `realpath.native`, fail closed); this
   rejects symlinks and junctions, but because `Stats.attributes` is unavailable on this
   Windows Node runtime, non-symlink/non-junction reparse points may not be detected by the
   Node path check. The Rust marker check is stricter and covers only the marker write: it
   inspects `symlink_metadata` and rejects symlinks, any `FILE_ATTRIBUTE_REPARSE_POINT` and
   non-regular objects before writing, then creates a missing marker with `create_new`.
3. The backend `cwd` (or any ancestor) is not a source checkout: a `.git` file or directory
   anywhere up the tree forces `fake`, even when the data dir holds a valid marker. This
   catches `node dist/server.js` started from a developer checkout that points `DATA_DIR` at
   the real install data. The installed app runs from its install directory, which has no `.git`.

`ORCA_CONSOLE_REMOTE_ACCESS=fake` always wins; `=live` cannot override a missing marker, a
harness signal or a checkout.

The desktop shell stamps the marker only for a packaged, non-dev release without a
`DATA_DIR` / `ORCA_CONSOLE_DATA_DIR` override (`src-tauri/src/lib.rs`,
`src-tauri/src/server_manager.rs`). Because `tauri::is_dev()` is `true` for `tauri dev --release`
(the `custom-protocol` feature is only enabled by `tauri build`), the shell now uses the single
predicate `is_production_release(is_dev, debug_assertions) = !is_dev && !debug_assertions` for
both the marker stamp and `ORCA_CONSOLE_DESKTOP_DEV` (`1` for any dev signal, `0` only in a
packaged release), so a `tauri dev --release` backend can no longer be told it is production.
The marker write is symlink-safe: an existing marker must be a plain regular file (symlink,
junction, reparse point or directory is rejected and the write fails), and a new marker is
opened with `create_new` and `fsync`ed, so a pre-placed link in the data dir cannot redirect
the write. The write is also bound to a verified handle of the data directory: on Windows the
marker handle's final path is checked against that directory's final path before anything is
written, and on Unix the marker is created with `openat` relative to the anchored directory
handle. When a freshly created marker fails that containment check, cleanup removes only that
same file object through its handle (delete-on-close) and never deletes whatever file now sits
at the path, so a `data_dir` or marker-name swap between verification and cleanup cannot be
turned into a delete of an unrelated file.

Residual boundary: the marker is an identity signal, not a cryptographic proof. Its trust rests
on the OS ACL/ownership of the data directory. A local user who can write the data directory can
still create an ordinary `live-install.json` (regular file), and a checkout can be disguised by
removing `.git` or by launching the backend with a different `cwd`/launcher. The guard is
defense-in-depth against accidental developer and test launches; the P3 pilot must keep the real
`tailscale`/`cloudflared` CLIs unreachable from non-installed builds through OS permissions and
the release packaging, not through the marker alone.

## OABC P3 fix 2A: read-only auth and live-stream hardening

`GET /api/oabc/snapshot` and `GET /api/oabc/events` now authenticate with a read-only
mode: expired entries stay in `sessions.json` and `devices.json::lastUsedAt` is not updated
until the next mutating authenticated request prunes/refreshes it. This is intentional (the
GET contract is zero-write), but it means expired session rows can linger indefinitely on a
machine that only performs OABC reads.

SSE streams are capped per server and per auth identity, use `res.write()` backpressure with
a drain timeout, close on logout/revoke/change-password/password-policy changes, and are
pruned when a session expires or a device pass is revoked. `DATA_DIR` readers reject
symlinks/junctions that escape the canonical root via `src/path-containment.ts`. On a Windows
machine without symlink privileges the escaping `departments-config.json` regression uses a
directory junction to an outside directory (creation needs no privilege), so the `path-containment`
rejection and the `exportBackup` `null`/no-leak assertions still run instead of returning early.
Tests that cannot use a junction fallback (the canonical-target `.json` case in
`src/store.test.ts` and `src/oabc-live-read.test.ts`) still return early on `EPERM`; no production
behaviour depends on that privilege.
Addendum (5 UI findings): live mode now keeps genuine empty Projects/Bots states instead of the
synthetic fixture, `View bot` accepts live snapshot IDs, Home `Bot status` is populated from the
sanitized `home.bots` summary, SSE reconnects with bounded exponential backoff but stops on a
401/403 probe, and the top badge/tooltip switches Preview data / Live read-only / Signed out.
The preview fixture is still the only source used by the visual matrix; live states are covered
by the Node UI tests rather than screenshots.

Fix round 1 (M4): `Store.exportBackup` now applies the same `src/path-containment.ts` check
before reading `departments-config.json`, and the remaining unchecked `DATA_DIR` readers in
`src/store.ts` (`settings.json` in `init`/`setupPasswordCritical`, the `init` profile/active
passes, `pending-pairing.json`, `security-audit.jsonl`) got the same containment gate. Residual:
the checks are `realpath`-then-open, so a local writer that can swap a link between the check
and the open still wins; closing that race needs handle-based opens (open by file handle and
verify the final path) or an explicit trust boundary on the data directory ACL, which this
chunk does not add.

Fix round 2A (review 2): the escaping-link regression for `departments-config.json` in
`src/store.test.ts` no longer returns on `EPERM`. When the machine cannot create a file symlink it
creates a directory junction to an outside directory and asserts that both `src/path-containment.ts`
and `Store.exportBackup` reject it with zero outside bytes, so the no-leak assertions execute on
Windows without symlink privileges.

## P3 security fix 3A resolved items (4d0a74c recheck)

- **M1:** SSE streams no longer keep receiving frames after their session/device credential expires or is revoked; the per-frame gate destroys the stream immediately instead of waiting for the 60s prune timer.
- **M4:** DATA_DIR readers verify the opened handle with strict `dev + ino` identity (the `size + birthtime` fallback is removed and inode-0 filesystems fail closed), reject aliased roots plus intra-root links, enumerate through `fs.promises.opendir` and guard `DATA_DIR` before the recursive `watch`. Directory enumeration records the directory's `dev + ino` and canonical path in `lstat` before `opendir`, re-verifies them right after the open and again after iteration, and discards every name when the directory changed or became a link/reparse point; `Dirent.isSymbolicLink()` + per-entry `lstat`/`realpath` still reject individual links. Content reads go through verified `openContainedFile` handles; the fingerprint only reads metadata (`lstat`/`stat`) after a fresh containment check, because holding a Windows read handle would block a concurrent atomic rename. Residual boundary: `fs.watch` remains a Node OS-API notification channel; it is only a change *hint* for `refresh()`, which re-enumerates through `opendir` with per-entry link rejection, so a missed event can delay but never bypass containment. Non-symlink/non-junction reparse points that the Node/Windows runtime does not surface through `lstat().isSymbolicLink()` remain an OS-API limitation.
- **M4 (opendir residual):** Node.js `fs.promises.opendir` does not expose the opened directory's descriptor, and there is no cross-platform `fdopendir` (Windows has no POSIX directory fd at all). A local writer that swaps the directory for a link between the pre-open `lstat` and `opendir`, then swaps it back before the post-open `lstat`, can therefore still make iteration read one directory while both identity checks see another. The race window is narrowed to that swap-back sequence, every collected entry is re-validated (`lstat` + `realpath` containment) and all names are discarded if the post-iteration identity differs, but enumeration itself is not cryptographically bound to an opened handle. Closing it fully needs a native `fdopendir`/`GetFileInformationByHandle`-on-the-open-handle layer or an explicit trust boundary on the DATA_DIR ACL, which this chunk does not add.
- **M5:** every snapshot bot/project/machine/profile ID is replaced with a deterministic opaque `<prefix>_<8-char sha256>` (`bot_`, `proj_`, `mach_`, `prof_`); raw internal IDs never serialize and the UI selection mapping stays stable. Untrusted display text is not echoed from a character allowlist: `bot.name` and `profile.name` accept only an exact match on a small explicit allowlist of generic words, otherwise they become `Bot (<opaqueId>)` / `Profile (<opaqueId>)`; `specialty` falls back to `Configured specialty`; department warnings map known warning codes to fixed English labels with `Advisory notice` as fallback. `agent` is limited to a small public-product allowlist (unknown internal slugs become `agent`), and project titles/details use only opaque IDs. This means `internal-bot-123` or `my_secret_token_123456` can never be returned verbatim.
- **L1:** Serve URL normalization and change detection now run inside the settings lock; non-string values are coerced to `''` consistently and a URL change requires owner proof even in `mode: 'off'`.
- **UI:** A `401/403` stops fallback polling, focus/visibility GETs and SSE reconnect, and clears hidden Projects/Bots DOM. SSE reconnect backoff resets only after a valid event or 10s of healthy uptime.

## P3 security fix round 4 (0a6ba59 recheck)

- **M1 (read-only auth):** Gate 2 now authenticates every `GET`/`HEAD` with `persist:false`, so a read-only request never prunes `sessions.json` or rewrites `devices.json:lastUsedAt`. Only mutating requests perform session/device bookkeeping. Tests keep an expired session and an aged device pass on disk and assert byte-identical files after every read-only GET.
- **M2 (quota sanitization):** `/api/quota-policy` and the `quotaPolicy` + `coordinatorProviders` parts of `/api/state` no longer echo raw bot IDs, names or agent slugs. IDs become deterministic `bot_<8-hex sha256>` opaque IDs, names use the approved-label allowlist (`Bot (<id>)` fallback), and unknown provider/agent slugs map to the fixed `Provider` label while the four public quota provider keys (`claude`, `codex`, `opencodeGo`, `antigravity`) are kept. Custom `reserveFor.bots` are returned as opaque IDs and mapped back to raw IDs on save so the settings panel round-trips.
- **M3 (quota writer containment):** `Store.writeQuotaPolicy` reads the existing bytes through `readContainedFileBuffer` (verified handle), writes the quarantine copy with `wx` after a containment check and reads it back through a handle, and commits with `atomicWriteContained`, which re-checks containment of the destination and the fresh temp file immediately before `rename`.
  - **Residual Windows/Node boundary:** the commit still calls `fs.promises.rename(temp, dest)` by pathname, and the temp file is created by pathname (`fsp.writeFile(..., { flag: 'wx' })`). Node exposes no rename-by-handle API, and `fs.promises.opendir` has no directory descriptor (`fdopendir` is POSIX-only; Windows has no directory fd). A local writer with DATA_DIR write access that wins the check-to-rename race can still swap a link/junction. The window is narrowed by exclusive `wx` creation, both-path re-checks just before `rename`, and a private DATA_DIR ACL. Fully closing it needs a native handle-based rename (`NtSetInformationFile`) or an explicit ACL trust boundary, which is not added here.
- **M4 (settings quota fields):** `POST /api/settings` treats `coordinatorProvider` and the three quota/threshold source paths as quota-selection inputs. A remote/proxied caller gets `403`; a loopback change requires fresh owner re-auth that is re-checked against the locked settings before commit, matching `POST /api/quota-policy`.
  - **Fix round 1 (locked proof decision):** every present source-path field now routes through `saveSettingsWithOwnerProof`, even when the pre-lock read says it is unchanged. The plain `saveSettings` path is no longer selected from that pre-lock comparison, so a concurrent authorized write that lands between the handler's preliminary read and the settings lock cannot be overwritten without proof (`OWNER_REAUTH_REQUIRED`). The deterministic `M4 concurrent settings update cannot bypass owner re-auth...` regression test interleaves the concurrent write into the stale read for both `sources.*` and `coordinatorProvider`.
- **Low 1 (Auto-pick fail-closed):** The stale/unavailable fallback still applies the owner blocklist and honours `derived.dispatchBlocked` instead of marking every choice eligible. The preview route validates `choices` and `blockedRules` and returns `400` for malformed payloads instead of `500`.
- **Low 2 (quota envelope):** `POST /api/quota-policy` rejects unknown envelope keys, non-string `operation` and non-boolean `overwriteCorrupt`; the normalizer rejects `maxCacheAgeMinutes > 1440`; provider overrides use a null-prototype accumulator so `__proto__`/`constructor` become own keys and cannot pollute `Object.prototype`.
- **Low 3 (legacy UI DOM):** `handleUnauthorized` clears `#view` so a rendered settings/quota form (including a typed owner password) cannot remain hidden in the DOM after `401`/logout/auth loss.

### Fix round 4 addendum (Saturday UI findings)

- **Quota validation errors:** `validateQuotaPolicyForWrite` now returns `invalid-field:<dotted path>` for range/type errors (e.g. `policy.defaults.reserve.fiveHour`) and `POST /api/quota-policy` forwards `{ code, field }`. The legacy UI maps the field to a friendly EN/TH label and shows a localized toast naming it instead of the generic Thai-only message.
- **Empty live coordinators:** `settings-panel.js` no longer substitutes `options`-file providers for an empty `/api/state.coordinatorProviders` list. It renders a `data-live-coordinators-unavailable` empty state and does not claim the providers are live from Orca.
- **Legacy language:** `#legacySurface` now has an `#legacyLang` EN/TH toggle backed by its own `orca-legacy-lang` key (default Thai), so opening it from an EN OABC session no longer mixes EN summaries with a Thai console. The legacy chrome and the settings-panel quota messages/empty state follow the toggle.
- **OABC reserve recipients:** the read-only snapshot now carries `quotaPolicy.reserveForMode` (not the raw policy), and OABC Settings → Models & Quota renders `Main coordinator only` / `All coordinators` / `Custom bot list` from it instead of the hardcoded `All coordinators`.

## P3 security fix round 5 (aeaded6 recheck)

- **M2 (all GET responses):** `/api/state` sanitizes the whole department/options surface, not just `quotaPolicy`. `departments.departments[].bot/agent` use the snapshot filter (deterministic opaque `bot_` IDs, approved display labels, bounded `agent` label); `.selected.model` is echoed only for a public model-name grammar (a known model family first, numeric tokens only as 1–2 digit versions; otherwise `model_<sha8>`), `.selected.effort` only for a known effort level (otherwise empty), and `.notes` is always empty. `departments.config` (including `discoveredBotsCache.bots[]`, custom bots and discovered/Sunday keys) still uses the same projection. `options.departments[].bot/selected.agent` are bounded the same way, `.selected.model`/`.selected.effort` are bounded, and `.notes` is always empty. In `options.optionsByProvider`, provider keys are a public allowlist (unknown keys become opaque `provider_<sha8>`), `label` uses the public provider-label allowlist, `agentIds` use the bounded agent label, model `id` is echoed only for the public model-name grammar (otherwise `model_<sha8>`), `efforts`/`defaultEffort` accept only known effort levels, `slugPattern` must be a placeholder template over `{agent}`/`{effort}`/`{model}`/`{provider}` with known-vocabulary literals (otherwise omitted), and the free-form provider `note` is never echoed. `GET /api/departments`, the `POST /api/departments/config` echo, and the remote `/api/backup/export` `departmentsConfig` use the same projection. Department sync warnings are replaced by fixed `DepartmentsWarningCode` labels so a bot name or CLI error never serializes. Regression: the M2 test places raw identifiers/tokens in every retained external field (`notes`, provider `note`, provider key, model `id`, `slugPattern`, `efforts`/`defaultEffort`, selected model/effort, department labels/keys/bots/agents, plus a grammar-valid 12-digit numeric identifier in model `id`, `selected.model` and `slugPattern`) and asserts the entire JSON body of every GET route (`/api/health`, `/api/auth-state`, `/api/devices`, `/api/remote-access`, `/api/state`, `/api/departments`, `/api/quota`, `/api/quota-policy`, `/api/oabc/snapshot`, `/api/backup/export` and the first `/api/oabc/events` frame), the remote backup `departmentsConfig`, and the `POST /api/departments/config` echo contain none of them; unexpected option fields are dropped instead of spread. **Boundary:** owner-authored `overrides[].label` and `custom[].label` are display configuration and are echoed deliberately; owner-added `custom[].key` stays stable unless it collides with a projected Sunday/discovered key; free-form external `notes`/provider `note` are not echoed at all.
- **M3 (department config round-trip):** `POST /api/departments/config` now reverses the projection before writing: opaque `dept_` keys map back to the discovered/Sunday raw keys, `Bot (bot_…)` display values and opaque bot IDs map back to the raw bot name, and the real `discoveredBotsCache` (raw IDs, names, agents, specialty) is preserved instead of being overwritten by the projected cache the UI echoes back. Discovered and Sunday department labels fall back to an allowlisted label or `Department (dept_…)` unless an explicit owner rename exists; discovered/Sunday keys are opaque, owner-added `custom` keys remain stable. Regression tests cover hide, rename and save of discovered and Sunday departments plus preserved custom bindings and cache. **Limitation:** owner-authored labels (override `label` and `custom[].label`) are display configuration and are still echoed deliberately.
- **Low 1 (Auto-pick degraded mode):** the stale/unavailable fallback now evaluates the Grill Me 2.1/2.2 `allowActive`/`allowMismatch` switches before reporting eligibility, and `dispatchBlocked` is checked before any quota path (fresh or degraded). The preview route always merges the owner's central `globalBlocked` rules with caller-supplied preview rules instead of letting the caller replace them. Tests cover stale/unavailable quota with 2.1/2.2 off and `dispatchBlocked` on the live path.
- **Low 2 (legacy Settings protected fields):** the legacy Settings form now has an owner-password field wired into `POST /api/settings` as `currentPassword`; the field is cleared from the DOM after each save attempt (and `handleUnauthorized` already clears `#view` on `401`). Remote callers see a bilingual note that protected fields are changed on the owner PC. UI regression test asserts the field, the `patch.currentPassword` wiring, the DOM clear, and the EN/TH pointer text.

**Still open:** the Windows quota-writer containment limitation above is accepted for the pilot and remains a P4 blocker; no native handle-based rename was added in this round.

### Fix round 5 addendum (Saturday N1–N4)

- **N1 (reserve < stop):** `normalizeQuotaPolicy` and the writer-side `firstInvalidPolicyField` reject `reserve.fiveHour >= stop.fiveHour` and `reserve.weekly >= stop.weekly`, returning `400 INVALID_POLICY` with `field: policy.defaults.reserve.fiveHour|weekly`. The legacy quota toast already localizes the field label in EN/TH.
- **N2 (legacy panel i18n):** `settings-panel.js`, `departments-panel.js` and `blocked-panel.js` route their remaining headings, hints, buttons, empty states and toasts through the same EN/TH `panelLang`/`panelT` (and `legacyT` for `app.js` toasts). The old static `<span lang="en">` subtitle in the blocked panel is removed; EN mode now renders no Thai copy in these panels.
- **N3 (legacy language sync):** `showLegacy()` writes the active OABC language to `orca-legacy-lang` and calls `OrcaApp.setLegacyLanguage(..., { render: false })` before revealing the legacy surface, so it opens in the same EN/TH language.
- **N4 (live threshold rows):** the `/api/oabc/snapshot` `quotaPolicy` summary now carries `reserve`, `stop` and `highFiveHour`, and OABC Models & Quota binds `Quota reserve` / `Stop thresholds` to those values (falling back to the documented static preview when unavailable). Snapshot refresh/SSE updates the rows without a reload.

## P3 security fix round 6 (review 3)

- **Public model grammar (review finding 1):** the model-id grammar now requires the first `-`/`.`-separated token to be a known model family and accepts numeric tokens only as 1–2 digit versions (`4`, `4o`, `v3`). A pure numeric id, a 12-digit numeric segment or any unknown family (`123456789012`, `gpt-123456789012`, `claude-3-5-sonnet-20241022`) therefore becomes `model_<sha8>`. `slugPattern` is echoed only when it is a template over `{agent}`/`{effort}`/`{model}`/`{provider}` and every literal token is known vocabulary or a known effort level; otherwise it is omitted. The regression fixture now injects `123456789012` as `model.id`, `selected.model` and a slug literal and proves `/api/state`, `/api/departments` and the other GETs never echo it while `gpt-4`, `claude-sonnet-4`, `o3-mini` and `gpt-{effort}`/`{provider}-{model}-{effort}` stay readable.
- **Quota-policy POST flake (review finding 2):** atomic async writes (`atomicWrite`, `atomicWriteContained`) now retry `EPERM`/`EACCES`/`EBUSY` renames for a bounded ~1.9 s via `renameWithTransientRetry`, covering the Windows antivirus/indexer sharing violation that could surface as an intermittent `500 WRITE_FAILED` on `POST /api/quota-policy`. A repeated read-write round-trip test (five owner writes) guards the route, and a store unit test proves transient retries succeed, permanent errors surface immediately and the retry budget is bounded. The pathname-based rename/containment residual remains the accepted P4 limitation above.

## P3 security fix round 6 root-cause fixes (A–F)

- **A/B (explicit allowlist + one key mapping):** every handler (and the SSE frame) builds its response from named allowlisted fields; `sendJson` only serializes and never deep-walks, so shared array references stay arrays and `"[Circular]"` can never be emitted. Stored profiles **and `state.active`** are projected through the same `DepartmentsProjection` as `/api/departments` and the OABC snapshot, so Legacy Profile/Departments and OABC always use one `dept_...` key set; `POST /api/profiles` maps those keys back to the raw profile keys and ignores unmapped opaque `dept_` keys instead of persisting them. A regression test enumerates the real `API_ROUTES` table with a per-id fixture that **must** supply an explicit 2xx allowlist validator and an explicit `{ error, code, ... }` validator for declared 4xx responses (no default no-op and no suppressed validation), exercises every GET/POST/DELETE handler (fail on any 404/regex-string fabrication), asserts each response's exact keys (including nested profile/department/settings/quota/snapshot shapes), and checks raw bot/department leaks. The SSE guard has a recorded red-green negative control (injected raw field fails, exact restore passes).
- **C (invalid policy is never replaced with permissive defaults):** a stored `quota-policy.json` that fails validation is surfaced as `corrupt` with a visible EN/TH warning in Home, Models & Quota threshold rows, the legacy Settings card and the remote read-only card, and the runtime uses `invalidQuotaPolicyFallback()` with all Grill Me 2.1/2.2/2.3 switches off instead of `DEFAULT_QUOTA_POLICY`. `POST /api/autopick/preview` fails closed when the runtime is corrupt: it returns `corrupt: true`, `ordered: []`, `eligibleCount: 0` and marks every choice ineligible rather than ordering against default stop/reserve numbers, and returns `503 QUOTA_POLICY_UNAVAILABLE` if the runtime itself cannot be read. Tests cover the corrupt reader, the preview refusal and the live snapshot.
- **D (owner re-auth is not a session loss):** a wrong owner password or missing `currentPassword` on `POST /api/settings`, `POST /api/quota-policy`, remote-access mode and bulk logout returns `403` (`OWNER_REAUTH_INVALID` / `OWNER_PASSWORD_REQUIRED`, never `401`). The legacy forms keep unsaved edits and show a localized inline error; `App.api` only ejects the owner on a real `401`.
- **E (complete i18n sweep):** legacy Settings (including the unknown-provider fallback and remote-access Tailscale/Cloudflare reasons and steps), Departments, Blocked, Profile toolbar/prompts/toasts, `formatRelative`, the header badge, quota strip, department-card chrome and the choice list all route through EN/TH. A UI test renders every legacy panel in EN and fails if any Thai character appears; Thai still renders in TH mode.
- **F (remote UI + docs):** the legacy remote Settings page hides the coordinator select and the quota edit form (read-only summaries instead) because those mutations are `403` off the owner PC. `docs/handbook/architecture.md` now states the remote `403` and the `403 OWNER_REAUTH_INVALID` behaviour. The Windows quota-writer containment limitation below remains a P4 blocker; the bounded `renameWithTransientRetry` (~1.9 s, `EPERM`/`EACCES`/`EBUSY`) is documented in the round 6 review-finding-2 item above.

## P3 security fix round 6 review-fix

- **A (explicit text redaction):** free-text fields a handler deliberately echoes (warning messages, block reasons, Auto-pick reasons) are passed through `scrubTextValue`, which learns known raw bot IDs/names, department keys, internal agent slugs and quota pool/group names from the projection, the live `orca bot list`, profile bodies and quota data. This is per-field, not a structural deep walk: `botName` is never copied by the explicit profile/active rebuild, structured blocklist fields and round-tripped profile names are never pattern-rewritten (see N1 in round 9), and shared references cannot be rewritten. The route walk test sends adversarial embedded values to every mutating route and separately checks `/api/warnings`.
- **B (orphan department keys):** `buildDepartmentsProjection` also registers every stored profile department key, not only current sync/config keys, so an orphaned profile key returned as `dept_...` maps back to its real key on `POST /api/profiles` instead of persisting as a new opaque key. The A2 regression test covers this round-trip.
- **E (server error localization):** every error response in `src/routes.ts` and `src/server-v2.ts` carries a stable `code`, and `public/app.js` maps codes to EN/TH through `API_ERROR_MESSAGES` (`localizedApiError`) so EN mode never shows a raw Thai `error.message`; every legacy handler uses that mapper. The EN UI test reads the literal server codes and fails on any Thai character or missing translation.

## P3 security fix round 6 review 2

- **Short known identifiers:** `scrubTextValue` does not skip identifiers shorter than four characters. It builds one single-pass matcher over every registered bot ID/name and department key, longest-first. In free text, identifiers of four or more characters match as plain substrings (so `agent-42-v2`, `pool_88_old`, `x-dept-77` and `slug422` are redacted), while a short identifier (`qa`, `ops`, `b1`, `bot`) must stand as a whole token so ordinary words such as `quality`, `operations` and `subqa` stay intact. Owner-entered profile names still use whole-token matching for bot IDs/names and department keys. A replacement is never re-scrubbed. The A3 regression test covers `/api/warnings`, a saved profile name mixing prose with a standalone short ID, and an error response; the round-9 N2/M1 test covers the joined forms.

## P3 security fix round 8 (7633366 recheck)

- **M1.1 (Choice projection):** `sanitizeChoiceRow` now rebuilds `provider`/`agent`/`model`/`effort`/`resolvedSlug` from explicit public allowlists (`safeOptionProviderKey`, `safeAgentLabel`, `safeModelId`, `safeEffortLevel`, `safeResolvedSlug`) instead of text substitution. A stored internal agent slug serializes as the bounded `agent` label in `/api/state`, `/api/profiles*`, the active snapshot and the remote `/api/backup/export`; it never depends on the scrubber knowing the slug first.
- **M1.2 (quota projection):** `GET /api/quota` and `state.quota` go through `sanitizeQuotaSnapshotForResponse` in `src/adapters/quota.ts`: Sunday's `antigravityPools` mapping (pool ids → account-group names) is dropped entirely, unit pools become opaque `pool_<sha8>` ids, provider keys are host-allowlisted and only documented window fields are copied. Auto-pick `thresholdsUsed` uses the same threshold projection. Remote backup settings now go through `sanitizeSettings` (coordinator provider + blocklist free text redacted after registering profile/bot identifiers), and owner-authored remote config labels use `approvedDisplayLabel`/`DepartmentsProjection.labelFor` instead of being echoed.
- **M1.3 (validation errors):** profile schema/selection errors name only the field label (`workers`, `reviewers`, `escalation workers`), never the raw department key, and `handleError` runs the message through `scrubOutboundText` as defense in depth.
- **M2 (real selectable set):** before any write, `assertSelectableProfileChoices` rejects a profile or activation whose provider/agent/model/effort is not in the real options catalog (`modelExists`). Response-projection placeholders (`agent`, `provider_<sha8>`, `model_<sha8>`) are rejected before catalog membership, so a raw catalog that happens to contain one cannot make the server disagree with the client. If the options catalog cannot be read or parsed, `POST /api/profiles` and `POST /api/active` answer `503` `WRITE_FAILED` and write nothing rather than accepting values that merely look selectable; `/api/active` applies the same check before `setActive`.
- **Low 1 (regressions):** the P3-7 SSE test now reads the later subscriber-emitted frame after a DATA_DIR change (not only the initial refresh) and asserts the two-field allowlist on both; the route walk activates a populated profile with an internal agent before walking, so `state.active` and `backup.activeProfile` run the active schema validator; and a remote backup test seeds a populated active profile plus config labels containing raw agent/pool/dept/bot values and asserts none are echoed. `escalation.effectiveStrategy` from `store.setActive` is preserved by the active serializer.
- **Still open:** the Windows quota-writer pathname rename/containment residual remains the accepted P4 blocker (unchanged).

## P3 security fix round 8 (B): legacy UI option projection and EN/TH copy

- **M2 (client):** the legacy choice list now derives defaultsFor, the agent select and the fallback/next-option finder from the same projected lists the renderer shows (`providers`/`agents`/`models` in `public/components/choice-list.js`). Opaque provider_<sha8>/model_<sha8> values and the bounded `agent` fallback are never offered, and POST /api/profiles is refused on the client (localized inline error, no request) when a saved worker/reviewer/escalation choice holds a non-projected value. Chunk A adds the matching server-side 400.
- **Low 2 EN:** the Auto-pick preview request carries lang=en|th, the bulk password-session logout dialog/owner prompt and App.api connection/HTTP errors are localized, and the login page (public/index.html) carries data-i18n-* EN/TH copy for text, `aria-label`, `title` and placeholder that localizeStaticCopy() applies. The TH quota strip no longer renders the duplicated อัปเดตเมื่อ เมื่อสักครู่ word. UI tests cover every guard plus EN zero-Thai checks.

## P3 security fix round 9 (326b801 recheck)

- **M1 (blocked reasons):** every route that emits an owner-authored reason now registers internal agent slugs (stored profiles + the options catalog) and quota pool ids / account-group names before projecting the text: `GET /api/state`, `GET /api/backup/export`, `POST /api/settings`, `POST /api/warnings`, the Auto-pick preview (`ineligibleItems[].reason`, `reasons[]`, `warnings[].message`) and the profile save/new responses. One `scrubTextValue` registry does the redaction; `sendJson` is still serialize-only.
- **M2 (lossy Legacy save):** an effort the response projection cannot show is now `__redacted__` (distinct from a truly unset `''`). The choice list treats the marker as saveable, renders it as a hidden stored value and echoes the same value back; `POST /api/profiles` restores it from the stored profile before validation/write, so a rename-only save keeps the effort byte-for-byte. Choosing another effort or the empty "unspecified" option still wins.
- **Low (Auto-pick pool label):** the stop/reserve reason uses the same opaque `pool_<sha8>` id as `GET /api/quota` instead of the raw Sunday pool name `(flash)`.
- **Low (docs):** `architecture.md` now says response filtering is a per-handler allowlist projection, matching `security.md`, not a `sendJson` deep walk.
- **F1 (Legacy reopen language):** `showLegacy()` no longer calls `setLegacyLanguage(..., { render: false })`; the default render re-renders `#quotaStrip` and `#remoteBadge` immediately, so switching language in OABC and reopening Legacy no longer leaves those two pieces in the previous language. `oabc-ui.test.ts` guards both the call shape and the rendered EN/TH DOM.
- **N1 (structured fields never scrubbed):** `scrubTextValue` is applied only to free-text output (`blocked[].reason`, warnings, Auto-pick reasons/errors). Structured blocklist `id/provider/model/effort`, profile `id/name`, `savedAt` and `maxEffort` are rebuilt without pattern rewriting, so a Legacy settings edit or a rename-only profile save cannot persist a redacted value such as `gemini-3-pool_<sha8>`. `coordinatorProvider` is a provider key, not free text: a key in the closed public provider vocabulary passes through verbatim (so `antigravity` never becomes `agent_<sha8>`), an unknown stored value is shown as the same opaque `provider_<sha8>` form the option rows use, and a settings save that echoes that projection restores the stored raw value first — this now also covers a vocabulary-normalised echo, so an unchanged save of a stored `Claude` (shown as `claude`) keeps `Claude` byte-for-byte instead of requiring the owner password or rewriting it (T2 in re-review 4). A settings save that picks another non-vocabulary catalog provider from the projected list maps it back to that provider's real key (exactly one catalog match); an unmatched or ambiguous `provider_<sha8>` returns `400 INVALID_SETTINGS` without writing (S1 in re-review 3). Identifiers of four or more characters match as substrings in free text (see R2 above); a profile name still loses embedded bot IDs/names and department keys (the pre-round-9 behaviour), but not agent slugs or pool/group names.
- **N2 (in-repo guards):** `server-v2.test.ts` now covers the stored blocklist reason on state, remote backup and the Auto-pick preview (agent slug, raw pool id, group name, and joined `-`/`_`/letter-digit forms), a rename-only save plus a real clear of a hidden effort, the Auto-pick `pool_<sha8>` stop reason, the N3 duplicate, the N1 settings/profile round-trip with pool names `flash`/`pro` and a rule whose `model` is exactly `flash`, the R1 coordinator round-trip with `antigravity` as an agent id, the R4 reason round-trip and the R5 ambiguous duplicate.
- **N3 (duplicate with hidden effort):** when a profile is saved under a new id, `restoreRedactedChoiceEfforts` looks up the source row by an exact provider/agent/model match across the stored profiles; there is no positional fallback (N4), so an edited or reordered marker row is still rejected instead of receiving another row's effort. Because the create-new-id save does not carry a source id, the duplicate row is restored only when every stored row with that provider/agent/model agrees on the hidden effort; when two profiles disagree the marker stays and the selectable-set check returns `400` without writing (R5), instead of copying another profile's value.
- **N5 (one registration helper):** `registerAllOutboundIdentifiers` registers bots, options-catalog agents, stored-profile agents and quota pool/group ids and is used by every reason emitter, including `POST /api/auth/pc-policy`, `/api/settings`, `/api/warnings` and profile new/save, so a cold-start request cannot emit an unredacted reason.
- **R1/R2 (re-review 2):** `coordinatorProvider` is projected through the public provider vocabulary, not the text scrubber; `antigravity` (also a catalog agent id) round-trips byte-for-byte through `/api/state` and `POST /api/settings`. Free-text identifiers of four or more characters are redacted as substrings, so a stored reason that joins them to `-`, `_` or a letter/digit no longer reaches a remote `/api/state`.
- **R4 (reason round-trip):** the Legacy blocklist editor echoes the projected rules back. `POST /api/settings` and `POST /api/profiles` now keep the stored `reason` when the incoming value is exactly the projection of the stored rule with the same structured `id`, so an unchanged rule no longer overwrites the owner's wording with `pool_<sha8>` / `agent_<sha8>` text. A real edit does not equal the projection and still wins. A save under a brand-new id (duplicate profile) has no stored rule with that id, so its copied reasons are still the projected text; that only loses wording in the copy, never a value that existed on disk.

### Re-review 3 (S1–S5)

- **S1 (settings projection, fixed):** the settings panel offers catalog provider keys through the public projection, so a non-vocabulary catalog key arrives as `provider_<sha8>`. `POST /api/settings` now resolves such a value before any write: the projection of the currently stored value keeps the stored value byte-for-byte (R1) — including a vocabulary-normalised echo such as `claude` for a stored `Claude`, which is not a change and needs no owner proof (T2 in re-review 4) — and otherwise exactly one catalog provider key whose projection equals the value wins. An unmatched value (or an unreadable catalog) returns `400 INVALID_SETTINGS` with no write, so a display value is never persisted. The opaque shape check is case-insensitive and trims the value, so `provider_F548F812`, `model_<hex8>`, `agent_<hex8>` and `pool_<hex8>` do not resolve and are rejected like any other unmatched projection (T3). The same resolver is used by the Auto-pick preview. The other save routes were re-checked: `POST /api/profiles` / `/api/active` already reject `agent`, `provider_<sha8>` and `model_<sha8>` placeholders through `assertSelectableProfileChoices` before validation/write; `POST /api/departments/config` restores projected department keys/bot IDs; `POST /api/quota-policy` restores projected bot IDs and does not project `overrides` provider keys; `POST /api/backup/import` is disabled (`409 RESTORE_DISABLED`).
- **S2 (Auto-pick preview, fixed):** the preview resolves its optional `coordinatorProvider` through the same helper (stored echo or catalog key) before the reserve/coordinator gates, so a projected coordinator no longer runs the gates against an opaque id. The response never reveals the resolved key: `reserveProviders` is projected through the same public vocabulary as `/api/state`, so neither a projected body value nor a stored non-vocabulary coordinator leaks the raw catalog key (T1 in re-review 4). It is preview-only and never writes; an unmatched projection falls back to the stored value.
- **S3 (follow-up, cosmetic):** free-text identifiers of four or more characters match as substrings, so an ordinary word that contains a pool/group/agent id is redacted (`flashy` becomes `pool_<sha8>y`). The text stays readable and nothing leaks; structured fields are untouched. A later round may replace stored free-text reasons with a fixed/projected message. Related older Info: `handleProfileSave` learns raw identifiers from the client body, so an authenticated client can widen the redaction registry for the process lifetime (always more redaction, never less).
- **S4 (follow-up, UX):** a duplicate profile whose hidden stored effort is ambiguous across identical provider/agent/model rows still fails closed with the generic `400` selectable-set message. It does not reveal which profile matched or any effort. Carrying the source profile id on duplicate would remove the false `400`.
- **S5 (info):** the R1 coordinator restore and the R4 `globalBlocked` reason restore compare against the pre-lock settings read, so a concurrent owner write between that read and the locked commit can make one comparison stale (worst case: one reason keeps its projected text, or the coordinator is compared to the old value). It needs a concurrent owner write and is not blocking.

## P3 security fix round 10 (2be1dcc recheck: S1, S2, Thursday Low-1..Low-3)

- **S1 (public provider display names):** `optionsByProvider[].label` for a public provider key is a closed, server-owned display label (`PUBLIC_PROVIDER_LABELS`: `Antigravity`, `OpenAI Codex`, `OpenCode Go`, `Claude`, …). The external catalog `label` is never echoed, even for a public key, because it is free text that could carry a non-public provider key, an agent slug or arbitrary text to remote clients; a key outside the vocabulary still becomes `Provider (provider_<sha8>)`. The same map feeds quota override entries, so `antigravity` and `opencodeGo` keep their product names on the OABC snapshot as well as `/api/state` (see M-1 in the round-10 fix-1 review).
- **S2 (distinct unknown providers):** a non-public catalog provider key now renders as `Provider (provider_<sha8>)`, using the same `<sha8>` as its projected key. Two unknown providers are distinguishable and neither raw key nor its catalog label is echoed. This supersedes the F2 observation in `TEST-2be1dcc-REPORT.md` (the old generic `Provider` placeholder).
- **Low-1 (provider keys in reason text):** `registerProviderIdentifier` registers a provider key outside the public vocabulary with the `provider_<sha8>` reason projection. It learns the options catalog keys, `settings.coordinatorProvider` and the active profile `coordinatorProvider` through `registerAllOutboundIdentifiers`, so an owner-written blocklist reason no longer relays a raw `auditprov-…` catalog key or a non-standard stored coordinator in `/api/state`, remote `/api/backup/export` or the Auto-pick preview. Public provider keys stay readable prose.
- **Low-2 (public provider in Auto-pick reasons):** `registerAgentIdentifier` ignores a value that is also a public provider key, so `antigravity` (listed as a catalog agent id) is not rewritten to `agent_<sha8>` inside a stop/reserve reason; the reason shows the public provider name.
- **Low-3 (rename-only hidden effort):** `restoreRedactedChoiceEfforts` restores a hidden effort by row position in the same department list of the same stored profile when the list was not resized, instead of the first provider/agent/model match. Twin rows that differ only in a hidden effort keep their own values, and a public-effort row followed by a hidden row is no longer made into a duplicate (the false `400`). A resized/reordered list falls back to an unambiguous exact match; real ambiguity leaves the `__redacted__` marker and the selectable-set check still fails closed. The duplicate-to-new-id branch keeps the round-9 R5 cross-profile agreement rule.
- **Guards:** `P3-10 S1/S2`, `P3-10 M-1` (catalog label never relays a hidden key/slug/text on `/api/state`, remote backup export or the OABC snapshot), `P3-10 L-1` (every `PUBLIC_PROVIDER_LABELS` entry is required, incl. `antigravity`, plus an antigravity quota override on the snapshot), `P3-10 Low-1`, `P3-10 Low-2` and `P3-10 Low-3` in `server-v2.test.ts`; red-green record in `P3-SEC-FIX-10-RED-GREEN.md`. The round-9 known-issues S4 note now applies only to a duplicate under a new id (ambiguous across profiles), not to a rename-only save on an existing profile.

## P3 security fix round 10B (pilot P1/P2)

- **P1 (Sunday readings-only live refresh):** the OABC snapshot fingerprint now includes metadata for the three configured source files (`optionsPath`, `sundayThresholdsPath`, `sundayLatestReadingPath`) through `validateAllowedReadPath`, using the same `mtime+size` shape as DATA_DIR files. A bot/mobile writer that changes only Sunday's `readings/latest.json` therefore moves the snapshot revision and notifies SSE, exactly like a DATA_DIR write. Each `home.quota` row now carries the projected live usage (`fiveHourUsedPercent`, `weeklyUsedPercent`, `monthlyUsedPercent`, `usageStatus`, `progress`, `label`, `detail`) from the same sanitized quota adapter that powers `/api/quota`; raw pool ids and account groups stay opaque. Guard: `P1: a Sunday readings-only change...` in `oabc-live-read.test.ts`.
- **P2 (owner-visible bot/profile names):** `GET /api/oabc/snapshot` now returns the real bot display name and active-profile name only when the request is made directly on the PC (`loopbackDirect && !isRemote`), not for a remote/proxy request even with a valid paired-device token or loopback-bypass on the PC. Remote/proxy views and the service default keep the fixed `Bot (bot_<sha8>)` / `Profile (prof_<sha8>)` labels, and backup export is unchanged (it remains opaque because it is a portable file that may leave the PC). IDs stay deterministic opaque values on every route. A showable name must pass `safeOwnerDisplayNameCandidate` (rejects paths, e-mail/URLs, tokens, opaque ids, underscores and hyphenated digit slugs) and is then run through the shared free-text identifier projection with its own value excluded, so an embedded agent slug or pool/group id is still redacted. When the candidate exactly equals another registered identifier (another bot's raw id, a quota pool id, an account-group name or an agent slug, case-insensitively) it is not excluded and falls back to the opaque label; bot/profile display names are tracked apart from the structural identifier set so a name learned first cannot hide a later pool/agent kind.
- **Round 10B fix 1 guards:** `P3-10B M-1` (exact raw identifier as a bot or profile name), `P3-10B M-2` (a readings-only change emits a later SSE frame with no raw pool id), `P3-10B M-3(c)` (remote/proxied paired-device snapshot stays opaque) and `P3-10B M-3(e)` (profile name carrying a raw agent slug is scrubbed) in `server-v2.test.ts`; red-green record in `P3-SEC-FIX-10B-RED-GREEN.md`.
- **Still open after fix 1 (Low, non-blocking):** the revision still moves only on file metadata, so content that changes without a file write (a reading going stale, the CLI fallback cache refreshing) is not pushed until another event (L-2); each poll also reads `settings.json` and lstats three source files, and each owner snapshot performs two quota reads (L-3, bounded and cached, not a busy loop); substring free-text mode can turn an owner name that contains another bot's name of 4+ characters into odd text such as `Bot (bot_…)s` (L-4, fail-safe); a per-provider quota override row takes the first unit for that provider while the default row takes the worst unit (L-5).

## P3 security fix round 11 (P2 name gaps)

- **P2a (unbound bot name):** a bot that is not bound to a Sunday or custom department gets a discovered department key derived from its own name (`departmentKey(name)`). That key is a structural identifier, so the round-10 M-1 guard used to reject the same text as the bot display name and fall back to `Bot (bot_<sha8>)`. `ownerVisibleDisplayName` now receives the bot's own raw ID and derived key; it accepts the name only when the colliding structural key was registered as a discovered (bot-name-derived) key. A name that equals a pool id, account-group name, agent slug, custom/Sunday department key, the bot's own ID (which is not a leak) or ANOTHER bot's raw ID still falls back to the opaque label, and an unbound bot still exposes only `id`/`name`/`status` fields (no folder/path). The owner-only gate is unchanged: remote/proxy requests and backup export stay opaque.
- **P2b (Home active profile):** the OABC Home model now reads `home.activeProfile.name` and renders an "Active profile / โปรไฟล์ที่ใช้งาน" panel. It renders exactly what the server sent, so the PC owner sees the real profile name while a remote/proxy snapshot keeps the opaque `Profile (prof_<sha8>)` label.
- **P2c (Remote Settings provider label):** the read-only remote coordinator row no longer echoes the raw projected key. It uses the catalog row label (already a closed server projection) first, then the same closed public vocabulary as `PUBLIC_PROVIDER_LABELS` (`OpenAI Codex`, `OpenCode Go`, `Antigravity`, …). An unknown provider is rendered only in the opaque `Provider (provider_<sha8>)` form; anything else becomes `Provider`, so no raw ID is ever shown.
- **T-Low-1 (remote profile names):** remote `GET /api/state` (`profiles[].name` and `active.name`) and the remote `/api/backup/export` profile names now use the opaque `Profile (prof_<sha8>)` label. A direct owner-PC request keeps the real editable name. The owner-only gate is unchanged: no real name leaves the PC through a remote/proxy request or the portable export.
- **T-Low-2 (proxy markers):** `PROXY_HEADERS` now also covers `X-Real-IP`, `True-Client-IP`, `Via`, `X-Forwarded-Server`, `X-Original-Forwarded-For`, `Tailscale-User-Name`, `Tailscale-User-Profile-Pic` and `Tailscale-Headers-Info`. A loopback request carrying any proxy marker is no longer the PC owner; in the default mode it fails closed with `403 PROXY_FORBIDDEN`, so a reverse proxy that rewrites Host to `127.0.0.1` cannot inherit owner-only reads/writes.
- **Guards:** `P3-11 P2a`, `P3-11 P2b`, `P3-11 P2c`, `P3-11 T-Low-1` and `P3-11 T-Low-2`; the round-10B `P3-10B M-1` (name equal to another raw identifier) and `P3-10B M-3(c)` (remote/proxied snapshot stays opaque) still pass. Red-green record in `P3-SEC-FIX-11-RED-GREEN.md`.

## P3 security fix round 11 — fix 1 (review follow-up)

- **F1 (bound department key = bot name):** `ownerVisibleDisplayName` now also accepts a display name that equals the key of the department the bot is bound to — Sunday, owner-added custom, a discovered key derived from the name, or the same key stored in a profile department — so a bot `Monday` bound to key `monday` shows `Monday` to the PC owner after `GET /api/state`. `OabcLiveReadService` passes every key bound to the bot (departments sync plus profile/active-profile `botName`/`bot`) alongside its own raw ID, and the exemption stays closed when the text is also another kind of identifier.
- **F3 (kind-aware exemption):** structural identifiers now record every kind that registered them (`bot`, `dept`, `agent`, `pool`, `group`, `provider`). A same-text display name is exempted only when every registrant is the bot's own raw ID or its own department key. An unbound bot named like a quota pool id (`flash`) or an agent slug (`hermes`) therefore falls back again after `/api/state`, not only on a fresh server. `P3-10B M-1` gained `/api/state`-first assertions.
- **F2 (remote profile save data loss):** `restoreOpaqueProfileName` keeps the stored name when a save posts exactly the stored profile's opaque `Profile (prof_<sha8>)` label (what a paired remote device receives and the Legacy editor echoes back), so a remote edit no longer renames the profile, its file or the active profile. Guard `P3-11 F2` performs the remote `GET /api/state` → `POST /api/profiles` round trip.
- **F4 (proxy marker guard):** `PROXY_HEADERS` is exported and `P3-11 T-Low-2` iterates it while asserting the list equals a fixed expected set, so removing any entry (e.g. `cf-connecting-ip`) fails the guard instead of passing with a smaller list.
- **F5 (backup export writes opaque profile names):** backup export projects every profile name to `Profile (prof_<sha8>)` for every request, including the PC owner; the code now matches this handbook and `security.md` (round 12). Restore is currently OFF, so nothing breaks today; once restore is re-enabled, restoring an owner's own backup would recreate profiles under the opaque label. A future restore path must map `prof_<sha8>`/the label back to the real name from the exporting machine (or the owner must rename after import). Recorded here so it is not forgotten.
- **F6 (label drift):** `public/components/settings-panel.js` exposes its `publicProviderLabels` map, and `P3-11 F6` asserts it equals the server `PUBLIC_PROVIDER_LABELS`, so the read-only remote Settings vocabulary cannot drift.
- **Guards:** `P3-11 F1`, `P3-11 F1b`, `P3-11 F2`, `P3-11 F6`, the updated `P3-11 T-Low-2` and the `/api/state`-first half of `P3-10B M-1`; red-green record appended to `P3-SEC-FIX-11-RED-GREEN.md`.

## P3 security fix round 12 (f174b0f recheck: L-1..L-5)

- **L-1 (remote create/copy/rename wrote the opaque label):** `POST /api/profiles/new` now echoes the client-supplied name to a remote request instead of the `Profile (prof_<sha8>)` projection, so the Legacy "no profiles left" path and the copy prompt start from editable client text. `POST /api/profiles` refuses to persist any name that matches an opaque profile label — the profile's own, another profile's, or one with a ` (copy)` suffix. For an existing profile the stored real name wins (file and active name unchanged); a new/duplicate profile has no real name to keep, so a remote request returns the generic `400 PROFILE_SAVE_FAILED` (the PC owner keeps the specific label message) and writes nothing.
- **L-2 (duplicate name confirmed by error):** a non-direct-PC save with a conflicting name retries with fresh server-selected random suffixes (never the caller-supplied id) and returns the same `200 { profile }` shape as a fresh save. Every non-direct-PC profile-save failure after the request body is parsed — opaque label, duplicate exhaustion, validation, write or catalog failure — returns one identical `400 PROFILE_SAVE_FAILED` body, so status/code/body never depend on whether a private name exists. Malformed JSON (`400 INVALID_JSON`) and an oversized body (`413 PAYLOAD_TOO_LARGE`) are rejected before any profile lookup and also do not depend on a name. A direct PC request keeps the specific `มีชื่อโปรไฟล์นี้แล้ว` and validation messages.
- **L-3 (store overwrote another profile file):** `Store.saveProfile` and backup import serialize filename choice and write per real DATA_DIR (`serializeProfileMutation`). Inside that critical section it checks the short `slug-id[0:8].json` target; if it belongs to another id or is unreadable, it uses the full `slug-<uuid>.json` name, whose ownership is checked too. Two concurrent saves (or an import racing a save) that share a slug and an id prefix therefore keep distinct files on both PC and remote.
- **L-4 (profile names in owner reasons):** `registerAllOutboundIdentifiers` now registers every stored/active profile name as a display identifier whose projection is derived from the profile id, and the free-text scrubber matches case-insensitively (`saffron harbor`, `SAFFRON HARBOR`, `Saffron Harbor` all become `Profile (prof_<sha8>)`). Owner-typed blocklist reasons are redacted on remote `/api/state`, the Auto-pick preview and every backup export. The profile-name field itself is never pattern-rewritten.
- **L-5 (export docs vs code):** backup export now uses the opaque projection for every request, the PC owner included; `/api/state` still shows the owner the real editable names. `security.md`, `known-issues.md` F5 and `README.md` describe exactly this behaviour.
- **S-F1 (profile-stored bot binding dropped by save):** `migrateDepartmentProfile` now keeps the optional `bot`/`botName` fields (bounded and validated by `validateProfileInput`), and a rename-only save carries the stored binding back when the client does not send it. The OABC owner snapshot can therefore resolve a profile key such as `night owl` for bot `Night Owl` even though `departmentKey('Night Owl')` is `night-owl`. The fields stay write-only internal data: `sanitizeDepartmentProfile` and every response/export projector omit them, so no raw bot id or name reaches a remote view.
- **Guards:** `P3-12 L-1a`, `P3-12 L-1b`, `P3-12 L-2`, `P3-12 L-3`, `P3-12 L-4`, `P3-12 L-5` and `P3-12 S-F1` in `server-v2.test.ts`; red-green record in `P3-SEC-FIX-12-RED-GREEN.md`.

## P3 security fix round 13 (f85dbe2 recheck: M-1, M-2, L-A..L-C)

- **M-1 (Unicode names/department keys in owner reasons):** `buildIdentifierPattern` now folds every registered identifier with NFKC + Unicode case folding (combining marks stripped) and `scrubEmbeddedIdentifiers` matches over the folded text while splicing replacements back into the original code-point ranges, so surrogate pairs (emoji) and compatibility forms (full-width Latin) are handled together. Remote `/api/state` and every backup export redact Thai, accented Latin, Turkish dotted/dotless `i`, full-width Latin and emoji variants. Guard `P3-13 M-1`.
- **M-2 (save/activate race and partial write):** `Store.activateProfile` runs the read, catalog validation and active-snapshot write inside `serializeProfileMutation`, the same per-root queue as `saveProfile`; a backup import writes profiles *and* the active snapshot inside that queue too. If the active refresh throws after the profile file was written, `saveProfileCritical` restores the target file, any duplicate file it removed and the active file, then rethrows. Guards `P3-13 M-2` (race and injected I/O failure).
- **L-A (import provenance/duplicates):** `Store.importBackup` rejects a `Profile (prof_<sha8>)` name and duplicate profile ids in the payload, and removes any stale file that shares the id of a written profile, so one id keeps exactly one file. HTTP restore stays `409 RESTORE_DISABLED`. Guards `P3-13 L-A`.
- **L-B (paired binding write):** a non-direct-PC `POST /api/profiles` deletes any client-sent `bot`/`botName` before restoring the stored binding; the PC owner can still set it. Guard `P3-13 L-B`.
- **L-C (export docs vs code):** backup export projects saved and active profile UUIDs to `prof_<sha8>` on PC and remote, matching the handbook wording. A PC export still carries source paths. Guard `P3-13 L-C`.
- **Guards:** `P3-13 M-1`, `P3-13 M-2` (two), `P3-13 L-A` (three), `P3-13 L-B` and `P3-13 L-C` in `server-v2.test.ts`; red-green record in `P3-SEC-FIX-13-RED-GREEN.md` and the Tuesday negative-control runner `P3/tuesday/negative-controls-13/`.
- **Test-runner busy loop:** the two SSE tests in `server-v2.test.ts` used an unawaited `while (true)` pump per `readFrame` call; after the test timed out, the orphan pump kept reading a shared reader and could spin forever (one CPU core, no summary). Both pumps now carry an absolute deadline (`timeout + 5 s`) and a 100,000-read cap, so an exhausted/aborted stream always ends the pump. The negative-control runner also uses `--test-force-exit` and a hard per-step timeout as the outer backstop.
- **Fix 1 (review follow-up):** one per-code-point NFKC + full case fold (explicit final sigma `ς→σ`, sharp S `ß/ẞ→ss`) builds both registry keys and scanned text with source-offset mapping. Import resolves and refreshes the final active profile inside the profile queue after the writes. Save rollback attempts every restore step independently, snapshots through `readContainedFile` (a containment failure is not "missing"), and a partial rollback raises `ProfileRollbackError` → PC `PROFILE_ROLLBACK_FAILED`, paired generic 400 plus a server log. Import trims a projected name before the opaque check and reports a same-id cleanup unlink failure instead of counting the import clean. The control runner verifies tree kill, junction removal and scratch deletion, and records any cleanup failure as a run failure.
- **Fix 2 (re-review follow-up):** `src/unicode-case-fold.ts` vendors the Unicode full case-folding table (C+F, 297 code points whose fold differs from `toLowerCase`) and applies it BEFORE optional mark removal, keeping the source-offset map; this covers iota subscript (`ᾳ/ᾼ → αι`), final sigma, sharp S, `ŉ`, `ǰ` and non-BMP letters. Save decides the active refresh from the captured contained `active-profile.json` snapshot rather than a second read, and same-id rollback bytes also use `readContainedFile`. A rollback failure log is a fixed event with the opaque profile id and a bounded error code only (no error object, path or stack). The control runner now checks `taskkill` status plus all descendants and exits non-zero when any control or cleanup fails.
- **Fix 3 (re-review 3 follow-up):** profile save captures the target, every same-id sibling and the active file through the contained reader BEFORE the first write; a failed capture fails the save with bytes, inventory and active unchanged, and every post-write failure (including sibling unlink) goes through rollback. The control runner captures the recursive descendant ids before `taskkill`, verifies none survives (enumeration failure counts as unverified cleanup) and has a `-SelfTest` that proves a timed-out two-level process tree is gone.
- **Round 14 (recheck f29cd5d):** `Store.importBackup` now snapshots exact bytes of `settings.json`, `active-profile.json`, `departments-config.json` and every profile file, writes the whole payload inside one profile-queue + `settings.lock` transaction, and restores every file byte-for-byte on any failure (removing newly created files); a failed restore raises `ImportRollbackError` instead of reporting a clean failure. An active profile with the same id as a saved profile but a different revision (`savedAt`/`name`) is rejected before any write. `atomicWriteBytes` removes the staged temp file on every failure path including rename, and save rollback reuses the captured `Buffer` (`readContainedFileBuffer`) so legacy formatting and non-UTF-8 bytes are preserved. Import compares file identity (`realpath`) before deleting a same-id sibling, so a case-only rename on Windows/macOS does not delete the file it just wrote, and migration canonicalises profile UUIDs to lower case. Backup export registers each profile UUID as a case-insensitive free-text redaction identifier with the same `prof_<sha8>` projection. Guards `P3-14 M-2a` (two), `P3-14 M-2b` (two), `P3-14 L-Aa`, `P3-14 L-Ab` and `P3-14 L-C` in `server-v2.test.ts`; red-green record in `P3-SEC-FIX-14-RED-GREEN.md` and the Tuesday runner `P3/tuesday/negative-controls-14/`.
- **Round 14C (historical, superseded by G2):** the old ordered client profile queue, lineage, stash and pending-delete marks described in this round no longer exist; the shipped editor is the G2 reducer under **Item 283 G1 review follow-up** below. That reducer has no queue: an in-flight write or template answers BUSY, and a held comparison/Load latest answers CHECKING for Save, a clean Activate and Delete. The department-card quota guard still commits its input value synchronously before a re-render, and the Legacy backup import overwrite confirmation is EN/TH localized. Guards for the current editor are listed under Item 283 G1 review follow-up.
- **Round 14 A1 (review follow-up):** import compares canonical persisted profile content (excluding activation metadata/derived fields) and rejects two missing timestamps; import journals writes/deletions by exact path and reverses each independently, raising `ImportRollbackError` on any failed reversal or unreadable snapshot; save and import compare file identity before deleting a sibling so legacy upper-case-id and case-only aliases survive; legacy reads/list/lookup/refresh/delete use canonical lower-case ids; staged temp cleanup retries transient unlink errors and raises `TempFileCleanupError` when it still fails. Guards `P3-14 A1` in `server-v2.test.ts`; controls in `negative-controls-14/`.
- **Round 14 A2 (A1 re-review):** ordered import operation journal reversed in reverse order (fixes case-alias unlink), ENOENT-vs-I/O identity contract, strict import listing with best-effort ordinary readers, planned post-import active selection, canonical getProfile/HTTP save/delete lookups and one UUID validation contract. Guards `P3-14 A2`; controls in `negative-controls-14/`.
- **Round 14 A3 (A1 re-review 2):** strict target occupancy, contained ownership reads, vanished-snapshot fail-closed, original-spelling journal restore, one canonical profile-id rule at the persistence boundary (valid UUID other case canonicalized; other legacy ids rejected and file untouched). Guards `P3-14 A3`; controls in `negative-controls-14/`.
- **Round 14 A4 (A1 re-review 3):** startup legacy migration pre-validates candidates (malformed ids skipped, untouched, bounded log), malformed active read returns null, and import/save rollback restores the original directory-entry spelling for settings/active/departments/profile files. Guards `P3-14 A4`; controls split in `negative-controls-14/`.
- **Round 14 L1 (A4 follow-up, missing vs explicit id):** `migrateProfile` generates a UUID only when `id` is genuinely absent (`Object.hasOwn`). An explicitly present id that is a non-string, empty/whitespace, or non-canonical layout is rejected, so startup legacy migration skips that saved or active record, leaves its file byte-identical, creates no pre-v2 backup copy/replacement from it and writes no active snapshot, while emitting only the bounded `legacy_profile_migration_skipped`/`legacy_active_migration_skipped` event. `src/startup-active-guard.test.ts` holds independent saved-profile and active-profile cases for each explicitly invalid category plus the valid-neighbor migration and genuinely-absent-id proofs (guards `P3-14 R14-L1`); the full integration suite remains with the coordinator.
- **Round 14 startup containment (standalone pre-v2 backup, repaired R14):** there is no pathname-based production fallback for pre-v2 backups. A startup that needs a migration backup and has no native stager fails closed with the bounded `NATIVE_STAGER_UNAVAILABLE` error before creating any backup directory or changing live legacy records; an already-v2 startup with no migration backup requirement continues. `src/startup-active-guard.test.ts` guards the bounded refusal (exact live bytes, complete backup inventory and no outside write), configured native staging success and the stager-less already-v2 startup. The Tauri shell sets `ORCA_CONSOLE_NATIVE_STAGER` to its own executable; standalone `npm start` must set it to the same built executable before migrating legacy data. On Windows the stager creates, publishes and removes each file through handle-relative APIs and uses `FileIdInfo` exact identity. On Linux/Android it stages an unnamed `O_TMPFILE` inode and publishes the verified descriptor through `/proc/self/fd/<fd>` with `linkat`, so publication and cleanup cannot act on an entry later recreated at the old temp name; those targets require a filesystem with working `O_TMPFILE` and an accessible procfs. Readback retains the original staged handle, is `O_NONBLOCK`, rejects a non-regular destination such as a FIFO without waiting for a writer, and additionally checks exact bytes. Publication is no-replace: an existing completed copy keeps its bytes and the attempt fails closed rather than unlinking it first. Other POSIX targets fail closed with `STAGING_UNSUPPORTED_PLATFORM`; that refusal can happen after the `backups/` and dated-directory scaffolding is created, but no completed backup appears and no live legacy record changes. A Linux/Android filesystem without unnamed temp support fails closed with `STAGING_IO`: `openat(O_TMPFILE)` failures are wrapped as generic I/O errors rather than propagated as `Unsupported`, so they do not surface as `STAGING_UNSUPPORTED_PLATFORM`; that code is limited to `ErrorKind::Unsupported` (the other-POSIX stubs, or a Linux/Android std I/O failure such as `linkat` publication whose `EOPNOTSUPP`/`ENOTSUP` Rust maps to Unsupported). The native CLI's `STAGING_IO`/`STAGING_UNSUPPORTED_PLATFORM` codes are not separate Node startup errors: the wrapper reports `NATIVE_STAGING_FAILED` (or the bounded containment error) for all of them. Publication is per file, not a whole-batch transaction: a later-entry failure can leave an empty or partially populated dated directory, and a failed temp cleanup can leave `.tmp` residue; neither is ever used as a completed backup, live legacy files stay byte-identical and startup fails closed. A clean retry normally uses a new timestamp-named dated directory, but uniqueness is not guaranteed; a collision fails closed and preserves the older copy. Success-dependent Rust staging tests are gated to Windows/Linux/Android and other Unix targets assert the fail-closed path; the Linux/Android temp-name replacement and FIFO checks remain gated. POSIX runtime execution remains unverified on the Windows development host; the Linux/Android branch needs a Linux/Android runner.

## P3 item 283 chunk E: desktop shell supervises the native stager (fixed)

- **Fixed (item 283 chunk E; JOB-START follow-up):** the Tauri shell derives its startup budget from the Node stager deadline: `HEALTH_TIMEOUT` = 80 s = stager 60 s + kill wait 5 s + 15 s margin. Node is created with `CREATE_SUSPENDED | CREATE_NO_WINDOW`, assigned to the kill-on-close Windows Job Object, and only then is its initial thread resumed; resume also requires the previous suspend count to be exactly one. If assignment fails, the child is killed and reaped with a bounded wait; if resume fails, the job is terminated and the child is reaped with a bounded wait. A fast-child Rust test checks the marker stays absent during a deliberate pre-resume delay and after job assignment, then appears after resume; it also verifies the child is not attached to the parent's console. The H1 host uses the same suspended → assign → resume ordering for its app process. Job termination still waits (bounded 5 s) for the root child and job active-process count to reach zero. Backend stderr is redacted before persistence, capped, and appended by one writer through a validated regular-file handle; directory, symlink/reparse and multiply hard-linked log targets are refused, and the final partial line is written through the same pinned handle. The old and new redaction paths retain the covered secret lines; explicit regression checks assert path and long-number cleaning on unmarked lines and before markers, numeric-leading Crockford pairing codes, and bearer values before `reset-password` markers. Tray reset is gated by successful backend health, or by a pending retry after reset stopped the backend but restart failed; a second click while a reset is active is ignored. Focused Rust tests cover the readiness guard, bootstrap readiness update, failed-restart retry state, and fast child start. **Residual:** if opening the log fails at startup, the writer does not retry for that run; if the file is renamed or removed while running, later writes stay on the pinned inode; another process can still open the log concurrently; and a shell crash in the brief spawn-to-job-assignment interval can leave a suspended child.

## Chunk D (item 282): Windows filesystem evidence and manual recovery

ภาพหลักฐานนี้มาจาก `src/oabc-fs-evidence.test.ts` บน Windows ด้วยข้อมูลสังเคราะห์ใน temp dir เท่านั้น
ไม่ได้แตะข้อมูลจริงและไม่ได้เปลี่ยนสิทธิ์เครื่อง (ไม่เปิด Developer Mode, ไม่ยกสิทธิ์). ไฟล์นี้ถูกลงทะเบียน
ใน `test:all` ของ `package.json` แล้ว จึงรันเป็นส่วนหนึ่งของ `npm test`. ผลที่พิสูจน์แล้ว:

- **Case-sensitive directory:** `fsutil file setCaseSensitiveInfo` เปิดได้เฉพาะ temp dir ของเทสต์.
  เทสต์แยก setup ที่ถูกปฏิเสธ/ไม่รองรับออกจาก unexpected execution failure โดยไม่พึ่งข้อความ
  ภาษาอังกฤษของ `fsutil`; หลักฐานพฤติกรรมจริงคือการเขียน `CaseProbe.txt` แล้วอ่าน
  `caseprobe.txt` ต้องได้ `ENOENT`. จากนั้น `Store.init`/`saveProfile`/`listProfiles`
  ทำงานกับ directory นั้นได้. ถ้า setup ถูกปฏิเสธ/ไม่รองรับ เทสต์จะบันทึกผลและ skip แทนการเปลี่ยนสิทธิ์.
- **Crash ระหว่าง Save:** กระบวนการลูกถูก kill หลังเขียน temp และ publish sidecar
  `<profile>.rollback-recovery` แต่ก่อน rename target. ลูกถือ checkpoint ด้วย timer จริง (ไม่ใช่
  promise ที่ค้างเฉย ๆ), parent ยืนยันว่าลูกยังรันอยู่ก่อน kill, `kill()` คืน `true`, และยืนยัน
  exit เป็น `code=null`/`signal=SIGKILL`; ถ้าไม่ถึง checkpoint หรือไม่ exit ภายใน timeout
  เทสต์จะ fail. ไฟล์จริงยังเป็นไบต์เดิมเป๊ะ, sidecar เป็น before-image เป๊ะ, และ `.tmp` ที่ยังไม่
  publish ค้างอยู่. `Store.saveProfile` ครั้งถัดไปถูกปฏิเสธด้วย
  `PROFILE_ROLLBACK_RECOVERY_PENDING` จนกว่า operator จะตรวจและลบ sidecar ด้วยมือ; หลังลบ
  sidecar (และ `.tmp` ที่ค้าง) Save ใหม่สำเร็จ. นี่คือ manual-recovery state ที่เอกสาร
  `security.md` อธิบายไว้ (ไฟล์นี้ไม่แก้ `security.md`).
- **Crash ระหว่าง backup staging:** กระบวนการลูกถูก kill กลางการเขียน payload ใต้
  `.staging/<UTC>--<slug>--<id>.partial` โดยใช้ timer/การยืนยัน kill แบบเดียวกับ Save; ไม่มี
  snapshot ถูก publish. Retry ด้วย id เดิมถูกปฏิเสธ `staging-exists` (ไม่เขียนทับ/ไม่กู้
  `.partial` อัตโนมัติ); หลัง operator ตรวจและลบ `.partial` ด้วยมือ Retry จึง publish และ
  `verifySnapshotDirectory` ผ่าน. `.partial` ที่ค้างไม่ถูกนับเป็น backup ที่สมบูรณ์.
- **Concurrent external writer:** เทสต์มี handshake `READY` → สั่ง `write` หนึ่งครั้ง → รอ
  `WROTE <n>` → `stop` → `STOPPED <n>`. ระหว่างนั้น Store Save ถูกหยุดที่ publication rename
  ด้วย test-only gate เพื่อให้ external write เกิดขึ้นระหว่าง Save ที่ยัง in-flight จริง; เทสต์
  ยืนยันจำนวน external write > 0, ยืนยันว่า Save ยังไม่ settle ตอนรับ `WROTE`, แล้วจึงปล่อย
  Save และตรวจไฟล์ผลลัพธ์ทันที **ก่อน** Save ครั้งใหม่ใด ๆ. Negative control ใช้ writer ปลอมที่
  ตอบ `STOPPED 0` และยืนยันว่า evidence assertion ปฏิเสธ. หลักฐานนี้เป็นระดับ Windows
  filesystem/Node API เท่านั้น ไม่ได้พิสูจน์ atomicity ข้าม power loss หรือ native
  handle-relative rename.
- **Waiter ordering (fix round 3):** ทุก handshake ส่งคำสั่งผ่าน `sendLineAndAwait` ซึ่ง observe
  combined waiter **ก่อน** เขียน stdin, await write+waiters เป็น operation เดียว และดัก `error` บน
  stdin stream (EPIPE/`ERR_STREAM_*`) ไว้รายงานหลัง waiter settle แทนที่จะเป็น uncaught exception;
  exit waiter ยังถูก observe ตั้งแต่สร้าง (`watchExit`) และ kill path (`killAndConfirm`, teardown ของ
  `afterEach`) ใช้ waiter แบบเดียวกัน. Failure control เดิม (`6c failure control`, รันใน child process
  เพื่อไม่ให้ poison test runner) ยังพิสูจน์ว่ารูป sequential และ waiter ที่ถูกทิ้งหลัง assertion throw
  leak 1 ครั้ง (`EXIT_TIMEOUT` / `ABANDONED_EXIT_TIMEOUT`) ขณะที่รูปใหม่ 0 ครั้ง. เพิ่ม control ใน
  โปรเซส (`6c failure control: a throw from the stop write...`) ที่ให้ `stdin.write` ของคำสั่ง stop
  โยน synchronous ตามที่ review พบ แล้ว assert ว่าไม่มี `unhandledRejection` จาก waiter ทั้งคู่;
  ถอด `observed()` ของ combined waiter ออกเมื่อไร control นี้ fail ทันที.
- **Drain ก่อน fixture cleanup (fix round 3):** concurrency test ปล่อย publication gate ใน `finally`
  แล้ว drain Save ที่เริ่มไว้ผ่าน `drainStartedSave` **ก่อน** ที่ `afterEach` จะลบ fixture. `withTimeout`
  แค่หยุดรอ ไม่ได้ยกเลิก Save ดังนั้นถ้า Save ยังไม่ settle ถึง deadline helper จะ **retain** directory
  ไว้ (ไม่ลบ) และเทสต์รายงาน path ด้วย `t.diagnostic`; `cleanupFixtures` ซึ่งเป็นขั้นตอนเดียวกับที่
  `afterEach` ใช้ จะข้าม directory ที่ retain ไว้ จึงไม่มีทางลบ storage ใต้ write ที่ยังรันอยู่. Directory
  ที่ retain ยังถูก registry ของ `createSuiteTempDir` ติดตามและลบตอน process exit จึงไม่กลายเป็น suite
  temp leak. Control ที่ commit ไว้ (`6c failure control: a Save that misses the drain deadline...`)
  ปิด gate ค้างไว้ให้ drain หมดเวลาแบบ deterministic, เรียก `cleanupFixtures` จริง แล้ว assert ว่า
  directory ยังอยู่และ Save ที่ resume มาสำเร็จกับ fixture เดิม; control นี้ fail ถ้าถอด `retainFixture`
  หรือการข้าม retained directory ใน cleanup ออก. Control เดิม (publication-delayed Save) ยังคงแสดงว่า
  การลบ fixture ระหว่าง pause ทำให้ Save ที่ resume fail และการ drain ก่อนทำให้ resume กับ fixture ที่อยู่ครบ;
  การจำลองลำดับเดิม ("release โดยไม่ drain" แล้วให้ `afterEach` ลบ fixture) ไม่ deterministic บนเครื่องนี้
  เพราะ Save ที่ resume หลัง gate มักชนะ race กับการปิด child ใน teardown.
- **File symlink:** การสร้าง file symlink ถูกทดลองโดยไม่เปลี่ยนสิทธิ์; เครื่องนี้คืน `EPERM`
  (ไม่มี Developer Mode/elevation) จึงบันทึกผลและไม่ได้ทดสอบเส้นทาง symlink. เมื่อสิทธิ์อนุญาต
  เทสต์จะยืนยันว่า `Store.listProfiles` ข้าม link และไม่ตามไปอ่านไฟล์นอก DATA_DIR.

Residual risk: หลักฐานนี้ไม่ครอบคลุม power-loss/durability ของ directory entry, native
handle-relative rename, ACL/reparse ของ Windows จริง, case-sensitive directory ที่มีไฟล์ชื่อชนกัน
แบบ case-distinct ใน production, หรือ Linux/Android (ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้).

## Chunk F (item 283): Sunday readings and thresholds read cap

- **ขีดจำกัดขนาดไฟล์:** `src/adapters/quota.ts` กำหนดค่าคงที่เดียว `SUNDAY_FILE_MAX_BYTES` = 1 MiB
  และอ่านทั้ง `thresholds.json` และ `readings/latest.json` ผ่าน file handle แบบมีขอบเขต
  (สูงสุด cap + 1 ไบต์) ไม่ใช้ `fs.readFile`/`readFileSync` ทั้งไฟล์ จึงไม่ต้องพึ่ง `stat` ก่อนอ่าน:
  ไฟล์ที่โตขึ้นระหว่างทางยังถูกตัดที่ cap + 1 และไม่ถูกโหลดทั้งไฟล์. `thresholds.json` เกิน cap
  คืน `null` (เส้นทางเดิม: `source: 'unavailable'`, `thresholdsLoaded: false`,
  `errorCode: 'thresholds-unreadable'`); `readings/latest.json` เกิน cap คืน `null` แล้ว
  `getQuotaSnapshot` จะ fallback ไป `orca account list --json` ก่อน — `source: 'unavailable'`
  พร้อม `errorCode: 'reading-stale'` และไม่มีหน่วยโควตาเกิดขึ้นเฉพาะเมื่อ CLI fallback นั้นล้มเหลวด้วย.
  ไฟล์เกิน cap ไม่ถูก parse บางส่วนและไม่มีการฉายเปอร์เซ็นต์จากค่าที่ไม่ครบ.
- **ขนาดจริงของรูปไฟล์:** วัดไฟล์จริงของ Sunday บนเครื่องเจ้าของได้ `thresholds.json` = 2,687 ไบต์
  และ `readings/latest.json` = 26,325 ไบต์ ดังนั้น 1 MiB จึงเหลือ margin ประมาณ 390 เท่าและ 40 เท่า
  ตามลำดับ. รูปที่เทสต์ใช้ (`adapters.test.ts` และ watcher evidence) เป็นข้อมูลสังเคราะห์ขนาดเล็ก
  กว่าของจริง (ประมาณ 0.4 KiB และ 1.6 KiB) และถูกระบุว่าเป็น synthetic ในเทสต์. เทสต์ `src/quota-read-cap.test.ts`
  ครอบคลุมไฟล์ใกล้ cap/ที่ cap ใช้งานได้, เกิน cap แล้วอ่านไม่ได้ทั้งสองไฟล์, ไฟล์ที่โตระหว่างอ่าน,
  ไฟล์ที่โตระหว่าง path validation กับการอ่าน, การยืนยันว่า call site ไม่อ่านทั้งไฟล์ (แม้ `stat` จะโกหกขนาด),
  การปิด file handle, และการกลับมาใช้ได้เมื่อไฟล์เล็กที่ถูกต้องกลับมา;
  ลงทะเบียนใน `test:all` แล้ว. หลักฐาน watcher เดิมปรับข้อ 4 จาก "oversize valid ยังฉาย 42%"
  เป็น "oversize อ่านไม่ได้และไม่ฉายเปอร์เซ็นต์".

## Item 283 G1 review follow-up (stale-write protection)

- **G2 gap closed (shipped reducer):** the live Legacy/OABC editor uses `public/components/profile-editor-state.js` as its only state owner. The old profile queue, lineage, draft stash, editor sequence and mutable conflict object are deleted. Every write captures its proofs at press/confirm time from the displayed record and selection; a write or template request in flight makes another press answer BUSY with no queue, while a comparison or Load latest held on the record makes Save, a clean Activate, Delete, Discard, New and Duplicate answer CHECKING (on E the target check comes first for Save/Activate/Delete, so only New, Duplicate and Discard give CHECKING), and a hung write blocks profile writes until the page is reloaded (unsaved edits are then lost; no timeout is added). On `409 PROFILE_REVISION_CONFLICT` the owner keeps the draft, shows Q then R/K with the inspected snapshot (name, blocklist rules and reasons, department values, selection), and offers Load latest, Keep, Back and the reviewed action; a changed D/N read first shows a comparison and adopts only after a second matching read plus explicit discard confirmation. A successful Delete removes the confirmed target id from the picker whatever revision a newer list shows and invalidates the selection only when that target was the active or reviewed selection; a non-active ordinary Delete keeps the displayed selection, and no post-Delete GET is sent. Import and Settings save use the reducer reload rule, so ineligible views keep drafts/notices while eligible C/I and E views adopt fresh pairs. Missing proof fields are `400 EXPECTED_REVISION_REQUIRED` / `EXPECTED_ACTIVE_REVISION_REQUIRED`; stale or malformed proofs are 409/400 respectively.
- **G2 part 2 (reducer switch and paper states):** the reducer is loaded before `app.js` and is now the live controller; the adapter only renders its view, runs fetch/dialog/focus effects and routes events. Delete success removes the target id from the picker at any revision, Discard and staged Delete preserve a saved entry from a newer accepted list, and a picker entry with neither a saved proof nor a retained record is pruned. While a form-owned Rename or department-rule modal is open, every profile button and picker choice answers BUSY in the adapter before the target check and SAVE_FIRST, with no request, no new dialog and no reducer event; the form dialog keeps keyboard focus and the picker shows the open record again. A template reply that opens its staged record and an auth loss still cancel the form dialog first; if one is open when a DISCARD_LATEST effect arrives the adapter answers row 46 Cancel with that ticket instead of opening a second dialog, and focus effects are skipped while a modal is open. T13 compares the exact CloseDialog ticket, pending write/read/template request ids and write payloads, and every message owner key; the reviewer row-30 recreated-revision sequence and the dead-entry sequence are regression tests. The browser/UI suites cover the Chrome T1-T14 paths that have durable tests (one press one write, BUSY vs CHECKING, comparison/adoption, Unknown selection recovery, reviewed writes, EN/TH, keyboard, 640 CSS px, and the one OABC-to-Legacy entry with an owner and a paired session), including the three REREVIEW3 findings: displayed-proof Activate after a picker refresh, zero-request dirty Activate, and no claimed absence while a comparison is pending.
- **Delete has no committed selection token in its response:** G1 returns the committed `activeRevision` from Activate and the new profile `revision` from Save, but `DELETE /api/profiles/:id` answers only `{ok:true}`. G2 does not adopt a post-Delete read token: after a successful Delete of the active profile it invalidates the cached selection baseline, clears `activeRevision`, and requires a fresh state read before the next Activate/Delete (the notice says so). This prevents a pending Activate from committing with a token the user never saw at click time. Follow-up (not implemented; backend change): return the committed selection token from inside the Delete transaction.
- **Saving the active profile refreshes `active-profile.json` by design (normal behaviour, not a defect):** `Store.saveProfile` rewrites the active snapshot from the saved profile when `active-profile.json` names the same id, so the live configuration matches the new file version without an extra Activate. It does not change the active selection or its `activeRevision` token, and saving any other profile leaves `active-profile.json` alone.
- **Residual window when a Save races an activation in another window (round 3, documented):** this window captured the state before another window activated the profile being saved. The Save then succeeds against the current profile revision and the by-design active-snapshot refresh takes effect at once, so the change is live before the user presses Activate here. Nothing is overwritten: the selection is untouched, the next Activate still has to prove the selection version the user saw here (and gets `409` if a different selection won), and no other writer's profile content is replaced. The Save result text ("If this profile is the active one, the change is already in use.") states this outcome, and the Activate `409` text states that the selection was not changed by the Activate and that the saved profile is unaffected.
- **Optional after-P3 convenience (not a fix): a single atomic Save-and-activate route.** A `POST /api/profiles/save-and-activate` that commits the profile write and the selection change in one `serializeProfileMutation` transaction would let one click do both with one CAS check. It is deliberately not required: the round-3 editor keeps Save and Activate as two explicit steps, each with its own result, and the current contract cannot lose data or move the selection without an explicit Activate. Adding the route would need a `src/routes.ts`/`src/store.ts` change (outside this chunk) plus UI work.
- **G2 worktree state (corrected by H2):** G2 is merged into the base this chunk uses (`a1f08e6`, "Merge the G2 follow-up"), so the local H1/H2 test host runs the G2 editor and the old "foundation must not be used until G2 merges" line is out of date. That does not make the test host a pilot or release build: it uses a test-only Tauri overlay, is never installed, and does not cover the updater/autostart, remote/mobile clients, or a simultaneous owner-app run. Do not describe it as ready for a pilot or release.
- **Accepted limit after the G2 fix round 3 (Amendment 5):** the server keeps one shared session cookie per browser profile. A Revoke this device request confirmed after a newer sign-in does not sign out by itself, but its success clears that shared cookie, so the devices read that follows can get an ordinary current 401 and ask for another sign-in; drafts and retained records stay in page memory, and this is accepted rather than fixed in the server in this round.
- **G2 round 2/3 adapter verification:** `src/oabc-g2-adapter-browser.test.ts` passes real headless-Chrome cases for old/current 401s around a held resume (old after sign-in and during the resume, current plus a second direct loss that cancel it), a resume read that fails after a successful password or pairing sign-in (SIGN_IN, never a wrong-password or wrong-code form error), the guard 11.6 page phases (a current OABC 401 while the first read is held shows the sign-in form, and a signal after the first read already failed still shows it), old-session Save/Activate/Delete 401 rejection and the signed-out write 401 (REJECTED, draft/proofs/notice kept, the form's tab, focus, typed code, error and lockout unchanged), Revoke this device using the session number captured at the press, a held Enter and an injected Space repeat (the redrawn button is refocused and a repeated `keydown` with `autoRepeat` is ignored; for Space the first press is released to send Save and a separate repeat and release follow after it settles, so one continuous Space hold is not covered), the empty-editor picker chosen by real keyboard after New is canceled and after an auth resume that stays E, a late Settings reply that cannot republish an older picker revision, a resume whose saved target was deleted (no Gone; draft and selection kept), setup and pairing entry advancing the page session number before the resume read, OABC snapshot refresh 401/403 for old and current sessions (while signed in; old replies leave live data, the shell and the refresh intact; during a held resume the older case is a real snapshot 401 only), a template 401 from an older session giving only STAGE_FAILED, footer Cancel including the Load latest confirmation, the eleven department controls keeping focus across a language redraw, the department-rule BUSY gate for Save only (script-clicked; the other profile buttons, the picker and row 46 under that dialog are not covered in Chrome), a deferred stale focus effect that cannot steal focus from a newer edit, and the conflict notice's independent profile and selection sentences in EN/TH (including a dirty draft and an Unknown selection). `src/oabc-browser-evidence.test.ts` adds the T11 first Activate after a restart with Keep/reviewed recovery in two editors and an identical-visible-data comparison, the T12 edited Gone draft duplicated and saved as create, T4 discard sending no DELETE, and the T8 rejection text, attempted pairs and Gone text. Limits: the suites run headless Chrome, not the WebView2/Tauri host; auth replies are synthetic HTTP responses fulfilled through CDP (same status/content-type contract, no live revoked server session); the deferred-focus timing and the second sign-out check use a shipped handler call/DOM interleave rather than a second natural request; the hung-write rule still requires a page reload (no client timeout); and the red mutation proofs were run on a scratch copy, not in the committed suites.
- **G2 fix round 4 (sign-out while a resume is held):** fixed. While a resume is held the old sign-in form is still visible but the page is not signed out: a current sign-out signal sets up the form again in normal sign-in mode (never first-password mode) with a fresh sign-out notice in the console language. The OABC and Revoke notices now follow the console language, and a resume read that fails without a sign-out shows SIGN_IN with the localized error. The held-resume cases run in real Chrome: a 401 on the resume read after first-password, password and pairing sign-in, and during a password resume another `App.api` 401, a real OABC snapshot 401 and 403, and a direct signal.
- **G2 follow-up chunk A (guards 11.6/11.7):** fixed locally. After first-password setup, resume status 403 or 500 now returns the form to normal sign-in mode, keeps the resume error text, leaves the session number unchanged and triggers no sign-out effects; the following submit uses `/api/login`. When same-page sign-in follows a sign-out or canceled page leave, OABC live refresh restarts once with one snapshot read, event stream and poll timer; old replies/streams are inert, reconnect backoff resets, and refresh stays stopped while signed out. Real headless Chrome verifies both resume statuses and both restart paths; synthetic replies are fulfilled through CDP, not a live revoked server session. Foundation revision `e081a0d` was used for red checks: all three FU-A cases failed there (the setup cases retained first-password mode; the refresh case did not restart). The full suite and residuals are recorded in `ITEM283-FU-REPORT-A.md`.
- **L2 pre-existing (not fixed here):** `syncActiveProfileBestEffort` (settings writes) reads and rewrites `active-profile.json` without the per-root profile queue. A settings save that finishes after an Activate or Delete can therefore restore the older active snapshot (or resurrect a deleted profile as active). This predates G1 and is a silent overwrite outside the profile CAS; Friday owns the decision.
- **L5 pre-existing:** two files with the same profile id (legacy/hand-copied data) are listed with different revisions; only the first listed copy can be saved, the other returns `409` until the duplicate is resolved, and saving/deleting the first removes the other without checking its revision. Existing cleanup debt; one permanently stale row is possible.
- **Unreadable `active-profile.json` can leave an orphan selection (fixed in chunk 2 fix round 1):** `readActiveRaw`/`activeProfile` still treat every read error as "nothing active" for *reads*, but `deleteProfile` now reads the file strictly: only `ENOENT` (or content that is not JSON, which the rest of the store already reads as "no active id") is absent, and any other read error (share lock, permission) refuses the Delete with `500 PROFILE_DELETE_REFUSED` before a single removal, so the old orphan-selection result cannot be produced. The original P3 observation and its follow-up are closed; no code change was made to the best-effort readers.
- **A profile file that cannot be read during the removal loop is skipped and Delete returns `200` (fixed in chunk 2 fix round 1):** Delete now lists and reads every candidate strictly before its first removal; only `ENOENT` means absent and a real read error refuses with `500 PROFILE_DELETE_REFUSED` with everything intact. The Delete preflight test covers a malformed neighbor, an invalid legacy id and a directory named `*.json`; it does not test the cut-off or BOM-prefixed same-id cases described below.
- **Revision key (round 3):** the HMAC key is `randomBytes(32)` generated in memory when the `Store` starts; there is no persisted key file, no DACL/permission code and no key-permission error code. It is never written, logged or returned, and is not derived from the owner password or session secret. **Accepted consequence:** a server restart invalidates every captured revision and selection token once, so each open editor gets one `409 PROFILE_REVISION_CONFLICT`; the G2 editor keeps the draft, explains the change and lets the user load the latest values before saving again. Two files with the same id and different revisions (L5) remain outside the revision CAS.
- **Startup migration before the single-writer lock (fixed for the Windows CLI entry):** `src/server.ts` used to construct the `Store` and await `store.init()` (including the legacy v1 migration) before `startServerV2` took `server.lock` (`src/server-v2.ts`), so a second server on the same data dir could run the v1 migration and write profile files or `active-profile.json` before `acquireServerOwnership` refused it. The CLI entry now acquires server ownership before `store.init()` and releases it only if startup fails, so that window is closed there. Other embedders that call `startServerV2` directly still take the lock after their own `init`; that order is unchanged.
- **M2 selection CAS:** `activeRevision` protects the active *selection*, not profile content; a concurrent Save of the active profile does not move it. The token is an HMAC over the active id plus an **in-memory generation counter** (no persisted selection file); every successful Activate (including re-selecting the same id), every Delete that clears the selection and every `importBackup` advances the generation, while content refreshes preserve it, so A → B → A makes the first A token stale. The counter advances inside the profile queue *before* the `active-profile.json` write/removal: a failed write that is not proven to leave the old state intact leaves the older token stale (an extra 409) rather than silently valid. A missing/corrupt `active-profile.json` reads as "no active id" and never reproduces an older token after a later Activate. Activate/Delete require both revisions. An Activate of a non-existent id is `404 PROFILE_NOT_FOUND`; an existing profile with a stale profile or selection revision is `409`. `active-profile.json` keeps its exact format.
- **Partial Delete when the profile removal fails (round 4 fix, codes in chunk 2 fix round 1):** `deleteProfile` first reads the active selection, strictly enumerates profiles, and reads every candidate before its first removal; only `ENOENT` means absent. A real read/list failure answers `500 PROFILE_DELETE_REFUSED` and leaves the active selection and matching profiles untouched; a `"create"` Delete whose preflight found a file for that id also refuses rather than reporting success. After preflight, it clears the active selection under the profile queue and removes matching profile files. If active removal fails, the profile file and `active-profile.json` are both left byte-identical, the old tokens are stale (409), and the response is `500 PROFILE_DELETE_REFUSED` ("nothing was removed"); a Delete retried with reloaded tokens returns 200 and removes both. If active removal succeeds but a profile removal fails, Delete answers `500 PROFILE_DELETE_PARTIAL`, the profile file stays, nothing is active, and a reloaded Delete returns 200. The remaining visibility is the moment between those two removals: bots can observe no active selection while a stale profile file is still present.
- **Delete preflight wording and revision/file mismatch (chunk 2 fix round 2):** an entry that was read but is not a loadable profile — broken JSON, an invalid legacy id, or a directory named `*.json` — is skipped and never removed; it is described as "not a loadable profile", not "cannot be the target". A cut-off or BOM-prefixed same-id copy is also skipped and stays on disk because the store cannot load it, and Save behaves the same; no neighboring-file test is cited as proof of those cases. A Delete whose revision read still resolves the target id after the preflight found no matching file now refuses (`PROFILE_DELETE_READ_FAILED: พบ revision ของโปรไฟล์แต่ไม่พบไฟล์ที่ตรงกัน`) with nothing removed and the selection untouched, instead of clearing the selection and reporting success while the file stays.
- **Partial Delete selection evidence (Item 295 chunk B Low):** the page reports only whether the fresh state read lists the profile. Missing or invalid selection evidence remains unchecked, and a later snapshot is not attributed to the Delete. The state route currently turns an `active-profile.json` read failure into `active: null` with a valid proof, so the page cannot distinguish a genuinely empty selection from that read failure; partial-Delete copy makes no selection claim.
- **Round 2 (review 1 fixes):** Activate returns the `activeRevision` committed inside its queued operation (no post-queue reread that can report another writer's selection). A Save whose early check sees a mismatch re-confirms against the queued store before answering `409`, so an in-flight Save that later rolls back neither exposes its intermediate token nor spuriously rejects the valid base. Delete with the explicit `"create"` marker on an absent profile is a true no-op and never clears an orphan active snapshot. G2 removed the temporary editor bridge and the five EN/TH revision-code allowlist entries from `oabc-ui.test.ts`; the shipped editor now sends the fields itself.
- **Test-runner stall (pre-existing, not a store failure):** a default process-isolation `node --test` run of `server-v2.test.js` or the full suite can spin after the last test (`server-v2.test.js` reached its last `P3-10B M-2` test with no summary). It reproduces on base `448d819` and correlates with a test-process teardown/SSE-reader race plus concurrent suite processes on the same machine, not with an `item283-g1` change; a killed run leaves the native-stager temp directory behind. Runs used for this chunk therefore used `--test-isolation=none --test-concurrency=1 --test-force-exit` (full suite: 1,046 tests, 1,045 pass, 1 skipped, 0 fail). Round 3 re-ran the build, the focused G1 tests and the full suite with defaults (no isolation/concurrency/force-exit overrides): the suite completed in ~46 s with 1,049 tests, 1,048 pass, 1 skipped, 0 fail, so the stall did not reproduce here; chunk S still owns it.

## Chunk S (item 283): full-suite stall — a leaked child holds the test file open

> Historical note (item 363 chunk T2): the teardown helper names below (`stopTestChildTree`, `releaseTestChild`, `killProcessesByMarkerSync`, marker sweeps and tree kills) were removed and replaced by the handle-only `trackTestChild`/`stopTestChild` design recorded under "Item 363 chunk T test fixes and chunk T2 Chrome teardown". The stall explanation and historical measurements are kept for context; do not rely on the removed helper contract.

- **อาการที่เกิดซ้ำได้:** `npm test` พิมพ์เทสต์สุดท้ายแล้ว `node --test` ไม่จบจนชน timeout ของ wrapper
  (G1 maker run 2 และ G1 re-review). วัดซ้ำบนเครื่องนี้: tip `4781961` 20 รอบ, base `448d819` 10 รอบ
  ไม่เกิด stall เลย (47–51 วินาที/รอบ, 1040/1027 เทสต์); tip มี 1 รอบที่ process ถูกฆ่าเงียบ ๆ ที่
  46.8 วินาที ซึ่งเป็นอีกอาการหนึ่งและยังอธิบายไม่ได้.
- **กลไกที่พิสูจน์แล้ว (ไม่ใช่คำอธิบายของ stall เดิม):** `node --test` รอให้ process ของไฟล์เทสต์จบ.
  ไฟล์ที่ยังถือ child ที่ยังรันอยู่ (handle + pipe ของ stdout/stderr) หรือ HTTP server ที่ยัง listen อยู่
  ตอนเทสต์จบจะไม่จบเอง → runner ไม่พิมพ์สรุปและไม่รายงาน failure. พิสูจน์ด้วย fixture จริงใน
  `src/test-child-processes.test.ts` (ปล่อย child ไว้ = runner ค้าง; destroy pipe + `unref` = จบ).
  child ที่ไม่ detached จะถูก OS ปิดตาม job object เมื่อ process ของไฟล์จบ ดังนั้นสิ่งที่ทำให้ไฟล์จบคือ
  การ release handle ไม่ใช่การรอให้ child ตาย.
- **ข้อจำกัดสำคัญ:** กลไกนี้ **ไม่ใช่** คำอธิบายของ stall ของ `server-v2.test.js` ที่ reviewer เห็น
  (ไฟล์นั้นไม่เคยพิสูจน์ว่าเป็นตัวที่ค้าง); การสอบสวน stall นั้นยังเปิดอยู่. ไฟล์ `server-v2.test.ts`
  ได้รับการป้องกันแบบ bounded เท่านั้น: `execFile` ของ offline reset CLI มี `timeout` ชัดเจน และ
  SSE reader ทั้งสามจุด cancel/abort ใน `finally` เพื่อไม่ให้ assertion ที่ล้มเหลวทิ้ง stream ค้าง.
- **fix ฝั่ง test/tool:** `src/test-child-processes-test-support.ts`
  (`trackTestChild`, `releaseTestChild`, `stopTestChildTree`, `closeFixtureServer`,
  `closeFixtureResources`, `killProcessesByMarkerSync`): `stopTestChildTree` ทำตามสัญญาเดียวกับ
  `stopChild` ใน `tools/oabc-visual-cleanup.mjs` (ถ้า child ยังอยู่หลัง kill สองครั้ง ให้ destroy pipe +
  `unref` + คืน error) และ sweep marker แม้ launcher จะจบไปแล้ว. `closeFixtureResources` ปิด
  browser/CDP ก่อน แต่ปิด HTTP server (แบบ bounded + `closeAllConnections`) ทุกกรณี แม้ Chrome
  ปิดไม่ได้ แล้วคืน `{ failures, chromeStopped }` ให้ผู้เรียกจัดการ. ใช้ใน `src/oabc-ui.test.ts`
  (ทั้ง after hook และ finally ของ flow test) และ `src/oabc-browser-evidence.test.ts`.
- **review รอบ 2 (bounded cleanup รอบสุดท้าย):** (1) `server-v2.test.ts` ลงทะเบียน server ตัวแรกกับ
  `afterEach` ทันทีหลัง `startServerV2` และ catch ของ offline reset CLI แยก timeout/signal จาก exit code:
  CLI ที่ไม่จบภายใน 60 วินาทีทำให้เทสต์ล้มด้วย fixed text ว่า timeout แทนการยุบเป็น code 1;
  (2) `closeFixtureResources` คืน `chromeStopped` และ `src/oabc-ui.test.ts` จะไม่เริ่ม asynchronous
  recursive removal ของ Chrome profile เมื่อยืนยันการหยุด Chrome ไม่ได้ — เก็บ directory ไว้ รายงาน
  fixed text ว่าเก็บ profile ไว้ (ไม่มีชื่อหรือ path) ใน aggregated failure และข้าม
  `cleanupSuiteTempDirs` (exit hook แบบ synchronous ยังพยายามครั้งเดียว)
  เพื่อให้ file process จบและ runner พิมพ์สรุป; error ของ `rm` ไม่แทนที่ aggregated report;
  (3) SSE frame แรกของ `/api/oabc/events` มี deadline 5 วินาทีที่ abort request;
  (4) `src/test-child-processes.test.ts` ย้ายการฆ่า fixture ตาม PID ไป `finally` และ publish PID ของ
  detached child ทันทีหลัง spawn (ไฟล์ `detached.pid` แยกจาก ready signal) เพื่อไม่ให้ assertion
  แดงหรือ setup failure ก่อน ready ทิ้ง detached fixture ไว้.
- **review รอบ 5 (fixed text + bounded code, ไม่มีชื่อหรือ path):** ข้อความ failure ที่ chunk นี้เพิ่ม
  หรือแก้เขียน fixed text ของแต่ละจุดไว้ใน source เอง (เช่น `offline reset CLI timed out before its
  60000 ms deadline`, `headless Chrome profile directory kept after failed cleanup`,
  `suite temporary directory removal failed`, `child still running after the shutdown deadline`)
  และต่อท้ายได้เฉพาะ error code จาก allowlist สั้น ๆ (`ENOENT`, `EPERM`, `EBUSY`, `ETIMEDOUT`,
  `EACCES`, `EEXIST`, `ENOTEMPTY`, `EIO`; นอกนั้นเป็น `UNKNOWN`) เท่านั้น. ไม่มีชื่อ, path, signal,
  killed flag, `error.message`, stack หรือ string จากผู้เรียกถูกพิมพ์: ลบ name registry
  (`registerDiagnosticName`), `diagnosticPath` และ `formatDiagnostic` ออกทั้งหมด, และ
  `diagnosticErrorCode` เป็น helper เดียวที่เหลือ (คืน code หรือ `UNKNOWN` ไม่พิมพ์อะไรเอง).
  Directory ที่ค้างต้องไปดูเองใน suite temp folder ของ run (`%TEMP%\orca-suite-<runId>/`) เพราะ
  ข้อความไม่บอกชื่อ directory อีกต่อไป. Regression `src/test-child-processes.test.js` เหลือ test เดียว
  ที่ยืนยันว่า code นอก allowlist, code ที่ไม่ใช่ string และ code ที่มี path กลายเป็น `UNKNOWN`
  ส่วน code ที่อยู่ใน allowlist ยังอยู่; test cleanup/PID เดิมยังอยู่.
- **ขอบเขตของ claim:** ครอบคลุมเฉพาะข้อความที่ helper ของเราเขียนและจุดที่แก้ใน chunk นี้เท่านั้น;
  stack trace และ output ของ `node --test` เอง (รวม path ที่ Node พิมพ์) ยังอยู่นอก scope — จึงไม่มี
  คำรับประกันว่า "ไม่มี absolute path ที่ไหนเลย" ใน log; ก่อนนำ log จริงไปแชร์หรือเผยแพร่ยังต้องตรวจ
  path ของ log นั้นเอง (งานวันพฤหัสบดี).
- **regression (`src/test-child-processes.test.ts`, ลงทะเบียนใน `test:all`):** (1) fixture จริงที่มี
  server + child + injected kill failure + assertion failure ต้องจบพร้อมสรุปและรายงาน cleanup error
  (เขียว; ถ้าเอาลำดับปิด server แบบเก่ากลับมา ไฟล์จะไม่จบ = แดง); (2) marker sweep เมื่อ launcher
  จบไปแล้วต้องฆ่า descendant ที่รอดชีวิต (แดงถ้าเอา sweep ออก); (3) child ที่ปล่อยไว้ทำให้ runner ค้าง
  (negative control); (4) exit hook ต้องฆ่า child ที่ detached (แดงถ้าเอา tree kill ออก);
  (5) code ที่ไม่อยู่ใน allowlist, ไม่ใช่ string หรือมี path ต้องกลายเป็น `UNKNOWN` และ code ที่อยู่
  ใน allowlist ต้องรอด.
- **ยังเหลือ:** ไม่ได้ใช้ `--test-force-exit` หรือเพิ่ม timeout ของ suite; directory
  `%TEMP%\orca-suite-*` ที่ค้างอยู่บอกเพียงว่า cleanup ไม่ครบ (ไม่ระบุ handle) และการถูกบังคับปิด
  process ก็ไม่ใช่อาการเดียวกันกับ `--test-force-exit`; `src/store.ts` (native stager) ยังใช้ bounded
  kill ของตัวเองและอยู่นอก scope ของ chunk นี้ (G1 เป็นเจ้าของ).

## Item 283 H1 (read-only WebView2 evidence)

- The local test host (`tools/h1-test-host.ps1`, `tools/h1-webview-evidence.mjs`, `src-tauri/tauri.h1test.conf.json`) ran on foundation `8d90ac7` with a separate product name/identifier, synthetic DATA_DIR, synthetic user profile/LocalAppData, port 4317 and loopback CDP 9225. Its synthetic JSON fixtures sit inside DATA_DIR so the server may read them, and the run asserts that `/api/state` loaded the options and the quota thresholds. Cargo is created suspended and assigned to a kill-on-close job before it runs; cleanup runs in a `finally` block and stops only job members: `WM_QUIT` goes only to a window thread whose process is confirmed with `IsProcessInJob` and whose thread is confirmed with `GetProcessIdOfThread`, with both handles held across the post (otherwise the post is skipped and `TerminateJobObject` ends the job), and the summary, log and snapshots are written even on failure (`-FailAfterStart` proves it).
- **Known limitation surfaced by H1:** the shipped shell uses wry's default `zoom_hotkeys_enabled = false`, so Ctrl+Plus does not zoom the WebView2 window and there is no in-app zoom control. The H1 150%/200% screenshots are an emulated viewport reflow (CSS viewport halved with device scale factor 2), not a real browser zoom and not page-scale magnification. They show layout reflow, but browser-zoom behaviour itself was not measured.
- **H1 keyboard evidence is CDP input, not OS input:** only `Tab` and `Shift+Tab` were injected (`Input.dispatchKeyEvent`); Enter, Space and Escape were not exercised.
- **Not covered by H1:** the H1 host did not exercise profile Save/Activate/Delete (H2 does that in WebView2; see the H2 entry below, and the G2 reducer's Chrome evidence covers the related recovery separately), the tray-Quit click (shutdown used WM_QUIT to exercise RunEvent::Exit), a simultaneous run of the owner's real app, updater/autostart toggles, and remote/mobile clients.
- **Accepted test-host residuals:** (1) a runtime folder swapped to the same path during a run is deleted by cleanup; (2) a zero process/thread ID is not explicitly rejected; (3) closed by H2: the app/backend PATH no longer exposes the real `orca` CLI and a probe fails the run if it does; (4) the probe's stdout parser skips non-object and unparsable lines, so extra text beside the one nonce-proven result is ignored (looser than "exactly one object"); (5) required report check names are matched without case sensitivity (`ONE` satisfies `one`); (6) the Save HTTP assertion correlates GET/POST by URL/method independently (the on-disk assertion is separate); (7) the before/after folder snapshot compares names/sizes/mtimes only, so it cannot attribute a WebView2 change to a process — the owner-folder tolerance therefore also requires the separate proof that every test WebView2 process used the h1test folder, and deliberately forged reports/programs are outside the host's scope.

## Item 283 H2 (WebView2 write evidence)

- **Isolation before any write:** `tools/h1-test-host.ps1` drops every PATH entry that contains `orca.exe`/`orca.cmd`/`orca.bat`/`orca.com`/`orca.ps1`, and drops empty, relative and drive-relative entries too. It also removes `NODE_OPTIONS`, `NODE_PATH` and `NODE_REPL_EXTERNAL_MODULE` from the host environment and from the probe's own child environment, and fails the run if any is still set, so a caller's Node preload/loader cannot run before the probe, the drivers, the app or the backend. The gate runs `tools/h1-orca-cli-probe.mjs` with that PATH from both the caller's and the backend's working directory and fails the run unless every probe exits `0` and its stdout carries exactly one JSON object with a well-formed explicit `ENOENT`, the probe marker and the fresh random nonce the host wrote to its stdin (once only); non-object lines are skipped (accepted residual) and a result line with a duplicate member name is not accepted. A reachable CLI, a null/malformed result, a preload's canned result, a probe that did not run or any other error code fails it. `-SelfTestGuards` proves those controls, including the missing-preload case, a preload that prints a well-formed `ENOENT` and exits before the probe entry point (rejected without its nonce), a benign preload that reaches the probe (rejected because it reports `NODE_OPTIONS` present), the reviewer's two-directory relative-PATH case, a refused foreign CDP listener, the delete-path evidence and the report-completeness controls. `-SelfTestOrcaCliProbe` remains the older reachable-CLI proof. In the isolated run the quota fallback's `orca account list` warning comes from the deterministic fake runner throwing `ENOENT` without spawning; it is not evidence of a real lookup, and the independent probe is.
- **What H2 exercised in real WebView2 (synthetic DATA_DIR, fix1 run):** Save (the stored profile name changed; the evidence checks the stored name and unique id, not a file rename or a particular filename), Activate (`active-profile.json` written), New+Save (second profile file), Delete (the captured created pathname is observed absent; an invalid or unreadable file there would still count as present; the profile directory and active file were present before, and the original profile remained), and a stale write: a separate Node HTTP client (not another window) saved `H2 External Write`, the editor's Save answered `409`, the notice showed both names, Keep retained the draft, the reviewed write succeeded and the selection stayed the same. 17 write checks, 0 failed. The report checks profile contents and a unique id, not a particular filename. The OABC settings page exposes no profile write controls (preview, Save disabled), so the action does not exist there; Legacy owns Save/Activate/Delete.
- **Restart and exit:** after the write evidence the host stopped the first cycle with `WM_QUIT` (shell `RunEvent::Exit`), proved both ports free and no test WebView2 process, then launched the built `orca-console.exe` against the same synthetic DATA_DIR. Before attaching, it re-ran the cycle-one CDP ownership check (listener PID must be a test-profile `msedgewebview2.exe` on loopback), so a foreign listener is refused. The restarted WebView2 showed `H2 Conflict Reviewed` as the active profile and `active-profile.json` still named it (5/5). The host also requires each driver report to be a fresh JSON object for the expected phase, with every required named check present exactly once and `ok` the boolean `true`; after step 2 the root must be one object (a singleton top-level array is rejected before enumeration, never unwrapped), `checks` must be an array, and no object may repeat a member name (`"ok":false,"ok":true` fails). `null`, a number, an empty object, a missing phase, a string or numeric `ok`, a duplicate or removed check and a stale file all fail. Both cycles ended with the job empty and the runtime folder removed. The tray-Quit click is still not covered.
- **Real app isolation in H2:** before/after the real console folders (440 entries), the HKCU Run key (10 entries) and the one pre-existing `orca-console.exe` process were unchanged; no test profile folder leaked into the real Local/Roaming folders. Only job members were ever signalled. Since step 2 the rule is explicit: any change in `.orca\console-data` or `%APPDATA%\com.orca.oabc` fails the run and is never excused (if the owner was using the app, the run records it and repeats); only `%LOCALAPPDATA%\com.orca.oabc\EBWebView` may be tolerated, and only while the owner app is running and `test-webview2-processes-use-h1test-profile` / `restart-test-webview2-processes-use-h1test-profile` proved every WebView2 process the run started used the separate h1test profile. If the owner app is not running, or the proof is missing, a change there fails too. The metadata snapshot cannot tell which process wrote a file, and the owner is not asked to close the app. This catches our own mistakes and broken runs; deliberately forged reports or programs are out of scope.
- **H2 limits:** no installer, updater/autostart toggles, remote/mobile clients, soak or theme-matrix run; the step 2 runs took place while the owner app was already open but the host never launched, focused, signalled or stopped it, and no live owner write exercised the WebView2 tolerance (its branches are proved with synthetic snapshots); Save/Activate/Delete were not re-run after the restart (a restart invalidates in-memory revision tokens by design, and the Chrome suites cover that recovery). The test host is not a pilot or release build; G2 is merged in base `a1f08e6`, so the older "must not be used until G2 merges" line is out of date but this does not claim pilot readiness. Residual documentation limits: the Save HTTP assertion correlates GET/POST by URL and method independently (the on-disk assertion is separate protection), the PATH filter covers only Orca filenames and does not prove the Tailscale/Cloudflare executables are absent, and the older Settings screenshots were redacted cosmetically.
- **Open restart capture gap (item 283 H2 step 1 diagnosis):** the independent review's restart ended with the backend exiting before health, and the host deleted the runtime folder (with the restart app's own logs) before copying evidence. The shell starts Node with stdout null but pipes its stderr into the bounded, redacted `<DATA_DIR>/logs/backend-stderr.log` (`src-tauri/src/server_manager.rs`), so the backend's own error text is available on disk even though it never reaches the app. The host now copies that `backend-stderr.log` into the evidence before the runtime folder is removed, keeps `tauri-restart.log`/`tauri-restart.err.log`, records `restart-preconditions.json` (leftover `server.lock`/`settings.lock` PID, liveness and lock-like entries, port listeners) and, if a restart fails, `restart-failure-capture.json`. `-DiagnoseRestart` repeats the quit/restart cycle and starts the same `node.exe dist/server.js` directly, with its own stdout/stderr handles, against throwaway synthetic data for targeted lock/port scenarios. In 15 diagnostic cycles plus three full `-WriteEvidence` runs, every quit left a well-formed `server.lock` naming the exited backend and every restart reclaimed it. The only reproduced way to get "backend exited before health (exit code 1)" after a clean quit is that ownership check: a well-formed lock whose named PID is still considered alive makes `startServerV2` throw (`src/store.ts` `isProcessAlive`; `src/server-v2.ts`), and the shell then shows the start-failure dialog (up to 600 s before it exits). `isProcessAlive` is PID-only and also returns true for its own PID and on `EPERM`, so a recycled PID, or the new backend's own reused PID, turns any leftover lock into "server already running". This diagnosis is recorded in `ITEM283-H2-DIAG-REPORT.md`. The product fault it identified — `server.lock` ownership decided by the PID — is proven and fixed: marked records are now decided by an OS-held named pipe, so a recycled or reused PID can no longer block a start. The reviewer's single restart failure is not proven to be the same fault, and the clean cycles do not prove that failure absent; if it returns, the host capture above records the reason.
- **Item 283 H2 step 2 (test host only, 13 Dec 2026):** the host now validates every result it consumes through `System.Text.Json`: a report root must be one object (a singleton top-level array is rejected, not unwrapped), `checks` must be an array, and a duplicate member name anywhere in the document is rejected instead of silently collapsed. The probe's JSON lines and the diagnostic `server.lock` parser use the same strict object reader. A file-metadata mismatch is counted (`@(...).Count -eq 0`) and recorded as a failed check, so the process and Run-key snapshots still run. Empty `NODE_OPTIONS`/`NODE_PATH`/`NODE_REPL_EXTERNAL_MODULE` values are removed through `Env:` and verified absent, so an empty caller variable cannot abort a valid run. The real-folder evidence rule is implemented as described under **Real app isolation in H2**. Full `-WriteEvidence` run: 38 host checks 0 failed, read 16/16, write 17/17, restart 5/5 (the restart became healthy; the PID fault above is fixed, and that run does not call the original failure fixed). Guard self-test: 58/0, including singleton-array, checks-object/number, duplicate-member, empty-variable and every evidence-rule branch; `npm test` 1,202 tests (1,201 passed, 1 skipped, 0 failed) and `cargo test` 66 passed. This changes only the test host and handbook, not product code. The three review-3 Lows now listed in the accepted residuals remain open, and the evidence rule cannot attribute a WebView2 change to a process or excuse a console-data/Roaming change.
- **Item 283 H2 fix: inherited WebView2 and path environment (test host only, 13 Dec 2026):** the host used to inherit every `WEBVIEW2_*` variable and replaced only `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`. An ordinary launch shell carrying `WEBVIEW2_USER_DATA_FOLDER` (or `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER`) pointing at the owner's profile could let WebView2 open that folder during startup, before the CDP and job-profile checks could fail. The host now removes **every** inherited `WEBVIEW2_*` variable before the first child starts, then sets only `WEBVIEW2_USER_DATA_FOLDER` to the separate h1test profile inside `.h1-runtime-<run-id>` and `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` to the loopback `--remote-debugging-port`. It records the removed names, never sets a browser-executable folder, and restores every caller value (including ones that were absent) in the `finally` block. Before the first child it also reads `Software\Policies\Microsoft\Edge\WebView2` under HKCU and HKLM read-only; a `UserDataFolder` or `BrowserExecutableFolder` policy value that applies to this app (`*` or an Orca app name) stops the run with a clear message, and an unreadable policy key fails closed. No registry value is written. A resolved-path check then proves that `DATA_DIR`, `ORCA_CONSOLE_DATA_DIR`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, `HOME`, `HOMEDRIVE`+`HOMEPATH` and `WEBVIEW2_USER_DATA_FOLDER` all resolve inside `.h1-runtime-<run-id>` (with `TMPDIR`/`XDG_*` cleared, `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` and `ORCA_CONSOLE_ALLOWED_READ_ROOTS` unset), and the same checks run again before the restart app. `CARGO_HOME`/`RUSTUP_HOME` are the only inherited path variables left alone: the build tool needs its real toolchain cache, and they are not read by the app or backend for user data. The host also copies `<DATA_DIR>/logs/backend-stderr.log` to `backend-stderr.log` in the evidence before deleting the runtime, with a labelled synthetic marker so the copy path is exercised even when the backend writes no stderr. Self-test controls prove the inherited-variable detection/removal, the policy refusal (including an unrelated app and an unreadable key), a decoy path outside the runtime, and the stderr copy; the full `-WriteEvidence` run passed all host checks with read 16/16, write 17/17 and restart 5/5.

## P3 close decision (13 Dec 2026) and the batch fixes

- **Scope of the close:** P3 is closed for Windows only, on a local NTFS disk. POSIX, ReFS, file symlinks, every other reparse type, and power-loss/durability are **not verified and must not be claimed as supported** (see the Chunk D residual above). This is the scope of the verification, not a filesystem check: lock publication separately requires same-directory hard-link support and fails closed when publication fails (the check at `src/store.ts:1793` runs after a failed hard link, so it reports the failure and does not itself test the filesystem name), so an exFAT/FAT32 or other unsupported data folder still fails closed.
- **Reviewer's single restart failure stays unexplained:** the H2 evidence run became healthy and the PID-based ownership fault was proven and fixed, but that does not prove the reviewer's one failure absent. The host capture (backend stderr, `tauri-restart.log`/`.err.log`, `restart-preconditions.json`, `restart-failure-capture.json`) stays in place so a recurrence records its reason. Do not describe the restart path as fully proven.
- **E-ATOMIC stays out:** Save and Activate remain two explicit actions with separate results and their own revision proofs; no atomic Save-and-activate route is added by this batch.
- **G2-SEP (fixed):** profile conflict choices and blocklist rules render as labelled fields; changed selection names render quoted in separate “Selection when you acted” and “Latest selection” fields; a real name equal to a missing-selection label remains distinct. `valueText` escapes backslashes, CR/LF variants, tabs, nonordinary space runs, and code points matching Unicode `Default_Ignorable_Code_Point`, control, format, surrogate, private-use, unassigned, or separator properties (ordinary U+0020 stays readable). `src/oabc-ui.test.ts` checks the acted and latest sides in EN/TH, including representatives of each escaped Unicode property, `a\u034fb` vs `ab`, a supplementary variation selector, readable Thai vowel/tone marks, and the name-boundary pair; it does not claim homoglyph detection.
- **C3 (fixed):** `docs/handbook/architecture.md` now states the Windows/marked/legacy/POSIX lock ownership rules separately for `settings.lock` and the OABC data locks. A marked Windows record is decided by the OS-held named pipe; its PID is diagnostic only. An unmarked old record with a live PID needs the process start-time proof (it is reclaimed only when that process started after the lock), while a dead PID is reclaimed without one; a non-Windows guard uses `isProcessAlive(pid)`. The handbook no longer says the data locks recover whenever the owner PID is dead.
- **H1-LISTS (fixed):** every preflight records variable names present immediately before clearance and the names removed. The restart verdict compares those sets by name, so an ordinary restart with cleared `NODE_OPTIONS` expects an empty Node preload removal list; a wrong list still fails. `New-H1HostSummary` constructs the full summary for both the real artifact and the self-test, which checks its nested legacy array members for zero, one and two entries. The shipped self-tests cover wrong restart lists and summary assignment regressions; the real ordinary H2 restart run and full-suite results are recorded in the H1 handbook.
- **H1-DECOYS (fixed):** the self-test modes now capture the caller's own inherited `WEBVIEW2_USER_DATA_FOLDER`/`NODE_OPTIONS` presence and clear them in a first preflight before the built-in decoy is installed. The caller trace (`selfTestCallerDecoyTrace`, presence and removed names only, never values) and the separate built-in control each have their own check.

## Item 339 (2A): private Markdown grammar and final-SOUL checks

Implemented the 2A design (`docs/design/oabc-2a-private-markdown-grammar.md`):
`src/oabc-rules-store.ts` now exports `scanRulesMarkdown(input, kind)` and
`RulesMarkdownError { reason, line }`; `canonicalizeMarkdown` is transport-only
and both store load/save and renderer use the shared scanner. Transport rejects
TAB anywhere, extra BOM, controls/U+2028–U+2029, bad UTF-8 and size limits with
the original line number. The private grammar rejects indented headings/code,
quotes, other list markers, links, raw HTML outside the three symbolic tokens,
malformed ATX headings, unclosed fences and private markers in template/group/
soul sources. Renderer composition inserts `\n\n* * *\n\n` between list/list
pieces, rescans substituted pieces, and scans the complete final SOUL bytes once
against an expected heading sequence and the pinned Group 8 suffix before hashing
or returning a result. `RULES_RENDERER_SCHEMA_VERSION` is now 2. Render/store
errors expose `diagnostic { reason, line }` (render adds `source`; store adds
file `source` such as `group:1`/`template:department` and `BYTE_LIMIT` line 1
for oversized Markdown); OPEN/token
errors carry the first source line. Load/save/render ordering (general grammar
before digest; locked Group 8 declared digest/transport/canonical digest/grammar
precedence) is covered by the focused tests. Review round 8 (fixed): the
missing-delimiter EOF line no longer counts the empty segment after a final
line ending; a private H1 title may repeat the role text while template/group
headings may not at any level; three or more single dashes with any spacing
report THEMATIC_BREAK (two adjacent dashes after a leading "- -" stay
LIST_SYNTAX). New callers of `validateRenderedRulesSoul` must pass
`expectedHeadings` with a `source` for template/group rows; an omitted source
is treated as neither template nor group (F08 is accepted, not a defect).

**Merge gate (done):** the merge commit added `oabc-rules-render.js` and
`oabc-rules-skills.js` to the production artifact allowlist, confirmed the
`src-tauri/tauri.conf.json` resource map validates as the exact six-entry
contract (five at that merge; the swap-helper pin manifest resource was added later), and wired `dist-test/oabc-rules-render.test.js` into `npm test`; the
full suite now builds and runs instead of stopping at the artifact verifier.
Across two full runs the only failures were the two known flaky real-Chrome
cases documented on the baseline: the G2 fix1 stale Activate timeout (`Timed
out waiting for the selection recovered by the eligible clean reload`, kept as
the documented exception for this merge) and the `oabc-ui` per-action owner
re-auth browser timeout (`step "OABC Cloudflare with owner password" failed:
Timed out waiting for a ... request`); both passed when rerun directly, and no
non-Chrome test failed. The 728
reference corpus evidence (cmark/commonmark.js XML + `comparison.json`) lives
outside the repo in the scratch evidence directory reported by the build worker
and is not committed. Existing live bot `SOUL.md` files were only inspected
read-only by the new checker; any rejected line must be fixed by its owner (no
bot files were edited here). The earlier old-scanner tests that expected
indented/quoted/list-contained fences and multi-backtick spans to pass were
updated to the new reject contract.

## Item 283 Windows server lock

Windows server, reset and settings ownership now use distinct OS-held named pipes tied to the canonical local data folder; server ownership is acquired before `Store.init()` can migrate/write. New lock records remain compatible with older builds and publish atomically. Marked records are judged by their pipe; legacy live PID reuse is reclaimed only after process creation time proves the process started after the lock file. Malformed files, whether fresh or old, now fail closed and remain until an owner confirms all backends are stopped and removes only the named file. This intentionally replaces the previous age-based malformed-lock recovery.

**Residuals:** the non-Windows fallback guard and `src/oabc-locks.ts` keep their PID limitations (B2 uses `src/oabc-locks.ts` for the job/snapshot locks); a squatted owner-pipe name can deny startup but cannot take ownership; mapped network/UNC data roots are refused. The project-bindings and quota-policy locks use the same Windows operation-pipe proof and versioned record format as `settings.lock`; non-Windows retains PID recovery. Legacy lock recovery refuses when Windows cannot read a live process's start time; keep the lock and retry after that process exits, or use the documented manual recovery only after confirming every backend is stopped. Under load, reclaiming a recycled record measured 13/16 successes for `server.lock` and 9/16 for `settings.lock` at 16 busy processes (2.7–3.4 s and 2.9–3.2 s); at 32 busy processes it was 0/10 for each. Refusal is safe and retrying on a quieter machine works; Node's startup time is included in these measurements. Lock publication requires a filesystem that supports same-directory hard links; on exFAT/FAT32 or another unsupported filesystem (including Node's `EISDIR` hard-link error), first start fails with a message to move the data folder to a local NTFS volume. The two-start unit case runs two Store acquisitions in one process; independent real-process contention coverage remains limited. The separate phase-3 report records 15/15 app-shell quit/restart cycles on 7ee1235; the follow-up review repeated those 15 cycles on c2b6de1, 15/15.

**L15 pairing-code redaction note (closed):** the Rust backend-stderr redactor checks a complete pairing-code candidate before its numeric redaction pass, including codes that begin with digits and have no marker. Its regression coverage verifies the full `1234-ABCD` value is removed. The item 291 Delete read-lock follow-up is separate: strict preflight reads and refusal before removal cover the reported failure; see the Delete preflight entries above. The single atomic Save-and-Activate route remains optional and outside item 291.

## Item 363 chunk T test fixes and chunk T2 Chrome teardown

The form-dialog Chrome evidence now counts only active-profile and settings writes and ignores the read-only debounced `POST /api/warnings`, while still checking that no template request is sent (chunk T1).

Chunk T2 replaces the copied Chrome stops and the old process-search/marker/tree-kill helper:

- `src/test-child-processes-test-support.ts` keeps only handle-based stopping through the original non-detached child: `trackTestChild(child)` records the child and its `exit` event immediately, and the memoized `stopTestChild(child)` returns `{ stopped, exited }`. If exit already arrived it sends nothing; otherwise one `child.kill('SIGKILL')` (on POSIX from a timer), then waits up to 1 s for `exit`. On Windows, if exit is still pending, it calls `child.kill(0)` once on the still-held handle: false without a synchronous error is ESRCH and sets `stopped`; true, an emitted error or a throw leaves the stop unconfirmed. It never uses `child.killed`, a marker sweep, CIM/Stop-Process, `taskkill /T`, a POSIX negative-PID group kill or a bare-PID lookup. Pipes are destroyed and unreffed when exit is pending. The synchronous exit hook may signal once on Windows through an untried original handle; on hard crash Node's kill-on-close job normally stops direct non-detached children, while grandchildren can break away. `closeFixtureResources` keeps the fixture server bound (5 s, `closeAllConnections`) and closes it on every outcome; startup catch, test `finally` and file `after` hooks share the same memoized stop, including timeout cleanup and plain Node children. Assertions, startup/unexpected exits, timeouts, server failures and an unconfirmed main stop fail; folder removal failures only warn. The three headless-Chrome files close CDP sockets on every outcome and try each profile/data removal once even when exit is pending.
- Process searches, tree/group kills and their raw-PID fixtures were removed. `test-child-processes.test.js` uses finite Node fixtures cleaned through their original handles and covers normal/one SIGKILL, already exited/zero, an unconfirmed live main, delayed Windows exit with held-handle ESRCH, a test-started decoy that survives a reused process number, server cleanup and file exit with summary after a failed browser stop, the server close bound and the errno allowlist. The form-dialog assertion from chunk T1 is preserved. Branch `item-363-t-tests` was dropped.
- Current-run temp cleanup in `src/test-temp-dirs.ts` tries each removal once (no retry timers) in `after`/`finally`, the synchronous `exit` hook and the wrapper-end path. `cleanupSuiteTempDir`/`cleanupSuiteTempDirs` no longer throw on a locked or refused removal; they print `suite temporary directory retained: <CODE> run <runId> entry <relative>` with an allowlisted errno and keep the entry registered for the one exit-hook attempt. The wrapper no longer pre-deletes its `home` directory; it scans for leftover test directories, reports them as a warning and tries guarded root removal once. A leftover (`leakFound`) is a warning, not a suite failure; removal failure also warns. The child's exact exit code/signal, timeout failure, bots-path guard failures and launcher-stuck guard failures are preserved. The guarded sync walker in `tools/run-suite-with-temp-check.mjs` and the guards in `tools/suite-temp-dirs.mjs` remain; the MJS async retry loop in `tools/suite-temp-dirs.mjs` is unchanged and outside these paths.
- The wrapper holds its `.orca-suite-owner` marker file open until end cleanup. After the npm child starts, Windows launches one separate unref'd pass (`reapOldSuiteRoots()` in `tools/suite-temp-dirs.mjs`, with the warning channel unref'd too; never awaited). It considers only canonical direct temp children named `orca-suite-<runId>` or `orca-suite-<runId>.old`, refuses links and junctions, requires a matching regular single-link owner marker carrying the `wrapper` provenance line (run ID, token and `wrapper`; standalone direct MJS roots have only two lines and are skipped) and for a base root requires age over 24 h and root identity. An eligible root is renamed to the same name plus `.old`; an occupied alias or refused rename (including an open file or a live wrapper's held marker) warns and leaves it. After rename it rechecks identity and marker, then uses a scoped override of the verified walker's current-run context to delete contents, marker last and the empty root. Later passes resume marked `.old` roots after interruption; if the marker was already removed, only an empty unmarked `.old` alias is finished with an empty-only `rmdir` on that exact alias, while nonempty unmarked aliases stay. Unmarked roots (including the pre-existing `%TEMP%\orca-suite-*` folders), standalone direct `tools/suite-temp-dirs.mjs` roots (two-line marker), unmarked direct `src/test-temp-dirs.ts` roots (no marker) and POSIX stale roots are left alone. Accepted limit: a mapped view without an open handle can survive rename in an old test-data folder. `suite-temp-cleanup.test.js` covers old eligible removal, both resumed interruption points, linked/foreign/fresh/unmarked preservation, standalone-root preservation, locked and occupied warnings, and a locked current-run warning without failing the test; the Windows-only reaper and lock cases are skipped on POSIX. A fixture boundary fails an unexpected Chrome exit delivered before stop, and a fixture startup failure after listen closes the fixture server on every outcome.
- **Open item for Friday — wrapper 15-minute timeout (unchanged, historical lines 156–198):** the timeout in `tools/run-suite-with-temp-check.mjs` still uses `taskkill.exe /PID <launcher> /T /F` on Windows and a negative-PID group kill on POSIX. It was deliberately left unchanged by chunk T2 (only line numbers shifted). Risk: Windows can recycle numeric PIDs, and `taskkill /T` follows parent numbers, so a recycled target could hit a process the suite did not start; on POSIX the negative PID targets a process group. A probe also showed that killing only its command shell can leave the test runner alive. Recommendation: a separate Windows containment change using a suite-owned Job Object with breakaway disabled, after verifying Chrome's sandbox can nest. This is not proven fixed here.

## Item 363 build-order piece 1: read after Save

The reducer now tracks Save/reload overlap in both directions: an ordinary Settings reload
outstanding at Save dispatch with the current cache generation, or started during Save, sets a
one-shot `reloadSkipped` bit; matching Save settlement (success, 400, 409 or network/status 0)
consumes it and emits one tagged ordinary Settings follow-up read after notices and any comparison
ticket. Auth loss cancels it, a tagged follow-up cannot earn another read, later edits remain
protected by existing eligibility, and Delete never earns an automatic read. `App.load` and
`runEditorReload` share one validated/apply/supplementary Settings runner that checks ticket and
captured session ownership and keeps auth resume on its own purpose.

`src/profile-editor-state.test.ts` covers both reply orders for pre-Save and during-Save overlap,
200/400/409/network-0/auth-loss outcomes, later edits, the repeated-Save/no-loop guard, Delete, the
PB3 fresh baseline and the design 08 wording. The real-Chrome PB2/PB3/PB6/PB7/P3 cases remain to be
added after the T2 merge (this piece did not edit Chrome tests or the suite runner). Build-order
piece 3 of `363-RENDER-SIMPLE.md` (Advanced/OABC split and OABC auth cleanup) is recorded below;
piece 4 (Blocked/Departments/preview guards) is also recorded below, and the one-shot follow-up
read stays part of the shared contract.

## Item 381: existing rules stores seeded before a Group 8 template change fail with `RULE_DIGEST_MISMATCH` (closed by item 391 / e8207 upgrade path; still no HTTP route or UI)

An existing runtime rules store (`<DATA_DIR>/rules/`) seeded from earlier packaged defaults fails
`loadRulesStore` and `seedRulesStore` with `RULE_DIGEST_MISMATCH` after a locked Group 8 rule template
change. The store keeps its earlier `catalog.json` digest and old `groups/8.md`, so loading compares the
stored Group 8 digest with the new pinned `LOCKED_GROUP_CANONICAL_SHA256` in `src/oabc-rules-store.ts`;
seeding treats the existing store as verify-only and refuses to overwrite it. Item 391's e8207 adds the
safe status/upgrade API: `inspectInstalledRules` reports `upgrade-needed` (and recovery states) without
mutating files, and `upgradeInstalledRules` backs up the whole store under
`<DATA_DIR>/rules-backups/<backupId>/payload/` with `backup-manifest.json`, writes/flushes
`rules-upgrade-transaction.json` before publishing refreshed bundled defaults while preserving custom
files, empty directories and settings, and reverts/verifies bytes or reports `RULES_ROLLBACK_FAILED`
with the opaque `backupId`. `loadRulesStore` itself still fails closed on a stale store until that
upgrade API is invoked; there is no HTTP route or UI for it yet, `rulesApply` stays default OFF, and it
must be wired/validated before `rulesApply` is turned on or OABC is released. An offline owner-local CLI
entrypoint is now available (`DATA_DIR=<folder> node dist/oabc-rules-store.js [--check|--dry-run|--apply|--restore <backupId>]`,
default report-only; no HTTP route/UI yet). The central Safe deletion rule update changes the
locked Group 8 text and therefore the pinned `LOCKED_GROUP_CANONICAL_SHA256`, packaged `catalog.json` and
`defaults-manifest.json`; stores seeded from earlier defaults again report `upgrade-needed` under
`inspectInstalledRules` and need the `upgradeInstalledRules` path (or offline `--apply`) before strict loading.

## Item 363 build-order piece 2: draw gate, held forms and picker/choice focus

`public/components/render-gate.js` (160 lines, `OrcaRenderGate`, listed in `PUBLIC_FILES` and loaded
after the components but before `profile-editor-state.js`/`app.js`) is the one rendering helper for
Legacy's base roots (`#view`, `#quotaStrip`, `#warnings`, `#profileConflict`, each department card
and the existing preview mounts when later pieces route them). Replies/completions draw in
background by default; local navigation, edits, discard, language toggles and explicit `Refresh
now` pass `background === false` for a direct draw from stored state. No DOM control value is ever
captured, restored or replayed.

- **Hold (3a–3c):** a background draw waits while its root has focused ordinary text
  (`textarea`, text/search/number/email/url/tel inputs, contenteditable), any filled
  `input[type=password]` inside the root, an active pointer press/key/IME composition or a native
  `select:open`. The form that owns a text hold stays held while focus moves between controls
  inside it (for example Tab from Settings text to its coordinator select). Occupancy is checked
  over the whole root subtree, so an occupied department card or notice blocks an ancestor `#view`
  replacement. One draw is queued per root and the latest paint reads current state at flush.
  While any root waits, a body-level `Refresh pending.` note (outside every replaceable root)
  warns “Refreshing or leaving discards unsaved form text.” and offers `Refresh now`, which
  discards the hold/passwords and paints immediately.
- **Release (4b):** window capture listeners release a pointer on matching up/cancel, lost
  capture, no-buttons move or the next press; keys on keyup/focusout; IME on
  compositionend/focusout; blur and hidden visibility clear transient holds; ordinary text releases
  when focus leaves its form, on submit/reset, explicit refresh or page exit; detached roots and
  removed targets are dropped. Rechecks run in a later task and on pointer move/key/focus so
  `:open` can close without another change; pointer/key/focus/click/change/submit recheck the
  current layout.
- **Deadline (4c):** each waiting root has one two-minute inactivity timer renewed by real
  activity (pointerdown/keydown/input/focusin/compositionstart) inside that root. At expiry it
  clears filled passwords in the root and announces `Password cleared after inactivity.`, expires
  stale press/key/IME/select holds, still respects focused ordinary text and rechecks on
  visibility return. There is no polling loop. `OrcaRenderGate.deadlineMs` is the single value
  tests shorten.
- **Refusals, failures and focus (5b, 6a, 7a in this piece):** failed desktop autostart, PC-password
  policy and legacy remote-mode writes set the affected checkbox/radio from stored settings in
  place before a background redraw, so a held Settings root stays mounted; a PC-policy checkbox
  whose intended value already matches stored settings sends no write and restores its control;
  refused duplicate or blank choices redraw from stored state and refocus the edited choice's
  resolved row/field; the quota-guard change handler displays the stored clamp and Discard repaints
  the saved value; the replacement `#profileSelect` is focused with `preventScroll`; Settings
  quota-policy password clears on success only when the submitted field was not edited again, and
  Settings/quota settlement errors target the live form. RP7 now observes two real native ArrowDown
  `change` events and stores the second; RP10 quick edits to two identical in-memory legacy rows
  store both (the real server refuses duplicate saved choices).
- **Known limitation (accepted by design, 376 report):** unsaved submit-only form text can be lost
  when focus leaves its form while a queued background draw is waiting — Settings data-source
  paths, quota-policy numbers, Add Department name/key and rule reasons, and modal-only text behave
  like a base refresh in that respect. The form stays mounted through edits/submit and the pending
  note warns before leaving; Profile quota guard and Settings/History search store on input, and
  modal dialogs (pair device, department rule, rename) keep their own mounts.
- **Not in this piece:** Advanced/OABC status split, OABC password/auth cleanup, Blocked Remove
  target validation, Departments held Show/Hide, preview invalidation/clearing and the remaining
  OABC remote-mode failure sync were piece 3–4 work (piece 3 below now records the Advanced split,
  OABC remote failure sync and OABC auth cleanup; piece 4 below records Blocked/Departments/preview
  guards). On this piece the earlier `363-P2-review3-probes.js` run passes RP1–5, RP7 and RP10–11;
  RP6, RP8 and RP9 failed as expected for the not-yet-built piece 4. The real-Chrome tests added in
  `src/oabc-browser-evidence.test.ts` are 14 focused cases; `oabc-g2-adapter-browser.test.ts` was
  not edited.

`src/oabc-ui.test.ts`, `src/oabc-swarm-copy.test.ts` and `src/oabc-activate-race.test.ts` VM
sandboxes load `render-gate.js` before `app.js`. Hardware IME (and synthetic composition events),
physical OS-outside pointer release and WebView2 were not exercised in this piece; the Chrome tests
cover outside-viewport release through CDP, focused-text hold/release, deadline timing via the
shortened `deadlineMs`, open select via real mouse and Escape, and the picker/choice focus paths.

## Item 363 build-order piece 3: Advanced status split and OABC auth cleanup

`public/oabc.js` routes `#oabcHome` and `#oabcComing` draws through `OrcaRenderGate` (replies,
snapshots, fixture results and loading states are background; navigation, language, edits, discard
and close actions are direct, so a direct OABC action can discard half-typed text in its root as at
base). Settings > Advanced renders `[data-remote-status-root]` (heading/current/preferred status,
category tabs, notices, the connection-status card with the Tailscale badge, active link/Copy link,
Cloudflare details and guidance) separately from `[data-remote-form-root]` (mode radio fieldset,
owner password and Check status/Save/help actions), both `display: contents` so the layout is
unchanged. Background remote draws paint both roots: the status/heading/notices/active link update
immediately while a filled password or focused field keeps the form root mounted and the gate shows
`Refresh pending.`; an authoritative status reply adds or removes the active link and Copy link in
the status root while the form keeps its password. The retrofitted root split is also why Direct
`renderComingNow(false)` (navigation/language) always repaints the full coming page instead of
reusing old Advanced roots, avoiding stale outer headers/categories after a page or language
change.

- **Remote sequencing (PA2/PA4/PA6):** state keeps only an explicit pending choice different from
  the current mode (`pendingMode`), `noticeKey` (no translated string in state), visit/request
  sequence numbers and snapshot hint fields; no password is stored. Choosing the current mode or a
  status reply matching the choice clears it; a third mode updates current status and preserves the
  different pending choice; zero mode POSTs are sent automatically. Every Advanced entry/return and
  Check status starts a GET (no cache skip); a differing `remoteAccessSummary.mode` snapshot marks
  the hint handled before one extra GET, keeps only the latest pending hint while loading, resets on
  an agreeing snapshot/new visit, and a status reply never retriggers its hint. Only the newest
  reply for the current visit, sequence and signed-in session applies; Save start advances the
  sequence and older GETs are ignored. Check status and Save call `OrcaApp.api` (with a fallback
  fetch) so 401 goes through the shared auth path without a local error or Retry; a 429 Save keeps
  the `RATE_LIMITED` notice. Success sets `noticeKey = 'remoteSaved'`, so EN/TH toggling translates
  the notice, and clears a matching snapshot hint.
- **Held form and rule 7 failures:** a failed status read leaves the previous status but sets
  `loaded = false` and disables Save with zero POST until a read succeeds, keeping the pending choice
  and password; `syncRemoteFormControls` updates the held form's radios/Check status/Save button from
  stored state in place so the status root and failure notice update beside the mounted form root
  (recovery re-enables Save and keeps both choice and password). Local missing/invalid-password
  validation fails closed with no POST and repaints the form empty; a refused/failed mode write
  clears the pending choice and syncs radios to the stored current mode in place (the form root
  stays mounted if a password holds it). Save success clears the submitted password only when no
  newer input/change edited it; leaving Advanced, OABC Back, opening Legacy, sign-out, live-refresh
  stop and current 401 clear OABC passwords, and `showLegacy`/`showOabc` clear legacy-surface password
  inputs.
- **Auth (PA3/PB8/older 401):** `applyAuthLossUi` cancels all queued `OrcaRenderGate` work once and
  clears `#auth`/`#legacySurface`/`#oabcSurface` passwords before `showAuth()`; it then notifies
  `App.onAuthLoss` handlers, and OABC's handler resets remote pending mode/status/loading/sequence
  and clears its live password. OABC snapshot 401 teardown now runs after `OrcaApp.handleUnauthorized`
  so shared cleanup sees the live fields first; current shell/Check status/Save/snapshot 401s show
  the normal sign-in form with no local Retry and an empty hidden OABC password, and older-session
  401s stay inert. Login/setup/pairing success clears auth form passwords; switching legacy tabs and
  logout clear managed passwords (logout also cancels queued draws before the request); the login
  confirm field keeps its existing failed-resume clear.
- **Tests and gaps:** 6 focused real-Chrome cases added to `src/oabc-browser-evidence.test.ts`
  (`363 S3`: pending choice/ordering/snapshot hints with a split-root placement/link-freshness
  assertion, locale + same-Settings-rail held read, failed status with a mounted form root and zero
  POST, held active-link add on an Off to Serve reply and removal on a Serve to Off reply with the
  password kept, and current shell/Check status/Save/snapshot 401s plus an inert older-session 401).
  `src/oabc-ui.test.ts` passes all 100 tests after updating only its
  static `fetch` assertion to require `remoteApi`; the prior piece 2 `363 S2` cases (14), the G2
  adapter OABC refresh 401/403 + auth-session Chrome cases, and the earlier
  `363-P2-review3-probes.js` rerun (RP1–5, RP7 and RP10–11 pass; RP6/RP8/RP9 were still awaiting
  piece 4) still behave as expected. Not exercised here: hardware IME, physical OS-outside release,
  WebView2, live Tailscale/Cloudflare E2E, real Chrome visual screenshots of the split wrappers,
  and the then-remaining piece 4 guards (Blocked Remove, held Departments Show/Hide, preview
  invalidation/RP6/RP8/RP9). No new pre-existing defect outside the build-order table was found.

## Item 363 build-order piece 4: Blocked, Departments, choice and preview guards

`public/components/blocked-panel.js` and `public/components/department-card.js` give global and
department blocked-rule Remove buttons a stable `data-target-rule-id`, a JSON rule tuple plus duplicate
occurrence (`data-target-rule` / `data-target-occurrence`) and the painted-list proof
(`data-target-proof` / `data-target-index`), and resolve the painted rule against fresh state by ID
instead of the painted index while checking the matched fresh rule still has the painted tuple; a
vanished ID, a duplicate ID or a tuple changed under the same ID never removes another rule or posts.
Legacy rules without an ID use tuple matching, with position allowed for identical rows only while the
painted list still matches fresh state. `public/components/choice-list.js` gives non-placeholder choice
rows `data-choice-key` / `data-choice-occurrence` and the list `data-choice-proof`, and
`department-card.js` resolves Remove, Move and select changes against fresh lists: a tuple that is unique
on both the painted and fresh sides resolves after reorder, while an ambiguous tuple on either side
(identical duplicates, or a fresh singleton surviving after a painted duplicate left) uses position only
while the painted proof still matches the fresh list, and otherwise the edit is rejected, warns and
repaints the fresh order; a held Move applies
its painted `data-move` direction from the resolved fresh position (after reordering `[H,M,S]` to
`[M,H,S]`, releasing row 0's held down button yields `[M,S,H]`). A vanished rule/choice, a vanished
department, an ambiguous duplicate row after a list change or an out-of-range move sends no write, shows
the localized `Changed since this view. Check and try again.` toast and repaints the current values
(`app.renderView(false)` / `renderDepartmentCard(..., false)`). `departments-panel.js` renders
`data-hidden` on the Show/Hide button, computes the desired hidden state from that painted attribute,
sends nothing when fresh `hidden` membership already matches it (the held RP6 control keeps the fresh
`[key]` with zero POSTs and shows Hidden), preserves other hidden keys, validates the department still
exists and resets the live Add Department form after a save. `blocked-panel.js` also resets the live
global-rule form after a save.

`public/app.js` keeps Auto-pick preview only as `App.ui.autopickPreview` (`token`, `deptKey`,
`profileId`, `html`) plus a sequence, with no detached DOM mount registry. `previewAutoPick` paints
"Calculating quota order…" into the clicked host and, on reply 200 or 500, paints only a live host
found from the current DOM when the preview is still the current token for the same profile,
department and profile tab; otherwise the late result is ignored. `department-card.js` renders that
current preview HTML into `[data-autopick-result]` on card redraws. `clearAutopickPreview` clears the
record and blanks the mounted `[data-autopick-result]` in its card; it is called when leaving the
profile tab (`App.setTab`), switching profile, applying a new state, `App.touch` profile/worker edits,
starting another preview and when `public/oabc.js` `showOabc` leaves Legacy; `clearView` also clears
it. A returned profile or another profile therefore shows blank; RP5 (worker edit) also clears the
preview, and a pending or settled preview in another card is cleared by a worker edit without waiting
for a redraw while late replies stay ignored. `render-gate.js` remains 160 lines and `redraw.js` stays
absent.

Tests: `src/oabc-browser-evidence.test.ts` has 12 `363 S4` cases (static gate/no-registry check, RP6,
RP8, held blocked Remove reorder/vanished, held department-rule/choice Remove reorder/vanished, RP5,
RP9 200/500 with leave/return/late-reply blank checks including the cleared detached host, held
duplicate-row Move rejection with warning/repaint, held duplicate-choice rejection when only a fresh
singleton survives a painted duplicate, held global and department Remove rejection when a rule's tuple
changes under the same ID with zero writes and warning/repaint, same-tuple distinct rule IDs in
department and global lists, and a cross-card worker edit clearing a pending and settled preview).
`oabc-ui.test.ts` (100 cases) and `oabc-swarm-copy.test.ts` (12 cases; its mock choice row and holder
supply the tuple identity and painted proof) pass.
An adapted copy of the historical `363-P2-review3-probes.js` pointed at this tree passes RP1–5, RP7,
RP8 and RP10–11; its RP6 assertion cannot read request bodies from that synthetic harness (the
real-server RP6 test passes), and its two RP9 probes assert the old "result appears on return" behavior
and now report blank on return / other profile as required by the simple design. Not exercised:
physical OS-outside release, hardware IME, WebView2, and the full `npm test` suite. No pre-existing
defect outside the build-order table was found.

## OABC Part F UI (items 389 + 391): backup settings, status, redacted preview diff, selectors and interrupted-write recovery

`build-389-f1-ui` (merged into `item-190-p1-foundation` at `a5bbe4d`; reviewed clean at `7a8a00d`)
wires the default-OFF B2 backend routes into the legacy Settings backup workspace:
`public/components/settings-panel.js` renders the workspace, `public/app.js` owns the API calls and
state transitions, and `public/oabc.js` only corrects the OABC notification preview copy (EN/TH now
say the backup-failure and Windows switches default OFF while the verified quota stop remains default
ON; this read-only OABC preview itself stays synthetic). Item 391's backend contracts were merged at
`cf59ac75` and item 391 G4 UI (`build-391-g4-ui-docs`) wires them into the same workspace. No
`public/index.html`, CSS, backend implementation, script, `bot-system/` files or new public assets
changed, so `scripts/artifact-rules.mjs` allowlists stay exact and unchanged. All 11 production OABC
feature flags (`src/oabc-feature-flags.ts`) remain default OFF.

- **Independent capability flags:** availability is tracked per capability
  (`settingsDisabled`/`statusDisabled` from `schedulerBackup`, `restoreDisabled` from `backupRestore`/the
  interrupted-list read, `rulesDisabled` from `rulesApply`, `retryDisabled` from `backupRun`,
  `approvalDisabled` from the server-authoritative `secret-approval` flag gate;
  `localBotsDisabled` from `GET /api/oabc/bots`; `verifiedPacksDisabled` from
  `GET /api/oabc/backup/packs`). A `403 FEATURE_DISABLED` on one read or action sets only that
  capability's flag; it never disables unrelated controls or clears another capability's disabled flag.
  With `schedulerBackup` on and `backupRestore` off settings/status stay usable while recovery/restore
  stays disabled, and vice versa; the server flag gate remains authoritative. The persisted Windows
  notification switch follows the settings capability (`settingsDisabled`/`settingsLoaded`) because it
  writes through `POST /api/oabc/backup/settings`.
- **Backup settings:** schedule enabled toggle, local time (default `03:00`), cadence daily (default)
  or weekly Monday, days kept (default 14, 1..365), destination folder, and folder state/warnings.
  A folder inside a Git checkout (or overlapping protected roots / otherwise invalid) is refused and
  the refusal is shown clearly in EN/TH (`data-backup-folder-state`, `data-backup-settings-error-box`);
  fail-closed same-disk/disk-probe refusal. A missing folder records pending creation and submits
  `confirmCreate:true` only from the explicit `Create folder and save` confirmation button, which also
  clears the password. Empty owner password fails closed with no request. Settings/status reads are
  PC-only server-side as before.
- **Backup status:** summary distinguishes clear, failed and incomplete runs
  (`data-backup-summary`), lists failed/incomplete events and per-bot outcomes with generic codes and
  known bot IDs only, shows running/busy state (`data-backup-busy`) and last outcome, omission lists
  with safe relative path or enclosing folder, reason and line numbers only (never matched secret
  text/values; name matches are marked un-approvable), an omission-truncation warning even when zero
  rows are displayable (never reported as "no omissions"), retention cleaner/prune results, and
  `unresolvedPublication` with opaque identifiers only (unsafe/raw paths become `Category unknown ·
  backup unknown · bot unknown`). Manual retry requires the owner password, labels `Run backup now`,
  and preserves sanitized per-bot outcomes, retention details and `unresolvedPublication` from both
  success and `busy`/error responses (including lease-loss results whose details may never reach a
  later status read).
- **Preview, redacted line diff and secret approval:** preview and recovery cards render both the
  file-level summary (safe path, status, bytes, checksum, newer files, removable list) and the real
  bounded redacted line diff per file (`lineDiff { available, reason?, hunks, truncated, redactedLines }`):
  context/add/remove lines with line numbers, escaped line text, `textTruncated` marker, a
  line-number-only `[redacted line hidden]` marker for `redacted: true` lines (their text is dropped at
  normalization even if a hostile reply includes it), `redactedLines` count and per-file `truncated`
  warning. Unavailable line diffs show localized reason labels (`binary`, `unreadable`, `changed`,
  `too-large`, `limit`; unknown values fall back safely). Top-level `diffTruncated`,
  `omissionsTruncated`/`manifestTruncated` render `data-backup-diff-truncated`/omission truncation
  warnings; the old "metadata only / no redacted line diff" and "preview lacks truncation flag"
  disclosures are removed. `409 unsafe-label` and `409 soul-changed` (plus folder/list errors) are
  localized in EN/TH. Matched secret values/lines are never rendered, even when approved; normalized
  preview state drops raw bindings and hostile paths, and confirm stays disabled without a live
  binding; `STALE_PREVIEW` and `busy` errors are localized. Eligible text omissions (preview or current
  scheduled status) get an approval button; name matches do not. Approval opens the owner-password
  modal (password cleared through item 363's shared clear-passwords mechanism, never placed in app
  state/web storage, empty password keeps the modal open), calls `POST /api/oabc/write/secret-approval`,
  and after a status-card approval queues exactly one fresh status load behind any in-flight load
  (`queueIfLoading`; no overlapping GET, the active load consumes the flag before issuing one follow-up
  for the current session) so the refreshed status/schedule apply while the approval notice remains
  visible.
- **Local bots selector:** the preview card's local bot picker reads `GET /api/oabc/bots` (loaded with
  the backup workspace and refreshable via `data-refresh-backup-bots`) and renders safe resolved and
  disabled unresolved options with status/reason (`data-backup-bots-select`,
  `bots[].{botId,name,status,reason}`; hostile names are escaped, unsafe IDs/reasons dropped). Choosing
  a resolved bot fills `data-backup-preview-bot`; loading/empty/disabled/error states are shown
  (`data-backup-bots-loading|empty|disabled|error`), and manual bot ID entry still works.
- **Verified backup packs selector:** the recovery card's "Choose another verified copy" area adds a
  picker backed by `GET /api/oabc/backup/packs?botId=&category=` (`data-load-backup-packs`,
  `data-backup-packs-select`). Options show safe `category · backupId · createdAt · Complete/Partial`
  from verified manifests only; skipped entries show count and safe reasons (`unverified`,
  `unexpected-entry`, `unreadable`) without paths. Selecting a pack fills that marker's category and
  backup ID inputs; `folder-unset`, `folder-unavailable`, `checkout-refused`, `folder-missing`,
  `folder-invalid`, `packs-unavailable` and `FEATURE_DISABLED` render safe fallback/error states
  (`data-backup-packs-error|disabled`). Owner-supplied category/backup ID entry remains available.
- **Owner password clearing:** settings save, folder-create confirmation, retry, approval modal,
  recovery preview/confirm, Keep and the Windows notification switch all take the fresh local owner
  password, clear the DOM input immediately (including held-form/modal close paths), pass it as the
  top-level `currentPassword` field, and never store it in `App.backup`, localStorage or status/preview
  state.
- **Interrupted-write recovery:** the workspace lists markers from `GET /api/oabc/write/interrupted`
  and offers all three choices: **Restore named copy** (`restore-named`), **Choose another verified
  copy** (`restore-other`, with verified pack picker and category/backup ID inputs), and **Keep files as
  they are** (`keep`). An unreadable marker or unreadable named checkpoint disables only Restore named
  copy and keeps the other two available; deeply invalid marker filenames/IDs are filtered from
  display and get no actions. Recovery preview requires a fresh owner password, keeps the binding in
  state only (confirm is disabled without it), renders the same redacted line diff and truncation
  warnings, renders checkpoint/recovery removal choices as explicit unchecked options
  (`data-recovery-remove-path`), and surfaces Keep success/failure notices (a failed marker removal
  retains the notice).
- **Windows notification switch (persisted):** read from `settings.notifyWindowsOnFailure` returned by
  `GET /api/oabc/backup/settings` (default OFF) and rendered checked only when persisted true;
  toggling opens the owner-password modal, sends `POST /api/oabc/backup/settings` with
  `{ settings: { notifyWindowsOnFailure } }` and the top-level `currentPassword`, shows a saved notice
  or a localized error and reverts the switch on cancel/failure, and survives refresh because settings
  GET/status carry the persisted value (`status.windowsNotificationsEnabled`). Native Windows OS toast
  delivery itself is still not wired; the in-memory notify sink remains backend-only and the copy says
  so explicitly.
- **Closed backend gaps (item 391, merged `cf59ac75`):**
  1. **Redacted line diff + truncation flags:** both preview routes (and recovery) now return bounded
     `diff[].lineDiff` (`available`, `reason` in `binary|unreadable|changed|too-large|limit`, `hunks`
     with `oldStart/oldLines/newStart/newLines` and `lines[{type,oldLine,newLine,text?,redacted?,textTruncated?}]`,
     `truncated`, `redactedLines`) plus top-level `diffTruncated`, `omissionsTruncated`,
     `manifestTruncated`. `binding.physicalHome` is an opaque `home_<64 hex>` token (raw path never
     displayed); `binding.scope`/`destinations`/`mappings` contain only safe actionable paths; Rules
     diff masks configured paths to `[path:*]`/`[path]`; previews may return `409 unsafe-label` or
     `409 soul-changed`. The UI renders all of this as described above.
  2. **List endpoints:** `GET /api/oabc/bots` returns safe resolved/unresolved local bots;
     `GET /api/oabc/backup/packs?botId=&category=` returns only server-verified packs
     (`complete`/`partial`, `createdAt`, `backupId`, `botId`, `category`, `manifestSha256`) plus
     `skipped` reasons, or safe `409 folder-unset|folder-unavailable|checkout-refused|folder-missing|folder-invalid`
     tokens. The UI provides both selectors with safe fallbacks.
  3. **Persisted Windows switch:** `backup.notifyWindowsOnFailure` (default `false`, excluded from
     portable export) is persisted by `POST /api/oabc/backup/settings` and read by settings/status;
     the UI uses it instead of page-session state. Native OS delivery remains open.
- **Installed rules upgrade/recovery API (`src/oabc-rules-store.ts`, e8207):** `inspectInstalledRules`
  reports `absent|current|upgrade-needed|recovery-needed|invalid|defaults-unavailable` with sanitized
  errors and reasons (`locked-group-digest-mismatch`, `group-digest-mismatch`, `template-digest-mismatch`,
  `template-missing`, `conflicts-mismatch`, interrupted publication); `upgradeInstalledRules` validates
  the trusted data root/rules/backup paths under the rules-store process lock, returns read-only
  `absent` for a safely missing root, recovers an interrupted journal from its verified backup first,
  writes a verified full-store backup under `<DATA_DIR>/rules-backups/<backupId>/payload/` with
  `backup-manifest.json` (custom files, empty directories, top-level manifest preserved), flushes a
  durable `rules-upgrade-transaction.json` before the first publish rename, refreshes bundled defaults
  while preserving custom/private data and settings, and rolls back with verified bytes on publish
  failure; incomplete rollback reports `RULES_ROLLBACK_FAILED` with `rollbackFailed`, opaque `backupId`
  and `rollbackFailures`. This is an offline CLI entrypoint only (`DATA_DIR=<folder> node dist/oabc-rules-store.js
  [--check|--dry-run|--apply|--restore <backupId>]`, default report-only; no HTTP route/UI yet) and `rulesApply` stays
  default OFF. It closes the old-store Group 8 template mismatch described under Item 381: the store
  is refreshed through this backup/transaction path instead of silently overwriting it.
- **Tests and registration:** `src/oabc-part-f-ui.test.ts` now has 12 focused tests (EN/TH copy,
  settings/flags, status/retention/truncation, redacted line diff including redacted/textTruncated
  lines and truncation flags, 409 `unsafe-label`/`soul-changed` copy, local bots and verified pack
  selectors with folder fallbacks, persisted Windows switch with owner password/cancel/failure/refresh,
  password clearing/non-persistence, queued post-approval status refresh, and recovery choices/diff).
  `src/oabc-ui.test.ts` keeps 101 tests and its real headless-Chrome Part F flow now verifies the
  persisted switch POST + settings.json value + refresh, the populated local bots selector, the
  rendered redacted line diff, and the verified pack selector (`GET /api/oabc/backup/packs?botId=...`)
  feeding the alternate recovery. `oabc-preview-diff.test.js` and `oabc-list-notify-routes.test.js`
  are registered in `package.json` `test:all` and dedicated `test:oabc-preview-diff` /
  `test:oabc-list-notify-routes` scripts; `test:all` now lists 50 `dist-test` files plus
  `tools/oabc-visual-cleanup.test.mjs` = **51 test files** (later integration polish adds
  `oabc-path-guard.test.js`). Focused verification: `node --test
  dist-test/oabc-ui.test.js dist-test/oabc-part-f-ui.test.js` passes **113 tests**; `oabc-preview-diff`
  + `oabc-list-notify-routes` pass 19 tests. The historical `full-run-f1-merge.log` load/timing flake in
  `oabc-foundations.test.js` (`withProcessLock` release contention, full run 1942 pass/1 fail,
  standalone 61/61) is unchanged background, not a regression from this wiring.

## หน้าหลักใหม่ (รอบ 4)

- อยู่ในรุ่น 2.1.0 (ยังไม่ออก). `/` เป็นหน้าใหม่ หน้าเดิมเปิดได้ที่ `/index.html` อีกอย่างน้อยหนึ่งรุ่น และมีลิงก์ถึงกันทั้งสองทาง. เซิร์ฟเวอร์รุ่นเก่า `createAppServer` ใน `src/server.ts` ยังส่งหน้าเดิมที่ `/`.
- หน้าใหม่มีไทยและอังกฤษ. ชื่อที่มาจากข้อมูล เช่น ชื่อบอท โปรไฟล์ แผนก และคำถามของบอท ไม่แปล. เปลี่ยนภาษาระหว่างมีงานยังไม่บันทึกไม่ได้ เพราะต้องโหลดหน้าใหม่.
- ใช้ `orca bot item list` ซึ่ง Orca ซ่อนไว้จาก help จึงอาจเปลี่ยนได้: Orca ที่ไม่รู้จักคำสั่งขึ้น `unsupported` และหน้าเว็บบอกให้ดูใน Orca.
  รูปข้อมูลอ้างจากซอร์สสาธารณะของ Orca 1.4.214. ลองกับ Orca จริงบน Windows แล้ว: รายชื่อ สถานะ โควตา ชื่อรุ่น โปรเจกต์ รายงาน และการบันทึกลำดับคนทำ. ยังไม่ได้ลอง: คำถามค้างจริง.
- คำสั่ง Orca หนึ่งคำสั่งเคยใช้ราว 0.75 วินาทีบน Windows และรันพร้อมกันแล้วไม่เร็วขึ้น เพราะตัวตรวจ reparse point เปิด PowerShell แบบ sync 3 ครั้งต่อคำสั่งและหยุดเซิร์ฟเวอร์ทั้งตัว. ตอนนี้ตรวจครบเหมือนเดิมด้วย PowerShell ครั้งเดียวต่อคำสั่งแบบไม่หยุดเซิร์ฟเวอร์ (`withReparseAnswers`) และอ่านบอทพร้อมกันได้ 4 ตัว; วัดใน Chrome บน Windows แล้ว: หน้าหลักขึ้นในราว 1 วินาที ครบใน 3 วินาที และ `/api/health` ไม่ค้าง. คำสั่งยังมีต้นทุน จึงรวมการอ่านรายชื่อบอทที่ซ้ำ (`shareBotList`) อ่านทีมทีละรอบ และอ่านงานของบอทเองทุก 60 วินาที. งานของบอทและรายงานใช้ 1 คำสั่งต่อบอท จึงทยอยขึ้นทีละตัว (`?now=1`, `pending`) และระหว่างอ่านใหม่จะแสดงของเดิมที่เก่าไม่เกิน 30 นาทีพร้อมเวลาที่อ่าน.
- **หน้าเดิมบันทึกโปรไฟล์ไม่ได้เมื่อมีรุ่นที่ไม่อยู่ในคำศัพท์สาธารณะ:** `/api/state` ส่งรุ่นนั้นเป็น `model_<hash>`
  หน้าเดิมซ่อนจากตัวเลือก และ route บันทึกปฏิเสธ placeholder (`400`) จึงแก้อะไรในโปรไฟล์นั้นจากหน้าเดิมไม่ได้.
  หน้าใหม่แก้ด้วย `GET /api/oabc/names`; หน้าเดิมยังไม่ได้แก้ และบนมือถือยังเป็นเหมือนเดิม.
- ยังทำไม่ได้ และหน้าเว็บบอกตามจริง: เลือกโปรไฟล์แยกตามโปรเจกต์, ดูว่าแต่ละครั้งแก้อะไรไปบ้างหรือย้อนกลับจากประวัติ, แก้ทักษะหรือความจำของบอท, แก้ทีมจากมือถือ.
- รายงานอ่านงานที่ปิดแล้วไม่เกิน 30 เรื่องต่อบอทและ 200 เรื่องรวม.
- หน้าจอตรวจใน Chromium บน Linux ด้วยข้อมูลสมมติ และเปิดดูทุกหน้าของรอบ 2 ใน Chrome บน Windows แล้ว ยังไม่ได้ตรวจใน WebView2, Safari, Firefox หรือมือถือจริง.
- รอบ 3 ตรวจใน Chromium บน Linux กับ Tailscale จำลองเท่านั้น: ยังไม่ได้ลองประตูจริง (Tailscale/Cloudflare) จับคู่กับมือถือจริง หรือปุ่มเลือกไฟล์ในหน้าต่าง Windows.
  รุ่นทดลองที่ตั้ง `ORCA_CONSOLE_REMOTE_ACCESS=fake` เปิดให้มือถือเข้าไม่ได้.
- หน้าตั้งค่าใหม่แสดงเกณฑ์โควตาแบบอ่านอย่างเดียว และไม่มีสำรองอัตโนมัติ กู้คืน หรือกฎของบอท เพราะ flag ของแอปยังปิด. ไม่มีหน้าแจ้งเตือน Windows เพราะยังไม่มีตัวส่งจริง.
- มือถือเห็นชื่อบอท สถานะ จำนวนเรื่องที่รอ และโควตา แต่ไม่เห็นข้อความคำถาม ทีม โปรเจกต์ และรายงาน.
- รอบ 4 เปิดดูทุกหน้าใน Chrome บน Windows แล้วทั้งไทยและอังกฤษ: ไอคอนใหม่ยังไม่ได้ดูในตัวติดตั้ง แถบงาน และมุมจอของ Windows และยังไม่ได้เปิดหน้าใหม่ในหน้าต่างแอป (WebView2).
- คำเตือนทางเข้าจากมือถือที่หน้าหลักและการ์ดควรดูอ่านจาก `/api/state` ตอนเปิดหน้า ทุก 10 นาที และเมื่อกลับมาที่แท็บ จึงอาจช้ากว่าของจริงได้ถึง 10 นาที.
- ข้อมูลล่าสุดที่โชว์ตอน Orca ปิดจำในหน่วยความจำเท่านั้น: ปิดแล้วเปิด OABC ใหม่ตอน Orca ยังปิดจะไม่มีให้ดู. ตัวเลขโควตาเก่าหายเมื่อโหลดหน้าใหม่.
- กล่องค้นหา (`next/find.js`) ไม่ค้นเนื้อหาในรายงานหรือประวัติ และจากมือถือค้นได้เฉพาะหน้าที่มือถือดูได้. ตรวจใน Chromium บน Linux เท่านั้น ยังไม่ได้ลองกับคีย์บอร์ดของมือถือจริง.
- โลโก้ตัวเต็มของหน้าเดิม (`OABC-logo-{light,dark}`) ยังเป็นโลโก้เดิม.
- 2.1.0 พักการจับคู่มือถือในหน้าเว็บไว้จนกว่าจะมีแอป Android: ไม่มีปุ่มเปิดทางเข้าหรือจับคู่ใหม่ แต่ยังเตือนและปิดทางเข้าที่เปิดค้าง และถอดเครื่องเดิมได้. API ฝั่งเซิร์ฟเวอร์ยังอยู่.
- อัปเดตในแอป: `cargo test` และตัวซ้อมผ่านบน Windows แล้ว ยังไม่ได้ลองกับตัวติดตั้งที่เซ็นจริง.
- `tools/h1-webview-evidence.mjs` และ `tools/h1-webview-write-evidence.mjs` เปลี่ยนให้เปิด `/index.html` แล้ว แต่ยังไม่ได้รันซ้ำ เพราะต้องใช้ WebView2.

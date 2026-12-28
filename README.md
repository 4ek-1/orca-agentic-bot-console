# Orca Console

Orca Console คือหน้าจัดการทีมเอเจนต์ (profiles, แผนก, ค่าย/โมเดล, โควตา และ Auto-pick) ที่รันบนคอมของผู้ใช้เอง
มีทั้งหน้าเว็บและโปรแกรม Windows (Tauri) พร้อมระบบจับคู่มือถือและช่องทางเข้าถึงระยะไกล 4 โหมด
โดยข้อมูลทั้งหมดเก็บไว้ในเครื่อง ไม่มีเซิร์ฟเวอร์ภายนอก

## ขอบเขตแพลตฟอร์มของรุ่นนี้

**รุ่นนี้รองรับเฉพาะ Windows เท่านั้น** — โปรแกรมเดสก์ท็อป Windows (Tauri/WebView2) และหน้าเว็บที่รันบน Windows เครื่องเดียวกัน.
**Linux และ Android ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้**. ข้อความในเอกสารที่อธิบายเส้นทางโค้ด
`O_TMPFILE`/`linkat` หรือพฤติกรรมบน Linux/Android เป็นเพียงสัญญาของโค้ด ไม่ใช่หลักฐานว่าแพลตฟอร์ม
เหล่านั้นผ่านการทดสอบหรือพร้อมใช้งาน; ห้ามตีความว่า Linux/Android ผ่านในรุ่นนี้.

> **คำเตือนสำคัญเกี่ยวกับรุ่น v1 (`web-v1`):** รุ่นเดิม `web-v1` ผูกพอร์ต `0.0.0.0` ผ่าน HTTP เปล่าและ **ยกเลิกการใช้งานแล้ว (Deprecated)** — **ห้ามเปิดใช้งาน `web-v1` ออกสู่เครือข่าย LAN หรืออินเทอร์เน็ตเด็ดขาด** ให้ใช้รุ่น v2.0.0 ขึ้นไปเท่านั้น (ดูประกาศใน [docs/release/web-v1-deprecation.md](docs/release/web-v1-deprecation.md))

## เอกสารสำหรับผู้พัฒนาต่อ

- [docs/HANDBOOK.md](docs/HANDBOOK.md) — ดัชนีคู่มือระบบจริง (แยกหัวข้อใน [docs/handbook/](docs/handbook/): architecture, security, setup-run-test-build, release, changing-features, known-issues)
- [.agents/skills/orca-console/SKILL.md](.agents/skills/orca-console/SKILL.md) — AI skill สำหรับทำงานใน repo นี้
- [AGENTS.md](AGENTS.md) — กติกาบังคับ: ทุกการแก้โค้ดต้องอัปเดตหัวข้อใน `docs/handbook/` + ดัชนี และ skill เมื่อข้อมูลเดิมผิด

## สิ่งที่ต้องมี

- **Node.js >= 22 LTS** ดาวน์โหลดจาก <https://nodejs.org/>
- **Windows 10/11 เท่านั้น** สำหรับรุ่นนี้ (โปรแกรมเดสก์ท็อปต้องมี Rust + Tauri CLI เฉพาะตอนพัฒนา/สร้างตัวติดตั้ง)
- Linux และ Android ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้
- ไม่ต้องติดตั้งอะไรเพิ่มสำหรับหน้าเว็บที่รันบน Windows

## รันหน้าเว็บ (Web)

```sh
npm install
npm start
```

เปิด <http://127.0.0.1:3000> บนคอมเครื่องเดียวกัน เซิร์ฟเวอร์ฟังเฉพาะ `127.0.0.1` เสมอ
(ไม่ bind `0.0.0.0` และไม่เปิดพอร์ตออก LAN โดยตรง) การเข้าถึงจากมือถือให้ใช้ช่องทางระยะไกลด้านล่าง

**OABC P3 local opt-in (item 403):** ถ้าต้องการทดสอบ P3 บนเครื่องนี้ เปิดได้ผ่าน environment ตอนเริ่ม
`src/server.ts` เท่านั้น (PowerShell):

```powershell
$env:OABC_ENABLE_P3_LOCAL = '1'
npm start
```

แล้วเปิด <http://127.0.0.1:3000> (หรือพอร์ต `PORT` ที่ตั้งไว้) — เปิดเฉพาะ `brokerInvoke`, `backupRun`,
`backupRestore`, `backupPurge`, `schedulerBackup`, `profileActivate`, `quotaPolicyWrite`, `rulesApply`
โดยคง `updateInstall`, `gitManagedCleanup`, `projectScaffold` เป็น OFF และค่า unset/อื่น ๆ (`'0'`, `'true'`,
`'1 '`) ทำให้ทั้ง 11 flags ยัง OFF; ปิดด้วย `Remove-Item Env:OABC_ENABLE_P3_LOCAL`.

**Swap helper สำหรับ write/restore ในโหมด P3 local (item 412):** helper ต้องมี SHA-256 pin
ที่ตรงกับไบนารีจริงก่อนใช้งาน: ตั้ง `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` (64 hex) หรือมีไฟล์
`oabc-swap-helper-pin.json` ที่ app root (หรือชี้ด้วย `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE`)
โดยสร้าง/อัปเดต manifest หลัง build helper ด้วย
`node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe` (หรือ path ของ
helper; `--check` ใช้ตรวจโดยไม่แก้ไฟล์). manifest ที่สร้างเป็นไฟล์ build artifact ในเครื่อง (ถูก
`.gitignore` ไม่ commit) และ release build ของ Tauri (`scripts/tauri-build.mjs`) จะรันสคริปต์เดียวกันผ่าน
`beforeBundleCommand` แล้ว bundle เป็น `server/oabc-swap-helper-pin.json` (desktop shell ตั้ง
`ORCA_CONSOLE_OABC_SWAP_HELPER` เป็น executable ของตัวเอง จึงตรวจ pin ตรงกัน). launcher ส่ง
`--no-binary-patching` ให้ Tauri CLI ทุกครั้ง เพื่อไม่ให้ bundler เขียน bundle-type marker ทับ
executable หลัง `beforeBundleCommand` — ไฟล์ที่ bundle จึงตรงกับ SHA-256 pin ทุกไบต์; ถ้ามีการตั้ง
Authenticode signing (`bundle.windows.certificateThumbprint`/`signCommand` — ใน `tauri.conf.json`, `tauri.windows.conf.json` หรือ CLI `--config`/`-c` รวมถึงไฟล์ที่ชี้ไป) launcher จะหยุดแบบ
fail-closed เพราะการเซ็นจะเปลี่ยน executable หลัง hook เช่นกัน (ถ้าจะเปิด signing ภายหลัง ต้องสร้าง
pin หลังเซ็นเท่านั้น). ถ้ายังไม่มี manifest
`src-tauri/build.rs` จะสร้าง placeholder `helpers: []` (fail-closed เป็น `helper-unverified`)
เพื่อให้ `cargo test`/`cargo build` ตรวจ resource path ได้. เมื่อเริ่มด้วย
`OABC_ENABLE_P3_LOCAL=1` และไม่ได้ตั้ง `ORCA_CONSOLE_OABC_SWAP_HELPER` ระบบจะ auto-resolve
โดยตรวจ `src-tauri/target/release/orca-console.exe` ก่อน `src-tauri/target/debug/orca-console.exe`
(ต้องเป็น regular non-symlink executable) และเลือก candidate แรกที่ผ่านทั้ง path validation และ
pin verification โดยข้าม release ที่ไม่มี pin/ไม่ตรง pin หาก debug ตรง pin; ดังนั้นก่อนทดสอบ
confirm-write/restore ให้ build `src-tauri/` ด้วย `cargo build --release` หรือ `cargo build`
แล้วรัน pin script กับ helper นั้น. ถ้าไม่พบ/ไม่ปลอดภัย/รันไม่ได้/ไม่มี pin หรือ pin ไม่ตรง/
หรือผ่าน path validation แต่ไม่ตอบ protocol probe confirm-write และ recovery จะหยุดแบบ
fail-closed ด้วย `409 SWAP_HELPER_UNAVAILABLE` (`reason`: `helper-missing`/`helper-unsafe`/
`helper-not-runnable`/`helper-unverified`/`helper-unresponsive`) ก่อนสร้าง marker หรือ checkpoint. การส่ง
`folder: null` ชัดเจนผ่าน `POST /api/oabc/backup/settings` (ที่ระดับบนสุดหรือใน `settings`
envelope; `backup` object หรือคีย์ `backup.folder` จะถูกปฏิเสธเป็น unknown backup setting)
จะล้างโฟลเดอร์ที่เก็บไว้และบังคับ `enabled: false` แม้จะส่ง `enabled: true` มาด้วย แล้วตอบ `200`
(ข้อยกเว้นที่ตั้งใจของสัญญา route; ดู `docs/handbook/architecture.md`).

**ถ้ายังมีข้อมูล v1 และต้อง migrate ด้วย `npm start` แบบ standalone:** ตั้ง
`ORCA_CONSOLE_NATIVE_STAGER` ให้ชี้ไปยัง Orca Console executable ที่ build แล้ว (เช่น
`src-tauri/target/release/orca-console.exe`) ก่อนเริ่ม เพราะ backup ก่อน migration สร้างผ่าน
entry point `--stage-pre-v2-backup` ของ executable นั้นเท่านั้น (PowerShell:
`$env:ORCA_CONSOLE_NATIVE_STAGER = (Resolve-Path 'src-tauri\target\release\orca-console.exe')`).
ถ้าไม่ตั้ง ระบบหยุดแบบ fail-closed ด้วย `NATIVE_STAGER_UNAVAILABLE` ก่อนสร้าง backup หรือแก้ไฟล์เดิม;
ข้อมูลที่เป็น v2 แล้วเริ่มได้ตามปกติ. Backup เผยแพร่เป็นรายไฟล์ ไม่ได้ rollback ทั้งชุด และไม่แทนที่
ชื่อไฟล์ที่เผยแพร่แล้ว (ถ้าชนชื่อจะหยุดโดย backup เดิมยังอยู่ครบ) จึงอาจเหลือโฟลเดอร์
`backups/pre-v2-*` ที่ว่างหรือมีบางไฟล์ (หรือ `.tmp` ค้าง) เมื่อล้มเหลว แต่จะไม่ถูกนับเป็น backup
ที่สมบูรณ์และไฟล์ legacy ยังเหมือนเดิม. เส้นทาง Linux/Android ที่อธิบายในเอกสาร (ต้องมี filesystem
ที่รองรับ `O_TMPFILE` และ procfs ที่เข้าถึง `/proc/self/fd/<fd>` ได้; POSIX อื่นหยุดแบบ fail-closed)
**ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้**; ไม่มีหลักฐานว่าเส้นทางเหล่านั้นผ่าน. เมื่อลองใหม่มักได้
โฟลเดอร์ dated ชื่อใหม่ แต่ไม่ได้การันตีความไม่ซ้ำจาก timestamp อย่างเดียว.

รันเทสต์ทั้งหมด (app, store, adapters, server-v2):

```sh
npm test
# หรือ
npm run test:all
```

## หน้า Home แบบ OABC (P2 chunk 1)

หลังเข้าสู่ระบบ หน้าหลักใช้เปลือกแอปใหม่ตามแบบที่เจ้าของรับรอง (rail ด้านซ้าย, ช่องค้นหา
`Ctrl+K`, ปุ่มสลับ EN/TH และ light/dark/system) โดยมี:

- **Needs you** แบบอ่านอย่างเดียว: แสดงหมายเลขรายการ หัวข้อ คำถาม และตัวเลือก พร้อมปุ่ม
  **Open in Orca** (ยังไม่เปิด deep link หรือ external navigation ในรอบนี้),
  **Copy item number** (มี fallback คัดลอกด้วย textarea เมื่อ clipboard ใช้ไม่ได้) และ
  **Answer in app — Coming soon** ที่ปิดใช้งาน
- แผง Provider quota, Bot status และ Latest backup สำหรับเลย์เอาต์ตามแบบ
- Projects มี search/selection/detail จาก **ข้อมูลตัวอย่างแบบอ่านอย่างเดียว**; Bots มี list/detail
  และ read-only tabs โดยแท็บ Backup & Restore แสดงการ์ด **Restore · Coming soon** ที่ปิดใช้งานแยกต่างหาก
  พร้อมข้อความว่าการกู้คืนยังใช้ไม่ได้ใน P2 และจะมาในอัปเดตเนทีฟภายหลัง; Tools แสดงรายการตัวอย่าง;
  Settings มีหมวด General, Models & Quota, Backup,
  Notifications และ Advanced พร้อมค่า preview, notification draft ที่ไม่บันทึก และข้อความทดสอบ
  แบบทั่วไปที่จำลอง backup failure/quota stop พร้อม dedup ในหน้านี้. Advanced > Access แสดงโหมด
  Off, Tailscale Serve, Tailscale Funnel และ Cloudflare Named Tunnel + Access พร้อมสถานะปัจจุบัน
  โหมดที่ต้องการ ปุ่มตรวจสอบสถานะ และคำแนะนำเมื่อเกิดข้อผิดพลาด; การเปลี่ยนโหมดทำได้เฉพาะบนพีซี
  เจ้าของผ่าน route เดิม และการเปิดโหมดสาธารณะ (Tailscale Funnel / Cloudflare Named Tunnel)
  ต้องยืนยันรหัสผ่านเจ้าของใหม่ทุกครั้ง: ทั้ง OABC และคอนโซลเดิมถามรหัสผ่านเฉพาะคำสั่งนั้นและไม่เก็บค่าไว้
  ฟอร์ม Settings เดิมมีช่องรหัสผ่านเจ้าของสำหรับแก้ `coordinatorProvider` และไฟล์แหล่งข้อมูล โดยล้างค่าจากหน้าเว็บหลังบันทึกหรือเมื่อถูกตอบ `401`; รายการค่ายแสดงชื่อจริงของค่ายสาธารณะจากรายการคงที่ของเซิร์ฟเวอร์ (เช่น Antigravity, OpenAI Codex, OpenCode Go) โดยไม่สะท้อนชื่อจากแค็ตตาล็อกภายนอก และค่ายที่ไม่รู้จักแสดงเป็น `Provider (provider_<sha8>)` เพื่อแยกความต่างได้โดยไม่เปิดเผยคีย์
  และเมื่อเปิดคอนโซลเดิมจาก OABC ระบบจะซิงก์ภาษา EN/TH ให้ตรงกัน; หน้า Models & Quota ของ OABC อ่านเกณฑ์ Reserve/Stop จาก `quota-policy` แบบสด
  Home/Provider quota แสดงค่าเปอร์เซ็นต์โควตาสดและอัปเดตเองเมื่อไฟล์ readings ของ Sunday เปลี่ยน (ไม่ต้องรีสตาร์ต); Home แสดงชื่อโปรไฟล์ที่ใช้งานและชื่อบอทจริง (รวมบอทที่ยังไม่ผูกแผนก) เฉพาะเจ้าของที่ลงชื่อเข้าใช้บนพีซี ส่วนมุมมองระยะไกล/proxy ยังคงเป็นชื่อแทนแบบ opaque ทั้งใน snapshot และ `/api/state` และไฟล์สำรองที่ส่งออกทุกครั้ง (รวมถึงที่ส่งออกบนพีซี) ก็ใช้ชื่อแทนและรหัสโปรไฟล์แบบ opaque ทุกเส้นทาง (ทั้งบนพีซีและระยะไกล) เพื่อไม่ให้ไฟล์พกพามีชื่อจริงหรือ UUID ของโปรไฟล์ โดยไฟล์ที่ส่งออกจากพีซียังคงมี source paths ตามที่คู่มือระบุ; Settings แบบอ่านอย่างเดียวจากระยะไกลแสดงชื่อค่ายที่อ่านได้จากรายการคงที่เดียวกัน ไม่ใช่คีย์ดิบ
  หน้าล็อกอิน กล่องยืนยันการออกจากระบบทุกเซสชันรหัสผ่าน และตัวอย่าง Auto-pick ของคอนโซลเดิมแสดง EN/TH ตามภาษาที่เลือก
  และรายการ Agent/Model จะเลือกได้เฉพาะตัวเลือกที่ระบบฉายมาให้เท่านั้น — ค่าที่เป็น display-only จะถูกปฏิเสธพร้อมข้อความในหน้าโปรไฟล์ก่อนบันทึก
  ส่วนแอปมือถือและหลายเครื่องยังเป็น Coming soon. Help แสดงตัวอย่างรายงานที่ประกอบจาก
  allowlist คงที่และตัวเลือกข้อมูลเสริม พร้อมตัวอย่าง URL ไปยังปลายทาง GitHub ที่วางแผนไว้และ
  ขนาด UTF-8 หลัง percent-encode เทียบกับเพดาน 2,000 bytes; คัดลอกหรือเปิดหน้าตรวจทานในเครื่องได้
  แต่การนำทางไป GitHub และการส่งจากแอปยังปิดไว้จนยืนยันปลายทางจริง. History/Reports แสดงตัวอย่าง timeline, revision diff และรายงานคลังในเครื่อง
  จาก fixture แบบอ่านอย่างเดียว; Revert และ Open in Orca ยัง disabled. คอนโซลเดิมยังมี Tailscale,
  การจับคู่มือถือ, setup และการตั้งค่าครบตามเดิม.

ข้อมูล Home ในรอบนี้เป็น **fixture สังเคราะห์** (`public/oabc-home-preview.json`) ที่ผ่าน
schema validation ฝั่งเบราว์เซอร์ ไม่มีการเรียก Orca แบบสด ไม่มีการเขียนข้อมูล และไม่แตะ
`console-data` หรือ bot home; ธีม/ภาษาจัดเก็บในเบราว์เซอร์เครื่องนี้เท่านั้น

**Local-only UI focus (item 412 chunk q3):** OABC Home/Settings/Tools ชี้ตรงไปยังพื้นที่ทำงานจริง
Backup Settings & Bot Rules ในคอนโซลปัจจุบันด้วยปุ่ม `open-backup-workspace` (Home, Settings > Backup,
Tools และแถบ signpost ด้านล่าง Settings); ไม่มีข้อความ “Save is disabled in this P2 preview” หรือ
`2.1.0-demo` อีกต่อไป. Help อ่านเวอร์ชันจริงจาก health ของเซิร์ฟเวอร์ (fallback `unknown`) และแสดง
draft ภาษาไทยเมื่อเลือก TH. ส่วน Tailscale/Cloudflare/remote mobile ใน Settings > Advanced ถูกพับไว้ใน
hidden state พร้อมโน้ตว่าเลื่อนไป item 411 โดยไม่ลบ route หรือโค้ดหลังบ้าน. ภาษา EN/TH ใช้คีย์หลัก
`oabc-lang` ร่วมกับ `orca-legacy-lang` และอัปเดต `<html lang>` ทันทีเมื่อสลับภาษา; fresh browser
เริ่มต้นภาษาไทยให้ตรงกับคอนโซลเดิม. การขอ snapshot รอจนกว่าหน้าจอหลักจะแสดงหลังล็อกอิน และ `#home`
กลับสู่ OABC Home ได้จากคอนโซลเดิม. สถานะ backup/quota/`unknown` ใน Home ภาษาไทยแปลเป็นไทยแล้ว
(ค่า EN คงเดิม).

## OABC Backup UI (Part F, item 389)

หน้าตั้งค่าของคอนโซลเดิม (`Settings` → ส่วน Backup) เชื่อมกับ backend routes ของ OABC backup แล้ว
โดย feature flags ของ OABC ทั้ง 11 ตัวยัง **default OFF** (เจ้าของต้องเปิดเองหลังผ่านการพิสูจน์บนเครื่องจริง):

- **ตั้งค่าสำรองข้อมูล:** เปิด/ปิดตารางสำรอง, เวลาท้องถิ่น (ค่าเริ่มต้น `03:00`), รายวัน (ค่าเริ่มต้น)
  หรือรายสัปดาห์วันจันทร์, จำนวนวันเก็บ (ค่าเริ่มต้น 14) และโฟลเดอร์ปลายทาง พร้อมแสดงคำปฏิเสธชัดเจน
  เมื่อโฟลเดอร์อยู่ใน Git checkout หรือไม่ผ่านการตรวจสอบ; เตือนเมื่ออยู่ดิสก์เดียวกับบอท และถามยืนยัน
  สร้างโฟลเดอร์ใหม่เมื่อยังไม่มี โดยต้องกรอกรหัสผ่านเจ้าของเครื่อง (ล้างค่าจากหน้าเว็บทันทีและไม่เก็บไว้)
- **สถานะและ omission:** แสดงสรุปสำเร็จ/ล้มเหลว/ไม่ครบถ้วน, รายการ event ล่าสุด, สถานะกำลังทำงาน (busy),
  omission แบบชื่อไฟล์/โฟลเดอร์และเลขบรรทัดเท่านั้น (ไม่แสดงค่าที่ตรวจพบว่าเป็นความลับ) รวมถึงคำเตือนเมื่อ
  รายการถูกตัดทอน, ผล retention/cleaner และ `unresolvedPublication` แบบ opaque ID (ไม่แสดง path จริง)
  พร้อมปุ่ม **Run backup now** สำหรับ retry
- **Preview และการอนุมัติ:** แสดง diff แบบบรรทัดต่อบรรทัดที่ปิดบังข้อมูล (context/add/remove พร้อมเลขบรรทัด)
  ตามขอบเขตที่เซิร์ฟเวอร์ส่ง พร้อมสรุประดับไฟล์ (path, สถานะ, ขนาด, checksum, ไฟล์ใหม่กว่า);
  บรรทัดที่ถูกปิดบังแสดงเฉพาะเลขบรรทัด/เครื่องหมายว่าเป็นบรรทัดที่ซ่อน โดยไม่แสดงข้อความลับใด ๆ;
  แสดงคำเตือนเมื่อ diff, omission หรือ manifest ถูกตัดทอน และแปลเหตุผลที่ไม่มี line diff
  (`binary`, `unreadable`, `changed`, `too-large`, `limit`) รวมถึงข้อผิดพลาด `409 unsafe-label`/`soul-changed`
  เป็น EN/TH; omission ที่เป็นข้อความและมีสิทธิ์อนุมัติได้ผ่านรหัสผ่านเจ้าของ และหลังอนุมัติจากการ์ดสถานะ
  จะรีเฟรชสถานะให้อัตโนมัติ (คิวหลัง request เดิมโดยไม่ยิงซ้อน)
- **ตัวเลือกระบบ:** เลือกบอทในเครื่องจาก `GET /api/oabc/bots` (แสดง resolved/unresolved พร้อมเหตุผล)
  เพื่อกรอก Local bot ID ใน preview, เลือกเทมเพลตกฎของแผนกอย่างชัดเจนก่อนดูตัวอย่าง
  (`main-coordinator`, `systems`, `development`, `design`, `security`, `research`, `resources`;
  เริ่มที่ placeholder และไม่เดาเทมเพลตให้แผนก) และเลือกสำเนาสำรองที่ตรวจสอบแล้วจาก `GET /api/oabc/backup/packs`
  (แสดง complete/partial, createdAt, backupId และจำนวน/เหตุผลของรายการที่ข้าม) สำหรับ
  **Choose another verified copy**; ถ้ายังไม่ตั้งโฟลเดอร์ โฟลเดอร์ไม่ถูกต้อง/หายไป อยู่ใน Git checkout
  หรือตรวจ protected roots ไม่ได้ จะแสดงข้อความปลอดภัยตามรหัสจากเซิร์ฟเวอร์แทนการเดา
- **กู้คืน interrupted write:** แสดง marker ที่ค้างและให้เลือกครบ 3 ทาง — **Restore named copy**,
  **Choose another verified copy** (เลือกจากรายการที่ตรวจสอบแล้วหรือระบุ category/backup ID ของสำเนาในเครื่องนี้)
  และ **Keep files as they are**; ถ้า marker/สำเนาที่ระบุอ่านไม่ได้จะปิดเฉพาะ Restore named copy และยังใช้สองทางที่เหลือได้
- **สวิตช์แจ้งเตือน Windows:** ค่าเริ่มต้น **OFF** บันทึกและอ่านผ่าน `backup.notifyWindowsOnFailure`
  ใน `GET/POST /api/oabc/backup/settings` โดยต้องยืนยันรหัสผ่านเจ้าของเมื่อเปลี่ยน และค่าอยู่รอดหลังรีเฟรช;
  ยังไม่มีการส่ง toast ของ Windows แบบ native (ในหน้านี้ระบุอย่างตรงไปตรงมา)
- **การยืนยันเจ้าของสำหรับการอ่าน/preview:** การอ่าน backup settings/status, interrupted writes,
  local bots, verified packs และ write preview ต้องใช้ single-use operation grant จาก
  `POST /api/oabc/owner-reauth` ส่งผ่าน `x-oabc-reauth`; UI ถามรหัสผ่านเจ้าของครั้งเดียวต่อหน้า
  เก็บเฉพาะในหน่วยความจำ (ไม่เขียน disk/storage) และล้างเมื่อออกจากระบบ/auth loss/เปลี่ยนแท็บ

ช่องว่างฝั่ง backend เดิม 3 ข้อถูกปิดแล้วใน item 391 (merge `cf59ac75`): (1) preview routes คืน
redacted line diff แบบมีขอบเขตพร้อม `diffTruncated`/`omissionsTruncated`/`manifestTruncated` และเหตุผล
`binary`/`unreadable`/`changed`/`too-large`/`limit`, (2) เพิ่ม route `GET /api/oabc/bots` และ
`GET /api/oabc/backup/packs` พร้อม `binding.physicalHome` เป็น token `home_<64 hex>` และพาธที่แสดงได้เท่านั้น,
(3) `notifyWindowsOnFailure` ถูกบันทึกใน backup settings และสะท้อนใน `status.windowsNotificationsEnabled`.
ส่วน rules store มี API `inspectInstalledRules`/`upgradeInstalledRules` (e8207) สำหรับตรวจสถานะและอัปเกรด
defaults ที่ติดตั้งไว้อย่างปลอดภัย โดยมี verified backup ใต้ `rules-backups/<backupId>/payload/`,
durable transaction journal และรายงาน rollback/`absent` — และมี offline CLI เฉพาะเจ้าของเครื่อง
`DATA_DIR=<folder> node dist/oabc-rules-store.js [--check|--dry-run|--apply|--restore <backupId>]`
(ค่าเริ่มต้น report-only, sanitized JSON; ยังไม่มี HTTP route หรือ UI) โดย flag ทั้ง 11 ตัวยัง **default OFF**.
ข้อจำกัดที่เหลือ: native Windows toast delivery ยังไม่ผูก,
scheduler/notify ring ยังอยู่ในหน่วยความจำ, และ route ทั้งหมด 52 เส้นทาง / `test:all` 53 ไฟล์
(51 `dist-test` + `tools/oabc-visual-cleanup.test.mjs`). รายละเอียดทั้งหมดอยู่ใน `docs/handbook/known-issues.md`
และ `docs/handbook/architecture.md`.

## หน้าหลักใหม่

เปิด `http://127.0.0.1:3000/` จะเจอหน้าใหม่ หน้าหลักบอกเรื่องที่บอทรอคำตอบ สถานะบอท และโควตาที่ใช้ไป
ปุ่ม "ไปตอบใน Orca" เปิดแชตใน Orca ให้ตอบที่นั่น มีหน้าทีมบอท โปรเจกต์ ประวัติ รายงาน และตั้งค่าครบ
เลือกภาษาไทยหรืออังกฤษได้ที่ ตั้งค่า > ทั่วไป หรือที่หน้าเข้าสู่ระบบ
บนมือถือเห็นชื่อบอท สถานะ และจำนวนเรื่องที่รอ โดยไม่เห็นข้อความของบอท
หน้าเดิมยังเปิดได้ที่ `http://127.0.0.1:3000/index.html` หรือลิงก์ "หน้าเดิม" ในหน้าใหม่ และทำงานเหมือนเดิมทุกอย่าง

## นโยบาย Swarm ในหน้าตั้งค่าแผนก (P2 chunk 16)

การ์ดแผนกส่วน **Advanced → 3. Swarm Mode** แสดงนโยบาย Swarm สองภาษา (EN/TH) ครบทั้งเจ็ดข้อ
ที่เจ้าของอนุมัติ พร้อมคำอธิบายใต้ปุ่มเปิด/ปิด Swarm, ตัวนับ `maxWorkers`, สัดส่วนคนตรวจ
(`reviewerRatio`) และเกณฑ์กันโควตา (`quotaGuardMinRemainingPercent`) ข้อความอธิบายนโยบายที่
ผู้ประสานควรปฏิบัติ เช่น การแยก child worktree และ branch ต่อชิ้นงาน การ merge หลังตรวจผ่าน
และการรายงานว่าอะไรทำงานพร้อมกัน

P2 แสดงนโยบายนี้ในหน้าจอเท่านั้น **ยังไม่มีการบังคับใช้จริง** ทั้งสัดส่วนคนตรวจ เพดานโควตา
การแยก worktree และเงื่อนไข merge รวมถึงไม่มีการ dispatch งานจากหน้านี้ เมื่อปิด Swarm
ข้อความจะระบุว่าปิดอยู่และนโยบายใช้เมื่อเปิด Swarm เท่านั้น โดยไม่กล่าวอ้างว่าค่าถูกบันทึกแล้ว
การเชื่อมกับตัวสร้าง rule/template ส่วนกลางยังรออยู่ เพราะใน P2 ยังไม่มี generator ดังกล่าว

## นโยบายโควตาในหน้าตั้งค่า (P3 chunk 2)

หน้า **การตั้งค่า** แสดงรายชื่อผู้ประสานจาก Orca แบบสด (เฉพาะบอทที่ผูกกับแผนกจริงใน `departments.json` ไม่ใช่ทุกบอทใน `orca bot list`) และให้เลือกผู้ประสานหลัก (`main coordinator provider`) แทนดรอปดาวน์ค่ายผู้ประสานตัวเดียวแบบเดิม; การ์ด **นโยบายโควตา (quota-policy.json)** ให้แก้เกณฑ์ `reserve` (5 ชม./สัปดาห์), `stop` (5 ชม./สัปดาห์/เดือน), `highFiveHour`, `maxCacheAgeMinutes`, ขอบเขต `reserveFor` (ค่าเริ่มต้น `main` = ผู้ประสานหลักเท่านั้น; `allCoordinators` และ `custom` เป็นตัวเลือกขั้นสูง) และสวิตช์ Grill Me 2.1–2.4 การบันทึกทำได้เฉพาะบนเครื่องคอมหลักและต้องยืนยันรหัสผ่านเจ้าของเครื่อง; ตัวชี้วัดอายุแคช (`cacheAgeMinutes`/`latestReadingStale`) แสดงเตือนเมื่อผลอ่านเก่าเกิน `maxCacheAgeMinutes` แทนการถือว่าเป็นข้อมูลสด และกฎ 2.2 ตรวจบัญชีจริงจาก `accountMatch` ของซันเดย์/`usageMetadata` ของ CLI

ฟิลด์ที่ยังเป็นคำแนะนำและไม่ถูกบังคับโดย runtime (`autoPick.enabled`, `coordinatorFallback`, `escalationWorkers`, `returnToDesignOnFailure`, `maxWorkers`, `reviewerRatio`, `quotaGuardMinRemainingPercent`) แสดงป้าย **คำแนะนำ / Advisory** ในการ์ดแผนก ไม่แสดงเป็นค่าที่บังคับใช้แล้ว

## รันโปรแกรม Windows (Tauri)

```sh
npm install
npm run build                # ครั้งแรก/หลังแก้ src/ เพื่อให้มี dist/server.js
npm run tauri:dev            # โหมดพัฒนา
npm run tauri:build:unsigned # build ท้องถิ่น (ไม่สร้าง updater artifacts และไม่ต้องมี signing key)
npm run tauri:build          # release build (เปิด updater artifacts; ต้องมี signing key)
```

สคริปต์ `tauri:build` ตั้ง `RUSTFLAGS=--remap-path-prefix=<USERPROFILE>=/build` ให้อัตโนมัติ
เพื่อไม่ให้ path ของเจ้าของติดไปในไบนารี และจะไม่ทำงานถ้าไม่ได้ตั้ง `TAURI_SIGNING_PRIVATE_KEY`

โปรแกรม Windows ใช้ Node.js 22 ขึ้นไปจากตำแหน่งติดตั้งเริ่มต้นใน Program Files.
Windows PowerShell trust resolver ใช้ strict fallback (`GLOBALROOT` canonical root + `lstatSync` +
`realpathSync.native`) เมื่อ `require('node:ffi')` ล้มเหลวด้วย `ERR_UNKNOWN_BUILTIN_MODULE` เท่านั้น
(เช่น บน Node 22 ที่ไม่มี `node:ffi`) และจะเพิ่ม native Win32 checks (`GetSystemDirectoryW` +
`GetFileAttributesW` reparse-attribute checks ต่อ component) เฉพาะเมื่อ runtime เปิดให้ใช้ `node:ffi`
เท่านั้น; Node 26.1.0–26.8.x เพิ่ม `node:ffi` ภายใต้ flag `--experimental-ffi` (หากไม่เปิด flag
การโหลดล้มเหลวด้วย `ERR_UNKNOWN_BUILTIN_MODULE` และใช้ strict fallback) ส่วน Node 26.9.0+ เปิด
`node:ffi` เป็นค่าเริ่มต้นบน build ที่รองรับ FFI (native checks ทำงานอัตโนมัติ เว้นแต่ถูกปิดใช้งาน
อย่างชัดเจน); ข้อผิดพลาด FFI อื่นทั้งหมดนอกจาก `ERR_UNKNOWN_BUILTIN_MODULE` fail-closed.
หากไม่พบ Node หรือไฟล์เซิร์ฟเวอร์ในชุดติดตั้งไม่ครบ จะมี Dialog ภาษาไทยแจ้งวิธีแก้.
ชุดติดตั้งรวม [ประกาศลิขสิทธิ์บุคคลที่สาม](THIRD_PARTY_NOTICES.txt) ซึ่งครอบคลุม Project Nayuki (QR Code, MIT), ฟอนต์ Space Grotesk (SIL OFL 1.1) และ Rust crates ภายใต้ MPL-2.0 บน Windows (`cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext`, `selectors`).
ตัวติดตั้งเป็น per-user NSIS ที่ `%LOCALAPPDATA%\Orca Agentic Bot Console` (`productName` = `Orca Agentic Bot Console`,
identifier = `com.orca.oabc`) และติดตั้ง WebView2 Runtime ให้อัตโนมัติเมื่อเครื่องยังไม่มี. executable ที่คอมไพล์ยังชื่อ
`orca-console.exe` และข้อมูลผู้ใช้เดิมที่ `%USERPROFILE%\.orca\console-data\` ยังใช้ต่อได้โดยไม่ย้ายที่;
2.0.0 จากหน้า Release ลงทับได้เลย ส่วนรุ่นเก่าที่ยังชื่อ “Orca Console” (`com.orca.console`) เป็นคนละแอป ให้ถอนเองหลังลองตัวใหม่แล้ว ข้อมูลไม่หาย (ดู `docs/handbook/known-issues.md`).
ไอคอน Tray ปรับขนาดตาม DPI ของ Windows.

ข้อมูลของโปรแกรม Windows อยู่ที่ `%USERPROFILE%\.orca\console-data\` และจะไม่ถูกลบเมื่ออัปเดต
ส่วนโฟลเดอร์ `data/` ใช้เมื่อรันจากซอร์สในโหมด Web

### อัปเดตจากในแอป

ตั้งแต่ 2.1.0 โปรแกรมบอกเมื่อมีรุ่นใหม่ (หน้าหลักและ **ตั้งค่า**) กด **อัปเดต** หรือเมนู Tray **ตรวจอัปเดต** แล้วยืนยัน โปรแกรมจะปิด ติดตั้ง และเปิดกลับเอง
โดยข้อมูลอยู่ครบ ไม่ต้องถอนแล้วติดตั้งใหม่. ใครใช้ 2.0.0 ต้องติดตั้ง 2.1.0 ทับเองหนึ่งครั้งก่อน.
โปรแกรมที่ติดตั้งจะถาม GitHub วันละครั้งว่ามีรุ่นใหม่ไหม โดยไม่ส่งข้อมูลของคุณ ปิดได้โดยตั้ง `ORCA_CONSOLE_ENABLE_NATIVE_UPDATER=0`.

## ช่องทางเข้าถึงระยะไกล 4 โหมด

> **พักไว้ใน 2.1.0:** หน้าเว็บไม่มีปุ่มเปิดทางเข้าหรือจับคู่มือถือใหม่ จนกว่าจะมีแอป Android. ถ้าเคยเปิดหรือจับคู่ไว้ ยังปิดและถอดเครื่องได้จากหน้าตั้งค่า.
> สองหัวข้อนี้อธิบายระบบที่ยังอยู่ในโค้ด.

เลือกได้จากหน้า **การตั้งค่า** บนคอมหลักเท่านั้น (มือถือดูสถานะได้แต่เปลี่ยนโหมดไม่ได้):

1. **Tailscale Funnel (ค่าเริ่มต้นที่แนะนำ)** — เปิดลิงก์ HTTPS สาธารณะผ่าน Tailscale โดยไม่ต้องติดตั้ง VPN บนมือถือ
2. **Tailscale Serve (ส่วนตัว)** — เปิดเฉพาะใน tailnet ของเจ้าของ ต้องล็อกอิน Tailscale ก่อนเข้าถึง
3. **Cloudflare Tunnel (Named Tunnel + Access)** — ใช้โดเมนส่วนตัว เปิด Protect with Access ใน connector ให้ตรวจ
   audience ของ Access app และบังคับ HTTPS ที่ edge. ส่ง Host ของโดเมนเดิมถึง Orca Console.
   [Cloudflare origin parameters](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access)
4. **ปิด (เฉพาะคอมหลัก)** — ปิดประตูระยะไกลและปฏิเสธคำขอผ่าน proxy

แอปจะปิดประตูเดิมและยืนยันว่าปิดจริงก่อนเปิดประตูใหม่เสมอ หากตรวจสถานะประตูไม่ได้จะไม่รายงานว่าปิดแล้ว
และไม่เปิดประตูใหม่

## จับคู่มือถือ (Phone Pairing)

1. บนคอมหลัก เปิด **การตั้งค่า → จับคู่มือถือ** แล้วสแกน QR หรือคัดลอกรหัสจับคู่
2. รหัสมีอายุ 10 นาที ใช้ได้ครั้งเดียว และเก็บเฉพาะ hash บนเครื่อง
3. มือถือที่จับคู่จะได้ per-device pass (เก็บเฉพาะ SHA-256 hash ใน `devices.json`). การออกจากระบบเพิกถอน pass ทันที.
4. คอมหลักเพิกถอนอุปกรณ์รายเครื่องหรือทั้งหมดได้. มือถือที่ใช้ per-device pass เพิกถอนเครื่องของตนเองได้.
5. ใช้รหัสผ่านสำรองพร้อมตัวเลือก "จำ 30 วัน" ได้เช่นกัน
6. การออกจากระบบทุกเซสชันรหัสผ่านหรือทุกอุปกรณ์ทำได้บนคอมหลักเท่านั้น และต้องกรอกรหัสผ่านปัจจุบัน
   เพื่อยืนยันเจ้าของทุกครั้ง; การออกจากระบบเฉพาะเซสชันของตนเองยังทำได้โดยไม่ต้องกรอกรหัสผ่าน

เมื่อเปลี่ยนรหัสผ่านพร้อมตัวเลือก "ออกจากระบบทุกเครื่องที่จับคู่ไว้ด้วย" การเปลี่ยนแปลงจะเป็นแบบ
all-or-nothing: ถ้าขั้นใดล้มเหลว ระบบจะกู้รหัสผ่านเดิมและรายการอุปกรณ์ที่ยังไม่ถูกเพิกถอนคืน
ตัวเลือกนี้ยังออกจากระบบทุกเครื่อง**รวมเครื่องที่กำลังใช้งานอยู่** และนำกลับไปที่หน้าเข้าสู่ระบบ
โดยไม่มีการออกเซสชันใหม่และไม่ส่ง token คืนใน response

## ความปลอดภัยและข้อมูล

- เซิร์ฟเวอร์ฟังเฉพาะ `127.0.0.1`; endpoint ทั้งหมดต้องล็อกอิน ยกเว้นหน้าล็อกอิน,
  `GET /api/auth-state`, `POST /api/login` และ `POST /api/pairing/redeem`
- ตัวเลือก **“ต้องใช้รหัสผ่านเมื่อเปิดบนเครื่องคอมหลัก”** เปิดเป็นค่าเริ่มต้น (`ON`) — เจ้าของเลือกปิดได้เฉพาะบนคอมหลักเมื่อมีรหัสผ่านอยู่แล้วและยืนยันรหัสผ่านปัจจุบัน (ส่วนมือถือและช่องทางระยะไกลบังคับยืนยันตัวตนเสมอ และ Gate 0–3 ยังทำงานครบ 100%)
- **รีเซ็ตรหัสผ่านบนเครื่องคอมหลักเท่านั้น:** ไม่มี HTTP endpoint หรือคำสั่งจากหน้าเว็บสำหรับรีเซ็ตรหัสผ่าน ทำได้เฉพาะผ่านเมนู System Tray **“รีเซ็ตรหัสผ่าน…”** หลัง backend startup สำเร็จ (ถ้าเริ่มไม่สำเร็จจะแจ้งให้รอ; หากการรีสตาร์ตหลังรีเซ็ตล้มเหลว เจ้าของกดเมนูเดิมเพื่อลองใหม่ได้โดยไม่ต้องปิดเปิดแอป และการกดซ้ำระหว่างงานจะไม่เปิดข้อความผิดสถานะ; รุ่น Windows จะหยุดและรีสตาร์ตเซิร์ฟเวอร์บนพอร์ตเดิมให้อัตโนมัติ) หรือคำสั่ง `npm run reset-password` ใน Terminal (รุ่น Web — ต้องหยุดเซิร์ฟเวอร์ก่อนรัน มิฉะนั้นจะออกด้วย exit code `6`) — การรีเซ็ตจะยืนยันล้างเซสชันรหัสผ่านและรหัสจับคู่ที่ค้างอยู่ทั้งหมด คืนค่าบังคับรหัสผ่านบนคอมหลัก และ **คงอุปกรณ์มือถือที่จับคู่ไว้ตามเดิม** (หากเกิดข้อผิดพลาดระหว่างเขียนไฟล์จะย้อนกลับและรายงานผลตามจริง)
- Windows server start, settings saves and offline reset coordinate through OS-held local pipes tied to the canonical data folder. A legacy live PID is reclaimed only when its process start is later than both the lock file time and its recorded timestamp; if that time cannot be read, ownership is refused. For ordinary settings contention, wait and retry; if `settings.lock` is malformed or its owner cannot be proved, stop Orca and all backends, confirm none is running, then remove only `settings.lock`. If another lock file is malformed, remove only that named file after the same check. Lock publication needs same-directory hard-link support, so use a local NTFS data folder.
- `/api/setup`, `/api/auth/pc-policy`, การสร้างรหัสจับคู่ และการสลับโหมดระยะไกล ใช้ได้เฉพาะ direct loopback บนคอมหลัก
- มี rate limiting, progressive delay และ temporary lockout ทั้งบนล็อกอิน, แลกรหัสจับคู่, เปลี่ยนรหัสผ่าน และการปิดรหัสผ่านบนคอมหลัก
- Cookie เป็น `HttpOnly; SameSite=Strict` และเป็น `Secure` เมื่อเข้าผ่าน HTTPS
- อ่านไฟล์ภายนอกได้เฉพาะ path ที่อนุญาต (ปฏิเสธ UNC, device path และ symlink escape)

ข้อมูลผู้ใช้:

- Web จากซอร์ส: `data/` (ไม่ถูกติดตามด้วย Git)
- โปรแกรม Windows: `%USERPROFILE%\.orca\console-data\`
- ไฟล์สำคัญ: `settings.json`, `profiles/`, `active-profile.json`, `sessions.json`, `devices.json`, `security-audit.jsonl`

ไฟล์สำรองตัด `sessions.json`, `devices.json` และ `security-audit.jsonl` ออก. การนำเข้าไฟล์สำรองคงรหัสผ่าน โหมดประตูระยะไกล และนโยบายรหัสผ่านบนคอมหลักของเครื่องนี้ไว้เสมอ. เส้นทางแหล่งข้อมูลแสดงและแก้ไขได้บนคอมหลัก
และจะถูกตัดออกจาก state และไฟล์สำรองที่เปิดจากระยะไกล.

**พฤติกรรม stale-write ของตัวแก้ไขโปรไฟล์ (item 283 G1+G2):** ตัวแก้ไขโปรไฟล์ที่มากับแอป (`public/**`) ใช้ reducer กลางตัวเดียว (`public/components/profile-editor-state.js`) เป็นเจ้าของฉบับร่าง, คู่ base/selection, notice และ ticket ทั้งหมด. ทุกคำขอจับ ticket ตอนเริ่มคำขอและใช้คำตอบภายใต้ ticket นั้นเท่านั้น; ไม่มีคิวคำสั่ง, lineage หรือ stash แยกอีก. ปุ่ม Save/Activate/Delete/Load latest/สร้างฉบับร่างที่กำลังทำงานอยู่จะตอบ BUSY (ไม่ต่อคิว) ส่วน comparison หรือ Load latest ที่ค้างอยู่จะตอบ CHECKING สำหรับ Save, Activate ที่สะอาด และ Delete. ถ้ามีแท็บหรือเครื่องอื่นแก้ไขก่อน หน้าเว็บเก็บฉบับร่างไว้ แจ้ง EN/TH ว่าข้อมูลถูกแก้จากที่อื่น พร้อมเทียบชื่อ รายการบล็อกทั้งชุด (พร้อมเหตุผล) ค่าแผนกที่เปลี่ยนจริง และชื่อโปรไฟล์ที่ใช้งาน; “โหลดค่าล่าสุด” ใช้ค่าที่ตรวจแล้ว และ “เก็บฉบับร่างของฉัน” ต้องยืนยันเขียนทับอีกขั้นก่อนส่ง reviewed snapshot. หลังเซิร์ฟเวอร์รีสตาร์ตใช้ขั้นตอนเดียวกัน. การ Activate โปรไฟล์ที่สะอาดส่ง revision ที่เห็นโดยไม่ Save ก่อน; หลังลบโปรไฟล์ที่ใช้งานอยู่ selection จะเป็น Unknown จนกว่าจะอ่านใหม่หรือ reload ที่สะอาดและมีสิทธิ์. การลบที่ไม่ได้ลบ active profile ไม่เปลี่ยน selection ที่แสดงอยู่.

รอบแก้ไขที่สองของ G2 ทำให้การลบปลอดภัยขึ้นอีก: ปุ่ม “ลบ” ใช้ revision ของโปรไฟล์ที่ตัวแก้ไข نمایش/ยืนยันอยู่ ไม่ใช่รายการโปรไฟล์ที่ Settings เพิ่งรีเฟรช ดังนั้นการรีเฟรชรายการระหว่าง conflict จะได้ `409` และไม่ลบเวอร์ชันใหม่ที่คุณไม่เคยเห็น; จะลบได้ก็ต่อเมื่อเลือก “เก็บฉบับร่าง” แล้วยืนยันขั้นเขียนทับเท่านั้น. ถ้ากด “โหลดค่าล่าสุด” แล้วแก้ฉบับร่างหรือเลือกเก็บฉบับร่างระหว่างรอคำตอบ ผลที่มาช้าจะถูกทิ้งทั้งก้อน (ไม่แทนที่ฉบับร่าง ไม่ปิด notice) และปุ่ม “บันทึกการแก้ไขแล้วเปิดใช้งาน” ถูกนำออกแล้วในรอบที่สาม (Save กับ Activate แยกกัน). หลังโหลดค่าล่าสุดสำเร็จ โฟกัสจะย้ายไปที่หัวตัวแก้ไข และการแก้ฉบับร่างระหว่างเปิด conflict จะวาด comparison ใหม่ทันที.

รอบแก้ไขที่สามของ G2 แยก “บันทึกโปรไฟล์” กับ “ใช้โปรไฟล์นี้” ออกจากกันอย่างชัดเจน: ถ้ามีการแก้ไขที่ยังไม่บันทึก ปุ่ม Activate จะไม่ส่งคำขอใด ๆ เลย (ไม่บันทึก ไม่เปิดใช้งาน ไม่อ่าน state) และขึ้นข้อความ EN/TH ให้บันทึกก่อน; ปุ่มบันทึกมีผลลัพธ์ของตัวเอง (“บันทึกโปรไฟล์แล้ว หากโปรไฟล์นี้เป็นโปรไฟล์ที่ใช้งานอยู่ การแก้ไขมีผลแล้ว”) และไม่รีเฟรช selection version ให้ตัวเอง จากนั้นปุ่ม Activate จะส่ง revision ของโปรไฟล์และของ selection ที่คุณเห็นครั้งล่าสุด; ถ้าหน้าต่างอื่นเปลี่ยน selection ไปแล้ว จะได้ `409` ซึ่งบอกว่าการเลือกไม่เปลี่ยนจากการกระทำนี้ โปรไฟล์ที่บันทึกไว้ไม่ได้รับผลกระทบ และแสดงชื่อ selection ใหม่ (ไม่บอกว่า Save ก่อนหน้าถูกยกเลิก). การบันทึกโปรไฟล์ที่ active อยู่จะรีเฟรชเนื้อหา `active-profile.json` ตามการออกแบบ ถือเป็นพฤติกรรมปกติ; กรณีที่หน้าต่างอื่นเพิ่ง activate โปรไฟล์นี้หลังหน้านี้อ่าน state ล่าสุด การบันทึกจะมีผลทันที — บันทึกไว้ใน known-issues พร้อมข้อเสนอ route Save+Activate แบบ atomic เป็นตัวเลือกหลัง P3 (ไม่ใช่การแก้บั๊ก). ถ้ากด “โหลดค่าล่าสุด” แล้วมีการเปลี่ยนการตัดสินใจระหว่างรอ (เก็บฉบับร่าง, กลับไปเปรียบเทียบ, ปิด notice, แก้ไข, สลับโปรไฟล์ หรือ conflict ใหม่) ผลที่มาช้าจะถูกทิ้งทั้งก้อนโดยไม่แตะฉบับร่างและไม่แตะ notice. ในหน้าเปรียบเทียบ ค่าที่ขัดแย้งจะแสดงรายการตัวเลือกเป็นรายการแยกทีละตัว พร้อมฟิลด์ Provider/Agent/Model/Effort ที่มีป้ายกำกับ และชื่อแผนกเป็นฟิลด์ของตัวเอง แทนการรวมทุกค่าเป็นข้อความเดียว; ไม่มีบรรทัดสรุปแบบคั่นด้วย “/” อีก และค่าแต่ละค่าถูก escape โดยเทสต์ตรวจรูปแบบที่ครอบคลุม: CRLF พิมพ์เป็น `\r\n`, CR เป็น `\r`, LF เป็น `\n`, แท็บเป็น `\t`, ชุดช่องว่างเป็น `\s`, แบ็กสแลชถูกเพิ่มเป็นสองตัว และอักขระตาม Unicode properties Default_Ignorable_Code_Point, control, format, surrogate, private-use, unassigned และ separator (ยกเว้น ordinary space) ถูก escape; เทสต์ EN/TH ครอบคลุมตัวแทนของทุก Unicode property ที่ escape, U+034F, supplementary variation selector, Thai vowel/tone marks และตรวจค่าฝั่ง acted/latest แยกกัน; ค่า effort ที่ว่างแยกจากค่า “none”/“ไม่มี” ได้, ชื่อ selection ก่อนและล่าสุดแสดงเป็นฟิลด์แยกที่มีป้ายกำกับและใส่อัญประกาศ; ค่าตอนที่ไม่มี selection แยกจากโปรไฟล์จริงที่ใช้ชื่อเดียวกับป้ายกำกับ ส่วน markup ในค่ายังถูก escape ตามเดิม.

**Shared profile editor (item 283 G2):** Legacy and OABC use one pure reducer (`public/components/profile-editor-state.js`) owned by `app.js`. A load or sign-in ticket is issued when its read starts, and the reply is applied under that ticket only; sign-in on the same page is an auth-resume event (not a Settings reload) that keeps every draft, base pair, notice and displayed selection while it refreshes Settings and the eligible picker cache. A page-memory session number separates late 401 replies from older sign-ins: current or unknown 401s sign out and cancel a held resume (the page then shows the normal sign-in form with a fresh notice), while older replies settle only their own ticket; a current write 401 on an already signed-out page is a definite `REJECTED` that keeps the draft, proofs and notice and leaves the sign-in form's tab, focus, typed text, errors and lockout untouched. After first-password setup, a resume read failure with 403 or 500 keeps its error while moving to normal sign-in; it does not change the session number or run sign-out effects, and the next submit goes to login. OABC refresh uses the same auth adapter for 401/403 and restarts after a same-page sign-in that follows sign-out or canceled page leave. The restart allows one snapshot read, one event stream and one poll timer; older replies and streams stay inert, and nothing restarts while signed out. One press gives at most one write: a Save/Activate/Delete/Load latest/template already in flight answers BUSY instead of queueing, a held comparison or Load latest answers CHECKING, and a hung write blocks profile writes until the page is reloaded (unsaved edits are then lost; there is no client timeout). The picker is display/candidate discovery only; a write always sends the displayed profile and selection revisions, and a reviewed write sends the inspected snapshot pairs. A stale `409` keeps the draft and shows Checking then the full comparison (name, blocklist with reasons, department values, active selection) with Load latest, Keep/Back and the reviewed action. A changed dirty/staged draft is adopted only after a second matching read plus explicit discard confirmation. A successful Delete removes the confirmed id from the picker at any revision and sends no follow-up GET; deleting the active profile leaves the selection Unknown until an explicit read, while another Delete keeps the displayed selection. The Delete confirmation shows the target and the captured selection on separate lines. Settings save/import use the Settings reload rule, so ineligible views keep drafts and notices. An ordinary Settings reload skipped by an overlapping Save earns one fresh ordinary-path Settings read after that Save settles (success or failure), without a loop; a tagged follow-up never earns another read, Save replies never set the selection, and no automatic read follows Delete. While a form-owned Rename or department-rule dialog is open, every profile button and picker choice answers BUSY with no request and keeps focus in that dialog. The OABC-to-Legacy entry is the only entry: `/` serves OABC to the owner and to a paired client, and the old console opens from OABC. New FU-A real-Chrome cases verify both failed first-password resume statuses and login routing, plus refresh restart after sign-out and canceled page leave without duplicate streams or timers. Existing round 2/3 coverage and remaining limits are listed in `docs/handbook/known-issues.md`.

**Small draw gate (item 363 build-order piece 2):** legacy replies and refresh completions draw through `public/components/render-gate.js` (background by default), while local navigation, edits, discard and language toggles draw directly from stored state. A background draw waits while its root has focused text (the form keeps that hold while focus moves between controls inside it), a filled password, an active press/key, an IME composition or an open select; one draw is queued per root and the latest state paints at flush. A `Refresh pending.` note with `Refresh now` sits outside the replaceable root and warns that refreshing or leaving discards unsaved form text. Pointer, key, IME and select holds release on their window events or on window blur/hidden, ordinary text releases when focus leaves its form, submits, resets or refreshes, and a single two-minute inactivity deadline clears a filled password (with an announcement), expires stale transient holds and still respects ordinary text focus. Failed desktop/PC-policy switches and failed legacy remote-mode writes revert their control from stored settings without replacing a held Settings root; an already-satisfied PC-policy checkbox sends no request, and a successful quota-policy Save clears only an unedited submitted password so newer typing survives; refused duplicate or blank choices reset from stored state and refocus the edited select; the quota guard change handler shows the stored clamp and Discard restores the saved value; the replacement profile picker keeps focus with `preventScroll`. Unsaved submit-only form text can still be lost when focus leaves its form while a queued draw is waiting, as at base; the pending note warns first. Blocked/Departments held-control guards and preview clearing are covered under build-order piece 4 below.

**Advanced status split and OABC auth cleanup (item 363 build-order piece 3):** OABC and Home pages draw through the same `OrcaRenderGate` roots (background for replies/snapshots, direct for navigation, language, edits and discard). Advanced splits its status/errors/links root (status card/Tailscale badge, active link/Copy link, Cloudflare details and guidance) from the mode/password form root so status reads, notices, EN/TH saved-notice keys and the active link update while a filled password or focused field holds the form; the held form stays mounted and the pending note applies. Every Advanced entry or return issues one status GET, a differing snapshot `remoteAccessSummary.mode` issues at most one extra GET per hint mode (latest pending hint only, reset on an agreeing snapshot or new visit), and only the newest reply for the current visit and signed-in session applies; starting a Save invalidates older GETs. Check status and Save use `OrcaApp.api` and 401 exits through the shared sign-in form with no local Retry. A failed status read disables Save until a read succeeds while keeping the pending choice and password; local missing/invalid-password validation fails closed without a POST and clears the rejected password, while a refused or failed mode write clears the pending choice and syncs radios to the current stored mode. Save success clears the password unless newer typing arrived, stores the saved-notice key so it follows EN/TH, and local/legacy navigation, OABC Back, sign-out and current 401 clear OABC and legacy password inputs. Auth loss in `applyAuthLossUi` cancels all queued gate draws and clears auth/legacy/OABC passwords once before hiding, then OABC snapshot teardown runs; older-session 401s stay inert and successful login/setup/pairing clear the auth form passwords. Blocked/Departments held-control guards and preview invalidation are covered under build-order piece 4 below.

**Blocked, Departments, choice and preview guards (item 363 build-order piece 4):** Removing a global or department blocked rule resolves the painted rule by its stable rule ID against fresh state and verifies the matched fresh rule still has the painted tuple, never by the painted index, never falling back to a same-tuple rule with a different ID and rejecting a rule whose tuple changed under the same ID; a vanished or changed target sends no write, shows `Changed since this view. Check and try again.`, and repaints current values. Choice rows carry their tuple and occurrence plus a painted-list proof; after a reorder a tuple unique on both the painted and fresh sides resolves to its fresh row, while a tuple ambiguous on either side (including identical duplicate rows or a fresh singleton surviving after a painted duplicate left) resolves by position only when the painted list still matches fresh state, otherwise the edit sends no write, warns, repaints and keeps the fresh order (Remove, Move and select edits share this rule, and a held Move applies one effective step from the row's fresh position). A held Departments Show/Hide reads the direction from the painted control, sends nothing when stored hidden membership already satisfies it and repaints from stored state, preserves other hidden keys, and rejects a vanished department. The two-minute render gate remains 160 lines. Auto-pick previews are kept in page state only while current: leaving the profile tab, switching profile, leaving Legacy, a profile/worker edit or a new preview clears a pending or settled preview and clears the mounted result in its card, late 200/500 replies do not paint a detached or returned card, a returned profile shows blank, and nothing keeps a detached mount registry.

**Delete and lock recovery:** A refused profile Delete says nothing was removed; a partial Delete reports whether the current read still lists the target and says when the remaining state could not be checked. It never attributes a later active-selection snapshot to that Delete. The `QUOTA_POLICY_LOCK_UNAVAILABLE` recovery toast remains visible until its Dismiss button is activated, the page leaves Settings, or the session ends; the button works with keyboard focus, and ordinary toasts keep their normal timeout.

## OABC rules Markdown grammar (item 339 / 2A)

Rules, templates, groups and the private draft are now checked by one shared
line-based grammar in `src/oabc-rules-store.ts` (`scanRulesMarkdown`) before the
renderer returns any candidate SOUL. The subset accepts plain paragraphs,
single-line `- ` lists, one-line single-backtick code spans, closed backtick
fences (` ``` ` or ` ```info ` with a 1–32 character info word) and the
literal `* * *` break; it rejects indented headings/code, quotes, links, raw
HTML, other list markers, malformed ATX headings, unclosed fences, bad
transport bytes (TAB, extra BOM, controls, bad UTF-8, over 1 MiB) and duplicate
or misplaced protected headings. Composition inserts `\n\n* * *\n\n` between
two adjacent list pieces and checks the final SOUL bytes against the expected
heading sequence and the pinned Group 8 suffix. Renderer source revisions now
use schema version 2. Rejected input reports a stable `diagnostic` with
`reason`, `line` and `source`; no candidate bytes are returned.

The locked Group 8 cleanup rules include the central Safe deletion rules: never
name PowerShell variables after built-in automatic variables or give PowerShell
functions short names that collide with built-in aliases/commands; before any
delete command verify the full resolved non-empty target path is inside the
intended scope, use `-LiteralPath` when appropriate and never run `-Recurse` on a
root, home or unverified variable path; and stop immediately and report if
unexpected missing files are noticed. Updating that locked rule updates the
packaged catalog, defaults manifest and pinned Group 8 digest.

## Owner: signing a release

เก็บ private key **นอก repo** เสมอ. สร้างตัวติดตั้งก่อนโดยไม่ใช้กุญแจ แล้วค่อยเซ็นไฟล์ที่เสร็จแล้วบนเครื่องของเจ้าของ เจ้าของหรือบอทที่เจ้าของสั่งเป็นคนรันได้ โดยส่งให้โปรแกรมเซ็นแค่ที่อยู่ไฟล์กุญแจ ห้ามเปิด พิมพ์ คัดลอก หรือส่งกุญแจกับรหัส:

1. `npm run tauri:build:unsigned` ได้ `src-tauri/target/release/bundle/nsis/Orca Agentic Bot Console_<version>_x64-setup.exe` — อย่าแก้/ย้ายไฟล์ต้นฉบับ
2. **คัดลอก** ไปโฟลเดอร์ staging นอก repo ด้วยชื่อที่ไม่มีช่องว่าง (ข้อ 7) แล้วตรวจ SHA-256 ให้ตรงกับต้นฉบับ
3. `node tools/check-installer.mjs "<staging>\<ไฟล์>.exe" --app src-tauri/target/release/orca-console.exe` ต้องไม่มี FAIL (ดูขนาด SHA-256 และว่าไม่มี path ของผู้สร้างติดไป)
4. เซ็น โดยห้ามใส่รหัสในคำสั่ง แชต หรือ log (ถ้ากุญแจมีรหัสและเครื่องไม่ได้ตั้งไว้ก่อน เจ้าของต้องรันเอง โปรแกรมจะถามรหัสในหน้าต่างนั้น):
   `cargo tauri signer sign --private-key-path "<ไฟล์ private key ที่เก็บนอก repo>" --app-version <version> "<staging>\<ไฟล์>.exe"`
5. ได้ `<ไฟล์>.exe.sig` ข้างกัน (Tauri v2 เซ็นไฟล์ `.exe` โดยตรง จึง **ไม่มี** `.nsis.zip`)
6. `node tools/check-installer.mjs "<staging>\<ไฟล์>.exe" --signed <version>` ต้องไม่มี FAIL. หลังจากนี้ห้ามแก้ไฟล์
7. **ชื่อ asset:** GitHub เปลี่ยนช่องว่างในชื่อไฟล์ที่อัปโหลดเป็นจุด (`Orca Agentic Bot Console_…` → `Orca.Agentic.Bot.Console_…`) ดังนั้นให้ตั้งชื่อสำเนาแบบไม่มีช่องว่าง
   `Orca-Agentic-Bot-Console_<version>_x64-setup.exe` ตั้งแต่ก่อนเซ็น
   (`gh release upload "<file>#<label>"` เปลี่ยนแค่ป้ายแสดงผล ไม่เปลี่ยนชื่อ asset จึงไม่ใช้วิธีนั้น)
8. สร้าง `latest.json` ใน staging ในรูปแบบ (แอปอ่านรูปแบบ static manifest ของ Tauri v2 และหา key `windows-x86_64`):
   `{ "version": "<version>", "notes": "<notes>", "pub_date": "<ISO-8601 UTC>", "platforms": { "windows-x86_64": { "signature": "<เนื้อหาในไฟล์ .sig>", "url": "https://github.com/<owner>/orca-agentic-bot-console/releases/download/v<version>/Orca-Agentic-Bot-Console_<version>_x64-setup.exe" } } }`
   - `signature` คือ **เนื้อหา** ของไฟล์ `.sig` (ข้อความ base64 ไม่ใช่ URL และไม่ใช่ path)
   - `url` ชี้ไปที่ asset `…-setup.exe` โดยตรง
9. **รันจากโฟลเดอร์ staging** (นอก checkout เช่น `C:\Users\<you>\orca\release\orca-console-<version>`) เพราะใช้ชื่อไฟล์เปล่า:
   `gh release create v<version> -R 4ek-1/orca-agentic-bot-console Orca-Agentic-Bot-Console_<version>_x64-setup.exe Orca-Agentic-Bot-Console_<version>_x64-setup.exe.sig latest.json`
   — อัปโหลด 3 ไฟล์นี้เข้า Release `v<version>` (แอปตรวจ endpoint `https://github.com/4ek-1/orca-agentic-bot-console/releases/latest/download/latest.json` ตาม `tauri.conf.json`)
10. ก่อนปล่อย รัน `node tools/update-rehearsal.mjs` บน Windows ให้ผ่านครบ (H5-5: อัปเดตไม่ลบข้อมูล และไฟล์ที่ถูกแก้ถูกปฏิเสธ)

`npm run tauri:build` ยังสร้างและเซ็นในคำสั่งเดียวได้ แต่ต้องตั้ง `TAURI_SIGNING_PRIVATE_KEY` ในหน้าต่างที่รัน ตัวติดตั้งจากสองวิธีมีโปรแกรมเหมือนกัน ต่างกันแค่ใครเป็นคนสร้างไฟล์ `.sig`

ก่อน bundle ขั้น `beforeBundleCommand` จะรัน `node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe` เพื่อสร้าง `oabc-swap-helper-pin.json` (gitignored ไม่ commit) จาก release executable ที่ build จริง แล้ว bundle เป็น `server/oabc-swap-helper-pin.json` ให้ desktop shell ตรวจ swap-helper pin ตรงกับ helper ของตัวเอง. `scripts/tauri-build.mjs` ส่ง `--no-binary-patching` ให้ `cargo tauri build` เสมอ เพื่อปิดการแก้ bundle-type marker ของ bundler หลัง hook (ไม่ส่ง `--no-sign` เพราะจะข้ามการเซ็น updater `.sig` ด้วย) จึงรับประกันว่า executable ที่ติดตั้งตรงกับ pin; ถ้ามีการตั้ง Authenticode signing (`bundle.windows.certificateThumbprint`/`signCommand` — ใน `tauri.conf.json`, `tauri.windows.conf.json` หรือ CLI `--config`/`-c` รวมถึงไฟล์ที่ชี้ไป) launcher จะปฏิเสธก่อน build เพราะ signing เปลี่ยน executable หลัง `beforeBundleCommand` (ต้องสร้าง pin หลังเซ็นถ้าจะเปิดใช้ภายหลัง)

> **อัปเดตในแอป:** เปิดเป็นค่าเริ่มต้นตั้งแต่ 2.1.0 และใช้ได้ต่อเมื่อเก็บกุญแจเซ็นชุดเดิมไว้ — ดู `docs/handbook/release.md` และ `docs/handbook/known-issues.md` ข้อ 25.

> **ตรวจก่อนปล่อยทุกครั้ง:** เจ้าของต้องตรวจว่า public key id ของ updater ใน `src-tauri/tauri.conf.json`
> ตรงกับไฟล์ `.pub` ของ keypair ที่ใช้เซ็นจริง

## แบรนด์ ลิขสิทธิ์ และข้อสงวนสิทธิ์

**OABC (Orca Agentic Bot Console) เป็นเครื่องมือเสริมแบบชุมชน/อิสระที่ไม่เป็นทางการสำหรับ Orca และไม่มีส่วนเกี่ยวข้อง ได้รับการรับรอง หรือได้รับการสนับสนุนจาก StablyAI.** OABC is an unofficial, independent community companion tool for Orca and is not affiliated with, endorsed by, or sponsored by StablyAI.

เจ้าของยืนยันและอนุมัติให้เผยแพร่ชุดทรัพย์สินแบรนด์ OABC และทรัพย์สินที่พัฒนาต่อทั้งหมดใน repository นี้ (`public/assets/brand/`, `src-tauri/icons/`, `docs/brand/`, และ `public/favicon.ico`) ต่อสาธารณะภายใต้สัญญาอนุญาต MIT (ดู [LICENSE](./LICENSE)) รายละเอียดที่มาและแนวทางใช้งานแบรนด์อยู่ใน [docs/brand/OABC-design.md](docs/brand/OABC-design.md)

`public/favicon.ico` สร้างขึ้นใหม่จากไฟล์ไอคอนแบรนด์ที่อนุมัติแล้ว `public/assets/brand/OABC-app-icon.png` (512×512) เป็นไอคอน ICO แบบ 32-bit BGRA ขนาด 32×32 ด้วย `tools/oabc-icons.py` ที่มาและค่า SHA-256 บันทึกไว้ใน [docs/brand/OABC-design.md](docs/brand/OABC-design.md) และประกาศคอมโพเนนต์ MPL-2.0 อยู่ใน [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

## License

MIT — ดู [LICENSE](./LICENSE)

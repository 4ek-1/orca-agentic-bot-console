# Orca Console — Setup, run, test, build

Index: [`docs/HANDBOOK.md`](../HANDBOOK.md) · Security: [`security.md`](./security.md)

---

## 0. ขอบเขตแพลตฟอร์มของรุ่นนี้

**รุ่นนี้รองรับเฉพาะ Windows เท่านั้น** (โปรแกรมเดสก์ท็อป Windows/Tauri + WebView2 และหน้าเว็บที่รันบน
Windows เครื่องเดียวกัน). **Linux และ Android ยังไม่ได้ทดสอบและไม่รองรับในรุ่นนี้**. คำอธิบายเส้นทาง
โค้ด `O_TMPFILE`/`linkat` หรือพฤติกรรมเฉพาะ Linux/Android ด้านล่างเป็นสัญญาของโค้ดเท่านั้น ไม่ใช่
หลักฐานว่าแพลตฟอร์มเหล่านั้นผ่านการทดสอบ ผ่าน build หรือพร้อมใช้งาน; ห้ามเขียนหรือตีความว่า
Linux/Android ผ่านในรุ่นนี้.

## 1. เครื่องมือที่ต้องติดตั้ง

| สิ่งที่ต้องมี | ใช้ทำอะไร | หมายเหตุ |
|---|---|---|
| **Node.js >= 22 LTS** | รัน server, build TypeScript, เทสต์ | `package.json` บังคับ `>=22`; รุ่น Windows ต้องติดตั้งด้วยตำแหน่งเริ่มต้น Program Files |
| npm | ติดตั้ง dependency และรัน script | มากับ Node |
| **Rust stable** | build Tauri | `src-tauri/Cargo.toml` ระบุ `rust-version = "1.77"`; ใช้รุ่นใหม่กว่าได้ |
| **Visual Studio 2022 Build Tools** | MSVC + Windows SDK สำหรับ Rust | เลือก workload “Desktop development with C++” |
| **WebView2 Runtime** | หน้าต่างโปรแกรม Windows | Windows 11 มีมาให้; Windows 10 ใช้ Evergreen Runtime |
| **Tauri CLI v2** | `cargo tauri ...` | `cargo install tauri-cli --version "^2"` |
| Tailscale (ไม่บังคับ) | โหมด `tailscale-funnel` / `tailscale-serve` | ต้องล็อกอิน + เปิด MagicDNS/HTTPS + Funnel ACL |
| cloudflared (ไม่บังคับ) | โหมด `cloudflare-tunnel` | ต้องมีโดเมนส่วนตัว, Named Tunnel, Protect with Access สำหรับ audience ของแอป และ HTTPS ที่ edge |

ติดตั้ง dependency ของ repo ด้วย `npm install` (ไม่มี dependency runtime นอกจาก Node stdlib;
`devDependencies` มี TypeScript กับ `@types/node`)

**Windows PowerShell trust resolver (`resolveTrustedWindowsPowerShell`):** บน runtime ที่ไม่มี builtin
`node:ffi` (เช่น Node 22; เฉพาะเมื่อ `require('node:ffi')` ล้มเหลวด้วย `ERR_UNKNOWN_BUILTIN_MODULE` เท่านั้น)
resolver ใช้ strict fallback: ตรวจ `SystemRoot`/`WINDIR` แบบ drive-qualified, เทียบ root กับ canonical
`\\?\GLOBALROOT\SystemRoot` (`realpathSync.native`), ตรวจทุก component ด้วย `lstatSync` (regular
file/directory และไม่มี symlink) และ `realpathSync.native` ให้ตรงกัน. การตรวจ native Win32
(`GetSystemDirectoryW` + `GetFileAttributesW` ว่าไม่มี `FILE_ATTRIBUTE_REPARSE_POINT` ทุก component)
จะใช้เฉพาะเมื่อ runtime เปิดให้ใช้ `node:ffi` เท่านั้น: Node 26.1.0–26.8.x เพิ่ม `node:ffi` ภายใต้ flag
`--experimental-ffi` (หากไม่เปิด flag การโหลด `node:ffi` ล้มเหลวด้วย `ERR_UNKNOWN_BUILTIN_MODULE`
และใช้ strict fallback) ส่วน Node 26.9.0+ เปิด `node:ffi` เป็นค่าเริ่มต้นบน build ที่รองรับ FFI
(native checks ทำงานอัตโนมัติ เว้นแต่ถูกปิดใช้งานอย่างชัดเจน). native load/attribute error อื่นทั้งหมด
(ไม่ใช่ `ERR_UNKNOWN_BUILTIN_MODULE`) fail-closed โดยไม่ spawn PowerShell. ทั้งสองเส้นทางจำกัด
`$env:PSModulePath` เฉพาะ system module directories และใช้ cmdlet แบบ module-qualified.

## 2. รันเว็บ (จากซอร์ส)

```sh
npm install
npm start
npm run reset-password    # รีเซ็ตรหัสผ่านบนคอมหลักแบบออฟไลน์ (ต้องปิดเซิร์ฟเวอร์ก่อน; ยืนยันพิมพ์ RESET; ดู --help)
```

- `npm start` = `npm run build` (tsc → `dist/`) แล้ว `node dist/server.js`
- เปิด `http://127.0.0.1:3000`
- เปลี่ยนพอร์ตด้วย env `PORT` (เช่น PowerShell: `$env:PORT = '34123'`)
- เปลี่ยน data dir ด้วย env `DATA_DIR` หรือ `ORCA_CONSOLE_DATA_DIR` (ทั้ง `npm start` และ `npm run reset-password` ใช้ลำดับเดียวกัน: `DATA_DIR` → `ORCA_CONSOLE_DATA_DIR` → `./data`)
- **หมายเหตุ:** entry นี้ใช้ `PORT` (default 3000) โดยตรง ไม่ได้อ่าน `settings.server.port`;
  ค่าใน settings มีผลกับโหมดเดสก์ท็อปที่ Tauri อ่านไป spawn; และก่อนรัน `npm run reset-password`
  ต้องหยุดเซิร์ฟเวอร์ก่อน (หากเซิร์ฟเวอร์ยังทำงานอยู่ CLI จะปฏิเสธด้วย exit code `6` เพื่อกัน race ข้ามโปรเซส)
- **OABC P3 local opt-in (item 403):** เปิดเฉพาะ 8 P3 flags (`brokerInvoke`, `backupRun`,
  `backupRestore`, `backupPurge`, `schedulerBackup`, `profileActivate`, `quotaPolicyWrite`, `rulesApply`)
  ตอนเริ่ม server ด้วย `OABC_ENABLE_P3_LOCAL=1` เท่านั้น (`updateInstall`, `gitManagedCleanup`,
  `projectScaffold` ยัง OFF; ค่าอื่น/unset ทำให้ทั้ง 11 ตัว OFF) และเปิดใช้กับ startup entrypoint
  `src/server.ts` (`node dist/server.js`) เท่านั้น. PowerShell:
  ```powershell
  $env:OABC_ENABLE_P3_LOCAL = '1'
  npm start
  # เปิด http://127.0.0.1:3000 (หรือ http://127.0.0.1:<PORT> ถ้าตั้ง $env:PORT ไว้)
  ```
  ปิด switch กลับเป็น OFF ในเซสชันเดียวกันด้วย `Remove-Item Env:OABC_ENABLE_P3_LOCAL`.
  - **Swap helper (item 412):** helper ต้องมี SHA-256 pin ที่ตรงกับ binary: ตั้ง
    `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` (64 hex) หรือมี `oabc-swap-helper-pin.json` ที่ app root
    (หรือชี้ด้วย `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE`) ซึ่งสร้าง/อัปเดตด้วย
    `node scripts/oabc-swap-helper-pin.mjs <helper>` (เช่น `src-tauri/target/release/orca-console.exe`;
    ใช้ `--check` ตรวจโดยไม่แก้ไฟล์). manifest นี้เป็น build artifact ในเครื่องและถูก `.gitignore`
    ไม่ commit; Tauri `beforeBundleCommand` สร้าง manifest จาก release executable แล้ว bundle เป็น
    `server/oabc-swap-helper-pin.json`. `scripts/tauri-build.mjs` ส่ง `--no-binary-patching` ให้ Tauri CLI
    ทุกครั้ง เพื่อให้ bundler ไม่แก้ executable หลัง hook (bytes ที่ติดตั้งตรงกับ pin) และจะหยุดแบบ
    fail-closed ถ้ามีการตั้ง Authenticode signing (`bundle.windows.certificateThumbprint`/`signCommand`)
    ทั้งใน `src-tauri/tauri.conf.json`, ใน `src-tauri/tauri.windows.conf.json` (ถ้าไฟล์เสีย/ไม่ใช่ object
    หรือมี `tauri.windows.conf.json5`/`tauri.windows.conf.toml`/`Tauri.windows.toml` ก็หยุดแบบ fail-closed เช่นกัน) และใน CLI
    `--config`/`-c` (ทั้ง inline JSON และไฟล์ที่ชี้ไป; ไฟล์ override ที่อ่านไม่ได้หรือไม่ใช่ JSON ที่ถูกต้องก็หยุดแบบ fail-closed) เพราะ signing เปลี่ยน executable หลัง
    `beforeBundleCommand` เช่นกัน. ในโหมด P3 local เมื่อไม่ได้ตั้ง `ORCA_CONSOLE_OABC_SWAP_HELPER`
    ระบบจะ auto-resolve โดยตรวจ `src-tauri/target/release/orca-console.exe` ก่อน
    `src-tauri/target/debug/orca-console.exe` (regular non-symlink executable) และเลือก candidate แรก
    ที่ผ่านทั้ง path validation และ pin verification (ข้าม release ที่ไม่มี pin/ไม่ตรง pin หาก debug
    ตรง pin) ดังนั้นก่อนทดสอบ confirm-write/recovery ให้ build ใหม่ใน `src-tauri/` ด้วย
    `cargo build --release` หรือ `cargo build` แล้วรัน pin script กับ helper นั้น. ถ้า helper ไม่พร้อม
    (missing/unsafe/not-runnable = `helper-missing`/`helper-unsafe`/`helper-not-runnable`;
    pin หาย/ผิดรูป/ไม่ตรง = `helper-unverified`; หรือผ่าน path validation แต่ไม่ตอบ protocol probe =
    `helper-unresponsive`) route จะตอบ `409 SWAP_HELPER_UNAVAILABLE` ก่อนสร้าง marker
    หรือ checkpoint. `POST /api/oabc/backup/settings` ที่ส่ง `folder: null` ชัดเจน (ที่ระดับบนสุด
    หรือใน `settings` envelope) จะล้าง folder และบังคับ `enabled: false` แม้ส่ง `enabled: true`
    มาด้วย แล้วตอบ `200` (explicit null-folder exception; ดู `architecture.md` §5).
- **ย้ายข้อมูลเก่า (pre-v2) ด้วย `npm start` แบบ standalone:** ต้องตั้ง env `ORCA_CONSOLE_NATIVE_STAGER`
  ให้ชี้ไปยัง executable ของ Orca Console ที่ build แล้ว (ไฟล์เดียวกับที่ Tauri shell ใช้ เช่น
  `src-tauri/target/release/orca-console.exe`) เพราะ backup ก่อน migration ถูกสร้างและเผยแพร่ผ่าน
  entry point `--stage-pre-v2-backup` เท่านั้น:
  `$env:ORCA_CONSOLE_NATIVE_STAGER = (Resolve-Path 'src-tauri\target\release\orca-console.exe')`
  ถ้าไม่ตั้ง ระบบจะหยุดแบบ fail-closed ด้วย `NATIVE_STAGER_UNAVAILABLE` ก่อนสร้างโฟลเดอร์ `backups/`
  หรือแก้ไฟล์ legacy ใดๆ; data dir ที่เป็น schema v2 แล้วและไม่ต้อง backup จะเริ่มได้ตามปกติ
  การเผยแพร่ backup เป็นรายไฟล์ (ไม่ใช่ rollback ทั้งชุด) และเป็นการเผยแพร่แบบไม่แทนที่ชื่อเดิม:
  ถ้าชื่อไฟล์ปลายทางมีอยู่แล้ว จะหยุดแบบ fail-closed โดยไบต์ของ backup เดิมยังอยู่ครบ (ไม่มีการ
  unlink หรือ rename ทับก่อน) ถ้าไฟล์ใดล้มเหลว โฟลเดอร์ `backups/pre-v2-*` อาจว่างหรือมีบางไฟล์
  และอาจมี `.tmp` ค้าง แต่จะไม่ถูกนับเป็น backup ที่สมบูรณ์และไฟล์ legacy ยังเหมือนเดิม.
  บน Windows ใช้ handle-relative; บน Linux/Android ใช้ `O_TMPFILE` + `linkat` จึงต้องมี filesystem
  ที่สร้าง unnamed temp ได้จริงและมี procfs ที่เข้าถึง `/proc/self/fd/<fd>` ได้. ถ้า native CLI
  ล้มเหลวกับ manifest ที่ถูกต้อง จะพิมพ์ `{ ok: false, error }` เป็น `STAGING_IO` หรือ
  `STAGING_UNSUPPORTED_PLATFORM` (หรือ `PATH_CONTAINMENT`); ถ้า manifest parse ไม่ได้ (JSON ผิดรูป)
  จะได้ `MANIFEST` แทน. Node startup wrapper จะแปลง error ที่ไม่ใช่ containment เป็น
  `NATIVE_STAGING_FAILED` เพียงรหัสเดียว. POSIX อื่นหยุดแบบ fail-closed ด้วย
  `STAGING_UNSUPPORTED_PLATFORM`; ส่วน Linux/Android ที่สร้าง unnamed temp ไม่ได้จะได้
  `STAGING_IO` (ไม่ใช่ `STAGING_UNSUPPORTED_PLATFORM` เพราะ error ถูก wrap เป็น I/O ทั่วไป)
  ทั้งนี้ `STAGING_UNSUPPORTED_PLATFORM` ยังเกิดบน Linux/Android ได้เมื่อ std I/O (เช่น `linkat`)
  คืน `EOPNOTSUPP`/`ENOTSUP` ซึ่ง Rust map เป็น `Unsupported`; การปฏิเสธอาจเกิดหลังสร้างโฟลเดอร์
  `backups/` และโฟลเดอร์ dated ไปแล้ว (scaffolding) แต่จะไม่มีการเขียนไฟล์ backup ที่สมบูรณ์.
  เมื่อลองใหม่ ระบบจะสร้างโฟลเดอร์ dated ใหม่ตามเวลา ซึ่งปกติจะเป็นชื่อใหม่ แต่ไม่ได้การันตีความไม่ซ้ำจาก timestamp อย่างเดียว
  หากชื่อชนกับไฟล์ที่เผยแพร่แล้ว การเผยแพร่จะหยุดแบบ fail-closed และ backup เดิมยังอยู่ครบ.

ครั้งแรกที่เปิด จะเห็นหน้า setup เฉพาะเมื่อเข้าแบบ direct loopback; ตั้งรหัสผ่าน 8–128 ตัวอักษร
จากนั้นเข้าได้ด้วยรหัสผ่านหรือจับคู่มือถือ

ทดสอบ smoke แบบไม่แตะข้อมูลจริง (PowerShell):

```powershell
$env:DATA_DIR = Join-Path $env:TEMP 'orca-console-smoke'
$env:PORT = '34123'
npm start
# อีกหน้าต่าง:
Invoke-WebRequest http://127.0.0.1:34123/api/health -UseBasicParsing
```

ผลที่คาด: `200` และ JSON `{"ok":true,"version":"2.1.0","mode":"off","port":34123,"bindHost":"127.0.0.1"}`

## 3. รันโปรแกรม Windows (Tauri)

```sh
npm install
npm run build        # ให้มี dist/server.js จริงก่อนเปิด dev
npm run tauri:dev
```

- ต้องมี Rust + VS Build Tools + Tauri CLI + WebView2
- `tauri:dev` เรียก `cargo tauri dev`; ครั้งแรกหรือหลังแก้ `src/` ให้รัน `npm run build` ก่อน
  เพื่อให้มี `dist/server.js` จริง (โหมด dev ไม่ได้รัน `beforeBuildCommand`)
- data dir เริ่มต้น: `%USERPROFILE%\.orca\console-data` (คง path เดิมเพื่อความเข้ากันได้กับข้อมูลผู้ใช้เดิม
  แม้เปลี่ยน productName/identifier)
- ติดตั้งแบบ per-user NSIS ที่ `%LOCALAPPDATA%\<productName>`; ปัจจุบัน `productName` = `Orca Agentic Bot Console`
  จึงได้ `%LOCALAPPDATA%\Orca Agentic Bot Console`, identifier = `com.orca.oabc` และ updater endpoint =
  `https://github.com/4ek-1/orca-agentic-bot-console/releases/latest/download/latest.json`.
  คอมไพล์ได้ executable ชื่อเดิม `orca-console.exe` (ไม่เปลี่ยน binary basename) และ `plugins.updater.pubkey`
  เป็น public key ของ OABC updater keypair v2.0.0 (`%USERPROFILE%\.tauri\oabc-updater.key.pub`);
  native updater เปิดเป็นค่าเริ่มต้น (ปิดด้วย `ORCA_CONSOLE_ENABLE_NATIVE_UPDATER=0`; build `--unsigned` ไม่มีลายเซ็นให้อัปเดต).
  **NSIS upgrade tradeoff:** การเปลี่ยน identifier จาก `com.orca.console` เป็น `com.orca.oabc` โดยไม่มี
  signed migration/installer plumbing อาจทำให้เครื่องที่ติดตั้งรุ่นเดิมเห็นเป็นคนละ app identity (Start Menu,
  Programs and Features, autostart, WebView2 state) แม้ข้อมูลผู้ใช้ที่ `%USERPROFILE%\.orca\console-data`
  จะอยู่ครบ; ต้องตรวจ upgrade/clean install path จาก installer จริงก่อนปล่อย release (P4 migration)
- WebView2 ใช้โหมด `downloadBootstrapper` แบบ silent (ระบุชัดใน `tauri.conf.json`) และหน้าต่าง
  `main` ถูกสร้างหลัง `/api/health` ผ่านเท่านั้น; WebView IPC ได้เฉพาะ permission ของ Rust wrapper
  บน origin `http://127.0.0.1:<port>` แบบ runtime ไม่มี static capability file
- Tray เลือก `tray-16/24/32.png` ตาม system DPI (ต่ำกว่า 125% = 16, 125–174% = 24, ตั้งแต่ 175% = 32)
- ทุก socket ที่แอปและ fixture สร้างผูก `127.0.0.1` เท่านั้น (ไม่ bind `0.0.0.0`/LAN จึงไม่ทำให้
  Windows Firewall ถาม inbound); `cargo test` มี contract test สแกนทุก `TcpListener::bind` และห้าม UDP socket
- ถ้าไม่พบ Node 22+ ในตำแหน่งมาตรฐาน Windows หรือไฟล์ backend ไม่ครบ จะมี Dialog ภาษาไทย
  แจ้งวิธีแก้แล้วปิดโปรแกรม. รุ่นติดตั้งหา backend ใน bundle ส่วน dev ใช้ checkout ตอน compile.
- ถ้าพอร์ตไม่ว่าง จะขึ้น Dialog “เริ่มเซิร์ฟเวอร์ไม่สำเร็จ” (ไม่ไปเกาะเซิร์ฟเวอร์ของโปรเซสอื่น)
- ก่อน bundle ขั้น `beforeBundleCommand` รัน `node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe` เพื่อสร้าง `oabc-swap-helper-pin.json` (gitignored ไม่ commit) จาก release executable ที่ build เสร็จแล้ว และแนบเป็น resource `server/oabc-swap-helper-pin.json`; `beforeBundleCommand` หรือ pin script ล้มเหลวจะทำให้ build หยุด (fail-closed). `scripts/tauri-build.mjs` ส่ง `--no-binary-patching` เสมอเพื่อไม่ให้ Tauri bundler แก้ executable หลัง hook และปฏิเสธ build ถ้ามีการตั้ง Authenticode signing (`bundle.windows.certificateThumbprint`/`signCommand`) ใน `tauri.conf.json`, `tauri.windows.conf.json` (รวมถึงไฟล์ overlay ที่เสีย/เป็น JSON5/Toml) หรือ CLI `--config`/`-c` (inline หรือไฟล์) เพราะจะทำให้ bytes หลังเซ็นไม่ตรงกับ pin; นอกจากนี้ยังปฏิเสธ Cargo target/output-directory override แบบ fail-closed ทั้ง env `CARGO_*TARGET*` (รวม `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET`, `CARGO_BUILD_TARGET_DIR`), CLI `--target`/`-t`/`--target-dir`, และ `.cargo/config.toml`/`.cargo/config` ใน repo root, `src-tauri/`, ทุก parent directory ของทั้งสองขึ้นไปจนถึง filesystem root, `CARGO_HOME` หรือ user cargo home ที่ตั้ง `build.target-dir`/`build.target` (ไฟล์ Cargo config ที่เสีย/อ่านไม่ได้/ไม่ใช่ regular file หรือ TOML ที่ประกาศ table ซ้ำ/ reopen inline table ก็ fail-closed)

## 4. ทดสอบ

```sh
npm test
```

`npm test` รัน `build:test` (compile ทุกอย่างรวมเทสต์ไปที่ `dist-test/`) แล้วรัน
`npm run build` ซึ่ง **ลบทั้ง `dist/`** (`scripts/clean-dist.mjs`), compile ใหม่ทั้งหมด และ
รัน `scripts/verify-production-dist.mjs` ก่อน `node --test` กับ 52 ไฟล์
ใน `dist-test/`: `bots-path-guard.test.js`, `suite-temp-guard.test.js`, `build-artifacts.test.js`, `brand-assets.test.js`, `app.test.js`, `store.test.js`,
`adapters/adapters.test.js`, `server-v2.test.js`, `proxy-matrix.test.js`, `startup-active-guard.test.js`, `backup-export-uuid.test.js`,
`quota-policy.test.js`, `quota-read-cap.test.js`, `oabc-store.test.js`, `oabc-rules-render.test.js`, `oabc-rules-store.test.js`, `oabc-rules-target.test.js`, `oabc-foundations.test.js`,
`oabc-backup.test.js`, `oabc-backup-folder.test.js`, `oabc-backup-notify.test.js`,
`oabc-backup-retention.test.js`, `oabc-backup-retention-run.test.js`, `oabc-backup-schedule.test.js`,
`oabc-backup-settings.test.js`, `oabc-backup-restore.test.js`, `oabc-secret-approvals.test.js`,
`oabc-bot-write.test.js`, `oabc-bot-recovery.test.js`, `oabc-write-routes.test.js`,
`oabc-preview-diff.test.js`, `oabc-list-notify-routes.test.js`, `oabc-ui.test.js`,
`oabc-part-f-ui.test.js`,
`profile-editor-state.test.js`,
`oabc-e2e.test.js`, `save-stager-lows.test.js`, `oabc-archive-index.test.js`, `oabc-scaffold-apply.test.js`,
`oabc-settings-tools.test.js`, `oabc-swarm-copy.test.js`, `oabc-live-read.test.js`,
`oabc-sse-watcher-evidence.test.js`, `oabc-fs-evidence.test.js`, `oabc-browser-evidence.test.js`,
`oabc-g2-adapter-browser.test.js`, `oabc-activate-race.test.js`, `suite-temp-cleanup.test.js`, `test-child-processes.test.js`,
`oabc-path-guard.test.js`
และ `tools/oabc-visual-cleanup.test.mjs` (รวมเป็น 53 ไฟล์; ไฟล์ใหม่คือ `oabc-bot-work.test.js` และ `oabc-owner-view.test.js`)
(full run ที่บันทึกไว้ใน `full-run-b2-merge.log`: 1931 tests, 1908 pass, 0 fail, 23 skipped;
หลัง Part F UI merge บันทึกไว้ใน `full-run-f1-merge.log`: `npm run build`/dist verifier ผ่าน,
`npm test` ได้ 1942 pass, 1 fail — `dist-test/oabc-foundations.test.js:678` (`withProcessLock`
release ใต้ live claim contention) คืน `RELEASE_FAILED`/`claim-contended` จาก load/timing flake
(แก้ที่ตัวเทสต์แล้วในรุ่น 2.1.0 ด้วยการให้ release มีเวลา 15 วินาที แทน 1 วินาที);
rerun `node --test dist-test/oabc-foundations.test.js` แยกเดี่ยวผ่าน 61/61;
`oabc-part-f-ui.test.js` ยังไม่ถูกลงทะเบียนตอน merge นั้นและลงทะเบียนใน `test:all` แล้ว;
`node --test dist-test/oabc-ui.test.js dist-test/oabc-part-f-ui.test.js` ผ่าน 113 เทสต์ ไม่มี skip;
`oabc-preview-diff.test.js` + `oabc-list-notify-routes.test.js` ผ่าน 19 เทสต์;
รันแยกได้ด้วย `npm run test:oabc-preview-diff` และ `npm run test:oabc-list-notify-routes`;
จำนวนเทสต์ที่ถูก skip ขึ้นกับ environment ของเครื่องนั้น จึงไม่ควรถือว่าทุกครั้งที่รัน `npm test`
จะ skip เทสต์จำนวนคงที่ — suite check รายงาน temp dir ค้าง 1 รายการ (`oabc-g2-fix1-modal-data-*`)
โดยไม่เปลี่ยนผลรวม; เทสต์ escaping link ของ `departments-config.json`
ใน `store.test.ts` ใช้ directory junction แทนเมื่อสร้าง file symlink ไม่ได้ด้วย EPERM จึงรัน
assertion จริงเสมอ; OABC quota-policy
รันแยกได้ด้วย `npm run test:quota-policy`, visual-runner cleanup unit check รันแยกได้ด้วย
`npm run test:oabc-visual-cleanup` (13 เทสต์), OABC shell/Home/migration setup-skip E2E และ
Part F UI (`oabc-ui.test.js` + `oabc-part-f-ui.test.js` ผ่าน `test:oabc-ui:inner`) รันแยกได้ด้วย
`npm run test:oabc-ui`, Part F UI file เดี่ยว ๆ รันด้วย `npm run test:oabc-part-f-ui`,
P2 integration E2E รันแยกได้ด้วย `npm run test:oabc-e2e`
(8 เทสต์: temporary `DATA_DIR` health 200, static rendered-page contracts/read-only capability OFF,
HTTP setup skip/credential preservation, two-editor stale CAS `REVISION_CONFLICT` + reload/merge,
offline fixture rendering, notification dedup, Help URL boundary helpers and source/link checks).
The live CDP observation that reviewing Help generates no external request before confirmation belongs
และตรวจ screenshot/keyboard/zoom ด้วย `npm run test:oabc-visual` (ต้องมี Chrome ในเครื่อง;
สคริปต์ `tools/oabc-visual-check.mjs` เริ่ม fixture server และสร้าง DATA_DIR ชั่วคราวเอง, จับ 144 ภาพ
Home/Projects/scaffold preview/Bots/template preview/History/Reports/Help/Settings ที่ 1440×900 กับ
390×844 ใน light/dark และ EN/TH พร้อม Help ที่ 200%/150% zoom และ Home offline; ตรวจ focus, Ctrl+K,
Escape, Help review, template-dialog focus wrap, Help 2,000/2,001-byte boundary แบบ local-only,
no-network-before-confirm และ offline-fixture rendering). สคริปต์บังคับให้
`/api/oabc/snapshot` ตอบ 503 และปิด `EventSource` ในหน้าเทสต์ เพื่อให้เมทริกซ์ภาพจับดีไซน์ fixture ที่
อนุมัติไว้อย่างคงที่ (ไม่ถูกแทนด้วย live DATA_DIR ที่ว่าง); พฤติกรรม live snapshot/SSE มีเทสต์แยกใน
`src/oabc-ui.test.ts` และ integration smoke ของ P3. The visual suite navigates the real browser
through OABC surface controls. The visual suite completes the real browser Setup wizard on a fresh
temporary server and checks that a repeated setup request is skipped with `409`; the registered
integration suite also checks credential preservation at the HTTP/server boundary. Its boundary check enters multibyte text in a temporary browser control
attached to Help and exercises the URL measurement/rendered fallback helpers. Production Help remains
fixed-content with boolean options, so that injected control is not a production free-text form.
The runner's shutdown is bounded and its result decides the exit code: every CDP command has a
timeout and is rejected if the DevTools socket closes without a reply (Chrome can close for
`Browser.close` before answering); the headless browser and both temporary servers are stopped with
a graceful kill, a bounded wait, then a forced kill, and their stdio pipes are released; the
temporary profile is removed within a time limit. The helpers live in
`tools/oabc-visual-cleanup.mjs` (`stopChild`, `removeTempRoot`, `reportCleanupFailures`,
`runExitCode`) and `npm run test:oabc-visual-cleanup` checks them deterministically without starting
Chrome: a simulated child that ignores both kill signals, a throwing kill, a kill that returns
`false`, a failed temporary-profile removal and a removal timeout each produce recorded cleanup
errors, and `runExitCode` returns `1` for any incomplete cleanup. When cleanup does not complete — a
kill call fails or a `kill()` call reports `false` for a child that has not exited (except `ESRCH`
and an already-exited child, which mean the process is already gone), a child is still running after
the graceful plus forced-kill deadline, the temporary profile cannot be removed or its removal times out, or a mid-run temporary
server does not stop — the runner prints each problem to `stderr` and exits `1` instead of claiming
success, so a stuck process or leftover profile is never reported as a pass. Only a matrix whose
checks all passed and whose cleanup finished exits `0` explicitly after cleanup, so the command
cannot stay alive after `visual matrix complete`.

Item 319 W2 Store-to-launcher acceptance tests live in `src/server-v2.test.ts`, with the
support module `src/item319-store-launcher-test-support.ts` and the Python driver fixture
`src/fixtures/item319-launcher-driver.py` (see
[`docs/design/item319-w2-store-launcher-test-criteria.md`](../design/item319-w2-store-launcher-test-criteria.md)).
They create a fresh suite temp root per row (`store/`, `bots/`, `home/`, `empty-bin/`, `audit/`,
`evidence/`, `captures/`), bind the Store projection to fixture options/latest/thresholds, stage
only the 33 allowlisted `.py` files pinned by SHA-256 from Orca-System revision
`d046e6571acef31538ca0e8efc76cf1976961663` (raw Git blobs when a checkout converts CRLF), and run
the real `launch-worker.py` / `resolve-model.py` entry points as `__main__` under a Python audit
hook that permits reads only under the fixture root and Python installation roots, writes only
under the fixture root outside the staged source copy, and refuses process/socket operations.
The rows cover Q01–Q13 (24 launcher invocations), P01–P05, S01–S02 and I01; Q01, Q12, Q13, P01
and P02/P03 also run the real resolver CLI (including explicit `-ThresholdsPath` invocations)
and compare `candidates[0]`, `excluded` and `choiceReport` directly with the matching launcher
envelope. R01 is recorded as a case verdict in `summary.json` without requiring Python, and the
serialization barrier tests remain in `server-v2.test.js` and `oabc-activate-race.test.js`.
The guard hook records receipt counters and never stores real paths; `ORCA_W2_EVIDENCE_DIR` (an
absolute directory outside the checkout) receives sanitized `result.json`, `envelope.json`,
`audit.jsonl` per case and a `summary.json` manifest. Resolver stdout/evidence keeps only the
allowlisted fields and evidence records the probed Python version; tooling failures, child
timeouts and missing guard receipts still write a FAIL case artifact with the failure stage.
One ten-minute deadline covers the whole matrix and cancels the active child process tree.
Normal `npm test` without launcher tooling skips only the cross-language rows with a readable
`MISSING_PYTHON` / `MISSING_LAUNCHER` reason; `ORCA_W2_REQUIRE_LAUNCHER=1` makes missing or
broken tooling a failure (with FAIL case artifacts for each affected case). The acceptance
command is:

```sh
# with absolute PYTHON=..., ORCA_MODEL_PROFILE_DIR=<system-root>/tools/model-profile,
# ORCA_W2_REQUIRE_LAUNCHER=1 and ORCA_W2_EVIDENCE_DIR=<absolute path outside the checkout>
npm run build:test
node --test --test-name-pattern 'Item 319 W2: Store-to-launcher' dist-test/server-v2.test.js
```

The fixture rows use `ORCA_CONSOLE_ALLOWED_READ_ROOTS` temporarily for the fixture root so the
Store accepts the three source paths without changing production allowed-root rules. Audit
dry-run records are builder-level evidence written under `builder-audit/` after the CLI finishes;
the CLI's own dry-run writes no audit JSONL. Launcher pytest failures on the Orca-System side are
tracked separately and are not part of these Node tests.

บน Windows `npm test` ต้องใช้โฟลเดอร์ TEMP ที่ที่อยู่ยาวไม่เกิน 64 ตัวอักษร ถ้ายาวกว่านั้นจะหยุดพร้อมบอกวิธีแก้
(ตั้ง `TEMP` และ `TMP` เป็น `%LOCALAPPDATA%\Temp`) เพราะบอทจำลองอยู่ใต้ TEMP และที่อยู่ไฟล์ของ Windows ยาวได้ไม่เกิน 259;
เดิมเทสต์กลุ่มเขียนไฟล์ตอบ `409 path-unsupported/kept-too-long` ทั้งที่แอปไม่ได้ผิด. ชื่อโฟลเดอร์ของเทสต์กลุ่มนี้จึงย่อเป็น `owr-`, `obw-`, `obr-`.

Suite temporary directories are created through `src/test-temp-dirs.ts` (test code) or
`tools/suite-temp-dirs.mjs` (JavaScript suite scripts). Every directory is created inside one
per-run root, `%TEMP%\orca-suite-<runId>\`; the helper creates that root lazily on first use and a
direct run publishes it to child processes through the same environment variables the wrapper uses,
along with an owner token. The wrapper writes the run id, token and a `wrapper` provenance line
into a private `.orca-suite-owner` marker inside the root; a standalone direct `tools/suite-temp-dirs.mjs`
run writes the same marker with only the run id and token (two lines) and never the wrapper line. A
process inheriting `OABC_SUITE_TEMP_ROOT` / `OABC_SUITE_TEMP_RUN_ID` must present a valid
`OABC_SUITE_TEMP_OWNER_TOKEN` and match that regular, non-linked marker (including the wrapper
provenance line under the wrapper) before the root is trusted, and unowned or unmatched inherited
roots are rejected.
The wrapper owns the root and deletes only it (and its synthetic home) through the shared verified
cleanup helper in `tools/suite-temp-dirs.mjs`, which rechecks temp-root containment, the owner marker
token, the run-root identity and links before removing the root itself. Ownership is validated on
this process's run root and child temp directories, never on the shared OS temp parent (which may be
owned by `SYSTEM` on Windows or `root` on `/tmp`). The final root removal re-verifies the owner token
while removing the marker by its relative name inside the chdir'd verified root, then performs a
fresh relative `lstat`/`fstat` identity and ownership check from the verified parent `cwd`
immediately before the root `rmdir`. It prints
one unique `ORCA_SUITE_ROOT_OWNER <runId> <path>` line before starting the child; the control runner
accepts exactly one matching line and only removes that exact path. Helpers refuse to remove a path
outside the root, and the journal is diagnostic only, never a deletion target. Cleanup never calls
path-based recursive `rm`/`rmSync`; it walks entries, opens and checks the parent directory handle
with `fstat`/`lstat` (non-link, matching device/inode), re-verifies the owner token, and switches to
the verified parent as the working directory before the final relative `lstat`/`fstat` check and
`unlink`/`rmdir` call, so validation is bound to the verified directory and not separated from the
mutation by an absolute-path lookup. The wrapper reads the journal and guard log through an opened file descriptor and
checks both `fstat` and `lstat` (regular file, `nlink === 1`, same device/inode, no symlink or
junction). `npm test` and the
`test:oabc-ui`, `test:oabc-e2e`, `test:oabc-visual`, `test:oabc-visual-cleanup` and
`test:suite-temp-cleanup` scripts run through `tools/run-suite-with-temp-check.mjs`. The wrapper does
not try to prove that every descendant process stopped: a process that outlives the suite can only
touch this run's own root. After the child ends it scans the run root for leftover test directories
(the wrapper's own `home` is not a leak), reports them as a warning, and tries the guarded root
removal once. A leftover directory or a root removal failure is a warning only: the wrapper prints
`suite temporary directory retained: <CODE> run <runId> entry <relative>` with an allowlisted errno
and preserves the suite's original exit code/signal, timeout failure and bots-path guard failures.
On timeout it tree-kills the launcher while it is still alive, bounded and with one fallback signal;
if the launcher still does not stop it reports `launcher did not stop`, skips deletion and exits
non-zero. That timeout tree-kill is unchanged (see `known-issues.md` for its numeric-target risk).
The wrapper holds its `.orca-suite-owner` marker file open until end cleanup. After the npm child
starts, Windows launches one separate best-effort pass (`reapOldSuiteRoots()` in
`tools/suite-temp-dirs.mjs`) as an unref'd child with an unref'd warning channel; the wrapper never
awaits it. The pass scans direct temp children named `orca-suite-<runId>` (and `.old` aliases),
trusts only a canonical direct non-link directory with a matching regular single-link owner marker
carrying the `wrapper` provenance line (run ID and token), refuses links and junctions, and requires
a root older than 24 h for base roots. It renames an eligible root to the same name plus `.old`; an
occupied target or refused rename warns
with the same retained text and leaves the root. After the rename it rechecks identity and marker,
then uses a scoped override of the existing guarded walker (`removeVerifiedSuiteTempTreeSync`) to
delete contents, the marker last and the empty root. On a later pass it resumes marked `.old` roots
after interruption and, if the marker was already removed, removes only an empty unmarked `.old`
alias with an empty-only `rmdir` of that exact alias; nonempty unmarked aliases stay. Links,
junctions, foreign or mismatched markers, unmarked roots (including old `%TEMP%\orca-suite-*`
folders from before this change), standalone direct `tools/suite-temp-dirs.mjs` roots with their
two-line marker, unmarked direct `src/test-temp-dirs.ts` roots and all POSIX stale roots are left
alone. The accepted rename limit is a mapped view without an open handle in an old
test-data folder. Stale cleanup never fails or blocks a run. `suite-temp-cleanup.test.js`, the leak
control and the locked-root control prove the detections and both retention paths. Each suite still
tries removal once in its own `after`/`finally` hooks; creating the root installs the synchronous
exit hook, which also tries once. `cleanupSuiteTempDir`/`cleanupSuiteTempDirs` in
`src/test-temp-dirs.ts` do not throw or retry with timers: a locked directory prints the retained
warning and stays registered for the one exit-hook attempt. The visual capture directory is created
exclusively with `mkdtemp` outside the run root; a successful run removes only its own directory, a
failed run (including setup failures such as missing Chrome or a failed runtime root creation)
keeps and prints it, and a caller-supplied `OABC_VISUAL_OUT` is never deleted. UI teardown uses the
same shared Chrome stop and then tries profile/data removal once, even when exit is still pending;
an unconfirmed main stop fails and a folder removal failure only warns.

A test file that still owns a running child (its handle plus piped stdio) or a listening HTTP server
when its tests end never exits: `node --test` waits for the test-file process, prints no summary and
the run sits until the suite wrapper timeout. `dist-test/test-child-processes.test.js` demonstrates
that with a real nested `node --test` (an unreleased piped child keeps the runner alive; destroying
its pipes and `unref()`-ing it lets the runner finish). This is one demonstrated way a run can stall;
it is **not** an explanation of the historical `server-v2.test.js` stall, which is still unexplained.
`src/test-child-processes-test-support.ts` is the shared guard: `trackTestChild(child)` registers
the original non-detached child and its `exit` listener immediately; `stopTestChild(child)` returns
the shared memoized `Promise<{ stopped: boolean; exited: boolean }>`. An already exited child gets
no signal; otherwise the child gets one `child.kill('SIGKILL')` through its original handle (on POSIX
from a timer so libuv's reap batch has finished), then up to 1 s for `exit` (`close` is irrelevant).
If exit is still pending on Windows, `child.kill(0)` is called once while the spawned handle is
still held: `false` without a synchronous error means ESRCH on that handle and sets `stopped` only;
`true`, an emitted error or a throw leaves the stop unconfirmed. The helper never reads
`child.killed`, looks up a PID, searches the process list, sweeps a marker or tree/group-kills.
Destroying the child pipes and unref'ing happens when exit is pending. The synchronous `exit` hook
may signal once on Windows through an untried original handle; on a hard crash Node's kill-on-close
job normally stops direct non-detached children, though grandchildren can break away. The same stop
is used after a timeout and for plain Node children in helper tests; `launchHeadlessChrome` close,
startup catch, test `finally` and file `after` hook all share it. `closeFixtureResources` and
`closeFixtureServer` close the browser/CDP side first, then close the fixture HTTP server and its
sockets within the existing 5 s bound; they return aggregated `failures`, `chromeStopped` and
`chromeExited`. Callers attempt each profile/data directory removal once even when exit is pending;
folder removal failures only warn, while assertions, startup/unexpected exits, timeouts, server
failures and an unconfirmed main stop fail the test; a fixture boundary also fails an unexpected
Chrome exit delivered before teardown, and a fixture startup failure after listen still closes the
fixture server on every outcome. Diagnostics use fixed text plus an allowlisted
errno code (`ENOENT`, `EPERM`, `EBUSY`, `ETIMEDOUT`, `EACCES`, `EEXIST`, `ENOTEMPTY`, `EIO`; otherwise
`UNKNOWN`); retained-directory warnings add the run ID and relative entry, never a path, name,
signal, killed flag, error message or stack. The form-dialog Chrome evidence still counts only
active-profile and settings writes (plus the separate template-request count) and ignores the
read-only debounced `/api/warnings` POST when asserting that blocked dialogs send no write.
`test-child-processes.test.js` replaced its raw-PID fixtures with finite Node fixtures that clean
through their original handles: normal stop (one SIGKILL, memoized), already exited (zero kills),
live main whose kill does nothing (fails), pending Windows exit with held-handle ESRCH, an
independent decoy that survives a reused process number, server close on a failed browser stop with
a nested `node --test` file exiting with its summary, bounded fixture-server timeout and the errno
allowlist. A leftover `%TEMP%\orca-suite-*` directory only shows that cleanup did not finish; the
retained warning names the run ID and relative entry, not the handle that kept a run alive, and
force-exit is not evidence for it.

`src/oabc-ui.test.ts` also drives the two shipped interfaces in headless Chrome over CDP against a
real `server-v2` with an injected fixture `CliRunner` and a temporary `DATA_DIR` (no live tunnel
process). The OABC surface goes Settings › Advanced, selects `tailscale-funnel` and a configured
`cloudflare-tunnel`, and clicks the real Save control: an empty password must show the UI rejection
and leave the saved mode `off` without any mode request, while a typed owner password must appear as
`currentPassword` in `/api/remote-access/mode`, return `200`, and leave the field empty. The legacy
`public/app.js` surface repeats cancel, empty-modal and valid-modal submissions for both public
modes. Chrome is required for this test; when it is not found the test skips with a message and
`OABC_CHROME_PATH` can point at a local executable.

**Part F backup UI (item 389 + item 391):** `src/oabc-part-f-ui.test.ts` (16 cases) is a
VM/fixture suite compiled to `dist-test/oabc-part-f-ui.test.js`; it exercises the backup
settings/status/preview/approval/recovery copy and controls in EN/TH, independent capability-flag
disabled states, owner password clearing and non-persistence, hostile-path/secret suppression,
redacted line diff rendering (context/add/remove, line-number-only redacted markers, `textTruncated`,
unavailable reason labels, `diffTruncated`/`omissionsTruncated`/`manifestTruncated` warnings),
`409 unsafe-label`/`soul-changed` EN/TH copy, local bots and verified pack selectors (safe
resolved/unresolved and complete/partial options, skipped reasons, selection filling inputs, folder
fallback errors), the persisted Windows switch (`backup.notifyWindowsOnFailure` via backup settings
POST with owner-password modal, cancel/failure revert, saved notice, refresh survival), the queued
post-approval status refresh behind an in-flight load (exactly one follow-up GET), `App` list-route
API state transitions, and all three interrupted-write recovery choices including unreadable
markers/checkpoints. `src/oabc-ui.test.ts` adds an integrated headless-Chrome fixture case against a
real temporary `Store`/`DATA_DIR`/bot root/Chrome profile (with the swap helper as a fixture) that
covers the persisted Windows switch POST + `settings.json` value + refresh, local bots selector,
real redacted line diff in the rules preview, Git-checkout folder refusal, rules preview/confirm with
password clearing, scheduled omission approval, the verified pack selector for alternate restore,
named/alternate restore and Keep. Run both with
`node --test dist-test/oabc-ui.test.js dist-test/oabc-part-f-ui.test.js` (113 tests) or
`npm run test:oabc-ui`; run only the Part F file with `npm run test:oabc-part-f-ui` or
`node --test dist-test/oabc-part-f-ui.test.js`. `src/oabc-preview-diff.test.ts` and
`src/oabc-list-notify-routes.test.ts` are compiled to `dist-test/oabc-preview-diff.test.js` and
`dist-test/oabc-list-notify-routes.test.js`, registered in `package.json` `test:all` (now 50 test
files = 49 `dist-test` + `tools/oabc-visual-cleanup.test.mjs`) and dedicated
`test:oabc-preview-diff` / `test:oabc-list-notify-routes` scripts (19 tests combined). No new public
file was added, so `PUBLIC_FILES`, `DIST_FILES` and package allowlists in `scripts/artifact-rules.mjs`
are unchanged; the previous backend gaps (1–3) are closed by item 391 and the persisted switch still
notes native OS toast delivery is not wired, as recorded in `known-issues.md`.

Item 363 build-order piece 1 adds reducer/documentation coverage in
`src/profile-editor-state.test.ts` for the read-after-Save contract (both reply orders, 200/400/409/
network-0/auth-loss, later edits, the tagged follow-up/no-loop guard, Delete, the PB3 fresh baseline
and the design 08 wording). The real-Chrome PB3/PB6/PB7/P3 cases are not part of this piece and must
be added after the T2 merge; the targeted file runs with
`npm run build:test && node --test dist-test/profile-editor-state.test.js`.

Item 363 build-order piece 2 adds `public/components/render-gate.js` to `PUBLIC_FILES` and
`public/index.html` (loaded before `profile-editor-state.js` and `app.js`) and 11 focused cases at
the end of `src/oabc-browser-evidence.test.ts`: helper artifact/size/load order, focused-text hold
with `Refresh pending.`/`Refresh now` and blur release, outside-viewport pointer release with one
next-click request, filled-password deadline clearing/announcing while ordinary text survives,
open-select hold until Escape, replacement `#profileSelect` focus with `preventScroll`, RP1/RP2
refused choices with refocused selects, RP3/RP4 failed desktop and PC-policy switches reverting in a
held Settings root, RP7 two real ArrowDown changes, RP10 identical-row quick edits, and RP11 quota
guard clamp plus Discard. Run them after `npm run build:test` with
`node --test --test-name-pattern "363 S2" dist-test/oabc-browser-evidence.test.js`. The existing VM
sandboxes in `src/oabc-ui.test.ts`, `src/oabc-swarm-copy.test.ts` and
`src/oabc-activate-race.test.ts` load `render-gate.js` before `app.js` so standalone evaluation
matches the page. The earlier review probe script can be appended to a copy of the compiled
evidence test and run with `--test-name-pattern "^RP"`; on this piece RP1–5, RP7 and RP10–11 pass
while RP6/RP8/RP9 await piece 4.

Item 363 build-order piece 3 adds 4 focused real-Chrome cases at the end of
`src/oabc-browser-evidence.test.ts` (pattern `"363 S3"`): Advanced pending-choice reconciliation,
per-visit reads, snapshot hint one-read-per-mode ordering and newer-reply wins with the separate
status/form roots; EN/TH saved-notice locale plus same-Settings-rail retention of a held status
read; failed status keeping the filled form root mounted with Save disabled and zero POST until a
200 read recovers; and current shell/Check status/Save/snapshot 401s through the shared sign-in
form with no local Retry and empty hidden password, plus an inert older-session 401. Run them with
`node --test --test-name-pattern "363 S3" dist-test/oabc-browser-evidence.test.js`. The static
`src/oabc-ui.test.ts` Fetch assertion now requires `remoteApi` for `/api/remote-access` and
`/api/remote-access/mode` instead of direct `fetch(...)`; the existing OABC remote-access browser
flow and the G2 adapter OABC refresh 401/403 and auth-session Chrome tests remain the related
regression checks. `src/oabc-g2-adapter-browser.test.ts` was not edited.

Item 363 build-order piece 4 adds 7 focused cases at the end of `src/oabc-browser-evidence.test.ts`
(pattern `"363 S4"`): static helper 160-line/no-`redraw.js`/no-mount-registry check, RP6 held
Show/Hide with zero POST for an already-satisfied intent and the next click sending the real hidden
array, RP8 held Move after reorder with an effective step from the fresh position, held blocked
Remove reorder and vanished-target toast/repaint, held department-rule and choice Remove reorder and
vanished-target guards, RP5 worker edit clearing the Auto-pick preview, and RP9 for both 200 and
500 replies (leave clears the pending preview, returning or another profile is blank, late replies
leave the detached host untouched both when fulfilled away and after returning). Run with
`node --test --test-name-pattern "363 S4" dist-test/oabc-browser-evidence.test.js`; the earlier
`363 S2`/`363 S3` patterns and `oabc-ui`, `oabc-swarm-copy`, `profile-editor-state` and
`oabc-activate-race` suites remain the related regression checks. Running the historical
`363-P2-review3-probes.js` against this tree passes RP1–5, RP7, RP8 and RP10–11; its RP6 assertion
needs request-body capture the old synthetic harness does not provide (the real-server S4 test
covers it), and its two RP9 probes assert the superseded "result appears on return" expectation
(design now requires blank on return). `src/oabc-g2-adapter-browser.test.ts` was not edited.

The suite wrapper (`tools/run-suite-with-temp-check.mjs`) installs the preload guard
(`tools/bots-path-guard.cjs`) in the npm process it starts and in descendants that inherit its
`NODE_OPTIONS` unchanged. The wrapper resolves the real `~/.orca/bots` root before its child
tests can override `HOME`/`USERPROFILE` and passes it as `OABC_REAL_BOTS_ROOT`; the guard checks
the wrapped `node:fs` and `node:fs/promises` path APIs, including `openAsBlob` and
`realpathSync.native`, and refuses paths under that root, including junction or symlink aliases.
On Windows it first normalizes forward slashes and strips `\\?\`, `\\.\` and `\??\` namespace
prefixes (including `UNC` forms). It first runs an independent lexical containment check on the complete
normalized path spelling (blocking lexically contained paths even when intermediate directories do
not exist), then walks the raw path segment by segment with `lstat` (never `realpath` for the walk,
and without lexical `..` resolution before any symlink/junction at the current segment is resolved),
replacing a link only with its `readlink` target segments and refusing as soon as a step would enter
the protected root, so the protected root itself is never probed. An intermediate lookup error still
re-checks the remaining normalized path against the protected root before reporting outside. The guard log path and configurable run root are checked
against the protected root lexically/segment-by-segment before any `realpath` call probes them. Native
`fs.glob`, `fs.globSync` and `fs/promises.glob` are refused outright while the guard is active,
because their traversal could follow a descendant link into the protected root before results are
validated. It appends a line to its run-local log when a caller catches a refusal, and the wrapper
fails the run when that log is non-empty. This coverage applies only to commands that invoke the wrapper
(including `npm test`, `npm run test:oabc-ui` and `npm run test:oabc-e2e`); direct runs such as
`npm run test:all`, any `*:inner` script, or `node --test ...` are not wrapper-guarded.
Descendants that replace `NODE_OPTIONS` are not covered either. When the wrapper provides
`OABC_SYNTH_HOME`, the same preload also redirects `os.homedir()` to that directory inside the
run root, so default source paths resolve there while the process environment stays real (real
Chrome refuses remote debugging when `USERPROFILE` is overridden, and the browser fixtures
inherit it); a test that sets its own `HOME`/`USERPROFILE` keeps the native resolution.
`src/app.test.ts` and `src/server-v2.test.ts` preload `src/test-home-isolation-test-support.ts`
so direct filtered runs isolate their default home and both write only synthetic source files;
this does not install the bots-path guard for those direct runs. The guard regression checks use
synthetic protected roots and cover missing paths, `..`-prefixed child names, `openAsBlob`,
`realpathSync.native`, refusal of `glob`/`globSync`/`promises.glob`, and refusal propagation through
the suite wrapper.

P2 has two separate last-good concepts. `oabc-settings-tools` keeps successful Orca read snapshots
in memory per service instance and returns them as stale after a later source failure; its unit test
performs that fresh-read-then-unavailable sequence. The browser Home offline check intercepts and
modifies the static preview fixture only; it does not exercise recovery from that service cache, which
is not wired into the browser or server route.
Saturday ยังต้องทดสอบ screen-reader order, forced colors, reduced motion และ 320 px ที่ 200% zoom;
OABC stores ด้วย `npm run test:oabc-store`, OABC foundations ด้วย
`npm run test:oabc-foundations`, OABC backup/folder/retention/retention-run/schedule/settings/restore
ด้วย `npm run test:oabc-backup` และแยกเฉพาะทางด้วย `npm run test:oabc-backup-retention`,
`npm run test:oabc-backup-restore`, `npm run test:oabc-backup-schedule`,
`npm run test:oabc-backup-settings`, `npm run test:oabc-backup-folder`,
`npm run test:oabc-backup-notify`, `npm run test:oabc-backup-retention-run`,
`npm run test:oabc-preview-diff`, `npm run test:oabc-list-notify-routes` และ
`npm run test:oabc-bot-write` ส่วน asset/brand inventory ใช้ `npm run test:brand-assets`).

`build-artifacts` และ `scripts/verify-production-dist.mjs` ใช้ allowlist เดียวกันจาก
`scripts/artifact-rules.mjs`:

- production `dist/` ต้องมีไฟล์ครบ 51 ไฟล์และ directory `adapters/` เท่านั้น; ไฟล์หรือ
  directory ที่เกินมา, ไฟล์ที่หายไป, symlink/junction/reparse point, entry ชนิดอื่น และไฟล์ที่อ่าน
  ไม่ได้ ทำให้ตรวจล้มเหลวทันที (fail closed) — รายการคือ
  `adapters/{autopick,departments,orca-cli,quota,remote-access}.js`,
  `{app,migration,oabc-archive-index,oabc-backup-acl,oabc-backup-folder,oabc-backup-notify,oabc-backup-restore,oabc-backup-retention-run,oabc-backup-retention,
  oabc-backup-schedule,oabc-backup-settings,oabc-backup,oabc-bot-recovery,oabc-bot-work,oabc-bot-write,oabc-feature-flags,oabc-git-guard,oabc-live-read,oabc-locks,oabc-operations,
  oabc-owner-view,
  oabc-path-guard,oabc-rules-conflicts,oabc-rules-render,oabc-rules-skills,oabc-rules-store,oabc-rules-target,oabc-scaffold-apply,
  oabc-scaffold-ignore-git,oabc-secret-approvals,oabc-settings-tools,oabc-store,oabc-write-routes,oabc-write,path-containment,policy,quota-policy,
  rate-limit,remote-access,reset-password-cli,routes,server-v2,server,store,types,unicode-case-fold}.js`
- `public/` ต้องมี 46 ไฟล์และ directory `assets/`, `assets/brand/`, `assets/fonts/`,
  `components/`, `next/` เท่านั้น (`next.html`, `next/{app,art,door,edit,find,kit,lang,logo,projects,settings,team}.js`, `next/style.css`, `app.js`, `favicon.ico`, `index.html`, `style.css`, `oabc.js`, `oabc.css`,
  `oabc-home-preview.json`,
  `components/{blocked-panel,choice-list,department-card,departments-panel,
  pairing-modal,profile-editor-state,qr-svg,quota-strip,render-gate,settings-panel}.js` และ OABC brand/font ชุด
  `assets/brand/OABC-{logo-light,logo-dark,app-icon,splash-light,splash-dark}.{svg,png}`
  กับ `assets/fonts/{SpaceGrotesk-VariableFont_wght.ttf,SpaceGrotesk-OFL.txt,ChakraPetch-Medium.ttf,ChakraPetch-SemiBold.ttf,ChakraPetch-Bold.ttf,ChakraPetch-OFL.txt}`).
  ตรวจ path แบบ normalized relative path, lstat ทุก entry ซ้ำ, ปฏิเสธ
  symlink/junction/reparse/non-regular/อ่านไม่ได้ และสแกนเนื้อหา JS/HTML/JSON/CSS/SVG
  ทุกไฟล์ด้วย forbidden pattern เดียวกับ `dist/`
- `src-tauri/icons/` ต้องมีไฟล์ exact 8 ไฟล์ (`icon.ico` multi-size 16–256,
  `icon.png` 512, `32x32.png`, `128x128.png`, `128x128@2x.png` 256 และ
  `tray-{16,24,32}.png`) และ `bundle.icon` ใน `tauri.conf.json` ต้องตรงกับรายการ
  ที่อนุมัติแบบ exact; ไฟล์ icon เกินมาหรือหายไปทำให้ build ล้มเหลว. ไอคอนทุกไฟล์และ favicon
  สร้างด้วย `tools/oabc-icons.py` จากภาพพิกเซลใน `public/next/logo.js`; แก้โลโก้แล้วต้องสร้างใหม่และแก้ค่า SHA-256 ใน `src/brand-assets.test.ts`
- ทุกไฟล์ใน `dist/` ถูกอ่านและสแกน identifier ต้องห้าม: static key identifier/material,
  key-import API, signing/verification call, proof hook และ test ACL/lock hook — ไม่ใช่แค่
  `oabc-backup.js`/planner สองตัว
- ตรวจ dist/public root และ ancestor chain (trust boundary: volume root + ordinary directories),
  ปฏิเสธ forbidden directory/link/broken import/argument/filesystem failures ด้วย stable reason
  code ที่ไม่มี absolute path หรือ raw stack trace
- ตรวจว่า production `oabc-backup-acl.js` คืน `acl-capability-unavailable` และ
  `oabc-backup-retention.js`/`oabc-backup-restore.js` เป็น pure planner (ไม่มี `node:fs`)
- Tauri `bundle.resources` ต้องตรงกับ map ที่อนุมัติแบบ exact (six entries: `../dist/` →
  `server/dist/`, `../public/` → `server/public/`, `../THIRD_PARTY_NOTICES.txt` →
  `THIRD_PARTY_NOTICES.txt`, `../package.json` → `server/package.json`,
  `../bot-system/templates/rules/` → `server/bot-system/templates/rules/`, และ
  `../oabc-swap-helper-pin.json` → `server/oabc-swap-helper-pin.json` ที่สร้างตอน bundle), ปฏิเสธ
  absolute/UNC/traversal หรือ resource ที่ไม่ได้รับอนุมัติ, `beforeBuildCommand` ต้องเป็น
  `npm run build && node scripts/verify-production-dist.mjs && node scripts/verify-production-package.mjs`
  แบบ exact, `beforeBundleCommand` ต้องเป็น
  `node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe` แบบ exact,
  `bundle.targets` ต้องเป็น `["nsis"]`, ต้องไม่มี `bundle.windows.certificateThumbprint`/`signCommand`
  (verifier ปฏิเสธเป็น `tauri-authenticode-signing-configured`) ทั้งใน `src-tauri/tauri.conf.json` และ
  `src-tauri/tauri.windows.conf.json` (ไฟล์หลังต้อง parse เป็น JSON object ได้, ไม่มี
  `tauri.windows.conf.json5`/`tauri.windows.conf.toml`/`Tauri.windows.toml`, ไม่งั้น fail-closed ด้วย
  `tauri-windows-config-invalid`/`tauri-windows-config-shape`/
  `tauri-windows-config-unsupported-format`), และ `scripts/tauri-build.mjs` ต้องส่ง
  `--no-binary-patching` (ไม่ส่ง `--no-sign` เพื่อคงการเซ็น updater `.sig`) รวมทั้งปฏิเสธ CLI
  `--config`/`-c` ที่มี signing key ชี้ไปยังไฟล์ที่มี signing key หรือไฟล์ override ที่เสีย/อ่านไม่ได้,
  env `CARGO_*TARGET*` (รวม `CARGO_BUILD_TARGET_DIR`), CLI `--target`/`-t`/`--target-dir` และ
  Cargo config `build.target-dir`/`build.target` (repo root, `src-tauri/`, ทุก parent directory
  ขึ้นไปจนถึง filesystem root, `CARGO_HOME`/user cargo home; TOML ที่ประกาศ table ซ้ำก็ fail-closed)
- `package.json.files` ต้องเป็น `dist/**`, `public/**`, `scripts/**`,
  `THIRD_PARTY_NOTICES.txt`, `README.md` แบบ exact; `prepack` รัน
  `scripts/verify-production-package.mjs` ซึ่ง**อ่านและสแกนทุกไฟล์ที่อนุญาต** (dist, public,
  scripts และ root files), ปฏิเสธ symlink/reparse/non-regular entry และไฟล์ที่อ่านไม่ได้แบบ
  fail closed, โดย **ไม่เรียก `npm pack`** (กัน recursion) และ build/Tauri beforeBuild เรียก
  checker เดียวกัน. ไฟล์ checker/verifier เองสร้าง pattern จาก fragment เพื่อไม่ให้มี identifier
  ต้องห้ามแบบต่อเนื่องใน source จึงถูกสแกนเหมือนไฟล์อื่นโดยไม่มีข้อยกเว้นรายไฟล์
- regression ของ package จะรัน `npm pack` จริง, แตก tarball แล้วเทียบรายการทั้ง 87 entry กับ
  allowlist (`dist/`, `public/`, `scripts/`, `package.json`, `LICENSE`, notices, README) และ
  สแกนเนื้อหาทุก entry ใน archive (ไม่จำกัดแค่ `dist/` หรือชื่อไฟล์); `src/`, test, `dist-test/`,
  test-support, fixtures, report หรือ checkpoint ต้องไม่ถูกบรรจุ

`npm run build` จบด้วย `scripts/verify-production-dist.mjs` (รวม public tree และ package
layout check) และ Tauri `beforeBuildCommand` ก็เรียก `npm run build` (ซึ่งรวม verifier) แล้วเรียก
dist verifier กับ package verifier ซ้ำอีกครั้ง.

```sh
cd src-tauri
cargo test
```

Swap helper pin manifest: `oabc-swap-helper-pin.json` at the app root is generated by
`node scripts/oabc-swap-helper-pin.mjs <built-helper>` (not committed; gitignored), read by
`ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` / `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE` override or
the default app-root manifest path, and enforced as `helper-unverified` when missing, malformed
or mismatched. `src-tauri/build.rs` writes an empty `helpers: []` placeholder only when the file
is absent (so `cargo test`/`cargo build` can validate the resource path; the empty manifest still
fails closed as `helper-unverified`). Tauri's `beforeBundleCommand` regenerates it from the built
release executable and packs it as `server/oabc-swap-helper-pin.json`. Pin-ordering invariant:
`scripts/tauri-build.mjs` always passes `--no-binary-patching` to `cargo tauri build`, because the
Tauri 2.13.1 bundler otherwise rewrites the main executable's bundle-type marker in place after
`beforeBundleCommand` (the package ships only NSIS, so the marker is not needed); it does not pass
`--no-sign` because that would also skip updater artifact signing. Authenticode signing, if ever
configured (`bundle.windows.certificateThumbprint` or `signCommand`), also rewrites the executable
after the hook, so the config must stay unsigned or re-pin strictly after signing; both the launcher
and the production verifier inspect `src-tauri/tauri.conf.json`, an optional
`src-tauri/tauri.windows.conf.json` overlay, and reject `tauri.windows.conf.json5` /
`tauri.windows.conf.toml` / `Tauri.windows.toml` or malformed overlays fail-closed; the launcher also rejects CLI
`--config` / `-c` values (inline JSON or referenced files) containing either signing key and malformed or unreadable override files.
The launcher also rejects Cargo output redirection fail-closed: environment names matching
`^CARGO_.*TARGET` (including `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET`, `CARGO_BUILD_TARGET_DIR`),
CLI `--target` / `-t` / `--target-dir`, and `.cargo/config.toml` / `.cargo/config` in the repo
root, `src-tauri/`, every parent directory of those up to the filesystem root, `CARGO_HOME` or
the user cargo home that set `build.target-dir` or `build.target` (unreadable, non-regular or
invalid TOML configs, including duplicate table headers or inline-table extension, also fail closed).

เทสต์ Rust อยู่ใน `lib.rs`, `server_manager.rs`, `tray.rs` และ `setup_contract.rs`
(จำนวนขึ้นกับระบบ บางเทสต์ทำเฉพาะ Windows). เทสต์ที่ spawn Node จะข้ามถ้าเครื่องไม่มี Node ที่ตำแหน่งที่เทสต์ตรวจ.

คำสั่งเสริม:

```sh
npm run build      # แค่ compile TypeScript
npm test           # build + unit/integration ทั้งหมด
```

เทสต์ถูกออกแบบให้ inject `CliRunner`, นาฬิกา และ `delay` ได้ จึงไม่ spawn Tailscale/Cloudflare จริง
และไม่ต้องรอเวลาจริง

### Evidence helpers for the P3 recheck

- **Proxy matrix (E-PROXY):** `src/proxy-matrix.test.ts` is the permanent
  36-case regression test from RECHECK-601510a section 2. Every case starts the
  real server on `127.0.0.1` with a temporary `DATA_DIR` and stub connectors.
  Forged proxy/Host/Origin/Sec-Fetch-Site requests must be denied with the
  documented code and must never echo the synthetic profile; an accepted
  proxy request must still get the remote `/api/state` projection
  (`canManageRemoteAccess: false`, no `dataDir`, projected profile names) and
  PC-only routes stay `403 PC_ONLY_ACTION`.
  `node --test --test-name-pattern "E-PROXY" dist-test/proxy-matrix.test.js`
- **Owner re-auth Chrome failure (E-REAUTH):** the real-browser test
  `real browser interaction enforces per-action owner re-auth for public modes
  in both shipped UIs` reports the failing UI step, Chrome's exit code/signal
  and redacted stderr (paths, account names, cookie/session values and the
  synthetic owner password are replaced). `dist-test/` must be built first, or
  the command runs a stale copy. Repeat it on the final HEAD with:

  ```sh
  npm run build:test
  npm run build
  node --test --test-name-pattern "real browser interaction enforces per-action owner re-auth for public modes in both shipped UIs" dist-test/oabc-ui.test.js
  ```

## 5. Build

```sh
npm run tauri:build:unsigned   # build ท้องถิ่น ไม่ต้องมี signing key
npm run tauri:build            # release build เปิด updater artifacts (ต้องมี key)
```

- ทั้งสองคำสั่งรัน `npm run build` ก่อน แล้วเรียก `scripts/tauri-build.mjs`
- script ใส่ `--remap-path-prefix=<home>=/build` เพื่อไม่ให้ path ผู้ใช้ติดไปในไบนารี
- script ส่ง `--no-binary-patching` ให้ `cargo tauri build` เสมอ (และไม่ส่ง `--no-sign`) เพื่อให้
  executable ที่ NSIS bundle ตรงกับ `server/oabc-swap-helper-pin.json` ทุกไบต์; ถ้ามีการตั้ง
  Authenticode signing (`bundle.windows.certificateThumbprint`/`signCommand`) ใน
  `tauri.conf.json`, `tauri.windows.conf.json` (หรือมี `.json5`/`.toml`/`Tauri.windows.toml` overlay) หรือ CLI
  `--config`/`-c` (inline หรือไฟล์ รวมถึงไฟล์ที่เสีย/อ่านไม่ได้) script จะหยุดก่อน build เพราะ signing แก้ executable หลัง
  `beforeBundleCommand` และทำให้ pin เก่า (ต้อง pin หลังเซ็นถ้าจะใช้); script ยังปฏิเสธ Cargo
  target/output-dir override (`CARGO_*TARGET*`, `--target`/`-t`/`--target-dir` และ Cargo config
  `build.target-dir`/`build.target` ใน repo root, `src-tauri/`, ทุก parent directory ขึ้นไปจนถึง
  filesystem root, `CARGO_HOME`/user cargo home รวมถึง config ที่เสีย/อ่านไม่ได้/TOML ไม่ถูกต้อง
  เช่นประกาศ table ซ้ำ) แบบ fail-closed
- `tauri:build` จะหยุดทันทีถ้าไม่ได้ตั้ง `TAURI_SIGNING_PRIVATE_KEY`
- `beforeBuildCommand` คือ
  `npm run build && node scripts/verify-production-dist.mjs && node scripts/verify-production-package.mjs`;
  `npm run build` ล้าง `dist/` ทั้งโฟลเดอร์ (`scripts/clean-dist.mjs`) แล้ว compile ใหม่และรัน
  verifier ตัวเดียวกัน จึงไม่มี `*.test.js` หรือ staging เก่าตกค้างใน production dist และ resource
  ที่ Tauri bundle จะถูกตรวจ public/package allowlist ก่อน build
- ไฟล์ที่ bundle: `../dist/` → `server/dist/`, `../public/` → `server/public/`, `../package.json` → `server/package.json`,
  `../THIRD_PARTY_NOTICES.txt` → `THIRD_PARTY_NOTICES.txt`, `../bot-system/templates/rules/` → `server/bot-system/templates/rules/`
  และ `../oabc-swap-helper-pin.json` → `server/oabc-swap-helper-pin.json` (สร้างโดย `beforeBundleCommand` จาก release executable)
- ผลลัพธ์ (unsigned หรือ signed): `src-tauri/target/release/bundle/nsis/`
  (ตัวติดตั้ง `.exe`; signed build มี `…-setup.exe.sig` เพิ่ม; ไม่มี `.nsis.zip`)

## 6. แก้ปัญหาที่พบบ่อย

| อาการ | สาเหตุ/ทางแก้ |
|---|---|
| เปิดหน้าแล้วขึ้น `503` / “settings เสียหาย” | `settings.json` parse ไม่ได้หรือ credential คู่ไม่ครบ; กู้จาก `backups/pre-v2-*` หรือแก้ไฟล์ด้วยมือ (อย่าลบแล้วปล่อยให้ว่างเพราะจะกลายเป็นยังไม่ตั้งรหัส) |
| มือถือกดสร้างรหัสจับคู่/สลับโหมดไม่ได้ | เป็น PC-only ตามดีไซน์; ต้องทำบนคอมหลัก |
| `429` | ติด rate limit/lockout; รอตาม `Retry-After` (สูงสุด 15 นาที หรือ bucket รวม 10 นาที) |
| เดสก์ท็อปขึ้น “เริ่มเซิร์ฟเวอร์ไม่สำเร็จ” | พอร์ตถูกใช้อยู่ (เช่น `npm start` ค้าง/`node.exe` เก่า) หรือ health ของโปรเซสอื่น; ปิดโปรเซสที่ยึดพอร์ต |
| ลืมรหัสผ่าน | ทำได้เฉพาะบนเครื่องคอมหลัก: รุ่น Windows คลิกขวา System Tray → **“รีเซ็ตรหัสผ่าน…”** แล้วกดยืนยัน (แอปจะหยุดและรีสตาร์ตเซิร์ฟเวอร์บนพอร์ตเดิมให้อัตโนมัติ); รุ่น Web ให้หยุดเซิร์ฟเวอร์ก่อนแล้วรัน `npm run reset-password` พิมพ์ `RESET` (หากเซิร์ฟเวอร์ยังเปิดอยู่จะออกด้วย exit `6`; ล้างเซสชันรหัสผ่านและรหัสจับคู่ที่ค้างอยู่ทั้งหมด คงมือถือที่จับคู่ไว้; อย่าแก้ `settings.json` ด้วยมือ) |
| ขึ้น Dialog “ต้องติดตั้ง Node.js 22” | ติดตั้ง Node.js 22 LTS 64-bit ด้วยตำแหน่งเริ่มต้นใน Program Files จาก nodejs.org (Node ที่ลงผ่าน nvm/fnm/Volta/scoop หรือโฟลเดอร์อื่นจะไม่ถูกค้นพบ — ดู [`known-issues.md`](./known-issues.md) §8) |
| ขึ้น Dialog “ไม่พบไฟล์เซิร์ฟเวอร์” | รุ่นติดตั้งให้ติดตั้งใหม่จาก GitHub Releases ส่วน dev ให้รัน `npm run build` |
| Cloudflare เปิดไม่ได้ | ตรวจ Named Tunnel, Host ของโดเมน, Protect with Access ใน connector และ HTTPS ที่ edge |
| Tailscale เปิดไม่ได้ | ยังไม่ล็อกอิน/ไม่เปิด MagicDNS/HTTPS/Funnel ACL; ดู `setupSteps` ในสถานะ |
| อัปเดตไม่ทำงาน | ตรวจ `latest.json`, signature, URL และ public key id ใน `tauri.conf.json` |
| ข้อมูลไม่อยู่ที่ที่คิด | ตรวจ `DATA_DIR`/`ORCA_CONSOLE_DATA_DIR` และโหมด (web ใช้ `./data`, desktop ใช้ `%USERPROFILE%\.orca\console-data`) |

การเซ็นและปล่อย release อยู่ใน [`release.md`](./release.md)

## ลองหน้าใหม่โดยไม่แตะตัวที่ใช้อยู่

1. `git clone --branch new-look <repo>` ลงโฟลเดอร์ใหม่ แล้ว `npm ci`
2. ปิด OABC ที่ใช้อยู่ คัดลอกโฟลเดอร์ข้อมูล (`DATA_DIR`) ไปไว้นอก repo แล้วเปิดตัวเดิมกลับได้ ห้ามแก้หรือย้ายของเดิม
3. ตั้ง `DATA_DIR` เป็นชุดที่คัดลอก, `PORT=3100`, `ORCA_CONSOLE_REMOTE_ACCESS=fake` (กันไม่ให้แตะ Tailscale/Cloudflare จริง) แล้ว `npm start`
4. เปิด `http://127.0.0.1:3100/` แล้วเข้าสู่ระบบด้วยรหัสเดิม (การเปลี่ยนรหัสหรือตั้งค่าในชุดนี้มีผลเฉพาะชุดที่คัดลอก)

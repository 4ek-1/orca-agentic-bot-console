# Orca Console — Release and signing

Index: [`docs/HANDBOOK.md`](../HANDBOOK.md) · Build steps: [`setup-run-test-build.md`](./setup-run-test-build.md)

---

## ขอบเขตแพลตฟอร์มของ release นี้

Release นี้รองรับเฉพาะ Windows (ตัวติดตั้ง Windows/Tauri + WebView2) เท่านั้น. Linux และ Android
**ยังไม่ได้ทดสอบและไม่รองรับใน release นี้**; ไม่มี artifact หรือขั้นตอน release สำหรับแพลตฟอร์ม
เหล่านั้น และห้ามอ้างว่าผ่าน.

## Build ก่อนเซ็น

```sh
npm run tauri:build:unsigned   # ทดสอบ build ท้องถิ่น ไม่ต้องมี key
npm run tauri:build            # สร้างและเซ็นในคำสั่งเดียว ต้องมี key
```

`tauri:build` จะหยุดทันทีถ้าไม่มี `TAURI_SIGNING_PRIVATE_KEY` และ script จะ remap path ของ home
ออกจากไบนารีให้อัตโนมัติ ผลลัพธ์อยู่ใน `src-tauri/target/release/bundle/nsis/`

Installer ต้องรวม [`THIRD_PARTY_NOTICES.txt`](../../THIRD_PARTY_NOTICES.txt) ไว้ใน resource root
และ header เดียวกันอยู่ที่ต้น `public/components/qr-svg.js` สำหรับ QR Code generator ของ Project Nayuki.

Desktop release build ต้องมี swap-helper pin manifest: `tauri.conf.json` `beforeBundleCommand`
รัน `node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe` หลัง cargo
build เสร็จ เพื่อสร้าง `oabc-swap-helper-pin.json` (gitignored ไม่ commit) จาก executable ที่ build
จริง แล้ว bundle เป็น `server/oabc-swap-helper-pin.json`; desktop shell ตั้ง helper เป็น
executable ของตัวเองและตรวจ SHA-256 pin นี้ก่อนเรียก write/restore. `scripts/tauri-build.mjs`
ส่ง `--no-binary-patching` ให้ Tauri CLI ทุกครั้งเพื่อไม่ให้ bundler เขียนทับ executable หลัง
`beforeBundleCommand` (ไฟล์ที่ติดตั้งจึงตรงกับ pin); ห้ามตั้ง Authenticode signing ใน
`tauri.conf.json` หรือ `tauri.windows.conf.json` (`bundle.windows.certificateThumbprint`/
`signCommand`) และต้องไม่มี `tauri.windows.conf.json5`/`tauri.windows.conf.toml`/`Tauri.windows.toml` เพราะ signing จะแก้
executable หลัง hook — launcher (รวม CLI `--config`/`-c`) และ production verifier จะหยุดแบบ
fail-closed; launcher ยังปฏิเสธ Cargo target/output override (`CARGO_*TARGET*`, CLI
`--target`/`-t`/`--target-dir` และ Cargo config `build.target-dir`/`build.target` ใน repo root,
`src-tauri/`, ทุก parent directory ขึ้นไปจนถึง filesystem root, `CARGO_HOME`/user cargo home)
แบบ fail-closed; ถ้าจะเปิด signing ภายหลังต้องสร้าง
pin หลังเซ็น executable เท่านั้น.

## เซ็นและ publish

ทำตามหัวข้อ **“Owner: signing a release” ใน `README.md`** เท่านั้น (ไม่คัดลอก secret มาที่นี่):

- สร้างด้วย `npm run tauri:build:unsigned` (ไม่ใช้กุญแจ) ได้ `Orca Agentic Bot Console_<version>_x64-setup.exe`; ห้ามแก้/ย้ายต้นฉบับ
- เซ็นสำเนาใน staging ด้วย `cargo tauri signer sign --private-key-path … --app-version <version> …` ได้ `….exe.sig` (Tauri v2 เซ็น `.exe` โดยตรง **ไม่มี `.nsis.zip`**).
  บอทที่เจ้าของสั่งรันคำสั่งนี้ได้ แต่ส่งได้แค่ที่อยู่ไฟล์กุญแจ ห้ามเปิด พิมพ์ คัดลอก ย้าย หรือส่งกุญแจกับรหัส ถ้าต้องมีคนพิมพ์รหัสให้หยุดแล้วให้เจ้าของรันเอง
- ตรวจด้วย `node tools/check-installer.mjs <setup.exe>`: ก่อนเซ็นใช้ `--app <orca-console.exe>` (ไม่มี path ของผู้สร้าง), หลังเซ็นใช้ `--signed <version>` (ลายเซ็นตรงกับ public key ใน `tauri.conf.json` และตรงเลขรุ่น)
- GitHub แทนช่องว่างในชื่อ asset ด้วยจุด จึงคัดลอกเป็น `Orca-Agentic-Bot-Console_<version>_x64-setup.exe` ที่ไม่มีช่องว่างตั้งแต่ก่อนเซ็น ตรวจ SHA-256 ตรงต้นฉบับ แล้วใช้ชื่อนี้ใน URL
  (`#label` ของ `gh release upload` เปลี่ยนแค่ป้ายแสดงผล ไม่ใช่ชื่อ asset)
- สร้าง `latest.json` (static manifest: `version`, `notes`, `pub_date`, `platforms["windows-x86_64"].{signature,url}`);
  `signature` = **เนื้อหา** ไฟล์ `.sig`, `url` = `https://github.com/4ek-1/orca-agentic-bot-console/releases/download/v<version>/Orca-Agentic-Bot-Console_<version>_x64-setup.exe`
- รัน `gh release create v<version> -R 4ek-1/orca-agentic-bot-console <3 ไฟล์>` **จากโฟลเดอร์ staging** (ใช้ชื่อไฟล์เปล่า; ไม่ใช่จาก checkout) อัปโหลด 3 ไฟล์ (setup.exe, .sig, latest.json) เข้า Release `v<version>`
  — endpoint ใน `tauri.conf.json` คือ `https://github.com/4ek-1/orca-agentic-bot-console/releases/latest/download/latest.json`
- ก่อนปล่อยทุกครั้งรัน `node tools/update-rehearsal.mjs` บน Windows (หัวข้อถัดไป)
- รุ่น 2.0.0 ปิดอัปเดตในแอปไว้ จึงต้องติดตั้ง 2.1.0 ทับด้วยมือหนึ่งครั้ง (ไม่ต้องถอนรุ่นเดิม) รุ่นหลังจากนั้นอัปเดตจากในแอปได้
- H5-5 กับไฟล์ที่ปล่อยจริงทำได้ครั้งแรกตอนมีรุ่นใหม่กว่า 2.1.0
- staging (สำเนา + `latest.json`) อยู่นอก repo เช่น `orca-console-<version>` ใต้โฟลเดอร์ release ส่วนตัวของเจ้าของ
- ตรวจ public key id ใน `src-tauri/tauri.conf.json` กับไฟล์ `.pub` ของ keypair จริงก่อนปล่อยทุกครั้ง

## ซ้อมอัปเดตในแอป (H5-5)

```sh
npm run build
node tools/update-rehearsal.mjs
```

สร้างแอปแยกชื่อ “OABC Update Rehearsal” รุ่น 0.0.1 และ 0.0.2 เซ็นด้วยกุญแจที่ทำขึ้นใหม่และลบทิ้งในรอบนั้น แจกไฟล์จาก `127.0.0.1`
แล้วตรวจว่า: ไฟล์ที่ถูกแก้ถูกปฏิเสธ, ไฟล์ดีติดตั้งและแอปเปิดกลับเอง, โฟลเดอร์ข้อมูลยังอยู่, OABC ที่ติดตั้งอยู่ไม่เปลี่ยน. เสร็จแล้วถอนแอปและลบของที่สร้างเอง
(`--keep` เก็บโฟลเดอร์งานไว้ดู). ต้องมี Rust, Tauri CLI, Node และอินเทอร์เน็ต; build สองรอบจึงใช้เวลา. ไม่ใช้กุญแจจริง ข้อมูลจริง หรือพอร์ต 3000.

cargo feature `rehearsal` ใช้กับตัวซ้อมเท่านั้น: ตั้งโฟลเดอร์ข้อมูลและพอร์ตแยก และอัปเดตโดยไม่ถาม. build ปกติไม่มี feature นี้ (`setup_contract.rs` ตรวจ).

## ถ้ากุญแจเซ็นหาย

เครื่องที่ติดตั้งแล้วจะอัปเดตจากในแอปไม่ได้อีก เพราะแอปเชื่อเฉพาะ public key ที่ฝังมา ต้องแจกตัวติดตั้งใหม่ให้ลงทับเอง.
เก็บสำเนากุญแจและรหัสไว้นอกเครื่องอีกที่หนึ่ง.

ห้ามเก็บ private key, passphrase หรือไฟล์ `.sig` ที่ยังไม่ publish ลง repo

> หลังปล่อย release แล้ว ให้ตรวจว่าข้อความใน `README.md` และเอกสารชุดนี้ยังตรงกับขั้นตอนจริง
> ถ้าเปลี่ยนวิธีเซ็น/ชื่อ artifact/รูปแบบ `latest.json` ต้องอัปเดตทั้งสองที่

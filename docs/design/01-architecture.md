# 1. โครงสร้างระบบ (Architecture, Security, Pairing, Remote Access, Schemas & Auto-pick)

## 1.1 ภาพรวมสถาปัตยกรรม (System Architecture)

Orca Console รุ่น Windows ใช้สถาปัตยกรรม **Desktop Shell (Tauri v2) ห่อ Local Web/API Server (Node.js + TypeScript)** เดิม เพื่อรักษาความเข้ากันได้กับรุ่นหน้าเว็บ (`web-v1`) และรองรับการเข้าถึงพร้อมกันจากหลายอุปกรณ์ (หน้าต่างบน Windows, เบราว์เซอร์มือถือจากทุกเครือข่ายขณะคอมเปิด, และแอป Android ในเฟสถัดไป) โดยใช้แหล่งข้อมูลเดียวคือ `%USERPROFILE%\.orca\console-data\`

**หัวใจด้านเครือข่าย (อัปเดต 28 พ.ย.):** Backend ฟังเฉพาะ **`127.0.0.1:<port>` (Loopback เท่านั้น)** ใน **ทุกทางเลือกการเข้าถึงระยะไกล** ไม่เปิด HTTP เปล่าออก LAN และไม่ต้องเปิด Inbound Windows Firewall พอร์ต 3000 ส่วนช่องทางเข้าถึงระยะไกลทั้ง 3 แบบ (และโหมด "ปิด") เป็นเพียง **ประตูส่งต่อภายนอก (External Door)** ที่ส่งคำขอเข้ามาที่ `http://127.0.0.1:<port>` โดยสลับได้จากหน้าตั้งค่าบนเครื่องคอมหลักโดยไม่ต้องแก้โค้ด

```text
                        ┌──────────────────────────────────────────────────────────┐
                        │               เครื่องคอม Windows ของเจ้าของ                 │
                        │                                                          │
  ┌───────────────────┐ │  ┌────────────────────────────────────────────────────┐  │
  │  System Tray Icon │◄┼──┤          Tauri v2 Desktop Shell (Rust)             │  │
  │  Autostart / Menu │ │  │  • WebView2 แสดง UI จาก http://127.0.0.1:3000      │  │
  └───────────────────┘ │  │  • ตรวจ Node.js >= 22 (ไม่พบแสดง Dialog ภาษาไทย)     │  │
                        │  │  • คุมวงจรชีวิต Node Backend (เปิด/ปิด/รีสตาร์ท)      │  │
                        │  │  • Auto-updater (GitHub Releases + Minisign)       │  │
                        │  └────────────────────────┬───────────────────────────┘  │
                        │                           │ spawn / loopback healthcheck │
                        │                           ▼                              │
                        │  ┌────────────────────────────────────────────────────┐  │
                        │  │    Orca Console Backend (Node.js + TypeScript)     │  │
                        │  │    • HTTP Server ฟังเฉพาะ 127.0.0.1:3000 เสมอ       │  │
                        │  │    • Auth 2 ช่องทาง: จับคู่มือถือ (per-device pass)  │  │
                        │  │      + รหัสผ่านสำรอง (async scrypt, 7d / 30d)       │  │
                        │  │    • Rate Limit + หน่วงเวลา + Lockout (Login/Pair) │  │
                        │  │    • Loopback-only: Setup / Pairing / Mode Switch  │  │
                        │  │    • Policy / Warnings / Auto-pick (Dynamic Quota) │  │
                        │  └──────┬──────────────────────┬──────────────────────┘  │
                        │         │ Read/Write           │ Read-only (Allowed      │
                        │         ▼                      │ Roots เท่านั้น ห้าม UNC) │
                        │  ┌────────────────┐    ┌───────▼───────────────────────┐ │
                        │  │ console-data   │    │ แหล่งข้อมูลภายนอก (อ่านอย่างเดียว)│ │
                        │  │ (%USERPROFILE  │    │ • sunday\data\departments.json│ │
                        │  │  \.orca\...)   │    │ • sunday\data\thresholds.json │ │
                        │  │ • settings     │    │ • sunday\data\readings\latest │ │
                        │  │ • devices ★    │    │ • CLI: orca bot list --json   │ │
                        │  │ • sessions     │    │ • CLI: orca account list      │ │
                        │  │ • profiles/    │    └───────────────────────────────┘ │
                        │  │ • active-prof  │                                      │
                        │  │ • depts-cfg    │    ┌───────────────────────────────┐ │
                        │  └──────┬─────────┘    │ Remote Access Door (เลือก 1 จาก│ │
                        │         │              │ 4 โหมดในหน้าตั้งค่าบนคอมเท่านั้น)│ │
                        │         │              │ 1) Tailscale Funnel [ค่าเริ่ม] │ │
                        │         │              │ 2) Tailscale Serve (ส่วนตัว)   │ │
                        │         │              │ 3) Cloudflare Named Tunnel    │ │
                        │         │              │ 4) Off (ปิด — เฉพาะ PC)       │ │
                        │         │              │   → ทั้งหมดส่งเข้า 127.0.0.1  │ │
                        │         │              └──────────────▲────────────────┘ │
                        └─────────┼─────────────────────────────┼──────────────────┘
                                  │ อ่านตรง (JSON)               │ HTTPS (ทะลุ CGNAT)
                                  ▼                             │
                     ┌──────────────────────────┐               │
                     │ บอทใน Orca (Friday,      │     ┌─────────┴─────────────────┐
                     │ หัวหน้าแผนก, Sunday)     │     │ มือถือ / แท็บเล็ต / Android │
                     └──────────────────────────┘     │ • จับคู่ด้วย QR/รหัส 10 นาที│
                                                      │   → ได้ per-device pass   │
                                                      │ • หรือล็อกอินด้วยรหัสผ่าน   │
                                                      └───────────────────────────┘
```

### หลักการทำงานสำคัญของสถาปัตยกรรมนี้
1. **Single Source of Truth:** ทั้งหน้าต่าง Windows (WebView2), เบราว์เซอร์มือถือ, และแอป Android เรียกใช้ UI และ API จาก Node.js Backend ตัวเดียวกัน ไม่มี logic ซ้ำสองภาษา
2. **ฟังเฉพาะ `127.0.0.1` ทุกโหมด:** ไม่ว่าผู้ใช้เลือก `Tailscale Funnel`, `Tailscale Serve`, `Cloudflare Tunnel`, หรือ `Off` ตัวเซิร์ฟเวอร์ Node ยังคงฟังเฉพาะ `127.0.0.1:<port>` เสมอ ไม่มี HTTP เปล่าออกวง LAN และไม่ต้องเปิด Windows Firewall พอร์ต 3000
3. **รันเบื้องหลัง (Background & Tray):** เมื่อกดปุ่มกากบาท (`X`) ปิดหน้าต่าง โปรแกรมจะ **ซ่อนหน้าต่างลง System Tray** เพื่อให้ Backend ยังทำงานต่อสำหรับมือถือและบอท จะปิดโปรแกรมจริงเมื่อเลือก **"ออกจากโปรแกรม"** จากเมนู Tray เท่านั้น
4. **เปิดเองตอนเปิดเครื่อง (Autostart):** ใช้ `tauri-plugin-autostart` (`HKCU\...\Run`) พร้อม argument `--minimized` เพื่อเปิดทำงานเงียบๆ ที่ System Tray
5. **ใช้ Node.js บนเครื่องพร้อมแจ้งเตือนชัดเจน:** Tauri เรียก `node.exe` ที่ติดตั้งบนเครื่อง (ขั้นต่ำ **Node.js 22 LTS** ขึ้นไป) หากไม่พบหรือเวอร์ชันต่ำกว่าเกณฑ์ ต้องแสดง **หน้าต่างแจ้งเตือนภาษาไทยพร้อมลิงก์ `https://nodejs.org/`** และ **ห้ามปิดเงียบ**
6. **รุ่นหน้าเว็บเดิมยังใช้ได้:** รัน `npm start` (`node dist/server.js`) ได้ตามปกติโดยไม่ต้องเปิด Tauri (ค่าเริ่มต้นฟัง `127.0.0.1:3000` เช่นเดียวกัน)

---

## 1.1.1 สถาปัตยกรรมความปลอดภัย ระบบจับคู่มือถือ และ 4 โหมดการเข้าถึงระยะไกล (Security Architecture)

มาตรการต่อไปนี้เป็น **ข้อบังคับในแบบ** (ครอบคลุมผลตรวจความปลอดภัยก่อนเปิด Public และคำตัดสิน 28 พ.ย. เพื่อรับมือกับการเปิด **Tailscale Funnel** ซึ่งเป็นลิงก์สาธารณะที่ค้นพบได้ผ่าน Certificate Transparency logs):

### 1. โหมดการเข้าถึงระยะไกล 4 ทางเลือก (Remote Access Doors — สลับได้ในหน้าตั้งค่า)
ทุกโหมดส่งต่อเข้า `http://127.0.0.1:<port>` และต้อง **ปิดประตูเดิมให้สะอาดก่อนเปิดประตูใหม่** (เช่น `tailscale funnel reset` / `tailscale serve reset` / หยุด `cloudflared` ที่แอปคุม) เพื่อไม่ให้มีประตูค้างเปิดซ้อนกัน:

| โหมด (`remoteAccess.mode`) | สถานะเริ่มต้น | การทำงานของประตู | เงื่อนไข & พฤติกรรมเมื่อยังไม่พร้อม |
|---|---|---|---|
| **`tailscale-funnel`** *(ค่าเริ่มต้น / Default)* | ปุ่มแนะนำในหน้าตั้งค่า (เริ่มเปิดจริงเมื่อเจ้าของกดเปิดบนคอมหลังตั้งรหัสผ่านแล้ว — **ไม่เปิดตอนติดตั้ง**) | `tailscale funnel --bg http://127.0.0.1:<port>` → ได้ `https://<node>.<tailnet>.ts.net` (TLS จบที่ `tailscaled` บน PC, มือถือไม่ต้องลงแอป) | ถ้า Tailscale ยังไม่ล็อกอิน หรือยังไม่ได้เปิด MagicDNS/Funnel ACL → แสดงขั้นตอนภาษาไทยทีละข้อพร้อมปุ่มตรวจสถานะใหม่ |
| **`tailscale-serve`** *(ส่วนตัว — ปลอดภัยสูงสุด)* | เลือกสลับได้ทุกเมื่อ | `tailscale serve --bg http://127.0.0.1:<port>` → เปิดเฉพาะใน tailnet ส่วนตัว (มือถือต้องลงแอป Tailscale) | ถ้า Tailscale ยังไม่ล็อกอิน → แสดงวิธีล็อกอิน |
| **`cloudflare-tunnel`** *(Named Tunnel + Cloudflare Access)* | เลือกสลับได้เมื่อตั้งค่าแล้ว | ใช้ Named Tunnel ถาวร (`cloudflared tunnel run <tunnelName>`) + Cloudflare Access Policy ที่เจ้าของตั้งบนโดเมนส่วนตัว (~$11/ปี) — **ห้ามใช้ Quick Tunnel (`trycloudflare.com`) เป็นทางหลัก** | ถ้ายังไม่ลง `cloudflared` หรือยังไม่มีโดเมน/Named Tunnel → **ตัวเลือกถูกปิดใช้งาน (disabled) ใน UI** พร้อมคำแนะนำการตั้งค่าภาษาไทยชัดเจน |
| **`off`** *(ปิด — เฉพาะคอมหลัก)* | สถานะจริงหลังติดตั้งครั้งแรกก่อนกดเปิด | ปิด Funnel/Serve (`tailscale funnel reset`, `tailscale serve reset`) และหยุด `cloudflared` ที่แอปคุม | ใช้งานได้เฉพาะ `http://127.0.0.1:<port>` บนคอมหลัก |

### 2. ปิดทุก Endpoint เมื่อยังไม่ล็อกอิน (Zero Unauthenticated Endpoints on Public Funnel)
เนื่องจากลิงก์ **Tailscale Funnel** เป็นสาธารณะและค้นพบได้จาก CT logs ระบบจึงใช้หลัก **Default-Deny** สำหรับทุก route:
- **เส้นทางเดียวที่เข้าถึงได้จากภายนอกโดยยังไม่ล็อกอิน:**
  1. หน้าล็อกอิน / หน้ารับรหัสจับคู่ (static shell `GET /`, `style.css`, `app.js`, `components/*.js` — ซึ่งเป็นโค้ด Public MIT ไม่มีข้อมูลส่วนตัวใดๆ)
  2. `GET /api/auth-state` — คืนเฉพาะสถานะขั้นต่ำ `{ authenticated: false, needsSetup: false, settingsError, isLoopbackDirect: false }` (**ห้าม** คืนเวอร์ชันแอป, ชื่อเครื่อง, พอร์ต, ข้อมูลโปรไฟล์, โควตา, แผนก หรือรายชื่ออุปกรณ์เมื่อยังไม่ล็อกอิน)
  3. `POST /api/login` — อยู่ใต้ **Rate Limiting + หน่วงเวลา + Lockout** + streaming body limit `16 KB` + async `scrypt` semaphore
  4. `POST /api/pairing/redeem` — อยู่ใต้ **Rate Limiting + หน่วงเวลา + Lockout** + streaming body limit `16 KB`
- **เส้นทางและฟิลด์ที่อนุญาตเฉพาะเครื่องคอมหลัก (`isLoopbackDirect(req, listenPort) === true` ตามเกณฑ์ข้อ 4):**
  - `GET /api/health` — ถ้ามาจาก **เครื่องคอมหลัก (`isLoopbackDirect`)** ตอบ `200 { ok: true, ... }` สำหรับ Tauri healthcheck; **ถ้ามาจากภายนอก/ผ่าน proxy (Funnel/Serve/Cloudflare) โดยยังไม่ล็อกอิน ตอบ `401 Unauthorized`** (ไม่รั่วข้อมูลใดๆ ออกสู่สาธารณะ)
  - `POST /api/setup` — ตั้งรหัสผ่านครั้งแรกได้เฉพาะเครื่องคอมหลักแบบ Atomic (`403` ถ้าผ่าน proxy หรือข้ามต้นทาง, `409` ถ้ามีรหัสแล้ว, `503` ถ้า settings เสีย)
  - `POST /api/pairing/create` & `DELETE /api/pairing/pending` — สร้าง/ยกเลิก QR และรหัสจับคู่มือถือได้เฉพาะเครื่องคอมหลัก (`403` ถ้าเรียกจากมือถือหรือผ่าน proxy)
  - `POST /api/remote-access/mode` — เปิด/ปิด/สลับ Funnel, Serve, Cloudflare Tunnel, Off ได้เฉพาะเครื่องคอมหลัก (`403` ถ้าเรียกจากมือถือหรือผ่าน proxy)
  - `POST /api/devices/revoke-all` — เพิกถอนทุกอุปกรณ์พร้อมกันได้เฉพาะเครื่องคอมหลัก (`403` ถ้าผ่าน proxy)
  - `POST /api/change-password` **เฉพาะเมื่อส่งตัวเลือก `signOutAllDevices: true`** (รวม alias `revokePairedDevices` / `allDevices`) — เพิกถอนอุปกรณ์ที่จับคู่ทั้งหมดพร้อมเปลี่ยนรหัสทำได้เฉพาะเครื่องคอมหลัก (`403` ถ้าเรียกจากมือถือหรือผ่าน proxy; การเปลี่ยนรหัสผ่านโดยไม่ติ๊กตัวเลือกนี้ยังทำได้จากมือถือ)
  - `POST /api/settings` **เฉพาะฟิลด์ที่คุมประตูเครือข่าย โปรแกรมเดสก์ท็อป และเส้นทางไฟล์ซันเดย์:**
    - ห้ามส่ง/แก้ไข `remoteAccess`, **`server`** (รวม `server.port`, `server.bindHost`), หรือ **`desktop`** (รวม `desktop.autoStart`, `desktop.minimizeToTray`, `desktop.autoCheckUpdates`) จากมือถือหรือผ่าน proxy → ตอบ **`403 Forbidden`** ทันที (นอกจากนี้คำสั่งเปิดประตู Funnel/Serve ต้องใช้ **พอร์ตที่เซิร์ฟเวอร์ฟังอยู่จริง `listenPort`** เสมอ ไม่ดึง `settings.server.port` ไปชี้บริการอื่นบนเครื่อง)
    - **เส้นทางไฟล์แหล่งข้อมูลซันเดย์ (`optionsPath`, `sundayThresholdsPath`, `sundayLatestReadingPath`)** แก้ไขได้ **เฉพาะเครื่องคอมหลัก (`isLoopbackDirect === true`) เท่านั้น** — หากคำขอจากมือถือหรือผ่าน proxy พยายามเปลี่ยนค่าฟิลด์ใดในสามตัวนี้ให้ตอบ **`403 Forbidden`** โดยไม่แก้ `settings.json` (แต่หากส่งค่าเดิมเท่าเดิมกลับมา เช่น ตอนฟอร์มมือถือบันทึกฟิลด์อื่นอย่าง `coordinatorProvider` ยังยอมรับและตอบ `200` ได้ตามปกติ)
  - `POST /api/backup/import` **เมื่อไฟล์สำรองมีส่วน `settings`** — ทำได้เฉพาะเครื่องคอมหลัก (`403` ถ้าผ่าน proxy)
  - `POST /api/auth/pc-policy` — เปิด/ปิดตัวเลือก **"ต้องใช้รหัสผ่านเมื่อเปิดบนเครื่องคอมหลัก"** (`settings.auth.requirePasswordOnPc`) ทำได้เฉพาะเครื่องคอมหลัก (`403` ถ้าผ่าน proxy หรือมือถือ); เช่นเดียวกัน `POST /api/settings` ที่ส่งฟิลด์ `auth` จากมือถือหรือผ่าน proxy ต้องตอบ **`403 Forbidden`** ทันที
- **ทุก `/api/*` อื่นทั้งหมด** (`/api/state`, `/api/profiles*`, `/api/active`, `/api/warnings`, `/api/settings` เฉพาะฟิลด์ที่ไม่ใช่ PC-only, `/api/departments*`, `/api/quota`, `/api/autopick/preview`, `/api/devices`, `/api/remote-access`, `/api/backup/*`, `/api/change-password`, `/api/logout`) ต้องยืนยันตัวตนด้วย Cookie `orca_session` หรือ `Authorization: Bearer <token>` ที่ตรงกับ `sessions.json` หรือ `devices.json` มิฉะนั้นตอบ **`401 Unauthorized`** ทันที *(ข้อยกเว้นเดียว: เมื่อเจ้าของปิดตัวเลือก `settings.auth.requirePasswordOnPc === false` บนเครื่องคอมหลัก คำขอที่ผ่าน Gate 0–3 และ `isLoopbackDirect === true` ครบทุกข้อจะได้รับสิทธิ์ `authMethod: 'loopback-bypass'` โดยอัตโนมัติ — แต่คำขอจากภายนอก/proxy ทุกชนิดยังคงต้องยืนยันตัวตนเสมอตามข้อ 7)*

### 3. ระบบจับคู่มือถือสไตล์ Orca (Orca-style Phone Pairing)
1. **สร้างรหัสจับคู่ (PC Loopback-only):**
   - เจ้าของกดปุ่ม **"จับคู่มือถือ"** บนเครื่องคอมหลัก → เรียก `POST /api/pairing/create` (ต้องล็อกอินแล้ว + `isLoopbackDirect === true`)
   - สร้างรหัสสุ่มความเอนโทรปีสูง: `crypto.randomBytes(15)` (120-bit) เข้ารหัสเป็น **Crockford Base32 24 ตัวอักษร** จัดกลุ่ม `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (ตัดตัวอักษรสับสน `I, L, O, U` ออก, ตอนกรอกไม่สนตัวพิมพ์เล็ก/ใหญ่หรือขีด `-`)
   - เก็บในหน่วยความจำเฉพาะ **`SHA-256(normalizedCode)`** + `expiresAt = now + 10 นาที (600,000 ms)` (สร้างใหม่จะยกเลิกรหัสค้างเก่าทันที ไม่เขียนรหัสจับคู่ลงดิสก์)
   - UI บนคอมสร้าง **SVG QR Code ในเครื่อง** (`public/components/qr-svg.js` — **ไม่ส่งข้อมูลออก, ไม่ใช้ CDN**) เข้ารหัสเป็น `https://<active-remote-url>/#pair=<code>` และแสดง **รหัสคัดลอกได้** + ตัวนับถอยหลัง 10 นาที
   - *เหตุผลที่ใช้ URL Fragment (`#pair=...`):* ส่วนหลัง `#` ไม่ถูกส่งไปยัง proxy logs หรือ `Referer` header และเบราว์เซอร์ลบ fragment ออกจากแถบ URL ทันทีด้วย `history.replaceState` หลังอ่านค่า
2. **แลกรหัสจับคู่บนมือถือ (`POST /api/pairing/redeem` — ไม่ใช้ GET เพื่อกัน link preview bot):**
   - มือถือสแกน QR (หน้าเว็บอ่าน `#pair=<code>` ขึ้นมาเติมให้พร้อมชื่อเครื่องเริ่มต้นที่แก้ได้) หรือวางรหัสเอง แล้วกดปุ่ม **"ยืนยันจับคู่อุปกรณ์นี้"** → ส่ง `POST /api/pairing/redeem { code, deviceName }`
   - ตรวจ **Rate Limit + หน่วงเวลา + Lockout** ก่อนเสมอ
   - ตรวจแบบ **Atomic Single-use**: เทียบ `SHA-256(normalizedCode)` ด้วย `timingSafeEqual` ตรวจว่ายังไม่หมดอายุ (`now < expiresAt`) และยังไม่ถูกใช้ → **ลบ/ทำเครื่องหมายใช้แล้วทันทีแบบ synchronous ใน critical section** (ถ้ามี 2 คำขอส่งรหัสเดียวกันพร้อมกัน จะผ่านเพียง **1 คำขอ** อีกคำขอถูกปฏิเสธด้วย `401`)
   - ออก **Per-device Pass** แบบสุ่ม 256-bit (`crypto.randomBytes(32).toString('base64url')`)
   - บันทึกลง `%USERPROFILE%\.orca\console-data\devices.json` โดย **เก็บเฉพาะ `SHA-256(rawToken)`** ร่วมกับ `id`, `name`, `createdAt`, `lastUsedAt`, `userAgentSummary` (**ห้ามเก็บ raw token ลงดิสก์เด็ดขาด**)
   - ตั้ง Cookie `orca_session=<rawToken>; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` (+ `Secure` เมื่อรับส่งผ่าน HTTPS) และคืน `token` สำหรับแอป Android ในอนาคต
3. **การจัดการและการเพิกถอนสิทธิ์ (Device Management & Revocation):**
   - ทุกครั้งที่มือถือใช้ per-device pass ระบบอัปเดต `lastUsedAt` (throttle ไม่เกิน 1 ครั้งต่อ 5 นาที เพื่อลดการเขียนดิสก์)
   - หน้าตั้งค่าแสดงรายการอุปกรณ์ที่จับคู่ (ชื่อ, เวลาใช้งานล่าสุด) พร้อมปุ่ม **"เพิกถอนสิทธิ์"** ทีละเครื่อง (`DELETE /api/devices/:id`) ซึ่งลบ hash ออกจาก `devices.json` แบบ atomic ทันที → คำขอถัดไปจากอุปกรณ์นั้นได้ **`401 Unauthorized`** ทันที
   - ระบบรหัสผ่านเดิม (คำตัดสินข้อ 8, อายุ 7 วัน / จำ 30 วันใน `sessions.json`) คงอยู่ครบถ้วนเป็นทางสำรอง

### 4. การตัดสินว่าคำขอมาจากเครื่องคอมหลักจริง (`isLoopbackDirect`), กฎ Host/Origin/Content-Type (กัน Cross-Origin & DNS Rebinding) และ Cookie Policy

ห้ามตัดสินว่าคำขอมาจากเครื่องคอมหลักด้วย TCP socket + ไม่มี proxy header เพียงอย่างเดียว เพราะหน้าเว็บภายนอกที่เปิดบนเบราว์เซอร์ของเครื่องคอมเดียวกันสามารถยิง no-preflight `POST` (`Content-Type: text/plain`) หรือใช้ **DNS Rebinding** (`http://attacker.example:<port>` ชี้มา `127.0.0.1`) เพื่อสวมรอยเป็น PC ได้ ระบบจึงบังคับกฎต่อไปนี้ครบทุกข้อ:

1. **นิยามพื้นฐาน:**
   - `isLoopbackAddress(addr)` = `addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'`
   - `PROXY_HEADERS` = `['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded', 'tailscale-user-login', 'cf-connecting-ip', 'cf-ray', 'cf-access-jwt-assertion']`
   - `hasProxyHeaders(req)` = ตรวจพบ header ใดๆ ใน `PROXY_HEADERS` (`req.headers[name] !== undefined`)
   - **รายการ `Host` ที่อนุญาตสำหรับเครื่องคอมหลัก (`allowedLoopbackHosts(listenPort)`):** โดย `listenPort` คือพอร์ต TCP จริงที่เซิร์ฟเวอร์ bind อยู่ (`server.address().port` ไม่ hardcode `3000`):
     - กรณี `listenPort !== 80` (กรณีปกติ เช่น `3000` หรือพอร์ตทดสอบ): **อนุญาตเฉพาะ 3 ค่านี้เท่านั้น** (เทียบแบบ lowercase หลัง trim):
       1. `127.0.0.1:<listenPort>`
       2. `localhost:<listenPort>`
       3. `[::1]:<listenPort>`
     - กรณี `listenPort === 80`: อนุญาตเพิ่มเติมเฉพาะรูปแบบไม่ระบุพอร์ต `127.0.0.1`, `localhost`, `[::1]`
     - **ปฏิเสธทุกค่าอื่นทั้งหมด** (เช่น `attacker.example:3000`, `127.0.0.1.nip.io:3000`, `sub.localhost:3000`, พอร์ตไม่ตรง, หรือไม่มี `:3000` เมื่อฟังที่พอร์ต `3000`)
   - **`expectedRequestOrigin(req, listenPort)`:**
     - คำขอตรง (ไม่มี proxy header): `new URL('http://' + normalizedHost).origin` (เมื่อ `normalizedHost` อยู่ใน `allowedLoopbackHosts(listenPort)`)
     - คำขอผ่าน trusted loopback proxy (`isLoopbackAddress && hasProxyHeaders`): `scheme = isRequestHttps(req) ? 'https' : 'http'`, `externalHost = firstHeaderValue(req.headers['x-forwarded-host']) || normalizedHost` → `new URL(scheme + '://' + externalHost).origin`
   - **เงื่อนไขครบ 5 ข้อของ `isLoopbackDirect(req, listenPort) === true` (ต้องผ่านครบทุกข้อ):**
     1. `isLoopbackAddress(req.socket.remoteAddress) === true`
     2. `hasProxyHeaders(req) === false`
     3. `isAllowedLoopbackHost(req.headers.host, listenPort) === true`
     4. **`Origin` (เมื่อมีส่งมา):** ถ้าไม่มี header `Origin` (เช่น Tauri Rust healthcheck, CLI, Node tests) ถือว่าผ่าน; ถ้ามีส่งมา ต้องเป็น single string ที่ parse ด้วย `new URL(origin)` ได้, ไม่ใช่ `"null"`, และ `parsed.origin === expectedRequestOrigin(req, listenPort)` เป๊ะ (เช่น `Host: 127.0.0.1:3000` ต้องคู่กับ `Origin: http://127.0.0.1:3000` เท่านั้น — `Origin: http://localhost:3000` ถือว่าข้ามต้นทางและไม่ผ่าน)
     5. **`Sec-Fetch-Site` (เมื่อมีส่งมา):** ถ้าไม่มี header `Sec-Fetch-Site` (ไคลเอนต์ไม่ใช่เบราว์เซอร์) ถือว่าผ่าน; ถ้ามีส่งมา ค่าหลัง trim+lowercase ต้องอยู่ใน `{'same-origin', 'none'}` เท่านั้น (ปฏิเสธ `'cross-site'`, `'same-site'`, ค่าว่าง, และค่าอื่นทั้งหมด)

2. **กฎ `Content-Type` สำหรับ `/api/*` ที่เปลี่ยนสถานะ (`POST` / `PUT` / `PATCH` / `DELETE`):**
   - `isJsonContentType(req)`: ตัดพารามิเตอร์หลัง `;` แล้ว trim+lowercase → ต้องเท่ากับ **`'application/json'`** เท่านั้น (รองรับเช่น `application/json` หรือ `application/json; charset=utf-8`)
   - **กลุ่ม JSON-body routes** (`/api/setup`, `/api/login`, `/api/pairing/redeem`, `/api/remote-access/mode`, `/api/change-password`, `/api/profiles/new`, `/api/profiles`, `/api/active`, `/api/warnings`, `/api/settings`, `/api/departments/config`, `/api/autopick/preview`, `/api/backup/import`): **บังคับ `isJsonContentType(req) === true`** — หากไม่มี `Content-Type` หรือส่ง `text/plain` / `application/x-www-form-urlencoded` / `multipart/form-data` → ปฏิเสธทันทีด้วย **`415 Unsupported Media Type`**
   - **กลุ่ม Bodyless / Optional-body mutating routes** (`POST /api/pairing/create`, `DELETE /api/pairing/pending`, `POST /api/devices/revoke-all`, `DELETE /api/devices/:id`, `POST /api/logout`): หากมีการส่ง `Content-Type` หรือมี body ไม่ว่าง (`content-length > 0` หรือมี `transfer-encoding`) → บังคับ `isJsonContentType(req) === true` มิฉะนั้น **`415 Unsupported Media Type`**; หากไม่มีทั้ง `Content-Type` และไม่มี body อนุญาตเมื่อผ่านด่าน `Host` + `Origin` + `Sec-Fetch-Site` แล้วเท่านั้น. **หมายเหตุ:** `DELETE /api/profiles/:id` ถูกถอดออกจากกลุ่ม bodyless แล้ว: แม้ Gate 3 จะยังอนุญาตคำขอไม่มี body เพื่อให้ handler ตอบเอง คำขอที่ไม่มี JSON body จะได้ **`400 EXPECTED_REVISION_REQUIRED`** (และต้องมี `expectedActiveRevision` ด้วย) ไม่ใช่การลบสำเร็จ

3. **ตำแหน่งและลำดับการตรวจ (Exact Middleware Gate Order — ทำงานก่อน state change, rate-limit counter, หรือ `scrypt` เสมอ):**
   1. **Gate 0 — Host & Anti-DNS-Rebinding (ทุกคำขอ ทั้ง static `/` และ `/api/*`):**
      - `Host` หาย / ว่าง / รูปแบบผิด (มีช่องว่าง, `@`, `/`, `\`, `?`, `#`, control char หรือหลายค่าไม่ตรงกัน) → **`400 Bad Request`**
      - `isLoopbackAddress(remoteAddress) && !hasProxyHeaders(req) && !isAllowedLoopbackHost(req.headers.host, listenPort)` → **`403 Forbidden`** ทันที (**หยุดทั้ง static และทุก `/api/*` รวมถึง `/api/auth-state`, `/api/health`, `/api/setup`, `/api/login`, `/api/pairing/create`**)
   2. **Static Shell (`!pathname.startsWith('/api/')`):** เฉพาะ `GET`/`HEAD` (อื่น `404`) — ไม่บังคับ `Sec-Fetch-Site` กับการเปิดหน้าแรก `GET /` เพื่อให้มือถือเปิดลิงก์ QR จากกล้อง/แอปภายนอกได้
   3. **Gate 1 — Cross-Origin / CSRF Gate (ทุก `/api/*` ทั้ง `GET` และ mutating):**
      - ถ้ามี `Origin` และไม่ตรง `expectedRequestOrigin(req, listenPort)` (รวม `Origin: null`) → **`403 Forbidden`** ทันที
      - ถ้ามี `Sec-Fetch-Site` และไม่อยู่ใน `{'same-origin', 'none'}` (เช่น `cross-site`, `same-site`) → **`403 Forbidden`** ทันที
   4. **Gate 2 — Route Match, `loopbackOnly` & Default-Deny Auth:**
      - ไม่พบ route: ไม่ล็อกอิน → **`401`**, ล็อกอินแล้ว → **`404`**
      - `route.loopbackOnly && !isLoopbackDirect(req, listenPort)` → **`403 Forbidden`**
      - `route.access === 'health'` และ `!auth.authenticated && !isLoopbackDirect(req, listenPort)` → **`401 Unauthorized`**
      - `route.access === 'auth'` และ `!auth.authenticated` → **`401 Unauthorized`**
   5. **Gate 3 — `Content-Type` Gate (ทุก mutating `/api/*`):** ไม่ผ่านกฎข้อ 2 → **`415 Unsupported Media Type`** ทันที
   6. **Gate 4 — Streaming Body Limit (`16 KB` / `1 MB` → `413`) → JSON Parse (`400`) → Rate Limit (`429`) → Scrypt Semaphore (`429`) → Handler**
   - *ผลลัพธ์ด้านความปลอดภัย:* หน้าเว็บภายนอกบนเบราว์เซอร์ PC ที่ยิง `POST /api/setup` หรือ `POST /api/login` (`text/plain` หรือ DNS rebinding) จะถูกตัดออกที่ Gate 0 / Gate 1 / Gate 3 ด้วย **`403`** หรือ **`415`** **ก่อนแตะ `rateLimiter`, `settings.json`, หรือ `scrypt`** จึงตั้งรหัสแทนเจ้าของไม่ได้และทำให้คีย์ `loopback-direct` บน PC ถูกล็อกไม่ได้

4. **ตารางตัดสินใจ (Real-PC & Anti-CSRF / Anti-DNS-Rebinding Decision Table):**

| กรณีคำขอ | Socket | Proxy Headers | `Host` | `Origin` | `Sec-Fetch-Site` | `Content-Type` (POST) | `isLoopbackDirect` | ผลลัพธ์ที่ด่าน Middleware |
|---|---|---|---|---|---|---|---|---|
| Tauri WebView2 / เบราว์เซอร์บน PC | Loopback | ไม่มี | `127.0.0.1:<port>` (หรือ `localhost:<port>`, `[::1]:<port>`) | `http://127.0.0.1:<port>` (ตรง `Host`) | `same-origin` หรือ `none` | `application/json` (หรือว่างบน bodyless route) | **`true`** | **ผ่าน** (เข้า PC-only routes ได้) |
| Tauri Rust healthcheck / CLI / Node test บน PC | Loopback | ไม่มี | `127.0.0.1:<port>` (ใน allowlist) | *(ไม่มี)* | *(ไม่มี)* | `application/json` (หรือว่างบน bodyless/GET) | **`true`** | **ผ่าน** (เข้า `/api/health`, `/api/setup`, ฯลฯ ได้) |
| **DNS Rebinding** (`http://attacker.example:<port>`) | Loopback | ไม่มี | `attacker.example:<port>` *(นอก allowlist)* | `http://attacker.example:<port>` | `same-origin` | `application/json` | **`false`** | **`403 Forbidden`** ที่ Gate 0 (ทุก route รวมถึง `/api/auth-state`, `/api/setup`, `/api/pairing/create`, `/api/login`, `/`) |
| `Host` หาย / ว่าง / ผิดรูปแบบ | ใดๆ | ใดๆ | *(หาย/ว่าง/ผิดรูป)* | ใดๆ | ใดๆ | ใดๆ | **`false`** | **`400 Bad Request`** ที่ Gate 0 |
| **Cross-origin `text/plain` POST** จากเว็บอื่นบน PC | Loopback | ไม่มี | `127.0.0.1:<port>` | `https://attacker.example` | `cross-site` | `text/plain` | **`false`** | **`403 Forbidden`** ที่ Gate 1 (ก่อน rate limit / state / scrypt) |
| **Cross-origin `Origin: null`** (sandboxed iframe / `file://`) | Loopback | ไม่มี | `127.0.0.1:<port>` | `null` | `cross-site` | `application/json` | **`false`** | **`403 Forbidden`** ที่ Gate 1 |
| ข้ามชื่อ host บน loopback (`localhost` → `127.0.0.1`) | Loopback | ไม่มี | `127.0.0.1:<port>` | `http://localhost:<port>` | `cross-site` | `application/json` | **`false`** | **`403 Forbidden`** ที่ Gate 1 |
| ไคลเอนต์ไม่มี `Origin`/`Sec-Fetch-Site` แต่ส่ง `text/plain` มา JSON route | Loopback | ไม่มี | `127.0.0.1:<port>` | *(ไม่มี)* | *(ไม่มี)* | `text/plain` | `true` | **`415 Unsupported Media Type`** ที่ Gate 3 (ก่อน rate limit / state / scrypt) |
| เบราว์เซอร์มือถือผ่าน Funnel/Serve/Cloudflare (same-origin) | Loopback (proxy) | มี | `pc-home.tailnet.ts.net` (หรือ `X-Forwarded-Host`) | `https://pc-home.tailnet.ts.net` | `same-origin` | `application/json` | **`false`** | **ผ่าน Gate 0–3** → ปฏิเสธ PC-only routes ด้วย **`403`**, route ปกติต้อง auth (`401`) |
| เบราว์เซอร์ข้ามไซต์ยิงใส่ Funnel/Cloudflare (`POST /api/*`) | Loopback (proxy) | มี | `pc-home.tailnet.ts.net` | `https://attacker.example` | `cross-site` / `same-site` | ใดๆ | **`false`** | **`403 Forbidden`** ที่ Gate 1 |
| แอป Android native ผ่าน Funnel/Serve/Cloudflare (`Bearer`) | Loopback (proxy) | มี | `pc-home.tailnet.ts.net` | *(ไม่มี)* | *(ไม่มี)* | `application/json` | **`false`** | **ผ่าน Gate 0–3** → ปฏิเสธ PC-only routes ด้วย **`403`**, route ปกติผ่านด้วย Bearer token |

5. **HTTPS Detection & Cookie Policy:**
   - `isRequestHttps(req)` = `Boolean(req.socket.encrypted) || (isLoopbackAddress(req.socket.remoteAddress) && firstProto(req.headers['x-forwarded-proto']) === 'https')` — **ห้ามเชื่อ `X-Forwarded-Proto` หาก TCP socket ไม่ใช่ loopback**
   - Cookie `orca_session` ตั้ง **`HttpOnly; SameSite=Strict; Path=/`** เสมอ และเพิ่ม **`Secure`** ทุกครั้งที่ `isRequestHttps(req) === true`

### 5. Rate Limiting, Progressive Delay, Temporary Lockout & Anti-DoS (สำหรับ Public Funnel)
ครอบคลุม **ทั้ง `POST /api/login`, `POST /api/pairing/redeem`, และ `POST /api/change-password` (ส่วนตรวจรหัสผ่านเดิม)** และทำงาน **หลัง Gate 0–3 และก่อนเรียก `scrypt` หรือตรวจ hash เสมอ**:

1. **การเชื่อ Header ที่อยู่ต้นทางตามโหมดการเข้าถึง (Trusted Client-Address Headers Per Access Mode — กันปลอม Header หลบ Lockout):**
   ห้ามเชื่อ `CF-Connecting-IP` นอกโหมด `cloudflare-tunnel` และห้ามใช้ค่า **ตัวแรก** ของ `X-Forwarded-For` เพราะ Tailscale ส่งต่อ header จากไคลเอนต์ตรงๆ ทำให้ผู้โจมตีปลอม `CF-Connecting-IP` หรือเติมค่าต้นทางใน `X-Forwarded-For` เพื่อเปลี่ยนคีย์ทุกครั้งได้
   - **การอ่านโหมดปัจจุบัน (`activeMode`):** อ่าน `settings.remoteAccess.mode` แบบ **fail-closed** (หาก `settings.json` อ่านไม่ได้หรือเสียหายให้ถือเป็น `'off'`)
   - **การตรวจและจัดรูปแบบ IP (`normalizeClientIp(raw)`):** trim + lowercase → ถ้าขึ้นต้น `::ffff:` ตัด prefix ให้เหลือ IPv4 มาตรฐาน → ตรวจด้วย `net.isIP(candidate) !== 0` (หากไม่ผ่านคืน `null`)
   - **กฎอ่าน `X-Forwarded-For` (`rightmostXffIp`):** รวมค่า header `x-forwarded-for` (กรณีมีหลายบรรทัด Node รวมด้วย `,`) → แยกด้วย `,` แล้วตรวจ **เฉพาะ token สุดท้าย (ขวาสุด) ตัวเดียวเท่านั้น** ซึ่งเป็น hop ที่ local proxy (`tailscaled` / `cloudflared`) ต่อท้ายให้ — **ห้ามใช้ token แรก และห้ามไล่ย้อนไปทางซ้ายหาก token ขวาสุดไม่ใช่ IP ที่ถูกต้อง** (ถ้าขวาสุดว่างหรือผิดรูปแบบให้คืน `null` → ตกลงคีย์สำรอง `"proxy-unknown"` เพื่อไม่ให้ผู้โจมตีเลือกคีย์เองได้)

   **ตารางโหมด × Header ที่เชื่อถือ (`getClientKey(req, activeMode, listenPort)`):**

   | โหมด (`settings.remoteAccess.mode`) | TCP `remoteAddress` | `hasProxyHeaders` | `CF-Connecting-IP` | `X-Forwarded-For` | คีย์ Lockout (`clientKey`) | `isRemote` (นับใน Global Remote Bucket?) |
   |---|---|---|---|---|---|---|
   | ทุกโหมด | Loopback (`127.0.0.1` / `::1` / `::ffff:127.0.0.1`) | `false` (+ ผ่าน `isLoopbackDirect` ครบ 5 ข้อ) | *(ไม่มี)* | *(ไม่มี)* | `"loopback-direct"` | `false` *(ผู้โจมตีภายนอกไม่มีวันล็อก PC ได้)* |
   | `tailscale-funnel` | Loopback (`tailscaled`) | `true` | **ไม่เชื่อ / เมินเฉย** *(ผู้โจมตีปลอมผ่าน Funnel ได้)* | **เชื่อเฉพาะค่าขวาสุด (Last Entry)** *(ห้ามใช้ค่าแรก, ห้ามไล่ซ้าย)* | `"ip:" + lastXffIp` (ถ้าไม่มี/ผิดรูป → `"proxy-unknown"`) | `true` |
   | `tailscale-serve` | Loopback (`tailscaled`) | `true` | **ไม่เชื่อ / เมินเฉย** | **เชื่อเฉพาะค่าขวาสุด (Last Entry)** | `"ip:" + lastXffIp` (ถ้าไม่มี/ผิดรูป → `"proxy-unknown"`) | `true` |
   | `cloudflare-tunnel` | Loopback (`cloudflared`) | `true` | **เชื่อถือ** *(Cloudflare Edge เขียนทับให้; ต้องเป็น single IP ที่ผ่าน `net.isIP`)* | **สำรองเฉพาะค่าขวาสุดเมื่อไม่มี/ผิดรูปใน `CF-Connecting-IP`** *(เมินเฉยทันทีเมื่อ `CF-Connecting-IP` ถูกต้อง)* | `"ip:" + cfIp` → มิฉะนั้น `"ip:" + lastXffIp` → มิฉะนั้น `"proxy-unknown"` | `true` |
   | `off` *(ปิดประตู / เฉพาะ PC)* | Loopback | `true` *(proxy header แปลกปลอมขณะปิดประตู)* | **ไม่เชื่อ / เมินเฉย** | **ไม่เชื่อ / เมินเฉย** | `"untrusted-proxy:" + normalizedSocketIp` *(คีย์เดียวตายตัว ปลอม header เปลี่ยนคีย์ไม่ได้)* | `true` |
   | ทุกโหมด *(ป้องกันเชิงลึก / LAN)* | Non-loopback | `true` หรือ `false` | **ไม่เชื่อ / เมินเฉย** | **ไม่เชื่อ / เมินเฉย** | `"ip:" + normalizedSocketIp` | `true` |

2. **กฎ Rate Limit + หน่วงเวลา + ล็อกชั่วคราวรายคีย์ (ตรงตามคำตัดสินเจ้าของ 28 พ.ย.):**
   ใช้หน้าต่างเลื่อน (sliding window) **`10 นาที` (`600,000 ms`)** ต่อ `clientKey` (ใช้ตัวนับชุดเดียวกันร่วมระหว่าง `/api/login`, `/api/pairing/redeem`, และ `/api/change-password`):
   - ผิดครั้งที่ 1–2 ภายใน 10 นาที: ตอบทันที (หน่วง `0 ms`)
   - ผิดครั้งที่ 3 ภายใน 10 นาที: หน่วงเวลา `1,000 ms` (progressive delay)
   - ผิดครั้งที่ 4 ภายใน 10 นาที: หน่วงเวลา `3,000 ms` (progressive delay)
   - **ผิดครั้งที่ 5 ภายใน 10 นาที:** **ล็อกชั่วคราว 15 นาที (`900s`)** → ตอบ **`429 Too Many Requests`** พร้อม header `Retry-After` (วินาทีที่เหลือ สูงสุด `900`) และ JSON `{ error, retryAfterSec }`
   - เมื่อยืนยันตัวตนสำเร็จ (ล็อกอินสำเร็จ / แลกรหัสจับคู่สำเร็จ / เปลี่ยนรหัสผ่านสำเร็จ): รีเซ็ตตัวนับผิดของ `clientKey` นั้นเป็น 0
   - **การกวาดล้างหน่วยความจำ (Pruning):** กวาดรายการใน `keys` Map ที่หมดอายุแล้ว (`lockedUntil <= now` และไม่มี failure ในหน้าต่าง 10 นาที) เพื่อไม่ให้หน่วยความจำรั่วเมื่อมี IP ยิงเข้ามาหลากหลาย
3. **เพดานรวมฝั่งภายนอก (Global Remote Bucket — กัน Distributed Brute-force บน Funnel):**
   - นับเฉพาะคำขอที่ `isRemote === true` (ดังนั้น **ผู้โจมตีภายนอกไม่สามารถทำให้เครื่องคอมหลัก `loopback-direct` ถูกล็อกได้** และด้วย Gate 0–3 ในข้อ 4 หน้าเว็บภายนอกบนเบราว์เซอร์ PC ก็ไม่สามารถยิงมานับใน `loopback-direct` ได้เช่นกัน)
   - หากคำขอจากภายนอกรวมทุก IP ผิดถึง **15 ครั้งภายใน 10 นาที** → ล็อกฝั่งภายนอกทั้งหมดชั่วคราว **10 นาที (`600s`)** (ตอบ `429` + `Retry-After`) ขณะที่เครื่องคอมหลัก (`loopback-direct`) และอุปกรณ์ที่จับคู่ไว้แล้วยังใช้งานหน้าปกติได้
4. **กฎเฉพาะของ `POST /api/change-password` (กันมือถือที่จับคู่แล้วเดารหัสผ่านเดิมหรือเผา CPU):**
   - หลังผ่าน Gate 0–3, Auth (`401`), Body limit `16 KB` (`413`), และตรวจ PC-only ของ `signOutAllDevices` (`403` — ไม่นับเป็นความผิดและไม่แตะ `scrypt`):
     1. ตรวจ `rateLimiter.check(clientKey, isRemote, now())` ก่อน → ถ้าถูกล็อกตอบ **`429`** + `Retry-After` ทันทีโดยไม่เรียก `scrypt`
     2. จอง slot จาก **async `scrypt` semaphore ตัวเดียวกัน (สูงสุด 2 งานพร้อมกันรวมทั้ง `/api/login`, `/api/setup`, `/api/change-password`)** → ถ้าเต็มตอบ **`429`** ทันที และคืน slot ใน `finally`
     3. เมื่อ `store.changePassword(...)` คืน `code === 'INVALID_CURRENT_PASSWORD'` → เรียก `rateLimiter.recordFailure(clientKey, isRemote, now())`: ถ้าครบเกณฑ์ล็อก (ครั้งที่ 5 ใน 10 นาที หรือ global remote bucket เต็ม) ตอบ **`429`** + `Retry-After`; มิฉะนั้นหน่วงตาม `delayMs` (`0` / `1000` / `3000 ms`) แล้วตอบ **`400`** `{ error, code: 'INVALID_CURRENT_PASSWORD' }`
     4. เมื่อเปลี่ยนรหัสผ่านสำเร็จ (`ok: true`) → เรียก `rateLimiter.recordSuccess(clientKey)`
     5. ข้อผิดพลาดอื่นที่ไม่ใช่รหัสผ่านเดิมผิด (เช่น `DEVICES_READ_FAILED`, `SESSIONS_REVOKE_FAILED`, `ROLLBACK_PARTIAL`, `SettingsCorruptError`) **ไม่**เรียก `recordFailure`
5. **Anti-DoS เพิ่มเติม:**
   - อ่าน request body แบบ streaming ตัดทันทีเมื่อเกิน `16 KB` (auth/pairing/setup/change-password) หรือ `1 MB` (data/backup) → **`413 Payload Too Large`**
   - รหัสผ่านจำกัดความยาว `8..128` ตัวอักษร (และ `currentPassword` ≤ `128` ตรวจก่อน `scrypt`), รหัสจับคู่จำกัดความยาวไม่เกิน `64` ตัวอักษร
   - ใช้ `crypto.scrypt` แบบ **async** พร้อม concurrency semaphore สูงสุด **2 งานพร้อมกัน** แชร์ร่วมระหว่าง `/api/login`, `/api/setup`, และ `/api/change-password` (เกินตอบ **`429`** ทันที)

### 6. Fail-closed Settings, Path Guard (ห้าม UNC) และ Public Repo Hygiene
- **Fail-closed:** หากไฟล์ `settings.json` มีอยู่แล้วแต่เปิดอ่านไม่ได้หรือ JSON เสียหาย ห้ามถอยกลับเป็น `needsSetup: true`, ห้ามอนุญาต `loopback-bypass` (แม้เคยตั้ง `requirePasswordOnPc: false`), และห้ามเขียนทับไฟล์เดิม → คืน `settingsError: true` และตอบ **`503`** ที่ `/api/setup`, `/api/login`, `/api/pairing/redeem` พร้อมคำแนะนำกู้คืนจาก `backups/` บนคอมหลัก
- **Allowed Read Roots (ห้าม UNC / Device Path / Symlink Escape) & PC-Only Path Editing:** ทุก path ไฟล์ JSON ภายนอก (`optionsPath`, `sundayThresholdsPath`, `sundayLatestReadingPath`) ต้องผ่าน `validateAllowedReadPath(p, allowedRoots)` (ปฏิเสธ `\0`, UNC `\\...`/`//...`, device path `\\?\...`/`\\.\...`, ไฟล์ที่ไม่ใช่ `.json`, และตรวจ `fs.realpathSync` ให้อยู่ใน `%USERPROFILE%\.orca\` หรือ `<DATA_DIR>` หรือ `ORCA_CONSOLE_ALLOWED_READ_ROOTS` เท่านั้น) และการเปลี่ยนค่า path ทั้งสามผ่าน `POST /api/settings` ทำได้เฉพาะบนเครื่องคอมหลัก (`isLoopbackDirect === true`, อื่นได้ `403`); static file server ของ `public/` ใช้ `realpathSync` ตรวจขอบเขตเช่นเดียวกัน
- **Public Repo & Minisign Signing:** มี `LICENSE` (MIT), `.gitignore` กัน `.env`, `.env.*`, `.npmrc`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `keystore.properties`, `data/`, `src-tauri/target/`; เก็บ private signing keys นอก repo ที่ `%USERPROFILE%\.orca\secrets\orca-console\`; ห้ามมี path เครื่องจริง, IP จริง, หรืออีเมลส่วนตัวในโค้ดและเอกสาร

### 7. ตัวเลือกการถามรหัสผ่านบนเครื่องคอมหลัก (`settings.auth.requirePasswordOnPc` — คำตัดสิน 28 พ.ย.)

เจ้าของยอมรับความเสี่ยงจากมัลแวร์หรือความผิดพลาดบนเครื่องคอมของตัวเอง แต่กังวลการถูกเจาะจากภายนอก ดังนั้นจึงเพิ่มตัวเลือกบนเครื่องคอมหลัก **"ต้องใช้รหัสผ่านเมื่อเปิดบนเครื่องคอมหลัก" (`settings.auth.requirePasswordOnPc`)** ภายใต้ขอบเขตความปลอดภัยที่ชัดเจน:

1. **ค่าเริ่มต้นหลังติดตั้งและหน้าตั้งค่าครั้งแรก (ตัดสินแล้ว):**
   - **ค่าเริ่มต้น:** `settings.auth.requirePasswordOnPc = true` (**เปิด = ต้องใช้รหัสผ่านบนคอมหลัก** — Secure by Default)
   - **First-run setup (`POST /api/setup`):** บังคับตั้งรหัสผ่าน (8–128 ตัวอักษร) บนหน้าตั้งค่าครั้งแรกเพื่อให้รหัสผ่านสำรองสำหรับมือถือพร้อมใช้เสมอ โดยมีช่องติ๊กเพิ่มเติม (ค่าเริ่มต้นไม่ติ๊ก) `"ไม่ต้องถามรหัสผ่านเมื่อเปิดบนเครื่องคอมนี้"` ซึ่งส่ง `requirePasswordOnPc: false` มาพร้อมรหัสผ่านใน `POST /api/setup` ได้ทันที (สถานะ S4 ด้านล่างยังคงนิยามไว้เป็นชั้นป้องกันเชิงลึกกรณีมีการลบ `passwordHash` ขณะปิดรหัสบนคอม)
2. **สิทธิ์แก้ไขและการยืนยันรหัสผ่านปัจจุบัน (ตัดสินแล้ว):**
   - **แก้ไขได้เฉพาะบนเครื่องคอมหลัก (`isLoopbackDirect === true`) เท่านั้น:**
     - เปลี่ยนผ่านเส้นทางเฉพาะ `POST /api/auth/pc-policy` (`access: 'auth'`, `loopbackOnly: true`) → หากเรียกจากมือถือหรือผ่าน proxy ได้ **`403 Forbidden`** ที่ Gate 2 ก่อนแตะ rate limit หรือ `scrypt`
     - หากเรียก `POST /api/settings` แล้วส่งฟิลด์ `auth` จากมือถือหรือผ่าน proxy → ตอบ **`403 Forbidden`** ทันที (เช่นเดียวกับ `remoteAccess`, `server`, `desktop`) โดยไม่แก้ `settings.json`; หากเรียกจาก PC แล้วส่ง `body.auth.requirePasswordOnPc` ที่เปลี่ยนค่าผ่าน `POST /api/settings` ให้ปฏิเสธด้วย **`400`** แนะนำให้ใช้ `POST /api/auth/pc-policy` เพื่อกันการข้ามขั้นยืนยันรหัสผ่าน
   - **เมื่อปิดการถามรหัสผ่านบนคอม (`true → false`):** บังคับยืนยัน `currentPassword` (เมื่อมี `passwordHash` อยู่แล้ว) ภายใต้ shared `rateLimiter` (`5/10m → 15m`) และ shared `ScryptSemaphore` (max 2) เพื่อป้องกันการกดพลาดหรือคนเดินผ่านหน้าจอที่เปิดค้างไว้กดปิดสิทธิ์เอง
   - **เมื่อเปิดกลับมาบังคับรหัสผ่าน (`false → true`):** ไม่ต้องกรอกรหัสผ่านซ้ำ (การเพิ่มความปลอดภัยทำได้ใน 1 คลิก) แต่ต้องมี `passwordHash` อยู่แล้ว (หากยังไม่มี ตอบ `400` `PASSWORD_NOT_SET` เพื่อให้ตั้งรหัสผ่านก่อน); หากผู้เรียกบนคอมเข้ามาด้วย `loopback-bypass` (ไม่มี session cookie) ให้คืน `{ ok: true, settings, requiresLogin: true }` โดย **ไม่สร้าง session token แทน** เพื่อให้หน้าจอพากลับไปหน้าล็อกอินยืนยันรหัสผ่านทันที
3. **ผลกระทบต่อหน้าเว็บอื่นบนเบราว์เซอร์เครื่องคอม (Anti-CSRF & Anti-DNS-Rebinding ยังคงทำงาน 100%):**
   - เมื่อ `requirePasswordOnPc === false` ระบบอนุญาต `authMethod: 'loopback-bypass'` เฉพาะหลังผ่าน **Gate 0 (Host allowlist & ห้าม proxy header)**, **Gate 1 (`Origin` ตรงเป๊ะ & `Sec-Fetch-Site ∈ {'same-origin','none'}`)** และผ่าน `isLoopbackDirect(req, listenPort) === true` ครบทุกข้อแล้วเท่านั้น และ **Gate 3 (`Content-Type: application/json` → `415`)** ยังคงบังคับใช้บนทุก mutating `/api/*` เหมือนเดิม
   - ดังนั้นหน้าเว็บภายนอกที่เปิดอยู่ในเบราว์เซอร์เครื่องคอมเดียวกันที่ยิง cross-origin `POST`/`GET` (`Origin: https://evil.example`, `Origin: null`, `Sec-Fetch-Site: cross-site`) หรือใช้ DNS Rebinding (`Host: evil.example:<port>`) จะถูกตัดทิ้งด้วย **`403 Forbidden`** ที่ Gate 0 / Gate 1 เสมอ แม้ปิดรหัสผ่านบนคอมไว้แล้วก็ตาม
   - **การเข้าถึงจากภายนอก (Funnel / Serve / Cloudflare / มือถือที่จับคู่แล้วหรือยังไม่จับคู่):** มี `isLoopbackDirect === false` เสมอ → **ไม่มีวันได้รับ `loopback-bypass`** และต้องยืนยันตัวตนด้วย per-device pass หรือ password session ทุกคำขอไม่ว่า `requirePasswordOnPc` จะเป็น `true` หรือ `false`
4. **ตารางสถานะครบทุกกรณี (Auth State Matrix — S1 ถึง S5):**

| สถานะ | `hasPassword` | `requirePasswordOnPc` | เครื่องคอมหลัก (`isLoopbackDirect === true` หลัง Gate 0–1) | ภายนอก / Proxy (`isLoopbackDirect === false`) |
|---|---|---|---|---|
| **S1** *(ค่าเริ่มต้นหลังติดตั้ง)* | `false` | `true` | ยังไม่ล็อกอิน → หน้าตั้งรหัสครั้งแรก; `GET /api/auth-state` คืน `authenticated: false, needsSetup: true, hasPassword: false, requirePasswordOnPc: true, isLoopbackDirect: true, setupRequiredOnPc: true`; `/api/*` อื่นได้ `401` | **ห้ามเข้าโดยไม่ล็อกอินเด็ดขาด**; `GET /api/auth-state` คืนเฉพาะ 4 ฟิลด์ขั้นต่ำ `{ authenticated: false, needsSetup: false, settingsError: false, isLoopbackDirect: false }` (ไม่รั่ว `hasPassword`/`requirePasswordOnPc`); ทุก `/api/*` อื่นได้ `401`; `/api/login` ปฏิเสธ |
| **S2** *(ค่าเริ่มต้นปลอดภัยหลังตั้งรหัส)* | `true` | `true` | ต้องมี session/device token ที่ถูกต้อง มิฉะนั้น `401`; `GET /api/auth-state` คืน `hasPassword: true, requirePasswordOnPc: true` | ต้องมี session/device token เสมอ มิฉะนั้น `401`; เมื่อไม่ล็อกอิน `/api/auth-state` คืนเฉพาะ 4 ฟิลด์ขั้นต่ำ |
| **S3** *(ปิดถามรหัสบนคอม + มีรหัสสำรอง — สถานะ OFF มาตรฐาน)* | `true` | `false` | **เข้าอัตโนมัติ** (`authMethod: 'loopback-bypass'` หากไม่มี session/device cookie ที่ใช้งานได้); `GET /api/auth-state` คืน `authenticated: true, needsSetup: false, hasPassword: true, requirePasswordOnPc: false, authMethod: 'loopback-bypass', isLoopbackDirect: true`; Gate 0–3 ยังบังคับครบ | **ต้องยืนยันตัวตนเสมอ (Zero Bypass)** — เข้าได้ด้วย per-device pass หรือล็อกอินรหัสผ่านสำรอง (`POST /api/login`) เท่านั้น มิฉะนั้น `401`; เมื่อไม่ล็อกอิน `/api/auth-state` คืนเฉพาะ 4 ฟิลด์ขั้นต่ำ |
| **S4** *(ปิดถามรหัสบนคอม + ยังไม่มีรหัสผ่าน)* | `false` | `false` | **เข้าอัตโนมัติ** (`authMethod: 'loopback-bypass'`); `GET /api/auth-state` คืน `authenticated: true, needsSetup: false, hasPassword: false, requirePasswordOnPc: false, authMethod: 'loopback-bypass', isLoopbackDirect: true`; สร้างรหัสจับคู่มือถือและเปิดโหมดระยะไกลได้ และสามารถตั้งรหัสสำรองภายหลังผ่าน `POST /api/setup` ได้จากหน้าตั้งค่า | **ต้องยืนยันตัวตนเสมอ (Zero Bypass)** — มือถือที่จับคู่ไว้แล้วเข้าได้ปกติด้วย `devices.json`; เครื่องที่ไม่จับคู่ได้ `401`; ช่องทางรหัสผ่านสำรอง (`POST /api/login`) ใช้งานไม่ได้จนกว่าจะตั้งรหัสบนคอม (ตอบ `401` ข้อความรวมเมื่อเรียกจากภายนอกเพื่อไม่รั่วสถานะ `hasPassword`); มือถือใหม่ยังจับคู่ได้ถ้าเจ้าของกดสร้างรหัสบนคอม |
| **S5** *(`settings.json` เสียหาย — Fail-closed)* | *(เสียหาย)* | *(เมินเฉย)* | **ล็อกทันที — ห้าม `loopback-bypass` เด็ดขาด**; `GET /api/auth-state` คืน `authenticated: false, needsSetup: false, settingsError: true`; auth routes ตอบ `503`, protected routes ตอบ `401` | **ล็อกทันที (Fail-closed)** — ตอบ `503` / `401` |

5. **พฤติกรรม Logout บนเครื่องคอมหลักเมื่อปิดการถามรหัสผ่าน (`requirePasswordOnPc === false`):**
   - บน UI เครื่องคอมหลัก: ซ่อนปุ่ม `"ออกจากระบบ"` ที่แถบด้านบนและแสดงป้ายสถานะ **`"เข้าอัตโนมัติบนคอมนี้"`** (คลิกพาไปหน้าตั้งค่า → ความปลอดภัยเพื่อเปิดการถามรหัสผ่านกลับมาได้ทันที) เพื่อไม่ให้ผู้ใช้กดออกจากระบบแล้วเด้งกลับเข้ามาทันทีจนสับสน
   - ระดับ API (`POST /api/logout`): ยังคงเรียกได้ปกติ (`200 { ok: true, pcAutoLoginActive: true }`) พร้อมล้าง cookie `orca_session` (`Max-Age=0`) และเพิกถอน session/device ตามพารามิเตอร์ (`{ allPasswordSessions: true }` ยังใช้เตะเซสชันรหัสผ่านฝั่งมือถือออกทั้งหมดได้โดยเครื่องคอมหลักยังเข้าใช้งานต่อได้)
6. **ผลต่อการสำรอง/นำเข้า (`importBackup`):**
   - เช่นเดียวกับ `passwordHash`/`passwordSalt` และ `remoteAccess.mode`: `importBackup()` **ต้องคงค่า `current.auth.requirePasswordOnPc` ของเครื่องนี้ไว้เสมอ** (ห้ามให้ไฟล์สำรองจากภายนอกแอบปิดการบังคับรหัสผ่านบนเครื่องคอมนี้)

### 8. การรีเซ็ตรหัสผ่านในแอปบนเครื่องคอมหลัก (In-App Password Reset — Zero HTTP Surface)

เพื่อแทนการเปิดไฟล์ `settings.json` ลบ `passwordHash` ด้วยมือเมื่อลืมรหัสผ่าน โดยยังคงหลักการว่า **หน้าเว็บหรือผู้เรียก HTTP ใดๆ (ทั้งจากภายนอกและจากเครื่องคอมเอง) ห้ามสั่งรีเซ็ตรหัสผ่านได้เด็ดขาด**:

1. **กลไกพิสูจน์ว่าเจ้าของอยู่หน้าเครื่องจริง (ตัดสินแล้ว — Method A: Native System Tray + Native OS Dialog + Offline CLI):**
   - **ไม่มี HTTP endpoint สำหรับรีเซ็ตรหัสผ่านเลยแม้แต่เส้นทางเดียว** (ไม่สร้าง `/api/reset-password` ใน `API_ROUTES` — หากมีผู้เรียกยิงเข้ามาจะถูก default-deny `401` จากภายนอก / `404` เมื่อล็อกอินแล้ว)
   - **ไม่มี Tauri IPC command สำหรับรีเซ็ตรหัสผ่าน** (ไม่ลงทะเบียนใน `tauri::generate_handler!` และไม่เพิ่มใน `REMOTE_PERMISSIONS` ของ WebView `main` — โค้ด JavaScript ในหน้าเว็บ/WebView ไม่มีสิทธิ์เรียกหรือแม้แต่เปิดหน้าต่างยืนยันรีเซ็ต)
   - **รุ่นโปรแกรม Windows (Tauri):** เมนู `"รีเซ็ตรหัสผ่าน…"` (`MENU_RESET_PASSWORD`) ใช้ได้หลัง Backend healthcheck ผ่านเท่านั้น; หากกดระหว่าง startup จะแสดงข้อความให้รอแล้วลองใหม่และไม่หยุด child process. หลัง startup เจ้าของคลิกขวาไอคอน **System Tray → `"รีเซ็ตรหัสผ่าน…"`** → Rust เปิด **Native Windows Confirmation Dialog** (`MessageDialogKind::Warning`, `YesNo`) → เมื่อเจ้าของกดยืนยัน (Yes):
     1. Rust หยุด child process Node Backend อย่างสะอาด (`stop_child`) เพื่อป้องกันการแข่งกันของสถานะในหน่วยความจำ (`pendingPairing`, `activePasswordChangeRevocation`, rate limiter บน PC)
     2. Rust รันตัวช่วยรีเซ็ตแบบออฟไลน์ `node.exe <bundled-dir>/dist/reset-password-cli.js --yes-physical-confirm --json` (ใช้ `node.exe` จาก Program Files และ `DATA_DIR` เดียวกับเซิร์ฟเวอร์)
     3. Rust เริ่ม Node Backend ใหม่ (`spawn_server` + `wait_for_backend`), รีเฟรช Tray, และเปิด/โหลดหน้าต่างหลัก `http://127.0.0.1:<port>/` ใหม่ → พาเจ้าของเข้าสู่หน้า **"ตั้งรหัสผ่านครั้งแรก"** ทันที
   - **รุ่นหน้าเว็บ (`npm start` / ไม่มี Tauri):** เจ้าของต้อง **หยุดเซิร์ฟเวอร์ Orca Console ก่อน** แล้วรันคำสั่งท้องถิ่นบนเครื่องคอม **`npm run reset-password`** (ใช้ลำดับ `DATA_DIR` > `ORCA_CONSOLE_DATA_DIR` > `./data` เดียวกับเว็บ, ยึดสิทธิ์ออฟไลน์ผ่าน `server.lock` และปฏิเสธด้วย exit code `6` หากเซิร์ฟเวอร์ยังทำงานอยู่, ตรวจว่าเป็น interactive TTY และให้พิมพ์ `RESET` เพื่อยืนยัน) ซึ่งเรียกใช้ `Store.resetPassword(...)` ตัวเดียวกันภายใต้ cross-process lockfile `settings.lock` (serialize การยึด/กู้ stale lock/ปล่อยใต้ OS guard `withLockGuard`)
   - บนหน้าล็อกอินของเครื่องคอมหลัก (`isLoopbackDirect === true`) แสดงเพียงลิงก์ข้อความให้ข้อมูล **`"ลืมรหัสผ่าน?"`** ที่เปิดกล่องคำแนะนำวิธีคลิก System Tray / หยุดเซิร์ฟเวอร์แล้วรันคำสั่งใน Terminal — **ไม่มีปุ่มยิง API หรือ IPC รีเซ็ตจากหน้าเว็บ**
2. **ผลลัพธ์หลังรีเซ็ตสำเร็จ (ตัดสินแล้ว):**
   - ลบ `passwordHash` และ `passwordSalt` ออกจาก `settings.json` และ **คืนค่า `auth.requirePasswordOnPc = true`** (กลับเข้าสถานะ **S1** เพื่อให้หน้าต่างพาไปตั้งรหัสผ่านใหม่ทันทีและปลอดภัยตั้งแต่ค่าเริ่มต้น)
   - **เพิกถอนเซสชันที่สร้างจากรหัสผ่านเดิมทั้งหมด (`sessions.json` → `[]`) แบบ strict เสมอ** (อ่าน strict + ยืนยันการเขียนเมื่อมีไฟล์อยู่) และ **ลบไฟล์รหัสจับคู่ค้าง `<DATA_DIR>/pending-pairing.json` (เก็บเฉพาะ SHA-256 hash, ไม่รวมใน backup) แบบ fail-closed (`unlinkSync`) เป็นส่วนหนึ่งของ transaction** เพื่อให้รหัสจับคู่เดิมใช้ไม่ได้ข้ามโปรเซส
   - **อุปกรณ์มือถือที่จับคู่ไว้ (`devices.json`) — คำตัดสินของเจ้าของ:** การรีเซ็ตรหัสผ่านทำเฉพาะบนเครื่องคอมหลักและ **ไม่เพิกถอนอุปกรณ์มือถือที่จับคู่ไว้ (`devices.json` ไม่ถูกแตะ)** เพราะมีปุ่มเพิกถอนสิทธิ์รายเครื่อง/ทั้งหมดแยกอยู่แล้วในหน้าตั้งค่า (`DELETE /api/devices/:id`, `POST /api/devices/revoke-all`)
   - **Fail-closed:** หาก `settings.json` เสียหาย `resetPassword()` ต้องปฏิเสธด้วย `SettingsCorruptError` (exit code `3`) ห้ามเขียนทับไฟล์ตั้งค่าที่เสียหาย
3. **Rate Limit, Audit Log และความเข้ากันกับสัญญา `changePassword` แบบ All-or-Nothing:**
   - **Rate Limit ของการรีเซ็ต:** จำกัด **เว้นระยะขั้นต่ำ 60 วินาที (`RESET_COOLDOWN_MS = 60_000`)** ต่อครั้ง และ **ไม่เกิน 3 ครั้งภายใน 15 นาที (`RESET_MAX_PER_WINDOW = 3`, `RESET_WINDOW_MS = 900_000`)** โดยอ้างอิงบันทึกใน `<DATA_DIR>/security-audit.jsonl` แบบตรวจ schema เข้มงวด (invalid timestamp หรือขาด/ผิด `event`/`trigger`/`outcome` ถือว่าเสียหายและปฏิเสธด้วย `AUDIT_UNAVAILABLE` โดยไม่แก้ไฟล์ใด); หากเกินเกณฑ์ปฏิเสธด้วย `RESET_RATE_LIMITED` + `retryAfterSec`
   - **Audit Log (`<DATA_DIR>/security-audit.jsonl`):** บันทึกแบบ JSON Lines (1 บรรทัดต่อเหตุการณ์, จำกัดขนาด 500 รายการโดยคง `password_reset` ที่สำเร็จและยังอยู่ในหน้าต่าง 15 นาทีไว้เสมอเมื่อ rotate; ทุก audit writer อ่านแบบ strict เพื่อไม่เขียนทับบรรทัดเสีย) สำหรับ `password_reset` และ `pc_password_policy_changed` เก็บเฉพาะ `ts`, `event`, `trigger`, `outcome`, จำนวน `revokedSessions`, `pairedDevicesUntouched: true`, `code`/`rollback` (เมื่อล้มเหลว) — **ห้ามบันทึกรหัสผ่าน, hash, salt, raw token, IP จริง, อีเมล หรือ path ส่วนตัว** และ **`exportBackup()` ห้ามรวม `pending-pairing.json` หรือ `security-audit.jsonl`**
   - **สัญญาร่วม All-or-Nothing กับ `changePassword`:** `Store.resetPassword()` ใช้คิว `serializeSettingsMutation` + cross-process lockfile `<DATA_DIR>/settings.lock` ร่วมกับ `setupPasswordAtomic`, `changePassword`, `saveSettings`, `createVerifiedSession`, และ `importBackup` พร้อมลำดับ **Preflight (ตรวจ `settings.json`, `security-audit.jsonl`, `sessions.json`, `pending-pairing.json`) → Commit 1 (`settings.json`) → Commit 2 (`sessions.json` — ไม่แตะ `devices.json`) → Commit 3 (ลบ `pending-pairing.json` แบบ fail-closed) → Commit 4 (`security-audit.jsonl`) → Rollback (พยายามกู้รหัสเดิม + `requirePasswordOnPc` + `sessions.json` + `pending-pairing.json` และรายงาน `ROLLBACK_PARTIAL` หรือ `ROLLBACK_FAILED` ตามจริงหากกู้คืนบางส่วน/ทั้งหมดไม่สำเร็จ)** (ดูสัญญาโค้ดละเอียดใน [03-implementation-plan.md](./03-implementation-plan.md) §3.4.1)

### Item 283 — Windows data-folder ownership

The backend acquires the marked `server.lock` owner pipe before `Store.init()` so no second start can run migration writes before ownership is decided. The pipe key uses native realpath, Windows path normalization, lowercase spelling, and a separate prefix from the short guard; local named pipes exchange no data. Reset takes the same server pipe; settings writes hold a separate settings-operation pipe. Lock records remain compatible with older builds and publish atomically. For an unmarked record with a live PID, process start time is queried asynchronously at most once per record per acquisition; reclaim is allowed only when the process started after both the lock file mtime and the record's `startedAt`/`createdAt`. Missing or invalid timestamps, unreadable start times, and malformed records fail closed within the existing roughly three-second wait budget. Lock publication requires same-directory hard-link support; unsupported filesystems fail with a clear move-to-local-NTFS error. Non-Windows guard behavior and the OABC locks retain their PID-based limits (B2 now uses `src/oabc-locks.ts` for the job/snapshot locks; see `known-issues.md`).

---

## 1.2 โครงสร้างโฟลเดอร์ (Repository vs Data Directory)

### โครงสร้างใน Git Repository (`4ek-1/orca-console` — Public, MIT License)
```text
orca-console/
├── LICENSE                     # ใบอนุญาต MIT License
├── .gitignore                  # กัน node_modules/, dist/, data/, src-tauri/target/, .env*, .npmrc, *.key, *.pem, *.p12, *.pfx, *.jks, *.keystore, keystore.properties
├── package.json                # สคริปต์ build, start, test, tauri:dev, tauri:build + engines.node >= 22.0.0
├── tsconfig.json
├── README.md                   # บอก Node.js ขั้นต่ำ (>= 22 LTS), วิธีรัน Web/Windows, 4 โหมดระยะไกล & การจับคู่มือถือ
├── docs/
│   └── design/                 # เอกสารออกแบบชุดนี้ (ปลอดข้อมูลส่วนตัว/path เครื่องจริง/IP จริง)
├── src/                        # TypeScript Backend (แชร์ทั้งรุ่น Web และ Windows)
│   ├── app.ts                  # Entry/re-export สำหรับ backward compatibility
│   ├── types.ts                # TypeScript interfaces กลางทั้งหมด (Schema v2, RemoteAccess, PairedDevice, SundayThresholds)
│   ├── migration.ts            # แปลงข้อมูล v1 -> v2 อัตโนมัติแบบไม่ทำลายของเดิม
│   ├── store.ts                # Atomic files ใน data/, fail-closed settings, atomic setup, async scrypt, sessions, pairing codes, hashed devices.json, settings.lock, resetPassword + security-audit.jsonl
│   ├── reset-password-cli.ts   # ★ ตัวช่วยรีเซ็ตรหัสผ่านออฟไลน์ (เรียกจาก Tauri Tray หรือ `npm run reset-password` เท่านั้น — ไม่มี HTTP route)
│   ├── policy.ts               # กฎห้ามซ้ำ, รายการห้ามใช้, คำเตือน, validate escalation/swarm, validateAllowedReadPath (ห้าม UNC/symlink escape)
│   ├── rate-limit.ts           # ★ Rate limiting + progressive delay + temporary lockout + global remote bucket (สำหรับ login & pairing redeem)
│   ├── routes.ts               # REST API route handlers ทั้งหมด (รวม pairing, devices, remote-access)
│   ├── server.ts               # Entrypoint เชื่อม server-v2 + adapters
│   ├── server-v2.ts            # HTTP server (default 127.0.0.1), trusted proxy, loopback-direct guard, streaming body limit, scrypt semaphore, static files
│   ├── adapters/
│   │   ├── orca-cli.ts         # เรียก `orca bot list --json`, `orca account list --json` (read-only, execFile)
│   │   ├── remote-access.ts    # ★ ตรวจสถานะและสลับโหมด 4 ประตู (Tailscale Funnel/Serve, Cloudflare Named Tunnel, Off) ผ่าน execFile
│   │   ├── departments.ts      # รวมรายชื่อบอทจาก Orca + departments.json + override ใน data/
│   │   ├── quota.ts            # อ่าน thresholds.json + latest.json ของซันเดย์แบบไดนามิก (ไม่ hardcode) + fallback CLI + cache
│   │   └── autopick.ts         # อัลกอริทึม Auto-pick (reserve ผู้ประสานห้าม worker, stop 90/95/98/100 จากไฟล์ซันเดย์)
│   ├── app.test.ts             # เทสต์เดิม (คงไว้ให้ผ่าน 100%)
│   ├── store.test.ts           # เทสต์ Schema v2, migration, policy, path guard, fail-closed, atomic setup, pairing & devices.json
│   ├── server-v2.test.ts       # เทสต์ API v2, rate limiting/lockout, pairing HTTP flow, loopback-only guards, mode switching, zero unauth endpoints
│   └── adapters/
│       └── adapters.test.ts    # เทสต์ bot list, dynamic quota thresholds, reserve/stop/monthly-null, Auto-pick, remote-access switching
├── public/                     # Frontend UI (HTML/CSS/JS — ไม่พึ่ง CDN ภายนอกแม้แต่ชิ้นเดียว)
│   ├── index.html              # auth + #oabcSurface (P2 shell/Home) + #legacySurface (คอนโซลเดิม)
│   ├── style.css               # Responsive Desktop + Mobile, system font stack (ไม่มี @import Google Fonts)
│   ├── oabc.css                # OABC shell/Home styles (scope #oabcSurface, light/dark, narrow)
│   ├── oabc.js                 # P2 shell: EN/TH, theme, Ctrl+K palette, read-only Home preview
│   ├── oabc-home-preview.json  # fixture สังเคราะห์ schema 1 (synthetic: true) สำหรับ Home
│   ├── app.js                  # State management, routing แท็บ, API client, #pair=<code> fragment handler, 429 lockout countdown
│   └── components/
│       ├── department-card.js  # การ์ดแผนก (คนทำ, คนตรวจ, ยกระดับ, Swarm, Auto-pick, รายการห้ามใช้เฉพาะแผนก)
│       ├── choice-list.js      # รายการหลัก+สำรอง (เริ่ม 1+2, เพิ่มได้ถึง 10, เลื่อนลำดับ, กันซ้ำ)
│       ├── blocked-panel.js    # จัดการรายการห้ามใช้ส่วนกลาง (+ สรุปกฎเฉพาะแผนก)
│       ├── departments-panel.js# จัดการรายชื่อแผนกอัตโนมัติ (ซ่อน/แสดง/เพิ่มเอง)
│       ├── settings-panel.js   # ตั้งค่า, เลือก 4 โหมดระยะไกล (PC-only), ลิงก์+QR โหมดที่เลือก, ปุ่มจับคู่มือถือ, รายชื่ออุปกรณ์ที่จับคู่+เพิกถอน
│       ├── pairing-modal.js    # ★ หน้าต่างแสดง QR + รหัสจับคู่คัดลอกได้ + นับถอยหลัง 10 นาที (สร้างในเครื่อง)
│       ├── qr-svg.js           # ตัวสร้าง SVG QR Code แบบ Offline ในเครื่อง (ไม่ส่งข้อมูลออก ไม่ใช้ CDN)
│       └── quota-strip.js      # แถบแสดงโควตาปัจจุบัน (รวม reserve/stop/monthly) + ตัวอย่างผล Auto-pick
├── src-tauri/                  # เปลือกโปรแกรม Windows (Tauri v2 / Rust)
│   ├── Cargo.toml
│   ├── build.rs
│   ├── tauri.conf.json         # ตั้งค่า window, bundle (NSIS), updater (GitHub Releases 4ek-1/orca-console + Minisign pubkey)
│   ├── capabilities/
│   │   └── default.json        # สิทธิ์ขั้นต่ำ (autostart, updater, dialog, opener)
│   ├── icons/                  # ไอคอนแอปและ System Tray (.ico, .png)
│   └── src/
│       ├── main.rs
│       ├── lib.rs              # ประกอบ app, autostart, updater command, window close-to-tray, Node check dialog
│       ├── tray.rs             # เมนู System Tray ภาษาไทย (แสดงโหมดระยะไกลที่เปิดอยู่ + คัดลอกลิงก์)
│       └── server_manager.rs   # ตรวจ Node >= 22 (แจ้งข้อความไทยถ้าไม่พบ), สั่งรัน/ตรวจสุขภาพ/ปิด Node Backend (127.0.0.1)
└── android/                    # เตรียมโครงแอป Android (เฟส 3 — รอบนี้มีเฉพาะ README + spec)
    └── README.md               # สเปก Kotlin WebView รองรับ pairing QR/code + 3 โหมด HTTPS (Funnel/Serve/Cloudflare) + APK updater
```

### โครงสร้างโฟลเดอร์ข้อมูล `data/` (อยู่บนคอมเท่านั้น ห้ามขึ้น GitHub)
ลำดับความสำคัญของตำแหน่งโฟลเดอร์ข้อมูล:
1. `ORCA_CONSOLE_DATA_DIR` หรือ `DATA_DIR`
2. โปรแกรม Windows (Tauri): **`%USERPROFILE%\.orca\console-data\`**
3. รุ่นเว็บเดิม (`npm start`): `./data/` ใน `<โฟลเดอร์โปรเจกต์>`

```text
<DATA_DIR>/   (ค่าเริ่มต้นบนโปรแกรม Windows: %USERPROFILE%\.orca\console-data\)
├── settings.json               # การตั้งค่าระบบ (paths, coordinatorProvider, passwordHash, auth, server, remoteAccess, desktop, globalBlocked)
├── devices.json                # ★ อุปกรณ์มือถือที่จับคู่แล้ว (เก็บเฉพาะ SHA-256 hash ของ per-device pass + ชื่อ + lastUsedAt)
├── sessions.json               # เซสชันล็อกอินด้วยรหัสผ่าน (เก็บเฉพาะ SHA-256 hash ของ token, อายุ 7d / 30d)
├── security-audit.jsonl        # ★ บันทึกเหตุการณ์ความปลอดภัย (password_reset, pc_password_policy_changed — ไม่มีรหัส/token/path/IP จริง)
├── settings.lock               # record ชั่วคราวข้ามโปรเซส; Windows ใช้ named-pipe ownership + atomic write (setup/changePassword/resetPassword/saveSettings)
├── departments-config.json     # รายชื่อแผนกที่ซ่อน/เปลี่ยนชื่อ/เพิ่มเอง + cache ล่าสุดจาก orca bot list
├── active-profile.json         # ★ ไฟล์โปรไฟล์ที่ใช้งานจริง (บอทอ่านไฟล์นี้ตรงได้เลย)
├── profiles/
│   ├── <slug>-<id8>.json       # โปรไฟล์แต่ละชุด (Schema v2)
│   └── ...
└── backups/                    # สำรองอัตโนมัติก่อน migration v1->v2 หรือเมื่อกดปุ่มสำรอง
    └── backup-YYYYMMDD-HHMMSS/
```

**การสำรองแยก (Backup Policy):** ปุ่ม **"ส่งออกข้อมูลสำรอง (.json)"** และ **"นำเข้าข้อมูลสำรอง"** จะ **ไม่รวม `sessions.json`, `devices.json`, `security-audit.jsonl` และไม่รวม `passwordHash`/`passwordSalt`** เพื่อความปลอดภัย และเมื่อนำเข้าไฟล์สำรองที่มี `settings` ระบบจะคง `passwordHash`/`passwordSalt`, `remoteAccess.mode`, และ `auth.requirePasswordOnPc` เดิมของเครื่องไว้เสมอ (ไม่ให้ไฟล์สำรองเปลี่ยนนโยบายความปลอดภัยของเครื่องนี้โดยไม่ตั้งใจ)

---

## 1.3 Schema ข้อมูลทั้งหมด (Data Schemas)

### 1.3.1 ไฟล์ตัวเลือกจากซันเดย์ (`departments.json` — อ่านอย่างเดียว)
อ้างอิง `%USERPROFILE%\.orca\bots\sunday\data\departments.json`:
- `optionsByProvider[providerId]`: `{ label, agentIds, models: [{ id, efforts?, defaultEffort?, slugPattern? }], note? }`
- `departments[deptKey]`: `{ label, bot, selected: { agent, model, effort }, notes }`
- รองรับโมเดลที่ไม่มี `efforts` (`effort: ""`) และส่งผ่าน `resolvedSlug` ใน `active-profile.json`

### 1.3.2 `settings.json`
```json
{
  "schemaVersion": 2,
  "optionsPath": "%USERPROFILE%\\.orca\\bots\\sunday\\data\\departments.json",
  "sundayThresholdsPath": "%USERPROFILE%\\.orca\\bots\\sunday\\data\\thresholds.json",
  "sundayLatestReadingPath": "%USERPROFILE%\\.orca\\bots\\sunday\\data\\readings\\latest.json",
  "coordinatorProvider": "claude",
  "passwordHash": "<scrypt-hex>",
  "passwordSalt": "<16-byte-hex>",
  "auth": {
    "requirePasswordOnPc": true
  },
  "server": {
    "port": 3000,
    "bindHost": "127.0.0.1"
  },
  "remoteAccess": {
    "mode": "off",
    "preferredMode": "tailscale-funnel",
    "tailscaleFunnel": {
      "url": ""
    },
    "tailscaleServe": {
      "url": ""
    },
    "cloudflareTunnel": {
      "configured": false,
      "hostname": "",
      "tunnelName": "",
      "accessConfigured": false
    }
  },
  "desktop": {
    "autoStart": true,
    "minimizeToTray": true,
    "autoCheckUpdates": true
  },
  "globalBlocked": [
    {
      "id": "blk-codex-ultra",
      "provider": "codex",
      "model": "*",
      "effort": "ultra",
      "reason": "AI Harness ห้ามใช้ ultra"
    }
  ]
}
```
*หมายเหตุ:*
- `server.bindHost` ค่าเริ่มต้นคือ `"127.0.0.1"` เสมอในทุกโหมด
- `remoteAccess.preferredMode` เริ่มต้นเป็น **`"tailscale-funnel"`** (ค่าเริ่มต้นที่แนะนำในหน้าตั้งค่า) ส่วน `remoteAccess.mode` เริ่มต้นเป็น **`"off"`** จนกว่าเจ้าของจะตั้งรหัสผ่านและกดเปิดใช้งานบนเครื่องคอมหลัก (เพื่อไม่ให้เปิด Funnel สู่สาธารณะตอนติดตั้ง)
- หาก `cloudflareTunnel.configured === false` หรือไม่มี `hostname`/`tunnelName` หรือไม่พบ `cloudflared` บนเครื่อง ตัวเลือก Cloudflare ในหน้าตั้งค่าจะถูกปิด (disabled) พร้อมคำแนะนำตั้งค่า

### 1.3.3 `departments-config.json` (รายชื่อแผนกอัตโนมัติ + แก้ไขเอง)
คงโครงสร้างเดิม (ดึงจาก `orca bot list --json` ผ่าน `execFile` จับคู่กับ `departments.json` ของซันเดย์ + บอทใหม่ขึ้นเอง + รองรับซ่อน/เปลี่ยนชื่อ/เพิ่มแผนกเอง + cache `discoveredBotsCache` เมื่อ CLI ไม่พร้อม)

### 1.3.4 `profiles/<slug>-<id8>.json` (Schema v2) และ `active-profile.json`
คงโครงสร้าง Schema v2 และ `active-profile.json` ครบทุกฟิลด์เดิม:
- `workers` / `reviewers` / `escalation.escalationWorkers`: เริ่ม UI 3 ช่อง (หลัก 1 + สำรอง 2), เพิ่มได้สูงสุด 10 ตัวสำรอง (รวม 11), ห้ามซ้ำภายในรายการ
- `escalation`: `enabled` (true), `failThreshold` (2, `1..10`), `strategy` (`increase_effort` | `fallback_list`), `effectiveStrategy`, `maxEffort` (`high`), `returnToDesignOnFailure` (true)
- `coordinatorFallback` (false — ยังเคารพ `globalBlocked` และ `dept.blocked`)
- `swarm`: `enabled` (false), `maxWorkers` (3, `2..5`), `reviewerRatio` (`"1:1"`), `quotaGuardMinRemainingPercent` (30, `0..90`, `0` = ปิด)
- `autoPick`: `{ enabled: false }`
- `globalBlocked` (ใน `settings.json`) + `dept.blocked` (ในแผนก) + `profile.blocked` (`[]`)
- `active-profile.json` เขียนแบบ atomic ทุกครั้งที่กดใช้โปรไฟล์, บันทึกโปรไฟล์ที่ใช้งานอยู่, หรือแก้ `coordinatorProvider` / `globalBlocked`

### 1.3.5 `sessions.json` (เซสชันล็อกอินด้วยรหัสผ่านสำรอง)
```json
{
  "schemaVersion": 1,
  "sessions": [
    {
      "tokenHash": "<sha256-hex-of-raw-token>",
      "createdAt": 1795763000000,
      "expiresAt": 1798355000000,
      "rememberMe": true,
      "clientType": "mobile-web",
      "label": "Mobile Browser"
    }
  ]
}
```
- เก็บเฉพาะ `SHA-256(token)` · อายุปกติ 7 วัน (`604800s`), ติ๊กจำ 30 วัน (`2592000s`)

### 1.3.6 `devices.json` (★ อุปกรณ์ที่จับคู่แล้ว — Hash-Only Storage)
```json
{
  "schemaVersion": 1,
  "devices": [
    {
      "id": "dev-a1b2c3d4",
      "name": "มือถือหลัก (Chrome Android)",
      "tokenHash": "<sha256-hex-of-256bit-device-pass>",
      "createdAt": "2026-11-28T06:00:00.000Z",
      "lastUsedAt": "2026-11-28T06:15:00.000Z",
      "userAgentSummary": "Android · Chrome"
    }
  ]
}
```
- **ห้ามเก็บ raw token** ในไฟล์หรือ log เด็ดขาด เก็บเฉพาะ `SHA-256(rawToken)`
- เมื่อเจ้าของกด **"เพิกถอนสิทธิ์"** (`DELETE /api/devices/:id`) ระบบลบรายการออกจาก `devices.json` แบบ atomic ทันที และคำขอถัดไปที่ใช้ token นั้นจะถูกปฏิเสธด้วย `401` ทันที

---

## 1.4 การออกแบบ Auto-pick (จัดลำดับอัตโนมัติตามโควตา — อ่านเกณฑ์ตรงจากซันเดย์)

> ชื่อแสดงบนหน้าจอตามคำตัดสินข้อ 4: **`Auto-pick (จัดลำดับอัตโนมัติตามโควตา)`** · คีย์ใน JSON: `autoPick`

### 1.4.1 แหล่งข้อมูลโควตาและเกณฑ์แบบไดนามิก (ห้าม Hardcode ตัวเลขเกณฑ์ในโค้ด)
1. **นโยบายโควตาที่เจ้าของแก้ได้ (`quota-policy.json` schema 1):** ค่าเริ่มต้น/ส่วนเพิ่มของเกณฑ์, `reserveFor` (`main` ค่าเริ่มต้น = ผู้ประสานหลักเท่านั้น; `allCoordinators` และ `custom` เป็นตัวเลือกขั้นสูง), `unknown.allowActive` (2.1), `unknown.allowMismatch` (2.2), `unknown.allowCoordinatorForWorkers` (2.3) และ `maxCacheAgeMinutes` ถูกอ่านผ่าน `Store.readQuotaPolicy()` และเขียนเฉพาะเครื่องเจ้าของผ่าน `Store.writeQuotaPolicy()` (revision CAS + quarantine ไฟล์เสีย). `src/adapters/autopick.ts` รับ `reserveProviders`/`coordinatorProviders`/`policy` จากผู้เรียก: `reserveProviders` คำนวณด้วย `resolveReserveProviders()` (โหมด `custom` แปลง `reserveFor.bots` เป็น provider ก่อนทุกครั้ง และชุดว่างที่ตั้งใจต้องคงเป็นว่าง ไม่ fallback ไป `thresholds.reserveProvider`), ส่วน `coordinatorProviders` คือชุดผู้ประสานจริง (main + หัวหน้าแผนกจากความสัมพันธ์ใน `departments.json`) และใช้กับกฎ 2.3 แยกจาก reserve. **รายชื่อหัวหน้าแผนก/coordinator ต้องมาจากบอทที่ผูกกับแผนกจริงเท่านั้น ไม่ใช่ทุกบอทใน `orca bot list`** จึงไม่ตีความบอทที่เป็นคนทำล้วนเป็นผู้ประสาน.
2. **อ่านเกณฑ์จากไฟล์ซันเดย์ (`thresholds.json` — ยังเป็นแหล่ง antigravityPools/โครงสร้างเดิม):**
   - ตรวจ `settings.sundayThresholdsPath` ผ่าน `validateAllowedReadPath` แล้วอ่าน `%USERPROFILE%\.orca\bots\sunday\data\thresholds.json`
   - **ตัวอย่างค่าเดิมในไฟล์ซันเดย์ (อ่านสดตอนรัน ไม่ฝังในโค้ด):**
     - `reserveProvider`: `"claude"` (เลิกใช้เป็นแหล่งตัดสินแล้ว — ใช้ `quota-policy.json` + live coordinator set)
     - `gates.reserve`: `fiveHour: 65`, `weekly: 75`
     - `gates.stop`: `fiveHour: 90`, `weekly: 95`, `monthly: 98`
     - `gates.highFiveHour`: `50`
     - `maxCacheAgeMinutes`: `15`
   - **กฎเมื่อไฟล์เกณฑ์อ่านไม่ได้:** ระบบอ่านเกณฑ์ **เฉพาะจากไฟล์ `thresholds.json` แยก (`settings.sundayThresholdsPath`) เท่านั้น** — หากไฟล์หาย อ่านไม่ได้ หรือรูปแบบผิด **ไม่มีการ fallback ไปอ่านฟิลด์ `thresholds` ที่ฝังอยู่ใน `latest.json` หรือแหล่งอื่น และห้ามใช้ตัวเลข hardcode แทน** → `getQuotaSnapshot` คืน `{ source: 'unavailable', stale: false, thresholdsLoaded: false, thresholds: null, units: [], error }` ทันที และ Auto-pick **คงลำดับเดิมของเจ้าของทั้งหมด** พร้อมแจ้งเตือน
3. **แหล่งผลอ่านโควตาหลัก:** ตรวจ `settings.sundayLatestReadingPath` ผ่าน `validateAllowedReadPath` แล้วอ่าน `%USERPROFILE%\.orca\bots\sunday\data\readings\latest.json`
   - ตรวจอายุข้อมูล `runAtUtc` เทียบ `maxCacheAgeMinutes` (จาก `quota-policy.json` เมื่อมี policy; snapshot เปิดเผย `cacheAgeMinutes`, `maxCacheAgeMinutes`, `latestReadingStale` เพื่อให้ UI แสดงสถานะเก่า ไม่ถือว่าเก่าเป็นสด)
   - อ่านทั้งหน้าต่าง `fiveHour`, `weekly`, และ **`monthly`** (ค่ายที่ไม่มีหน้าต่างเดือนจะมี `monthly: null` — **ห้ามถือเป็น `0%` และไม่ถูกตัดสินจากเกณฑ์เดือน**)
   - อ่าน `accountMatch`/`account` ของแต่ละค่าย: `accountMatch.ok === false` คือหลักฐานจริงว่าบัญชีที่อ่านไม่ตรงกับ `accounts.json` → หน่วยนั้นเป็น `unreadable` พร้อม `accountMismatch: true` (กฎ 2.2) และ **ห้ามใช้ตัวเลขนั้นตัดสิน gate**
   - รองรับ Antigravity แยก 2 pools (`flash`: `Gemini Models`, `argon`: `Claude and GPT models`) ตาม `thresholds.antigravityPools`
4. **แหล่งสำรอง (Fallback):** ถ้า `latest.json` หาย/เก่าเกิน `maxCacheAgeMinutes` (แต่ยังอ่าน `thresholds.json` ได้) → รัน `orca account list --json` ผ่าน `execFile` (timeout 10 วิ, cache 60 วิ) แล้วประเมินสถานะด้วย **เกณฑ์ที่อ่านจาก `thresholds.json`/`quota-policy.json`** เหมือนซันเดย์ทุกประการ; ฝั่ง CLI ตรวจ `usageMetadata.attemptedAccount`/`readingAccount` เทียบ active account ID และทำเครื่องหมาย `accountMismatch` เมื่อสองค่าขัดกัน (ถ้าไม่มี ID ให้ถือเป็น unconfirmed ไม่ใช่ mismatch). ถ้า CLI ล้มเหลวด้วย → คืน `unavailable` และคงลำดับเดิม

### 1.4.2 กฎเกณฑ์และการจัดลำดับ (Deterministic Algorithm — ตรงกับกฎโควตา 28 พ.ย. 100%)
Auto-pick ทำงานเฉพาะกับรายการตัวเลือกที่เจ้าของตั้งไว้ในแผนกนั้น (`workers`, `reviewers`, `escalationWorkers`) **ไม่มีสิทธิ์เพิ่มโมเดลนอกรายการ**:

1. **ตรวจรายการห้ามใช้ (`blocked`):** ตัวเลือกที่ตรงกับ `globalBlocked` ∪ `profile.blocked` ∪ `dept.blocked` → จัดเป็น **ไม่พร้อมใช้ (`blocked: true`)** ดันไป Tier 4 (ท้ายสุด)
2. **ผูกตัวเลือกเข้ากับหน่วยโควตา (`QuotaUnit`):**
   - `claude`, `codex`, `opencodeGo` → ใช้ `windows.{fiveHour, weekly, monthly}`
   - `antigravity` → แยกตาม `antigravityPools` (`gemini-*` → `flash`, `claude-*`/`gpt-*` → `argon`)
   - **กฎ `0%` ไร้ `resetsAt` (ตาม `zeroPercentWithoutResetIsUnknown` ในซันเดย์):** ถ้า `usedPercent === 0` แต่ `resetsAt === null || resetsAt === 0` → ถือเป็น `unreadable`
3. **ประเมินเกณฑ์หยุด (Stop) และเกณฑ์สำรองผู้ประสาน (Reserve) ด้วยการเทียบ `>=` ไม่ปัดเศษ (อ่านค่าจาก `thresholds` ทั้งหมด):**
   - **เกณฑ์หยุด — `status = "stop"` (ใช้กับทุกค่ายรวมค่ายผู้ประสาน):**
     - `(fiveHour !== null && fiveHour.usedPercent >= thresholds.gates.stop.fiveHour)` **หรือ**
     - `(weekly !== null && weekly.usedPercent >= thresholds.gates.stop.weekly)` **หรือ**
     - `(monthly !== null && monthly.usedPercent >= thresholds.gates.stop.monthly)` **หรือ**
     - **หน้าต่างใดๆ ที่ไม่เป็น `null` มี `usedPercent >= 100`**
     - ผลลัพธ์: **ทุกคนหยุดใช้ค่ายนี้รอรีเซ็ต** → ไม่สามารถเลือกให้คนทำ/คนตรวจได้ (Tier 4, `ineligible: true`)
   - **เกณฑ์สำรองผู้ประสาน — `status = "reserve"` (เฉพาะค่ายผู้ประสาน `provider === reserveProvider`):**
     - ยังไม่ถึง `stop` แต่ `(fiveHour !== null && fiveHour.usedPercent >= thresholds.gates.reserve.fiveHour)` **หรือ** `(weekly !== null && weekly.usedPercent >= thresholds.gates.reserve.weekly)`
     - ผลลัพธ์: **คนทำและคนตรวจ (workers) ห้ามใช้ค่ายนี้** (Tier 4, `ineligible: true`, `workerBlockedByReserve: true`) **แต่ผู้ประสานยังทำงานต่อได้** จนกว่าจะถึงเกณฑ์ `stop`
   - **เกณฑ์พร้อมใช้ (`ready` / `high`):** ไม่ติด `stop`, ไม่ติด `reserve`, และอ่านค่าได้ (`high` เมื่อ `fiveHour >= thresholds.gates.highFiveHour` แต่ยังใช้งานได้)
4. **จัดกลุ่มความพร้อม (Tier):**
   - **Tier 1 (ค่ายปกติที่พร้อมใช้สำหรับ workers):** `provider ∉ reserveProviders` และ `status ∈ {"ready", "high"}` และไม่ติด `blocked`
   - **Tier 2 (ค่ายที่ยังเก็บ reserve และยังต่ำกว่าเกณฑ์ `reserve`/`stop`):** `provider ∈ reserveProviders` และ `status ∈ {"ready", "high"}` และไม่ติด `blocked`
     - *กฎปกป้องผู้ประสาน:* ถ้าอันดับ 1 เดิมไม่ใช่ค่ายที่เก็บ reserve และมีตัวเลือกใน Tier 1 อย่างน้อย 1 ตัว → **ห้ามนำ Tier 2 ขึ้นแซง Tier 1 เด็ดขาด**
   - **Tier 3 (เลี่ยงค่ายผู้ประสานที่อ่านโควตาไม่ได้ — กฎ 2.3):** คนทำ/คนตรวจจะเลี่ยงค่ายที่อยู่ใน `coordinatorProviders` (ผู้ประสานจริง main + หัวหน้าแผนก) และ `status = "unreadable"` ไปหลังตัวเลือกที่พร้อมใช้ก่อน **เมื่อเปิดกฎ 2.3** (`allowCoordinatorForWorkers = false` คือค่าเริ่มต้น); กฎ 2.1/2.2 ถูกประเมินก่อนเสมอ เพื่อให้สวิตช์ที่ปิดไว้ทำให้ตัวเลือกนั้นไม่ eligible (ไม่ใช่แค่ย้าย Tier) และถ้าปิดกฎนี้จะปฏิบัติเหมือน 2.1
   - **Tier 4 (ห้ามใช้สำหรับ workers — `ineligible: true`):** ค่ายที่ถึงเกณฑ์ **`reserve`** (ห้าม worker/reviewer ใช้ แต่ผู้ประสานยังทำต่อได้), ทุกค่ายที่ถึงเกณฑ์ **`stop`** (5 ชม./สัปดาห์/เดือน/100%), ตัวเลือกที่ติด **`blocked`**, และกรณีเจ้าของปิดกฎ 2.1/2.2 — ดันไปท้ายสุดพร้อมธง `ineligible: true` และ `reason` ภาษาไทยชัดเจน
   - **กฎ 2.1/2.2 (Active แต่อ่านไม่ได้ / บัญชีไม่ตรง):** คงลำดับเดิมของเจ้าของ (ไม่ดันไป Tier 3/4) และแนบ `warnings` (`quota-unreadable`, `account-mismatch`) กลับไปกับผลลัพธ์; ป้ายเตือนแสดงใน UI
5. **การเรียงลำดับภายใน Tier 1 ("ใกล้รีเซ็ตแต่ยังเหลือเยอะมาก่อน"):**
   - พิจารณาหน้าต่างที่ไม่เป็น `null` (`fiveHour`, `weekly`, และ `monthly` ถ้ามี) ที่มี `resetsAt > now`:
     - `remaining = 100 - usedPercent`
     - `hoursToReset = max(0.25, (resetsAt - now) / 3600000)`
     - เลือกค่า `burnUrgency = remaining / hoursToReset` สูงสุด (เฉพาะหน้าต่างที่ `remaining >= 20%`)
   - เรียงจาก `burnUrgency` มากไปน้อย; ถ้าต่างกัน `< 1.0` หรืออยู่ค่ายเดียวกัน คงลำดับเดิมที่เจ้าของตั้งไว้
6. **ผลลัพธ์:** คืน `{ ordered, eligibleCount, ineligibleItems, changed, reasons, thresholdsUsed, warnings, reserveProviders }`

---

## 1.5 การออกแบบ Swarm Mode ใน Orca Console
คงตามรายงานวิจัยของแซทเทอร์เดย์และคำตัดสินข้อ 7:
- เปิด/ปิด ต่อแผนก (ค่าเริ่มต้น **ปิด**), `maxWorkers` เริ่ม **3** (`2..5`), คนตรวจ **1:1**, และ **Quota Guard** (`quotaGuardMinRemainingPercent` ค่าเริ่มต้น **30%**, ปรับ `0..90`, `0` = ปิด) เขียนลง `active-profile.json` ให้ Friday และหัวหน้าแผนกอ่านไปปฏิบัติ

---

## 1.6 การเตรียมโครงแอป Android (เฟส 3 — งานแยกภายหลัง)
รอบนี้ยัง **ไม่สร้างโค้ดแอป Android** แต่เตรียม API และสเปกใน `android/README.md` ให้พร้อม:
- **รูปแบบ:** Native Android (Kotlin + WebView) รองรับทุกโหมด HTTPS ในหน้าตั้งค่า:
  - **Tailscale Funnel (ค่าเริ่มต้น):** ใช้ผ่าน HTTPS ปกติได้ทันที **ไม่ต้องลงแอป Tailscale บน Android**
  - **Tailscale Serve (ส่วนตัว):** ใช้ผ่าน HTTPS เมื่อเปิดแอป Tailscale บน Android
  - **Cloudflare Tunnel (Named + Access):** รองรับ Cloudflare Access ผ่าน Service Tokens (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) หรือ OAuth ผ่าน Chrome Custom Tabs
- **การจับคู่แบบ Orca & รหัสผ่านสำรอง:**
  - สแกน QR จับคู่หรือวางรหัสจับคู่ → เรียก `POST /api/pairing/redeem` → เก็บ **per-device pass** ใน `EncryptedSharedPreferences` และส่งผ่าน `Authorization: Bearer <token>` หรือ CookieManager
  - คงหน้าล็อกอินด้วยรหัสผ่าน (`rememberMe: true` → 30 วัน) เป็นทางสำรอง
- **อัปเดตตัวเอง & กุญแจเซ็น:** เช็ก `android-latest.json` จาก Public GitHub Releases (`4ek-1/orca-console`), ตรวจ `sha256` ก่อนติดตั้ง APK, และเก็บ `android-release.jks` นอก GitHub ที่ `%USERPROFILE%\.orca\secrets\orca-console\`


## OABC private Markdown grammar (item 339 / 2A)

The rules store and renderer share one line-based checker (`scanRulesMarkdown`
in `src/oabc-rules-store.ts`) for `private`, `template`, `group` and `soul`
text. Transport is strict UTF-8 (or well-formed JS string) with one leading BOM
allowed, no TAB/C0/C1/U+2028/U+2029/U+FEFF, canonical LF/NFC/trailing-space
stripping and a 1 MiB cap before and after normalization; errors report
`{ reason, line }`. The accepted grammar is plain paragraphs, single-line
`- ` lists, single-backtick inline code spans, closed backtick fences with an
empty or `[A-Za-z][A-Za-z0-9_-]{0,31}` info word, and literal `* * *`; it
rejects indentation, quotes, other list markers, links, raw HTML (except the
three symbolic path tokens), setext/thematic variants, malformed ATX headings,
unclosed fences and private delimiters in non-private sources. Renderer
assembles checked pieces with `\n\n` (or `\n\n* * *\n\n` between two list
pieces), rescans substituted pieces, runs one full-file `soul` scan on final
bytes and verifies the expected heading sequence plus pinned Group 8 suffix
before returning bytes, digest or revision (`rendererSchema` 2). The locked
Group 8 suffix (`## Cleanup after every job`) also carries the central
`### Safe deletion` rules (PowerShell automatic-variable/alias collision
avoidance, verified full resolved non-empty target path before delete commands,
and stop/report on unexpected missing files).

## Shared profile editor state (item 283 G2)

Legacy and OABC share one pure reducer in `public/components/profile-editor-state.js` (`createState`/`transition`/`view` and the section-1/2 contract). `public/app.js` is the adapter: it renders the view, performs request effects with the captured payload, opens/closes reducer dialogs, routes replies by request id + operation + target key, and keeps only the form working copy. The picker is display/candidate discovery; every write proves the displayed profile and selection revisions, or the inspected snapshot pairs for a reviewed action. No queue, lineage, draft stash, editor sequence or mutable conflict object exists in the client. See `08-profile-editor-state.md`.

**Item 363 build order piece 1 (read after Save):** `App.load` and `runEditorReload` share one ordinary Settings reload runner (`ownedReloadPending`/`runOwnedReload`): it verifies the issued ticket and captured session, validates the state read, applies Settings via `applyStatePayload`, dispatches quietly, and schedules the usual draw and supplementary work; auth resume keeps its own purpose. The reducer marks an ordinary Settings reload outstanding at Save dispatch with the current cache generation, or started during Save, and consumes that bit once at the matching Save settlement (success, 400, 409 or network failure/status 0) to issue one tagged ordinary follow-up read after notices and any comparison ticket. Auth loss cancels it, a tagged follow-up cannot earn another read, later edits stay protected by existing eligibility, and Delete never earns an automatic read.

**Item 363 build order piece 2 (draw gate and held forms):** `public/components/render-gate.js` (`OrcaRenderGate`, loaded after the components and before the editor state/controllers, listed in `PUBLIC_FILES`) queues one background draw per root and paints current state at flush. Background draws hold while the root has focused ordinary text, a filled password, an active pointer press/key, IME composition or a native `select:open`; `occupied()` checks the whole root subtree, so an occupied department card or notice also blocks ancestor `#view` replacement. Window capture listeners release pointer on matching up/cancel/lost capture, no-buttons move or next press; keys on keyup/focusout; IME on compositionend/focusout; blur/hidden clears transient holds; pointer move/key/focus/change/click/submit recheck in a later task (including `:open`). One two-minute inactivity deadline per pending root renews on pointer/key/input/focus/composition activity inside the root, clears and announces a filled password at expiry, expires stale transient holds, still respects ordinary text focus and rechecks on visibility return; there is no polling loop. A body-level `Refresh pending.` note with `Refresh now` warns that refreshing or leaving discards unsaved form text. `app.js` routes `#view`, `#quotaStrip`, `#warnings`, `#profileConflict`, department cards and `runOwnedReload`/replies through the gate with background default; local navigation, edits, discard, language toggles and explicit `Refresh now` are direct, and `clearView` cancels a pending view draw. `paintView` refocuses an enabled replacement `#profileSelect` with `preventScroll`. `department-card.js` draws its own edits directly, refocuses an edited choice by resolved row/field, displays the stored quota-guard clamp on change and resets blank/duplicate choices from stored state. `settings-panel.js` uses direct draws for its local mode/PC-policy handlers, clears the quota-policy password on success on the live form and shows settlement errors on the live form. Desktop autostart, PC-policy and legacy remote-mode failure paths sync the affected control from stored values in place before a queued background redraw, so a held Settings root stays mounted. Blocked/Departments/preview guards, Advanced/OABC status and the OABC credential/auth cleanup are recorded in the following paragraphs.

**Item 363 build order piece 3 (Advanced status split and OABC auth cleanup):** `public/oabc.js` routes `#oabcHome` and `#oabcComing` through `OrcaRenderGate` with background default for replies, snapshots, fixture results and loading states, while navigation, edits, language toggles and discard draw directly. Settings Advanced keeps one `[data-remote-status-root]` (heading/current/preferred status, category links, notices, connection-status card with Tailscale badge, active link/Copy link, Cloudflare details and guidance) apart from `[data-remote-form-root]` (mode fieldset, password field and actions), with `display: contents` on both wrappers so the grid layout is unchanged; background replies draw both roots, so status, errors and the authoritative active link update while a filled password or focused field queues the form root, with `Refresh pending.` shown by the gate. The remote state stores `pendingMode`, `noticeKey`, `requestSeq`, `visitId`, hint fields (`hintHandledMode`, `pendingHintMode`, `snapshotMode`) and never stores a password. Every Advanced entry/return or explicit Check status starts a new visit GET; a disagreeing snapshot mode marks that hint handled before one extra GET, keeps only the latest pending hint while a read is in flight, resets on an agreeing snapshot/visit, and a status reply never retriggers its own hint. Only the newest reply for the current visit, sequence and signed-in session applies; Save start advances the sequence and ignores older GETs. Check status and Save use `OrcaApp.api` (fallback fetch keeps the same error shape) and a current or older 401 exits without setting a local error or Retry. A failed status read disables Save until a read succeeds while preserving the pending choice and password; `syncRemoteFormControls` updates the held form's radios/buttons from stored values in place, and a refused/failed mode write clears the pending choice and syncs radios to the current stored mode. Local invalid/missing-password validation fails closed without a POST and repaints the form empty; Save success clears the password only if the user did not type a newer value, sets `noticeKey = 'remoteSaved'` so the notice follows EN/TH, and clears the matching snapshot hint. Leaving Advanced, OABC Back, opening Legacy, sign-out or live-refresh stop and auth loss clear OABC passwords, and `showLegacy`/`showOabc` also clear legacy-surface password inputs. `applyAuthLossUi` clears auth/legacy/OABC passwords, cancels all pending gate work once and notifies `App.onAuthLoss` handlers (OABC resets remote pending mode/status/password) before showing the sign-in form; OABC snapshot 401 teardown runs after `OrcaApp.handleUnauthorized`, older-session 401s stay inert, and `clearAuthPasswords` empties login/setup/pairing fields on success. `App.setTab` and `App.logout` clear managed passwords (logout also cancels queued draws before its request).

**Item 363 build order piece 4 (Blocked, Departments, choice and preview guards):** Global and department blocked-rule Remove buttons carry a stable `data-target-rule-id`, a JSON rule tuple plus duplicate occurrence and painted-list proof; `blocked-panel.js` and `department-card.js` resolve the painted rule against fresh `globalBlocked`/department `blocked` arrays by ID rather than the painted index and verify the matched fresh rule still carries the painted tuple, never falling back from a vanished ID or changed tuple to another rule (legacy rules without an ID use tuple matching and the painted-list proof for identical rows). Choice rows from `choice-list.js` carry the tuple+occurrence identity (`data-choice-key`/`data-choice-occurrence`) and the list carries `data-choice-proof`; `department-card.js` resolves painted rows for Remove, Move and select edits against fresh lists: tuples unique on both the painted and fresh sides resolve after reorder, ambiguous tuples on either side (identical duplicates or a fresh singleton surviving after a painted duplicate left) use position only while the painted list still matches fresh state, and otherwise the edit is rejected with a warning and the fresh order is repainted; a Move applies the painted `data-move` direction from the resolved fresh position after a reorder. A vanished rule/choice, an ambiguous duplicate row after a list change, a vanished department in `departments-panel.js`, or an out-of-range Move sends no write, shows the localized `Changed since this view. Check and try again.` toast and repaints stored values; held Show/Hide derives its desired hidden state from the painted `data-hidden` attribute, sends nothing when stored `hidden` already satisfies that intent, preserves other keys, and clears the live Add Department form after a successful save. `previewAutoPick` keeps only a token/html preview state in `App.ui` (no detached mount registry): it paints the live result host if the owning profile, department and profile tab are still current; leaving the profile tab, switching profile, applying a new state, leaving Legacy via `showOabc`, `App.touch` edits or starting another preview clears the record and blanks the mounted result host, so pending or settled output does not remain stale and late 200/500 replies are ignored and returning or another profile shows blank. `render-gate.js` stays at 160 lines and `redraw.js` is not restored.

**Item 391 backend contracts, rules upgrade API and G4 UI wiring:** preview/recovery responses return bounded redacted `diff[].lineDiff` (`available`, `reason` in `binary|unreadable|changed|too-large|limit`, `hunks` with old/new starts/lines and `lines[{type,oldLine,newLine,text?,redacted?,textTruncated?}]`, `truncated`, `redactedLines`) plus top-level `diffTruncated`/`omissionsTruncated`/`manifestTruncated`; `binding.physicalHome` is an opaque `home_<64 hex>` token and Rules diff masks configured paths to `[path:*]`/`[path]`; previews may answer `409 unsafe-label`/`soul-changed`. `GET /api/oabc/bots` lists safe resolved/unresolved local bots and `GET /api/oabc/backup/packs?botId=&category=` lists only verified packs (`complete`/`partial`, `createdAt`, `backupId`, `botId`, `category`, `manifestSha256`) plus skipped reasons with safe `folder-unset|folder-unavailable|checkout-refused|folder-missing|folder-invalid` errors (total 46 routes; `POST /api/oabc/owner-reauth` grants and `x-oabc-reauth` on sensitive reads/previews, loopback-only snapshot/SSE, and the offline rules migration CLI landed in item 395). `backup.notifyWindowsOnFailure` (default false, partial patch, owner reauth) persists in machine-local settings and reflects in `status.windowsNotificationsEnabled`. `src/oabc-rules-store.ts` also exports e8207 `inspectInstalledRules` (non-throwing statuses `absent`/`current`/`upgrade-needed`/`recovery-needed`/`invalid`/`defaults-unavailable`, sanitized errors, opaque recovery reference) and `upgradeInstalledRules` (verified full-store backup under `<DATA_DIR>/rules-backups/<backupId>/payload/`, durable transaction journal, atomic refresh preserving custom/empty-dir data and settings, verified rollback and `RULES_ROLLBACK_FAILED` with opaque backupId; read-only `absent` for missing root), with no HTTP route/UI yet and `rulesApply` OFF. The legacy Settings backup workspace (`public/components/settings-panel.js` + `public/app.js`) renders the redacted line diff/truncation warnings/reason labels/409 copy, adds local bots, an explicit seven-template Rules selector (empty placeholder until chosen, no department default; forwards `templateId` in rules preview and confirm binding and invalidates an outstanding Rules preview when the selection changes, discarding a late in-flight preview reply and checking request currency before any owner re-auth prompt or preview retry) and verified pack selectors with safe folder fallbacks, and persists the Windows switch through backup settings GET/POST (owner-password modal, saved/error notices, survives refresh) while noting native Windows OS toast delivery is not wired. Tests: `oabc-part-f-ui.test.ts` 12 tests, `oabc-ui.test.ts` 101 tests (real Chrome updated flow), `oabc-preview-diff.test.ts` and `oabc-list-notify-routes.test.ts` registered in `test:all` (51 test files = 50 `dist-test` + `tools/oabc-visual-cleanup.test.mjs`) and focused scripts, 19 tests; UI pair passes 113 tests. All 11 OABC flags remain default OFF unless `src/server.ts` is started with the exact `OABC_ENABLE_P3_LOCAL=1` opt-in (item 403: enables `brokerInvoke`, `backupRun`, `backupRestore`, `backupPurge`, `schedulerBackup`, `profileActivate`, `quotaPolicyWrite`, `rulesApply`; keeps `updateInstall`, `gitManagedCleanup`, `projectScaffold` OFF; any other value leaves all 11 OFF; module defaults in `src/oabc-feature-flags.ts` stay `false`).

**Amendment 4/5 auth handling:** the browser keeps a session generation in memory, raised after successful login, setup or pairing and before the auth-resume read. Requests capture the generation at start. Current/unknown-session 401s sign out and cancel a held resume; older-session 401s reach their caller and settle only their ticket. A current write 401 on an already signed-out page (the visible form) is `REJECTED` and preserves the draft, proofs and notice without touching the form; a current write 401 while signed in or during a resume signs out once and still settles the write. Guard 11.6 decides by page phase, so a current 401/403 during the held first read or after a failed first read shows the sign-in form. Only a sign-in request's own error is a wrong-password or wrong-code error; a failed resume shows SIGN_IN with the localized error. After first-password setup, a failed resume read (403/500 included) changes the form to normal sign-in and retains the read error, without sign-out effects or a session-number change; the following submit uses login. While a resume is held the old sign-in form is still visible but the page is not signed out: a current sign-out signal sets up the form again in normal sign-in mode (never first-password mode) with a fresh sign-out notice in the console's language. Revoke this device captures the session number at the press. OABC refresh sends 401/403 through `OrcaApp` with its captured generation. Guard 11.7 restarts OABC live refresh after same-page sign-in when a sign-out or canceled page leave stopped it; only one snapshot read, event stream and poll timer may run, old replies and streams are inert, reconnect backoff resets, and signed-out pages stay stopped. The server auth contract, credentials and cookies are unchanged. Real-Chrome adapter cases verify both failed setup-resume statuses and refresh restart after sign-out/page leave; existing coverage remains described in the adapter report and known issues.

**Item 412 P3 QA fixes:** swap helper resolution prefers `ORCA_CONSOLE_OABC_SWAP_HELPER` and, when `OABC_ENABLE_P3_LOCAL=1` and that variable is unset, auto-resolves a regular non-symlink executable at `src-tauri/target/release/orca-console.exe` or `src-tauri/target/debug/orca-console.exe` in that order, selecting the first candidate that passes both path trust and SHA-256 pin verification (skipping an unpinned/mismatched release when debug matches the pin); a helper must match a pin from `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256` or the `oabc-swap-helper-pin.json` manifest at the app root / `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE` (generated by `scripts/oabc-swap-helper-pin.mjs`; Tauri `beforeBundleCommand` regenerates it from the built release executable and bundles it as `server/oabc-swap-helper-pin.json`; `scripts/tauri-build.mjs` passes `--no-binary-patching` so the bundler does not rewrite the executable after that hook, keeping the packaged executable byte-identical to the pin, and rejects Authenticode signing fail-closed because it would rewrite the executable after the hook and require re-pinning after signing); write confirm and interrupted recovery preflight it before any checkpoint or marker and answer `409 SWAP_HELPER_UNAVAILABLE` (`reason` `helper-missing`/`helper-unsafe`/`helper-not-runnable`/`helper-unverified`/`helper-unresponsive`, the last when a path-valid executable fails the protocol probe) with zero marker/checkpoint writes. `POST /api/oabc/backup/settings` keeps the intentional explicit null-folder exception: an explicit `folder: null` clears the folder and forces `enabled: false` with `200` even when the same patch sends `enabled: true`. Legacy Settings opens without eager protected reads and offers an explicit unlock/load action; the shared language preference uses `oabc-lang` mirrored with `orca-legacy-lang` and updates `<html lang>` dynamically; OABC Advanced remote-access UI is deferred in hidden state to item 411. All 11 OABC feature flags remain default OFF.

## Main page (`/`, `public/next.html`)

The default page, with its own files under `public/next/`; the previous page stays available at `/index.html`. A search sheet (`public/next/find.js`; magnifier button at the top right on narrow screens, a button under the menu on wide ones, Ctrl+K) jumps to pages, settings, departments, bots and projects already loaded in the page; it sends and stores nothing. Text is written in Thai inside `tr()` and translated by `public/next/lang.js`; the language choice is shared with the previous page. Home reads `GET /api/oabc/snapshot`, `GET /api/quota` and `GET /api/oabc/bot-work` (`src/oabc-bot-work.ts`). The team pages edit profiles, departments and block rules through the unchanged reducer `public/components/profile-editor-state.js` and the existing routes; `public/next/edit.js` puts real ids back before a save, using `GET /api/oabc/names`, and the save route still checks every value against the real catalog. Projects and reports are read only (`GET /api/oabc/projects`, `GET /api/oabc/reports`, `src/oabc-owner-view.ts`). All of these routes are direct loopback and signed-in owner only, `no-store`, never on disk. `POST /api/oabc/bot-work/open` asks Orca to show a waiting chat; answers are given in Orca. `door.js` (first password, sign-in, pairing) and `settings.js` use the existing auth, pairing, remote-access, settings and export routes; their server checks are unchanged. Opened from another device the page shows only a short home and settings, fed by `GET /api/phone-summary`: states and counts, plus bot names for a paired device, never text a bot wrote.

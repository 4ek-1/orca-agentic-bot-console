# 2A · ไวยากรณ์ private Markdown และการตรวจหัวข้อใน SOUL

ฐาน `2f805d913e0c0780d89f479752174b0565b7eed5` (`item190-step2-2A`) · Item 190 / 339

## ปัญหาและหลักฐาน

- `src/oabc-rules-render.ts:361` จำ marker ของ list ก่อนตัดสินเส้นคั่น `- - -` ตามลำดับกฎของ CommonMark แล้วใช้สถานะ list นั้นตีความบรรทัดเยื้องถัดไป ผลใน `RETURN-TO-DESIGN.md:9` คือโค้ดเยื้องที่ CommonMark ยอมรับถูกปฏิเสธ
- `src/oabc-rules-render.ts:998–1022` ต่อชิ้นข้อความด้วยบรรทัดว่าง แต่ส่งหัวข้อที่สแกนแยกทีละชิ้นไปตรวจ เมื่อ Group 10 จบด้วย list การเยื้องสี่ช่องใน work อาจทำให้ CommonMark อ่าน `## How I work` เป็นหัวข้อใน list ได้ อีกกรณีคือ fence เปิดใน Never กลืนหัวข้อ Group 8 ดูผลอ้างอิงใน `RETURN-TO-DESIGN.md:6–10` การตรวจ suffix ที่ `src/oabc-rules-render.ts:902–905` ยืนยัน bytes ท้ายไฟล์ได้ แต่ไม่ได้ยืนยันว่าหัวข้อท้ายถูกอ่านเป็นหัวข้อ
- `src/oabc-rules-render.test.ts:962–1149` มีทั้งกรณี container ที่ต้องปฏิเสธและที่เคยยอมรับ ส่วน store มีตัวสแกนอีกชุดสำหรับ group/template ที่ `src/oabc-rules-store.ts:788–994` ตรวจจุดเรียก load/save ที่ `1130`, `1147`, `1428`, `1445` แล้ว ที่ฐานนี้การใช้งาน `renderRulesSoul` / `renderRulesSoulSafe` นอกไฟล์นิยามอยู่ใน `src/oabc-rules-render.test.ts` เท่านั้น

## ขอบเขตและทางเลือก

เลือก A ใช้ไวยากรณ์ส่วนย่อยของ CommonMark สำหรับข้อความทุกชิ้นที่เข้า SOUL แล้วตรวจ SOUL ที่ประกอบเสร็จด้วยตัวตรวจเดียวกัน เหตุผลคือ draft และ defaults ใช้รูปแบบน้อย ตรวจทีละบรรทัดได้ มีเลขบรรทัดที่แก้ตามได้ และไม่เพิ่ม dependency ทางเลือก B ใช้ parser CommonMark ที่ pin เวอร์ชัน จะรองรับเอกสารกว้างขึ้นแต่ยังต้องมีนโยบายแยกสำหรับ syntax ที่อนุญาต การปิด fence ที่ EOF และการประกอบ รวมทั้งต้องทบทวน dependency/license จึงไม่ใช้ B ใน production งานนี้ การขยายตัวสแกน container เดิมยังต้องตามกฎ precedence, lazy continuation และขอบเขต block จึงยกเลิกแนวทางนั้น

ขอบเขตสำหรับรอบ build คือ `src/oabc-rules-render.ts`, `src/oabc-rules-store.ts` และ `src/oabc-rules-{render,store}.test.ts` การแตะ store จำกัดที่ย้ายการตรวจ Markdown มาใช้ร่วมกันและปรับ `RULES_RENDERER_SCHEMA_VERSION` เอกสารผู้ใช้/คู่มือ/แบบที่ต้องอัปเดตตาม `AGENTS.md` ได้แก่ `README.md`, `docs/handbook/{architecture,known-issues}.md` และ `docs/design/{01-architecture,03-implementation-plan,04-acceptance-criteria}.md` ในส่วน OABC ที่เกี่ยวข้อง อัปเดตดัชนีหรือ skill เมื่อคำแนะนำของไฟล์นั้นเปลี่ยน ไม่แก้ catalog, packaged Markdown, locked digest, `src/oabc-rules-skills.ts`, package files, bot files, API, native, apply transaction หรือ ledger งานออกแบบครั้งนี้เพิ่มไฟล์นี้ไฟล์เดียวใน repo

## กฎรับข้อความ

### Bytes และบรรทัด

1. รับ `string | Uint8Array` จากจุดอ่านที่มีเพดานเดิม ตรวจขนาด UTF-8 ของ input ก่อน normalize และของผล canonical หลัง normalize ไม่เกิน `RULES_MAX_FILE_BYTES` (1 MiB) ทั้งสองทาง `Uint8Array` ต้อง decode แบบ UTF-8 strict ส่วน `string` ต้องไม่มี surrogate ที่ไม่มีคู่ ยอมรับ BOM เดียวที่ต้น input แล้วตัดทิ้ง ห้าม U+FEFF ที่เหลือ และ C0/C1 (`U+0000–001F`, `U+007F–009F`) ยกเว้น CR/LF ห้าม TAB ทุกตำแหน่งแม้ท้ายบรรทัดหรือใน code รวมถึงห้าม `U+2028` / `U+2029`
2. แยกบรรทัดด้วย CRLF, CR เดี่ยว หรือ LF โดย CRLF นับครั้งเดียว แปลงเป็น LF, normalize NFC และตัด ASCII space ท้ายแต่ละบรรทัดทุกชนิด รวมถึง fence body การเว้นสองช่องท้ายบรรทัดจึงไม่สร้าง hard break เก็บบรรทัดว่างภายใน ตัด LF ท้ายทั้งหมดแล้วเติม LF เดียว Encode UTF-8 ไม่มี BOM ค่า hash อ้าง bytes canonical เดิมตาม §12.2 และยังเก็บ raw identity/hash ตามสัญญาเดิม ใช้กฎเหล่านี้กับ input ก่อน canonicalization ที่อาจลบ TAB; หลัง canonicalization ใช้เฉพาะ LF และนับบรรทัด 1-based ตรงบรรทัดต้นฉบับ
3. ตรวจความถูกต้องของ encoding รายบรรทัดด้วย fatal decode สำหรับ bytes (แยกตาม byte CR/LF ก่อน decode) และตรวจ surrogate/control/BOM/TAB บนบรรทัดต้นฉบับก่อนลบช่องท้าย สำหรับ byte limit/type ใช้บรรทัด 1 ถ้าผิดหลายอย่างให้ใช้ type/ขนาดก่อน แล้วใช้ข้อผิดพลาดแรกที่พบตามลำดับบรรทัดใน transport ก่อนตรวจ grammar

### ตัวแบ่งและตำแหน่ง heading

- Private file มี marker ตรงตัวที่คอลัมน์ 0 หลัง canonicalization ตามลำดับ `<!-- oabc:title -->`, `<!-- oabc:preface -->`, `<!-- oabc:role -->`, `<!-- oabc:work -->`, `<!-- oabc:never -->` อย่างละหนึ่งครั้ง ก่อน title มีได้เฉพาะบรรทัดว่าง หลัง marker แต่ละตัวตัดบรรทัดว่างขอบส่วนออกตอนประกอบ แต่เก็บใน `sections.raw` ทุกบรรทัดที่มี `<!-- oabc:` ต้องเป็นหนึ่งในห้า marker ตรงตัว แม้อยู่ใน inline code หรือ fence หากพบ marker ที่ถูกต้องขณะ fence ยังเปิด ให้ชี้บรรทัดเปิด fence
- Title ต้องเปิดด้วย H1 หนึ่งหัวข้อ Role ต้องเปิดด้วย H2 หนึ่งหัวข้อ ชื่อจาก private input ทั้ง title และ role ห้ามมีข้อความตรงตัวกับหัวข้อสงวน `Paths (b)`, `How I work`, `Never (a/b)` หรือหัวแรกของ Group 8 (title ซ้ำข้อความ role ได้ ดู R8.2) และ Never ต้องเปิดด้วย `## Never (a/b)` หนึ่งหัวข้อ ไม่มี heading อื่นใน private ทั้งห้าส่วน Preface/Work ว่างได้ และ title/role/never มี body ได้หลัง heading
- Template เริ่มที่บรรทัด 1 ด้วย H1 เดียวตามสัญญา store เดิม (defaults เจ็ดตัวชื่อตรง `# Main Coordinator`, `# Systems`, `# Development`, `# Design`, `# Security`, `# Research` และ `# Resources`) ตัด H1 ตอนประกอบ Body มี H2–H6 ได้ Group แต่ละตัวเริ่มที่บรรทัด 1 ด้วย heading ตาม catalog และอนุญาตหัวข้อที่มีเลขระดับมากกว่าหัวข้อแรกเท่านั้น กฎนี้เก็บ H3 ย่อยใน Group 8 ได้ Template/group ใช้ grammar ของบรรทัดชุดเดียวกันและห้ามใช้ marker ส่วนตัว

### การจำแนกบรรทัดหลัง normalize

ตรวจตามลำดับด้านล่าง ใช้ ASCII space ตรงตัวในรูปแบบ ตรวจเต็มบรรทัด และใช้ `''` เท่านั้นเป็นบรรทัดว่าง ข้อที่ระบุว่าเป็นตัวอย่างให้แทน `␠` ด้วย space หนึ่งช่อง

| ลำดับ | รูปแบบ | ผล |
|---|---|---|
| 1 | marker ส่วนตัว | ใช้กฎ marker ข้างต้น ก่อนตรวจ fence body |
| 2 | ขณะอยู่ใน fence | ปิดได้ด้วย backtick 3 ตัวตรงคอลัมน์ 0 แบบไม่มี info ถ้าขึ้นต้นด้วย ASCII space 0–3 ช่องแล้วตามด้วย backtick ตั้งแต่ 3 ตัวและไม่ใช่ตัวปิดตรงรูป ให้ `FENCE_SYNTAX` บรรทัดนั้น นอกนั้นเป็นข้อความ code ทั้งบรรทัด รวม heading, HTML, quote, เครื่องหมาย `~`, ช่องนำ 4 ช่องหรือมากกว่า และบรรทัดว่าง ห้าม TAB/marker ตามกฎด้านบน |
| 3 | บรรทัดว่าง | ใช้คั่น block และยอมรับหลายบรรทัดติดกัน ภายในส่วนเดียวกัน list marker `-` แบบเดียวกันที่มีแต่บรรทัดว่างคั่นเป็น list เดียวตาม CommonMark |
| 4 | ช่อง ASCII นำหน้า 1 ช่องขึ้นไป | ปฏิเสธทั้งหมด รวม ATX เยื้อง 1–3 ช่อง, list continuation, nested list, fence เยื้อง และ indented code ที่เยื้องอย่างน้อย 4 ช่อง ถ้าหลังตัดช่องและ prefix container พบ ATX แบบ CommonMark ให้ `HEADING_IN_CONTAINER` ก่อน `INDENTATION` |
| 5 | ATX | ต้องเป็น `#` 1–6 ตัว ตามด้วย space เดียวและชื่อไม่ว่าง อักขระแรกและท้ายชื่อห้ามเป็น space ชื่อใช้ตัวอักษร Unicode, เลข, ช่อง และเครื่องหมายอื่นได้ ยกเว้น `#`, backtick, backslash, `*`, `_`, `&`, `[`, `]`, `<`, `>` ห้าม closing hashes; รูป `#`, `##  Name`, `#Name` และ `####### Name` ให้ `HEADING_SYNTAX` เริ่มบรรทัดด้วย `#` แล้วต้องผ่านกฎนี้ ระดับและตำแหน่งใช้ตามชนิดส่วนข้างต้น |
| 6 | Fence opener | คอลัมน์ 0 ใช้ backtick 3 ตัวเปล่า หรือ 3 ตัวติดกับ info ที่ตรง `[A-Za-z][A-Za-z0-9_-]{0,31}` เช่น ` ```text ` ในตัวอย่างนี้ช่องรอบนอกใช้แสดงในเอกสารเท่านั้น ห้าม info ที่มีช่อง ห้าม backtick 4 ตัวขึ้นไป และห้ามบรรทัดที่ขึ้นต้นด้วย `~~~` นอก fence เมื่อถึงจบส่วนหรือ EOF โดยยังเปิดอยู่ให้ `FENCE_UNCLOSED` ที่บรรทัดเปิด |
| 7 | Thematic break / setext | ยอมรับเส้นคั่นรูป `* * *` ตรงตัวที่คอลัมน์ 0 เท่านั้น รูปอื่นที่เป็น marker เดียวกันใน `*`, `-`, `_` อย่างน้อย 3 ตัว คั่นด้วย space กี่ช่องก็ได้หรือไม่คั่น ให้ `THEMATIC_BREAK` ก่อนเช็ก list ยกเว้นบรรทัดที่ขึ้นต้นด้วย `-␠-` และมี `--` ติดกัน ให้ `LIST_SYNTAX` (ลำดับและค่าทุกแบบอยู่ใน R8.3) เส้นที่เหลือซึ่งมีแต่ `=` หรือแต่ `-` ต่อเนื่อง ตั้งแต่หนึ่งตัวขึ้นไป ให้ `SETEXT_OR_EMPTY_LIST` ยกเว้น `-` ตัวเดียวใช้ `LIST_SYNTAX` เสมอ ห้าม setext ทุกระดับ |
| 8 | Quote และ list | ห้ามบรรทัดนำ `>` และ quote ใน list ยอมรับเฉพาะ `-␠TEXT` ที่คอลัมน์ 0 โดย TEXT ไม่ว่างและไม่เริ่มด้วย space หรือ marker ของ block ตามแถว 4–9 (รวม marker เส้นคั่น, setext, quote, fence, ATX, `-`, `+`, `*`, ordered marker) `+` หรือ `*` เป็น marker เมื่อมี space ตามหรือจบบรรทัด Ordered marker คือ `[0-9]{1,9}[.)]` ตามด้วย space หรือจบบรรทัด บรรทัดขึ้นต้นด้วย marker รูปอื่นเหล่านี้ให้ `LIST_SYNTAX` ถ้าเป็น heading หลัง prefix ให้ `HEADING_IN_CONTAINER` ก่อน `LIST_SYNTAX` / `QUOTE` แต่หลังการแยกเส้นคั่นในแถว 7 |
| 9 | Paragraph และข้อความใน item | Paragraph คือบรรทัดคอลัมน์ 0 ที่ผ่านทุกกฎข้างต้นและกฎ inline ด้านล่าง บรรทัด paragraph ติดกันอยู่ block เดียว List แบบไม่ว่างเริ่มทันทีหลัง paragraph ได้เหมือน preface ของ Saturday แต่ paragraph ต่อจาก item ต้องมีอย่างน้อยหนึ่งบรรทัดว่าง มิฉะนั้นให้ `LIST_CONTINUATION` ที่บรรทัด paragraph (ห้าม lazy continuation) heading, fence และเส้นคั่นเป็น block ใหม่ได้ทันที |

ในแถว 8 ข้อห้าม marker หมายถึงตัวเปิด block ตามกฎนั้น เช่น `- **Strong**` เป็น item ที่ใช้ได้เพราะ `*` ไม่มี space หลัง marker ส่วน `- - texto`, `- > quote`, `- ---` และ item ที่เริ่มด้วย triple backtick ปฏิเสธด้วย `LIST_SYNTAX` ยกเว้นกรณี heading ที่มีรหัสเฉพาะ `HEADING_IN_CONTAINER` ตรวจรหัสนี้โดยตัดช่อง ASCII และลอก prefix `>` หรือ list marker ที่มีตัวคั่นข้างต้นไปซ้ำจนหมด แล้วตรวจ `^#{1,6}(?: |$)` รันเฉพาะบรรทัดที่ปฏิเสธเพราะ indentation/quote/container ห้ามนำผลการลอก prefix ไปสร้าง block หรือใช้กับ fence body

กฎ inline สำหรับ paragraph กับ TEXT ใน item

- อนุญาตข้อความธรรมดา เครื่องหมายวรรคตอน และ emphasis/strong แบบ inline ตาม CommonMark ตัวตรวจไม่ต้องสร้าง AST inline อนุญาต code span แบบ backtick เดี่ยวเปิด/ปิดในบรรทัดเดียว มีอักขระข้างในอย่างน้อยหนึ่งตัว นอก span ห้าม run backtick หลายตัวและbacktick เดี่ยวที่ตามหลัง backslash จำนวนคี่เป็นตัวอักษรธรรมดาและเปิด span ไม่ได้ (A01) ใน span backslash เป็นตัวอักษร เช่น backslash หน้าตัวปิดของตัวอย่าง path ปิด span ได้ตามปกติ ใช้ lexing จากซ้ายไปขวาและห้ามจับคู่ข้ามบรรทัด บรรทัด TEXT ที่เริ่มด้วย backtick เดี่ยวและปิดครบถือเป็น inline code ตามปกติ
- นอก span ห้าม ASCII `[` ทุกตำแหน่ง รวม link, image, reference definition แบบบรรทัดเดียวหรือหลายบรรทัด (ให้ `LINK_SYNTAX`) และห้าม ASCII `<` ทุกตำแหน่ง (ให้ `HTML_OR_ANGLE`) ยกเว้น `<ORCA_JOBS_DIR>`, `<ORCA_BACKUP_DIR>`, `<WORKSPACE_ROOT>` ตรงตัว เครื่องหมาย underscore ทำให้ทั้งสามไม่ใช่ชื่อ HTML tag และไม่มีรูปของ autolink ข้อยกเว้นรองรับ Group 8 ที่ล็อกไว้ ใช้ code span สำหรับ token และตัวอย่างอื่นทั้งหมด หรือใช้ `&lt;` / `&#91;` เมื่อต้องการตัวอักษรธรรมดา HTML ดิบ, comment, declaration, processing instruction และ autolink นอก span/fence ถูกปฏิเสธตามกฎนี้
- รักษา `OPEN_RULE`, token registry และ path binding เดิม ทั้ง input และผลประกอบ รวมการตรวจใน code ด้วย เก็บ allowlist ตัวอย่างตาม `src/oabc-rules-render.ts:48–84` คง scope เดิมของการแทน launcher และคงค่าของ Group 8 ตรง bytes ที่ตรวจ digest แล้ว `isOpenRuleLine` เป็นกฎตรวจข้อความ OPEN ไม่ใช่ตัวอ่าน block ไม่มี inline include/hook หรือ substitution ใหม่
- Pipe ไม่มีความหมายเชิง block ใน CommonMark พื้นฐาน ยอมรับเป็นข้อความตามกฎ paragraph ตาราง Paths ที่แอปสร้างยังใช้รูปเดิมและมองเป็น paragraph เดียวสำหรับการตรวจนี้

รูปอื่นที่พยายามเปิด block หรือใช้ markup ที่ระบุว่าห้ามให้ปฏิเสธตามตาราง ตัวอักษรที่ไม่เข้า marker ใดและผ่านกฎ inline เป็นข้อความธรรมดา ไม่มีการเปิดใช้ Markdown extension ในตัวตรวจ

### ผลและรหัสคงที่

เพิ่ม `scanRulesMarkdown(input, kind)` เป็น pure export ของ `src/oabc-rules-store.ts` ซึ่ง renderer import อยู่แล้ว `kind` คือ `private`, `template`, `group` หรือ `soul` สำหรับ `template`/`group` ให้ wrapper ตรวจ heading ต้นไฟล์ด้วย metadata ของ store คืน `{ canonical, headings, firstBlock, lastBlock }` และคืน `sections` พร้อมตำแหน่งต้นฉบับเมื่อ kind เป็น private โดย `headings` เป็น record ตามลำดับ `{ level, text, line }` ซึ่ง `text` คือชื่อหลัง space ที่แยก marker ค่า `firstBlock`/`lastBlock` ใช้ชนิด `heading`, `paragraph`, `list`, `fence`, `break` หรือ `null` เก็บของแต่ละส่วน private ด้วยเมื่อแยกส่วน ตัวตรวจโยน error กลางที่มี `{ reason, line }` เพื่อให้ store และ render map เป็นชนิด error ของตน

คง `parsePrivateRuleSections`, `renderRulesSoul`, `renderRulesMarkdown`, `renderRulesSoulSafe` และ types ผลสำเร็จที่มีอยู่ ที่ render ใช้ `RulesRenderError.code = RULE_SCHEMA_INVALID` สำหรับ transport และ grammar เพิ่ม `diagnostic?: { reason, line, source }` ให้ error และผล `ok:false` ของ safe wrapper ใช้ source เป็น `private`, `template`, `group:<id>` หรือ `soul` ใช้ตัวเลข line จริง ไม่ใส่เนื้อหาบรรทัดหรือค่า binding ใน message ที่ store คง `RulesStoreError` และ top-level codes เดิม รวม `RULES_LIMIT_EXCEEDED` สำหรับเพดาน และเพิ่ม diagnostic รูปเดียวกันสำหรับ Markdown error

| reason | ตำแหน่ง |
|---|---|
| `INPUT_TYPE`, `BYTE_LIMIT` | 1 |
| `ENCODING`, `BOM`, `CONTROL`, `TAB` | บรรทัดต้นฉบับที่ผิด ให้ TAB ใช้รหัสของตัวเอง ส่วน U+2028/U+2029 ใช้ `CONTROL` |
| `DELIMITER` | marker ผิดรูป/ซ้ำ/ผิดลำดับ/ใช้ในแหล่งอื่น หรือบรรทัดแรกก่อน title ที่ไม่ว่าง ถ้าขาดให้ชี้ EOF ซึ่งคือบรรทัดถัดจากบรรทัดสุดท้ายจริง ข้อความว่างหลังตัวจบบรรทัดสุดท้ายไม่นับเป็นบรรทัด (input ว่างใช้ 1 ดู R8.1) |
| `HEADING_SYNTAX`, `HEADING_POSITION`, `HEADING_IN_CONTAINER` | บรรทัดหัวข้อแรกที่ผิด ถ้าขาดหัวข้อส่วน private ให้ชี้ marker ของส่วนนั้น ถ้าขาดหัวข้อบังคับใน template/group ให้ใช้ 1 |
| `INDENTATION`, `QUOTE`, `LIST_SYNTAX`, `LIST_CONTINUATION`, `THEMATIC_BREAK`, `SETEXT_OR_EMPTY_LIST` | บรรทัดที่พบ |
| `INLINE_CODE`, `LINK_SYNTAX`, `HTML_OR_ANGLE` | บรรทัดที่พบ ใช้เหตุแรกจากซ้ายไปขวา |
| `FENCE_SYNTAX`, `FENCE_UNCLOSED` | บรรทัดที่ผิดรูป หรือบรรทัดเปิดที่ไม่ได้ปิด ตามลำดับ |
| `FINAL_HEADINGS`, `FINAL_GROUP8` | บรรทัดของหัวข้อที่ไม่ตรงตำแหน่งแรก หรือ EOF เมื่อขาดหัวข้อท้าย `FINAL_GROUP8` สำหรับ suffix ผิดให้ชี้บรรทัดแรกในช่วงท้ายที่ bytes ต่าง (หรือ EOF ถ้าขาด) |

ตรวจ grammar ตามลำดับไฟล์และลำดับแถวในตาราง ใช้ `HEADING_POSITION` สำหรับ heading ที่รูปถูกแต่ระดับ/ตำแหน่งผิด หรือชื่อ role ตรงหัวข้อสงวน ตรวจตำแหน่ง heading ทันทีที่รู้ว่าผิด ตรวจหัวข้อที่ขาดเมื่อจบส่วน กรณี EOF ที่ยังเปิด fence ใช้ `FENCE_UNCLOSED` ก่อน marker หรือ heading ที่ขาด ถ้า delimiter ตรงตัวปรากฏก่อนปิด fence ใช้ `FENCE_UNCLOSED` ที่ opener แม้ delimiter จะผิดลำดับ รูป `<!-- oabc:` ที่ไม่ตรง marker ให้ `DELIMITER` ส่วน code ของ gate/digest/token/path เดิมใช้ต่อ โดย `OPEN_RULE` และ token ที่มาจากบรรทัดข้อความให้แนบ line แรกที่พบจากแหล่งนั้น release gate หรือ binding ที่ไม่มีบรรทัดคงรายละเอียดเดิม

## การประกอบและรายการหัวข้อที่ต้องได้

ใช้ลำดับเดิมของ §12.2 ลบ delimiter และ H1 ของ role template ตัดบรรทัดว่างหัวท้ายของแต่ละชิ้น ข้ามชิ้นว่าง แล้วต่อด้วย `\n\n` ยกเว้นรอยต่อที่ชิ้นซ้ายจบด้วย list และชิ้นขวาเริ่มด้วย list ให้ต่อด้วย `\n\n* * *\n\n` เพื่อแยกเป็นคนละ list จริงและรักษาความ tight/loose ของทั้งคู่ นำ first/last block จาก grammar เดียวกันมาใช้ เมื่อ substitution เปลี่ยนข้อความให้ตรวจชิ้นนั้นซ้ำด้วย `scanRulesMarkdown(part, 'soul')` เพื่อใช้กฎบรรทัดกลางก่อนนำ metadata มาใช้ และเปรียบเทียบหัวข้อกับชิ้นก่อนแทนค่า Group 8 ไม่ทำ substitution ตัวอย่าง Saturday จะได้เส้นคั่นระหว่าง Group 10 กับ work ตามกฎนี้

บรรทัดว่างทำให้ paragraph ไม่ข้ามรอยต่อ ส่วน list ที่ติด list ถูกคั่นด้วย thematic break ที่ไม่มีทางเป็น setext ได้ Fence ต้องปิดอยู่ภายในชิ้นเสมอ ช่องนำที่เลื่อน block เข้า list, quote, lazy continuation, setext, link reference และ HTML block ถูกปฏิเสธที่ต้นทาง การแทน path ไม่มีอักขระที่สร้างบรรทัดใหม่หรือ code delimiter และตัวตรวจจะปฏิเสธผลที่ออกนอก grammar ตรวจใน canonical bytes อีกครั้งเพื่อครอบข้อผิดพลาดที่ขั้นประกอบ

สร้าง expected sequence จากส่วนที่ตรวจแล้วก่อนประกอบ ตามลำดับด้านล่าง เปรียบเทียบ `(level, text)` แบบตรงตัวทุกสมาชิกและความยาว รวมทั้งตำแหน่งบรรทัดที่คำนวณจากชิ้นต้นทาง บรรทัดว่าง และเส้นคั่นที่ใส่จริง ไม่ใช้ผล scan SOUL สร้าง expected ใน SOUL ทั้งไฟล์ คู่ `(level, text)` ต่อไปนี้ต้องมีอย่างละหนึ่งตัวพอดี นับจากทุก source ได้แก่ `(2, Paths (b))`, `(2, ข้อความ role)`, `(2, How I work)`, `(2, Never (a/b))` และ `(2, หัวแรกของ Group 8)` หัวข้อระดับอื่นไม่เข้าการนับนี้ H1 ของ private title จึงมีข้อความเท่ากับ role ได้ นอกจากนี้หัวข้อจาก template/group ห้ามมีข้อความตรงหัวข้อสงวนหรือ role ไม่ว่าระดับใด (ด่านและค่าที่ต้องได้อยู่ใน R8.2) ส่วนหัวข้อย่อยอื่นที่ grammar ของ template/group ยอมรับให้นับตามลำดับที่พบในชิ้นของตัวเอง

1. H1 ของ private title
2. ทุกหัวข้อของ template body ตามลำดับ (defaults ไม่มี)
3. `## Paths (b)`
4. H2 ของ private role
5. `## How I work`
6. สำหรับ group ที่เลือก เรียง 1–7, 9, 10 ตาม catalog ข้าม ID ที่ไม่เลือก เริ่มด้วยหัวข้อแรกด้านล่าง ตามด้วยทุกหัวข้อย่อยของ group นั้นตามลำดับ (defaults ไม่มีหัวข้อย่อยในกลุ่มเหล่านี้)

   ```text
   ### Quota checks
   ### Launcher
   ### Swarm
   ### Inter-bot messages
   ### Model choice in reports
   ### Reports where asked
   ### Rule changes
   ### Worktree location
   ### Quota gates
   ```

7. `## Never (a/b)`
8. `## Cleanup after every job` แล้วตามด้วยหัวข้อย่อยจาก Group 8 ซึ่งที่ฐานนี้มีหนึ่งบรรทัดคือ `### Safe deletion` Group 8 ถูกเติมเสมอและทั้งชิ้นต้องเป็น suffix ตรง bytes ที่ pin ไว้ รวม LF ท้ายไฟล์และตรวจว่าหัวข้อแรกของ suffix เริ่มตรงบรรทัดที่คำนวณไว้

หลัง canonicalize SOUL, encode UTF-8 และตรวจขนาด ให้เรียก `scanRulesMarkdown(bytes, 'soul')` หนึ่งครั้งบน **bytes ทั้งไฟล์** ที่จะคืนให้ผู้เรียก ยืนยัน canonical จากตัวตรวจเท่ากับ bytes เดิมและตรวจ heading ทั้งหมดจาก pass เดียวนี้ นับเฉพาะ ATX ที่ grammar ระบุว่าเป็น heading ไม่นับรูปคล้ายหัวข้อใน paragraph, inline code หรือ code fence ตรวจ `OPEN_RULE` และ token บน SOUL เดิมก่อนคืนผล หาก scan, canonical invariant, ลำดับ, ระดับ, ตำแหน่ง, จำนวน หรือ protected uniqueness ผิด ให้ `RULE_SCHEMA_INVALID` กับ diagnostic ของ grammar หรือ `FINAL_HEADINGS` ถ้าหัวข้อแรกของ Group 8 หาย/ซ้ำหรือ suffix ผิดให้ `RULE_LOCKED_GROUP` + `FINAL_GROUP8` หากเกิด grammar error ให้รายงาน grammar ก่อนตรวจ heading invariant ไม่มีผลสำเร็จ, bytes ให้ preview, digest ให้ plan หรือข้อมูลให้ publish เมื่อมีข้อผิดพลาด

2A ปิดการตรวจทั้งหมดใน renderer ก่อนคืน candidate ให้ preview/hash/plan ผู้เรียกในเฟสถัดไปต้องสร้าง plan จากผลสำเร็จเท่านั้น และ publish เฉพาะ bytes ที่ plan อนุมัติและตรวจ digest ตรงตามกลไกของ §12.3/12.6 ถ้าต้อง render ซ้ำให้เข้าทางเดิมและตรวจทุกครั้ง ไม่มีทางเลือกให้ใช้ผลจากการ scan รายชิ้นแทน final pass และไม่เพิ่ม parser ที่ publish เปลี่ยน `RULES_RENDERER_SCHEMA_VERSION` จาก 1 เป็น 2 ใน source revision เพื่อให้ revision สำหรับ renderer เดิมใช้ยืนยัน candidate ใหม่ไม่ได้ แม้ input bytes เดิม

## ผลของสามกรณีที่พบ

1. Work ที่มี `    ## How I work` หลัง Group 10 ปฏิเสธตอนรับ private ด้วย `HEADING_IN_CONTAINER` ที่บรรทัดนั้น ทั้งที่บรรทัดดังกล่าวดูเป็น code เมื่อแยกส่วน จึงไม่เกิด H2 ซ้ำใน list ของ Group 10
2. Never เปิด fence ค้าง ปฏิเสธด้วย `FENCE_UNCLOSED` ที่บรรทัดเปิดก่อนจะต่อ Group 8 ถ้าข้อผิดพลาดหลุดจากขั้นเตรียมชิ้น ตัวตรวจ SOUL ทั้งไฟล์ก็ต้องปฏิเสธ grammar หรือรายการ heading ที่หายก่อนให้ preview
3. `- - -` แล้วตามด้วย indented code ปฏิเสธด้วย `THEMATIC_BREAK` ที่เส้นคั่น เพราะอนุญาตเส้นคั่นรูป `* * *` เท่านั้น ถ้าแก้เฉพาะเส้นคั่นจะได้ `INDENTATION` ที่โค้ด ให้ย้ายโค้ดเป็น fence คอลัมน์ 0 ที่ปิดครบ CommonMark รับรูปเดิมได้ สัญญาของ 2A ตั้งใจจำกัดรูปเพื่อไม่ต้องคาดเดาว่าเป็น list หรือ code

## ความเข้ากันได้และวิธีแก้เอกสารเดิม

- ตรวจ Markdown ทั้ง 17 ไฟล์ที่ commit ไว้ใน `bot-system/templates/rules/{groups,templates}/` (กลุ่ม 1–10 และเทมเพลตเจ็ดแผนก) พบ H1 template ที่ renderer ตัดออก, H3 ของกลุ่ม 1–7/9/10, H2 และ H3 ของ Group 8, ย่อหน้า/รายการ `-` หนึ่งบรรทัด, inline code และบรรทัดว่าง ทั้งหมดอยู่ใน grammar จุดพิเศษคือ `groups/8.md:4, 5, 8` ใช้ `<ORCA_BACKUP_DIR>` นอก backtick จึงรองรับด้วยข้อยกเว้น symbolic token โดยไม่เปลี่ยน locked bytes ที่ `groups/8.md:11` path ใน inline code ลงท้ายด้วย backslash ก่อน backtick ปิด ซึ่งกฎ code span รองรับ ไม่มี construct ที่ต้องแก้ใน 17 ไฟล์
- ตรวจ `SATURDAY-RULE-SECTION.md:56–92` เฉพาะ payload ใน §B ตัว fence `markdown` ที่บรรทัด 55 และตัวปิดที่ 93 เป็นกรอบเอกสาร ให้ copy เฉพาะ payload ห้าส่วน ตรง H1/H2 ทั้งสาม ย่อหน้าภาษาไทย/อังกฤษ `-` ชั้นเดียว (รวม index ที่เริ่มต่อจาก bold paragraph ทันที) และตัวอย่าง token ใน code span ผ่านตามกฎ grammar ไม่มี construct ที่ต้องแก้ ใช้ fixture ที่แทนค่าระบุตัวตนด้วยค่าทดสอบ ห้ามยกค่าจริงเข้า repo ข้อความ §A คือคำสั่งแก้ group ให้ดู rendered group ใน defaults เป็นหลัก ส่วนตาราง traceability และ checklist ใน §C–E เป็นเอกสารกำกับ ไม่ได้ส่งเข้า private parser
- สำหรับ custom/ร่างเก่าที่ยังไม่ได้ตรวจ ให้ปฏิเสธด้วยเลขบรรทัดและให้เจ้าของร่างแก้ตามชนิด ไม่แปลงอัตโนมัติ ย้าย heading ที่ถูกเยื้อง/ซ้อนไปเป็นข้อความ inline code หรือใช้ heading เฉพาะตำแหน่งที่อนุญาต ทำ list ให้แบนและแยกย่อหน้าด้วยบรรทัดว่าง เขียน quote เป็นย่อหน้าหรือ code ใช้ fence ตรงรูปและปิดให้ครบ ใช้ `* * *` สำหรับเส้นคั่น และใช้ code span/ข้อความ escape สำหรับตัวอย่าง HTML/link ถ้า config เปลี่ยน bytes ต้องผ่านขั้น digest และ signoff เดิม ไม่มีคำสั่ง rewrite live bot

## ลำดับการ build

1. เพิ่มตัวตรวจร่วมและ error contract ข้างต้นใน `src/oabc-rules-store.ts` ใช้ loop ทีละบรรทัดกับสถานะ opening fence, ส่วน private ปัจจุบัน และชนิด block ก่อนหน้าเท่านั้น ตั้งเพดานก่อน decode และใช้ buffer/array ของบรรทัดกับ heading records ไม่ค้นหาข้ามบรรทัดเพื่อจับคู่ backtick
2. ให้ store และ renderer ใช้ตัวตรวจร่วมทุกทางเข้า เก็บ `canonicalizeMarkdown` สำหรับผู้เรียกเดิมที่ต้องการ canonical bytes อย่างเดียว แยก transport ที่คืน canonical bytes ออกจากการตรวจบรรทัดเพื่อให้ตรวจ digest ของ Group 8 ได้ก่อน grammar ตามลำดับต่อไปนี้ หยุดที่ข้อแรกที่ผิดและไม่ดำเนินขั้นถัดไป

   - **Load/read (runtime และ packaged)** ตรวจ directory, catalog/manifest และ conflicts ตามลำดับเดิมก่อนเปิด Markdown ตรวจ group ตาม catalog แล้ว template ตาม catalog สำหรับ Group 8 ตรวจ catalog digest เทียบ `LOCKED_GROUP_CANONICAL_SHA256` ก่อนอ่านไฟล์ ผิดให้ `RULE_DIGEST_MISMATCH` สำหรับทุกไฟล์ตรวจ missing/link/ชนิดไฟล์ → ขนาดดิบจาก stat → อ่าน bytes และตรวจขนาดดิบอีกครั้ง → transport (UTF-8, BOM, control, TAB แล้ว canonicalize) → ขนาด canonical สำหรับ Group 8 ตรวจ canonical digest เทียบ pin ตรงนี้ ผิดให้ `RULE_DIGEST_MISMATCH` จากนั้นตรวจ grammar และหัวข้อต้นไฟล์ แล้วตรวจ digest เทียบ catalog สำหรับไฟล์อื่น และอัปเดต/ตรวจเพดานรวมหลังผ่านแต่ละไฟล์ ใช้ `RULES_LIMIT_EXCEEDED` สำหรับเพดานทุกจุด ถ้าไฟล์ทั่วไปผิดทั้ง grammar และ digest ให้ grammar ชนะ
   - **Save** ตรวจ runtime root แล้วยึด `rules-store` process lock ก่อนอ่าน existing store ด้วยลำดับ load เดิม หากเปิดไม่ได้หรือยึด lock ไม่ได้ให้คืน error เดิมก่อนประเมินข้อมูลขอ save เมื่ออยู่ใต้ lock ตรวจการถอด Group 8 จาก raw template references (`RULE_LOCKED_GROUP`) → sanitize catalog → ตรวจ conflicts schema/version/digest → ตรวจชนิด map และ ID ที่รู้จัก → ตรวจ proposed catalog digest ของ Group 8 เทียบ pin (`RULE_LOCKED_GROUP` เมื่อผิด) จากนั้นวน groups แล้ว templates ตาม catalog เลือกข้อมูลส่งมาหรือ fallback ที่ตรวจแล้ว ตรวจชนิด/ขนาดดิบ → transport → ขนาด canonical สำหรับ Group 8 ตรวจ canonical digest เทียบ pin ก่อน grammar (`RULE_LOCKED_GROUP` เมื่อผิด) แล้วตรวจ grammar และหัวข้อต้นไฟล์ → digest ของไฟล์เทียบ catalog → เพดานรวมของรายการ outgoing → stage/write ด้วย transaction เดิม กรณีไฟล์ทั่วไปผิดทั้ง grammar และ digest ให้ grammar ชนะ ตรวจครบทุกไฟล์ก่อน stage/write
   - **Render** ตรวจชนิด request/store/template ID → release gate (`OPEN_RULE`) → รูป store digests และหา template → เลือก group ตาม catalog และเติม 8 → ตรวจ heading ของ Group 8 ใน catalog และการมี Group 8 (`RULE_LOCKED_GROUP` ถ้าขาดหรือหัวผิด) → ตรวจ catalog digest ของ Group 8 เทียบ pin (`RULE_DIGEST_MISMATCH` ถ้าผิด) ตรวจ Markdown ตามลำดับ template ที่เลือก → selected groups ตาม catalog → private ภายในแต่ละชิ้นตรวจชนิด/ขนาดดิบ → transport → ขนาด canonical → canonical digest เทียบ pin สำหรับ Group 8 (`RULE_DIGEST_MISMATCH` เมื่อผิด) → grammar/ตำแหน่ง heading → digest ตาม catalog สำหรับ template/group อื่น Private ไม่มี expected digest ในขั้นนี้ หลังผ่านทุกชิ้นจึงตรวจ OPEN แล้ว token registry และ path bindings จากนั้นประกอบและตรวจ SOUL ตามลำดับ final pass ที่กำหนดไว้ กรณีไฟล์ทั่วไปผิดทั้ง grammar และ digest ให้ grammar ชนะ เพดานใน render ใช้ `RULE_SCHEMA_INVALID` กับ `BYTE_LIMIT`
   - **เมื่อเปลี่ยน Group 8** การเปลี่ยน declared digest ถูกปฏิเสธก่อนเปิด/ตรวจ Markdown ตามทางเข้าข้างต้น หาก declared digest ยังตรง pin แต่ไฟล์มี UTF-8 เสีย, TAB หรือเกินเพดาน ให้ transport/size error ชนะ เพราะยังไม่มี canonical bytes ที่ถูกต้องสำหรับเทียบ เมื่อ transport และขนาดผ่านแต่ canonical bytes ต่างจาก pin ให้ digest/lock error ที่กำหนดไว้ชนะ grammar แม้ payload จะผิด grammar ด้วย การเปลี่ยนเพียง BOM/EOL ที่ transport รับและได้ canonical bytes เดิมยังผ่าน pin กลุ่ม 8 ที่หลุดหรือซ้ำในผลประกอบยังใช้ `RULE_LOCKED_GROUP` + `FINAL_GROUP8`
3. แทน `stripFencedLines`, `headingsOutsideFences`, `normalizeHeadingLine`, `stripInlineCodeSpansByBlock` และชุด cursor/container/HTML ใน render ด้วย metadata จากตัวตรวจเดียว ลบชุดเทียบเท่าใน store ใช้ wrapper store ตรวจรูป heading ชั้นแรก/ระดับจาก records และตรวจ defaults/digest ต่อ เก็บ `isOpenRuleLine` และ placeholder rules แยกในฐานะ content policy เท่านั้น ไม่มี code path ที่ยอมรับ grammar จาก scanner เก่า
4. ประกอบชิ้นด้วยกฎรอยต่อ สร้าง expected จาก records ที่ตรวจแล้ว ทำ final pass จาก bytes ทั้งไฟล์และยืนยัน suffix ก่อน hash/return ปรับ renderer schema เป็น 2 และทดสอบว่า hash ของ pinned Group 8 เดิมตรง
5. ปรับเฉพาะ test ที่ตั้งอยู่บนรูปแบบเก่าที่เลือกปฏิเสธ รวมกรณี quoted/list fences และ indented code ที่เคยผ่าน เก็บกรณี top-level fence ที่ถูกต้องและ assertion ป้องกัน HTML/gate/token/locked bytes เพิ่ม test matrix และอัปเดตเอกสารตามขอบเขต

## ตารางทดสอบของรอบ build

`R` คือ `src/oabc-rules-render.test.ts` และ `S` คือ `src/oabc-rules-store.test.ts` ในตัวอย่างให้นับ line จากเอกสารเต็ม ตรวจเลขบรรทัดด้วยค่า index ของ fixture บวก 1 ทุกแถวปฏิเสธต้องยืนยันว่า safe wrapper คืน `ok:false` โดยไม่มี bytes หรือ preview plan

| # | Input | ผลที่ต้องได้ | ไฟล์ |
|---|---|---|---|
| 1 | defaults และ work เริ่ม `    ## How I work` หลัง Group 10 | `HEADING_IN_CONTAINER` ที่บรรทัด private ดังกล่าว | R |
| 2 | Never เปิด fence แล้วจบไฟล์; คู่อีกกรณีเปิดก่อน delimiter ถัดไป | `FENCE_UNCLOSED` ที่ opener ทั้งคู่ | R |
| 3 | `- - -` แล้วบรรทัดว่างและ code เยื้อง 4 ช่อง เทียบกับ `* * *` แล้ว code เยื้อง และแบบแก้เป็น fence คอลัมน์ 0 | `THEMATIC_BREAK`, `INDENTATION`, ผ่าน ตามลำดับ | R |
| 4 | BOM แรกหนึ่งตัว, LF/CRLF/CR ผสม, NFC/NFD, ASCII spaces ท้าย; เทียบ string กับ bytes และ base canonical | ผ่านและ canonical/digest เท่ากัน ท้าย LF เดียว | R, S |
| 5 | bad UTF-8 บรรทัด 2, surrogate เดี่ยว, BOM ซ้ำ, NUL, TAB นำ/กลาง/ท้ายและใน code, เกินเพดาน, ใช้ BOM/CRLF นับบรรทัด | รหัส transport ตรงตาราง และบรรทัดต้นฉบับถูกต้อง | R, S |
| 6 | delimiter ผิดรูป/ซ้ำ/สลับ/ขาด, ข้อความก่อน title; H1/H2 หาย, reserve role, H3 private และ ATX ผิดรูปทุกแบบ | `DELIMITER`, `HEADING_POSITION` หรือ `HEADING_SYNTAX` ตรงจุดที่ผิด | R |
| 7 | ATX เยื้อง 1–4 ช่อง; `> ##`, `- ##`, `- > ##`; top-level `>`; `+ item`, ordered item, item ว่าง, nested list, lazy continuation; `- **strong**` | `HEADING_IN_CONTAINER`, `QUOTE`, `LIST_SYNTAX`, `LIST_CONTINUATION` ตามชนิด และ strong item ผ่าน | R, S |
| 8 | opener เปล่า/มี info; code มี `##`, HTML, quote, indent และช่องว่าง; closer ยาว 4, เยื้อง 1–3, มี info, opener `~~~`, info เกิน 32/ผิด charset; บรรทัด backtick เยื้อง 4 ภายใน fence | ผ่านเฉพาะรูปตามกฎ ตัวผิดรูปได้ `FENCE_SYNTAX` หรือ `INDENTATION` ตามตำแหน่ง heading ใน code ไม่นับ | R, S |
| 9 | setext `Title` ตามด้วย `===`/`--`, เส้นคั่น `---`/`___`, inline HTML, link reference คร่อมบรรทัด, code span ข้ามบรรทัดหรือขนาด marker ต่าง, escaped opener, token ใน span และ bare symbolic token | รหัสตามตาราง, ตัวอย่าง token ที่อนุมัติผ่าน คง `OPEN_RULE` / `PLACEHOLDER_UNRESOLVED` สำหรับรูปที่ grammar รับแต่ผิด content policy | R, S |
| 10 | คู่ขอบเขตตามผลคูณ `{paragraph, list, heading, closed fence, break, empty}` ทั้งซ้ายและขวา สลับหนึ่ง/หลายบรรทัดว่าง และลอง work ไม่ว่างหลัง Group 10, หลัง shared group อื่น, หรือไม่มี shared group นอกจาก 8 | paragraph คงคนละ block; list/list ได้ break เดียวแม้ข้ามชิ้นว่าง; ทุกคู่รักษาหัวข้อและ block order (ใช้ source ชนิดที่อนุญาต heading ให้ทดสอบคู่นั้น) | R |
| 11 | defaults ทั้งสอง role และ Saturday synthetic, custom template มี H2/H3, group มี subordinate ที่ถูกต้อง, template เลือกบาง group และไม่ขอ 8 | defaults ได้หัวข้อ 16 ตัวตรงลำดับและ bytes Group 8 ตรง; custom เพิ่มหัวข้อเฉพาะรายการที่คาด และเติม 8 ท้ายเสมอ | R, S |
| 12 | เรียกตัวตรวจผลประกอบโดยตรงด้วย fixture ที่หัวข้อหาย/เกิน/สลับ/ระดับผิด/offset ผิด, role ซ้ำใน template, Group 8 หาย/ซ้ำ/ท้ายผิด และ fence ที่กลืน heading | ล้มเหลวแบบปิดตามรหัส `FINAL_HEADINGS`, `FINAL_GROUP8` หรือ grammar ใช้ routine เดียวกับ normal entry point และตรวจจาก bytes ทั้งไฟล์ | R |
| 13 | property-style corpus ตามขั้นด้านล่าง | ลำดับและตำแหน่ง heading ของทุกกรณีที่รับตรง reference และ match ผล block ที่รอยต่อ | R |

### Corpus อ้างอิงโดยไม่เพิ่ม dependency ใน repo

กำหนด corpus แบบ deterministic จากผลคูณ 36 คู่ในแถว 10 × newline LF/CRLF/CR × fence info เปล่า/`text` เท่ากับ 216 กรณี ใช้ template body เป็นชิ้นซ้ายและ work เป็นชิ้นขวาสำหรับทดสอบตัวประกอบสองชิ้นโดยตรง (เลือก heading H3 สำหรับชิ้นทดสอบชนิด heading ในระดับ grammar กลาง) ทดสอบ end-to-end เพิ่มด้วย defaults และทุกชุดย่อยของกลุ่ม 1–7, 9, 10 (512 ชุด) โดยสลับ work ตาม modulo ของ index ในลำดับ `paragraph`, `list`, `closed fence`, `break`, `empty`; สร้าง synthetic input ตามกฎจริง ใช้บรรทัด code body ที่มี `## How I work` และ `> quote` ทดสอบการไม่นับ heading ใน fence

เก็บหลักฐานที่ `$refRoot/evidence/` นอก repo ให้ผู้ตรวจใช้ path จากรายงานงาน build สร้าง `input/` และ `xml/` ใต้ evidence แล้วเขียน canonical Markdown แบบ UTF-8 ไม่มี BOM หนึ่งไฟล์ต่อกรณี ตั้งชื่อ `0001.md` ถึง `0728.md` ตามลำดับ corpus ข้างต้น (คู่ซ้ายก่อนคู่ขวา ตามลำดับชนิดในแถว 10 จากนั้น newline LF/CRLF/CR และ info เปล่าก่อน `text` ส่วนชุดย่อยใช้ bitmask ต่ำไปสูงโดยบิตต่ำสุดคือ Group 1 และข้าม Group 8) ห้ามใช้ข้อมูล live

บน Windows ใช้ PowerShell ใน Developer PowerShell for VS 2022 ที่มี Desktop development with C++ และ CMake ดาวน์โหลด source จาก tag ทางการแล้ว build binary นอก repo เพราะ release นี้ไม่มี Windows binary แนบไว้ ให้หยุดเมื่อ download/build/install ล้มเหลวและใช้ fallback ด้านล่าง

```powershell
$ErrorActionPreference = 'Stop'
$refRoot = Join-Path ([IO.Path]::GetTempPath()) ('oabc-2a-ref-' + [guid]::NewGuid())
$evidence = Join-Path $refRoot 'evidence'
New-Item -ItemType Directory -Path (Join-Path $evidence 'input'), (Join-Path $evidence 'xml') | Out-Null
$zip = Join-Path $refRoot 'cmark-0.31.1.zip'
Invoke-WebRequest -UseBasicParsing 'https://github.com/commonmark/cmark/archive/refs/tags/0.31.1.zip' -OutFile $zip
Expand-Archive -LiteralPath $zip -DestinationPath $refRoot
$build = Join-Path $refRoot 'cmark-build'
$install = Join-Path $refRoot 'cmark-install'
cmake -S (Join-Path $refRoot 'cmark-0.31.1') -B $build -G 'Visual Studio 17 2022' -A x64 -DBUILD_SHARED_LIBS=OFF
if ($LASTEXITCODE) { throw 'cmark configure failed' }
cmake --build $build --config Release
if ($LASTEXITCODE) { throw 'cmark build failed' }
cmake --install $build --config Release --prefix $install
if ($LASTEXITCODE) { throw 'cmark install failed' }
$referenceExe = Join-Path $install 'bin/cmark.exe'
$referenceArgs = @()
$version = (& $referenceExe --version | Select-Object -First 1)
if ($LASTEXITCODE -or $version -notmatch '^cmark 0\.31\.1(?: |$)') { throw 'Wrong cmark version' }
Set-Content -LiteralPath (Join-Path $evidence 'version.txt') -Value $version -Encoding utf8
```

ถ้า build binary ไม่ได้ ให้ใช้ `commonmark.js` เวอร์ชัน 0.31.2 จาก npm registry ใน scratch เดิมหรือสร้าง `$refRoot` และ evidence ด้วยสามคำสั่งแรกที่ใช้สร้างสองตัวแปรและ directory ด้านบน ใช้ชุดนี้แทน download/build และตรวจ version จาก CLI

```powershell
$npmRef = Join-Path $refRoot 'npm-reference'
New-Item -ItemType Directory -Path $npmRef | Out-Null
npm install --prefix $npmRef --no-save --ignore-scripts --no-audit --no-fund --registry https://registry.npmjs.org commonmark@0.31.2
if ($LASTEXITCODE) { throw 'commonmark.js install failed' }
$referenceExe = (Get-Command node -CommandType Application).Source
$referenceArgs = @((Join-Path $npmRef 'node_modules/commonmark/bin/commonmark'))
$version = (& $referenceExe @referenceArgs --version | Select-Object -First 1)
if ($LASTEXITCODE -or $version -ne 'commonmark.js 0.31.2') { throw 'Wrong commonmark.js version' }
Set-Content -LiteralPath (Join-Path $evidence 'version.txt') -Value $version -Encoding utf8
```

หลังสร้าง input ทั้ง 728 ไฟล์แล้ว ให้รันคำสั่งเดียวกันได้ทั้งสองทาง Node ส่งต่อ arguments และเขียน stdout bytes ตรงลง XML เพื่อรักษา UTF-8 บน Windows PowerShell

```powershell
$fixtures = @(Get-ChildItem -LiteralPath (Join-Path $evidence 'input') -Filter '*.md' -File | Sort-Object Name)
if ($fixtures.Count -ne 728) { throw 'Wrong reference corpus size' }
foreach ($fixture in $fixtures) {
  $xml = Join-Path (Join-Path $evidence 'xml') ($fixture.BaseName + '.xml')
  node -e 'const [exe, output, ...args] = process.argv.slice(1); const run = require("node:child_process").spawnSync(exe, args); if (run.error || run.status !== 0) throw new Error(String(run.error || run.stderr)); require("node:fs").writeFileSync(output, run.stdout);' $referenceExe $xml @referenceArgs --to xml --sourcepos $fixture.FullName
  if ($LASTEXITCODE) { throw ('Reference failed for ' + $fixture.Name) }
}
```

ใช้ XML heading node กับ sourcepos/level รวม node ประเภท `paragraph`, `list`, `code_block`, `thematic_break` เพื่อเทียบลำดับและ list tightness ที่รอยต่อ เปรียบเทียบ heading record `{line,level,text}` และบันทึกผลที่ `$evidence/comparison.json` เป็นหนึ่ง record ต่อ fixture ที่มี `id`, `expected`, `actual`, `pass` โดย expected คือผลอ้างอิงจาก XML และ actual คือผลจากตัวตรวจ/การประกอบของ 2A ทั้งสองฝั่งบันทึกหัวข้อและโครงสร้าง ณ รอยต่อที่ทดสอบ Reference ต้องอ่าน fixture อิสระจากตัวคำนวณ expected ของ production test ห้ามสร้าง expected จาก scanner ที่ทดสอบ ดู [cmark 0.31.1](https://github.com/commonmark/cmark/releases/tag/0.31.1) และ [commonmark.js 0.31.2](https://github.com/commonmark/commonmark.js/tree/0.31.2)

สำหรับ `npm test` แบบ offline ให้เก็บ oracle แบบค่าคงที่ใน `R` เป็นตารางผล 36 คู่ (LF/CRLF/CR และ info ทั้งสองแบบได้โครงสร้างเดียวกันหลัง normalize) กับหัวข้ออ้างอิงตาม ID ของ template/group และ expected source positions ที่คำนวณจาก line counts ของ fixture ใช้ผลอ้างอิงที่สร้างครั้งเดียวและ review ได้ครบ แล้วประกอบ expected ของ 512 ชุดจากตารางนั้น การเทสต์ปกติไม่เรียก `cmark`, ไม่ใช้เครือข่ายและไม่ประกาศ package ใหม่ ให้ reviewer สุ่มเทียบ XML ที่ได้จาก reference ซ้ำ และยืนยันครบทั้งสามพฤติกรรมจากผลที่คาดใน corpus ปฏิเสธ ดูกฎ [CommonMark 0.31.2 §§4–5](https://spec.commonmark.org/0.31.2/#leaf-blocks)

## เกณฑ์ผ่านที่ผู้ตรวจอิสระตัดสินได้

1. **Grammar และรหัสครบ** build ผ่านด้วย `npx tsc --noEmit` และ `npm run build:test` จากนั้น `node --test dist-test/oabc-rules-render.test.js dist-test/oabc-rules-store.test.js dist-test/oabc-rules-target.test.js` ผ่าน โดยแถว 1–9 ยืนยัน code, reason, source และ line ตรงตามตารางทั้ง intake/load/save/render ที่เกี่ยวข้อง เพิ่มกรณีผิดพร้อมกันสำหรับไฟล์ทั่วไปที่ grammar และ digest ผิด, Group 8 ที่ declared digest ผิดพร้อมเนื้อหาเกินเพดาน, Group 8 ที่ transport ผิดแต่ declared digest ถูก และ Group 8 ที่ canonical bytes ต่างพร้อม grammar ผิด ตรวจว่ารหัสแรกตรงกับลำดับ load/save/render ข้างต้น
2. **รอยต่อและ heading ทั้งไฟล์** รัน focused suite ข้างต้นแล้วแถว 10–12 ผ่าน ตรวจ diff ว่า final pass รับ bytes หลังแทนค่าและ canonicalize และเกิดก่อน hash/return ทดสอบ Group 8 หายหรือซ้ำด้วยผลผิดจริงจาก final validator และยืนยันว่าทางสำเร็จมีรายการตรงทุก heading พร้อม suffix bytes ที่ pin
3. **ตัวอ่านอ้างอิง** focused suite ผ่านแถว 13 ครบ 216+512 กรณี สำหรับทั้งสองทาง ผู้ตรวจต้องเห็น `version.txt` ที่ตรงเวอร์ชันที่กำหนด คู่ Markdown/XML ครบ 728 ไฟล์ และ `comparison.json` ครบ 728 record ที่ `pass` เป็นจริงทุก record ให้รันคำสั่ง XML ซ้ำอย่างน้อยหนึ่งกรณี list/list และหนึ่งกรณี end-to-end ที่มี fence body แล้วเทียบ heading, source line, ชนิด block และ tightness ตามที่ fixture นั้นตรวจ ตัวตรวจและ test suite ใน repo ต้องรันได้โดยไม่มี executable หรือ package อ้างอิงและไม่ต้องใช้เครือข่าย
4. **ใช้ตัวตรวจชุดเดียว** ตรวจ `git diff` และ `rg -n 'stripFencedLines|headingsOutsideFences|matchExistingContainer|stripInlineCodeSpansByBlock|assembledSections\.flatMap' src/oabc-rules-render.ts src/oabc-rules-store.ts` ต้องไม่พบเส้นทางเก่า ตรวจว่าคำขอ store save ที่ผิด grammar ถูกปฏิเสธก่อนการเขียน และ render ทั้งสอง entry points คืนผลล้มเหลวโดยไม่ให้ candidate
5. **ขอบเขตและความเข้ากันได้** ตรวจ `git diff --name-only` ตรงรายการอนุญาต ตรวจ defaults 12 ไฟล์และ synthetic Saturday ตามแถว 11 ตรวจ revision schema ที่เพิ่ม และรัน `cargo test` ใน `src-tauri` เกณฑ์ TypeScript บนสาขา 2A ใช้คำสั่งด้านล่าง เปิดทุก test file ใน `test:all` และชุด rules ทั้งสามไฟล์ บนสาขานี้รันเฉพาะสามกรณีตรวจพฤติกรรมที่ไม่เรียก artifact verifier ใน `build-artifacts.test.js` ส่วนกรณีตรวจ artifact contract ทั้งหมดรันใน merge gate

   รันจาก repo หลัง commit ที่จะตรวจ เปิด scratch จาก `git archive HEAD` เพื่อคง source และ allowlist เดิม ตรวจ verifier หนึ่งครั้งบน `dist` ที่ compile จริง และเก็บ `verifier.txt` ในรายงาน รัน test suite จาก `dist` เดียวกันผ่านตัวคุม temp และ bot-path guard เดิม

   ```powershell
   $scratch = Join-Path ([IO.Path]::GetTempPath()) ('oabc-2a-suite-' + [guid]::NewGuid())
   $repoCopy = Join-Path $scratch 'repo'
   New-Item -ItemType Directory -Path $repoCopy | Out-Null
   $archive = Join-Path $scratch 'repo.zip'
   git archive --format=zip --output=$archive HEAD
   if ($LASTEXITCODE) { throw 'git archive failed' }
   Expand-Archive -LiteralPath $archive -DestinationPath $repoCopy
   Push-Location -LiteralPath $repoCopy
   try {
     npm ci
     if ($LASTEXITCODE) { throw 'npm ci failed' }
     npm run build:test
     if ($LASTEXITCODE) { throw 'test build failed' }
     node scripts/clean-dist.mjs dist
     if ($LASTEXITCODE) { throw 'dist clean failed' }
     npx --no-install tsc -p tsconfig.json
     if ($LASTEXITCODE) { throw 'production compile failed' }
     $verifier = @(node scripts/verify-production-dist.mjs 2>&1 | ForEach-Object { $_.ToString() })
     $verifierExit = $LASTEXITCODE
     $verifier | Set-Content -LiteralPath (Join-Path $scratch 'verifier.txt') -Encoding utf8
     $known = 'production artifact check failed: unexpected-file (oabc-rules-conflicts.js)'
     if ($verifierExit -ne 0 -and ($verifier.Count -ne 1 -or $verifier[0] -cne $known)) { throw 'Unexpected artifact verifier failure' }
     $allow = @(node --input-type=module -e 'import { DIST_FILES } from "./scripts/artifact-rules.mjs"; console.log(DIST_FILES.join("\n"));')
     if ($LASTEXITCODE) { throw 'Cannot read dist allowlist' }
     $dist = (Resolve-Path -LiteralPath 'dist').Path
     $actual = @(Get-ChildItem -LiteralPath $dist -File -Recurse | ForEach-Object { $_.FullName.Substring($dist.Length + 1).Replace('\','/') })
     $extra = @($actual | Where-Object { $_ -cnotin $allow } | Sort-Object)
     $missing = @($allow | Where-Object { $_ -cnotin $actual })
     $baselineExtra = @('oabc-rules-conflicts.js','oabc-rules-render.js','oabc-rules-skills.js','oabc-rules-store.js','oabc-rules-target.js')
     $actual | Sort-Object | Set-Content -LiteralPath (Join-Path $scratch 'dist-files.txt') -Encoding utf8
     if ($missing.Count) { throw 'Missing allowlisted files' }
     if ($verifierExit -ne 0 -and (($extra -join ',') -cne ($baselineExtra -join ','))) { throw 'Unexpected dist inventory' }
     if ($verifierExit -eq 0 -and $extra.Count) { throw 'Verifier accepted unexpected files' }
     $all = (Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).scripts.'test:all'
     $prefix = 'npm run build:test && npm run build && node --test '
     if (!$all.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'test:all shape changed' }
     $rules = 'dist-test/oabc-rules-render.test.js dist-test/oabc-rules-store.test.js dist-test/oabc-rules-target.test.js'
     $artifactTest = 'dist-test/build-artifacts.test.js'
     $files = @($all.Substring($prefix.Length).Split(' ') | Where-Object { $_ -and $_ -ne $artifactTest })
     $pattern = '^(production retention and restore planners are pure and carry no test hooks|production backup module exposes no ACL injection and never mints a capability|production facade is bound to the real filesystem, clock and contention)$'
     $suite = 'node --test ' + ($files -join ' ') + ' ' + $rules
     $artifactSuite = 'node --test --test-name-pattern="' + $pattern + '" ' + $artifactTest
     $package = Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json
     $package.scripts | Add-Member -NotePropertyName 'test:2a-main' -NotePropertyValue $suite
     $package.scripts | Add-Member -NotePropertyName 'test:2a-artifacts' -NotePropertyValue $artifactSuite
     [IO.File]::WriteAllText((Join-Path $repoCopy 'package.json'), ($package | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
     node tools/run-suite-with-temp-check.mjs test:2a-main
     $mainExit = $LASTEXITCODE
     node tools/run-suite-with-temp-check.mjs test:2a-artifacts
     $artifactExit = $LASTEXITCODE
     if ($mainExit -ne 0 -or $artifactExit -ne 0) { throw "2A suite exits: main=$mainExit artifacts=$artifactExit" }
   } finally { Pop-Location }
   ```

   Verifier ของ dist จริงต้องผ่านหรือมี failure เพียงบรรทัด `production artifact check failed: unexpected-file (oabc-rules-conflicts.js)` ตามที่ตรวจไว้ ผล verifier อื่นหรือ inventory ที่ต่างจากรูปที่ระบุคือ FAIL ห้ามแก้ `scripts/artifact-rules.mjs` ใน 2A

   **กติกาเทียบผลทดสอบระหว่าง base กับ candidate (ใช้ร่วมกับ 319-W2)**

   - รัน full suite บน base หนึ่งครั้งและบน candidate หนึ่งครั้ง ใช้เครื่องและการตั้งค่าเดียวกัน ทดสอบแต่ละกรณีที่ fail ในรอบใดรอบหนึ่งแยกทีละกรณี ซ้ำสามครั้งบนแต่ละฝั่ง
   - ผลฝั่งหนึ่งถือว่าทำซ้ำได้เมื่อ fail อย่างน้อยสองจากสามครั้งในขั้นเดียวกันและมีลายเซ็นความล้มเหลวเดียวกัน
   - FAIL เมื่อทำซ้ำได้บน candidate และทำซ้ำด้วยลายเซ็นเดียวกันบน base ไม่ได้
   - ผ่านเกณฑ์ส่วนนี้ได้เมื่อทำซ้ำได้ทั้งสองฝั่งด้วยลายเซ็นเดียวกัน (เกิดอยู่ก่อนแล้ว) หรือทำซ้ำบน candidate ไม่ได้ (flaky) บันทึกจำนวนครั้งและลายเซ็นของทั้งสองฝั่ง
   - ชุดทดสอบของชิ้นงานต้องผ่านทุกรอบโดยไม่มีข้อยกเว้น สำหรับ 2A คือ `oabc-rules-render.test`, `oabc-rules-store.test` และ `oabc-rules-target.test`
   - ถ้าไม่มีผลเปรียบเทียบครบ ให้ระบุ `evidence incomplete` และยังให้ PASS ไม่ได้ ผู้ตรวจอิสระเป็นผู้รันการเปรียบเทียบ
   - ความเสี่ยงที่เหลือคือ regression ที่เกิดไม่บ่อยและพบไม่ถึงสองจากสามครั้งอาจถูกบันทึกเป็น flaky

   **ผลทดลองบน base `2f805d913e0c0780d89f479752174b0565b7eed5`** รันสคริปต์เดิมหนึ่งครั้งใน scratch บน Windows ด้วย Node `v26.12.1` และ npm `11.20.0` Verifier คืนบรรทัด `production artifact check failed: unexpected-file (oabc-rules-conflicts.js)` ชุดหลักจบครบ 1,322 กรณี ผล pass 1,319, fail 2, skip 1, cancelled 0

   - `real Chrome G2 fix1: stale Activate uses displayed/reviewed proofs, dirty Activate after an active Delete sends nothing, and held comparisons never claim absence` ใน `oabc-browser-evidence.test` ล้มที่ขั้น clean reload ด้วย `Timed out waiting for the selection recovered by the eligible clean reload`
   - `real browser interaction enforces per-action owner re-auth for public modes in both shipped UIs` ใน `oabc-ui.test` ล้มที่ขั้น `OABC Cloudflare with owner password` เพราะค่าที่พิมพ์ไม่เข้า `#oabcComing [data-remote-current-password]` และค่าที่อ่านได้เป็นสตริงว่าง

   คำสั่งเดิมใช้ `&&` จึงไม่เรียกชุด artifact ที่เลือกเมื่อชุดหลักคืน 1 รันคำสั่ง artifact เดิมแยกใน scratch ของ base ชุดเดียวกันแล้วได้ pass 3, fail 0, skip 0 รวมผลที่สังเกตจากสองคำสั่งคือ pass 1,322, fail 2, skip 1 สคริปต์ด้านบนแยกการเรียกเพื่อให้เก็บผลทั้งสองชุดได้แม้ชุดแรกคืน 1 ข้อมูลนี้เป็นผล base ครั้งเดียว การจำแนกสองกรณีและการให้ PASS ยังต้องมีผล candidate และผลทดสอบซ้ำโดยผู้ตรวจอิสระ (`evidence incomplete`)

   **Merge gate** หลังรวม 2A กับสาขาที่มีรายการ allowlist ใน `8d872cb` (`item319-w2`, `scripts/artifact-rules.mjs:32`) ผู้รับผิดชอบการรวมตรวจ allowlist ของผล build ทั้งชุดและรัน `npm test` แบบเต็มบน output จริงโดยไม่ใช้ fixture หรือแยกไฟล์ออก ต้องผ่านก่อน merge งานรวม รายการใน `8d872cb` รองรับ conflicts/store/target ส่วน render/skills จาก 2A ต้องอยู่ใน artifact contract ของงานรวมด้วย ขั้นนี้เป็น merge gate งานรวม เกณฑ์บนสาขา 2A จบที่ผล scratch ตามด้านบน การลองแยกไฟล์นอก allowlist ทั้งห้าจาก dist จำลองเผยข้อผิดพลาดถัดมาคือ `tauri-resource-count` จึงต้องตรวจ resource contract ในงานรวมด้วย รหัสนี้ไม่อยู่ในข้อยกเว้นของ verifier

## R8 · ตารางค่าที่ต้องได้และขั้นตอนแก้รอบเดียว

ส่วนนี้ใช้กับโค้ดที่ `63d5d72` ถ้าข้อความส่วนอื่นในเอกสารอ่านได้ไม่ตรงกับตารางนี้ ให้ใช้ตารางนี้

วิธีอ่านตาราง

- `␠` คือ U+0020 หนึ่งช่อง, `\n` คือ LF, `\r\n` คือ CRLF, `\r` คือ CR, `<BOM>` คือ U+FEFF ตัวเดียวที่ต้น input สำหรับ bytes คือ `EF BB BF`
- `⟦title⟧` คือ `<!--␠oabc:title␠-->` และ `⟦G8⟧` คือ `Cleanup after every job (owner rule, 2026-11-30, permanent)`
- ช่อง input ในตารางเขียนเครื่องหมาย Markdown เป็น HTML entity ในไฟล์ดิบ เช่น `&#42;` คือ `*` ถ้าอ่านไฟล์ดิบให้คัดลอก input จากโค้ด test ในขั้น 4–5 ซึ่งมีทุกแถวด้วย ID เดียวกันและใช้ `␠` แบบเดียวกัน
- คอลัมน์ 63d5d72 คือผลที่รันจริงจากสำเนา compile ของ commit นั้น คอลัมน์ “ต้องได้” รันผ่านจริงบนสำเนาที่ใส่โค้ดใน R8.5 แล้ว
- “ผ่านแล้ว” คือผลวันนี้ถูกอยู่แล้ว แถวนั้นกันการถอยหลัง “**เปลี่ยน**” คือผลวันนี้ผิดและ test ต้อง fail ที่ 63d5d72
- `ACCEPT x/y` คือ scan ผ่าน โดย `firstBlock` เป็น x และ `lastBlock` เป็น y ถ้าเขียน `ACCEPT x` ทั้งสองค่าคือ x ผลที่ปฏิเสธเขียนเป็น `REASON line` และผลของ render เขียนเป็น `code reason line source`

### R8.1 เลขบรรทัด EOF

กฎเดียว: EOF คือเลขบรรทัดสุดท้ายจริงบวก 1 ข้อความว่างหลังตัวจบบรรทัดตัวสุดท้ายไม่ใช่บรรทัด และ input ว่างได้ 1 บรรทัดที่มีแต่ space เป็นบรรทัดจริง BOM ต้น input ไม่นับเป็นเนื้อหา CRLF เป็นตัวจบบรรทัดหนึ่งตัว

เจ้าของกฎคือ `src/oabc-rules-store.ts` ใช้ฟังก์ชันนี้ตรงตัว

````ts
/** EOF = the line after the last real line; the empty segment after a final line ending is not a line. */
export function markdownEofLine(input: string | Uint8Array): number {
  if (typeof input === 'string') {
    const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
    return splitOriginalStringLines(text).length + 1;
  }
  const hasBom = input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf;
  return splitOriginalByteLines(hasBom ? input.subarray(3) : input).length + 1;
}
````

- store: `transportMarkdown` เรียกฟังก์ชันนี้กับ input เดิม ทั้ง string และ bytes ก่อน canonicalize และ `scanCanonicalMarkdown` ใช้ค่านั้นใน `DELIMITER` เมื่อ marker ขาด
- renderer: `validateFinalRenderedSoul` เรียกฟังก์ชันนี้กับ canonical SOUL แทน `eofLineOf` ส่วน `firstDifferingTailLine` ใช้จำนวนบรรทัดจริงบวก 1 อยู่แล้ว จึงได้ค่าเดียวกันและไม่ต้องแก้
- test helper: `eofLineOfText` คำนวณเองโดยไม่เรียก production เพื่อเป็นตัวเทียบอิสระ และต้องได้ค่าเดียวกัน

**ตาราง E-ก: เรียก `markdownEofLine` โดยตรง** ทุกช่องต้องได้ค่าเดียวกันทั้ง string และ `Buffer.from(text, 'utf8')` ที่ 63d5d72 ยังไม่มีฟังก์ชันนี้ คอลัมน์ 63d5d72 จึงเป็นค่าจากสูตรนับเดิม (`countPhysicalLines* + 1`) และ test ทั้ง 20 แถวของ E-ก กับ E-ข fail ที่ 63d5d72 เพราะไม่มี export แม้แถวที่ค่าตัวเลขตรงอยู่แล้ว

| ID | LF | CRLF | CR | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---|---|---:|---:|---|
| E01 | (ว่าง) | (ว่าง) | (ว่าง) | 1 | 1 | ผ่านแล้ว |
| E02 | <code>a</code> | <code>a</code> | <code>a</code> | 2 | 2 | ผ่านแล้ว |
| E03 | <code>a\n</code> | <code>a\r\n</code> | <code>a\r</code> | 3 | 2 | **เปลี่ยน** |
| E04 | <code>a\n\n</code> | <code>a\r\n\r\n</code> | <code>a\r\r</code> | 4 | 3 | **เปลี่ยน** |
| E05 | <code>a\n\n\n</code> | <code>a\r\n\r\n\r\n</code> | <code>a\r\r\r</code> | 5 | 4 | **เปลี่ยน** |
| E06 | <code>\n</code> | <code>\r\n</code> | <code>\r</code> | 3 | 2 | **เปลี่ยน** |
| E07 | <code>\n\n\n</code> | <code>\r\n\r\n\r\n</code> | <code>\r\r\r</code> | 5 | 4 | **เปลี่ยน** |
| E08 | <code>a\nb</code> | <code>a\r\nb</code> | <code>a\rb</code> | 3 | 3 | ผ่านแล้ว |
| E09 | <code>a\nb\n</code> | <code>a\r\nb\r\n</code> | <code>a\rb\r</code> | 4 | 3 | **เปลี่ยน** |
| E10 | <code>a\n␠␠\n</code> | <code>a\r\n␠␠\r\n</code> | <code>a\r␠␠\r</code> | 4 | 3 | **เปลี่ยน** |
| E11 | <code>a\n␠␠</code> | <code>a\r\n␠␠</code> | <code>a\r␠␠</code> | 3 | 3 | ผ่านแล้ว |
| E12 | <code>&lt;BOM&gt;</code> | <code>&lt;BOM&gt;</code> | <code>&lt;BOM&gt;</code> | 1 | 1 | ผ่านแล้ว |
| E13 | <code>&lt;BOM&gt;a</code> | <code>&lt;BOM&gt;a</code> | <code>&lt;BOM&gt;a</code> | 2 | 2 | ผ่านแล้ว |
| E14 | <code>&lt;BOM&gt;a\n</code> | <code>&lt;BOM&gt;a\r\n</code> | <code>&lt;BOM&gt;a\r</code> | 3 | 2 | **เปลี่ยน** |
| E15 | <code>&lt;BOM&gt;\n</code> | <code>&lt;BOM&gt;\r\n</code> | <code>&lt;BOM&gt;\r</code> | 3 | 2 | **เปลี่ยน** |
| E16 | <code>&lt;BOM&gt;a\n\n\n</code> | <code>&lt;BOM&gt;a\r\n\r\n\r\n</code> | <code>&lt;BOM&gt;a\r\r\r</code> | 5 | 4 | **เปลี่ยน** |

**ตาราง E-ข: ตัวจบบรรทัดผสม** เรียกฟังก์ชันเดียวกัน ทั้ง string และ bytes

| ID | input ตรงตัว | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---:|---:|---|
| E41 | <code>a\r\n\rb\n</code> | 5 | 4 | **เปลี่ยน** |
| E42 | <code>a\n\r</code> | 4 | 3 | **เปลี่ยน** |
| E43 | <code>a\r\r\n</code> | 4 | 3 | **เปลี่ยน** |
| E44 | <code>a\r\n\n</code> | 4 | 3 | **เปลี่ยน** |

**ตาราง E-ค: ผ่าน `scanRulesMarkdown(input, 'private')`** marker ขาด ผลเท่ากันทั้ง string และ bytes ทั้งสามแบบของตัวจบบรรทัด

| ID | LF | CRLF | CR | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---|---|---|---|---|
| E21 | (ว่าง) | (ว่าง) | (ว่าง) | DELIMITER 1 | DELIMITER 1 | ผ่านแล้ว |
| E22 | <code>\n</code> | <code>\r\n</code> | <code>\r</code> | DELIMITER 3 | DELIMITER 2 | **เปลี่ยน** |
| E23 | <code>\n\n\n</code> | <code>\r\n\r\n\r\n</code> | <code>\r\r\r</code> | DELIMITER 5 | DELIMITER 4 | **เปลี่ยน** |
| E24 | <code>⟦title⟧</code> | <code>⟦title⟧</code> | <code>⟦title⟧</code> | DELIMITER 2 | DELIMITER 2 | ผ่านแล้ว |
| E25 | <code>⟦title⟧\n</code> | <code>⟦title⟧\r\n</code> | <code>⟦title⟧\r</code> | DELIMITER 3 | DELIMITER 2 | **เปลี่ยน** |
| E26 | <code>⟦title⟧\n#␠T</code> | <code>⟦title⟧\r\n#␠T</code> | <code>⟦title⟧\r#␠T</code> | DELIMITER 3 | DELIMITER 3 | ผ่านแล้ว |
| E27 | <code>⟦title⟧\n#␠T\n</code> | <code>⟦title⟧\r\n#␠T\r\n</code> | <code>⟦title⟧\r#␠T\r</code> | DELIMITER 4 | DELIMITER 3 | **เปลี่ยน** |
| E28 | <code>⟦title⟧\n#␠T\n\n</code> | <code>⟦title⟧\r\n#␠T\r\n\r\n</code> | <code>⟦title⟧\r#␠T\r\r</code> | DELIMITER 5 | DELIMITER 4 | **เปลี่ยน** |
| E29 | <code>⟦title⟧\n#␠T\n\n\n</code> | <code>⟦title⟧\r\n#␠T\r\n\r\n\r\n</code> | <code>⟦title⟧\r#␠T\r\r\r</code> | DELIMITER 6 | DELIMITER 5 | **เปลี่ยน** |
| E30 | <code>⟦title⟧\n#␠T\n␠␠\n</code> | <code>⟦title⟧\r\n#␠T\r\n␠␠\r\n</code> | <code>⟦title⟧\r#␠T\r␠␠\r</code> | DELIMITER 5 | DELIMITER 4 | **เปลี่ยน** |
| E31 | <code>&lt;BOM&gt;⟦title⟧\n#␠T</code> | <code>&lt;BOM&gt;⟦title⟧\r\n#␠T</code> | <code>&lt;BOM&gt;⟦title⟧\r#␠T</code> | DELIMITER 3 | DELIMITER 3 | ผ่านแล้ว |
| E32 | <code>&lt;BOM&gt;⟦title⟧\n#␠T\n</code> | <code>&lt;BOM&gt;⟦title⟧\r\n#␠T\r\n</code> | <code>&lt;BOM&gt;⟦title⟧\r#␠T\r</code> | DELIMITER 4 | DELIMITER 3 | **เปลี่ยน** |
| E33 | <code>&lt;BOM&gt;⟦title⟧\n#␠T\n\n\n</code> | <code>&lt;BOM&gt;⟦title⟧\r\n#␠T\r\n\r\n\r\n</code> | <code>&lt;BOM&gt;⟦title⟧\r#␠T\r\r\r</code> | DELIMITER 6 | DELIMITER 5 | **เปลี่ยน** |
| E34 | <code>&lt;BOM&gt;</code> | <code>&lt;BOM&gt;</code> | <code>&lt;BOM&gt;</code> | DELIMITER 1 | DELIMITER 1 | ผ่านแล้ว |
| E35 | <code>&lt;BOM&gt;\n\n\n</code> | <code>&lt;BOM&gt;\r\n\r\n\r\n</code> | <code>&lt;BOM&gt;\r\r\r</code> | DELIMITER 5 | DELIMITER 4 | **เปลี่ยน** |

**E51 (renderer)** `validateRenderedRulesSoul('\n', …)` ที่ไม่มี expected heading: วันนี้ได้ `RULE_LOCKED_GROUP FINAL_GROUP8 1 soul` ต้องได้ `RULE_LOCKED_GROUP FINAL_GROUP8 2 soul` (**เปลี่ยน**) กรณีนี้เกิดได้เฉพาะเมื่อเรียก validator โดยตรง

**Test และ helper เดิมที่คาดค่าผิด**

| ไฟล์และบรรทัดที่ 63d5d72 | input | ค่าที่เขียนไว้ | ค่าที่ถูก |
|---|---|---:|---:|
| `src/oabc-rules-store.test.ts:1203` | <code>⟦title⟧\n#␠Four␠lines\n\n</code> string | 5 | 4 |
| `src/oabc-rules-store.test.ts:1204` | input เดียวกัน bytes | 5 | 4 |
| `src/oabc-rules-store.test.ts:1207` | <code>⟦title⟧\r\n#␠Four␠lines\r\n\r\n</code> string | 5 | 4 |
| `src/oabc-rules-store.test.ts:1208` | input เดียวกัน bytes | 5 | 4 |
| `src/oabc-rules-store.test.ts:1202` | `draft.split('\n').length` | 4 (นับข้อความว่างท้ายเป็นบรรทัด) | ลบ assertion นี้ ไฟล์มี 3 บรรทัด |
| `src/oabc-rules-render.test.ts:1456` (`eofLineOfText`) | ข้อความที่จบด้วยตัวจบบรรทัด | จำนวนบรรทัดจริง + 2 | จำนวนบรรทัดจริง + 1 |
| `src/oabc-rules-render.test.ts:1611` (ผ่าน helper) | `missingNever` มี 8 บรรทัดและจบด้วย LF | 10 | 9 |

ค่า EOF อื่นใน test เดิม รวม `FINAL_GROUP8` บรรทัด 10 ในชุด row 12 ถูกแล้ว ห้ามแก้

### R8.2 หัวข้อที่ข้อความตรงกับ role หรือหัวข้อสงวน

ข้อความเทียบแบบตรงตัวหลัง NFC แยกพิมพ์เล็กใหญ่ หัวข้อสงวนมีสี่ข้อความคือ `Paths (b)`, `How I work`, `Never (a/b)` และ `⟦G8⟧` คำว่า Paths หรือ Never ที่ไม่มีวงเล็บไม่ใช่หัวข้อสงวน

**ใครซ้ำข้อความ role ได้**

| source ของหัวข้อ | ซ้ำข้อความ role ได้หรือไม่ |
|---|---|
| private title (H1) | ได้ เช่น `#␠Thursday` กับ `##␠Thursday` |
| `template` (หัวข้อใน body ทุกระดับ) | ไม่ได้ |
| `group:<id>` (หัวข้อแรกและหัวข้อย่อยทุกระดับ รวม `group:8`) | ไม่ได้ |
| H1 ของ template ที่ถูกตัดออกตอนประกอบ | ได้ เพราะไม่อยู่ใน SOUL |

**นับอะไรและตรวจที่ไหน**

| ด่าน | สิ่งที่ตรวจ | ผลเมื่อผิด |
|---|---|---|
| รับ private | title และ role มีข้อความตรงหัวข้อสงวน ไม่ดูระดับ | `HEADING_POSITION`, source `private` |
| รับ template/group | หัวข้อหลังบรรทัด 1 ทุกระดับมีข้อความตรงหัวข้อสงวน | `HEADING_POSITION`, source ของไฟล์นั้น |
| final pass ข้อ 1 | ลำดับหัวข้อทั้งหมดใน bytes ที่จะคืน ตรง expected ทุก `(level, text, line)` | `FINAL_HEADINGS` หรือ `FINAL_GROUP8` ตามเดิม |
| final pass ข้อ 2 | หัวข้อที่ expected source เป็น `template` หรือ `group:<id>` และข้อความตรง role มี 0 ตัว ไม่ดูระดับ | `FINAL_HEADINGS` ที่หัวข้อแรกที่ซ้ำ, source `soul` |
| final pass ข้อ 3 | `(2, Paths (b))`, `(2, ข้อความ role)`, `(2, How I work)`, `(2, Never (a/b))` มีอย่างละ 1 ตัว นับทุก source | `FINAL_HEADINGS` ที่ตัวที่สอง หรือ EOF เมื่อไม่มี |
| final pass ข้อ 4 | `(2, ⟦G8⟧)` มี 1 ตัว (ตรวจก่อนข้อ 1 ตามเดิม) | `FINAL_GROUP8` |

H1 ของ title จึงไม่ถูกนับเป็นหัวข้อสงวนหรือ role ใน final pass แต่ title ที่ข้อความตรงหัวข้อสงวนยังถูกปฏิเสธที่ด่านรับ private เหมือนวันนี้ (S21–S24) `source` ของหัวข้อมาจาก `expectedHeadings` ตำแหน่งเดียวกัน ซึ่งใช้ได้เพราะข้อ 1 ยืนยันแล้วว่าลำดับตรงกัน

**ตาราง S: ผ่าน `renderRulesSoulSafe`** private มี preface และ work ว่าง, never เป็น `##␠Never␠(a/b)`, template id `department` ยกเว้นช่อง custom และ catalog digest ปรับให้ตรงข้อความทุกแถว

| ID | title | role | template | เติมท้าย group 1 | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---|---|---|---|---|---|
| S01 | <code>#␠Thursday</code> | <code>##␠Thursday</code> | default | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | ผ่าน | **เปลี่ยน** |
| S02 | <code>#␠Thursday\n\nThursday</code> | <code>##␠Thursday</code> | default | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | ผ่าน | **เปลี่ยน** |
| S03 | <code>#␠thursday</code> | <code>##␠Thursday</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S04 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n##␠Thursday\n</code> | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่านแล้ว |
| S05 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n###␠Thursday\n</code> | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่านแล้ว |
| S06 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n######␠Thursday\n</code> | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่านแล้ว |
| S07 | <code>#␠Thursday</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n###␠Thursday\n</code> | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | **เปลี่ยน** |
| S08 | <code>#␠Thursday</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n##␠Thursday\n</code> | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | **เปลี่ยน** |
| S09 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | default | <code>\n####␠Thursday\n</code> | RULE_SCHEMA_INVALID FINAL_HEADINGS 23 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 23 soul | ผ่านแล้ว |
| S10 | <code>#␠Thursday</code> | <code>##␠Thursday</code> | default | <code>\n####␠Thursday\n</code> | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 23 soul | **เปลี่ยน** |
| S11 | <code>#␠Test␠title</code> | <code>##␠Quota␠checks</code> | default | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 18 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 18 soul | ผ่านแล้ว |
| S12 | <code>#␠Quota␠checks</code> | <code>##␠Test␠role</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S13 | <code>#␠Test␠title</code> | <code>##␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)</code> | default | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 91 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 91 soul | ผ่านแล้ว |
| S14 | <code>#␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)</code> | <code>##␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)</code> | default | — | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 91 soul | **เปลี่ยน** |
| S15 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | <code>#␠Department\n\n##␠Test␠title\n</code> | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S16 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | default | <code>\n####␠Test␠title\n</code> | ผ่าน | ผ่าน | ผ่านแล้ว |
| S17 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | <code>#␠Department\n\n###␠thursday\n</code> | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S18 | <code>#␠Test␠title</code> | <code>##␠Department</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S19 | <code>#␠Test␠title</code> | <code>##␠Thursday</code> | custom <code>#␠Thursday\n\nBody.\n</code> | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S20 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | custom <code>#␠How␠I␠work\n\nBody.\n</code> | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S21 | <code>#␠Paths␠(b)</code> | <code>##␠Test␠role</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | ผ่านแล้ว |
| S22 | <code>#␠How␠I␠work</code> | <code>##␠Test␠role</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | ผ่านแล้ว |
| S23 | <code>#␠Never␠(a/b)</code> | <code>##␠Test␠role</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | ผ่านแล้ว |
| S24 | <code>#␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)</code> | <code>##␠Test␠role</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | RULE_SCHEMA_INVALID HEADING_POSITION 2 private | ผ่านแล้ว |
| S25 | <code>#␠Paths</code> | <code>##␠Test␠role</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S26 | <code>#␠Never</code> | <code>##␠Test␠role</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S27 | <code>#␠Test␠title</code> | <code>##␠Paths␠(b)</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | ผ่านแล้ว |
| S28 | <code>#␠Test␠title</code> | <code>##␠How␠I␠work</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | ผ่านแล้ว |
| S29 | <code>#␠Test␠title</code> | <code>##␠Never␠(a/b)</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | ผ่านแล้ว |
| S30 | <code>#␠Test␠title</code> | <code>##␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)</code> | default | — | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | RULE_SCHEMA_INVALID HEADING_POSITION 6 private | ผ่านแล้ว |
| S31 | <code>#␠Test␠title</code> | <code>##␠Paths</code> | default | — | ผ่าน | ผ่าน | ผ่านแล้ว |
| S32 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | <code>#␠Department\n\n##␠Paths␠(b)\n</code> | — | RULE_SCHEMA_INVALID HEADING_POSITION 3 template | RULE_SCHEMA_INVALID HEADING_POSITION 3 template | ผ่านแล้ว |
| S33 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | <code>#␠Department\n\n###␠How␠I␠work\n</code> | — | RULE_SCHEMA_INVALID HEADING_POSITION 3 template | RULE_SCHEMA_INVALID HEADING_POSITION 3 template | ผ่านแล้ว |
| S34 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | default | <code>\n####␠Never␠(a/b)\n</code> | RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1 | RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1 | ผ่านแล้ว |
| S35 | <code>#␠Test␠title</code> | <code>##␠Test␠role</code> | default | <code>\n####␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)\n</code> | RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1 | RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1 | ผ่านแล้ว |

**ตาราง F: เรียก `validateRenderedRulesSoul` โดยตรง** หัวข้ออยู่คนละบรรทัดโดยมีบรรทัดว่างคั่นหนึ่งบรรทัด หัวข้อที่ i (เริ่มจาก 0) จึงอยู่บรรทัด 2i+1, role คือ `(2, Role)` และ suffix ของ Group 8 เริ่มที่หัวข้อแรกที่ source เป็น `group:8`

| ID | กรณี | หัวข้อใน SOUL ตามลำดับ (source) | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---|---|---|---|
| F01 | ครบตามลำดับ | `# Title` (private), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | ผ่าน | ผ่าน | ผ่านแล้ว |
| F02 | title เท่ากับ role | `# Role` (private), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 1 soul | ผ่าน | **เปลี่ยน** |
| F03 | title เท่ากับ Paths (b) ระดับ 1 | `# Paths (b)` (private), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | ผ่าน | ผ่าน | ผ่านแล้ว |
| F04 | ### Role จาก template | `# Title` (private), `### Role` (template), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่านแล้ว |
| F05 | ## Role จาก template | `# Title` (private), `## Role` (template), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่านแล้ว |
| F06 | #### Role จาก group:1 | `# Title` (private), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `#### Role` (group:1), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul | ผ่านแล้ว |
| F07 | ### Role จาก group:8 | `# Title` (private), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8), `### Role` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 13 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 13 soul | ผ่านแล้ว |
| F08 | ### Role ไม่ระบุ source | `# Title` (private), `### Role` (ไม่ระบุ), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul | ผ่าน | **เปลี่ยน** |
| F09 | ## Role ซ้ำ ไม่ระบุ source | `# Title` (private), `## Paths (b)` (soul), `## Role` (private), `## Role` (ไม่ระบุ), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 7 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 7 soul | ผ่านแล้ว |
| F10 | ## How I work ซ้ำจาก template | `# Title` (private), `## How I work` (template), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul | ผ่านแล้ว |
| F11 | ### How I work จาก template | `# Title` (private), `### How I work` (template), `## Paths (b)` (soul), `## Role` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | ผ่าน | ผ่าน | ผ่านแล้ว |
| F12 | ไม่มี ## Role ทั้งสองฝั่ง | `# Title` (private), `## Paths (b)` (soul), `## Other` (private), `## How I work` (soul), `## Never (a/b)` (private), `## ⟦G8⟧` (group:8) | RULE_SCHEMA_INVALID FINAL_HEADINGS 12 soul | RULE_SCHEMA_INVALID FINAL_HEADINGS 12 soul | ผ่านแล้ว |

F08 เปลี่ยนเพราะผู้เรียกไม่ระบุ source ระบบจึงไม่รู้ว่าเป็น template/group ทางปกติของ renderer ระบุ source เสมอ

### R8.3 `THEMATIC_BREAK`, `LIST_SYNTAX`, `SETEXT_OR_EMPTY_LIST`

ตรวจหลังตัดช่องท้ายบรรทัด ใช้กฎแรกที่ตรงแล้วหยุด

1. อยู่ใน fence ที่ยังเปิด: ใช้แถว 2 ของตารางจำแนก บรรทัดในตารางนี้เป็น code ทั้งหมด
2. ขึ้นต้นด้วย space 1 ช่องขึ้นไป: ลอก prefix แล้วพบ ATX ให้ `HEADING_IN_CONTAINER` ไม่พบให้ `INDENTATION` จึงไม่มีบรรทัดเยื้องใดได้ `THEMATIC_BREAK`
3. ทั้งบรรทัดเป็น `*␠*␠*` ตรงตัว: ยอมรับเป็น `break`
4. ทั้งบรรทัดมีแต่ marker ตัวเดียวกัน (`-`, `*` หรือ `_`) กับ space และมี marker ตั้งแต่ 3 ตัว space ระหว่าง marker มีกี่ช่องก็ได้รวมทั้งไม่มี
   - ถ้าขึ้นต้นด้วย `-␠-` และมี `--` ติดกันที่ใดก็ได้ในบรรทัด ให้ `LIST_SYNTAX`
   - นอกนั้นให้ `THEMATIC_BREAK`
5. มีแต่ `=` ตั้งแต่ 1 ตัว: `SETEXT_OR_EMPTY_LIST`
6. เป็น `-` ตัวเดียว: `LIST_SYNTAX`
7. เป็น `--`: `SETEXT_OR_EMPTY_LIST`
8. ที่เหลือใช้แถว 8–9 โดยตรวจ `HEADING_IN_CONTAINER` ก่อน `QUOTE` และ `LIST_SYNTAX`

**ข้อขัดแย้งที่พบ** แถว 7 เดิมบอกว่า marker เดียวกัน 3 ตัวขึ้นไปให้ `THEMATIC_BREAK` ก่อนเช็ก list แต่ตัวอย่างใต้แถว 8 ให้ `-␠---` เป็น `LIST_SYNTAX` ทั้งที่มี `-` สี่ตัว (CommonMark เองอ่านเป็นเส้นคั่น) เก็บตัวอย่างไว้ เพราะโค้ดและ test ที่ผู้ตรวจรับแล้วให้ `LIST_SYNTAX` และทั้งสองรหัสปฏิเสธเหมือนกัน จึงเขียนเป็นข้อยกเว้นในข้อ 4 ให้ตรงกับขอบเขตที่โค้ดวันนี้ให้ `LIST_SYNTAX` กับบรรทัดที่มี `--` อยู่แล้ว ได้แก่ `-␠---`, `-␠--`, `-␠--␠-`, `-␠-␠--` และ `-␠-␠␠--` ส่วนบรรทัดที่ `-` ทุกตัวแยกกัน เช่น `-␠-␠␠-` วันนี้ได้ `LIST_SYNTAX` ผิดกฎ ต้องแก้ ส่วน `-␠␠---` (สองช่องหลังตัวแรก) ได้ `THEMATIC_BREAK` ตามโค้ดวันนี้

เทียบกฎนี้กับโค้ดใน R8.5 ด้วยตัวตัดสินที่เขียนแยก ทุกสตริงยาว 1–9 ตัวจาก `-`, `*`, `_`, space รวม 349,524 สตริง ตรงกันทั้งหมด ผลต่างจาก 63d5d72 มี 17 สตริง ทุกตัวขึ้นต้นด้วย `-␠-` ไม่มี `--` และเปลี่ยนจาก `LIST_SYNTAX` เป็น `THEMATIC_BREAK`

**ตาราง T: หนึ่งบรรทัด, kind `soul`, line 1** ทุกแถวมีเงื่อนไขร่วมที่ตรวจแล้วทั้งสองฝั่ง

- เติม `␠` หรือ `␠␠` ท้ายบรรทัดได้ผลเดียวกับไม่เติม รวม `*␠*␠*␠` ที่ยังผ่านเป็น `break`
- เติมช่องนำ 1, 2, 3 หรือ 4 ช่องได้ `INDENTATION 1` ทุกแถว ทั้งวันนี้และที่ต้องได้
- วางเป็นบรรทัดกลางของ fence ได้ `ACCEPT fence/fence` ทุกแถว ทั้งวันนี้และที่ต้องได้

| ID | บรรทัด | 63d5d72 | ต้องได้ | เติมท้าย `␠` หรือ `␠␠`: 63d5d72 → ต้องได้ | สถานะ |
|---|---|---|---|---|---|
| T01 | <code>-␠-␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T02 | <code>-␠-␠␠-</code> | LIST_SYNTAX | THEMATIC_BREAK | LIST_SYNTAX → THEMATIC_BREAK | **เปลี่ยน** |
| T03 | <code>-␠-␠␠␠-␠-</code> | LIST_SYNTAX | THEMATIC_BREAK | LIST_SYNTAX → THEMATIC_BREAK | **เปลี่ยน** |
| T04 | <code>-␠-␠-␠␠-</code> | LIST_SYNTAX | THEMATIC_BREAK | LIST_SYNTAX → THEMATIC_BREAK | **เปลี่ยน** |
| T05 | <code>-␠␠-␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T06 | <code>-␠␠-␠␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T07 | <code>-␠␠␠␠-␠␠␠␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T08 | <code>-␠---</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T09 | <code>-␠--</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T10 | <code>-␠--␠-</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T11 | <code>-␠-␠--</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T12 | <code>-␠-␠␠--</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T13 | <code>-␠␠---</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T14 | <code>-␠␠-␠--</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T15 | <code>--␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T16 | <code>---␠-</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T17 | <code>---</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T18 | <code>----</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T19 | <code>--</code> | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST → SETEXT_OR_EMPTY_LIST | ผ่านแล้ว |
| T20 | <code>-</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T21 | <code>-␠-</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T22 | <code>-␠␠-</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T23 | <code>-␠-␠texto</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T24 | <code>&#42;␠&#42;␠&#42;</code> | ACCEPT break | ACCEPT break | ACCEPT break → ACCEPT break | ผ่านแล้ว |
| T25 | <code>&#42;␠&#42;␠␠&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T26 | <code>&#42;␠␠&#42;␠&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T27 | <code>&#42;␠␠&#42;␠␠&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T28 | <code>&#42;␠&#42;␠&#42;␠&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T29 | <code>&#42;&#42;&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T30 | <code>&#42;&#42;␠&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T31 | <code>&#42;␠&#42;&#42;&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T32 | <code>&#42;␠&#42;&#42;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T33 | <code>&#42;&#42;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T34 | <code>&#42;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T35 | <code>&#42;␠&#42;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T36 | <code>&#42;␠&#42;␠texto</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T37 | <code>&#95;␠&#95;␠&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T38 | <code>&#95;␠␠&#95;␠&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T39 | <code>&#95;␠&#95;␠␠&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T40 | <code>&#95;&#95;&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T41 | <code>&#95;&#95;␠&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T42 | <code>&#95;␠&#95;&#95;&#95;</code> | THEMATIC_BREAK | THEMATIC_BREAK | THEMATIC_BREAK → THEMATIC_BREAK | ผ่านแล้ว |
| T43 | <code>&#95;&#95;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T44 | <code>&#95;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T45 | <code>&#95;␠&#95;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T46 | <code>-␠&#42;␠-</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T47 | <code>&#42;␠-␠&#42;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T48 | <code>&#95;␠-␠&#95;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T49 | <code>-␠&#95;␠-</code> | ACCEPT list | ACCEPT list | ACCEPT list → ACCEPT list | ผ่านแล้ว |
| T50 | <code>-␠&#95;␠&#95;␠&#95;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T51 | <code>-␠&#42;␠&#42;␠&#42;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T52 | <code>-␠&#42;&#42;&#42;</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T53 | <code>--␠&#42;</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T54 | <code>-&#42;-</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T55 | <code>===</code> | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST → SETEXT_OR_EMPTY_LIST | ผ่านแล้ว |
| T56 | <code>=</code> | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST | SETEXT_OR_EMPTY_LIST → SETEXT_OR_EMPTY_LIST | ผ่านแล้ว |
| T57 | <code>=␠=</code> | ACCEPT paragraph | ACCEPT paragraph | ACCEPT paragraph → ACCEPT paragraph | ผ่านแล้ว |
| T58 | <code>-␠=</code> | LIST_SYNTAX | LIST_SYNTAX | LIST_SYNTAX → LIST_SYNTAX | ผ่านแล้ว |
| T59 | <code>-␠=␠=</code> | ACCEPT list | ACCEPT list | ACCEPT list → ACCEPT list | ผ่านแล้ว |

**ตาราง T ต่อ: ในเอกสารหลายบรรทัด** `---` ใต้ paragraph ให้ `THEMATIC_BREAK` ไม่ใช่ setext เพราะแถว 7 ตรวจเส้นคั่นก่อน

| ID | input หลายบรรทัด | 63d5d72 | ต้องได้ | สถานะ |
|---|---|---|---|---|
| T71 | <code>Title\n---</code> | THEMATIC_BREAK 2 | THEMATIC_BREAK 2 | ผ่านแล้ว |
| T72 | <code>Title\n--</code> | SETEXT_OR_EMPTY_LIST 2 | SETEXT_OR_EMPTY_LIST 2 | ผ่านแล้ว |
| T73 | <code>Title\n===</code> | SETEXT_OR_EMPTY_LIST 2 | SETEXT_OR_EMPTY_LIST 2 | ผ่านแล้ว |
| T74 | <code>-␠a\n-␠-␠␠-</code> | LIST_SYNTAX 2 | THEMATIC_BREAK 2 | **เปลี่ยน** |
| T75 | <code>-␠a\n&#42;␠&#42;␠&#42;\n-␠b</code> | ACCEPT list/list | ACCEPT list/list | ผ่านแล้ว |
| T76 | <code>-␠-␠-␠#␠A</code> | HEADING_IN_CONTAINER 1 | HEADING_IN_CONTAINER 1 | ผ่านแล้ว |
| T77 | <code>&#42;␠&#42;␠&#42;␠##␠A</code> | HEADING_IN_CONTAINER 1 | HEADING_IN_CONTAINER 1 | ผ่านแล้ว |
| T78 | <code>␠-␠-␠#␠A</code> | HEADING_IN_CONTAINER 1 | HEADING_IN_CONTAINER 1 | ผ่านแล้ว |
| T79 | <code>&#96;&#96;&#96;\n-␠-␠␠-\n␠␠␠␠-␠---\n&#96;&#96;&#96;</code> | ACCEPT fence/fence | ACCEPT fence/fence | ผ่านแล้ว |
| T80 | <code>-␠-␠␠-\n&#96;&#96;&#96;\nx</code> | LIST_SYNTAX 1 | THEMATIC_BREAK 1 | **เปลี่ยน** |

### R8.4 จุดอื่นที่สั้นหรืออ่านได้สองแบบ

ทุกแถวในสองตารางนี้ตัดสินตามแบบที่สอง ซึ่ง 63d5d72 ทำอยู่แล้ว **ไม่ต้องแก้ production code** เพิ่มเป็น test กันถอยหลังเท่านั้น และทุกแถวผ่านที่ 63d5d72

| ID | ที่ | อ่านแบบที่หนึ่ง | อ่านแบบที่สอง (ใช้แบบนี้) | input (kind) → ผลที่ 63d5d72 ซึ่งเท่ากับที่ต้องได้ |
|---|---|---|---|---|
| A01 | กฎ inline: “ห้าม opener ที่ตามหลัง backslash จำนวนคี่” | พบแล้วปฏิเสธทันที | backtick นั้นเป็นอักษรธรรมดา เปิด span ไม่ได้ แล้วตรวจอักษรถัดไปต่อ | <code>&#92;&#96;x</code> (soul) → ACCEPT<br><code>&#92;&#96;a&#96;</code> (soul) → INLINE_CODE 1<br><code>&#92;&#92;&#96;a&#96;</code> (soul) → ACCEPT<br><code>&#92;&#96;&lt;b&gt;&#92;&#96;</code> (soul) → HTML_OR_ANGLE 1 |
| A02 | กฎ inline: backslash หน้า `[` และ `<` | escape แล้วผ่าน | ยังห้ามทุกตำแหน่งนอก span ให้ใช้ `&lt;` / `&#91;` หรือ code span แทน | <code>&#92;&#91;x]</code> (soul) → LINK_SYNTAX 1<br><code>&#92;&lt;b&gt;</code> (soul) → HTML_OR_ANGLE 1<br><code>&amp;lt;b&amp;#91;</code> (soul) → ACCEPT |
| A03 | กฎ inline: “ห้าม run backtick หลายตัว” | ห้ามทุกที่ | ห้ามเฉพาะนอก span ใน span เป็นข้อความ และ space หนึ่งช่องนับเป็นเนื้อหาของ span | <code>&#96;a&#96;&#96;b&#96;</code> (soul) → ACCEPT<br><code>&#96;&#96;</code> (soul) → INLINE_CODE 1<br><code>&#96;␠&#96;</code> (soul) → ACCEPT<br><code>-␠&#96;&#96;x&#96;&#96;</code> (soul) → INLINE_CODE 1 |
| A04 | แถว 8: TEXT ห้ามเริ่มด้วย marker ATX | ห้าม `#` ทุกแบบเหมือนแถว 5 | ห้ามเฉพาะ `#` 1–6 ตัวที่ตามด้วย space หรือจบบรรทัด | <code>-␠#tag</code> (soul) → ACCEPT<br><code>-␠#</code> (soul) → HEADING_IN_CONTAINER 1<br><code>-␠#␠A</code> (soul) → HEADING_IN_CONTAINER 1<br><code>#tag</code> (soul) → HEADING_SYNTAX 1 |
| A05 | แถว 9: `LIST_CONTINUATION` กับข้อผิด inline บนบรรทัดเดียวกัน | inline ก่อน | `LIST_CONTINUATION` ก่อน ส่วน heading, fence, เส้นคั่น และ item ใหม่ไม่ใช่ continuation | <code>-␠item\n&#91;x]</code> (soul) → LIST_CONTINUATION 2<br><code>-␠item\n&#124;␠a␠&#124;</code> (soul) → LIST_CONTINUATION 2<br><code>-␠item\n#␠H</code> (soul) → ACCEPT<br><code>-␠item\n&#96;&#96;&#96;\nx\n&#96;&#96;&#96;</code> (soul) → ACCEPT<br><code>-␠a\n\n\n-␠b</code> (soul) → ACCEPT |
| A06 | แถว 8: `>` ที่ไม่มี space ก่อน `#` | เป็น quote ธรรมดา | ลอก `>` แล้วตรวจ ATX ซึ่งต้องมี space หรือจบบรรทัดหลัง `#` | <code>&gt;##␠A</code> (soul) → HEADING_IN_CONTAINER 1<br><code>&gt;##A</code> (soul) → QUOTE 1<br><code>&gt;</code> (soul) → QUOTE 1 |
| A07 | คำว่า “ช่อง” หรือ “space” | whitespace Unicode ทุกตัว | U+0020 เท่านั้น ส่วน U+00A0 และ U+3000 เป็นข้อความ | <code>\u00a0-␠x</code> (soul) → ACCEPT<br><code>-\u00a0x</code> (soul) → ACCEPT<br><code>##␠\u00a0A</code> (soul) → ACCEPT<br><code>\u3000x</code> (soul) → ACCEPT |
| A08 | แถว 5: space ซ้อนในชื่อหัวข้อ | ห้าม | ห้ามเฉพาะอักขระแรกและท้าย โดยตรวจหลังตัดช่องท้ายบรรทัด | <code>##␠A␠␠B</code> (soul) → ACCEPT<br><code>##␠␠A</code> (soul) → HEADING_SYNTAX 1<br><code>##␠A␠␠</code> (soul) → ACCEPT |
| A09 | แถว 8: ตัวเลขนำหน้า | ปฏิเสธทุกเลขที่มีจุด | ปฏิเสธเฉพาะ 1–9 หลักที่ตามด้วย `.` หรือ `)` แล้ว space หรือจบบรรทัด | <code>0)␠x</code> (soul) → LIST_SYNTAX 1<br><code>1.</code> (soul) → LIST_SYNTAX 1<br><code>1.x</code> (soul) → ACCEPT<br><code>1234567890.␠x</code> (soul) → ACCEPT |
| A10 | แถว 2 กับแถว 6: `~~~` และตัวปิดที่มีช่องท้าย | `~~~` ห้ามทุกที่ และช่องท้ายทำให้ตัวปิดผิดรูป | `~~~` ห้ามเฉพาะนอก fence และตรวจตัวปิดหลังตัดช่องท้าย | <code>&#96;&#96;&#96;\n&#126;&#126;&#126;\n&#96;&#96;&#96;</code> (soul) → ACCEPT<br><code>&#126;&#126;</code> (soul) → ACCEPT<br><code>&#126;&#126;&#126;&#126;</code> (soul) → FENCE_SYNTAX 1<br><code>&#96;&#96;&#96;\nx\n&#96;&#96;&#96;␠␠</code> (soul) → ACCEPT<br><code>&#96;&#96;&#96;\n␠␠␠␠&#96;&#96;&#96;&#96;\n&#96;&#96;&#96;</code> (soul) → ACCEPT<br><code>&#96;&#96;&#96;\n&#96;&#96;&#96;x\n&#96;&#96;&#96;</code> (soul) → FENCE_SYNTAX 2 |
| A11 | marker ใน fence ที่ยังเปิด | `FENCE_UNCLOSED` ทุกแหล่ง | private: marker ตรงตัวให้ `FENCE_UNCLOSED` ที่ opener และ marker ผิดรูปให้ `DELIMITER` ที่บรรทัดนั้น ส่วน template/group/soul ให้ `DELIMITER` ที่บรรทัดนั้นเสมอ | <code>&lt;!--␠oabc:title␠--&gt;\n#␠T\n&#96;&#96;&#96;\n&lt;!--␠oabc:never␠--&gt;</code> (private) → FENCE_UNCLOSED 3<br><code>&lt;!--␠oabc:title␠--&gt;\n#␠T\n&#96;&#96;&#96;\n&lt;!--␠oabc:nevr␠--&gt;</code> (private) → DELIMITER 4<br><code>&#96;&#96;&#96;\n&lt;!--␠oabc:title␠--&gt;\n&#96;&#96;&#96;</code> (soul) → DELIMITER 2<br><code>#␠D\n&#96;&#96;&#96;\n&lt;!--␠oabc:title␠--&gt;\n&#96;&#96;&#96;</code> (template) → DELIMITER 3<br><code>x␠&lt;!--␠oabc:title␠--&gt;</code> (soul) → DELIMITER 1 |
| A12 | ข้อความก่อน marker title | ใช้รหัสตามแถว 4–9 | `DELIMITER` ที่บรรทัดแรกที่ไม่ว่าง | <code>␠&lt;!--␠oabc:title␠--&gt;</code> (private) → DELIMITER 1<br><code>␠␠␠␠x</code> (private) → DELIMITER 1<br><code>\n&#91;x]\n&lt;!--␠oabc:title␠--&gt;</code> (private) → DELIMITER 2 |
| A13 | ส่วน private ขาดทั้งหัวข้อและ marker ถัดไป | `HEADING_POSITION` ที่ marker ของส่วน | จบไฟล์ให้ `DELIMITER` ที่ EOF, marker ถัดไปผิดลำดับให้ `DELIMITER` ที่ marker นั้น, marker ถัดไปถูกลำดับจึงให้ `HEADING_POSITION` | <code>&lt;!--␠oabc:title␠--&gt;\ntext</code> (private) → DELIMITER 3<br><code>&lt;!--␠oabc:title␠--&gt;\n&lt;!--␠oabc:preface␠--&gt;</code> (private) → HEADING_POSITION 1<br><code>&lt;!--␠oabc:title␠--&gt;\n&lt;!--␠oabc:never␠--&gt;</code> (private) → DELIMITER 2 |
| A14 | ข้อความก่อนหัวข้อบังคับใน title/role/never | ชี้บรรทัดข้อความ | ชี้หัวข้อที่มาทีหลัง หรือ marker ของส่วนถ้าไม่มีหัวข้อ โดยข้อผิด grammar ที่อยู่ก่อนชนะ | <code>&lt;!--␠oabc:title␠--&gt;\ntext\n#␠T</code> (private) → HEADING_POSITION 3<br><code>&lt;!--␠oabc:title␠--&gt;\ntext\n&lt;!--␠oabc:preface␠--&gt;</code> (private) → HEADING_POSITION 1<br><code>&lt;!--␠oabc:title␠--&gt;\n&#91;x]\n#␠T</code> (private) → LINK_SYNTAX 2 |
| A15 | หัวข้อผิดทั้งรูปและตำแหน่ง | `HEADING_POSITION` | ตรวจรูปก่อน จึงให้ `HEADING_SYNTAX` | <code>&lt;!--␠oabc:title␠--&gt;\n#␠T\n#U</code> (private) → HEADING_SYNTAX 3<br><code>&lt;!--␠oabc:title␠--&gt;\n#␠T\n#␠U</code> (private) → HEADING_POSITION 3 |
| A16 | บรรทัด 1 ของ template/group ไม่ใช่หัวข้อ | รหัสตามแถว 4–9 | `HEADING_POSITION` 1 เมื่อไม่ขึ้นต้นด้วย `#` และ `HEADING_SYNTAX` 1 เมื่อขึ้นต้นด้วย `#` แต่ผิดรูป | (ว่าง) (template) → HEADING_POSITION 1<br><code>\n#␠D</code> (template) → HEADING_POSITION 1<br><code>␠#␠D</code> (template) → HEADING_POSITION 1<br><code>&#91;x]\n#␠D</code> (template) → HEADING_POSITION 1<br><code>#D</code> (template) → HEADING_SYNTAX 1<br><code>##␠D</code> (template) → HEADING_POSITION 1 |
| A17 | group: “ระดับมากกว่าหัวข้อแรก” | เทียบกับหัวข้อก่อนหน้า | เทียบกับหัวข้อแรกเท่านั้น ข้ามและย้อนระดับได้ | <code>###␠G\n#####␠I\n####␠J</code> (group) → ACCEPT<br><code>###␠G\n###␠H</code> (group) → HEADING_POSITION 2<br><code>#␠D\n######␠x\n##␠y</code> (template) → ACCEPT |
| A18 | `scanRulesMarkdown(input, 'soul')` | ตรวจระดับ ลำดับ และชื่อสงวนด้วย | ตรวจ grammar อย่างเดียว ลำดับและจำนวนเป็นงานของ final validator | <code>##␠How␠I␠work\n#␠A\n#␠B</code> (soul) → ACCEPT<br>(ว่าง) (soul) → ACCEPT<br><code>\n</code> (soul) → ACCEPT |
| A19 | ข้อผิด transport หลายอย่าง | อักขระแรกในบรรทัดชนะเสมอ | `ENCODING` ของทั้งบรรทัดก่อน แล้ว TAB/BOM/CONTROL จากซ้ายไปขวา และ transport ทั้งไฟล์ก่อน grammar | <code>a\tb\u0000</code> (soul) → TAB 1<br><code>a\u0000\tb</code> (soul) → CONTROL 1<br><code>a\tb\ud800</code> (soul) → ENCODING 1<br><code>&lt;div&gt;\n\t</code> (soul) → TAB 2<br><code>a\u0085b</code> (soul) → CONTROL 1 |
| A20 | เพดาน 1 MiB | นับเฉพาะ input | นับ input ดิบรวม BOM/CR ก่อน แล้วนับ canonical ที่เติม LF แล้ว | `x` ซ้ำ 1048575 ตัว (soul) → ACCEPT<br>`x` ซ้ำ 1048576 ตัว (soul) → BYTE_LIMIT 1<br>`x` ซ้ำ 1048575 ตัว + <code>\n</code> (soul) → ACCEPT<br>`x` ซ้ำ 1048575 ตัว + <code>\r\n</code> (soul) → BYTE_LIMIT 1 |
| A21 | machine token นอก span | ใช้ได้ทุกตัว | ใช้ได้เฉพาะสามตัวในกฎ inline ตัวอื่นรวม `<ORCA_LAUNCHER_PATH>` ต้องอยู่ใน span | <code>&lt;ORCA&#95;JOBS&#95;DIR&gt;</code> (soul) → ACCEPT<br><code>&lt;ORCA&#95;LAUNCHER&#95;PATH&gt;</code> (soul) → HTML_OR_ANGLE 1<br><code>&lt;round&gt;</code> (soul) → HTML_OR_ANGLE 1<br><code>&#96;&lt;ORCA&#95;LAUNCHER&#95;PATH&gt;&#96;</code> (soul) → ACCEPT |
| A22 | block ใหม่ต่อจาก paragraph โดยไม่เว้นบรรทัด | ต้องเว้นบรรทัด | ขึ้น block ใหม่ได้ทันที แต่บรรทัดเยื้องยังผิดเสมอ | <code>para\n-␠item</code> (soul) → ACCEPT<br><code>para\n#␠H</code> (soul) → ACCEPT<br><code>para\n␠␠␠␠x</code> (soul) → INDENTATION 2 |

ตารางต่อไปนี้เรียก `renderRulesSoulSafe` โดย title เป็น `#␠Test␠title`, role เป็น `##␠Test␠role` และบรรทัดแรกของ work คือบรรทัด 8

| ID | ที่ | อ่านแบบที่หนึ่ง | อ่านแบบที่สอง (ใช้แบบนี้) | input → ผลที่ 63d5d72 ซึ่งเท่ากับที่ต้องได้ |
|---|---|---|---|---|
| A31 | ลำดับ `OPEN_RULE` ระหว่างแหล่ง | template → group → private เหมือน Markdown | private → template → group ตาม catalog | work <code>OPEN:␠p</code>; template <code>#␠Department\n\nOPEN:␠t\n</code> → OPEN_RULE line 8 private Markdown |
| A32 | `OPEN_RULE` กับ token คนละแหล่ง | ตรวจทั้งสองอย่างทีละแหล่ง | ตรวจ OPEN ครบทุกแหล่งก่อน token | work <code>&#96;&lt;X&gt;&#96;</code>; เติมท้าย group 1 <code>\nOPEN:␠t\n</code> → OPEN_RULE line 6 group 1 |
| A33 | OPEN ใน fence หรือ item | ใน code ไม่นับ | นับทุกบรรทัด ไม่แยกพิมพ์เล็กใหญ่ เพราะเป็น content policy | work <code>&#96;&#96;&#96;\n-␠open␠:␠x\n&#96;&#96;&#96;</code> → OPEN_RULE line 9 private Markdown |
| A34 | `<…>` ที่ไม่รู้จัก | `PLACEHOLDER_UNRESOLVED` ทุกที่ | นอก span เป็น `HTML_OR_ANGLE` (A21) ใน span เป็น `PLACEHOLDER_UNRESOLVED` ที่มี `line` แต่ไม่มี `diagnostic` | work <code>&#96;&lt;X&gt;&#96;</code> → PLACEHOLDER_UNRESOLVED line 8 `<X>` |
| A35 | Markdown ผิดหลายแหล่ง | private ก่อน | template → group → private | work <code>&#91;x]</code>; template <code>#␠Department\n\n&#91;x]\n</code> → RULE_SCHEMA_INVALID LINK_SYNTAX 3 template |
| A36 | หัวข้อแรกไม่ตรง catalog และ grammar ผิดที่บรรทัดหลัง | บรรทัด 1 ก่อน | grammar ทั้งไฟล์ก่อน แล้วเทียบชื่อกับ catalog แล้วจึง digest | group 1 ทั้งไฟล์ <code>###␠Wrong\n\n&lt;p&gt;\n</code> → RULE_SCHEMA_INVALID HTML_OR_ANGLE 3 group:1 |
| A37 | หัวข้อแรกไม่ตรง catalog และ digest ไม่ตรง | `RULE_DIGEST_MISMATCH` | `HEADING_POSITION` 1 | group 1 ทั้งไฟล์ <code>###␠Wrong\n</code> → RULE_SCHEMA_INVALID HEADING_POSITION 1 group:1 |

จุดที่ไม่ต้องมี test ใหม่

| ที่ | อ่านได้สองแบบ | วันนี้ | ตัดสิน | แก้โค้ด |
|---|---|---|---|---|
| source ของ diagnostic ฝั่ง store | `template` เหมือน renderer หรือ `template:<id>` | store ใช้ `template:<id>`, `group:<id>` และ `markdown` สำหรับ `canonicalizeMarkdown`; renderer ใช้ `template`, `group:<id>`, `private`, `soul` | คงตามวันนี้ ผู้ตรวจรับแล้ว | ไม่ |
| SOUL ไม่ canonical ตอนเรียก validator | ไม่ระบุ line | `FINAL_HEADINGS` บรรทัด 1 หลัง grammar ผ่าน | คงตามวันนี้ | ไม่ |
| Group 8 ซ้ำพร้อมหัวข้ออื่นหาย | ตรวจลำดับก่อนหรือ Group 8 ก่อน | Group 8 ก่อน ชี้ตัวแรกที่ไม่อยู่บรรทัดที่คาด | คงตามวันนี้ | ไม่ |
| EOF ของ SOUL ที่เป็น `\n` | 1 หรือ 2 | 1 | 2 ตาม R8.1 (E51) | ใช่ รวมในขั้น 2 |
| นับ role ตามข้อความอย่างเดียวหรือตามระดับและ source | นับทุก source หรือเฉพาะ template/group | นับทุก source | ตาม R8.2 | ใช่ ขั้น 2 |
| เส้นคั่นที่เว้นไม่เท่ากัน | เว้นเท่ากันเท่านั้นหรือกี่ช่องก็ได้ | บางรูปหลุดไป `LIST_SYNTAX` | ตาม R8.3 | ใช่ ขั้น 1 |

### R8.5 ขั้นตอนสำหรับผู้ build

แก้ได้เฉพาะ `src/oabc-rules-store.ts`, `src/oabc-rules-render.ts`, `src/oabc-rules-store.test.ts`, `src/oabc-rules-render.test.ts`, `docs/handbook/architecture.md` และ `docs/handbook/known-issues.md` ทำตามลำดับและคัดลอกโค้ดตรงตัว

**ขั้น 1 · `src/oabc-rules-store.ts`**

1. ลบ `countPhysicalLinesString` และ `countPhysicalLinesBytes` ทั้งสองฟังก์ชัน วาง `markdownEofLine` จาก R8.1 แทนที่ตำแหน่งเดิม
2. ใน `transportMarkdown` เปลี่ยน `eofLine = countPhysicalLinesString(text) + 1;` และ `eofLine = countPhysicalLinesBytes(bytes) + 1;` เป็น `eofLine = markdownEofLine(input);` ทั้งสองจุด
3. ใน `scanCanonicalMarkdown` เปลี่ยน `physicalEofLine ?? lines.length + 1` เป็น `physicalEofLine ?? markdownEofLine(canonical)`
4. แทน `isRow7ThematicBreak` ทั้งฟังก์ชันด้วย

````ts
function isRow7ThematicBreak(line: string): boolean {
  if (!isThematicBreakPattern(line)) return false;
  // `- ---` family: an item marker followed by a dash, with two adjacent dashes anywhere, is LIST_SYNTAX.
  return !(line.startsWith('- -') && line.includes('--'));
}
````

ห้ามแก้ `isThematicBreakPattern`, `textStartsWithBlockMarker` และลำดับการเรียกใน loop ทั้งสองชุด

**ขั้น 2 · `src/oabc-rules-render.ts`**

1. เพิ่ม `markdownEofLine,` ใน import จาก `./oabc-rules-store` ต่อจาก `computeSourceRevision,`
2. ลบฟังก์ชัน `eofLineOf` แล้วใน `validateFinalRenderedSoul` เปลี่ยน `eofLineOf(canonicalSoul)` เป็น `markdownEofLine(canonicalSoul)`
3. ในฟังก์ชันเดียวกัน ลบตั้งแต่บรรทัด `const protectedHeadings = [` จนถึงก่อนบรรทัด `if (actual.filter((heading) => heading.level === 1).length !== 1) {` (รวมตัวแปร `expectedRoleHeading` และ `roleMatches`) แล้ววางแทนด้วย

````ts
  // Only template/group headings are barred from repeating the role text, at any level.
  // The sequence check above already proved that actual[index] matches expectedHeadings[index].
  const repeatedRole = actual.find((heading, index) => {
    const { source } = expectedHeadings[index];
    return heading.text === roleHeading.text && (source === 'template' || source.startsWith('group:'));
  });
  if (repeatedRole) {
    throw finalHeadingsError(repeatedRole.line, 'rendered SOUL repeats the protected role heading');
  }
  // Each protected heading is counted by exact (level, text), from every source.
  const protectedHeadings = [
    PATHS_FIRST_HEADING,
    roleHeading,
    HOW_I_WORK_FIRST_HEADING,
    NEVER_FIRST_HEADING,
  ];
  for (const protectedHeading of protectedHeadings) {
    const matches = actual.filter(
      (heading) => heading.level === protectedHeading.level && heading.text === protectedHeading.text,
    );
    if (matches.length === 0) {
      throw finalHeadingsError(eofLine, 'rendered SOUL is missing a protected heading');
    }
    if (matches.length > 1) {
      throw finalHeadingsError(matches[1].line, 'rendered SOUL contains a duplicate protected heading');
    }
  }
````

**ขั้น 3 · แก้ test เดิม**

1. ใน `src/oabc-rules-store.test.ts` แทน test `2A store: missing-delimiter EOF counts trailing blank lines for strings and bytes` ทั้งตัวด้วย

````ts
test('2A store: missing-delimiter EOF is the line after the last real line for strings and bytes', () => {
  const draft = '<!-- oabc:title -->\n# Three lines\n\n';
  assertMarkdownError(() => scanRulesMarkdown(draft, 'private'), 'DELIMITER', 4);
  assertMarkdownError(() => scanRulesMarkdown(Buffer.from(draft, 'utf8'), 'private'), 'DELIMITER', 4);

  const crlfDraft = '<!-- oabc:title -->\r\n# Three lines\r\n\r\n';
  assertMarkdownError(() => scanRulesMarkdown(crlfDraft, 'private'), 'DELIMITER', 4);
  assertMarkdownError(() => scanRulesMarkdown(Buffer.from(crlfDraft, 'utf8'), 'private'), 'DELIMITER', 4);
});
````

2. ใน `src/oabc-rules-render.test.ts` แทนฟังก์ชัน `eofLineOfText` ทั้งตัวด้วยโค้ดนี้ บรรทัดที่เรียก helper ไม่ต้องแก้

````ts
function eofLineOfText(text: string): number {
  const body = text.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  if (body === '') return 1;
  return body.split('\n').length + (body.endsWith('\n') ? 0 : 1);
}
````

**ขั้น 4 · เพิ่ม test ใน store** เพิ่ม `markdownEofLine,` และ `type RulesMarkdownKind,` ใน import จาก `./oabc-rules-store` ของ `src/oabc-rules-store.test.ts` แล้ววางโค้ดนี้ท้ายไฟล์

````ts
/** Visible-space notation of the R8 tables in docs/design/oabc-2a-private-markdown-grammar.md. */
const r8 = (text: string): string => text.replace(/␠/g, ' ');

function r8Scan(input: string | Uint8Array, kind: RulesMarkdownKind): string {
  try {
    const scan = scanRulesMarkdown(input, kind);
    return `ACCEPT ${scan.firstBlock}/${scan.lastBlock}`;
  } catch (error) {
    if (!(error instanceof RulesMarkdownError)) throw error;
    return `${error.reason} ${error.line}`;
  }
}

const R8_EOF_DIRECT: ReadonlyArray<readonly [string, string, number]> = [
  ['E01', '', 1],
  ['E02', 'a', 2],
  ['E03', 'a\n', 2],
  ['E04', 'a\n\n', 3],
  ['E05', 'a\n\n\n', 4],
  ['E06', '\n', 2],
  ['E07', '\n\n\n', 4],
  ['E08', 'a\nb', 3],
  ['E09', 'a\nb\n', 3],
  ['E10', 'a\n␠␠\n', 3],
  ['E11', 'a\n␠␠', 3],
  ['E12', '\ufeff', 1],
  ['E13', '\ufeffa', 2],
  ['E14', '\ufeffa\n', 2],
  ['E15', '\ufeff\n', 2],
  ['E16', '\ufeffa\n\n\n', 4],
];
for (const [id, lf, expected] of R8_EOF_DIRECT) {
  test(`2A R8 ${id}: markdownEofLine`, () => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = r8(lf).replace(/\n/g, newline);
      assert.equal(markdownEofLine(text), expected);
      assert.equal(markdownEofLine(Buffer.from(text, 'utf8')), expected);
    }
  });
}

const R8_EOF_MIXED: ReadonlyArray<readonly [string, string, number]> = [
  ['E41', 'a\r\n\rb\n', 4],
  ['E42', 'a\n\r', 3],
  ['E43', 'a\r\r\n', 3],
  ['E44', 'a\r\n\n', 3],
];
for (const [id, text, expected] of R8_EOF_MIXED) {
  test(`2A R8 ${id}: markdownEofLine with mixed line endings`, () => {
    assert.equal(markdownEofLine(text), expected);
    assert.equal(markdownEofLine(Buffer.from(text, 'utf8')), expected);
  });
}

const R8_EOF_PRIVATE: ReadonlyArray<readonly [string, string, number]> = [
  ['E21', '', 1],
  ['E22', '\n', 2],
  ['E23', '\n\n\n', 4],
  ['E24', '⟦title⟧', 2],
  ['E25', '⟦title⟧\n', 2],
  ['E26', '⟦title⟧\n#␠T', 3],
  ['E27', '⟦title⟧\n#␠T\n', 3],
  ['E28', '⟦title⟧\n#␠T\n\n', 4],
  ['E29', '⟦title⟧\n#␠T\n\n\n', 5],
  ['E30', '⟦title⟧\n#␠T\n␠␠\n', 4],
  ['E31', '\ufeff⟦title⟧\n#␠T', 3],
  ['E32', '\ufeff⟦title⟧\n#␠T\n', 3],
  ['E33', '\ufeff⟦title⟧\n#␠T\n\n\n', 5],
  ['E34', '\ufeff', 1],
  ['E35', '\ufeff\n\n\n', 4],
];
for (const [id, lf, expected] of R8_EOF_PRIVATE) {
  test(`2A R8 ${id}: missing delimiter points at EOF`, () => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = r8(lf).replace('⟦title⟧', '<!-- oabc:title -->').replace(/\n/g, newline);
      assert.equal(r8Scan(text, 'private'), `DELIMITER ${expected}`);
      assert.equal(r8Scan(Buffer.from(text, 'utf8'), 'private'), `DELIMITER ${expected}`);
    }
  });
}

const R8_MARKER_LINES: ReadonlyArray<readonly [string, string, string]> = [
  ['T01', '-␠-␠-', 'THEMATIC_BREAK'],
  ['T02', '-␠-␠␠-', 'THEMATIC_BREAK'],
  ['T03', '-␠-␠␠␠-␠-', 'THEMATIC_BREAK'],
  ['T04', '-␠-␠-␠␠-', 'THEMATIC_BREAK'],
  ['T05', '-␠␠-␠-', 'THEMATIC_BREAK'],
  ['T06', '-␠␠-␠␠-', 'THEMATIC_BREAK'],
  ['T07', '-␠␠␠␠-␠␠␠␠-', 'THEMATIC_BREAK'],
  ['T08', '-␠---', 'LIST_SYNTAX'],
  ['T09', '-␠--', 'LIST_SYNTAX'],
  ['T10', '-␠--␠-', 'LIST_SYNTAX'],
  ['T11', '-␠-␠--', 'LIST_SYNTAX'],
  ['T12', '-␠-␠␠--', 'LIST_SYNTAX'],
  ['T13', '-␠␠---', 'THEMATIC_BREAK'],
  ['T14', '-␠␠-␠--', 'THEMATIC_BREAK'],
  ['T15', '--␠-', 'THEMATIC_BREAK'],
  ['T16', '---␠-', 'THEMATIC_BREAK'],
  ['T17', '---', 'THEMATIC_BREAK'],
  ['T18', '----', 'THEMATIC_BREAK'],
  ['T19', '--', 'SETEXT_OR_EMPTY_LIST'],
  ['T20', '-', 'LIST_SYNTAX'],
  ['T21', '-␠-', 'LIST_SYNTAX'],
  ['T22', '-␠␠-', 'LIST_SYNTAX'],
  ['T23', '-␠-␠texto', 'LIST_SYNTAX'],
  ['T24', '*␠*␠*', 'ACCEPT break'],
  ['T25', '*␠*␠␠*', 'THEMATIC_BREAK'],
  ['T26', '*␠␠*␠*', 'THEMATIC_BREAK'],
  ['T27', '*␠␠*␠␠*', 'THEMATIC_BREAK'],
  ['T28', '*␠*␠*␠*', 'THEMATIC_BREAK'],
  ['T29', '***', 'THEMATIC_BREAK'],
  ['T30', '**␠*', 'THEMATIC_BREAK'],
  ['T31', '*␠***', 'THEMATIC_BREAK'],
  ['T32', '*␠**', 'THEMATIC_BREAK'],
  ['T33', '**', 'ACCEPT paragraph'],
  ['T34', '*', 'LIST_SYNTAX'],
  ['T35', '*␠*', 'LIST_SYNTAX'],
  ['T36', '*␠*␠texto', 'LIST_SYNTAX'],
  ['T37', '_␠_␠_', 'THEMATIC_BREAK'],
  ['T38', '_␠␠_␠_', 'THEMATIC_BREAK'],
  ['T39', '_␠_␠␠_', 'THEMATIC_BREAK'],
  ['T40', '___', 'THEMATIC_BREAK'],
  ['T41', '__␠_', 'THEMATIC_BREAK'],
  ['T42', '_␠___', 'THEMATIC_BREAK'],
  ['T43', '__', 'ACCEPT paragraph'],
  ['T44', '_', 'ACCEPT paragraph'],
  ['T45', '_␠_', 'ACCEPT paragraph'],
  ['T46', '-␠*␠-', 'LIST_SYNTAX'],
  ['T47', '*␠-␠*', 'LIST_SYNTAX'],
  ['T48', '_␠-␠_', 'ACCEPT paragraph'],
  ['T49', '-␠_␠-', 'ACCEPT list'],
  ['T50', '-␠_␠_␠_', 'LIST_SYNTAX'],
  ['T51', '-␠*␠*␠*', 'LIST_SYNTAX'],
  ['T52', '-␠***', 'LIST_SYNTAX'],
  ['T53', '--␠*', 'ACCEPT paragraph'],
  ['T54', '-*-', 'ACCEPT paragraph'],
  ['T55', '===', 'SETEXT_OR_EMPTY_LIST'],
  ['T56', '=', 'SETEXT_OR_EMPTY_LIST'],
  ['T57', '=␠=', 'ACCEPT paragraph'],
  ['T58', '-␠=', 'LIST_SYNTAX'],
  ['T59', '-␠=␠=', 'ACCEPT list'],
];
for (const [id, visible, expected] of R8_MARKER_LINES) {
  test(`2A R8 ${id}: marker line ${visible}`, () => {
    const line = r8(visible);
    const block = expected.startsWith('ACCEPT ') ? expected.slice('ACCEPT '.length) : null;
    const result = block === null ? `${expected} 1` : `ACCEPT ${block}/${block}`;
    for (const trailing of ['', ' ', '  ']) assert.equal(r8Scan(line + trailing, 'soul'), result);
    for (const leading of [' ', '  ', '   ', '    ']) {
      assert.equal(r8Scan(leading + line, 'soul'), 'INDENTATION 1');
    }
    assert.equal(r8Scan(['```', line, '```'].join('\n'), 'soul'), 'ACCEPT fence/fence');
  });
}

const R8_MARKER_DOCUMENTS: ReadonlyArray<readonly [string, string, string]> = [
  ['T71', 'Title\n---', 'THEMATIC_BREAK 2'],
  ['T72', 'Title\n--', 'SETEXT_OR_EMPTY_LIST 2'],
  ['T73', 'Title\n===', 'SETEXT_OR_EMPTY_LIST 2'],
  ['T74', '-␠a\n-␠-␠␠-', 'THEMATIC_BREAK 2'],
  ['T75', '-␠a\n*␠*␠*\n-␠b', 'ACCEPT list/list'],
  ['T76', '-␠-␠-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['T77', '*␠*␠*␠##␠A', 'HEADING_IN_CONTAINER 1'],
  ['T78', '␠-␠-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['T79', '```\n-␠-␠␠-\n␠␠␠␠-␠---\n```', 'ACCEPT fence/fence'],
  ['T80', '-␠-␠␠-\n```\nx', 'THEMATIC_BREAK 1'],
];
for (const [id, visible, expected] of R8_MARKER_DOCUMENTS) {
  test(`2A R8 ${id}: marker lines in a document`, () => {
    assert.equal(r8Scan(r8(visible), 'soul'), expected);
  });
}

// 'ACCEPT' rows only assert that the scan succeeds.
const R8_READINGS: ReadonlyArray<readonly [string, RulesMarkdownKind, string, string]> = [
  ['A01', 'soul', '\\`x', 'ACCEPT'],
  ['A01', 'soul', '\\`a`', 'INLINE_CODE 1'],
  ['A01', 'soul', '\\\\`a`', 'ACCEPT'],
  ['A01', 'soul', '\\`<b>\\`', 'HTML_OR_ANGLE 1'],
  ['A02', 'soul', '\\[x]', 'LINK_SYNTAX 1'],
  ['A02', 'soul', '\\<b>', 'HTML_OR_ANGLE 1'],
  ['A02', 'soul', '&lt;b&#91;', 'ACCEPT'],
  ['A03', 'soul', '`a``b`', 'ACCEPT'],
  ['A03', 'soul', '``', 'INLINE_CODE 1'],
  ['A03', 'soul', '`␠`', 'ACCEPT'],
  ['A03', 'soul', '-␠``x``', 'INLINE_CODE 1'],
  ['A04', 'soul', '-␠#tag', 'ACCEPT'],
  ['A04', 'soul', '-␠#', 'HEADING_IN_CONTAINER 1'],
  ['A04', 'soul', '-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['A04', 'soul', '#tag', 'HEADING_SYNTAX 1'],
  ['A05', 'soul', '-␠item\n[x]', 'LIST_CONTINUATION 2'],
  ['A05', 'soul', '-␠item\n|␠a␠|', 'LIST_CONTINUATION 2'],
  ['A05', 'soul', '-␠item\n#␠H', 'ACCEPT'],
  ['A05', 'soul', '-␠item\n```\nx\n```', 'ACCEPT'],
  ['A05', 'soul', '-␠a\n\n\n-␠b', 'ACCEPT'],
  ['A06', 'soul', '>##␠A', 'HEADING_IN_CONTAINER 1'],
  ['A06', 'soul', '>##A', 'QUOTE 1'],
  ['A06', 'soul', '>', 'QUOTE 1'],
  ['A07', 'soul', '\u00a0-␠x', 'ACCEPT'],
  ['A07', 'soul', '-\u00a0x', 'ACCEPT'],
  ['A07', 'soul', '##␠\u00a0A', 'ACCEPT'],
  ['A07', 'soul', '\u3000x', 'ACCEPT'],
  ['A08', 'soul', '##␠A␠␠B', 'ACCEPT'],
  ['A08', 'soul', '##␠␠A', 'HEADING_SYNTAX 1'],
  ['A08', 'soul', '##␠A␠␠', 'ACCEPT'],
  ['A09', 'soul', '0)␠x', 'LIST_SYNTAX 1'],
  ['A09', 'soul', '1.', 'LIST_SYNTAX 1'],
  ['A09', 'soul', '1.x', 'ACCEPT'],
  ['A09', 'soul', '1234567890.␠x', 'ACCEPT'],
  ['A10', 'soul', '```\n~~~\n```', 'ACCEPT'],
  ['A10', 'soul', '~~', 'ACCEPT'],
  ['A10', 'soul', '~~~~', 'FENCE_SYNTAX 1'],
  ['A10', 'soul', '```\nx\n```␠␠', 'ACCEPT'],
  ['A10', 'soul', '```\n␠␠␠␠````\n```', 'ACCEPT'],
  ['A10', 'soul', '```\n```x\n```', 'FENCE_SYNTAX 2'],
  ['A11', 'private', '<!--␠oabc:title␠-->\n#␠T\n```\n<!--␠oabc:never␠-->', 'FENCE_UNCLOSED 3'],
  ['A11', 'private', '<!--␠oabc:title␠-->\n#␠T\n```\n<!--␠oabc:nevr␠-->', 'DELIMITER 4'],
  ['A11', 'soul', '```\n<!--␠oabc:title␠-->\n```', 'DELIMITER 2'],
  ['A11', 'template', '#␠D\n```\n<!--␠oabc:title␠-->\n```', 'DELIMITER 3'],
  ['A11', 'soul', 'x␠<!--␠oabc:title␠-->', 'DELIMITER 1'],
  ['A12', 'private', '␠<!--␠oabc:title␠-->', 'DELIMITER 1'],
  ['A12', 'private', '␠␠␠␠x', 'DELIMITER 1'],
  ['A12', 'private', '\n[x]\n<!--␠oabc:title␠-->', 'DELIMITER 2'],
  ['A13', 'private', '<!--␠oabc:title␠-->\ntext', 'DELIMITER 3'],
  ['A13', 'private', '<!--␠oabc:title␠-->\n<!--␠oabc:preface␠-->', 'HEADING_POSITION 1'],
  ['A13', 'private', '<!--␠oabc:title␠-->\n<!--␠oabc:never␠-->', 'DELIMITER 2'],
  ['A14', 'private', '<!--␠oabc:title␠-->\ntext\n#␠T', 'HEADING_POSITION 3'],
  ['A14', 'private', '<!--␠oabc:title␠-->\ntext\n<!--␠oabc:preface␠-->', 'HEADING_POSITION 1'],
  ['A14', 'private', '<!--␠oabc:title␠-->\n[x]\n#␠T', 'LINK_SYNTAX 2'],
  ['A15', 'private', '<!--␠oabc:title␠-->\n#␠T\n#U', 'HEADING_SYNTAX 3'],
  ['A15', 'private', '<!--␠oabc:title␠-->\n#␠T\n#␠U', 'HEADING_POSITION 3'],
  ['A16', 'template', '', 'HEADING_POSITION 1'],
  ['A16', 'template', '\n#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '␠#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '[x]\n#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '#D', 'HEADING_SYNTAX 1'],
  ['A16', 'template', '##␠D', 'HEADING_POSITION 1'],
  ['A17', 'group', '###␠G\n#####␠I\n####␠J', 'ACCEPT'],
  ['A17', 'group', '###␠G\n###␠H', 'HEADING_POSITION 2'],
  ['A17', 'template', '#␠D\n######␠x\n##␠y', 'ACCEPT'],
  ['A18', 'soul', '##␠How␠I␠work\n#␠A\n#␠B', 'ACCEPT'],
  ['A18', 'soul', '', 'ACCEPT'],
  ['A18', 'soul', '\n', 'ACCEPT'],
  ['A19', 'soul', 'a\tb\u0000', 'TAB 1'],
  ['A19', 'soul', 'a\u0000\tb', 'CONTROL 1'],
  ['A19', 'soul', 'a\tb\ud800', 'ENCODING 1'],
  ['A19', 'soul', '<div>\n\t', 'TAB 2'],
  ['A19', 'soul', 'a\u0085b', 'CONTROL 1'],
  ['A20', 'soul', 'x'.repeat(1048575), 'ACCEPT'],
  ['A20', 'soul', 'x'.repeat(1048576), 'BYTE_LIMIT 1'],
  ['A20', 'soul', 'x'.repeat(1048575) + '\n', 'ACCEPT'],
  ['A20', 'soul', 'x'.repeat(1048575) + '\r\n', 'BYTE_LIMIT 1'],
  ['A21', 'soul', '<ORCA_JOBS_DIR>', 'ACCEPT'],
  ['A21', 'soul', '<ORCA_LAUNCHER_PATH>', 'HTML_OR_ANGLE 1'],
  ['A21', 'soul', '<round>', 'HTML_OR_ANGLE 1'],
  ['A21', 'soul', '`<ORCA_LAUNCHER_PATH>`', 'ACCEPT'],
  ['A22', 'soul', 'para\n-␠item', 'ACCEPT'],
  ['A22', 'soul', 'para\n#␠H', 'ACCEPT'],
  ['A22', 'soul', 'para\n␠␠␠␠x', 'INDENTATION 2'],
];
for (const [index, [id, kind, visible, expected]] of R8_READINGS.entries()) {
  test(`2A R8 ${id} (${index + 1}): fixed reading`, () => {
    const actual = r8Scan(r8(visible), kind);
    assert.equal(expected === 'ACCEPT' ? actual.split(' ')[0] : actual, expected);
  });
}
````

**ขั้น 5 · เพิ่ม test ใน render** ที่ `src/oabc-rules-render.test.ts` เพิ่ม `type RulesRenderSource,` ใน import จาก `./oabc-rules-render` และ `type LoadedRulesStore,` ใน import จาก `./oabc-rules-store` แล้ววางโค้ดนี้ท้ายไฟล์

````ts
/** Visible-space notation of the R8 tables in docs/design/oabc-2a-private-markdown-grammar.md. */
const r8 = (text: string): string => text.replace(/␠/g, ' ');

type R8Template = string | { custom: string } | null;

function r8Store(template: R8Template, group1Tail: string | null): { store: LoadedRulesStore; templateId: string } {
  const store = structuredClone(loadPackagedDefaults());
  const digest = (text: string): string => sha256HexBytes(Buffer.from(text, 'utf8'));
  const department = store.catalog.templates.find((entry) => entry.id === 'department')!;
  let templateId = 'department';
  if (typeof template === 'string') {
    store.templates.department = r8(template);
    department.sha256 = digest(store.templates.department);
  } else if (template !== null) {
    templateId = 'custom';
    store.templates.custom = r8(template.custom);
    store.catalog.templates = [
      ...store.catalog.templates,
      { ...department, id: 'custom', sha256: digest(store.templates.custom) },
    ];
  }
  if (group1Tail !== null) {
    store.groups['1'] = `${store.groups['1']}\n${r8(group1Tail)}\n`;
    store.catalog.groups = store.catalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: digest(store.groups['1']) } : group);
  }
  return { store, templateId };
}

function r8Render(overrides: Partial<RenderRulesInput>): string {
  const result = renderRulesSoulSafe(renderInput(overrides));
  if (result.ok) return 'ok';
  assert.equal('result' in result, false);
  if (result.diagnostic) {
    const { reason, line, source } = result.diagnostic;
    return `${result.code} ${reason} ${line} ${source}`;
  }
  return `${result.code} line ${result.line} ${result.detail}`;
}

// [id, title, role, template (null = default), text appended to group 1, expected]
const R8_ROLE_ROWS: ReadonlyArray<readonly [string, string, string, R8Template, string | null, string]> = [
  ['S01', '#␠Thursday', '##␠Thursday', null, null, 'ok'],
  ['S02', '#␠Thursday\n\nThursday', '##␠Thursday', null, null, 'ok'],
  ['S03', '#␠thursday', '##␠Thursday', null, null, 'ok'],
  ['S04', '#␠Test␠title', '##␠Thursday', '#␠Department\n\n##␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S05', '#␠Test␠title', '##␠Thursday', '#␠Department\n\n###␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S06', '#␠Test␠title', '##␠Thursday', '#␠Department\n\n######␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S07', '#␠Thursday', '##␠Thursday', '#␠Department\n\n###␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S08', '#␠Thursday', '##␠Thursday', '#␠Department\n\n##␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S09', '#␠Test␠title', '##␠Thursday', null, '####␠Thursday', 'RULE_SCHEMA_INVALID FINAL_HEADINGS 23 soul'],
  ['S10', '#␠Thursday', '##␠Thursday', null, '####␠Thursday', 'RULE_SCHEMA_INVALID FINAL_HEADINGS 23 soul'],
  ['S11', '#␠Test␠title', '##␠Quota␠checks', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 18 soul'],
  ['S12', '#␠Quota␠checks', '##␠Test␠role', null, null, 'ok'],
  ['S13', '#␠Test␠title', '##␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 91 soul'],
  ['S14', '#␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)', '##␠Safe␠deletion␠(owner␠rule,␠2026-12-17,␠permanent)', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 91 soul'],
  ['S15', '#␠Test␠title', '##␠Test␠role', '#␠Department\n\n##␠Test␠title\n', null, 'ok'],
  ['S16', '#␠Test␠title', '##␠Test␠role', null, '####␠Test␠title', 'ok'],
  ['S17', '#␠Test␠title', '##␠Thursday', '#␠Department\n\n###␠thursday\n', null, 'ok'],
  ['S18', '#␠Test␠title', '##␠Department', null, null, 'ok'],
  ['S19', '#␠Test␠title', '##␠Thursday', { custom: '#␠Thursday\n\nBody.\n' }, null, 'ok'],
  ['S20', '#␠Test␠title', '##␠Test␠role', { custom: '#␠How␠I␠work\n\nBody.\n' }, null, 'ok'],
  ['S21', '#␠Paths␠(b)', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S22', '#␠How␠I␠work', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S23', '#␠Never␠(a/b)', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S24', '#␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S25', '#␠Paths', '##␠Test␠role', null, null, 'ok'],
  ['S26', '#␠Never', '##␠Test␠role', null, null, 'ok'],
  ['S27', '#␠Test␠title', '##␠Paths␠(b)', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S28', '#␠Test␠title', '##␠How␠I␠work', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S29', '#␠Test␠title', '##␠Never␠(a/b)', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S30', '#␠Test␠title', '##␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S31', '#␠Test␠title', '##␠Paths', null, null, 'ok'],
  ['S32', '#␠Test␠title', '##␠Test␠role', '#␠Department\n\n##␠Paths␠(b)\n', null, 'RULE_SCHEMA_INVALID HEADING_POSITION 3 template'],
  ['S33', '#␠Test␠title', '##␠Test␠role', '#␠Department\n\n###␠How␠I␠work\n', null, 'RULE_SCHEMA_INVALID HEADING_POSITION 3 template'],
  ['S34', '#␠Test␠title', '##␠Test␠role', null, '####␠Never␠(a/b)', 'RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1'],
  ['S35', '#␠Test␠title', '##␠Test␠role', null, '####␠Cleanup␠after␠every␠job␠(owner␠rule,␠2026-11-30,␠permanent)', 'RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1'],
];
for (const [id, title, role, template, group1Tail, expected] of R8_ROLE_ROWS) {
  test(`2A R8 ${id}: title, role, template and group heading text`, () => {
    const { store, templateId } = r8Store(template, group1Tail);
    const privateMarkdown = makePrivate({ title: r8(title), role: r8(role) });
    assert.equal(r8Render({ store, templateId, privateMarkdown }), expected);
  });
}

type R8Heading = readonly [level: number, text: string, source?: RulesRenderSource];
const R8_G8 = GROUP8_EXACT_HEADING.slice(3);
const R8_FINAL_ROWS: ReadonlyArray<readonly [string, readonly R8Heading[], string]> = [
  ['F01', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F02', [
    [1, 'Role', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F03', [
    [1, 'Paths (b)', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F04', [
    [1, 'Title', 'private'],
    [3, 'Role', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['F05', [
    [1, 'Title', 'private'],
    [2, 'Role', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['F06', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [4, 'Role', 'group:1'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul'],
  ['F07', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
    [3, 'Role', 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 13 soul'],
  ['F08', [
    [1, 'Title', 'private'],
    [3, 'Role'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F09', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'Role'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 7 soul'],
  ['F10', [
    [1, 'Title', 'private'],
    [2, 'How I work', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul'],
  ['F11', [
    [1, 'Title', 'private'],
    [3, 'How I work', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F12', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Other', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 12 soul'],
];
for (const [id, headings, expected] of R8_FINAL_ROWS) {
  test(`2A R8 ${id}: final validator counts protected headings by level, text and source`, () => {
    const lines = headings.map(([level, text]) => `${'#'.repeat(level)} ${text}`);
    const group8Index = headings.findIndex((heading) => heading[2] === 'group:8');
    let actual = 'ok';
    try {
      validateRenderedRulesSoul(`${lines.join('\n\n')}\n`, {
        expectedHeadings: headings.map(([level, text, source], index) => ({
          level, text, line: index * 2 + 1, ...(source === undefined ? {} : { source }),
        })),
        roleHeading: { level: 2, text: 'Role' },
        group8Canonical: `${lines.slice(group8Index).join('\n\n')}\n`,
      });
    } catch (error) {
      if (!(error instanceof RulesRenderError) || !error.diagnostic) throw error;
      const { reason, line, source } = error.diagnostic;
      actual = `${error.code} ${reason} ${line} ${source}`;
    }
    assert.equal(actual, expected);
  });
}

test('2A R8 E51: renderer EOF of a SOUL that is one blank line is line 2', () => {
  assert.throws(
    () => validateRenderedRulesSoul('\n', {
      expectedHeadings: [],
      roleHeading: { level: 2, text: 'Role' },
      group8Canonical: `${GROUP8_EXACT_HEADING}\n`,
    }),
    (error: unknown) => error instanceof RulesRenderError
      && error.code === 'RULE_LOCKED_GROUP'
      && error.diagnostic?.reason === 'FINAL_GROUP8'
      && error.diagnostic.line === 2,
  );
});

interface R8ReadingSetup { work?: string; template?: string; group1Tail?: string; group1File?: string }
const R8_RENDER_READINGS: ReadonlyArray<readonly [string, R8ReadingSetup, string]> = [
  ['A31', { work: 'OPEN:␠p', template: '#␠Department\n\nOPEN:␠t\n' }, 'OPEN_RULE line 8 private Markdown'],
  ['A32', { work: '`<X>`', group1Tail: 'OPEN:␠t' }, 'OPEN_RULE line 6 group 1'],
  ['A33', { work: '```\n-␠open␠:␠x\n```' }, 'OPEN_RULE line 9 private Markdown'],
  ['A34', { work: '`<X>`' }, 'PLACEHOLDER_UNRESOLVED line 8 <X>'],
  ['A35', { work: '[x]', template: '#␠Department\n\n[x]\n' }, 'RULE_SCHEMA_INVALID LINK_SYNTAX 3 template'],
  ['A36', { group1File: '###␠Wrong\n\n<p>\n' }, 'RULE_SCHEMA_INVALID HTML_OR_ANGLE 3 group:1'],
  ['A37', { group1File: '###␠Wrong\n' }, 'RULE_SCHEMA_INVALID HEADING_POSITION 1 group:1'],
];
for (const [id, setup, expected] of R8_RENDER_READINGS) {
  test(`2A R8 ${id}: fixed render reading`, () => {
    const { store, templateId } = r8Store(setup.template ?? null, setup.group1Tail ?? null);
    if (setup.group1File !== undefined) store.groups['1'] = r8(setup.group1File);
    const privateMarkdown = makePrivate({ work: r8(setup.work ?? '') });
    assert.equal(r8Render({ store, templateId, privateMarkdown }), expected);
  });
}
````

**ขั้น 6 · เอกสาร** ใน commit เดียวกัน

1. `docs/handbook/architecture.md` แถว `src/oabc-rules-store.ts` เติมก่อน `Load/save ตรวจ Group 8`: ``EOF ของ marker ที่ขาดมาจาก `markdownEofLine(input)` (บรรทัดหลังบรรทัดสุดท้ายจริง, input ว่าง = 1) ซึ่ง renderer ใช้ร่วมกัน.``
2. `docs/handbook/known-issues.md` ต่อท้ายย่อหน้าแรกของหัวข้อ `## Item 339 (2A): private Markdown grammar and final-SOUL checks`: `Review round 8 (fixed): the missing-delimiter EOF line no longer counts the empty segment after a final line ending; a private H1 title may repeat the role text while template/group headings may not at any level; three or more single dashes with any spacing report THEMATIC_BREAK (two adjacent dashes after a leading "- -" stay LIST_SYNTAX).`
3. `README.md`, `.agents/skills/orca-console/SKILL.md` และดัชนี handbook ยังถูก ไม่ต้องแก้

**ขั้น 7 · คำสั่ง** รันจากราก repo ทุกคำสั่งต้องคืน 0

```powershell
npx tsc --noEmit
npm run build:test
node --test dist-test/oabc-rules-render.test.js dist-test/oabc-rules-store.test.js dist-test/oabc-rules-target.test.js
rg -n "countPhysicalLines|eofLineOf\(|roleMatches|expectedRoleHeading" src/oabc-rules-store.ts src/oabc-rules-render.ts
git diff --name-only 63d5d72
```

ข้อยกเว้นเดียวคือ `rg` ต้องไม่พบบรรทัดใดและคืน 1 จากนั้นรัน `cargo test` ใน `src-tauri` และ smoke test ตาม `AGENTS.md`

**เกณฑ์ผ่านสำหรับผู้ตรวจ**

1. ชุด render, store, target ได้ tests 330, pass 330, fail 0, skip 0 ซึ่งคือ 87 เดิมบวก 243 ใหม่
2. นำไฟล์ test ใหม่ทั้งสองไปวางบน source ของ 63d5d72 ในโฟลเดอร์ชั่วคราว แล้ว compile แบบยอมให้ type error (`markdownEofLine` ยังไม่มี) ต้องได้ tests 330, pass 284, fail 46 และรายการที่ fail ต้องตรงชุดนี้พอดี
   - test เดิมที่แก้ 2 ตัว: `2A row 6: …` และ `2A store: missing-delimiter EOF is the line after the last real line …`
   - E01–E16, E41–E44 (20 ตัว เพราะไม่มี export)
   - E22, E23, E25, E27, E28, E29, E30, E32, E33, E35 และ E51 (11 ตัว)
   - T02, T03, T04, T74, T80 (5 ตัว)
   - S01, S02, S07, S08, S10, S14 (6 ตัว) และ F02, F08 (2 ตัว)
3. Test 216+512 แบบ offline ผ่านโดยไม่แก้ค่าคาดหมาย และ corpus อ้างอิงยังได้ 728/728 ด้วยกฎเทียบเดิม
4. Draft ของบอททั้งเจ็ดชุดยัง scan ผ่านด้วย kind `soul`
5. `git diff --name-only 63d5d72` มีเฉพาะไฟล์ที่อนุญาตในส่วนนี้ และไฟล์ออกแบบนี้ถ้ารวมเข้ามาแล้ว รหัส error, ตัวคั่น list/list, pinned digest และ renderer schema 2 ไม่เปลี่ยน

**สิ่งที่ตรวจแล้วในงานออกแบบนี้** ใช้สำเนาชั่วคราวนอก repo ข้อ 1, 2 และ 4 ได้ผลตามที่เขียน test 216+512 แบบ offline ผ่านทั้งก่อนและหลังแก้ ยังไม่ได้สร้าง XML ของ corpus อ้างอิง 728 ไฟล์ใหม่ และยังไม่ได้รัน full suite, `cargo test` หรือ smoke test กับโค้ดที่แก้

## สิ่งที่ยังไม่พิสูจน์และสิ่งที่รอเจ้าของ

ยังไม่มี implementation ของ grammar นี้ ผลจาก corpus, ผลของ block boundaries ในตัวอ่านจริงของ Orca และพฤติกรรมหลัง publish อยู่ในรอบ build/review และ pilot ที่ได้รับอนุมัติ การอ่าน source, ตรวจรูปบรรทัดใน defaults/Saturday และผล review ที่อ้างจาก `RETURN-TO-DESIGN.md` ไม่ใช่ผลเทสต์ของ implementation ใหม่ ผู้ตรวจ pilot ต้องดู diff ของเส้นคั่นที่เพิ่มและยืนยัน mapping/signoff ตาม §12.3 ตามเดิม

การตรวจที่รันบน commit ฐาน: `npx tsc --noEmit` และ `npm run build:test` ผ่าน ชุด render/store/target ผ่าน 70 จาก 70 และ `cargo test --offline` ผ่าน 79 จาก 79 ส่วน `npm test` หยุดที่ production artifact verifier เพราะ `unexpected-file (oabc-rules-conflicts.js)` ซึ่งเกิดอยู่ที่ฐานนี้ ต้องสะสางเมื่อรวมชิ้น build กับขอบเขตเจ้าของ production artifact allowlist ก่อนยืนยัน full suite

การตัดสินใจเพิ่มจากเจ้าของสำหรับเอกสารนี้ — none

## บรรทัดแบบเดิมที่เอกสารนี้ใช้แทน

ใน `DESIGN.md` ใช้กฎในเอกสารนี้แทนส่วนตรวจ heading แบบกว้างที่ §12.2 บรรทัด 520 สำหรับ Markdown, กฎ bytes ของข้อความที่จะเข้า SOUL ที่บรรทัด 522–524, การตรวจ protected heading และรอยต่อที่บรรทัด 535–536 รวมทั้งค่า `rendererSchema:1` ที่บรรทัด 527 ข้อกำหนดผลประกอบที่บรรทัด 533–534 ยังใช้โดยเพิ่มรายการหัวข้อทั้งหมดตามเอกสารนี้ แถว 2A ของ §12.8 บรรทัด 722 ใช้ขอบเขตและเกณฑ์ผ่านของเอกสารนี้สำหรับ grammar/final verification ส่วน skill projection ใน §12.4 ใช้ตามเดิม เกณฑ์ protected headings ใน Saturday §D ข้อ 4 ให้อ่านเป็นการตรวจหัวข้อบน SOUL ทั้งไฟล์ตามแบบนี้ ไม่ใช้การตรวจแยกรายส่วนแทน

# หัวหน้าเว็บบนจอแคบ (โลโก้กับชื่อโปรแกรม)

ตอนนี้หน้าเว็บใช้แบบเดิม: โลโก้ชิดซ้าย ปุ่มแว่นขยายชิดขวา ไม่มีชื่อโปรแกรม เจ้าของลองสองแบบด้านล่างแล้วให้เก็บค่าไว้ และยกเลิกการแก้ อย่าใส่ชื่อเองถ้าเจ้าของไม่ได้ขอ

ทั้งสองแบบปรับลงตัวแล้ว สลับได้โดยเปลี่ยนสองที่: `topHtml` ใน `public/next/app.js` และกฎ `.top` ใน `public/next/style.css` (จนถึงก่อน `.top .g`) บนจอคอมไม่เกี่ยว

| แบบ | หน้าตา | สถานะ |
|---|---|---|
| กลางจอ | โลโก้กับชื่อสองบรรทัดเป็นชุดเดียวอยู่กลางจอ ชื่อสูงเท่าโลโก้ | เก็บไว้ ไม่ได้ใช้ |
| ขนานโลโก้ | โลโก้อยู่มุมซ้ายที่เดิม ชื่อบรรทัดเดียวในช่องว่าง | เก็บไว้ ไม่ได้ใช้ เจ้าของบอกว่าได้อย่างที่ต้องการ |

## ถ้าเจ้าของขอให้ชื่อ "ขนานกับโลโก้" "กึ่งกลางกับโลโก้" หรือ "สมดุลกับโลโก้"

หมายถึงแบบ **ขนานโลโก้** ใช้ค่าด้านล่างได้เลย ไม่ต้องลองทีละนิดใหม่:

- โลโก้ไม่ขยับ ไม่เปลี่ยนขนาด และไม่แตะส่วนอื่น
- ชื่อเป็นบรรทัดเดียว กึ่งกลางความสูงของวงโลโก้ (ห่างไม่เกิน 2px)
- เริ่มชิดโลโก้ (เห็นช่องว่างราว 14px) และจบตรงขอบขวาของจอดิจิตอล
- ขนาดตัวหนังสือตามความกว้างจอ ช่องไฟระหว่างคำยืดให้เต็มพอดี

ที่เคยลองแล้วไม่ใช่: ขยับโลโก้เข้ากลาง, ชื่อห่างจากโลโก้, ชื่อต่ำเสมอก้นโลโก้

```js
const topHtml = () => { const size = Math.max(12, Math.min(22, Math.floor((document.body.clientWidth - 90) / 15.7))); return `<a href="#home" aria-label="${tr('OABC หน้าหลัก')}">${MARK(1.25)}<span>${'Orca Agentic Bot Console'.split(' ').map((t) => PX(t, 'white', 1.25, 900, size, 700, 'shade')).join('')}</span></a>`; };
```

```css
.top{padding:12px 13px 0}.top a{display:flex;align-items:center;gap:7px;text-decoration:none}.top a span{flex:1;max-width:350px;display:flex;justify-content:space-between;align-items:center;position:relative;top:3px}
```

## แบบกลางจอ

ถ้าเจ้าของขอ "โลโก้กับชื่ออยู่ตรงกลาง" หมายถึงแบบนี้: โลโก้ขยับมากลางจอพร้อมชื่อ ชื่อสองบรรทัดกว้างเท่ากันและสูงเท่าโลโก้

```js
const topHtml = () => `<a href="#home" aria-label="${tr('OABC หน้าหลัก')}">${MARK(1.25)}<span>${[['Orca Agentic', 17], ['Bot Console', 18]].map(([t, size]) => PX(t, 'white', 1.5, VW() - 120, size, 700, 'shade')).join('')}</span></a>`;
```

```css
.top{display:flex;justify-content:center;padding:12px 18px 0}.top a{display:flex;align-items:center;gap:12px;text-decoration:none}.top a span{display:grid}.top a span>*+*{margin-top:-19.5px!important}
```

## แบบเดิม (ใช้อยู่ตอนนี้)

โลโก้ห่างขอบซ้าย 18px ปุ่มแว่นขยาย 48px (กว้างเท่าโลโก้ที่วาดจริง 47.5px) ห่างขอบขวา 18px เท่ากัน และกึ่งกลางความสูงของโลโก้ทั้งตัวรวมครีบ (บน 12 ล่าง 67 กลาง 39.5 ปุ่มอยู่ 16 ถึง 64) วัดจากพิกเซลที่วาดจริง ไม่ใช่จากกล่องของรูปหรือกลางวง เพราะจัดตามกลางวงแล้วเจ้าของเห็นว่าปุ่มต่ำ กดแล้วเปิดกล่องค้นหา (`find.js`)
ถ้าจะใช้สองแบบด้านบน ต้องเหลือที่ให้ปุ่มนี้ด้วย ค่าที่จดไว้ทำก่อนมีปุ่ม

```js
const topHtml = () => `<a href="#home" aria-label="${tr('OABC หน้าหลัก')}">${MARK(1.25)}</a><span class="g"></span><button type="button" class="btn sq" data-a="find" aria-label="${tr('ค้นหา')}">${I('find', 'ink')}</button>`;
```

```css
.top{display:flex;align-items:center;gap:10px;padding:12px 18px 0}.top a{margin-left:-5px}.top .sq{width:48px;height:48px;position:relative;top:-.75px}
```

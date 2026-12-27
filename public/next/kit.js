// ชุดวาดพิกเซล: ตัวหนังสือ ไอคอน หุ่นยนต์ โลโก้ และพื้นหลังแผงวงจร (ใช้คู่กับ art.js และ logo.js)
Object.assign(ST, {
minus:`
........
........
........
########
........
........
........`,
x:`
##....##
.##..##.
..####..
...##...
..####..
.##..##.
##....##`,
warn:`
...##...
..####..
..#..#..
.##..##.
.######.
###..###
########`,
ban:`
..####..
.#....#.
#....#.#
#...#..#
#.#....#
.#....#.
..####..`,
up2:`
......##
.....###
##..##.#
.####...
..##....
........
########`,
ask:`
..####..
.##..##.
.....##.
....##..
...##...
........
...##...`,
});
Object.assign(IC, {
sync:`
....#####...
..##.....#..
.#.......##.
.#......####
#...........
............
...........#
####......#.
.##.......#.
..#.....##..
...#####....
............`,
pc:`
############
#..........#
#..........#
#..........#
#..........#
#..........#
############
.....##.....
...######...
............`,
clock:`
...######...
..#......#..
.#...##...#.
.#...##...#.
.#...##...#.
.#...####.#.
.#........#.
.#........#.
..#......#..
...######...`,
paper:`
..#######...
..#.....##..
..#......#..
..#.####.#..
..#......#..
..#.####.#..
..#......#..
..#.###..#..
..#......#..
..########..`,
map:`
.####.......
.####.......
.####.####..
...#..####..
...####.....
...#........
...#..####..
...#######..
......####..`,
pencil:`
.........##.
........####
.......##.##
......##.##.
.....##.##..
....##.##...
...##.##....
..##.##.....
..####......
..##........`,
chat:`
.##########.
#..........#
#..##..##..#
#..##..##..#
#..........#
.##########.
...##.......
..##........`,
});
Object.assign(BOTS, {
  Monday: ['two', '#8fa9b8', '#c9d8df', '#5f7886', '#e3a26c', '#f7f3ea'],
  Sunday: ['zig', '#c9756a', '#e6a99f', '#8f4038', '#f7f3ea', '#f3cda8'],
  New: ['one', '#c9c3b4', '#f7f3ea', '#8d8775', '#535c66', '#f7f3ea'],
});
// ลูกศรของปุ่มย้อนกลับบนจอ
Object.assign(ST, {
arrow:`
.....##.....
....###.....
...####.....
..##########
.###########
.###########
..##########
...####.....
....###.....
.....##.....`,
});
const PAL = {
  light: { silk: '#25292f', ink: '#25292f', white: '#f7f3ea', lcd: '#26384c', shade: '#2f5475', pcb: '#5586ae', dot: '#4f7fa8', wire: '#7ba7c7', hole: '#2f5475', gold: '#e3a26c', spark: '#f4fdff', glow: '#b5ecff' },
  dark: { silk: '#f1ece0', ink: '#25292f', white: '#f7f3ea', lcd: '#b4dbe6', shade: '#14202b', pcb: '#24394b', dot: '#203343', wire: '#33536b', hole: '#15222d', gold: '#a8744a', spark: '#d9f6ff', glow: '#5cc6ee' },
};
let pal = PAL.light, NK = 0, LATE = {};
const colOf = (c) => pal[c] || c;
const later = (f) => { const k = 'k' + NK++; LATE[k] = f; return `<span data-k="${k}"></span>`; };
// ดึงวรรณยุกต์ที่ลอยสูงลงมาให้ห่างจากตัวข้างล่างแค่ 1 จุด
function settle(on, w, top) {
  const has = new Set(on), seen = new Set(), parts = [];
  for (const s of on) { if (seen.has(s)) continue; const q = [s], g = []; seen.add(s); while (q.length) { const i = q.pop(); g.push(i); for (const o of [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1]) if (has.has(i + o) && !seen.has(i + o)) { seen.add(i + o); q.push(i + o); } } parts.push(g); }
  for (const g of parts.filter((g) => Math.max(...g.map((i) => i / w | 0)) < top).sort((a, b) => Math.max(...b) - Math.max(...a))) {
    const me = new Set(g); let gap = 99; for (const i of g) for (let n = 1; n < 30; n++) if (has.has(i + n * w) && !me.has(i + n * w)) { gap = Math.min(gap, n - 1); break; }
    if (gap > 1 && gap < 12) { g.forEach((i) => has.delete(i)); g.forEach((i) => has.add(i + (gap - 1) * w)); }
  }
  on.length = 0; on.push(...has);
}
const UP = 3, CACHE = new Map(), meter = document.createElement('canvas').getContext('2d');
const fontOf = (s, w) => `${w} ${s}px "Chakra Petch"`;
function drawTxt(t, size, col, w, sh) {
  const key = [t, size, col, w, sh].join('|'); if (CACHE.has(key)) return CACHE.get(key);
  const f = fontOf(size, w); meter.font = f;
  // เผื่อหัว UP จุดให้วรรณยุกต์ซ้อนสระ (ไม่ขาด) แล้วแยกวรรณยุกต์ที่ติดกับสระบนออก 1 จุด เช่น ที่ ชื่อ นี้
  const c = document.createElement('canvas'); c.width = Math.ceil(meter.measureText(t).width) + 3; c.height = Math.ceil(size * 1.62) + UP; const x = c.getContext('2d', { willReadFrequently: true }), y = Math.round(size * 1.2) + UP, cw = c.width;
  const ink = (s) => { x.clearRect(0, 0, cw, c.height); x.font = f; x.fillStyle = '#000'; x.fillText(s, 1, y); const d = x.getImageData(0, 0, cw, c.height).data, o = []; for (let i = 0; i < d.length / 4; i++) if (d[i * 4 + 3] > 112) o.push(i); return o; };
  let on = ink(t); const bare = t.replace(/([ัิีึื])[่-๋]/g, '$1');
  if (bare !== t) { const b = new Set(ink(bare)); let m = on.filter((i) => !b.has(i)); if (m.some((i) => b.has(i + cw))) m = m.map((i) => i - cw); on = [...new Set([...b, ...m])]; }
  settle(on, cw, y - Math.round(size * 0.5));
  // ตัดช่องว่างซ้ายขวาออก หัวข้อจึงตรงแนวกับข้อความ และตัวหนังสือในปุ่มอยู่กลางพอดี
  let lo = cw, hi = 0; on.forEach((i) => { lo = Math.min(lo, i % cw); hi = Math.max(hi, i % cw); }); if (hi < lo) lo = hi = 0; c.width = hi - lo + 1 + (sh ? 1 : 0);
  const dots = (o, cl) => { x.fillStyle = cl; on.forEach((i) => x.fillRect(i % cw - lo + o, (i / cw | 0) + o, 1, 1)); }; if (sh) dots(1, sh); dots(0, col);
  CACHE.set(key, c); return c;
}
const copyOf = (src, k, label) => { const c = document.createElement('canvas'); c.width = src.width; c.height = src.height; c.getContext('2d').drawImage(src, 0, 0); c.className = 'px'; c.style.width = src.width * k + 'px'; if (label) { c.setAttribute('role', 'img'); c.setAttribute('aria-label', label); } else c.setAttribute('aria-hidden', 'true'); return c; };
// ตัวหนังสือพิกเซล room คือความกว้างที่มีให้ ถ้าใหญ่เกินจะลดขนาดจุด ถ้ายังไม่พอใช้ตัวหนังสือธรรมดาที่ตัดบรรทัดได้
const PX = (t, col, k, room, size = 17, w = 700, sh) => later(() => {
  t = String(t); meter.font = fontOf(size, w); const n = meter.measureText(t).width + 3, k2 = [k, 1.5, 1.25].find((z) => z <= k && n * z <= room);
  if (!k2) { const s = document.createElement('span'); s.className = 'plain' + (k > 1.25 ? ' big' : ''); s.style.color = colOf(col); s.textContent = t; return s; }
  const c = copyOf(drawTxt(t, size, colOf(col), w, sh && colOf(sh)), k2, t); c.style.marginTop = -UP * k2 + 'px'; return c;
});
const VW = () => Math.min(innerWidth, 560);
const H1 = (t) => PX(t, 'lcd', 2, innerWidth >= 960 ? 620 : VW() - 168, 19), H2 = (t, c = 'silk', less = 0) => PX(t, c, 2, VW() - 92 - less), H3 = (t, c = 'silk', less = 0) => PX(t, c, 1.25, VW() - 100 - less);
const IMG = new Map(), keep = (key, f) => { if (!IMG.has(key)) IMG.set(key, f()); return IMG.get(key); };
const I = (n, c = 'silk', k = 2) => later(() => { const cl = colOf(c); return copyOf(keep('i' + n + cl, () => icon(n, cl, 1)), k); });
const B = (n, k = 2.5, mono) => later(() => { const m = mono && colOf(mono), b = BOTS[n] ? n : 'New'; return copyOf(keep('b' + b + m, () => bot(b, 1, m)), k); });
const MARK = (k) => later(() => { const c = copyOf(keep('mark', () => oabcMark()), k, 'OABC'); c.classList.add('orca'); return c; });
// โลโก้ขยับในหัวแอป วนทุก 12 วิ: ตากะพริบ จอ ABC ไล่ติดทีละตัว หางโบก จุดบอทสว่างวาบเบา ๆ ทุก 3 วิ ส่วนใหญ่อยู่นิ่ง ไฟล์โลโก้กับไอคอนยังเป็นภาพนิ่ง
let orcaAt = 0;
function orca(t) {
  if (t - orcaAt < 80) return; orcaAt = t; const s = t / 1000 % 12, d = s % 3, m = {};
  if (document.documentElement.dataset.fx === 'on') {
    if ((s > 2 && s < 2.16) || (s > 2.36 && s < 2.52) || (s > 7.6 && s < 7.76)) m.eye = 1;
    if (s > 4 && s < 5.2) m.abc = 1 + ((s - 4) / .4 | 0); else if (s > 5.4 && s < 5.9) m.abc = 4;
    if (s > 9 && s < 11.4) m.tail = [0, -1, 0, 1][(s - 9) / .3 % 4 | 0];
    m.dot = d > 1 && d < 1.9 ? (d > 1.2 && d < 1.7 ? 2 : 1) : 0;
  }
  const key = 'mark' + [m.eye, m.abc, m.tail || 0, m.dot || 0];
  document.querySelectorAll('.orca').forEach((c) => { if (c.dataset.k2 === key || c.closest('.pane')) return; c.dataset.k2 = key; const x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height); x.drawImage(keep(key, () => oabcMark(m)), 0, 0); });
}
function fill(e, html) { e.innerHTML = html; e.querySelectorAll('[data-k]').forEach((s) => { const f = LATE[s.dataset.k]; if (f) s.replaceWith(f()); }); }
// พื้นหลังแผงวงจร เริ่มต่อจากแถบเมนูซ้ายบนจอคอม วาดยาวเท่าหน้า จุดบัดกรีไม่วางตรงที่ขอบการ์ดหรือปุ่มจะตัดครึ่ง วาดใหม่เฉพาะเมื่อตำแหน่งการ์ดเปลี่ยน
// ใส่ pane เมื่อวาดให้หน้าข้าง ๆ ตอนปัด ลายจึงตรงกับหน้าจริงพอดี
let boardKey = '';
function board(pane) {
  const at = pane?.getBoundingClientRect(), host = pane ? pane.querySelector('.bd') : document.getElementById('bd'), X0 = pane ? 0 : parseFloat(getComputedStyle(document.body).paddingLeft) || 0, ox = pane ? at.left : X0, oy = pane ? -at.top : scrollY, W = Math.max(110, Math.ceil((document.documentElement.clientWidth - X0) / 3)), H = Math.ceil((pane ? innerHeight : Math.max(document.body.offsetHeight, innerHeight)) / 3);
  const box = [...(pane || document).querySelectorAll(['main .chip', 'main .lcd', 'main .tabs .btn', 'main .warn', 'main .plate', 'main .mark .px', '.top a', '.top button'].map((s) => pane ? s : s.replace('main', '#main').replace('.top', '#top')).join())].map((e) => { const r = e.getBoundingClientRect(), m = e.matches('.chip') ? 14 : 5; return [(r.left - ox - m) / 3, (r.top + oy - 5) / 3, (r.right - ox + m) / 3, (r.bottom + oy + 9) / 3].map(Math.round); });
  const key = [X0, W, H, pal.pcb, ...box].join(); if (!pane) { if (key === boardKey) return; boardKey = key; }
  const c = document.createElement('canvas'); c.width = W; c.height = H; c.style.width = W * 3 + 'px'; c.style.marginLeft = X0 + 'px'; const x = c.getContext('2d'), p = (a, b, w, h, cl) => { x.fillStyle = cl; x.fillRect(a, b, w, h); };
  p(0, 0, W, H, pal.pcb); for (let j = 0; j < H; j += 4) for (let i = (j / 4) % 2 * 4; i < W; i += 8) p(i, j, 1, 1, pal.dot);
  const vias = [], via = (a, b) => { if (!vias.some((v) => Math.abs(v[0] - a) < 6 && Math.abs(v[1] - b) < 6)) vias.push([a, b]); };
  const lines = [], walk = (a, b, steps) => { const pts = []; for (const [dx, dy, n] of steps) for (let i = 0; i < n; i++) { p(a, b, 1, 1, pal.wire); pts.push([a, b]); if (dx && dy) { p(a + dx, b, 1, 1, pal.wire); pts.push([a + dx, b]); } a += dx; b += dy; } via(a, b); lines.push({ pts, end: [a, b] }); };
  let r = 7; const R = (n) => (r = (r * 73 + 41) % 997) % n, far = W > 260 ? 2.6 : 1;
  for (let y = -38; y < H; y += 19) for (let k = 0; k < 4; k++) { const l = 5 + R(9); walk(1 + k * 2, y + R(5), [[0, 1, 5 + R(6)], [1, 1, l], [0, 1, 3 + R(9)], [1, 0, Math.round((6 + R(26)) * far)]]); walk(W - 2 - k * 2, y + 6 + R(5), [[0, 1, 4 + R(7)], [-1, 1, l], [0, 1, 3 + R(8)], [-1, 0, Math.round((5 + R(26)) * far)]]); }
  // วาดจุดบัดกรีหลังสายทุกเส้น จุดจึงเต็มดวงและไม่ซ้อนกัน
  const lit = new Set(); for (const [a, b] of vias) if (!box.some((r) => a + 3 > r[0] && a - 1 < r[2] && b + 3 > r[1] && b - 1 < r[3])) { p(a - 1, b - 1, 4, 4, pal.gold); p(a, b, 2, 2, pal.hole); lit.add(a + ',' + b); }
  host.replaceChildren(c); if (pane) return;
  lines.forEach((w) => { w.lit = lit.has(w.end.join()); w.vis = w.pts.filter(([a, b]) => a >= 0 && a < W && !box.some((r) => a > r[0] && a < r[2] && b > r[1] && b < r[3])).length; });
  if (LIVE?.width !== W) SPARKS = []; WIRES = lines; LIVE = document.createElement('canvas'); LIVE.width = W; LIVE.height = H; LIVE.className = 'live'; LIVE.style.cssText = `width:${W * 3}px;left:${X0}px`; host.append(LIVE);
}

// ไฟฟ้าวิ่งตามสายทองแดงบนพื้นหลัง: หัวสว่าง หางค่อย ๆ จาง ถึงจุดบัดกรีแล้วจุดนั้นวาบ อยู่หลังการ์ดเสมอ
// วาดเฉพาะสายที่เห็นในจอ ราว 30 ภาพต่อวิ หยุดตอนปัดหน้า ตอนปิดสวิตช์ และตอนแท็บไม่ได้เปิดอยู่
let WIRES = [], LIVE = null, SPARKS = [], flowAt = 0, sparkAt = 0;
const TAIL = 20;
function flow(t) {
  requestAnimationFrame(flow); orca(t); if (!LIVE || t - flowAt < 32 || document.getElementById('main').style.transform) return;
  const dt = Math.min(t - flowAt, 100) / 1000, c = LIVE, x = c.getContext('2d'), big = c.width > 260; flowAt = t;
  if (document.documentElement.dataset.fx !== 'on') { if (SPARKS.length) { SPARKS = []; x.clearRect(0, 0, c.width, c.height); } return; }
  if (t > sparkAt && SPARKS.length < (big ? 7 : 3)) {
    const a = scrollY / 3, b = a + innerHeight / 3, l = WIRES.filter((w) => w.vis > 14 && w.pts[0][1] < b && w.pts.at(-1)[1] > a && !SPARKS.some((s) => s.w === w));
    if (l.length) SPARKS.push({ w: l[Math.random() * l.length | 0], h: 0, v: 34 + Math.random() * 26 });
    sparkAt = t + (big ? 250 : 700) + Math.random() * (big ? 700 : 1300);
  }
  if (!SPARKS.length) return;
  x.clearRect(0, 0, c.width, c.height);
  const q = (a, b, w, h, cl, al) => { x.globalAlpha = al; x.fillStyle = cl; x.fillRect(a, b, w, h); };
  for (const s of SPARKS) {
    s.h += s.v * dt; const P = s.w.pts, n = P.length, h = s.h | 0;
    for (let i = TAIL; i >= 0; i--) {
      const pt = P[h - i]; if (!pt) continue; const k = (1 - i / (TAIL + 1)) ** 1.5;
      q(pt[0] - 1, pt[1], 3, 1, pal.glow, k * .2); q(pt[0], pt[1] - 1, 1, 3, pal.glow, k * .2); q(pt[0], pt[1], 1, 1, i < 3 ? pal.spark : pal.glow, k);
    }
    if (h >= n && s.w.lit) {
      const [a, b] = s.w.end, k = Math.max(0, 1 - (s.h - n) / (s.v * .7));
      q(a - 2, b - 2, 6, 6, pal.glow, k * .35); q(a - 3, b - 1, 8, 4, pal.glow, k * .18); q(a - 1, b - 3, 4, 8, pal.glow, k * .18); q(a, b, 2, 2, pal.spark, k);
    }
  }
  x.globalAlpha = 1; SPARKS = SPARKS.filter((s) => s.h < s.w.pts.length + Math.max(TAIL, s.v * .7));
  if (!SPARKS.length) x.clearRect(0, 0, c.width, c.height);
}
requestAnimationFrame(flow);

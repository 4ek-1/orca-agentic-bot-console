// OABC หน้าใหม่ รอบ 3: ทุกเมนูใช้ข้อมูลจริง เปิดจากมือถือที่จับคู่ได้แบบดูอย่างเดียว
// ไฟล์นี้คือโครงหน้า ข้อมูล และหน้าหลัก ส่วน edit.js ต่อกับตัวแก้โปรไฟล์ team.js projects.js settings.js คือหน้าของเมนูนั้น door.js คือหน้าเข้าสู่ระบบ และ find.js คือค้นหา
// ข้อมูลมาจาก API บนเครื่องนี้เท่านั้น ข้อความทุกชิ้นที่มาจากบอทต้องผ่าน esc() หรือวาดเป็นพิกเซล ห้ามใส่เป็น HTML ตรง ๆ
{
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wide = () => matchMedia('(min-width:960px)').matches, clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- ข้อมูล ----------
// แต่ละก้อนเป็น undefined ตอนยังไม่เคยอ่าน และ null เมื่ออ่านไม่ได้
const D = { auth: undefined, snap: undefined, work: undefined, quota: undefined, projects: undefined, reports: undefined, phone: undefined, health: undefined }, WORK_EVERY = 60000;
let workAt = 0, busy = false;
// เปิดจากเครื่องอื่น: เซิร์ฟเวอร์ให้แค่สรุปของบอท โควตา และเรื่องของเครื่องนั้นเอง
const far = () => !!D.auth?.authenticated && D.auth.isLoopbackDirect === false;
async function api(path, options) {
  const r = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json', ...(options?.body ? { 'content-type': 'application/json' } : {}) }, ...options });
  const body = await r.json().catch(() => null); return { status: r.status, ok: r.ok, body };
}
// วาดใหม่เฉพาะเมื่อข้อมูลเปลี่ยนจริง เวลาอ่านล่าสุดเปลี่ยนอย่างเดียวไม่นับ
const same = (a, b) => { const k = (v) => JSON.stringify(v, (n, x) => (['observedAt', 'checkedAt', 'fetchedAt', 'revision', 'cacheAgeMinutes'].includes(n) ? undefined : x)); return k(a) === k(b); };
// ก้อนล่าสุดที่อ่านได้ ใช้แสดงพร้อมเวลาเมื่อ Orca หรือโปรแกรม OABC ไม่ตอบ อยู่ในหน้านี้เท่านั้น ออกจากระบบแล้วทิ้ง
const KEPT = {}; const keep = (name, v) => { if (name === 'quota' ? v?.units?.length : ['work', 'phone'].includes(name) && ['ready', 'partial'].includes(v?.state) && !v.pending) KEPT[name] = v; };
// งานของบอทที่ใช้แสดง: ของสด หรือของล่าสุดที่ state เป็น past บอทในนั้นไม่รู้สถานะตอนนี้ แต่จำสถานะเดิมไว้ใน was
function workNow(name = far() ? 'phone' : 'work') {
  const w = D[name], l = w === null ? KEPT[name] : w?.state === 'unavailable' ? w.last || KEPT[name] : null;
  return l ? { state: 'past', observedAt: l.observedAt, waiting: l.waiting, asks: (l.asks || []).map((a) => ({ ...a, canOpen: false })), bots: l.bots.map((b) => ({ ...b, was: b.status, status: 'unknown' })) } : w;
}
function put(name, value) { keep(name, value); const changed = !same(D[name], value); D[name] = value; if (changed) draw(); else stamp(); }
// งานของบอทกับรายงานตอบทันทีด้วยของที่มี (now=1) แล้วถามซ้ำจนครบทุกตัว การถามซ้ำไม่ได้เรียก Orca เพิ่ม
const turn = {}, nap = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function read(name, path) {
  const me = turn[name] = (turn[name] || 0) + 1;
  try {
    for (let i = 0; i < 120; i++) {
      const r = await api(i ? path.replace('fresh=1&', '') : path); if (turn[name] !== me) return; if (r.status === 401) return lock();
      put(name, r.ok ? r.body : r.status === 403 && name !== 'quota' ? { remote: true } : null); if (!r.body?.pending) return; await nap(500);
    }
  } catch { if (turn[name] === me) put(name, null); }
}
async function lock() { if (!D.auth?.authenticated) return; for (const k in KEPT) delete KEPT[k]; D.auth = { ...D.auth, authenticated: false }; closeFeed(); closeSheet(); ED.send({ type: 'authLost' }); draw(true); }
// ข้อมูลของทีม โปรเจกต์ และรายงาน อ่านเมื่อเปิดหน้านั้นครั้งแรก
const asked = {}, LISTS = { projects: '/api/oabc/projects', reports: '/api/oabc/reports?now=1' };
// หน้าหลักเตือนเรื่องทางเข้าจากมือถือและเรื่องของทีม จึงต้องอ่านก้อนนี้ซ้ำเป็นระยะ
let teamAt = 0; const teamAgain = () => { teamAt = Date.now(); if (!far()) ED.load(); };
function need(k) { if (!D.auth?.authenticated || (asked[k] && (k !== 'reports' || Date.now() - asked[k] < 60000))) return; asked[k] = Date.now(); if (k === 'team') teamAt = Date.now(); setTimeout(() => (k === 'team' ? ED.load(false) : read(k, LISTS[k]))); }
const readSnap = () => (far() ? null : read('snap', '/api/oabc/snapshot')), readQuota = () => read('quota', '/api/quota');
const readWork = (fresh) => { workAt = Date.now(); return far() ? read('phone', '/api/phone-summary') : read('work', `/api/oabc/bot-work?${fresh ? 'fresh=1&' : ''}now=1`); };
let feed = null;
const closeFeed = () => { feed?.close(); feed = null; };
function openFeed() {
  if (feed || !window.EventSource || D.snap?.remote) return; feed = new EventSource('/api/oabc/events');
  feed.addEventListener('snapshot-changed', () => { readSnap(); readQuota(); if (asked.team) ED.load(); });
}
async function boot() {
  try { const r = await api('/api/auth-state'); D.auth = r.ok ? r.body : null; } catch { D.auth = null; }
  NAV = ALLNAV.filter((n) => !far() || n[0] === 'home' || n[0] === 'setup'); draw(); DOOR.hold(); if (!D.auth?.authenticated) return;
  if (asked.team) ED.load(false);
  if (far()) { await Promise.all([readWork(), readQuota()]); return; }
  // งานของบอทต้องถาม Orca ทีละตัว หน้าทีมจึงให้รายชื่อและโมเดลขึ้นก่อน
  workAt = Date.now(); const first = Promise.all([readSnap(), readQuota()]); if (route() === 'team') await Promise.all([first, ED.loaded()]); const work = readWork(); await first; openFeed(); await work;
  // หน้าแรกครบแล้วค่อยเตรียมหน้าอื่นไว้ กดไปแล้วจะขึ้นทันที
  if (!document.hidden && D.work && !D.work.remote) { need('team'); need('projects'); await nap(50); await ED.loaded(); need('reports'); }
}
async function reread() { if (busy) return; busy = true; toast(tr('กำลังอ่านใหม่')); if (!D.auth?.authenticated) await boot(); else await Promise.all([readSnap(), readQuota(), readWork(true)]); busy = false; if (!D.auth?.authenticated) return toast(D.auth ? tr('เข้าสู่ระบบก่อน') : tr('โปรแกรม OABC ยังไม่ตอบ')); const w = far() ? D.phone : D.work; toast(w === null || w?.state === 'unavailable' ? tr('ยังต่อ Orca ไม่ได้') : tr('อ่านข้อมูลใหม่แล้ว')); }
const live = () => !document.hidden && D.auth?.authenticated && !D.work?.remote && !ED.loading() && !(asked.reports && D.reports === undefined);
setInterval(() => { if (live() && Date.now() - workAt >= WORK_EVERY) readWork(); if (live() && teamAt && Date.now() - teamAt > 600000) teamAgain(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && D.auth && !D.auth.authenticated) return boot(); if (live() && Date.now() - workAt > 10000) { readWork(); readSnap(); if (teamAt && Date.now() - teamAt > 60000) teamAgain(); } });

// ---------- คำและสถานะ ----------
const LED = { reading: ['#c9c3b4', '#25292f', 'sync', tr('กำลังอ่าน')], ready: ['#f7f3ea', '#25292f', 'check', tr('พร้อมใช้')], stop: ['#b54c42', '#ffffff', 'stop', tr('หยุดพัก')], reserve: ['#e3a26c', '#25292f', 'shield', tr('กันไว้ให้ผู้ประสาน')], high: ['#f3cda8', '#25292f', 'up2', tr('ใช้ไปเยอะ')], unreadable: ['#c9c3b4', '#25292f', 'ask', tr('อ่านไม่ได้')], unsure: ['#c9c3b4', '#25292f', 'ask', tr('รอยืนยัน')], mismatch: ['#f3cda8', '#25292f', 'warn', tr('บัญชีไม่ตรง')], ban: ['#b54c42', '#ffffff', 'ban', tr('ห้ามใช้')], old: ['#b54c42', '#ffffff', 'ask', tr('ไม่มีในรายการแล้ว')], draft: ['#f3cda8', '#25292f', 'paper', tr('ยังไม่บันทึก')],
  'needs-you': ['#e3a26c', '#25292f', 'bell', tr('รอคุณตอบ')], 'in-progress': ['#416f97', '#ffffff', 'play', tr('กำลังทำงาน')], waiting: ['#a9cbe0', '#25292f', 'pause', tr('รอเรื่องอื่นอยู่')], idle: ['#f7f3ea', '#25292f', 'check', tr('ว่าง')], paused: ['#c9c3b4', '#25292f', 'pause', tr('พักไว้')], unknown: ['#c9c3b4', '#25292f', 'ask', tr('ไม่ทราบสถานะ')], use: ['#416f97', '#ffffff', 'check', tr('ใช้อยู่')] };
const led = (k, word) => { const [c, t, i, n] = LED[k] || LED.unknown; return `<span class="led" style="--c:${c};--t:${t}">${I(i, t, 1.5)}${word || n}</span>`; };
const DAY = { hour: '2-digit', minute: '2-digit', hour12: false };
const clock = (v) => { const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v); if (!v || isNaN(d)) return ''; const t = d.toLocaleTimeString(tr.locale, DAY); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString(tr.locale, { day: 'numeric', month: 'short' })} ${t}`; };
// หุ่นยนต์: ชื่อที่มีภาพของตัวเองใช้ภาพนั้น ชื่ออื่นได้ภาพเดิมทุกครั้งจากชื่อ
const FACES = ['Tuesday', 'Saturday', 'Wednesday', 'Friday', 'Monday', 'Sunday'];
const face = (n) => FACES.find((f) => f.toLowerCase() === String(n).trim().toLowerCase()) || FACES[[...String(n)].reduce((a, c) => (a * 31 + c.codePointAt(0)) % 9973, 7) % FACES.length];

// ---------- ชิ้นส่วน ----------
const btn = (t, a, c = '', i = '', x = '') => `<button type="button" class="btn ${c}" data-a="${a}" ${x}>${i ? I(i, c.includes('r') ? '#ffffff' : 'ink', 2) : ''}${H3(t, c.includes('r') ? '#ffffff' : 'ink', 30)}</button>`;
const out = (t, h, c = '', i = '', tab = 0) => `<a class="btn ${c}" href="${h}" ${tab ? 'target="_blank" rel="noopener"' : ''}>${i ? I(i, 'ink', 2) : ''}${H3(t, 'ink', 30)}</a>`;
const lcd = (t, s, art, back, part = 0) => `<section class="lcd${art === 'sync' ? ' ld' : ''}"><div>${part || art === 'sync' ? `<i class="pg" style="--p:${Math.round(part * 100)}%"></i>` : ''}<div class="row"><div class="g">${back ? `<a class="back" href="#${back[0]}">${I('arrow', 'ink', 2)}${H3(back[1], 'ink')}</a>` : ''}<h1>${H1(t)}</h1>${s ? `<p>${esc(s)}</p>` : ''}</div>${IC[art] ? I(art, 'lcd', 4) : B(face(art), 3.5, 'lcd')}</div></div></section>`;
const card = (h, body, o = '', right = '') => `<section class="chip ${o}"><i class="dot"></i>${h || right ? `<div class="hd">${h ? `<h2>${H2(h, 'silk', right ? 60 : 0)}</h2>` : ''}${right}</div>` : ''}${body}</section>`;
const li = (a) => `<ul class="li">${a.map((x) => `<li>${x}</li>`).join('')}</ul>`, warn = (h) => `<div class="warn">${I('warn', 'ink', 2)}<div>${h}</div></div>`;
const empty = (art, t, s, b = '') => `<div class="empty">${IC[art] ? I(art, 'silk', 4) : B(art, 4)}<div>${H3(t)}</div><p class="m">${s}</p>${b}</div>`;
const tabs = (l, on) => `<nav class="sec" aria-label="${tr('หน้าย่อย')}"><div class="tabs">${l.map(([h, t]) => `<a class="btn" href="#${h}" ${on === h ? 'aria-current="page"' : ''}>${H3(t, 'ink')}</a>`).join('')}</div></nav>`;
const fold = (id, n, s, body) => `<details data-d="${id}"><summary><span class="g"><b>${n}</b><span class="m" style="display:block">${s}</span></span>${I('fold')}</summary><div class="in">${body}</div></details>`;
const wait2 = '<div class="sk"></div><div class="sk"></div>', opts = (k, v, list) => `<div class="opts" role="radiogroup">${list.map(([id, t, s, dis]) => `<button type="button" class="op" role="radio" aria-checked="${v === id}" data-a="${k}|${id}" ${dis ? 'disabled' : ''}>${t}${s ? `<small>${s}</small>` : ''}</button>`).join('')}</div>`;

// ---------- หน้าหลัก ----------
const asks = () => workNow('work')?.asks || [];
// บอทของข้อมูลล่าสุด: ตอนนั้นทำอะไรอยู่ และเมื่อไร
const ago = (b) => tr('{0} เมื่อ {1}', LED[b.was]?.[3] || LED.unknown[3], clock(workNow()?.observedAt));
const pastNote = () => { const t = clock(workNow()?.observedAt); return `${D[far() ? 'phone' : 'work'] === null ? tr('โปรแกรม OABC ไม่ตอบ ที่เห็นคือข้อมูลเมื่อ {0}', t) : far() ? tr('คอมต่อ Orca ไม่ได้ ที่เห็นคือข้อมูลเมื่อ {0}', t) : tr('ต่อ Orca ไม่ได้ ที่เห็นคือข้อมูลเมื่อ {0} เปิด Orca แล้ว', t)} <button type="button" data-a="reread">${tr('อ่านใหม่')}</button>`; };
function askBox(a) {
  const many = a.questions.length > 1, qs = a.questions.length ? a.questions : [{ text: a.context || a.title, options: [], multi: false }];
  const body = qs.map((q, n) => `<p class="askq">${many ? `${n + 1}. ` : ''}${esc(q.text)}</p>${q.options.length ? `<ul class="ans" aria-label="${tr('ตัวเลือก')}">${q.options.map((o) => `<li>${I(o.recommended ? 'check' : 'next', 'silk', 1.5)}<span class="g">${esc(o.label)}${o.recommended ? ` ${tr('(บอทแนะนำ)')}` : ''}${o.detail ? `<small>${esc(o.detail)}</small>` : ''}</span></li>`).join('')}</ul>${q.multi ? `<p class="m" style="margin:-6px 0 10px">${tr('เลือกได้มากกว่าหนึ่งข้อ')}</p>` : ''}` : ''}`).join('');
  return `<div class="row" style="align-items:flex-start">${B(face(a.botName), 2.5)}<div class="g"><p class="m">${tr('{0} · เรื่องที่ {1}{2}', esc(a.botName), a.number, a.askedAt ? ` ${tr('· ถามเมื่อ {0}', clock(a.askedAt))}` : '')}</p>${a.questions.length ? `<p style="font-weight:600;margin-bottom:4px">${esc(a.title)}</p>${a.context ? `<p class="m askc">${esc(a.context)}</p>` : ''}` : ''}${body}</div></div><div class="row">${a.canOpen ? btn(tr('ไปตอบใน Orca'), `open|${a.key}|${a.number}`, '', 'chat') : `<p class="m">${tr('เปิด Orca แล้วดูเรื่องที่ {0} ของ {1}', a.number, esc(a.botName))}</p>`}</div><div class="lks"><button type="button" class="lk" data-a="copyNo|${a.number}">${tr('คัดลอกเลข {0}', a.number)}</button></div>`;
}
const botRow = (b) => `<a class="tap" href="#team-bot-${encodeURIComponent(b.id)}"><span class="face n">${B(face(b.name), 2.5)}</span><span class="g"><b>${esc(b.name)}</b>${((n) => (n ? `<span class="m dep">${esc(n)}</span>` : ''))(TEAM.deptsOf(b.name))}${b.was ? `<span class="m" style="display:block">${ago(b)}</span>` : ''}${b.doing ? `<span class="m" style="display:block">${esc(b.doing)}</span>` : b.status === 'reading' ? '<span class="sk s"></span>' : ''}</span>${led(b.status)}</a>`;
const PROV = { claude: 'Claude', codex: 'Codex', opencodeGo: 'OpenCode Go', antigravity: 'Antigravity' }, POOL = { pool_851e43bd: 'AG Gemini', pool_eeda9c8d: 'AG Claude/GPT' };
const unitName = (u) => POOL[u.pool] || PROV[u.provider] || tr('ค่ายอื่น'), RANK = ['stop', 'mismatch', 'reserve', 'high', 'unreadable', 'ready', 'unsure'], // ใช้ไป 0% แต่ไม่มีเวลาเริ่มรอบใหม่: เซิร์ฟเวอร์ถือว่ายังไม่รู้ จึงบอกว่ารอยืนยัน ไม่ใช่อ่านไม่ได้
  noReset = (u) => u.status === 'unreadable' && !u.error && [u.fiveHour, u.weekly, u.monthly].some((w) => w?.usedPercent === 0 && !w.resetsAt), unitState = (u) => u.old ? 'unreadable' : u.accountMismatch ? 'mismatch' : noReset(u) ? 'unsure' : u.status;
// โควตาของค่ายหนึ่ง Antigravity นับแยกสองก้อนตามโมเดล แบ่งแบบเดียวกับ autopick.ts ในเซิร์ฟเวอร์
const poolOf = (m) => (/^gemini/i.test(m) ? 'pool_851e43bd' : /^(claude|gpt)/i.test(m) ? 'pool_eeda9c8d' : null), units = (p) => (D.quota?.units || []).filter((u) => u.provider === p);
const unitOf = (p, m) => units(p).find((u) => p !== 'antigravity' || u.pool === poolOf(m)) || null, unitWord = (u) => (u ? LED[unitState(u)]?.[3] || LED.unreadable[3] : tr('ไม่มีข้อมูลโควตา'));
const unitLeft = (u) => { const v = u && !D.quota.stale && !['mismatch', 'unsure', 'unreadable'].includes(unitState(u)) ? [u.fiveHour, u.weekly, u.monthly].map((w) => w?.usedPercent).filter((n) => typeof n === 'number') : []; return v.length ? clamp(Math.floor(100 - Math.max(...v)), 0, 100) : null; };
function quotaBox(u, stop) {
  const s = unitState(u), c = { stop: '#b54c42', reserve: '#e3a26c', high: '#e3a26c', mismatch: '#e3a26c' }[s] || '#416f97', W = [[tr('5 ชม.'), u.fiveHour, stop?.fiveHour], [tr('สัปดาห์'), u.weekly, stop?.weekly], [tr('เดือน'), u.monthly, stop?.monthly]].filter((w) => typeof w[1]?.usedPercent === 'number');
  const bar = ([n, w, st]) => { const v = Math.round(w.usedPercent), lim = typeof st === 'number' ? st : 101; return `<div class="row"><small>${n}</small><span class="meter" role="img" aria-label="${tr('{0} ใช้ไป {1}%{2}', n, v, lim <= 100 ? ` ${tr('หยุดที่ {0}%', lim)}` : '')}" style="--c:${c}">${[...Array(20)].map((_, i) => `<i class="${i < (v > 0 ? Math.max(1, Math.round(v / 5)) : 0) ? 'f' : ''} ${i === Math.round(lim / 5) ? 'l' : ''}"></i>`).join('')}</span><b>${v}%</b></div>`; };
  // เวลาเริ่มรอบใหม่ของรอบที่ทำให้ติดสถานะนี้: ถึงเกณฑ์หยุด ถึงเกณฑ์กันไว้ หรือรอบ 5 ชั่วโมงที่ใช้ไปเยอะ
  const gate = s === 'reserve' ? [D.quota?.thresholds?.gates?.reserve?.fiveHour, D.quota?.thresholds?.gates?.reserve?.weekly] : null, hitAt = (x) => (gate ? gate[[u.fiveHour, u.weekly].indexOf(x[1])] : x[2]);
  const over = W.find((x) => typeof hitAt(x) === 'number' && x[1].usedPercent >= hitAt(x)) || W[0], back = clock(over?.[1]?.resetsAt), next = back ? tr('รอบใหม่เริ่ม {0}', back) : '';
  const note = s === 'stop' ? (back ? tr('รอบใหม่เริ่ม {0}', back) : tr('รอรอบใหม่')) : s === 'mismatch' ? tr('ตัวเลขนี้มาจากอีกบัญชี ตรวจบัญชีใน Orca') : s === 'unsure' ? tr('ได้เลข 0% แต่ไม่มีเวลาเริ่มรอบใหม่ ระบบจึงยังไม่นับว่าพร้อมใช้') : s === 'reserve' ? [tr('คนทำและคนตรวจใช้ไม่ได้ ผู้ประสานยังใช้ต่อได้'), next].filter(Boolean).join(' · ') : s === 'high' ? next : s === 'unreadable' && !u.old ? unreadNote(u.provider) : '';
  return `<div class="q ${s === 'stop' ? 'bad' : ''}"><div class="row" style="flex-wrap:wrap"><div class="g">${H3(unitName(u), 'silk', 90)}</div>${led(s)}</div>${W.map(bar).join('')}${note ? `<p class="m">${note}</p>` : ''}</div>`;
}
const NOTE = { 'project-bindings-corrupt': tr('ไฟล์โปรเจกต์อ่านไม่ได้ แอปยังไม่ได้แตะไฟล์นั้น'), 'quota-policy-corrupt': tr('ไฟล์เกณฑ์โควตาอ่านไม่ได้ แอปยังไม่ได้แตะไฟล์นั้น') };
const pcOnly = () => empty('pc', tr('ดูได้บนคอม'), tr('เรื่องของบอทเปิดดูได้เฉพาะบนคอมเครื่องที่ติดตั้ง OABC'));
// อ่านโควตาไม่ได้แล้วทีมทำอย่างไรต่อ ตามกติกาที่ตั้งไว้จริง ยังไม่รู้กติกาก็ไม่พูด
const unread = () => { if (ED.info === undefined) need('team'); const p = ED.info?.quotaPolicy; return p && !p.corrupt ? p.policy?.unknown : null; };
const unreadNote = (p) => { const u = unread(); return !u ? '' : !u.allowActive ? tr('พักค่ายนี้ไว้ก่อน') : p === ED.info.coordinator && !u.allowCoordinatorForWorkers ? tr('คนทำและคนตรวจจะใช้ค่ายอื่นก่อน') : tr('ยังใช้ค่ายนี้ตามลำดับเดิม'); };
// บอทอยู่ใน Orca ถ้าต่อ Orca ไม่ได้ก็พูดแทนทีมไม่ได้ จึงเงียบไว้
const quotaAlert = () => { const q = D.quota, w = D[far() ? 'phone' : 'work'], u = w && w.state !== 'unavailable' && q && !q.units?.length && unread(); return !u ? '' : u.allowActive ? tr('อ่านโควตาไม่ได้ ทีมยังทำงานต่อตามลำดับที่จัดไว้ แต่ไม่มีการเลือกตัวตามโควตาให้เอง') : tr('อ่านโควตาไม่ได้ และตั้งไว้ว่าไม่ใช้ค่ายที่อ่านไม่ได้ ทีมจึงรอจนกว่าจะอ่านได้'); };
// บัญชีของค่ายไม่ตรงกับที่ตั้งไว้: เตือนบนสุดด้วย เพราะตัวเลขอาจเป็นของคนอื่น
const wrongAlert = () => { const n = (D.quota?.units || []).filter((u) => unitState(u) === 'mismatch').map((u) => esc(unitName(u))); return n.length ? tr('{0} ใช้คนละบัญชีกับที่ตั้งไว้ โควตาที่เห็นอาจไม่ใช่ของคุณ', n.join(tr(' และ '))) : ''; };
const NOQUOTA = { 'reading-stale': tr('ตัวเลขที่จดไว้ล่าสุดเก่าเกินไป และถามจาก Orca ไม่สำเร็จ ลองเปิด Orca แล้วกดอ่านใหม่'), 'thresholds-unreadable': tr('หาไฟล์เกณฑ์โควตาไม่เจอ ตรวจที่อยู่ไฟล์ในตั้งค่า > โควตา') };
const quotaCard = (stop) => { const q = D.quota, was = q !== undefined && !q?.units?.length ? KEPT.quota : null, U = [...(was ? was.units.map((u) => ({ ...u, old: true })) : q?.units || [])].sort((a, b) => RANK.indexOf(unitState(a)) - RANK.indexOf(unitState(b))), R = U.filter((u) => unitState(u) === 'ready'), few = !wide() && R.length > 1 && R.length < U.length; return card(tr('โควตาที่ใช้ไป'), q === undefined ? wait2 : U.length ? li([...(few ? U.filter((u) => !R.includes(u)) : U).map((u) => quotaBox(u, stop)), ...(few ? [fold('ready', tr('อีก {0} ค่ายพร้อมใช้', R.length), R.map((u) => esc(unitName(u))).join(' · '), li(R.map((u) => quotaBox(u, stop))))] : [])]) + `<div class="ln"></div><p class="m">${was ? `<b>${tr('ยังอ่านโควตาไม่ได้')}</b> ${tr('ตัวเลขนี้อ่านเมื่อ {0}', clock(was.fetchedAt))}<br>${NOQUOTA[q?.errorCode] || tr('โปรแกรม OABC ไม่ตอบเรื่องโควตา ลองกดอ่านใหม่')}</p><p class="m">` : ''}${stop ? `${was ? tr('เส้นตั้งคือจุดที่หยุดใช้ค่ายนั้น ·').replace(/ ·$/, '') : tr('เส้นตั้งคือจุดที่หยุดใช้ค่ายนั้น ·')} ` : ''}<span data-at="quota"></span>${!was && q.stale ? ` ${tr('· ข้อมูลเก่า')}` : ''}</p><div class="lks"><a class="lk" href="#setup-quota">${tr('ดูเกณฑ์')}</a></div>` : `<p><b>${tr('ยังอ่านโควตาไม่ได้')}</b></p><p class="m">${NOQUOTA[q?.errorCode] || tr('โปรแกรม OABC ไม่ตอบเรื่องโควตา ลองกดอ่านใหม่')}</p>`, 'o'); };
const again = () => card('', `<div class="row">${btn(tr('อ่านใหม่'), 'reread', 'd', 'sync')}</div><p class="m" style="margin-top:8px"><span data-at="work"></span></p>`);
// หน้าหลักบนมือถือ: ชื่อบอท สถานะ และจำนวนเท่านั้น เซิร์ฟเวอร์ไม่ส่งข้อความที่บอทเขียนมาเลย
function homeFar() {
  const w = workNow('phone'), past = w?.state === 'past', B2 = (w?.bots || []).map((b, i) => ({ ...b, name: b.name || tr('บอทตัวที่ {0}', i + 1) })), n = w?.waiting || 0, W2 = B2.filter((b) => b.waiting), work = B2.filter((b) => b.status === 'in-progress').length, down = w === null || w?.state === 'unavailable', old = w?.state === 'unsupported', left = B2.filter((b) => b.status === 'reading').length, got = B2.length - left;
  const [t, sub, art] = w === undefined ? [tr('กำลังอ่าน'), tr('รอข้อมูลจากคอมสักครู่'), 'sync'] : past ? [tr('ต่อ Orca ไม่ได้'), tr('ข้อมูลล่าสุดเมื่อ {0}', clock(w.observedAt)), 'Monday'] : down ? [tr('ต่อ Orca ไม่ได้'), tr('ตรวจว่า Orca บนคอมยังเปิดอยู่'), 'Monday'] : old ? [tr('อ่านงานบอทไม่ได้'), tr('Orca รุ่นนี้ยังไม่บอกว่าบอททำอะไรอยู่'), 'Monday'] : left && !n ? [tr('กำลังอ่าน'), tr('ถามบอทแล้ว {0} จาก {1} ตัว', got, B2.length), 'sync'] : [n ? tr('มี {0} เรื่อง', n) : tr('ไม่มีอะไรรอ'), `${n ? `${tr('รอคุณตอบ ·')} ` : ''}${B2.length ? tr('บอททำงานอยู่ {0} ตัว', work) : tr('ยังไม่พบบอทใน Orca')}`, n ? W2[0].name : 'Friday'];
  const row = (b, end, s = '') => `<div class="row"><span class="face n">${B(face(b.name), 2.5)}</span><span class="g"><b>${esc(b.name)}</b>${s ? `<span class="m" style="display:block">${s}</span>` : ''}</span>${end}</div>`;
  const ask = card(tr('รอคุณตอบ'), w === undefined ? wait2 : down || old ? empty('ask', tr('ยังไม่รู้'), tr('ถ้าบอทถามอะไรไว้ ให้ดูใน Orca ก่อน')) : n ? li(W2.map((b) => row(b, led('needs-you', tr('{0} เรื่อง', b.waiting))))) + `<div class="ln"></div><p class="m">${tr('อ่านคำถามและตอบได้ใน Orca บนคอม ข้อความไม่ส่งมาที่มือถือ')}</p>` : left ? wait2 : w.state === 'partial' ? empty('ask', tr('ไม่พบเรื่องที่รอ'), tr('แต่มีบอทบางตัวที่อ่านไม่ได้')) : empty('Friday', tr('ไม่มีเรื่องค้าง'), past ? tr('ตามที่อ่านได้ล่าสุดเมื่อ {0}', clock(w.observedAt)) : tr('ถ้าบอทติดอะไร จำนวนจะขึ้นที่นี่')));
  const team = card(tr('ทีมตอนนี้'), w === undefined ? wait2 : B2.length ? li(B2.map((b) => row(b, led(b.status), b.was ? ago(b) : ''))) : `<p class="m">${down ? tr('ต่อ Orca ไม่ได้ จึงไม่รู้ว่าบอททำอะไรอยู่') : tr('ยังไม่พบบอทใน Orca')}</p>`);
  const al = [past ? pastNote() : '', quotaAlert(), wrongAlert()].filter(Boolean);
  return lcd(t, sub, art, null, left ? got / B2.length : 0) + (al.length ? `<div class="sec">${al.map(warn).join('')}</div>` : '') + `<div class="cols"><div>${ask}${team}</div><div>${quotaCard(D.quota?.thresholds?.gates?.stop)}${again()}</div></div>`;
}
// เรื่องที่ควรดู: ของแอปก่อน แล้วตามด้วยแผนกในโปรไฟล์ที่ใช้อยู่ เรื่องเดียวกันของหลายแผนกรวมเป็นแถวเดียว
function lookCard(own, L) {
  const G = Object.entries(L.reduce((o, e) => { (o[e.text] ||= []).push(e); return o; }, {})); if (!own.length && !G.length) return '';
  return card(tr('ควรดู'), li([...own.map((h) => `<div class="row">${I('warn')}<p class="g">${h}</p></div>`), ...G.map(([text, l]) => { const t = `${I('warn')}<span class="g"><b>${esc(l.map((e) => e.label).join(' · '))}</b><span class="m" style="display:block">${esc(text)}</span></span>`; return l[0].open ? `<a class="tap" href="#team${l.length > 1 ? '' : '-' + encodeURIComponent(l[0].key)}">${t}${I('next')}</a>` : `<div class="row">${t}</div>`; })]));
}
// เปิดครั้งแรก: ยังไม่มีโปรไฟล์ไหนเลือกโมเดลไว้ บอก 3 ขั้น และมีปุ่มของขั้นที่ยังค้าง
function guide(f) {
  const S = [[tr('เปิด Orca บนคอมเครื่องนี้'), tr('OABC อ่านบอทและโควตาจาก Orca'), !!D.work && !['unavailable', undefined].includes(D.work.state)], [tr('ดึงรายชื่อบอท'), tr('บอทใหม่จะขึ้นเองหลังจากนี้'), f.depts], [tr('เลือกโมเดลให้แต่ละแผนก'), tr('ใครทำ ใครตรวจ ใครเป็นตัวสำรอง'), false]], at = S.findIndex((s) => !s[2]);
  const go = [() => btn(tr('เปิดแล้ว อ่านใหม่'), 'reread', '', 'sync'), () => btn(tr('ดึงรายชื่อบอท'), 'syncDeps', '', 'sync'), () => (f.profile ? out(tr('ไปเลือกโมเดล'), '#team', '', 'team') : btn(tr('สร้างโปรไฟล์'), 'pnew', '', 'plus'))];
  return card(asks().length ? tr('เริ่มกันเลย') : '', li(S.map(([t, s, ok], i) => `<div class="row" ${i === at ? 'aria-current="step"' : ''}><span class="face ${ok ? 'b' : i === at ? 'y' : ''}">${ok ? I('check', '#f7f3ea', 2) : H3(i + 1, '#25292f')}</span><div class="g"><b>${t}</b><p class="m">${ok ? tr('เรียบร้อยแล้ว') : s}</p></div></div>`)) + `<div class="row" style="margin-top:12px">${go[at]()}</div>`);
}
function home() {
  if (far()) return homeFar();
  const w = workNow(), past = w?.state === 'past', s = D.snap, A = asks(), n = A.length, B2 = w?.bots || [], work = B2.filter((b) => b.status === 'in-progress').length, down = w === null || w?.state === 'unavailable', old = w?.state === 'unsupported', left = B2.filter((b) => b.status === 'reading').length, got = B2.length - left, first = TEAM.first(), halt = (D.quota?.units || []).filter((u) => unitState(u) === 'stop').map(unitName).join(' ');
  const [t, sub, art] = first && !n ? [tr('เริ่มกันเลย'), tr('ทำ 3 ขั้น แล้วทีมบอทพร้อมทำงาน'), 'Friday'] : w === undefined ? [tr('กำลังอ่าน'), tr('รอข้อมูลจาก Orca สักครู่'), 'sync'] : past ? [tr('ต่อ Orca ไม่ได้'), tr('ข้อมูลล่าสุดเมื่อ {0}', clock(w.observedAt)), 'Monday'] : down ? [tr('ต่อ Orca ไม่ได้'), tr('เปิด Orca บนคอมเครื่องนี้ แล้วกดอ่านใหม่'), 'Monday'] : old ? [tr('อ่านงานบอทไม่ได้'), tr('Orca รุ่นนี้ยังไม่บอกว่าบอททำอะไรอยู่'), 'Monday'] : left && !n ? [tr('กำลังอ่าน'), tr('ถามบอทแล้ว {0} จาก {1} ตัว', got, B2.length), 'sync'] : [n ? tr('มี {0} เรื่อง', n) : tr('ไม่มีอะไรรอ'), `${n ? `${tr('รอคุณตอบ ·')} ` : ''}${B2.length ? tr('บอททำงานอยู่ {0} ตัว', work) : tr('ยังไม่พบบอทใน Orca')}${halt && !n ? ` · ${tr('{0} หยุดพัก', halt)}` : ''}`, n ? A[0].botName : 'Friday'];
  const al = [], door = SET.doors(); if (door.open) al.push(`${door.open} <a href="#setup-phone">${tr('ไปปิด')}</a>`); if (past) al.push(pastNote()); if (quotaAlert()) al.push(quotaAlert()); if (wrongAlert()) al.push(wrongAlert()); if (w?.state === 'partial') al.push(tr('อ่านงานของ {0} ไม่ได้ เรื่องที่รออาจไม่ครบ', esc(B2.filter((b) => b.status === 'unknown').map((b) => b.name).join(' ') || tr('บอทบางตัว')))); if (w?.truncated) al.push(tr('งานเยอะเกินที่หน้านี้แสดงได้ ดูทั้งหมดใน Orca')); if (s === null) al.push(tr('อ่านข้อมูลของ OABC ไม่ได้ ลองกดอ่านใหม่')); if (SET.news()) al.push(SET.news());
  const ask = card(tr('รอคุณตอบ'), w === undefined ? wait2 : down || old ? empty('ask', tr('ยังไม่รู้'), tr('ถ้าบอทถามอะไรไว้ ให้ดูใน Orca ก่อน')) : n ? li(A.map(askBox)) : left ? wait2 : w.state === 'partial' ? empty('ask', tr('ไม่พบเรื่องที่รอ'), tr('แต่มีบอทบางตัวที่อ่านไม่ได้')) : empty('Friday', tr('ไม่มีเรื่องค้าง'), past ? tr('ตามที่อ่านได้ล่าสุดเมื่อ {0}', clock(w.observedAt)) : tr('ถ้าบอทติดอะไร จะขึ้นที่นี่ก่อนเสมอ')));
  const team = card(tr('ทีมตอนนี้'), w === undefined ? wait2 : B2.length ? li(B2.map(botRow)) + `<div class="lks"><a class="lk" href="#team">${tr('ดูทีมทั้งหมด')}</a></div>` : `<p class="m">${down ? tr('ต่อ Orca ไม่ได้ จึงไม่รู้ว่าบอททำอะไรอยู่') : tr('ยังไม่พบบอทใน Orca')}</p>`);
  const quota = quotaCard(s?.quotaPolicy?.stop || D.quota?.thresholds?.gates?.stop);
  const p = s?.home?.activeProfile, prof = card(tr('โปรไฟล์'), s === undefined ? wait2 : p ? `<div class="row"><div class="g">${H3(ED.thai(p.name), 'silk', 90)}<p class="m">${tr('ชุดโมเดลของทั้งทีม สลับทีเดียวเปลี่ยนทุกแผนก')}</p></div>${led('use')}</div><div class="row" style="margin-top:10px">${btn(tr('สลับโปรไฟล์'), 'profiles', 'd', 'sync')}</div>` : `<p class="m">${s?.remote ? tr('ดูได้บนคอม') : tr('ยังไม่ได้เลือกโปรไฟล์')}</p>${s && !s.remote ? `<div class="row" style="margin-top:10px">${btn(tr('เลือกโปรไฟล์'), 'profiles', 'd')}</div>` : ''}`);
  const N = s?.home?.needsYou || [], bad = [...new Set(N.map((x) => NOTE[x.id] || tr('รายชื่อแผนกมีเรื่องควรตรวจ ดูในหน้าเดิม')))], look = lookCard([...bad, ...(door.unsure ? [`${door.unsure} <a class="lk" href="#setup-phone">${tr('ไปตรวจ')}</a>`] : [])], TEAM.look());
  return lcd(t, sub, art, null, left ? got / B2.length : 0) + (al.length ? `<div class="sec">${al.map(warn).join('')}</div>` : '') + `<div class="cols"><div>${first ? guide(first) : ''}${first && !B2.length ? '' : ask + team}${wide() ? prof : ''}</div><div>${quota}${wide() ? '' : prof}${look}${again()}</div></div>`;
}

// ---------- หน้าตาที่จำไว้ในเครื่อง ----------
const KEY = 'oabc-next-ui', UI = { theme: 'auto', fx: true };
try { const v = JSON.parse(localStorage.getItem(KEY)); if (['auto', 'light', 'dark'].includes(v?.theme)) UI.theme = v.theme; if (typeof v?.fx === 'boolean') UI.fx = v.fx; } catch { /* ใช้ค่าเริ่มต้น */ }
const keepUi = () => { try { localStorage.setItem(KEY, JSON.stringify(UI)); } catch { /* เก็บไม่ได้ก็ใช้ต่อในหน้านี้ */ } };

// ---------- วาดหน้าจอ ----------
const ALLNAV = [['home', tr('หน้าหลัก'), 'home'], ['team', tr('ทีมบอท'), 'team'], ['projects', tr('โปรเจกต์'), 'folder'], ['setup', tr('ตั้งค่า'), 'gear']]; let NAV = ALLNAV;
const SUBS = { 'team-bots': tr('บอท'), 'team-blocked': tr('ห้ามใช้'), 'projects-hist': tr('ประวัติ'), 'projects-rep': tr('รายงาน') };
// #team-bots แปลว่าเมนู team หน้าย่อย bots
const where = () => { let h = ''; try { h = decodeURIComponent(location.hash.slice(1)); } catch { /* ลิงก์เสีย กลับหน้าหลัก */ } const i = h.indexOf('-'), r = i < 0 ? h : h.slice(0, i); return NAV.some((n) => n[0] === r) ? [r, i < 0 ? '' : h.slice(i + 1)] : ['home', '']; }, route = () => where()[0], gate = () => !D.auth?.authenticated;
// หน้าใดหน้าหนึ่งพลาด ต้องไม่ทำให้ทั้งแอปค้าง
function page(r, id = '') {
  try { return gate() ? DOOR.page() : r === 'team' ? TEAM.page(id) : r === 'projects' ? PROJ.page(id) : r === 'setup' ? SET.page(id) : home(); } catch (e) { console.error(e); return lcd(tr('แสดงหน้านี้ไม่ได้'), tr('ข้อมูลและสิ่งที่แก้ค้างไว้ยังอยู่'), 'Monday') + card('', `<p style="margin-bottom:12px">${tr('ลองอ่านใหม่ ถ้ายังเป็นอยู่ ใช้หน้าเดิมไปก่อน')}</p><div class="row">${btn(tr('อ่านใหม่'), 'reread', '', 'sync')}${out(tr('เปิดหน้าเดิม'), '/', 'd')}</div>`); }
}
const waitN = () => (far() ? workNow('phone')?.waiting || 0 : asks().length);
const navHtml = (r) => { const n = waitN(); return NAV.map(([h, t, ic]) => { const on = r === h; return `<a href="#${h}" ${on ? 'aria-current="page"' : ''}>${I(ic, on ? 'ink' : 'white', 2)}<span>${t}</span>${h === 'home' && n ? `<span class="n" aria-label="${tr('รอ {0} เรื่อง', n)}">${n}</span>` : ''}</a>`; }).join(''); };
// วาดเมนูล่างใหม่เฉพาะเมื่อเปลี่ยนจริง ไม่งั้นการแตะที่คาบเกี่ยวกับการวาดจะหาย
let tabKey = ''; const fillTabs = (r) => { const k = [r, NAV.length, waitN(), pal.pcb, document.fonts.status].join(); if (k !== tabKey) { tabKey = k; fill($('#tabs'), navHtml(r)); } };
const topHtml = () => `<a href="#home" aria-label="${tr('OABC หน้าหลัก')}">${MARK(1.25)}</a><span class="g"></span><button type="button" class="btn sq" data-a="find" aria-label="${tr('ค้นหา')}">${I('find', 'ink')}</button>`;
// บรรทัดใต้เมนูบนคอม: ตอนนี้ต่อกับ Orca อยู่ไหม และอ่านล่าสุดกี่โมง
const linkLine = () => { const w = far() ? D.phone : D.work, k = w === undefined ? 'wait' : w === null || w.state === 'unavailable' ? 'down' : w.state === 'unsupported' ? 'old' : 'ok', t = clock(w?.observedAt); return `<i class="${k}"></i><span>${{ wait: tr('กำลังต่อกับ Orca'), down: tr('ต่อ Orca ไม่ได้'), old: tr('Orca รุ่นเก่า อ่านงานบอทไม่ได้'), ok: tr('ต่อกับ Orca อยู่') }[k]}${k === 'ok' && t ? ` · ${t}` : ''}</span>`; };
const stamp = () => { const e = $('#rail .link'), h = e && linkLine(); if (e && e.innerHTML !== h) e.innerHTML = h; const w = workNow(), s = { work: w?.state === 'unavailable' ? null : w?.observedAt, quota: D.quota?.units?.length ? D.quota.fetchedAt : null }; $$('[data-at]').forEach((e) => { const t = clock(s[e.dataset.at]); e.textContent = t ? tr('อ่านเมื่อ {0}', t) : ''; }); };
let lastW = 0;
function draw(top) {
  // ไม่วาดทับระหว่างนิ้วกำลังปัด วาดหลังปล่อย
  if (swipe && !top) { late = true; return; } late = false;
  const [r, id] = where(), ae = document.activeElement, inMain = ae?.closest?.('main'), a = inMain && ae.dataset.a, fid = inMain && ae.id, caret = inMain && ['text', 'search'].includes(ae.type) ? ae.selectionStart : null, typed = gate() ? $$('#main input[id]').map((e) => [e.id, e.value, e.type]) : [], opened = top ? [] : $$('#main details[open]').map((d) => d.dataset.d), dark = UI.theme === 'dark' || (UI.theme === 'auto' && matchMedia('(prefers-color-scheme:dark)').matches), key = dark ? 'dark' : 'light', bare = gate();
  pal = PAL[key]; document.documentElement.dataset.app = key; document.documentElement.dataset.fx = UI.fx ? 'on' : 'off'; lastW = document.documentElement.clientWidth; resetSwipe(); dropPanes();
  fill($('#rail'), bare ? '' : `<a class="br" href="#home">${MARK(2.5)}<span>Orca Agentic<br>Bot Console</span></a><nav class="nav" aria-label="${tr('เมนูหลัก')}">${navHtml(r)}</nav><button type="button" class="btn d find" data-a="find" title="Ctrl+K">${I('find', 'ink', 2)}${tr('ค้นหา')}</button><div class="foot"><a class="tag" href="/index.html">${tr('หน้าเดิม')}</a><p class="link" role="status"></p></div>`);
  fillTabs(r); $('#tabs').hidden = bare; $('#rail').hidden = bare; document.body.style.paddingLeft = bare ? '0' : ''; fill($('#top'), bare ? '' : topHtml()); fill($('#main'), page(r, id)); stamp(); typed.forEach(([k, v, t]) => { const e = document.getElementById(k); if (e && v) { e.value = v; if (t !== e.type) { e.type = t; e.dataset.peek = 1; } } });
  const bar = bare ? '' : TEAM.saveBar(); document.body.classList.toggle('dirty', !!bar); $('#savebar').hidden = !bar; if ($('#savebar').innerHTML !== bar) fill($('#savebar'), bar);
  opened.forEach((k) => { const d = $(`#main details[data-d="${k}"]`); if (d) d.open = true; });
  if (fid && fid !== 'main' && $('#' + fid)) { $('#' + fid).focus({ preventScroll: true }); if (caret !== null) $('#' + fid).setSelectionRange(caret, caret); } else if (a) $$('#main [data-a]').find((e) => e.dataset.a === a && !e.disabled)?.focus({ preventScroll: true }); if (!$('#sheet').open) LATE = {};
  if (top) scrollTo(0, 0); document.title = `${gate() ? tr('เข้าสู่ระบบ') : NAV.find((n) => n[0] === r)[1]} · OABC`;
  if (r !== 'setup' && !bare) SET.seen(SUBS[`${r}-${id}`] || NAV.find((n) => n[0] === r)[1]);
  FIND.fresh(); cables($('#main')); board(); prepSoon();
  // ให้ไฟบนจอเดินต่อจากเดิม ไม่เริ่มใหม่ทุกครั้งที่วาดหน้า
  $$('#main .lcd, #main .chip[aria-current]>.dot, #main .sk').forEach((e) => e.getAnimations({ subtree: true }).forEach((x) => { x.startTime = 0; }));
}
let late = false, timer = 0;
// สายแพจากจอดิจิตอลลงกลางการ์ดทุกใบที่อยู่แถวแรก
function cables(root) {
  const l = $('.lcd', root), n = l?.nextElementSibling; if (!n) return; const x0 = l.getBoundingClientRect().left, c = (n.matches('.chip,.sec') ? [n] : $$('.chip', n)).map((e) => e.getBoundingClientRect()), t = Math.min(...c.map((r) => r.top));
  c.filter((r) => r.top - t < 3).forEach((r) => { const i = document.createElement('i'); i.className = 'cab'; i.style.left = Math.round((r.left + r.right) / 2 - x0) + 'px'; l.append(i); });
}
const calm = () => matchMedia('(prefers-reduced-motion:reduce)').matches;
// ---------- ปัดซ้ายขวาเปลี่ยนเมนูหลัก ----------
// หน้าข้าง ๆ ถูกวาดรอไว้ใน .pane แล้วเลื่อนติดกันไปพร้อมนิ้ว ปัดได้จากทุกหน้า รวมหน้าย่อย ปลายทางคือหน้าแรกของเมนูถัดไป
const panes = {}, menuIx = () => { return gate() ? -1 : Math.max(0, NAV.findIndex((n) => n[0] === route())); };
let swipe = null, landed = 0, prepT = 0;
const shift = (e, x, ms) => { e.style.transition = ms ? `transform ${ms}ms cubic-bezier(.22,.8,.3,1)` : 'none'; e.style.transform = x === null ? '' : `translate3d(${x}px,0,0)`; };
function paneFor(i) {
  if (!NAV[i] || panes[i]) return panes[i] || null; const e = document.createElement('div'), keep = LATE; e.className = 'pane'; e.dataset.r = NAV[i][0]; e.inert = true; e.setAttribute('aria-hidden', 'true');
  e.innerHTML = '<div class="bd"></div><header class="top"></header><main></main>'; $('#tabs').before(e); LATE = {}; fill($('.top', e), topHtml()); fill($('main', e), page(NAV[i][0])); LATE = keep;
  $$('[id]', e).forEach((x) => x.removeAttribute('id')); cables($('main', e)); board(e); return panes[i] = e;
}
function dropPanes() { for (const i in panes) { panes[i].remove(); delete panes[i]; } }
const canSwipe = () => !wide() && !$('#sheet').open && menuIx() >= 0;
function prepSoon() { clearTimeout(prepT); if (!matchMedia('(any-pointer:coarse)').matches) return; const later = window.requestIdleCallback || ((f) => setTimeout(f, 30)), one = (d) => later(() => { if (!swipe && canSwipe()) paneFor(menuIx() + d); }); prepT = setTimeout(() => { one(1); one(-1); }, 250); }
function resetSwipe() { if (!swipe) return; clearTimeout(swipe.timer); swipe = null; for (const e of [$('#main'), $('#bd'), $('#top')]) { shift(e, null); e.style.transition = e.style.willChange = ''; } Object.values(panes).forEach((e) => e.classList.remove('on')); }
// ปล่อยนิ้วโดยไม่เปลี่ยนเมนู ถ้ามีข้อมูลใหม่มาระหว่างปัด ค่อยวาดตอนนี้
function calmDown() { resetSwipe(); if (late) draw(); }
function moveTo(s, x, ms) {
  s.dx = x; const side = x < 0 ? 1 : x > 0 ? -1 : s.side || 1, p = paneFor(s.at + side); if (side !== s.side) { panes[s.at + s.side]?.classList.remove('on'); s.side = side; p?.classList.add('on'); p?.classList.toggle('own', s.y0 > 0); }
  s.pane = p; shift($('#main'), x, ms); if (p) { shift($('#bd'), x, ms); if (s.y0 > 0) shift($('#top'), x, ms); shift(p, x + side * s.w, ms); } else shift($('#bd'), 0, ms);
}
function release(s, go, v) {
  const left = go ? s.w - Math.abs(s.dx) : Math.abs(s.dx), ms = calm() ? 0 : clamp(left / Math.max(v, 1.1), 120, 300) | 0, to = go ? s.at + s.side : s.at, side = s.side;
  s.fin = () => { clearTimeout(s.timer); if (!go) return calmDown(); if (location.hash !== '#' + NAV[to][0]) landed++; location.hash = NAV[to][0]; draw(true); };
  if (go) fillTabs(NAV[to][0]); if (!ms) return s.fin(); $('#main').offsetWidth; const x = go ? -side * s.w : 0;
  for (const e of [$('#main'), $('#bd'), ...(s.y0 > 0 ? [$('#top')] : [])]) if (s.pane || e.id === 'main') shift(e, x, ms); if (s.pane) shift(s.pane, x + side * s.w, ms); s.timer = setTimeout(s.fin, ms + 20);
}
addEventListener('touchstart', (e) => {
  const el = e.target, t = e.touches[0]; if (swipe?.fin && el.closest?.('#tabs')) swipe.fin(); if (e.touches.length > 1) { if (swipe && !swipe.fin) release(swipe, false, 1); return; }
  if (!el.closest || el.closest('input:focus,dialog,#tabs,#savebar,#toast')) return; swipe?.fin?.(); if (!canSwipe() || t.clientX < 10 || t.clientX > innerWidth - 10) return;
  const s = { x: t.clientX, y: t.clientY, at: menuIx(), w: document.documentElement.clientWidth, y0: scrollY, side: 0, dx: 0, log: [] }; let on = 0, dead = 0;
  const mv = (e) => {
    if (dead || (on && swipe !== s) || s.fin) return; const t = e.touches[0]; let x = t.clientX - s.x; const y = t.clientY - s.y;
    if (!on) { if (Math.abs(y) > 10 && Math.abs(y) > Math.abs(x)) { dead = 1; return; } if (Math.abs(x) < 10 || Math.abs(x) < 1.3 * Math.abs(y) || swipe) return; on = 1; swipe = s; s.x = t.clientX; s.y0 = scrollY; x = 0; $('#main').style.willChange = $('#bd').style.willChange = 'transform'; }
    if (e.cancelable) e.preventDefault(); // ไม่ให้เบราว์เซอร์นับเป็นการปัดของมันเอง ไม่งั้นการแตะครั้งถัดไปจะหาย
    s.log.push([e.timeStamp, x]); while (s.log.length > 2 && e.timeStamp - s.log[0][0] > 90) s.log.shift(); if (!x) return; moveTo(s, NAV[s.at + (x < 0 ? 1 : -1)] ? clamp(x, -s.w, s.w) : clamp(x * 0.22, -56, 56), 0);
  }, up = (e) => {
    for (const [n, f] of [['touchmove', mv], ['touchend', up], ['touchcancel', up]]) el.removeEventListener(n, f); if (!on || swipe !== s || s.fin) return;
    const [a, b] = [s.log[0], s.log.at(-1)], still = e.timeStamp - b[0] > 90, v = still || b[0] === a[0] ? 0 : (b[1] - a[1]) / (b[0] - a[0]), fwd = -s.side * v; if (!s.side) return calmDown();
    release(s, e.type === 'touchend' && !!s.pane && (fwd > 0.3 || (Math.abs(s.dx) > s.w * 0.35 && fwd > -0.15)), Math.abs(v));
  };
  // ฟังที่ชิ้นที่แตะ เพราะถ้าหน้าถูกวาดใหม่กลางทาง เหตุการณ์จะยังส่งมาที่ชิ้นเดิม
  for (const [n, f] of [['touchmove', mv], ['touchend', up], ['touchcancel', up]]) el.addEventListener(n, f, { passive: false });
}, { passive: true });


// ---------- กล่องเด้ง และข้อความล่างจอ ----------
let undo = null, sheetFn = null;
function toast(t, back) {
  undo = back || null; const e = $('#toast'), host = $('#sheet').open ? $('#sheet') : document.body; if (e.parentNode !== host) host.append(e); e.hidden = false; e.innerHTML = `<span>${esc(t)}</span>${back ? `<button type="button" data-a="undo">${tr('เลิกทำ')}</button>` : ''}`;
  clearTimeout(timer); timer = setTimeout(() => { e.hidden = true; undo = null; }, back ? 8000 : Math.max(4000, t.length * 70));
}
const head = (t) => `<div class="sh"><h2 id="sheetTitle">${H3(t, '#ffffff')}</h2><button type="button" class="btn c sq" data-a="close" aria-label="${tr('ปิด##close')}">${I('x', 'ink')}</button></div>`;
// เปิดหรือวาดกล่องซ้ำ focus คือปุ่มที่ต้องอยู่ในมือต่อหลังวาดใหม่
function sheet(fn, focus) {
  const d = $('#sheet'), t = $('#toast'), same = d.open && sheetFn === fn, y = same ? d.scrollTop : 0; if (d.contains(t)) document.body.append(t); sheetFn = fn; d.classList.toggle('finds', fn === FIND.view); fill(d, fn()); if (!d.open) d.showModal(); d.scrollTop = y;
  if (focus) $$('[data-a]', d).find((e) => e.dataset.a === focus)?.focus({ preventScroll: true }); else { const n = $('#nm', d); if (n) { n.focus(); n.select(); } }
}
const closeSheet = () => { const d = $('#sheet'); if (d.open) d.close(); };
$('#sheet').addEventListener('close', () => { if ($('#sheet').open) return; const t = $('#toast'); if (t.parentNode !== document.body) document.body.append(t); const was = sheetFn; sheetFn = null; TEAM.dialogClosed(); SET.closed(was); });
// กล่องเตือนอยู่บนสุดของหน้าทีม คนที่กดบันทึกจากที่อื่นต้องถูกพาไปเห็น
let toNotice = false;
const say = (t) => { if (['REVIEW_READY', 'CHECK_FAILED'].some((k) => t === ED.message(k))) toNotice = true; else toast(t); };
function showNotice() {
  if (!toNotice || !ED.view().notice) return; const [r, id] = where();
  if (r !== 'team' || ['bots', 'blocked'].includes(id) || id.startsWith('bot-')) { location.hash = 'team'; return; }
  const n = $('#notice'); if (!n) return; toNotice = false; $('#toast').hidden = true; n.focus({ preventScroll: true }); n.scrollIntoView({ block: 'center' });
}
const ED = makeEditor({ api, far, changed: () => { draw(); showNotice(); }, say, lost: () => lock(), dialog: (d) => TEAM.dialog(d), closeDialog: (id) => TEAM.dialogGone(id), saved: (op) => { if (op !== 'Delete') readSnap(); } });
const KIT = { esc, btn, lcd, card, li, warn, empty, led, opts, tabs, fold, D, ED, PROV, face, wide, sheet, head, close: closeSheet, toast, pcOnly, wait2, clock, askBox, need, readWork, redraw: () => draw(), lost: () => lock(), far, UI, out, sheetNow: () => sheetFn, work: () => workNow('work'), ago, units, unitOf, unitState, unitWord, unitLeft, reload() { ED.load(); readSnap(); readQuota(); }, async enter() { closeSheet(); await boot(); scrollTo(0, 0); } };
const TEAM = makeTeam(KIT), FIND = makeFind({ ...KIT, depts: () => TEAM.depts() }), PROJ = makeProjects(KIT), SET = makeSettings(KIT), DOOR = makeDoor({ ...KIT, redraw: () => { draw(); DOOR.hold(); } }); DOOR.take();
// ปุ่มของทุกหน้าอยู่รวมกัน ชื่อซ้ำแล้วปุ่มหนึ่งจะไปเปิดของอีกหน้าโดยไม่มีใครรู้ จึงฟ้องใน console
const joined = (...sets) => { const all = {}; for (const set of sets) for (const k in set) { if (k in all) console.error(`OABC: two pages use the button name ${k}`); all[k] = set[k]; } return all; };
const ACT = {
  ...joined(TEAM.ACT, PROJ.ACT, SET.ACT, DOOR.ACT), close: closeSheet, find() { FIND.show(); }, copyNo(n) { SET.copy(String(n)); }, undo() { const f = undo; undo = null; $('#toast').hidden = true; f?.(); },
  async listLoad(k) { if (busy) return; busy = true; toast(tr('กำลังอ่านใหม่')); await (k === 'snap' ? readSnap() : read(k, k === 'reports' ? '/api/oabc/reports?fresh=1&now=1' : LISTS[k] + '?fresh=1')); busy = false; toast(k !== 'snap' && ['unavailable', 'unsupported'].includes(D[k]?.state) ? tr('ยังต่อ Orca ไม่ได้') : D[k] ? tr('อ่านข้อมูลใหม่แล้ว') : tr('อ่านไม่ได้ ลองอีกครั้ง')); },
  reread, lang(k) { if (k === tr.lang) return; if (ED.view().status.hasUnsavedWork) return toast(tr('บันทึกหรือทิ้งที่แก้ไว้ก่อน แล้วค่อยเปลี่ยนภาษา')); if (tr.set(k)) location.reload(); else toast(tr('เบราว์เซอร์ไม่ยอมให้จำภาษา')); }, theme(k) { UI.theme = k; keepUi(); draw(); }, fx() { UI.fx = !UI.fx; keepUi(); draw(); },
  async open(key, n) {
    if (busy) return; busy = true; toast(tr('กำลังเปิดแชตใน Orca'));
    try { const r = await api('/api/oabc/bot-work/open', { method: 'POST', body: JSON.stringify({ key }) }); if (r.status === 401) lock(); else if (r.status === 404) { toast(tr('เรื่องนี้ไม่ได้รอแล้ว')); readWork(true); } else toast(r.ok ? tr('เปิดแชตแล้ว สลับไปที่หน้าต่าง Orca') : tr('เปิดให้ไม่ได้ เปิด Orca แล้วดูเรื่องที่ {0}', n)); } catch { toast(tr('โปรแกรม OABC ไม่ตอบ')); }
    busy = false;
  },
};
document.addEventListener('click', (e) => {
  if (e.target.id === 'sheet') return closeSheet();
  if (e.target.closest('[data-skip]')) { e.preventDefault(); return $('#main').focus(); }
  const b = e.target.closest('[data-a]'); if (!b || b.disabled) return; const [f, ...a] = b.dataset.a.split('|'); ACT[f]?.(...a);
});
new ResizeObserver(() => { if (!swipe) board(); }).observe($('#main'));
document.addEventListener('submit', (e) => { e.preventDefault(); const f = e.target; if (f.id === 'setf') return SET.submit(f); if (f.id === 'doorf') return DOOR.submit(f); const n = $('#nm', f), v = n.value.trim(); if (!v) return n.focus(); const go = TEAM.FORM[f.dataset.form]; go(v, f); closeSheet(); });
const filter = (e) => { const k = e.target.dataset?.flt; if (k && !e.isComposing) { PROJ.filter(k, e.target.value); draw(); } };
document.addEventListener('input', filter); document.addEventListener('compositionend', filter);
addEventListener('hashchange', () => { if (DOOR.take()) return draw(true); if (landed) { landed--; return; } closeSheet(); draw(true); showNotice(); });
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (document.documentElement.clientWidth !== lastW) draw(); }, 150); });
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', () => draw());
const fonts = Promise.all([500, 600, 700].map((w) => document.fonts.load(`${w} 18px "Chakra Petch"`, 'กA').catch(() => 0)));
Promise.race([fonts, new Promise((r) => setTimeout(r, 4000))]).then(() => { draw(true); document.body.dataset.ok = 1; boot(); fonts.then(() => { CACHE.clear(); draw(); }); });
}

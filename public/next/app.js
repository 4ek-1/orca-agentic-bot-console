// OABC หน้าใหม่ รอบ 1: หน้าหลักอ่านข้อมูลจริงอย่างเดียว เมนูอื่นยังพาไปหน้าเดิม
// ข้อมูลมาจาก API บนเครื่องนี้เท่านั้น ข้อความทุกชิ้นที่มาจากบอทต้องผ่าน esc() หรือวาดเป็นพิกเซล ห้ามใส่เป็น HTML ตรง ๆ
{
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wide = () => matchMedia('(min-width:960px)').matches, clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- ข้อมูล ----------
// แต่ละก้อนเป็น undefined ตอนยังไม่เคยอ่าน และ null เมื่ออ่านไม่ได้
const D = { auth: undefined, snap: undefined, work: undefined, quota: undefined }, WORK_EVERY = 30000;
let workAt = 0, busy = false;
async function api(path, options) {
  const r = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json', ...(options?.body ? { 'content-type': 'application/json' } : {}) }, ...options });
  const body = await r.json().catch(() => null); return { status: r.status, ok: r.ok, body };
}
// วาดใหม่เฉพาะเมื่อข้อมูลเปลี่ยนจริง เวลาอ่านล่าสุดเปลี่ยนอย่างเดียวไม่นับ
const same = (a, b) => { const k = (v) => JSON.stringify(v, (n, x) => (['observedAt', 'checkedAt', 'fetchedAt', 'revision', 'cacheAgeMinutes'].includes(n) ? undefined : x)); return k(a) === k(b); };
function put(name, value) { const changed = !same(D[name], value); D[name] = value; if (changed) draw(); else stamp(); }
async function read(name, path) {
  try {
    const r = await api(path); if (r.status === 401) return lock(); put(name, r.ok ? r.body : r.status === 403 && name !== 'quota' ? { remote: true } : null);
  } catch { put(name, null); }
}
async function lock() { D.auth = { authenticated: false }; closeFeed(); draw(true); }
const readSnap = () => read('snap', '/api/oabc/snapshot'), readQuota = () => read('quota', '/api/quota');
const readWork = (fresh) => { workAt = Date.now(); return read('work', '/api/oabc/bot-work' + (fresh ? '?fresh=1' : '')); };
let feed = null;
const closeFeed = () => { feed?.close(); feed = null; };
function openFeed() {
  if (feed || !window.EventSource || D.snap?.remote) return; feed = new EventSource('/api/oabc/events');
  feed.addEventListener('snapshot-changed', () => { readSnap(); readQuota(); });
}
async function boot() {
  try { const r = await api('/api/auth-state'); D.auth = r.ok ? r.body : null; } catch { D.auth = null; }
  draw(); if (!D.auth?.authenticated) return;
  await Promise.all([readSnap(), readQuota(), readWork()]); openFeed();
}
async function reread() { if (busy) return; busy = true; toast('กำลังอ่านใหม่'); if (!D.auth?.authenticated) await boot(); else await Promise.all([readSnap(), readQuota(), readWork(true)]); busy = false; toast(D.work === null || D.work?.state === 'unavailable' ? 'ยังต่อ Orca ไม่ได้' : 'อ่านข้อมูลใหม่แล้ว'); }
const live = () => !document.hidden && D.auth?.authenticated && !D.work?.remote;
setInterval(() => { if (live() && Date.now() - workAt >= WORK_EVERY) readWork(); }, 5000);
document.addEventListener('visibilitychange', () => { if (live() && Date.now() - workAt > 10000) { readWork(); readSnap(); } });

// ---------- คำและสถานะ ----------
const LED = { ready: ['#f7f3ea', '#25292f', 'check', 'พร้อมใช้'], stop: ['#b54c42', '#ffffff', 'stop', 'หยุดพัก'], reserve: ['#e3a26c', '#25292f', 'shield', 'กันไว้ให้ผู้ประสาน'], high: ['#f3cda8', '#25292f', 'up2', 'ใช้ไปเยอะ'], unreadable: ['#c9c3b4', '#25292f', 'ask', 'อ่านไม่ได้'], unsure: ['#c9c3b4', '#25292f', 'ask', 'รอยืนยัน'], mismatch: ['#f3cda8', '#25292f', 'warn', 'บัญชีไม่ตรง'],
  'needs-you': ['#e3a26c', '#25292f', 'bell', 'รอคุณตอบ'], 'in-progress': ['#416f97', '#ffffff', 'play', 'กำลังทำงาน'], waiting: ['#a9cbe0', '#25292f', 'pause', 'รอเรื่องอื่นอยู่'], idle: ['#f7f3ea', '#25292f', 'check', 'ว่าง'], paused: ['#c9c3b4', '#25292f', 'pause', 'พักไว้'], unknown: ['#c9c3b4', '#25292f', 'ask', 'ไม่ทราบสถานะ'], use: ['#416f97', '#ffffff', 'check', 'ใช้อยู่'] };
const led = (k) => { const [c, t, i, n] = LED[k] || LED.unknown; return `<span class="led" style="--c:${c};--t:${t}">${I(i, t, 1.5)}${n}</span>`; };
const DAY = { hour: '2-digit', minute: '2-digit', hour12: false };
const clock = (v) => { const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v); if (!v || isNaN(d)) return ''; const t = d.toLocaleTimeString('th-TH', DAY); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${t}`; };
// หุ่นยนต์: ชื่อที่มีภาพของตัวเองใช้ภาพนั้น ชื่ออื่นได้ภาพเดิมทุกครั้งจากชื่อ
const FACES = ['Tuesday', 'Saturday', 'Wednesday', 'Friday', 'Monday', 'Sunday'];
const face = (n) => FACES.find((f) => f.toLowerCase() === String(n).trim().toLowerCase()) || FACES[[...String(n)].reduce((a, c) => (a * 31 + c.codePointAt(0)) % 9973, 7) % FACES.length];

// ---------- ชิ้นส่วน ----------
const btn = (t, a, c = '', i = '', x = '') => `<button type="button" class="btn ${c}" data-a="${a}" ${x}>${i ? I(i, 'ink', 2) : ''}${H3(t, 'ink', 30)}</button>`;
const out = (t, h, c = '', i = '') => `<a class="btn ${c}" href="${h}">${i ? I(i, 'ink', 2) : ''}${H3(t, 'ink', 30)}</a>`;
const lcd = (t, s, art) => `<section class="lcd"><div><div class="row"><div class="g"><h1>${H1(t)}</h1>${s ? `<p>${esc(s)}</p>` : ''}</div>${IC[art] ? I(art, 'lcd', 4) : B(face(art), 3.5, 'lcd')}</div></div></section>`;
const card = (h, body, o = '', right = '') => `<section class="chip ${o}"><i class="dot"></i>${h || right ? `<div class="hd">${h ? `<h2>${H2(h, 'silk', right ? 60 : 0)}</h2>` : ''}${right}</div>` : ''}${body}</section>`;
const li = (a) => `<ul class="li">${a.map((x) => `<li>${x}</li>`).join('')}</ul>`, warn = (h) => `<div class="warn">${I('warn', 'ink', 2)}<div>${h}</div></div>`;
const empty = (art, t, s) => `<div class="empty">${IC[art] ? I(art, 'silk', 4) : B(art, 4)}<div>${H3(t)}</div><p class="m">${s}</p></div>`;
const wait2 = '<div class="sk"></div><div class="sk"></div>', opts = (k, v, list) => `<div class="opts" role="radiogroup">${list.map(([id, t]) => `<button type="button" class="op" role="radio" aria-checked="${v === id}" data-a="${k}|${id}">${t}</button>`).join('')}</div>`;

// ---------- หน้าหลัก ----------
const asks = () => D.work?.asks || [];
function askBox(a) {
  const many = a.questions.length > 1, qs = a.questions.length ? a.questions : [{ text: a.context || a.title, options: [], multi: false }];
  const body = qs.map((q, n) => `<p class="askq">${many ? `${n + 1}. ` : ''}${esc(q.text)}</p>${q.options.length ? `<ul class="ans" aria-label="ตัวเลือก">${q.options.map((o) => `<li>${I(o.recommended ? 'check' : 'next', 'silk', 1.5)}<span class="g">${esc(o.label)}${o.recommended ? ' (บอทแนะนำ)' : ''}${o.detail ? `<small>${esc(o.detail)}</small>` : ''}</span></li>`).join('')}</ul>${q.multi ? '<p class="m" style="margin:-6px 0 10px">เลือกได้มากกว่าหนึ่งข้อ</p>' : ''}` : ''}`).join('');
  return `<div class="row" style="align-items:flex-start">${B(face(a.botName), 2.5)}<div class="g"><p class="m">${esc(a.botName)} · เรื่องที่ ${a.number}${a.askedAt ? ` · ถามเมื่อ ${clock(a.askedAt)}` : ''}</p>${a.questions.length ? `<p style="font-weight:600;margin-bottom:4px">${esc(a.title)}</p>${a.context ? `<p class="m askc">${esc(a.context)}</p>` : ''}` : ''}${body}</div></div><div class="row">${a.canOpen ? btn('ไปตอบใน Orca', `open|${a.key}|${a.number}`, '', 'chat') : `<p class="m">เปิด Orca แล้วดูเรื่องที่ ${a.number} ของ ${esc(a.botName)}</p>`}</div>`;
}
const botRow = (b) => `<div class="tap"><span class="face n">${B(face(b.name), 2.5)}</span><span class="g"><b>${esc(b.name)}</b>${b.doing ? `<span class="m" style="display:block">${esc(b.doing)}</span>` : ''}</span>${led(b.status)}</div>`;
const PROV = { claude: 'Claude', codex: 'Codex', opencodeGo: 'OpenCode Go', antigravity: 'Antigravity' }, POOL = { pool_851e43bd: 'AG Gemini', pool_eeda9c8d: 'AG Claude/GPT' };
const unitName = (u) => POOL[u.pool] || PROV[u.provider] || 'ค่ายอื่น', RANK = ['stop', 'mismatch', 'reserve', 'high', 'unreadable', 'ready', 'unsure'], // ใช้ไป 0% แต่ไม่มีเวลาเริ่มรอบใหม่: เซิร์ฟเวอร์ถือว่ายังไม่รู้ จึงบอกว่ารอยืนยัน ไม่ใช่อ่านไม่ได้
  noReset = (u) => u.status === 'unreadable' && !u.error && [u.fiveHour, u.weekly, u.monthly].some((w) => w?.usedPercent === 0 && !w.resetsAt), unitState = (u) => u.accountMismatch ? 'mismatch' : noReset(u) ? 'unsure' : u.status;
function quotaBox(u, stop) {
  const s = unitState(u), c = { stop: '#b54c42', reserve: '#e3a26c', high: '#e3a26c', mismatch: '#e3a26c' }[s] || '#416f97', W = [['5 ชม.', u.fiveHour, stop?.fiveHour], ['สัปดาห์', u.weekly, stop?.weekly], ['เดือน', u.monthly, stop?.monthly]].filter((w) => typeof w[1]?.usedPercent === 'number');
  const bar = ([n, w, st]) => { const v = Math.round(w.usedPercent), lim = typeof st === 'number' ? st : 101; return `<div class="row"><small>${n}</small><span class="meter" role="img" aria-label="${n} ใช้ไป ${v}%${lim <= 100 ? ` หยุดที่ ${lim}%` : ''}" style="--c:${c}">${[...Array(20)].map((_, i) => `<i class="${i < (v > 0 ? Math.max(1, Math.round(v / 5)) : 0) ? 'f' : ''} ${i === Math.round(lim / 5) ? 'l' : ''}"></i>`).join('')}</span><b>${v}%</b></div>`; };
  const over = W.find(([, w, st]) => typeof st === 'number' && w.usedPercent >= st) || W[0], back = clock(over?.[1]?.resetsAt);
  const note = s === 'stop' ? (back ? `รอบใหม่เริ่ม ${back}` : 'รอรอบใหม่') : s === 'mismatch' ? 'ตัวเลขนี้มาจากอีกบัญชี ตรวจบัญชีใน Orca' : s === 'unsure' ? 'ได้เลข 0% แต่ไม่มีเวลาเริ่มรอบใหม่ ระบบจึงยังไม่นับว่าพร้อมใช้' : s === 'reserve' ? 'คนทำและคนตรวจใช้ไม่ได้ ผู้ประสานยังใช้ต่อได้' : '';
  return `<div class="q ${s === 'stop' ? 'bad' : ''}"><div class="row" style="flex-wrap:wrap"><div class="g">${H3(unitName(u), 'silk', 90)}</div>${led(s)}</div>${W.map(bar).join('')}${note ? `<p class="m">${note}</p>` : ''}</div>`;
}
const NOTE = { 'project-bindings-corrupt': 'ไฟล์โปรเจกต์อ่านไม่ได้ แอปยังไม่ได้แตะไฟล์นั้น', 'quota-policy-corrupt': 'ไฟล์เกณฑ์โควตาอ่านไม่ได้ แอปยังไม่ได้แตะไฟล์นั้น' };
const pcOnly = () => empty('pc', 'ดูได้บนคอม', 'เรื่องของบอทเปิดดูได้เฉพาะบนคอมเครื่องที่ติดตั้ง OABC');
const NOQUOTA = { 'reading-stale': 'ตัวเลขที่จดไว้ล่าสุดเก่าเกินไป และถามจาก Orca ไม่สำเร็จ ลองเปิด Orca แล้วกดอ่านใหม่', 'thresholds-unreadable': 'หาไฟล์เกณฑ์โควตาไม่เจอ ตรวจที่อยู่ไฟล์ในตั้งค่าของหน้าเดิม' };
function home() {
  const w = D.work, s = D.snap, A = asks(), n = A.length, B2 = w?.bots || [], work = B2.filter((b) => b.status === 'in-progress').length, down = w === null || w?.state === 'unavailable', old = w?.state === 'unsupported', far = w?.remote;
  const [t, sub, art] = w === undefined ? ['กำลังอ่าน', 'รอข้อมูลจาก Orca สักครู่', 'sync'] : far ? ['OABC', 'เปิดจากเครื่องอื่นอยู่', 'phone'] : down ? ['ต่อ Orca ไม่ได้', 'เปิด Orca บนคอมเครื่องนี้ แล้วกดอ่านใหม่', 'Monday'] : old ? ['อ่านงานบอทไม่ได้', 'Orca รุ่นนี้ยังไม่บอกว่าบอททำอะไรอยู่', 'Monday'] : [n ? `มี ${n} เรื่อง` : 'ไม่มีอะไรรอ', `${n ? 'รอคุณตอบ · ' : ''}${B2.length ? `บอททำงานอยู่ ${work} ตัว` : 'ยังไม่พบบอทใน Orca'}`, n ? A[0].botName : 'Friday'];
  const al = []; if (w?.state === 'partial') al.push(`อ่านงานของ ${esc(B2.filter((b) => b.status === 'unknown').map((b) => b.name).join(' ') || 'บอทบางตัว')} ไม่ได้ เรื่องที่รออาจไม่ครบ`); if (w?.truncated) al.push('งานเยอะเกินที่หน้านี้แสดงได้ ดูทั้งหมดใน Orca'); if (s === null) al.push('อ่านข้อมูลของ OABC ไม่ได้ ลองกดอ่านใหม่');
  const ask = card('รอคุณตอบ', w === undefined ? wait2 : far ? pcOnly() : down || old ? empty('ask', 'ยังไม่รู้', 'ถ้าบอทถามอะไรไว้ ให้ดูใน Orca ก่อน') : n ? li(A.map(askBox)) : w.state === 'partial' ? empty('ask', 'ไม่พบเรื่องที่รอ', 'แต่มีบอทบางตัวที่อ่านไม่ได้') : empty('Friday', 'ไม่มีเรื่องค้าง', 'ถ้าบอทติดอะไร จะขึ้นที่นี่ก่อนเสมอ'));
  const team = card('ทีมตอนนี้', w === undefined ? wait2 : far ? '<p class="m">ดูได้บนคอม</p>' : B2.length ? li(B2.map(botRow)) : `<p class="m">${down ? 'ต่อ Orca ไม่ได้ จึงไม่รู้ว่าบอททำอะไรอยู่' : 'ยังไม่พบบอทใน Orca'}</p>`);
  const q = D.quota, stop = s?.quotaPolicy?.stop || q?.thresholds?.gates?.stop, U = [...(q?.units || [])].sort((a, b) => RANK.indexOf(unitState(a)) - RANK.indexOf(unitState(b)));
  const quota = card('โควตาที่ใช้ไป', q === undefined ? wait2 : U.length ? li(U.map((u) => quotaBox(u, stop))) + `<div class="ln"></div><p class="m">${stop ? 'เส้นตั้งคือจุดที่หยุดใช้ค่ายนั้น · ' : ''}<span data-at="quota"></span>${q.stale ? ' · ข้อมูลเก่า' : ''}</p>` : `<p><b>ยังอ่านโควตาไม่ได้</b></p><p class="m">${NOQUOTA[q?.errorCode] || 'โปรแกรม OABC ไม่ตอบเรื่องโควตา ลองกดอ่านใหม่'}</p>`, 'o');
  const p = s?.home?.activeProfile, prof = card('โปรไฟล์', s === undefined ? wait2 : p ? `<div class="row"><div class="g">${H3(p.name, 'silk', 90)}<p class="m">ชุดโมเดลของทั้งทีม</p></div>${led('use')}</div>` : `<p class="m">${s?.remote ? 'ดูได้บนคอม' : 'ยังไม่ได้เลือกโปรไฟล์'}</p>`);
  const N = s?.home?.needsYou || [], bad = [...new Set(N.map((x) => NOTE[x.id] || 'รายชื่อแผนกมีเรื่องควรตรวจ ดูในหน้าเดิม'))], look = bad.length ? card('ควรดู', li(bad.map((x) => `<div class="row">${I('warn')}<p class="g">${x}</p></div>`))) : '';
  return lcd(t, sub, art) + (al.length ? `<div class="sec">${al.map(warn).join('')}</div>` : '') + `<div class="cols"><div>${ask}${team}${wide() ? prof : ''}</div><div>${quota}${wide() ? '' : prof}${look}${card('', `<div class="row">${btn('อ่านใหม่', 'reread', 'd', 'sync')}</div><p class="m" style="margin-top:8px"><span data-at="work"></span></p>`)}</div></div>`;
}

// ---------- เมนูที่ยังไม่ย้าย ----------
const SOON = { team: ['ทีมบอท', 'team', 'โปรไฟล์ แผนก คนทำ คนตรวจ และรายการห้ามใช้', '/#bots'], projects: ['โปรเจกต์', 'folder', 'โปรเจกต์ ประวัติ และรายงาน', '/#projects'] };
const soon = (k) => { const [t, ic, what, href] = SOON[k]; return lcd(t, 'ส่วนนี้ยังใช้หน้าเดิม', ic) + `<div class="cols">${card('ยังไม่ย้ายมา', `<p style="margin-bottom:12px">${what} จะมาในรอบ 2 ระหว่างนี้ใช้หน้าเดิมได้ตามปกติ</p><div class="row">${out('เปิดหน้าเดิม', href, '', 'next')}</div>`)}</div>`; };
const setup = () => lcd('ตั้งค่า', 'หน้าตาของหน้าใหม่ เก็บไว้ในเครื่องนี้', 'gear') + `<div class="cols">${card('หน้าตา', `<p><b>ธีม</b></p>${opts('theme', UI.theme, [['auto', 'ตามเครื่อง'], ['light', 'สว่าง'], ['dark', 'มืด']])}<div class="ln"></div><div class="set"><div class="g"><b>เอฟเฟกต์แสงไฟ</b><p class="m">ไฟวิ่ง แสงบนจอ และโลโก้ขยับ</p></div><span class="end"><button type="button" class="sw" role="switch" aria-checked="${UI.fx}" aria-label="เอฟเฟกต์แสงไฟ" data-a="fx"></button></span></div>`)}${card('ตั้งค่าอื่น', `<p style="margin-bottom:12px">โควตา มือถือ รหัสผ่าน และสำรองข้อมูล จะมาในรอบ 3 ระหว่างนี้ใช้หน้าเดิมได้ตามปกติ</p><div class="row">${out('เปิดหน้าเดิม', '/#settings', '', 'next')}</div>`, 'o')}</div>`;
const door = () => { const a = D.auth; return a === undefined ? lcd('กำลังเปิด', 'รอสักครู่', 'sync') : a === null ? lcd('เปิดไม่ได้', 'โปรแกรม OABC ไม่ตอบ', 'Monday') + `<div class="cols">${card('', `<p style="margin-bottom:12px">ตรวจว่า OABC ยังเปิดอยู่ แล้วลองอีกครั้ง</p><div class="row">${btn('ลองใหม่', 'reread', '', 'sync')}</div>`)}</div>` : lcd('เข้าสู่ระบบก่อน', a.settingsError ? 'ไฟล์ตั้งค่าของ OABC อ่านไม่ได้' : 'หน้าใหม่ใช้รหัสเดียวกับหน้าเดิม', 'lock') + `<div class="cols">${card('', `<p style="margin-bottom:12px">เข้าสู่ระบบที่หน้าเดิม แล้วกลับมาเปิดหน้านี้อีกครั้ง</p><div class="row">${out('ไปหน้าเข้าสู่ระบบ', '/', '', 'lock')}</div>`)}</div>`; };

// ---------- หน้าตาที่จำไว้ในเครื่อง ----------
const KEY = 'oabc-next-ui', UI = { theme: 'auto', fx: true };
try { const v = JSON.parse(localStorage.getItem(KEY)); if (['auto', 'light', 'dark'].includes(v?.theme)) UI.theme = v.theme; if (typeof v?.fx === 'boolean') UI.fx = v.fx; } catch { /* ใช้ค่าเริ่มต้น */ }
const keepUi = () => { try { localStorage.setItem(KEY, JSON.stringify(UI)); } catch { /* เก็บไม่ได้ก็ใช้ต่อในหน้านี้ */ } };

// ---------- วาดหน้าจอ ----------
const NAV = [['home', 'หน้าหลัก', 'home'], ['team', 'ทีมบอท', 'team'], ['projects', 'โปรเจกต์', 'folder'], ['setup', 'ตั้งค่า', 'gear']];
const route = () => { const h = location.hash.slice(1); return NAV.some((n) => n[0] === h) ? h : 'home'; }, gate = () => !D.auth?.authenticated;
const page = (r) => (gate() ? door() : r === 'home' ? home() : r === 'setup' ? setup() : soon(r));
const navHtml = (r) => { const n = asks().length; return NAV.map(([h, t, ic]) => { const on = r === h; return `<a href="#${h}" ${on ? 'aria-current="page"' : ''}>${I(ic, on ? 'ink' : 'white', 2)}<span>${t}</span>${h === 'home' && n ? `<span class="n" aria-label="รอ ${n} เรื่อง">${n}</span>` : ''}</a>`; }).join(''); };
// วาดเมนูล่างใหม่เฉพาะเมื่อเปลี่ยนจริง ไม่งั้นการแตะที่คาบเกี่ยวกับการวาดจะหาย
let tabKey = ''; const fillTabs = (r) => { const k = [r, asks().length, pal.pcb, document.fonts.status].join(); if (k !== tabKey) { tabKey = k; fill($('#tabs'), navHtml(r)); } };
const topHtml = () => `<a href="#home" aria-label="OABC หน้าหลัก">${MARK(1.25)}</a><span class="g"></span><a class="tag" href="/">หน้าเดิม</a>`;
const stamp = () => { const s = { work: D.work?.observedAt, quota: D.quota?.fetchedAt }; $$('[data-at]').forEach((e) => { const t = clock(s[e.dataset.at]); e.textContent = t ? `อ่านเมื่อ ${t}` : ''; }); };
let lastW = 0;
function draw(top) {
  // ไม่วาดทับระหว่างนิ้วกำลังปัด วาดหลังปล่อย
  if (swipe && !top) { late = true; return; } late = false;
  const r = route(), a = document.activeElement?.closest?.('main') && document.activeElement.dataset.a, dark = UI.theme === 'dark' || (UI.theme === 'auto' && matchMedia('(prefers-color-scheme:dark)').matches), key = dark ? 'dark' : 'light', bare = gate();
  pal = PAL[key]; document.documentElement.dataset.app = key; document.documentElement.dataset.fx = UI.fx ? 'on' : 'off'; lastW = document.documentElement.clientWidth; resetSwipe(); dropPanes();
  fill($('#rail'), bare ? '' : `<a class="br" href="#home">${MARK(2.5)}<span>Orca Agentic<br>Bot Console</span></a><nav class="nav" aria-label="เมนูหลัก">${navHtml(r)}</nav><div class="foot"><a class="tag" href="/">หน้าเดิม</a><span class="ver">หน้าใหม่ รุ่นทดลอง</span></div>`);
  fillTabs(r); $('#tabs').hidden = bare; $('#rail').hidden = bare; document.body.style.paddingLeft = bare ? '0' : ''; fill($('#top'), bare ? '' : topHtml()); fill($('#main'), page(r)); stamp();
  if (a) $$('#main [data-a]').find((e) => e.dataset.a === a)?.focus({ preventScroll: true }); LATE = {};
  if (top) scrollTo(0, 0); document.title = `${gate() ? 'เข้าสู่ระบบ' : NAV.find((n) => n[0] === r)[1]} · OABC`;
  cables($('#main')); board(); prepSoon();
  // ให้ไฟบนจอเดินต่อจากเดิม ไม่เริ่มใหม่ทุกครั้งที่วาดหน้า
  $$('#main .lcd, #main .chip[aria-current]>.dot').forEach((e) => e.getAnimations({ subtree: true }).forEach((x) => { x.startTime = 0; }));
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
const canSwipe = () => !wide() && menuIx() >= 0;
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
  s.fin = () => { clearTimeout(s.timer); if (!go) return calmDown(); landed++; location.hash = NAV[to][0]; draw(true); };
  if (go) fillTabs(NAV[to][0]); if (!ms) return s.fin(); $('#main').offsetWidth; const x = go ? -side * s.w : 0;
  for (const e of [$('#main'), $('#bd'), ...(s.y0 > 0 ? [$('#top')] : [])]) if (s.pane || e.id === 'main') shift(e, x, ms); if (s.pane) shift(s.pane, x + side * s.w, ms); s.timer = setTimeout(s.fin, ms + 20);
}
addEventListener('touchstart', (e) => {
  const el = e.target, t = e.touches[0]; if (swipe?.fin && el.closest?.('#tabs')) swipe.fin(); if (e.touches.length > 1) { if (swipe && !swipe.fin) release(swipe, false, 1); return; }
  if (!el.closest || el.closest('input:focus,#tabs,#toast')) return; swipe?.fin?.(); if (!canSwipe() || t.clientX < 10 || t.clientX > innerWidth - 10) return;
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


function toast(t) { const e = $('#toast'); e.hidden = false; e.innerHTML = `<span>${esc(t)}</span>`; clearTimeout(timer); timer = setTimeout(() => { e.hidden = true; }, 4000); }
const ACT = {
  reread, theme(k) { UI.theme = k; keepUi(); draw(); }, fx() { UI.fx = !UI.fx; keepUi(); draw(); },
  async open(key, n) {
    if (busy) return; busy = true; toast('กำลังเปิดแชตใน Orca');
    try { const r = await api('/api/oabc/bot-work/open', { method: 'POST', body: JSON.stringify({ key }) }); if (r.status === 401) lock(); else if (r.status === 404) { toast('เรื่องนี้ไม่ได้รอแล้ว'); readWork(true); } else toast(r.ok ? 'เปิดแชตแล้ว สลับไปที่หน้าต่าง Orca' : `เปิดให้ไม่ได้ เปิด Orca แล้วดูเรื่องที่ ${n}`); } catch { toast('โปรแกรม OABC ไม่ตอบ'); }
    busy = false;
  },
};
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-skip]')) { e.preventDefault(); return $('#main').focus(); }
  const b = e.target.closest('[data-a]'); if (!b || b.disabled) return; const [f, ...a] = b.dataset.a.split('|'); ACT[f]?.(...a);
});
new ResizeObserver(() => { if (!swipe) board(); }).observe($('#main'));
addEventListener('hashchange', () => { if (landed) { landed--; return; } draw(true); });
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (document.documentElement.clientWidth !== lastW) draw(); }, 150); });
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', () => draw());
const fonts = Promise.all([500, 600, 700].map((w) => document.fonts.load(`${w} 18px "Chakra Petch"`, 'กA').catch(() => 0)));
Promise.race([fonts, new Promise((r) => setTimeout(r, 4000))]).then(() => { draw(true); document.body.dataset.ok = 1; boot(); fonts.then(() => { CACHE.clear(); draw(); }); });
}

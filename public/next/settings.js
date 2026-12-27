// OABC หน้าใหม่: ตั้งค่า (ทั่วไป มือถือ โควตา สำรองข้อมูล รหัสผ่าน ช่วยเหลือ)
// ทุกอย่างเรียก API เดิมของแอป เซิร์ฟเวอร์เป็นคนตัดสินว่าใครแก้อะไรได้ รหัสผ่านอยู่ในช่องกรอกเท่านั้น ไม่เก็บไว้ในตัวแปรหรือในเครื่อง
const makeSettings = (x) => {
  const { esc, btn, out, lcd, card, li, warn, empty, opts, D, ED, UI, PROV, wide, fold, sheet, head, close, toast, clock, far, wait2, redraw, lost, reload } = x;
  // การใช้ผ่านมือถือพักไว้รอแอป Android: หน้านี้ไม่ให้เปิดทางเข้าหรือจับคู่ใหม่ แต่ปิดของที่เปิดค้างและเลิกจับคู่ได้ เปลี่ยนเป็น false เมื่อกลับมาใช้
  const HOLD = true;
  const SETS = [
    ['general', tr('ทั่วไป'), 'sliders', tr('ภาษา สว่างหรือมืด อัปเดต')], ['phone', tr('มือถือ'), 'phone', HOLD ? tr('รอแอป Android') : tr('เปิดจากนอกบ้าน จับคู่เครื่อง')], ['quota', tr('โควตา'), 'gauge', tr('หยุดเมื่อไร กันไว้ให้ใคร')],
    ['backup', tr('สำรองข้อมูล'), 'box', tr('บันทึกการตั้งค่าเป็นไฟล์')], ['safe', tr('รหัสผ่าน'), 'lock', tr('เปลี่ยนรหัส ออกจากระบบ')], ['help', tr('ช่วยเหลือ'), 'help', tr('วิธีใช้ แจ้งปัญหา รุ่น')],
  ], ORANGE = ['phone', 'quota', 'safe'];
  const adds = (t, s = '') => `<div class="g"><b>${t}</b>${s ? `<p class="m">${s}</p>` : ''}</div>`, set = (t, s, end = '') => `<div class="set">${adds(t, s)}${end ? `<span class="end">${end}</span>` : ''}</div>`;
  const sw = (on, a, l, dis) => `<button type="button" class="sw" role="switch" aria-checked="${!!on}" aria-label="${l}" data-a="${a}" ${dis ? 'disabled' : ''}></button>`;
  const small = (t, a, c = 'd', dis) => `<button type="button" class="btn s ${c}" data-a="${a}" ${dis ? 'disabled' : ''}>${t}</button>`, link = (t, a) => `<button type="button" class="lk" data-a="${a}">${t}</button>`;
  const pcNote = (t) => `<p class="pcx">${I('pc', 'silk', 1.5)}<span>${t}</span></p>`, val = (v, u = '') => `<b>${v}${u}</b>`;

  // ---------- คุยกับเซิร์ฟเวอร์ ----------
  async function send(path, body, method = 'POST') { const r = await ED.call(path, method, body); if (r.status === 401) lost(); return r; }
  const why = (r) => (r.status === 0 ? tr('โปรแกรม OABC ไม่ตอบ ลองใหม่อีกครั้ง') : ED.say(r.body, r.status) || tr('ทำไม่สำเร็จ ลองใหม่อีกครั้ง'));
  const info = () => ED.info, took = (r) => { if (r.body?.settings && ED.info) ED.info.settings = r.body.settings; };

  // ---------- กล่องถามก่อนทำ ----------
  // job.run คืนข้อความเมื่อไม่สำเร็จ กล่องยังเปิดอยู่ให้ลองใหม่ ช่องรหัสถูกล้างทุกครั้ง
  let job = null, working = false;
  const field = (t, id, o = '') => `<label class="f" for="${id}">${t}<input id="${id}" name="${id}" ${o}></label>`, passField = (t, id = 'pw', ac = 'current-password') => field(t, id, `type="password" autocomplete="${ac}" maxlength="128"`);
  const askSheet = () => head(job.t) + `<form class="sb" id="setf" novalidate><p>${job.why}</p>${job.body || ''}${job.pass === false ? '' : passField(job.passName || tr('รหัสผ่านของ OABC'))}<p class="err" id="setErr" role="alert" hidden></p></form><div class="sf">${btn(tr('ยกเลิก'), 'close', 'c')}<button type="submit" form="setf" class="btn ${job.red ? 'r' : ''}">${H3(job.yes, job.red ? '#ffffff' : 'ink', 30)}</button></div>`;
  function ask(j) { job = j; sheet(askSheet); const f = document.getElementById('setf'); f?.querySelector('input,select')?.focus(); }
  async function submit(f) {
    if (working || !job) return; const j = job, err = f.querySelector('#setErr'), all = [...document.querySelectorAll('#sheet button,#sheet input,#sheet select')], fail = (t) => { err.textContent = t; err.hidden = false; const p = f.elements.pw; if (p) { p.value = ''; p.focus(); } };
    err.hidden = true; if (j.pass !== false && !f.elements.pw.value) return fail(tr('ใส่รหัสผ่านก่อน'));
    working = true; const on = all.filter((e) => !e.disabled), args = [f.elements.pw?.value, f]; const run = j.run(...args); on.forEach((e) => { e.disabled = true; });
    let t; try { t = await run; } catch { t = tr('ทำไม่สำเร็จ ลองใหม่อีกครั้ง'); } finally { working = false; on.forEach((e) => { e.disabled = false; }); }
    f.querySelectorAll('input[type=password]').forEach((p) => { p.value = ''; });
    if (typeof t === 'string') return f.isConnected && job === j ? fail(t) : toast(t); if (job === j && f.isConnected) close(); redraw();
  }

  // ---------- ทั่วไป ----------
  // เรื่องของ Windows สั่งได้เฉพาะในหน้าต่างโปรแกรม OABC ไม่ใช่ในเบราว์เซอร์
  const desk = () => window.__TAURI_INTERNALS__?.invoke, invoke = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a || {});
  // โปรแกรมเช็กรุ่นใหม่เงียบ ๆ เองวันละครั้ง หน้านี้แค่ถามว่าเจออะไรไหม แล้วบอกเจ้าของ ลงเมื่อกดและยืนยันเท่านั้น
  let fresh = ''; async function peek() { if (far() || !desk()) return; let v; try { v = await invoke('desktop_available_update'); } catch { return; } const n = typeof v === 'string' && /^\d+\.\d+\.\d+[\w.+-]*$/.test(v) ? v : ''; if (n !== fresh) { fresh = n; redraw(); } }
  if (desk()) { setTimeout(peek, 3000); setInterval(() => { if (!document.hidden) peek(); }, 60000); }
  const news = () => (fresh ? `${tr('มีรุ่น {0} ให้อัปเดต', esc(fresh))} <a href="#setup-general">${tr('ไปอัปเดต')}</a>` : '');
  let asked = 0; const version = () => { if (!asked) { asked = 1; ED.call('/api/health', 'GET').then((r) => { D.health = r.ok ? r.body : null; redraw(); }); } return D.health?.version ? esc(D.health.version) : D.health === null ? tr('อ่านไม่ได้') : '…'; };
  function general() {
    const d = info()?.settings?.desktop, auto = d?.autoStart !== false;
    const rows = [set(tr('เอฟเฟกต์แสงไฟ'), tr('ไฟวิ่ง แสงบนจอ และโลโก้ขยับ'), sw(UI.fx, 'fx', tr('เอฟเฟกต์แสงไฟ')))];
    if (!far() && desk()) rows.push(set(tr('เปิดพร้อม Windows'), tr('พับเก็บไว้ที่มุมจอ'), sw(auto, 'boot', tr('เปิดพร้อม Windows'), !d)), set(tr('อัปเดตโปรแกรม'), tr('ใช้รุ่น {0} อยู่', version()) + (fresh ? `<br><b>${tr('มีรุ่น {0} ให้อัปเดต', esc(fresh))}</b>` : ''), fresh ? small(tr('อัปเดต'), 'updates', '') : small(tr('ตรวจหาอัปเดต'), 'updates')), set(tr('โฟลเดอร์เก็บข้อมูล'), tr('อยู่ในคอมเครื่องนี้ทั้งหมด'), small(tr('เปิดโฟลเดอร์'), 'folder')));
    else if (!far()) rows.push(adds(tr('เปิดพร้อม Windows และอัปเดต'), tr('ตั้งได้ในหน้าต่างโปรแกรม OABC ตอนนี้คุณเปิดผ่านเบราว์เซอร์อยู่')));
    return card(title('general'), `<p><b>${tr('ภาษา')}</b></p><div class="t3">${opts('lang', tr.lang, [['th', tr.thai], ['en', 'English']])}</div><p style="margin-top:14px"><b>${tr('ธีม')}</b></p><div class="t3">${opts('theme', UI.theme, [['auto', tr('ตามเครื่อง')], ['light', tr('สว่าง')], ['dark', tr('มืด')]])}</div><p class="m" style="margin-top:8px">${tr('จำไว้เฉพาะเครื่องนี้')}</p><div class="ln"></div>${li(rows)}`);
  }

  // ---------- มือถือ ----------
  const MODES = [['tailscale-funnel', 'Tailscale Funnel', tr('มือถือไม่ต้องลงแอปเพิ่ม · แนะนำ')], ['tailscale-serve', tr('Tailscale ส่วนตัว'), tr('เห็นเฉพาะเครื่องในบัญชี Tailscale ของคุณ มือถือต้องลงแอป')], ['cloudflare-tunnel', 'Cloudflare', tr('ต้องมีโดเมนของตัวเองก่อน')], ['off', tr('ปิด'), tr('ใช้ได้เฉพาะบนคอมเครื่องนี้')]];
  const modeName = (k) => MODES.find((m) => m[0] === k)?.[1] || k, option = (k) => (info()?.remote?.options || []).find((o) => o.mode === k), can = (k) => k === 'off' || option(k)?.available === true;
  const qr = (text, label) => { try { return `<figure>${window.OrcaQR.toSvg(text, { size: 176, quietZone: 2, dark: '#25292f', light: '#f7f3ea', label })}</figure>`; } catch { return ''; } };
  const lastUsed = (d) => { const t = clock(d.lastUsedAt); return t ? tr('ใช้ล่าสุด {0}', t) : tr('ยังไม่เคยใช้'); };
  // ทางเข้าที่เปิดเกินจากที่ตั้งไว้ และทางเข้าที่ตรวจไม่ได้ หน้าหลักใช้ข้อความเดียวกันนี้
  function doors() {
    const r = far() ? null : info()?.remote, m = r?.mismatchDoors || {}, n = (l) => (Array.isArray(l) ? l : []).map(modeName).join(tr(' และ ')), a = n(m.unexpected), b = n(m.unverified);
    return { open: !a ? '' : (r.mode || 'off') === 'off' ? tr('มีทางเข้าจากนอกบ้านเปิดอยู่ ทั้งที่ตั้งไว้ว่าปิด ({0})', a) : tr('มีทางเข้าอื่นเปิดอยู่ด้วย นอกจากที่ตั้งไว้ ({0})', a), unsure: b ? tr('ตรวจไม่ได้ว่าทางเข้า {0} ปิดอยู่จริงไหม', b) : '' };
  }
  function onHold() {
    const gap = doors(), r = info().remote || {}, on = r.mode || 'off', L = info().devices || [], open = on !== 'off' || gap.open || gap.unsure;
    const word = [gap.open || (on === 'off' ? '' : tr('เปิดผ่าน {0} อยู่', modeName(on))), gap.unsure].filter(Boolean).join('<br>');
    return card(title('phone'), `<p><b>${tr('พักไว้ รอแอป Android')}</b></p><p class="m" style="margin-top:6px">${tr('ตอนนี้ใช้ OABC บนคอมเครื่องนี้ แอปมือถือจะมาในรุ่นหลัง')}</p>${open ? warn(word + (on !== 'off' || gap.open ? `<br><button type="button" data-a="door|off">${tr('ปิดทุกทางเข้า')}</button>` : '')) + `<div class="lks">${link(tr('ตรวจสถานะอีกครั้ง'), 'doorCheck')}</div>` : ''}`)
      + (L.length ? card(tr('เครื่องที่จับคู่'), li(L.map((d) => `<div class="row">${I('phone')}${adds(esc(d.name || tr('ไม่มีชื่อ')), lastUsed(d))}${small(tr('เลิก'), `unpair|${esc(d.id)}`, 'c')}</div>`)) + (L.length > 1 ? `<div class="lks">${link(tr('เลิกจับคู่ทุกเครื่อง'), 'unpairAll')}</div>` : ''), 'o') : '');
  }
  function phone() {
    if (HOLD && !far()) return onHold();
    const gap = doors(), i = info(), r = i.remote || {}, on = r.mode || 'off', lock = far(), L = i.devices || [];
    const ways = MODES.slice(0, 3).map(([k, n]) => { const o = option(k), steps = (tr.lang === 'en' ? o?.setupStepsEn : o?.setupStepsTh) || o?.setupSteps || [], no = !can(k) && ((tr.lang === 'en' ? o?.reasonEn : o?.reasonTh) || o?.reason); return steps.length || no ? fold('how-' + k, n, can(k) ? tr('พร้อมเลือกแล้ว') : tr('ยังเลือกไม่ได้'), `${no ? warn(esc(no)) : ''}${steps.length ? `<ol class="num">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}`) : ''; }).join('');
    const door = lock ? card(title('phone', tr('เปิดจากนอกบ้าน')), li([adds(modeName(on), MODES.find((m) => m[0] === on)?.[2] || '')]) + pcNote(tr('เปลี่ยนได้เฉพาะบนคอม'))) : card(title('phone', tr('เปิดจากนอกบ้าน')), `${pcNote(tr('เปลี่ยนได้เฉพาะบนคอม และถามรหัสผ่านตอนเปิด'))}${gap.open || gap.unsure ? warn([gap.open, gap.unsure].filter(Boolean).join('<br>') + (gap.open ? `<br><button type="button" data-a="door|off">${tr('ปิดทุกทางเข้า')}</button>` : '')) : r.mismatch ? warn(esc(r.mismatch)) : ''}<div class="opts one" role="radiogroup" aria-label="${tr('วิธีเปิดจากนอกบ้าน')}" style="margin-top:10px">${MODES.map(([k, n, s]) => `<button type="button" class="op" role="radio" aria-checked="${on === k}" data-a="door|${k}" ${!can(k) && on !== k ? 'disabled' : ''}>${n}<small>${!can(k) && on !== k ? tr('ยังตั้งค่าไม่เสร็จ ดูวิธีข้างล่าง') : s}</small></button>`).join('')}</div><div class="lks">${link(tr('ตรวจสถานะอีกครั้ง'), 'doorCheck')}</div>${ways ? `<p class="sub">${tr('วิธีตั้งค่า')}</p>${ways}` : ''}`);
    const url = r.activeUrl ? r.activeUrl.replace(/\/+$/, '') + '/' : '', open = lock || on === 'off' ? '' : card(tr('ลิงก์'), url ? `<div class="qr">${qr(url, tr('QR ลิงก์ของ OABC'))}<div class="g" style="flex-basis:150px"><b>${tr('เปิดผ่าน {0} อยู่', modeName(on))}</b><p class="m brk">${esc(url)}</p>${link(tr('คัดลอกลิงก์'), 'copy|url')}</div></div>` : `<p class="m">${tr('ยังไม่มีลิงก์ของวิธีนี้ กดตรวจสถานะอีกครั้ง')}</p>`, 'o'); T.url = url;
    const pair = card(tr('เครื่องที่จับคู่'), `${L.length ? li(L.map((d) => `<div class="row">${I('phone')}${adds(esc(d.name || tr('ไม่มีชื่อ')) + (d.isCurrent ? ` ${tr('(เครื่องนี้)')}` : ''), lastUsed(d))}${!lock || d.isCurrent ? small(tr('เลิก'), `unpair|${esc(d.id)}`, 'c') : ''}</div>`)) : `<p class="m">${tr('ยังไม่มีเครื่องที่จับคู่')}</p>`}${lock ? pcNote(tr('จับคู่เครื่องเพิ่มได้เฉพาะบนคอม')) : `<div class="row" style="margin-top:12px">${btn(tr('จับคู่มือถือ'), 'pair', '', 'plus')}</div>${L.length > 1 ? `<div class="lks">${link(tr('เลิกจับคู่ทุกเครื่อง'), 'unpairAll')}</div>` : ''}`}`);
    return door + open + pair;
  }
  const T = { url: '', pair: null, tick: 0, had: 0 };
  // กล่องจับคู่: รหัสใช้ได้ครั้งเดียว ปิดกล่องก่อนใช้ รหัสถูกยกเลิกทันที
  const left = () => Math.max(0, Math.ceil((new Date(T.pair.expiresAt) - Date.now()) / 1000)), mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const pairSheet = () => { const p = T.pair; return head(tr('จับคู่มือถือ')) + (!p ? `<div class="sb"><p>${tr('กำลังสร้างรหัส')}</p><div class="sk"></div></div>` : p.error ? `<div class="sb"><p>${esc(p.error)}</p></div><div class="sf">${btn(tr('ลองใหม่'), 'pair')}</div>` : `<div class="sb"><div class="qr mid">${qr(p.link, tr('QR จับคู่มือถือ'))}</div><p style="text-align:center">${tr('สแกนด้วยกล้องมือถือ หรือพิมพ์รหัสนี้ในหน้าเข้าสู่ระบบ')}</p><div class="box code">${esc(p.code)}</div><p class="m" id="pairLeft" style="text-align:center"></p>${(info()?.remote?.mode || 'off') === 'off' ? warn(tr('ยังปิดการเปิดจากนอกบ้านอยู่ มือถือจะเข้าไม่ได้จนกว่าจะเปิด')) : ''}<div class="lks" style="justify-content:center">${link(tr('คัดลอกรหัส'), 'copy|code')}${link(tr('คัดลอกลิงก์'), 'copy|link')}${link(tr('สร้างรหัสใหม่'), 'pair')}</div></div>`); };
  async function pairStart() {
    T.pair = null; clearInterval(T.tick); sheet(pairSheet); T.had = info()?.devices?.length || 0; const r = await send('/api/pairing/create', {});
    if (!pairOpen()) { if (r.ok) send('/api/pairing/pending', undefined, 'DELETE'); return; }
    T.pair = r.ok ? { code: r.body.code, expiresAt: r.body.expiresAt, link: String(r.body.pairUrl) } : { error: why(r) }; sheet(pairSheet); if (r.ok) { let n = 0; const t = () => { const e = document.getElementById('pairLeft'), s = left(); if (!e) return; e.textContent = s ? tr('ใช้ได้ครั้งเดียว เหลืออีก {0} นาที', mmss(s)) : tr('รหัสหมดอายุแล้ว กดสร้างรหัสใหม่'); if (!s) return clearInterval(T.tick); if (++n % 3 === 0) watch(); }; t(); T.tick = setInterval(t, 1000); }
  }
  const pairOpen = () => document.getElementById('sheet').open && x.sheetNow() === pairSheet;
  // มือถือจับคู่สำเร็จเมื่อไร กล่องปิดเองและรายชื่อขึ้นทันที
  async function watch() { const r = await ED.call('/api/devices', 'GET'); if (!r.ok || !pairOpen()) return; const L = r.body.devices || []; if (L.length > T.had) { if (ED.info) ED.info.devices = L; T.pair = null; close(); redraw(); toast(tr('จับคู่มือถือแล้ว')); } }
  function closed(fn) { if (fn === pairSheet) { clearInterval(T.tick); if (T.pair?.code && left()) send('/api/pairing/pending', undefined, 'DELETE'); T.pair = null; } if (fn === askSheet && !working) job = null; }
  async function devices(done) { const r = await send('/api/devices', undefined, 'GET'); if (r.ok && ED.info) ED.info.devices = r.body.devices || []; redraw(); if (done) toast(done); }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast(tr('คัดลอกแล้ว')); } catch { const t = document.createElement('textarea'); t.value = text; (document.getElementById('sheet').open ? document.getElementById('sheet') : document.body).append(t); t.select(); let ok = false; try { ok = document.execCommand('copy'); } catch { /* บอกผู้ใช้ข้างล่าง */ } t.remove(); toast(ok ? tr('คัดลอกแล้ว') : tr('คัดลอกไม่ได้ เลือกข้อความแล้วคัดลอกเอง')); }
  }

  // ---------- โควตา ----------
  const provs = () => Object.entries(info()?.options?.optionsByProvider || {}).map(([k, p]) => [k, PROV[k] || p.label || k]), provName = (k) => provs().find((p) => p[0] === k)?.[1] || PROV[k] || (k ? tr('ค่ายที่ไม่รู้จัก') : tr('ยังไม่ได้เลือก'));
  const WHO = { main: tr('ผู้ประสานหลักเท่านั้น'), allCoordinators: tr('ผู้ประสานทุกตัว'), custom: tr('บอทที่เลือกไว้') }, FILES = [['optionsPath', tr('รายการโมเดล')], ['sundayThresholdsPath', tr('เกณฑ์โควตา')], ['sundayLatestReadingPath', tr('ผลอ่านโควตาล่าสุด')]];
  function quota() {
    const i = info(), q = i.quotaPolicy, p = q?.policy, u = p?.unknown || {}, lock = far(), yes = (v) => val(v ? tr('ใช้') : tr('ไม่ใช้')), num = (o) => (q?.corrupt ? `<p class="m">${tr('อ่านไฟล์ไม่ได้')}</p>` : li(o.map(([t, v, n]) => set(t, '', val(v, n)))));
    if (!p) return card(title('quota'), empty('ask', tr('อ่านเกณฑ์ไม่ได้'), tr('ลองกดอ่านใหม่อีกครั้ง'), `<div class="row">${btn(tr('อ่านใหม่'), 'setRead', 'd', 'sync')}</div>`));
    const s = p.defaults.stop, r = p.defaults.reserve;
    return card(title('quota'), `${q.corrupt ? warn(tr('ไฟล์เกณฑ์โควตาเสีย แอปใช้ค่าที่ปลอดภัยที่สุดไปก่อน และยังไม่ได้แตะไฟล์นั้น')) : ''}<p class="m">${tr('ตัวเลขชุดนี้ดูได้อย่างเดียว แอปรุ่นนี้ยังไม่เปิดให้แก้จากในแอป')}</p><p class="sub">${tr('หยุดใช้ค่ายนั้นเมื่อใช้ไปถึง')}</p>${num([[tr('รอบ 5 ชั่วโมง'), s.fiveHour, '%'], [tr('รอบสัปดาห์'), s.weekly, '%'], [tr('รอบเดือน'), s.monthly, '%']])}<p class="sub">${tr('กันไว้ให้ผู้ประสานเมื่อใช้ไปถึง')}</p>${num([[tr('รอบ 5 ชั่วโมง'), r.fiveHour, '%'], [tr('รอบสัปดาห์'), r.weekly, '%']])}<div class="ln"></div>${fold('quota-more', tr('รายละเอียด'), tr('ป้ายเตือน และค่ายที่อ่านโควตาไม่ได้'), num([[tr('ขึ้นป้าย “ใช้ไปเยอะ” ที่'), p.highFiveHour, '%'], [tr('ตัวเลขเก่าได้ไม่เกิน'), p.maxCacheAgeMinutes, ` ${tr('นาที')}`]]) + `<div class="ln"></div>${li([set(tr('ค่ายที่อ่านโควตาไม่ได้'), '', yes(u.allowActive)), set(tr('ค่ายที่บัญชีไม่ตรง'), '', yes(u.allowMismatch)), set(tr('ให้คนทำและคนตรวจใช้ค่ายผู้ประสานตอนอ่านโควตาไม่ได้'), '', yes(u.allowCoordinatorForWorkers))])}`)}`)
      + card(tr('ผู้ประสาน'), li([set(tr('ค่ายของผู้ประสานหลัก'), esc(provName(i.settings?.coordinatorProvider)), lock ? '' : small(tr('เปลี่ยน'), 'coord')), adds(tr('ใครใช้ส่วนที่กันไว้ได้'), WHO[p.reserveFor?.mode] || WHO.main), ...(lock ? [] : [set(tr('ไฟล์ข้อมูล 3 ไฟล์'), tr('รายการโมเดล เกณฑ์โควตา ผลอ่านล่าสุด'), small(tr('ดูที่อยู่ไฟล์'), 'files'))])]) + (lock ? pcNote(tr('เปลี่ยนได้เฉพาะบนคอม')) : ''), 'o');
  }

  // ---------- สำรองข้อมูล ----------
  const backup = () => card(title('backup'), li([
    set(tr('บันทึกการตั้งค่าเป็นไฟล์'), tr('โปรไฟล์ แผนก และรายการห้ามใช้ ไม่มีรหัสผ่านและมือถือที่จับคู่'), small(tr('บันทึกไฟล์'), 'export')),
    adds(tr('นำไฟล์กลับเข้าแอป'), tr('แอปรุ่นนี้ยังปิดไว้ เก็บไฟล์ไว้ดูหรือเทียบได้ก่อน')), adds(tr('สำรองบอทเอง กู้คืน และกฎของบอท'), tr('แอปรุ่นนี้ยังปิดไว้เช่นกัน เมื่อเปิดใช้จริงจะมาอยู่ตรงนี้')),
  ]));
  async function exportFile() {
    let r; try { r = await fetch('/api/backup/export', { credentials: 'same-origin' }); } catch { return toast(tr('โปรแกรม OABC ไม่ตอบ')); }
    if (r.status === 401) return lost(); if (!r.ok) return toast(tr('บันทึกไฟล์ไม่สำเร็จ ลองใหม่อีกครั้ง'));
    const u = URL.createObjectURL(await r.blob()), a = document.createElement('a'), d = new Date(); a.href = u; a.download = `oabc-settings-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 10000); toast(tr('บันทึกไฟล์แล้ว อยู่ในโฟลเดอร์ดาวน์โหลด'));
  }

  // ---------- รหัสผ่าน ----------
  const need = () => info()?.settings?.auth?.requirePasswordOnPc !== false, hasPass = () => D.auth?.hasPassword !== false;
  function safe() {
    const lock = far(), rows = [];
    if (!lock) rows.push(set(tr('ถามรหัสผ่านเมื่อเปิดบนคอม'), tr('มือถือต้องยืนยันตัวเสมอ'), sw(need(), 'pcpw', tr('ถามรหัสผ่านเมื่อเปิดบนคอม'), !hasPass())));
    rows.push(hasPass() ? set(tr('เปลี่ยนรหัสผ่าน'), '', small(tr('เปลี่ยน'), 'chg')) : set(tr('ยังไม่ได้ตั้งรหัสผ่าน'), tr('ตั้งไว้ก่อน มือถือที่ไม่ได้จับคู่ถึงจะเข้าได้'), small(tr('ตั้งรหัสผ่าน'), 'newpw', '')));
    if (!lock && hasPass()) rows.push(set(tr('ออกจากระบบทุกเครื่องที่ใช้รหัสผ่าน'), tr('มือถือที่จับคู่ไว้ยังใช้ได้'), small(tr('ออกทั้งหมด'), 'outAll', 'r')));
    if (lock || need()) rows.push(set(tr('ออกจากระบบเครื่องนี้'), D.auth?.authMethod === 'device' ? tr('ต้องจับคู่ใหม่ถึงจะเข้าได้อีก') : '', small(tr('ออก'), 'out')));
    rows.push(adds(tr('ลืมรหัสผ่าน'), tr('บนคอม คลิกขวาที่ไอคอน OABC มุมล่างขวา แล้วเลือก “รีเซ็ตรหัสผ่าน”')));
    return card(title('safe'), li(rows));
  }
  const NEW2 = passField(tr('รหัสผ่านใหม่ (8 ตัวขึ้นไป)'), 'np', 'new-password') + passField(tr('รหัสผ่านใหม่อีกครั้ง'), 'np2', 'new-password'), twice = (f) => { const a = f.elements.np.value; return a.length < 8 ? tr('รหัสผ่านใหม่ต้องมี 8 ตัวขึ้นไป') : a !== f.elements.np2.value ? tr('รหัสผ่านใหม่สองช่องไม่ตรงกัน') : ''; };

  // ---------- ช่วยเหลือ ----------
  // เลือกได้ว่าจะใส่อะไรบ้าง หน้าที่เจอเติมให้จากหน้าสุดท้ายที่เปิดก่อนเข้าตั้งค่า
  const REP = { v: 1, s: 1, w: 1 }; let lastPage = '';
  const report = () => [tr('รายงานปัญหา OABC'), REP.v && tr('รุ่น: {0}', D.health?.version || tr('ไม่ทราบ')), REP.s && tr('หน้าที่เจอ: {0}', lastPage), REP.w && tr('เปิดจาก: {0}', far() ? tr('เครื่องอื่น') : desk() ? tr('โปรแกรมบน Windows') : tr('เบราว์เซอร์บนคอม')), tr('ทำอะไรอยู่ แล้วเกิดอะไรขึ้น:')].filter(Boolean).join('\n');
  const repSheet = () => head(tr('แจ้งปัญหา')) + `<div class="sb"><p>${tr('คัดลอกข้อความนี้ไปเติมให้ครบ ในนี้ไม่มีข้อมูลในเครื่องคุณ')}</p>${li([['v', tr('รุ่นของแอป')], ['s', tr('หน้าที่เจอปัญหา')], ['w', tr('เปิดจากเครื่องแบบไหน')]].map(([k, t]) => `<div class="row">${adds(t)}${sw(REP[k], `repT|${k}`, t)}</div>`))}<div class="box pre">${esc(report())}</div></div><div class="sf">${btn(tr('คัดลอก'), 'copy|report', '', 'paper')}</div>`;
  const help = () => card(title('help'), fold('h1', tr('บอทถามอะไรไว้ ตอบที่ไหน'), tr('หน้าหลัก'), `<p>${tr('เรื่องที่รอขึ้นที่หน้าหลักก่อนเสมอ กด “ไปตอบใน Orca” แล้วแชตของบอทตัวนั้นจะเปิดในหน้าต่าง Orca')}</p>`) + fold('h2', tr('เปลี่ยนโมเดลให้ทีม'), tr('ทีมบอท'), `<p>${tr('เลือกแผนก แตะชื่อเพื่อเปลี่ยนโมเดล เบอร์ 1 คือตัวหลัก ถ้าใช้ไม่ได้แอปจะไล่ไปตัวถัดไป แก้เสร็จกดบันทึกที่แถบล่างจอ')}</p>`) + (HOLD ? '' : fold('h3', tr('ดูจากมือถือ'), tr('ตั้งค่า > มือถือ'), `<p>${tr('เลือกวิธีเปิดจากนอกบ้าน แล้วกดจับคู่มือถือและสแกน QR มือถือเห็นชื่อบอท สถานะ จำนวนเรื่องที่รอ และโควตา ส่วนข้อความที่บอทถามอยู่บนคอมเท่านั้น')}</p>`)) + `<div class="ln"></div>${li([set(tr('แจ้งปัญหา'), tr('แอปเขียนข้อความให้ ไม่ใส่ข้อมูลในเครื่อง'), small(tr('ดูข้อความ'), 'trouble')), adds(tr('รุ่น {0}', version()), tr('แอปอิสระ ไม่ได้ทำโดยผู้สร้าง Orca')), set(tr('หน้าเดิม'), tr('เก็บไว้ให้อีกหนึ่งรุ่น เผื่อต้องกลับไปใช้'), `<a class="btn s d" href="/index.html">${tr('เปิด')}</a>`)])}`);

  // ---------- หน้า ----------
  const title = (id, t) => (wide() || t ? t || SETS.find((s) => s[0] === id)[1] : ''), BODY = { general, phone, quota, backup, safe, help };
  function body(id) {
    if (id !== 'general' && id !== 'backup' && id !== 'help') { x.need('team'); if (info() === undefined) return card(title(id), wait2); if (info() === null) return card(title(id), empty('Monday', tr('อ่านไม่ได้'), tr('โปรแกรม OABC ไม่ตอบ'), `<div class="row">${btn(tr('ลองใหม่'), 'setRead', 'd', 'sync')}</div>`)); }
    else if (id === 'general' && desk()) x.need('team');
    return BODY[id]();
  }
  function page(id) {
    const W = wide(), L = SETS.filter((s) => !far() || s[0] !== 'backup'), g = L.find((s) => s[0] === id) || (W ? L[0] : null);
    if (!W && g) return lcd(g[1], g[3], g[2], ['setup', tr('ตั้งค่า')]) + body(g[0]);
    const list = `<div class="two">${L.map(([k, n, ic, d]) => { const o = ORANGE.includes(k); return `<a class="chip ${o && !W ? 'o' : ''} ${L.length % 2 && k === 'help' ? 'full' : ''}" href="#setup-${k}" ${g?.[0] === k ? 'aria-current="true"' : ''}><i class="dot"></i><span class="face ${o ? '' : 'b'}">${I(ic, o ? '#25292f' : '#f7f3ea', 2)}</span><div>${PX(n, 'silk', 1.25, W ? 220 : (Math.min(innerWidth, 560) - 120) / 2)}<p class="m">${d}</p></div></a>`; }).join('')}</div>`;
    return lcd(tr('ตั้งค่า'), tr('แยกเป็นเรื่อง ๆ แตะเพื่อเปิดดู'), 'gear') + (W ? `<div class="split"><div>${list}</div><div>${body(g[0])}</div></div>` : list);
  }

  const ACT = {
    // ให้ Windows ตั้งก่อน แล้วจดค่าที่ได้จริง
    async boot() { const d = info()?.settings?.desktop; if (!d) return; const want = d.autoStart === false; let got; try { got = await invoke('desktop_autostart_set', { enabled: want }); } catch { return toast(tr('ตั้งให้เปิดพร้อม Windows ไม่สำเร็จ')); } const r = await send('/api/settings', { desktop: { autoStart: typeof got === 'boolean' ? got : want, minimizeToTray: d.minimizeToTray !== false, autoCheckUpdates: d.autoCheckUpdates !== false } }); took(r); redraw(); toast(r.ok ? tr('บันทึกแล้ว') : why(r)); },
    async updates() { try { await invoke('desktop_prompt_update_check'); } catch { toast(tr('ตรวจหาอัปเดตไม่สำเร็จ')); } },
    async folder() { try { await invoke('desktop_open_data_dir'); } catch { toast(tr('เปิดโฟลเดอร์ไม่สำเร็จ')); } },
    setRead() { toast(tr('กำลังอ่านใหม่')); ED.load(); },
    door(k) {
      if ((info()?.remote?.mode || 'off') === k && !(k === 'off' && doors().open)) return; const off = k === 'off';
      ask({ t: off ? tr('ปิดการเปิดจากนอกบ้าน') : tr('เปิดจากนอกบ้าน'), pass: !off, yes: off ? tr('ปิด##do') : tr('เปิดใช้'), why: off ? tr('มือถือที่อยู่นอกบ้านจะเข้าไม่ได้จนกว่าจะเปิดใหม่ เครื่องที่จับคู่ไว้ยังอยู่ครบ') : k === 'tailscale-serve' ? tr('เปิดผ่าน {0} เห็นเฉพาะเครื่องในบัญชี Tailscale ของคุณ และยังต้องจับคู่หรือใส่รหัสผ่านก่อนเข้า', modeName(k)) : tr('เปิดผ่าน {0} คนที่มีลิงก์จะเห็นหน้าเข้าสู่ระบบ แต่ต้องจับคู่หรือใส่รหัสผ่านถึงจะเข้าได้', modeName(k)),
        async run(currentPassword) { const r = await send('/api/remote-access/mode', off ? { mode: k } : { mode: k, currentPassword }); if (r.body?.status && ED.info) { ED.info.remote = r.body.status; redraw(); } if (!r.ok) return why(r); toast(off ? tr('ปิดแล้ว') : tr('เปิดผ่าน {0} แล้ว', modeName(k))); } });
    },
    async doorCheck() { toast(tr('กำลังตรวจ')); const r = await send('/api/remote-access', undefined, 'GET'); if (r.ok && ED.info) ED.info.remote = r.body.status; redraw(); toast(r.ok ? tr('ตรวจแล้ว') : why(r)); },
    pair: pairStart, copy(k) { copy({ url: T.url, code: T.pair?.code, link: T.pair?.link, report: report() }[k] || ''); },
    unpair(id) { const d = info()?.devices?.find((e) => e.id === id); if (!d) return devices(); ask({ t: tr('เลิกจับคู่'), pass: false, red: 1, yes: tr('เลิกจับคู่'), why: tr('{0} จะเข้า OABC ไม่ได้ทันที จนกว่าจะจับคู่ใหม่', d.isCurrent ? tr('เครื่องนี้') : `“${esc(d.name || tr('ไม่มีชื่อ'))}”`), async run() { const r = await send('/api/devices/' + encodeURIComponent(id), undefined, 'DELETE'); if (!r.ok && r.status !== 404) return why(r); if (d.isCurrent) return void lost(); await devices(tr('เลิกจับคู่แล้ว')); } }); },
    unpairAll() { ask({ t: tr('เลิกจับคู่ทุกเครื่อง'), pass: false, red: 1, yes: tr('เลิกทุกเครื่อง'), why: tr('มือถือ {0} เครื่องจะเข้า OABC ไม่ได้ทันที จนกว่าจะจับคู่ใหม่', info()?.devices?.length || 0), async run() { const r = await send('/api/devices/revoke-all', {}); if (!r.ok) return why(r); await devices(tr('เลิกจับคู่ทุกเครื่องแล้ว')); } }); },
    coord() { const cur = info()?.settings?.coordinatorProvider || '', l = provs(); if (!l.some((p) => p[0] === cur)) l.unshift([cur, provName(cur)]); ask({ t: tr('ค่ายของผู้ประสานหลัก'), yes: tr('บันทึก'), why: tr('ค่ายนี้ถูกกันโควตาไว้ให้ผู้ประสานแจกงานก่อน คนทำกับคนตรวจใช้ทีหลัง'), body: `<label class="f" for="prov">${tr('ค่าย')}<select id="prov" name="prov">${l.map(([k, n]) => `<option value="${esc(k)}" ${k === cur ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`,
      async run(currentPassword, f) { const v = f.elements.prov.value; if (v === cur) return; const r = await send('/api/settings', { coordinatorProvider: v, currentPassword }); if (!r.ok) return why(r); took(r); toast(tr('เปลี่ยนค่ายผู้ประสานแล้ว')); reload(); } }); },
    files() { const s = info()?.settings || {}; ask({ t: tr('ไฟล์ข้อมูล'), yes: tr('บันทึก'), why: tr('OABC อ่านจาก 3 ไฟล์นี้ในคอม ถ้าไม่ได้ย้ายไฟล์ ไม่ต้องแก้'), body: FILES.map(([k, t]) => field(t, k, `type="text" value="${esc(s[k] || '')}" autocomplete="off" spellcheck="false" dir="ltr"`)).join(''),
      async run(currentPassword, f) { const p = {}; for (const [k] of FILES) { const v = f.elements[k].value.trim(); if (v !== (s[k] || '')) p[k] = v; } if (!Object.keys(p).length) return; const r = await send('/api/settings', { ...p, currentPassword }); if (!r.ok) return why(r); took(r); toast(tr('บันทึกที่อยู่ไฟล์แล้ว')); reload(); } }); },
    export: exportFile,
    pcpw() {
      if (need()) return ask({ t: tr('ไม่ถามรหัสผ่านบนคอม'), yes: tr('ไม่ต้องถาม'), why: tr('ใครเปิดคอมเครื่องนี้ได้ก็เข้า OABC ได้เลย มือถือยังต้องยืนยันตัวเหมือนเดิม'), async run(currentPassword) { const r = await send('/api/auth/pc-policy', { requirePasswordOnPc: false, currentPassword }); if (!r.ok) return why(r); took(r); D.auth.requirePasswordOnPc = false; toast(tr('คอมเครื่องนี้เข้าได้เลย ไม่ถามรหัส')); } });
      ask({ t: tr('ถามรหัสผ่านบนคอม'), pass: false, yes: tr('เปิดการถามรหัส'), why: tr('อาจต้องเข้าสู่ระบบด้วยรหัสผ่านทันที ถ้าจำรหัสไม่ได้ ให้ตั้งใหม่ก่อน และตอนปิดคืนต้องใช้รหัสผ่าน'), async run() { const r = await send('/api/auth/pc-policy', { requirePasswordOnPc: true }); if (!r.ok) return why(r); took(r); D.auth.requirePasswordOnPc = true; if (r.body.requiresLogin) { lost(); toast(tr('เปิดการถามรหัสแล้ว เข้าสู่ระบบอีกครั้ง')); } else toast(tr('เปิดการถามรหัสแล้ว')); } });
    },
    chg() { ask({ t: tr('เปลี่ยนรหัสผ่าน'), yes: tr('บันทึกรหัสใหม่'), why: tr('เครื่องอื่นที่เข้าด้วยรหัสผ่านจะต้องเข้าใหม่'), passName: tr('รหัสผ่านตอนนี้'), body: NEW2 + (far() ? '' : `<label class="ck"><input type="checkbox" name="all"><span>${tr('เลิกจับคู่มือถือทุกเครื่องด้วย')}</span></label>`),
      async run(currentPassword, f) { const bad = twice(f); if (bad) return bad; const all = !!f.elements.all?.checked, r = await send('/api/change-password', { currentPassword, newPassword: f.elements.np.value, signOutAllDevices: all }); if (!r.ok) return why(r); if (all) { lost(); toast(tr('เปลี่ยนรหัสผ่านแล้ว เข้าสู่ระบบด้วยรหัสใหม่')); } else toast(tr('เปลี่ยนรหัสผ่านแล้ว มือถือที่จับคู่ไว้ยังใช้ได้')); } }); },
    newpw() { ask({ t: tr('ตั้งรหัสผ่าน'), yes: tr('ตั้งรหัสผ่าน'), pass: false, why: tr('ใช้ยืนยันก่อนเปลี่ยนเรื่องสำคัญ และใช้เข้าจากเครื่องที่ไม่ได้จับคู่'), body: NEW2, async run(_, f) { const bad = twice(f); if (bad) return bad; const r = await send('/api/setup', { password: f.elements.np.value, requirePasswordOnPc: need() }); if (!r.ok) return why(r); D.auth.hasPassword = true; toast(tr('ตั้งรหัสผ่านแล้ว')); } }); },
    outAll() { ask({ t: tr('ออกจากระบบทุกเครื่อง'), red: 1, yes: tr('ออกทั้งหมด'), why: tr('ทุกเครื่องที่เข้าด้วยรหัสผ่านต้องเข้าใหม่ รวมเครื่องนี้ มือถือที่จับคู่ไว้ยังใช้ได้'), async run(currentPassword) { const r = await send('/api/logout', { allPasswordSessions: true, currentPassword }); if (!r.ok) return why(r); if (r.body.pcAutoLoginActive) toast(tr('ออกให้ทุกเครื่องแล้ว คอมนี้ตั้งไว้ว่าไม่ถามรหัส จึงยังเข้าอยู่')); else lost(); } }); },
    out() { const dirty = ED.view().status.hasUnsavedWork; ask({ t: tr('ออกจากระบบ'), pass: false, yes: tr('ออกจากระบบ'), why: (D.auth?.authMethod === 'device' ? tr('มือถือเครื่องนี้ต้องจับคู่ใหม่ถึงจะเข้าได้อีก') : tr('ครั้งหน้าต้องใส่รหัสผ่านอีกครั้ง')) + (dirty ? ` ${tr('และมีสิ่งที่แก้แล้วยังไม่บันทึก')}` : ''), async run() { const r = await send('/api/logout', {}); if (!r.ok && r.status !== 401) return why(r); lost(); } }); },
    trouble() { version(); sheet(repSheet); }, repT(k) { REP[k] = !REP[k]; sheet(repSheet, `repT|${k}`); },
  };
  return { page, ACT, submit, closed, doors, news, copy, seen(t) { lastPage = t; } };
};

// OABC หน้าใหม่: หน้าประตู (เข้าสู่ระบบ จับคู่มือถือ ตั้งรหัสครั้งแรก เปิดไม่ได้)
// รหัสที่พิมพ์อยู่ในช่องกรอกเท่านั้น ส่งแล้วล้างทันที
const makeDoor = (x) => {
  const { esc, btn, out, card, warn, fold, D, ED, redraw, enter } = x;
  const L = { tab: '', code: '', err: '', until: 0, keep: false, ask: true, busy: false }; let tick = 0;
  const field = (t, id, o) => `<label class="f" for="${id}">${t}<input id="${id}" name="${id}" ${o}></label>`, pw = (t, id, ac) => field(t, id, `type="password" autocomplete="${ac}" maxlength="128"`);
  const sw = (on, a, l) => `<button type="button" class="sw" role="switch" aria-checked="${!!on}" aria-label="${l}" data-a="${a}"></button>`, go = (t) => `<div class="row"><button type="submit" class="btn">${H3(t, 'ink')}</button></div>`;
  const name = () => (/Android/i.test(navigator.userAgent) ? tr('มือถือ Android') : /iPhone|iPad|iPod/i.test(navigator.userAgent) ? tr('มือถือ iPhone') : tr('คอมอีกเครื่อง'));
  // ลิงก์จาก QR มีรหัสอยู่ท้ายที่อยู่ เก็บใส่ช่องแล้วลบออกจากที่อยู่ทันที
  function take() { const m = /^#pair=([^&]+)/.exec(location.hash); if (!m) return false; let c = m[1]; try { c = decodeURIComponent(c); } catch { /* ใช้ตามที่ได้มา */ } history.replaceState(null, '', location.pathname + location.search + '#home'); L.code = c.slice(0, 64); L.tab = 'pair'; return true; }
  const wrap = (h, body) => `<div class="login"><div class="mark">${MARK(3)}<p class="plate">Orca Agentic Bot Console</p></div>${card(h, body)}<p class="foot"><span class="plate">${tr('ทำงานในคอมของคุณ')}</span></p><p class="foot"><button type="button" class="tag" data-a="lang|${tr.lang === 'en' ? 'th' : 'en'}">${tr.lang === 'en' ? tr.thai : 'English'}</button></p></div>`;
  const err = () => `<p class="err" id="doorErr" role="alert" ${L.err ? '' : 'hidden'}>${esc(L.err)}</p>`, forgot = () => fold('forgot', tr('ลืมรหัสผ่าน'), tr('ตั้งใหม่ได้ที่คอมเท่านั้น'), `<p>${tr('บนคอม คลิกขวาที่ไอคอน OABC มุมล่างขวา แล้วเลือก “รีเซ็ตรหัสผ่าน” มือถือที่จับคู่ไว้ยังใช้ได้')}</p>`);
  const PEEK = `<div class="lks"><button type="button" class="lk" data-a="peek">${tr('แสดงรหัส')}</button></div>`;
  function page() {
    const a = D.auth, saved = ED.view().status.hasUnsavedWork ? warn(tr('สิ่งที่คุณแก้ค้างไว้ยังอยู่ เข้าสู่ระบบแล้วทำต่อได้เลย')) + '<div style="height:12px"></div>' : '';
    if (a === undefined) return wrap(tr('กำลังเปิด'), '<div class="sk"></div><div class="sk"></div>');
    if (a === null) return wrap(tr('เปิดไม่ได้'), `<p style="margin-bottom:12px">${tr('โปรแกรม OABC ไม่ตอบ ตรวจว่ายังเปิดอยู่ แล้วลองอีกครั้ง')}</p><div class="row">${btn(tr('ลองใหม่'), 'reread', '', 'sync')}</div>`);
    if (a.settingsError) return wrap(tr('ไฟล์ตั้งค่าเสีย'), `<p>${tr('อ่านไฟล์ settings.json ไม่ได้ แอปจึงล็อกไว้ก่อนเพื่อความปลอดภัย และยังไม่ได้แตะไฟล์นั้น')}</p>${a.isLoopbackDirect ? `<p class="m" style="margin:8px 0 12px">${tr('คัดลอกไฟล์ล่าสุดจากโฟลเดอร์ backups ในโฟลเดอร์ข้อมูลของ OABC มาแทน แล้วเปิดใหม่')}</p>` : `<p class="m" style="margin:8px 0 12px">${tr('ต้องแก้ที่คอมเครื่องหลัก')}</p>`}<div class="row">${btn(tr('ลองใหม่'), 'reread', '', 'sync')}</div>`);
    if (a.needsSetup) return wrap(tr('ตั้งรหัสผ่านครั้งแรก'), `<form class="df" data-form="setup" id="doorf" novalidate><p>${tr('ใช้เข้า OABC และยืนยันก่อนเปลี่ยนเรื่องสำคัญ')}</p>${pw(tr('รหัสผ่าน (8 ตัวขึ้นไป)'), 'pw1', 'new-password')}${pw(tr('รหัสผ่านอีกครั้ง'), 'pw2', 'new-password')}${PEEK}<div class="row"><div class="g"><b>${tr('ถามรหัสเมื่อเปิดบนคอม')}</b><p class="m">${tr('ปิดแล้วคนที่เปิดคอมนี้ได้จะเข้าได้เลย')}</p></div>${sw(L.ask, 'doorAsk', tr('ถามรหัสเมื่อเปิดบนคอม'))}</div>${err()}${go(tr('ตั้งรหัสและเข้าใช้'))}</form>`);
    const here = a.isLoopbackDirect, tab = here && L.tab !== 'pair' ? 'pass' : L.tab || 'pair';
    const tabs = here && L.tab !== 'pair' ? '' : `<div class="tabs" role="tablist">${[['pair', tr('จับคู่')], ['pass', tr('รหัสผ่าน')]].map(([k, n]) => `<button type="button" class="btn" role="tab" aria-selected="${tab === k}" data-a="doorTab|${k}">${H3(n, 'ink')}</button>`).join('')}</div>`;
    return wrap(tr('เข้าสู่ระบบ'), saved + tabs + (tab === 'pair'
      ? `<form class="df" data-form="pair" id="doorf" novalidate><p class="m">${tr('บนคอม เปิดตั้งค่า > มือถือ แล้วกด “จับคู่มือถือ” จากนั้นสแกน QR หรือพิมพ์รหัสที่ขึ้น')}</p>${field(tr('รหัสจับคู่'), 'code', `type="text" value="${esc(L.code)}" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="64"`)}${field(tr('ชื่อเครื่องนี้'), 'dev', `type="text" value="${name()}" autocomplete="off" maxlength="40"`)}${err()}${go(tr('จับคู่และเข้าใช้'))}</form>`
      : `<form class="df" data-form="pass" id="doorf" novalidate>${pw(tr('รหัสผ่าน'), 'pw1', 'current-password')}${PEEK}<div class="row"><div class="g"><b>${tr('จำเครื่องนี้ไว้ 30 วัน')}</b></div>${sw(L.keep, 'doorKeep', tr('จำเครื่องนี้ไว้ 30 วัน'))}</div>${err()}${go(tr('เข้าใช้งาน'))}</form><div class="ln"></div>${forgot()}`));
  }
  const say = (t) => { L.err = t; const e = document.getElementById('doorErr'); if (e) { e.textContent = t; e.hidden = !t; } };
  // กรอกผิดหลายครั้ง: นับถอยหลังให้เห็น และปิดปุ่มไว้จนครบ
  const waitLeft = () => Math.ceil((L.until - Date.now()) / 1000), hold = () => { const b = document.querySelector('#doorf button[type=submit]'), s = waitLeft(); if (b) b.disabled = s > 0 || L.busy; if (s > 0) say(tr('ลองผิดหลายครั้ง รออีก {0}:{1} นาทีแล้วลองใหม่', Math.floor(s / 60), String(s % 60).padStart(2, '0'))); else if (tick) { clearInterval(tick); tick = 0; say(''); } };
  async function submit(f) {
    if (L.busy || waitLeft() > 0) return; const k = f.dataset.form, e = f.elements, clear = () => f.querySelectorAll('input[type=password],input[data-peek]').forEach((i) => { i.value = ''; }); say('');
    let r;
    if (k === 'pair') { const code = e.code.value.trim(); if (!code) return say(tr('ใส่รหัสจับคู่ก่อน')), e.code.focus(); L.busy = true; hold(); r = await ED.call('/api/pairing/redeem', 'POST', { code, deviceName: e.dev.value.trim() || name() }); }
    else {
      const p = e.pw1.value; if (!p) return say(tr('ใส่รหัสผ่านก่อน')), e.pw1.focus();
      if (k === 'setup' && p.length < 8) return say(tr('รหัสผ่านต้องมี 8 ตัวขึ้นไป')); if (k === 'setup' && p !== e.pw2.value) return say(tr('รหัสผ่านสองช่องไม่ตรงกัน'));
      L.busy = true; hold(); r = k === 'setup' ? await ED.call('/api/setup', 'POST', { password: p, requirePasswordOnPc: L.ask }) : await ED.call('/api/login', 'POST', { password: p, rememberMe: L.keep, clientType: 'web' });
    }
    L.busy = false; if (k !== 'pair') clear();
    if (r.ok) { L.code = L.tab = L.err = ''; return enter(); }
    if (r.status === 429) { L.until = Date.now() + (r.body?.retryAfterSec || 300) * 1000; clearInterval(tick); tick = setInterval(hold, 1000); return hold(); }
    hold(); if (r.status === 503 || (r.status === 409 && k === 'setup')) return enter();
    say(r.status === 0 ? tr('โปรแกรม OABC ไม่ตอบ ลองใหม่อีกครั้ง') : r.status === 401 ? (k === 'pair' ? tr('รหัสจับคู่ผิด ใช้ไปแล้ว หรือหมดอายุ สร้างรหัสใหม่บนคอม') : tr('รหัสผ่านไม่ถูกต้อง')) : ED.say(r.body, r.status) || tr('เข้าไม่สำเร็จ ลองใหม่อีกครั้ง')); f.querySelector('input')?.focus();
  }
  const ACT = {
    doorTab(k) { L.tab = k; L.err = ''; redraw(); hold(); }, doorKeep() { L.keep = !L.keep; redraw(); }, doorAsk() { L.ask = !L.ask; redraw(); },
    // สลับชนิดของช่องตรง ๆ ไม่วาดหน้าใหม่ ค่าในช่องจึงไม่ผ่านที่อื่น
    peek() { const l = [...document.querySelectorAll('#doorf input[type=password],#doorf input[data-peek]')], show = l.some((i) => i.type === 'password'); l.forEach((i) => { i.type = show ? 'text' : 'password'; i.dataset.peek = 1; }); const b = document.querySelector('#doorf [data-a=peek]'); if (b) b.textContent = show ? tr('ซ่อนรหัส') : tr('แสดงรหัส'); },
  };
  return { page, ACT, submit, take, hold };
};

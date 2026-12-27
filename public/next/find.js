// OABC หน้าใหม่: ช่องค้นหาบนหัวหน้าเว็บของจอแคบ ค้นชื่อหน้า การตั้งค่า แผนก บอท และโปรเจกต์
// ค้นในเครื่องจากของที่หน้านี้อ่านมาแล้วเท่านั้น คำที่พิมพ์ไม่ถูกเก็บและไม่ส่งไปไหน เลือกแล้วแค่พาไปที่นั่น ไม่เปลี่ยนค่าให้เอง
const makeFind = (x) => {
  const { esc, D, ED, far, need, face } = x, $ = (s) => document.querySelector(s);
  // ค้นได้ทั้งคำไทยและอังกฤษ ไม่ว่าหน้านี้ใช้ภาษาไหน NFKC ทำให้สระอำที่พิมพ์ต่างกันเป็นคำเดียวกัน
  const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const HOME = tr('หน้าหลัก'), TEAM = tr('ทีมบอท'), PROJ = tr('โปรเจกต์'), SET = tr('ตั้งค่า');
  // [ชื่อ, อยู่ที่ไหน, ลิงก์, ไอคอน, คำที่คนอาจพิมพ์, 'pc' = มีเฉพาะบนคอม]
  const PAGES = [
    [tr('หน้าหลัก'), '', 'home', 'home', tr.all('หน้าหลัก')],
    [tr('แผนก'), TEAM, 'team', 'team', tr.all('แผนก') + tr.all('ทีม โมเดล คนทำ คนตรวจ ตัวสำรอง ลำดับ'), 'pc'],
    [tr('บอท'), TEAM, 'team-bots', 'chat', tr.all('บอท') + tr.all('รายชื่อบอท'), 'pc'],
    [tr('ห้ามใช้'), TEAM, 'team-blocked', 'ban', tr.all('ห้ามใช้') + tr.all('ข้อห้าม บล็อก โมเดล'), 'pc'],
    [tr('โปรเจกต์'), '', 'projects', 'folder', tr.all('โปรเจกต์'), 'pc'],
    [tr('ประวัติ'), PROJ, 'projects-hist', 'clock', tr.all('ประวัติ') + tr.all('แก้อะไร เมื่อไร'), 'pc'],
    [tr('รายงาน'), PROJ, 'projects-rep', 'paper', tr.all('รายงาน') + tr.all('งานที่บอทปิดว่าเสร็จแล้ว'), 'pc'],
    [tr('ทั่วไป'), SET, 'setup-general', 'sliders', tr.all('ทั่วไป') + tr.all('ภาษา สว่างหรือมืด อัปเดต')],
    [tr('มือถือ'), SET, 'setup-phone', 'phone', tr.all('มือถือ') + tr.all('เปิดจากนอกบ้าน จับคู่เครื่อง')],
    [tr('โควตา'), SET, 'setup-quota', 'gauge', tr.all('โควตา') + tr.all('หยุดเมื่อไร กันไว้ให้ใคร')],
    [tr('สำรองข้อมูล'), SET, 'setup-backup', 'box', tr.all('สำรองข้อมูล') + tr.all('บันทึกการตั้งค่าเป็นไฟล์'), 'pc'],
    [tr('รหัสผ่าน'), SET, 'setup-safe', 'lock', tr.all('รหัสผ่าน') + tr.all('เปลี่ยนรหัส ออกจากระบบ')],
    [tr('ช่วยเหลือ'), SET, 'setup-help', 'help', tr.all('ช่วยเหลือ') + tr.all('วิธีใช้ แจ้งปัญหา รุ่น')],
  ];
  const at = (id) => `${SET} > ${PAGES.find((p) => p[2] === 'setup-' + id)[0]}`;
  const TOOLS = [
    [tr('รอคุณตอบ'), HOME, 'home', 'bell', tr.all('รอคุณตอบ') + tr.all('คำถามจากบอท ค้าง')],
    [tr('โควตาที่ใช้ไป'), HOME, 'home', 'gauge', tr.all('โควตาที่ใช้ไป') + tr.all('เหลือเท่าไร เปอร์เซ็นต์ ลิมิต')],
    [tr('สลับโปรไฟล์'), HOME, '!profiles', 'sync', tr.all('สลับโปรไฟล์') + tr.all('เปลี่ยนชุดโมเดล สร้างโปรไฟล์'), 'pc'],
    [tr('ดึงจาก Orca'), `${TEAM} > ${tr('บอท')}`, 'team-bots', 'sync', tr.all('ดึงจาก Orca') + tr.all('บอทใหม่ รายชื่อ'), 'pc'],
    [tr('เพิ่มแผนกเอง'), `${TEAM} > ${tr('บอท')}`, 'team-bots', 'plus', tr.all('เพิ่มแผนกเอง'), 'pc'],
    [tr('เลือกตัวตามโควตาให้เอง'), '', '*', 'sliders', tr.all('เลือกตัวตามโควตาให้เอง') + ' auto-pick autopick', 'pc'],
    [tr('เมื่อทำไม่ผ่าน'), '', '*', 'sliders', tr.all('เมื่อทำไม่ผ่าน') + tr.all('ลองใหม่ คิดละเอียดขึ้น'), 'pc'],
    [tr('ทำพร้อมกันหลายตัว'), '', '*', 'sliders', tr.all('ทำพร้อมกันหลายตัว') + ' swarm', 'pc'],
    [tr('เมื่อไม่มีตัวไหนใช้ได้'), '', '*', 'sliders', tr.all('เมื่อไม่มีตัวไหนใช้ได้') + tr.all('ผู้ประสาน'), 'pc'],
    [tr('ห้ามใช้เฉพาะแผนกนี้'), '', '*', 'ban', tr.all('ห้ามใช้เฉพาะแผนกนี้'), 'pc'],
    [tr('ภาษา'), at('general'), 'setup-general', 'sliders', tr.all('ภาษา') + ` english thai ${tr.thai}`],
    [tr('ธีม'), at('general'), 'setup-general', 'sliders', tr.all('ธีม') + tr.all('สี มืด สว่าง กลางคืน')],
    [tr('เอฟเฟกต์แสงไฟ'), at('general'), 'setup-general', 'play', tr.all('เอฟเฟกต์แสงไฟ') + tr.all('ไฟวิ่ง แสงบนจอ และโลโก้ขยับ')],
    [tr('เปิดพร้อม Windows'), at('general'), 'setup-general', 'pc', tr.all('เปิดพร้อม Windows'), 'pc', tr('เปิดพร้อม Windows และอัปเดต')],
    [tr('อัปเดตโปรแกรม'), at('general'), 'setup-general', 'sync', tr.all('อัปเดตโปรแกรม') + tr.all('รุ่นใหม่'), 'pc', tr('เปิดพร้อม Windows และอัปเดต')],
    [tr('เปิดจากนอกบ้าน'), at('phone'), 'setup-phone', 'phone', tr.all('เปิดจากนอกบ้าน') + ' tailscale cloudflare'],
    [tr('จับคู่มือถือ'), at('phone'), 'setup-phone', 'phone', tr.all('จับคู่มือถือ') + ' qr', 'pc'],
    [tr('เครื่องที่จับคู่'), at('phone'), 'setup-phone', 'phone', tr.all('เครื่องที่จับคู่') + tr.all('เลิกจับคู่ทุกเครื่อง')],
    [tr('เกณฑ์โควตา'), at('quota'), 'setup-quota', 'gauge', tr.all('เกณฑ์โควตา') + tr.all('หยุดใช้ค่ายนั้นเมื่อใช้ไปถึง'), '', tr('หยุดใช้ค่ายนั้นเมื่อใช้ไปถึง')],
    [tr('ค่ายของผู้ประสานหลัก'), at('quota'), 'setup-quota', 'shield', tr.all('ค่ายของผู้ประสานหลัก')],
    [tr('ไฟล์ข้อมูล 3 ไฟล์'), at('quota'), 'setup-quota', 'folder', tr.all('ไฟล์ข้อมูล 3 ไฟล์') + tr.all('ดูที่อยู่ไฟล์'), 'pc'],
    [tr('บันทึกการตั้งค่าเป็นไฟล์'), at('backup'), 'setup-backup', 'box', tr.all('บันทึกการตั้งค่าเป็นไฟล์') + tr.all('สำรองข้อมูล'), 'pc'],
    [tr('เปลี่ยนรหัสผ่าน'), at('safe'), 'setup-safe', 'lock', tr.all('เปลี่ยนรหัสผ่าน'), '', tr('ยังไม่ได้ตั้งรหัสผ่าน')],
    [tr('ถามรหัสผ่านเมื่อเปิดบนคอม'), at('safe'), 'setup-safe', 'lock', tr.all('ถามรหัสผ่านเมื่อเปิดบนคอม'), 'pc'],
    [tr('ออกจากระบบเครื่องนี้'), at('safe'), 'setup-safe', 'lock', tr.all('ออกจากระบบเครื่องนี้') + ' logout log out', '', tr('ออกจากระบบทุกเครื่องที่ใช้รหัสผ่าน')],
    [tr('ลืมรหัสผ่าน'), at('safe'), 'setup-safe', 'help', tr.all('ลืมรหัสผ่าน') + ' reset'],
    [tr('แจ้งปัญหา'), at('help'), 'setup-help', 'chat', tr.all('แจ้งปัญหา')],
    [tr('หน้าเดิม'), at('help'), 'setup-help', 'pc', tr.all('หน้าเดิม')],
  ];
  // แผนก บอท โปรเจกต์ มาจากข้อมูลจริงที่อ่านไว้แล้ว ยังอ่านไม่เสร็จก็แค่ยังไม่ขึ้น
  function own() {
    if (far()) return []; const bots = D.work?.bots?.length ? D.work.bots : D.snap?.bots || [];
    return [...x.depts().map((d) => [d.label, tr('แผนก'), 'team-' + encodeURIComponent(d.key), '@' + (d.bot || d.label), ` ${d.bot} ${tr.all('แผนก')}`]), ...bots.map((b) => [b.name, tr('บอท'), 'team-bot-' + encodeURIComponent(b.id), '@' + b.name, tr.all('บอท')]), ...(D.projects?.projects || []).map((p) => [p.name, tr('โปรเจกต์'), 'projects', 'folder', tr.all('โปรเจกต์')])];
  }
  // ตั้งค่าขั้นสูงอยู่ในหน้าแผนก ใช้แผนกที่เปิดอยู่ ถ้าไม่ได้เปิดใช้แผนกแรก และบอกชื่อไว้ในผลค้นหา
  function place(e) {
    if (e[2] !== '*') return e; const L = x.depts(); let h = ''; try { h = decodeURIComponent(location.hash.slice(1)); } catch { /* ใช้แผนกแรก */ } const d = L.find((d) => h === 'team-' + d.key) || L[0];
    return d ? [e[0], `${d.label} > ${tr('ตั้งค่าขั้นสูง')}`, 'team-' + encodeURIComponent(d.key), ...e.slice(3)] : null;
  }
  function match(q) {
    const words = norm(q).split(' ').filter(Boolean), ok = (e) => e && !(far() && e[5] === 'pc'); if (!words.length) return PAGES.filter(ok);
    const rank = (e) => { const t = norm(e[0]), all = `${t} ${norm(e[4])} ${norm(e[1])}`; return !words.every((w) => all.includes(w)) ? -1 : t.startsWith(words[0]) ? 0 : words.every((w) => t.includes(w)) ? 1 : PAGES.includes(e) ? 3 : 2; };
    return [...PAGES, ...TOOLS.map(place), ...own()].filter(ok).map((e, i) => [rank(e), i, e]).filter((r) => r[0] >= 0).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 14).map((r) => r[2]);
  }

  // ---------- หน้าตา ----------
  let L = [], open = false, seek = 0;
  const html = () => `<div class="sr" role="search">${I('find', 'silk', 2)}<input type="search" id="find" placeholder="${tr('ค้นหาเครื่องมือ')}" aria-label="${tr('ค้นหาเครื่องมือ')}" aria-controls="found" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" maxlength="60"><button type="button" class="srx" aria-label="${tr('ล้างคำค้นหา')}" hidden>${I('x', 'silk', 1.5)}</button></div><div id="found" hidden></div>`;
  const line = (e, i) => { const pic = `<span class="ic">${e[3][0] === '@' ? B(face(e[3].slice(1)), 1.75) : I(e[3], 'silk', 2)}</span><span class="g"><b>${esc(e[0])}</b>${e[1] ? `<span class="m">${esc(e[1])}</span>` : ''}</span>${I('next', 'silk', 1.5)}`; return e[2][0] === '!' ? `<button type="button" class="tap" data-go="${i}" data-a="${e[2].slice(1)}">${pic}</button>` : `<a class="tap" data-go="${i}" href="#${e[2]}">${pic}</a>`; };
  // แผ่นผลค้นหาสูงเท่าที่เห็นจริง ไม่ลอดใต้คีย์บอร์ดหรือเมนูล่าง
  function size() {
    const p = $('#found'); if (!open || !p) return; const v = window.visualViewport, end = Math.min(v ? v.offsetTop + v.height : innerHeight, ...['#tabs', '#savebar'].map((s) => $(s).getBoundingClientRect()).filter((r) => r.height).map((r) => r.top)); p.style.maxHeight = Math.max(150, end - p.getBoundingClientRect().top - 10) + 'px';
  }
  function show() {
    const i = $('#find'), p = $('#found'); if (!i || !p) return; const q = i.value; L = match(q); $('.srx').hidden = !q;
    fill(p, `<p class="m" role="status">${!norm(q) ? tr('ไปที่') : L.length ? tr('เจอ {0} อย่าง', L.length) : tr('ไม่เจอ “{0}”', esc(q.trim()))}</p>${L.length ? `<ul>${L.map((e, n) => `<li>${line(e, n)}</li>`).join('')}</ul>` : `<p>${tr('ลองคำอื่น เช่น ธีม โควตา รหัสผ่าน')}</p>`}`);
    p.hidden = false; open = true; $('#top').classList.add('on'); p.scrollTop = 0; size();
  }
  function close(keep) { if (!open) return; open = false; const i = $('#find'); $('#found').hidden = true; $('#top').classList.remove('on'); if (!keep && i) { i.value = ''; $('.srx').hidden = true; } if (i === document.activeElement) i.blur(); }
  // พาไปที่แถวนั้น แล้วไฮไลต์ให้เห็นครู่เดียว ข้อมูลบางหน้ามาช้ากว่าหน้า จึงหาซ้ำจนเจอ
  function point(names) {
    clearTimeout(seek); let n = 0, until = 0, box = null; const from = location.hash, has = (s, f) => names.map((t) => [...document.querySelectorAll(s)].find((e) => f(e) === t)).find(Boolean);
    const look = () => {
      if (until && Date.now() > until) return box.classList.remove('hit'); if (location.hash !== from || open || n++ > 40) return box?.classList.remove('hit'); seek = setTimeout(look, 150); if (box?.isConnected) return;
      const e = has('#main b,#main .sub', (e) => e.textContent.trim()) || has('#main [aria-label]', (e) => e.getAttribute('aria-label')); if (!e) return;
      const d = e.closest('details'); if (d) d.open = true; box = e.closest('summary,.set,.btn,.li>li') || e.closest('.hd') || e.closest('.g,p') || e; box.classList.add('hit'); if (!until) { until = Date.now() + 2200; box.scrollIntoView({ block: 'center' }); }
    };
    seek = setTimeout(look, 60);
  }
  document.addEventListener('input', (e) => { if (e.target.id === 'find') show(); });
  document.addEventListener('focusin', (e) => { if (e.target.id === 'find' && !open) { if (!far()) { need('team'); need('projects'); } show(); } else if (open && !e.target.closest('#top')) close(true); });
  document.addEventListener('pointerdown', (e) => { if (open && !e.target.closest('.sr,#found')) close(true); });
  document.addEventListener('click', (e) => {
    if (e.target.closest('.srx')) { const i = $('#find'); i.value = ''; i.focus(); return show(); } const b = e.target.closest('[data-go]'), it = b && L[b.dataset.go]; if (!it) return; close();
    if (b.dataset.a) return; e.preventDefault(); const page = PAGES.includes(it) || it[3][0] === '@'; if (location.hash !== '#' + it[2]) location.hash = it[2]; else scrollTo(0, 0); if (!page) setTimeout(point, 0, [it[0], ...(it[6] ? [it[6]] : [])]);
  });
  document.addEventListener('keydown', (e) => {
    if (!open || e.isComposing) return; const i = $('#find'), all = [...document.querySelectorAll('#found [data-go]')], at = all.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && e.target === i) { e.preventDefault(); all[0]?.click(); } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); (all[at + (e.key === 'ArrowDown' ? 1 : -1)] || (at <= 0 ? i : all.at(-1))).focus(); }
  });
  window.visualViewport?.addEventListener('resize', size); addEventListener('resize', size);
  // ข้อมูลเพิ่งมาระหว่างเปิดแผ่นอยู่ ให้ผลค้นหาตามทัน ยกเว้นตอนกำลังเลื่อนดูหรืออยู่ที่รายการ
  return { html, close, open: () => open, fresh() { const p = $('#found'); if (open && p && !p.scrollTop && document.activeElement?.id === 'find') show(); } };
};

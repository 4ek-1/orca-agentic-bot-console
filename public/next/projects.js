// OABC หน้าใหม่: โปรเจกต์ ประวัติ และรายงาน (อ่านอย่างเดียว)
const makeProjects = (x) => {
  const { esc, btn, lcd, card, li, warn, empty, D, ED, face, wide, tabs, sheet, pcOnly, wait2, head, clock } = x;
  const TABS = [['projects', tr('โปรเจกต์')], ['projects-hist', tr('ประวัติ')], ['projects-rep', tr('รายงาน')]], F = { q: '', m: '', b: '', n: 30 };
  const DOWN = { unavailable: [tr('ต่อ Orca ไม่ได้'), tr('เปิด Orca บนคอมเครื่องนี้ แล้วกดอ่านใหม่')], unsupported: [tr('Orca รุ่นนี้ยังบอกไม่ได้'), tr('อัปเดต Orca แล้วลองอีกครั้ง')] };
  const again = (k) => `<div class="row" style="margin-top:12px">${btn(tr('อ่านใหม่'), `listLoad|${k}`, 'd', 'sync')}</div>`;
  // ยังอ่านไม่เสร็จ เปิดจากเครื่องอื่น หรืออ่านไม่ได้
  function hold(d, k) {
    if (d === undefined || (d?.pending && !d.reports.length && d.state === 'ready')) return card('', (k === 'reports' ? `<p class="m" style="margin-bottom:10px">${tr('กำลังถามงานจากบอททีละตัว ครั้งแรกใช้เวลาสักครู่')}</p>` : '') + wait2); if (d?.remote) return card('', pcOnly()); const w = d === null ? [tr('อ่านไม่ได้'), tr('โปรแกรม OABC ไม่ตอบ ลองกดอ่านใหม่')] : DOWN[d.state];
    return w ? card('', empty('Monday', w[0], w[1]) + again(k)) : '';
  }
  function list() {
    x.need('projects'); const d = D.projects, h = hold(d, 'projects'), L = d?.projects || [], prof = ED.thai(D.snap?.home?.activeProfile?.name);
    return lcd(tr('โปรเจกต์'), h ? tr('อ่านจาก Orca') : L.length ? tr('มี {0} โปรเจกต์ · อ่านจาก Orca', L.length) : tr('ยังไม่มีโปรเจกต์'), 'folder') + tabs(TABS, 'projects') + (h || (L.length ? `<div class="cols"><div>${card(tr('ใน Orca'), li(L.map((p) => `<div class="row"><span class="face">${I('folder', '#25292f', 2)}</span><div class="g"><b>${esc(p.name)}</b><p class="m">${p.kind === 'folder' ? tr('โฟลเดอร์ธรรมดา') : tr('โฟลเดอร์ที่ใช้ Git')}</p></div></div>`)) + (d.truncated ? `<p class="m">${tr('มีมากกว่านี้ ดูทั้งหมดใน Orca')}</p>` : '') + again('projects'))}</div><div>${card(tr('โปรไฟล์ที่ใช้'), `<p>${tr('ทุกโปรเจกต์ใช้{0}', prof ? `${tr('โปรไฟล์##team')} <b>${esc(prof)}</b> ${tr('ของทั้งทีม')}` : tr('โปรไฟล์เดียวกับทั้งทีม'))}</p><p class="m" style="margin-top:6px">${tr('แยกโปรไฟล์ตามโปรเจกต์ยังทำไม่ได้')}</p>`, 'o')}${card(tr('โปรเจกต์ใหม่'), `<p>${tr('เพิ่มใน Orca แล้วกดอ่านใหม่ จะขึ้นที่นี่')}</p>`)}</div></div>` : card('', empty('folder', tr('ยังไม่มีโปรเจกต์'), tr('เพิ่มโปรเจกต์ใน Orca แล้วกดอ่านใหม่')) + again('projects'))));
  }

  // ---------- ประวัติ ----------
  const HIST = { 'active-profile': [tr('เปลี่ยนโปรไฟล์ที่ใช้'), tr('รวมทุกครั้งที่กดใช้หรือบันทึกโปรไฟล์ที่ใช้อยู่')], 'departments-config': [tr('แก้รายชื่อแผนก'), tr('ชื่อ การซ่อน หรือแผนกที่เพิ่มเอง')], 'quota-policy': [tr('แก้เกณฑ์โควตา'), ''], 'project-bindings': [tr('แก้ข้อมูลโปรเจกต์'), ''] };
  const time = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; }, monthKey = (v) => { const d = new Date(v); return time(v) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : ''; };
  const monthName = (k) => new Date(`${k}-15T12:00:00`).toLocaleDateString(tr.locale, { month: 'long', year: 'numeric' });
  function events() {
    const o = (D.snap?.history || []).map((h) => { const [t, s] = HIST[h.id.replace(/-\d+$/, '')] || [tr('แก้ข้อมูลของ OABC'), '']; return { t: h.revision > 1 ? tr('{0} ครั้งที่ {1}', t, h.revision) : t, s, at: h.at }; });
    for (const p of ED.info ? ED.view().picker : []) if (p.profile?.savedAt && p.revision) o.push({ t: tr('บันทึกโปรไฟล์ {0}', ED.thai(p.label)), s: '', at: p.profile.savedAt });
    return o.sort((a, b) => time(b.at) - time(a.at));
  }
  const sel = (k, all, l) => `<select data-flt="${k}" id="f-${k}" aria-label="${all}" style="flex:1 1 130px;min-width:0"><option value="">${all}</option>${l.map(([v, t]) => `<option value="${esc(v)}" ${F[k] === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const filters = (L, bots) => `<div class="row" style="flex-wrap:wrap;gap:8px"><input type="search" data-flt="q" id="f-q" placeholder="${tr('ค้นหา')}" aria-label="${tr('ค้นหา')}" value="${esc(F.q)}" autocomplete="off">${sel('m', tr('ทุกเดือน'), [...new Set(L.map((h) => monthKey(h.at)).filter(Boolean))].sort().reverse().map((k) => [k, monthName(k)]))}${bots ? sel('b', tr('ทุกบอท'), bots) : ''}</div><div class="ln"></div>`;
  const fits = (h, text) => (!F.m || monthKey(h.at) === F.m) && (!F.q || text.toLowerCase().includes(F.q.toLowerCase()));
  function hist() {
    x.need('team'); const s = D.snap, h = s === undefined ? card('', wait2) : s === null ? card('', empty('Monday', tr('อ่านไม่ได้'), tr('โปรแกรม OABC ไม่ตอบ ลองอีกครั้ง')) + again('snap')) : s.remote ? card('', pcOnly()) : '', A = h ? [] : events(), L = A.filter((e) => fits(e, `${e.t} ${e.s}`));
    return lcd(tr('ประวัติ'), tr('แก้อะไร เมื่อไร'), 'clock') + tabs(TABS, 'projects-hist') + (h || `<div class="cols"><div>${card('', A.length ? filters(A) + (L.length ? li(L.map((e) => `<div class="row">${I('clock')}<span class="g"><b>${esc(e.t)}</b><span class="m" style="display:block">${[clock(e.at), e.s].filter(Boolean).map(esc).join(' · ')}</span></span></div>`)) : empty('find', tr('ไม่เจอ'), tr('ลองเลือกเดือนอื่น หรือคำอื่น'))) : empty('clock', tr('ยังไม่มีประวัติ'), tr('เมื่อแก้โปรไฟล์หรือแผนก จะขึ้นที่นี่')))}</div><div>${card(tr('รู้ได้แค่นี้ก่อน'), `<p>${tr('แต่ละเรื่องแสดงเวลาที่แก้ครั้งล่าสุด')}</p><p class="m" style="margin-top:6px">${tr('OABC ยังไม่เก็บว่าเปลี่ยนจากอะไรเป็นอะไร จึงย้อนกลับจากหน้านี้ไม่ได้')}</p>`, 'o')}</div></div>`);
  }

  // ---------- รายงาน ----------
  const repBody = (r) => `<p><b>${esc(r.title)}</b></p><p class="m">${tr('{0} · เรื่องที่ {1}{2}', esc(r.botName), r.number, r.closedAt ? ` ${tr('· เสร็จ {0}', clock(r.closedAt))}` : '')}</p><div class="ln"></div><p style="white-space:pre-line;overflow-wrap:anywhere">${r.note ? esc(r.note) : `<span class="m">${tr('บอทปิดงานโดยไม่ได้เขียนสรุปไว้ ดูรายละเอียดใน Orca')}</span>`}</p>`;
  function rep() {
    x.need('reports'); const d = D.reports, h = hold(d, 'reports'), A = (h ? [] : d.reports).map((r) => ({ ...r, at: r.closedAt })), bots = [...new Map(A.map((r) => [r.botId, r.botName]))], L = A.filter((r) => fits(r, `${r.title} ${r.note || ''} ${r.botName}`) && (!F.b || r.botId === F.b));
    return lcd(tr('รายงาน'), tr('งานที่บอทปิดว่าเสร็จแล้ว'), 'paper') + tabs(TABS, 'projects-rep') + (d?.unread?.length && !h ? `<div class="sec">${warn(tr('อ่านงานของ {0} ไม่ได้ รายการอาจไม่ครบ', esc(d.unread.join(' '))))}</div>` : '') + (h || `<div class="cols">${card('', A.length ? filters(A, bots) + (d.pending ? `<div class="sk s" role="status" aria-label="${tr('กำลังอ่านบอทที่เหลือ')}" style="width:100%;margin:10px 0 0"></div>` : '') + (L.length ? li(L.slice(0, F.n).map((r) => `<button type="button" class="tap" data-a="rep|${r.key}"><span class="face n">${B(face(r.botName), 2.5)}</span><span class="g"><b>${esc(r.title)}</b><span class="m" style="display:block">${esc(r.botName)}${r.closedAt ? ` · ${clock(r.closedAt)}` : ''}</span></span>${I('next')}</button>`)) + (L.length > F.n ? `<div style="margin-top:10px">${btn(tr('ดูเพิ่ม (เหลือ {0})', L.length - F.n), 'moreRep', 'c')}</div>` : '') : empty('find', tr('ไม่เจอ'), tr('ลองเลือกเดือนหรือบอทอื่น'))) + (d.truncated ? `<p class="m" style="margin-top:8px">${tr('แสดงงานล่าสุดของแต่ละบอท ที่เก่ากว่านี้ดูใน Orca')}</p>` : '') + again('reports') : empty('paper', tr('ยังไม่มีงานที่ปิดแล้ว'), tr('เมื่อบอทปิดงาน จะขึ้นที่นี่พร้อมสรุปของบอท')) + again('reports'))}${wide() && L.length ? card(tr('อันล่าสุด'), repBody(L[0]), 'o') : ''}</div>`);
  }
  const ACT = { moreRep() { F.n += 30; x.redraw(); }, rep(k) { const r = D.reports?.reports?.find((e) => e.key === k); if (r) sheet(() => head(tr('รายงาน')) + `<div class="sb"><div>${repBody(r)}</div></div>`); } };
  return { page: (id) => (id === 'hist' ? hist() : id === 'rep' ? rep() : list()), ACT, filter(k, v) { F[k] = v; F.n = 30; } };
};

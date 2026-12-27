// OABC หน้าใหม่: ทีมบอท (แผนก คนทำ คนตรวจ ตั้งค่าขั้นสูง ห้ามใช้ บอท โปรไฟล์)
// ข้อความจากข้อมูลจริงทุกชิ้นผ่าน esc() หรือวาดเป็นพิกเซล ปุ่มในรายการพกกุญแจของแถวไปด้วย กันแก้ผิดแถวเมื่อข้อมูลเพิ่งเปลี่ยน
const makeTeam = (x) => {
  const { esc, btn, lcd, card, li, warn, empty, led, opts, D, ED, PROV, face, wide, tabs, fold, sheet, close, toast, pcOnly, wait2 } = x;
  const TABS = [['team', tr('แผนก')], ['team-bots', tr('บอท')], ['team-blocked', tr('ห้ามใช้')]], ROLE = { w: 'workers', r: 'reviewers', f: 'escalationWorkers' };
  const EFF = { none: tr('ไม่คิดเพิ่ม'), minimal: tr('น้อยมาก'), low: tr('เร็ว'), medium: tr('ปกติ'), high: tr('ละเอียด'), xhigh: tr('ละเอียดมาก'), max: tr('สูงสุด'), ultra: tr('เกินสูงสุด') }, LEVELS = Object.keys(EFF);
  const T = { role: 'w', moved: '', tmp: null }, copy = ED.copy;
  const sw = (on, a, l, dis) => `<button type="button" class="sw" role="switch" aria-checked="${!!on}" aria-label="${esc(l)}" data-a="${a}" ${dis ? 'disabled' : ''}></button>`;
  const step = (v, a, u, lo, hi) => `<div class="step"><button type="button" class="btn d sq" data-a="${a}|-1" aria-label="${tr('ลด')}" ${v <= lo ? 'disabled' : ''}>${I('minus', 'ink')}</button><output>${v} ${u}</output><button type="button" class="btn d sq" data-a="${a}|1" aria-label="${tr('เพิ่ม##step')}" ${v >= hi ? 'disabled' : ''}>${I('plus', 'ink')}</button></div>`;
  // ป้ายโควตาของตัวเลือกที่ยังใช้ได้ บอกเฉพาะเมื่อไม่ใช่พร้อมใช้ และค่ายนั้นมีตัวเลขให้อ่าน
  const unit = (c) => x.unitOf(c.provider, ED.modelId(c.provider, c.model) || c.model), quotaLed = (c) => { const u = unit(c), s = u && x.unitState(u); return s && s !== 'ready' ? led(s) : ''; };
  const adds = (t, s = '') => `<div class="g"><b>${t}</b>${s ? `<p class="m">${s}</p>` : ''}</div>`, ico = (n) => I(n, 'ink', 1.5);
  const small = (t, a, c = '', l = '') => `<button type="button" class="btn s ${c}" data-a="${a}" ${l ? `aria-label="${esc(l)}"` : ''}>${t}</button>`;

  // ---------- ชื่อที่เจ้าของอ่านออก ----------
  const provName = (p) => PROV[p] || ED.info?.options?.optionsByProvider?.[p]?.label || (ED.prov(p)?.id ?? tr('ค่ายที่ไม่รู้จัก'));
  const short = (m) => String(m).replace(/^.*\//, ''), modelName = (p, m) => { const r = ED.modelId(p, m); return r ? short(r) : m && !/^model_[a-f0-9]{8}$/.test(m) ? short(m) : tr('โมเดลเดิมที่ไม่มีแล้ว'); };
  const effName = (e) => (e === ED.HIDDEN ? tr('ระดับเดิมที่ตั้งไว้') : e ? EFF[e] || e : tr('ไม่ระบุระดับ')), cName = (c) => `${provName(c.provider)} · ${modelName(c.provider, c.model)}`;
  const nameOf = (key) => { const n = ED.names?.departments?.[key], d = (ED.info?.departments || []).find((e) => e.key === key); return { label: n?.label || d?.label || tr('แผนกเดิมที่ไม่มีในรายชื่อแล้ว'), bot: n ? n.bot || '' : d?.bot || '' }; };
  const deps = () => (ED.info?.departments || []).map((d) => ({ ...d, ...nameOf(d.key) })), shown = () => deps().filter((d) => !d.hidden);
  const workOf = (bot) => (bot ? x.work()?.bots?.find((b) => b.name.toLowerCase() === bot.toLowerCase()) : null), stOf = (bot) => workOf(bot)?.status || 'unknown';
  const doing = (d) => (workOf(d.bot)?.was ? x.ago(workOf(d.bot)) : d.bot ? workOf(d.bot)?.doing || (D.work === undefined ? '' : LEDW[stOf(d.bot)]) : tr('ยังไม่ผูกกับบอท')), LEDW = { reading: tr('กำลังอ่าน'), 'needs-you': tr('รอคุณตอบ'), 'in-progress': tr('กำลังทำงาน'), waiting: tr('รอเรื่องอื่นอยู่'), idle: tr('ว่างอยู่'), paused: tr('พักไว้'), unknown: tr('ไม่ทราบสถานะ') };

  // ---------- ฉบับที่เปิดแก้อยู่ ----------
  // ED.view() ลอกข้อมูลใหม่ทุกครั้ง จึงจำไว้ใช้ตลอดการวาดหนึ่งรอบ
  let V = null, P = null; const fresh = () => { V = ED.view(); P = ED.profileOf(V.draft); }, busy = () => !!V?.pendingWrite, locked = () => !!V?.status.deleteLocked;
  const inUse = (id) => V.selection.known && V.selection.activeId === id, teamD = (key) => P?.departments[key] || ED.deptOf();
  const label = () => P?.name || V?.label || '';

  // ---------- ตอนนี้ใช้ตัวไหนได้ ถามกติกาจริงจากเซิร์ฟเวอร์ ----------
  const Q = { key: '', res: null, auto: {}, busy: false }, tup = (c) => [c.provider, c.agent, c.model, c.effort].join('\u0000');
  const all = (p) => Object.values(p?.departments || {}).flatMap((d) => [...d.workers, ...d.reviewers, ...d.escalation.escalationWorkers]);
  const parse = (body) => ({ order: (body.ordered || []).map(tup), no: new Map((body.ineligibleItems || []).map((e) => [tup(e.choice), e])), corrupt: body.corrupt === true });
  async function ask(choices, rules) { const r = await ED.call('/api/autopick/preview?lang=th', 'POST', { choices, blockedRules: rules || [] }); return r.ok && r.body ? parse(r.body) : null; }
  const quotaKey = () => JSON.stringify([D.quota?.units?.map((u) => [u.provider, u.pool, u.status, u.accountMismatch]), D.quota?.stale, ED.info?.blocked, ED.info?.coordinator]);
  let askT = 0; function rate() {
    if (!P || !ED.names) return; const seen = new Map(); for (const c of all(P)) { const r = ED.rawOf(c); if (r) seen.set(tup(r), r); }
    const autos = Object.entries(P.departments).filter(([, d]) => d.autoPick.enabled).map(([k, d]) => [k, d.workers.map(ED.rawOf).filter(Boolean), d.blocked]), key = JSON.stringify([[...seen.keys()], autos, quotaKey()]);
    if (key === Q.key || Q.busy) return; clearTimeout(askT);
    askT = setTimeout(async () => {
      if (Q.busy) return; Q.busy = true; const res = seen.size ? await ask([...seen.values()]) : { order: [], no: new Map() }, auto = {}; for (const [k, l, rules] of autos) auto[k] = l.length ? await ask(l, rules) : null;
      Object.assign(Q, { key, res, auto, busy: false }); x.redraw();
    }, Q.key ? 200 : 0);
  }
  const hits = (r, c) => (!r.provider || r.provider === '*' || r.provider === c.provider) && (!r.model || r.model === '*' || r.model === c.model) && (!r.effort || r.effort === '*' || r.effort === c.effort);
  const banned = (c, d) => { const r = ED.rawOf(c); return r ? [...(ED.info?.blocked || []), ...(d?.blocked || [])].find((rule) => hits(rule, r)) : null; };
  // เหตุผลที่ตัวนี้ถูกข้าม ว่าง = ใช้ได้
  function skip(c, d) {
    const g = ED.gone(c); if (g) return { k: 'old', t: g === 'effort' ? tr('ระดับนี้ไม่มีแล้ว') : tr('ไม่มีในรายการแล้ว') }; if (banned(c, d)) return { k: 'ban', t: tr('อยู่ในรายการห้ามใช้') };
    const e = Q.res?.no.get(tup(ED.rawOf(c))); if (!e) return null; const why = String(e.reason || '');
    return e.status === 'blocked' ? { k: 'ban', t: tr('อยู่ในรายการห้ามใช้') } : e.status === 'stop' ? { k: 'stop', t: tr('โควตาถึงเกณฑ์หยุด') } : why.includes('บัญชี') ? { k: 'mismatch', t: tr('บัญชีไม่ตรง') } : why.includes('ไม่ได้') && why.includes('อ่าน') ? { k: 'unreadable', t: tr('อ่านโควตาไม่ได้') } : why.includes('ระงับ') ? { k: 'unreadable', t: tr('เกณฑ์กันโควตามีปัญหา') } : { k: 'reserve', t: tr('กันไว้ให้ผู้ประสาน') };
  }
  const known = () => !!Q.res;
  function use(key, d, role) {
    const l = d[ROLE[role]].filter((c) => !skip(c, d)); if (role !== 'w' || !d.autoPick.enabled || !Q.auto[key]) return l[0]; const o = Q.auto[key].order;
    return [...l].sort((a, b) => o.indexOf(tup(ED.rawOf(a))) - o.indexOf(tup(ED.rawOf(b))))[0];
  }
  // ผู้ประสานหลักแจกงานอย่างเดียว ไม่เลือกคนทำก็ไม่ผิด เว้นแต่มีแผนกอื่นยืมตัวเลือกของผู้ประสาน
  const onlyHands = (key, D2) => { const b = nameOf(key)?.bot; return !!b && isMain(b) && !Object.values(D2 || {}).some((e) => e?.coordinatorFallback); };
  function warns(d, key, D2) {
    const o = [], w = d.workers[0], r = d.reviewers[0];
    if (!d.workers.length) { if (!onlyHands(key, D2)) o.push(tr('ยังไม่ได้เลือกคนทำ')); } else if (w.provider === ED.info?.coordinator) o.push(tr('ตัวหลักใช้ค่ายเดียวกับผู้ประสาน โควตาอาจหมดเร็ว'));
    if (d.reviewersEnabled && !d.reviewers.length) o.push(tr('เปิดคนตรวจไว้ แต่ยังไม่ได้เลือกว่าใครตรวจ')); else if (d.reviewersEnabled && w && r.provider === w.provider) o.push(tr('คนตรวจใช้ค่ายเดียวกับคนทำ ควรใช้คนละค่าย'));
    if (d.swarm.enabled && !d.reviewersEnabled) o.push(tr('เปิดทำพร้อมกันหลายตัว แต่ปิดคนตรวจไว้'));
    const old = [...d.workers, ...d.reviewers, ...d.escalation.escalationWorkers].filter(ED.gone).length; if (old) o.push(tr('มี {0} ตัวที่ไม่มีในรายการแล้ว ต้องเปลี่ยนก่อนถึงจะบันทึกได้', old));
    return o;
  }

  // ---------- หน้าแผนก ----------
  const profBar = () => card('', `<div class="row" style="flex-wrap:wrap"><div class="g" style="flex-basis:130px"><p class="m">${tr('โปรไฟล์')}</p>${H3(label() || tr('ยังไม่มี'), 'silk', 100)}</div>${P && inUse(P.id) ? led('use') : V.status.unsaved && V.baseState === 'N' ? led('draft') : ''}</div><div class="row" style="margin-top:8px">${P && !inUse(P.id) ? btn(tr('ใช้อันนี้'), 'use', '', '', busy() ? 'disabled' : '') : ''}${btn(tr('เปลี่ยน'), 'profiles', 'd')}</div>`);
  function deptCard(d, on, i) {
    const t = teamD(d.key), w = use(d.key, t, 'w'), r = t.reviewersEnabled ? use(d.key, t, 'r') : null, n = warns(t, d.key, P?.departments).length, none = (l) => (l.length ? tr('ไม่มีตัวใช้ได้') : tr('ยังไม่ได้เลือก'));
    return `<a class="chip ${!wide() && i % 2 === 0 ? 'o' : ''}" href="#team-${encodeURIComponent(d.key)}" ${on === d.key ? 'aria-current="true"' : ''}><i class="dot"></i><div class="row" style="padding-right:14px">${B(face(d.bot || d.label), 2.5)}<div class="g">${H3(d.label, 'silk', 60)}${d.bot === d.label ? '' : `<p class="m">${esc(d.bot || tr('ยังไม่ผูกกับบอท'))}</p>`}</div></div><div class="row" style="flex-wrap:wrap;margin-top:7px"><p class="g m" style="flex-basis:150px">${tr('ทำ')} <b>${esc(w ? provName(w.provider) : none(t.workers))}</b><br>${tr('ตรวจ')} <b>${esc(t.reviewersEnabled ? (r ? provName(r.provider) : none(t.reviewers)) : tr('ปิดไว้'))}</b></p>${d.bot ? led(stOf(d.bot)) : ''}</div>${n ? `<div class="row m" style="margin-top:6px">${I('warn', 'silk', 1.5)}<b>${tr('มีเรื่องควรดู {0} ข้อ', n)}</b></div>` : ''}</a>`;
  }
  // สิ่งที่ต้องบอกก่อนแสดงทีม: กำลังอ่าน อ่านไม่ได้ เปิดจากเครื่องอื่น
  function hold(title, sub, art, on) {
    if (ED.remote) return lcd(title, tr('เปิดจากเครื่องอื่นอยู่'), 'phone') + tabs(TABS, on) + card('', pcOnly());
    if (ED.info === undefined) return lcd(title, tr('กำลังอ่านข้อมูล'), art) + tabs(TABS, on) + card('', wait2);
    if (ED.info === null || !ED.names) return lcd(title, tr('อ่านข้อมูลทีมไม่ได้'), 'Monday') + tabs(TABS, on) + card('', `<p style="margin-bottom:12px">${tr('โปรแกรม OABC ไม่ตอบเรื่องทีม ลองอ่านใหม่อีกครั้ง')}</p><div class="row">${btn(tr('อ่านใหม่'), 'teamLoad', '', 'sync')}</div>`);
    return '';
  }
  function team(key) {
    x.need('team'); const h = hold(tr('ทีมบอท'), '', 'team', 'team'); if (h) return h; fresh(); rate();
    const W = wide(), L = shown(), any = key && (deps().find((d) => d.key === key) || (P?.departments[key] ? { key, ...nameOf(key) } : null)), d = any || (W ? L[0] : null), n = notice();
    if (!P) return lcd(tr('ทีมบอท'), tr('ยังไม่มีโปรไฟล์'), 'team') + tabs(TABS, 'team') + n + card('', empty('team', tr('ยังไม่มีโปรไฟล์'), tr('โปรไฟล์คือชุดโมเดลของทั้งทีม'), `<div class="row">${btn(tr('เลือกหรือสร้าง'), 'profiles', '', 'plus')}</div>`));
    if (!W && d) return lcd(d.label, d.bot ? `${d.bot} · ${doing(d)}` : tr('ยังไม่ผูกกับบอท'), d.bot || d.label, ['team', tr('ทุกแผนก')]) + (n ? `<div class="sec">${n}</div>` : '') + body(d);
    const top = (ED.info.optionsError ? warn(`${tr('อ่านรายการโมเดลไม่ได้ จึงเลือกหรือบันทึกโมเดลไม่ได้ ตรวจที่อยู่ไฟล์ใน')}<a href="#setup-quota">${tr('ตั้งค่า > โควตา')}</a>`) : '') + n, list = L.map((e, i) => deptCard(e, d?.key, i)).join('') || card('', empty('New', tr('ยังไม่พบแผนก'), tr('เปิด Orca แล้วดึงรายชื่อ หรือเพิ่มแผนกเองในหน้าบอท'), `<div class="row">${btn(tr('ดึงจาก Orca'), 'syncDeps', '', 'sync')}</div>`));
    return lcd(tr('ทีมบอท'), tr('จัดว่าใครทำ ใครตรวจ ใครเป็นตัวสำรอง'), 'team') + tabs(TABS, 'team') + (top ? `<div class="sec">${top}</div>` : '') + (W ? `<div class="split"><div>${profBar()}<div class="two depts" style="margin-top:22px">${list}</div></div><div>${d ? body(d, true) : ''}</div></div>` : profBar() + list);
  }
  const rowKey = (l, i) => encodeURIComponent(JSON.stringify([i, l.length, l[i]]));
  const at = (l, k) => { try { const [i, n, c] = JSON.parse(decodeURIComponent(k)); return l.length === n && JSON.stringify(l[i]) === JSON.stringify(c) ? i : -1; } catch { return -1; } };
  function pickRow(key, role, l, i, t) {
    const c = l[i], s = skip(c, t), now = role !== 'f' && use(key, t, role) === c, keep = s?.k === 'reserve', bg = s ? '#b54c42' : now ? '#416f97' : '#f7f3ea', k = rowKey(l, i), id = `${esc(key)}|${role}|${k}`;
    return `<li class="pick ${s ? 'bad' : ''} ${keep ? 'keep' : ''} ${T.moved === key + role + i ? 'moved' : ''}"><span class="no" style="background:${keep ? '#e3a26c' : bg}">${H3(i + 1, bg === '#f7f3ea' || keep ? 'ink' : '#f7f3ea')}</span>${i < l.length - 1 ? '<i class="wire"></i>' : ''}<button type="button" class="what" data-a="edit|${id}" aria-label="${tr('แก้ {0}', esc(cName(c)))}">${H3(provName(c.provider), 'silk', 150)}<span class="m">${esc(modelName(c.provider, c.model))} · ${esc(effName(c.effort))}</span>${s ? led(s.k, s.k === 'old' ? s.t : '') : quotaLed(c)}</button><span class="mv"><button type="button" class="btn d sq" data-a="mv|${id}|-1" aria-label="${tr('เลื่อนขึ้น')}" ${i ? '' : 'disabled'}>${I('up', 'ink')}</button><button type="button" class="btn d sq" data-a="mv|${id}|1" aria-label="${tr('เลื่อนลง')}" ${i < l.length - 1 ? '' : 'disabled'}>${I('down', 'ink')}</button></span></li>`;
  }
  function nowBox(key, t, role) {
    const l = t[ROLE[role]], u = use(key, t, role), auto = t.autoPick.enabled && role === 'w'; if (!l.length) return ''; if (!known()) return Q.key ? `<div class="now no">${I('ask', '#ffffff', 2.5)}<div class="g"><b>${tr('ยังบอกไม่ได้ว่าจะได้ใช้ตัวไหน')}</b><p>${tr('อ่านกติกาโควตาไม่ได้')}</p></div></div>` : wait2;
    return `<div class="now ${u ? '' : 'no'}">${I(u ? 'check' : 'stop', '#ffffff', 2.5)}<div class="g"><b>${u ? tr('ตอนนี้จะได้ใช้ {0}', esc(provName(u.provider))) : tr('ตอนนี้ไม่มีตัวไหนใช้ได้')}</b><p>${u ? (l.indexOf(u) === 0 ? tr('ใช้ตัวหลักได้ตามปกติ') : skip(l[0], t) ? tr('ข้ามตัวหลัก เพราะ{0}', skip(l[0], t).t) : auto ? tr('เรียงตามโควตาให้แล้ว ตัวนี้มาก่อน') : '') : tr('เพิ่มตัวสำรองอีกค่าย แล้วงานจะเดินต่อ')}</p></div></div>`;
  }
  function body(d, head) {
    const key = d.key, t = teamD(key), role = T.role, l = t[ROLE[role]], on = role === 'w' || t.reviewersEnabled, ek = esc(key), dis = locked() ? 'disabled' : '', w = warns(t, key, P?.departments);
    const asks = d.bot ? (x.work()?.asks || []).filter((a) => a.botName.toLowerCase() === d.bot.toLowerCase()) : [];
    return (asks.length ? card(tr('รอคุณตอบ'), li(asks.map(x.askBox))) : '') + `<fieldset class="bare" ${dis}>` + card(head ? d.label : '', `<div class="tabs" role="tablist">${[['w', tr('คนทำ'), t.workers.length], ['r', tr('คนตรวจ'), t.reviewersEnabled ? t.reviewers.length : tr('ปิด')]].map(([k, n, c]) => `<button type="button" class="btn" role="tab" aria-selected="${role === k}" data-a="role|${k}">${H3(`${n} ${c}`, 'ink')}</button>`).join('')}</div>
    ${role === 'r' ? `<div class="row">${adds(tr('ให้มีคนตรวจงาน'), tr('ตรวจงานทุกชิ้นก่อนส่งให้คุณ'))}${sw(t.reviewersEnabled, `flip|${ek}|rev`, tr('ให้มีคนตรวจงาน'))}</div>` : ''}
    ${on ? `${nowBox(key, t, role)}${l.length ? `<ol>${l.map((_, i) => pickRow(key, role, l, i, t)).join('')}</ol><p class="m" style="margin:2px 0 10px">${tr('เบอร์ 1 คือตัวหลัก แตะชื่อเพื่อเปลี่ยนโมเดล')}</p>` : `<p class="m" style="margin:10px 0">${tr('ยังไม่ได้เลือก')}</p>`}<div class="row">${btn(l.length ? tr('เพิ่มตัวสำรอง') : tr('เลือกตัวหลัก'), `add|${ek}|${role}`, '', 'plus', l.length > 10 ? 'disabled' : '')}</div>${l.length > 10 ? `<p class="m" style="margin-top:8px">${tr('ครบ 11 ตัวแล้ว เอาบางตัวออกก่อนถึงจะเพิ่มได้')}</p>` : ''}` : `<p class="m" style="margin-top:10px">${tr('ปิดอยู่ งานของแผนกนี้จะส่งถึงคุณโดยไม่มีบอทอีกตัวตรวจ')}</p>`}${w.map((s) => warn(esc(s))).join('')}`, '', head && d.bot ? led(stOf(d.bot)) : '') + card(tr('ตั้งค่าขั้นสูง'), adv(key, t), 'o') + '</fieldset>';
  }
  function adv(key, t) {
    const k = (f) => `flip|${esc(key)}|${f}`, row = (n, s, c) => `<div class="set">${adds(n, s)}<span class="end">${c}</span></div>`, e = t.escalation, s = t.swarm, ek = esc(key), first = t.workers[0], caps = first ? ED.effortsOf(first.provider, first.model) : [], capL = [...new Set([...(caps.length ? caps : ['low', 'medium', 'high']), e.maxEffort])], F = e.escalationWorkers;
    return fold('auto', tr('เลือกตัวตามโควตาให้เอง'), t.autoPick.enabled ? tr('เปิดอยู่') : tr('ปิดอยู่ ใช้ตามลำดับที่จัดไว้'), li([row(tr('เลือกให้เอง (Auto-pick)'), tr('เรียงคนทำตามโควตาที่อ่านได้ตอนเริ่มงาน'), sw(t.autoPick.enabled, k('auto'), tr('เลือกให้เอง'))), `<button type="button" class="lk" data-a="preview|${ek}">${tr('ดูว่าตอนนี้จะเรียงยังไง')}</button>`])) +
      fold('esc', tr('เมื่อทำไม่ผ่าน'), e.enabled ? tr('ไม่ผ่าน {0} รอบ แล้ว{1}', e.failThreshold, e.effectiveStrategy === 'fallback_list' ? tr('เปลี่ยนตัวทำ') : tr('คิดละเอียดขึ้น')) : tr('ปิดอยู่ ลองซ้ำด้วยตัวเดิม'), li([row(tr('ช่วยเมื่อทำไม่ผ่าน'), '', sw(e.enabled, k('esc'), tr('ช่วยเมื่อทำไม่ผ่าน'))), ...(e.enabled ? [row(tr('ไม่ผ่านกี่รอบ'), tr('1 ถึง 10 รอบ'), step(e.failThreshold, `num|${ek}|rounds`, tr('รอบ'), 1, 10)), `<b>${tr('แล้วให้ทำอะไร')}</b>${opts(`how|${ek}`, e.strategy, [['increase_effort', tr('ตัวเดิม คิดละเอียดขึ้น')], ['fallback_list', tr('เปลี่ยนไปใช้อีกชุด')]])}`, e.strategy === 'increase_effort' ? '' : `<b>${tr('ชุดที่ใช้เมื่อทำไม่ผ่าน')}</b>${F.length ? `<ol>${F.map((_, i) => pickRow(key, 'f', F, i, t)).join('')}</ol>` : `<p class="m">${tr('ยังว่างอยู่ จะใช้ตัวเดิมแต่คิดละเอียดขึ้นแทน')}</p>`}<div class="row" style="margin-top:6px">${btn(tr('เพิ่มตัว'), `add|${ek}|f`, 'd', 'plus', F.length > 10 ? 'disabled' : '')}</div>`, e.effectiveStrategy === 'increase_effort' ? `<b>${tr('ละเอียดสุดได้แค่ไหน')}</b>${opts(`cap|${ek}`, e.maxEffort, capL.map((v) => [v, EFF[v] || v]))}` : '', row(tr('ยังไม่ผ่านอีก ให้ส่งกลับ Friday'), tr('Friday จะส่งงานกลับไปแก้แบบ'), sw(e.returnToDesignOnFailure, k('back'), tr('ส่งกลับ Friday')))].filter(Boolean) : [])])) +
      fold('swarm', tr('ทำพร้อมกันหลายตัว'), s.enabled ? tr('เปิดอยู่ พร้อมกันไม่เกิน {0} ตัว', s.maxWorkers) : tr('ปิดอยู่ ทำทีละงาน'), li([row(tr('ทำพร้อมกัน (Swarm)'), tr('เร็วขึ้น แต่ใช้โควตามากขึ้น'), sw(s.enabled, k('swarm'), tr('ทำพร้อมกันหลายตัว'))), ...(s.enabled ? [row(tr('พร้อมกันไม่เกิน'), tr('2 ถึง 5 ตัว'), step(s.maxWorkers, `num|${ek}|max`, tr('ตัว'), 2, 5)), row(tr('ไม่เริ่มงานเพิ่มเมื่อโควตาเหลือต่ำกว่า'), s.quotaGuardMinRemainingPercent ? '' : tr('0 คือไม่ใช้เกณฑ์นี้'), step(s.quotaGuardMinRemainingPercent, `num|${ek}|guard`, '%', 0, 90)), `<p class="m">${tr('คนตรวจหนึ่งตัวต่องานหนึ่งชิ้นเสมอ แต่ละชิ้นทำในที่แยกกัน แล้วรวมหลังตรวจผ่าน')}</p>`] : [])])) +
      fold('coord', tr('เมื่อไม่มีตัวไหนใช้ได้'), t.coordinatorFallback ? tr('ใช้รายการของผู้ประสานแทน') : tr('หยุดรอ'), li([row(tr('ยืมตัวเลือกของผู้ประสานมาใช้'), tr('ยังเคารพรายการห้ามใช้'), sw(t.coordinatorFallback, k('coord'), tr('ยืมตัวเลือกของผู้ประสาน')))])) +
      fold('ban', tr('ห้ามใช้เฉพาะแผนกนี้'), t.blocked.length ? tr('{0} ข้อ', t.blocked.length) : tr('ยังไม่มี'), li([...t.blocked.map((r, i) => ruleRow(t.blocked, i, key)), `<div class="row">${btn(tr('เพิ่มข้อห้าม'), `rule|${ek}`, 'd', 'plus')}</div>`]));
  }

  // ---------- รายการห้ามใช้ ----------
  // กฎเก็บรหัสจริงของโมเดล ต่างจากตัวเลือกในโปรไฟล์ที่มาเป็นรหัสแทน
  const ruleTxt = (r) => `${r.provider === '*' ? tr('ทุกค่าย') : provName(r.provider)} · ${r.model === '*' ? tr('ทุกโมเดล') : short(r.model)} · ${r.effort === '*' ? tr('ทุกระดับ') : EFF[r.effort] || r.effort}`;
  const ruleRow = (l, i, w) => `<div class="row">${I('ban')}${adds(esc(ruleTxt(l[i])), esc(l[i].reason))}${small(tr('ลบ'), `unrule|${esc(w)}|${rowKey(l, i)}`, 'c', tr('ลบข้อห้าม {0}', ruleTxt(l[i])))}</div>`;
  function blocked() {
    x.need('team'); const h = hold(tr('ห้ามใช้'), '', 'lock', 'team-blocked'); if (h) return h; fresh(); const G = ED.info.blocked, own = deps().flatMap((d) => teamD(d.key).blocked.map((r) => [d, r]));
    return lcd(tr('ห้ามใช้'), tr('โมเดลที่ไม่ให้บอทเลือกใช้เอง'), 'lock') + tabs(TABS, 'team-blocked') + `<div class="cols">${card(tr('ทุกแผนก'), (G.length ? li(G.map((r, i) => ruleRow(G, i, 'all'))) : `<p class="m">${tr('ยังไม่มีข้อห้าม')}</p>`) + `<div class="row" style="margin-top:12px">${btn(tr('เพิ่มข้อห้าม'), 'rule|all', '', 'plus')}</div><p class="m" style="margin-top:8px">${tr('มีผลทันที กับคนทำและคนตรวจทุกแผนก ไม่ห้ามผู้ประสาน')}</p>`)}${card(tr('บางแผนก'), own.length ? li(own.map(([d, r]) => `<a class="tap" href="#team-${encodeURIComponent(d.key)}"><span class="g"><b>${esc(d.label)}</b><span class="m" style="display:block">${esc(ruleTxt(r))}</span></span>${I('next')}</a>`)) : `<p class="m">${tr('ยังไม่มี เพิ่มได้ในตั้งค่าขั้นสูงของแต่ละแผนก')}</p>`, 'o')}</div>`;
  }

  // ---------- บอท ----------
  const roster = () => (x.work()?.bots?.length ? x.work().bots : (D.snap?.bots || []).map((b) => ({ id: b.id, name: b.name, status: b.paused ? 'paused' : 'unknown', doing: null }))), depOf = (name) => deps().filter((d) => d.bot && d.bot.toLowerCase() === name.toLowerCase());
  // ใต้ชื่อในรายชื่อบอท: ผู้ประสานหลัก หรือแผนกที่ทำ (ชื่อแผนกที่ซ้ำกับชื่อบอทไม่ต้องบอกอีก)
  // ชื่อแผนกที่มีชื่อบอทนำหน้าอยู่แล้ว ตัดชื่อบอทออก เพราะอยู่ใต้ชื่อนั้นพอดี
  const bare = (label, name) => (label.toLowerCase().startsWith(name.toLowerCase()) && !/^[\p{L}\p{N}\p{M}]/u.test(label.slice(name.length)) ? label.slice(name.length).replace(/^[\s·:,-]+/, '') : label);
  const isMain = (name) => name.toLowerCase() === 'friday' && !!ED.info.coordinator;
  const roleOf = (name) => { const l = depOf(name), other = l.map((d) => { const t = bare(d.label, name); return isMain(name) && t !== d.label ? '' : t; }).filter(Boolean).join(' · '); return esc([isMain(name) ? tr('ผู้ประสานหลัก แจกงานให้ทุกแผนก') : '', other].filter(Boolean).join(' · ') || (l.length ? tr('มีแผนกของตัวเอง') : tr('ยังไม่มีแผนก'))); };
  function bots() {
    x.need('team'); const h = hold(tr('บอท'), '', 'Friday', 'team-bots'); if (h) return h; const L = roster(), A = deps(), t = x.clock(ED.info.syncedAt);
    return lcd(tr('บอท'), L.length ? tr('ใน Orca มี {0} ตัว', L.length) : tr('ยังไม่พบบอท'), 'Friday') + tabs(TABS, 'team-bots') + `<div class="cols"><div>${card(tr('รายชื่อบอท'), (L.length ? li(L.map((b) => `<a class="tap" href="#team-bot-${encodeURIComponent(b.id)}"><span class="face n">${B(face(b.name), 2.5)}</span><span class="g"><b>${esc(b.name)}</b><span class="m" style="display:block">${roleOf(b.name)}</span></span>${led(b.status)}</a>`)) : `<p class="m">${tr('เปิด Orca แล้วกดดึงรายชื่อ')}</p>`) + `<div class="row" style="margin-top:12px">${btn(tr('ดึงจาก Orca'), 'syncDeps', '', 'sync')}</div><p class="m" style="margin-top:8px">${tr('บอทใหม่ใน Orca จะขึ้นเอง{0}{1}', t ? ` ${tr('ดึงล่าสุด {0}', t)}` : '', ED.info.usedCache ? ` ${tr('ครั้งล่าสุดต่อ Orca ไม่ได้ จึงใช้รายชื่อเดิม')}` : '')}</p>`)}</div><div>${card(tr('แผนก'), `<p class="m">${tr('ปิดสวิตช์เพื่อซ่อนจากหน้าทีม')}</p>` + (A.length ? li(A.map((d) => `<div class="row"><div class="g"><b>${esc(d.label)}</b><p class="m">${esc(d.bot || tr('ยังไม่ผูกกับบอท'))} · ${d.source === 'custom' ? tr('เพิ่มเอง') : tr('จาก Orca')}</p></div>${small(tr('แก้ชื่อ'), `depName|${esc(d.key)}`, 'd', tr('แก้ชื่อแผนก {0}', d.label))}${sw(!d.hidden, `depShow|${esc(d.key)}`, tr('แสดงแผนก {0}', d.label))}</div>`)) : '') + `<div class="row" style="margin-top:12px">${btn(tr('เพิ่มแผนกเอง'), 'depAdd', 'd', 'plus')}</div>`, 'o')}</div></div>`;
  }
  function bot(id) {
    x.need('team'); const h = hold(tr('บอท'), '', 'Friday', 'team-bots'); if (h) return h; const b = roster().find((e) => e.id === id); if (!b) return lcd(tr('ไม่พบบอทนี้'), tr('อาจถูกลบหรือเปลี่ยนชื่อใน Orca'), 'Monday', ['team-bots', tr('บอททั้งหมด')]) + card('', `<p class="m">${tr('กลับไปเลือกจากรายชื่อบอทอีกครั้ง')}</p>`);
    const L = depOf(b.name), A = (x.work()?.asks || []).filter((a) => a.botId === id), c = b.counts;
    return lcd(b.name, b.was ? x.ago(b) : b.doing || LEDW[b.status] || LEDW.unknown, b.name, ['team-bots', tr('บอททั้งหมด')]) + `<div class="cols"><div>${A.length ? card(tr('รอคุณตอบ'), li(A.map(x.askBox))) : ''}${card(tr('ตอนนี้'), `<div class="row">${adds(esc(b.doing || LEDW[b.status] || LEDW.unknown), b.was ? x.ago(b) : c ? tr('รอคุณ {0} · ทำอยู่ {1} · รอเรื่องอื่น {2}', c.needsYou, c.inProgress, c.waiting) : '')}${led(b.status)}</div>${isMain(b.name) ? `<div class="ln"></div><div class="set">${adds(tr('ค่ายของผู้ประสานหลัก'), esc(provName(ED.info.coordinator)))}<span class="end"><a class="btn s d" href="#setup-quota">${tr('เปลี่ยนค่าย')}</a></span></div>` : ''}`)}</div><div>${card(tr('แผนก'), L.length ? li(L.map((d) => `<a class="tap" href="#team-${encodeURIComponent(d.key)}"><span class="g"><b>${esc(d.label)}</b><span class="m" style="display:block">${tr('ดูและแก้โมเดลที่ใช้')}</span></span>${I('next')}</a>`)) : `<p class="m">${tr('ยังไม่มีแผนกที่ผูกกับบอทตัวนี้')}</p>`, 'o')}${card(tr('สกิลและความจำ'), `<p class="m">${tr('OABC ยังอ่านส่วนนี้ไม่ได้ ดูได้ในหน้าบอทของ Orca')}</p>`)}</div></div>`;
  }

  // ---------- ข้อความเมื่อบันทึกชนกันหรือผลไม่แน่นอน ----------
  const M = (k) => ED.message(k), lines = (l) => (l.length ? l.map((c, i) => `${i + 1}. ${cName(c)} · ${effName(c.effort)}`).join('\n') : tr('ว่าง##none'));
  const ruleLines = (l) => (l.length ? l.map((r) => ruleTxt(r) + (r.reason ? ` (${r.reason})` : '')).join('\n') : tr('ว่าง##none')), onOff = (v) => (v ? tr('เปิด##on') : tr('ปิด'));
  const facts = (d) => { const e = d.escalation, s = d.swarm; return [[tr('คนทำ'), lines(d.workers)], [tr('ให้มีคนตรวจ'), onOff(d.reviewersEnabled)], [tr('คนตรวจ'), lines(d.reviewers)], [tr('ช่วยเมื่อทำไม่ผ่าน'), onOff(e.enabled)], [tr('ไม่ผ่านกี่รอบ'), tr('{0} รอบ', e.failThreshold)], [tr('แล้วให้ทำอะไร'), e.strategy === 'fallback_list' ? tr('เปลี่ยนไปใช้อีกชุด') : tr('ตัวเดิม คิดละเอียดขึ้น')], [tr('ชุดที่ใช้เมื่อทำไม่ผ่าน'), lines(e.escalationWorkers)], [tr('ละเอียดสุด'), effName(e.maxEffort)], [tr('ส่งกลับ Friday'), onOff(e.returnToDesignOnFailure)], [tr('ยืมตัวเลือกของผู้ประสาน'), onOff(d.coordinatorFallback)], [tr('ทำพร้อมกันหลายตัว'), onOff(s.enabled)], [tr('พร้อมกันไม่เกิน'), tr('{0} ตัว', s.maxWorkers)], [tr('โควตาเหลือต่ำกว่า'), `${s.quotaGuardMinRemainingPercent}%`], [tr('เลือกให้เอง'), onOff(d.autoPick.enabled)], [tr('ห้ามใช้เฉพาะแผนก'), ruleLines(d.blocked)]]; };
  function compare(mine, theirs) {
    const o = [], a = ED.profileOf(mine), b = ED.profileOf(theirs); if (!a || !b) return ''; const raw = (l) => JSON.stringify(l);
    const show = (t, m, h) => o.push(`<p class="sub">${esc(t)}</p><div class="diff"><div class="r"><span style="white-space:pre-line">${esc(h)}</span></div><div class="a"><span style="white-space:pre-line">${esc(m)}</span></div></div>`);
    if (a.name !== b.name) show(tr('ชื่อโปรไฟล์'), a.name, b.name); if (raw((a.blocked || []).map((r) => [r.provider, r.model, r.effort, r.reason || ''])) !== raw((b.blocked || []).map((r) => [r.provider, r.model, r.effort, r.reason || '']))) show(tr('ข้อห้ามของโปรไฟล์'), ruleLines(a.blocked), ruleLines(b.blocked));
    for (const k of new Set([...Object.keys(a.departments), ...Object.keys(b.departments)])) { const p = facts(a.departments[k] || ED.deptOf()), q = facts(b.departments[k] || ED.deptOf()), pd = a.departments[k] || ED.deptOf(), qd = b.departments[k] || ED.deptOf(), listed = { [tr('คนทำ')]: 'workers', [tr('คนตรวจ')]: 'reviewers' }; p.forEach(([t, v], i) => { const same = listed[t] ? raw(pd[listed[t]]) === raw(qd[listed[t]]) : v === q[i][1]; if (!same) show(`${nameOf(k).label} · ${t}`, v, q[i][1]); }); }
    return o.length ? `<p class="m">${tr('แถวสีแดง (−) คือที่บันทึกไว้ล่าสุด แถวสีฟ้า (+) คือที่คุณแก้อยู่')}</p>${o.join('')}` : `<p class="m">${tr('ค่าที่บันทึกไว้ล่าสุดตรงกับที่คุณแก้อยู่')}</p>`;
  }
  function notice() {
    const n = V.notice; if (!n || !(n.statusText || n.resultText)) return ''; const a = n.actions, b = [];
    if (n.kind === 'R' || n.kind === 'K') b.push(['diffs', tr('ดูว่าต่างกันตรงไหน')]); if (a.keep) b.push(['ev|keep', M('KEEP')]); if (a.back) b.push(['ev|back', M('BACK')]); if (a.reviewSave) b.push(['ev|Save', M('REVIEW_SAVE')]); if (a.reviewActivate) b.push(['ev|Activate', M('REVIEW_ACTIVATE')]); if (a.reviewDelete) b.push(['ev|Delete', M('REVIEW_DELETE')]); if (a.load) b.push(['ev|loadLatest', M('LOAD')]);
    return `<div id="notice" tabindex="-1">` + warn(`${n.resultText ? `<b>${esc(n.resultText)}</b><br>` : ''}${esc((n.statusText || '').replace(tr('ที่บันทึกไว้ด้านล่าง'), tr('ที่บันทึกไว้ก่อน แล้วเลือกว่าจะทำอะไรต่อ')))}${n.selectionLabel ? `<br>${tr('โปรไฟล์ที่ใช้อยู่ล่าสุด: {0}', esc(ED.thai(n.selectionLabel)))}` : ''}<div class="lks">${b.map(([k, t]) => `<button type="button" class="lk" data-a="${k}">${esc(t)}</button>`).join('')}</div>`) + '</div>';
  }

  // ---------- กล่องเด้ง ----------
  const { head } = x, kinds = () => { const v = ED.view(); return v.picker.map((p) => { const r = v.records.find((e) => e.profileId === p.id); return { id: p.id, n: ED.thai((r?.current && v.draft?.name) || p.label || p.id), on: v.selection.known && v.selection.activeId === p.id, open: v.profileId === p.id, un: !!r && (r.dirty || r.baseState === 'N') }; }); };
  const profSheet = () => { const L = kinds(), v = ED.view(); return head(tr('โปรไฟล์')) + `<div class="sb"><p class="m">${tr('โปรไฟล์คือชุดโมเดลของทั้งทีม สลับทีเดียวเปลี่ยนทุกแผนก')}</p>${L.length ? li(L.map((p) => `<div class="row" style="flex-wrap:wrap"><div class="g" style="flex-basis:120px"><b>${esc(p.n)}</b><p class="m">${[p.open ? tr('เปิดแก้อยู่') : '', p.un ? tr('ยังไม่บันทึก') : ''].filter(Boolean).join(' · ')}</p></div>${p.on ? led('use') : small(tr('ใช้'), `useP|${esc(p.id)}`, '', tr('ใช้โปรไฟล์ {0}', p.n))}${p.open ? '' : small(tr('แก้'), `openP|${esc(p.id)}`, 'd', tr('เปิดแก้โปรไฟล์ {0}', p.n))}</div>`)) : `<p>${tr('ยังไม่มีโปรไฟล์')}</p>`}<div class="row">${btn(tr('สร้างใหม่'), 'pnew', 'd', 'plus')}</div>${v.draft ? `<div><p class="m">${tr('กับ “{0}” ที่เปิดแก้อยู่', esc(ED.thai(v.draft.name)))}</p><div class="lks"><button type="button" class="lk" data-a="pcopy">${tr('ทำสำเนา')}</button><button type="button" class="lk" data-a="pname">${tr('เปลี่ยนชื่อ')}</button><button type="button" class="lk" data-a="pdel">${tr('ลบ')}</button></div></div>` : ''}</div>`; };
  const nameForm = (t, v, form, b, more = '') => () => head(t) + `<form class="sb" data-form="${form}"><label class="f" for="nm">${tr('ชื่อ')}<input type="text" id="nm" maxlength="60" value="${esc(v)}" autocomplete="off"></label>${more}<div class="row"><button class="btn">${H3(b, 'ink')}</button></div></form>`;
  const confirmS = (t, text, yes) => () => head(t) + `<div class="sb"><p style="white-space:pre-line">${esc(text)}</p></div><div class="sf">${btn(tr('ยกเลิก'), 'close', 'c')}${btn(yes, 'dlgYes', 'r')}</div>`;
  const newChoice = (p) => { const m = ED.modelsOf(p)[0], e = m?.efforts || []; return { provider: p, agent: ED.agentsOf(p)[0] || '', model: m?.id || '', effort: e.includes('medium') ? 'medium' : e[0] || '' }; };
  const optList = (l) => l.map((o) => [encodeURIComponent(o[0]), ...o.slice(1).map((v, i) => (i < 2 && v ? esc(v) : v))]);
  // ค่ายที่โควตาแยกสองก้อน ถ้าสถานะไม่เท่ากันให้ดูที่โมเดลแทน
  const provQuota = (p) => { if (!D.quota?.units?.length) return ''; const w = [...new Set(x.units(p).map(x.unitWord))]; return w.length > 1 ? tr('ต่างกันตามโมเดล') : w[0] || x.unitWord(null); };
  function pickSheet() {
    const { key, role, i, c } = T.tmp, t = ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), l = ED.listIn(t, ROLE[role]), ps = ED.providers(), ms = ED.modelsOf(c.provider), es = ED.effortsOf(c.provider, c.model), ag = ED.agentsOf(c.provider), b = banned(c, t), dup = l.some((y, j) => j !== i && JSON.stringify(y) === JSON.stringify(c)), old = ED.gone(c), first = role !== 'f' && (!l.length || i === 0);
    const rawE = (e) => !!banned({ ...c, effort: e }, t);
    return head(role === 'f' ? tr('ตัวที่ใช้เมื่อไม่ผ่าน') : first ? tr('ตัวหลัก') : i < 0 ? tr('เพิ่มตัวสำรอง') : tr('ตัวสำรองที่ {0}', i)) + (ps.length ? `<div class="sb">${old && i >= 0 && !T.tmp.touched ? warn(tr('ตัวที่เลือกไว้เดิม ({0}) {1} เลือกตัวใหม่', esc(cName(c)), old === 'effort' ? tr('ไม่มีระดับนี้แล้ว') : tr('ไม่มีในรายการแล้ว'))) : ''}${c.model ? `<p>${tr('เลือกอยู่')} <b>${esc(cName(c))}</b>${c.effort ? ` · ${esc(effName(c.effort))}` : ''}</p>` : ''}<section><b>${tr('ค่าย')}</b>${opts('tmp|provider', encodeURIComponent(c.provider), optList(ps.map((p) => [p, provName(p), provQuota(p)])))}</section>${ms.length ? `<section><b>${tr('โมเดล')}</b>${opts('tmp|model', encodeURIComponent(c.model), optList(ms.map((m) => [m.id, modelName(c.provider, m.id), x.units(c.provider).length > 1 ? x.unitWord(unit({ provider: c.provider, model: m.id })) : ''])))}</section>` : ''}${es.length ? `<section><b>${tr('คิดละเอียดแค่ไหน')}</b>${opts('tmp|effort', encodeURIComponent(c.effort), optList(es.map((e) => [e, EFF[e] || e, e, rawE(e)])))}</section>` : ms.length ? `<p class="m">${tr('โมเดลนี้ปรับระดับความละเอียดไม่ได้')}</p>` : ''}${ag.length > 1 ? `<section><b>${tr('รันด้วยโปรแกรม')}</b>${opts('tmp|agent', encodeURIComponent(c.agent), optList(ag.map((a) => [a, ED.prov(c.provider)?.agents?.[a] || a])))}</section>` : ''}${b ? warn(tr('ตัวนี้อยู่ในรายการห้ามใช้ เลือกโมเดลหรือระดับอื่น')) : dup ? warn(tr('มีตัวนี้ในรายการแล้ว เลือกโมเดลหรือระดับอื่น')) : ''}</div><div class="sf">${i >= 0 ? btn(tr('เอาออก'), 'del', 'c') : ''}${btn(i < 0 ? tr('เพิ่ม') : tr('ใช้ตัวนี้'), 'put', '', '', b || dup || old ? 'disabled' : '')}</div>` : `<div class="sb">${warn(tr('อ่านรายการโมเดลไม่ได้ จึงเลือกไม่ได้ ตรวจที่อยู่ไฟล์ในตั้งค่า > โควตา'))}</div>`);
  }
  function ruleSheet() {
    const { w, r } = T.tmp, ms = r.provider ? ED.modelsOf(T.tmp.pub) : [], es = LEVELS.filter((e) => (r.model === '*' ? ms : ms.filter((m) => ED.modelId(T.tmp.pub, m.id) === r.model)).some((m) => (m.efforts || []).includes(e)));
    return head(w === 'all' ? tr('ห้ามใช้ทุกแผนก') : tr('ห้ามใช้ใน{0}', nameOf(w).label)) + `<div class="sb"><section><b>${tr('ค่าย')}</b>${opts('tmpR|provider', encodeURIComponent(T.tmp.pub), optList(ED.providers().map((p) => [p, provName(p)])))}</section><section><b>${tr('โมเดล')}</b>${opts('tmpR|model', encodeURIComponent(r.model), optList([['*', tr('ทุกโมเดล')], ...ms.map((m) => { const id = ED.modelId(T.tmp.pub, m.id); return [id, short(id)]; })]))}</section><section><b>${tr('ระดับความละเอียด')}</b>${opts('tmpR|effort', encodeURIComponent(r.effort), optList([['*', tr('ทุกระดับ')], ...es.map((e) => [e, EFF[e], e])]))}</section><label class="f" for="why">${tr('เหตุผล (ไม่ใส่ก็ได้)')}<input type="text" id="why" maxlength="160" value="${esc(r.reason)}" autocomplete="off"></label></div><div class="sf">${btn(tr('เพิ่มข้อห้าม'), 'putRule', '', '', r.provider ? '' : 'disabled')}</div>`;
  }
  const prevSheet = (key, res, t) => () => { const L = t.workers.filter((c) => !skip(c, t)), o = res?.order || [], s = [...L].sort((a, b) => o.indexOf(tup(ED.rawOf(a))) - o.indexOf(tup(ED.rawOf(b)))), no = t.workers.filter((c) => skip(c, t)), box = (n, c, sub, bg) => `<div class="row"><span class="face" style="width:36px;height:36px;background:${bg}">${n ? H3(n, '#f7f3ea') : I('ban', '#ffffff', 2)}</span>${adds(esc(provName(c.provider)), sub)}</div>`; return head(tr('ลำดับตอนนี้')) + `<div class="sb">${res ? `<p>${tr('ถ้าเปิดเลือกให้เอง {0}จะใช้ตามนี้ ตอนเริ่มงานระบบจะเรียงใหม่อีกครั้ง', esc(nameOf(key).label))}</p>${t.workers.length ? li([...s.map((c, i) => { const n = x.unitLeft(unit(c)); return box(i + 1, c, esc(`${modelName(c.provider, c.model)} · ${effName(c.effort)}${n === null ? '' : ` · ${tr('เหลือ {0}%', n)}`}`), '#416f97'); }), ...no.map((c) => box(0, c, esc(tr('{0} · ข้าม เพราะ{1}', modelName(c.provider, c.model), skip(c, t).t)), '#b54c42'))]) : `<p class="m">${tr('ยังไม่ได้เลือกคนทำ')}</p>`}` : warn(tr('อ่านกติกาโควตาไม่ได้ จึงยังเรียงให้ดูไม่ได้'))}</div>`; };

  // ---------- บันทึกรายชื่อแผนกและข้อห้ามกลาง ----------
  // อ่านค่าล่าสุดก่อนเขียนทุกครั้ง เพราะสองเรื่องนี้เซิร์ฟเวอร์ไม่มีตัวกันบันทึกชนกัน
  let saving = false; const once = (f) => async (...a) => { if (saving) return toast(tr('กำลังบันทึกอยู่ รอสักครู่')); saving = true; try { await f(...a); } finally { saving = false; } };
  const fail = (r) => (r.status === 401 ? x.lost() : toast(ED.say(r.body, r.status) || (r.status ? tr('บันทึกไม่สำเร็จ ค่าเดิมยังอยู่') : tr('โปรแกรม OABC ไม่ตอบ ค่าเดิมยังอยู่'))));
  async function depSave(change, done) {
    const now = await ED.call('/api/departments', 'GET'); if (!now.ok) return fail(now); const c = now.body.config || {}, cfg = { version: 1, hidden: [...(c.hidden || [])], overrides: { ...(c.overrides || {}) }, custom: [...(c.custom || [])], discoveredBotsCache: c.discoveredBotsCache || null };
    if (change(cfg, now.body.departments || []) === false) return; const r = await ED.call('/api/departments/config', 'POST', { config: cfg }); if (!r.ok) return fail(r); toast(done); ED.load();
  }
  async function blockSave(change, done, back) {
    const now = await ED.call('/api/state', 'GET'); if (!now.ok || !Array.isArray(now.body?.settings?.globalBlocked)) return fail(now); const l = now.body.settings.globalBlocked.map((r) => ({ ...r })), was = copy(l);
    if (change(l) === false) return toast(tr('รายการเพิ่งเปลี่ยนไป ดูแล้วลองอีกครั้ง')); const r = await ED.call('/api/settings', 'POST', { globalBlocked: l }); if (!r.ok) return fail(r); toast(done, back ? () => back(was) : null); ED.load();
  }
  const saveBlock = once(blockSave), saveDep = once(depSave), ruleId = () => 'blk-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
  const change = (key, f) => ED.edit((p) => { f(p.departments[key] ||= ED.deptOf()); }), stale = () => { toast(tr('รายการเพิ่งเปลี่ยนไป ดูแล้วลองอีกครั้ง')); x.redraw(); };
  // แก้แล้วกดเลิกทำได้ ถ้าหลังจากนั้นยังไม่ได้แก้อะไรต่อ
  const undoTo = (was) => { const v = ED.view(), mark = v.editCount, id = v.profileId; return () => { const n = ED.view(); if (n.profileId === id && n.editCount === mark) ED.edit((p) => { p.departments = was.departments; p.name = was.name; }); else toast(tr('แก้ต่อไปแล้ว จึงเลิกทำไม่ได้')); }; };
  const undoable = (key, f, text) => { const was = ED.profileOf(ED.view().draft); change(key, f); toast(text, undoTo(was)); };

  const ACT = {
    teamLoad() { ED.load(); }, role(k) { T.role = k; x.redraw(); },
    flip(key, f) { change(key, (d) => { const m = { rev: () => { d.reviewersEnabled = !d.reviewersEnabled; }, auto: () => { d.autoPick.enabled = !d.autoPick.enabled; }, esc: () => { d.escalation.enabled = !d.escalation.enabled; }, back: () => { d.escalation.returnToDesignOnFailure = !d.escalation.returnToDesignOnFailure; }, swarm: () => { d.swarm.enabled = !d.swarm.enabled; }, coord: () => { d.coordinatorFallback = !d.coordinatorFallback; } }; m[f]?.(); }); },
    num(key, f, n) { change(key, (d) => { if (f === 'rounds') d.escalation.failThreshold = clampN(d.escalation.failThreshold + +n, 1, 10); else if (f === 'max') d.swarm.maxWorkers = clampN(d.swarm.maxWorkers + +n, 2, 5); else d.swarm.quotaGuardMinRemainingPercent = clampN(d.swarm.quotaGuardMinRemainingPercent + n * 5, 0, 90); }); },
    how(key, v) { change(key, (d) => { d.escalation.strategy = v; }); }, cap(key, v) { change(key, (d) => { d.escalation.maxEffort = v; }); },
    mv(key, role, k, n) { const l = ED.listIn(ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), ROLE[role]), i = at(l, k), j = i + +n; if (i < 0 || !l[j]) return stale(); T.moved = key + role + j; change(key, (d) => { const L = ED.listIn(d, ROLE[role]); [L[i], L[j]] = [L[j], L[i]]; }); T.moved = ''; },
    add(key, role) { const l = ED.listIn(ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), ROLE[role]), ps = ED.providers(); T.tmp = { key, role, i: -1, c: newChoice(ps.find((p) => !l.some((c) => c.provider === p)) || ps[0] || '') }; sheet(pickSheet); },
    edit(key, role, k) { const l = ED.listIn(ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), ROLE[role]), i = at(l, k); if (i < 0) return stale(); T.tmp = { key, role, i, k, c: { ...l[i] } }; sheet(pickSheet); },
    tmp(f, v) { v = decodeURIComponent(v); const t = T.tmp; t.touched = true; if (f === 'provider') t.c = newChoice(v); else { t.c[f] = v; if (f === 'model') { const e = ED.effortsOf(t.c.provider, v); if (!e.includes(t.c.effort)) t.c.effort = e.includes('medium') ? 'medium' : e[0] || ''; } } sheet(pickSheet, `tmp|${f}|${encodeURIComponent(v)}`); },
    put() { const { key, role, i, k, c } = T.tmp, l = ED.listIn(ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), ROLE[role]); close(); if (i >= 0 && at(l, k) !== i) return stale(); T.moved = key + role + (i < 0 ? l.length : i); change(key, (d) => { const L = ED.listIn(d, ROLE[role]); if (i < 0) L.push(c); else L[i] = c; }); T.moved = ''; },
    del() { const { key, role, i, k } = T.tmp, l = ED.listIn(ED.profileOf(ED.view().draft).departments[key] || ED.deptOf(), ROLE[role]); close(); if (at(l, k) !== i) return stale(); undoable(key, (d) => { ED.listIn(d, ROLE[role]).splice(i, 1); }, tr('เอาออกแล้ว')); },
    async preview(key) { const t = ED.profileOf(ED.view().draft).departments[key], l = t.workers.map(ED.rawOf).filter(Boolean); toast(tr('กำลังเรียงตามโควตา')); const r = l.length ? await ask(l, t.blocked) : { order: [], no: new Map() }; $toastOff(); sheet(prevSheet(key, r, t)); },
    rule(w) { const p = ED.providers()[0] || ''; T.tmp = { w, pub: p, r: { provider: ED.prov(p)?.id || p, model: '*', effort: '*', reason: '' } }; sheet(ruleSheet); },
    tmpR(f, v) { v = decodeURIComponent(v); const t = T.tmp, why = document.getElementById('why'); if (why) t.r.reason = why.value; if (f === 'provider') { t.pub = v; Object.assign(t.r, { provider: ED.prov(v)?.id || v, model: '*', effort: '*' }); } else { t.r[f] = v; if (f === 'model') t.r.effort = '*'; } sheet(ruleSheet, `tmpR|${f}|${encodeURIComponent(v)}`); },
    putRule() { const { w, r } = T.tmp, rule = { id: ruleId(), ...r, reason: document.getElementById('why').value.trim() }, dupe = (l) => l.some((e) => e.provider === rule.provider && e.model === rule.model && e.effort === rule.effort); if (dupe(w === 'all' ? ED.info.blocked : ED.profileOf(ED.view().draft).departments[w]?.blocked || [])) return toast(tr('มีข้อห้ามนี้อยู่แล้ว')); close(); if (w === 'all') saveBlock((l) => { l.push(rule); }, tr('เพิ่มข้อห้ามแล้ว มีผลทันที')); else { change(w, (d) => { d.blocked.push(rule); }); toast(tr('เพิ่มข้อห้ามแล้ว กดบันทึกให้มีผล')); } },
    unrule(w, k) {
      const l = w === 'all' ? ED.info.blocked : ED.profileOf(ED.view().draft).departments[w]?.blocked || [], i = at(l, k); if (i < 0) return stale(); const r = l[i], same = (e) => e.id === r.id && e.provider === r.provider && e.model === r.model && e.effort === r.effort;
      if (w !== 'all') return undoable(w, (d) => { d.blocked.splice(i, 1); }, tr('ลบข้อห้ามแล้ว กดบันทึกให้มีผล'));
      saveBlock((L) => { const hit = L.filter(same).length; if (hit !== 1) return false; L.splice(L.findIndex(same), 1); return true; }, tr('ลบข้อห้ามแล้ว มีผลทันที'), () => saveBlock((L) => { if (!L.some(same)) L.splice(Math.min(i, L.length), 0, r); }, tr('ใส่ข้อห้ามกลับแล้ว')));
    },
    async syncDeps() { toast(tr('กำลังดึงรายชื่อจาก Orca')); const r = await ED.call('/api/departments?refresh=1', 'GET'); if (!r.ok) return fail(r); toast(r.body?.usedCache ? tr('ต่อ Orca ไม่ได้ ใช้รายชื่อเดิมไปก่อน') : tr('ดึงรายชื่อจาก Orca แล้ว')); ED.load(); x.readWork(true); },
    depShow(key) { const hide = !deps().find((d) => d.key === key)?.hidden; saveDep((c, l) => { if (!l.some((d) => d.key === key)) { stale(); return false; } c.hidden = c.hidden.filter((k) => k !== key); if (hide) c.hidden.push(key); return true; }, hide ? tr('ซ่อนแผนกแล้ว ค่าที่ตั้งไว้ยังอยู่') : tr('แสดงแผนกแล้ว')); },
    depName(key) { T.tmp = { key }; sheet(nameForm(tr('แก้ชื่อแผนก'), nameOf(key).label, 'depName', tr('บันทึก'))); },
    depAdd() { const L = roster(); sheet(nameForm(tr('เพิ่มแผนกเอง'), '', 'depAdd', tr('เพิ่ม'), L.length ? `<label class="f" for="dpb">${tr('บอทที่ทำแผนกนี้')}<select id="dpb"><option value="">${tr('ยังไม่ผูกกับบอท')}</option>${L.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('')}</select></label>` : '')); },
    profiles() { x.need('team'); if (!ED.info) return toast(tr('กำลังอ่านโปรไฟล์ รอสักครู่')); sheet(profSheet); },
    openP(id) { const e = ED.view().picker.find((p) => p.id === id); close(); if (!e) return; ED.send({ type: 'switchBack', profileId: id, profile: e.profile, revision: e.revision }); if (!location.hash.startsWith('#team')) location.hash = 'team'; },
    useP(id) { const v = ED.view(); if (v.profileId !== id) { const e = v.picker.find((p) => p.id === id); if (!e) return; ED.send({ type: 'switchBack', profileId: id, profile: e.profile, revision: e.revision }); } close(); ED.send({ type: 'activate' }); }, use() { ED.send({ type: 'activate' }); },
    pnew() { close(); ED.send({ type: 'new' }); }, pcopy() { close(); ED.send({ type: 'duplicate' }); }, pdel() { close(); if (ED.view().selection.activeId === ED.view().profileId && ED.view().base) return toast(tr('ลบโปรไฟล์ที่ใช้อยู่ไม่ได้ สลับไปอันอื่นก่อน')); ED.send({ type: 'delete' }); },
    pname() { sheet(nameForm(tr('เปลี่ยนชื่อโปรไฟล์'), ED.thai(ED.view().draft?.name), 'pname', tr('ใช้ชื่อนี้'))); },
    save() {
      const p = ED.profileOf(ED.view().draft), b = ED.firstBad(p); if (!b) return ED.send({ type: 'save' }); T.role = b.role === 'reviewers' ? 'r' : 'w'; toast(tr('{0}มีตัวที่ไม่มีในรายการแล้ว เปลี่ยนหรือเอาออกก่อน แล้วค่อยบันทึก', nameOf(b.key).label));
      const to = 'team-' + encodeURIComponent(b.key); if (location.hash !== '#' + to) location.hash = to; else x.redraw();
    },
    drop() { ED.send({ type: 'discardPress' }); }, diffs() { const v = ED.view(), n = v.notice; sheet(() => head(tr('ต่างกันตรงไหน')) + `<div class="sb"><div>${compare(v.draft, n?.inspected?.target?.profile)}</div></div>`); },
    ev(k) { if (['Save', 'Activate', 'Delete'].includes(k)) { if (k === 'Save') { const b = ED.firstBad(ED.profileOf(ED.view().draft)); if (b) return ACT.save(); } ED.send({ type: 'reviewedAction', action: k }); } else ED.send({ type: k }); },
    dlgYes() { const d = T.dlg; if (!d) return close(); T.dlg = null; ED.send({ type: YES[d.operation], dialogId: d.id }); close(); },
  };
  const clampN = (v, a, b) => Math.min(b, Math.max(a, v)), $toastOff = () => { document.getElementById('toast').hidden = true; };
  const YES = { Discard: 'discardConfirm', DiscardNew: 'deleteConfirm', Delete: 'deleteConfirm', DiscardLatest: 'latestDiscardConfirm' }, NO = { Template: 'templateCancel', Discard: 'discardCancel', DiscardNew: 'deleteCancel', Delete: 'deleteCancel', DiscardLatest: 'latestDiscardCancel' };
  const FORM = {
    template(v) { const d = T.dlg; T.dlg = null; if (d) { ED.send({ type: 'templateConfirm', dialogId: d.id, name: v }); if (!location.hash.startsWith('#team')) location.hash = 'team'; } },
    pname(v) { if (v !== ED.thai(ED.view().draft?.name)) { ED.edit((p) => { p.name = v; }); toast(tr('เปลี่ยนชื่อแล้ว กดบันทึกให้มีผล')); } },
    depName(v) { const { key } = T.tmp; if (v === nameOf(key).label) return; saveDep((c, l) => { if (!l.some((d) => d.key === key)) { stale(); return false; } c.overrides[key] = { ...(Object.hasOwn(c.overrides, key) ? c.overrides[key] : {}), label: v }; return true; }, tr('แก้ชื่อแผนกแล้ว')); },
    depAdd(v, form) { const bot = form.querySelector('#dpb')?.value || ''; saveDep((c, l) => { let k; do { k = 'team-' + Math.random().toString(36).slice(2, 8); } while (l.some((d) => d.key === k)); c.custom.push({ key: k, label: v, bot }); return true; }, tr('เพิ่มแผนกแล้ว เลือกโมเดลได้ในหน้าแผนก')); },
  };
  // กล่องที่ตัวแก้โปรไฟล์ขอเปิดเอง ปิดด้วยวิธีไหนก็ต้องบอกกลับไปว่ายกเลิก
  function dialog(d) {
    T.dlg = d; if (d.operation === 'Template') return sheet(d.source === 'Duplicate' ? nameForm(tr('ทำสำเนาโปรไฟล์'), tr('{0} (สำเนา)', ED.thai(d.captured?.name)), 'template', tr('ทำสำเนา')) : nameForm(tr('สร้างโปรไฟล์ใหม่'), '', 'template', tr('สร้าง')));
    const who = ED.thai(d.captured?.sentBase?.profile?.name) || label(), text = [d.messageId ? ED.message(d.messageId, { profile: who }) : '', ED.thai(d.selectionText)].filter(Boolean).join('\n'); sheet(d.operation === 'Delete' ? confirmS(tr('ลบโปรไฟล์'), tr('{0}\nลบแล้วกู้คืนจากในแอปไม่ได้', text), tr('ลบ')) : confirmS(d.operation === 'DiscardLatest' ? tr('โหลดค่าล่าสุด') : tr('ทิ้งที่แก้ไว้'), text, d.operation === 'DiscardLatest' ? tr('โหลดและทิ้ง') : tr('ทิ้ง')));
  }
  const dialogClosed = () => { const d = T.dlg; T.dlg = null; if (d) ED.send({ type: NO[d.operation], dialogId: d.id }); };
  const saveBar = () => { if (ED.info === undefined || ED.remote) return ''; const v = ED.view(); if (!v.status.unsaved) return ''; const b = v.pendingWrite; return `<span>${b ? tr('กำลังส่ง') : tr('แก้ “{0}” ยังไม่บันทึก', esc(ED.thai(v.draft?.name)))}</span>${small(tr('ทิ้ง'), 'drop', 'c')}${small(tr('บันทึก'), 'save')}`; };
  // ---------- ของที่หน้าหลักยืมไปแสดง ----------
  // ดูจากโปรไฟล์ที่ใช้อยู่จริง ไม่ใช่ฉบับที่เปิดแก้ค้างไว้
  const ready = () => !!(ED.info && ED.names && !ED.remote), live = () => { const v = ED.view(), p = v.selection.known && v.picker.find((e) => e.id === v.selection.activeId); return p?.profile ? { id: p.id, open: v.profileId === p.id, p: ED.profileOf(p.profile) } : null; };
  const deptsOf = (bot) => (ready() ? shown().filter((d) => d.bot && d.bot.toLowerCase() === bot.toLowerCase()).map((d) => bare(d.label, bot)).filter(Boolean).join(' · ') : '');
  function look() { if (!ready() || ED.info.optionsError) return []; const a = live(); return a ? shown().flatMap((d) => (a.p.departments[d.key] ? warns(a.p.departments[d.key], d.key, a.p.departments) : []).map((text) => ({ key: d.key, label: d.label, text, open: a.open }))) : []; }
  const first = () => { if (!ready() || ED.info.optionsError) return null; const L = ED.view().picker; return L.some((e) => all(ED.profileOf(e.profile)).length) ? null : { depts: shown().length > 0, profile: L.length > 0 }; };
  return { look, first, deptsOf, page: (id) => (id === 'blocked' ? blocked() : id === 'bots' ? bots() : id.startsWith('bot-') ? bot(id.slice(4)) : team(id)), title: tr('ทีมบอท'), ACT, FORM, dialog, dialogClosed, dialogGone(id) { if (T.dlg?.id === id) { T.dlg = null; close(); } }, saveBar, nameOf, depts: () => (ED.info && ED.names && !ED.remote ? shown() : []), active: () => { const v = ED.view(); return ED.info ? v.selection : null; } };
};

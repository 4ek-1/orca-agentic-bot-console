// OABC หน้าใหม่: ตัวต่อระหว่างหน้าทีมบอทกับตัวแก้โปรไฟล์เดิม
// กติกาเรื่องฉบับร่าง การบันทึกชนกัน และคำขอที่ค้างอยู่ใน /components/profile-editor-state.js ทั้งหมด ไฟล์นี้แค่ส่งคำขอและแปลชื่อ
// ค่าที่ /api/state ส่งมาบางตัวเป็นรหัสแทน (dept_… model_…) ก่อนบันทึกต้องแปลกลับเป็นค่าจริง ไม่งั้นเซิร์ฟเวอร์ปฏิเสธ
const makeEditor = (hook) => {
  const R = window.OrcaProfileEditorState, copy = (v) => JSON.parse(JSON.stringify(v));
  const PLACE = /^(?:agent|provider_[a-f0-9]{8}|model_[a-f0-9]{8})$/, HIDDEN = '__redacted__', LISTS = ['workers', 'reviewers', 'escalationWorkers'];
  let S = R.createState({ language: tr.lang });
  // info = ส่วนของ /api/state ที่ไม่ใช่โปรไฟล์, names = ชื่อจริงจาก /api/oabc/names (เฉพาะบนคอม)
  const E = { info: undefined, names: undefined };

  // ---------- ค่าตั้งต้นของแผนก เหมือนหน้าเดิม ----------
  const num = (v, d, a, b) => Math.min(b, Math.max(a, Number.isFinite(+v) && v !== null && v !== '' ? Math.round(+v) : d));
  const pick = (c) => ({ provider: String(c?.provider || ''), agent: String(c?.agent || ''), model: String(c?.model || ''), effort: String(c?.effort || '') });
  const list = (v, f) => (Array.isArray(v) ? v.map(f) : []);
  const ruleOf = (r) => ({ id: String(r?.id || ''), provider: String(r?.provider || ''), model: String(r?.model || '*'), effort: String(r?.effort || '*'), reason: String(r?.reason || '') });
  function deptOf(raw) {
    const d = raw || {}, e = d.escalation || {}, s = d.swarm || {}, o = {
      workers: list(d.workers, pick), reviewersEnabled: !!d.reviewersEnabled, reviewers: list(d.reviewers, pick),
      escalation: { enabled: e.enabled !== false, failThreshold: num(e.failThreshold, 2, 1, 10), strategy: e.strategy === 'fallback_list' ? 'fallback_list' : 'increase_effort', maxEffort: String(e.maxEffort || 'high'), returnToDesignOnFailure: e.returnToDesignOnFailure !== false, escalationWorkers: list(e.escalationWorkers, pick) },
      coordinatorFallback: !!d.coordinatorFallback,
      swarm: { enabled: !!s.enabled, maxWorkers: num(s.maxWorkers, 3, 2, 5), reviewerRatio: '1:1', quotaGuardMinRemainingPercent: num(s.quotaGuardMinRemainingPercent, 30, 0, 90) },
      autoPick: { enabled: !!d.autoPick?.enabled }, blocked: list(d.blocked, ruleOf),
    };
    // ถ้าเลือก "เปลี่ยนไปใช้อีกชุด" แต่ชุดนั้นว่าง ของจริงจะใช้ตัวเดิมที่คิดละเอียดขึ้น
    o.escalation.effectiveStrategy = o.escalation.strategy === 'fallback_list' && o.escalation.escalationWorkers.length ? 'fallback_list' : 'increase_effort';
    return o;
  }
  const listIn = (d, role) => (role === 'escalationWorkers' ? d.escalation.escalationWorkers : d[role]);
  // เซิร์ฟเวอร์แยกสระอำเป็นสองตัวตอนส่งชื่อมา รวมกลับให้เป็นตัวเดียวเหมือนที่พิมพ์
  const thai = (t) => String(t || '').replace(/\u0e4d([\u0e48-\u0e4b]?)\u0e32/g, '$1\u0e33');
  function profileOf(raw) {
    if (!raw) return null; const p = copy(raw); p.departments = {}; p.name = thai(p.name);
    for (const [k, d] of Object.entries(raw.departments || {})) p.departments[k] = deptOf(d);
    for (const d of E.info?.departments || []) if (!Object.hasOwn(p.departments, d.key)) p.departments[d.key] = deptOf();
    return p;
  }

  // ---------- ชื่อจริงกับรหัสแทน ----------
  const prov = (id) => (E.names && Object.hasOwn(E.names.providers, id) ? E.names.providers[id] : null);
  const real = (map, id) => (map && Object.hasOwn(map, id) ? map[id] : PLACE.test(id) ? null : id);
  // ค่าจริงของตัวเลือกหนึ่ง หรือ null เมื่อไม่มีในรายการที่เลือกได้แล้ว
  function rawOf(c) {
    const p = prov(c.provider), provider = p ? p.id : PLACE.test(c.provider) ? null : c.provider, agent = real(p?.agents, c.agent), model = real(p?.models, c.model);
    return provider && agent && model ? { provider, agent, model, effort: c.effort } : null;
  }
  const modelId = (provider, id) => { const p = prov(provider); return real(p?.models, id) || E.names?.retired?.[id] || null; };
  const catalog = () => E.info?.options?.optionsByProvider || {};
  const modelsOf = (p) => (Object.hasOwn(catalog(), p) ? catalog()[p].models || [] : []).filter((m, i, a) => modelId(p, m.id) && a.findIndex((x) => x.id === m.id) === i);
  const agentsOf = (p) => [...new Set(Object.hasOwn(catalog(), p) ? catalog()[p].agentIds || [] : [])].filter((a) => real(prov(p)?.agents, a));
  const providers = () => Object.keys(catalog()).filter((p) => (prov(p) ? prov(p).id : !PLACE.test(p)) && modelsOf(p).length && agentsOf(p).length);
  const effortsOf = (p, m) => modelsOf(p).find((x) => x.id === m)?.efforts || [];
  // เลือกได้จริงไหม ใช้กติกาเดียวกับเซิร์ฟเวอร์
  function gone(c) {
    if (!rawOf(c) || !providers().includes(c.provider) || !agentsOf(c.provider).includes(c.agent) || !modelsOf(c.provider).some((m) => m.id === c.model)) return 'model';
    return c.effort && c.effort !== HIDDEN && !effortsOf(c.provider, c.model).includes(c.effort) ? 'effort' : '';
  }
  // จุดแรกในโปรไฟล์ที่เซิร์ฟเวอร์จะไม่รับ
  function firstBad(p) {
    for (const [key, d] of Object.entries(p?.departments || {})) for (const role of LISTS) { const i = listIn(d, role).findIndex(gone); if (i >= 0) return { key, role, i }; }
    return null;
  }
  function toServer(body) {
    const b = copy(body); b.name = thai(b.name);
    for (const d of Object.values(b.departments || {})) for (const role of LISTS) { const l = role === 'escalationWorkers' ? d.escalation?.[role] : d[role]; if (Array.isArray(l)) l.forEach((c, i) => { l[i] = rawOf(pick(c)) || pick(c); }); }
    return b;
  }

  // ---------- คำขอไปเซิร์ฟเวอร์ ----------
  const say = (body, status) => (tr.lang === 'en' ? tr.err(body?.code, status) : typeof body?.error === 'string' && /[ก-๙]/.test(body.error) ? body.error : status === 429 ? tr('กดถี่เกินไป รอสักครู่แล้วลองใหม่') : status >= 500 ? tr('โปรแกรม OABC ทำรายการนี้ไม่สำเร็จ') : '');
  async function call(path, method, body) {
    try { return await hook.api(path, body ? { method, body: JSON.stringify(body) } : { method }); } catch { return { status: 0, ok: false, body: null }; }
  }
  async function write(f) {
    const op = f.operation, low = op.toLowerCase(), id = { requestId: f.requestId, targetKey: f.targetKey }, r = await call(f.path, f.method, op === 'Save' ? toServer(f.body) : f.body);
    const v = r.ok ? (op === 'Save' ? R.validateSaveSuccess(r.body, f.body.id) : op === 'Activate' ? R.validateActivateSuccess(r.body) : R.validateDeleteSuccess(r.body)) : null;
    if (r.ok && !v.valid) return send({ type: low + 'Error', ...id, status: 200, code: 'INVALID_RESPONSE' });
    if (r.ok) { send({ type: low + 'Success', ...id, ...(op === 'Save' ? { profile: v.profile, revision: v.revision } : op === 'Activate' ? { activeRevision: v.activeRevision } : { ok: true }) }); return hook.saved?.(op); }
    send({ type: low + 'Error', ...id, status: r.status, code: r.body?.code || '', localized: r.status === 401 ? '' : say(r.body, r.status), currentRevision: r.body?.currentRevision, currentActiveRevision: r.body?.currentActiveRevision });
    if (r.status === 401) hook.lost();
  }
  async function readState(f) {
    const r = await call(f.path, 'GET'), id = { requestId: f.requestId, targetKey: f.targetKey }, v = r.ok ? R.validateStateRead(r.body) : null; if (r.status === 401) hook.lost();
    const got = v && { profiles: v.profiles, selection: v.selection, valid: v.valid }; if (v?.valid) keep(r.body);
    if (f.purpose === 'deletePartial') return send({ type: 'deletePartialRead', ...id, ...(got || { valid: false }) });
    const t = f.purpose === 'comparison' ? 'compare' : 'latest'; send(got ? { type: t + 'Success', ...id, ...got } : { type: t + 'Error', ...id, status: r.status, code: r.body?.code || '' });
  }
  // ก้อนที่ไม่ใช่โปรไฟล์ของ /api/state
  function keep(s) { E.info = { settings: s.settings || {}, remote: s.remoteAccess || null, devices: list(s.devices, (d) => d), quotaPolicy: s.quotaPolicy || null, options: s.options, optionsError: s.optionsError || '', blocked: list(s.settings?.globalBlocked, ruleOf), coordinator: String(s.settings?.coordinatorProvider || ''), departments: s.departments?.departments || [], config: s.departments?.config || null, syncedAt: s.departments?.syncedAt || null, usedCache: !!s.departments?.usedCache }; }
  // อ่านทีละรอบ: ขอซ้ำระหว่างอ่านอยู่ ให้อ่านอีกครั้งเดียวหลังรอบนี้จบ
  let loading = 0, again = false, last = Promise.resolve();
  function reload(f) { loading += 1; last = reloadOnce(f).finally(() => { loading -= 1; if (!loading && again) { again = false; E.load(); } }); }
  async function reloadOnce(f) {
    const [r, n] = await Promise.all([call(f.path, 'GET'), hook.far?.() ? { ok: false, status: 403 } : call('/api/oabc/names', 'GET')]), id = { requestId: f.requestId, targetKey: f.targetKey }, resume = f.purpose === 'resume';
    if (n.ok) E.names = n.body; else if (n.status === 403) E.remote = true; else E.names ??= null;
    const v = r.ok ? R.validateStateRead(r.body) : null; if (r.status === 401) { send({ type: resume ? 'authResumeError' : 'reloadError', ...id, status: 401 }); return hook.lost(); }
    if (v?.valid) keep(r.body); else E.info ??= null;
    if (resume && !v?.valid) return send({ type: 'authResumeError', ...id, status: r.status });
    send(v ? { type: resume ? 'authResumeSuccess' : 'reloadSuccess', ...id, profiles: v.profiles, selection: v.selection, valid: v.valid } : { type: 'reloadError', ...id, status: r.status });
  }
  async function template(f) {
    // ตอนยังไม่มีโปรไฟล์เลย ตัวแก้ตั้งชื่อภาษาอังกฤษมาให้ เปลี่ยนเป็นไทย
    const r = await call(f.path, f.method, f.body.name === 'New profile' ? { name: tr('โปรไฟล์ใหม่') } : f.body), id = { requestId: f.requestId, targetKey: f.targetKey }, v = R.view(S), ids = [...v.picker.map((p) => p.id), ...v.records.map((x) => x.profileId)], got = r.ok ? R.validateTemplateSuccess(r.body, ids) : { valid: false };
    if (r.status === 401) hook.lost(); send(got.valid ? { type: 'templateSuccess', ...id, profile: got.profile } : { type: 'templateError', ...id, status: r.status, code: r.body?.code || '' });
  }

  // ---------- ส่งเหตุการณ์เข้าตัวแก้ แล้วทำตามผลที่ได้ ----------
  function send(event) {
    const t = R.transition(S, event); S = t.state;
    for (const f of t.effects) {
      if (f.type === 'request') ({ StateRead: readState, Reload: reload, Template: template }[f.operation] || write)(f);
      else if (f.type === 'dialog') hook.dialog(f.dialog);
      else if (f.type === 'closeDialog') hook.closeDialog(f.dialogId);
      else if (f.type === 'message' && f.text && !f.sending && !f.auth) hook.say(f.detached ? f.wrapperText || f.text : f.text, f.id);
    }
    hook.changed();
  }
  addEventListener('beforeunload', (e) => { if (R.view(S).status.hasUnsavedWork) { e.preventDefault(); e.returnValue = ''; } });

  return Object.assign(E, {
    send, thai, view: () => R.view(S), message: (id, p) => R.message(tr.lang, id, p || {}), say, call, copy, deptOf, profileOf, listIn, pick, rawOf, gone, firstBad, modelId, modelsOf, agentsOf, providers, effortsOf, prov, HIDDEN,
    load(newer = true) { if (loading) { again ||= newer || R.view(S).auth.lost; return; } send({ type: R.view(S).auth.lost ? 'authResumeStart' : 'reloadStart' }); }, loading: () => loading > 0, loaded: () => last,
    // แก้ฉบับร่าง: ได้โปรไฟล์ที่เติมค่าครบแล้วมาแก้ตรง ๆ
    edit(f) { const p = profileOf(R.view(S).draft); if (!p) return; f(p); for (const k in p.departments) p.departments[k] = deptOf(p.departments[k]); send({ type: 'edit', draft: p }); },
  });
};

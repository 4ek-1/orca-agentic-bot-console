/*
 * department-card.js — การ์ดแผนก: คนทำ/คนตรวจ, ตั้งค่าขั้นสูง
 * (ยกระดับ, ผู้ประสานตัดสินเอง, Swarm, Auto-pick, รายการห้ามใช้เฉพาะแผนก)
 */
(function (global) {
  'use strict';

  var CL = null;
  var STANDARD_EFFORTS = ['low', 'medium', 'high'];

  function cl() {
    if (!CL) CL = global.OrcaChoiceList;
    return CL;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function number(value, fallback) {
    var parsed = Number(value);
    return isFinite(parsed) ? parsed : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function deptOf(app, key) {
    return app.profile.departments[key] || (app.profile.departments[key] = app.emptyDepartment());
  }

  // Swarm policy is user-facing copy only. It describes what the installed
  // launcher enforces; the card itself never changes dispatch, quota or merge
  // behaviour.
  var SWARM_POLICY = {
    en: {
      heading: 'Swarm policy',
      lead: 'When Swarm is enabled, run independent chunks in parallel within the department’s dispatch limit.',
      rules: [
        'Give each chunk its own child worktree and branch.',
        'Assign shared files to a single owner per chunk.',
        'Merge a chunk only after its review passes, then run the full suite after each merge.',
        'Serialize only dependent chunks; keep independent chunks running.',
        'Run fewer chunks in parallel when quota does not allow more.',
        'Report what ran in parallel and why any work waited.'
      ],
      policyNote: 'The coordinator assigns reviewers, isolates worktrees and checks merge gates. If the launcher cannot read the live count, it warns and continues.',
      enableLabel: 'Enable Swarm for this department',
      maxDecreaseLabel: 'Decrease max workers',
      maxIncreaseLabel: 'Increase max workers',
      quotaLabel: 'Quota guard threshold percent',
      quotaFieldLabel: 'Quota guard (%): pause only new parallel Swarm chunks',
      reviewerLabel: 'Reviewer ratio',
      maxWorkersHelp: 'The launcher checks the live department limit (2–5) before new starts, counting worker and reviewer dispatches it can attribute to the department.',
      reviewerRatioHelp: 'The profile requires 1:1. The coordinator assigns one independent reviewer per chunk and requires review before merge.',
      quotaGuardHelp: 'The launcher skips a provider below this threshold for new parallel chunks. Single workers and reviewers still follow reserve and stop gates. Set 0 to turn off this guard.',
      disabled: 'Swarm is off for this department. Starts still follow the quota reserve and stop gates.'
    },
    th: {
      heading: 'นโยบายการทำงานแบบ Swarm',
      lead: 'เมื่อเปิด Swarm ให้ทำชิ้นงานอิสระพร้อมกันภายในเพดานจำนวนงานของแผนก',
      rules: [
        'ให้แต่ละชิ้นงานมี child worktree และ branch ของตัวเอง',
        'กำหนดไฟล์ที่ใช้ร่วมกันให้มีเจ้าของเพียงหนึ่งรายต่อชิ้นงาน',
        'merge ชิ้นงานได้หลังการตรวจผ่านเท่านั้น แล้วรันชุดทดสอบทั้งหมดหลัง merge ทุกครั้ง',
        'ทำตามลำดับเฉพาะชิ้นงานที่ต้องพึ่งกันเท่านั้น ชิ้นงานอิสระยังทำงานพร้อมกันได้',
        'ทำงานพร้อมกันน้อยลงได้เมื่อโควตาไม่พอ',
        'รายงานว่าอะไรทำงานพร้อมกัน และงานใดรอเพราะอะไร'
      ],
      policyNote: 'ผู้ประสานจัดคนตรวจ แยก worktree และตรวจเงื่อนไข merge หากตัวเปิด worker อ่านจำนวนงานที่กำลังรันไม่ได้ จะแจ้งเตือนและทำงานต่อ',
      enableLabel: 'เปิดใช้งาน Swarm สำหรับแผนกนี้',
      maxDecreaseLabel: 'ลดจำนวนคนทำพร้อมกัน',
      maxIncreaseLabel: 'เพิ่มจำนวนคนทำพร้อมกัน',
      quotaLabel: 'เกณฑ์กันโควตาหมด (เปอร์เซ็นต์)',
      quotaFieldLabel: 'กันโควตา (%): หยุดเฉพาะชิ้นงาน Swarm ขนานใหม่',
      reviewerLabel: 'สัดส่วนคนตรวจ',
      maxWorkersHelp: 'ตัวเปิด worker ตรวจเพดานแผนก (2–5) ก่อนเริ่มงานใหม่ โดยนับงานคนทำและคนตรวจที่ระบุแผนกได้',
      reviewerRatioHelp: 'โปรไฟล์กำหนด 1:1 ผู้ประสานจัดคนตรวจอิสระหนึ่งคนต่อชิ้นงานและให้ตรวจผ่านก่อน merge',
      quotaGuardHelp: 'ตัวเปิด worker ข้ามค่ายที่โควตาเหลือต่ำกว่าค่านี้เมื่อเริ่มชิ้นงานขนานใหม่ คนทำเดี่ยวและคนตรวจยังใช้เกณฑ์สำรองและหยุด ตั้ง 0 เพื่อปิดเกณฑ์นี้',
      disabled: 'แผนกนี้ปิด Swarm การเริ่มงานยังใช้เกณฑ์สำรองและหยุด'
    }
  };

  function langOf(app) {
    var raw = app && (app.lang || app.language || (app.ui && app.ui.lang));
    if (raw === 'en' || raw === 'th') return raw;
    try {
      var surface = global.document && global.document.getElementById && global.document.getElementById('oabcSurface');
      var surfaceLang = surface && surface.getAttribute('data-lang');
      if (surfaceLang === 'en' || surfaceLang === 'th') return surfaceLang;
      var stored = global.localStorage && global.localStorage.getItem('oabc-lang');
      if (stored === 'en' || stored === 'th') return stored;
    } catch (error) {
      // Private mode or no storage: fall back to Thai, as the legacy UI does.
    }
    return 'th';
  }

  function swarmPolicyFor(app) {
    return SWARM_POLICY[langOf(app)] || SWARM_POLICY.th;
  }

  function t(app, enText, thText) {
    return langOf(app) === 'en' ? enText : thText;
  }

  function ruleTuple(rule) {
    return JSON.stringify([rule && rule.provider || '', rule && rule.model || '*', rule && rule.effort || '*', rule && rule.reason || '']);
  }

  function rulesProof(rules) {
    return JSON.stringify((rules || []).map(function (rule) {
      return [rule && typeof rule.id === 'string' ? rule.id : '', ruleTuple(rule)];
    }));
  }

  function ruleTargetIndex(rules, button) {
    if (!Array.isArray(rules) || !button || typeof button.getAttribute !== 'function') return -1;
    var ruleId = button.getAttribute('data-target-rule-id');
    var tuple = button.getAttribute('data-target-rule');
    var occurrence = Number(button.getAttribute('data-target-occurrence'));
    if (ruleId) {
      var idIndex = -1;
      var idCount = 0;
      for (var i = 0; i < rules.length; i += 1) {
        if (rules[i] && rules[i].id === ruleId) { idCount += 1; idIndex = i; }
      }
      if (idCount !== 1) return -1;
      if (!tuple || ruleTuple(rules[idIndex]) !== tuple) return -1;
      return idIndex;
    }
    if (!tuple || !isFinite(occurrence) || occurrence < 1) return -1;
    var seen = 0;
    var match = -1;
    var total = 0;
    for (var j = 0; j < rules.length; j += 1) {
      if (ruleTuple(rules[j]) !== tuple) continue;
      total += 1;
      seen += 1;
      if (seen === occurrence && match === -1) match = j;
    }
    if (total === 1) return match;
    if (total === 0) return -1;
    // Legacy identical rules: use position only while the painted list matches.
    var proof = button.getAttribute('data-target-proof');
    var paintedIndex = Number(button.getAttribute('data-target-index'));
    if (proof !== rulesProof(rules)) return -1;
    if (!isFinite(paintedIndex) || paintedIndex < 0 || paintedIndex >= rules.length) return -1;
    if (ruleTuple(rules[paintedIndex]) !== tuple) return -1;
    return paintedIndex;
  }

  function choiceTuple(item) {
    var choice = item || {};
    return JSON.stringify([choice.provider || '', choice.agent || '', choice.model || '', choice.effort || '']);
  }

  function choiceProof(items) {
    return JSON.stringify((items || []).map(choiceTuple));
  }

  function paintedChoiceCount(proof, tuple) {
    if (typeof proof !== 'string' || !proof) return -1;
    var painted;
    try {
      painted = JSON.parse(proof);
    } catch (error) {
      return -1;
    }
    if (!Array.isArray(painted)) return -1;
    var count = 0;
    for (var i = 0; i < painted.length; i += 1) {
      if (painted[i] === tuple) count += 1;
    }
    return count;
  }

  function choiceIdentityIndex(items, row) {
    if (!Array.isArray(items) || !row || typeof row.getAttribute !== 'function') return -1;
    var tuple = row.getAttribute('data-choice-key');
    if (!tuple) return -1;
    var match = -1;
    var total = 0;
    for (var i = 0; i < items.length; i += 1) {
      if (choiceTuple(items[i]) !== tuple) continue;
      total += 1;
      match = i;
    }
    if (total === 0) return -1;
    var holder = typeof row.closest === 'function' ? row.closest('[data-choice-list]') : null;
    var proof = holder && typeof holder.getAttribute === 'function' ? holder.getAttribute('data-choice-proof') : null;
    var paintedTotal = paintedChoiceCount(proof, tuple);
    if (total === 1 && paintedTotal === 1) return match;
    // Ambiguous on either side: use position only while the painted list matches.
    if (!proof || proof !== choiceProof(items)) return -1;
    var index = Number(row.getAttribute('data-index'));
    if (!isFinite(index) || index < 0 || index >= items.length) return -1;
    if (choiceTuple(items[index]) !== tuple) return -1;
    return index;
  }

  function staleDepartmentView(app) {
    app.toast(t(app, 'Changed since this view. Check and try again.', 'หน้านี้เปลี่ยนไปแล้ว ตรวจสอบแล้วลองอีกครั้ง'), 'warn');
  }

  function autopickPreviewHtml(app, key) {
    var preview = app && app.ui && app.ui.autopickPreview;
    if (!preview || preview.deptKey !== key) return '';
    if ((preview.profileId || '') !== ((app.profile && app.profile.id) || '')) return '';
    return preview.html || '';
  }

  function swarmPolicyBlock(app, key, swarm, policy) {
    var prefix = 'swarm-policy-' + key;
    return '<div class="swarm-policy" id="' + esc(prefix) + '" data-swarm-policy role="note" aria-label="' +
      esc(policy.heading) + '">' +
      '<p><strong>' + esc(policy.heading) + '</strong> ' + esc(policy.lead) + '</p>' +
      '<ul>' + policy.rules.map(function (rule) { return '<li>' + esc(rule) + '</li>'; }).join('') + '</ul>' +
      '<p class="hint" data-swarm-policy-note>' + esc(policy.policyNote) + '</p>' +
      (swarm.enabled ? '' : '<p class="hint" data-swarm-policy-disabled>' + esc(policy.disabled) + '</p>') +
      '</div>';
  }

  function listOf(dept, name) {
    if (name === 'escalationWorkers') {
      var escalation = dept.escalation;
      if (!Array.isArray(escalation.escalationWorkers)) escalation.escalationWorkers = [];
      return escalation.escalationWorkers;
    }
    if (!Array.isArray(dept[name])) dept[name] = [];
    return dept[name];
  }

  function mainModel(app, dept) {
    var first = dept.workers && dept.workers[0];
    if (!first) return '';
    return first.model || '';
  }

  function maxEffortOptions(app, dept, current) {
    var first = dept.workers && dept.workers[0];
    var list = first ? cl().efforts(app.options, first.provider, first.model) : [];
    if (!list.length) list = STANDARD_EFFORTS.slice();
    if (current && list.indexOf(current) === -1) list = list.concat([current]);
    return list;
  }

  function toggleRow(checked, attrs, label, description) {
    return '<label class="check"><input type="checkbox" ' + attrs + (checked ? ' checked' : '') + '>' +
      '<span><strong>' + esc(label) + '</strong>' +
      (description ? '<br><span class="hint">' + esc(description) + '</span>' : '') +
      '</span></label>';
  }

  function blockedRules(app, dept) {
    var rules = dept.blocked || [];
    if (!rules.length) return '<p class="empty">' + t(app, 'No department-specific rules yet — the global blocked list still applies.', 'ยังไม่มีกฎเฉพาะแผนก — ใช้รายการห้ามใช้ส่วนกลางร่วมด้วย') + '</p>';
    var occurrences = Object.create(null);
    var proof = rulesProof(rules);
    return '<ul class="blocked-list">' + rules.map(function (rule, index) {
      var tuple = ruleTuple(rule);
      var occurrence = (occurrences[tuple] || 0) + 1;
      occurrences[tuple] = occurrence;
      var ruleId = rule && typeof rule.id === 'string' ? rule.id : '';
      return '<li>' +
        '<div class="rule-text"><strong>' + esc(rule.provider) + ' / ' + esc(rule.model || '*') +
        ' / ' + esc(rule.effort || '*') + '</strong>' +
        (rule.reason ? '<div class="reason">“' + esc(rule.reason) + '”</div>' : '') + '</div>' +
        '<button type="button" class="danger quiet small" data-remove-dept-rule="' + index + '" data-target-index="' + index + '" data-target-rule-id="' + esc(ruleId) + '" data-target-rule="' + esc(tuple) + '" data-target-occurrence="' + occurrence + '" data-target-proof="' + esc(proof) + '">' + t(app, 'Remove rule', 'ลบกฎ') + '</button>' +
        '</li>';
    }).join('') + '</ul>';
  }

  function renderChoiceSection(app, key, dept, listName, title) {
    return '<div class="subhead"><h3>' + esc(title) + '</h3>' +
      (listName === 'workers'
        ? '<span class="hint">' + t(app, 'Order: main 1 + up to 10 fallbacks', 'ลำดับการใช้งาน หลัก 1 + สำรองสูงสุด 10') + '</span>'
        : '') +
      '</div>' +
      cl().render({
        listName: listName,
        items: listOf(dept, listName),
        options: app.options,
        lang: langOf(app),
        maxTotal: 11,
        minSlots: 3
      });
  }

  function effectiveStrategyOf(escfg) {
    var config = escfg || {};
    var declared = config.strategy === 'fallback_list' ? 'fallback_list' : 'increase_effort';
    return declared === 'fallback_list' && (config.escalationWorkers || []).length
      ? 'fallback_list'
      : 'increase_effort';
  }

  function syncEffectiveStrategy(dept) {
    if (!dept || !dept.escalation) return;
    dept.escalation.effectiveStrategy = effectiveStrategyOf(dept.escalation);
  }

  function summaryText(dept, lang) {
    var escfg = dept.escalation || {};
    var swarm = dept.swarm || {};
    var auto = dept.autoPick || {};
    var guard = number(swarm.quotaGuardMinRemainingPercent, 30);
    var effective = effectiveStrategyOf(escfg);
    var friday = !!escfg.returnToDesignOnFailure;
    var parts = [];
    if (lang === 'en') {
      if (!escfg.enabled) {
        parts.push('Escalation: Off');
      } else {
        var escalationEn = 'Escalation (' + number(escfg.failThreshold, 2) + ' rounds): ' +
          (effective === 'fallback_list' ? 'use fallback worker list' : 'raise effort up to ' + (escfg.maxEffort || 'high'));
        if (friday) escalationEn += ' · signal Friday at terminal failure';
        parts.push(escalationEn);
      }
      parts.push('Coordinator fallback: ' + (dept.coordinatorFallback ? 'On' : 'Off'));
      parts.push(swarm.enabled
        ? 'Swarm: On (live limit ' + number(swarm.maxWorkers, 3) + ', ' +
          (guard > 0 ? 'parallel quota guard ' + guard + '%' : 'quota guard off') + ')'
        : 'Swarm: Off');
      parts.push('Auto-pick (quota order): ' + (auto.enabled ? 'On' : 'Off'));
      parts.push('Blocked for this department: ' + ((dept.blocked || []).length));
      return parts.join(' · ');
    }
    if (!escfg.enabled) {
      parts.push('ยกระดับ: ปิด');
    } else {
      var escalationTh = 'ยกระดับ (' + number(escfg.failThreshold, 2) + ' รอบ): ' +
        (effective === 'fallback_list' ? 'ใช้รายการคนทำเมื่อพลาด' : 'เพิ่ม effort สูงสุด ' + (escfg.maxEffort || 'high'));
      if (friday) escalationTh += ' · ส่งสัญญาณให้ Friday เมื่อยกระดับจนสุดทาง';
      parts.push(escalationTh);
    }
    parts.push('ใช้ตัวเลือกสำรองของผู้ประสาน: ' + (dept.coordinatorFallback ? 'เปิด' : 'ปิด'));
    parts.push(swarm.enabled
      ? 'Swarm: เปิด (เพดานงาน ' + number(swarm.maxWorkers, 3) + ', ' +
        (guard > 0 ? 'กันโควตางานขนาน ' + guard + '%' : 'ปิดเกณฑ์กันโควตา') + ')'
      : 'Swarm: ปิด');
    parts.push('Auto-pick (จัดลำดับอัตโนมัติตามโควตา): ' + (auto.enabled ? 'เปิด' : 'ปิด'));
    parts.push('ห้ามใช้เฉพาะแผนก: ' + ((dept.blocked || []).length));
    return parts.join(' · ');
  }

  function render(app, key) {
    var dept = deptOf(app, key);
    var def = app.departmentDefinition(key);
    var collapsed = !!app.ui.collapsedDepts[key];
    var advancedOpen = !!app.ui.advancedDepts[key];
    var escfg = dept.escalation;
    var swarm = dept.swarm;
    var swarmPolicy = swarmPolicyFor(app);
    var auto = dept.autoPick;
    var deptWarnings = app.warningsForDept(def.label);
    var maxEfforts = maxEffortOptions(app, dept, escfg.maxEffort);
    var main = mainModel(app, dept);

    return '<article class="dept-card' + (collapsed ? ' collapsed' : '') + '" data-dept-card="' + esc(key) + '">' +
      '<button type="button" class="dept-head" data-dept-toggle aria-expanded="' + (!collapsed) + '">' +
      '<span class="chevron" aria-hidden="true">' + (collapsed ? '▶' : '▼') + '</span>' +
      '<span><span class="dept-name">' + esc(def.label) + '</span>' +
      (def.bot ? ' <span class="dept-bot">' + t(app, '(bot: ', '(บอท: ') + esc(def.bot) + ')</span>' : '') + '</span>' +
      '<span class="pill' + (swarm.enabled ? ' ok' : '') + '">Swarm: ' + (swarm.enabled ? t(app, 'On', 'เปิด') : t(app, 'Off', 'ปิด')) + '</span>' +
      '<span class="pill' + (auto.enabled ? ' primary' : '') + '">Auto-pick: ' + (auto.enabled ? t(app, 'On', 'เปิด') : t(app, 'Off', 'ปิด')) + '</span>' +
      '<span class="dept-main">' + (main ? t(app, 'Main: ', 'หลัก: ') + esc(main) : t(app, 'No worker selected yet', 'ยังไม่ได้เลือกคนทำ')) + '</span>' +
      '</button>' +

      '<div class="dept-body">' +
      (deptWarnings.length
        ? '<div class="alert warn">' + deptWarnings.map(function (warning) { return '<div>⚠ ' + esc(warning) + '</div>'; }).join('') + '</div>'
        : '') +

      renderChoiceSection(app, key, dept, 'workers', t(app, 'Workers', 'คนทำ')) +

      '<div class="subhead"><h3>' + t(app, 'Reviewers', 'คนตรวจ') + '</h3>' +
      '<label class="check" style="min-height:auto;padding:0"><input type="checkbox" data-review-toggle' +
      (dept.reviewersEnabled ? ' checked' : '') + '> <span>' + t(app, 'Enabled', 'เปิดใช้งาน') + '</span></label></div>' +
      (dept.reviewersEnabled
        ? renderChoiceSection(app, key, dept, 'reviewers', t(app, 'Reviewer list', 'รายการคนตรวจ'))
        : '<p class="hint">' + t(app,
          'Off — enable it to assign reviewers (the recommended reviewer policy is 1:1 with workers).',
          'ปิดอยู่ — เปิดใช้งานเพื่อกำหนดคนตรวจ (นโยบายแนะนำคนตรวจ 1:1 กับคนทำ)') + '</p>') +

      '<details class="advanced"' + (advancedOpen ? ' open' : '') + ' data-advanced>' +
      '<summary><span aria-hidden="true">▸</span> ' + t(app, 'Advanced department settings', 'ตั้งค่าขั้นสูงของแผนก') + ' <span class="summary-text">' +
      esc(summaryText(dept, langOf(app))) + '</span></summary>' +

      // 1. escalation
      '<div class="advanced-block">' +
      '<div class="block-head"><h4>' + t(app, '1. Escalate workers when work fails', '1. ยกระดับคนทำเมื่อทำงานไม่ผ่าน') + '</h4>' +
      '<label class="check" style="min-height:auto;padding:0"><input type="checkbox" data-escalation-enabled' +
      (escfg.enabled ? ' checked' : '') + '> <span>' + (escfg.enabled ? t(app, 'On', 'เปิด') : t(app, 'Off', 'ปิด')) + '</span></label></div>' +
      '<div class="inline-fields">' +
      '<div class="field"><span>' + t(app, 'Failed rounds before escalating', 'จำนวนรอบไม่ผ่านก่อนยกระดับ') + '</span><div class="stepper">' +
      '<button type="button" class="ghost small" data-step="failThreshold" data-delta="-1" aria-label="' + t(app, 'Decrease rounds', 'ลดจำนวนรอบ') + '">−</button>' +
      '<output>' + number(escfg.failThreshold, 2) + '</output>' +
      '<button type="button" class="ghost small" data-step="failThreshold" data-delta="1" aria-label="' + t(app, 'Increase rounds', 'เพิ่มจำนวนรอบ') + '">+</button>' +
      '<span class="hint">' + t(app, 'rounds (1–10)', 'รอบ (1–10)') + '</span></div></div>' +
      '<div class="field"><span>' + esc(t(app, 'Maximum effort when raising effort', 'effort สูงสุดเมื่อเพิ่ม effort')) + '</span><select data-field="maxEffort">' +
      maxEfforts.map(function (effort) {
        return '<option value="' + esc(effort) + '"' + (effort === escfg.maxEffort ? ' selected' : '') + '>' + esc(effort) + '</option>';
      }).join('') + '</select></div>' +
      '</div>' +
      '<div class="radio-line">' +
      '<label><input type="radio" name="strategy-' + esc(key) + '" value="increase_effort" data-escalation-strategy' +
      (escfg.strategy === 'increase_effort' ? ' checked' : '') + '> <span>' + t(app, 'Raise the effort of the same model (default)', 'เพิ่มระดับ effort ของโมเดลเดิม (เริ่มต้น)') + '</span></label>' +
      '<label><input type="radio" name="strategy-' + esc(key) + '" value="fallback_list" data-escalation-strategy' +
      (escfg.strategy === 'fallback_list' ? ' checked' : '') + '> <span>' + t(app, 'Switch to the “fallback workers” list (if empty it raises effort instead)', 'เปลี่ยนไปใช้รายการ “คนทำเมื่อพลาด” (ถ้าว่างจะกลับไปเพิ่ม effort แทน)') + '</span></label>' +
      '</div>' +
      (escfg.strategy === 'fallback_list'
        ? '<div style="margin-top:8px"><p class="hint">' +
          esc(t(app, 'Fallback workers', 'รายการคนทำเมื่อพลาด')) + '</p>' +
          '<p class="hint" data-escalation-workers-help>' + esc(t(app,
            'At the failed-round threshold, the launcher picks the first eligible worker in this list. An empty list raises effort on the same model.',
            'เมื่อถึงจำนวนรอบไม่ผ่านที่กำหนด ตัวเปิด worker จะเลือกคนทำคนแรกที่ผ่านเกณฑ์ในรายการ ถ้ารายการว่างจะเพิ่ม effort ของโมเดลเดิม')) + '</p>' +
          cl().render({ listName: 'escalationWorkers', items: escfg.escalationWorkers || [], options: app.options, lang: langOf(app), maxTotal: 11, minSlots: 1 }) + '</div>'
        : '') +
      '<label class="check"><input type="checkbox" data-return-design' + (escfg.returnToDesignOnFailure ? ' checked' : '') + '>' +
      '<span>' + esc(t(app, 'Signal Friday to return the job to design when escalation ends', 'ส่งสัญญาณให้ Friday ส่งงานกลับแก้แบบเมื่อยกระดับจนสุดทาง')) + '</span></label>' +
      '<p class="hint" data-return-design-help>' + esc(t(app,
        'At the effort ceiling, after a failed raised retry, or when the fallback list is exhausted, the launcher signals Friday to return the job to design.',
        'เมื่อเพิ่ม effort ถึงเพดาน รอบที่เพิ่ม effort ยังไม่ผ่าน หรือรายการสำรองไม่มีตัวที่ผ่านเกณฑ์ ตัวเปิด worker จะส่งสัญญาณให้ Friday ส่งงานกลับแก้แบบ')) + '</p>' +
      (escfg.returnToDesignOnFailure
        ? ''
        : '<p class="hint" data-return-design-disabled-help>' + esc(t(app,
          'With this off, escalation ends without a return-to-design signal.',
          'เมื่อปิด ยกระดับจนสุดทางโดยไม่ส่งสัญญาณกลับแก้แบบ')) + '</p>') +
      '</div>' +

      // 2. coordinator fallback
      '<div class="advanced-block">' +
      '<div class="block-head"><h4>' + esc(t(app, '2. Coordinator fallback', '2. ใช้ตัวเลือกสำรองของผู้ประสาน')) + '</h4></div>' +
      toggleRow(dept.coordinatorFallback, 'data-coordinator-fallback', t(app, 'Enabled', 'เปิดใช้งาน'),
        t(app, 'Use Friday’s list, then the catalog. Blocklists and quota gates apply to both.',
          'ใช้รายการของ Friday ก่อน แล้วจึงใช้แค็ตตาล็อก ทั้งสองขั้นใช้รายการห้ามและเกณฑ์โควตา')) +
      '<p class="hint" data-coordinator-fallback-help>' + esc(t(app,
        'When the department has no eligible option, the launcher checks Friday’s list for the same role, then checks the options catalog in remaining-quota order with effort capped at medium.',
        'เมื่อแผนกไม่มีตัวเลือกที่ผ่านเกณฑ์ ตัวเปิด worker จะดูรายการบทบาทเดียวกันของ Friday ก่อน แล้วดูแค็ตตาล็อกตามโควตาที่เหลือโดยใช้ effort ไม่เกิน medium')) + '</p>' +
      '</div>' +

      // 3. swarm
      '<div class="advanced-block">' +
      '<div class="block-head"><h4>' + t(app, '3. Swarm Mode (run several workers in parallel)', '3. Swarm Mode (ทำงานพร้อมกันหลายตัว)') + '</h4>' +
      '<label class="check" style="min-height:auto;padding:0"><input type="checkbox" data-swarm-enabled' +
      (swarm.enabled ? ' checked' : '') + ' aria-label="' + esc(swarmPolicy.enableLabel) +
      '" aria-describedby="swarm-policy-' + esc(key) + '"> <span>' + (swarm.enabled ? t(app, 'On', 'เปิด') : t(app, 'Off', 'ปิด')) + '</span></label></div>' +
      '<div class="inline-fields">' +
      '<div class="field"><span>' + t(app, 'Maximum parallel workers (maxWorkers)', 'จำนวนคนทำพร้อมกันสูงสุด (maxWorkers)') + '</span><div class="stepper">' +
      '<button type="button" class="ghost small" data-step="maxWorkers" data-delta="-1" aria-label="' + esc(swarmPolicy.maxDecreaseLabel) + '" aria-describedby="swarm-policy-max-' + esc(key) + '">−</button>' +
      '<output>' + number(swarm.maxWorkers, 3) + '</output>' +
      '<button type="button" class="ghost small" data-step="maxWorkers" data-delta="1" aria-label="' + esc(swarmPolicy.maxIncreaseLabel) + '" aria-describedby="swarm-policy-max-' + esc(key) + '">+</button>' +
      '<span class="hint" id="swarm-policy-max-' + esc(key) + '">' + esc(swarmPolicy.maxWorkersHelp) + '</span></div></div>' +
      '<div class="field" role="group" aria-labelledby="swarm-policy-reviewer-label-' + esc(key) +
      '" aria-describedby="swarm-policy-reviewer-' + esc(key) + '">' +
      '<span id="swarm-policy-reviewer-label-' + esc(key) + '">' + esc(swarmPolicy.reviewerLabel) + ' (reviewerRatio)</span>' +
      '<div class="hint" id="swarm-policy-reviewer-' + esc(key) + '">' +
      esc(String(swarm.reviewerRatio || '1:1')) + ' · ' + esc(swarmPolicy.reviewerRatioHelp) + '</div></div>' +
      '<div class="field"><span>' + esc(swarmPolicy.quotaFieldLabel) + '</span>' +
      '<input type="number" min="0" max="90" step="5" data-field="quotaGuard" aria-label="' + esc(swarmPolicy.quotaLabel) +
      '" aria-describedby="swarm-policy-quota-' + esc(key) + '" value="' +
      number(swarm.quotaGuardMinRemainingPercent, 30) + '">' +
      '<span class="hint" id="swarm-policy-quota-' + esc(key) + '">' + esc(swarmPolicy.quotaGuardHelp) + '</span></div>' +
      '</div>' +
      swarmPolicyBlock(app, key, swarm, swarmPolicy) +
      '</div>' +

      // 4. autoPick
      '<div class="advanced-block">' +
      '<div class="block-head"><h4>' + t(app, '4. Auto-pick (automatic quota ordering)', '4. Auto-pick (จัดลำดับอัตโนมัติตามโควตา)') + '</h4>' +
      '<label class="check" style="min-height:auto;padding:0"><input type="checkbox" data-autopick-enabled' +
      (auto.enabled ? ' checked' : '') + '> <span>' + (auto.enabled ? t(app, 'On', 'เปิด') : t(app, 'Off', 'ปิด')) + '</span></label></div>' +
      '<p class="hint" data-autopick-help>' + esc(t(app,
        'When enabled, the launcher ranks eligible ordinary workers by the lowest remaining quota across available windows.',
        'เมื่อเปิด ตัวเปิด worker จะเรียงคนทำปกติที่ผ่านเกณฑ์ตามโควตาเหลือต่ำสุดของแต่ละตัวจากช่วงเวลาที่อ่านได้')) + '</p>' +
      '<p class="hint">' + t(app,
        'Uses the Sunday thresholds directly (a coordinator provider at the reserve threshold is excluded from workers/reviewers, and every provider stops at the stop threshold).',
        'ใช้เกณฑ์จากไฟล์ซันเดย์โดยตรง (ค่ายผู้ประสานถึงเกณฑ์สำรองจะกันออกจากคนทำ/คนตรวจ และทุกค่ายหยุดที่เกณฑ์หยุด)') + '</p>' +
      '<div style="margin-top:8px"><button type="button" class="ghost small" data-autopick-preview>' + t(app, 'Preview the current worker order', 'ดูตัวอย่างลำดับคนทำตอนนี้') + '</button></div>' +
      '<p class="faint">' + esc(t(app, 'Preview the ordinary worker list with the current quota reading. A dispatch uses fresh quota and applies its own gates.', 'ดูตัวอย่างรายการคนทำปกติจากโควตาที่อ่านได้ตอนนี้ เมื่อเริ่มงาน ระบบจะใช้โควตาล่าสุดและเกณฑ์ของรอบนั้น')) + '</p>' +
      '<div data-autopick-result aria-live="polite">' + autopickPreviewHtml(app, key) + '</div>' +
      '</div>' +

      // 5. dept blocked
      '<div class="advanced-block">' +
      '<div class="block-head"><h4>' + t(app, '5. Blocked list for this department only', '5. รายการห้ามใช้เฉพาะแผนกนี้') + '</h4>' +
      '<button type="button" class="ghost small" data-add-dept-rule>+ ' + t(app, 'Add department rule', 'เพิ่มกฎแผนก') + '</button></div>' +
      blockedRules(app, dept) +
      '</div>' +

      '</details></div></article>';
  }

  function listContext(target) {
    var holder = target.closest('[data-choice-list]');
    if (!holder) return null;
    return { listName: holder.getAttribute('data-choice-list'), holder: holder };
  }

  function firstAvailableChoice(app, provider, items) {
    var entry = app.options && app.options.optionsByProvider && app.options.optionsByProvider[provider];
    if (!entry) return null;
    // Only the projected/selectable lists, exactly what the renderer offers.
    var agents = cl().agents ? cl().agents(app.options, provider) : [];
    var models = cl().models ? cl().models(app.options, provider) : [];
    for (var a = 0; a < agents.length; a++) {
      for (var m = 0; m < models.length; m++) {
        var effortList = (models[m].efforts && models[m].efforts.length) ? models[m].efforts : [''];
        for (var e = 0; e < effortList.length; e++) {
          var candidate = { provider: provider, agent: agents[a], model: models[m].id, effort: effortList[e] };
          if (cl().duplicateIndex(items, candidate, -1) === -1) return candidate;
        }
      }
    }
    return null;
  }

  function focusSpec(target) {
    var active = global.document && global.document.activeElement;
    if (active !== target || !target.closest) return null;
    var row = target.closest('.choice-row');
    var holder = target.closest('[data-choice-list]');
    if (!row || !holder) return null;
    return {
      list: holder.getAttribute('data-choice-list'),
      index: Number(row.getAttribute('data-index')),
      field: target.getAttribute('data-field')
    };
  }

  function applyChoiceChange(app, key, target) {
    var dept = deptOf(app, key);
    var ctx = listContext(target);
    if (!ctx) return false;
    var field = target.getAttribute('data-field');
    if (!field) return false;
    var row = target.closest('.choice-row');
    if (!row) return false;
    var items = listOf(dept, ctx.listName);
    var isPlaceholder = row.hasAttribute('data-placeholder');

    if (isPlaceholder) {
      var provider = row.querySelector('[data-field="provider"]').value;
      if (!provider) return false;
      var base = cl().defaultsFor(app.options, provider);
      var candidate = { provider: provider, agent: base.agent, model: base.model, effort: base.effort };
      var agentSelect = row.querySelector('[data-field="agent"]');
      var modelSel = row.querySelector('[data-field="model"]');
      var effortSel = row.querySelector('[data-field="effort"]');
      if (field === 'agent' && agentSelect.value) candidate.agent = agentSelect.value;
      if (field === 'model' && modelSel.value) {
        if (agentSelect.value) candidate.agent = agentSelect.value;
        candidate.model = modelSel.value;
        candidate.effort = (cl().efforts(app.options, provider, candidate.model)[0] || '');
      }
      if (field === 'effort' && effortSel.value) {
        if (agentSelect.value) candidate.agent = agentSelect.value;
        if (modelSel.value) candidate.model = modelSel.value;
        candidate.effort = effortSel.value;
      }
      if (cl().duplicateIndex(items, candidate, -1) !== -1) {
        var replacement = firstAvailableChoice(app, provider, items);
        if (!replacement) {
          app.toast(t(app, 'Every option for this provider is already in the list.', 'มีตัวเลือกครบทุกชุดของค่ายนี้แล้วในรายการ'), 'danger');
          app.renderDepartmentCard(key, false, focusSpec(target));
          return true;
        }
        candidate = replacement;
      }
      items.push(candidate);
      syncEffectiveStrategy(dept);
      app.touch();
      app.renderDepartmentCard(key, false, focusSpec(target));
      return true;
    }

    // Resolve a painted row against fresh state by its choice tuple and
    // occurrence, never by the painted index: a background reply can reorder
    // the list while the control keeps its last paint. A vanished row is rejected.
    var index = choiceIdentityIndex(items, row);
    if (index === -1) {
      staleDepartmentView(app);
      app.renderDepartmentCard(key, false);
      return true;
    }
    var item = items[index];
    if (!item) return false;
    if (field === 'provider' && !target.value) {
      app.renderDepartmentCard(key, false, focusSpec(target));
      return true;
    }
    var next = { provider: item.provider, agent: item.agent, model: item.model, effort: item.effort };
    next[field] = target.value;
    if (field === 'provider') {
      var defaults = cl().defaultsFor(app.options, next.provider);
      next.agent = defaults.agent;
      next.model = defaults.model;
      next.effort = defaults.effort;
    } else if (field === 'agent') {
      next.agent = target.value;
    } else if (field === 'model') {
      next.model = target.value;
      var effortList = cl().efforts(app.options, next.provider, next.model);
      if (effortList.indexOf(next.effort) === -1) next.effort = effortList[0] || '';
    }
    if (cl().duplicateIndex(items, next, index) !== -1) {
      app.toast(t(app, 'You cannot pick the same option twice in one list.', 'เลือกตัวเลือกซ้ำในรายการเดียวกันไม่ได้'), 'danger');
      app.renderDepartmentCard(key, false, focusSpec(target));
      return true;
    }
    items[index] = next;
    syncEffectiveStrategy(dept);
    app.touch();
    app.renderDepartmentCard(key, false, focusSpec(target));
    return true;
  }

  function handleClick(app, key, event) {
    var target = event.target.closest('button');
    if (!target) return false;
    var dept = deptOf(app, key);

    if (target.hasAttribute('data-dept-toggle')) {
      app.ui.collapsedDepts[key] = !app.ui.collapsedDepts[key];
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.hasAttribute('data-add-choice')) {
      var ctx = listContext(target);
      if (!ctx) return false;
      var items = listOf(dept, ctx.listName);
      if (items.length >= 11) return true;
      var defaults = null;
      var providerIds = cl().providers(app.options);
      for (var p = 0; p < providerIds.length && !defaults; p++) {
        defaults = firstAvailableChoice(app, providerIds[p], items);
      }
      if (!defaults) { app.toast(t(app, 'There are no new options left to add.', 'ไม่มีตัวเลือกใหม่ให้เพิ่มแล้ว'), 'danger'); return true; }
      items.push(defaults);
      syncEffectiveStrategy(dept);
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    var row = target.closest('.choice-row');
    if (row && target.hasAttribute('data-remove')) {
      var listName = row.closest('[data-choice-list]').getAttribute('data-choice-list');
      var removeItems = listOf(dept, listName);
      var removeIndex = choiceIdentityIndex(removeItems, row);
      if (removeIndex === -1) {
        staleDepartmentView(app);
        app.renderDepartmentCard(key, false);
        return true;
      }
      removeItems.splice(removeIndex, 1);
      syncEffectiveStrategy(dept);
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (row && target.hasAttribute('data-move')) {
      var name = row.closest('[data-choice-list]').getAttribute('data-choice-list');
      var arr = listOf(dept, name);
      var from = choiceIdentityIndex(arr, row);
      if (from === -1) {
        staleDepartmentView(app);
        app.renderDepartmentCard(key, false);
        return true;
      }
      var to = from + Number(target.getAttribute('data-move'));
      if (to < 0 || to >= arr.length) {
        staleDepartmentView(app);
        app.renderDepartmentCard(key, false);
        return true;
      }
      var temp = arr[from];
      arr[from] = arr[to];
      arr[to] = temp;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.hasAttribute('data-step')) {
      var field = target.getAttribute('data-step');
      var delta = Number(target.getAttribute('data-delta'));
      var escfg = dept.escalation;
      var swarm = dept.swarm;
      if (field === 'failThreshold') escfg.failThreshold = clamp(number(escfg.failThreshold, 2) + delta, 1, 10);
      if (field === 'maxWorkers') swarm.maxWorkers = clamp(number(swarm.maxWorkers, 3) + delta, 2, 5);
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.hasAttribute('data-add-dept-rule')) {
      app.openBlockedRuleEditor({ scope: 'dept', deptKey: key });
      return true;
    }
    if (target.hasAttribute('data-remove-dept-rule')) {
      var ruleIndex = ruleTargetIndex(dept.blocked, target);
      if (ruleIndex === -1) {
        staleDepartmentView(app);
        app.renderDepartmentCard(key, false);
        return true;
      }
      dept.blocked.splice(ruleIndex, 1);
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.hasAttribute('data-autopick-preview')) {
      app.previewAutoPick(key, target);
      return true;
    }
    return false;
  }

  function handleChange(app, key, event) {
    var target = event.target;
    var dept = deptOf(app, key);

    if (target.matches('[data-review-toggle]')) {
      dept.reviewersEnabled = target.checked;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.matches('[data-escalation-enabled]')) {
      dept.escalation.enabled = target.checked;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.matches('[data-escalation-strategy]')) {
      dept.escalation.strategy = target.value;
      syncEffectiveStrategy(dept);
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.matches('[data-return-design]')) {
      dept.escalation.returnToDesignOnFailure = target.checked;
      app.touch();
      return true;
    }
    if (target.matches('[data-coordinator-fallback]')) {
      dept.coordinatorFallback = target.checked;
      app.touch();
      return true;
    }
    if (target.matches('[data-swarm-enabled]')) {
      dept.swarm.enabled = target.checked;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.matches('[data-autopick-enabled]')) {
      dept.autoPick.enabled = target.checked;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.getAttribute('data-field') === 'maxEffort') {
      dept.escalation.maxEffort = target.value;
      app.touch();
      app.renderDepartmentCard(key, false);
      return true;
    }
    if (target.getAttribute('data-field') === 'quotaGuard') {
      var guard = clamp(number(target.value, 30), 0, 90);
      dept.swarm.quotaGuardMinRemainingPercent = guard;
      if (event && event.type === 'change') target.value = String(guard);
      app.touch();
      return true;
    }
    if (target.matches('select[data-field]')) {
      return applyChoiceChange(app, key, target);
    }
    return false;
  }

  global.OrcaDepartmentCard = {
    render: render,
    SWARM_POLICY: SWARM_POLICY,
    summaryText: summaryText,
    firstAvailableChoice: firstAvailableChoice,
    bind: function (root, app) {
      if (!root.__orcaToggleBound) {
        root.addEventListener('toggle', function (event) {
          var details = event.target.closest && event.target.closest('[data-advanced]');
          if (!details) return;
          var card = details.closest('[data-dept-card]');
          if (!card) return;
          app.ui.advancedDepts[card.getAttribute('data-dept-card')] = details.open;
        }, true);
        root.__orcaToggleBound = true;
      }
      root.onclick = function (event) {
        var card = event.target.closest('[data-dept-card]');
        if (!card) return;
        handleClick(app, card.getAttribute('data-dept-card'), event);
      };
      root.onchange = function (event) {
        var card = event.target.closest('[data-dept-card]');
        if (!card) return;
        handleChange(app, card.getAttribute('data-dept-card'), event);
      };
      // Commit a typed number as it is edited, so a save response that
      // re-renders the card cannot replace the focused input with the previous
      // draft value before the change event fires.
      root.oninput = function (event) {
        var target = event.target;
        if (!target || !target.getAttribute || target.getAttribute('data-field') !== 'quotaGuard') return;
        var card = target.closest('[data-dept-card]');
        if (!card) return;
        handleChange(app, card.getAttribute('data-dept-card'), event);
      };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);

/*
 * blocked-panel.js — แท็บ "รายการห้ามใช้"
 * - รายการห้ามใช้ส่วนกลาง (settings.globalBlocked) มีผลกับ workers/reviewers และ Auto-pick
 *   (บอทผู้ประสานไม่ได้ถูกเปิดผ่าน launch-worker.py จึงไม่ถูกบล็อกด้วยรายการนี้)
 * - Global block list applies to workers/reviewers and Auto-pick; coordinator bots are
 *   not launched via launch-worker.py, so this list does not block them.
 * - สรุปรายการห้ามใช้เฉพาะแผนก (แก้ไขได้ในการ์ดแผนก)
 */
(function (global) {
  'use strict';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function panelLang(app) {
    var lang = app && (app.lang || (app.ui && app.ui.lang));
    if (lang === 'en' || lang === 'th') return lang;
    try {
      var surface = global.document && global.document.getElementById && global.document.getElementById('legacySurface');
      var attr = surface && surface.getAttribute('data-lang');
      if (attr === 'en' || attr === 'th') return attr;
      if (global.localStorage && global.localStorage.getItem('orca-legacy-lang') === 'en') return 'en';
    } catch (error) {
      // Fall through to the Thai default.
    }
    return 'th';
  }

  function panelT(app, enText, thText) {
    return panelLang(app) === 'en' ? enText : thText;
  }

  function providerIds(app) {
    return Object.keys((app.options && app.options.optionsByProvider) || {});
  }

  function providerLabel(app, id) {
    var entry = app.options && app.options.optionsByProvider && app.options.optionsByProvider[id];
    return (entry && entry.label) || id;
  }

  function modelOptions(app, provider) {
    var entry = app.options && app.options.optionsByProvider && app.options.optionsByProvider[provider];
    var models = ((entry && entry.models) || []).map(function (model) { return model.id; });
    return ['*'].concat(models);
  }

  function effortOptions(app, provider) {
    var entry = app.options && app.options.optionsByProvider && app.options.optionsByProvider[provider];
    var values = {};
    ((entry && entry.models) || []).forEach(function (model) {
      (model.efforts || []).forEach(function (effort) { values[effort] = true; });
    });
    return ['*'].concat(Object.keys(values));
  }

  function ruleText(app, rule) {
    return '<strong>' + esc(rule.provider) + ' / ' + (rule.model === '*' ? panelT(app, 'all models (*)', 'ทุกโมเดล (*)') : esc(rule.model)) +
      ' / ' + (rule.effort === '*' ? panelT(app, 'all efforts (*)', 'ทุก effort (*)') : esc(rule.effort)) + '</strong>' +
      (rule.reason ? '<div class="reason">“' + esc(rule.reason) + '”</div>' : '');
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

  function staleView(app) {
    app.toast(panelT(app, 'Changed since this view. Check and try again.', 'หน้านี้เปลี่ยนไปแล้ว ตรวจสอบแล้วลองอีกครั้ง'), 'warn');
  }

  function currentForm(form, selector) {
    var doc = global.document;
    var live = doc && typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
    if (live) return live;
    if (form && form.isConnected !== false) return form;
    return null;
  }

  function globalRules(app) {
    var rules = (app.state.settings && app.state.settings.globalBlocked) || [];
    if (!rules.length) return '<p class="empty">' + panelT(app, 'No global rules yet', 'ยังไม่มีกฎส่วนกลาง') + '</p>';
    var occurrences = Object.create(null);
    var proof = rulesProof(rules);
    return '<ul class="blocked-list">' + rules.map(function (rule, index) {
      var tuple = ruleTuple(rule);
      var occurrence = (occurrences[tuple] || 0) + 1;
      occurrences[tuple] = occurrence;
      var ruleId = rule && typeof rule.id === 'string' ? rule.id : '';
      return '<li><div class="rule-text">' + ruleText(app, rule) + '</div>' +
        '<button type="button" class="danger quiet small" data-remove-global-rule="' + index + '" data-target-index="' + index + '" data-target-rule-id="' + esc(ruleId) + '" data-target-rule="' + esc(tuple) + '" data-target-occurrence="' + occurrence + '" data-target-proof="' + esc(proof) + '">' + panelT(app, 'Remove rule', 'ลบกฎ') + '</button></li>';
    }).join('') + '</ul>';
  }

  function deptSummary(app) {
    var groups = [];
    Object.keys(app.profile.departments || {}).forEach(function (key) {
      var rules = app.profile.departments[key].blocked || [];
      if (!rules.length) return;
      var def = app.departmentDefinition(key);
      groups.push('<li><div class="rule-text"><strong>' + esc(def.label) + '</strong>' +
        '<ul class="blocked-list" style="margin-top:6px">' + rules.map(function (rule) {
          return '<li><div class="rule-text">' + ruleText(app, rule) + '</div></li>';
        }).join('') + '</ul></div></li>');
    });
    if (!groups.length) return '<p class="empty">' + panelT(app, '(no department-specific rules)', '(ยังไม่มีกฎเฉพาะแผนก)') + '</p>';
    return '<ul class="blocked-list">' + groups.join('') + '</ul>';
  }

  function render(app) {
    var providers = providerIds(app);
    var firstProvider = providers[0] || '';
    return '<section aria-labelledby="blockedTitle">' +
      '<div class="section-title"><h2 id="blockedTitle">' + panelT(app, 'Blocked list', 'รายการห้ามใช้') + '</h2></div>' +
      '<div class="card">' +
      '<div class="card-head"><h3>' + panelT(app, 'Global blocked rules', 'รายการห้ามใช้ส่วนกลาง') + '</h3></div>' +
      '<p class="hint">' + panelT(app,
        'Blocks workers/reviewers and Auto-pick in every department. Coordinator bots are not launched via launch-worker.py, so this list does not block them.',
        'ห้ามบอทหรือระบบ Auto-pick (จัดลำดับอัตโนมัติตามโควตา) เลือกตัวเลือกเหล่านี้เอง — มีผลกับ workers/reviewers และ Auto-pick ในทุกแผนก ส่วนบอทผู้ประสานไม่ได้ถูกเปิดผ่าน launch-worker.py จึงไม่ถูกบล็อกด้วยรายการนี้') + '</p>' +
      '<form data-global-rule-form novalidate>' +
      '<div class="rule-form">' +
      '<label class="field"><span>' + panelT(app, 'Provider', 'ค่าย') + '</span><select name="provider" data-rule-provider>' +
      providers.map(function (id) {
        return '<option value="' + esc(id) + '"' + (id === firstProvider ? ' selected' : '') + '>' + esc(providerLabel(app, id)) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="field"><span>' + panelT(app, 'Model', 'โมเดล') + '</span><select name="model" data-rule-model>' +
      modelOptions(app, firstProvider).map(function (model) {
        return '<option value="' + esc(model) + '">' + esc(model === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : model) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="field"><span>Effort</span><select name="effort" data-rule-effort>' +
      effortOptions(app, firstProvider).map(function (effort) {
        return '<option value="' + esc(effort) + '">' + esc(effort === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : effort) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="field reason-field"><span>' + panelT(app, 'Reason (optional)', 'เหตุผล (ไม่บังคับ)') + '</span><input name="reason" data-rule-reason maxlength="160" placeholder="' + panelT(app, 'e.g. AI Harness must not use ultra', 'เช่น AI Harness ห้ามใช้ ultra') + '"></label>' +
      '<button type="submit" class="primary">+ ' + panelT(app, 'Add rule', 'เพิ่มกฎ') + '</button>' +
      '</div></form>' +
      globalRules(app) +
      '</div>' +

      '<div class="card">' +
      '<div class="card-head"><h3>' + panelT(app, 'Department-specific blocked rules', 'สรุปรายการห้ามใช้เฉพาะแผนก') + '</h3>' +
      '<span class="hint">' + panelT(app, 'Add or remove them in each department card’s “Advanced” panel.', 'ตั้งค่าเพิ่ม/ลบได้ในแผง “ตั้งค่าขั้นสูง” ของแต่ละการ์ดแผนก') + '</span></div>' +
      deptSummary(app) +
      '</div></section>';
  }

  function updateModelSelects(root, app, provider) {
    var model = root.querySelector('[data-rule-model]');
    var effort = root.querySelector('[data-rule-effort]');
    if (model) {
      model.innerHTML = modelOptions(app, provider).map(function (value) {
        return '<option value="' + esc(value) + '">' + esc(value === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : value) + '</option>';
      }).join('');
    }
    if (effort) {
      effort.innerHTML = effortOptions(app, provider).map(function (value) {
        return '<option value="' + esc(value) + '">' + esc(value === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : value) + '</option>';
      }).join('');
    }
  }

  function newRuleId() {
    return 'blk-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
  }

  function openRuleEditor(app, opts) {
    var provider = providerIds(app)[0] || '';
    var body = '<form data-dept-rule-form novalidate>' +
      '<label class="field"><span>' + panelT(app, 'Provider', 'ค่าย') + '</span><select data-rule-provider>' +
      providerIds(app).map(function (id) {
        return '<option value="' + esc(id) + '"' + (id === provider ? ' selected' : '') + '>' + esc(providerLabel(app, id)) + '</option>';
      }).join('') + '</select></label>' +
      '<div class="settings-grid">' +
      '<label class="field"><span>' + panelT(app, 'Model', 'โมเดล') + '</span><select data-rule-model>' +
      modelOptions(app, provider).map(function (value) {
        return '<option value="' + esc(value) + '">' + esc(value === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : value) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="field"><span>Effort</span><select data-rule-effort>' +
      effortOptions(app, provider).map(function (value) {
        return '<option value="' + esc(value) + '">' + esc(value === '*' ? panelT(app, 'All (*)', 'ทั้งหมด (*)') : value) + '</option>';
      }).join('') + '</select></label>' +
      '</div>' +
      '<label class="field"><span>' + panelT(app, 'Reason (optional)', 'เหตุผล (ไม่บังคับ)') + '</span><input data-rule-reason maxlength="160" placeholder="' + panelT(app, 'e.g. AI Harness must not use ultra', 'เช่น AI Harness ห้ามใช้ ultra') + '"></label>' +
      '<p class="form-error hidden" data-rule-error>' + panelT(app, 'Choose a provider first', 'กรุณาเลือกค่ายก่อน') + '</p>' +
      '</form>';

    return app.modal({
      title: panelT(app, 'Add a department-specific blocked rule', 'เพิ่มกฎห้ามใช้เฉพาะแผนก'),
      bodyHtml: body,
      actions: [
        { label: panelT(app, 'Cancel', 'ยกเลิก'), value: null },
        { label: '+ ' + panelT(app, 'Add rule', 'เพิ่มกฎ'), value: 'save', primary: true }
      ],
      onMount: function (root) {
        var providerSelect = root.querySelector('[data-rule-provider]');
        providerSelect.addEventListener('change', function () {
          updateModelSelects(root, app, providerSelect.value);
        });
      },
      beforeClose: function (value, root) {
        if (value !== 'save') return value;
        var form = root.querySelector('[data-dept-rule-form]');
        var rule = {
          id: newRuleId(),
          provider: form.querySelector('[data-rule-provider]').value,
          model: form.querySelector('[data-rule-model]').value || '*',
          effort: form.querySelector('[data-rule-effort]').value || '*',
          reason: form.querySelector('[data-rule-reason]').value.trim()
        };
        if (!rule.provider) {
          root.querySelector('[data-rule-error]').classList.remove('hidden');
          return false;
        }
        return { rule: rule };
      }
    }).then(function (result) {
      if (!result || !result.rule) return;
      var dept = app.profile.departments[opts.deptKey];
      if (!dept) return;
      dept.blocked = dept.blocked || [];
      dept.blocked.push(result.rule);
      app.touch();
      app.renderDepartmentCard(opts.deptKey);
      app.renderView();
      app.toast(panelT(app, 'Department blocked rule added (profile not saved yet)', 'เพิ่มกฎห้ามใช้เฉพาะแผนกแล้ว (ยังไม่บันทึกโปรไฟล์)'));
    });
  }

  global.OrcaBlockedPanel = {
    render: render,
    openRuleEditor: openRuleEditor,
    bind: function (root, app) {
      root.onchange = function (event) {
        var providerSelect = event.target.closest('[data-rule-provider]');
        if (!providerSelect) return;
        updateModelSelects(root, app, providerSelect.value);
      };
      root.onclick = function (event) {
        var button = event.target.closest('button');
        if (!button) return;
        if (button.hasAttribute('data-remove-global-rule')) {
          var currentRules = (app.state.settings && app.state.settings.globalBlocked) || [];
          var found = ruleTargetIndex(currentRules, button);
          if (found === -1) { staleView(app); app.renderView(false); return; }
          var rules = currentRules.slice();
          rules.splice(found, 1);
          app.saveGlobalBlocked(rules);
          return;
        }
        if (button.hasAttribute('data-remove-dept-rule')) {
          var deptKey = button.getAttribute('data-dept');
          var dept = app.profile && app.profile.departments ? app.profile.departments[deptKey] : null;
          if (!dept) return;
          var deptFound = ruleTargetIndex(dept.blocked, button);
          if (deptFound === -1) { staleView(app); app.renderView(false); return; }
          dept.blocked.splice(deptFound, 1);
          app.touch();
          app.renderView();
        }
      };
      root.onsubmit = function (event) {
        var form = event.target.closest('[data-global-rule-form]');
        if (!form) return;
        event.preventDefault();
        var provider = form.querySelector('[data-rule-provider]').value;
        var rule = {
          id: newRuleId(),
          provider: provider,
          model: form.querySelector('[data-rule-model]').value || '*',
          effort: form.querySelector('[data-rule-effort]').value || '*',
          reason: form.querySelector('[data-rule-reason]').value.trim()
        };
        if (!provider) { app.toast(panelT(app, 'Choose a provider', 'กรุณาเลือกค่าย'), 'danger'); return; }
        var rules = ((app.state.settings && app.state.settings.globalBlocked) || []).slice();
        rules.push(rule);
        app.saveGlobalBlocked(rules).then(function (saved) {
          if (!saved) return;
          var liveForm = currentForm(form, '[data-global-rule-form]');
          if (!liveForm) return;
          liveForm.reset();
          var providerSelect = liveForm.querySelector('[data-rule-provider]');
          if (providerSelect) updateModelSelects(liveForm, app, providerSelect.value);
        });
      };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);

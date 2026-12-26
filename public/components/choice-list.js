/*
 * choice-list.js — รายการตัวเลือก หลัก 1 + สำรอง (เริ่ม 3 ช่อง เพิ่มได้ถึง 11)
 * - กันเลือกซ้ำภายในรายการเดียวกัน
 * - คงตัวเลือกเดิมไว้แม้จะไม่มีในรายการล่าสุด (แสดงป้าย "ไม่มีในรายการ")
 */
(function (global) {
  'use strict';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // Opaque `provider_...`/`model_...` values and the bounded `agent` fallback
  // are display placeholders for untrusted external data, never real
  // selectable config. Never offer them.
  // Server-side response projection marker for a stored effort it cannot show.
  // It is not a real option and must be echoed back unchanged on save so the
  // server can restore the stored value. Keep in sync with
  // REDACTED_CHOICE_VALUE in src/routes.ts.
  var REDACTED_CHOICE_VALUE = '__redacted__';

  function isDisplayPlaceholder(value) {
    var text = String(value == null ? '' : value);
    return text === 'agent' || /^(?:provider|model)_[a-f0-9]{8}$/.test(text);
  }

  function providers(options) {
    return Object.keys((options && options.optionsByProvider) || {}).filter(function (id) {
      return !isDisplayPlaceholder(id);
    });
  }

  function isSelectableProvider(options, providerId) {
    return !!providerId && providers(options).indexOf(providerId) !== -1;
  }

  function providerEntry(options, id) {
    return ((options && options.optionsByProvider) || {})[id] || null;
  }

  // Only the projected/selectable agent ids, exactly the list agentSelect renders.
  function agents(options, providerId) {
    var entry = providerEntry(options, providerId);
    return ((entry && entry.agentIds) || []).filter(function (id) {
      return !isDisplayPlaceholder(id);
    });
  }

  function models(options, providerId) {
    var entry = providerEntry(options, providerId);
    return ((entry && entry.models) || []).filter(function (model) {
      return !isDisplayPlaceholder(model && model.id);
    });
  }

  function modelEntry(options, providerId, modelId) {
    var list = models(options, providerId);
    for (var i = 0; i < list.length; i++) if (list[i].id === modelId) return list[i];
    return null;
  }

  function efforts(options, providerId, modelId) {
    var model = modelEntry(options, providerId, modelId);
    return (model && model.efforts) || [];
  }

  function choiceKey(choice) {
    return [choice.provider, choice.agent, choice.model, choice.effort].join('\u0000');
  }

  function duplicateIndex(items, candidate, skipIndex) {
    var key = choiceKey(candidate);
    for (var i = 0; i < items.length; i++) {
      if (i === skipIndex) continue;
      if (choiceKey(items[i]) === key) return i;
    }
    return -1;
  }

  function defaultsFor(options, providerId) {
    var entry = providerEntry(options, providerId);
    if (!entry || isDisplayPlaceholder(providerId)) return { provider: '', agent: '', model: '', effort: '' };
    var model = models(options, providerId)[0];
    return {
      provider: providerId,
      agent: agents(options, providerId)[0] || '',
      model: model ? model.id : '',
      effort: model && model.efforts && model.efforts.length ? model.efforts[0] : ''
    };
  }

  // True when a stored profile choice may be saved: every value must exist in
  // the projected/selectable option set, never a display-only placeholder.
  function choiceIsSelectable(options, choice) {
    if (!choice || typeof choice !== 'object') return true;
    var provider = choice.provider;
    if (!provider) return !choice.agent && !choice.model && !choice.effort;
    if (!isSelectableProvider(options, provider)) return false;
    if (choice.agent && agents(options, provider).indexOf(choice.agent) === -1) return false;
    if (choice.model && models(options, provider).map(function (m) { return m.id; }).indexOf(choice.model) === -1) return false;
    if (choice.model && choice.effort && choice.effort !== REDACTED_CHOICE_VALUE
      && efforts(options, provider, choice.model).indexOf(choice.effort) === -1) return false;
    return true;
  }

  function choiceListOf(dept, listName) {
    if (listName === 'escalationWorkers') return (dept.escalation && dept.escalation.escalationWorkers) || [];
    return Array.isArray(dept[listName]) ? dept[listName] : [];
  }

  /** First non-selectable saved choice in a profile, or null when all are valid. */
  function invalidProfileChoice(options, profile) {
    var departments = (profile && profile.departments) || {};
    var names = ['workers', 'reviewers', 'escalationWorkers'];
    for (var key of Object.keys(departments)) {
      var dept = departments[key];
      if (!dept || typeof dept !== 'object') continue;
      for (var n = 0; n < names.length; n++) {
        var items = choiceListOf(dept, names[n]);
        for (var i = 0; i < items.length; i++) {
          if (!choiceIsSelectable(options, items[i])) return { deptKey: key, listName: names[n], index: i };
        }
      }
    }
    return null;
  }

  function option(value, label, selected, disabled) {
    return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + (disabled ? ' disabled' : '') + '>' + esc(label) + '</option>';
  }

  // A stored value that is not in the projected list is never re-offered as a
  // real choice: it renders as a disabled placeholder with an empty value, so
  // it can never be submitted back as-is (save/profile validation refuses it).
  function unavailableOption(value, opts) {
    return option('', String(value) + L(opts, ' (unavailable choice)', ' (ตัวเลือกนี้ใช้ไม่ได้)'), true, true);
  }

  function L(opts, enText, thText) {
    return opts && opts.lang === 'en' ? enText : thText;
  }

  function providerSelect(options, item, index, disabled, opts) {
    var ids = providers(options);
    var html = '<select data-field="provider" aria-label="' + esc(L(opts, 'Provider', 'ค่าย')) + '"' + (disabled ? ' disabled' : '') + '>' +
      option('', L(opts, '— choose a provider —', '— เลือกค่าย —'), !item.provider) +
      ids.map(function (id) {
        var entry = providerEntry(options, id);
        return option(id, (entry && entry.label) || id, item.provider === id, false);
      }).join('');
    if (item.provider && ids.indexOf(item.provider) === -1 && !isDisplayPlaceholder(item.provider)) {
      html += unavailableOption(item.provider, opts);
    }
    return html + '</select>';
  }

  function agentSelect(options, item, index, disabled, opts) {
    var ids = agents(options, item.provider);
    var html = '<select data-field="agent" aria-label="Agent"' + (disabled || !item.provider ? ' disabled' : '') + '>' +
      option('', L(opts, '— choose an Agent —', '— เลือก Agent —'), !item.agent) +
      ids.map(function (id) { return option(id, id, item.agent === id, false); }).join('');
    if (item.agent && ids.indexOf(item.agent) === -1 && !isDisplayPlaceholder(item.agent)) {
      html += unavailableOption(item.agent, opts);
    }
    return html + '</select>';
  }

  function modelSelect(options, item, index, list, disabled, opts) {
    var entries = models(options, item.provider);
    var ids = entries.map(function (m) { return m.id; });
    var html = '<select data-field="model" aria-label="' + esc(L(opts, 'Model', 'โมเดล')) + '"' + (disabled || !item.provider ? ' disabled' : '') + '>' +
      option('', L(opts, '— choose a model —', '— เลือกโมเดล —'), !item.model) +
      entries.map(function (m) { return option(m.id, m.id, item.model === m.id, false); }).join('');
    if (item.model && ids.indexOf(item.model) === -1 && !isDisplayPlaceholder(item.model)) {
      html += unavailableOption(item.model, opts);
    }
    return html + '</select>';
  }

  function effortSelect(options, item, index, list, disabled, opts) {
    var values = efforts(options, item.provider, item.model);
    var html = '<select data-field="effort" aria-label="Effort"' + (disabled ? ' disabled' : '') + '>' +
      (values.length
        ? option('', L(opts, '— choose an effort —', '— เลือก effort —'), !item.effort)
        : option('', L(opts, 'unspecified', 'ไม่ระบุ'), !item.effort)) +
      values.map(function (value) { return option(value, value, item.effort === value, false); }).join('');
    if (item.effort && values.indexOf(item.effort) === -1) {
      var hidden = item.effort === REDACTED_CHOICE_VALUE;
      html += option(item.effort, hidden
        ? L(opts, 'stored value (hidden)', 'ค่าที่บันทึกไว้ (ซ่อนอยู่)')
        : item.effort + L(opts, ' (not in list)', ' (ไม่มีในรายการ)'), true, false);
    }
    return html + '</select>';
  }

  function rowHtml(options, item, index, list, total, placeholder, opts, occurrence) {
    var disabled = !!placeholder;
    var label = index === 0 ? L(opts, 'Main', 'ตัวหลัก') : L(opts, 'Fallback ', 'สำรอง ') + index;
    var identity = placeholder ? ' data-placeholder="1"'
      : ' data-choice-key="' + esc(JSON.stringify([item.provider || '', item.agent || '', item.model || '', item.effort || ''])) +
        '" data-choice-occurrence="' + occurrence + '"';
    return '<div class="choice-row' + (placeholder ? ' placeholder' : '') + '" data-index="' + index + '"' + identity + '>' +
      '<div class="row-label">' + esc(label) + '</div>' +
      '<label><span>' + L(opts, 'Provider', 'ค่าย') + '</span>' + providerSelect(options, item, index, disabled, opts) + '</label>' +
      '<label><span>Agent</span>' + agentSelect(options, item, index, disabled, opts) + '</label>' +
      '<label><span>' + L(opts, 'Model', 'โมเดล') + '</span>' + modelSelect(options, item, index, list, disabled, opts) + '</label>' +
      '<label><span>Effort</span>' + effortSelect(options, item, index, list, disabled, opts) + '</label>' +
      '<div class="row-buttons">' +
      '<button type="button" class="quiet" data-move="-1" aria-label="' + esc(L(opts, 'Move up', 'เลื่อนขึ้น')) + '"' + (placeholder || index === 0 ? ' disabled' : '') + '>↑</button>' +
      '<button type="button" class="quiet" data-move="1" aria-label="' + esc(L(opts, 'Move down', 'เลื่อนลง')) + '"' + (placeholder || index === total - 1 ? ' disabled' : '') + '>↓</button>' +
      '<button type="button" class="danger quiet" data-remove' + (placeholder ? ' disabled' : '') + '>' + L(opts, 'Remove', 'ลบ') + '</button>' +
      '</div></div>';
  }

  var api = {
    esc: esc,
    providers: providers,
    isSelectableProvider: isSelectableProvider,
    providerEntry: providerEntry,
    agents: agents,
    models: models,
    modelEntry: modelEntry,
    efforts: efforts,
    choiceKey: choiceKey,
    duplicateIndex: duplicateIndex,
    defaultsFor: defaultsFor,
    isDisplayPlaceholder: isDisplayPlaceholder,
    choiceIsSelectable: choiceIsSelectable,
    invalidProfileChoice: invalidProfileChoice,

    /**
     * @param {object} opts
     * @param {string} opts.listName  'workers' | 'reviewers'
     * @param {Array} opts.items      รายการ Choice จริง
     * @param {object} opts.options   optionsByProvider
     * @param {number} [opts.maxTotal=11]
     * @param {number} [opts.minSlots=3]
     * @param {number} [opts.materializeFrom] ถ้ากำหนด จะแสดงเฉพาะช่องว่างตั้งแต่ index นี้
     */
    render: function (opts) {
      var items = opts.items || [];
      var maxTotal = typeof opts.maxTotal === 'number' ? opts.maxTotal : 11;
      var minSlots = typeof opts.minSlots === 'number' ? opts.minSlots : 3;
      var placeholders = Math.max(0, minSlots - items.length);
      var seen = Object.create(null);
      function occurrence(item) {
        var tuple = JSON.stringify([item.provider || '', item.agent || '', item.model || '', item.effort || '']);
        seen[tuple] = (seen[tuple] || 0) + 1;
        return seen[tuple];
      }
      var proof = JSON.stringify(items.map(function (item) {
        return JSON.stringify([item.provider || '', item.agent || '', item.model || '', item.effort || '']);
      }));
      var html = '<div data-choice-list="' + esc(opts.listName) + '" data-choice-proof="' + esc(proof) + '"><div class="rows">';
      items.forEach(function (item, index) {
        html += rowHtml(opts.options, item, index, items, items.length, false, opts, occurrence(item));
      });
      for (var slot = 0; slot < placeholders; slot++) {
        var index = items.length + slot;
        html += rowHtml(opts.options, { provider: '', agent: '', model: '', effort: '' }, index, items, items.length, true, opts, 0);
      }
      html += '</div>';
      var label = items.length >= maxTotal
        ? L(opts, 'All ' + maxTotal + ' slots are full', 'ครบ ' + maxTotal + ' รายการแล้ว')
        : L(opts, '+ Add a fallback (' + items.length + '/' + maxTotal + ')', '+ เพิ่มตัวสำรอง (' + items.length + '/' + maxTotal + ')');
      html += '<div style="margin-top:8px"><button type="button" class="ghost small" data-add-choice ' +
        (items.length >= maxTotal ? 'disabled' : '') + '>' + esc(label) + '</button></div></div>';
      return html;
    },

    /** สร้าง Choice เริ่มต้นสำหรับช่องที่ยังว่าง */
    defaultsForProvider: function (options) {
      var ids = providers(options);
      if (!ids.length) return null;
      return defaultsFor(options, ids[0]);
    }
  };

  global.OrcaChoiceList = api;
})(typeof window !== 'undefined' ? window : globalThis);

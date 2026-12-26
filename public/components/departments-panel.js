/*
 * departments-panel.js — แท็บ "จัดการแผนก"
 * ดึงรายชื่ออัตโนมัติจาก Orca (ผ่าน GET /api/departments) + เปลี่ยนชื่อ/ซ่อน/เพิ่มแผนกเอง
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

  function render(app) {
    var config = app.departmentsConfig();
    var list = app.departmentList();
    return '<section aria-labelledby="deptTitle">' +
      '<div class="section-title"><h2 id="deptTitle">' + panelT(app, 'Manage departments', 'จัดการแผนก') + '</h2>' +
      '<button type="button" class="ghost" data-sync-departments>↻ ' + panelT(app, 'Sync from Orca', 'ซิงก์จาก Orca') + '</button></div>' +
      '<div class="card">' +
      '<p class="hint">' + panelT(app,
        'Built automatically from the Orca bot list (new bots appear on their own)',
        'ดึงจากรายชื่อบอทใน Orca อัตโนมัติ (บอทใหม่จะขึ้นเอง)') +
      (config.syncedAt ? panelT(app, ' — last sync ', ' — ซิงก์ล่าสุด ') + esc(app.formatRelative(config.syncedAt)) : '') + '</p>' +
      (list.length
        ? '<ul class="dept-manage-list">' + list.map(function (dept) {
          return '<li data-dept-key="' + esc(dept.key) + '" data-hidden="' + (dept.hidden ? 'true' : 'false') + '">' +
            '<div><strong>' + esc(dept.label) + '</strong>' +
            '<div class="meta">' + (dept.bot ? panelT(app, 'Bot: ', 'บอท: ') + esc(dept.bot) + ' · ' : '') +
            panelT(app, dept.custom ? 'Added by owner' : 'From Orca', dept.custom ? 'เพิ่มเอง' : 'จาก Orca') + '</div></div>' +
            '<div class="spacer"></div>' +
            '<button type="button" class="ghost small" data-rename-dept="' + esc(dept.key) + '">' + panelT(app, 'Rename', 'แก้ชื่อ') + '</button>' +
            '<button type="button" class="' + (dept.hidden ? 'ghost' : 'quiet') + ' small" data-toggle-dept="' + esc(dept.key) + '" data-hidden="' + (dept.hidden ? 'true' : 'false') + '">' +
            panelT(app, dept.hidden ? '○ Hidden' : '● Shown', dept.hidden ? '○ ซ่อนอยู่' : '● แสดง') + '</button>' +
            '</li>';
        }).join('') + '</ul>'
        : '<p class="empty">' + panelT(app,
          'No departments found yet — click “Sync from Orca” or add a department below.',
          'ยังไม่พบรายชื่อแผนก — กด “ซิงก์จาก Orca” หรือเพิ่มแผนกเองด้านล่าง') + '</p>') +
      '</div>' +

      '<div class="card">' +
      '<div class="card-head"><h3>+ ' + panelT(app, 'Add a department', 'เพิ่มแผนกเอง') + '</h3>' +
      '<span class="hint">' + panelT(app, 'Stored only under %USERPROFILE%\\.orca\\console-data', 'เก็บใน %USERPROFILE%\\.orca\\console-data เท่านั้น') + '</span></div>' +
      '<form data-add-dept-form novalidate>' +
      '<div class="add-dept-form">' +
      '<label class="field"><span>' + panelT(app, 'Department name', 'ชื่อแผนก') + '</span><input name="label" maxlength="60" placeholder="' + panelT(app, 'Special test department', 'แผนกทดสอบพิเศษ') + '" required></label>' +
      '<label class="field"><span>' + panelT(app, 'Key', 'รหัส') + '</span><input name="key" maxlength="40" placeholder="qa-custom" pattern="[A-Za-z0-9_-]+" required></label>' +
      '<button type="submit" class="primary">+ ' + panelT(app, 'Add', 'เพิ่ม') + '</button>' +
      '</div></form>' +
      '</div></section>';
  }

  function currentForm(form, selector) {
    var doc = global.document;
    var live = doc && typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
    if (live) return live;
    if (form && form.isConnected !== false) return form;
    return null;
  }

  function bind(root, app) {
    root.onclick = function (event) {
      var button = event.target.closest('button');
      if (!button) return;
      if (button.hasAttribute('data-sync-departments')) {
        app.syncDepartments();
        return;
      }
      if (button.hasAttribute('data-toggle-dept')) {
        var key = button.getAttribute('data-toggle-dept');
        var config = app.departmentsConfig();
        var hidden = config.hidden.slice();
        var index = hidden.indexOf(key);
        var desiredHidden = button.getAttribute('data-hidden') === 'false';
        if (!app.departmentList().some(function (dept) { return dept.key === key; })) {
          app.toast(panelT(app, 'Changed since this view. Check and try again.', 'หน้านี้เปลี่ยนไปแล้ว ตรวจสอบแล้วลองอีกครั้ง'), 'warn');
          app.renderView(false);
          return;
        }
        if ((index !== -1) === desiredHidden) { app.renderView(false); return; }
        if (desiredHidden) hidden.push(key); else hidden.splice(index, 1);
        app.saveDepartmentsConfig({ hidden: hidden });
        return;
      }
      if (button.hasAttribute('data-rename-dept')) {
        var renameKey = button.getAttribute('data-rename-dept');
        var def = app.departmentDefinition(renameKey);
        app.prompt({
          title: panelT(app, 'Rename department', 'แก้ชื่อแผนก'),
          label: panelT(app, 'Display name', 'ชื่อที่แสดง'),
          value: def.label,
          maxlength: 60,
          placeholder: def.label,
          confirmLabel: panelT(app, 'Save name', 'บันทึกชื่อ')
        }).then(function (name) {
          if (name == null) return;
          var trimmed = String(name).trim();
          if (!trimmed) { app.toast(panelT(app, 'Enter a department name', 'กรุณากรอกชื่อแผนก'), 'danger'); return; }
          var config2 = app.departmentsConfig();
          var overrides = Object.assign({}, config2.overrides);
          overrides[renameKey] = Object.assign({}, overrides[renameKey] || {}, { label: trimmed });
          app.saveDepartmentsConfig({ overrides: overrides });
        });
      }
    };

    root.onsubmit = function (event) {
      var form = event.target.closest('[data-add-dept-form]');
      if (!form) return;
      event.preventDefault();
      var label = form.elements.label.value.trim();
      var key = form.elements.key.value.trim();
      if (!label) { app.toast(panelT(app, 'Enter a department name', 'กรุณากรอกชื่อแผนก'), 'danger'); return; }
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(key)) { app.toast(panelT(app, 'Department keys use A–Z, 0–9, - and _ only', 'รหัสแผนกใช้ได้เฉพาะ A–Z, 0–9, - และ _'), 'danger'); return; }
      if (app.departmentDefinition(key) && app.departmentList().some(function (dept) { return dept.key === key; })) {
        app.toast(panelT(app, 'That department key already exists', 'มีรหัสแผนกนี้อยู่แล้ว'), 'danger');
        return;
      }
      var config = app.departmentsConfig();
      var custom = (config.custom || []).slice();
      custom.push({ key: key, label: label, bot: '' });
      app.saveDepartmentsConfig({ custom: custom }).then(function (ok) {
        if (!ok) return;
        var liveForm = currentForm(form, '[data-add-dept-form]');
        if (liveForm) liveForm.reset();
      });
    };
  }

  global.OrcaDepartmentsPanel = { render: render, bind: bind };
})(typeof window !== 'undefined' ? window : globalThis);

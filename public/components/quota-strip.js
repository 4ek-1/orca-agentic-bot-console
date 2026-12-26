/*
 * quota-strip.js — แถบโควตาปัจจุบัน
 * แสดงสถานะ ready / high / reserve (สำรองผู้ประสาน — ห้ามคนทำ) / stop (หยุดรอรีเซ็ต)
 * และหน้าต่างเดือน (monthly) สำหรับค่ายที่มี
 */
(function (global) {
  'use strict';

  var PROVIDER_LABELS = {
    claude: 'Claude',
    codex: 'Codex',
    opencodeGo: 'OpenCode Go',
    antigravity: 'Antigravity'
  };

  var POOL_LABELS = {
    flash: 'AG Gemini',
    argon: 'AG Claude/GPT'
  };

  var STATUS = {
    ready: { en: 'Ready', th: 'พร้อม', cls: 'ok' },
    high: { en: 'High', th: 'สูง', cls: 'warn' },
    reserve: { en: 'Coordinator reserve', th: 'สำรองผู้ประสาน', cls: 'warn', unit: 'reserve' },
    stop: { en: 'Stop threshold (waiting for reset)', th: 'ถึงเกณฑ์หยุด (รอรีเซ็ต)', cls: 'danger', unit: 'stop' },
    unreadable: { en: 'Unreadable', th: 'อ่านไม่ได้', cls: 'danger', unit: 'stop' }
  };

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

  function t(app, enText, thText) {
    return panelLang(app) === 'en' ? enText : thText;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function pct(window) {
    if (!window || typeof window.usedPercent !== 'number') return null;
    return Math.round(window.usedPercent * 10) / 10 + '%';
  }

  function unitName(unit) {
    if (unit.provider === 'antigravity' && unit.pool) {
      return POOL_LABELS[unit.pool] || ('AG ' + unit.pool);
    }
    return PROVIDER_LABELS[unit.provider] || unit.provider;
  }

  function windowsText(app, unit) {
    var parts = [];
    var five = pct(unit.fiveHour);
    var weekly = pct(unit.weekly);
    var monthly = pct(unit.monthly);
    if (five != null) parts.push(t(app, '5h ', '5ชม. ') + five);
    if (weekly != null) parts.push(t(app, 'week ', 'สัปดาห์ ') + weekly);
    if (monthly != null) parts.push(t(app, 'month ', 'เดือน ') + monthly);
    return parts.length ? parts.join(' | ') : t(app, 'No quota window data yet', 'ยังไม่มีข้อมูลหน้าต่างโควตา');
  }

  function render(app) {
    var quota = app.quota();
    var head = '<div class="quota-inner">';
    if (!quota) {
      return '<div class="quota-inner"><span class="quota-empty">' + t(app, 'No quota data yet', 'ยังไม่มีข้อมูลโควตา') + '</span></div>';
    }
    var units = quota.units || [];
    var status = quota.source === 'unavailable' ? 'danger' : (quota.stale ? 'warn' : 'ok');
    var sourceLabel = quota.source === 'sunday-file'
      ? t(app, 'Sunday', 'ซันเดย์')
      : quota.source === 'orca-cli'
        ? 'Orca CLI'
        : t(app, 'Unavailable', 'ไม่พร้อม');
    var headHtml = '<div class="quota-head" style="flex:1 0 100%">' +
      '<span class="pill ' + status + '">' + t(app, 'Quota', 'โควตา') + ' · ' + esc(sourceLabel) + '</span>' +
      '<span class="quota-empty">' + t(app, 'Updated ', 'อัปเดต ') + esc(app.formatRelative(quota.fetchedAt)) + '</span>' +
      (quota.stale ? ' <span class="pill warn">' + t(app, 'Stale data', 'ข้อมูลเก่า') + '</span>' : '') +
      '<span class="spacer"></span>' +
      '<button type="button" class="ghost small" data-quota-refresh>↻ ' + t(app, 'Refresh', 'รีเฟรช') + '</button>' +
      '</div>';

    if (!quota.thresholdsLoaded) {
      headHtml += '<div class="alert warn" style="flex:1 0 100%;margin:6px 0">' +
        t(app,
          'The Sunday quota-thresholds file could not be read — Auto-pick keeps the existing order.',
          'อ่านไฟล์เกณฑ์โควตาของซันเดย์ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม') + '</div>';
    }
    if (quota.error) {
      var errorText = quota.error;
      if (quota.errorCode === 'thresholds-unreadable') {
        errorText = t(app,
          'The Sunday quota-thresholds file could not be read — Auto-pick keeps the existing order.',
          'อ่านไฟล์เกณฑ์โควตาของซันเดย์ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม');
      } else if (quota.errorCode === 'reading-stale') {
        errorText = t(app,
          'The latest Sunday quota reading is too old and `orca account list` failed — Auto-pick keeps the existing order.',
          'ผลอ่านโควตาของซันเดย์เก่าเกินกำหนด และเรียก orca account list ไม่สำเร็จ — Auto-pick จะคงลำดับเดิม');
      }
      headHtml += '<div class="alert danger" style="flex:1 0 100%;margin:6px 0">' + esc(errorText) + '</div>';
    }
    var unitsHtml = units.length ? units.map(function (unit) {
      var meta = STATUS[unit.status] || { en: unit.status, th: unit.status, cls: '' };
      var label = t(app, meta.en, meta.th);
      var title = unit.status === 'reserve'
        ? t(app,
          'Coordinator reserve (workers/reviewers must not use it; the coordinator may continue)',
          'สำรองผู้ประสาน (คนทำ/คนตรวจห้ามใช้ · ผู้ประสานทำงานต่อได้)')
        : label;
      var note = unit.status === 'reserve'
        ? '<div class="quota-note">' + t(app,
          'Workers/reviewers must not use it; the coordinator continues',
          'คนทำ/คนตรวจห้ามใช้ · ผู้ประสานทำงานต่อได้') + '</div>'
        : '';
      return '<div class="quota-unit ' + esc(meta.unit || unit.status || '') + '">' +
        '<div class="unit-head"><span class="unit-name">' + esc(unitName(unit)) + '</span>' +
        '<span class="pill ' + esc(meta.cls) + '" title="' + esc(title) + '">' + esc(label) + '</span></div>' +
        '<div class="windows">' + esc(windowsText(app, unit)) + '</div>' +
        note +
        '</div>';
    }).join('') : '<span class="quota-empty">' + t(app, 'No provider quota data yet', 'ยังไม่มีข้อมูลค่ายในโควตา') + '</span>';

    return head + headHtml + unitsHtml + '</div>';
  }

  function bind(root, app) {
    root.onclick = function (event) {
      var button = event.target.closest('[data-quota-refresh]');
      if (!button) return;
      app.refreshQuota(button);
    };
  }

  global.OrcaQuotaStrip = { render: render, bind: bind };
})(typeof window !== 'undefined' ? window : globalThis);

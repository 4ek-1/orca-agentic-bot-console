/*
 * settings-panel.js — แท็บ "การตั้งค่า"
 * 1) แหล่งข้อมูลซันเดย์ & ค่ายผู้ประสาน
 * 2) ช่องทางเข้าถึงระยะไกล 4 โหมด (แก้ได้เฉพาะบนคอมหลัก) + ลิงก์/QR
 * 3) จับคู่มือถือ & รายชื่ออุปกรณ์ + เพิกถอนสิทธิ์
 * 4) โปรแกรม Windows (เฉพาะเมื่อเปิดผ่านแอปเดสก์ท็อป)
 * 5) ความปลอดภัย & สำรองข้อมูล
 */
(function (global) {
  'use strict';

  // Phone use is on hold until the Android app: while no door is open and no phone is paired,
  // the two phone sections become one note. OrcaSettingsPanel.phoneOnHold = false brings them back;
  // it only changes what is shown, the server decides what is allowed.
  var MODE_ORDER = ['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel', 'off'];
  var MODE_META = {
    'tailscale-funnel': {
      title: 'Tailscale Funnel',
      badge: 'ค่าเริ่มต้น · แนะนำ',
      desc: 'ฟรี · มือถือไม่ต้องลงแอป · TLS จบที่คอม (ลิงก์สาธารณะ ป้องกันด้วยระบบล็อกอิน + จับคู่ + rate limit/lockout)',
      en: {
        badge: 'Default · recommended',
        desc: 'Free · no mobile app needed · TLS terminates on this PC (public link protected by login + pairing + rate limit/lockout)'
      }
    },
    'tailscale-serve': {
      title: 'Tailscale ส่วนตัว (Serve)',
      badge: '',
      desc: 'ปลอดภัยสูงสุด ปิดจากสาธารณะ 100% · มือถือต้องลงแอป Tailscale',
      en: {
        title: 'Tailscale private (Serve)',
        desc: 'Highest privacy · 100% off the public internet · the phone needs the Tailscale app'
      }
    },
    'cloudflare-tunnel': {
      title: 'Cloudflare Tunnel (Named + Access)',
      badge: 'ยังไม่พร้อมใช้',
      desc: 'ต้องมีโดเมนส่วนตัว (~$11/ปี) + ลง cloudflared',
      en: {
        badge: 'Not ready',
        desc: 'Needs a private domain (~$11/year) + cloudflared installed'
      }
    },
    off: {
      title: 'ปิด (เฉพาะคอมหลัก)',
      badge: '',
      desc: 'ใช้งานเฉพาะบนเครื่องคอมหลักนี้ (127.0.0.1)',
      en: {
        title: 'Off (owner PC only)',
        desc: 'Use this owner PC only (127.0.0.1)'
      }
    }
  };

  function modeMeta(app, mode) {
    var meta = MODE_META[mode] || MODE_META.off;
    if (panelLang(app) !== 'en') return meta;
    return {
      title: (meta.en && meta.en.title) || meta.title,
      badge: (meta.en && meta.en.badge !== undefined) ? meta.en.badge : meta.badge,
      desc: (meta.en && meta.en.desc) || meta.desc
    };
  }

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
      var stored = global.localStorage && global.localStorage.getItem('oabc-lang');
      if (stored !== 'en' && stored !== 'th') {
        stored = global.localStorage && global.localStorage.getItem('orca-legacy-lang');
      }
      if (stored === 'en' || stored === 'th') return stored;
    } catch (error) {
      // Fall through to the Thai default.
    }
    return 'th';
  }

  function panelT(app, enText, thText) {
    return panelLang(app) === 'en' ? enText : thText;
  }

  // Unsaved quota-policy form values, kept across the re-render that a mode
  // change triggers. The draft is scoped to the persisted revision: a saved
  // policy (new revision) discards it, while a failed save keeps it.
  var quotaDraft = null;

  function quotaDraftFor(qp) {
    if (!quotaDraft) return null;
    var revision = (qp && qp.revision) || 0;
    return quotaDraft.revision === revision ? quotaDraft : null;
  }

  function captureQuotaDraft(form, revision) {
    if (!form || !form.elements) return;
    var el = form.elements;
    var previous = quotaDraft && quotaDraft.revision === revision ? quotaDraft : null;
    function value(name, fallback) {
      return el[name] && el[name].value !== undefined ? el[name].value : fallback;
    }
    function checked(name, fallback) {
      return el[name] ? !!el[name].checked : fallback;
    }
    quotaDraft = {
      revision: revision,
      reserveFiveHour: value('reserveFiveHour', previous ? previous.reserveFiveHour : ''),
      reserveWeekly: value('reserveWeekly', previous ? previous.reserveWeekly : ''),
      stopFiveHour: value('stopFiveHour', previous ? previous.stopFiveHour : ''),
      stopWeekly: value('stopWeekly', previous ? previous.stopWeekly : ''),
      stopMonthly: value('stopMonthly', previous ? previous.stopMonthly : ''),
      highFiveHour: value('highFiveHour', previous ? previous.highFiveHour : ''),
      maxCacheAgeMinutes: value('maxCacheAgeMinutes', previous ? previous.maxCacheAgeMinutes : ''),
      allowActive: checked('allowActive', previous ? previous.allowActive : true),
      allowMismatch: checked('allowMismatch', previous ? previous.allowMismatch : true),
      allowCoordinatorForWorkers: checked('allowCoordinatorForWorkers', previous ? previous.allowCoordinatorForWorkers : false),
      mode: el.quotaMode ? el.quotaMode.value : (previous ? previous.mode : 'main'),
      customBots: el.quotaCustomBots ? el.quotaCustomBots.value : (previous ? previous.customBots : '')
    };
  }

  function providerEntries(app) {
    return app.options && app.options.optionsByProvider ? app.options.optionsByProvider : {};
  }

  // P3-11/P2c: closed, server-owned public provider labels. This mirrors
  // `PUBLIC_PROVIDER_LABELS` on the server so a read-only remote Settings view
  // never shows the raw key. Unknown keys keep the opaque projection shape the
  // server already sent.
  var PUBLIC_PROVIDER_LABELS = {
    anthropic: 'Anthropic',
    antigravity: 'Antigravity',
    azure: 'Azure',
    bedrock: 'Bedrock',
    claude: 'Claude',
    codex: 'OpenAI Codex',
    deepseek: 'DeepSeek',
    default: 'Default',
    gemini: 'Gemini',
    google: 'Google',
    groq: 'Groq',
    mistral: 'Mistral',
    ollama: 'Ollama',
    openai: 'OpenAI',
    opencode: 'OpenCode',
    opencodego: 'OpenCode Go',
    openrouter: 'OpenRouter',
    xai: 'xAI'
  };

  /**
   * Readable label for the read-only coordinator row. The catalog row label is
   * already a closed server projection; a public key missing from the catalog
   * still maps through the public vocabulary. A non-public value is only ever
   * the server's opaque `provider_<sha8>` projection, rendered as
   * `Provider (provider_<sha8>)`; anything else is dropped to `Provider`.
   */
  function coordinatorReadOnlyLabel(app, key) {
    var value = typeof key === 'string' ? key.trim() : '';
    if (!value) return '—';
    var entries = providerEntries(app);
    var entry = entries[value];
    if (entry && typeof entry.label === 'string' && entry.label) return entry.label;
    var normalized = value.toLowerCase();
    if (PUBLIC_PROVIDER_LABELS[normalized]) return PUBLIC_PROVIDER_LABELS[normalized];
    if (/^provider_[a-f0-9]{8}$/i.test(value)) return 'Provider (' + value + ')';
    return 'Provider';
  }

  function coordinatorOptions(app, current) {
    var entries = providerEntries(app);
    var ids = Object.keys(entries);
    var html = ids.map(function (id) {
      return '<option value="' + esc(id) + '"' + (id === current ? ' selected' : '') + '>' +
        esc(entries[id].label || id) + '</option>';
    }).join('');
    if (current && ids.indexOf(current) === -1) {
      html += '<option value="' + esc(current) + '" selected>' + esc(current) +
        panelT(app, ' (not in list)', ' (ไม่มีในรายการ)') + '</option>';
    }
    return html;
  }

  function liveCoordinatorList(app) {
    var qp = (app.state && app.state.quotaPolicy) || {};
    var live = (app.state && app.state.coordinatorProviders) || qp.liveCoordinators || [];
    // Never substitute the options-file providers here: those are configuration
    // entries, not live Orca coordinators. An empty list means discovery could
    // not read any coordinator and must be shown as such.
    return Array.isArray(live) ? live : [];
  }

  function coordinatorChips(app) {
    var live = liveCoordinatorList(app);
    if (!live.length) {
      return '<div class="rule-form" data-live-coordinators data-live-coordinators-empty="1">' +
        '<p class="hint" data-live-coordinators-unavailable>' +
        panelT(app,
          'No live Orca coordinator data — the bot list could not be read right now. The options-file providers are not shown as a substitute.',
          'ยังไม่พบบอทผู้ประสานจาก Orca สด — อาจอ่านรายการบอทไม่ได้ในขณะนี้ (ไม่ใช้รายชื่อผู้ให้บริการจากไฟล์ตัวเลือกแทน)') +
        '</p></div>';
    }
    return '<div class="rule-form" data-live-coordinators>' + live.map(function (bot) {
      return '<span class="pill' + (bot.main ? ' primary' : '') + '" title="' + esc(bot.provider) + '">' +
        esc(bot.name || bot.id) + (bot.main ? panelT(app, ' · Main coordinator', ' · ผู้ประสานหลัก') : '') + '</span>';
    }).join('') + '</div>' +
      '<p class="hint">' + panelT(app,
        'This list comes live from Orca — the main coordinator is the bot bound to the current coordinatorProvider. The reserve mode is set in the quota policy.',
        'รายชื่อนี้มาจาก Orca สด — ผู้ประสานหลักเลือกได้ด้านล่าง และโหมดสำรองโควตากำหนดในนโยบายโควตา') + '</p>';
  }

  function quotaNumberField(label, name, value, min, max) {
    return '<label class="field"><span>' + esc(label) + '</span>' +
      '<input type="number" name="' + esc(name) + '" min="' + min + '" max="' + max + '" step="1" value="' +
      esc(value) + '"></label>';
  }

  function quotaPolicyCard(app) {
    var qp = (app.state && app.state.quotaPolicy) || null;
    var quota = (app.state && app.state.quota) || {};
    var policy = qp && qp.policy;
    var defaultPolicy = {
      schemaVersion: 1,
      defaults: { reserve: { fiveHour: 65, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      overrides: {},
      reserveFor: { mode: 'main', bots: [] },
      unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false },
      maxCacheAgeMinutes: 15,
      zeroPercentWithoutResetIsUnknown: true,
      highFiveHour: 50
    };
    var p = policy || defaultPolicy;
    var draft = quotaDraftFor(qp);
    function draftNumber(name, fallback) {
      return draft && draft[name] !== '' && draft[name] != null ? draft[name] : fallback;
    }
    var mode = draft ? draft.mode : ((p.reserveFor && p.reserveFor.mode) || 'main');
    var unknown = draft
      ? {
        allowActive: draft.allowActive,
        allowMismatch: draft.allowMismatch,
        allowCoordinatorForWorkers: draft.allowCoordinatorForWorkers
      }
      : (p.unknown || defaultPolicy.unknown);
    var customBotsValue = draft ? draft.customBots : (p.reserveFor.bots || []).join(',');
    var staleness = quota && quota.cacheAgeMinutes != null
      ? panelT(app,
        'Latest reading ' + quota.cacheAgeMinutes.toFixed(1) + ' min old / max ' + (quota.maxCacheAgeMinutes || '—') + ' min',
        'อายุผลอ่านล่าสุด ' + quota.cacheAgeMinutes.toFixed(1) + ' นาที / สูงสุด ' + (quota.maxCacheAgeMinutes || '—') + ' นาที')
      : panelT(app, 'No quota reading age yet', 'ยังไม่มีข้อมูลอายุผลอ่านโควตา');
    var stale = !!(quota && (quota.stale || quota.latestReadingStale));
    var corrupt = !!(qp && qp.corrupt);
    var advanced = mode === 'custom'
      ? '<label class="field wide"><span>' +
        panelT(app, 'Reserve bots (comma separated — at least 1)', 'บอทที่ใช้สำรอง (คั่นด้วย comma — ต้องมีอย่างน้อย 1)') +
        '</span><input name="quotaCustomBots" dir="ltr" value="' + esc(customBotsValue) + '"></label>'
      : '';
    return '<div class="card settings-section" data-quota-policy>' +
      '<div class="card-head"><h2>' + panelT(app, 'Quota policy (quota-policy.json)', 'นโยบายโควตา (quota-policy.json)') + '</h2>' +
      '<span class="pill' + (stale ? ' warn' : ' ok') + '" data-quota-stale="' + (stale ? '1' : '0') + '">' +
      esc(staleness) + '</span></div>' +
      (corrupt ? '<div class="alert warn" role="alert">' +
        panelT(app, 'The quota policy file is corrupt or unreadable (', 'ไฟล์นโยบายโควตาเสียหายหรืออ่านไม่ได้ (') +
        esc(qp.error || 'unknown') + panelT(app, ') — editing stays disabled until it is recovered.', ') — แก้ไขไม่ได้จนกว่าจะกู้คืน') + '</div>' : '') +
      '<p class="hint">' +
      panelT(app,
        'The thresholds below drive Auto-pick and the real quota evaluation (replacing the old fixed thresholds). This is the only file OABC may write.',
        'ตัวเลขเกณฑ์ด้านล่างถูกใช้โดย Auto-pick และการประเมินโควตาจริง (แทนเกณฑ์คงที่เดิม) เฉพาะไฟล์นี้เท่านั้นที่ OABC เขียนได้') +
      '</p>' +
      '<form data-quota-policy-form novalidate>' +
      '<div class="settings-grid">' +
      quotaNumberField(panelT(app, 'Reserve · 5 hours (%)', 'Reserve · 5 ชั่วโมง (%)'), 'reserveFiveHour', draftNumber('reserveFiveHour', p.defaults.reserve.fiveHour), 0, 100) +
      quotaNumberField(panelT(app, 'Reserve · weekly (%)', 'Reserve · สัปดาห์ (%)'), 'reserveWeekly', draftNumber('reserveWeekly', p.defaults.reserve.weekly), 0, 100) +
      quotaNumberField(panelT(app, 'Stop · 5 hours (%)', 'Stop · 5 ชั่วโมง (%)'), 'stopFiveHour', draftNumber('stopFiveHour', p.defaults.stop.fiveHour), 0, 100) +
      quotaNumberField(panelT(app, 'Stop · weekly (%)', 'Stop · สัปดาห์ (%)'), 'stopWeekly', draftNumber('stopWeekly', p.defaults.stop.weekly), 0, 100) +
      quotaNumberField(panelT(app, 'Stop · monthly (%)', 'Stop · เดือน (%)'), 'stopMonthly', draftNumber('stopMonthly', p.defaults.stop.monthly), 0, 100) +
      quotaNumberField(panelT(app, 'High 5-hour (%)', 'High 5 ชั่วโมง (%)'), 'highFiveHour', draftNumber('highFiveHour', p.highFiveHour), 0, 100) +
      quotaNumberField(panelT(app, 'Max cache age (minutes)', 'อายุแคชสูงสุด (นาที)'), 'maxCacheAgeMinutes', draftNumber('maxCacheAgeMinutes', p.maxCacheAgeMinutes), 1, 1440) +
      '<label class="field"><span>' + panelT(app, 'Reserve scope (reserveFor)', 'ขอบเขตสำรองโควตา (reserveFor)') + '</span><select name="quotaMode" data-quota-mode>' +
      '<option value="main"' + (mode === 'main' ? ' selected' : '') + '>' + panelT(app, 'Main coordinator only (default)', 'ผู้ประสานหลักเท่านั้น (ค่าเริ่มต้น)') + '</option>' +
      '<option value="allCoordinators"' + (mode === 'allCoordinators' ? ' selected' : '') + '>' + panelT(app, 'All coordinators (advanced)', 'ผู้ประสานทุกตัว (ขั้นสูง)') + '</option>' +
      '<option value="custom"' + (mode === 'custom' ? ' selected' : '') + '>' + panelT(app, 'Choose bots yourself (advanced)', 'เลือกบอทเอง (ขั้นสูง)') + '</option>' +
      '</select></label>' +
      '</div>' +
      '<div class="settings-grid" data-quota-advanced>' +
      '<label class="check"><input type="checkbox" name="allowActive"' + (unknown.allowActive ? ' checked' : '') + '>' +
      '<span>' + panelT(app,
        'Rule 2.1: an Active provider with unreadable quota stays allowed in profile order with a warning',
        'กฎ 2.1: ค่ายที่ Active แต่อ่านโควตาไม่ได้ = ใช้ได้ คงลำดับเดิม + ป้ายเตือน') + '</span></label>' +
      '<label class="check"><input type="checkbox" name="allowMismatch"' + (unknown.allowMismatch ? ' checked' : '') + '>' +
      '<span>' + panelT(app,
        'Rule 2.2: an account mismatch stays allowed in profile order with a warning',
        'กฎ 2.2: บัญชีไม่ตรง = ใช้ได้ตามลำดับเดิม + ป้ายเตือน') + '</span></label>' +
      '<label class="check"><input type="checkbox" name="allowCoordinatorForWorkers"' + (unknown.allowCoordinatorForWorkers ? ' checked' : '') + '>' +
      '<span>' + panelT(app,
        'Rule 2.3: let workers/reviewers use a coordinator provider whose quota is unreadable',
        'กฎ 2.3: อนุญาตให้คนทำ/คนตรวจใช้ค่ายผู้ประสานที่อ่านโควตาไม่ได้') + '</span></label>' +
      '</div>' +
      advanced +
      '<p class="hint">' + panelT(app,
        'Rules 2.1–2.3 can be switched here (Grill Me 2.4) — by default workers/reviewers avoid an unreadable coordinator provider first (2.3 off).',
        'กฎ 2.1–2.3 เปิด/ปิดได้ที่นี่ (Grill Me 2.4) — ค่าเริ่มต้นคือคนทำ/คนตรวจเลี่ยงค่ายผู้ประสานที่อ่านไม่ได้ก่อน (2.3 ปิด)') + '</p>' +
      '<label class="field"><span>' + panelT(app, 'Owner password to confirm the save', 'ยืนยันรหัสผ่านเจ้าของเครื่องเพื่อบันทึก') + '</span>' +
      '<input type="password" name="currentPassword" autocomplete="current-password"></label>' +
      '<p class="form-error hidden" data-save-error role="alert"></p>' +
      '<div class="form-actions"><button type="submit" class="primary" data-save-quota-policy' + (corrupt ? ' disabled' : '') + '>' +
      panelT(app, 'Save quota policy', 'บันทึกนโยบายโควตา') + '</button>' +
      '<span class="hint">revision ' + esc((qp && qp.revision) || 0) + '</span></div>' +
      '</form></div>';
  }

  function modeOption(status, mode) {
    var options = (status && status.options) || [];
    for (var i = 0; i < options.length; i++) if (options[i].mode === mode) return options[i];
    return null;
  }

  function modeAvailable(mode, option, status) {
    if (mode === 'off') return true;
    if (option && typeof option.available === 'boolean') return option.available;
    if (mode === 'cloudflare-tunnel') return !!(status && status.cloudflare && status.cloudflare.configured);
    return true;
  }

  function modeUrl(mode, option, status) {
    if (option && option.url) return option.url;
    if (status && status.mode === mode && status.activeUrl) return status.activeUrl;
    return '';
  }

  var CLOUDFLARE_STEPS = {
    th: [
      'ซื้อ/เชื่อมโดเมนส่วนตัวกับ Cloudflare (~$11/ปี)',
      'ติดตั้ง cloudflared บนเครื่องคอมหลัก',
      'สร้าง Named Tunnel (ไม่ใช้ Quick Tunnel ลิงก์สุ่ม) และผูก hostname',
      'เปิด Protect with Access ใน cloudflared ให้ตรวจ JWT ของแอป แล้วบังคับ HTTPS ที่ Cloudflare',
      'กลับมากด “ตรวจสถานะ” แล้วจึงเลือกโหมดนี้'
    ],
    en: [
      'Buy/connect a private domain to Cloudflare (~$11/year)',
      'Install cloudflared on the owner PC',
      'Create a Named Tunnel (never a random Quick Tunnel) and bind the hostname',
      'Enable Protect with Access in cloudflared so the app JWT is verified, then force HTTPS at Cloudflare',
      'Come back, check the status, then select this mode'
    ]
  };

  function modeCards(app, status, selected) {
    var canManage = app.canManage();
    var lang = panelLang(app) === 'en' ? 'en' : 'th';
    return MODE_ORDER.map(function (mode) {
      var meta = modeMeta(app, mode);
      var option = modeOption(status, mode);
      var available = modeAvailable(mode, option, status);
      var url = modeUrl(mode, option, status);
      var selectedMode = selected === mode;
      var disabled = !canManage || !available;
      var reason = option && (lang === 'en'
        ? (option.reasonEn || option.reason)
        : (option.reasonTh || option.reason));
      // The server always sends arrays, but a malformed/older payload must
      // never make the whole Settings page throw (steps.map is not a function).
      var asArray = function (value) { return Array.isArray(value) ? value : []; };
      var primarySteps = asArray(lang === 'en' ? option && option.setupStepsEn : option && option.setupStepsTh);
      var steps = primarySteps.length ? primarySteps : asArray(option && option.setupSteps);
      if (!steps.length && mode === 'cloudflare-tunnel' && !available) steps = CLOUDFLARE_STEPS[lang];
      var body = '<label class="mode-card' + (selectedMode ? ' selected' : '') + (available ? '' : ' disabled') + '">' +
        '<input type="radio" name="remoteMode" value="' + esc(mode) + '" data-mode' +
        (selectedMode ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
        '<span><span class="mode-title">' + esc(meta.title) +
        (mode === 'tailscale-funnel' ? ' <span class="pill primary">' + esc(meta.badge) + '</span>' : '') +
        (mode === 'cloudflare-tunnel' && !available ? ' <span class="pill warn">' + esc(meta.badge) + '</span>' : '') +
        (mode === status.mode ? ' <span class="pill ok">' + panelT(app, 'Active', 'เปิดอยู่') + '</span>' : '') +
        '</span><span class="mode-desc">' + esc(meta.desc) + '</span>' +
        (url ? '<span class="hint mono">' + esc(url) + '</span>' : '') +
        (mode === 'off' ? '<span class="hint">127.0.0.1:' + esc(status.port || '') + '</span>' : '') +
        (reason ? '<span class="mode-reason">' + esc(reason) + '</span>' : '') +
        (steps.length
          ? '<details><summary>' + panelT(app, 'View setup steps', 'ดูขั้นตอนตั้งค่า') + '</summary><ol>' + steps.map(function (step) {
            return '<li>' + esc(step) + '</li>';
          }).join('') + '</ol></details>'
          : '') +
        '</span></label>';
      return body;
    }).join('');
  }

  function remoteFailureBox(app, status) {
    var failure = app.remoteError;
    if (!failure) return '';
    if (failure.mode !== 'tailscale-funnel' && failure.mode !== 'tailscale-serve') return '';
    var tailscale = (status && status.tailscale) || {};
    // กรณี logged out มีกล่องขั้นตอนด้านล่างอยู่แล้ว
    if (tailscale.loggedIn === false) return '';
    var title = failure.mode === 'tailscale-funnel'
      ? panelT(app, 'Could not enable Tailscale Funnel', 'เปิด Tailscale Funnel ไม่สำเร็จ')
      : panelT(app, 'Could not enable Tailscale private (Serve)', 'เปิด Tailscale ส่วนตัว (Serve) ไม่สำเร็จ');
    var steps = failure.mode === 'tailscale-funnel'
      ? (panelLang(app) === 'en'
        ? [
          'Open the Tailscale Admin Console and go to Access Controls (ACL): https://login.tailscale.com/admin/acls',
          'Allow Funnel for this machine in nodeAttrs (add the “funnel” attribute to the machine or tag you use)',
          'Enable MagicDNS and HTTPS Certificates for this tailnet',
          'Confirm the owner PC is signed in to Tailscale, then click “Check status”',
          'Come back and click “Save and switch mode” again'
        ]
        : [
          'เปิด Tailscale Admin Console แล้วไปที่ Access Controls (ACL): https://login.tailscale.com/admin/acls',
          'อนุญาต Funnel ให้เครื่องนี้ใน nodeAttrs (เพิ่ม attr “funnel” ให้เครื่องหรือ tag ที่ใช้)',
          'เปิด MagicDNS และ HTTPS Certificates ของ tailnet นี้',
          'ตรวจว่าคอมหลักล็อกอิน Tailscale อยู่ จากนั้นกด “ตรวจสถานะ”',
          'กลับมากด “บันทึกและสลับโหมด” อีกครั้ง'
        ])
      : (panelLang(app) === 'en'
        ? [
          'Confirm the Tailscale app on the owner PC is signed in to your account',
          'Enable MagicDNS and HTTPS Certificates for this tailnet',
          'Check this device’s tailnet access in the Tailscale Admin Console',
          'Click “Check status”, then select this mode again'
        ]
        : [
          'ตรวจว่าโปรแกรม Tailscale บนคอมหลักล็อกอินบัญชีของคุณอยู่',
          'เปิด MagicDNS และ HTTPS Certificates ของ tailnet นี้',
          'ตรวจสิทธิ์การเข้าถึง tailnet ของอุปกรณ์นี้ใน Tailscale Admin Console',
          'กด “ตรวจสถานะ” แล้วกลับมาเลือกโหมดนี้ใหม่'
        ]);
    return '<div class="steps" role="alert">' +
      '<strong>' + esc(title) + '</strong>' +
      '<p>' + esc(failure.message) + '</p>' +
      '<ol>' + steps.map(function (step) { return '<li>' + esc(step) + '</li>'; }).join('') + '</ol>' +
      '</div>';
  }

  function remoteSection(app, status) {
    var canManage = app.canManage();
    var selected = app.ui.selectedMode || (status && status.mode) || 'off';
    var activeUrl = status && status.activeUrl;
    var activeMode = (status && status.mode) || 'off';
    var activeMeta = modeMeta(app, activeMode);
    var tailscale = (status && status.tailscale) || {};
    var qr = activeUrl
      ? '<div class="qr-box">' + global.OrcaQR.toSvg(activeUrl, { size: 168, label: panelT(app, 'Remote access link QR', 'QR ลิงก์เข้าถึงระยะไกล') }) + '</div>'
      : '<div class="qr-box empty">' + panelT(app, 'No active link yet', 'ยังไม่มีลิงก์ที่ใช้งาน') + '<br>(' + panelT(app, 'current mode: ', 'โหมดปัจจุบัน: ') + esc(activeMeta.title) + ')</div>';

    return '<section class="settings-section" aria-labelledby="remoteTitle">' +
      '<div class="card-head"><h2 id="remoteTitle">' + panelT(app, '2. Remote access from a phone', '2. ช่องทางเข้าถึงจากมือถือระยะไกล') + '</h2>' +
      '<span class="pill">' + panelT(app, 'always bound to 127.0.0.1', 'bind 127.0.0.1 เสมอ') + '</span></div>' +
      '<p class="hint">' + panelT(app,
        'Choose how to connect · enabling, disabling or changing remote access is owner-PC only',
        'เลือกช่องทางที่ต้องการ · เปิด/ปิดหรือเปลี่ยนโหมดการเข้าถึงระยะไกลได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</p>' +

      (canManage ? '' : '<div class="readonly-note">' + panelT(app,
        'For safety, mobile pairing codes and remote access changes can be created on the owner PC only.',
        'เพื่อความปลอดภัย การสร้างรหัสจับคู่มือถือและการเปิด/ปิดช่องทางระยะไกลทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</div>') +

      '<div class="mode-list" role="radiogroup" aria-label="' + panelT(app, 'Remote access modes', 'ช่องทางเข้าถึงระยะไกล') + '">' + modeCards(app, status, selected) + '</div>' +
      remoteFailureBox(app, status) +

      (canManage
        ? '<div class="form-actions">' +
          '<button type="button" class="primary" data-save-mode' + (selected === activeMode ? ' disabled' : '') + '>' + panelT(app, 'Save and switch mode', 'บันทึกและสลับโหมด') + '</button>' +
          '<button type="button" class="ghost" data-refresh-remote>↻ ' + panelT(app, 'Check status', 'ตรวจสถานะ') + '</button>' +
          '</div>'
        : '<div class="form-actions"><button type="button" class="ghost" data-refresh-remote>↻ ' + panelT(app, 'Check status', 'ตรวจสถานะ') + '</button></div>') +

      '<div class="remote-result">' + qr +
      '<div class="remote-info">' +
      '<div class="hint">' + panelT(app, 'Link for the active mode (', 'ลิงก์ของโหมดที่เปิดอยู่ (') + esc(activeMeta.title) + '):</div>' +
      (activeUrl
        ? '<div class="link-box"><span class="link-value">' + esc(activeUrl) + '</span>' +
          '<button type="button" class="ghost small" data-copy-value="' + esc(activeUrl) + '">' + panelT(app, 'Copy link', 'คัดลอกลิงก์') + '</button></div>' +
          '<p class="faint">• ' + panelT(app, 'The QR is generated locally; no data is sent and no CDN is used.', 'สร้าง QR ในเครื่อง ไม่ส่งข้อมูลออก ไม่ใช้ CDN') + '</p>'
        : '<p class="hint">' + (activeMode === 'off'
          ? panelT(app,
            'The current mode is off — enable Tailscale Funnel or Serve so a phone outside the home can connect.',
            'โหมดปัจจุบันปิดอยู่ — เปิด Tailscale Funnel หรือ Serve เพื่อให้มือถือจากนอกบ้านเชื่อมต่อได้')
          : panelT(app,
            'There is no link for this mode yet — click “Check status” again.',
            'ยังไม่มีลิงก์สำหรับโหมดนี้ — กด “ตรวจสถานะ” อีกครั้ง')) + '</p>') +
      (tailscale.installed && !tailscale.loggedIn
        ? '<div class="steps"><strong>' + panelT(app, 'Tailscale is installed but not signed in', 'Tailscale ติดตั้งแล้วแต่ยังไม่ได้ล็อกอิน') + '</strong>' +
          '<ol>' +
          '<li>' + panelT(app, 'Open Tailscale from the System Tray to sign in to your account', 'กดเปิด Tailscale ที่ System Tray เพื่อล็อกอินบัญชีของคุณ') + '</li>' +
          '<li>' + panelT(app, 'Enable MagicDNS in the Tailscale Admin Console', 'เปิด MagicDNS ใน Tailscale Admin Console') + '</li>' +
          '<li>' + panelT(app, 'Enable HTTPS Certificates', 'เปิด HTTPS Certificates') + '</li>' +
          '<li>' + panelT(app, 'Enable Funnel in the Tailscale ACL', 'เปิด Funnel ใน Tailscale ACL') + '</li>' +
          '<li>' + panelT(app, 'Come back and click “Check status” again', 'กลับมากด “ตรวจสถานะ” อีกครั้ง') + '</li>' +
          '</ol></div>'
        : '') +
      '</div></div>' +
      '</section>';
  }

  function phoneOnHold(app, status) {
    var doors = (status && status.mismatchDoors && status.mismatchDoors.unexpected) || [];
    return global.OrcaSettingsPanel.phoneOnHold && app.canManage() && ((status && status.mode) || 'off') === 'off' &&
      !(Array.isArray(doors) && doors.length) && !app.remoteError && !app.devices().length;
  }

  function holdSection(app) {
    return '<section class="settings-section" aria-labelledby="remoteTitle">' +
      '<div class="card-head"><h2 id="remoteTitle">' + panelT(app, '2. Phone', '2. มือถือ') + '</h2></div>' +
      '<p class="hint" data-phone-on-hold>' + panelT(app,
        'On hold until the Android app. For now, use the console on this PC.',
        'พักไว้ รอแอป Android ตอนนี้ใช้บนคอมเครื่องนี้') + '</p></section>';
  }

  function devicesSection(app) {
    var canManage = app.canManage();
    var devices = app.devices();
    var list = devices.length
      ? '<ul class="device-list">' + devices.map(function (device) {
        return '<li>' +
          '<div><div class="device-name">' + esc(device.name || panelT(app, 'Unnamed device', 'อุปกรณ์ไม่มีชื่อ')) +
          (device.isCurrent ? ' <span class="pill ok">(' + panelT(app, 'this device', 'เครื่องนี้') + ')</span>' : '') + '</div>' +
          '<div class="device-meta">' + panelT(app, 'Last used: ', 'ใช้งานล่าสุด: ') + esc(app.formatRelative(device.lastUsedAt)) + '</div></div>' +
          '<div class="spacer"></div>' +
          (canManage || device.isCurrent
            ? '<button type="button" class="danger quiet small" data-revoke-device="' + esc(device.id) + '">' + panelT(app, 'Revoke', 'เพิกถอนสิทธิ์') + '</button>'
            : '') +
          '</li>';
      }).join('') + '</ul>'
      : '<p class="empty">' + panelT(app, 'No paired devices yet', 'ยังไม่มีอุปกรณ์ที่จับคู่ไว้') + '</p>';

    return '<section class="settings-section" aria-labelledby="pairTitle">' +
      '<div class="card-head"><h2 id="pairTitle">' + panelT(app, '3. Mobile pairing & connected devices', '3. การจับคู่มือถือ & อุปกรณ์ที่เชื่อมต่อไว้') + '</h2>' +
      '<button type="button" class="ghost small" data-refresh-devices>↻ ' + panelT(app, 'Refresh list', 'รีเฟรชรายชื่อ') + '</button></div>' +
      '<p class="hint">' + panelT(app, 'Pair a phone the Orca way (scan a QR or paste a code; no password typing).', 'จับคู่มือถือแบบ Orca (สแกน QR หรือวางรหัส ไม่ต้องพิมพ์รหัสผ่าน)') + '</p>' +
      '<div class="form-actions">' +
      '<button type="button" class="primary" data-open-pairing' + (canManage ? '' : ' disabled') + '>+ ' + panelT(app, 'Pair a phone', 'จับคู่มือถือ') +
      (canManage ? panelT(app, ' (owner PC only)', ' (เฉพาะบนคอมหลัก)') : '') + '</button>' +
      (canManage ? '' : '<span class="hint">' + panelT(app, 'Available on the owner PC only', 'เปิดได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</span>') +
      '</div>' +
      '<h3 style="margin-top:16px">' + panelT(app, 'Paired devices (', 'อุปกรณ์ที่จับคู่แล้ว (') + devices.length + panelT(app, ')', ' เครื่อง)') + '</h3>' +
      list +
      (canManage && devices.length
        ? '<div class="form-actions"><button type="button" class="danger quiet" data-revoke-all>' + panelT(app, 'Revoke all paired devices', 'เพิกถอนอุปกรณ์ที่จับคู่ทั้งหมด') + '</button></div>'
        : '') +
      '</section>';
  }

  function windowsSection(app) {
    if (!app.isDesktop()) return '';
    var desktop = app.desktopSettings();
    var dataDir = (app.state && app.state.dataDir) || (app.health && app.health.dataDir) || '%USERPROFILE%\\.orca\\console-data';
    return '<section class="settings-section" aria-labelledby="winTitle">' +
      '<div class="card-head"><h2 id="winTitle">' + panelT(app, '4. Windows app', '4. โปรแกรม Windows') + '</h2></div>' +
      '<div class="card panel sub">' +
      '<div class="inline-fields">' +
      '<div class="field"><span>' + panelT(app, 'Current version', 'เวอร์ชันปัจจุบัน') + '</span><div>' + esc(app.desktopVersion()) + '</div></div>' +
      '<button type="button" class="ghost small" data-check-updates>' + panelT(app, 'Check for updates', 'ตรวจหาอัปเดต') + '</button>' +
      '</div>' +
      '<label class="check"><input type="checkbox" data-desktop-autostart' + (desktop.autoStart ? ' checked' : '') + '>' +
      '<span>' + panelT(app, 'Start automatically with Windows (minimize to the System Tray)', 'เปิดอัตโนมัติพร้อม Windows (พับลง System Tray)') + '</span></label>' +
      '<div class="inline-fields">' +
      '<div class="field" style="flex:1"><span>' + panelT(app, 'Data folder location', 'ตำแหน่งโฟลเดอร์ข้อมูล') + '</span><code dir="ltr">' + esc(dataDir) + '</code></div>' +
      '<button type="button" class="ghost small" data-open-data-dir>' + panelT(app, 'Open folder', 'เปิดโฟลเดอร์') + '</button>' +
      '</div></div></section>';
  }

  function pcPasswordRequired(app) {
    var settings = (app.state && app.state.settings) || {};
    return !(settings.auth && settings.auth.requirePasswordOnPc === false);
  }

  function securitySection(app) {
    var canManage = app.canManage();
    var requireOnPc = pcPasswordRequired(app);
    var hasPassword = !(app.auth && app.auth.hasPassword === false);
    var policyControl = '<label class="check">' +
      '<input type="checkbox" data-pc-password-policy' +
      (requireOnPc ? ' checked' : '') + (canManage ? '' : ' disabled') + '>' +
      '<span>' + panelT(app, 'Require a password when opened on the owner PC', 'ต้องใช้รหัสผ่านเมื่อเปิดบนเครื่องคอมหลัก') +
      (canManage ? '' : panelT(app, ' (owner PC only)', ' (ปรับได้เฉพาะบนเครื่องคอมหลัก)')) +
      '<br><span class="hint">' + panelT(app,
        'When off, the owner PC opens automatically (phone and remote access still always require authentication); turning it off needs the current password.',
        'เมื่อปิด คอมหลักเข้าได้อัตโนมัติ (การเข้าจากมือถือและช่องทางระยะไกลยังบังคับยืนยันตัวตนเสมอ); การปิดต้องกรอกรหัสผ่านปัจจุบันยืนยัน') + '</span></span></label>';
    var missingPasswordBanner = canManage && !hasPassword
      ? '<div class="alert" role="status">' + panelT(app,
        'No backup password is set — an unpaired phone cannot sign in with a password until you set one. ',
        'ยังไม่ได้ตั้งรหัสผ่านสำรอง — มือถือที่ยังไม่ได้จับคู่จะล็อกอินด้วยรหัสผ่านไม่ได้จนกว่าจะตั้งรหัสผ่าน ') +
        '<button type="button" class="primary small" data-setup-backup-password style="margin-left:8px">' + panelT(app, 'Set a backup password', 'ตั้งรหัสผ่านสำรอง') + '</button></div>'
      : '';

    return '<section class="settings-section" aria-labelledby="secTitle">' +
      '<div class="card-head"><h2 id="secTitle">' + panelT(app, '5. Security & backup', '5. ความปลอดภัย & การสำรองข้อมูล') + '</h2></div>' +
      policyControl +
      missingPasswordBanner +
      '<div class="form-actions">' +
      '<button type="button" class="ghost" data-change-password>' + panelT(app, 'Change password', 'เปลี่ยนรหัสผ่าน') + '</button>' +
      '<button type="button" class="ghost" data-logout-password-sessions>' + panelT(app, 'Sign out every password session', 'ออกจากระบบทุกเซสชันรหัสผ่าน') + '</button>' +
      '</div>' +
      '<p class="hint">' + panelT(app,
        'Forgot the password? Reset it on the owner PC through the System Tray menu “Reset password…” (or stop the server and run <code>npm run reset-password</code> in a terminal).',
        'ลืมรหัสผ่าน? รีเซ็ตได้เฉพาะที่เครื่องคอมหลักผ่านเมนู System Tray “รีเซ็ตรหัสผ่าน…” (หรือหยุดเซิร์ฟเวอร์ก่อนแล้วรัน <code>npm run reset-password</code> ใน Terminal)') + '</p>' +
      '<div class="form-actions">' +
      '<button type="button" class="ghost" data-export-backup>' + panelT(app, 'Export backup (.json)', 'ส่งออกข้อมูลสำรอง (.json)') + '</button>' +
      '<button type="button" class="ghost" data-import-backup>' + panelT(app, 'Import backup', 'นำเข้าข้อมูลสำรอง') + '</button>' +
      '<input type="file" accept="application/json,.json" class="hidden" data-backup-file>' +
      '</div>' +
      '<p class="faint">' + panelT(app,
        'Backup files never include device passes (devices.json), sessions (sessions.json) or the security audit log (security-audit.jsonl).',
        'ไฟล์สำรองไม่รวมรหัสอุปกรณ์ (devices.json), เซสชัน (sessions.json) และบันทึกความปลอดภัย (security-audit.jsonl)') + '</p>' +
      '</section>';
  }

  // Section headings are written as "N. title"; renumber them by visible order so the
  // web build (no desktop-only "Windows" section) shows 1..N without a gap.
  function numberSections(html) {
    var n = 0;
    return html.replace(/(<h2[^>]*>)\d+\. /g, function (match, open) { n += 1; return open + n + '. '; });
  }

  function render(app) {
    var settings = app.state.settings || {};
    var status = app.remoteStatus();
    var providers = providerEntries(app);
    // Owner decision: the three data-source paths are editable on the PC only.
    var canEditPaths = app.canManage();
    return numberSections('<section aria-labelledby="settingsTitle">' +
      '<div class="section-title"><h2 id="settingsTitle">' + panelT(app, 'Settings', 'การตั้งค่า') + '</h2></div>' +

      '<div class="card settings-section">' +
      '<div class="card-head"><h2>' + panelT(app, '1. Data sources and coordinator', '1. แหล่งข้อมูลและผู้ประสาน') + '</h2>' +
      '<span class="hint">' + panelT(app, 'Reads only from allowed folders; UNC is rejected', 'อ่านได้เฉพาะในโฟลเดอร์ที่อนุญาต ห้าม UNC') + '</span></div>' +
      (canEditPaths ? '' : '<p class="hint">' + panelT(app, 'The three data-source files can be changed on the owner PC only.', 'ไฟล์แหล่งข้อมูลทั้งสามเปลี่ยนได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</p>') +
      '<form data-settings-form novalidate>' +
      '<div class="settings-grid">' +
      (canEditPaths ? '<label class="field wide"><span>' + panelT(app, 'Options file', 'ไฟล์รายการตัวเลือก') + '</span>' +
      '<input name="optionsPath" dir="ltr" value="' + esc(settings.optionsPath || '') + '" placeholder="%USERPROFILE%\\.orca\\bots\\sunday\\data\\departments.json"></label>' +
      '<label class="field"><span>' + panelT(app, 'Quota thresholds file', 'ไฟล์เกณฑ์โควตา') + '</span>' +
      '<input name="sundayThresholdsPath" dir="ltr" value="' + esc(settings.sundayThresholdsPath || '') + '"></label>' +
      '<label class="field"><span>' + panelT(app, 'Latest quota reading file', 'ไฟล์ผลอ่านโควตาล่าสุด') + '</span>' +
      '<input name="sundayLatestReadingPath" dir="ltr" value="' + esc(settings.sundayLatestReadingPath || '') + '"></label>' : '') +
      '<div class="field wide"><span>' + panelT(app, 'Coordinator providers (live from Orca)', 'ค่ายของผู้ประสาน (จาก Orca แบบสด)') + '</span>' + coordinatorChips(app) + '</div>' +
      '<label class="field"><span>' + panelT(app, 'Main coordinator provider', 'ผู้ประสานหลัก (main coordinator provider)') + '</span>' +
      (canEditPaths
        ? '<select name="coordinatorProvider">' + coordinatorOptions(app, settings.coordinatorProvider) + '</select>'
        : '<div class="mode-text" data-coordinator-readonly>' + esc(coordinatorReadOnlyLabel(app, settings.coordinatorProvider)) + '</div>') +
      '</label>' +
      (canEditPaths
        ? '<label class="field wide"><span>' + panelT(app,
          'Owner password — required when changing the coordinator or data-source files',
          'รหัสผ่านเจ้าของเครื่อง (Owner password) — ยืนยันเมื่อเปลี่ยนผู้ประสานหรือไฟล์แหล่งข้อมูล') + '</span>' +
          '<input type="password" name="currentPassword" autocomplete="current-password" ' +
          'placeholder="' + panelT(app, 'Owner password', 'รหัสผ่านเจ้าของเครื่อง') + '"></label>' +
          '<p class="hint">' + panelT(app,
            'Protected fields (coordinator provider and data sources) need the owner password on this PC.',
            'ฟิลด์ที่ป้องกัน (ผู้ประสานและไฟล์แหล่งข้อมูล) ต้องยืนยันรหัสผ่านเจ้าของเครื่องบนคอมหลักนี้') + '</p>'
        : '<p class="hint">' + panelT(app,
          'Protected fields are read-only from a remote device. Change the coordinator provider or data sources on the owner PC.',
          'ฟิลด์ที่ป้องกันแก้ไขได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</p>') +
      '</div>' +
      '<p class="form-error hidden" data-save-error role="alert"></p>' +
      '<div class="form-actions"><button type="submit" class="primary">' + panelT(app, 'Save settings', 'บันทึกการตั้งค่า') + '</button></div>' +
      '</form></div>' +

      (canEditPaths ? quotaPolicyCard(app) : quotaReadOnlyCard(app)) +

      (phoneOnHold(app, status)
        ? '<div class="card settings-section">' + holdSection(app) + '</div>'
        : '<div class="card settings-section">' + remoteSection(app, status) + '</div>' +
          '<div class="card settings-section">' + devicesSection(app) + '</div>') +
      (app.isDesktop() ? '<div class="card settings-section">' + windowsSection(app) + '</div>' : '') +
      '<div class="card settings-section">' + securitySection(app) + '</div>' +
      '<div class="card settings-section" data-backup-workspace>' + renderBackupWorkspace(app) + '</div>' +
      '</section>');
  }

  function openChangePassword(app) {
    // Owner decision: signing out every paired device is a PC-only action.
    var canSignOutAllDevices = !!app.isLoopbackDirect;
    var body = '<form data-change-password-form novalidate>' +
      '<label class="field"><span>รหัสผ่านปัจจุบัน</span>' +
      '<input type="password" data-current-password autocomplete="current-password" required></label>' +
      '<label class="field"><span>รหัสผ่านใหม่ (8–128 ตัวอักษร)</span>' +
      '<input type="password" data-new-password autocomplete="new-password" minlength="8" maxlength="128" required></label>' +
      '<label class="field"><span>ยืนยันรหัสผ่านใหม่</span>' +
      '<input type="password" data-confirm-password autocomplete="new-password" minlength="8" maxlength="128" required></label>' +
      (canSignOutAllDevices
        ? '<label class="check"><input type="checkbox" data-revoke-paired>' +
          '<span>ออกจากระบบทุกเครื่องที่จับคู่ไว้ด้วย<br><span class="hint">ถ้าไม่ติ๊ก มือถือที่จับคู่ไว้จะใช้งานต่อได้ตามเดิม</span></span></label>'
        : '<p class="hint">การออกจากระบบทุกเครื่องที่จับคู่ไว้ด้วยทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น ' +
          'จากมือถือคุณยังเปลี่ยนรหัสผ่านได้ แต่ต้องไม่เลือกตัวเลือกนี้</p>') +
      '<p class="form-error hidden" data-password-error></p>' +
      '</form>';

    return app.modal({
      title: 'เปลี่ยนรหัสผ่าน',
      bodyHtml: body,
      actions: [
        { label: 'ยกเลิก', value: null },
        { label: 'บันทึกรหัสผ่านใหม่', value: 'save', primary: true }
      ],
      beforeClose: function (value, root) {
        if (value !== 'save') return value;
        var form = root.querySelector('[data-change-password-form]');
        var currentPassword = form.querySelector('[data-current-password]').value;
        var newPassword = form.querySelector('[data-new-password]').value;
        var confirmPassword = form.querySelector('[data-confirm-password]').value;
        var error = root.querySelector('[data-password-error]');
        var revokePaired = form.querySelector('[data-revoke-paired]');
        function fail(message) { error.textContent = message; error.classList.remove('hidden'); return false; }
        if (!currentPassword) return fail('กรุณากรอกรหัสผ่านปัจจุบัน');
        if (newPassword.length < 8 || newPassword.length > 128) return fail('รหัสผ่านใหม่ต้องมี 8–128 ตัวอักษร');
        if (newPassword !== confirmPassword) return fail('รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน');
        return {
          currentPassword: currentPassword,
          newPassword: newPassword,
          signOutAllDevices: !!revokePaired && revokePaired.checked
        };
      }
    }).then(function (payload) {
      if (!payload) return;
      return app.changePassword(payload);
    });
  }

  function openDisablePcPassword(app) {
    var body = '<form data-pc-policy-form novalidate>' +
      '<p class="hint">การปิดการถามรหัสผ่านบนเครื่องคอมหลักช่วยให้คอมเครื่องนี้เข้าใช้งานอัตโนมัติ (มือถือและช่องทางระยะไกลยังบังคับยืนยันตัวตนเสมอ) กรุณากรอกรหัสผ่านปัจจุบันเพื่อยืนยัน</p>' +
      '<label class="field"><span>รหัสผ่านปัจจุบัน</span>' +
      '<input type="password" data-pc-policy-password autocomplete="current-password" required></label>' +
      '<p class="form-error hidden" data-pc-policy-error></p>' +
      '</form>';

    var ctx = null;
    var busy = false;
    return app.modal({
      title: 'ยืนยันการปิดรหัสผ่านบนเครื่องคอมหลัก',
      bodyHtml: body,
      actions: [
        { label: 'ยกเลิก', value: null },
        { label: 'ยืนยันปิดการถามรหัสผ่านบนคอม', value: 'confirm', primary: true }
      ],
      onMount: function (dialog, api) { ctx = api; },
      // The dialog stays open until the server accepts the password; every failure
      // (wrong password, lockout, rate limit) is shown inline and the field is cleared.
      // While the request is pending nothing can dismiss it (Cancel, X, Esc, backdrop
      // all pass through here), so a late success can never land after the dialog is gone.
      beforeClose: function (value, root) {
        if (busy) return false;
        if (value !== 'confirm') return value;
        var input = root.querySelector('[data-pc-policy-password]');
        var error = root.querySelector('[data-pc-policy-error]');
        function setBusy(on) {
          busy = on;
          var controls = root.querySelectorAll('button, input');
          for (var i = 0; i < controls.length; i++) controls[i].disabled = on;
          if (typeof root.setAttribute === 'function') root.setAttribute('aria-busy', on ? 'true' : 'false');
        }
        function fail(message) {
          error.textContent = message;
          error.classList.remove('hidden');
          if (input) { input.value = ''; }
        }
        var password = input ? input.value : '';
        if (!password) { fail('กรุณากรอกรหัสผ่านปัจจุบัน'); if (input) input.focus(); return false; }
        error.classList.add('hidden');
        setBusy(true);
        app.setPcPasswordPolicy(false, password, fail).catch(function (e) {
          fail((e && e.message) || 'ปิดการถามรหัสผ่านไม่สำเร็จ');
          return false;
        }).then(function (ok) {
          setBusy(false);
          if (ok && ctx) ctx.close('done');
          else if (input) input.focus();
        });
        return false;
      }
    }).then(function (result) {
      if (result !== 'done') app.renderView();
    });
  }

  function openSetupBackupPassword(app) {
    var body = '<form data-setup-backup-password-form novalidate>' +
      '<label class="field"><span>รหัสผ่านใหม่ (8–128 ตัวอักษร)</span>' +
      '<input type="password" data-backup-new-password autocomplete="new-password" minlength="8" maxlength="128" required></label>' +
      '<label class="field"><span>ยืนยันรหัสผ่านใหม่</span>' +
      '<input type="password" data-backup-confirm-password autocomplete="new-password" minlength="8" maxlength="128" required></label>' +
      '<p class="form-error hidden" data-backup-password-error></p>' +
      '</form>';

    return app.modal({
      title: 'ตั้งรหัสผ่านสำรอง',
      bodyHtml: body,
      actions: [
        { label: 'ยกเลิก', value: null },
        { label: 'ตั้งรหัสผ่าน', value: 'save', primary: true }
      ],
      beforeClose: function (value, root) {
        if (value !== 'save') return value;
        var newPass = root.querySelector('[data-backup-new-password]').value;
        var confirmPass = root.querySelector('[data-backup-confirm-password]').value;
        var error = root.querySelector('[data-backup-password-error]');
        if (newPass.length < 8 || newPass.length > 128) {
          error.textContent = 'รหัสผ่านต้องมี 8–128 ตัวอักษร';
          error.classList.remove('hidden');
          return false;
        }
        if (newPass !== confirmPass) {
          error.textContent = 'รหัสผ่านทั้งสองช่องไม่ตรงกัน';
          error.classList.remove('hidden');
          return false;
        }
        return newPass;
      }
    }).then(function (password) {
      if (!password) return;
      return app.setupBackupPassword(password);
    });
  }

  function quotaReadOnlyCard(app) {
    var qp = (app.state && app.state.quotaPolicy) || null;
    var policy = qp && qp.policy;
    var p = policy || {
      defaults: { reserve: { fiveHour: 65, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      highFiveHour: 50
    };
    var corrupt = !!(qp && qp.corrupt);
    var unknown = panelT(app, 'Unconfirmed', 'ยังไม่ยืนยัน');
    var value = function (number) { return corrupt ? unknown : esc(number); };
    return '<div class="card settings-section" data-quota-policy-readonly>' +
      '<div class="card-head"><h2>' + panelT(app, 'Quota policy (quota-policy.json)', 'นโยบายโควตา (quota-policy.json)') + '</h2></div>' +
      (corrupt ? '<div class="alert warn" role="alert" data-quota-policy-corrupt>' +
        panelT(app,
          'The quota policy file is corrupt or unreadable — the safest fallback is shown and no permissions are widened until it is recovered.',
          'ไฟล์นโยบายโควตาเสียหายหรืออ่านไม่ได้ — ระบบแสดงค่าที่ปลอดภัยที่สุดและไม่เปิดสิทธิ์เพิ่มจนกว่าจะกู้คืน') + '</div>' : '') +
      '<p class="hint">' + panelT(app,
        'Quota policy can be edited on the owner PC only.',
        'แก้ไขนโยบายโควตาได้เฉพาะบนเครื่องคอมหลักเท่านั้น') + '</p>' +
      '<div class="settings-grid">' +
      '<div class="field"><span>' + panelT(app, 'Reserve · 5 hours (%)', 'Reserve · 5 ชั่วโมง (%)') + '</span><div>' + value(p.defaults.reserve.fiveHour) + '</div></div>' +
      '<div class="field"><span>' + panelT(app, 'Reserve · weekly (%)', 'Reserve · สัปดาห์ (%)') + '</span><div>' + value(p.defaults.reserve.weekly) + '</div></div>' +
      '<div class="field"><span>' + panelT(app, 'Stop · 5 hours (%)', 'Stop · 5 ชั่วโมง (%)') + '</span><div>' + value(p.defaults.stop.fiveHour) + '</div></div>' +
      '<div class="field"><span>' + panelT(app, 'Stop · weekly (%)', 'Stop · สัปดาห์ (%)') + '</span><div>' + value(p.defaults.stop.weekly) + '</div></div>' +
      '<div class="field"><span>' + panelT(app, 'Stop · monthly (%)', 'Stop · เดือน (%)') + '</span><div>' + value(p.defaults.stop.monthly) + '</div></div>' +
      '<div class="field"><span>' + panelT(app, 'High 5-hour (%)', 'High 5 ชั่วโมง (%)') + '</span><div>' + value(p.highFiveHour) + '</div></div>' +
      '</div></div>';
  }

  function quotaNumber(form, name, fallback) {
    var value = Number(form.elements[name] && form.elements[name].value);
    return isFinite(value) ? value : fallback;
  }

  // Keep the typed values in place and show a localized inline error instead of
  // discarding the form. A wrong owner password is a 403 (not a session loss),
  // so it must never eject the owner or clear unsaved edits.
  function showSaveError(app, form, fallbackText) {
    if (!form) return;
    var message = fallbackText;
    if (app && typeof app.localizedApiError === 'function' && app.lastApiError) {
      message = app.localizedApiError(app.lastApiError) || message;
    }
    if (!message) message = panelT(app, 'Could not save. Please try again.', 'บันทึกไม่สำเร็จ กรุณาลองใหม่');
    var box = form.querySelector('[data-save-error]');
    if (!box) return;
    box.textContent = message;
    if (box.classList) box.classList.remove('hidden');
  }

  function clearSaveError(form) {
    if (!form) return;
    var box = form.querySelector('[data-save-error]');
    if (box) box.textContent = '';
  }

  // A reply settles on the form that is mounted now; a direct language draw may
  // have replaced the form node captured at submit time.
  function liveForm(form, selector) {
    var doc = global.document;
    var live = doc && typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
    return live || (form && form.isConnected !== false ? form : null);
  }

  function submitQuotaPolicy(app, form) {
    var qp = (app.state && app.state.quotaPolicy) || {};
    var current = qp.policy || {
      schemaVersion: 1,
      defaults: { reserve: { fiveHour: 65, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      overrides: {},
      reserveFor: { mode: 'main', bots: [] },
      unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false },
      maxCacheAgeMinutes: 15,
      zeroPercentWithoutResetIsUnknown: true,
      highFiveHour: 50
    };
    var policy = JSON.parse(JSON.stringify(current));
    policy.schemaVersion = 1;
    policy.defaults = {
      reserve: {
        fiveHour: quotaNumber(form, 'reserveFiveHour', policy.defaults.reserve.fiveHour),
        weekly: quotaNumber(form, 'reserveWeekly', policy.defaults.reserve.weekly)
      },
      stop: {
        fiveHour: quotaNumber(form, 'stopFiveHour', policy.defaults.stop.fiveHour),
        weekly: quotaNumber(form, 'stopWeekly', policy.defaults.stop.weekly),
        monthly: quotaNumber(form, 'stopMonthly', policy.defaults.stop.monthly)
      }
    };
    policy.highFiveHour = quotaNumber(form, 'highFiveHour', policy.highFiveHour);
    policy.maxCacheAgeMinutes = quotaNumber(form, 'maxCacheAgeMinutes', policy.maxCacheAgeMinutes);
    policy.unknown = {
      allowActive: !!form.elements.allowActive.checked,
      allowMismatch: !!form.elements.allowMismatch.checked,
      allowCoordinatorForWorkers: !!form.elements.allowCoordinatorForWorkers.checked
    };
    var mode = form.elements.quotaMode.value;
    var customBots = (form.elements.quotaCustomBots && form.elements.quotaCustomBots.value || '')
      .split(',').map(function (value) { return value.trim(); }).filter(Boolean);
    policy.reserveFor = { mode: mode, bots: mode === 'custom' ? customBots : [] };
    var passwordInput = form.elements.currentPassword;
    var password = passwordInput.value;
    if (!password) {
      app.toast(panelT(app, 'Enter the owner password to confirm this change.', 'กรุณากรอกรหัสผ่านเจ้าของเครื่องเพื่อยืนยัน'), 'danger');
      return;
    }
    if (mode === 'custom' && !customBots.length) {
      app.toast(panelT(app, 'Custom reserve mode needs at least one bot.', 'โหมดเลือกบอทเองต้องระบุบอทอย่างน้อยหนึ่งตัว'), 'danger');
      return;
    }
    var passwordEdited = false;
    function markPasswordEdit(event) { if (event.target === passwordInput) passwordEdited = true; }
    form.addEventListener('input', markPasswordEdit, true);
    form.addEventListener('change', markPasswordEdit, true);
    app.saveQuotaPolicy(policy, password, qp.revision || 0, qp.relationRevision || '').then(function (ok) {
      form.removeEventListener('input', markPasswordEdit, true);
      form.removeEventListener('change', markPasswordEdit, true);
      var live = liveForm(form, '[data-quota-policy-form]');
      if (ok) {
        if (!passwordEdited && passwordInput.isConnected !== false) passwordInput.value = '';
        if (live) clearSaveError(live);
      } else if (live) {
        showSaveError(app, live);
      }
    });
  }

  // ---------------------------------------------------------------- Part F (item 390): backup workspace
  // Machine-local backup settings, status, preview diff/secret approval and
  // interrupted-write recovery. Server replies are normalized through strict
  // allowlists before display; matched secret values and raw filesystem paths
  // are never rendered. The existing render gate holds active forms and clears
  // owner password inputs.
  var BACKUP_CADENCES = ['daily', 'weekly'];
  var BACKUP_CATEGORIES = ['daily-bots', 'pre-change', 'update', 'pre-delete', 'migration', 'git-bundles'];
  var BACKUP_RULES_TEMPLATES = ['main-coordinator', 'systems', 'development', 'design', 'security', 'research', 'resources'];
  var BACKUP_NOTIFY_CODES = ['backup-attention', 'backup-failed', 'backup-incomplete', 'backup-ok', 'backup-skipped', 'pack-failed', 'pack-partial'];
  var BACKUP_OMISSION_REASONS = ['binary', 'unreadable', 'linked', 'unknown-entry', 'over-limit', 'unsafe-name', 'alias-collision', 'changed-during-read', 'unapproved-secret', 'name-secret'];
  var BACKUP_SCHEDULE_STATES = ['idle', 'disabled', 'scheduled', 'running', 'folder-required', 'invalid-settings', 'unavailable', 'interrupted'];
  var BACKUP_OUTCOMES = ['ok', 'failed', 'incomplete', 'skipped'];
  var BACKUP_FOLDER_STATES = ['unset', 'ok', 'folder-missing', 'folder-invalid', 'checkout-refused', 'unavailable'];
  var BACKUP_DIFF_STATUSES = ['create', 'replace', 'unchanged', 'remove'];
  var BACKUP_LINE_DIFF_REASONS = ['binary', 'unreadable', 'changed', 'too-large', 'limit'];
  var BACKUP_LINE_DIFF_TYPES = ['context', 'add', 'remove'];
  var BACKUP_PACK_SKIP_REASONS = ['unverified', 'unexpected-entry', 'unreadable'];
  var BACKUP_LINE_DIFF_MAX_HUNKS = 80;
  var BACKUP_LINE_DIFF_MAX_LINES = 600;
  var BACKUP_LINE_DIFF_MAX_LINE_CHARS = 2000;
  var BACKUP_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  var BACKUP_DUE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
  var BACKUP_HASH_PATTERN = /^[0-9a-f]{64}$/;
  var BACKUP_BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
  var BACKUP_BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
  var BACKUP_MARKER_BOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
  var BACKUP_SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
  var BACKUP_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  var BACKUP_WINDOWS_INVALID = /[<>:"|?*]/;

  var BACKUP_COPY = {
    sectionSettingsTitle: { en: 'Backup schedule & folder', th: 'กำหนดการสำรองข้อมูลและโฟลเดอร์' },
    sectionSettingsHint: { en: 'Machine-local backup settings for this PC only. Changing them needs the owner password.', th: 'การตั้งค่าสำรองข้อมูลเฉพาะเครื่องนี้ การเปลี่ยนแปลงต้องใช้รหัสผ่านเจ้าของ' },
    loadBackup: { en: 'Unlock and load backup data', th: 'ปลดล็อกและโหลดข้อมูลสำรอง' },
    loadBackupHint: { en: 'Backup settings, status and previews stay locked until you choose to load them with the owner password.', th: 'การตั้งค่าสำรองข้อมูล สถานะ และตัวอย่างจะถูกล็อกไว้จนกว่าคุณจะเลือกโหลดด้วยรหัสผ่านเจ้าของ' },
    loading: { en: 'Loading backup settings…', th: 'กำลังโหลดการตั้งค่าสำรองข้อมูล…' },
    loadFailed: { en: 'Backup settings could not be read.', th: 'ไม่สามารถอ่านการตั้งค่าสำรองข้อมูลได้' },
    featureDisabled: { en: 'Backup features are disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'คุณลักษณะสำรองข้อมูลถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กก่อน' },
    featureDisabledSettings: { en: 'Backup schedule settings are disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'การตั้งค่ากำหนดการสำรองข้อมูลถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    featureDisabledStatus: { en: 'Backup status and the scheduler are disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'สถานะการสำรองข้อมูลและตัวจัดกำหนดการถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    featureDisabledRestore: { en: 'Restore, recovery and interrupted-write features are disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'การกู้คืน การกู้คืนงานที่ถูกขัดจังหวะ และฟีเจอร์งานเขียนที่ถูกขัดจังหวะถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    featureDisabledRules: { en: 'Rules write preview and confirmation are disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'การดูตัวอย่างและยืนยันการเขียนกฎถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    featureDisabledRetry: { en: 'Manual backup retry is disabled on this PC in this build. Ask the owner to enable the backup feature flag first.', th: 'การลองสำรองข้อมูลด้วยตนเองถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    featureDisabledApproval: { en: 'Secret approval is disabled on this PC in this build. Ask the owner to enable a backup feature flag first.', th: 'การอนุมัติความลับถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้ กรุณาให้เจ้าของเปิดแฟล็กการสำรองข้อมูลก่อน' },
    pcOnly: { en: 'Backup settings can only be changed on the owner PC.', th: 'แก้ไขการตั้งค่าสำรองข้อมูลได้เฉพาะเครื่องของเจ้าของ' },
    scheduleEnable: { en: 'Automatic backup schedule', th: 'เปิดใช้กำหนดการสำรองข้อมูลอัตโนมัติ' },
    scheduleEnableHint: { en: 'When off, no backup runs are scheduled; a verified pre-change copy is still taken before every write.', th: 'เมื่อปิด จะไม่มีการสำรองตามกำหนดการ แต่ยังคงเก็บสำเนาก่อนการเปลี่ยนแปลงทุกครั้งที่เขียนไฟล์' },
    localTime: { en: 'Local time (HH:MM)', th: 'เวลาท้องถิ่น (HH:MM)' },
    timeHint: { en: 'Default 03:00', th: 'ค่าเริ่มต้น 03:00' },
    frequency: { en: 'Frequency', th: 'ความถี่' },
    daily: { en: 'Daily', th: 'ทุกวัน' },
    weekly: { en: 'Weekly (Monday)', th: 'รายสัปดาห์ (วันจันทร์)' },
    daysKept: { en: 'Days kept', th: 'จำนวนวันที่เก็บไว้' },
    daysKeptHint: { en: '1–365 days; default 14. Weekly checkpoints stay four weeks.', th: '1–365 วัน ค่าเริ่มต้น 14 วัน จุดรายสัปดาห์เก็บสี่สัปดาห์' },
    destinationFolder: { en: 'Destination folder', th: 'โฟลเดอร์ปลายทาง' },
    folderPlaceholder: { en: 'Choose a folder outside every Git checkout', th: 'เลือกโฟลเดอร์ที่อยู่นอกทุก Git checkout' },
    folderHint: { en: 'Stored only in this PC’s settings. A folder inside any Git checkout is always refused.', th: 'เก็บไว้ในการตั้งค่าของเครื่องนี้เท่านั้น โฟลเดอร์ที่อยู่ใน Git checkout จะถูกปฏิเสธเสมอ' },
    ownerPassword: { en: 'Owner password', th: 'รหัสผ่านเจ้าของ' },
    ownerPasswordHint: { en: 'Required to save; used for this action only and never saved.', th: 'ต้องใช้เพื่อบันทึก ใช้เฉพาะการกระทำนี้และไม่ถูกบันทึก' },
    saveSettings: { en: 'Save backup settings', th: 'บันทึกการตั้งค่าสำรองข้อมูล' },
    saving: { en: 'Saving…', th: 'กำลังบันทึก…' },
    settingsSaved: { en: 'Backup settings saved.', th: 'บันทึกการตั้งค่าสำรองข้อมูลแล้ว' },
    folderUnset: { en: 'No backup folder is chosen.', th: 'ยังไม่ได้เลือกโฟลเดอร์สำรองข้อมูล' },
    folderOk: { en: 'Backup folder verified.', th: 'ตรวจสอบโฟลเดอร์สำรองข้อมูลแล้ว' },
    folderMissing: { en: 'This folder does not exist yet. Its parent was checked; it will be created only after you confirm.', th: 'โฟลเดอร์นี้ยังไม่มี ตรวจสอบโฟลเดอร์แม่แล้ว จะสร้างหลังจากคุณยืนยันเท่านั้น' },
    confirmCreateFolder: { en: 'Create folder and save', th: 'สร้างโฟลเดอร์และบันทึก' },
    checkoutRefused: { en: 'Folder inside a Git checkout is not allowed. The app always refuses a folder inside a Git checkout.', th: 'ห้ามใช้โฟลเดอร์ใน Git checkout แอปปฏิเสธโฟลเดอร์ที่อยู่ใน Git checkout เสมอ' },
    folderInvalid: { en: 'The backup folder is not valid. Choose another folder.', th: 'โฟลเดอร์สำรองข้อมูลไม่ถูกต้อง กรุณาเลือกโฟลเดอร์อื่น' },
    folderUnavailable: { en: 'The protected backup folders could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์สำรองข้อมูลที่ควรป้องกันได้' },
    sameDisk: { en: 'The backup folder is on the same disk as the bots. A different disk is recommended.', th: 'โฟลเดอร์สำรองข้อมูลอยู่บนดิสก์เดียวกับบอท แนะนำให้ใช้ดิสก์อื่น' },
    pendingCreateHint: { en: 'The folder "{folder}" does not exist yet. Enter the owner password and confirm creation.', th: 'โฟลเดอร์ "{folder}" ยังไม่มี กรุณากรอกรหัสผ่านเจ้าของและยืนยันการสร้าง' },
    folderRequiredForEnable: { en: 'Choose a valid backup folder before enabling backups.', th: 'เลือกโฟลเดอร์สำรองข้อมูลที่ถูกต้องก่อนเปิดใช้การสำรองข้อมูล' },
    invalidTime: { en: 'Enter the local time as HH:MM, for example 03:00.', th: 'กรอกเวลาท้องถิ่นเป็น HH:MM เช่น 03:00' },
    invalidRetention: { en: 'Days kept must be a whole number from 1 to 365.', th: 'จำนวนวันที่เก็บไว้ต้องเป็นจำนวนเต็ม 1 ถึง 365' },
    invalidCadence: { en: 'Choose daily or weekly (Monday).', th: 'เลือกทุกวันหรือรายสัปดาห์ (วันจันทร์)' },
    passwordRequired: { en: 'Enter the owner password to confirm this action.', th: 'กรุณากรอกรหัสผ่านเจ้าของเพื่อยืนยันการกระทำนี้' },

    sectionStatusTitle: { en: 'Backup status & notifications', th: 'สถานะการสำรองข้อมูลและการแจ้งเตือน' },
    sectionStatusHint: { en: 'In-app status resets when the server restarts. Failed and incomplete runs are never hidden.', th: 'สถานะในแอปจะรีเซ็ตเมื่อเซิร์ฟเวอร์เริ่มใหม่ การทำงานที่ล้มเหลวหรือไม่สมบูรณ์จะไม่ถูกซ่อน' },
    refresh: { en: 'Refresh backup status', th: 'รีเฟรชสถานะการสำรองข้อมูล' },
    refreshing: { en: 'Refreshing…', th: 'กำลังรีเฟรช…' },
    statusLoadFailed: { en: 'Backup status could not be read safely.', th: 'ไม่สามารถอ่านสถานะการสำรองข้อมูลได้อย่างปลอดภัย' },
    windowsNotifications: { en: 'Windows notifications', th: 'การแจ้งเตือน Windows' },
    windowsNotificationsHint: { en: 'Default off. Saved in this PC’s backup settings with your owner password. Native Windows toast delivery is not wired yet.', th: 'ค่าเริ่มต้นปิด บันทึกไว้ในการตั้งค่าสำรองข้อมูลของเครื่องนี้ด้วยรหัสผ่านเจ้าของ ยังไม่มีการส่งการแจ้งเตือน Windows แบบ native' },
    windowsNotifyPrompt: { en: 'Enter the current owner password to change the Windows notification setting. It is used once and never saved.', th: 'กรอกรหัสผ่านเจ้าของปัจจุบันเพื่อเปลี่ยนการตั้งค่าการแจ้งเตือน Windows ใช้ครั้งเดียวและไม่ถูกบันทึก' },
    windowsNotifySaved: { en: 'Windows notification setting saved.', th: 'บันทึกการตั้งค่าการแจ้งเตือน Windows แล้ว' },
    windowsNotifyFailed: { en: 'The Windows notification setting could not be saved.', th: 'ไม่สามารถบันทึกการตั้งค่าการแจ้งเตือน Windows ได้' },
    retryBackup: { en: 'Run backup now', th: 'เรียกใช้การสำรองข้อมูลตอนนี้' },
    retryingBackup: { en: 'Running backup…', th: 'กำลังสำรองข้อมูล…' },
    retryHint: { en: 'Runs the backup job now with the owner password. Manual retry uses the backup run flag.', th: 'เรียกงานสำรองข้อมูลทันทีด้วยรหัสผ่านเจ้าของ การลองใหม่ใช้แฟล็กการสำรองข้อมูล' },
    retryDone: { en: 'Backup run completed.', th: 'การสำรองข้อมูลเสร็จสมบูรณ์' },
    noFailures: { en: 'No failed or incomplete backups have been reported since the server started.', th: 'ไม่มีการสำรองข้อมูลที่ล้มเหลวหรือไม่สมบูรณ์ตั้งแต่เซิร์ฟเวอร์เริ่มทำงาน' },
    summaryFailed: { en: '{count} failed backup run(s)', th: 'การสำรองข้อมูลล้มเหลว {count} ครั้ง' },
    summaryIncomplete: { en: '{count} incomplete backup run(s)', th: 'การสำรองข้อมูลไม่สมบูรณ์ {count} ครั้ง' },
    eventsTitle: { en: 'Recent backup events', th: 'เหตุการณ์สำรองข้อมูลล่าสุด' },
    noEvents: { en: 'No backup events are recorded yet.', th: 'ยังไม่มีการบันทึกเหตุการณ์สำรองข้อมูล' },
    eventFailed: { en: 'Failed event', th: 'เหตุการณ์ล้มเหลว' },
    eventIncomplete: { en: 'Incomplete event', th: 'เหตุการณ์ไม่สมบูรณ์' },
    latestTitle: { en: 'Latest scheduled result', th: 'ผลลัพธ์ตามกำหนดล่าสุด' },
    scheduleState: { en: 'Scheduler state: {state}', th: 'สถานะตัวจัดกำหนดการ: {state}' },
    dueKey: { en: 'Due day: {day}', th: 'วันที่ครบกำหนด: {day}' },
    lastOutcome: { en: 'Last outcome: {outcome}', th: 'ผลลัพธ์ล่าสุด: {outcome}' },
    lastOutcomeAt: { en: 'at {time}', th: 'เมื่อ {time}' },
    noLastOutcome: { en: 'No scheduled run outcome is recorded yet.', th: 'ยังไม่มีผลลัพธ์การทำงานตามกำหนดการ' },
    unresolvedTitle: { en: 'Published pack rollback unresolved', th: 'ยังยืนยันการย้อนกลับแพ็กที่เผยแพร่ไม่ได้' },
    unresolvedBody: { en: 'A backup pack was published but the lock loss stopped its rollback. Check the backups before trying again.', th: 'เผยแพร่แพ็กสำรองข้อมูลแล้วแต่การสูญเสียล็อกทำให้ย้อนกลับไม่สำเร็จ ตรวจสอบข้อมูลสำรองก่อนลองอีกครั้ง' },
    unresolvedIds: { en: 'Category {category} · backup {backupId} · bot {botId}', th: 'หมวด {category} · สำรอง {backupId} · บอท {botId}' },
    botOutcomesTitle: { en: 'Per-bot results', th: 'ผลลัพธ์แยกตามบอท' },
    retentionTitle: { en: 'Retention and cleanup', th: 'การเก็บรักษาและการล้างข้อมูล' },
    retentionCleaner: { en: 'Kept-version cleanup: {code}{reason} · removed {deleted}, kept {kept}', th: 'ล้างเวอร์ชันที่เก็บไว้: {code}{reason} · ลบ {deleted} เก็บไว้ {kept}' },
    retentionPrune: { en: 'Retention prune: {code}{reason} · removed {deleted}', th: 'ตัดข้อมูลตามระยะเวลาเก็บ: {code}{reason} · ลบ {deleted}' },
    retentionDeleted: { en: 'Removed backup packs', th: 'แพ็กสำรองข้อมูลที่ถูกนำออก' },
    retentionDeletedItem: { en: '{category} · {backupId}{bot}', th: '{category} · {backupId}{bot}' },
    retentionBotSuffix: { en: ' · bot {bot}', th: ' · บอท {bot}' },
    retentionSkipped: { en: 'Skipped backup packs', th: 'แพ็กสำรองข้อมูลที่ถูกข้าม' },
    retentionSkippedItem: { en: '{category} · {backupId} · {reason}', th: '{category} · {backupId} · {reason}' },
    retentionFailed: { en: 'Retention check failed: {category} · {backupId} · {reason}', th: 'การตรวจสอบระยะเวลาเก็บล้มเหลว: {category} · {backupId} · {reason}' },
    botLabel: { en: 'Bot {bot}', th: 'บอท {bot}' },
    allBots: { en: 'All bots', th: 'ทุกบอท' },
    unresolvedBot: { en: 'Unresolved bot', th: 'ไม่พบบอท' },
    unknownLabel: { en: 'unknown', th: 'ไม่ทราบ' },
    lastCompleteDay: { en: 'Last complete day: {day}', th: 'วันสำเร็จล่าสุด: {day}' },
    busyNotice: { en: 'A backup or write is running right now. Please wait and try again.', th: 'มีการสำรองข้อมูลหรือการเขียนกำลังทำงานอยู่ กรุณารอและลองอีกครั้ง' },
    omissionsTitle: { en: 'Omitted files (names and line numbers only; secret values are never shown)', th: 'ไฟล์ที่ข้าม (เฉพาะชื่อและเลขบรรทัด ไม่แสดงค่าความลับ)' },
    omissionsTruncated: { en: 'The omission list was truncated by the server.', th: 'รายการที่ข้ามถูกตัดทอนโดยเซิร์ฟเวอร์' },
    noOmissions: { en: 'No omitted files recorded for this result.', th: 'ไม่มีไฟล์ที่ข้ามในผลลัพธ์นี้' },
    linesLabel: { en: 'line(s) {lines}', th: 'บรรทัด {lines}' },
    linesHiddenTruncated: { en: 'more matched lines not listed', th: 'มีบรรทัดที่ตรงเพิ่มเติมไม่ได้แสดง' },
    unrecordable: { en: 'the name could not be recorded', th: 'ไม่สามารถบันทึกชื่อได้' },
    moreOmissions: { en: 'and {count} more omission(s) not listed here.', th: 'และมีรายการที่ข้ามอีก {count} รายการที่ไม่ได้แสดงที่นี่' },
    omissionRootFolder: { en: 'bot home root', th: 'โฟลเดอร์หลักของบอท' },
    omissionUnknownName: { en: 'name unavailable', th: 'ไม่ทราบชื่อ' },
    state_idle: { en: 'Idle', th: 'ว่าง' },
    state_disabled: { en: 'Disabled', th: 'ปิดใช้งาน' },
    state_scheduled: { en: 'Scheduled', th: 'ตั้งเวลาแล้ว' },
    state_running: { en: 'Running', th: 'กำลังทำงาน' },
    state_folder_required: { en: 'Folder required', th: 'ต้องเลือกโฟลเดอร์' },
    state_invalid_settings: { en: 'Invalid settings', th: 'การตั้งค่าไม่ถูกต้อง' },
    state_unavailable: { en: 'Unavailable', th: 'ไม่พร้อมใช้งาน' },
    state_interrupted: { en: 'Interrupted', th: 'ถูกขัดจังหวะ' },
    outcome_ok: { en: 'Completed', th: 'สำเร็จ' },
    outcome_failed: { en: 'Failed', th: 'ล้มเหลว' },
    outcome_incomplete: { en: 'Incomplete', th: 'ไม่สมบูรณ์' },
    outcome_skipped: { en: 'Skipped', th: 'ข้าม' },
    code_backup_attention: { en: 'Backup needs attention', th: 'การสำรองข้อมูลต้องตรวจสอบ' },
    code_backup_failed: { en: 'Backup failed', th: 'การสำรองข้อมูลล้มเหลว' },
    code_backup_incomplete: { en: 'Backup incomplete', th: 'การสำรองข้อมูลไม่สมบูรณ์' },
    code_backup_ok: { en: 'Backup completed', th: 'การสำรองข้อมูลสำเร็จ' },
    code_backup_skipped: { en: 'Backup skipped', th: 'ข้ามการสำรองข้อมูล' },
    code_pack_failed: { en: 'A backup pack could not be created', th: 'ไม่สามารถสร้างแพ็กสำรองข้อมูลได้' },
    code_pack_partial: { en: 'A backup pack was only partly created', th: 'สร้างแพ็กสำรองข้อมูลไม่ครบถ้วน' },

    omission_binary: { en: 'Binary or non-text file', th: 'ไฟล์ไบนารีหรือไม่ใช่ข้อความ' },
    omission_unreadable: { en: 'File could not be read', th: 'อ่านไฟล์ไม่ได้' },
    omission_linked: { en: 'Link or multiple links', th: 'ลิงก์หรือมีหลายลิงก์' },
    omission_unknown_entry: { en: 'Unsupported entry type', th: 'ประเภทไฟล์ไม่รองรับ' },
    omission_over_limit: { en: 'Too large or over the pack limit', th: 'ใหญ่เกินหรือเกินขีดจำกัดแพ็ก' },
    omission_unsafe_name: { en: 'Unsafe file name', th: 'ชื่อไฟล์ไม่ปลอดภัย' },
    omission_alias_collision: { en: 'Name conflicts with another file', th: 'ชื่อชนกับไฟล์อื่น' },
    omission_changed_during_read: { en: 'Changed while being read', th: 'เปลี่ยนระหว่างการอ่าน' },
    omission_unapproved_secret: { en: 'Secret-like content not approved', th: 'เนื้อหาที่ดูเหมือนความลับยังไม่ได้รับอนุมัติ' },
    omission_name_secret: { en: 'Secret-like file name (cannot be approved)', th: 'ชื่อไฟล์ดูเหมือนความลับ (อนุมัติไม่ได้)' },
    omission_unknown: { en: 'Omission recorded', th: 'มีรายการที่ข้าม' },

    sectionPreviewTitle: { en: 'Preview diff & secret approval', th: 'ดูตัวอย่างการเปลี่ยนแปลงและการอนุมัติความลับ' },
    sectionPreviewHint: { en: 'Review the redacted line-by-line diff and file summary before writing. The server returns bounded redacted line hunks, safe paths, sizes and checksums; matched secret values and redacted lines are never shown.', th: 'ตรวจสอบ diff แบบบรรทัดต่อบรรทัดที่ปิดบังข้อมูลกับสรุประดับไฟล์ก่อนเขียน เซิร์ฟเวอร์ส่ง hunk แบบบรรทัดที่ปิดบังข้อมูลตามขอบเขต พาธที่ปลอดภัย ขนาด และแฮชเท่านั้น ไม่แสดงค่าความลับที่ตรงหรือบรรทัดที่ถูกปิดบัง' },
    localBotId: { en: 'Local bot ID', th: 'รหัสบอทในเครื่อง' },
    localBotPlaceholder: { en: 'Local bot ID from Orca', th: 'รหัสบอทในเครื่องจาก Orca' },
    rulesTemplateLabel: { en: 'Rules template', th: 'เทมเพลตกฎ' },
    rulesTemplatePlaceholder: { en: 'Select a rules template…', th: 'เลือกเทมเพลตกฎ…' },
    verifiedCopyCategory: { en: 'Verified copy category', th: 'หมวดสำเนาที่ตรวจสอบแล้ว' },
    verifiedCopyId: { en: 'Verified copy ID', th: 'รหัสสำเนาที่ตรวจสอบแล้ว' },
    previewRulesButton: { en: 'Preview rules write', th: 'ดูตัวอย่างการเขียนกฎ' },
    previewRestoreButton: { en: 'Preview restore diff', th: 'ดูตัวอย่างการกู้คืน' },
    previewing: { en: 'Preparing preview…', th: 'กำลังเตรียมตัวอย่าง…' },
    previewFailed: { en: 'The preview could not be prepared.', th: 'ไม่สามารถเตรียมตัวอย่างได้' },
    previewBotInvalid: { en: 'Enter a valid local bot ID first.', th: 'กรุณากรอกรหัสบอทในเครื่องที่ถูกต้องก่อน' },
    previewTemplateInvalid: { en: 'Choose a rules template before previewing rules.', th: 'กรุณาเลือกเทมเพลตกฎก่อนดูตัวอย่างกฎ' },
    previewBackupIdInvalid: { en: 'Enter a verified copy ID (8–64 lowercase letters, digits, dots, dashes or underscores).', th: 'กรุณากรอกรหัสสำเนาที่ตรวจสอบแล้ว (8–64 ตัวอักษรพิมพ์เล็ก ตัวเลข จุด ขีดกลาง หรือขีดล่าง)' },
    previewCategoryInvalid: { en: 'Choose a valid verified copy category.', th: 'กรุณาเลือกหมวดสำเนาที่ตรวจสอบแล้วให้ถูกต้อง' },
    previewPackBotMismatch: { en: 'The selected verified copy belongs to a different bot. Select a copy for this bot and try again.', th: 'สำเนาที่ตรวจสอบแล้วที่เลือกเป็นของบอทอื่น กรุณาเลือกสำเนาสำหรับบอทนี้แล้วลองอีกครั้ง' },
    diffTitle: { en: 'File-level change summary', th: 'สรุปการเปลี่ยนแปลงระดับไฟล์' },
    lineDiffTitle: { en: 'Redacted line diff', th: 'diff แบบบรรทัดที่ปิดบังข้อมูล' },
    lineDiffUnavailable: { en: 'No redacted line diff is available for this file.', th: 'ไม่มี diff แบบบรรทัดที่ปิดบังข้อมูลสำหรับไฟล์นี้' },
    lineDiffReason_binary: { en: 'Binary or non-text file — no line diff.', th: 'ไฟล์ไบนารีหรือไม่ใช่ข้อความ — ไม่มี diff แบบบรรทัด' },
    lineDiffReason_unreadable: { en: 'File could not be read — no line diff.', th: 'อ่านไฟล์ไม่ได้ — ไม่มี diff แบบบรรทัด' },
    lineDiffReason_changed: { en: 'File changed while previewing — no line diff.', th: 'ไฟล์เปลี่ยนไประหว่างเตรียมตัวอย่าง — ไม่มี diff แบบบรรทัด' },
    lineDiffReason_too_large: { en: 'File is too large for a line diff.', th: 'ไฟล์ใหญ่เกินไปสำหรับ diff แบบบรรทัด' },
    lineDiffReason_limit: { en: 'Line diff limit reached — remaining lines are not shown.', th: 'ถึงขีดจำกัด diff แบบบรรทัด — บรรทัดที่เหลือไม่ได้แสดง' },
    lineDiffReason_unknown: { en: 'No line diff is available for this file.', th: 'ไม่มี diff แบบบรรทัดสำหรับไฟล์นี้' },
    lineDiffRedactedMarker: { en: '[redacted line hidden]', th: '[ซ่อนบรรทัดที่ปิดบังข้อมูล]' },
    lineDiffRedactedCount: { en: '{count} redacted line(s) hidden from this diff.', th: 'ซ่อนบรรทัดที่ปิดบังข้อมูล {count} บรรทัดจาก diff นี้' },
    lineDiffTruncatedFile: { en: 'This file’s line diff was truncated by the server; remaining lines are not shown.', th: 'diff แบบบรรทัดของไฟล์นี้ถูกตัดทอนโดยเซิร์ฟเวอร์ บรรทัดที่เหลือไม่ได้แสดง' },
    lineDiffNone: { en: 'No line changes.', th: 'ไม่มีการเปลี่ยนแปลงแบบบรรทัด' },
    diffTruncated: { en: 'The preview diff was truncated by the server; remaining files or lines are not shown.', th: 'diff ตัวอย่างถูกตัดทอนโดยเซิร์ฟเวอร์ ไฟล์หรือบรรทัดที่เหลือไม่ได้แสดง' },
    previewBoundedNote: { en: 'Line diffs and omission lists are bounded; server truncation warnings appear whenever content is omitted.', th: 'diff แบบบรรทัดและรายการที่ข้ามมีขอบเขต คำเตือนการตัดทอนจากเซิร์ฟเวอร์จะแสดงเมื่อมีเนื้อหาที่ถูกตัดออก' },
    lineDiffRedactedNote: { en: 'Redacted lines show only line numbers; matched secret values are never displayed or stored.', th: 'บรรทัดที่ปิดบังข้อมูลแสดงเฉพาะเลขบรรทัด ไม่แสดงหรือบันทึกค่าความลับที่ตรง' },
    diffPath: { en: 'File', th: 'ไฟล์' },
    diffStatus: { en: 'Change', th: 'การเปลี่ยนแปลง' },
    diffSize: { en: 'Size', th: 'ขนาด' },
    diffBefore: { en: 'Before', th: 'ก่อน' },
    diffChecksum: { en: 'SHA-256', th: 'SHA-256' },
    diffUnsafePath: { en: 'Unsafe path hidden', th: 'ซ่อนพาธที่ไม่ปลอดภัย' },
    diffStatus_create: { en: 'Create', th: 'สร้างใหม่' },
    diffStatus_replace: { en: 'Replace', th: 'เขียนทับ' },
    diffStatus_unchanged: { en: 'Unchanged', th: 'ไม่เปลี่ยนแปลง' },
    diffStatus_remove: { en: 'Remove', th: 'ลบ' },
    diffStatus_unknown: { en: 'Change', th: 'เปลี่ยนแปลง' },
    beforeAbsent: { en: 'File absent', th: 'ไม่มีไฟล์' },
    beforeFile: { en: 'Existing file ({bytes} bytes)', th: 'ไฟล์เดิม ({bytes} ไบต์)' },
    bytesLabel: { en: '{bytes} bytes', th: '{bytes} ไบต์' },
    newerTitle: { en: 'Files newer than the chosen copy', th: 'ไฟล์ที่ใหม่กว่าสำเนาที่เลือก' },
    removableTitle: { en: 'Paths proved originally absent (explicit removal only)', th: 'พาธที่พิสูจน์ว่าเดิมไม่มี (ลบเฉพาะเมื่อเลือก)' },
    removeCheckbox: { en: 'Remove {path} during recovery', th: 'ลบ {path} ระหว่างการกู้คืน' },
    confirmWrite: { en: 'Confirm write', th: 'ยืนยันการเขียน' },
    confirming: { en: 'Confirming…', th: 'กำลังยืนยัน…' },
    confirmHint: { en: 'The owner password is required for this action and is never stored.', th: 'ต้องใช้รหัสผ่านเจ้าของสำหรับการกระทำนี้และจะไม่ถูกบันทึก' },
    outcomeDone: { en: 'Files are written.', th: 'เขียนไฟล์เรียบร้อยแล้ว' },
    outcomeUntouched: { en: 'The app did not change any files.', th: 'แอปไม่ได้เปลี่ยนแปลงไฟล์ใดๆ' },
    outcomeConflict: { en: 'The result could not be confirmed. Check the file locations before choosing recovery.', th: 'ไม่สามารถยืนยันผลลัพธ์ได้ ตรวจสอบตำแหน่งไฟล์ก่อนเลือกการกู้คืน' },
    outcomeBusy: { en: 'A backup or write is running. Please try again.', th: 'มีการสำรองข้อมูลหรือการเขียนกำลังทำงาน กรุณาลองอีกครั้ง' },
    outcomeLocations: { en: 'Locations: {locations}', th: 'ตำแหน่ง: {locations}' },
    outcomeMarker: { en: 'The interrupted-write notice remains for this bot. Review recovery below.', th: 'ยังมีประกาศงานเขียนที่ถูกขัดจังหวะสำหรับบอทนี้ ตรวจสอบการกู้คืนด้านล่าง' },
    approveSecret: { en: 'Approve secret lines {lines}', th: 'อนุมัติบรรทัดความลับ {lines}' },
    approving: { en: 'Approving…', th: 'กำลังอนุมัติ…' },
    approvalHint: { en: 'Eligible non-name secret matches only. Matched values are never shown or stored.', th: 'อนุมัติได้เฉพาะรายการความลับที่ไม่ใช่ชื่อไฟล์ ค่าที่ตรงจะไม่แสดงหรือถูกบันทึก' },
    secretApproved: { en: 'Secret exception approved for {path} line(s) {lines}. Preview again to confirm the updated omission list.', th: 'อนุมัติข้อยกเว้นความลับสำหรับ {path} บรรทัด {lines} แล้ว ดูตัวอย่างอีกครั้งเพื่อยืนยันรายการที่อัปเดต' },
    secretFailed: { en: 'The secret exception could not be updated.', th: 'ไม่สามารถอัปเดตข้อยกเว้นความลับได้' },
    secretValueHiddenNote: { en: 'Matched secret values are never displayed or stored.', th: 'ระบบไม่แสดงหรือบันทึกค่าความลับที่ตรวจพบ' },
    cancelPreview: { en: 'Clear preview', th: 'ล้างตัวอย่าง' },

    localBotsLabel: { en: 'Choose a local bot', th: 'เลือกบอทในเครื่อง' },
    localBotsPlaceholder: { en: 'Select a local bot…', th: 'เลือกบอทในเครื่อง…' },
    localBotsLoading: { en: 'Loading local bots…', th: 'กำลังโหลดบอทในเครื่อง…' },
    localBotsDisabled: { en: 'The local bot list is disabled on this PC in this build.', th: 'รายการบอทในเครื่องถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้' },
    localBotsEmpty: { en: 'No local bots were reported.', th: 'ไม่มีบอทในเครื่องที่รายงานมา' },
    localBotsLoadFailed: { en: 'Local bots could not be loaded; you can still enter a bot ID.', th: 'ไม่สามารถโหลดบอทในเครื่องได้ ยังกรอกรหัสบอทเองได้' },
    localBotsRefresh: { en: 'Refresh local bots', th: 'รีเฟรชบอทในเครื่อง' },
    localBotResolved: { en: 'Resolved', th: 'แก้ไขพาธสำเร็จ' },
    localBotUnresolved: { en: 'Unresolved', th: 'ยังแก้ไขไม่สำเร็จ' },
    localBotOptionResolved: { en: '{name} · {botId} — Resolved', th: '{name} · {botId} — แก้ไขพาธสำเร็จ' },
    localBotOptionUnresolved: { en: '{name} · Unresolved ({reason})', th: '{name} · ยังแก้ไขไม่สำเร็จ ({reason})' },

    sectionRecoveryTitle: { en: 'Interrupted writes & recovery', th: 'งานเขียนที่ถูกขัดจังหวะและการกู้คืน' },
    sectionRecoveryHint: { en: 'Startup never changes bot files. Choose one of the three recovery actions.', th: 'การเริ่มระบบไม่เปลี่ยนไฟล์บอท เลือกการกู้คืนหนึ่งในสามตัวเลือก' },
    markerUnreadable: { en: 'The interrupted-write notice could not be read safely. Restore named copy is unavailable; choose another verified copy or keep the files as they are.', th: 'ไม่สามารถอ่านประกาศงานเขียนที่ถูกขัดจังหวะได้อย่างปลอดภัย การกู้คืนสำเนาที่ระบุไม่พร้อมใช้งาน เลือกสำเนาที่ตรวจสอบแล้วอื่นหรือเก็บไฟล์ไว้ตามเดิม' },
    namedUnreadable: { en: 'The named backup copy could not be verified. Choose another verified copy or keep the files as they are.', th: 'ไม่สามารถยืนยันสำเนาสำรองที่ระบุได้ เลือกสำเนาที่ตรวจสอบแล้วอื่นหรือเก็บไฟล์ไว้ตามเดิม' },
    noMarkers: { en: 'No interrupted writes are waiting for recovery.', th: 'ไม่มีงานเขียนที่ถูกขัดจังหวะรอการกู้คืน' },
    markersLoadFailed: { en: 'Interrupted-write notices could not be read safely.', th: 'ไม่สามารถอ่านประกาศงานเขียนที่ถูกขัดจังหวะได้อย่างปลอดภัย' },
    markerBotUnknown: { en: 'Bot identifier unavailable', th: 'ไม่ทราบรหัสบอท' },
    markerFile: { en: 'Marker file: {file}', th: 'ไฟล์ประกาศ: {file}' },
    keptTitle: { en: 'Kept versions from this write', th: 'เวอร์ชันที่เก็บไว้จากงานเขียนนี้' },
    keptUnknown: { en: 'Original name unavailable ({status})', th: 'ไม่สามารถระบุชื่อเดิมได้ ({status})' },
    restoreNamed: { en: 'Restore named copy', th: 'กู้คืนสำเนาที่ระบุ' },
    chooseOther: { en: 'Choose another verified copy', th: 'เลือกสำเนาที่ตรวจสอบแล้วอื่น' },
    chooseOtherHint: { en: 'Use another verified local backup copy on this machine for this bot, from the verified list or known by category and copy ID.', th: 'ใช้สำเนาสำรองในเครื่องนี้รายการอื่นที่ตรวจสอบแล้วสำหรับบอทนี้ จากรายการที่ตรวจสอบแล้วหรือที่ทราบหมวดและรหัสสำเนาอยู่แล้ว' },
    packsTitle: { en: 'Verified local backup copies', th: 'สำเนาสำรองในเครื่องที่ตรวจสอบแล้ว' },
    packsLoad: { en: 'Load verified copies', th: 'โหลดสำเนาที่ตรวจสอบแล้ว' },
    packsRefresh: { en: 'Refresh verified copies', th: 'รีเฟรชสำเนาที่ตรวจสอบแล้ว' },
    packsLoading: { en: 'Loading verified backup copies…', th: 'กำลังโหลดสำเนาสำรองที่ตรวจสอบแล้ว…' },
    packsDisabled: { en: 'Listing verified local backup copies is disabled on this PC in this build.', th: 'รายการสำเนาสำรองในเครื่องที่ตรวจสอบแล้วถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้' },
    packsEmpty: { en: 'No verified backup copies were found for this bot.', th: 'ไม่พบสำเนาสำรองที่ตรวจสอบแล้วสำหรับบอทนี้' },
    packsLoadFailed: { en: 'The verified backup copy list could not be loaded.', th: 'ไม่สามารถโหลดรายการสำเนาสำรองที่ตรวจสอบแล้วได้' },
    packsSelectLabel: { en: 'Verified copy', th: 'สำเนาที่ตรวจสอบแล้ว' },
    packsPlaceholder: { en: 'Select a verified copy…', th: 'เลือกสำเนาที่ตรวจสอบแล้ว…' },
    packOptionComplete: { en: '{category} · {backupId} · {createdAt} · Complete', th: '{category} · {backupId} · {createdAt} · ครบถ้วน' },
    packOptionPartial: { en: '{category} · {backupId} · {createdAt} · Partial', th: '{category} · {backupId} · {createdAt} · บางส่วน' },
    packsSkippedTitle: { en: 'Skipped backup folders ({count})', th: 'โฟลเดอร์สำรองข้อมูลที่ข้าม ({count})' },
    packsSkippedItem: { en: '{category} · {backupId} · {reason}', th: '{category} · {backupId} · {reason}' },
    packsSkippedUnknownId: { en: 'unknown copy', th: 'ไม่ทราบสำเนา' },
    packSkip_unverified: { en: 'Not verified', th: 'ยังไม่ได้ตรวจสอบ' },
    packSkip_unexpected_entry: { en: 'Unexpected entry', th: 'รายการไม่คาดคิด' },
    packSkip_unreadable: { en: 'Folder could not be read', th: 'อ่านโฟลเดอร์ไม่ได้' },
    packSkip_unknown: { en: 'Skipped', th: 'ข้าม' },
    packCreatedAt: { en: 'created {at}', th: 'สร้างเมื่อ {at}' },
    packComplete: { en: 'Complete', th: 'ครบถ้วน' },
    packPartial: { en: 'Partial', th: 'บางส่วน' },
    keepFiles: { en: 'Keep files as they are', th: 'เก็บไฟล์ไว้ตามเดิม' },
    keepHint: { en: 'Clears the notice with the owner password and leaves files and displaced copies alone.', th: 'ล้างประกาศด้วยรหัสผ่านเจ้าของและไม่แตะไฟล์หรือสำเนาที่ถูกแทนที่' },
    recoveryCategory: { en: 'Copy category', th: 'หมวดสำเนา' },
    recoveryBackupId: { en: 'Verified copy ID', th: 'รหัสสำเนาที่ตรวจสอบแล้ว' },
    recoveryPreviewing: { en: 'Preparing recovery preview…', th: 'กำลังเตรียมตัวอย่างการกู้คืน…' },
    recoveryConfirm: { en: 'Confirm recovery', th: 'ยืนยันการกู้คืน' },
    recoveryCancel: { en: 'Cancel recovery preview', th: 'ยกเลิกตัวอย่างการกู้คืน' },
    recoveryShowInDiff: { en: 'Recovery diff', th: 'ตัวอย่างการกู้คืน' },
    recoveryModeNamed: { en: 'Named copy from the interrupted write', th: 'สำเนาที่ระบุจากงานเขียนที่ถูกขัดจังหวะ' },
    recoveryModeOther: { en: 'Another verified copy', th: 'สำเนาที่ตรวจสอบแล้วอื่น' },
    keepDone: { en: 'The notice was cleared. Files were left as they are.', th: 'ล้างประกาศแล้ว ไฟล์ยังคงอยู่ตามเดิม' },
    keepFailed: { en: 'The notice could not be cleared. Files were left unchanged.', th: 'ไม่สามารถล้างประกาศได้ ไฟล์ยังคงเดิม' },
    keepUnavailable: { en: 'This marker has no valid bot identifier, so it cannot be cleared here.', th: 'ประกาศนี้ไม่มีรหัสบอทที่ถูกต้อง จึงล้างที่นี่ไม่ได้' },
    ownerPromptTitle: { en: 'Confirm owner password', th: 'ยืนยันรหัสผ่านเจ้าของ' },
    ownerPromptBody: { en: 'Enter the current owner password for this backup action. It is used once and never saved.', th: 'กรอกรหัสผ่านเจ้าของปัจจุบันสำหรับการกระทำนี้ ใช้ครั้งเดียวและไม่ถูกบันทึก' },
    ownerPasswordRequired: { en: 'Enter the current owner password.', th: 'กรุณากรอกรหัสผ่านเจ้าของปัจจุบัน' },
    confirm: { en: 'Confirm', th: 'ยืนยัน' },
    cancel: { en: 'Cancel', th: 'ยกเลิก' },

    errorFeatureDisabled: { en: 'Backup features are disabled on this PC in this build.', th: 'คุณลักษณะสำรองข้อมูลถูกปิดใช้งานบนเครื่องนี้ในรุ่นนี้' },
    errorPcOnly: { en: 'This backup action is available on the owner PC only.', th: 'การกระทำนี้ใช้ได้เฉพาะเครื่องของเจ้าของ' },
    errorOwnerRequired: { en: 'Owner password required to confirm this change.', th: 'ต้องใช้รหัสผ่านเจ้าของเพื่อยืนยันการเปลี่ยนแปลงนี้' },
    errorOwnerInvalid: { en: 'The owner password is incorrect.', th: 'รหัสผ่านเจ้าของไม่ถูกต้อง' },
    errorOwnerRequiredRead: { en: 'Enter the owner password to unlock local backup reads and previews.', th: 'กรุณากรอกรหัสผ่านเจ้าของเครื่องเพื่อปลดล็อกการอ่านและตัวอย่างข้อมูลสำรองในเครื่อง' },
    errorOwnerInvalidRead: { en: 'The owner password is incorrect. Enter the owner password again to unlock local backup reads and previews.', th: 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง กรุณากรอกรหัสผ่านเจ้าของอีกครั้งเพื่อปลดล็อกการอ่านและตัวอย่างข้อมูลสำรองในเครื่อง' },
    errorOwnerStale: { en: 'The owner password changed while saving. Please confirm again.', th: 'รหัสผ่านเจ้าของเปลี่ยนไประหว่างบันทึก กรุณายืนยันอีกครั้ง' },
    errorRateLimited: { en: 'Too many password attempts. Please wait and try again.', th: 'พยายามรหัสผ่านมากเกินไป กรุณารอแล้วลองอีกครั้ง' },
    errorBusy: { en: 'A backup or write is running. Please try again.', th: 'มีการสำรองข้อมูลหรือการเขียนกำลังทำงาน กรุณาลองอีกครั้ง' },
    errorFolderRequired: { en: 'Choose a valid backup folder before enabling backups.', th: 'เลือกโฟลเดอร์สำรองข้อมูลที่ถูกต้องก่อนเปิดใช้การสำรองข้อมูล' },
    errorCheckoutRefused: { en: 'Folder inside a Git checkout is not allowed. The app always refuses a folder inside a Git checkout.', th: 'ห้ามใช้โฟลเดอร์ใน Git checkout แอปปฏิเสธโฟลเดอร์ที่อยู่ใน Git checkout เสมอ' },
    errorSamePhysicalDisk: { en: 'Folder is on the same physical disk as the bots. Choose a folder on a different physical disk.', th: 'โฟลเดอร์อยู่บนดิสก์เดียวกับบอท กรุณาเลือกโฟลเดอร์บนดิสก์อื่น' },
    errorDiskProbeUnavailable: { en: 'Could not verify physical disk separation for this folder or the disk probe timed out. Choose another folder or try again.', th: 'ตรวจสอบดิสก์จริงของโฟลเดอร์นี้ไม่สำเร็จหรือหมดเวลา กรุณาเลือกโฟลเดอร์อื่นหรือลองอีกครั้ง' },
    errorFolderInvalid: { en: 'The backup folder is not valid. Choose another folder.', th: 'โฟลเดอร์สำรองข้อมูลไม่ถูกต้อง กรุณาเลือกโฟลเดอร์อื่น' },
    errorFolderMissing: { en: 'This folder does not exist yet. Confirm creating it to continue.', th: 'โฟลเดอร์นี้ยังไม่มี กรุณายืนยันการสร้างเพื่อดำเนินการต่อ' },
    errorStalePreview: { en: 'The preview changed. Review the fresh diff before confirming.', th: 'ตัวอย่างการเปลี่ยนแปลงเปลี่ยนไปแล้ว ตรวจสอบ diff ใหม่อีกครั้งก่อนยืนยัน' },
    errorConflict: { en: 'The result could not be confirmed. Check the file locations before choosing recovery.', th: 'ไม่สามารถยืนยันผลลัพธ์ได้ ตรวจสอบตำแหน่งไฟล์ก่อนเลือกการกู้คืน' },
    errorPathUnsupported: { en: 'This file path is too long or has characters the file helper does not support, so the app did not change any files.', th: 'พาธไฟล์ยาวเกินไปหรือมีอักขระที่ตัวช่วยไฟล์ไม่รองรับ แอปจึงไม่ได้เปลี่ยนไฟล์ใดๆ' },
    errorMarkerUnreadable: { en: 'The interrupted-write notice could not be read safely.', th: 'ไม่สามารถอ่านประกาศงานเขียนที่ถูกขัดจังหวะได้อย่างปลอดภัย' },
    errorMarkerUnavailable: { en: 'No interrupted-write notice is available for this bot.', th: 'ไม่มีประกาศงานเขียนที่ถูกขัดจังหวะสำหรับบอทนี้' },
    errorPackUnreadable: { en: 'The chosen backup copy could not be verified.', th: 'ไม่สามารถยืนยันสำเนาสำรองที่เลือกได้' },
    errorCheckpointMismatch: { en: 'The named copy does not match the interrupted write.', th: 'สำเนาที่ระบุไม่ตรงกับงานเขียนที่ถูกขัดจังหวะ' },
    errorBotMismatch: { en: 'The backup copy belongs to a different bot.', th: 'สำเนาสำรองเป็นของบอทอื่น' },
    errorPreviewFailed: { en: 'The preview could not be prepared.', th: 'ไม่สามารถเตรียมตัวอย่างได้' },
    errorConfirmFailed: { en: 'The write could not be prepared.', th: 'ไม่สามารถเตรียมการเขียนได้' },
    errorRecoverPreviewFailed: { en: 'The recovery preview could not be prepared.', th: 'ไม่สามารถเตรียมตัวอย่างการกู้คืนได้' },
    errorRecoverFailed: { en: 'The recovery could not be prepared.', th: 'ไม่สามารถเตรียมการกู้คืนได้' },
    errorPublishUnresolved: { en: 'A backup pack was published but the lock loss stopped its rollback. Check the backups before trying again.', th: 'เผยแพร่แพ็กสำรองข้อมูลแล้วแต่การสูญเสียล็อกทำให้ย้อนกลับไม่สำเร็จ ตรวจสอบข้อมูลสำรองก่อนลองอีกครั้ง' },
    errorSecretFailed: { en: 'The secret exception could not be updated.', th: 'ไม่สามารถอัปเดตข้อยกเว้นความลับได้' },
    errorLockFailed: { en: 'The backup task lock could not be used.', th: 'ไม่สามารถใช้ล็อกงานสำรองข้อมูลได้' },
    errorSettingsUnavailable: { en: 'The settings could not be read. Please try again.', th: 'ไม่สามารถอ่านการตั้งค่าได้ กรุณาลองอีกครั้ง' },
    errorBackupFailed: { en: 'A backup failed.', th: 'การสำรองข้อมูลล้มเหลว' },
    errorBackupIncomplete: { en: 'A backup was only partly completed.', th: 'การสำรองข้อมูลไม่สมบูรณ์' },
    errorBackupDisabled: { en: 'Backups are turned off.', th: 'การสำรองข้อมูลถูกปิดอยู่' },
    errorBackupSkipped: { en: 'The backup run was skipped.', th: 'ข้ามการสำรองข้อมูล' },
    errorBackupSettingsInvalid: { en: 'The saved backup settings are invalid. Check them and try again.', th: 'การตั้งค่าสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง ตรวจสอบแล้วลองอีกครั้ง' },
    errorSettingsWriteFailed: { en: 'The settings could not be saved.', th: 'ไม่สามารถบันทึกการตั้งค่าได้' },
    errorGeneric: { en: 'The backup action could not be completed. Please try again.', th: 'ไม่สามารถทำการสำรองข้อมูลให้เสร็จได้ กรุณาลองอีกครั้ง' },
    errorUnsafeLabel: { en: 'A bot label or path looks like secret material, so nothing was changed.', th: 'ชื่อบอทหรือพาธดูเหมือนข้อมูลลับ จึงไม่ได้เปลี่ยนแปลงสิ่งใด' },
    errorSoulChanged: { en: 'SOUL.md changed while the preview was being prepared. Review the fresh file and try again.', th: 'SOUL.md เปลี่ยนไประหว่างเตรียมตัวอย่าง กรุณาตรวจไฟล์ล่าสุดแล้วลองอีกครั้ง' },
    errorSoulMissing: { en: 'SOUL.md is missing from the bot home, so the rules preview cannot be prepared.', th: 'ไม่พบ SOUL.md ในโฟลเดอร์บอท จึงเตรียมตัวอย่างกฎไม่ได้' },
    errorSoulUnreadable: { en: 'SOUL.md could not be read, so the rules preview cannot be prepared.', th: 'อ่าน SOUL.md ไม่ได้ จึงเตรียมตัวอย่างกฎไม่ได้' },
    errorRulesStoreUnavailable: { en: 'The rules store could not be read.', th: 'อ่านคลังกฎไม่ได้' },
    errorFolderUnset: { en: 'No backup folder is chosen. Choose a folder in backup settings before listing verified copies.', th: 'ยังไม่ได้เลือกโฟลเดอร์สำรองข้อมูล กรุณาเลือกโฟลเดอร์ในการตั้งค่าสำรองข้อมูลก่อนดูรายการสำเนาที่ตรวจสอบแล้ว' },
    errorFolderUnavailable: { en: 'The protected backup folders could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์สำรองข้อมูลที่ควรป้องกันได้' },
    errorPacksUnavailable: { en: 'The verified backup copies could not be read.', th: 'อ่านสำเนาสำรองที่ตรวจสอบแล้วไม่ได้' },
    errorBotListFailed: { en: 'The local bot list could not be read.', th: 'อ่านรายการบอทในเครื่องไม่ได้' },
    errorBotNotResolved: { en: 'The local bot could not be resolved. Refresh the local bot list and try again.', th: 'ไม่สามารถระบุโฟลเดอร์บ้านของบอทในเครื่องได้ กรุณารีเฟรชรายการบอทในเครื่องแล้วลองอีกครั้ง' },
    errorBotAliasCollision: { en: 'The local bots folder or bot home name conflicts with another name (alias collision). Use the exact name on disk.', th: 'ชื่อโฟลเดอร์บอทในเครื่องหรือโฟลเดอร์บ้านของบอทขัดแย้งกับชื่ออื่น (alias collision) กรุณาใช้ชื่อเดียวกับที่อยู่บนดิสก์' },
    errorBotMissingHome: { en: 'The bot home folder does not exist, so this bot cannot be used.', th: 'ไม่พบโฟลเดอร์บ้านของบอท จึงใช้บอทนี้ไม่ได้' },
    errorBotNotListed: { en: 'The selected bot is not in the local bot list. Refresh the local bot list.', th: 'ไม่พบบอทที่เลือกในรายการบอทในเครื่อง กรุณารีเฟรชรายการบอทในเครื่อง' },
    errorBotInvalidId: { en: 'The local bot ID is invalid.', th: 'รหัสบอทในเครื่องไม่ถูกต้อง' },
    errorBotInvalidName: { en: 'A bot name is invalid, so the bot was skipped.', th: 'ชื่อบอทไม่ถูกต้อง จึงข้ามบอทนี้' },
    errorBotDuplicateId: { en: 'The bot ID appears more than once, so the bot was skipped.', th: 'รหัสบอทปรากฏมากกว่าหนึ่งครั้ง จึงข้ามบอทนี้' },
    errorBotDuplicateHome: { en: 'More than one bot uses the same home folder, so they were skipped.', th: 'มีบอทมากกว่าหนึ่งตัวใช้โฟลเดอร์บ้านเดียวกัน จึงข้ามบอทเหล่านี้' },
    errorBotNotDirectory: { en: 'The bot home path is not a folder.', th: 'พาธบ้านของบอทไม่ใช่โฟลเดอร์' },
    errorBotLinkOrReparse: { en: 'The bot home is or contains a link or reparse point.', th: 'โฟลเดอร์บ้านของบอทเป็นหรือมีลิงก์หรือ reparse point' },
    errorBotUnsafeHomePath: { en: 'The bot home path could not be verified.', th: 'ไม่สามารถตรวจสอบพาธบ้านของบอทได้' },
    errorBotHomeIdentity: { en: 'The bot home identity could not be read.', th: 'ไม่สามารถอ่านข้อมูลระบุตัวตนโฟลเดอร์บ้านของบอทได้' },
    errorBotIdentityMismatch: { en: 'The bot home identity changed.', th: 'ข้อมูลระบุตัวตนโฟลเดอร์บ้านของบอทเปลี่ยนไป' },
    errorBotInvalidBinding: { en: 'The bot folder binding is invalid, so the bot was skipped.', th: 'การผูกโฟลเดอร์บอทไม่ถูกต้อง จึงข้ามบอทนี้' },
    errorBotDuplicateBinding: { en: 'The bot folder binding is duplicated, so the bot was skipped.', th: 'การผูกโฟลเดอร์บอทซ้ำกัน จึงข้ามบอทนี้' },
    errorBotInvalidRequest: { en: 'The local bot request is invalid.', th: 'คำขอบอทในเครื่องไม่ถูกต้อง' },
    errorBotsRootMissing: { en: 'The local bots folder does not exist.', th: 'ไม่พบโฟลเดอร์บอทในเครื่อง' },
    errorBotsRootInvalid: { en: 'The local bots folder could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์บอทในเครื่องได้' },
    errorBotsRootUnapproved: { en: 'The local bots folder is not the approved folder.', th: 'โฟลเดอร์บอทในเครื่องไม่ใช่โฟลเดอร์ที่ได้รับอนุญาต' },
    errorBotsRootNotDirectory: { en: 'The local bots folder is not a folder.', th: 'โฟลเดอร์บอทในเครื่องไม่ใช่โฟลเดอร์' },
    errorBotsRootUnsafe: { en: 'The local bots folder is not safe to use.', th: 'โฟลเดอร์บอทในเครื่องไม่ปลอดภัยสำหรับใช้งาน' }
  };

  var BACKUP_BOT_REASON_KEYS = {
    'alias-collision': 'errorBotAliasCollision',
    'missing-home': 'errorBotMissingHome',
    'missing-bots-root': 'errorBotsRootMissing',
    'invalid-bots-root': 'errorBotsRootInvalid',
    'unapproved-bots-root': 'errorBotsRootUnapproved',
    'bots-root-not-directory': 'errorBotsRootNotDirectory',
    'unsafe-bots-root': 'errorBotsRootUnsafe',
    'invalid-bot-id': 'errorBotInvalidId',
    'invalid-bot-name': 'errorBotInvalidName',
    'bot-not-listed': 'errorBotNotListed',
    'duplicate-bot-id': 'errorBotDuplicateId',
    'duplicate-home': 'errorBotDuplicateHome',
    'invalid-binding': 'errorBotInvalidBinding',
    'duplicate-binding': 'errorBotDuplicateBinding',
    'not-directory': 'errorBotNotDirectory',
    'link-or-reparse': 'errorBotLinkOrReparse',
    'unsafe-home-path': 'errorBotUnsafeHomePath',
    'home-identity-unavailable': 'errorBotHomeIdentity',
    'identity-mismatch': 'errorBotIdentityMismatch',
    'invalid-request': 'errorBotInvalidRequest'
  };

  function backupBotReasonLabel(app, reason) {
    var key = Object.prototype.hasOwnProperty.call(BACKUP_BOT_REASON_KEYS, reason)
      ? BACKUP_BOT_REASON_KEYS[reason] : '';
    return key ? backupCopy(app, key) : (reason || backupCopy(app, 'unknownLabel'));
  }

  function backupCopy(app, key, vars) {
    var entry = BACKUP_COPY[key] || { en: key, th: key };
    var text = panelLang(app) === 'en' ? entry.en : entry.th;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function backupIsRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function backupSafeToken(value) {
    return typeof value === 'string' && BACKUP_SAFE_TOKEN_PATTERN.test(value) ? value : '';
  }

  function backupSafeBotId(value) {
    if (typeof value !== 'string' || !BACKUP_BOT_ID_PATTERN.test(value)) return '';
    if (/^[A-Za-z]:/.test(value)) return '';
    return value;
  }

  function backupSafeMarkerBotId(value) {
    if (typeof value !== 'string' || !BACKUP_MARKER_BOT_PATTERN.test(value)) return '';
    if (/^[A-Za-z]:/.test(value)) return '';
    return value;
  }

  function backupSafeBackupId(value) {
    return typeof value === 'string' && BACKUP_BACKUP_ID_PATTERN.test(value) ? value : '';
  }

  function backupSafeCategory(value) {
    return typeof value === 'string' && BACKUP_CATEGORIES.indexOf(value) !== -1 ? value : '';
  }

  function backupSafeRulesTemplate(value) {
    return typeof value === 'string' && BACKUP_RULES_TEMPLATES.indexOf(value) !== -1 ? value : '';
  }

  function backupSafeDueKey(value) {
    return typeof value === 'string' && BACKUP_DUE_KEY_PATTERN.test(value) ? value : '';
  }

  function backupSafePortablePath(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return '';
    if (value !== value.trim()) return '';
    if (/[\u0000-\u001f\u007f]/.test(value)) return '';
    if (value.indexOf('\\') !== -1 || value.charAt(0) === '/' || /^[A-Za-z]:/.test(value)) return '';
    if (typeof value.normalize === 'function' && value !== value.normalize('NFC')) return '';
    var segments = value.split('/');
    for (var i = 0; i < segments.length; i += 1) {
      var segment = segments[i];
      if (!segment || segment === '.' || segment === '..' || segment.length > 255) return '';
      if (BACKUP_WINDOWS_INVALID.test(segment) || /[. ]$/.test(segment)) return '';
      if (BACKUP_RESERVED_NAME.test(segment) || /~\d/.test(segment)) return '';
    }
    return value;
  }

  function backupSafeFolderDisplay(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return '';
    if (/[\u0000-\u001f\u007f]/.test(value)) return '';
    return value;
  }

  function backupSafeMarkerFileName(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 200) return 'marker';
    if (!/^[A-Za-z0-9._-]+$/.test(value) || value.indexOf('..') !== -1) return 'marker';
    return value;
  }

  function backupSafeHash(value) {
    return typeof value === 'string' && BACKUP_HASH_PATTERN.test(value) ? value : '';
  }

  function backupSafeInteger(value, min, max, fallback) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
  }

  function backupSafeAt(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 40) return '';
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ? value : '';
  }

  function backupDefaultSettings() {
    return { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false };
  }

  function normalizeBackupSettings(raw) {
    var record = backupIsRecord(raw) ? raw : {};
    var time = typeof record.time === 'string' && BACKUP_TIME_PATTERN.test(record.time) ? record.time : '03:00';
    var cadence = BACKUP_CADENCES.indexOf(record.cadence) !== -1 ? record.cadence : 'daily';
    var retentionDays = backupSafeInteger(record.retentionDays, 1, 365, 14);
    var folder = typeof record.folder === 'string' && record.folder.length > 0 ? backupSafeFolderDisplay(record.folder) : null;
    var roots = Array.isArray(record.extraSharedRoots) ? record.extraSharedRoots.filter(function (entry) { return typeof entry === 'string'; }) : [];
    return {
      enabled: record.enabled === true, time: time, cadence: cadence, retentionDays: retentionDays,
      folder: folder || null, extraSharedRoots: roots, notifyWindowsOnFailure: record.notifyWindowsOnFailure === true
    };
  }

  function normalizeBackupFolder(raw) {
    var record = backupIsRecord(raw) ? raw : {};
    var state = BACKUP_FOLDER_STATES.indexOf(record.state) !== -1 ? record.state : 'unset';
    var warnings = Array.isArray(record.warnings)
      ? record.warnings.filter(function (entry) { return entry === 'same-disk'; })
      : [];
    return {
      state: state,
      folder: typeof record.folder === 'string' && record.folder.length > 0 ? backupSafeFolderDisplay(record.folder) : null,
      warnings: warnings,
      reason: backupSafeToken(record.reason)
    };
  }

  function normalizeBackupSettingsReply(raw) {
    if (!backupIsRecord(raw)) return { ok: false, code: 'invalid-response', reason: '' };
    if (raw.ok !== true) return { ok: false, code: backupSafeToken(raw.code) || 'settings-load-failed', reason: backupSafeToken(raw.reason) };
    return {
      ok: true,
      settings: normalizeBackupSettings(raw.settings),
      folder: normalizeBackupFolder(raw.folder),
      warnings: Array.isArray(raw.folder && raw.folder.warnings)
        ? raw.folder.warnings.filter(function (entry) { return entry === 'same-disk'; })
        : []
    };
  }

  function normalizeOmission(raw) {
    if (!backupIsRecord(raw)) return null;
    var reason = BACKUP_OMISSION_REASONS.indexOf(raw.reason) !== -1 ? raw.reason : 'unknown';
    var path = raw.path === null || raw.path === undefined ? null : (backupSafePortablePath(raw.path) || null);
    var folder = null;
    if (raw.folder === '') folder = '';
    else if (typeof raw.folder === 'string') folder = backupSafePortablePath(raw.folder) || null;
    var lines = [];
    if (Array.isArray(raw.lines)) {
      for (var i = 0; i < raw.lines.length && lines.length < 200; i += 1) {
        var line = raw.lines[i];
        if (typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 && lines.indexOf(line) === -1) lines.push(line);
      }
      lines.sort(function (a, b) { return a - b; });
    }
    var linesTruncated = raw.linesTruncated === true || (Array.isArray(raw.lines) && raw.lines.length > lines.length);
    return {
      path: path,
      folder: folder,
      reason: reason,
      lines: lines,
      linesTruncated: linesTruncated,
      unrecordable: raw.unrecordable === true
    };
  }

  function normalizeOmissionList(raw) {
    if (!Array.isArray(raw)) return [];
    var result = [];
    for (var i = 0; i < raw.length; i += 1) {
      var entry = normalizeOmission(raw[i]);
      if (entry) result.push(entry);
    }
    return result;
  }

  function normalizeStatusEvent(raw, index) {
    if (!backupIsRecord(raw)) return null;
    if (raw.kind !== 'failed' && raw.kind !== 'incomplete') return null;
    return {
      seq: backupSafeInteger(raw.seq, 0, Number.MAX_SAFE_INTEGER, index + 1),
      kind: raw.kind,
      dueKey: backupSafeDueKey(raw.dueKey) || 'unknown',
      botId: backupSafeBotId(raw.botId) || null,
      code: BACKUP_NOTIFY_CODES.indexOf(raw.code) !== -1 ? raw.code : 'backup-attention',
      at: backupSafeAt(raw.at)
    };
  }

  function normalizeStatusData(raw) {
    var record = backupIsRecord(raw) ? raw : {};
    var events = [];
    if (Array.isArray(record.events)) {
      for (var i = 0; i < record.events.length; i += 1) {
        var event = normalizeStatusEvent(record.events[i], i);
        if (event) events.push(event);
      }
    }
    var failed = 0;
    var incomplete = 0;
    var bots = Object.create(null);
    events.forEach(function (event) {
      if (event.kind === 'failed') failed += 1;
      else incomplete += 1;
      if (event.botId) bots[event.botId] = true;
    });
    return {
      events: events,
      latest: events.length ? events[events.length - 1] : null,
      summary: { total: events.length, failed: failed, incomplete: incomplete, affectedBots: Object.keys(bots).length },
      windowsNotificationsEnabled: record.windowsNotificationsEnabled === true
    };
  }

  function normalizeScheduleBot(raw) {
    if (!backupIsRecord(raw)) return null;
    var outcome = BACKUP_OUTCOMES.indexOf(raw.outcome) !== -1 ? raw.outcome : 'failed';
    return {
      botId: backupSafeBotId(raw.botId) || null,
      dueKey: backupSafeDueKey(raw.dueKey) || 'unknown',
      outcome: outcome,
      code: BACKUP_NOTIFY_CODES.indexOf(raw.code) !== -1 ? raw.code : 'backup-attention',
      reason: backupSafeToken(raw.reason),
      omissions: normalizeOmissionList(raw.omissions),
      omissionsTruncated: raw.omissionsTruncated === true,
      at: backupSafeAt(raw.at),
      lastCompleteDay: backupSafeDueKey(raw.lastCompleteDay) || null
    };
  }

  function normalizeUnresolvedPublication(raw) {
    if (!backupIsRecord(raw)) return null;
    return {
      category: backupSafeCategory(raw.category) || backupSafeToken(raw.category) || 'unknown',
      backupId: backupSafeBackupId(raw.backupId) || backupSafeToken(raw.backupId) || 'unknown',
      botId: backupSafeBotId(raw.botId) || 'unknown'
    };
  }

  function normalizeScheduleData(raw) {
    var record = backupIsRecord(raw) ? raw : {};
    var state = BACKUP_SCHEDULE_STATES.indexOf(record.state) !== -1 ? record.state : 'idle';
    var lastOutcome = null;
    if (backupIsRecord(record.lastOutcome) && ['ok', 'failed', 'incomplete'].indexOf(record.lastOutcome.code) !== -1) {
      lastOutcome = {
        dueKey: backupSafeDueKey(record.lastOutcome.dueKey) || 'unknown',
        code: record.lastOutcome.code,
        at: backupSafeAt(record.lastOutcome.at)
      };
    }
    var bots = [];
    if (Array.isArray(record.bots)) {
      for (var i = 0; i < record.bots.length; i += 1) {
        var bot = normalizeScheduleBot(record.bots[i]);
        if (bot) bots.push(bot);
      }
    }
    return {
      state: state,
      dueKey: backupSafeDueKey(record.dueKey) || null,
      lastOutcome: lastOutcome,
      bots: bots,
      unresolvedPublication: normalizeUnresolvedPublication(record.unresolvedPublication)
    };
  }

  function normalizeRunRetention(raw) {
    if (!backupIsRecord(raw)) return null;
    var deleted = [];
    if (Array.isArray(raw.pruneDeleted)) {
      for (var i = 0; i < raw.pruneDeleted.length; i += 1) {
        var item = raw.pruneDeleted[i];
        if (!backupIsRecord(item)) continue;
        deleted.push({
          category: backupSafeToken(item.category) || 'unknown',
          backupId: backupSafeToken(item.backupId) || 'unknown',
          botId: backupSafeBotId(item.botId) || null
        });
      }
    }
    var skipped = [];
    if (Array.isArray(raw.pruneSkipped)) {
      for (var j = 0; j < raw.pruneSkipped.length; j += 1) {
        var skip = raw.pruneSkipped[j];
        if (!backupIsRecord(skip)) continue;
        skipped.push({
          category: backupSafeToken(skip.category) || 'unknown',
          backupId: backupSafeToken(skip.backupId) || 'unknown',
          reason: backupSafeToken(skip.reason) || 'unknown'
        });
      }
    }
    var failed = null;
    if (backupIsRecord(raw.pruneFailed)) {
      failed = {
        category: backupSafeToken(raw.pruneFailed.category) || null,
        backupId: backupSafeToken(raw.pruneFailed.backupId) || null,
        reason: backupSafeToken(raw.pruneFailed.reason) || 'unknown'
      };
    }
    return {
      cleanerCode: backupSafeToken(raw.cleanerCode) || 'unknown',
      cleanerReason: backupSafeToken(raw.cleanerReason) || null,
      cleanerDeletedCount: backupSafeInteger(raw.cleanerDeletedCount, 0, Number.MAX_SAFE_INTEGER, 0),
      cleanerKeptCount: backupSafeInteger(raw.cleanerKeptCount, 0, Number.MAX_SAFE_INTEGER, 0),
      pruneCode: backupSafeToken(raw.pruneCode) || 'unknown',
      pruneReason: backupSafeToken(raw.pruneReason) || null,
      pruneDeletedCount: backupSafeInteger(raw.pruneDeletedCount, 0, Number.MAX_SAFE_INTEGER, 0),
      pruneDeleted: deleted,
      pruneSkipped: skipped,
      pruneFailed: failed
    };
  }

  function normalizeRunDetail(raw, fallbackCode) {
    if (!backupIsRecord(raw)) return null;
    var bots = [];
    if (Array.isArray(raw.bots)) {
      for (var i = 0; i < raw.bots.length; i += 1) {
        var bot = normalizeScheduleBot(raw.bots[i]);
        if (bot) bots.push(bot);
      }
    }
    var locations = Array.isArray(raw.locations)
      ? raw.locations.filter(function (entry) { return typeof entry === 'string' && entry.length > 0 && entry.length <= 1024; })
      : [];
    var warnings = Array.isArray(raw.warnings)
      ? raw.warnings.filter(function (entry) { return entry === 'same-disk'; })
      : [];
    return {
      code: backupSafeToken(raw.code) || fallbackCode || 'error',
      reason: backupSafeToken(raw.reason),
      status: backupSafeInteger(raw.status, 0, 999, 0),
      warnings: warnings,
      locations: locations,
      marker: backupIsRecord(raw.marker) ? raw.marker : null,
      unresolvedPublication: normalizeUnresolvedPublication(raw.unresolvedPublication),
      dueKey: backupSafeDueKey(raw.dueKey) || null,
      at: backupSafeAt(raw.at),
      bots: bots,
      retention: normalizeRunRetention(raw.retention)
    };
  }

  function normalizeBackupStatusReply(raw) {
    if (!backupIsRecord(raw)) return { ok: false, code: 'invalid-response', reason: '' };
    if (raw.ok !== true) return { ok: false, code: backupSafeToken(raw.code) || 'status-load-failed', reason: backupSafeToken(raw.reason) };
    return { ok: true, status: normalizeStatusData(raw.status), schedule: normalizeScheduleData(raw.schedule) };
  }

  function normalizeKeptEntry(raw) {
    if (!backupIsRecord(raw)) return null;
    var status = backupSafeToken(raw.status) || 'unknown';
    return {
      path: backupSafePortablePath(raw.path) || null,
      status: status
    };
  }

  function normalizeMarker(raw) {
    if (!backupIsRecord(raw)) return null;
    var fileName = backupSafeMarkerFileName(raw.fileName);
    var status = ['present', 'invalid', 'unreadable', 'unsafe', 'invalid-bot-id'].indexOf(raw.status) !== -1 ? raw.status : 'unreadable';
    var botId = backupSafeMarkerBotId(raw.botId);
    if (!botId && status !== 'invalid-bot-id' && fileName.endsWith('.json')) {
      botId = backupSafeMarkerBotId(fileName.slice(0, -'.json'.length));
    }
    if (!botId && status === 'invalid-bot-id') {
      botId = '';
    }
    var checkpointStatus = ['verified', 'unreadable', 'digest-mismatch', 'folder-unavailable', 'unknown'].indexOf(raw.checkpointStatus) !== -1
      ? raw.checkpointStatus : 'unknown';
    if (status !== 'present') checkpointStatus = 'unknown';
    var kept = [];
    if (Array.isArray(raw.kept)) {
      for (var i = 0; i < raw.kept.length; i += 1) {
        var entry = normalizeKeptEntry(raw.kept[i]);
        if (entry) kept.push(entry);
      }
    }
    return {
      status: status,
      botId: botId || null,
      fileName: fileName,
      checkpointStatus: checkpointStatus,
      kept: kept
    };
  }

  function normalizeInterruptedReply(raw) {
    if (!backupIsRecord(raw)) return { ok: false, code: 'invalid-response', reason: '' };
    if (raw.ok !== true) return { ok: false, code: backupSafeToken(raw.code) || 'interrupted-load-failed', reason: backupSafeToken(raw.reason) };
    var markers = [];
    if (Array.isArray(raw.markers)) {
      for (var i = 0; i < raw.markers.length; i += 1) {
        var marker = normalizeMarker(raw.markers[i]);
        if (marker) markers.push(marker);
      }
    }
    return { ok: true, markers: markers };
  }

  function normalizeBeforeLeaf(raw) {
    if (!backupIsRecord(raw)) return { kind: 'unknown', bytes: 0, sha256: '' };
    if (raw.kind === 'absent') return { kind: 'absent', bytes: 0, sha256: '' };
    if (raw.kind === 'file') {
      return {
        kind: 'file',
        bytes: backupSafeInteger(raw.bytes, 0, Number.MAX_SAFE_INTEGER, 0),
        sha256: backupSafeHash(raw.sha256)
      };
    }
    return { kind: 'unknown', bytes: 0, sha256: '' };
  }

  function backupSafeLineText(value) {
    if (typeof value !== 'string') return '';
    var cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    return cleaned.length > BACKUP_LINE_DIFF_MAX_LINE_CHARS ? cleaned.slice(0, BACKUP_LINE_DIFF_MAX_LINE_CHARS) : cleaned;
  }

  function normalizeLineDiffLine(raw) {
    if (!backupIsRecord(raw)) return null;
    var type = BACKUP_LINE_DIFF_TYPES.indexOf(raw.type) !== -1 ? raw.type : 'context';
    var oldLine = typeof raw.oldLine === 'number' && Number.isSafeInteger(raw.oldLine) && raw.oldLine >= 1 ? raw.oldLine : null;
    var newLine = typeof raw.newLine === 'number' && Number.isSafeInteger(raw.newLine) && raw.newLine >= 1 ? raw.newLine : null;
    var redacted = raw.redacted === true;
    var line = {
      type: type,
      oldLine: oldLine,
      newLine: newLine,
      redacted: redacted,
      textTruncated: raw.textTruncated === true
    };
    // Redacted lines are line-number-only markers: never keep hostile text.
    if (!redacted && typeof raw.text === 'string') line.text = backupSafeLineText(raw.text);
    return line;
  }

  function normalizeLineDiff(raw) {
    if (!backupIsRecord(raw)) {
      return { available: false, reason: 'unknown', hunks: [], truncated: false, redactedLines: 0 };
    }
    var available = raw.available === true;
    var reason = '';
    if (!available) {
      reason = BACKUP_LINE_DIFF_REASONS.indexOf(raw.reason) !== -1 ? raw.reason : 'unknown';
    }
    var hunks = [];
    var totalLines = 0;
    if (Array.isArray(raw.hunks)) {
      for (var i = 0; i < raw.hunks.length && hunks.length < BACKUP_LINE_DIFF_MAX_HUNKS; i += 1) {
        var hunk = raw.hunks[i];
        if (!backupIsRecord(hunk)) continue;
        var lines = [];
        var rawLines = Array.isArray(hunk.lines) ? hunk.lines : [];
        for (var j = 0; j < rawLines.length && totalLines < BACKUP_LINE_DIFF_MAX_LINES; j += 1) {
          var line = normalizeLineDiffLine(rawLines[j]);
          if (!line) continue;
          lines.push(line);
          totalLines += 1;
        }
        hunks.push({
          oldStart: backupSafeInteger(hunk.oldStart, 0, 1000000000, 0),
          oldLines: backupSafeInteger(hunk.oldLines, 0, 1000000000, 0),
          newStart: backupSafeInteger(hunk.newStart, 0, 1000000000, 0),
          newLines: backupSafeInteger(hunk.newLines, 0, 1000000000, 0),
          lines: lines
        });
      }
    }
    return {
      available: available,
      reason: reason,
      hunks: hunks,
      truncated: raw.truncated === true,
      redactedLines: backupSafeInteger(raw.redactedLines, 0, 1000000000, 0)
    };
  }

  function backupSafeBotName(value) {
    if (typeof value !== 'string') return '';
    var cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
    if (/[\\/]/.test(cleaned) || /^[A-Za-z]:/.test(cleaned)) return '[masked]';
    return cleaned;
  }

  function normalizeLocalBot(raw) {
    if (!backupIsRecord(raw)) return null;
    var status = raw.status === 'resolved' ? 'resolved' : 'unresolved';
    return {
      botId: backupSafeBotId(raw.botId) || null,
      name: backupSafeBotName(raw.name),
      status: status,
      reason: status === 'unresolved' ? (backupSafeToken(raw.reason) || 'unknown') : ''
    };
  }

  function normalizeLocalBots(raw) {
    var result = [];
    if (!Array.isArray(raw)) return result;
    for (var i = 0; i < raw.length && result.length < 200; i += 1) {
      var bot = normalizeLocalBot(raw[i]);
      if (bot) result.push(bot);
    }
    return result;
  }

  function normalizeVerifiedPack(raw) {
    if (!backupIsRecord(raw)) return null;
    var backupId = backupSafeBackupId(raw.backupId);
    var category = backupSafeCategory(raw.category);
    var createdAt = backupSafeAt(raw.createdAt);
    var manifestSha256 = backupSafeHash(raw.manifestSha256);
    if (!backupId || !category || !createdAt || !manifestSha256) return null;
    var partial = raw.partial === true;
    return {
      backupId: backupId,
      botId: backupSafeBotId(raw.botId) || null,
      category: category,
      createdAt: createdAt,
      complete: raw.complete === true && !partial,
      partial: partial,
      manifestSha256: manifestSha256
    };
  }

  function normalizeVerifiedPacks(raw) {
    var result = [];
    if (!Array.isArray(raw)) return result;
    for (var i = 0; i < raw.length && result.length < 500; i += 1) {
      var pack = normalizeVerifiedPack(raw[i]);
      if (pack) result.push(pack);
    }
    return result;
  }

  function normalizeSkippedPack(raw) {
    if (!backupIsRecord(raw)) return null;
    var reason = BACKUP_PACK_SKIP_REASONS.indexOf(raw.reason) !== -1 ? raw.reason : 'unknown';
    var category = backupSafeCategory(raw.category) || backupSafeToken(raw.category) || 'unknown';
    var backupId = backupSafeBackupId(raw.backupId) || backupSafeToken(raw.backupId) || '';
    return { category: category, backupId: backupId, reason: reason };
  }

  function normalizeSkippedPacks(raw) {
    var result = [];
    if (!Array.isArray(raw)) return result;
    for (var i = 0; i < raw.length && result.length < 500; i += 1) {
      var skipped = normalizeSkippedPack(raw[i]);
      if (skipped) result.push(skipped);
    }
    return result;
  }

  function normalizeDiffEntry(raw) {
    if (!backupIsRecord(raw)) return null;
    var status = BACKUP_DIFF_STATUSES.indexOf(raw.status) !== -1 ? raw.status : 'unknown';
    return {
      path: backupSafePortablePath(raw.path) || '',
      status: status,
      bytes: backupSafeInteger(raw.bytes, 0, Number.MAX_SAFE_INTEGER, 0),
      sha256: backupSafeHash(raw.sha256),
      before: normalizeBeforeLeaf(raw.before),
      lineDiff: normalizeLineDiff(raw.lineDiff)
    };
  }

  function normalizeRemovablePaths(raw) {
    if (!Array.isArray(raw)) return [];
    var result = [];
    for (var i = 0; i < raw.length; i += 1) {
      var entry = raw[i];
      var path = backupIsRecord(entry) ? backupSafePortablePath(entry.path) : backupSafePortablePath(entry);
      if (path && result.indexOf(path) === -1) result.push(path);
    }
    return result;
  }

  function normalizePreviewCore(raw) {
    var record = backupIsRecord(raw) ? raw : {};
    var diff = [];
    if (Array.isArray(record.diff)) {
      for (var i = 0; i < record.diff.length; i += 1) {
        var entry = normalizeDiffEntry(record.diff[i]);
        if (entry) diff.push(entry);
      }
    }
    var newer = [];
    if (Array.isArray(record.newer)) {
      for (var j = 0; j < record.newer.length; j += 1) {
        var newerPath = backupSafePortablePath(record.newer[j]);
        if (newerPath && newer.indexOf(newerPath) === -1) newer.push(newerPath);
      }
    }
    var removable = normalizeRemovablePaths(record.removable);
    if (Array.isArray(record.removable)) {
      for (var k = 0; k < record.removable.length; k += 1) {
        var item = record.removable[k];
        if (backupIsRecord(item) && item.path && backupSafePortablePath(item.path) && removable.indexOf(item.path) === -1) {
          removable.push(item.path);
        }
      }
    }
    return {
      diff: diff,
      newer: newer,
      removable: removable,
      omissions: normalizeOmissionList(record.omissions),
      omissionsTruncated: record.omissionsTruncated === true || record.manifestTruncated === true
        || !!(backupIsRecord(record.manifest) && record.manifest.omissionsTruncated === true),
      manifestTruncated: record.manifestTruncated === true
        || !!(backupIsRecord(record.manifest) && record.manifest.omissionsTruncated === true),
      diffTruncated: record.diffTruncated === true,
      canConfirm: backupIsRecord(record.binding)
    };
  }

  function normalizeBackupPreviewReply(raw) {
    if (!backupIsRecord(raw)) return { ok: false, code: 'invalid-response', reason: '' };
    if (raw.ok !== true) return { ok: false, code: backupSafeToken(raw.code) || 'preview-failed', reason: backupSafeToken(raw.reason) };
    var core = normalizePreviewCore(raw);
    core.ok = true;
    core.kind = raw.kind === 'restore' ? 'restore' : (raw.kind === 'rules' ? 'rules' : '');
    return core;
  }

  function normalizeRecoveryPreviewReply(raw) {
    if (!backupIsRecord(raw)) return { ok: false, code: 'invalid-response', reason: '' };
    if (raw.ok !== true) return { ok: false, code: backupSafeToken(raw.code) || 'recover-preview-failed', reason: backupSafeToken(raw.reason) };
    var core = normalizePreviewCore(raw);
    core.ok = true;
    core.mode = raw.mode === 'restore-other' ? 'restore-other' : 'restore-named';
    return core;
  }

  function backupUnresolvedView(raw) {
    if (!backupIsRecord(raw)) return null;
    return {
      category: backupSafeCategory(raw.category) || backupSafeToken(raw.category) || 'unknown',
      backupId: backupSafeBackupId(raw.backupId) || backupSafeToken(raw.backupId) || 'unknown',
      botId: backupSafeBotId(raw.botId) || 'unknown'
    };
  }

  function backupErrorText(app, info, options) {
    var record = backupIsRecord(info) ? info : {};
    var code = typeof record.code === 'string' ? record.code : '';
    var reason = typeof record.reason === 'string' ? record.reason : '';
    var readContext = !!(options && options.readContext === true);
    if (readContext) {
      var reauthRequired = code === 'OWNER_REAUTH_REQUIRED' || code === 'OWNER_PASSWORD_REQUIRED'
        || reason === 'owner-reauth' || reason === 'owner-reauth-required' || reason === 'owner-password-required';
      if (reauthRequired) return backupCopy(app, 'errorOwnerRequiredRead');
      if (code === 'OWNER_REAUTH_INVALID' || code === 'INVALID_PASSWORD'
        || reason === 'owner-reauth-invalid' || reason === 'owner-password-invalid') {
        return backupCopy(app, 'errorOwnerInvalidRead');
      }
    }
    if (reason === 'publish-unresolved') return backupCopy(app, 'errorPublishUnresolved');
    // The backend reports same-disk and disk-probe refusals as
    // `folder-invalid` with a specific reason. Show that exact reason instead
    // of collapsing it into the generic folder-invalid message.
    var reasonPriority = {
      'same-physical-disk': 'errorSamePhysicalDisk',
      'disk-probe-unavailable': 'errorDiskProbeUnavailable',
      'checkout-refused': 'errorCheckoutRefused'
    };
    if (reason && Object.prototype.hasOwnProperty.call(reasonPriority, reason)) return backupCopy(app, reasonPriority[reason]);
    var map = {
      FEATURE_DISABLED: 'errorFeatureDisabled',
      PC_ONLY_ACTION: 'errorPcOnly',
      OWNER_REAUTH_REQUIRED: 'errorOwnerRequired',
      OWNER_PASSWORD_REQUIRED: 'errorOwnerRequired',
      OWNER_REAUTH_INVALID: 'errorOwnerInvalid',
      INVALID_PASSWORD: 'errorOwnerInvalid',
      OWNER_REAUTH_STALE: 'errorOwnerStale',
      RATE_LIMITED: 'errorRateLimited',
      TOO_MANY_ATTEMPTS: 'errorRateLimited',
      'owner-reauth': 'errorOwnerRequired',
      'owner-reauth-required': 'errorOwnerRequired',
      'owner-reauth-invalid': 'errorOwnerInvalid',
      'owner-reauth-stale': 'errorOwnerStale',
      busy: 'errorBusy',
      'folder-required': 'errorFolderRequired',
      'folder-unset': 'errorFolderUnset',
      'folder-unavailable': 'errorFolderUnavailable',
      'packs-unavailable': 'errorPacksUnavailable',
      'BOT_LIST_FAILED': 'errorBotListFailed',
      'bot-list-failed': 'errorBotListFailed',
      'BOT_NOT_RESOLVED': 'errorBotNotResolved',
      'bot-not-resolved': 'errorBotNotResolved',
      'checkout-refused': 'errorCheckoutRefused',
      'same-physical-disk': 'errorSamePhysicalDisk',
      'disk-probe-unavailable': 'errorDiskProbeUnavailable',
      'folder-invalid': 'errorFolderInvalid',
      'folder-missing': 'errorFolderMissing',
      'unsafe-label': 'errorUnsafeLabel',
      'soul-changed': 'errorSoulChanged',
      'soul-missing': 'errorSoulMissing',
      'soul-unreadable': 'errorSoulUnreadable',
      'rules-store-unavailable': 'errorRulesStoreUnavailable',
      TEMPLATE_ID_REQUIRED: 'previewTemplateInvalid',
      STALE_PREVIEW: 'errorStalePreview',
      conflict: 'errorConflict',
      'path-unsupported': 'errorPathUnsupported',
      'marker-unreadable': 'errorMarkerUnreadable',
      'marker-unavailable': 'errorMarkerUnavailable',
      'pack-unreadable': 'errorPackUnreadable',
      'checkpoint-mismatch': 'errorCheckpointMismatch',
      'bot-mismatch': 'errorBotMismatch',
      'preview-failed': 'errorPreviewFailed',
      'confirm-failed': 'errorConfirmFailed',
      'recover-preview-failed': 'errorRecoverPreviewFailed',
      'recover-failed': 'errorRecoverFailed',
      'publish-unresolved': 'errorPublishUnresolved',
      'backup-failed': 'errorBackupFailed',
      'backup-incomplete': 'errorBackupIncomplete',
      disabled: 'errorBackupDisabled',
      skipped: 'errorBackupSkipped',
      'approval-failed': 'errorSecretFailed',
      'marker-removal-failed': 'keepFailed',
      'marker-unsafe': 'keepFailed',
      'invalid-bot-id': 'keepFailed',
      LOCK_FAILED: 'errorLockFailed',
      SETTINGS_UNAVAILABLE: 'errorSettingsUnavailable',
      'backup-settings-invalid': 'errorBackupSettingsInvalid',
      SETTINGS_WRITE_FAILED: 'errorSettingsWriteFailed',
      'invalid-time': 'invalidTime',
      'invalid-retention-days': 'invalidRetention',
      'invalid-cadence': 'invalidCadence',
      'owner-password-required': 'passwordRequired'
    };
    var key = Object.prototype.hasOwnProperty.call(map, code) ? map[code] : '';
    if (!key && reason && Object.prototype.hasOwnProperty.call(map, reason)) key = map[reason];
    if (!key && code && Object.prototype.hasOwnProperty.call(BACKUP_BOT_REASON_KEYS, code)) key = BACKUP_BOT_REASON_KEYS[code];
    if (!key && reason && Object.prototype.hasOwnProperty.call(BACKUP_BOT_REASON_KEYS, reason)) key = BACKUP_BOT_REASON_KEYS[reason];
    if (key) return backupCopy(app, key);
    // Only allowlisted diagnostic codes are rendered; any unrecognized response
    // text (credential-shaped strings, relative filenames, etc.) stays generic.
    return backupCopy(app, 'errorGeneric');
  }

  function backupStateLabel(app, state) {
    var key = 'state_' + String(state || 'idle').replace(/-/g, '_');
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'state_unavailable');
  }

  function backupOutcomeLabel(app, outcome) {
    var key = 'outcome_' + outcome;
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'outcome_failed');
  }

  function backupCodeLabel(app, code) {
    var key = 'code_' + String(code || 'backup-attention').replace(/-/g, '_');
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'code_backup_attention');
  }

  function backupOmissionReasonLabel(app, reason) {
    var key = 'omission_' + String(reason || 'unknown').replace(/-/g, '_');
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'omission_unknown');
  }

  function backupDiffStatusLabel(app, status) {
    var key = 'diffStatus_' + status;
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'diffStatus_unknown');
  }

  function backupLineDiffReasonLabel(app, reason) {
    var key = 'lineDiffReason_' + String(reason || 'unknown').replace(/-/g, '_');
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'lineDiffReason_unknown');
  }

  function backupPackSkipReasonLabel(app, reason) {
    var key = 'packSkip_' + String(reason || 'unknown').replace(/-/g, '_');
    return BACKUP_COPY[key] ? backupCopy(app, key) : backupCopy(app, 'packSkip_unknown');
  }

  function backupFormatTime(app, at) {
    if (typeof at !== 'string' || at.length === 0 || at.length > 40) return '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at)) return '';
    if (app && typeof app.formatRelative === 'function') {
      try { return String(app.formatRelative(at) || ''); } catch (error) { return ''; }
    }
    return '';
  }

  function backupOutcomeText(app, outcome) {
    if (!backupIsRecord(outcome)) return '';
    var code = outcome.code === 'keep-cleared' ? 'untouched' : outcome.code;
    if (code === 'done') return backupCopy(app, 'outcomeDone');
    if (code === 'untouched') return backupCopy(app, 'outcomeUntouched');
    if (code === 'conflict') return backupCopy(app, 'outcomeConflict');
    if (code === 'busy') return backupCopy(app, 'outcomeBusy');
    if (code === 'folder-required') return backupCopy(app, 'errorFolderRequired');
    if (code === 'path-unsupported') return backupCopy(app, 'errorPathUnsupported');
    return backupErrorText(app, outcome);
  }

  function backupLocationsText(app, outcome) {
    if (!backupIsRecord(outcome) || !Array.isArray(outcome.locations)) return '';
    var locations = [];
    for (var i = 0; i < outcome.locations.length; i += 1) {
      var path = backupSafePortablePath(outcome.locations[i]);
      if (path && locations.indexOf(path) === -1) locations.push(path);
    }
    return locations.length ? locations.join(', ') : '';
  }

  function backupRenderNotice(app, text, kind, attrs) {
    if (!text) return '';
    var cls = kind === 'danger' || kind === 'warning' ? 'alert warn' : (kind === 'info' ? 'alert info' : 'alert');
    if (kind === 'danger') cls = 'alert danger';
    return '<div class="' + cls + '" role="' + (kind === 'danger' || kind === 'error' ? 'alert' : 'status') + '"' + (attrs || '') + '>' + esc(text) + '</div>';
  }

  function backupRenderErrorBox(app, info, attrName, options) {
    if (!info) return '';
    var message = backupErrorText(app, info, options);
    var locations = backupLocationsText(app, info);
    var extra = locations ? ' <span class="hint">' + esc(backupCopy(app, 'outcomeLocations', { locations: locations })) + '</span>' : '';
    var marker = backupIsRecord(info.marker) ? '<p class="hint">' + esc(backupCopy(app, 'outcomeMarker')) + '</p>' : '';
    var unresolvedInfo = backupUnresolvedView(info.unresolvedPublication);
    var unresolvedText = unresolvedInfo
      ? '<p class="hint">' + esc(backupCopy(app, 'unresolvedIds', { category: unresolvedInfo.category, backupId: unresolvedInfo.backupId, botId: unresolvedInfo.botId })) + '</p>'
      : '';
    var kind = info.code === 'folder-missing' ? 'warn' : 'danger';
    return '<div class="alert ' + kind + '" role="alert" ' + (attrName || '') + '>' + esc(message) + extra + marker + unresolvedText + '</div>';
  }

  function backupClearPasswords(root) {
    if (!root) return;
    var gate = global.OrcaRenderGate;
    if (gate && typeof gate.clearPasswords === 'function') {
      gate.clearPasswords(root);
      return;
    }
    if (typeof root.querySelectorAll !== 'function') return;
    var inputs = root.querySelectorAll('input[type="password"]');
    Array.prototype.forEach.call(inputs || [], function (input) {
      try { input.value = ''; } catch (error) { /* ignore */ }
    });
  }

  function normalizeBackupSaveDraft(raw) {
    if (!backupIsRecord(raw)) return null;
    var draft = {};
    if (typeof raw.enabled === 'boolean') draft.enabled = raw.enabled;
    if (typeof raw.time === 'string') draft.time = raw.time;
    if (raw.cadence === 'daily' || raw.cadence === 'weekly') draft.cadence = raw.cadence;
    if (typeof raw.retentionDays === 'string' || typeof raw.retentionDays === 'number') {
      draft.retentionDays = raw.retentionDays;
    }
    if (typeof raw.folder === 'string') draft.folder = raw.folder;
    return Object.keys(draft).length ? draft : null;
  }

  function backupView(app) {
    var raw = app && backupIsRecord(app.backup) ? app.backup : {};
    var status = normalizeStatusData(raw.status);
    var schedule = normalizeScheduleData(raw.schedule);
    var settingsView = normalizeBackupSettings(raw.settings);
    var markers = [];
    if (Array.isArray(raw.markers)) {
      for (var i = 0; i < raw.markers.length; i += 1) {
        var marker = normalizeMarker(raw.markers[i]);
        if (marker) markers.push(marker);
      }
    }
    var preview = raw.preview ? normalizeBackupPreviewReply(raw.preview) : null;
    var recovery = raw.recovery ? normalizeRecoveryPreviewReply(raw.recovery) : null;
    var packsFor = null;
    if (backupIsRecord(raw.verifiedPacksFor)) {
      packsFor = {
        botId: backupSafeBotId(raw.verifiedPacksFor.botId) || null,
        category: backupSafeCategory(raw.verifiedPacksFor.category) || null
      };
    }
    return {
      raw: raw,
      loading: raw.loading === true,
      loaded: raw.loaded === true,
      settingsDisabled: raw.settingsDisabled === true,
      statusDisabled: raw.statusDisabled === true,
      restoreDisabled: raw.restoreDisabled === true,
      rulesDisabled: raw.rulesDisabled === true,
      retryDisabled: raw.retryDisabled === true,
      approvalDisabled: raw.approvalDisabled === true,
      pcOnly: raw.pcOnly === true,
      settingsLoaded: raw.settingsLoaded === true,
      statusLoaded: raw.statusLoaded === true,
      markersLoaded: raw.markersLoaded === true,
      settingsError: backupIsRecord(raw.settingsError) ? raw.settingsError : null,
      statusError: backupIsRecord(raw.statusError) ? raw.statusError : null,
      markersError: backupIsRecord(raw.markersError) ? raw.markersError : null,
      settings: settingsView,
      folder: normalizeBackupFolder(raw.folder),
      status: status,
      schedule: schedule,
      markers: markers,
      localBots: normalizeLocalBots(raw.localBots),
      localBotsLoading: raw.localBotsLoading === true,
      localBotsLoaded: raw.localBotsLoaded === true,
      localBotsDisabled: raw.localBotsDisabled === true,
      localBotsError: backupIsRecord(raw.localBotsError) ? raw.localBotsError : null,
      verifiedPacks: normalizeVerifiedPacks(raw.verifiedPacks),
      verifiedPacksSkipped: normalizeSkippedPacks(raw.verifiedPacksSkipped),
      verifiedPacksLoading: raw.verifiedPacksLoading === true,
      verifiedPacksLoaded: raw.verifiedPacksLoaded === true,
      verifiedPacksDisabled: raw.verifiedPacksDisabled === true,
      verifiedPacksError: backupIsRecord(raw.verifiedPacksError) ? raw.verifiedPacksError : null,
      verifiedPacksFor: packsFor,
      windowsNotifications: settingsView.notifyWindowsOnFailure === true,
      windowsNotifySaving: raw.windowsNotifySaving === true,
      windowsNotifyError: backupIsRecord(raw.windowsNotifyError) ? raw.windowsNotifyError : null,
      windowsNotifyNotice: raw.windowsNotifyNotice === 'saved' ? 'saved' : null,
      saving: raw.saving === true,
      saveError: backupIsRecord(raw.saveError) ? raw.saveError : null,
      // The failed-save draft is the owner's own unsaved input, rendered only
      // through the escaped input attribute; do not drop tabs/controls here.
      saveDraftFolder: typeof raw.saveDraftFolder === 'string' ? raw.saveDraftFolder : null,
      saveDraft: normalizeBackupSaveDraft(raw.saveDraft),
      saveNotice: raw.saveNotice === 'backup-settings-saved' ? 'backup-settings-saved' : null,
      pendingCreate: backupIsRecord(raw.pendingCreate) ? {
        folder: backupSafeFolderDisplay(raw.pendingCreate.folder),
        patch: backupIsRecord(raw.pendingCreate.patch) ? raw.pendingCreate.patch : {}
      } : null,
      preview: preview && preview.ok ? preview : null,
      previewRawReady: !!(raw.preview && backupIsRecord(raw.preview) && backupIsRecord(raw.preview.binding)),
      previewRequest: backupIsRecord(raw.previewRequest) ? raw.previewRequest : null,
      previewLoading: raw.previewLoading === true,
      previewError: backupIsRecord(raw.previewError) ? raw.previewError : null,
      previewNotice: backupIsRecord(raw.previewNotice) ? raw.previewNotice : null,
      actionLoading: raw.actionLoading === true,
      actionError: backupIsRecord(raw.actionError) ? raw.actionError : null,
      actionNotice: backupIsRecord(raw.actionNotice) ? raw.actionNotice : null,
      retryLoading: raw.retryLoading === true,
      retryNotice: normalizeRunDetail(raw.retryNotice, 'backup-ok'),
      retryError: normalizeRunDetail(raw.retryError, 'backup-failed'),
      approvalLoading: raw.approvalLoading === true,
      statusApprovalNotice: backupIsRecord(raw.statusApprovalNotice) ? raw.statusApprovalNotice : null,
      statusApprovalError: backupIsRecord(raw.statusApprovalError) ? raw.statusApprovalError : null,
      recovery: recovery && recovery.ok ? recovery : null,
      recoveryRawReady: !!(raw.recovery && backupIsRecord(raw.recovery) && backupIsRecord(raw.recovery.binding)),
      recoveryRequest: backupIsRecord(raw.recoveryRequest) ? raw.recoveryRequest : null,
      recoveryLoading: raw.recoveryLoading === true,
      recoveryError: backupIsRecord(raw.recoveryError) ? raw.recoveryError : null,
      recoveryNotice: backupIsRecord(raw.recoveryNotice) ? raw.recoveryNotice : null,
      recoveryActionLoading: raw.recoveryActionLoading === true,
      recoveryActionError: backupIsRecord(raw.recoveryActionError) ? raw.recoveryActionError : null,
      recoveryActionNotice: backupIsRecord(raw.recoveryActionNotice) ? raw.recoveryActionNotice : null
    };
  }

  function backupOmissionName(app, item) {
    if (item.path) return item.path;
    if (item.folder === '') return backupCopy(app, 'omissionRootFolder');
    if (item.folder) return item.folder;
    return backupCopy(app, 'omissionUnknownName');
  }

  function renderOmissionListHtml(app, omissions, options) {
    var opts = options || {};
    var list = Array.isArray(omissions) ? omissions : [];
    var truncatedHtml = opts.omissionsTruncated
      ? '<p class="hint" data-backup-omissions-truncated>' + esc(backupCopy(app, 'omissionsTruncated')) + '</p>'
      : '';
    if (list.length === 0) {
      if (truncatedHtml) return truncatedHtml;
      return '<p class="hint" data-backup-no-omissions>' + esc(backupCopy(app, 'noOmissions')) + '</p>';
    }
    var shown = list.slice(0, 200);
    var rows = shown.map(function (item) {
      var name = backupOmissionName(app, item);
      var linesText = item.lines.length
        ? ' · ' + esc(backupCopy(app, 'linesLabel', { lines: item.lines.join(', ') })) : '';
      var notes = '';
      if (item.linesTruncated) notes += ' <span class="hint">(' + esc(backupCopy(app, 'linesHiddenTruncated')) + ')</span>';
      if (item.unrecordable) notes += ' <span class="hint">(' + esc(backupCopy(app, 'unrecordable')) + ')</span>';
      var approve = '';
      if (opts.allowApproval && opts.localBotId && item.reason === 'unapproved-secret'
        && item.path && item.lines.length > 0) {
        var linesValue = item.lines.join(',');
        var targetAttr = opts.approvalTarget === 'status' ? ' data-approval-target="status"' : '';
        approve = ' <button type="button" class="ghost small" data-approve-secret' + targetAttr
          + ' data-backup-bot="' + esc(opts.localBotId) + '"'
          + ' data-backup-path="' + esc(item.path) + '"'
          + ' data-backup-lines="' + esc(linesValue) + '"'
          + (opts.approvalDisabled ? ' disabled' : '') + '>'
          + esc(backupCopy(app, 'approveSecret', { lines: item.lines.join(', ') })) + '</button>';
      }
      return '<li data-backup-omission data-omission-reason="' + esc(item.reason) + '"><code>'
        + esc(name) + '</code> — ' + esc(backupOmissionReasonLabel(app, item.reason))
        + linesText + notes + approve + '</li>';
    }).join('');
    var more = list.length > 200
      ? '<p class="hint">' + esc(backupCopy(app, 'moreOmissions', { count: list.length - 200 })) + '</p>'
      : '';
    return '<p class="hint">' + esc(backupCopy(app, 'omissionsTitle')) + '</p>'
      + '<ul class="oabc-readonly-list backup-omissions" data-backup-omissions>' + rows + '</ul>' + more
      + truncatedHtml;
  }

  function renderRetentionHtml(app, retention) {
    if (!backupIsRecord(retention)) return '';
    var cleanerReason = retention.cleanerReason ? ' · ' + retention.cleanerReason : '';
    var pruneReason = retention.pruneReason ? ' · ' + retention.pruneReason : '';
    var html = '<div class="backup-retention" data-backup-retention>'
      + '<h4>' + esc(backupCopy(app, 'retentionTitle')) + '</h4>'
      + '<p class="hint" data-backup-retention-cleaner="' + esc(retention.cleanerCode) + '">'
      + esc(backupCopy(app, 'retentionCleaner', {
        code: retention.cleanerCode,
        reason: cleanerReason,
        deleted: retention.cleanerDeletedCount,
        kept: retention.cleanerKeptCount
      })) + '</p>'
      + '<p class="hint" data-backup-retention-prune="' + esc(retention.pruneCode) + '">'
      + esc(backupCopy(app, 'retentionPrune', {
        code: retention.pruneCode,
        reason: pruneReason,
        deleted: retention.pruneDeletedCount
      })) + '</p>';
    if (retention.pruneDeleted.length) {
      html += '<p class="hint">' + esc(backupCopy(app, 'retentionDeleted')) + '</p><ul class="oabc-readonly-list" data-backup-retention-deleted>'
        + retention.pruneDeleted.map(function (item) {
          var bot = item.botId ? backupCopy(app, 'retentionBotSuffix', { bot: item.botId }) : '';
          return '<li><code>' + esc(backupCopy(app, 'retentionDeletedItem', {
            category: item.category, backupId: item.backupId, bot: bot
          })) + '</code></li>';
        }).join('') + '</ul>';
    }
    if (retention.pruneSkipped.length) {
      html += '<p class="hint">' + esc(backupCopy(app, 'retentionSkipped')) + '</p><ul class="oabc-readonly-list" data-backup-retention-skipped>'
        + retention.pruneSkipped.map(function (item) {
          return '<li><code>' + esc(backupCopy(app, 'retentionSkippedItem', {
            category: item.category, backupId: item.backupId, reason: item.reason
          })) + '</code></li>';
        }).join('') + '</ul>';
    }
    if (retention.pruneFailed) {
      html += '<p class="hint" data-backup-retention-failed>' + esc(backupCopy(app, 'retentionFailed', {
        category: retention.pruneFailed.category || backupCopy(app, 'unknownLabel'),
        backupId: retention.pruneFailed.backupId || backupCopy(app, 'unknownLabel'),
        reason: retention.pruneFailed.reason
      })) + '</p>';
    }
    html += '</div>';
    return html;
  }

  function renderRunDetailsHtml(app, detail, label) {
    if (!backupIsRecord(detail)) return '';
    var html = '';
    var meta = [];
    if (detail.dueKey) meta.push(backupCopy(app, 'dueKey', { day: detail.dueKey }));
    var time = backupFormatTime(app, detail.at);
    if (time) meta.push(backupCopy(app, 'lastOutcomeAt', { time: time }));
    if (meta.length) html += '<p class="hint" data-backup-run-meta>' + esc(meta.join(' · ')) + '</p>';
    html += renderRetentionHtml(app, detail.retention);
    if (Array.isArray(detail.bots) && detail.bots.length) {
      html += '<h4>' + esc(backupCopy(app, 'botOutcomesTitle')) + '</h4><div class="backup-run-bots" data-backup-run-bots>';
      html += detail.bots.map(function (bot) {
        var row = '<div class="backup-bot-result" data-backup-run-bot data-bot-outcome="' + esc(bot.outcome) + '">'
          + '<p><strong>' + esc(bot.botId ? backupCopy(app, 'botLabel', { bot: bot.botId }) : backupCopy(app, 'unresolvedBot')) + '</strong>'
          + ' · ' + esc(backupOutcomeLabel(app, bot.outcome))
          + ' · ' + esc(backupCodeLabel(app, bot.code))
          + ' · ' + esc(bot.dueKey || backupCopy(app, 'unknownLabel')) + '</p>';
        var botTime = backupFormatTime(app, bot.at);
        if (botTime) row += '<p class="hint">' + esc(backupCopy(app, 'lastOutcomeAt', { time: botTime })) + '</p>';
        if (bot.omissions.length || bot.omissionsTruncated) {
          row += renderOmissionListHtml(app, bot.omissions, { omissionsTruncated: bot.omissionsTruncated });
        }
        return row + '</div>';
      }).join('') + '</div>';
    }
    if (!html) return '';
    return '<div class="backup-run-details" data-backup-run-details="' + esc(label || 'run') + '">' + html + '</div>';
  }

  function backupBeforeText(app, leaf) {
    if (!leaf || leaf.kind === 'absent') return backupCopy(app, 'beforeAbsent');
    if (leaf.kind === 'file') {
      return backupCopy(app, 'beforeFile', { bytes: leaf.bytes });
    }
    return backupCopy(app, 'unknownLabel');
  }

  function renderLineDiffHtml(app, entry) {
    var lineDiff = entry.lineDiff || normalizeLineDiff(null);
    var html = '<div class="backup-line-diff" data-backup-line-diff data-line-diff-available="'
      + (lineDiff.available ? 'true' : 'false') + '" data-line-diff-truncated="'
      + (lineDiff.truncated ? 'true' : 'false') + '" data-line-diff-redacted-lines="'
      + esc(String(lineDiff.redactedLines)) + '">';
    if (!lineDiff.available) {
      html += '<p class="hint" data-backup-line-diff-unavailable="' + esc(lineDiff.reason) + '">'
        + esc(backupLineDiffReasonLabel(app, lineDiff.reason)) + '</p></div>';
      return html;
    }
    if (lineDiff.truncated) {
      html += '<p class="hint" data-backup-line-diff-truncated>' + esc(backupCopy(app, 'lineDiffTruncatedFile')) + '</p>';
    }
    if (lineDiff.redactedLines > 0) {
      html += '<p class="hint" data-backup-line-diff-redacted-count>'
        + esc(backupCopy(app, 'lineDiffRedactedCount', { count: lineDiff.redactedLines })) + '</p>';
    }
    if (lineDiff.hunks.length === 0) {
      html += '<p class="hint" data-backup-line-diff-none>' + esc(backupCopy(app, 'lineDiffNone')) + '</p></div>';
      return html;
    }
    lineDiff.hunks.forEach(function (hunk) {
      html += '<div class="backup-line-diff-hunk" data-line-diff-hunk data-old-start="' + esc(String(hunk.oldStart))
        + '" data-old-lines="' + esc(String(hunk.oldLines)) + '" data-new-start="' + esc(String(hunk.newStart))
        + '" data-new-lines="' + esc(String(hunk.newLines)) + '">'
        + '<div class="backup-line-diff-hunk-head">@@ -' + esc(String(hunk.oldStart)) + ',' + esc(String(hunk.oldLines))
        + ' +' + esc(String(hunk.newStart)) + ',' + esc(String(hunk.newLines)) + ' @@</div>'
        + '<pre class="backup-line-diff-lines">';
      hunk.lines.forEach(function (line) {
        var marker = line.type === 'add' ? '+' : (line.type === 'remove' ? '-' : ' ');
        var oldNo = line.oldLine === null ? '' : String(line.oldLine);
        var newNo = line.newLine === null ? '' : String(line.newLine);
        var attrs = ' data-line-type="' + esc(line.type) + '" data-old-line="' + esc(oldNo)
          + '" data-new-line="' + esc(newNo) + '"';
        if (line.redacted) {
          html += '<span class="backup-diff-line backup-diff-line-' + esc(line.type) + ' backup-diff-line-redacted"'
            + attrs + ' data-line-redacted="true">'
            + '<span class="backup-diff-line-no">' + esc(oldNo) + '</span> '
            + '<span class="backup-diff-line-no">' + esc(newNo) + '</span> '
            + esc(marker) + ' <span class="backup-diff-line-redacted-marker">'
            + esc(backupCopy(app, 'lineDiffRedactedMarker')) + '</span></span>\n';
        } else {
          var lineText = typeof line.text === 'string' ? line.text : '';
          html += '<span class="backup-diff-line backup-diff-line-' + esc(line.type) + '"' + attrs + '>'
            + '<span class="backup-diff-line-no">' + esc(oldNo) + '</span> '
            + '<span class="backup-diff-line-no">' + esc(newNo) + '</span> '
            + esc(marker) + ' <span class="backup-diff-line-text">' + esc(lineText) + '</span>'
            + (line.textTruncated ? ' <span class="hint" data-line-text-truncated>…</span>' : '')
            + '</span>\n';
        }
      });
      html += '</pre></div>';
    });
    html += '</div>';
    return html;
  }

  function renderLocalBotsSelectorHtml(app, state, formDisabled) {
    var html = '<div class="backup-local-bots" data-backup-local-bots>';
    if (state.localBotsDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'localBotsDisabled'), 'info', ' data-backup-bots-disabled');
    }
    if (state.localBotsLoading) {
      html += '<p class="hint" role="status" data-backup-bots-loading>' + esc(backupCopy(app, 'localBotsLoading')) + '</p>';
    }
    if (state.localBotsError) {
      html += backupRenderErrorBox(app, state.localBotsError, 'data-backup-bots-error', { readContext: true });
      html += '<p class="hint" data-backup-bots-load-failed>' + esc(backupCopy(app, 'localBotsLoadFailed')) + '</p>';
    }
    if (state.localBotsLoaded) {
      if (state.localBots.length === 0) {
        html += '<p class="hint" data-backup-bots-empty>' + esc(backupCopy(app, 'localBotsEmpty')) + '</p>';
      } else {
        html += '<label class="field"><span>' + esc(backupCopy(app, 'localBotsLabel')) + '</span>'
          + '<select data-backup-bots-select' + (formDisabled ? ' disabled' : '') + '>'
          + '<option value="">' + esc(backupCopy(app, 'localBotsPlaceholder')) + '</option>';
        state.localBots.forEach(function (bot) {
          if (bot.status === 'resolved' && bot.botId) {
            html += '<option value="' + esc(bot.botId) + '" data-bot-status="resolved">'
              + esc(backupCopy(app, 'localBotOptionResolved', {
                name: bot.name || bot.botId, botId: bot.botId
              })) + '</option>';
          } else {
            html += '<option value="" disabled data-bot-status="unresolved" data-bot-reason="' + esc(bot.reason) + '">'
              + esc(backupCopy(app, 'localBotOptionUnresolved', {
                name: bot.name || backupCopy(app, 'omissionUnknownName'),
                reason: backupBotReasonLabel(app, bot.reason)
              })) + '</option>';
          }
        });
        html += '</select></label>';
      }
    }
    html += '<button type="button" class="ghost small" data-refresh-backup-bots'
      + (state.localBotsLoading || state.localBotsDisabled ? ' disabled' : '') + '>'
      + esc(backupCopy(app, 'localBotsRefresh')) + '</button></div>';
    return html;
  }

  function renderPacksSelectorHtml(app, state, markerBotId, disabled) {
    var safeMarkerBot = backupSafeBotId(markerBotId) || null;
    var forMatches = !!state.verifiedPacksFor
      && (state.verifiedPacksFor.botId || null) === safeMarkerBot;
    var loadingHere = state.verifiedPacksLoading && forMatches;
    var labelKey = loadingHere ? 'packsLoading'
      : (forMatches && state.verifiedPacksLoaded ? 'packsRefresh' : 'packsLoad');
    var html = '<div class="backup-packs" data-backup-packs data-packs-bot="' + esc(safeMarkerBot || '') + '">'
      + '<button type="button" class="ghost small" data-load-backup-packs data-backup-bot="'
      + esc(safeMarkerBot || '') + '"' + (disabled || state.verifiedPacksLoading || state.verifiedPacksDisabled ? ' disabled' : '')
      + '>' + esc(backupCopy(app, labelKey)) + '</button>';
    if (!forMatches) {
      html += '</div>';
      return html;
    }
    if (state.verifiedPacksDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'packsDisabled'), 'info', ' data-backup-packs-disabled');
    }
    if (state.verifiedPacksLoading) {
      html += '<p class="hint" role="status" data-backup-packs-loading>' + esc(backupCopy(app, 'packsLoading')) + '</p>';
    }
    if (state.verifiedPacksError) {
      html += backupRenderErrorBox(app, state.verifiedPacksError, 'data-backup-packs-error', { readContext: true });
      html += '<p class="hint" data-backup-packs-load-failed>' + esc(backupCopy(app, 'packsLoadFailed')) + '</p>';
    }
    if (state.verifiedPacksLoaded) {
      if (state.verifiedPacks.length === 0) {
        html += '<p class="hint" data-backup-packs-empty>' + esc(backupCopy(app, 'packsEmpty')) + '</p>';
      } else {
        html += '<label class="field"><span>' + esc(backupCopy(app, 'packsSelectLabel')) + '</span>'
          + '<select data-backup-packs-select' + (disabled ? ' disabled' : '') + '>'
          + '<option value="">' + esc(backupCopy(app, 'packsPlaceholder')) + '</option>';
        state.verifiedPacks.forEach(function (pack) {
          var optionLabel = backupCopy(app, pack.complete && !pack.partial ? 'packOptionComplete' : 'packOptionPartial', {
            category: pack.category, backupId: pack.backupId, createdAt: pack.createdAt
          });
          html += '<option value="' + esc(pack.category + '|' + pack.backupId)
            + '" data-pack-category="' + esc(pack.category) + '" data-pack-backup-id="' + esc(pack.backupId)
            + '" data-pack-complete="' + (pack.complete ? 'true' : 'false')
            + '" data-pack-partial="' + (pack.partial ? 'true' : 'false') + '">'
            + esc(optionLabel) + '</option>';
        });
        html += '</select></label>';
      }
      if (state.verifiedPacksSkipped.length > 0) {
        html += '<div class="backup-packs-skipped" data-backup-packs-skipped="' + esc(String(state.verifiedPacksSkipped.length)) + '">'
          + '<h4>' + esc(backupCopy(app, 'packsSkippedTitle', { count: state.verifiedPacksSkipped.length })) + '</h4>'
          + '<ul class="oabc-readonly-list">'
          + state.verifiedPacksSkipped.map(function (item) {
            return '<li data-pack-skip-reason="' + esc(item.reason) + '"><code>'
              + esc(backupCopy(app, 'packsSkippedItem', {
                category: item.category,
                backupId: item.backupId || backupCopy(app, 'packsSkippedUnknownId'),
                reason: backupPackSkipReasonLabel(app, item.reason)
              })) + '</code></li>';
          }).join('') + '</ul></div>';
      }
    }
    html += '</div>';
    return html;
  }

  function renderDiffHtml(app, preview, options) {
    var opts = options || {};
    var rows = preview.diff.map(function (entry) {
      var pathText = entry.path ? entry.path : backupCopy(app, 'diffUnsafePath');
      var beforeText = backupBeforeText(app, entry.before);
      var hash = entry.sha256 ? entry.sha256.slice(0, 12) + '…' : '—';
      var removeCell = '';
      if (opts.allowRemovalSelection && entry.status === 'remove' && entry.path) {
        removeCell = '<td><label class="check"><input type="checkbox" data-recovery-remove-path="'
          + esc(entry.path) + '" aria-label="'
          + esc(backupCopy(app, 'removeCheckbox', { path: entry.path })) + '"></label></td>';
      } else if (opts.removalColumn) {
        removeCell = '<td></td>';
      }
      return '<tr data-backup-diff-row data-diff-status="' + esc(entry.status) + '">'
        + '<td><code>' + esc(pathText) + '</code></td>'
        + '<td>' + esc(backupDiffStatusLabel(app, entry.status)) + '</td>'
        + '<td>' + esc(beforeText) + '</td>'
        + '<td>' + esc(backupCopy(app, 'bytesLabel', { bytes: entry.bytes })) + '</td>'
        + '<td><code>' + esc(hash) + '</code></td>'
        + removeCell + '</tr>';
    }).join('');
    var heading = opts.heading || backupCopy(app, 'diffTitle');
    var html = '<div class="backup-diff" data-backup-diff>'
      + '<h3>' + esc(heading) + '</h3>'
      + '<table class="backup-table"><thead><tr>'
      + '<th>' + esc(backupCopy(app, 'diffPath')) + '</th>'
      + '<th>' + esc(backupCopy(app, 'diffStatus')) + '</th>'
      + '<th>' + esc(backupCopy(app, 'diffBefore')) + '</th>'
      + '<th>' + esc(backupCopy(app, 'diffSize')) + '</th>'
      + '<th>' + esc(backupCopy(app, 'diffChecksum')) + '</th>'
      + (opts.removalColumn ? '<th>' + esc(backupCopy(app, 'diffStatus_remove')) + '</th>' : '')
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
    if (preview.diffTruncated) {
      html += '<p class="hint" data-backup-diff-truncated>' + esc(backupCopy(app, 'diffTruncated')) + '</p>';
    }
    if (preview.omissionsTruncated) {
      html += '<p class="hint" data-backup-manifest-truncated>' + esc(backupCopy(app, 'omissionsTruncated')) + '</p>';
    }
    if (preview.diff.length > 0) {
      html += '<div class="backup-line-diffs" data-backup-line-diffs>'
        + '<h4>' + esc(backupCopy(app, 'lineDiffTitle')) + '</h4>'
        + preview.diff.map(function (entry) {
          var pathText = entry.path ? entry.path : backupCopy(app, 'diffUnsafePath');
          return '<div class="backup-line-diff-file" data-backup-line-diff-file data-diff-status="' + esc(entry.status) + '">'
            + '<div class="backup-line-diff-file-head"><code>' + esc(pathText) + '</code> · '
            + esc(backupDiffStatusLabel(app, entry.status)) + '</div>'
            + renderLineDiffHtml(app, entry) + '</div>';
        }).join('') + '</div>';
    }
    html += '<p class="hint" data-backup-secret-hidden>' + esc(backupCopy(app, 'secretValueHiddenNote')) + '</p>'
      + '<p class="hint" data-backup-line-diff-note>' + esc(backupCopy(app, 'lineDiffRedactedNote')) + '</p>'
      + '<p class="hint" data-backup-preview-bounded-note>' + esc(backupCopy(app, 'previewBoundedNote')) + '</p>';
    if (preview.newer.length) {
      html += '<h4>' + esc(backupCopy(app, 'newerTitle')) + '</h4><ul class="oabc-readonly-list" data-backup-newer>'
        + preview.newer.map(function (path) { return '<li><code>' + esc(path) + '</code></li>'; }).join('') + '</ul>';
    }
    if (preview.removable.length && !opts.allowRemovalSelection) {
      html += '<h4>' + esc(backupCopy(app, 'removableTitle')) + '</h4><ul class="oabc-readonly-list" data-backup-removable>'
        + preview.removable.map(function (path) { return '<li><code>' + esc(path) + '</code></li>'; }).join('') + '</ul>';
    }
    html += renderOmissionListHtml(app, preview.omissions, {
      allowApproval: opts.allowApproval === true,
      localBotId: opts.localBotId || '',
      approvalDisabled: opts.approvalDisabled === true,
      omissionsTruncated: preview.omissionsTruncated
    });
    html += '</div>';
    return html;
  }

  function renderBackupSettingsCard(app) {
    var state = backupView(app);
    var canManage = typeof app.canManage === 'function' ? !!app.canManage() : false;
    var settings = state.settings;
    var folder = state.folder;
    var draft = state.saveDraft;
    // Keep every submitted form value the owner typed after a failed or
    // rejected save, even when the error state update triggers a re-render.
    var enabledValue = draft && typeof draft.enabled === 'boolean' ? draft.enabled : settings.enabled;
    var timeValue = draft && typeof draft.time === 'string' ? draft.time : settings.time;
    var cadenceValue = draft && (draft.cadence === 'daily' || draft.cadence === 'weekly')
      ? draft.cadence : settings.cadence;
    var retentionValue = draft && draft.retentionDays !== undefined && draft.retentionDays !== null
      ? draft.retentionDays : settings.retentionDays;
    var folderValue = canManage ? (state.saveDraftFolder !== null
      ? state.saveDraftFolder
      : (draft && typeof draft.folder === 'string' ? draft.folder : (settings.folder || ''))) : '';
    var disabled = !canManage || !state.settingsLoaded || state.settingsDisabled || state.saving;
    var fieldDisabled = disabled ? ' disabled' : '';
    var html = '<section class="backup-panel" aria-labelledby="backupSettingsTitle" data-backup-settings>'
      + '<div class="card-head"><h2 id="backupSettingsTitle">' + esc(backupCopy(app, 'sectionSettingsTitle')) + '</h2>'
      + '<span class="hint">' + esc(backupCopy(app, 'sectionSettingsHint')) + '</span></div>';
    if (state.settingsDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledSettings'), 'warning', ' data-backup-feature-disabled');
    }
    if (!canManage || state.pcOnly) {
      html += backupRenderNotice(app, backupCopy(app, 'pcOnly'), 'info', ' data-backup-pc-only');
    }
    if (state.loading && !state.settingsLoaded) {
      html += '<p class="hint" role="status" data-backup-loading>' + esc(backupCopy(app, 'loading')) + '</p>';
    } else if (state.settingsError) {
      html += backupRenderErrorBox(app, state.settingsError, 'data-backup-settings-load-error', { readContext: true });
      html += '<p class="hint">' + esc(backupCopy(app, 'loadFailed')) + '</p>';
    }
    html += '<form data-backup-settings-form novalidate>'
      + '<label class="check"><input type="checkbox" data-backup-enabled' + (enabledValue ? ' checked' : '') + fieldDisabled + '>'
      + '<span>' + esc(backupCopy(app, 'scheduleEnable')) + '<br><span class="hint">'
      + esc(backupCopy(app, 'scheduleEnableHint')) + '</span></span></label>'
      + '<div class="settings-grid">'
      + '<label class="field"><span>' + esc(backupCopy(app, 'localTime')) + '</span>'
      + '<input type="text" data-backup-time inputmode="numeric" maxlength="5" value="' + esc(String(timeValue)) + '" placeholder="03:00" dir="ltr"' + fieldDisabled + '>'
      + '<small>' + esc(backupCopy(app, 'timeHint')) + '</small></label>'
      + '<label class="field"><span>' + esc(backupCopy(app, 'frequency')) + '</span>'
      + '<select data-backup-cadence' + fieldDisabled + '>'
      + '<option value="daily"' + (cadenceValue === 'daily' ? ' selected' : '') + '>' + esc(backupCopy(app, 'daily')) + '</option>'
      + '<option value="weekly"' + (cadenceValue === 'weekly' ? ' selected' : '') + '>' + esc(backupCopy(app, 'weekly')) + '</option>'
      + '</select></label>'
      + '<label class="field"><span>' + esc(backupCopy(app, 'daysKept')) + '</span>'
      + '<input type="number" data-backup-retention-days min="1" max="365" step="1" value="' + esc(String(retentionValue)) + '"' + fieldDisabled + '>'
      + '<small>' + esc(backupCopy(app, 'daysKeptHint')) + '</small></label>'
      + '<label class="field wide"><span>' + esc(backupCopy(app, 'destinationFolder')) + '</span>'
      + '<input type="text" data-backup-folder value="' + esc(folderValue) + '" placeholder="'
      + esc(backupCopy(app, 'folderPlaceholder')) + '" dir="ltr"' + fieldDisabled + '>'
      + '<small>' + esc(backupCopy(app, 'folderHint')) + '</small></label>'
      + '<label class="field wide"><span>' + esc(backupCopy(app, 'ownerPassword')) + '</span>'
      + '<input type="password" data-backup-settings-password autocomplete="current-password" maxlength="128" value=""' + fieldDisabled + '>'
      + '<small>' + esc(backupCopy(app, 'ownerPasswordHint')) + '</small></label>'
      + '</div>'
      + '<p class="form-error hidden" data-backup-settings-error role="alert"></p>';
    if (state.saveError) {
      html += backupRenderErrorBox(app, state.saveError, 'data-backup-settings-error-box');
    }
    if (state.saveNotice === 'backup-settings-saved') {
      html += backupRenderNotice(app, backupCopy(app, 'settingsSaved'), 'ok', ' data-backup-settings-notice');
    }
    html += '<div class="form-actions"><button type="submit" class="primary" data-save-backup-settings'
      + (disabled ? ' disabled' : '') + '>' + esc(backupCopy(app, state.saving ? 'saving' : 'saveSettings')) + '</button>';
    if (state.pendingCreate) {
      html += '<button type="button" data-confirm-backup-create' + (disabled ? ' disabled' : '') + '>'
        + esc(backupCopy(app, 'confirmCreateFolder')) + '</button>';
    }
    html += '</div></form>';
    var folderNotice = '';
    if (state.pendingCreate && canManage) {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'pendingCreateHint', {
        folder: state.pendingCreate.folder || folderValue || state.settings.folder || ''
      }), 'warning', ' data-backup-pending-create');
    }
    if (folder.state === 'ok') {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'folderOk'), 'info', ' data-backup-folder-state="ok"');
    } else if (folder.state === 'unset') {
      folderNotice += '<p class="hint" data-backup-folder-state="unset">' + esc(backupCopy(app, 'folderUnset')) + '</p>';
    } else if (folder.state === 'folder-missing') {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'folderMissing'), 'info', ' data-backup-folder-state="folder-missing"');
    } else if (folder.state === 'checkout-refused') {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'checkoutRefused'), 'danger', ' data-backup-folder-state="checkout-refused"');
    } else if (folder.state === 'folder-invalid') {
      folderNotice += backupRenderNotice(app, backupErrorText(app, { code: 'folder-invalid', reason: folder.reason }), 'danger', ' data-backup-folder-state="folder-invalid"');
    } else if (folder.state === 'unavailable') {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'folderUnavailable'), 'warning', ' data-backup-folder-state="unavailable"');
    }
    if (state.folder.warnings.indexOf('same-disk') !== -1) {
      folderNotice += backupRenderNotice(app, backupCopy(app, 'sameDisk'), 'warning', ' data-backup-warning="same-disk"');
    }
    html += folderNotice + '</section>';
    return html;
  }

  function renderBackupStatusCard(app) {
    var state = backupView(app);
    var status = state.status;
    var schedule = state.schedule;
    var failed = status.summary.failed;
    var incomplete = status.summary.incomplete;
    var html = '<section class="backup-panel" aria-labelledby="backupStatusTitle" data-backup-status>'
      + '<div class="card-head"><h2 id="backupStatusTitle">' + esc(backupCopy(app, 'sectionStatusTitle')) + '</h2>'
      + '<span class="hint">' + esc(backupCopy(app, 'sectionStatusHint')) + '</span></div>';
    if (state.statusDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledStatus'), 'warning', ' data-backup-status-disabled');
    }
    if (state.loading && !state.statusLoaded) {
      html += '<p class="hint" role="status">' + esc(backupCopy(app, 'loading')) + '</p>';
    }
    if (state.statusError) {
      html += backupRenderErrorBox(app, state.statusError, 'data-backup-status-error', { readContext: true });
    }
    html += '<div class="backup-row backup-toolbar">'
      + '<button type="button" data-refresh-backup' + (state.loading ? ' disabled' : '') + '>'
      + esc(backupCopy(app, state.loading ? 'refreshing' : 'refresh')) + '</button></div>';
    var canManageStatus = typeof app.canManage === 'function' ? !!app.canManage() : false;
    var notifyDisabled = !canManageStatus || !state.settingsLoaded || state.settingsDisabled
      || state.windowsNotifySaving || state.loading;
    html += '<label class="check"><input type="checkbox" data-backup-windows-notifications'
      + (state.windowsNotifications ? ' checked' : '') + (notifyDisabled ? ' disabled' : '') + '>'
      + '<span>' + esc(backupCopy(app, 'windowsNotifications')) + '</span></label>'
      + '<p class="hint" data-backup-windows-hint>' + esc(backupCopy(app, 'windowsNotificationsHint')) + '</p>';
    if (state.windowsNotifyNotice === 'saved') {
      html += backupRenderNotice(app, backupCopy(app, 'windowsNotifySaved'), 'ok', ' data-backup-windows-notify-notice');
    }
    if (state.windowsNotifyError) {
      html += backupRenderErrorBox(app, state.windowsNotifyError, 'data-backup-windows-notify-error');
    }
    html += '<div class="backup-row backup-toolbar"><button type="button" data-retry-backup'
      + (canManageStatus && !state.retryDisabled && !state.retryLoading && !state.loading ? '' : ' disabled') + '>'
      + esc(backupCopy(app, state.retryLoading ? 'retryingBackup' : 'retryBackup')) + '</button></div>';
    html += '<p class="hint">' + esc(backupCopy(app, 'retryHint')) + '</p>';
    if (state.retryDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledRetry'), 'warning', ' data-backup-retry-disabled');
    }
    if (state.approvalDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledApproval'), 'warning', ' data-backup-approval-disabled');
    }
    if (state.retryNotice) {
      html += backupRenderNotice(app, backupCopy(app, 'retryDone'), 'ok', ' data-backup-retry-notice');
      html += renderRunDetailsHtml(app, state.retryNotice, 'retry-notice');
    }
    if (state.retryError) {
      html += backupRenderErrorBox(app, state.retryError, 'data-backup-retry-error');
      html += renderRunDetailsHtml(app, state.retryError, 'retry-error');
    }
    if (state.statusApprovalError) {
      html += backupRenderErrorBox(app, state.statusApprovalError, 'data-backup-status-approval-error');
    }
    if (state.statusApprovalNotice) {
      html += backupRenderNotice(app, backupNoticeText(app, state.statusApprovalNotice), 'ok', ' data-backup-status-approval-notice');
    }
    if (state.statusLoaded) {
      if (failed > 0 || incomplete > 0) {
        if (failed > 0) {
          html += backupRenderNotice(app, backupCopy(app, 'summaryFailed', { count: failed }), 'danger', ' data-backup-summary="failed"');
        }
        if (incomplete > 0) {
          html += backupRenderNotice(app, backupCopy(app, 'summaryIncomplete', { count: incomplete }), 'warning', ' data-backup-summary="incomplete"');
        }
      } else {
        html += backupRenderNotice(app, backupCopy(app, 'noFailures'), 'ok', ' data-backup-summary="clear"');
      }
      html += '<h3>' + esc(backupCopy(app, 'eventsTitle')) + '</h3>';
      if (status.events.length === 0) {
        html += '<p class="hint" data-backup-no-events>' + esc(backupCopy(app, 'noEvents')) + '</p>';
      } else {
        html += '<ul class="backup-events" data-backup-events>'
          + status.events.map(function (event) {
            var time = backupFormatTime(app, event.at);
            return '<li class="backup-event backup-event-' + esc(event.kind) + '" data-backup-event data-event-kind="'
              + esc(event.kind) + '" data-event-code="' + esc(event.code) + '">'
              + '<strong>' + esc(backupCopy(app, event.kind === 'failed' ? 'eventFailed' : 'eventIncomplete')) + '</strong>'
              + ' · ' + esc(backupCodeLabel(app, event.code))
              + ' · ' + esc(event.botId ? backupCopy(app, 'botLabel', { bot: event.botId }) : backupCopy(app, 'allBots'))
              + ' · ' + esc(event.dueKey)
              + (time ? ' · ' + esc(time) : '') + '</li>';
          }).join('') + '</ul>';
      }
      html += '<h3>' + esc(backupCopy(app, 'latestTitle')) + '</h3>'
        + '<p class="hint" data-backup-schedule-state="' + esc(schedule.state) + '">'
        + esc(backupCopy(app, 'scheduleState', { state: backupStateLabel(app, schedule.state) })) + '</p>';
      if (schedule.lastOutcome) {
        var outcomeTime = backupFormatTime(app, schedule.lastOutcome.at);
        var failedOutcome = schedule.lastOutcome.code === 'failed' || schedule.lastOutcome.code === 'incomplete';
        html += '<div class="alert ' + (failedOutcome ? (schedule.lastOutcome.code === 'failed' ? 'danger' : 'warn') : 'info') + '"'
          + ' data-backup-last-outcome="' + esc(schedule.lastOutcome.code) + '" role="' + (failedOutcome ? 'alert' : 'status') + '">'
          + esc(backupCopy(app, 'lastOutcome', { outcome: backupOutcomeLabel(app, schedule.lastOutcome.code) }))
          + ' · ' + esc(backupCopy(app, 'dueKey', { day: schedule.lastOutcome.dueKey }))
          + (outcomeTime ? ' · ' + esc(backupCopy(app, 'lastOutcomeAt', { time: outcomeTime })) : '') + '</div>';
      } else {
        html += '<p class="hint" data-backup-no-last-outcome>' + esc(backupCopy(app, 'noLastOutcome')) + '</p>';
      }
      if (schedule.state === 'running') {
        html += backupRenderNotice(app, backupCopy(app, 'busyNotice'), 'warning', ' data-backup-busy');
      }
      if (schedule.unresolvedPublication) {
        var unresolved = schedule.unresolvedPublication;
        html += '<div class="alert danger" role="alert" data-backup-unresolved-publication>'
          + '<strong>' + esc(backupCopy(app, 'unresolvedTitle')) + '</strong>'
          + '<p>' + esc(backupCopy(app, 'unresolvedBody')) + '</p>'
          + '<p class="hint">' + esc(backupCopy(app, 'unresolvedIds', {
            category: unresolved.category,
            backupId: unresolved.backupId,
            botId: unresolved.botId
          })) + '</p></div>';
      }
      if (schedule.bots.length) {
        html += '<h3>' + esc(backupCopy(app, 'botOutcomesTitle')) + '</h3>';
        html += schedule.bots.map(function (bot) {
          var row = '<div class="backup-bot-result" data-backup-bot-outcome="' + esc(bot.outcome) + '">'
            + '<p><strong>' + esc(bot.botId ? backupCopy(app, 'botLabel', { bot: bot.botId }) : backupCopy(app, 'unresolvedBot')) + '</strong>'
            + ' · ' + esc(backupOutcomeLabel(app, bot.outcome))
            + ' · ' + esc(backupCodeLabel(app, bot.code))
            + ' · ' + esc(bot.dueKey) + '</p>'
            + (bot.lastCompleteDay ? '<p class="hint">' + esc(backupCopy(app, 'lastCompleteDay', { day: bot.lastCompleteDay })) + '</p>' : '');
          if (bot.omissions.length || bot.omissionsTruncated) {
            row += renderOmissionListHtml(app, bot.omissions, {
              omissionsTruncated: bot.omissionsTruncated,
              allowApproval: true,
              localBotId: bot.botId || '',
              approvalDisabled: !canManageStatus || state.approvalDisabled || state.approvalLoading || state.retryLoading,
              approvalTarget: 'status'
            });
          }
          return row + '</div>';
        }).join('');
      }
    }
    html += '</section>';
    return html;
  }

  function renderBackupPreviewCard(app) {
    var state = backupView(app);
    var canManage = typeof app.canManage === 'function' ? !!app.canManage() : false;
    var form = backupIsRecord(state.raw.previewForm) ? state.raw.previewForm : {};
    var botValue = backupSafeBotId(form.localBotId) || '';
    var templateValue = backupSafeRulesTemplate(form.templateId) || '';
    var categoryValue = backupSafeCategory(form.category) || 'daily-bots';
    var backupIdValue = backupSafeBackupId(form.backupId) || '';
    var formDisabled = !canManage || (state.rulesDisabled && state.restoreDisabled) || state.previewLoading || state.actionLoading;
    var rulesButtonDisabled = !canManage || state.rulesDisabled || state.previewLoading || state.actionLoading;
    var restoreButtonDisabled = !canManage || state.restoreDisabled || state.previewLoading || state.actionLoading;
    var html = '<section class="backup-panel" aria-labelledby="backupPreviewTitle" data-backup-preview>'
      + '<div class="card-head"><h2 id="backupPreviewTitle">' + esc(backupCopy(app, 'sectionPreviewTitle')) + '</h2>'
      + '<span class="hint">' + esc(backupCopy(app, 'sectionPreviewHint')) + '</span></div>';
    if (state.rulesDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledRules'), 'warning', ' data-backup-rules-disabled');
    }
    if (state.restoreDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledRestore'), 'warning', ' data-backup-restore-disabled');
    }
    if (state.approvalDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledApproval'), 'warning', ' data-backup-approval-disabled');
    }
    html += '<form data-backup-preview-form novalidate>'
      + renderLocalBotsSelectorHtml(app, state, formDisabled)
      + '<div class="settings-grid">'
      + '<label class="field"><span>' + esc(backupCopy(app, 'localBotId')) + '</span>'
      + '<input type="text" data-backup-preview-bot value="' + esc(botValue) + '" placeholder="'
      + esc(backupCopy(app, 'localBotPlaceholder')) + '" dir="ltr"' + (formDisabled ? ' disabled' : '') + '></label>'
      + '<label class="field"><span>' + esc(backupCopy(app, 'rulesTemplateLabel')) + '</span>'
      + '<select data-backup-preview-template' + (formDisabled ? ' disabled' : '') + '>'
      + '<option value=""' + (templateValue === '' ? ' selected' : '') + '>' + esc(backupCopy(app, 'rulesTemplatePlaceholder')) + '</option>'
      + BACKUP_RULES_TEMPLATES.map(function (templateId) {
        return '<option value="' + esc(templateId) + '"' + (templateId === templateValue ? ' selected' : '') + '>' + esc(templateId) + '</option>';
      }).join('') + '</select></label>'
      + '<label class="field"><span>' + esc(backupCopy(app, 'verifiedCopyCategory')) + '</span>'
      + '<select data-backup-preview-category' + (formDisabled ? ' disabled' : '') + '>'
      + BACKUP_CATEGORIES.map(function (category) {
        return '<option value="' + esc(category) + '"' + (category === categoryValue ? ' selected' : '') + '>' + esc(category) + '</option>';
      }).join('') + '</select></label>'
      + '<label class="field"><span>' + esc(backupCopy(app, 'verifiedCopyId')) + '</span>'
      + '<input type="text" data-backup-preview-backup-id value="' + esc(backupIdValue) + '" dir="ltr" maxlength="64" placeholder="'
      + esc(backupCopy(app, 'verifiedCopyId')) + '"' + (formDisabled ? ' disabled' : '') + '></label>'
      + '</div>'
      + renderPacksSelectorHtml(app, state, botValue, formDisabled)
      + '<p class="form-error hidden" data-backup-preview-form-error role="alert"></p>'
      + '<div class="form-actions">'
      + '<button type="button" class="primary" data-preview-backup-rules' + (rulesButtonDisabled ? ' disabled' : '') + '>'
      + esc(backupCopy(app, 'previewRulesButton')) + '</button>'
      + '<button type="button" data-preview-backup-restore' + (restoreButtonDisabled ? ' disabled' : '') + '>'
      + esc(backupCopy(app, 'previewRestoreButton')) + '</button>'
      + '</div></form>';
    if (state.previewLoading) {
      html += '<p class="hint" role="status" data-backup-preview-loading>' + esc(backupCopy(app, 'previewing')) + '</p>';
    }
    if (state.previewError) {
      html += backupRenderErrorBox(app, state.previewError, 'data-backup-preview-error', { readContext: true });
    }
    if (state.previewNotice) {
      if (state.previewNotice.code === 'secret-approved' || state.previewNotice.code === 'secret-revoked') {
        var approvedPath = backupSafePortablePath(state.previewNotice.path) || backupCopy(app, 'diffUnsafePath');
        var approvedLines = Array.isArray(state.previewNotice.lineNumbers)
          ? state.previewNotice.lineNumbers.filter(function (n) { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1; }).slice(0, 100) : [];
        html += backupRenderNotice(app, backupCopy(app, 'secretApproved', {
          path: approvedPath, lines: approvedLines.join(', ')
        }), 'ok', ' data-backup-approval-notice');
      }
    }
    if (state.actionNotice) {
      var noticeText = backupOutcomeText(app, state.actionNotice);
      var noticeLocations = backupLocationsText(app, state.actionNotice);
      html += backupRenderNotice(app, noticeText + (noticeLocations ? ' ' + backupCopy(app, 'outcomeLocations', { locations: noticeLocations }) : ''),
        state.actionNotice.code === 'done' || state.actionNotice.code === 'untouched' ? 'ok' : 'danger',
        ' data-backup-action-notice="' + esc(state.actionNotice.code) + '"');
      if (backupIsRecord(state.actionNotice.marker)) {
        html += backupRenderNotice(app, backupCopy(app, 'outcomeMarker'), 'warning', ' data-backup-action-marker');
      }
    }
    if (state.actionError) {
      html += backupRenderErrorBox(app, state.actionError, 'data-backup-action-error');
    }
    if (state.preview) {
      var localBotId = backupSafeBotId(state.previewRequest && state.previewRequest.localBotId) || '';
      var selectable = state.preview.diff.filter(function (entry) {
        return entry.path && entry.status !== 'remove';
      }).map(function (entry) { return entry.path; });
      html += renderDiffHtml(app, state.preview, {
        allowApproval: true,
        localBotId: localBotId,
        approvalDisabled: !canManage || state.approvalDisabled || state.approvalLoading || state.actionLoading,
        allowRemovalSelection: false,
        removalColumn: false
      });
      if (state.preview.diff.some(function (entry) { return entry.status === 'remove'; })) {
        html += '<div data-backup-removable-list><h4>' + esc(backupCopy(app, 'removableTitle')) + '</h4><ul class="oabc-readonly-list">'
          + state.preview.diff.filter(function (entry) { return entry.status === 'remove'; }).map(function (entry) {
            return '<li><code>' + esc(entry.path || backupCopy(app, 'diffUnsafePath')) + '</code></li>';
          }).join('') + '</ul></div>';
      }
      var previewDisabled = state.preview.kind === 'rules' ? state.rulesDisabled
        : (state.preview.kind === 'restore' ? state.restoreDisabled : false);
      var rulesSelectionConsistent = backupRulesPreviewSelectionConsistent(state.raw);
      var canConfirm = canManage && state.previewRawReady && state.preview.canConfirm
        && selectable.length > 0 && !state.previewLoading && !state.actionLoading && !previewDisabled
        && rulesSelectionConsistent;
      html += '<p class="hint">' + esc(backupCopy(app, 'confirmHint')) + '</p>'
        + '<div class="form-actions">'
        + '<button type="button" class="primary" data-confirm-backup-write' + (canConfirm ? '' : ' disabled') + '>'
        + esc(backupCopy(app, state.actionLoading ? 'confirming' : 'confirmWrite')) + '</button>'
        + '<button type="button" data-clear-backup-preview' + (state.actionLoading ? ' disabled' : '') + '>'
        + esc(backupCopy(app, 'cancelPreview')) + '</button>'
        + '</div>';
    }
    html += '</section>';
    return html;
  }

  function renderBackupRecoveryCard(app) {
    var state = backupView(app);
    var canManage = typeof app.canManage === 'function' ? !!app.canManage() : false;
    var disabled = !canManage || state.restoreDisabled || state.recoveryLoading || state.recoveryActionLoading;
    var html = '<section class="backup-panel" aria-labelledby="backupRecoveryTitle" data-backup-recovery>'
      + '<div class="card-head"><h2 id="backupRecoveryTitle">' + esc(backupCopy(app, 'sectionRecoveryTitle')) + '</h2>'
      + '<span class="hint">' + esc(backupCopy(app, 'sectionRecoveryHint')) + '</span></div>';
    if (state.restoreDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledRestore'), 'warning', ' data-backup-recovery-disabled');
    }
    if (state.approvalDisabled) {
      html += backupRenderNotice(app, backupCopy(app, 'featureDisabledApproval'), 'warning', ' data-backup-approval-disabled');
    }
    if (state.loading && !state.markersLoaded) {
      html += '<p class="hint" role="status">' + esc(backupCopy(app, 'loading')) + '</p>';
    }
    if (state.markersError) {
      html += backupRenderErrorBox(app, state.markersError, 'data-backup-markers-error', { readContext: true });
    }
    if (state.markersLoaded && state.markers.length === 0) {
      html += '<p class="hint" data-backup-no-markers>' + esc(backupCopy(app, 'noMarkers')) + '</p>';
    }
    var request = state.recoveryRequest;
    var defaultCategory = backupSafeCategory(request && request.source && request.source.category) || 'daily-bots';
    var defaultBackupId = backupSafeBackupId(request && request.source && request.source.backupId) || '';
    state.markers.forEach(function (marker, index) {
      var botId = marker.botId || '';
      var safeAction = !!botId;
      var namedAvailable = marker.status === 'present' && marker.checkpointStatus === 'verified' && safeAction;
      var warning = '';
      if (marker.status !== 'present') warning = backupCopy(app, 'markerUnreadable');
      else if (marker.checkpointStatus !== 'verified') warning = backupCopy(app, 'namedUnreadable');
      html += '<div class="backup-marker" data-backup-marker data-marker-status="' + esc(marker.status)
        + '" data-checkpoint-status="' + esc(marker.checkpointStatus) + '">';
      html += '<p><strong>' + esc(botId ? backupCopy(app, 'botLabel', { bot: botId }) : backupCopy(app, 'markerBotUnknown')) + '</strong>'
        + ' · <span class="hint">' + esc(backupCopy(app, 'markerFile', { file: marker.fileName })) + '</span></p>';
      if (warning) html += backupRenderNotice(app, warning, 'warning', ' data-backup-marker-warning');
      if (marker.kept.length) {
        html += '<h4>' + esc(backupCopy(app, 'keptTitle')) + '</h4><ul class="oabc-readonly-list" data-backup-kept>';
        marker.kept.forEach(function (entry) {
          var keptLabel = entry.path
            ? entry.path
            : backupCopy(app, 'keptUnknown', { status: entry.status });
          html += '<li><code>' + esc(keptLabel) + '</code></li>';
        });
        html += '</ul>';
      }
      html += '<div class="form-actions">'
        + '<button type="button" class="primary" data-recover-named data-backup-bot="' + esc(botId) + '"'
        + (namedAvailable && !disabled ? '' : ' disabled aria-disabled="true"') + '>'
        + esc(backupCopy(app, 'restoreNamed')) + '</button>'
        + '<button type="button" data-keep-interrupted data-backup-bot="' + esc(botId) + '"'
        + (safeAction && !disabled ? '' : ' disabled aria-disabled="true"') + '>'
        + esc(backupCopy(app, 'keepFiles')) + '</button>'
        + '</div>';
      html += '<p class="hint">' + esc(backupCopy(app, 'keepHint')) + '</p>';
      html += '<div class="backup-choose-other" data-backup-choose-other>'
        + '<p class="hint">' + esc(backupCopy(app, 'chooseOtherHint')) + '</p>'
        + '<div class="settings-grid">'
        + '<label class="field"><span>' + esc(backupCopy(app, 'recoveryCategory')) + '</span>'
        + '<select data-recovery-category' + (safeAction && !disabled ? '' : ' disabled') + '>'
        + BACKUP_CATEGORIES.map(function (category) {
          return '<option value="' + esc(category) + '"' + (category === defaultCategory ? ' selected' : '') + '>' + esc(category) + '</option>';
        }).join('') + '</select></label>'
        + '<label class="field"><span>' + esc(backupCopy(app, 'recoveryBackupId')) + '</span>'
        + '<input type="text" data-recovery-backup-id value="' + esc(defaultBackupId) + '" maxlength="64" dir="ltr" placeholder="'
        + esc(backupCopy(app, 'recoveryBackupId')) + '"' + (safeAction && !disabled ? '' : ' disabled') + '></label>'
        + '</div>'
        + '<div class="form-actions"><button type="button" data-recover-other data-backup-bot="' + esc(botId) + '"'
        + (safeAction && !disabled ? '' : ' disabled aria-disabled="true"') + '>'
        + esc(backupCopy(app, 'chooseOther')) + '</button></div>'
        + renderPacksSelectorHtml(app, state, botId, !safeAction || disabled);
      if (!safeAction) {
        html += '<p class="hint">' + esc(backupCopy(app, 'keepUnavailable')) + '</p>';
      }
      html += '</div></div>';
    });
    if (state.recoveryLoading) {
      html += '<p class="hint" role="status" data-backup-recovery-loading>' + esc(backupCopy(app, 'recoveryPreviewing')) + '</p>';
    }
    if (state.recoveryError) {
      html += backupRenderErrorBox(app, state.recoveryError, 'data-backup-recovery-error', { readContext: true });
    }
    if (state.recoveryNotice) {
      html += backupRenderNotice(app, backupNoticeText(app, state.recoveryNotice), 'ok', ' data-backup-recovery-notice');
    }
    if (state.recoveryActionNotice) {
      var keepNotice = state.recoveryActionNotice.code === 'keep-cleared';
      html += backupRenderNotice(app,
        keepNotice ? backupCopy(app, 'keepDone') : backupOutcomeText(app, state.recoveryActionNotice),
        keepNotice || state.recoveryActionNotice.code === 'done' || state.recoveryActionNotice.code === 'untouched' ? 'ok' : 'danger',
        ' data-backup-recovery-action-notice="' + esc(state.recoveryActionNotice.code) + '"');
    }
    if (state.recoveryActionError) {
      html += backupRenderErrorBox(app, state.recoveryActionError, 'data-backup-recovery-action-error');
    }
    if (state.recovery) {
      var modeLabel = state.recovery.mode === 'restore-other'
        ? backupCopy(app, 'recoveryModeOther') : backupCopy(app, 'recoveryModeNamed');
      var recoveryLocalBotId = backupSafeBotId(request && request.localBotId) || '';
      var restorePaths = state.recovery.diff.filter(function (entry) {
        return entry.path && entry.status !== 'remove';
      }).map(function (entry) { return entry.path; });
      var hasRemovable = state.recovery.diff.some(function (entry) { return entry.status === 'remove' && entry.path; });
      var canConfirmRecovery = canManage && !state.restoreDisabled && state.recoveryRawReady && state.recovery.canConfirm
        && (restorePaths.length > 0 || hasRemovable) && !state.recoveryLoading && !state.recoveryActionLoading;
      html += '<div class="backup-recovery-preview" data-backup-recovery-preview>'
        + renderDiffHtml(app, state.recovery, {
          heading: backupCopy(app, 'recoveryShowInDiff') + ' · ' + modeLabel,
          allowApproval: true,
          localBotId: recoveryLocalBotId,
          approvalDisabled: !canManage || state.approvalDisabled || state.approvalLoading || state.recoveryActionLoading,
          allowRemovalSelection: true,
          removalColumn: hasRemovable
        })
        + '<div class="form-actions">'
        + '<button type="button" class="primary" data-confirm-backup-recovery' + (canConfirmRecovery ? '' : ' disabled') + '>'
        + esc(backupCopy(app, state.recoveryActionLoading ? 'confirming' : 'recoveryConfirm')) + '</button>'
        + '<button type="button" data-cancel-backup-recovery' + (state.recoveryActionLoading ? ' disabled' : '') + '>'
        + esc(backupCopy(app, 'recoveryCancel')) + '</button>'
        + '</div></div>';
    }
    html += '</section>';
    return html;
  }

  function backupNoticeText(app, notice) {
    if (!backupIsRecord(notice)) return '';
    var code = backupSafeToken(notice.code);
    if (code === 'secret-approved' || code === 'secret-revoked') {
      return backupCopy(app, 'secretApproved', {
        path: backupSafePortablePath(notice.path) || backupCopy(app, 'diffUnsafePath'),
        lines: Array.isArray(notice.lineNumbers) ? notice.lineNumbers.filter(function (n) { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1; }).join(', ') : ''
      });
    }
    return backupOutcomeText(app, notice);
  }

  function renderBackupWorkspace(app) {
    var state = backupView(app);
    var unlockGate = '';
    if (!state.loading && !state.settingsLoaded && !state.statusLoaded && !state.markersLoaded) {
      unlockGate = '<section class="backup-panel" data-backup-unlock>'
        + '<p class="hint">' + esc(backupCopy(app, 'loadBackupHint')) + '</p>'
        + '<div class="form-actions"><button type="button" class="primary" data-load-backup>'
        + esc(backupCopy(app, 'loadBackup')) + '</button></div></section>';
    }
    return unlockGate + renderBackupSettingsCard(app) + renderBackupStatusCard(app) + renderBackupPreviewCard(app) + renderBackupRecoveryCard(app);
  }
  function backupFormField(form, selector) {
    if (!form || typeof form.querySelector !== 'function') return null;
    try { return form.querySelector(selector); } catch (error) { return null; }
  }

  function backupSetInlineError(form, message) {
    var box = backupFormField(form, '[data-backup-settings-error]');
    if (!box) return;
    box.textContent = message || '';
    if (box.classList && box.classList.toggle) box.classList.toggle('hidden', !message);
    else if (box.classList) { if (message) box.classList.remove('hidden'); else box.classList.add('hidden'); }
  }

  function backupSetPreviewError(form, message) {
    var box = backupFormField(form, '[data-backup-preview-form-error]');
    if (!box) return;
    box.textContent = message || '';
    if (box.classList && box.classList.toggle) box.classList.toggle('hidden', !message);
    else if (box.classList) { if (message) box.classList.remove('hidden'); else box.classList.add('hidden'); }
  }

  function backupNotify(app, message, kind) {
    if (app && typeof app.toast === 'function' && message) app.toast(message, kind || 'warn');
  }

  function backupRawState(app) {
    return app && backupIsRecord(app.backup) ? app.backup : null;
  }

  function backupReadSettingsForm(form) {
    var enabledEl = backupFormField(form, '[data-backup-enabled]');
    var timeEl = backupFormField(form, '[data-backup-time]');
    var cadenceEl = backupFormField(form, '[data-backup-cadence]');
    var daysEl = backupFormField(form, '[data-backup-retention-days]');
    var folderEl = backupFormField(form, '[data-backup-folder]');
    var passwordEl = backupFormField(form, '[data-backup-settings-password]');
    var timeRaw = timeEl && typeof timeEl.value === 'string' ? timeEl.value : '';
    var retentionRaw = daysEl && typeof daysEl.value === 'string' ? daysEl.value : '';
    var folderTyped = folderEl && typeof folderEl.value === 'string' ? folderEl.value : '';
    return {
      enabled: !!(enabledEl && enabledEl.checked),
      timeRaw: timeRaw,
      time: timeRaw.trim(),
      cadence: cadenceEl && typeof cadenceEl.value === 'string' ? cadenceEl.value : 'daily',
      retentionRaw: retentionRaw,
      daysRaw: retentionRaw.trim(),
      folderTyped: folderTyped,
      folderRaw: folderTyped.trim(),
      password: passwordEl && typeof passwordEl.value === 'string' ? passwordEl.value : ''
    };
  }

  function submitBackupSettings(app, form, confirmCreate) {
    if (!form || !app) return;
    var raw = backupRawState(app);
    if (typeof app.canManage !== 'function' || !app.canManage()) {
      backupSetInlineError(form, backupCopy(app, 'pcOnly'));
      return;
    }
    if (!raw || raw.settingsDisabled === true) {
      backupSetInlineError(form, backupCopy(app, 'featureDisabledSettings'));
      return;
    }
    var values = backupReadSettingsForm(form);
    if (!BACKUP_TIME_PATTERN.test(values.time)) {
      backupSetInlineError(form, backupCopy(app, 'invalidTime'));
      return;
    }
    if (BACKUP_CADENCES.indexOf(values.cadence) === -1) {
      backupSetInlineError(form, backupCopy(app, 'invalidCadence'));
      return;
    }
    var days = Number(values.daysRaw);
    if (!values.daysRaw || !isFinite(days) || Math.floor(days) !== days || days < 1 || days > 365) {
      backupSetInlineError(form, backupCopy(app, 'invalidRetention'));
      return;
    }
    var folder = values.folderRaw ? values.folderRaw : null;
    if (values.folderRaw && backupSafeFolderDisplay(values.folderRaw) === '') {
      backupSetInlineError(form, backupCopy(app, 'folderInvalid'));
      return;
    }
    if (values.enabled && folder === null) {
      backupSetInlineError(form, backupCopy(app, 'folderRequiredForEnable'));
      return;
    }
    if (!values.password) {
      backupSetInlineError(form, backupCopy(app, 'passwordRequired'));
      return;
    }
    var password = values.password;
    values.password = '';
    // item 363: use the shared password clearing mechanism; never leave the
    // owner password in the DOM after the action starts.
    backupClearPasswords(form);
    var patch = { enabled: values.enabled, time: values.time, cadence: values.cadence, retentionDays: days, folder: folder };
    backupSetInlineError(form, '');
    if (typeof app.saveBackupSettings !== 'function') {
      backupSetInlineError(form, backupCopy(app, 'errorGeneric'));
      return;
    }
    // Remember the exact submitted draft across the failure re-render. Keep
    // all raw form fields (toggle/raw time/cadence/raw retention/raw folder),
    // while the request payload above uses the normalized time and day count.
    var draft = {
      enabled: values.enabled,
      time: values.timeRaw,
      cadence: values.cadence,
      retentionDays: values.retentionRaw,
      folder: values.folderTyped
    };
    var rawDraft = backupRawState(app);
    if (rawDraft) {
      rawDraft.saveDraft = draft;
      rawDraft.saveDraftFolder = values.folderTyped;
    }
    Promise.resolve(app.saveBackupSettings(patch, password, {
      confirmCreate: confirmCreate === true,
      draftFolder: values.folderTyped,
      draft: draft
    })).then(function (result) {
      password = '';
      if (result && result.ok === true) {
        if (rawDraft) {
          rawDraft.saveDraft = null;
          if (rawDraft.saveDraftFolder !== undefined) rawDraft.saveDraftFolder = null;
        }
        return;
      }
      var live = liveForm(form, '[data-backup-settings-form]');
      if (live) backupSetInlineError(live, backupErrorText(app, result || { code: 'save-failed' }));
    }).catch(function (error) {
      password = '';
      var live = liveForm(form, '[data-backup-settings-form]');
      if (live) backupSetInlineError(live, backupErrorText(app, { code: 'save-failed' }));
    });
  }

  function previewBackupFromForm(app, form, kind) {
    if (!form || !app) return;
    var raw = backupRawState(app);
    var previousPreview = raw && backupIsRecord(raw.previewForm) ? raw.previewForm : null;
    if (raw && (kind === 'restore' ? raw.restoreDisabled === true : raw.rulesDisabled === true)) {
      backupSetPreviewError(form, backupCopy(app, kind === 'restore' ? 'featureDisabledRestore' : 'featureDisabledRules'));
      return;
    }
    if (typeof app.canManage !== 'function' || !app.canManage()) {
      backupSetPreviewError(form, backupCopy(app, 'pcOnly'));
      return;
    }
    var botEl = backupFormField(form, '[data-backup-preview-bot]');
    var botId = botEl && typeof botEl.value === 'string' ? botEl.value.trim() : '';
    if (!backupSafeBotId(botId)) {
      backupSetPreviewError(form, backupCopy(app, 'previewBotInvalid'));
      return;
    }
    var templateEl = backupFormField(form, '[data-backup-preview-template]');
    var templateId = templateEl && typeof templateEl.value === 'string' ? templateEl.value.trim() : '';
    if (kind !== 'restore') {
      if (!backupSafeRulesTemplate(templateId)) {
        backupSetPreviewError(form, backupCopy(app, 'previewTemplateInvalid'));
        return;
      }
      templateId = backupSafeRulesTemplate(templateId);
    }
    var payload = { kind: 'rules', localBotId: botId, templateId: templateId };
    var category = '';
    var backupId = '';
    var preservedCategory = '';
    var preservedBackupId = '';
    var preservedSelectedPackBotId = null;
    if (kind === 'restore') {
      var categoryEl = backupFormField(form, '[data-backup-preview-category]');
      var backupIdEl = backupFormField(form, '[data-backup-preview-backup-id]');
      category = categoryEl && typeof categoryEl.value === 'string' ? categoryEl.value : '';
      backupId = backupIdEl && typeof backupIdEl.value === 'string' ? backupIdEl.value.trim() : '';
      var restoreSelectedPackBotId = previousPreview ? backupSafeBotId(previousPreview.selectedPackBotId) : null;
      if (restoreSelectedPackBotId && restoreSelectedPackBotId !== botId) {
        if (raw) {
          if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
          raw.previewForm.localBotId = botId;
          raw.previewForm.backupId = '';
          raw.previewForm.selectedPackBotId = null;
        }
        if (backupIdEl) backupIdEl.value = '';
        backupSetPreviewError(form, backupCopy(app, 'previewPackBotMismatch'));
        return;
      }
      if (BACKUP_CATEGORIES.indexOf(category) === -1) {
        backupSetPreviewError(form, backupCopy(app, 'previewCategoryInvalid'));
        return;
      }
      if (!backupSafeBackupId(backupId)) {
        backupSetPreviewError(form, backupCopy(app, 'previewBackupIdInvalid'));
        return;
      }
      payload = { kind: 'restore', localBotId: botId, pack: { category: category, backupId: backupId } };
    } else if (previousPreview) {
      // Keep the mounted restore selection while running a Rules preview,
      // unless the live target bot changed away from the selected pack's bot.
      var previousSelectedPackBotId = backupSafeBotId(previousPreview.selectedPackBotId);
      var previousLocalBotId = backupSafeBotId(previousPreview.localBotId);
      var targetChanged = !!previousLocalBotId && previousLocalBotId !== botId;
      if (previousSelectedPackBotId && (targetChanged || previousSelectedPackBotId !== botId)) {
        previousPreview.backupId = '';
        previousPreview.selectedPackBotId = null;
        var restoreIdInput = backupFormField(form, '[data-backup-preview-backup-id]');
        if (restoreIdInput) restoreIdInput.value = '';
      } else {
        preservedCategory = backupSafeCategory(previousPreview.category) || '';
        preservedBackupId = typeof previousPreview.backupId === 'string' ? previousPreview.backupId : '';
        preservedSelectedPackBotId = previousSelectedPackBotId || null;
      }
    }
    backupSetPreviewError(form, '');
    if (raw) {
      var nextBackupId = kind === 'restore' ? backupId : preservedBackupId;
      var restoreSelectedPackBotId = null;
      if (kind === 'restore' && previousPreview) {
        var priorSelected = backupSafeBotId(previousPreview.selectedPackBotId);
        if (priorSelected && priorSelected === botId
          && typeof previousPreview.backupId === 'string' && previousPreview.backupId === backupId) {
          restoreSelectedPackBotId = priorSelected;
        }
      }
      var previousTemplateId = previousPreview ? backupSafeRulesTemplate(previousPreview.templateId) : '';
      var nextTemplateId = kind === 'restore' ? previousTemplateId : templateId;
      raw.previewForm = {
        localBotId: botId,
        category: kind === 'restore' ? (category || 'daily-bots') : (preservedCategory || 'daily-bots'),
        backupId: nextBackupId
      };
      if (nextTemplateId) raw.previewForm.templateId = nextTemplateId;
      if (kind === 'restore') {
        if (restoreSelectedPackBotId) raw.previewForm.selectedPackBotId = restoreSelectedPackBotId;
      } else if (preservedSelectedPackBotId) {
        raw.previewForm.selectedPackBotId = preservedSelectedPackBotId;
      }
    }
    if (typeof app.previewBackupWrite !== 'function') {
      backupSetPreviewError(form, backupCopy(app, 'errorGeneric'));
      return;
    }
    Promise.resolve(app.previewBackupWrite(payload)).then(function (result) {
      if (result && result.ok === true) return;
      var live = liveForm(form, '[data-backup-preview-form]');
      if (live) backupSetPreviewError(live, backupErrorText(app, result || { code: 'preview-failed' }));
    }).catch(function () {
      var live = liveForm(form, '[data-backup-preview-form]');
      if (live) backupSetPreviewError(live, backupCopy(app, 'errorPreviewFailed'));
    });
  }

  function promptBackupOwnerPassword(app, message) {
    if (!app || typeof app.modal !== 'function') return Promise.resolve(null);
    var inputId = 'backup-owner-password-' + Math.random().toString(36).slice(2, 8);
    return app.modal({
      title: backupCopy(app, 'ownerPromptTitle'),
      bodyHtml: '<p>' + esc(message || backupCopy(app, 'ownerPromptBody')) + '</p>'
        + '<label class="field"><span>' + esc(backupCopy(app, 'ownerPassword')) + '</span>'
        + '<input type="password" id="' + inputId + '" data-backup-owner-password autocomplete="current-password" maxlength="128"></label>'
        + '<p class="form-error hidden" data-backup-owner-password-error></p>',
      actions: [
        { label: backupCopy(app, 'cancel'), value: null },
        { label: backupCopy(app, 'confirm'), value: 'ok', primary: true }
      ],
      form: true,
      onMount: function (root) {
        var input = root && typeof root.querySelector === 'function' ? root.querySelector('#' + inputId) : null;
        if (input && typeof input.focus === 'function') input.focus();
      },
      beforeClose: function (value, root) {
        if (value !== 'ok') {
          backupClearPasswords(root);
          return value;
        }
        var input = root && typeof root.querySelector === 'function' ? root.querySelector('#' + inputId) : null;
        var password = input && typeof input.value === 'string' ? input.value : '';
        var error = root && typeof root.querySelector === 'function' ? root.querySelector('[data-backup-owner-password-error]') : null;
        if (!password) {
          if (error) {
            error.textContent = backupCopy(app, 'ownerPasswordRequired');
            if (error.classList) error.classList.remove('hidden');
          }
          return false;
        }
        if (input) input.value = '';
        backupClearPasswords(root);
        if (typeof app.rememberOwnerPassword === 'function') app.rememberOwnerPassword(password);
        return password;
      }
    });
  }

  function previewRecoveryNamed(app, botId) {
    if (!app || !backupSafeBotId(botId)) {
      backupNotify(app, backupCopy(app, 'keepUnavailable'), 'warn');
      return;
    }
    var raw = backupRawState(app);
    if (raw && raw.restoreDisabled === true) {
      backupNotify(app, backupCopy(app, 'featureDisabledRestore'), 'warn');
      return;
    }
    promptBackupOwnerPassword(app, backupCopy(app, 'ownerPromptBody')).then(function (password) {
      if (!password) return;
      if (typeof app.previewRecoverWrite !== 'function') return;
      return app.previewRecoverWrite({ localBotId: botId, mode: 'restore-named' }, password);
    }).then(function () { /* the app method renders its own result */ }).catch(function () { /* handled in state */ });
  }

  function previewRecoveryOther(app, button) {
    if (!app || !button) return;
    var botId = backupSafeBotId(button.getAttribute('data-backup-bot'));
    if (!botId) {
      backupNotify(app, backupCopy(app, 'keepUnavailable'), 'warn');
      return;
    }
    var raw = backupRawState(app);
    if (raw && raw.restoreDisabled === true) {
      backupNotify(app, backupCopy(app, 'featureDisabledRestore'), 'warn');
      return;
    }
    var container = typeof button.closest === 'function' ? button.closest('[data-backup-marker]') : null;
    var categoryEl = container && typeof container.querySelector === 'function' ? container.querySelector('[data-recovery-category]') : null;
    var backupIdEl = container && typeof container.querySelector === 'function' ? container.querySelector('[data-recovery-backup-id]') : null;
    var category = categoryEl && typeof categoryEl.value === 'string' ? categoryEl.value : '';
    var backupId = backupIdEl && typeof backupIdEl.value === 'string' ? backupIdEl.value.trim() : '';
    if (BACKUP_CATEGORIES.indexOf(category) === -1) {
      backupNotify(app, backupCopy(app, 'previewCategoryInvalid'), 'warn');
      return;
    }
    if (!backupSafeBackupId(backupId)) {
      backupNotify(app, backupCopy(app, 'previewBackupIdInvalid'), 'warn');
      return;
    }
    promptBackupOwnerPassword(app, backupCopy(app, 'ownerPromptBody')).then(function (password) {
      if (!password) return;
      if (typeof app.previewRecoverWrite !== 'function') return;
      return app.previewRecoverWrite({
        localBotId: botId,
        mode: 'restore-other',
        source: { category: category, backupId: backupId }
      }, password);
    }).then(function () { /* the app method renders its own result */ }).catch(function () { /* handled in state */ });
  }

  function confirmBackupWriteFromState(app) {
    if (!app) return;
    var raw = backupRawState(app);
    if (!raw || !backupIsRecord(raw.preview) || !backupIsRecord(raw.preview.binding)) return;
    var normalized = normalizeBackupPreviewReply(raw.preview);
    if (!normalized.ok) return;
    var binding = raw.preview.binding;
    if (binding.kind === 'rules') {
      var boundTemplateId = backupSafeRulesTemplate(binding.templateId);
      var selectedTemplateId = backupIsRecord(raw.previewForm)
        ? backupSafeRulesTemplate(raw.previewForm.templateId) : '';
      if (!boundTemplateId || selectedTemplateId !== boundTemplateId) {
        clearBackupPreview(app);
        return;
      }
    }
    var selection = [];
    normalized.diff.forEach(function (entry) {
      if (entry.path && entry.status !== 'remove' && selection.indexOf(entry.path) === -1) selection.push(entry.path);
    });
    if (!selection.length) return;
    promptBackupOwnerPassword(app, backupCopy(app, 'ownerPromptBody')).then(function (password) {
      if (!password) return;
      if (typeof app.confirmBackupWrite !== 'function') return;
      return app.confirmBackupWrite(binding, selection, password).then(function () {
        if (typeof app.loadBackup === 'function') return app.loadBackup();
      });
    }).catch(function () { /* handled in state */ });
  }

  function approveSecretFromButton(app, button) {
    if (!app || !button) return;
    var approvalTarget = button.getAttribute('data-approval-target') === 'status' ? 'status' : 'preview';
    var botId = backupSafeBotId(button.getAttribute('data-backup-bot'));
    var pathName = backupSafePortablePath(button.getAttribute('data-backup-path'));
    var linesRaw = button.getAttribute('data-backup-lines') || '';
    var lineNumbers = [];
    linesRaw.split(',').forEach(function (part) {
      var value = Number(String(part).trim());
      if (isFinite(value) && Math.floor(value) === value && value >= 1 && lineNumbers.indexOf(value) === -1 && lineNumbers.length < 200) {
        lineNumbers.push(value);
      }
    });
    if (!botId || !pathName || !lineNumbers.length) {
      backupNotify(app, backupCopy(app, 'errorSecretFailed'), 'danger');
      return;
    }
    promptBackupOwnerPassword(app, backupCopy(app, 'approvalHint')).then(function (password) {
      if (!password) return;
      if (typeof app.setSecretApproval !== 'function') return;
      return app.setSecretApproval({
        localBotId: botId,
        path: pathName,
        lineNumbers: lineNumbers,
        action: 'approve'
      }, password, { target: approvalTarget });
    }).catch(function () { /* handled in state */ });
  }

  function keepInterruptedFromButton(app, button) {
    if (!app || !button) return;
    var botId = backupSafeBotId(button.getAttribute('data-backup-bot'));
    if (!botId) {
      backupNotify(app, backupCopy(app, 'keepUnavailable'), 'warn');
      return;
    }
    promptBackupOwnerPassword(app, backupCopy(app, 'keepHint')).then(function (password) {
      if (!password) return;
      if (typeof app.keepInterruptedWrite !== 'function') return;
      return app.keepInterruptedWrite(botId, password).then(function () {
        if (typeof app.loadBackup === 'function') return app.loadBackup();
      });
    }).catch(function () { /* handled in state */ });
  }

  function confirmRecoveryFromState(app) {
    if (!app) return;
    var raw = backupRawState(app);
    if (!raw || !backupIsRecord(raw.recovery) || !backupIsRecord(raw.recovery.binding)) return;
    var normalized = normalizeRecoveryPreviewReply(raw.recovery);
    if (!normalized.ok) return;
    var restorePaths = [];
    normalized.diff.forEach(function (entry) {
      if (entry.path && entry.status !== 'remove' && restorePaths.indexOf(entry.path) === -1) restorePaths.push(entry.path);
    });
    var removePaths = [];
    var doc = global.document;
    var checked = doc && typeof doc.querySelectorAll === 'function'
      ? doc.querySelectorAll('[data-recovery-remove-path]') : [];
    Array.prototype.forEach.call(checked || [], function (box) {
      if (!box || box.checked !== true) return;
      var pathName = backupSafePortablePath(box.getAttribute('data-recovery-remove-path'));
      if (pathName && removePaths.indexOf(pathName) === -1) removePaths.push(pathName);
    });
    if (!restorePaths.length && !removePaths.length) return;
    var binding = raw.recovery.binding;
    promptBackupOwnerPassword(app, backupCopy(app, 'ownerPromptBody')).then(function (password) {
      if (!password) return;
      if (typeof app.confirmRecoverWrite !== 'function') return;
      return app.confirmRecoverWrite(binding, { restorePaths: restorePaths, removePaths: removePaths }, password).then(function () {
        if (typeof app.loadBackup === 'function') return app.loadBackup();
      });
    }).catch(function () { /* handled in state */ });
  }

  function cancelRecoveryPreview(app) {
    var raw = backupRawState(app);
    if (!raw) return;
    raw.recovery = null;
    raw.recoveryRequest = null;
    raw.recoveryError = null;
    raw.recoveryNotice = null;
    raw.recoveryActionError = null;
    raw.recoveryActionNotice = null;
    if (typeof app.renderView === 'function') app.renderView(false);
  }

  function retryBackupFromClick(app) {
    if (!app) return;
    promptBackupOwnerPassword(app, backupCopy(app, 'retryHint')).then(function (password) {
      if (!password) return;
      if (typeof app.retryBackup !== 'function') return;
      return app.retryBackup(password).then(function () {
        if (typeof app.loadBackup === 'function') return app.loadBackup();
      });
    }).catch(function () { /* handled in state */ });
  }

  function clearBackupPreviewState(raw) {
    if (!raw) return;
    raw.preview = null;
    raw.previewRequest = null;
    raw.previewLoading = false;
    raw.previewError = null;
    raw.previewNotice = null;
    raw.actionError = null;
    raw.actionNotice = null;
  }

  function clearBackupPreview(app) {
    var raw = backupRawState(app);
    if (!raw) return;
    clearBackupPreviewState(raw);
    if (typeof app.renderView === 'function') app.renderView(false);
  }

  function changeWindowsNotifications(app, target) {
    if (!target || !app) return;
    var raw = backupRawState(app);
    if (!raw) return;
    var viewed = backupView(app);
    var intended = target.checked === true;
    var canManage = typeof app.canManage === 'function' && !!app.canManage();
    if (!canManage || raw.settingsDisabled === true || !viewed.settingsLoaded || raw.windowsNotifySaving === true) {
      target.checked = viewed.windowsNotifications;
      return;
    }
    if (intended === viewed.windowsNotifications) return;
    var saving = false;
    promptBackupOwnerPassword(app, backupCopy(app, 'windowsNotifyPrompt')).then(function (password) {
      if (!password) {
        target.checked = viewed.windowsNotifications;
        return null;
      }
      if (typeof app.saveBackupSettings !== 'function') {
        target.checked = viewed.windowsNotifications;
        raw.windowsNotifyError = { code: 'save-failed', reason: '' };
        raw.windowsNotifyNotice = null;
        if (typeof app.renderView === 'function') app.renderView(false);
        return null;
      }
      saving = true;
      raw.windowsNotifySaving = true;
      raw.windowsNotifyError = null;
      raw.windowsNotifyNotice = null;
      if (typeof app.renderView === 'function') app.renderView(false);
      var request = app.saveBackupSettings({ notifyWindowsOnFailure: intended }, password);
      password = '';
      return Promise.resolve(request).then(function (result) {
        if (result && result.ok === true) {
          raw.saveNotice = null;
          raw.windowsNotifyNotice = 'saved';
          raw.windowsNotifyError = null;
        } else {
          raw.windowsNotifyError = result && typeof result === 'object'
            ? {
              code: typeof result.code === 'string' ? result.code : 'save-failed',
              reason: typeof result.reason === 'string' ? result.reason : ''
            }
            : { code: 'save-failed', reason: '' };
          raw.windowsNotifyNotice = null;
        }
        return result;
      }, function () {
        raw.windowsNotifyError = { code: 'save-failed', reason: '' };
        raw.windowsNotifyNotice = null;
        return { ok: false, code: 'save-failed' };
      });
    }).catch(function () {
      if (saving) {
        raw.windowsNotifyError = { code: 'save-failed', reason: '' };
        raw.windowsNotifyNotice = null;
      }
    }).then(function () {
      if (!saving) return;
      raw.windowsNotifySaving = false;
      if (typeof app.renderView === 'function') app.renderView(false);
    });
  }

  function clearPackSelectElement(select) {
    if (!select) return;
    try { select.value = ''; } catch (error) { /* ignore */ }
    try { select.disabled = true; } catch (error) { /* ignore */ }
    if (typeof select.setAttribute === 'function') {
      try { select.setAttribute('disabled', ''); } catch (error) { /* ignore */ }
    }
    try {
      if (select.options && typeof select.options.length === 'number') select.options.length = 0;
    } catch (error) { /* ignore */ }
    try {
      if (typeof select.replaceChildren === 'function') select.replaceChildren();
      else if (typeof select.remove === 'function' && select.options && select.options.length > 0) {
        while (select.options.length > 0) select.remove(0);
      }
    } catch (error) { /* ignore */ }
  }

  function syncPreviewTargetPacks(app, form, targetBotId) {
    var botId = backupSafeBotId(targetBotId) || '';
    var raw = backupRawState(app);
    if (raw) {
      if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
      var selectedPackBotId = backupSafeBotId(raw.previewForm.selectedPackBotId);
      raw.previewForm.localBotId = botId;
      if (selectedPackBotId && selectedPackBotId !== botId) {
        raw.previewForm.backupId = '';
        raw.previewForm.selectedPackBotId = null;
        var backupIdInput = form && typeof form.querySelector === 'function'
          ? form.querySelector('[data-backup-preview-backup-id]') : null;
        if (backupIdInput) backupIdInput.value = '';
      }
    }
    var view = backupView(app);
    var matches = !!botId && !!view.verifiedPacksFor
      && (view.verifiedPacksFor.botId || null) === botId;
    var container = form && typeof form.querySelector === 'function'
      ? form.querySelector('[data-backup-packs]') : null;
    var staleSelect = container && typeof container.querySelector === 'function'
      ? container.querySelector('[data-backup-packs-select]') : null;
    if (!staleSelect && form && typeof form.querySelector === 'function') {
      staleSelect = form.querySelector('[data-backup-packs-select]');
    }
    if (container) {
      var formDisabled = typeof app.canManage !== 'function' || !app.canManage()
        || (view.rulesDisabled && view.restoreDisabled) || view.previewLoading || view.actionLoading;
      var html = renderPacksSelectorHtml(app, view, botId, formDisabled);
      try { container.innerHTML = html; } catch (error) { /* ignore */ }
    }
    if (!matches && staleSelect) clearPackSelectElement(staleSelect);
  }

  function handlePreviewBotTargetInput(app, target) {
    if (!app || !target) return;
    var form = typeof target.closest === 'function' ? target.closest('[data-backup-preview-form]') : null;
    var value = typeof target.value === 'string' ? target.value.trim() : '';
    var botId = backupSafeBotId(value) || '';
    syncPreviewTargetPacks(app, form, botId);
    var error = form && typeof form.querySelector === 'function'
      ? form.querySelector('[data-backup-preview-form-error]') : null;
    if (error) {
      error.textContent = '';
      if (error.classList && typeof error.classList.toggle === 'function') error.classList.toggle('hidden', true);
    }
  }

  function backupPreviewIsRules(raw) {
    if (!backupIsRecord(raw)) return false;
    if (backupIsRecord(raw.preview)) {
      if (raw.preview.kind === 'rules') return true;
      if (backupIsRecord(raw.preview.binding) && raw.preview.binding.kind === 'rules') return true;
    }
    if (backupIsRecord(raw.previewRequest) && raw.previewRequest.kind === 'rules') return true;
    return false;
  }

  function backupRulesPreviewTemplateId(raw) {
    if (!backupIsRecord(raw)) return '';
    if (backupIsRecord(raw.preview) && backupIsRecord(raw.preview.binding)) {
      var bound = backupSafeRulesTemplate(raw.preview.binding.templateId);
      if (bound) return bound;
    }
    if (backupIsRecord(raw.previewRequest)) {
      var requested = backupSafeRulesTemplate(raw.previewRequest.templateId);
      if (requested) return requested;
    }
    return '';
  }

  function backupRulesPreviewSelectionConsistent(raw) {
    if (!backupIsRecord(raw)) return true;
    var binding = backupIsRecord(raw.preview) && backupIsRecord(raw.preview.binding) ? raw.preview.binding : null;
    if (!backupIsRecord(binding) || binding.kind !== 'rules') return true;
    var bound = backupSafeRulesTemplate(binding.templateId);
    if (!bound) return true;
    var selected = backupIsRecord(raw.previewForm) ? backupSafeRulesTemplate(raw.previewForm.templateId) : '';
    return selected === bound;
  }

  function handlePreviewTemplateChange(app, target) {
    if (!app || !target) return;
    var raw = backupRawState(app);
    if (raw) {
      if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
      var previousTemplateId = backupSafeRulesTemplate(raw.previewForm.templateId);
      var templateId = backupSafeRulesTemplate(typeof target.value === 'string' ? target.value.trim() : '');
      if (templateId) raw.previewForm.templateId = templateId;
      else delete raw.previewForm.templateId;
      if (backupPreviewIsRules(raw)) {
        var nextTemplateId = templateId || '';
        var previewTemplateId = backupRulesPreviewTemplateId(raw);
        var templateChanged = nextTemplateId !== previousTemplateId
          || (!!previewTemplateId && nextTemplateId !== previewTemplateId);
        if (templateChanged) {
          clearBackupPreviewState(raw);
          if (typeof app.renderView === 'function') app.renderView(false);
        }
      }
    }
    var form = typeof target.closest === 'function' ? target.closest('[data-backup-preview-form]') : null;
    var error = form && typeof form.querySelector === 'function'
      ? form.querySelector('[data-backup-preview-form-error]') : null;
    if (error) {
      error.textContent = '';
      if (error.classList && typeof error.classList.toggle === 'function') error.classList.toggle('hidden', true);
    }
  }

  function handlePreviewBackupIdInput(app, target) {
    if (!app || !target) return;
    var raw = backupRawState(app);
    if (!raw) return;
    if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
    raw.previewForm.selectedPackBotId = null;
    if (typeof target.value === 'string') raw.previewForm.backupId = target.value.trim();
  }

  function selectLocalBot(app, target) {
    if (!target) return;
    var botId = backupSafeBotId(target.value);
    if (!botId) return;
    var form = typeof target.closest === 'function' ? target.closest('[data-backup-preview-form]') : null;
    var input = form && typeof form.querySelector === 'function' ? form.querySelector('[data-backup-preview-bot]') : null;
    if (input) input.value = botId;
    syncPreviewTargetPacks(app, form, botId);
    var error = form && typeof form.querySelector === 'function'
      ? form.querySelector('[data-backup-preview-form-error]') : null;
    if (error) {
      error.textContent = '';
      if (error.classList && typeof error.classList.toggle === 'function') error.classList.toggle('hidden', true);
    }
  }

  function applyPackSelection(app, target) {
    if (!target) return;
    var value = typeof target.value === 'string' ? target.value : '';
    var parts = value.split('|');
    if (parts.length !== 2) return;
    var category = backupSafeCategory(parts[0]);
    var backupId = backupSafeBackupId(parts[1]);
    if (!category || !backupId) return;
    var previewForm = typeof target.closest === 'function' ? target.closest('[data-backup-preview-form]') : null;
    var marker = !previewForm && typeof target.closest === 'function' ? target.closest('[data-backup-marker]') : null;
    if (previewForm) {
      var view = backupView(app);
      var rawForTarget = backupRawState(app);
      var botEl = typeof previewForm.querySelector === 'function'
        ? previewForm.querySelector('[data-backup-preview-bot]') : null;
      var inputBotId = botEl && typeof botEl.value === 'string'
        ? backupSafeBotId(botEl.value.trim()) : null;
      var rawBotId = rawForTarget && backupIsRecord(rawForTarget.previewForm)
        ? backupSafeBotId(rawForTarget.previewForm.localBotId) : null;
      var currentBotId = inputBotId || rawBotId;
      var targetConsistent = !inputBotId || !rawBotId || inputBotId === rawBotId;
      var sourceBotId = view.verifiedPacksFor ? (view.verifiedPacksFor.botId || null) : null;
      if (!currentBotId || !targetConsistent || sourceBotId !== currentBotId) {
        clearPackSelectElement(target);
        return;
      }
    }
    var container = previewForm || marker;
    var categoryEl = container && typeof container.querySelector === 'function'
      ? container.querySelector(previewForm ? '[data-backup-preview-category]' : '[data-recovery-category]') : null;
    var backupIdEl = container && typeof container.querySelector === 'function'
      ? container.querySelector(previewForm ? '[data-backup-preview-backup-id]' : '[data-recovery-backup-id]') : null;
    if (categoryEl) categoryEl.value = category;
    if (backupIdEl) backupIdEl.value = backupId;
    if (previewForm) {
      var raw = backupRawState(app);
      if (raw) {
        if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
        raw.previewForm.category = category;
        raw.previewForm.backupId = backupId;
        raw.previewForm.selectedPackBotId = currentBotId || raw.previewForm.localBotId || null;
      }
    }
  }

  function loadPacksFromClick(app, button) {
    if (!app || !button) return;
    var botId = null;
    var previewForm = typeof button.closest === 'function' ? button.closest('[data-backup-preview-form]') : null;
    if (previewForm && typeof previewForm.querySelector === 'function') {
      var botEl = previewForm.querySelector('[data-backup-preview-bot]');
      if (botEl && typeof botEl.value === 'string') botId = backupSafeBotId(botEl.value.trim());
      if (botId) {
        var raw = backupRawState(app);
        if (raw) {
          if (!backupIsRecord(raw.previewForm)) raw.previewForm = {};
          raw.previewForm.localBotId = botId;
        }
      }
    }
    if (!botId) botId = backupSafeBotId(button.getAttribute('data-backup-bot'));
    if (typeof app.loadOabcBackupPacks !== 'function') {
      backupNotify(app, backupCopy(app, 'packsLoadFailed'), 'warn');
      return;
    }
    Promise.resolve(app.loadOabcBackupPacks(botId ? { botId: botId } : {})).catch(function () { /* handled in state */ });
  }

  function syncBackupRefreshControl(app) {
    var doc = global.document;
    if (!doc || typeof doc.getElementById !== 'function') return;
    var view = doc.getElementById('view');
    var button = view && typeof view.querySelector === 'function'
      ? view.querySelector('[data-refresh-backup]') : null;
    if (!button) return;
    var state = backupView(app);
    button.disabled = state.loading === true;
    button.textContent = backupCopy(app, state.loading ? 'refreshing' : 'refresh');
  }

  function refreshBotsFromClick(app) {
    if (!app) return;
    if (typeof app.loadOabcBots !== 'function') {
      backupNotify(app, backupCopy(app, 'localBotsLoadFailed'), 'warn');
      return;
    }
    Promise.resolve(app.loadOabcBots()).catch(function () { /* handled in state */ });
  }


  global.OrcaSettingsPanel = {
    render: render,
    phoneOnHold: true,
    // F6: exposed so a test can pin the client copy to the server vocabulary.
    publicProviderLabels: PUBLIC_PROVIDER_LABELS,
    // Part F (item 390) pure helpers for focused UI tests.
    backupCopyKeys: Object.keys(BACKUP_COPY),
    backupCopy: BACKUP_COPY,
    backupDefaults: backupDefaultSettings,
    normalizeBackupSettingsReply: normalizeBackupSettingsReply,
    normalizeBackupStatusReply: normalizeBackupStatusReply,
    normalizeInterruptedReply: normalizeInterruptedReply,
    normalizeBackupPreviewReply: normalizeBackupPreviewReply,
    normalizeRecoveryPreviewReply: normalizeRecoveryPreviewReply,
    normalizeOmission: normalizeOmission,
    normalizeLineDiff: normalizeLineDiff,
    normalizeLocalBot: normalizeLocalBot,
    normalizeLocalBots: normalizeLocalBots,
    normalizeVerifiedPack: normalizeVerifiedPack,
    normalizeVerifiedPacks: normalizeVerifiedPacks,
    normalizeSkippedPack: normalizeSkippedPack,
    renderBackupSettingsCard: renderBackupSettingsCard,
    renderBackupStatusCard: renderBackupStatusCard,
    renderBackupPreviewCard: renderBackupPreviewCard,
    renderBackupRecoveryCard: renderBackupRecoveryCard,
    renderBackupWorkspace: renderBackupWorkspace,
    syncBackupRefreshControl: syncBackupRefreshControl,
    bind: function (root, app) {
      root.onclick = function (event) {
        var button = event.target.closest('button');
        if (!button) return;
        if (button.hasAttribute('data-load-backup')) {
          if (typeof app.loadBackup === 'function') app.loadBackup();
          return;
        }
        if (button.hasAttribute('data-refresh-backup')) {
          if (typeof app.loadBackup === 'function') app.loadBackup();
          return;
        }
        if (button.hasAttribute('data-refresh-backup-bots')) { refreshBotsFromClick(app); return; }
        if (button.hasAttribute('data-load-backup-packs')) { loadPacksFromClick(app, button); return; }
        if (button.hasAttribute('data-retry-backup')) { retryBackupFromClick(app); return; }
        if (button.hasAttribute('data-confirm-backup-create')) {
          var createForm = button.closest ? button.closest('[data-backup-settings-form]') : null;
          if (createForm) submitBackupSettings(app, createForm, true);
          return;
        }
        if (button.hasAttribute('data-preview-backup-rules')) {
          var rulesForm = button.closest ? button.closest('[data-backup-preview-form]') : null;
          if (rulesForm) previewBackupFromForm(app, rulesForm, 'rules');
          return;
        }
        if (button.hasAttribute('data-preview-backup-restore')) {
          var restoreForm = button.closest ? button.closest('[data-backup-preview-form]') : null;
          if (restoreForm) previewBackupFromForm(app, restoreForm, 'restore');
          return;
        }
        if (button.hasAttribute('data-approve-secret')) { approveSecretFromButton(app, button); return; }
        if (button.hasAttribute('data-confirm-backup-write')) { confirmBackupWriteFromState(app); return; }
        if (button.hasAttribute('data-clear-backup-preview')) { clearBackupPreview(app); return; }
        if (button.hasAttribute('data-recover-named')) {
          previewRecoveryNamed(app, button.getAttribute('data-backup-bot') || '');
          return;
        }
        if (button.hasAttribute('data-recover-other')) { previewRecoveryOther(app, button); return; }
        if (button.hasAttribute('data-keep-interrupted')) { keepInterruptedFromButton(app, button); return; }
        if (button.hasAttribute('data-confirm-backup-recovery')) { confirmRecoveryFromState(app); return; }
        if (button.hasAttribute('data-cancel-backup-recovery')) { cancelRecoveryPreview(app); return; }
        if (button.hasAttribute('data-copy-value')) {
          app.copy(button.getAttribute('data-copy-value'));
          return;
        }
        if (button.hasAttribute('data-refresh-remote')) { app.refreshRemote(); return; }
        if (button.hasAttribute('data-save-mode')) {
          var checkedMode = root.querySelector('input[data-mode]:checked');
          app.applyRemoteMode(checkedMode ? checkedMode.value : app.ui.selectedMode);
          return;
        }
        if (button.hasAttribute('data-open-pairing')) { app.openPairing(); return; }
        if (button.hasAttribute('data-refresh-devices')) { app.refreshDevices(); return; }
        if (button.hasAttribute('data-revoke-device')) { app.revokeDevice(button.getAttribute('data-revoke-device')); return; }
        if (button.hasAttribute('data-revoke-all')) { app.revokeAllDevices(); return; }
        if (button.hasAttribute('data-change-password')) { openChangePassword(app); return; }
        if (button.hasAttribute('data-setup-backup-password')) { openSetupBackupPassword(app); return; }
        if (button.hasAttribute('data-logout-password-sessions')) { app.logoutPasswordSessions(); return; }
        if (button.hasAttribute('data-export-backup')) { app.exportBackup(); return; }
        if (button.hasAttribute('data-import-backup')) {
          var input = root.querySelector('[data-backup-file]');
          if (input) input.click();
          return;
        }
        if (button.hasAttribute('data-check-updates')) { app.checkUpdates(); return; }
        if (button.hasAttribute('data-open-data-dir')) { app.openDataDir(); return; }
      };

      root.onchange = function (event) {
        var target = event.target;
        if (target.matches && target.matches('[data-backup-windows-notifications]')) {
          changeWindowsNotifications(app, target);
          return;
        }
        if (target.matches && target.matches('[data-backup-bots-select]')) {
          selectLocalBot(app, target);
          return;
        }
        if (target.matches && target.matches('[data-backup-packs-select]')) {
          applyPackSelection(app, target);
          return;
        }
        if (target.matches && target.matches('[data-backup-preview-template]')) {
          handlePreviewTemplateChange(app, target);
          return;
        }
        if (target.matches && target.matches('[data-backup-preview-bot]')) {
          handlePreviewBotTargetInput(app, target);
          return;
        }
        if (target.matches && target.matches('[data-backup-preview-backup-id]')) {
          handlePreviewBackupIdInput(app, target);
          return;
        }
        if (target.matches('[data-quota-mode]')) {
          var form = typeof target.closest === 'function'
            ? target.closest('[data-quota-policy-form]')
            : null;
          var revision = (app.state && app.state.quotaPolicy && app.state.quotaPolicy.revision) || 0;
          captureQuotaDraft(form, revision);
          app.renderView(false);
          return;
        }
        if (target.matches('[data-mode]')) {
          app.ui.selectedMode = target.value;
          app.renderView(false);
          return;
        }
        if (target.matches('[data-desktop-autostart]')) {
          app.saveDesktopSettings({ autoStart: target.checked });
          return;
        }
        if (target.matches('[data-pc-password-policy]')) {
          var required = pcPasswordRequired(app);
          if (!app.canManage()) { target.checked = required; app.renderView(false); return; }
          if (!!target.checked === required) { target.checked = required; return; }
          if (!target.checked) {
            target.checked = true;
            openDisablePcPassword(app);
          } else {
            app.setPcPasswordPolicy(true);
          }
          return;
        }
        if (target.matches('[data-backup-file]')) {
          var file = target.files && target.files[0];
          if (file) app.importBackup(file);
          target.value = '';
        }
      };

      root.oninput = function (event) {
        var target = event && event.target;
        if (target && target.matches && target.matches('[data-backup-preview-bot]')) {
          handlePreviewBotTargetInput(app, target);
          return;
        }
        if (target && target.matches && target.matches('[data-backup-preview-backup-id]')) {
          handlePreviewBackupIdInput(app, target);
        }
      };

      root.onsubmit = function (event) {
        var backupForm = event.target.closest ? event.target.closest('[data-backup-settings-form]') : null;
        if (backupForm) {
          event.preventDefault();
          submitBackupSettings(app, backupForm, false);
          return;
        }
        var previewForm = event.target.closest ? event.target.closest('[data-backup-preview-form]') : null;
        if (previewForm) {
          event.preventDefault();
          previewBackupFromForm(app, previewForm, 'rules');
          return;
        }
        var quotaForm = event.target.closest('[data-quota-policy-form]');
        if (quotaForm) {
          event.preventDefault();
          submitQuotaPolicy(app, quotaForm);
          return;
        }
        var form = event.target.closest('[data-settings-form]');
        if (!form) return;
        event.preventDefault();
        var patch = {};
        if (form.elements.coordinatorProvider) patch.coordinatorProvider = form.elements.coordinatorProvider.value;
        if (app.canManage()) {
          patch.optionsPath = form.elements.optionsPath.value.trim();
          patch.sundayThresholdsPath = form.elements.sundayThresholdsPath.value.trim();
          patch.sundayLatestReadingPath = form.elements.sundayLatestReadingPath.value.trim();
        }
        var ownerPassword = form.querySelector('[name="currentPassword"]');
        if (ownerPassword && ownerPassword.value) patch.currentPassword = ownerPassword.value;
        // Never keep the owner password in the DOM after the save attempt.
        // A wrong password is a 403 and keeps this form (and the owner session)
        // intact, so only the password field is cleared.
        if (ownerPassword) ownerPassword.value = '';
        clearSaveError(form);
        app.saveSettings(patch).then(function (ok) {
          if (ok !== false) return;
          var live = liveForm(form, '[data-settings-form]');
          if (live) showSaveError(app, live);
        });
      };
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);

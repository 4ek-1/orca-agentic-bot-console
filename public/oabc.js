/*
 * OABC P2 shell + Home controller.
 *
 * Scope of these P2 chunks: the local app shell (desktop / narrow navigation,
 * search affordance, EN/TH and theme toggles, Ctrl+K palette), a read-only
 * Home surface, and synthetic read-only inventory pages. It never answers
 * items, deep-links into Orca, or writes Console data.
 *
 * The pure half of this file is exported for Node tests; the browser half is
 * only initialised when a document exists.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.OrcaOabc = factory();
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { root.OrcaOabc.init(document, root); });
      } else {
        root.OrcaOabc.init(document, root);
      }
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FIXTURE_URL = '/oabc-home-preview.json';
  var SNAPSHOT_URL = '/api/oabc/snapshot';
  var EVENTS_URL = '/api/oabc/events';
  var LIVE_POLL_INTERVAL_MS = 20000;
  // Immediate follow-ups after a newer revision notification are bounded; when
  // they all return an older snapshot this scheduled retry keeps trying until
  // the pending revision is reached (or the bounded budget runs out).
  var LIVE_FALLBACK_RETRY_MS = 2000;
  var LIVE_FALLBACK_RETRY_LIMIT = 5;
  var LIVE_FOLLOW_UP_LIMIT = 3;
  // SSE reconnects use bounded exponential backoff; a 401/403 auth probe stops
  // them permanently until the page is reloaded or a new login reopens live mode.
  var SSE_RECONNECT_BASE_MS = 1000;
  var SSE_RECONNECT_MAX_MS = 30000;
  var SSE_RECONNECT_ATTEMPT_LIMIT = 6;
  // Backoff is only reset after a stream proves healthy (a valid event or this
  // much uptime), so an open-then-drop loop cannot hammer the server at ~1s.
  var SSE_RECONNECT_STABILITY_MS = 10000;
  var LIVE_ITEMS_LIMIT = 50;
  var THEME_STORAGE_KEY = 'oabc-theme';
  var LANG_STORAGE_KEY = 'oabc-lang';
  var LEGACY_LANG_STORAGE_KEY = 'orca-legacy-lang';
  var DEFAULT_LANGUAGE = 'th';
  // Local-only P3 focus: remote/online controls stay in the backend for item
  // 411, but the OABC main view defers them behind a hidden state and note.
  var REMOTE_ACCESS_UI_DEFERRED = true;
  var THEME_CYCLE = { system: 'light', light: 'dark', dark: 'system' };

  var I18N = {
    en: {
      navHome: 'Home',
      navProjects: 'Projects',
      navBots: 'Bots',
      navTools: 'Tools',
      navHistory: 'History / Reports',
      navSettings: 'Settings',
      navHelp: 'Help',
      skipContent: 'Skip to content',
      menu: 'Menu',
      closeMenu: 'Close menu',
      searchConsole: 'Search console',
      search: 'Search',
      preview: 'Preview data',
      checked: 'Orca · Checked {time}',
      offlineChecked: 'Orca offline · Last connected {time}',
      needsYou: 'Needs you',
      activeProfile: 'Active profile',
      itemsReadOnly: '{count} items · Read-only',
      options: 'Options',
      openInOrca: 'Open in Orca',
      copyItemNumber: 'Copy item number',
      answerInAppComingSoon: 'Answer in app — Coming soon',
      answerUnavailable: 'Answering in the app is not available yet.',
      providerQuota: 'Provider quota',
      usageByAccount: 'Usage by verified account · ICT',
      botStatus: 'Bot status',
      latestBackup: 'Latest backup',
      backupSettings: 'Backup settings & Bot Rules',
      source: 'Source · Orca snapshot {time}',
      resetLabel: 'Resets {time} ICT',
      emptyNeedsYou: 'No items need a reply.',
      staleTitle: 'Stale · {time}',
      showingLast: 'Showing the last available items.',
      paletteTitle: 'Search commands',
      paletteGroup: 'Settings and tools',
      paletteHint: '↑ ↓ Select · Enter Open · Esc Close',
      paletteNoMatch: 'No matching command. Clear the search to see everything.',
      close: 'Close',
      comingSoon: 'Coming soon',
      comingSubtitle: 'This page is not built yet',
      comingSoonBody: 'This page arrives in a later chunk. The current console is still available.',
      currentConsole: 'Current console',
      openCurrentConsole: 'Open current console',
      fixtureNote: 'Synthetic fixture · No live Orca reads in this chunk',
      copySuccess: 'Copied item number {id}.',
      copyFailed: 'Automatic copy is unavailable. Select and copy {id}.',
      openInOrcaGuidance: 'Orca is already open on this PC. Switch to Orca and open item {id}, or copy the item number to search for it.',
      changeTheme: 'Change theme',
      changeLanguage: 'Change language',
      themeSystem: 'System',
      themeLight: 'Light',
      themeDark: 'Dark',
      general: 'General',
      languageTheme: 'Language & Theme',
      appearanceInHeader: 'Use the header controls to change language and theme.',
      modelsQuota: 'Models & Quota',
      backup: 'Backup',
      notifications: 'Notifications',
      advanced: 'Advanced',
      checkQuota: 'Check provider quota',
      toolsGroup: 'Tools',
      unreadable: 'Quota unknown',
      fixtureError: 'Home data could not be read safely.',
      remoteAdvancedAccess: 'Advanced · Access',
      remoteConnection: 'Connection',
      remotePairedDevices: 'Paired devices',
      remotePasswordSessions: 'Password & sessions',
      remoteDataSources: 'Data sources',
      remoteMobileAccess: 'Mobile access',
      remoteTailscale: 'Tailscale',
      remoteConnectionMode: 'Connection mode',
      remoteModeServe: 'Tailscale Serve',
      remoteModeServeDesc: 'Private to your tailnet.',
      remoteModeFunnel: 'Tailscale Funnel',
      remoteModeFunnelDesc: 'Public HTTPS link. Console sign-in still required.',
      remoteModeCloudflare: 'Cloudflare Named Tunnel + Access',
      remoteModeCloudflareDesc: 'Named tunnel only. Setup required.',
      remoteModeOff: 'Off · This PC only',
      remoteModeOffDesc: 'Remote connections are disabled.',
      remoteCurrent: 'Current',
      remoteCurrentMode: 'Current mode',
      remotePreferredMode: 'Preferred remote mode',
      remoteCheckStatus: 'Check status',
      remoteSaveMode: 'Save mode',
      remoteOwnerPassword: 'Owner password',
      remoteOwnerPasswordHint: 'Required for any Tailscale Serve/Funnel or Cloudflare change. Used for this action only and never saved.',
      remotePasswordRequired: 'Enter the owner password to change remote access trust or exposure.',
      remoteConnectionHelp: 'Connection help',
      remoteCloudflareSetup: 'Cloudflare setup',
      remoteActiveLink: 'Active link',
      remoteNoActiveLink: 'No active remote link',
      remoteCopyLink: 'Copy link',
      remoteCopied: 'Remote link copied.',
      remoteCopyFailed: 'Automatic copy is unavailable. Select the link and copy it.',
      remoteOwnerTitle: 'Owner PC required',
      remoteOwnerBody: 'Connection status is read-only on remote devices. Open Settings on the owner PC to change modes or create a pairing code.',
      remoteLoading: 'Reading the last connection state from this PC…',
      remoteStatusError: 'Connection status could not be read safely.',
      remoteRetry: 'Retry',
      remoteConnected: 'Connected',
      remoteReadyLocalOnly: 'Ready · local only',
      remoteUnavailable: 'Unavailable',
      remoteSignedOut: 'Tailscale is installed but signed out. Sign in on this PC and check status again.',
      remoteNotInstalled: 'Tailscale is not installed on this PC.',
      remoteTunnelStatus: 'Tunnel status',
      remoteConfigured: 'Configured',
      remoteUnconfigured: 'Unconfigured',
      remoteHostname: 'Hostname',
      remoteTunnelName: 'Tunnel name',
      remoteAccessPolicy: 'Cloudflare Access',
      remoteAccessReady: 'Protected with Access',
      remoteAccessMissing: 'Not protected with Access',
      remoteSetupRequired: 'Setup required',
      remoteSetupBody: 'Set up a named tunnel on this PC, require HTTPS, and protect the hostname with Cloudflare Access. Quick Tunnel is not supported.',
      remoteTailscaleHelp: 'Tailscale help',
      remoteTailscaleStepInstall: 'Install Tailscale for Windows from the Tailscale website.',
      remoteTailscaleStepSignIn: 'Sign in to Tailscale from the System Tray on this PC.',
      remoteTailscaleStepMagic: 'Enable MagicDNS and HTTPS Certificates in the Tailscale Admin Console.',
      remoteTailscaleStepFunnel: 'Allow Funnel in the ACL (nodeAttrs) when you use Funnel.',
      remoteTailscaleStepRetry: 'Come back and choose Check status again.',
      remoteCloudflareHelp: 'Cloudflare help',
      remoteCloudflareStepHost: 'Use a domain managed in Cloudflare and create a Named Tunnel (not Quick Tunnel).',
      remoteCloudflareStepInstall: 'Install cloudflared on this PC.',
      remoteCloudflareStepAccess: 'Create an Access Policy and turn on Protect with Access.',
      remoteCloudflareStepHttps: 'Require HTTPS at Cloudflare for the console hostname.',
      remoteCloudflareStepRetry: 'Come back and choose Check status again.',
      remoteSaveFailed: 'The mode could not be changed. Check the guidance and try again.',
      remoteSaveErrorTitle: 'Change not saved',
      remoteSaved: 'Remote access mode updated.',
      remoteMobileApp: 'Paired mobile app',
      remoteMobileAppBody: 'View alerts and console status on a paired phone.',
      remoteMultipleMachines: 'Multiple machines',
      remoteMultipleMachinesBody: 'Switch between paired machines.',
      remoteMismatch: 'The observed state does not match the saved mode.',
      remoteMismatchOnly: 'The observed connection state does not match the saved mode. Check status again before changing anything.',
      remoteMismatchOpen: 'These remote doors are still open ({doors}) but the saved mode is {mode}. Close the previous door before opening another.',
      remoteMismatchUnverified: 'The state of these doors could not be verified ({doors}); they are not confirmed closed.',
      remoteMismatchOpenAndUnverified: 'These doors are still open ({doors}) and others could not be verified ({unverified}) while the saved mode is {mode}. Close every previous door before changing modes.',
      remoteReauthTitle: 'Owner password needed',
      remoteReauthRequired: 'Enter the owner password again to confirm this change on this PC.',
      remoteReauthFailed: 'The owner password was incorrect. Try again.',
      remoteReauthLocked: 'Too many password attempts. Wait a moment, then try again.',
      remoteUnverified: 'Some connection doors could not be verified.',
      retry: 'Retry',
      loading: 'Loading Home…',
      liveChecked: 'Orca · Live read-only · Updated {time}',
      liveNote: 'Live read-only snapshot · Updates automatically when mobile or bots change data',
      liveSource: 'Source · Live read-only snapshot {time}',
      liveStaleNote: 'Showing the last live snapshot until a fresh read succeeds.',
      liveFallbackNote: 'Live read is unavailable here; showing the preview snapshot.',
      localOnlyTitle: 'Owner PC required',
      localOnlyDetail: 'Live OABC reads are available only on the owner PC through direct loopback. Remote or proxied sessions stay signed out of this live view.',
      sessionExpiredTitle: 'Session ended',
      sessionExpiredDetail: 'Your session or device access was revoked. Sign in again to continue.'
    },
    th: {
      navHome: 'หน้าหลัก',
      navProjects: 'โปรเจกต์',
      navBots: 'บอท',
      navTools: 'เครื่องมือ',
      navHistory: 'ประวัติ / รายงาน',
      navSettings: 'ตั้งค่า',
      navHelp: 'ช่วยเหลือ',
      skipContent: 'ข้ามไปเนื้อหา',
      menu: 'เมนู',
      closeMenu: 'ปิดเมนู',
      searchConsole: 'ค้นหาในคอนโซล',
      search: 'ค้นหา',
      preview: 'ข้อมูลตัวอย่าง',
      checked: 'Orca · ตรวจเมื่อ {time}',
      offlineChecked: 'Orca ออฟไลน์ · เชื่อมต่อล่าสุด {time}',
      needsYou: 'รอคุณตอบ',
      activeProfile: 'โปรไฟล์ที่ใช้งาน',
      itemsReadOnly: '{count} รายการ · อ่านอย่างเดียว',
      options: 'ตัวเลือก',
      openInOrca: 'เปิดใน Orca',
      copyItemNumber: 'คัดลอกหมายเลขรายการ',
      answerInAppComingSoon: 'ตอบในแอป — เร็ว ๆ นี้',
      answerUnavailable: 'ยังตอบในแอปไม่ได้ในรอบนี้',
      providerQuota: 'โควตาผู้ให้บริการ',
      usageByAccount: 'การใช้งานตามบัญชีที่ยืนยันแล้ว · ICT',
      botStatus: 'สถานะบอท',
      latestBackup: 'ข้อมูลสำรองล่าสุด',
      backupSettings: 'ตั้งค่าข้อมูลสำรองและกฎของบอท',
      source: 'แหล่งข้อมูล · Orca เวลา {time}',
      resetLabel: 'รีเซ็ต {time} ICT',
      emptyNeedsYou: 'ไม่มีงานที่รอตอบ',
      staleTitle: 'ข้อมูลเก่า · {time}',
      showingLast: 'แสดงรายการล่าสุดที่อ่านได้',
      paletteTitle: 'ค้นหาคำสั่ง',
      paletteGroup: 'การตั้งค่าและเครื่องมือ',
      paletteHint: '↑ ↓ เลือก · Enter เปิด · Esc ปิด',
      paletteNoMatch: 'ไม่พบคำสั่งที่ตรงกัน ล้างคำค้นเพื่อดูทั้งหมด',
      close: 'ปิด',
      comingSoon: 'เร็ว ๆ นี้',
      comingSubtitle: 'หน้านี้ยังไม่ได้สร้างในรอบนี้',
      comingSoonBody: 'หน้านี้จะมาในรอบถัดไป ระหว่างนี้ยังใช้คอนโซลปัจจุบันได้',
      currentConsole: 'คอนโซลปัจจุบัน',
      openCurrentConsole: 'เปิดคอนโซลปัจจุบัน',
      fixtureNote: 'ข้อมูลตัวอย่าง · รอบนี้ยังไม่อ่าน Orca แบบสด',
      copySuccess: 'คัดลอกหมายเลขรายการ {id} แล้ว',
      copyFailed: 'คัดลอกอัตโนมัติไม่ได้ กรุณาเลือกและคัดลอก {id}',
      openInOrcaGuidance: 'Orca เปิดอยู่บนเครื่องนี้ สลับไปที่ Orca แล้วเปิดรายการ {id} หรือคัดลอกหมายเลขรายการไปค้นหา',
      changeTheme: 'เปลี่ยนธีม',
      changeLanguage: 'เปลี่ยนภาษา',
      themeSystem: 'ตามระบบ',
      themeLight: 'สว่าง',
      themeDark: 'มืด',
      general: 'ทั่วไป',
      languageTheme: 'ภาษาและธีม',
      appearanceInHeader: 'ใช้ปุ่มส่วนหัวเพื่อเปลี่ยนภาษาและธีม',
      modelsQuota: 'โมเดลและโควตา',
      backup: 'การสำรองข้อมูล',
      notifications: 'การแจ้งเตือน',
      advanced: 'ขั้นสูง',
      checkQuota: 'ตรวจโควตาผู้ให้บริการ',
      toolsGroup: 'เครื่องมือ',
      unreadable: 'ไม่ทราบโควตา',
      fixtureError: 'อ่านข้อมูลหน้าหลักไม่สำเร็จอย่างปลอดภัย',
      remoteAdvancedAccess: 'ขั้นสูง · การเข้าถึง',
      remoteConnection: 'การเชื่อมต่อ',
      remotePairedDevices: 'อุปกรณ์ที่จับคู่',
      remotePasswordSessions: 'รหัสผ่านและเซสชัน',
      remoteDataSources: 'แหล่งข้อมูล',
      remoteMobileAccess: 'การเข้าถึงจากมือถือ',
      remoteTailscale: 'Tailscale',
      remoteConnectionMode: 'โหมดการเชื่อมต่อ',
      remoteModeServe: 'Tailscale Serve',
      remoteModeServeDesc: 'เฉพาะอุปกรณ์ในเครือข่าย Tailscale ของคุณ',
      remoteModeFunnel: 'Tailscale Funnel',
      remoteModeFunnelDesc: 'ลิงก์ HTTPS สาธารณะ ยังต้องเข้าสู่ระบบคอนโซล',
      remoteModeCloudflare: 'Cloudflare Named Tunnel + Access',
      remoteModeCloudflareDesc: 'ใช้ Named Tunnel เท่านั้น ต้องตั้งค่าก่อน',
      remoteModeOff: 'ปิด · เฉพาะพีซีนี้',
      remoteModeOffDesc: 'ปิดการเชื่อมต่อระยะไกล',
      remoteCurrent: 'ปัจจุบัน',
      remoteCurrentMode: 'โหมดปัจจุบัน',
      remotePreferredMode: 'โหมดระยะไกลที่ต้องการ',
      remoteCheckStatus: 'ตรวจสอบสถานะ',
      remoteSaveMode: 'บันทึกโหมด',
      remoteConnectionHelp: 'ช่วยเหลือการเชื่อมต่อ',
      remoteCloudflareSetup: 'ตั้งค่า Cloudflare',
      remoteActiveLink: 'ลิงก์ที่ใช้งาน',
      remoteNoActiveLink: 'ยังไม่มีลิงก์ระยะไกลที่ใช้งาน',
      remoteCopyLink: 'คัดลอกลิงก์',
      remoteCopied: 'คัดลอกลิงก์ระยะไกลแล้ว',
      remoteCopyFailed: 'คัดลอกอัตโนมัติไม่พร้อมใช้งาน โปรดเลือกและคัดลอกลิงก์เอง',
      remoteOwnerTitle: 'ต้องใช้พีซีเจ้าของ',
      remoteOwnerBody: 'สถานะการเชื่อมต่อเป็นแบบอ่านอย่างเดียวบนอุปกรณ์ระยะไกล เปิดการตั้งค่าบนพีซีเจ้าของเพื่อเปลี่ยนโหมดหรือสร้างรหัสจับคู่',
      remoteLoading: 'กำลังอ่านสถานะการเชื่อมต่อล่าสุดจากพีซีนี้…',
      remoteStatusError: 'อ่านสถานะการเชื่อมต่อไม่สำเร็จอย่างปลอดภัย',
      remoteRetry: 'ลองใหม่',
      remoteConnected: 'เชื่อมต่อแล้ว',
      remoteReadyLocalOnly: 'พร้อม · เฉพาะในเครื่อง',
      remoteUnavailable: 'ใช้งานไม่ได้',
      remoteSignedOut: 'Tailscale ติดตั้งแล้วแต่ยังไม่ได้ลงชื่อเข้าใช้ ลงชื่อเข้าใช้บนพีซีนี้แล้วตรวจสอบสถานะอีกครั้ง',
      remoteNotInstalled: 'ยังไม่ได้ติดตั้ง Tailscale บนพีซีนี้',
      remoteTunnelStatus: 'สถานะทันเนล',
      remoteConfigured: 'ตั้งค่าแล้ว',
      remoteUnconfigured: 'ยังไม่ตั้งค่า',
      remoteHostname: 'โฮสต์เนม',
      remoteTunnelName: 'ชื่อทันเนล',
      remoteAccessPolicy: 'Cloudflare Access',
      remoteAccessReady: 'ป้องกันด้วย Access แล้ว',
      remoteAccessMissing: 'ยังไม่ได้ป้องกันด้วย Access',
      remoteSetupRequired: 'ต้องตั้งค่า',
      remoteSetupBody: 'ตั้งค่า Named Tunnel บนพีซีนี้ บังคับ HTTPS และป้องกันโฮสต์เนมด้วย Cloudflare Access (ไม่รองรับ Quick Tunnel)',
      remoteTailscaleHelp: 'ช่วยเหลือ Tailscale',
      remoteTailscaleStepInstall: 'ติดตั้ง Tailscale สำหรับ Windows จากเว็บไซต์ Tailscale',
      remoteTailscaleStepSignIn: 'ลงชื่อเข้าใช้ Tailscale จากถาดระบบบนพีซีนี้',
      remoteTailscaleStepMagic: 'เปิด MagicDNS และ HTTPS Certificates ในคอนโซลผู้ดูแลของ Tailscale',
      remoteTailscaleStepFunnel: 'อนุญาต Funnel ใน ACL (nodeAttrs) เมื่อใช้ Funnel',
      remoteTailscaleStepRetry: 'กลับมาแล้วกด "ตรวจสอบสถานะ" อีกครั้ง',
      remoteCloudflareHelp: 'ช่วยเหลือ Cloudflare',
      remoteCloudflareStepHost: 'ใช้โดเมนที่จัดการใน Cloudflare และสร้าง Named Tunnel (ไม่ใช่ Quick Tunnel)',
      remoteCloudflareStepInstall: 'ติดตั้ง cloudflared บนพีซีนี้',
      remoteCloudflareStepAccess: 'สร้างนโยบาย Access และเปิด Protect with Access',
      remoteCloudflareStepHttps: 'บังคับ HTTPS ที่ Cloudflare สำหรับโฮสต์เนมของคอนโซล',
      remoteCloudflareStepRetry: 'กลับมาแล้วกด "ตรวจสอบสถานะ" อีกครั้ง',
      remoteOwnerPassword: 'รหัสผ่านเจ้าของเครื่อง',
      remoteOwnerPasswordHint: 'ต้องกรอกเมื่อเปลี่ยน Tailscale Serve/Funnel หรือ Cloudflare ใช้เฉพาะครั้งนี้และไม่ถูกบันทึก',
      remotePasswordRequired: 'กรุณากรอกรหัสผ่านเจ้าของเครื่องเพื่อเปลี่ยนความน่าเชื่อถือหรือการเปิดเผยการเข้าถึงระยะไกล',
      remoteSaveFailed: 'เปลี่ยนโหมดไม่สำเร็จ ตรวจสอบคำแนะนำแล้วลองอีกครั้ง',
      remoteSaveErrorTitle: 'บันทึกการเปลี่ยนแปลงไม่สำเร็จ',
      remoteSaved: 'อัปเดตโหมดการเข้าถึงระยะไกลแล้ว',
      remoteMobileApp: 'แอปมือถือที่จับคู่',
      remoteMobileAppBody: 'ดูการแจ้งเตือนและสถานะคอนโซลบนโทรศัพท์ที่จับคู่',
      remoteMultipleMachines: 'หลายเครื่อง',
      remoteMultipleMachinesBody: 'สลับระหว่างเครื่องที่จับคู่',
      remoteMismatch: 'สถานะที่ตรวจพบไม่ตรงกับโหมดที่บันทึกไว้',
      remoteMismatchOnly: 'สถานะการเชื่อมต่อที่ตรวจพบไม่ตรงกับโหมดที่บันทึกไว้ ตรวจสอบสถานะอีกครั้งก่อนเปลี่ยนแปลง',
      remoteMismatchOpen: 'ประตูระยะไกลเหล่านี้ยังเปิดอยู่ ({doors}) แต่โหมดที่บันทึกไว้คือ {mode} ต้องปิดประตูเดิมก่อนเปิดประตูใหม่',
      remoteMismatchUnverified: 'ตรวจสอบสถานะประตูเหล่านี้ไม่ได้ ({doors}) จึงยืนยันไม่ได้ว่าปิดอยู่',
      remoteMismatchOpenAndUnverified: 'ประตูเหล่านี้ยังเปิดอยู่ ({doors}) และตรวจสอบอีกบางประตูไม่ได้ ({unverified}) ขณะที่โหมดที่บันทึกไว้คือ {mode} ต้องปิดประตูเดิมให้ครบก่อนเปลี่ยนโหมด',
      remoteReauthTitle: 'ต้องใช้รหัสผ่านเจ้าของเครื่อง',
      remoteReauthRequired: 'กรุณากรอกรหัสผ่านเจ้าของเครื่องอีกครั้งเพื่อยืนยันการเปลี่ยนแปลงบนพีซีนี้',
      remoteReauthFailed: 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง กรุณาลองอีกครั้ง',
      remoteReauthLocked: 'กรอกรหัสผ่านผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่',
      remoteUnverified: 'ตรวจสอบประตูเชื่อมต่อบางรายการไม่ได้',
      retry: 'ลองใหม่',
      loading: 'กำลังโหลดหน้าหลัก…',
      liveChecked: 'Orca · อ่านอย่างเดียวสด · อัปเดต {time}',
      liveNote: 'ภาพรวมแบบอ่านอย่างเดียวสด · อัปเดตอัตโนมัติเมื่อมือถือหรือบอทเปลี่ยนข้อมูล',
      liveSource: 'แหล่งข้อมูล · ภาพรวมอ่านอย่างเดียวสด {time}',
      liveStaleNote: 'แสดงภาพรวมสดล่าสุดจนกว่าจะอ่านข้อมูลใหม่สำเร็จ',
      liveFallbackNote: 'อ่านข้อมูลสดไม่ได้ในบริบทนี้ · กำลังแสดงข้อมูลตัวอย่าง',
      localOnlyTitle: 'ต้องใช้เครื่องคอมหลัก',
      localOnlyDetail: 'ข้อมูลสดของ OABC อ่านได้เฉพาะบนเครื่องคอมหลักผ่าน direct loopback เท่านั้น เซสชันระยะไกลหรือผ่านพร็อกซีจะไม่แสดงข้อมูลสดนี้',
      sessionExpiredTitle: 'เซสชันสิ้นสุดแล้ว',
      sessionExpiredDetail: 'เซสชันหรือสิทธิ์อุปกรณ์นี้ถูกเพิกถอน กรุณาเข้าสู่ระบบอีกครั้ง'
    }
  };

  var NAV = [
    { id: 'home', labelKey: 'navHome', icon: '⌂', legacyTab: 'profile' },
    { id: 'projects', labelKey: 'navProjects', icon: '▱', legacyTab: 'profile' },
    { id: 'bots', labelKey: 'navBots', icon: '◉', legacyTab: 'departments' },
    { id: 'tools', labelKey: 'navTools', icon: '◇', legacyTab: 'profile' },
    { id: 'history', labelKey: 'navHistory', icon: '◷', legacyTab: 'profile' },
    { id: 'settings', labelKey: 'navSettings', icon: '⚙', legacyTab: 'settings' },
    { id: 'help', labelKey: 'navHelp', icon: '?', legacyTab: 'profile' }
  ];

  // Synthetic read-only inventories for P2 chunks 2–4. These values never come
  // from Orca, the filesystem, GitHub, or a live account and expose no actions.
  var READ_ONLY_SURFACES = {
    projects: {
      subtitle: { en: 'Local Orca workspaces · Preview data', th: 'เวิร์กสเปซ Orca ในเครื่อง · ข้อมูลตัวอย่าง' },
      cards: [
        { id: 'atlas', title: 'Atlas Index', detail: { en: 'Orca · local workspace · demo-atlas', th: 'Orca · เวิร์กสเปซในเครื่อง · demo-atlas' }, rows: [
          { en: 'Effective profile · Atlas review', th: 'โปรไฟล์ที่ใช้ · Atlas review' },
          { en: 'Project skills · 3 indexed', th: 'สกิลโปรเจกต์ · จัดทำดัชนีแล้ว 3 รายการ' },
          { en: 'Context.md · Shared', th: 'Context.md · ใช้ร่วมกัน' }
        ] },
        { id: 'cedar', title: 'Cedar Archive', detail: { en: 'Orca · local workspace · demo-cedar', th: 'Orca · เวิร์กสเปซในเครื่อง · demo-cedar' }, rows: [
          { en: 'Effective profile · Balanced', th: 'โปรไฟล์ที่ใช้ · Balanced' },
          { en: 'Project skills · 2 indexed', th: 'สกิลโปรเจกต์ · จัดทำดัชนีแล้ว 2 รายการ' },
          { en: 'Context.md · Shared', th: 'Context.md · ใช้ร่วมกัน' }
        ] },
        { id: 'maple', title: 'Maple Notes', detail: { en: 'Orca · local workspace · demo-maple', th: 'Orca · เวิร์กสเปซในเครื่อง · demo-maple' }, rows: [
          { en: 'Effective profile · Inherit active', th: 'โปรไฟล์ที่ใช้ · สืบทอดค่าที่ใช้งาน' },
          { en: 'Project skills · 1 indexed', th: 'สกิลโปรเจกต์ · จัดทำดัชนีแล้ว 1 รายการ' },
          { en: 'Context.md · Shared', th: 'Context.md · ใช้ร่วมกัน' }
        ] }
      ]
    },
    bots: {
      subtitle: { en: 'Orca inventory · 3 local bots · Preview data', th: 'รายการ Orca · บอทในเครื่อง 3 ตัว · ข้อมูลตัวอย่าง' },
      cards: [
        { id: 'celadon', localId: 'demo-celadon', title: 'Celadon', status: { en: 'Working', th: 'กำลังทำงาน' }, profile: { en: 'Atlas review', th: 'Atlas review' }, detail: { en: 'Atlas rollout · #3104', th: 'การเปิดใช้ Atlas · #3104' }, rows: [
          { en: 'Profile · Atlas review', th: 'โปรไฟล์ · Atlas review' },
          { en: 'Source · Synthetic Orca snapshot · 08:42 ICT', th: 'แหล่งข้อมูล · ภาพตัวอย่าง Orca · 08:42 ICT' }
        ] },
        { id: 'iris', localId: 'demo-iris', title: 'Iris', status: { en: 'Waiting', th: 'กำลังรอ' }, profile: { en: 'Atlas review', th: 'Atlas review' }, detail: { en: 'Recovery scope · #3107', th: 'ขอบเขตการกู้คืน · #3107' }, rows: [
          { en: 'Profile · Atlas review', th: 'โปรไฟล์ · Atlas review' },
          { en: 'Source · Synthetic Orca snapshot · 08:42 ICT', th: 'แหล่งข้อมูล · ภาพตัวอย่าง Orca · 08:42 ICT' }
        ] },
        { id: 'juniper', localId: 'demo-juniper', title: 'Juniper', status: { en: 'Idle', th: 'ว่าง' }, profile: { en: 'Balanced', th: 'Balanced' }, detail: { en: 'No active work', th: 'ไม่มีงานที่กำลังทำ' }, rows: [
          { en: 'Profile · Balanced', th: 'โปรไฟล์ · Balanced' },
          { en: 'Source · Synthetic Orca snapshot · 08:42 ICT', th: 'แหล่งข้อมูล · ภาพตัวอย่าง Orca · 08:42 ICT' }
        ] }
      ]
    },
    tools: {
      subtitle: { en: 'Local catalog · Live local workspaces on this PC', th: 'รายการในเครื่อง · พื้นที่ทำงานจริงบนเครื่องนี้' },
      cards: [
        { title: { en: 'Model & quota', th: 'โมเดลและโควตา' }, detail: { en: 'Check provider quota', th: 'ตรวจโควตาผู้ให้บริการ' }, rows: [
          { en: 'Preview · Refresh normalized quota readings', th: 'ตัวอย่าง · รีเฟรชค่าการใช้งานโควตา' },
          { en: 'No provider request is made from this page.', th: 'หน้านี้ไม่ได้ส่งคำขอไปยังผู้ให้บริการ' }
        ] },
        { title: { en: 'Resolve effective profile', th: 'เลือกโปรไฟล์ที่ใช้งานจริง' }, detail: { en: 'Profile lookup preview', th: 'ตัวอย่างการค้นหาโปรไฟล์ที่ใช้' }, rows: [
          { en: 'Preview · Verify profile and provider order for a project', th: 'ตัวอย่าง · ตรวจโปรไฟล์และลำดับผู้ให้บริการของโปรเจกต์' },
          { en: 'No profile is changed.', th: 'ไม่มีการเปลี่ยนแปลงโปรไฟล์' }
        ] },
        { title: { en: 'Backup & restore', th: 'สำรองและกู้คืน' }, detail: { en: 'Create snapshot · Validate manifest', th: 'สร้างข้อมูลสำรอง · ตรวจรายการกำกับชุดสำรอง' }, rows: [
          { en: 'Live local workspace on this PC · Backup settings, status, restore preview and Bot Rules', th: 'พื้นที่ทำงานจริงบนเครื่องนี้ · ตั้งค่าข้อมูลสำรอง สถานะ ตัวอย่างการกู้คืน และกฎของบอท' },
          { en: 'Changes need the owner password; local files are validated before any write.', th: 'การเปลี่ยนแปลงต้องใช้รหัสผ่านเจ้าของเครื่อง และตรวจไฟล์ในเครื่องก่อนเขียนทุกครั้ง' }
        ], actions: [
          { action: 'open-backup-workspace', legacyFocus: 'backup-settings', primary: true, label: { en: 'Backup settings', th: 'ตั้งค่าข้อมูลสำรอง' } },
          { action: 'open-backup-workspace', legacyFocus: 'restore', label: { en: 'Restore preview', th: 'ตัวอย่างการกู้คืน' } },
          { action: 'open-backup-workspace', legacyFocus: 'rules', label: { en: 'Bot Rules', th: 'กฎของบอท' } }
        ] },
        { title: { en: 'Cleanup', th: 'ล้างข้อมูล' }, detail: { en: 'Prune expired snapshots', th: 'ลบข้อมูลสำรองที่หมดอายุ' }, rows: [
          { en: 'Retention and cleanup run inside the live backup workspace on this PC.', th: 'การเก็บรักษาและการล้างข้อมูลทำงานในพื้นที่สำรองจริงบนเครื่องนี้' },
          { en: 'No files are read, written, or deleted.', th: 'ไม่มีการอ่าน เขียน หรือลบไฟล์' }
        ], actions: [
          { action: 'open-backup-workspace', legacyFocus: 'backup-status', label: { en: 'Backup status & cleanup', th: 'สถานะและล้างข้อมูลสำรอง' } }
        ] }
      ]
    },
    settings: {
      subtitle: { en: 'Local preferences and existing console settings · Preview data', th: 'การตั้งค่าในเครื่องและคอนโซลปัจจุบัน · ข้อมูลตัวอย่าง' },
      legacyTab: 'settings',
      cards: [
        { title: 'Appearance', detail: { en: 'Language and theme', th: 'ภาษาและธีม' }, rows: [
          { en: 'Use the header controls to change EN/TH and light/dark/system.', th: 'ใช้ปุ่มส่วนหัวเพื่อเปลี่ยนภาษา EN/TH และธีมสว่าง/มืด/ตามระบบ' },
          { en: 'Preferences are local to this browser.', th: 'การตั้งค่านี้อยู่ในเบราว์เซอร์เครื่องนี้' }
        ] },
        { title: 'Backup', detail: { en: 'Existing local policy', th: 'นโยบายในเครื่องปัจจุบัน' }, rows: [
          { en: 'Daily · 03:00 · 14 daily snapshots · 4 weekly checkpoints', th: 'รายวัน · 03:00 · สำรองรายวัน 14 ชุด · จุดตรวจรายสัปดาห์ 4 ชุด' },
          { en: 'Settings are not changed in this read-only preview.', th: 'ตัวอย่างแบบอ่านอย่างเดียวนี้ไม่เปลี่ยนการตั้งค่า' }
        ] },
        { title: 'Tailscale & mobile', detail: { en: 'Current console remains available', th: 'ยังใช้คอนโซลปัจจุบันได้' }, rows: [
          { en: 'Remote access and device pairing stay in the existing console.', th: 'การเข้าถึงระยะไกลและการจับคู่อุปกรณ์ยังอยู่ในคอนโซลเดิม' },
          { en: 'No connection or pairing setting is changed here.', th: 'หน้านี้ไม่เปลี่ยนการเชื่อมต่อหรือการจับคู่อุปกรณ์' }
        ] }
      ]
    }
  };

  var HELP_DEFAULT_FIELDS = { appVersion: true, routeSymptom: true, environment: false };
  var HELP_ISSUE_ENDPOINT = 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new';
  var HELP_ISSUE_URL_MAX_BYTES = 2000;
  var HELP_VERSION_FALLBACKS = { en: 'unknown', th: 'ไม่ทราบเวอร์ชัน' };
  var HELP_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
  var HELP_ISSUE_COPY = {
    en: {
      title: 'OABC issue report',
      versionLabel: 'App version: ',
      page: 'Page: Home / Provider quota',
      observed: 'Observed: Status badge stays stale after reconnect.',
      expected: 'Expected: Status updates after the next poll.',
      environment: 'Environment: Windows desktop; browser-based preview.'
    },
    th: {
      title: 'รายงานปัญหา OABC',
      versionLabel: 'เวอร์ชันแอป: ',
      page: 'หน้า: หน้าหลัก / โควตาผู้ให้บริการ',
      observed: 'พบ: ป้ายสถานะยังไม่เปลี่ยนหลังเชื่อมต่อใหม่',
      expected: 'คาดว่า: สถานะจะอัปเดตในการตรวจสอบรอบถัดไป',
      environment: 'สภาพแวดล้อม: เดสก์ท็อป Windows; ตัวอย่างในเบราว์เซอร์'
    }
  };
  var SETTINGS_CATEGORIES = [
    { id: 'general', en: 'General', th: 'ทั่วไป' },
    { id: 'models', en: 'Models & Quota', th: 'โมเดลและโควตา' },
    { id: 'backup', en: 'Backup', th: 'การสำรองข้อมูล' },
    { id: 'notifications', en: 'Notifications', th: 'การแจ้งเตือน' },
    { id: 'advanced', en: 'Advanced', th: 'ขั้นสูง' }
  ];
  var NOTIFICATION_DEFAULTS = {
    backupFailure: false,
    quotaStop: true,
    backupSuccess: false,
    quotaReserve: false,
    updateAvailable: false,
    conflict: false,
    needsYou: false,
    windowsNotifications: false
  };
  var NOTIFICATION_LABELS = {
    backupFailure: { en: 'Backup failed', th: 'การสำรองล้มเหลว' },
    quotaStop: { en: 'Verified quota stop', th: 'ยืนยันการหยุดโควตา' },
    backupSuccess: { en: 'Backup completed', th: 'สำรองข้อมูลสำเร็จ' },
    quotaReserve: { en: 'Quota reserve reached', th: 'ถึงระดับสำรองโควตา' },
    updateAvailable: { en: 'Update available', th: 'มีอัปเดต' },
    conflict: { en: 'Settings conflict', th: 'การตั้งค่าขัดแย้ง' },
    needsYou: { en: 'Needs you', th: 'รอคุณตอบ' },
    windowsNotifications: { en: 'Windows notifications', th: 'การแจ้งเตือน Windows' }
  };
  var GENERIC_NOTIFICATION_PREVIEWS = {
    backupFailure: {
      en: { title: 'Backup needs attention', body: 'A local backup event needs attention. Open OABC to review.' },
      th: { title: 'ต้องตรวจสอบการสำรองข้อมูล', body: 'มีเหตุการณ์สำรองข้อมูลที่ต้องตรวจสอบ เปิด OABC เพื่อดูรายละเอียด.' }
    },
    quotaStop: {
      en: { title: 'Quota safety threshold reached', body: 'A verified quota safety threshold was reached. Open OABC to review.' },
      th: { title: 'ถึงเกณฑ์ความปลอดภัยของโควตา', body: 'ยืนยันแล้วว่าโควตาถึงเกณฑ์ความปลอดภัย เปิด OABC เพื่อดูรายละเอียด.' }
    }
  };
  var SETTINGS_ROWS = {
    general: {
      en: [['Language', 'English (EN) · Thai (TH)'], ['Theme', 'System · Light · Dark'], ['Start with Windows', 'On · user scope'], ['Check for updates', 'On · at launch and every 24 hours'], ['Install updates automatically', 'Off']],
      th: [['ภาษา', 'อังกฤษ (EN) · ไทย (TH)'], ['ธีม', 'ตามระบบ · สว่าง · มืด'], ['เริ่มพร้อม Windows', 'เปิด · เฉพาะผู้ใช้'], ['ตรวจอัปเดต', 'เปิด · เมื่อเริ่มและทุก 24 ชั่วโมง'], ['ติดตั้งอัปเดตอัตโนมัติ', 'ปิด']]
    },
    models: {
      en: [['Active profile', 'Balanced · local preview'], ['Quota reserve', '65% in 5 hours · 75% weekly'], ['Stop thresholds', '90% in 5 hours · 95% weekly · 98% monthly'], ['Reserve recipients', 'All coordinators · owner confirmed']],
      th: [['โปรไฟล์ที่ใช้', 'Balanced · ตัวอย่างในเครื่อง'], ['สำรองโควตา', '65% ใน 5 ชั่วโมง · 75% รายสัปดาห์'], ['เกณฑ์หยุด', '90% ใน 5 ชั่วโมง · 95% รายสัปดาห์ · 98% รายเดือน'], ['ผู้รับโควตาสำรอง', 'ผู้ประสานทุกตัว · เจ้าของยืนยัน']]
    },
    backup: {
      en: [['Schedule', 'Enable, daily or weekly, local time'], ['Folder', 'Local folder on this PC · validated before use'], ['Retention', '1–365 days · default 14'], ['Restore & recovery', 'Preview diff, owner approval, interrupted-write recovery'], ['Bot Rules', 'Preview and confirm rules writes on this PC']],
      th: [['กำหนดการ', 'เปิด/ปิด รายวันหรือรายสัปดาห์ ตามเวลาท้องถิ่น'], ['โฟลเดอร์', 'โฟลเดอร์ในเครื่องนี้ · ตรวจสอบก่อนใช้งาน'], ['การเก็บรักษา', '1–365 วัน · ค่าเริ่มต้น 14'], ['กู้คืนและกู้คืนงานขัดจังหวะ', 'ดูตัวอย่างความต่าง อนุมัติโดยเจ้าของ และกู้คืนงานที่ถูกขัดจังหวะ'], ['กฎของบอท', 'ดูตัวอย่างและยืนยันการเขียนกฎบนเครื่องนี้']]
    },
    advanced: {
      en: [['History retention', '30 days · up to 50 versions per resource'], ['Diagnostics', 'Local only · no analytics or telemetry']],
      th: [['เก็บประวัติ', '30 วัน · สูงสุด 50 รุ่นต่อรายการ'], ['การวินิจฉัย', 'ในเครื่องเท่านั้น · ไม่มีการวิเคราะห์หรือเก็บข้อมูลการใช้งาน']]
    }
  };
  var TEMPLATE_PREVIEWS = {
    bot: {
      id: 'bot-template',
      en: { title: 'Review bot template', summary: 'Synthetic central template for the selected local bot.', files: ['SOUL.md · proposed central sections', 'skills/orca-review/SKILL.md · create-only', 'Custom skills · preserved', 'bot.json / AGENTS.md / CLAUDE.md · protected, untouched'] },
      th: { title: 'ตรวจทานแม่แบบบอท', summary: 'แม่แบบส่วนกลางตัวอย่างสำหรับบอทในเครื่องที่เลือก', files: ['SOUL.md · ส่วนกลางที่เสนอ', 'skills/orca-review/SKILL.md · สร้างเมื่อยังไม่มี', 'สกิลกำหนดเอง · คงไว้', 'bot.json / AGENTS.md / CLAUDE.md · ป้องกันและไม่แตะ'] }
    },
    project: {
      id: 'project-scaffold',
      en: { title: 'Review project scaffold', summary: 'Synthetic create-only starter layout for the selected project.', files: ['Startup.md · create only', '.Project/Context.md · create only', '.Project/Decisions.md · create only', 'backups/ and /backups/ ignore rule · required', 'Existing files or tracked backup paths · block the plan'] },
      th: { title: 'ตรวจทานโครงสร้างโปรเจกต์', summary: 'โครงเริ่มต้นตัวอย่างแบบสร้างเมื่อยังไม่มีสำหรับโปรเจกต์ที่เลือก', files: ['Startup.md · สร้างเมื่อยังไม่มี', '.Project/Context.md · สร้างเมื่อยังไม่มี', '.Project/Decisions.md · สร้างเมื่อยังไม่มี', 'backups/ และกฎการไม่ติดตาม /backups/ · ต้องมี', 'ไฟล์เดิมหรือพาธข้อมูลสำรองที่ถูกติดตาม · บล็อกแผน'] }
    }
  };
  var HISTORY_FIXTURES = [
    { id: 'quota-policy-12', revision: 12, title: { en: 'Quota policy saved · rev 12', th: 'บันทึกนโยบายโควตา · ครั้งที่ 12' }, resource: 'quota-policy.json', kind: 'history', month: '2026-12', project: 'atlas', bot: 'all', at: { en: '06 Dec 2026, 08:40 ICT', th: '6 ธ.ค. 2026, 08:40 ICT' }, before: 'highFiveHour: 55', after: 'highFiveHour: 50' },
    { id: 'atlas-report', title: { en: 'Atlas pilot · recovery report', th: 'โครงการนำร่อง Atlas · รายงานการกู้คืน' }, resource: 'archive/report', kind: 'report', month: '2026-12', project: 'atlas', bot: 'iris', at: { en: '06 Dec 2026', th: '6 ธ.ค. 2026' }, item: 3107, body: { en: 'Recovery confirmed using the Atlas review profile and a staged backup.', th: 'ยืนยันการกู้คืนด้วยโปรไฟล์ Atlas review และข้อมูลสำรองที่จัดเตรียมไว้' } },
    { id: 'project-profile-4', revision: 4, title: { en: 'Project profile linked · rev 4', th: 'เชื่อมโปรไฟล์โปรเจกต์ · ครั้งที่ 4' }, resource: 'project-bindings.json', kind: 'history', month: '2026-12', project: 'atlas', bot: 'all', at: { en: '05 Dec 2026, 14:15 ICT', th: '5 ธ.ค. 2026, 14:15 ICT' }, before: 'profile: Balanced', after: 'profile: Atlas review' }
  ];

  function filterHistoryFixtures(query, month, project, bot, view, records) {
    var needle = String(query == null ? '' : query).trim().toLocaleLowerCase();
    var source = Array.isArray(records) ? records : HISTORY_FIXTURES;
    return source.filter(function (record) {
      if (view === 'report' && record.kind !== 'report') return false;
      if (month && month !== 'all' && record.month !== month) return false;
      if (project && project !== 'all' && record.project !== project) return false;
      if (bot && bot !== 'all' && record.bot !== bot) return false;
      var title = record.title && (record.title.en || record.title.th) ? (record.title.en + ' ' + record.title.th) : '';
      var body = record.body ? (record.body.en || '') + ' ' + (record.body.th || '') : '';
      var haystack = title + ' ' + record.resource + ' ' + body;
      return !needle || haystack.toLocaleLowerCase().indexOf(needle) !== -1;
    }).map(function (record) { return record.id; });
  }

  function normalizeHelpVersion(value) {
    if (typeof value !== 'string') return '';
    var trimmed = value.trim();
    return HELP_VERSION_PATTERN.test(trimmed) ? trimmed : '';
  }

  function helpDraftVersion(value, lang) {
    return normalizeHelpVersion(value) || HELP_VERSION_FALLBACKS[normalizeLang(lang)];
  }

  function helpVersionLabel(lang, value) {
    var version = normalizeHelpVersion(value);
    if (version) return version;
    return normalizeLang(lang) === 'th' ? 'ไม่ทราบเวอร์ชัน' : 'Unknown version';
  }

  function buildHelpDraft(fields, options) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
        Object.keys(fields).some(function (key) { return ['appVersion', 'routeSymptom', 'environment'].indexOf(key) === -1; }) ||
        ['appVersion', 'routeSymptom', 'environment'].some(function (key) { return typeof fields[key] !== 'boolean'; })) {
      return { ok: false, reason: 'invalid-fields' };
    }
    var opts = isPlainObject(options) ? options : {};
    var language = normalizeLang(opts.lang);
    var copy = HELP_ISSUE_COPY[language];
    var version = helpDraftVersion(opts.appVersion, language);
    var lines = [copy.title];
    if (fields.appVersion) lines.push(copy.versionLabel + version);
    if (fields.routeSymptom) {
      lines.push(copy.page);
      lines.push(copy.observed);
      lines.push(copy.expected);
    }
    if (fields.environment) lines.push(copy.environment);
    var payload = { title: copy.title, body: lines.join('\n') };
    return validateHelpDraft(payload) ? { ok: true, payload: payload } : { ok: false, reason: 'unsafe-payload' };
  }

  function utf8ByteLength(value) {
    var text = String(value);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
    return unescape(encodeURIComponent(text)).length;
  }

  function measureHelpIssueUrl(url) {
    if (typeof url !== 'string') return { ok: false, reason: 'invalid-url' };
    var parsed;
    try { parsed = new URL(url); } catch (_) { return { ok: false, reason: 'invalid-url' }; }
    if (parsed.origin !== 'https://github.com' || parsed.port !== '' ||
        parsed.pathname !== '/4ek-1/orca-agentic-bot-console/issues/new' ||
        parsed.username || parsed.password || parsed.hash || url !== parsed.href) return { ok: false, reason: 'unexpected-destination' };
    var queryMatch = /^\?title=([^&]*)&body=([^&]*)$/.exec(parsed.search);
    if (!queryMatch ||
        encodeURIComponent(parsed.searchParams.get('title')) !== queryMatch[1] ||
        encodeURIComponent(parsed.searchParams.get('body')) !== queryMatch[2]) {
      return { ok: false, reason: 'unexpected-query' };
    }
    var urlBytes = utf8ByteLength(url);
    return {
      ok: true,
      urlBytes: urlBytes,
      maxBytes: HELP_ISSUE_URL_MAX_BYTES,
      withinLimit: urlBytes <= HELP_ISSUE_URL_MAX_BYTES,
      fallback: urlBytes > HELP_ISSUE_URL_MAX_BYTES ? ['copy-redacted-draft', 'open-blank-issue'] : []
    };
  }

  function buildHelpIssuePreview(payload) {
    if (!validateHelpDraft(payload)) return { ok: false, reason: 'invalid-payload' };
    var url = HELP_ISSUE_ENDPOINT + '?title=' + encodeURIComponent(payload.title) + '&body=' + encodeURIComponent(payload.body);
    var measured = measureHelpIssueUrl(url);
    if (!measured.ok) return measured;
    return {
      ok: true,
      endpoint: HELP_ISSUE_ENDPOINT,
      url: url,
      urlBytes: measured.urlBytes,
      withinLimit: measured.withinLimit,
      maxBytes: measured.maxBytes,
      blankIssueUrl: HELP_ISSUE_ENDPOINT,
      fallback: measured.fallback
    };
  }

  function helpIssuePreviewView(issuePreview, lang) {
    var th = normalizeLang(lang) === 'th';
    var validPreview = issuePreview && issuePreview.ok === true ? issuePreview : null;
    return {
      preview: validPreview,
      url: validPreview ? validPreview.url : '',
      bytesText: validPreview
        ? (th ? 'ขนาด UTF-8 หลังเข้ารหัส: ' + validPreview.urlBytes + ' / ' + validPreview.maxBytes + ' ไบต์' :
          'UTF-8 bytes after encoding: ' + validPreview.urlBytes + ' / ' + validPreview.maxBytes)
        : (th ? 'URL ไม่ผ่านการตรวจสอบ' : 'URL validation failed'),
      fallbackHidden: !validPreview || validPreview.withinLimit
    };
  }

  function validateHelpDraft(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        typeof payload.title !== 'string' || typeof payload.body !== 'string' ||
        payload.title.length > 100 || payload.body.length > 1200 || /[\u0000-\u001f\u007f]/.test(payload.body.replace(/\n/g, ''))) return false;
    var language = payload.title === HELP_ISSUE_COPY.en.title ? 'en' : (payload.title === HELP_ISSUE_COPY.th.title ? 'th' : '');
    if (!language) return false;
    var forbidden = /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:[A-Z]:\\|\\\\|\/Users\/|\/home\/|\/workspace\/|C:\\Users\\)|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[A-F0-9]{32,}\b|https?:\/\/|(?:token|secret|password)\s*[:=])/i;
    if (forbidden.test(payload.title) || forbidden.test(payload.body)) return false;
    var copy = HELP_ISSUE_COPY[language];
    var lines = payload.body.split('\n');
    if (lines[0] !== payload.title) return false;
    var allowed = [copy.page, copy.observed, copy.expected, copy.environment];
    for (var i = 1; i < lines.length; i += 1) {
      var line = lines[i];
      if (allowed.indexOf(line) !== -1) continue;
      if (line.indexOf(copy.versionLabel) === 0) {
        var versionValue = line.slice(copy.versionLabel.length);
        if (normalizeHelpVersion(versionValue) || versionValue === HELP_VERSION_FALLBACKS[language]) continue;
      }
      return false;
    }
    return true;
  }

  // Palette entries mirror the accepted R2 mock: settings sections plus tools.
  var PALETTE = [
    { id: 'general', labelKey: 'general', page: 'settings', tab: 'settings', keywords: { en: ['general', 'settings'], th: ['ทั่วไป', 'ตั้งค่า'] } },
    { id: 'language-theme', labelKey: 'languageTheme', page: 'settings', tab: 'settings', keywords: { en: ['language', 'theme', 'dark', 'light', 'thai', 'english'], th: ['ภาษา', 'ธีม', 'มืด', 'สว่าง', 'ไทย', 'อังกฤษ'] } },
    { id: 'models-quota', labelKey: 'modelsQuota', page: 'settings', tab: 'settings', keywords: { en: ['models', 'quota', 'provider'], th: ['โมเดล', 'โควตา', 'ผู้ให้บริการ'] } },
    { id: 'backup', labelKey: 'backup', page: 'settings', tab: 'settings', keywords: { en: ['backup', 'restore'], th: ['สำรอง', 'กู้คืน'] } },
    { id: 'notifications', labelKey: 'notifications', page: 'settings', tab: 'settings', keywords: { en: ['notifications', 'alerts'], th: ['แจ้งเตือน'] } },
    { id: 'advanced', labelKey: 'advanced', page: 'settings', tab: 'settings', keywords: { en: ['advanced', 'access'], th: ['ขั้นสูง', 'เข้าถึง'] } },
    { id: 'check-quota', labelKey: 'checkQuota', page: 'tools', tab: 'profile', groupKey: 'toolsGroup', keywords: { en: ['quota', 'check', 'tools'], th: ['โควตา', 'ตรวจ', 'เครื่องมือ'] } }
  ];

  var STATUSES = ['ready', 'unknown', 'mismatch', 'stop', 'verified', 'overdue', 'failed', 'working', 'waiting'];
  var FIXTURE_STATES = ['ready', 'empty', 'offline'];

  function normalizeLang(value) {
    return value === 'th' ? 'th' : 'en';
  }

  function parseLanguagePreference(value) {
    return value === 'th' ? 'th' : 'en';
  }

  function readSharedLanguage(win) {
    var primary = readStorage(win, LANG_STORAGE_KEY);
    if (primary === 'en' || primary === 'th') return primary;
    var legacy = readStorage(win, LEGACY_LANG_STORAGE_KEY);
    if (legacy === 'en' || legacy === 'th') return legacy;
    return DEFAULT_LANGUAGE;
  }

  function parseThemePreference(value) {
    return Object.prototype.hasOwnProperty.call(THEME_CYCLE, value) ? value : 'system';
  }

  function nextTheme(value) {
    return THEME_CYCLE[parseThemePreference(value)];
  }

  function resolveTheme(preference, systemPrefersDark) {
    var pref = parseThemePreference(preference);
    if (pref === 'system') return systemPrefersDark ? 'dark' : 'light';
    return pref;
  }

  function t(lang, key, vars) {
    var table = I18N[normalizeLang(lang)];
    var text = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : I18N.en[key];
    if (typeof text !== 'string') return key;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isBilingual(value) {
    return isPlainObject(value) && isNonEmptyString(value.en) && isNonEmptyString(value.th);
  }

  // Fixtures are synthetic preview data. Reject network references, e-mail
  // addresses, backslash paths and IP literals so a real reading can never be
  // pasted into the preview file unnoticed.
  function isSyntheticText(value) {
    if (typeof value !== 'string') return false;
    if (/https?:\/\//i.test(value)) return false;
    if (/@/.test(value)) return false;
    if (/\\/.test(value)) return false;
    if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(value)) return false;
    return true;
  }

  function isBilingualSynthetic(value) {
    return isBilingual(value) && isSyntheticText(value.en) && isSyntheticText(value.th);
  }

  function validateHomeFixture(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'fixture-shape' };
    if (raw.schemaVersion !== 1) return { ok: false, reason: 'fixture-schema' };
    if (raw.synthetic !== true) return { ok: false, reason: 'fixture-not-synthetic' };
    if (!isNonEmptyString(raw.generatedAt) || Number.isNaN(Date.parse(raw.generatedAt))) {
      return { ok: false, reason: 'fixture-generated-at' };
    }
    if (FIXTURE_STATES.indexOf(raw.state) === -1) return { ok: false, reason: 'fixture-state' };
    if (!isPlainObject(raw.source)) return { ok: false, reason: 'fixture-source' };
    if (!isNonEmptyString(raw.source.label) || !isSyntheticText(raw.source.label)) {
      return { ok: false, reason: 'fixture-source-label' };
    }
    if (!isNonEmptyString(raw.source.checkedAt) || !isSyntheticText(raw.source.checkedAt)) {
      return { ok: false, reason: 'fixture-source-checked-at' };
    }
    if (typeof raw.source.offline !== 'boolean') return { ok: false, reason: 'fixture-source-offline' };

    if (!Array.isArray(raw.needsYou)) return { ok: false, reason: 'fixture-needs-you' };
    if (raw.state === 'empty' && raw.needsYou.length !== 0) {
      return { ok: false, reason: 'fixture-empty-has-items' };
    }
    for (var i = 0; i < raw.needsYou.length; i += 1) {
      var item = raw.needsYou[i];
      if (!isPlainObject(item)) return { ok: false, reason: 'item-shape' };
      if (!Number.isInteger(item.itemNumber) || item.itemNumber < 1 || item.itemNumber > 999999) {
        return { ok: false, reason: 'item-number' };
      }
      if (!isNonEmptyString(item.project) || !isSyntheticText(item.project)) {
        return { ok: false, reason: 'item-project' };
      }
      if (!isBilingualSynthetic(item.title)) return { ok: false, reason: 'item-title' };
      if (!isBilingualSynthetic(item.question)) return { ok: false, reason: 'item-question' };
      if (!isPlainObject(item.options) || !Array.isArray(item.options.en) || !Array.isArray(item.options.th)) {
        return { ok: false, reason: 'item-options' };
      }
      if (item.options.en.length !== item.options.th.length || item.options.en.length === 0) {
        return { ok: false, reason: 'item-options-length' };
      }
      for (var j = 0; j < item.options.en.length; j += 1) {
        if (!isNonEmptyString(item.options.en[j]) || !isNonEmptyString(item.options.th[j])) {
          return { ok: false, reason: 'item-option' };
        }
        if (!isSyntheticText(item.options.en[j]) || !isSyntheticText(item.options.th[j])) {
          return { ok: false, reason: 'item-option-synthetic' };
        }
      }
      if (item.status !== 'needs-you') return { ok: false, reason: 'item-status' };
    }

    if (!Array.isArray(raw.quota)) return { ok: false, reason: 'fixture-quota' };
    for (var q = 0; q < raw.quota.length; q += 1) {
      var unit = raw.quota[q];
      if (!isPlainObject(unit)) return { ok: false, reason: 'quota-shape' };
      if (!isNonEmptyString(unit.provider) || !isSyntheticText(unit.provider)) {
        return { ok: false, reason: 'quota-provider' };
      }
      if (STATUSES.indexOf(unit.status) === -1) return { ok: false, reason: 'quota-status' };
      if (!isBilingualSynthetic(unit.label)) return { ok: false, reason: 'quota-label' };
      if (!isBilingualSynthetic(unit.detail)) return { ok: false, reason: 'quota-detail' };
      if (unit.progress === null || unit.progress === undefined) {
        unit.progress = null;
      } else if (!isPlainObject(unit.progress) ||
        !Number.isFinite(unit.progress.value) || !Number.isFinite(unit.progress.max) ||
        unit.progress.max <= 0 || unit.progress.value < 0 || unit.progress.value > unit.progress.max) {
        return { ok: false, reason: 'quota-progress' };
      }
    }

    if (!Array.isArray(raw.bots)) return { ok: false, reason: 'fixture-bots' };
    for (var b = 0; b < raw.bots.length; b += 1) {
      var bot = raw.bots[b];
      if (!isPlainObject(bot)) return { ok: false, reason: 'bot-shape' };
      if (!isNonEmptyString(bot.name) || !isSyntheticText(bot.name)) return { ok: false, reason: 'bot-name' };
      if (STATUSES.indexOf(bot.status) === -1) return { ok: false, reason: 'bot-status' };
      if (!isBilingualSynthetic(bot.label)) return { ok: false, reason: 'bot-label' };
    }

    if (raw.backup !== null) {
      if (!isPlainObject(raw.backup)) return { ok: false, reason: 'backup-shape' };
      if (!isBilingualSynthetic(raw.backup.name)) return { ok: false, reason: 'backup-name' };
      if (STATUSES.indexOf(raw.backup.status) === -1) return { ok: false, reason: 'backup-status' };
      if (!isBilingualSynthetic(raw.backup.label)) return { ok: false, reason: 'backup-label' };
      if (!isBilingualSynthetic(raw.backup.detail)) return { ok: false, reason: 'backup-detail' };
    }

    return { ok: true, value: raw };
  }

  function formatItemNumber(value) {
    var number = typeof value === 'number' ? value : Number(String(value == null ? '' : value).replace(/^#/, ''));
    if (!Number.isInteger(number) || number < 1 || number > 999999) return '';
    return '#' + number;
  }

  function emitGenericNotificationPreview(type, resourceId, transitionId, seen, lang) {
    var preview = GENERIC_NOTIFICATION_PREVIEWS[type];
    var validToken = function (value) { return typeof value === 'string' && /^[a-z0-9-]{1,40}$/.test(value); };
    if (!preview || !validToken(resourceId) || !validToken(transitionId) || !seen || typeof seen !== 'object') return null;
    var key = type + ':' + resourceId + ':' + transitionId;
    if (seen instanceof Set) {
      if (seen.has(key)) return null;
      seen.add(key);
    } else {
      if (Object.prototype.hasOwnProperty.call(seen, key)) return null;
      seen[key] = true;
    }
    var language = normalizeLang(lang);
    return { title: preview[language].title, body: preview[language].body };
  }

  function actionPolicy() {
    return {
      openInOrca: { externalNavigation: false, itemDeepLink: false, mode: 'manual-guidance' },
      copyItemNumber: { enabled: true, clipboard: true, textareaFallback: true },
      answerInApp: { enabled: false, reason: 'coming-soon', writes: false }
    };
  }

  function buildHomeModel(fixture, lang) {
    var language = normalizeLang(lang);
    var stale = fixture.state === 'offline' || fixture.source.offline === true;
    var policy = actionPolicy();
    var model = {
      state: fixture.state,
      language: language,
      stale: stale,
      checkedTime: fixture.source.checkedAt,
      checkedText: t(language, stale ? 'offlineChecked' : 'checked', { time: fixture.source.checkedAt }),
      homeLabel: t(language, 'navHome'),
      previewLabel: t(language, 'preview'),
      fixtureNote: t(language, 'fixtureNote'),
      countText: t(language, 'itemsReadOnly', { count: fixture.needsYou.length }),
      needsYouLabel: t(language, 'needsYou'),
      quotaLabel: t(language, 'providerQuota'),
      usageLabel: t(language, 'usageByAccount'),
      botsLabel: t(language, 'botStatus'),
      backupLabel: t(language, 'latestBackup'),
      optionsLabel: t(language, 'options'),
      emptyText: t(language, 'emptyNeedsYou'),
      sourceText: t(language, 'source', { time: fixture.source.checkedAt }),
      backupActionLabel: t(language, 'backupSettings'),
      items: [],
      quota: [],
      bots: [],
      backup: null,
      policy: policy
    };
    for (var i = 0; i < fixture.needsYou.length; i += 1) {
      var item = fixture.needsYou[i];
      model.items.push({
        itemNumber: item.itemNumber,
        reference: formatItemNumber(item.itemNumber),
        project: item.project,
        title: item.title[language],
        question: item.question[language],
        options: item.options[language].slice(),
        openLabel: t(language, 'openInOrca'),
        copyLabel: t(language, 'copyItemNumber'),
        answerLabel: t(language, 'answerInAppComingSoon'),
        answerReason: t(language, 'answerUnavailable'),
        answerDisabled: policy.answerInApp.enabled === false
      });
    }
    for (var q = 0; q < fixture.quota.length; q += 1) {
      var unit = fixture.quota[q];
      model.quota.push({
        provider: unit.provider,
        status: unit.status,
        label: unit.label[language],
        detail: unit.detail[language],
        progress: unit.progress ? { value: unit.progress.value, max: unit.progress.max } : null
      });
    }
    for (var b = 0; b < fixture.bots.length; b += 1) {
      model.bots.push({
        name: fixture.bots[b].name,
        status: fixture.bots[b].status,
        label: fixture.bots[b].label[language]
      });
    }
    if (fixture.backup) {
      model.backup = {
        name: fixture.backup.name[language],
        status: fixture.backup.status,
        label: fixture.backup.label[language],
        detail: fixture.backup.detail[language]
      };
    }
    return model;
  }

  function createHomeView(raw, lang) {
    var checked = validateHomeFixture(raw);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    return { ok: true, model: buildHomeModel(checked.value, lang) };
  }

  // ------------------------------------------------- live read-only snapshot
  // The backend read-only snapshot is a separate, non-synthetic contract. It is
  // normalized here into the same render models the fixture surfaces use, so the
  // shell never trusts a shape it did not validate and never exposes writes.
  function liveText(value, lang) {
    var language = normalizeLang(lang);
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && isFinite(value)) return String(value);
    if (isPlainObject(value)) {
      if (typeof value[language] === 'string') return value[language];
      if (typeof value.en === 'string') return value.en;
      if (typeof value.th === 'string') return value.th;
    }
    return '';
  }

  function livePair(value, fallback) {
    var base = typeof fallback === 'string' ? fallback : '';
    if (isPlainObject(value)) {
      var en = liveText(value, 'en') || base;
      var th = liveText(value, 'th') || en;
      return { en: en, th: th };
    }
    var text = liveText(value, 'en') || base;
    return { en: text, th: text };
  }

  function liveList(value, keys) {
    if (Array.isArray(value)) return value;
    if (isPlainObject(value)) {
      for (var i = 0; i < keys.length; i += 1) {
        if (Array.isArray(value[keys[i]])) return value[keys[i]];
      }
    }
    return [];
  }

  function liveTimeText(value) {
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (!text) return '';
    // ISO values are shown as the date and minute without inventing a zone.
    var iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(text);
    return iso ? iso[1] + ' ' + iso[2] : text;
  }

  function liveStatus(value, fallback) {
    return STATUSES.indexOf(value) !== -1 ? value : (fallback || 'unknown');
  }

  // Live snapshot status tokens and fixed server labels are English-only on the
  // wire. Localize them for the current UI language without changing the API.
  var LIVE_STATUS_LABELS = {
    ready: { en: 'Ready', th: 'พร้อม' },
    unknown: { en: 'Unknown', th: 'ไม่ทราบ' },
    mismatch: { en: 'Mismatch', th: 'ไม่ตรงกัน' },
    stop: { en: 'Stop', th: 'หยุด' },
    verified: { en: 'Verified', th: 'ยืนยันแล้ว' },
    overdue: { en: 'Overdue', th: 'เกินกำหนด' },
    failed: { en: 'Failed', th: 'ล้มเหลว' },
    working: { en: 'Working', th: 'กำลังทำงาน' },
    waiting: { en: 'Waiting', th: 'กำลังรอ' },
    'high usage': { en: 'High usage', th: 'ใช้งานสูง' },
    'reserve reached': { en: 'Reserve reached', th: 'ถึงเกณฑ์สำรอง' },
    'stop reached': { en: 'Stop reached', th: 'ถึงเกณฑ์หยุด' },
    unreadable: { en: 'Unreadable', th: 'อ่านไม่ได้' }
  };
  var LIVE_QUOTA_DETAIL_PATTERN = /^5h (.*) · 7d (.*) · 30d (.*)$/;
  var LIVE_BACKUP_UNAVAILABLE_DETAIL = 'Local backup status is not exposed by the read-only snapshot.';

  function liveStatusLabel(value, lang) {
    if (typeof value !== 'string') return '';
    var key = value.trim().toLowerCase();
    if (!key || !hasOwn(LIVE_STATUS_LABELS, key)) return '';
    return LIVE_STATUS_LABELS[key][normalizeLang(lang)];
  }

  function liveStatusPair(value, status, lang) {
    var language = normalizeLang(lang);
    if (isPlainObject(value) && (typeof value.en === 'string' || typeof value.th === 'string')) {
      var en = liveText(value, 'en') || liveStatusLabel(status, 'en') || status;
      var th = liveText(value, 'th') || liveStatusLabel(status, 'th') || en;
      return { en: en, th: th };
    }
    if (typeof value === 'string' && value.trim()) {
      var mappedEn = liveStatusLabel(value, 'en') || value;
      var mappedTh = liveStatusLabel(value, 'th') || mappedEn;
      return { en: mappedEn, th: mappedTh };
    }
    var fallbackEn = liveStatusLabel(status, 'en') || status;
    var fallbackTh = liveStatusLabel(status, 'th') || fallbackEn;
    return { en: fallbackEn, th: fallbackTh };
  }

  function liveStatusText(value, status, lang) {
    var pair = liveStatusPair(value, status, lang);
    return pair[normalizeLang(lang)];
  }

  function localizeLiveQuotaDetail(detail, lang) {
    if (typeof detail !== 'string' || normalizeLang(lang) !== 'th') return detail;
    return LIVE_QUOTA_DETAIL_PATTERN.test(detail)
      ? detail.replace(LIVE_QUOTA_DETAIL_PATTERN, '5 ชม. $1 · 7 วัน $2 · 30 วัน $3')
      : detail;
  }

  function localizeLiveBackupDetail(detail, lang) {
    if (typeof detail !== 'string' || normalizeLang(lang) !== 'th') return detail;
    return detail.trim() === LIVE_BACKUP_UNAVAILABLE_DETAIL
      ? 'สถานะข้อมูลสำรองในเครื่องไม่ได้แสดงในภาพรวมอ่านอย่างเดียว'
      : detail;
  }

  function normalizeLiveNeeds(list, language) {
    var items = [];
    liveList(list, ['needsYou', 'items']).slice(0, LIVE_ITEMS_LIMIT).forEach(function (item) {
      if (!isPlainObject(item)) return;
      var rawNumber = item.itemNumber != null ? item.itemNumber : item.number;
      var number = Number(String(rawNumber == null ? '' : rawNumber).replace(/^#/, ''));
      if (!Number.isInteger(number) || number < 1 || number > 999999) return;
      var options = item.options != null ? item.options : item.choices;
      var labels = [];
      if (Array.isArray(options)) labels = options.map(function (option) { return liveText(option, language); });
      else if (isPlainObject(options)) {
        var selected = Array.isArray(options[language]) ? options[language] : (Array.isArray(options.en) ? options.en : []);
        labels = selected.map(function (option) { return liveText(option, language); });
      }
      labels = labels.filter(function (label) { return label !== ''; });
      items.push({
        itemNumber: number,
        reference: formatItemNumber(number),
        project: liveText(item.project, language) || liveText(item.projectId, language) || '',
        title: liveText(item.title, language) || liveText(item.summary, language) || t(language, 'needsYou'),
        question: liveText(item.question, language) || liveText(item.body, language) || '',
        options: labels,
        openLabel: t(language, 'openInOrca'),
        copyLabel: t(language, 'copyItemNumber'),
        answerLabel: t(language, 'answerInAppComingSoon'),
        answerReason: t(language, 'answerUnavailable'),
        answerDisabled: true
      });
    });
    return items;
  }

  function normalizeLiveQuota(list, language) {
    var lang = normalizeLang(language);
    return liveList(list, ['quota', 'units']).slice(0, 30).map(function (unit) {
      if (!isPlainObject(unit)) return null;
      var status = liveStatus(unit.status);
      var usageStatus = typeof unit.usageStatus === 'string' ? unit.usageStatus : status;
      var rawLabel = liveText(unit.label, language) || liveText(unit.statusLabel, language);
      var label = liveStatusText(rawLabel, usageStatus, lang) || rawLabel;
      if (!label) label = liveStatusText('', usageStatus, lang) || liveStatusText('', status, lang) || status;
      var detail = liveText(unit.detail, language) || liveText(unit.summary, language) || '';
      var progress = unit.progress;
      if (isPlainObject(progress) && Number.isFinite(progress.value) && Number.isFinite(progress.max) && progress.max > 0 &&
          progress.value >= 0 && progress.value <= progress.max) {
        progress = { value: progress.value, max: progress.max };
      } else progress = null;
      var provider = liveText(unit.provider, language) || liveText(unit.id, language) || '';
      if (lang === 'th' && provider.trim().toLowerCase() === 'default') provider = 'ค่าเริ่มต้น';
      return {
        provider: provider,
        status: status,
        label: label,
        detail: localizeLiveQuotaDetail(detail, lang),
        progress: progress
      };
    }).filter(Boolean);
  }

  function normalizeLiveBotCards(list, language) {
    var lang = normalizeLang(language);
    return liveList(list, ['bots', 'items']).slice(0, 40).map(function (bot, index) {
      if (!isPlainObject(bot)) return null;
      var status = liveStatus(bot.status, 'unknown');
      var name = liveText(bot.name, language) || liveText(bot.title, language) || ('Bot ' + (index + 1));
      return {
        id: liveText(bot.id, language) || ('bot-' + index),
        localId: liveText(bot.localId, language) || liveText(bot.id, language) || ('bot-' + index),
        title: name,
        status: liveStatusPair(bot.statusLabel != null ? bot.statusLabel : bot.label, status, lang),
        kind: botStatusKind(status),
        profile: livePair(bot.profile, liveText(bot.profileId, language) || '—'),
        detail: livePair(bot.detail, liveText(bot.summary, language) || ''),
        rows: Array.isArray(bot.rows) ? bot.rows : []
      };
    }).filter(Boolean);
  }

  function botStatusKind(status) {
    if (status === 'working' || status === 'verified') return 'success';
    if (status === 'waiting' || status === 'overdue' || status === 'mismatch') return 'warning';
    if (status === 'stop' || status === 'failed') return 'danger';
    return 'unknown';
  }

  function normalizeLiveBackup(value, language) {
    if (!isPlainObject(value)) return null;
    var lang = normalizeLang(language);
    var status = liveStatus(value.status, 'verified');
    var rawLabel = liveText(value.label, language);
    var label = liveStatusText(rawLabel, status, lang) || rawLabel;
    if (!label) label = liveStatusText('', status, lang) || status;
    var detail = liveText(value.detail, language) || '';
    return {
      name: liveText(value.name, language) || '',
      status: status,
      label: label,
      detail: localizeLiveBackupDetail(detail, lang)
    };
  }

  function normalizeQuotaPolicySummary(raw) {
    if (!isPlainObject(raw) || typeof raw.reserveForMode !== 'string') return null;
    function percent(value) {
      return typeof value === 'number' && isFinite(value) && value >= 0 && value <= 100 ? value : null;
    }
    var reserve = isPlainObject(raw.reserve) ? raw.reserve : {};
    var stop = isPlainObject(raw.stop) ? raw.stop : {};
    return {
      reserveForMode: raw.reserveForMode,
      reserve: { fiveHour: percent(reserve.fiveHour), weekly: percent(reserve.weekly) },
      stop: { fiveHour: percent(stop.fiveHour), weekly: percent(stop.weekly), monthly: percent(stop.monthly) },
      highFiveHour: percent(raw.highFiveHour),
      corrupt: raw.corrupt === true,
      error: typeof raw.error === 'string' ? raw.error : ''
    };
  }

  function buildLiveHomeModel(snapshot, lang, stale) {
    var language = normalizeLang(lang);
    var home = isPlainObject(snapshot.home) ? snapshot.home : {};
    var checkedAt = liveTimeText(home.checkedAt || home.updatedAt || snapshot.observedAt || (home.source && home.source.checkedAt));
    if (!checkedAt) checkedAt = liveTimeText(new Date().toISOString());
    var model = {
      state: 'ready',
      language: language,
      stale: !!stale,
      live: true,
      checkedTime: checkedAt,
      checkedText: t(language, stale ? 'offlineChecked' : 'liveChecked', { time: checkedAt }),
      homeLabel: t(language, 'navHome'),
      previewLabel: t(language, 'preview'),
      fixtureNote: t(language, 'liveNote'),
      liveNote: t(language, 'liveNote'),
      countText: '',
      needsYouLabel: t(language, 'needsYou'),
      activeProfileLabel: t(language, 'activeProfile'),
      activeProfileName: isPlainObject(home.activeProfile) ? liveText(home.activeProfile.name, language) : '',
      quotaLabel: t(language, 'providerQuota'),
      usageLabel: t(language, 'usageByAccount'),
      botsLabel: t(language, 'botStatus'),
      backupLabel: t(language, 'latestBackup'),
      optionsLabel: t(language, 'options'),
      emptyText: t(language, 'emptyNeedsYou'),
      sourceText: t(language, 'liveSource', { time: checkedAt }),
      backupActionLabel: t(language, 'backupSettings'),
      items: normalizeLiveNeeds(home.needsYou != null ? home.needsYou : home.items, language),
      quota: normalizeLiveQuota(home.quota, language),
      bots: (normalizeLiveBotCards(home.bots, language)).map(function (bot) {
        return { name: bot.title, status: bot.kind === 'success' ? 'working' : (bot.kind === 'warning' ? 'waiting' : 'unknown'), label: bot.status[language] };
      }),
      backup: normalizeLiveBackup(home.backup, language),
      policy: actionPolicy()
    };
    model.countText = t(language, 'itemsReadOnly', { count: model.items.length });
    var policySummary = normalizeQuotaPolicySummary(snapshot.quotaPolicy);
    if (policySummary && policySummary.corrupt) {
      model.policyWarning = language === 'th'
        ? 'ไฟล์นโยบายโควตาเสียหายหรืออ่านไม่ได้ — ระบบใช้ค่าที่ปลอดภัยที่สุด (ไม่เปิดสิทธิ์เพิ่ม) จนกว่าจะกู้คืน'
        : 'The quota policy file is corrupt or unreadable — the safest thresholds are used (no permissions widened) until it is recovered.';
    }
    if (home.state === 'empty' || (!model.items.length && home.state === 'empty')) model.state = 'empty';
    return model;
  }

  function normalizeLiveProjects(value, lang) {
    var language = normalizeLang(lang);
    return liveList(value, ['projects', 'items']).slice(0, 50).map(function (project, index) {
      if (!isPlainObject(project)) return null;
      var id = liveText(project.id, language) || liveText(project.projectId, language) || ('project-' + index);
      var title = liveText(project.title, language) || liveText(project.name, language) || id;
      var profile = liveText(project.effectiveProfile, language) || liveText(project.profile, language) ||
        liveText(project.profileId, language) || '—';
      var skills = project.skillCount != null && isFinite(Number(project.skillCount))
        ? String(Number(project.skillCount))
        : (liveText(project.skills, language) || '—');
      var context = liveText(project.context, language) || liveText(project.contextStatus, language) || '—';
      var openItems = liveList(project.openItems != null ? project.openItems : project.items, ['items']).slice(0, 20).map(function (item) {
        if (!isPlainObject(item)) return null;
        var number = Number(item.itemNumber != null ? item.itemNumber : item.number);
        return {
          reference: Number.isInteger(number) ? formatItemNumber(number) : '',
          title: livePair(item.title, liveText(item.summary, language) || ''),
          status: liveStatus(item.status, 'waiting')
        };
      }).filter(Boolean);
      var workspaces = liveList(project.workspaces, ['workspaces', 'items']).slice(0, 20).map(function (workspace) {
        if (isPlainObject(workspace)) {
          return { name: liveText(workspace.name, language) || liveText(workspace.path, language) || '', kind: liveText(workspace.kind, language) || 'worktree' };
        }
        return { name: liveText(workspace, language), kind: 'worktree' };
      });
      var pr = isPlainObject(project.pullRequest) ? project.pullRequest : (isPlainObject(project.pr) ? project.pr : null);
      return {
        id: id,
        title: title,
        live: true,
        detail: livePair(project.detail, liveText(project.path, language) || 'Orca · local workspace'),
        rows: [
          livePair('Effective profile · ' + profile),
          livePair('Project skills · ' + skills + (skills === '—' ? '' : ' indexed')),
          livePair('Context.md · ' + context)
        ],
        openItems: openItems,
        workspaces: workspaces,
        pr: pr ? { label: liveText(pr.title, language) || liveText(pr.label, language) || '', status: liveText(pr.status, language) || '' } : null
      };
    }).filter(Boolean);
  }

  function normalizeLiveHistory(value, lang) {
    var language = normalizeLang(lang);
    return liveList(value, ['history', 'records', 'items']).slice(0, 100).map(function (record, index) {
      if (!isPlainObject(record)) return null;
      var kind = record.kind === 'report' ? 'report' : 'history';
      var at = record.at || record.observedAt || record.savedAt || record.createdAt || '';
      return {
        id: liveText(record.id, language) || ('history-' + index),
        revision: Number.isInteger(record.revision) ? record.revision : null,
        title: livePair(record.title, liveText(record.summary, language) || liveText(record.resource, language) || ''),
        resource: liveText(record.resource, language) || '',
        kind: kind,
        month: liveText(record.month, language) || '',
        project: liveText(record.project, language) || '',
        bot: liveText(record.bot, language) || 'all',
        at: livePair(at, ''),
        before: liveText(record.before, language) || '',
        after: liveText(record.after, language) || '',
        item: Number.isInteger(record.item) ? record.item : (Number.isInteger(record.itemNumber) ? record.itemNumber : null),
        body: livePair(record.body, liveText(record.summary, language) || '')
      };
    }).filter(Boolean);
  }

  function createLiveSnapshotView(raw, lang, stale) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'snapshot-shape' };
    if (raw.schemaVersion !== 1) return { ok: false, reason: 'snapshot-schema' };
    if (!Number.isInteger(raw.revision) || raw.revision < 0) return { ok: false, reason: 'snapshot-revision' };
    if (raw.source !== 'live-read-only') return { ok: false, reason: 'snapshot-source' };
    return {
      ok: true,
      revision: raw.revision,
      observedAt: typeof raw.observedAt === 'string' ? raw.observedAt : '',
      home: buildLiveHomeModel(raw, lang, stale),
      projects: normalizeLiveProjects(raw.projects, lang),
      bots: normalizeLiveBotCards(raw.bots, lang),
      history: normalizeLiveHistory(raw.history, lang),
      remoteAccessSummary: isPlainObject(raw.remoteAccessSummary) ? raw.remoteAccessSummary : null,
      quotaPolicy: normalizeQuotaPolicySummary(raw.quotaPolicy)
    };
  }

  function liveStaleNotice(lang, checkedTime) {
    var language = normalizeLang(lang);
    return '<div class="oabc-notice oabc-notice-warning" role="status"><strong>' +
      escapeHtml(t(language, 'staleTitle', { time: checkedTime || '' })) + '</strong><p>' +
      escapeHtml(t(language, 'liveStaleNote')) + '</p></div>';
  }

  function shouldApplyRevision(current, next) {
    return Number.isInteger(next) && next >= 0 && (!Number.isInteger(current) || next > current);
  }

  function tagClass(status) {
    if (status === 'verified' || status === 'working') return 'oabc-tag oabc-tag-success';
    if (status === 'stop' || status === 'failed') return 'oabc-tag oabc-tag-danger';
    if (status === 'overdue' || status === 'mismatch') return 'oabc-tag oabc-tag-warning';
    return 'oabc-tag';
  }

  function renderNeedsItem(item, model) {
    var options = item.options.map(escapeHtml).join(' / ');
    return '<div class="oabc-entry" data-item="' + escapeHtml(item.reference) + '">' +
      '<p class="oabc-small">' + escapeHtml(item.reference) + ' · ' + escapeHtml(item.project) + '</p>' +
      '<h3>' + escapeHtml(item.title) + '</h3>' +
      '<p>' + escapeHtml(item.question) + '</p>' +
      '<p class="oabc-small">' + escapeHtml(model.optionsLabel) + ' · ' + options + '</p>' +
      '<div class="oabc-row">' +
        '<button type="button" class="oabc-primary" data-action="open-in-orca" data-item-number="' + item.itemNumber + '">' + escapeHtml(item.openLabel) + '</button>' +
        '<button type="button" data-action="copy-item" data-item-number="' + item.itemNumber + '">' + escapeHtml(item.copyLabel) + '</button>' +
        '<button type="button" disabled aria-disabled="true" data-action="answer-in-app" title="' + escapeHtml(item.answerReason) + '">' + escapeHtml(item.answerLabel) + '</button>' +
      '</div>' +
    '</div>';
  }

  function renderHome(model) {
    var stale = model.stale
      ? '<div class="oabc-notice oabc-notice-warning" role="status"><strong>' +
          escapeHtml(t(model.language, 'staleTitle', { time: model.checkedTime })) + '</strong><p>' +
          escapeHtml(t(model.language, 'showingLast')) + '</p></div>'
      : '';
    var policyWarning = model.policyWarning
      ? '<div class="oabc-notice oabc-notice-warning" role="alert" data-quota-policy-corrupt><strong>' +
          escapeHtml(model.language === 'th' ? 'นโยบายโควตาไม่พร้อมใช้งาน' : 'Quota policy unavailable') + '</strong><p>' +
          escapeHtml(model.policyWarning) + '</p></div>'
      : '';

    var needsItems = model.items.length
      ? model.items.map(function (item) { return renderNeedsItem(item, model); }).join('')
      : '<p class="oabc-small">' + escapeHtml(model.emptyText) + '</p>';

    var count = model.items.length
      ? '<p class="oabc-small">' + escapeHtml(model.countText) + '</p>'
      : '';
    var needs = '<section class="oabc-panel" aria-labelledby="oabc-needs-title">' +
      '<h2 id="oabc-needs-title">' + escapeHtml(model.needsYouLabel) + '</h2>' +
      stale + policyWarning + count + needsItems + '</section>';

    if (model.state === 'empty') {
      return '<header class="oabc-head"><div><h1>' + escapeHtml(model.homeLabel) + '</h1>' +
        '<p class="oabc-small">' + escapeHtml(model.checkedText) + '</p></div></header>' +
        '<div class="oabc-grid oabc-grid-home">' + needs + '</div>';
    }

    var quotaRows = model.quota.map(function (unit) {
      var progress = unit.progress
        ? '<progress value="' + unit.progress.value + '" max="' + unit.progress.max + '" aria-label="' + escapeHtml(model.usageLabel) + '"></progress>'
        : '';
      return '<div class="oabc-entry"><div class="oabc-row oabc-between"><strong>' + escapeHtml(unit.provider) +
        '</strong><span class="' + tagClass(unit.status) + '">' + escapeHtml(unit.label) + '</span></div>' +
        progress + '<p class="oabc-small">' + escapeHtml(unit.detail) + '</p></div>';
    }).join('');
    var quota = '<section class="oabc-panel" aria-labelledby="oabc-quota-title">' +
      '<h2 id="oabc-quota-title">' + escapeHtml(model.quotaLabel) + '</h2>' +
      '<p class="oabc-small">' + escapeHtml(model.usageLabel) + '</p>' + quotaRows + '</section>';

    var botRows = model.bots.map(function (bot) {
      return '<div class="oabc-pair"><span>' + escapeHtml(bot.name) + '</span><strong><span class="' +
        tagClass(bot.status) + '">' + escapeHtml(bot.label) + '</span></strong></div>';
    }).join('');
    var bots = '<section class="oabc-panel" aria-labelledby="oabc-bots-title">' +
      '<h2 id="oabc-bots-title">' + escapeHtml(model.botsLabel) + '</h2>' + botRows +
      '<p class="oabc-small">' + escapeHtml(model.sourceText) + '</p></section>';

    // P3-11/P2b: the active profile belongs on Home. The snapshot already
    // decides whether the name is the real owner-visible name or the opaque
    // remote label, so this view renders exactly what the server sent.
    var activeProfile = model.activeProfileName
      ? '<section class="oabc-panel" aria-labelledby="oabc-profile-title" data-active-profile>' +
        '<h2 id="oabc-profile-title">' + escapeHtml(model.activeProfileLabel) + '</h2>' +
        '<div class="oabc-pair"><strong>' + escapeHtml(model.activeProfileName) + '</strong></div></section>'
      : '';

    var backup = '';
    if (model.backup) {
      backup = '<section class="oabc-panel" aria-labelledby="oabc-backup-title">' +
        '<h2 id="oabc-backup-title">' + escapeHtml(model.backupLabel) + '</h2>' +
        '<div class="oabc-pair"><span>' + escapeHtml(model.backup.name) + '</span><strong><span class="' +
          tagClass(model.backup.status) + '">' + escapeHtml(model.backup.label) + '</span></strong></div>' +
        '<p class="oabc-small">' + escapeHtml(model.backup.detail) + '</p>' +
        '<div class="oabc-row"><button type="button" data-action="open-backup-workspace" data-legacy-focus="backup">' +
          escapeHtml(model.backupActionLabel) + '</button></div></section>';
    }

    return '<header class="oabc-head"><div><h1>' + escapeHtml(model.homeLabel) + '</h1>' +
      '<p class="oabc-small">' + escapeHtml(model.checkedText) + '</p></div></header>' +
      '<div class="oabc-grid oabc-grid-home">' + needs + quota + bots + activeProfile + backup + '</div>';
  }

  function paletteEntries(lang) {
    var language = normalizeLang(lang);
    return PALETTE.map(function (entry) {
      var label = t(language, entry.labelKey);
      var group = entry.groupKey ? t(language, entry.groupKey) : t(language, 'paletteGroup');
      var keywords = [];
      if (entry.keywords && entry.keywords.en) keywords = keywords.concat(entry.keywords.en);
      if (entry.keywords && entry.keywords.th) keywords = keywords.concat(entry.keywords.th);
      return {
        id: entry.id,
        label: label,
        group: group,
        searchText: [label, entry.id, group].concat(keywords).join(' ').toLowerCase(),
        page: entry.page,
        tab: entry.tab
      };
    });
  }

  function filterPalette(query, lang) {
    var entries = paletteEntries(lang);
    var term = String(query == null ? '' : query).trim().toLowerCase();
    if (!term) return entries;
    return entries.filter(function (entry) { return entry.searchText.indexOf(term) !== -1; });
  }

  function moveSelection(index, delta, length) {
    if (!Number.isInteger(length) || length <= 0) return -1;
    if (!Number.isInteger(index) || index < 0) return delta < 0 ? length - 1 : 0;
    var next = (index + delta) % length;
    if (next < 0) next += length;
    return next;
  }

  function navState(activeId, lang) {
    return NAV.map(function (entry) {
      return {
        id: entry.id,
        icon: entry.icon,
        label: t(lang, entry.labelKey),
        legacyTab: entry.legacyTab,
        current: entry.id === activeId
      };
    });
  }

  function navPage(id) {
    for (var i = 0; i < NAV.length; i += 1) {
      if (NAV[i].id === id) return NAV[i];
    }
    return NAV[0];
  }

  function renderComingPage(id, lang) {
    var page = navPage(id);
    var language = normalizeLang(lang);
    return '<header class="oabc-head"><div><h1>' + escapeHtml(t(language, page.labelKey)) + '</h1>' +
      '<p class="oabc-small">' + escapeHtml(t(language, 'comingSubtitle')) + '</p></div></header>' +
      '<section class="oabc-panel oabc-coming">' +
        '<span class="oabc-tag oabc-tag-unknown">' + escapeHtml(t(language, 'comingSoon')) + '</span>' +
        '<p>' + escapeHtml(t(language, 'comingSoonBody')) + '</p>' +
        '<div class="oabc-row"><button type="button" class="oabc-primary" data-action="open-legacy" data-legacy-tab="' +
          escapeHtml(page.legacyTab) + '">' + escapeHtml(t(language, 'openCurrentConsole')) + '</button></div>' +
      '</section>';
  }

  function renderReadOnlyPage(id, lang, selectedProjectId, selectedBotId, selectedBotTab, helpFields, historyState) {
    var page = navPage(id);
    var surface = READ_ONLY_SURFACES[page.id];
    var language = normalizeLang(lang);
    var liveState = historyState && historyState.live ? historyState.live : null;
    var staleNotice = liveState && liveState.stale ? liveStaleNotice(language, liveState.checkedTime) : '';
    if (page.id === 'help') return renderHelpPage(language, helpFields || HELP_DEFAULT_FIELDS, historyState && historyState.appVersion);
    if (page.id === 'history') return staleNotice + renderHistoryPage(language, historyState || {}, liveState && liveState.history);
    if (!surface) return renderComingPage(id, lang);
    if (page.id === 'projects') return staleNotice + renderProjectsPage(language, selectedProjectId || 'atlas', liveState && liveState.projects, !!liveState) + renderTemplatePreview(language, stateTemplateId(historyState, 'project-scaffold'));
    if (page.id === 'bots') return staleNotice + renderBotsPage(language, selectedBotId || '', selectedBotTab || 'identity', liveState && liveState.bots, !!liveState) + renderTemplatePreview(language, stateTemplateId(historyState, 'bot-template'));
    if (page.id === 'settings') return renderSettingsPage(language, Object.assign(
      {},
      historyState && historyState.settings,
      { quotaPolicy: liveState && liveState.quotaPolicy },
    ));
    var title = t(language, page.labelKey);
    var cards = surface.cards.map(function (card, index) {
      var cardTitle = card.title && typeof card.title === 'object' ? card.title[language] : card.title;
      var rows = card.rows.map(function (row) {
        return '<li>' + escapeHtml(row[language]) + '</li>';
      }).join('');
      var actions = Array.isArray(card.actions) ? card.actions.map(function (action) {
        var attrs = ' type="button" data-action="' + escapeHtml(action.action) + '"';
        if (action.legacyTab) attrs += ' data-legacy-tab="' + escapeHtml(action.legacyTab) + '"';
        if (action.legacyFocus) attrs += ' data-legacy-focus="' + escapeHtml(action.legacyFocus) + '"';
        if (action.primary) attrs += ' class="oabc-primary"';
        return '<button' + attrs + '>' + escapeHtml(action.label[language]) + '</button>';
      }).join('') : '';
      return '<article class="oabc-panel" aria-labelledby="oabc-surface-' +
        escapeHtml(page.id) + '-' + index + '"><h2 id="oabc-surface-' + escapeHtml(page.id) +
        '-' + index + '">' + escapeHtml(cardTitle) + '</h2><p class="oabc-small">' +
        escapeHtml(card.detail[language]) + '</p><ul class="oabc-readonly-list">' + rows + '</ul>' +
        (actions ? '<div class="oabc-row">' + actions + '</div>' : '') + '</article>';
    }).join('');
    var legacyAction = surface.legacyTab
      ? '<div class="oabc-row oabc-surface-legacy"><button type="button" data-action="open-legacy" data-legacy-tab="' +
        escapeHtml(surface.legacyTab) + '">' + escapeHtml(t(language, 'openCurrentConsole')) + '</button></div>'
      : '';
    return '<header class="oabc-head"><div><h1>' + escapeHtml(title) + '</h1><p class="oabc-small">' +
      escapeHtml(surface.subtitle[language]) + '</p></div></header><div class="oabc-grid oabc-grid-' +
      escapeHtml(page.id) + '">' + cards + '</div>' + legacyAction;
  }

  function stateTemplateId(state, expected) {
    return state && state.templatePreview === expected ? expected : '';
  }

  function renderTemplatePreview(lang, templateId) {
    if (!templateId) return '';
    var language = normalizeLang(lang);
    var kind = templateId === 'bot-template' ? 'bot' : templateId === 'project-scaffold' ? 'project' : '';
    if (!kind) return '';
    var copy = TEMPLATE_PREVIEWS[kind][language];
    var th = language === 'th';
    return '<section class="oabc-modal" data-template-preview="' + templateId + '" role="dialog" aria-modal="true" aria-labelledby="oabcTemplatePreviewTitle"><div class="oabc-modal-panel"><header class="oabc-modal-head"><h2 id="oabcTemplatePreviewTitle">' + escapeHtml(copy.title) + '</h2><button type="button" data-action="close-template-preview" aria-label="' + (th ? 'ปิดตัวอย่าง' : 'Close preview') + '">×</button></header><p>' + escapeHtml(copy.summary) + '</p><ul class="oabc-readonly-list">' + copy.files.map(function (file) { return '<li>' + escapeHtml(file) + '</li>'; }).join('') + '</ul><div class="oabc-notice oabc-notice-info"><strong>' + (th ? 'ต้องมีธุรกรรมที่ตรวจสอบแล้ว' : 'Verified transaction required') + '</strong><p>' + (th ? 'ไม่มีการเขียนไฟล์ในตัวอย่างนี้ ก่อนนำไปใช้จริงต้องตรวจสิทธิ์และครั้งที่แก้ไข แสดงความแตกต่างและข้อขัดแย้ง สำรองก่อนเปลี่ยน และยืนยันโดยเจ้าของ' : 'This preview writes no files. A real Apply must verify scope and revision, show diffs/collisions, take a verified pre-change snapshot, and receive owner confirmation.') + '</p></div><div class="oabc-row"><button type="button" data-action="close-template-preview">' + (th ? 'ปิดตัวอย่าง' : 'Close preview') + '</button><button type="button" disabled aria-disabled="true">' + (th ? 'นำไปใช้ · เร็ว ๆ นี้' : 'Apply · Coming soon') + '</button></div></div></section>';
  }

  var REMOTE_ACCESS_MODES = ['tailscale-serve', 'tailscale-funnel', 'cloudflare-tunnel', 'off'];
  var PUBLIC_REMOTE_MODES = ['tailscale-funnel', 'cloudflare-tunnel'];
  // Every mode that changes connector trust/exposure asks for a fresh owner
  // password: public Funnel, Cloudflare tunnel, and the Tailscale Serve URL.
  var OWNER_REAUTH_REMOTE_MODES = ['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel'];
  var REMOTE_MISMATCH_CODES = ['unexpected-door-open', 'door-unverified', 'unexpected-door-open-and-unverified'];
  var REMOTE_PASSWORD_MAX = 128;

  function isPublicRemoteMode(mode) {
    return PUBLIC_REMOTE_MODES.indexOf(mode) !== -1;
  }

  function isOwnerReauthRemoteMode(mode) {
    return OWNER_REAUTH_REMOTE_MODES.indexOf(mode) !== -1;
  }

  /**
   * Pure request builder for the remote-mode endpoint. Trust/exposure changes
   * always carry a freshly typed owner password; the caller's password is
   * never cached in state, storage, or the DOM after the request is sent.
   */
  function buildRemoteModeRequest(mode, currentPassword) {
    if (REMOTE_ACCESS_MODES.indexOf(mode) === -1) return { ok: false, reason: 'mode' };
    var body = { mode: mode };
    if (isOwnerReauthRemoteMode(mode)) {
      var password = typeof currentPassword === 'string' ? currentPassword : '';
      if (!password) return { ok: false, reason: 'password-required' };
      if (password.length > REMOTE_PASSWORD_MAX) return { ok: false, reason: 'password-length' };
      body.currentPassword = password;
    }
    return { ok: true, body: body };
  }
  var REMOTE_ACCESS_COPY = {
    'tailscale-serve': { labelKey: 'remoteModeServe', descKey: 'remoteModeServeDesc' },
    'tailscale-funnel': { labelKey: 'remoteModeFunnel', descKey: 'remoteModeFunnelDesc' },
    'cloudflare-tunnel': { labelKey: 'remoteModeCloudflare', descKey: 'remoteModeCloudflareDesc' },
    off: { labelKey: 'remoteModeOff', descKey: 'remoteModeOffDesc' }
  };

  function remoteString(value, max) {
    return typeof value === 'string' ? value.slice(0, max) : '';
  }

  function remoteHostname(value) {
    var host = remoteString(value, 253).trim().toLocaleLowerCase();
    if (!host || host.indexOf('trycloudflare.com') !== -1) return '';
    return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ? host : '';
  }

  function normalizeRemoteAccessResponse(raw) {
    var record = isPlainObject(raw) ? raw : null;
    if (!record) return { ok: false, reason: 'response' };
    var status = isPlainObject(record.status) ? record.status : (isPlainObject(record.mode) ? record : null);
    if (!status || REMOTE_ACCESS_MODES.indexOf(status.mode) === -1) return { ok: false, reason: 'status' };
    var preferredMode = REMOTE_ACCESS_MODES.indexOf(status.preferredMode) !== -1 ? status.preferredMode : 'tailscale-funnel';
    var rawOptions = Array.isArray(status.options) ? status.options : [];
    var options = REMOTE_ACCESS_MODES.map(function (mode) {
      var match = null;
      rawOptions.forEach(function (item) {
        if (!match && isPlainObject(item) && item.mode === mode) match = item;
      });
      match = match || {};
      return {
        mode: mode,
        available: match.available === true,
        active: match.active === true,
        url: remoteString(match.url, 2048),
        reason: remoteString(match.reason, 600),
        setupSteps: (Array.isArray(match.setupSteps) ? match.setupSteps : []).filter(function (step) {
          return typeof step === 'string' && step.length > 0;
        }).slice(0, 12)
      };
    });
    var tailscale = isPlainObject(status.tailscale) ? status.tailscale : {};
    var cloudflare = isPlainObject(status.cloudflare) ? status.cloudflare : {};
    var activeUrl = remoteString(status.activeUrl, 2048);
    if (activeUrl.toLocaleLowerCase().indexOf('trycloudflare.com') !== -1) activeUrl = '';
    var mismatchCode = REMOTE_MISMATCH_CODES.indexOf(status.mismatchCode) !== -1 ? status.mismatchCode : '';
    var mismatchDoors = isPlainObject(status.mismatchDoors) ? status.mismatchDoors : {};
    var remoteDoors = function (value) {
      return (Array.isArray(value) ? value : []).filter(function (mode) {
        return REMOTE_ACCESS_MODES.indexOf(mode) !== -1;
      });
    };
    return {
      ok: true,
      canManage: record.canManageRemoteAccess === true,
      status: {
        mode: status.mode,
        preferredMode: preferredMode,
        port: typeof status.port === 'number' && isFinite(status.port) ? status.port : 0,
        activeUrl: activeUrl || null,
        mismatch: remoteString(status.mismatch, 600),
        mismatchCode: mismatchCode,
        mismatchDoors: {
          unexpected: remoteDoors(mismatchDoors.unexpected),
          unverified: remoteDoors(mismatchDoors.unverified)
        },
        unverifiedDoors: (Array.isArray(status.unverifiedDoors) ? status.unverifiedDoors : []).filter(function (mode) {
          return REMOTE_ACCESS_MODES.indexOf(mode) !== -1;
        }),
        tailscale: {
          installed: tailscale.installed === true,
          installation: remoteString(tailscale.installation, 40),
          version: remoteString(tailscale.version, 80),
          loggedIn: tailscale.loggedIn === true,
          funnelEnabled: tailscale.funnelEnabled === true,
          serveEnabled: tailscale.serveEnabled === true,
          dnsName: remoteString(tailscale.dnsName, 253)
        },
        cloudflare: {
          installed: cloudflare.installed === true,
          configured: cloudflare.configured === true,
          hostname: remoteHostname(cloudflare.hostname),
          tunnelName: remoteString(cloudflare.tunnelName, 80).trim(),
          accessConfigured: cloudflare.accessConfigured === true,
          running: cloudflare.running === true
        },
        options: options
      }
    };
  }

  function remoteModeOption(status, mode) {
    var options = (status && status.options) || [];
    for (var i = 0; i < options.length; i++) {
      if (options[i].mode === mode) return options[i];
    }
    return null;
  }

  function remoteModeAvailable(status, mode) {
    if (mode === 'off') return true;
    var option = remoteModeOption(status, mode);
    if (option && typeof option.available === 'boolean') return option.available;
    if (mode === 'cloudflare-tunnel') return !!(status && status.cloudflare && status.cloudflare.configured);
    return true;
  }

  function remoteTailscaleStatusView(status) {
    var tailscale = (status && status.tailscale) || {};
    if (tailscale.installed !== true) return { labelKey: 'remoteNotInstalled', kind: 'warning' };
    if (tailscale.loggedIn !== true) return { labelKey: 'remoteSignedOut', kind: 'warning' };
    // A signed-in daemon is not the same as active remote sharing. Only show the
    // green "Connected" badge when a non-off mode has a live remote link.
    var sharing = !!(status && status.mode && status.mode !== 'off' && status.activeUrl);
    if (!sharing) return { labelKey: 'remoteReadyLocalOnly', kind: 'unknown' };
    return { labelKey: 'remoteConnected', kind: 'success' };
  }

  function remoteGuidanceList(language, keys) {
    return '<ol>' + keys.map(function (key) {
      return '<li>' + escapeHtml(t(language, key)) + '</li>';
    }).join('') + '</ol>';
  }

  function remoteGuidance(language, status) {
    var tailscale = (status && status.tailscale) || {};
    var tailscaleSteps = [];
    if (tailscale.installed !== true) tailscaleSteps.push('remoteTailscaleStepInstall');
    tailscaleSteps.push('remoteTailscaleStepSignIn', 'remoteTailscaleStepMagic', 'remoteTailscaleStepFunnel', 'remoteTailscaleStepRetry');
    var cloudflareSteps = ['remoteCloudflareStepHost', 'remoteCloudflareStepInstall', 'remoteCloudflareStepAccess', 'remoteCloudflareStepHttps', 'remoteCloudflareStepRetry'];
    return '<details class="oabc-access-help"><summary>' + escapeHtml(t(language, 'remoteConnectionHelp')) + '</summary>' +
      '<strong>' + escapeHtml(t(language, 'remoteTailscaleHelp')) + '</strong>' + remoteGuidanceList(language, tailscaleSteps) + '</details>' +
      '<details class="oabc-access-help"><summary>' + escapeHtml(t(language, 'remoteCloudflareSetup')) + '</summary>' +
      '<strong>' + escapeHtml(t(language, 'remoteCloudflareHelp')) + '</strong>' + remoteGuidanceList(language, cloudflareSteps) + '</details>';
  }

  function remoteDoorLabels(language, doors) {
    return (Array.isArray(doors) ? doors : []).map(function (mode) {
      var copy = REMOTE_ACCESS_COPY[mode];
      return copy ? t(language, copy.labelKey) : '';
    }).filter(function (label) { return label !== ''; }).join(', ');
  }

  /**
   * R3: render the mismatch banner from structured codes so EN mode never
   * echoes Thai server text. A legacy payload without codes gets a generic
   * EN sentence instead.
   */
  function remoteMismatchView(language, status) {
    var code = status && REMOTE_MISMATCH_CODES.indexOf(status.mismatchCode) !== -1 ? status.mismatchCode : '';
    var doors = (status && status.mismatchDoors) || {};
    var open = remoteDoorLabels(language, doors.unexpected);
    var unverified = remoteDoorLabels(language, doors.unverified);
    var modeLabel = status && REMOTE_ACCESS_COPY[status.mode] ? t(language, REMOTE_ACCESS_COPY[status.mode].labelKey) : '';
    if (code === 'unexpected-door-open' && open) {
      return t(language, 'remoteMismatchOpen', { doors: open, mode: modeLabel });
    }
    if (code === 'door-unverified' && unverified) {
      return t(language, 'remoteMismatchUnverified', { doors: unverified });
    }
    if (code === 'unexpected-door-open-and-unverified' && open && unverified) {
      return t(language, 'remoteMismatchOpenAndUnverified', { doors: open, unverified: unverified, mode: modeLabel });
    }
    if (language === 'th' && status && status.mismatch) return status.mismatch;
    return t(language, 'remoteMismatchOnly');
  }

  /**
   * R1: translate structured re-auth/password failures Client-side. Anything
   * without a known code falls back to the generic save/read failure in the
   * active language instead of showing raw Thai server text in EN mode.
   */
  function remoteErrorView(language, error) {
    var code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
    // A locally rejected empty/short owner password is a structured re-auth
    // request, not a status read failure, and it must follow the language toggle.
    if (code === 'REMOTE_PASSWORD_REQUIRED') return { titleKey: 'remoteReauthTitle', message: t(language, 'remotePasswordRequired') };
    if (code === 'OWNER_REAUTH_REQUIRED') return { titleKey: 'remoteReauthTitle', message: t(language, 'remoteReauthRequired') };
    if (code === 'OWNER_REAUTH_FAILED') return { titleKey: 'remoteReauthTitle', message: t(language, 'remoteReauthFailed') };
    if (code === 'RATE_LIMITED') return { titleKey: 'remoteReauthTitle', message: t(language, 'remoteReauthLocked') };
    // Any other structured save failure (unknown 500, prerequisite 400,
    // OWNER_REAUTH_STALE) is a save error, not another request for the password.
    if (error && typeof error === 'object') return { titleKey: 'remoteSaveErrorTitle', message: t(language, 'remoteSaveFailed') };
    return { titleKey: 'remoteStatusError', message: String(error == null ? '' : error) };
  }

  function remoteAccessParts(language, remote) {
    var th = language === 'th';
    var state = remote || {};
    var status = state.status || null;
    var loading = state.loading === true;
    var canManage = state.canManage === true;
    var candidatePending = state.pendingMode !== undefined ? state.pendingMode : state.selectedMode;
    var pending = REMOTE_ACCESS_MODES.indexOf(candidatePending) !== -1 && (!status || candidatePending !== status.mode)
      ? candidatePending : '';
    var selected = pending || (status ? status.mode : 'off');
    var tabs = '<nav class="oabc-advanced-tabs" aria-label="' + (th ? 'หมวดขั้นสูง' : 'Advanced categories') + '">' +
      '<button type="button" class="oabc-selected" aria-current="page">' + escapeHtml(t(language, 'remoteConnection')) + '</button>' +
      '<button type="button" data-action="open-legacy" data-legacy-tab="settings">' + escapeHtml(t(language, 'remotePairedDevices')) + '</button>' +
      '<button type="button" data-action="open-legacy" data-legacy-tab="settings">' + escapeHtml(t(language, 'remotePasswordSessions')) + '</button>' +
      '<button type="button" data-action="open-legacy" data-legacy-tab="settings">' + escapeHtml(t(language, 'remoteDataSources')) + '</button>' +
      '</nav>';
    var heading = '<div class="oabc-access-heading"><h2>' + escapeHtml(t(language, 'remoteAdvancedAccess')) + '</h2>' +
      (status
        ? '<p class="oabc-small">' + escapeHtml(t(language, 'remoteCurrentMode')) + ': ' + escapeHtml(t(language, REMOTE_ACCESS_COPY[status.mode].labelKey)) +
          ' · ' + escapeHtml(t(language, 'remotePreferredMode')) + ': ' + escapeHtml(t(language, REMOTE_ACCESS_COPY[status.preferredMode].labelKey)) + '</p>'
        : '<p class="oabc-small">' + escapeHtml(t(language, 'remoteMobileAccess')) + '</p>') + '</div>';

    var notices = '';
    if (state.error) {
      var errorView = remoteErrorView(language, state.error);
      notices += '<div class="oabc-notice oabc-notice-danger" role="alert"><strong>' + escapeHtml(t(language, errorView.titleKey)) + '</strong>' +
        '<p>' + escapeHtml(errorView.message) + '</p><div class="oabc-row"><button type="button" data-action="refresh-remote-access">' +
        escapeHtml(t(language, 'remoteRetry')) + '</button></div></div>';
    }
    if (state.noticeKey) notices += '<div class="oabc-notice oabc-notice-info" role="status">' + escapeHtml(t(language, state.noticeKey)) + '</div>';
    else if (state.notice) notices += '<div class="oabc-notice oabc-notice-info" role="status">' + escapeHtml(state.notice) + '</div>';
    if (status && (status.mismatch || status.mismatchCode)) {
      notices += '<div class="oabc-notice oabc-notice-warning" role="alert"><strong>' + escapeHtml(t(language, 'remoteMismatch')) + '</strong>' +
        '<p>' + escapeHtml(remoteMismatchView(language, status)) + '</p></div>';
    } else if (status && status.unverifiedDoors && status.unverifiedDoors.length) {
      notices += '<div class="oabc-notice oabc-notice-warning" role="alert"><strong>' + escapeHtml(t(language, 'remoteUnverified')) + '</strong>' +
        '<p>' + status.unverifiedDoors.map(function (mode) { return escapeHtml(t(language, REMOTE_ACCESS_COPY[mode].labelKey)); }).join(', ') + '</p></div>';
    }
    if (status && status.tailscale.installed && !status.tailscale.loggedIn) {
      notices += '<div class="oabc-notice oabc-notice-warning" role="alert">' + escapeHtml(t(language, 'remoteSignedOut')) + '</div>';
    }
    if (!canManage) {
      notices += '<div class="oabc-notice oabc-notice-info" role="note"><strong>' + escapeHtml(t(language, 'remoteOwnerTitle')) + '</strong>' +
        '<p>' + escapeHtml(t(language, 'remoteOwnerBody')) + '</p></div>';
    }

    var statusHtml = heading + tabs + notices;
    var body = '';
    if (!status) {
      body = '<section class="oabc-panel oabc-remote-card" aria-labelledby="oabcRemoteMobileTitle"><h2 id="oabcRemoteMobileTitle">' +
        escapeHtml(t(language, 'remoteMobileAccess')) + '</h2><p class="oabc-small" role="status">' +
        escapeHtml(loading ? t(language, 'remoteLoading') : t(language, 'remoteCheckStatus')) + '</p>' +
        '<div class="oabc-row"><button type="button" data-action="refresh-remote-access"' + (loading ? ' disabled' : '') + '>' +
        escapeHtml(t(language, 'remoteCheckStatus')) + '</button></div></section>';
    } else {
      var tailscaleStatus = remoteTailscaleStatusView(status);
      var options = REMOTE_ACCESS_MODES.map(function (mode) {
        var copy = REMOTE_ACCESS_COPY[mode];
        var available = remoteModeAvailable(status, mode);
        var current = status.mode === mode;
        var disabled = !canManage || !available;
        var option = remoteModeOption(status, mode);
        var reason = th && option && option.reason ? '<small class="oabc-access-reason">' + escapeHtml(option.reason) + '</small>' : '';
        return '<label class="oabc-access-option' + (current ? ' oabc-current' : '') + (available ? '' : ' oabc-unavailable') + '">' +
          '<input type="radio" name="oabcRemoteMode" value="' + escapeHtml(mode) + '" data-remote-mode' +
          (selected === mode ? ' checked' : '') + (disabled ? ' disabled' : '') + '>' +
          '<span><strong>' + escapeHtml(t(language, copy.labelKey)) + '</strong>' +
          (current ? ' <span class="oabc-tag oabc-tag-success">' + escapeHtml(t(language, 'remoteCurrent')) + '</span>' : '') +
          (available ? '' : ' <span class="oabc-tag oabc-tag-warning">' + escapeHtml(t(language, 'remoteUnavailable')) + '</span>') +
          '<small>' + escapeHtml(t(language, copy.descKey)) + '</small>' + reason + '</span></label>';
      }).join('');
      var activeUrl = status.activeUrl;
      var cloudflareRelevant = selected === 'cloudflare-tunnel' || status.mode === 'cloudflare-tunnel' || status.cloudflare.configured;
      var cloudflareBlock = '';
      if (cloudflareRelevant) {
        var cf = status.cloudflare;
        cloudflareBlock = '<div class="oabc-access-meta"><span>' + escapeHtml(t(language, 'remoteTunnelStatus')) + '</span>' +
          (cf.configured
            ? '<span class="oabc-tag oabc-tag-success">' + escapeHtml(t(language, 'remoteConfigured')) + '</span>'
            : '<span class="oabc-tag oabc-tag-warning">' + escapeHtml(t(language, 'remoteUnconfigured')) + '</span>') + '</div>' +
          (cf.configured
            ? '<dl class="oabc-access-details">' +
              (cf.hostname ? '<div><dt>' + escapeHtml(t(language, 'remoteHostname')) + '</dt><dd>' + escapeHtml(cf.hostname) + '</dd></div>' : '') +
              (cf.tunnelName ? '<div><dt>' + escapeHtml(t(language, 'remoteTunnelName')) + '</dt><dd>' + escapeHtml(cf.tunnelName) + '</dd></div>' : '') +
              '<div><dt>' + escapeHtml(t(language, 'remoteAccessPolicy')) + '</dt><dd>' +
              escapeHtml(t(language, cf.accessConfigured ? 'remoteAccessReady' : 'remoteAccessMissing')) + '</dd></div></dl>'
            : '<p class="oabc-small"><strong>' + escapeHtml(t(language, 'remoteSetupRequired')) + '</strong> ' + escapeHtml(t(language, 'remoteSetupBody')) + '</p>');
      }
      var saveDisabled = !canManage || !status || state.loaded !== true || pending === '' || loading || !remoteModeAvailable(status, pending);
      // R2: the owner password is only needed when a pending trust/exposure
      // change is selected. Once the switch succeeds (or when off is selected)
      // the field is cleared and hidden again.
      var reauthField = canManage && pending !== '' && isOwnerReauthRemoteMode(pending) && pending !== status.mode
        ? '<label class="field oabc-remote-reauth"><span>' + escapeHtml(t(language, 'remoteOwnerPassword')) + '</span>' +
          '<input type="password" data-remote-current-password autocomplete="current-password" maxlength="' + REMOTE_PASSWORD_MAX + '">' +
          '<small>' + escapeHtml(t(language, 'remoteOwnerPasswordHint')) + '</small></label>'
        : '';
      statusHtml += '<section class="oabc-panel oabc-remote-card" aria-labelledby="oabcRemoteAccessTitle">' +
        '<div class="oabc-access-status"><div><h2 id="oabcRemoteAccessTitle">' + escapeHtml(t(language, 'remoteMobileAccess')) + '</h2>' +
        '<p class="oabc-small">' + escapeHtml(t(language, 'remoteTailscale')) + '</p></div>' +
        '<span class="oabc-tag oabc-tag-' + tailscaleStatus.kind + '">' + escapeHtml(t(language, tailscaleStatus.labelKey)) + '</span></div>' +
        '<div class="oabc-access-meta"><span>' + escapeHtml(t(language, 'remoteActiveLink')) + '</span><strong>' +
        (activeUrl ? escapeHtml(activeUrl) : escapeHtml(t(language, 'remoteNoActiveLink'))) + '</strong></div>' +
        (activeUrl ? '<div class="oabc-row"><button type="button" data-action="copy-remote-link" data-remote-link="' + escapeHtml(activeUrl) + '">' +
          escapeHtml(t(language, 'remoteCopyLink')) + '</button></div>' : '') +
        cloudflareBlock + remoteGuidance(language, status) + '</section>';
      body = '<section class="oabc-panel oabc-remote-card" aria-labelledby="oabcRemoteAccessTitle">' +
        '<fieldset class="oabc-access-modes"><legend>' + escapeHtml(t(language, 'remoteConnectionMode')) + '</legend>' + options + '</fieldset>' +
        reauthField +
        '<div class="oabc-row oabc-access-actions"><button type="button" data-action="refresh-remote-access"' + (loading ? ' disabled' : '') + '>' +
        escapeHtml(t(language, 'remoteCheckStatus')) + '</button>' +
        '<button type="button" data-action="save-remote-mode"' + (saveDisabled ? ' disabled' : '') + '>' + escapeHtml(t(language, 'remoteSaveMode')) + '</button>' +
        '<button type="button" data-action="open-legacy" data-legacy-tab="settings">' + escapeHtml(t(language, 'remoteConnectionHelp')) + '</button></div>' +
        '</section>';
    }

    var mobileCards = '<section class="oabc-panel oabc-remote-card" aria-labelledby="oabcMobileComingTitle"><h2 id="oabcMobileComingTitle">' +
      escapeHtml(t(language, 'remoteMobileApp')) + '</h2><span class="oabc-tag oabc-tag-unknown">' + escapeHtml(t(language, 'comingSoon')) + '</span>' +
      '<p class="oabc-small">' + escapeHtml(t(language, 'remoteMobileAppBody')) + '</p></section>' +
      '<section class="oabc-panel oabc-remote-card" aria-labelledby="oabcMachinesComingTitle"><h2 id="oabcMachinesComingTitle">' +
      escapeHtml(t(language, 'remoteMultipleMachines')) + '</h2><span class="oabc-tag oabc-tag-unknown">' + escapeHtml(t(language, 'comingSoon')) + '</span>' +
      '<p class="oabc-small">' + escapeHtml(t(language, 'remoteMultipleMachinesBody')) + '</p></section>';

    return { status: statusHtml, form: body, mobile: mobileCards };
  }

  function renderRemoteAccessStatus(language, remote) {
    return remoteAccessParts(language, remote).status;
  }

  function renderRemoteAccessForm(language, remote) {
    return remoteAccessParts(language, remote).form;
  }

  function renderRemoteAccessPanel(language, remote) {
    var parts = remoteAccessParts(language, remote);
    return '<div class="oabc-remote-access" data-remote-access>' +
      '<div class="oabc-remote-status-root" data-remote-status-root>' + parts.status + '</div>' +
      '<div class="oabc-remote-form-root" data-remote-form-root>' + parts.form + '</div>' +
      parts.mobile + '</div>';
  }

  function reserveRecipientsLabel(quotaPolicy, lang) {
    var th = normalizeLang(lang) === 'th';
    var mode = quotaPolicy && quotaPolicy.reserveForMode;
    if (mode === 'allCoordinators') return th ? 'ผู้ประสานงานทั้งหมด' : 'All coordinators';
    if (mode === 'custom') return th ? 'รายการบอทที่กำหนด' : 'Custom bot list';
    // Missing/unavailable policy falls back to the documented default.
    return th ? 'ผู้ประสานหลักเท่านั้น' : 'Main coordinator only';
  }

  function quotaReserveThresholdsLabel(quotaPolicy, lang) {
    var th = normalizeLang(lang) === 'th';
    var reserve = quotaPolicy && quotaPolicy.reserve;
    if (!reserve || typeof reserve.fiveHour !== 'number' || typeof reserve.weekly !== 'number') return null;
    return th
      ? reserve.fiveHour + '% ใน 5 ชั่วโมง · ' + reserve.weekly + '% รายสัปดาห์'
      : reserve.fiveHour + '% in 5 hours · ' + reserve.weekly + '% weekly';
  }

  function quotaStopThresholdsLabel(quotaPolicy, lang) {
    var th = normalizeLang(lang) === 'th';
    var stop = quotaPolicy && quotaPolicy.stop;
    if (!stop || typeof stop.fiveHour !== 'number' || typeof stop.weekly !== 'number' || typeof stop.monthly !== 'number') return null;
    return th
      ? stop.fiveHour + '% ใน 5 ชั่วโมง · ' + stop.weekly + '% รายสัปดาห์ · ' + stop.monthly + '% รายเดือน'
      : stop.fiveHour + '% in 5 hours · ' + stop.weekly + '% weekly · ' + stop.monthly + '% monthly';
  }

  function renderSettingsPage(lang, settingsState) {
    var language = normalizeLang(lang);
    var th = language === 'th';
    var state = settingsState || {};
    var category = SETTINGS_CATEGORIES.some(function (item) { return item.id === state.category; }) ? state.category : 'general';
    var query = String(state.query || '').trim().toLocaleLowerCase();
    var active = SETTINGS_CATEGORIES.filter(function (item) { return item.id === category; })[0];
    var categories = SETTINGS_CATEGORIES.map(function (item) {
      var label = item[language];
      return '<button type="button" class="oabc-settings-category' + (item.id === category ? ' oabc-selected' : '') + '" data-action="settings-category" data-settings-category="' + item.id + '" aria-current="' + (item.id === category ? 'page' : 'false') + '">' + escapeHtml(label) + '</button>';
    }).join('');
    if (category === 'advanced') {
      var deferredRemoteNote = '<div class="oabc-notice oabc-notice-info" data-remote-access-deferred role="note"><strong>' +
        (th ? 'การเข้าถึงระยะไกลเลื่อนไปในรายการ 411' : 'Remote access is deferred to item 411') + '</strong><p>' +
        (th ? 'รอบนี้เน้นใช้งานบนเครื่องนี้เท่านั้น ส่วน Tailscale, Cloudflare และการจับคู่มือถือจะกลับมาในรายการ 411 โดยไม่ลบเส้นทางหลังบ้าน'
          : 'This local-only focus defers Tailscale, Cloudflare and mobile pairing to item 411; backend routes stay intact.') +
        '</p></div>';
      return '<header class="oabc-head"><div><h1>' + (th ? 'ตั้งค่า' : 'Settings') + '</h1><p class="oabc-small">' + (th ? 'การตั้งค่าภายในเครื่อง · พื้นที่ทำงานจริงอยู่ในคอนโซลปัจจุบัน' : 'Local settings preview · Live workspaces are in the current console') + '</p></div><span class="oabc-tag oabc-tag-unknown">' + (th ? 'ตั้งค่า' : 'Settings') + '</span></header>' +
        '<div class="oabc-settings-layout"><nav class="oabc-panel oabc-settings-nav" aria-label="' + (th ? 'หมวดการตั้งค่า' : 'Settings categories') + '"><h2>' + (th ? 'หมวดหมู่' : 'Categories') + '</h2>' + categories + '</nav>' +
        '<section class="oabc-panel oabc-settings-content">' + deferredRemoteNote +
        '<div class="oabc-row oabc-surface-legacy"><button type="button" data-action="open-legacy" data-legacy-tab="settings">' + (th ? 'เปิดคอนโซลปัจจุบัน' : 'Open current console') + '</button></div>' +
        '<div class="oabc-remote-deferred" data-remote-access-deferred-panel hidden>' + renderRemoteAccessPanel(language, state.remoteAccess) + '</div></section></div>' +
        '<p class="oabc-small oabc-settings-appearance">' + (th ? 'ใช้ปุ่มบนหัวหน้าจอเพื่อเปลี่ยน EN/TH และธีมสว่าง/มืด/ตามระบบ' : 'Use the header controls to change EN/TH and light/dark/system.') + '</p>';
    }
    var content;
    if (category === 'notifications') {
      var flags = Object.assign({}, NOTIFICATION_DEFAULTS, state.notifications || {});
      content = '<p class="oabc-small">' + (th ? 'การแจ้งเตือนเมื่อสำรองข้อมูลล้มเหลวและการแจ้งเตือน Windows ปิดเป็นค่าเริ่มต้น ส่วนการหยุดเมื่อยืนยันโควตายังเปิดอยู่ และยังไม่มีการส่งการแจ้งเตือนจากระบบปฏิบัติการ' : 'Backup failure alerts and Windows notifications default off; the verified quota stop remains on. No OS notification is delivered.') + '</p>' +
        '<div class="oabc-settings-list">' + Object.keys(NOTIFICATION_LABELS).map(function (key) {
          var label = NOTIFICATION_LABELS[key][language];
          if (query && (label + ' ' + key).toLocaleLowerCase().indexOf(query) === -1) return '';
          var detail = key === 'windowsNotifications'
            ? (th ? 'ค่าเริ่มต้น: ปิด · ยังไม่มีการแจ้งเตือนจากระบบปฏิบัติการ' : 'Default: off · no OS notification is delivered yet')
            : (th ? 'การแจ้งเตือน Windows · ข้อความทั่วไป' : 'Windows alert · generic message');
          return '<label class="oabc-settings-row"><span><strong>' + escapeHtml(label) + '</strong><small>' + detail + '</small></span><input type="checkbox" data-settings-notification="' + key + '"' + (flags[key] ? ' checked' : '') + ' aria-label="' + escapeHtml(label) + '"></label>';
        }).join('') + '</div><div class="oabc-row"><button type="button" data-action="preview-notification" data-notification-type="backupFailure"' + (flags.backupFailure ? '' : ' disabled') + '>' + (th ? 'ทดสอบข้อความสำรองล้มเหลว' : 'Preview backup failure') + '</button><button type="button" data-action="preview-notification" data-notification-type="quotaStop"' + (flags.quotaStop ? '' : ' disabled') + '>' + (th ? 'ทดสอบข้อความหยุดโควตา' : 'Preview quota stop') + '</button></div><div class="oabc-notice oabc-notice-info"><strong>' + (th ? 'ตัวอย่างเท่านั้น' : 'Preview only') + '</strong><p>' + (th ? 'ตัวเลือกเหล่านี้ยังไม่บันทึกและไม่ส่งการแจ้งเตือนจริง' : 'Changes stay in this page session. No settings are saved and no OS notification is sent.') + '</p></div>';
    } else {
      var rows = SETTINGS_ROWS[category] || SETTINGS_ROWS.general;
      var effectiveRows = rows[language].slice();
      var policyNotice = '';
      if (category === 'models' && effectiveRows.length > 3) {
        // Quota reserve, stop thresholds and reserve recipients are not static
        // preview values: bind them to the live quota-policy snapshot so a
        // saved threshold/mode shows up without a reload.
        var policyCorrupt = !!(state.quotaPolicy && state.quotaPolicy.corrupt);
        if (policyCorrupt) {
          var invalidLabel = th
            ? 'ไฟล์นโยบายโควตาเสียหาย — ใช้ค่าที่ปลอดภัยที่สุดและไม่เปิดสิทธิ์เพิ่ม'
            : 'Quota policy file is corrupt — the safest thresholds are used and no permissions are widened';
          effectiveRows[1] = [effectiveRows[1][0], invalidLabel];
          effectiveRows[2] = [effectiveRows[2][0], invalidLabel];
          effectiveRows[3] = [effectiveRows[3][0], th ? 'ยังไม่ยืนยัน' : 'Unconfirmed'];
        } else {
          var liveReserve = quotaReserveThresholdsLabel(state.quotaPolicy, language);
          if (liveReserve) effectiveRows[1] = [effectiveRows[1][0], liveReserve];
          var liveStop = quotaStopThresholdsLabel(state.quotaPolicy, language);
          if (liveStop) effectiveRows[2] = [effectiveRows[2][0], liveStop];
          effectiveRows[3] = [effectiveRows[3][0], reserveRecipientsLabel(state.quotaPolicy, language)];
        }
        if (policyCorrupt) {
          policyNotice = '<div class="oabc-notice oabc-notice-warning" role="alert" data-quota-policy-corrupt><strong>' +
            (th ? 'นโยบายโควตาไม่พร้อมใช้งาน' : 'Quota policy unavailable') + '</strong><p>' +
            (th
              ? 'ค่าเกณฑ์ที่แสดงเป็นค่าที่ปลอดภัยที่สุด ไม่ใช่ค่าที่บันทึกไว้ — กู้คืนไฟล์ก่อนแก้ไข'
              : 'The thresholds shown are the safest fallback, not the stored values — recover the file before editing') +
            '</p></div>';
        }
      }
      content = policyNotice + '<div class="oabc-settings-list">' + effectiveRows.map(function (row) {
        if (query && (row[0] + ' ' + row[1]).toLocaleLowerCase().indexOf(query) === -1) return '';
        var soon = row[1].indexOf('Coming soon') !== -1 || row[1].indexOf('เร็ว ๆ นี้') !== -1;
        return '<article class="oabc-settings-row"><span><strong>' + escapeHtml(row[0]) + '</strong><small>' + escapeHtml(row[1]) + '</small></span>' + (soon ? '<span class="oabc-tag oabc-tag-unknown">' + (th ? 'เร็ว ๆ นี้' : 'Coming soon') + '</span>' : '<span class="oabc-settings-source">' + (th ? 'ตัวอย่าง' : 'Preview') + '</span>') + '</article>';
      }).join('') + '</div>';
      if (category === 'backup') {
        content = '<div class="oabc-notice oabc-notice-info" data-backup-live-signpost role="note"><strong>' +
          (th ? 'ข้อมูลสำรองและกฎของบอทใช้งานได้จริงบนเครื่องนี้' : 'Backup settings and Bot Rules are live on this PC') + '</strong><p>' +
          (th ? 'เปิดพื้นที่ทำงานในคอนโซลปัจจุบันเพื่อตั้งกำหนดการ โฟลเดอร์ สถานะ ตัวอย่างการกู้คืน และกฎของบอท การเปลี่ยนแปลงต้องใช้รหัสผ่านเจ้าของเครื่อง'
            : 'Open the current console workspace for schedule, folder, status, restore preview and Bot Rules. Changes need the owner password.') +
          '</p><div class="oabc-row">' +
          '<button type="button" class="oabc-primary" data-action="open-backup-workspace" data-legacy-focus="backup">' + (th ? 'เปิดพื้นที่ทำงานสำรองและกฎของบอท' : 'Open live Backup Settings & Bot Rules') + '</button>' +
          '<button type="button" data-action="open-backup-workspace" data-legacy-focus="backup-settings">' + (th ? 'ตั้งค่าข้อมูลสำรอง' : 'Backup settings') + '</button>' +
          '<button type="button" data-action="open-backup-workspace" data-legacy-focus="rules">' + (th ? 'กฎของบอท' : 'Bot Rules') + '</button>' +
          '</div></div>' + content;
      }
    }
    return '<header class="oabc-head"><div><h1>' + (th ? 'ตั้งค่า' : 'Settings') + '</h1><p class="oabc-small">' + (th ? 'ตัวอย่างการตั้งค่าในเครื่อง · ข้อมูลสำรองและกฎของบอทจริงอยู่ในคอนโซลปัจจุบัน' : 'Local settings preview · Live Backup & Bot Rules open in the current console') + '</p></div><span class="oabc-tag oabc-tag-unknown">' + (th ? 'ตัวอย่าง' : 'Preview') + '</span></header>' +
      '<div class="oabc-settings-layout"><nav class="oabc-panel oabc-settings-nav" aria-label="' + (th ? 'หมวดการตั้งค่า' : 'Settings categories') + '"><h2>' + (th ? 'หมวดหมู่' : 'Categories') + '</h2>' + categories + '</nav>' +
      '<section class="oabc-panel oabc-settings-content"><header class="oabc-settings-heading"><div><h2>' + escapeHtml(active[language]) + '</h2><p class="oabc-small">' + (th ? 'แหล่งค่าและสถานะตัวอย่าง' : 'Preview values and sources') + '</p></div><label>' + (th ? 'ค้นหาการตั้งค่า' : 'Find a setting') + '<input type="search" data-settings-query value="' + escapeHtml(state.query || '') + '" placeholder="' + (th ? 'ค้นหา' : 'Search') + '"></label></header>' + content +
      '<div class="oabc-row oabc-row-between oabc-settings-footer"><button type="button" data-action="settings-reset">' + (th ? 'คืนค่าเริ่มต้นของตัวอย่าง' : 'Restore preview defaults') + '</button><span class="oabc-small">' + (th ? 'ค่าตัวอย่างเท่านั้น — การเปลี่ยนแปลงจริงเปิดในพื้นที่ทำงานของคอนโซลปัจจุบัน' : 'Preview values only — live changes open in the current console workspace') + '</span><button type="button" data-action="open-backup-workspace" data-legacy-focus="backup">' + (th ? 'เปิดพื้นที่ทำงานสำรองและกฎของบอท' : 'Open live Backup Settings & Bot Rules') + '</button></div></section></div>' +
      '<p class="oabc-small oabc-settings-appearance">' + (th ? 'ใช้ปุ่มส่วนหัวเพื่อเปลี่ยนภาษา EN/TH และธีมสว่าง/มืด/ตามระบบ' : 'Use the header controls to change EN/TH and light/dark/system.') + '</p><div class="oabc-row oabc-surface-legacy"><button type="button" data-action="open-legacy" data-legacy-tab="settings">' + (th ? 'เปิดคอนโซลปัจจุบัน' : 'Open current console') + '</button></div>';
  }

  function defaultNotificationSettings() {
    return Object.assign({}, NOTIFICATION_DEFAULTS);
  }

  function renderHistoryPage(lang, historyState, liveRecords) {
    var th = normalizeLang(lang) === 'th';
    var state = historyState || {};
    var view = state.view === 'report' ? 'report' : 'history';
    var filters = state.filters || { month: '2026-12', project: 'atlas', bot: 'all', query: '' };
    // An authoritative live snapshot is live even when its history list is
    // empty: never fall back to synthetic fixtures once live data was read.
    var live = Array.isArray(liveRecords);
    var sourceRecords = live ? liveRecords : HISTORY_FIXTURES;
    var ids = filterHistoryFixtures(filters.query, filters.month, filters.project, filters.bot, view, sourceRecords);
    var records = ids.map(function (id) { return sourceRecords.filter(function (item) { return item.id === id; })[0]; });
    var selected = records.filter(function (record) { return record.id === state.selected; })[0] || records[0];
    var tabs = '<div class="oabc-bot-tabs" role="tablist" aria-label="' + (th ? 'มุมมองประวัติ' : 'History views') + '">' +
      '<button type="button" role="tab" data-action="switch-history-view" data-history-view="history" aria-selected="' + (view === 'history') + '">' + (th ? 'ประวัติ' : 'History') + '</button>' +
      '<button type="button" role="tab" data-action="switch-history-view" data-history-view="report" aria-selected="' + (view === 'report') + '">' + (th ? 'รายงาน' : 'Reports') + '</button></div>';
    var filterBar;
    if (live) {
      filterBar = liveHistoryFilterBar(filters, sourceRecords, th);
    } else {
      filterBar = '<div class="oabc-row oabc-history-filters"><label>' + (th ? 'เดือน' : 'Month') + '<select data-history-filter="month"><option value="2026-12"' + (filters.month === '2026-12' ? ' selected' : '') + '>' + (th ? 'ธันวาคม 2026' : 'December 2026') + '</option><option value="all"' + (filters.month === 'all' ? ' selected' : '') + '>' + (th ? 'ทั้งหมด' : 'All months') + '</option></select></label><label>' + (th ? 'โปรเจกต์' : 'Project') + '<select data-history-filter="project"><option value="atlas"' + (filters.project === 'atlas' ? ' selected' : '') + '>Atlas Index</option><option value="all"' + (filters.project === 'all' ? ' selected' : '') + '>' + (th ? 'ทั้งหมด' : 'All projects') + '</option></select></label><label>' + (th ? 'บอท' : 'Bot') + '<select data-history-filter="bot"><option value="all"' + (filters.bot === 'all' ? ' selected' : '') + '>' + (th ? 'บอททั้งหมด' : 'All bots') + '</option><option value="iris"' + (filters.bot === 'iris' ? ' selected' : '') + '>Iris</option></select></label><label class="oabc-history-search">' + (th ? 'ค้นหาประวัติ' : 'Search history') + '<input type="search" data-history-filter="query" value="' + escapeHtml(filters.query || '') + '" placeholder="' + (th ? 'ค้นหา' : 'Search history') + '"></label><span class="oabc-tag oabc-tag-unknown">' + (th ? 'ข้อมูลตัวอย่าง' : 'Preview data') + '</span></div>';
    }
    if (!selected) {
      var emptyTitle = live && sourceRecords.length === 0
        ? (th ? 'ยังไม่มีประวัติที่อ่านได้' : 'No history has been recorded yet')
        : (th ? 'ไม่พบข้อมูลในตัวกรองนี้' : 'No history in this filter');
      return '<header class="oabc-head"><div><h1>' + (th ? 'ประวัติ / รายงาน' : 'History / Reports') + '</h1><p class="oabc-small">' + (th ? 'ประวัติและหลักฐานในเครื่อง' : 'Local versions and archived evidence') + '</p></header>' + tabs + filterBar + '<section class="oabc-panel" data-history-empty><h2>' + escapeHtml(emptyTitle) + '</h2><button type="button" data-action="clear-history-filters">' + (th ? 'ล้างตัวกรอง' : 'Clear filters') + '</button></section>';
    }
    var timeline = '<section class="oabc-panel"><h2>' + (th ? (view === 'history' ? 'ลำดับเหตุการณ์' : 'รายงานที่เก็บไว้') : (view === 'history' ? 'Timeline' : 'Archived reports')) + '</h2><div class="oabc-history-list">' + records.map(function (record) {
      return '<button type="button" class="oabc-history-entry" data-action="select-history-entry" data-history-id="' + escapeHtml(record.id) + '" aria-current="' + (record.id === selected.id) + '"><span>' + escapeHtml(record.title[th ? 'th' : 'en']) + '</span><small>' + escapeHtml(record.at[th ? 'th' : 'en']) + '</small></button>';
    }).join('') + '</div></section>';
    var revisionText = selected.revision != null ? ' · ' + (th ? 'รุ่น' : 'Revision') + ' ' + selected.revision : '';
    var detail = selected.kind === 'history'
      ? '<section class="oabc-panel"><div class="oabc-row oabc-row-between"><h2>' + escapeHtml(selected.title[th ? 'th' : 'en']) + '</h2><button type="button" disabled aria-disabled="true">' + (th ? 'ย้อนกลับ · เร็ว ๆ นี้' : 'Revert · Coming soon') + '</button></div><p class="oabc-small">' + (th ? 'เครื่องเจ้าของ · ' : 'Owner PC · ') + escapeHtml(selected.at[th ? 'th' : 'en']) + ' · ' + escapeHtml(selected.resource) + revisionText + '</p><pre class="oabc-history-diff"><span class="oabc-diff-del">− ' + escapeHtml(selected.before) + '</span>\n<span class="oabc-diff-add">+ ' + escapeHtml(selected.after) + '</span></pre></section>'
      : '<section class="oabc-panel"><h2>' + escapeHtml(selected.title[th ? 'th' : 'en']) + '</h2><p class="oabc-small">' + (th ? 'รายการ · #' : 'Item · #') + (selected.item == null ? '—' : selected.item) + ' · ' + escapeHtml(selected.at[th ? 'th' : 'en']) + ' · ' + (th ? 'คลังในเครื่อง' : 'Local archive') + '</p><p>' + escapeHtml(selected.body[th ? 'th' : 'en']) + '</p><div class="oabc-row"><button type="button" disabled aria-disabled="true">' + (th ? 'เปิดใน Orca · เร็ว ๆ นี้' : 'Open in Orca · Coming soon') + '</button><button type="button" data-action="copy-history-item" data-item-number="' + selected.item + '">' + (th ? 'คัดลอกหมายเลขรายการ' : 'Copy item number') + '</button></div></section>';
    return '<header class="oabc-head"><div><h1>' + (th ? 'ประวัติ / รายงาน' : 'History / Reports') + '</h1><p class="oabc-small">' + (th ? 'เวอร์ชันในเครื่องและหลักฐานที่เก็บไว้' : 'Local versions and archived evidence') + '</p></div></header>' + tabs + filterBar + '<div class="oabc-history-layout">' + timeline + '<div>' + detail + '</div></div>';
  }

  function historyFilterValues(records, key) {
    var seen = Object.create(null);
    var values = [];
    records.forEach(function (record) {
      var value = record && record[key];
      if (typeof value === 'string' && value && value !== 'all' && !seen[value]) {
        seen[value] = true;
        values.push(value);
      }
    });
    return values.sort();
  }

  function liveHistoryFilterBar(filters, records, th) {
    var select = function (key, allLabel) {
      var values = historyFilterValues(records, key);
      var options = '<option value="all"' + (filters[key] === 'all' || !filters[key] ? ' selected' : '') + '>' + allLabel + '</option>' +
        values.map(function (value) {
          return '<option value="' + escapeHtml(value) + '"' + (filters[key] === value ? ' selected' : '') + '>' + escapeHtml(value) + '</option>';
        }).join('');
      return options;
    };
    return '<div class="oabc-row oabc-history-filters"><label>' + (th ? 'เดือน' : 'Month') + '<select data-history-filter="month">' +
      select('month', th ? 'ทั้งหมด' : 'All months') + '</select></label><label>' + (th ? 'โปรเจกต์' : 'Project') + '<select data-history-filter="project">' +
      select('project', th ? 'ทั้งหมด' : 'All projects') + '</select></label><label>' + (th ? 'บอท' : 'Bot') + '<select data-history-filter="bot">' +
      select('bot', th ? 'บอททั้งหมด' : 'All bots') + '</select></label><label class="oabc-history-search">' + (th ? 'ค้นหาประวัติ' : 'Search history') +
      '<input type="search" data-history-filter="query" value="' + escapeHtml(filters.query || '') + '" placeholder="' + (th ? 'ค้นหา' : 'Search history') +
      '"></label><span class="oabc-tag oabc-tag-success">' + (th ? 'อ่านอย่างเดียวสด' : 'Live read-only') + '</span></div>';
  }

  function renderHelpPage(lang, fields, appVersion) {
    var th = normalizeLang(lang) === 'th';
    var draft = buildHelpDraft(fields || HELP_DEFAULT_FIELDS, { lang: lang, appVersion: appVersion });
    var payload = draft.ok ? draft.payload : { title: '', body: '' };
    var issuePreview = draft.ok ? buildHelpIssuePreview(payload) : null;
    var previewView = helpIssuePreviewView(issuePreview, lang);
    var checkbox = function (key, label, checked) {
      return '<label class="oabc-help-option"><input type="checkbox" data-help-field="' + key + '"' + (checked ? ' checked' : '') + '><span>' + label + '</span></label>';
    };
    var title = th ? 'ช่วยเหลือ' : 'Help';
    var draftHeading = th ? 'ตัวอย่างรายงานที่ตรวจข้อมูลแล้ว' : 'Validated issue draft preview';
    var output = '<header class="oabc-head"><div><h1>' + title + '</h1><p class="oabc-small">' +
      (th ? 'คู่มือ บันทึกการเผยแพร่ และรายงานปัญหา' : 'Guides, release notes and issue reporting') +
      '</p></div></header><div class="oabc-grid oabc-grid-help"><section class="oabc-panel"><h2>' +
      (th ? 'เวอร์ชัน' : 'Version') + '</h2><div class="oabc-pair"><span>OABC</span><strong data-help-version>' + escapeHtml(helpVersionLabel(lang, appVersion)) + '</strong></div><p class="oabc-small">' +
      (th ? 'เวอร์ชันที่ติดตั้งบนเครื่องนี้ · คอนโซลในเครื่องพร้อมภาพรวมอ่านอย่างเดียวและพื้นที่ทำงานในเครื่อง' : 'Installed version on this PC · Local-only console with read-only snapshots and live local workspaces.') +
      '</p></section><section class="oabc-panel"><h2>' + (th ? 'เอกสารและข่าวสาร' : 'Documentation and updates') +
      '</h2><p class="oabc-small">' + (th ? 'คู่มือการตั้งค่า สำรองข้อมูล และแก้ปัญหา' : 'Setup, backup and troubleshooting guidance.') +
      '</p><div class="oabc-row"><button type="button" disabled aria-disabled="true">' + (th ? 'เปิดคู่มือ · เร็ว ๆ นี้' : 'Open guide · Coming soon') +
      '</button><button type="button" disabled aria-disabled="true">' + (th ? 'การสนทนา · เร็ว ๆ นี้' : 'Discussions · Coming soon') +
      '</button><button type="button" disabled aria-disabled="true">' + (th ? 'มีอะไรใหม่ · เร็ว ๆ นี้' : 'What’s new · Coming soon') +
      '</button></div></section></div><section class="oabc-panel oabc-help-report"><h2>' + (th ? 'รายงานปัญหา' : 'Report an issue') +
      '</h2><p class="oabc-small">' + (th ? 'เลือกเฉพาะข้อมูลตัวอย่างที่กำหนดไว้ ไม่มีข้อความอิสระ บันทึก หรือข้อมูลจากเครื่อง' :
      'Choose only fixed, pre-reviewed fields. No free text, logs, or machine data are included.') +
      '</p><div class="oabc-pair"><span>' + (th ? 'ปลายทางเมื่อพร้อม' : 'Intended destination') + '</span><strong>4ek-1/orca-agentic-bot-console</strong></div>' +
      '<fieldset class="oabc-help-fields"><legend>' + (th ? 'รวมในตัวอย่าง' : 'Include in draft') + '</legend>' +
      checkbox('appVersion', th ? 'เวอร์ชันแอป' : 'App version', fields.appVersion) +
      checkbox('routeSymptom', th ? 'หน้าจอและอาการตัวอย่าง' : 'Sample page and symptom', fields.routeSymptom) +
      checkbox('environment', th ? 'สภาพแวดล้อมทั่วไป' : 'Broad environment summary', fields.environment) +
      '</fieldset><h3>' + draftHeading + '</h3><pre class="oabc-help-preview" data-help-preview>' + escapeHtml(payload.body) +
      '</pre><h3>' + (th ? 'ตัวอย่าง URL ที่ตรวจแล้ว' : 'Validated issue URL preview') + '</h3><pre class="oabc-help-preview" data-help-url>' +
      escapeHtml(previewView.url) + '</pre><p class="oabc-small" data-help-url-bytes>' +
      previewView.bytesText +
      '</p><div class="oabc-notice oabc-notice-info"><strong>' + (th ? 'ข้อมูลในประวัติเบราว์เซอร์' : 'Browser history') +
      '</strong><p>' + (th ? 'การเปิด GitHub ในอนาคตอาจส่งข้อมูลใน URL และเบราว์เซอร์หรือปลายทางอาจเก็บไว้' :
      'A future GitHub handoff may place draft text in the URL; browsers and the destination may retain it.') +
      '</p></div><div class="oabc-row"><button type="button" data-action="copy-help-draft"' + (draft.ok ? '' : ' disabled') + '>' +
      (th ? 'คัดลอกตัวอย่างที่ตรวจแล้ว' : 'Copy validated draft') + '</button><button type="button" class="oabc-primary" data-action="review-help-draft"' +
      (draft.ok ? '' : ' disabled') + '>' + (th ? 'ตรวจทานตัวอย่าง' : 'Review draft') + '</button></div><div class="oabc-notice oabc-notice-unknown"><strong>' +
      (th ? 'ส่งจากแอป · เร็ว ๆ นี้' : 'Submit from app · Coming soon') + '</strong><p class="oabc-small">' +
      (th ? 'การนำทางภายนอกยังปิดไว้ในรุ่นนี้จนกว่าจะตรวจปลายทางและยืนยันขั้นตอนเปิด' :
      'External issue submission stays disabled in this build until the endpoint and explicit handoff are verified.') +
      '</p></div><div class="oabc-notice oabc-notice-unknown" data-help-url-fallback' +
      (previewView.fallbackHidden ? ' hidden' : '') + '><strong>' +
      (th ? 'URL ยาวเกินขีดจำกัด' : 'URL exceeds the size limit') + '</strong><p class="oabc-small">' +
      (th ? 'คัดลอกฉบับร่างที่ตรวจแล้ว หรือใช้ปัญหาเปล่าเมื่อเปิดใช้การนำทางในรุ่นถัดไป' :
      'Copy the redacted draft or use a blank issue after navigation is enabled in a later release.') +
      '</p><div class="oabc-row"><button type="button" data-action="copy-help-draft">' +
      (th ? 'คัดลอกฉบับร่าง' : 'Copy redacted draft') + '</button><button type="button" disabled aria-disabled="true">' +
      (th ? 'เปิดปัญหาเปล่า · ไม่พร้อมใช้งาน' : 'Open blank issue · Unavailable') +
      '</button></div></div><section class="oabc-modal" data-help-confirm hidden aria-hidden="true" role="dialog" aria-modal="true" aria-labelledby="oabcHelpConfirmTitle"><div class="oabc-modal-panel"><div class="oabc-modal-head"><h2 id="oabcHelpConfirmTitle">' +
      (th ? 'ตรวจทานตัวอย่างรายงาน' : 'Review issue draft') + '</h2></div><p class="oabc-small">' +
      (th ? 'ตัวอย่างนี้ยังไม่ถูกส่งหรือบันทึก การเปิด GitHub จะถูกเพิ่มหลังตรวจสัญญาปลายทาง' :
      'This draft is not sent or saved. GitHub handoff will be enabled after endpoint verification.') +
      '</p><pre class="oabc-help-preview" data-help-confirm-preview>' + escapeHtml(payload.body) +
      '</pre><pre class="oabc-help-preview" data-help-confirm-url>' + escapeHtml(previewView.url) +
      '</pre><div class="oabc-row"><button type="button" data-action="close-help-review">' + (th ? 'กลับไปแก้ตัวเลือก' : 'Back to options') +
      '</button><button type="button" disabled aria-disabled="true">' + (th ? 'เปิด GitHub · ไม่พร้อมใช้งาน' : 'Open GitHub · Unavailable') +
      '</button></div></div></section></section>';
    return output;
  }

  function renderBotsPage(lang, selectedBotId, selectedTab, liveBots, liveMode) {
    var language = normalizeLang(lang);
    var live = liveMode === true;
    var bots = live ? (Array.isArray(liveBots) ? liveBots : []) : READ_ONLY_SURFACES.bots.cards;
    if (live && bots.length === 0) {
      var emptyLiveSubtitle = language === 'th' ? 'รายการอ่านอย่างเดียวสด · บอทในเครื่อง 0 ตัว' : 'Live read-only inventory · 0 local bots';
      return '<header class="oabc-head"><div><h1>' + (language === 'th' ? 'บอท' : 'Bots') + '</h1><p class="oabc-small">' + escapeHtml(emptyLiveSubtitle) + '</p></div><button type="button" disabled aria-disabled="true">' + (language === 'th' ? 'ซิงก์จาก Orca · เร็ว ๆ นี้' : 'Sync from Orca · Coming soon') + '</button></header>' +
        '<section class="oabc-panel oabc-notice oabc-notice-info" data-live-empty="bots" role="status"><strong>' +
        (language === 'th' ? 'ยังไม่มีบอทในเครื่องนี้' : 'No local bots yet') + '</strong><p class="oabc-small">' +
        (language === 'th' ? 'รายการสดจาก Orca ว่างอยู่ · จะแสดงที่นี่เมื่อมีบอทในเครื่อง' : 'The live Orca inventory is empty. Local bots appear here when they exist.') +
        '</p></section>';
    }
    var selected = null;
    bots.forEach(function (bot) { if (bot.id === selectedBotId) selected = bot; });
    if (!selected) {
      var cards = bots.map(function (bot, index) {
        return '<article class="oabc-panel" aria-labelledby="oabc-bot-' + index + '"><div class="oabc-bot-card-head"><h2 id="oabc-bot-' + index + '">' + escapeHtml(bot.title) + '</h2><span class="oabc-tag oabc-tag-' + (bot.kind || (bot.id === 'celadon' ? 'success' : (bot.id === 'iris' ? 'warning' : 'unknown'))) + '">' + escapeHtml(bot.status[language]) + '</span></div><p class="oabc-small">' + escapeHtml(bot.detail[language]) + '</p><ul class="oabc-readonly-list"><li>' + escapeHtml(bot.profile[language]) + '</li></ul><button type="button" data-action="view-bot" data-bot-id="' + escapeHtml(bot.id) + '">' + (language === 'th' ? 'ดูบอท' : 'View bot') + '</button></article>';
      }).join('');
      var subtitle = live
        ? (language === 'th' ? 'รายการอ่านอย่างเดียวสด · บอทในเครื่อง ' + bots.length + ' ตัว' : 'Live read-only inventory · ' + bots.length + ' local bots')
        : READ_ONLY_SURFACES.bots.subtitle[language];
      return '<header class="oabc-head"><div><h1>' + (language === 'th' ? 'บอท' : 'Bots') + '</h1><p class="oabc-small">' + escapeHtml(subtitle) + '</p></div><button type="button" disabled aria-disabled="true">' + (language === 'th' ? 'ซิงก์จาก Orca · เร็ว ๆ นี้' : 'Sync from Orca · Coming soon') + '</button></header><div class="oabc-grid oabc-grid-bots">' + cards + '</div>';
    }

    var tabs = [
      { id: 'identity', en: 'Identity', th: 'อัตลักษณ์' },
      { id: 'skills', en: 'Skills', th: 'สกิล' },
      { id: 'memory', en: 'Memory', th: 'ความจำ' },
      { id: 'models', en: 'Models', th: 'โมเดล' },
      { id: 'backup', en: 'Backup & Restore', th: 'สำรองและกู้คืน' }
    ];
    var activeTab = tabs.some(function (tab) { return tab.id === selectedTab; }) ? selectedTab : 'identity';
    var tabMarkup = tabs.map(function (tab) {
      return '<button type="button" role="tab" data-action="select-bot-tab" data-bot-tab="' + tab.id + '" aria-selected="' + (tab.id === activeTab ? 'true' : 'false') + '">' + (language === 'th' ? tab.th : tab.en) + '</button>';
    }).join('');
    var panelTitle = tabs.filter(function (tab) { return tab.id === activeTab; })[0];
    var body;
    if (activeTab === 'identity') {
      body = '<p class="oabc-small">' + (language === 'th' ? 'แหล่งที่มา · แม่แบบส่วนกลาง + SOUL.md ที่ Orca เป็นเจ้าของ' : 'Source · central template + Orca-owned SOUL.md') + '</p><div class="oabc-notice oabc-notice-info"><strong>' + (language === 'th' ? 'แหล่งข้อมูลอ่านอย่างเดียว' : 'Read-only source') + '</strong><p>' + (language === 'th' ? 'Orca เป็นเจ้าของไฟล์นี้ ตรวจการเปลี่ยนแปลงผ่านการใช้แม่แบบ' : 'Orca owns this file. Review changes through Apply Template.') + '</p></div><pre class="oabc-bot-source">' + escapeHtml(language === 'th' ? 'ส่วนกลาง · ตรวจขอบเขตและหลักฐานรายงาน.\nแทนที่ระดับบอท · เก็บบันทึกการนำไปใช้งานไว้ในเครื่อง.' : 'Central · Review scope and report evidence.\nBot override · Keep deployment notes local.') + '</pre><p class="oabc-small">' + (language === 'th' ? 'การแก้ไขอัตลักษณ์ · รายการ 217 · เร็ว ๆ นี้' : 'Identity editor integration · Item 217 · Coming soon') + '</p>';
    } else if (activeTab === 'skills') {
      body = '<ul class="oabc-readonly-list"><li>' + (language === 'th' ? 'สกิลส่วนกลาง · 2 รายการ' : 'Global skills · 2 indexed') + '</li><li>' + (language === 'th' ? 'สกิลเฉพาะบอท · 1 รายการ' : 'Bot skills · 1 indexed') + '</li><li>' + (language === 'th' ? 'การแก้ไขและนำไปใช้งาน · เร็ว ๆ นี้' : 'Editing and deploy · Coming soon') + '</li></ul>';
    } else if (activeTab === 'memory') {
      body = '<ul class="oabc-readonly-list"><li>' + (language === 'th' ? 'หน่วยความจำบอท · 2 ไฟล์' : 'Bot memory · 2 files') + '</li><li>' + (language === 'th' ? 'Context.md · ใช้ร่วมกัน' : 'Context.md · Shared') + '</li><li>' + (language === 'th' ? 'แก้ไข · เร็ว ๆ นี้' : 'Editing · Coming soon') + '</li></ul>';
    } else if (activeTab === 'models') {
      body = '<ul class="oabc-readonly-list"><li>' + (language === 'th' ? 'โปรไฟล์ที่ใช้ · ' : 'Effective profile · ') + escapeHtml(selected.profile[language]) + '</li><li>' + (language === 'th' ? 'การตั้งค่ามาจากโปรไฟล์และการเชื่อมโยงโปรเจกต์' : 'Settings resolve from profile and project binding') + '</li></ul>';
    } else {
      body = '<ul class="oabc-readonly-list"><li>' + (language === 'th' ? 'ข้อมูลสำรองล่าสุด · ไม่มีข้อมูลตัวอย่าง' : 'Latest backup · No preview snapshot') + '</li><li>' + (language === 'th' ? 'สร้าง / ตรวจ / กู้คืน · เร็ว ๆ นี้' : 'Create / verify / restore · Coming soon') + '</li></ul>' +
        '<section class="oabc-restore-coming-soon" data-restore-coming-soon="disabled" aria-labelledby="oabcRestoreTitle">' +
        '<div class="oabc-restore-copy"><h3 id="oabcRestoreTitle">' + (language === 'th' ? 'กู้คืนจากข้อมูลสำรอง' : 'Restore from backup') + ' <span class="oabc-tag oabc-tag-unknown">' + (language === 'th' ? 'เร็ว ๆ นี้' : 'Coming soon') + '</span></h3>' +
        '<p id="oabcRestoreDescription" class="oabc-small">' + (language === 'th' ? 'การกู้คืนยังใช้ไม่ได้ใน P2 ธุรกรรมการกู้คืนจะมาในอัปเดตเนทีฟภายหลัง หน้านี้ไม่มีการอ่าน เขียน หรือเปลี่ยนไฟล์' : 'Restore is unavailable in P2. The restore transaction ships in a later native update. No files are read, written, or changed here.') + '</p></div>' +
        '<button type="button" class="oabc-restore-coming-soon-button" disabled aria-disabled="true" aria-describedby="oabcRestoreDescription">' + (language === 'th' ? 'กู้คืน · เร็ว ๆ นี้' : 'Restore · Coming soon') + '</button>' +
        '</section>';
    }
    return '<header class="oabc-head"><div><h1>' + escapeHtml(selected.title) + '</h1><p class="oabc-small">' + (language === 'th' ? 'บอทในเครื่อง · ' : 'Local bot · ') + escapeHtml(selected.localId) + ' · ' + escapeHtml(selected.profile[language]) + '</p></div><button type="button" data-action="open-template-preview" data-template-kind="bot-template">' + (language === 'th' ? 'ตรวจทานแม่แบบ' : 'Review template') + '</button></header><div class="oabc-bot-tabs" role="tablist" aria-label="' + (language === 'th' ? 'รายละเอียดบอท' : 'Bot details') + '">' + tabMarkup + '</div><section class="oabc-panel oabc-bot-detail" role="tabpanel"><h2>' + (language === 'th' ? panelTitle.th : panelTitle.en) + '</h2>' + body + '</section><aside class="oabc-bot-multiple"><span>◉ ' + (language === 'th' ? 'หลายเครื่อง · เร็ว ๆ นี้' : 'Multiple machines · Coming soon') + '</span><p class="oabc-small">' + (language === 'th' ? 'ดูบอทและเวิร์กสเปซจากเครื่องที่จับคู่อื่น' : 'View bots and workspaces from other paired machines.') + '</p></aside><button type="button" class="oabc-bot-back" data-action="back-to-bots">' + (language === 'th' ? 'กลับไปยังบอททั้งหมด' : 'All bots') + '</button>';
  }

  function renderProjectsPage(lang, selectedId, liveProjects, liveMode) {
    var language = normalizeLang(lang);
    var live = liveMode === true;
    var projects = live ? (Array.isArray(liveProjects) ? liveProjects : []) : READ_ONLY_SURFACES.projects.cards;
    if (live && projects.length === 0) {
      return '<header class="oabc-head"><div><h1>' + (language === 'th' ? 'โปรเจกต์' : 'Projects') + '</h1><p class="oabc-small">' + (language === 'th' ? 'เวิร์กสเปซ Orca ในเครื่อง' : 'Local Orca workspaces') + '</p></div></header>' +
        '<section class="oabc-panel oabc-notice oabc-notice-info" data-live-empty="projects" role="status"><strong>' +
        (language === 'th' ? 'ยังไม่มีโปรเจกต์ในเครื่องนี้' : 'No local projects yet') + '</strong><p class="oabc-small">' +
        (language === 'th' ? 'รายการสดจาก Orca ว่างอยู่ · จะแสดงที่นี่เมื่อมีโปรเจกต์ที่ผูกไว้' : 'The live Orca inventory is empty. Bound projects appear here when they exist.') +
        '</p></section>';
    }
    var selectedIndex = 0;
    for (var i = 0; i < projects.length; i += 1) {
      if (projects[i].id === selectedId) selectedIndex = i;
    }
    var selected = projects[selectedIndex];
    var choices = projects.map(function (project) {
      var current = project.id === selected.id;
      return '<button type="button" class="oabc-project-choice' + (current ? ' oabc-selected' : '') +
        '" data-action="select-project" data-project-id="' + escapeHtml(project.id) + '" aria-pressed="' +
        (current ? 'true' : 'false') + '">' + escapeHtml(project.title) + '</button>';
    }).join('');
    var profile = selected.rows[0][language].split(' · ').slice(1).join(' · ');
    var skills = selected.rows[1][language].split(' · ').slice(1).join(' · ');
    var context = selected.rows[2][language].split(' · ').slice(1).join(' · ');
    var isAtlas = selected.id === 'atlas';
    var needsTitle = language === 'th' ? 'รอคุณตอบ' : 'Needs you';
    var openItems;
    var workspaces;
    var prLabel;
    var prStatus;
    if (live) {
      openItems = selected.openItems && selected.openItems.length
        ? selected.openItems.map(function (item) {
          return '<li><span>' + escapeHtml((item.reference ? item.reference + ' · ' : '') + item.title[language]) + '</span><strong class="oabc-tag ' + tagClass(item.status) + '">' + escapeHtml(t(language, item.status === 'needs-you' ? 'needsYou' : 'options')) + '</strong></li>';
        }).join('')
        : '<li>' + (language === 'th' ? 'ไม่มีรายการที่เปิดอยู่' : 'No open items') + '</li>';
      workspaces = selected.workspaces && selected.workspaces.length
        ? selected.workspaces.map(function (workspace) {
          return '<li><span>' + escapeHtml(workspace.name) + '</span><strong>' + escapeHtml(workspace.kind) + '</strong></li>';
        }).join('')
        : '<li><span>' + escapeHtml(selected.title) + '</span><strong>' + (language === 'th' ? 'การตั้งค่าในเครื่อง' : 'Local setup') + '</strong></li>';
      prLabel = selected.pr && selected.pr.label ? selected.pr.label : (language === 'th' ? 'ไม่มีคำขอดึงโค้ดที่เปิดอยู่' : 'No open pull requests');
      prStatus = selected.pr && selected.pr.status ? selected.pr.status : (language === 'th' ? 'ไม่มีการตรวจ' : 'No checks');
    } else {
      openItems = isAtlas
        ? '<li><span>#3104 · ' + (language === 'th' ? 'ช่วงเวลาเปิดใช้ Atlas' : 'Atlas rollout window') + '</span><strong class="oabc-tag oabc-tag-warning">' + needsTitle + '</strong></li><li><span>#3107 · ' + (language === 'th' ? 'ตรวจขอบเขตการกู้คืน' : 'Review recovery scope') + '</span><strong class="oabc-tag oabc-tag-warning">' + needsTitle + '</strong></li>'
        : '<li>' + (language === 'th' ? 'ไม่มีรายการที่เปิดอยู่' : 'No open items') + '</li>';
      workspaces = isAtlas
        ? '<li><span>' + (language === 'th' ? 'ทดลองทำดัชนี' : 'Index pilot') + '</span><strong>' + (language === 'th' ? 'การตั้งค่าในเครื่อง' : 'Local setup') + '</strong></li><li><span>review/fixture</span><strong>' + (language === 'th' ? 'เวิร์กทรี' : 'Worktree') + '</strong></li>'
        : '<li><span>' + escapeHtml(selected.title) + '</span><strong>' + (language === 'th' ? 'การตั้งค่าในเครื่อง' : 'Local setup') + '</strong></li>';
      prLabel = isAtlas ? 'PR #48 · Search index' : (language === 'th' ? 'ไม่มีคำขอดึงโค้ดที่เปิดอยู่' : 'No open pull requests');
      prStatus = isAtlas ? (language === 'th' ? 'ผ่านแล้ว' : 'Passed') : (language === 'th' ? 'ไม่มีการตรวจ' : 'No checks');
    }
    var source = live
      ? (language === 'th' ? 'แหล่งข้อมูล · โปรเจกต์ Orca · อ่านอย่างเดียวสด' : 'Source · Orca projects · Live read-only')
      : (language === 'th' ? 'แหล่งข้อมูล · โปรเจกต์ Orca · 08:42 ICT · ตัวอย่าง' : 'Source · Orca projects · 08:42 ICT · Preview');
    var profileNote = live
      ? (language === 'th' ? 'โปรไฟล์ที่ใช้จริงจากโปรเจกต์ · อ่านอย่างเดียว' : 'Effective project profile · Read-only')
      : (isAtlas ? (language === 'th' ? 'แทนที่ระดับโปรเจกต์ · project-bindings.json · ฉบับที่ 3' : 'Project override · project-bindings.json · rev 3') : (language === 'th' ? 'สืบทอด · โปรไฟล์ที่ใช้งาน' : 'Inherited · active profile'));
    return '<header class="oabc-head"><div><h1>' + (language === 'th' ? 'โปรเจกต์' : 'Projects') + '</h1><p class="oabc-small">' + (language === 'th' ? 'เวิร์กสเปซ Orca ในเครื่อง' : 'Local Orca workspaces') + '</p></div></header>' +
      '<div class="oabc-project-layout"><aside class="oabc-panel oabc-project-list"><h2>' + (language === 'th' ? 'โปรเจกต์ในเครื่อง' : 'Local projects') + '</h2><label class="oabc-project-search-label" for="oabcProjectSearch">' + (language === 'th' ? 'ค้นหาโปรเจกต์' : 'Find a project') + '</label><input id="oabcProjectSearch" type="search" data-project-filter placeholder="' + (language === 'th' ? 'ค้นหาโปรเจกต์' : 'Find a project') + '"><div class="oabc-project-choices">' + choices + '</div><p class="oabc-small">' + source + '</p></aside>' +
      '<section class="oabc-project-detail" aria-label="' + escapeHtml(selected.title) + '"><header class="oabc-project-title"><div><h2>' + escapeHtml(selected.title) + '</h2><p class="oabc-small">' + escapeHtml(selected.detail[language]) + '</p></div><button type="button" data-action="open-template-preview" data-template-kind="project-scaffold">' + (language === 'th' ? 'ดูตัวอย่างโครงสร้าง' : 'Preview scaffold') + '</button></header>' +
      '<section class="oabc-panel"><h3>' + (language === 'th' ? 'โปรไฟล์' : 'Profile') + '</h3><p>' + (language === 'th' ? 'โปรไฟล์ที่ใช้' : 'Effective profile') + '</p><div class="oabc-project-value">' + escapeHtml(profile) + '</div><p class="oabc-small">' + profileNote + '</p><p class="oabc-small">' + (language === 'th' ? 'โปรไฟล์หลัก' : 'Canonical profile') + ' · ' + (isAtlas ? 'profiles/atlas-review.json' : 'profiles/balanced.json') + '</p></section>' +
      '<div class="oabc-project-lower"><div class="oabc-project-stack"><section class="oabc-panel"><h3>' + (language === 'th' ? 'ทักษะและความจำ' : 'Skills & Memory') + '</h3><ul class="oabc-project-rows"><li><span>' + (language === 'th' ? 'สกิลโปรเจกต์' : 'Project skills') + '</span><strong>' + escapeHtml(skills) + '</strong></li><li><span>Context.md</span><strong>' + escapeHtml(context) + '</strong></li><li><span>' + (language === 'th' ? 'บันทึกเจ้าของ' : 'Owner notes') + '</span><strong>' + (language === 'th' ? 'ส่วนตัว' : 'Private') + '</strong></li></ul></section><section class="oabc-panel"><h3>' + (language === 'th' ? 'รายการที่เปิดอยู่' : 'Open Items') + '</h3><ul class="oabc-project-rows">' + openItems + '</ul></section></div>' +
      '<div class="oabc-project-stack"><section class="oabc-panel"><h3>' + (language === 'th' ? 'เวิร์กสเปซ' : 'Workspaces') + '</h3><ul class="oabc-project-rows">' + workspaces + '</ul></section><section class="oabc-panel"><h3>' + (language === 'th' ? 'PR และการตรวจสอบ' : 'PR &amp; Checks') + '</h3><ul class="oabc-project-rows"><li><span>' + escapeHtml(prLabel) + '</span><strong class="oabc-tag oabc-tag-success">' + escapeHtml(prStatus) + '</strong></li></ul></section></div></div></section></div>';
  }

  function filterProjectChoices(query, projects) {
    var needle = String(query == null ? '' : query).trim().toLocaleLowerCase();
    var source = Array.isArray(projects) ? projects : READ_ONLY_SURFACES.projects.cards;
    return source.filter(function (project) {
      if (!needle) return true;
      var haystack = [project.title, project.detail.en, project.detail.th]
        .concat(project.rows.map(function (row) { return row.en + ' ' + row.th; }))
        .join(' ').toLocaleLowerCase();
      return haystack.indexOf(needle) !== -1;
    }).map(function (project) { return project.id; });
  }

  function copyText(text, deps) {
    var sources = deps || {};
    var value = String(text == null ? '' : text);
    var nav = sources.navigator || (typeof navigator !== 'undefined' ? navigator : null);
    var clipboard = nav && nav.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      return Promise.resolve()
        .then(function () { return clipboard.writeText(value); })
        .then(function () { return { ok: true, method: 'clipboard' }; })
        .catch(function () { return textareaCopy(value, sources.document); });
    }
    return Promise.resolve(textareaCopy(value, sources.document));
  }

  function textareaCopy(value, doc) {
    var target = doc || (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.createElement !== 'function' || typeof target.execCommand !== 'function') {
      return { ok: false, method: 'none' };
    }
    var area = target.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    target.body.appendChild(area);
    var ok = false;
    try {
      area.select();
      ok = target.execCommand('copy') === true;
    } catch (error) {
      ok = false;
    }
    target.body.removeChild(area);
    return { ok: ok, method: 'textarea' };
  }

  function copyItemNumber(itemNumber, deps) {
    var formatted = formatItemNumber(itemNumber);
    if (!formatted) return Promise.resolve({ ok: false, method: 'none', text: '' });
    return copyText(formatted, deps).then(function (result) {
      return { ok: result.ok, method: result.method, text: formatted };
    });
  }

  // ------------------------------------------------------------- browser UI
  function init(doc, win) {
    var surface = doc.getElementById('oabcSurface');
    if (!surface) return;

    var state = {
      lang: readSharedLanguage(win),
      theme: parseThemePreference(readStorage(win, THEME_STORAGE_KEY)),
      systemDark: systemPrefersDark(win),
      page: 'home',
      selectedProjectId: 'atlas',
      selectedBotId: '',
      selectedBotTab: 'identity',
      helpFields: { appVersion: true, routeSymptom: true, environment: false },
      helpReviewOpen: false,
      historyView: 'history',
      historySelected: 'quota-policy-12',
      historyFilters: { month: '2026-12', project: 'atlas', bot: 'all', query: '' },
      settingsCategory: 'general',
      settingsQuery: '',
      remoteAccess: {
        loaded: false, loading: false, status: null, canManage: false, error: null,
        selectedMode: '', notice: '', noticeKey: '', pendingMode: '',
        requestSeq: 0, visitId: 0, hintHandledMode: '', pendingHintMode: '', snapshotMode: ''
      },
      notificationDraft: defaultNotificationSettings(),
      notificationSeen: Object.create(null),
      templatePreview: '',
      templatePreviewTrigger: null,
      home: null,
      rawFixture: null,
      homeError: null,
      snapshotRaw: null,
      snapshotView: null,
      snapshotRevision: -1,
      snapshotStale: false,
      snapshotStaleAt: '',
      snapshotError: '',
      authFailed: false,
      localOnlyDenied: false,
      pendingRevision: null,
      followUpAttempts: 0,
      fallbackTimer: null,
      fallbackRetries: 0,
      liveMode: 'fixture',
      eventSource: null,
      sseReconnectTimer: null,
      sseReconnectAttempts: 0,
      sseStabilityTimer: null,
      pollTimer: null,
      refreshInFlight: false,
      refreshPromise: null,
      liveStarted: false,
      // Guard 11.7: a restart advances the epoch. Every read, stream and timer
      // chain remembers the epoch it started in and is inert once it changes.
      liveEpoch: 0,
      lifecycleBound: false,
      disposed: false,
      paletteOpen: false,
      paletteIndex: 0,
      paletteResults: [],
      drawerOpen: false,
      legacyOpen: false,
      lastTrigger: null
    };

    var rail = doc.getElementById('oabcRail');
    var menuButton = doc.getElementById('oabcMenu');
    var drawerScrim = doc.getElementById('oabcScrim');
    var palette = doc.getElementById('oabcPalette');
    var paletteInput = doc.getElementById('oabcPaletteInput');
    var paletteResultsHost = doc.getElementById('oabcPaletteResults');
    var paletteEmpty = doc.getElementById('oabcPaletteEmpty');
    var homeHost = doc.getElementById('oabcHome');
    var comingHost = doc.getElementById('oabcComing');
    var statusHost = doc.getElementById('oabcStatus');
    var themeButton = doc.getElementById('oabcTheme');
    var langButton = doc.getElementById('oabcLang');
    var shell = doc.getElementById('shell');
    var legacy = doc.getElementById('legacySurface');
    var backHome = doc.getElementById('oabcBackHome');
    var legacyApp = win && win.OrcaApp;
    if (legacyApp && typeof legacyApp.onAuthLoss === 'function') {
      legacyApp.onAuthLoss(resetRemoteOnAuthLoss);
    }

    applyTheme();
    applyLanguage();
    bind();
    if (shellVisible()) {
      onHashChange();
      loadHome();
    }

    function bind() {
      doc.addEventListener('keydown', onKeyDown);
      if (menuButton) menuButton.addEventListener('click', function () { setDrawer(!state.drawerOpen); });
      if (drawerScrim) drawerScrim.addEventListener('click', function () { setDrawer(false); });
      var drawerClosers = doc.querySelectorAll('[data-drawer-close]');
      Array.prototype.forEach.call(drawerClosers, function (button) {
        button.addEventListener('click', function () { setDrawer(false); });
      });
      var searchButton = doc.getElementById('oabcSearchButton');
      if (searchButton) searchButton.addEventListener('click', openPalette);
      if (themeButton) themeButton.addEventListener('click', cycleTheme);
      if (langButton) langButton.addEventListener('click', toggleLanguage);
      if (paletteInput) {
        paletteInput.addEventListener('input', function () { refreshPalette(paletteInput.value); });
      }
      if (paletteResultsHost) paletteResultsHost.addEventListener('click', function (event) {
        var option = event.target.closest('[data-palette-id]');
        if (!option) return;
        var entry = findPalette(option.getAttribute('data-palette-id'));
        if (entry) runPalette(entry);
      });
      var closers = doc.querySelectorAll('[data-close-palette]');
      Array.prototype.forEach.call(closers, function (button) {
        button.addEventListener('click', closePalette);
      });
      if (homeHost) homeHost.addEventListener('click', onHomeAction);
      if (comingHost) {
        comingHost.addEventListener('click', onHomeAction);
        comingHost.addEventListener('input', onSurfaceInput);
        comingHost.addEventListener('change', onSurfaceChange);
      }
      var navLinks = doc.querySelectorAll('[data-page]');
      Array.prototype.forEach.call(navLinks, function (link) {
        link.addEventListener('click', function (event) {
          event.preventDefault();
          goToPage(link.getAttribute('data-page'));
          if (state.drawerOpen) setDrawer(false);
        });
      });
      if (backHome) backHome.addEventListener('click', showOabc);
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('hashchange', onHashChange);
        win.addEventListener('popstate', onHashChange);
      }
      var mq = win && typeof win.matchMedia === 'function'
        ? win.matchMedia('(prefers-color-scheme: dark)')
        : null;
      if (mq) {
        var onChange = function () { state.systemDark = !!mq.matches; applyTheme(); };
        if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
        else if (typeof mq.addListener === 'function') mq.addListener(onChange);
      }
      var narrow = narrowQuery(win);
      if (narrow) {
        var sync = function () { syncRailAccess(); };
        if (typeof narrow.addEventListener === 'function') narrow.addEventListener('change', sync);
        else if (typeof narrow.addListener === 'function') narrow.addListener(sync);
      }
      syncRailAccess();
      if (shell && typeof win.MutationObserver === 'function') {
        var observer = new win.MutationObserver(function () {
          if (shellVisible()) {
            // Guard 11.7: the shell is shown again only by a valid first read or
            // resume, so this is the sign-in that may restart a stopped refresh.
            if (liveStopped()) restartLiveRefresh();
            else if (!state.home && !state.homeError) loadHome();
          }
          syncRailAccess();
        });
        observer.observe(shell, { attributes: true, attributeFilter: ['class'] });
      }
    }

    function onKeyDown(event) {
      var isPaletteShortcut = (event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'k';
      if (isPaletteShortcut) {
        event.preventDefault();
        openPalette();
        return;
      }
      if (event.key === 'Escape') {
        if (state.templatePreview) {
          event.preventDefault();
          closeTemplatePreview();
          return;
        }
        if (state.helpReviewOpen) {
          event.preventDefault();
          closeHelpReview();
          return;
        }
        if (state.paletteOpen) {
          event.preventDefault();
          closePalette();
          return;
        }
        if (state.drawerOpen) {
          event.preventDefault();
          setDrawer(false);
        }
        return;
      }
      if (state.templatePreview && event.key === 'Tab') {
        var templateDialog = comingHost && comingHost.querySelector('[data-template-preview]');
        var templateControls = templateDialog && templateDialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        if (templateControls && templateControls.length) {
          var firstTemplateControl = templateControls[0];
          var lastTemplateControl = templateControls[templateControls.length - 1];
          if (event.shiftKey && (doc.activeElement === firstTemplateControl || !templateDialog.contains(doc.activeElement))) {
            event.preventDefault();
            lastTemplateControl.focus();
          } else if (!event.shiftKey && doc.activeElement === lastTemplateControl) {
            event.preventDefault();
            firstTemplateControl.focus();
          }
        }
        return;
      }
      if (!state.paletteOpen) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        movePalette(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        movePalette(-1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        setPaletteIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setPaletteIndex(state.paletteResults.length - 1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        var entry = state.paletteResults[state.paletteIndex];
        if (entry) runPalette(entry);
      } else if (event.key === 'Tab') {
        trapPaletteFocus(event);
      }
    }

    function trapPaletteFocus(event) {
      if (!palette) return;
      var focusable = palette.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && doc.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && doc.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    function applyTheme() {
      var resolved = resolveTheme(state.theme, state.systemDark);
      surface.setAttribute('data-theme', resolved);
      surface.setAttribute('data-theme-preference', state.theme);
      if (themeButton) {
        var name = t(state.lang, state.theme === 'system' ? 'themeSystem' : state.theme === 'light' ? 'themeLight' : 'themeDark');
        var label = t(state.lang, 'changeTheme') + ' · ' + name;
        themeButton.setAttribute('aria-label', label);
        themeButton.setAttribute('title', label);
      }
    }

    function cycleTheme() {
      state.theme = nextTheme(state.theme);
      writeStorage(win, THEME_STORAGE_KEY, state.theme);
      applyTheme();
    }

    function updateModeBadge() {
      var badge = doc.getElementById('oabcModeBadge');
      if (!badge) return;
      var live = !!state.snapshotView;
      var signedOut = !!state.authFailed;
      var mode = signedOut ? 'signed-out' : (live ? 'live' : 'preview');
      var th = state.lang === 'th';
      badge.setAttribute('data-mode', mode);
      if (badge.classList) {
        badge.classList.toggle('oabc-preview', mode === 'preview');
        badge.classList.toggle('oabc-live', mode === 'live');
        badge.classList.toggle('oabc-signed-out', mode === 'signed-out');
      }
      var en = badge.querySelector ? badge.querySelector('[data-mode-label-en]') : null;
      var thai = badge.querySelector ? badge.querySelector('[data-mode-label-th]') : null;
      if (en) en.textContent = mode === 'live' ? 'Live read-only' : (mode === 'preview' ? 'Preview data' : (state.localOnlyDenied ? 'Local only' : 'Signed out'));
      if (thai) thai.textContent = mode === 'live' ? 'อ่านอย่างเดียวสด' : (mode === 'preview' ? 'ข้อมูลตัวอย่าง' : (state.localOnlyDenied ? 'ใช้ได้เฉพาะบนเครื่องนี้' : 'ออกจากระบบ'));
      var title = mode === 'live'
        ? (th ? 'อ่านอย่างเดียวสด · ข้อมูลจาก Orca' : 'Live read-only · Orca snapshot')
        : mode === 'preview'
          ? (th ? 'ข้อมูลตัวอย่าง · ไม่ได้อ่าน Orca จริง' : 'Preview data · Synthetic fixture')
          : state.localOnlyDenied
            ? (th ? 'ต้องใช้เครื่องคอมหลัก · ข้อมูลสดใช้ได้เฉพาะบนเครื่องนี้' : 'Owner PC required · Live reads are local-only')
            : (th ? 'เซสชันสิ้นสุดแล้ว · กรุณาเข้าสู่ระบบ' : 'Signed out · Sign in again to continue');
      badge.setAttribute('title', title);
    }

    function applyLanguage() {
      surface.setAttribute('data-lang', state.lang);
      surface.setAttribute('lang', state.lang);
      if (doc.documentElement && typeof doc.documentElement.setAttribute === 'function') {
        doc.documentElement.setAttribute('lang', state.lang);
      }
      writeStorage(win, LANG_STORAGE_KEY, state.lang);
      writeStorage(win, LEGACY_LANG_STORAGE_KEY, state.lang);
      if (langButton) {
        var label = t(state.lang, 'changeLanguage');
        langButton.setAttribute('aria-label', label);
        langButton.setAttribute('title', label);
      }
      if (menuButton) {
        menuButton.setAttribute('aria-label', t(state.lang, 'menu'));
      }
      var searchButton = doc.getElementById('oabcSearchButton');
      if (searchButton) searchButton.setAttribute('aria-label', t(state.lang, 'searchConsole'));
      if (state.snapshotRaw) {
        var liveView = createLiveSnapshotView(state.snapshotRaw, state.lang, state.snapshotStale);
        if (liveView.ok) {
          state.snapshotView = liveView;
          state.home = liveView.home;
          state.snapshotStaleAt = liveView.home.checkedTime;
        }
      } else if (state.rawFixture) {
        var view = createHomeView(state.rawFixture, state.lang);
        if (view.ok) state.home = view.model;
      }
      if (state.home) renderHomeNow(false);
      if (state.page !== 'home') renderComingNow(false);
      if (state.paletteOpen) refreshPalette(paletteInput ? paletteInput.value : '');
      applyTheme();
      updateModeBadge();
    }

    function toggleLanguage() {
      state.lang = state.lang === 'en' ? 'th' : 'en';
      applyLanguage();
    }

    function renderGate() {
      return (win && win.OrcaRenderGate) || (typeof globalThis !== 'undefined' ? globalThis.OrcaRenderGate : null);
    }

    function clearSurfacePasswords(scope) {
      if (!scope) return;
      var gate = renderGate();
      if (gate && typeof gate.clearPasswords === 'function') {
        gate.clearPasswords(scope);
        return;
      }
      if (typeof scope.querySelectorAll !== 'function') return;
      Array.prototype.forEach.call(scope.querySelectorAll('input[type="password"]'), function (input) {
        try { input.value = ''; } catch (error) { /* ignore */ }
      });
    }

    function drawHost(root, paint, background) {
      if (!root || typeof paint !== 'function') return;
      var gate = renderGate();
      if (gate && typeof gate.draw === 'function') {
        gate.draw(root, paint, background);
        return;
      }
      paint();
    }

    function homeHtml() {
      if (state.authFailed) {
        var titleKey = state.localOnlyDenied ? 'localOnlyTitle' : 'sessionExpiredTitle';
        var detailKey = state.localOnlyDenied ? 'localOnlyDetail' : 'sessionExpiredDetail';
        return '<section class="oabc-panel oabc-notice oabc-notice-warning" role="alert">' +
          '<strong>' + escapeHtml(t(state.lang, titleKey)) + '</strong>' +
          '<p class="oabc-small">' + escapeHtml(t(state.lang, detailKey)) + '</p></section>';
      }
      if (state.home) return renderHome(state.home);
      if (state.homeError) {
        return '<section class="oabc-panel oabc-notice oabc-notice-danger" role="alert">' +
          '<strong>' + escapeHtml(t(state.lang, 'fixtureError')) + '</strong>' +
          '<p class="oabc-small">' + escapeHtml(state.homeError) + '</p>' +
          '<div class="oabc-row"><button type="button" data-action="retry-home">' +
          escapeHtml(t(state.lang, 'retry')) + '</button></div></section>';
      }
      return '<p class="oabc-small" role="status">' + escapeHtml(t(state.lang, 'loading')) + '</p>';
    }

    function showHomeLoading() {
      if (!homeHost) return;
      renderHomeNow(true);
    }

    function httpFetch(url, options) {
      if (win && typeof win.fetch === 'function') return win.fetch(url, options);
      return fetch(url, options);
    }

    function snapshotFetch() {
      var app = win && win.OrcaApp;
      var requestSessionNumber = app && typeof app.getAuthSessionNumber === 'function'
        ? app.getAuthSessionNumber() : null;
      return httpFetch(SNAPSHOT_URL, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (response) {
          if (!response.ok) {
            var error = new Error('snapshot-http-' + response.status);
            error.status = response.status;
            error.authSessionNumber = requestSessionNumber;
            if (typeof response.json !== 'function') throw error;
            return Promise.resolve().then(function () { return response.json(); }).catch(function () {
              return null;
            }).then(function (body) {
              if (isPlainObject(body) && typeof body.code === 'string') error.code = body.code;
              throw error;
            });
          }
          return response.json();
        });
    }

    function applySnapshot(raw, options) {
      var stale = !!(options && options.stale);
      var view = createLiveSnapshotView(raw, state.lang, stale);
      if (!view.ok) return false;
      var firstLive = !state.snapshotView;
      state.snapshotRaw = raw;
      state.snapshotView = view;
      state.snapshotRevision = view.revision;
      state.snapshotStale = stale;
      state.snapshotStaleAt = view.home.checkedTime;
      state.snapshotError = '';
      state.authFailed = false;
      state.localOnlyDenied = false;
      state.home = view.home;
      state.homeError = null;
      state.liveMode = 'live';
      updateModeBadge();
      if (firstLive) {
        // Live records are keyed by the real DATA_DIR month/project/bot, so the
        // fixture defaults would hide them. Start wide and let the filters narrow.
        state.historyFilters = { month: 'all', project: 'all', bot: 'all', query: state.historyFilters.query || '' };
        if (view.history.length && !view.history.some(function (record) { return record.id === state.historySelected; })) {
          state.historySelected = view.history[0].id;
        }
        if (view.projects.length && !view.projects.some(function (project) { return project.id === state.selectedProjectId; })) {
          state.selectedProjectId = view.projects[0].id;
        }
      }
      noteRemoteSnapshot(view.remoteAccessSummary && view.remoteAccessSummary.mode);
      renderCurrentViews(true);
      return true;
    }

    function refreshSnapshot() {
      if (state.refreshInFlight) return state.refreshPromise || Promise.resolve(false);
      var epoch = state.liveEpoch;
      state.refreshInFlight = true;
      state.refreshPromise = snapshotFetch().then(function (raw) {
        // A read from before a restart changes nothing, whatever it carries.
        if (epoch !== state.liveEpoch) return false;
        state.refreshInFlight = false;
        var revision = Number.isInteger(raw && raw.revision) ? raw.revision : -1;
        // A malformed or invalid 200 response is a failed read, not a fresh
        // snapshot: enter the same failure path as a network error so last-good
        // data is clearly marked stale instead of looking current.
        if (revision < 0) return finishSnapshotRefresh(markSnapshotFailure('snapshot-revision'));
        var view = createLiveSnapshotView(raw, state.lang, false);
        if (!view.ok) return finishSnapshotRefresh(markSnapshotFailure(view.reason));
        var applied = false;
        if (!state.snapshotView || state.snapshotStale || revision > state.snapshotRevision) {
          applied = applySnapshot(raw, { firstLive: !state.snapshotView });
        }
        return finishSnapshotRefresh(applied);
      }).catch(function (error) {
        if (epoch !== state.liveEpoch) return false;
        state.refreshInFlight = false;
        var status = Number(error && error.status);
        if (status === 401 || status === 403) {
          var app = win && win.OrcaApp;
          var currentSessionNumber = app && typeof app.getAuthSessionNumber === 'function'
            ? app.getAuthSessionNumber() : null;
          if (typeof error.authSessionNumber === 'number' && typeof currentSessionNumber === 'number'
            && error.authSessionNumber < currentSessionNumber) {
            return finishSnapshotRefresh(false);
          }
          return finishSnapshotRefresh(handleAuthFailure(status, error.authSessionNumber, error.code));
        }
        return finishSnapshotRefresh(markSnapshotFailure(String(error && error.message ? error.message : error)));
      });
      return state.refreshPromise;
    }

    function isLocalOnlyDenial(status, code) {
      return Number(status) === 403 && (code === 'PC_ONLY_ACTION' || code === 'LOCAL_ONLY');
    }

    function handleAuthFailure(status, requestSessionNumber, code) {
      // 401/403 is terminal for this session, not a transient network error.
      // A local-only 403 is a policy denial: stop the live channel without
      // signing the remote console out. The legacy auth controller owns the one
      // shared auth-loss cleanup for revoked sessions and expired tokens.
      var localOnly = isLocalOnlyDenial(status, code);
      var app = win && win.OrcaApp;
      if (!localOnly && app && typeof app.handleUnauthorized === 'function') {
        // The sign-in form belongs to the legacy console, so its notice uses
        // that console's language, which can differ from the OABC one.
        var noticeLang = typeof app.legacyLanguage === 'function' ? app.legacyLanguage() : state.lang;
        app.handleUnauthorized(t(noticeLang, 'sessionExpiredDetail'), requestSessionNumber);
      } else if (!localOnly) {
        var shell = doc.getElementById('shell');
        var auth = doc.getElementById('auth');
        var boot = doc.getElementById('boot');
        if (shell) shell.classList.add('hidden');
        if (auth) auth.classList.remove('hidden');
        if (boot) boot.classList.add('hidden');
        var gate = renderGate();
        if (gate && typeof gate.cancel === 'function') gate.cancel();
        clearSurfacePasswords(surface);
        clearSurfacePasswords(legacy);
        resetRemoteOnAuthLoss();
      }
      state.authFailed = true;
      state.localOnlyDenied = localOnly;
      state.snapshotRaw = null;
      state.snapshotView = null;
      state.snapshotRevision = -1;
      state.snapshotStale = false;
      state.snapshotStaleAt = '';
      state.snapshotError = localOnly ? 'local-only' : 'auth-' + status;
      state.home = null;
      state.homeError = null;
      state.liveMode = 'unauthenticated';
      state.pendingRevision = null;
      state.selectedBotId = '';
      state.templatePreview = '';
      state.templatePreviewTrigger = null;
      closeEventStream();
      clearEventReconnect();
      clearPendingRevision();
      updateModeBadge();
      if (state.pollTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.pollTimer);
      state.pollTimer = null;
      // Hidden shells keep their last rendered markup. Clear the Projects/Bots
      // surface too, not only Home, so a signed-out tab retains no live data.
      if (comingHost) drawHost(comingHost, function () { comingHost.innerHTML = ''; }, false);
      if (homeHost) drawHost(homeHost, function () { homeHost.innerHTML = homeHtml(); }, false);
      return false;
    }

    function markSnapshotFailure(reason) {
      state.snapshotError = reason;
      if (state.snapshotRaw) {
        // Last-good stays visible with an explicit stale indicator; never blank
        // the current view just because one read failed.
        applySnapshot(state.snapshotRaw, { stale: true });
      }
      return false;
    }

    function hasPendingRevision() {
      return Number.isInteger(state.pendingRevision) && state.pendingRevision > state.snapshotRevision;
    }

    function clearPendingRevisionRetry() {
      if (state.fallbackTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.fallbackTimer);
      state.fallbackTimer = null;
      state.fallbackRetries = 0;
    }

    function clearPendingRevision() {
      state.pendingRevision = null;
      state.followUpAttempts = 0;
      clearPendingRevisionRetry();
    }

    function schedulePendingRevisionRetry() {
      // Exhausting the immediate follow-ups must not drop a revision that is
      // still ahead of the displayed snapshot. These bounded fast retries give
      // it extra chances; once the budget ends the revision is retained so the
      // normal poll keeps retrying at its regular interval.
      if (state.disposed || !hasPendingRevision()) return;
      if (state.fallbackTimer || !win || typeof win.setTimeout !== 'function') return;
      if (state.fallbackRetries >= LIVE_FALLBACK_RETRY_LIMIT) {
        // Bounded: the fast retry budget ends here, but the revision stays
        // pending. Keeping it means schedulePoll no longer lets a healthy
        // stream suppress the normal poll, so the view still catches up at the
        // regular interval. It is cleared only on catch-up, logout or teardown.
        return;
      }
      state.fallbackRetries += 1;
      state.fallbackTimer = win.setTimeout(function () {
        state.fallbackTimer = null;
        if (state.disposed) { clearPendingRevision(); return; }
        if (!hasPendingRevision()) { clearPendingRevision(); return; }
        refreshSnapshot();
      }, LIVE_FALLBACK_RETRY_MS);
    }

    function finishSnapshotRefresh(applied) {
      if (!hasPendingRevision()) {
        clearPendingRevision();
        return applied;
      }
      // A revision notification arrived while this older request was in flight
      // and the response did not include it. Refetch immediately so the newer
      // event is never dropped (the healthy stream disables polling).
      if (state.followUpAttempts >= LIVE_FOLLOW_UP_LIMIT) {
        state.followUpAttempts = 0;
        schedulePendingRevisionRetry();
        return applied;
      }
      state.followUpAttempts += 1;
      return refreshSnapshot().then(function (next) { return applied || next; });
    }

    function loadFixture() {
      return httpFetch(FIXTURE_URL, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (response) {
          if (!response.ok) throw new Error('fixture-http-' + response.status);
          return response.json();
        })
        .then(function (raw) {
          var view = createHomeView(raw, state.lang);
          if (!view.ok) throw new Error(view.reason);
          if (state.snapshotView) return true;
          state.rawFixture = raw;
          state.home = view.model;
          state.liveMode = 'fixture';
          updateModeBadge();
          renderHomeNow(true);
          return true;
        })
        .catch(function (error) {
          if (state.snapshotView) return false;
          state.homeError = String(error && error.message ? error.message : error);
          renderHomeNow(true);
          return false;
        });
    }

    function loadHome(options) {
      var restart = !!(options && options.restart);
      var epoch = state.liveEpoch;
      state.homeError = null;
      state.snapshotError = '';
      if (!state.snapshotView) {
        state.home = null;
        state.rawFixture = null;
        showHomeLoading();
      }
      refreshSnapshot().then(function (applied) {
        if (epoch !== state.liveEpoch) return;
        if (state.authFailed) return;
        if (restart && !shellVisible()) {
          // Signed out again while the restart read was running: stay stopped so
          // the next valid sign-in restarts it.
          state.disposed = true;
          return;
        }
        if (applied || (restart && state.snapshotView)) {
          startLiveRefresh();
          return;
        }
        // Static / offline fixture mode: no authenticated snapshot route. Try the
        // synthetic fixture once; if a last-good live snapshot exists we keep it.
        if (state.snapshotView) return;
        loadFixture().then(function () {
          if (!state.snapshotView) startFixtureFallback();
        });
      });
    }

    function startFixtureFallback() {
      // The fixture has no revision stream, but focus/visibility and a bounded
      // poll still let a later authenticated snapshot take over without a reload.
      startLiveRefresh();
    }

    function renderCurrentViews(background) {
      if (state.page === 'home') renderHomeNow(background);
      else renderComingNow(background);
    }

    function liveSurfaceState() {
      if (!state.snapshotView) return null;
      return {
        projects: state.snapshotView.projects,
        bots: state.snapshotView.bots,
        history: state.snapshotView.history,
        quotaPolicy: state.snapshotView.quotaPolicy,
        stale: state.snapshotStale,
        checkedTime: state.snapshotStaleAt || state.snapshotView.home.checkedTime
      };
    }

    function currentHistoryRecords() {
      // Once a live snapshot exists its history is authoritative even when the
      // list is empty; only fall back to fixtures before the first live read.
      return state.snapshotView ? state.snapshotView.history : HISTORY_FIXTURES;
    }

    function visibleHistoryIds(view) {
      return filterHistoryFixtures(
        state.historyFilters.query,
        state.historyFilters.month,
        state.historyFilters.project,
        state.historyFilters.bot,
        view,
        currentHistoryRecords()
      );
    }

    function focusHistoryEntry(id) {
      if (!comingHost || typeof comingHost.querySelectorAll !== 'function') return;
      // Match by attribute value instead of building a selector from a live ID,
      // so hostile IDs cannot escape the selector either.
      var entries = comingHost.querySelectorAll('[data-history-id]');
      Array.prototype.forEach.call(entries, function (entry) {
        if (entry && typeof entry.getAttribute === 'function' && entry.getAttribute('data-history-id') === id) {
          entry.focus();
        }
      });
    }

    function parseEventPayload(event) {
      try {
        var data = event && event.data;
        if (typeof data === 'string') data = JSON.parse(data);
        if (!isPlainObject(data)) return null;
        return {
          revision: Number.isInteger(data.revision) ? data.revision : -1,
          observedAt: typeof data.observedAt === 'string' ? data.observedAt : ''
        };
      } catch (error) {
        return null;
      }
    }

    function onSnapshotEvent(event) {
      var payload = parseEventPayload(event);
      if (!payload) return;
      // Receiving a valid frame proves the stream is healthy; only now is the
      // reconnect backoff safe to reset.
      markEventStreamHealthy();
      if (shouldApplyRevision(state.snapshotRevision, payload.revision) || state.snapshotStale) {
        if (Number.isInteger(payload.revision) && payload.revision >= 0 &&
            (!Number.isInteger(state.pendingRevision) || payload.revision > state.pendingRevision)) {
          // Remember the highest revision seen while a fetch may be in flight.
          // A fresh notification also gets a fresh bounded retry budget.
          state.pendingRevision = payload.revision;
          state.followUpAttempts = 0;
          clearPendingRevisionRetry();
        }
        refreshSnapshot();
      }
    }

    function closeEventStream() {
      clearEventStability();
      if (state.eventSource && typeof state.eventSource.close === 'function') state.eventSource.close();
      state.eventSource = null;
    }

    function clearEventStability() {
      if (state.sseStabilityTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.sseStabilityTimer);
      state.sseStabilityTimer = null;
    }

    function markEventStreamHealthy() {
      state.sseReconnectAttempts = 0;
      clearEventStability();
    }

    function clearEventReconnect() {
      if (state.sseReconnectTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.sseReconnectTimer);
      state.sseReconnectTimer = null;
    }

    function scheduleEventReconnect() {
      if (state.disposed || state.authFailed) return;
      if (state.sseReconnectTimer || !win || typeof win.setTimeout !== 'function') return;
      if (state.sseReconnectAttempts >= SSE_RECONNECT_ATTEMPT_LIMIT) return;
      var delay = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_BASE_MS * Math.pow(2, state.sseReconnectAttempts));
      state.sseReconnectAttempts += 1;
      state.sseReconnectTimer = win.setTimeout(function () {
        state.sseReconnectTimer = null;
        if (state.disposed || state.authFailed) return;
        openEventStream();
      }, delay);
    }

    function schedulePoll() {
      if (state.pollTimer || state.disposed || state.authFailed || !win || typeof win.setTimeout !== 'function') return;
      var epoch = state.liveEpoch;
      state.pollTimer = win.setTimeout(function () {
        state.pollTimer = null;
        if (epoch !== state.liveEpoch) return;
        if (state.disposed || state.authFailed) return;
        if (doc.visibilityState === 'hidden') { schedulePoll(); return; }
        // A healthy event stream already covers changes; poll only as a fallback.
        // Keep polling while a pending revision is still unresolved so a missed
        // catch-up cannot leave the view stale.
        if (state.eventSource && state.eventSource.readyState === 1 && !hasPendingRevision()) { schedulePoll(); return; }
        var next = function () { if (epoch === state.liveEpoch) schedulePoll(); };
        refreshSnapshot().then(next, next);
      }, LIVE_POLL_INTERVAL_MS);
    }

    function openEventStream() {
      var EventSourceCtor = win && typeof win.EventSource === 'function' ? win.EventSource : null;
      if (!EventSourceCtor) { schedulePoll(); return; }
      if (state.disposed || state.authFailed) return;
      // Never two streams: a stream that is still open is the one stream.
      if (state.eventSource) return;
      clearEventReconnect();
      var epoch = state.liveEpoch;
      var source;
      try {
        source = new EventSourceCtor(EVENTS_URL);
        state.eventSource = source;
      } catch (error) {
        state.eventSource = null;
        scheduleEventReconnect();
        schedulePoll();
        return;
      }
      // A stream from before a restart (or one already replaced) is inert.
      var current = function () { return state.eventSource === source && epoch === state.liveEpoch; };
      source.addEventListener('snapshot-changed', function (event) { if (current()) onSnapshotEvent(event); });
      if (typeof source.addEventListener === 'function') {
        source.addEventListener('open', function () {
          if (!current()) return;
          if (state.disposed || state.authFailed) return;
          // Do not reset backoff on `open` alone: a stream that opens and drops
          // immediately would otherwise reconnect every base interval. Reset
          // only after the stream stays healthy for the stability threshold.
          clearEventStability();
          state.sseStabilityTimer = win.setTimeout(function () {
            state.sseStabilityTimer = null;
            if (!current()) return;
            if (state.disposed || state.authFailed) return;
            state.sseReconnectAttempts = 0;
          }, SSE_RECONNECT_STABILITY_MS);
        });
      }
      source.onmessage = function (event) { if (current()) onSnapshotEvent(event); };
      source.onerror = function () {
        if (!current()) return;
        closeEventStream();
        if (state.disposed || state.authFailed) return;
        // The EventSource API hides the HTTP status, so probe once: a revoked
        // session returns 401/403 and must stop reconnecting and leave the live
        // view immediately instead of polling stale data.
        var after = function () {
          if (epoch !== state.liveEpoch) return;
          if (state.disposed || state.authFailed) return;
          scheduleEventReconnect();
          schedulePoll();
        };
        refreshSnapshot().then(after, after);
      };
    }

    function refreshOnAttention() {
      if (state.disposed || state.authFailed) return;
      if (doc.visibilityState === 'hidden') return;
      refreshSnapshot();
    }

    function startLiveRefresh() {
      if (state.liveStarted || state.disposed) return;
      state.liveStarted = true;
      if (!state.lifecycleBound) {
        state.lifecycleBound = true;
        if (typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', refreshOnAttention);
        if (typeof doc.addEventListener === 'function') doc.addEventListener('focus', refreshOnAttention);
        if (win && typeof win.addEventListener === 'function') {
          win.addEventListener('focus', refreshOnAttention);
          win.addEventListener('pagehide', stopLiveRefresh);
          win.addEventListener('beforeunload', stopLiveRefresh);
        }
        var logoutButton = doc.getElementById('logout');
        if (logoutButton && typeof logoutButton.addEventListener === 'function') logoutButton.addEventListener('click', stopLiveRefresh);
      }
      openEventStream();
      schedulePoll();
    }

    function stopLiveRefresh() {
      state.disposed = true;
      clearRemotePassword();
      closeEventStream();
      clearEventReconnect();
      clearPendingRevision();
      if (state.pollTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }

    function shellVisible() {
      return !!shell && !shell.classList.contains('hidden');
    }

    // Stopped means a sign-out (the refresh read answered 401/403) or a page
    // leave the user canceled (pagehide, beforeunload or the Sign out button).
    function liveStopped() {
      return state.disposed || state.authFailed;
    }

    // Guard 11.7: a valid first read or resume has shown the shell again. Start
    // the stopped refresh over: one snapshot read, one event stream and one
    // timer, with the reconnect count back at zero. A running refresh is left
    // alone, and nothing starts while the sign-in form is showing.
    function restartLiveRefresh() {
      if (!shellVisible() || !liveStopped()) return;
      // Everything started before this point is now inert: reads, streams and
      // timer chains compare the epoch they began in.
      state.liveEpoch += 1;
      closeEventStream();
      clearEventReconnect();
      clearPendingRevision();
      if (state.pollTimer && win && typeof win.clearTimeout === 'function') win.clearTimeout(state.pollTimer);
      state.pollTimer = null;
      state.refreshInFlight = false;
      state.refreshPromise = null;
      state.sseReconnectAttempts = 0;
      state.liveStarted = false;
      state.disposed = false;
      state.authFailed = false;
      state.localOnlyDenied = false;
      loadHome({ restart: true });
    }

    function renderHomeNow(background) {
      if (!homeHost) return;
      drawHost(homeHost, function () { homeHost.innerHTML = homeHtml(); }, background);
    }

    function paintComingPage() {
      comingHost.innerHTML = renderReadOnlyPage(state.page, state.lang, state.selectedProjectId, state.selectedBotId, state.selectedBotTab, state.helpFields, { view: state.historyView, selected: state.historySelected, filters: state.historyFilters, settings: { category: state.settingsCategory, query: state.settingsQuery, notifications: state.notificationDraft, remoteAccess: state.remoteAccess }, templatePreview: state.templatePreview, live: liveSurfaceState(), appVersion: currentHelpVersion() });
      if (state.page === 'help' && state.helpReviewOpen) {
        var review = comingHost.querySelector('[data-help-confirm]');
        if (review) { review.hidden = false; review.setAttribute('aria-hidden', 'false'); }
      }
    }

    function drawAdvancedRemoteRoots(background) {
      if (!comingHost || !isAdvancedRemoteVisible() || typeof comingHost.querySelector !== 'function') return false;
      var statusRoot = comingHost.querySelector('[data-remote-status-root]');
      var formRoot = comingHost.querySelector('[data-remote-form-root]');
      if (!statusRoot || !formRoot) return false;
      drawHost(statusRoot, function () { statusRoot.innerHTML = renderRemoteAccessStatus(state.lang, state.remoteAccess); }, background);
      drawHost(formRoot, function () { formRoot.innerHTML = renderRemoteAccessForm(state.lang, state.remoteAccess); }, background);
      return true;
    }

    function goToPage(id) {
      var page = navPage(id);
      var wasAdvanced = state.page === 'settings' && state.settingsCategory === 'advanced';
      var leavingAdvanced = wasAdvanced && page.id !== 'settings';
      if (leavingAdvanced || page.id !== 'settings') {
        clearRemotePassword();
        if (leavingAdvanced) leaveRemoteAccessVisit();
      }
      state.page = page.id;
      var nowAdvanced = state.page === 'settings' && state.settingsCategory === 'advanced';
      if (nowAdvanced && !wasAdvanced && !REMOTE_ACCESS_UI_DEFERRED) beginRemoteAccessVisit();
      var links = doc.querySelectorAll('[data-page]');
      Array.prototype.forEach.call(links, function (link) {
        if (link.getAttribute('data-page') === page.id) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      });
      var homeSection = doc.getElementById('oabcPageHome');
      var comingSection = doc.getElementById('oabcPageComing');
      if (page.id === 'home') {
        if (homeSection) homeSection.hidden = false;
        if (comingSection) comingSection.hidden = true;
        // The snapshot may have advanced while another view was open; render
        // the latest Home model on every switch back so Bot status is current.
        renderHomeNow(false);
      } else {
        if (homeSection) homeSection.hidden = true;
        if (comingSection) comingSection.hidden = false;
        renderComingNow(false);
      }
      var main = doc.getElementById('oabcMain');
      if (main) main.focus({ preventScroll: true });
      // Keep the top heading clear of the sticky header without relying on the
      // focus scroll. Resetting the page scroll is deterministic at every zoom.
      if (win && typeof win.scrollTo === 'function') win.scrollTo(0, 0);
    }

    function currentHelpVersion() {
      var candidates = [];
      try {
        if (win && typeof win.__ORCA_APP_VERSION__ === 'string') candidates.push(win.__ORCA_APP_VERSION__);
      } catch (error) { /* ignore */ }
      try {
        var app = win && win.OrcaApp;
        if (app && app.health && typeof app.health.version === 'string') candidates.push(app.health.version);
      } catch (error) { /* ignore */ }
      for (var i = 0; i < candidates.length; i += 1) {
        var version = normalizeHelpVersion(candidates[i]);
        if (version) return version;
      }
      return '';
    }

    function hashName() {
      try {
        var hash = win && win.location && typeof win.location.hash === 'string' ? win.location.hash : '';
        return hash.replace(/^#/, '').toLowerCase();
      } catch (error) {
        return '';
      }
    }

    function navigateHash(name) {
      var target = '#' + name;
      try {
        if (win && win.history && typeof win.history.replaceState === 'function' && win.location) {
          if (hashName() !== name) win.history.replaceState(null, '', target);
          return;
        }
      } catch (error) { /* ignore */ }
      try {
        if (win && win.location && hashName() !== name) win.location.hash = target;
      } catch (error) { /* ignore */ }
    }

    function onHashChange() {
      var target = hashName();
      if (!target) {
        if (state.legacyOpen) showOabc();
        return;
      }
      if (target === 'home') {
        if (state.legacyOpen || (legacy && !legacy.classList.contains('hidden'))) showOabc();
        else if (state.page !== 'home') goToPage('home');
        return;
      }
      if (target.indexOf('legacy-') === 0) {
        var tab = target.slice('legacy-'.length);
        if (['profile', 'blocked', 'departments', 'settings'].indexOf(tab) !== -1) showLegacy(tab);
        return;
      }
      if (!state.legacyOpen && NAV.some(function (entry) { return entry.id === target; }) && state.page !== target) {
        goToPage(target);
      }
    }

    function legacyFocusSelector(focus) {
      if (focus === 'backup-settings') return '[data-backup-settings]';
      if (focus === 'backup-status') return '[data-backup-status]';
      if (focus === 'restore') return '[data-backup-preview]';
      if (focus === 'rules') return '[data-preview-backup-rules]';
      if (focus === 'backup' || focus === true) return '[data-backup-workspace]';
      return '';
    }

    function focusLegacyTarget(focus) {
      var selector = legacyFocusSelector(focus);
      if (!selector || !legacy || typeof legacy.querySelector !== 'function') return false;
      var node = null;
      try { node = legacy.querySelector(selector); } catch (error) { node = null; }
      if (!node) return false;
      try {
        if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'start', inline: 'nearest' });
      } catch (error) { /* legacy DOM unavailable */ }
      var target = null;
      if (typeof node.matches === 'function' && node.matches('button, input, select, textarea, a')) target = node;
      else if (typeof node.querySelector === 'function') {
        try { target = node.querySelector('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a'); } catch (error) { target = null; }
      }
      if (target && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch (error) { try { target.focus(); } catch (inner) { /* ignore */ } }
        return doc.activeElement === target;
      }
      return false;
    }

    function renderComingNow(background) {
      if (!comingHost) return;
      if (background !== false && drawAdvancedRemoteRoots(background)) return;
      drawHost(comingHost, paintComingPage, background);
    }

    function onHomeAction(event) {
      var target = event.target.closest('[data-action]');
      if (!target) return;
      var action = target.getAttribute('data-action');
      if (action === 'retry-home') {
        loadHome();
      } else if (action === 'backup-settings' || action === 'open-backup-workspace') {
        showLegacy('settings', { focus: target.getAttribute('data-legacy-focus') || 'backup' });
      } else if (action === 'open-legacy') {
        var legacyFocus = target.getAttribute('data-legacy-focus');
        showLegacy(target.getAttribute('data-legacy-tab'), legacyFocus ? { focus: legacyFocus } : undefined);
      } else if (action === 'copy-item') {
        var number = target.getAttribute('data-item-number');
        copyItemNumber(number, { navigator: win.navigator, document: doc }).then(function (result) {
          announce(result.ok
            ? t(state.lang, 'copySuccess', { id: result.text })
            : t(state.lang, 'copyFailed', { id: formatItemNumber(number) || String(number) }));
        });
      } else if (action === 'open-in-orca') {
        announce(t(state.lang, 'openInOrcaGuidance', { id: formatItemNumber(target.getAttribute('data-item-number')) }));
      } else if (action === 'select-project') {
        var projectId = target.getAttribute('data-project-id');
        var allowedProject = READ_ONLY_SURFACES.projects.cards.some(function (project) { return project.id === projectId; });
        if (!allowedProject && state.snapshotView && Array.isArray(state.snapshotView.projects)) {
          allowedProject = state.snapshotView.projects.some(function (project) { return project.id === projectId; });
        }
        if (allowedProject) {
          state.selectedProjectId = projectId;
          renderComingNow(false);
          var selectedProject = comingHost.querySelector('[data-project-id="' + projectId + '"]');
          if (selectedProject) selectedProject.focus();
        }
      } else if (action === 'view-bot') {
        var botId = target.getAttribute('data-bot-id');
        var allowedBot = READ_ONLY_SURFACES.bots.cards.some(function (bot) { return bot.id === botId; });
        if (!allowedBot && state.snapshotView && Array.isArray(state.snapshotView.bots)) {
          allowedBot = state.snapshotView.bots.some(function (bot) { return bot.id === botId; });
        }
        if (allowedBot) {
          state.selectedBotId = botId;
          state.selectedBotTab = 'identity';
          renderComingNow(false);
          var activeBotTab = comingHost.querySelector('[data-bot-tab="identity"]');
          if (activeBotTab) activeBotTab.focus();
        }
      } else if (action === 'select-bot-tab') {
        var botTab = target.getAttribute('data-bot-tab');
        if (['identity', 'skills', 'memory', 'models', 'backup'].indexOf(botTab) !== -1) {
          state.selectedBotTab = botTab;
          renderComingNow(false);
          var nextBotTab = comingHost.querySelector('[data-bot-tab="' + botTab + '"]');
          if (nextBotTab) nextBotTab.focus();
        }
      } else if (action === 'back-to-bots') {
        state.selectedBotId = '';
        renderComingNow(false);
        var botLink = comingHost.querySelector('[data-action="view-bot"]');
        if (botLink) botLink.focus();
      } else if (action === 'review-help-draft') {
        var checked = readHelpFields();
        var draft = buildHelpDraft(checked, { lang: state.lang, appVersion: currentHelpVersion() });
        if (draft.ok && validateHelpDraft(draft.payload)) {
          state.helpFields = checked;
          state.helpReviewOpen = true;
          renderComingNow(false);
          var closeButton = comingHost.querySelector('[data-action="close-help-review"]');
          if (closeButton) closeButton.focus();
        }
      } else if (action === 'close-help-review') {
        closeHelpReview();
      } else if (action === 'copy-help-draft') {
        var safeDraft = buildHelpDraft(readHelpFields(), { lang: state.lang, appVersion: currentHelpVersion() });
        if (safeDraft.ok && validateHelpDraft(safeDraft.payload)) {
          copyText(safeDraft.payload.title + '\n\n' + safeDraft.payload.body, { navigator: win.navigator, document: doc }).then(function (result) {
            announce(result.ok ? (state.lang === 'th' ? 'คัดลอกตัวอย่างที่ตรวจแล้ว' : 'Validated draft copied') :
              (state.lang === 'th' ? 'คัดลอกไม่สำเร็จ' : 'Copy failed'));
          });
        }
      } else if (action === 'switch-history-view') {
        var view = target.getAttribute('data-history-view');
        if (view === 'history' || view === 'report') {
          state.historyView = view;
          state.historySelected = visibleHistoryIds(view)[0] || '';
          renderComingNow(false);
          var activeTab = comingHost.querySelector('[data-history-view="' + view + '"]');
          if (activeTab) activeTab.focus();
        }
      } else if (action === 'select-history-entry') {
        var historyId = target.getAttribute('data-history-id');
        var knownHistory = currentHistoryRecords();
        if (knownHistory.some(function (record) { return record.id === historyId; })) {
          state.historySelected = historyId;
          renderComingNow(false);
          focusHistoryEntry(historyId);
        }
      } else if (action === 'clear-history-filters') {
        if (state.snapshotView) {
          // Live history is keyed by real month/project/bot values; clear back to
          // the widest filter and select the first live record, never a fixture.
          state.historyFilters = { month: 'all', project: 'all', bot: 'all', query: '' };
          state.historyView = 'history';
          state.historySelected = visibleHistoryIds('history')[0] || '';
        } else {
          state.historyFilters = { month: '2026-12', project: 'atlas', bot: 'all', query: '' };
          state.historyView = 'history';
          state.historySelected = 'quota-policy-12';
        }
        renderComingNow(false);
      } else if (action === 'copy-history-item') {
        var itemNumber = target.getAttribute('data-item-number');
        copyItemNumber(itemNumber, { navigator: win.navigator, document: doc }).then(function (result) {
          announce(result.ok ? t(state.lang, 'copySuccess', { id: result.text }) : t(state.lang, 'copyFailed', { id: formatItemNumber(itemNumber) }));
        });
      } else if (action === 'settings-category') {
        var category = target.getAttribute('data-settings-category');
        if (SETTINGS_CATEGORIES.some(function (item) { return item.id === category; })) {
          var wasAdvancedCategory = state.page === 'settings' && state.settingsCategory === 'advanced';
          if (wasAdvancedCategory && category !== 'advanced') {
            clearRemotePassword();
            leaveRemoteAccessVisit();
          }
          state.settingsCategory = category;
          if (category === 'advanced' && !wasAdvancedCategory && !REMOTE_ACCESS_UI_DEFERRED) beginRemoteAccessVisit();
          renderComingNow(false);
          var activeCategory = comingHost.querySelector('[data-settings-category="' + category + '"]');
          if (activeCategory) activeCategory.focus();
        }
      } else if (action === 'refresh-remote-access') {
        loadRemoteAccess();
      } else if (action === 'save-remote-mode') {
        saveRemoteAccessMode();
      } else if (action === 'copy-remote-link') {
        copyRemoteLink(target.getAttribute('data-remote-link'));
      } else if (action === 'settings-reset') {
        state.notificationDraft = defaultNotificationSettings();
        state.settingsQuery = '';
        renderComingNow(false);
        var firstCategory = comingHost.querySelector('[data-settings-category="' + state.settingsCategory + '"]');
        if (firstCategory) firstCategory.focus();
      } else if (action === 'preview-notification') {
        var notificationType = target.getAttribute('data-notification-type');
        if (Object.prototype.hasOwnProperty.call(GENERIC_NOTIFICATION_PREVIEWS, notificationType) && state.notificationDraft[notificationType]) {
          var transition = emitGenericNotificationPreview(notificationType, 'settings-preview', 'transition-1', state.notificationSeen, state.lang);
          announce(transition ? transition.title + '. ' + transition.body : (state.lang === 'th' ? 'แสดงตัวอย่างเหตุการณ์นี้แล้ว' : 'This event transition was already previewed.'));
        }
      } else if (action === 'open-template-preview') {
        var templateKind = target.getAttribute('data-template-kind');
        var isKnownTemplate = templateKind === 'bot-template' || templateKind === 'project-scaffold';
        var liveBots = state.snapshotView && state.snapshotView.bots;
        var liveProjects = state.snapshotView && state.snapshotView.projects;
        var currentPageMatches = (templateKind === 'bot-template' && state.page === 'bots' &&
          (READ_ONLY_SURFACES.bots.cards.some(function (bot) { return bot.id === state.selectedBotId; }) ||
            (Array.isArray(liveBots) && liveBots.some(function (bot) { return bot.id === state.selectedBotId; })))) ||
          (templateKind === 'project-scaffold' && state.page === 'projects' &&
            (READ_ONLY_SURFACES.projects.cards.some(function (project) { return project.id === state.selectedProjectId; }) ||
              (Array.isArray(liveProjects) && liveProjects.some(function (project) { return project.id === state.selectedProjectId; }))));
        if (isKnownTemplate && currentPageMatches) {
          state.templatePreview = templateKind;
          state.templatePreviewTrigger = target;
          renderComingNow(false);
          var closeTemplate = comingHost.querySelector('[data-action="close-template-preview"]');
          if (closeTemplate) closeTemplate.focus();
        }
      } else if (action === 'close-template-preview') {
        closeTemplatePreview();
      }
    }

    function isAdvancedRemoteVisible() {
      return !REMOTE_ACCESS_UI_DEFERRED && state.page === 'settings' && state.settingsCategory === 'advanced';
    }

    function clearRemotePassword() {
      if (!comingHost || typeof comingHost.querySelector !== 'function') return;
      var input = comingHost.querySelector('[data-remote-current-password]');
      if (input) input.value = '';
    }

    function remoteSessionNumber() {
      var app = win && win.OrcaApp;
      return app && typeof app.getAuthSessionNumber === 'function' ? app.getAuthSessionNumber() : null;
    }

    function remoteApi(path, options) {
      var app = win && win.OrcaApp;
      if (app && typeof app.api === 'function') return app.api(path, options || {});
      var opts = options || {};
      var init = { method: opts.method || 'GET', headers: Object.assign({ accept: 'application/json' }, opts.headers || {}) };
      if (opts.body !== undefined && opts.body !== null) {
        init.body = JSON.stringify(opts.body);
        init.headers['content-type'] = 'application/json';
      }
      return httpFetch(path, init).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) {
            var failure = new Error(data && data.error ? data.error : 'HTTP ' + response.status);
            failure.status = response.status;
            failure.data = data;
            throw failure;
          }
          return data;
        });
      });
    }

    function resetRemoteOnAuthLoss() {
      var remote = state.remoteAccess;
      remote.pendingMode = '';
      remote.loading = false;
      remote.loaded = false;
      remote.status = null;
      remote.canManage = false;
      remote.error = null;
      remote.notice = '';
      remote.noticeKey = '';
      remote.requestSeq = (remote.requestSeq || 0) + 1;
      remote.visitId = (remote.visitId || 0) + 1;
      remote.hintHandledMode = '';
      remote.pendingHintMode = '';
      remote.snapshotMode = '';
      clearRemotePassword();
    }

    function leaveRemoteAccessVisit() {
      var remote = state.remoteAccess;
      remote.visitId = (remote.visitId || 0) + 1;
      remote.requestSeq = (remote.requestSeq || 0) + 1;
      remote.loading = false;
      remote.pendingHintMode = '';
      remote.hintHandledMode = '';
    }

    function beginRemoteAccessVisit() {
      var remote = state.remoteAccess;
      remote.visitId = (remote.visitId || 0) + 1;
      remote.hintHandledMode = '';
      remote.pendingHintMode = '';
      remote.error = null;
      remote.notice = '';
      remote.noticeKey = '';
      loadRemoteAccess();
    }

    function isCurrentRemoteReply(visit, seq, session) {
      var remote = state.remoteAccess;
      if (state.authFailed || !isAdvancedRemoteVisible()) return false;
      if (remote.visitId !== visit || remote.requestSeq !== seq) return false;
      return remoteSessionNumber() === session;
    }

    function processPendingRemoteHint(currentMode) {
      var remote = state.remoteAccess;
      var hint = remote.pendingHintMode;
      remote.pendingHintMode = '';
      if (remote.snapshotMode && remote.snapshotMode === currentMode) {
        remote.hintHandledMode = '';
        return;
      }
      var next = remote.snapshotMode || hint;
      if (!next || next === currentMode) {
        remote.hintHandledMode = '';
        return;
      }
      if (!hint) return;
      if (remote.hintHandledMode === next) return;
      remote.hintHandledMode = next;
      loadRemoteAccess();
    }

    function noteRemoteSnapshot(mode) {
      if (typeof mode !== 'string' || REMOTE_ACCESS_MODES.indexOf(mode) === -1) return;
      if (!isAdvancedRemoteVisible()) return;
      var remote = state.remoteAccess;
      remote.snapshotMode = mode;
      if (remote.status && remote.status.mode === mode) {
        remote.hintHandledMode = '';
        remote.pendingHintMode = '';
        return;
      }
      if (remote.loading) {
        // While a read is in flight keep only the latest pending hint.
        remote.pendingHintMode = mode;
        return;
      }
      if (remote.hintHandledMode === mode) return;
      // Mark the hint handled before issuing its one status read.
      remote.hintHandledMode = mode;
      loadRemoteAccess();
    }

    function syncRemoteFormControls() {
      if (!comingHost || typeof comingHost.querySelector !== 'function') return;
      var remote = state.remoteAccess;
      var status = remote.status || null;
      var loading = remote.loading === true;
      var canManage = remote.canManage === true;
      var pending = REMOTE_ACCESS_MODES.indexOf(remote.pendingMode) !== -1 && (!status || remote.pendingMode !== status.mode)
        ? remote.pendingMode : '';
      var selected = pending || (status ? status.mode : 'off');
      var radios = comingHost.querySelectorAll('[data-remote-mode]');
      Array.prototype.forEach.call(radios || [], function (radio) {
        var mode = radio.value;
        radio.checked = mode === selected;
        if (status) radio.disabled = !canManage || !remoteModeAvailable(status, mode);
      });
      var check = comingHost.querySelector('[data-action="refresh-remote-access"]');
      if (check) check.disabled = loading;
      var save = comingHost.querySelector('[data-action="save-remote-mode"]');
      if (save) {
        save.disabled = !canManage || !status || remote.loaded !== true || pending === '' || loading || !remoteModeAvailable(status, pending);
      }
    }

    function renderRemoteAccessNow(background) {
      if (!isAdvancedRemoteVisible()) return;
      if (!drawAdvancedRemoteRoots(background)) renderComingNow(background);
    }

    function loadRemoteAccess() {
      if (!isAdvancedRemoteVisible()) return;
      var remote = state.remoteAccess;
      var visit = remote.visitId;
      var seq = (remote.requestSeq || 0) + 1;
      remote.requestSeq = seq;
      var session = remoteSessionNumber();
      remote.loading = true;
      remote.error = null;
      remote.notice = '';
      remote.noticeKey = '';
      renderRemoteAccessNow(true);
      syncRemoteFormControls();
      remoteApi('/api/remote-access', { headers: { accept: 'application/json' } })
        .then(function (raw) {
          if (!isCurrentRemoteReply(visit, seq, session)) return;
          var view = normalizeRemoteAccessResponse(raw);
          if (!view.ok) throw new Error('remote-status-' + view.reason);
          remote.status = view.status;
          remote.canManage = view.canManage;
          remote.loaded = true;
          remote.loading = false;
          remote.error = null;
          if (remote.pendingMode && remote.pendingMode === view.status.mode) remote.pendingMode = '';
          processPendingRemoteHint(view.status.mode);
          renderRemoteAccessNow(true);
          syncRemoteFormControls();
        })
        .catch(function (error) {
          if (!isCurrentRemoteReply(visit, seq, session)) return;
          if (error && error.status === 401) return;
          remote.loading = false;
          remote.loaded = false;
          remote.error = String(error && error.message ? error.message : error);
          renderRemoteAccessNow(true);
          syncRemoteFormControls();
        });
    }

    function saveRemoteAccessMode() {
      if (!isAdvancedRemoteVisible()) return;
      var remote = state.remoteAccess;
      if (!remote.canManage || remote.loading || !remote.loaded || !remote.status) return;
      var mode = remote.pendingMode;
      if (REMOTE_ACCESS_MODES.indexOf(mode) === -1) return;
      if (mode === remote.status.mode) return;
      if (!remoteModeAvailable(remote.status, mode)) return;
      var passwordInput = comingHost && typeof comingHost.querySelector === 'function'
        ? comingHost.querySelector('[data-remote-current-password]') : null;
      var request = buildRemoteModeRequest(mode, passwordInput ? passwordInput.value : '');
      if (!request.ok) {
        // Fail closed before any network call. Store a structured code (never
        // a pre-translated string) so the error header/message follow EN/TH.
        state.remoteAccess.error = {
          code: request.reason === 'password-required' ? 'REMOTE_PASSWORD_REQUIRED' : 'remote-save-failed'
        };
        state.remoteAccess.notice = '';
        state.remoteAccess.noticeKey = '';
        renderRemoteAccessNow(false);
        return;
      }
      var visit = remote.visitId;
      var seq = (remote.requestSeq || 0) + 1;
      remote.requestSeq = seq;
      var session = remoteSessionNumber();
      var passwordEdited = false;
      var markPasswordEdited = function () { passwordEdited = true; };
      var detachPasswordMarkers = function () {
        if (!passwordInput || typeof passwordInput.removeEventListener !== 'function') return;
        passwordInput.removeEventListener('input', markPasswordEdited);
        passwordInput.removeEventListener('change', markPasswordEdited);
      };
      if (passwordInput && typeof passwordInput.addEventListener === 'function') {
        passwordInput.addEventListener('input', markPasswordEdited);
        passwordInput.addEventListener('change', markPasswordEdited);
      }
      remote.loading = true;
      remote.error = null;
      remote.notice = '';
      remote.noticeKey = '';
      renderRemoteAccessNow(true);
      syncRemoteFormControls();
      remoteApi('/api/remote-access/mode', { method: 'POST', body: request.body })
        .then(function (data) {
          detachPasswordMarkers();
          if (!isCurrentRemoteReply(visit, seq, session)) return;
          var view = data && data.status
            ? normalizeRemoteAccessResponse({ status: data.status, canManageRemoteAccess: remote.canManage })
            : null;
          remote.loading = false;
          if (view && view.ok) {
            remote.status = view.status;
            if (typeof view.canManage === 'boolean') remote.canManage = view.canManage;
            remote.loaded = true;
            remote.error = null;
            if (remote.pendingMode && remote.pendingMode === view.status.mode) remote.pendingMode = '';
            if (!passwordEdited) clearRemotePassword();
            remote.noticeKey = 'remoteSaved';
            remote.notice = '';
            if (remote.snapshotMode && remote.snapshotMode === view.status.mode) {
              remote.hintHandledMode = '';
              remote.pendingHintMode = '';
            }
            renderRemoteAccessNow(true);
            syncRemoteFormControls();
          } else {
            remote.loaded = false;
            if (!passwordEdited) clearRemotePassword();
            remote.noticeKey = 'remoteSaved';
            remote.notice = '';
            renderRemoteAccessNow(true);
            syncRemoteFormControls();
            loadRemoteAccess();
          }
        })
        .catch(function (error) {
          detachPasswordMarkers();
          if (!isCurrentRemoteReply(visit, seq, session)) return;
          remote.loading = false;
          if (error && error.status === 401) return;
          var data = error && error.data;
          var code = data && typeof data.code === 'string' ? data.code : '';
          if (!code && error && error.status === 429) code = 'RATE_LIMITED';
          // R1: keep only a structured code in state; the renderer translates it.
          remote.error = { code: code || 'remote-save-failed' };
          remote.notice = '';
          remote.noticeKey = '';
          if (data && data.status) {
            var view = normalizeRemoteAccessResponse({ status: error.data.status, canManageRemoteAccess: remote.canManage });
            if (view.ok) {
              remote.status = view.status;
              remote.loaded = true;
            }
          }
          // A refused/failed mode write clears the pending choice and paints current mode.
          remote.pendingMode = '';
          renderRemoteAccessNow(true);
          syncRemoteFormControls();
        });
    }

    function copyRemoteLink(value) {
      var link = String(value == null ? '' : value);
      if (!link) return;
      copyText(link, { navigator: win.navigator, document: doc }).then(function (result) {
        announce(t(state.lang, result.ok ? 'remoteCopied' : 'remoteCopyFailed'));
      });
    }

    function readHelpFields() {
      var fields = { appVersion: false, routeSymptom: false, environment: false };
      if (!comingHost) return fields;
      var controls = comingHost.querySelectorAll('[data-help-field]');
      Array.prototype.forEach.call(controls, function (control) {
        var key = control.getAttribute('data-help-field');
        if (Object.prototype.hasOwnProperty.call(fields, key)) fields[key] = !!control.checked;
      });
      return fields;
    }

    function onSurfaceChange(event) {
      var remoteMode = event.target.closest('[data-remote-mode]');
      if (remoteMode) {
        var mode = remoteMode.value;
        var remote = state.remoteAccess;
        if (remote.canManage && REMOTE_ACCESS_MODES.indexOf(mode) !== -1 && remote.status) {
          var currentSelection = remote.pendingMode || remote.status.mode;
          if (mode !== currentSelection) clearRemotePassword();
          remote.pendingMode = mode === remote.status.mode ? '' : mode;
          remote.error = null;
          remote.notice = '';
          remote.noticeKey = '';
          renderRemoteAccessNow(false);
          var checked = comingHost.querySelector('[data-remote-mode][value="' + mode + '"]');
          if (checked) checked.focus();
        }
        return;
      }
      var notification = event.target.closest('[data-settings-notification]');
      if (notification) {
        var notificationKey = notification.getAttribute('data-settings-notification');
        if (Object.prototype.hasOwnProperty.call(NOTIFICATION_DEFAULTS, notificationKey)) {
          state.notificationDraft[notificationKey] = !!notification.checked;
          var previewButton = comingHost.querySelector('[data-action="preview-notification"][data-notification-type="' + notificationKey + '"]');
          if (previewButton) previewButton.disabled = !state.notificationDraft[notificationKey];
        }
        return;
      }
      var historyFilter = event.target.closest('[data-history-filter]:not([data-history-filter="query"])');
      if (historyFilter) {
        var historyKey = historyFilter.getAttribute('data-history-filter');
        if (['month', 'project', 'bot'].indexOf(historyKey) !== -1) state.historyFilters[historyKey] = historyFilter.value;
        var historyIds = filterHistoryFixtures(state.historyFilters.query, state.historyFilters.month, state.historyFilters.project, state.historyFilters.bot, state.historyView, currentHistoryRecords());
        state.historySelected = historyIds[0] || '';
        renderComingNow(false);
        return;
      }
      var input = event.target.closest('[data-help-field]');
      if (!input) return;
      var fields = readHelpFields();
      var draft = buildHelpDraft(fields, { lang: state.lang, appVersion: currentHelpVersion() });
      if (!draft.ok) return;
      state.helpFields = fields;
      var preview = comingHost.querySelector('[data-help-preview]');
      if (preview) preview.textContent = draft.payload.body;
      var issuePreview = buildHelpIssuePreview(draft.payload);
      var previewView = helpIssuePreviewView(issuePreview, state.lang);
      var urlPreview = comingHost.querySelector('[data-help-url]');
      if (urlPreview) urlPreview.textContent = previewView.url;
      var urlBytes = comingHost.querySelector('[data-help-url-bytes]');
      if (urlBytes) urlBytes.textContent = previewView.bytesText;
      var fallback = comingHost.querySelector('[data-help-url-fallback]');
      if (fallback) fallback.hidden = previewView.fallbackHidden;
      var confirmPreview = comingHost.querySelector('[data-help-confirm-preview]');
      if (confirmPreview) confirmPreview.textContent = draft.payload.body;
      var confirmUrl = comingHost.querySelector('[data-help-confirm-url]');
      if (confirmUrl) confirmUrl.textContent = previewView.url;
    }

    function closeHelpReview() {
      state.helpReviewOpen = false;
      var review = comingHost && comingHost.querySelector('[data-help-confirm]');
      if (review) { review.hidden = true; review.setAttribute('aria-hidden', 'true'); }
      var trigger = comingHost && comingHost.querySelector('[data-action="review-help-draft"]');
      if (trigger) trigger.focus();
    }

    function closeTemplatePreview() {
      var templateKind = state.templatePreview;
      state.templatePreview = '';
      state.templatePreviewTrigger = null;
      renderComingNow(false);
      var trigger = comingHost && comingHost.querySelector('[data-action="open-template-preview"][data-template-kind="' + templateKind + '"]');
      if (trigger) trigger.focus();
    }

    function onSurfaceInput(event) {
      var settingsSearch = event.target.closest('[data-settings-query]');
      if (settingsSearch) {
        state.settingsQuery = settingsSearch.value;
        renderComingNow(false);
        var nextSettingsSearch = comingHost.querySelector('[data-settings-query]');
        if (nextSettingsSearch) { nextSettingsSearch.focus(); nextSettingsSearch.setSelectionRange(nextSettingsSearch.value.length, nextSettingsSearch.value.length); }
        return;
      }
      var historySearch = event.target.closest('[data-history-filter="query"]');
      if (historySearch) {
        state.historyFilters.query = historySearch.value;
        var historyIds = filterHistoryFixtures(state.historyFilters.query, state.historyFilters.month, state.historyFilters.project, state.historyFilters.bot, state.historyView, currentHistoryRecords());
        state.historySelected = historyIds[0] || '';
        renderComingNow(false);
        var nextHistorySearch = comingHost.querySelector('[data-history-filter="query"]');
        if (nextHistorySearch) { nextHistorySearch.focus(); nextHistorySearch.setSelectionRange(nextHistorySearch.value.length, nextHistorySearch.value.length); }
        return;
      }
      var input = event.target.closest('[data-project-filter]');
      if (!input) return;
      var query = input.value.trim().toLocaleLowerCase();
      var matches = filterProjectChoices(query, READ_ONLY_SURFACES.projects.cards);
      var choices = comingHost.querySelectorAll('[data-project-id]');
      Array.prototype.forEach.call(choices, function (choice) {
        choice.hidden = matches.indexOf(choice.getAttribute('data-project-id')) === -1;
      });
      if (matches.length && matches.indexOf(state.selectedProjectId) === -1) {
        state.selectedProjectId = matches[0];
        renderComingNow(false);
        var nextInput = comingHost.querySelector('[data-project-filter]');
        if (nextInput) {
          nextInput.value = input.value;
          nextInput.focus();
          if (typeof nextInput.setSelectionRange === 'function') nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
        }
      }
    }

    function announce(message) {
      if (!statusHost) return;
      statusHost.textContent = message;
      statusHost.classList.add('oabc-visible');
      if (statusHost._timer) win.clearTimeout(statusHost._timer);
      statusHost._timer = win.setTimeout(function () { statusHost.classList.remove('oabc-visible'); }, 8000);
    }

    function openPalette() {
      if (!palette) return;
      if (state.legacyOpen) showOabc();
      state.lastTrigger = doc.activeElement;
      state.paletteOpen = true;
      palette.hidden = false;
      palette.setAttribute('aria-hidden', 'false');
      refreshPalette('');
      if (paletteInput) {
        paletteInput.value = '';
        paletteInput.focus();
      }
    }

    function closePalette() {
      if (!palette) return;
      state.paletteOpen = false;
      palette.hidden = true;
      palette.setAttribute('aria-hidden', 'true');
      if (paletteInput) paletteInput.setAttribute('aria-expanded', 'false');
      // The accepted mock returns focus to the header search affordance.
      var target = doc.getElementById('oabcSearchButton') || state.lastTrigger;
      if (target && typeof target.focus === 'function') target.focus();
    }

    function refreshPalette(query) {
      var language = state.lang;
      state.paletteResults = filterPalette(query, language);
      state.paletteIndex = state.paletteResults.length ? 0 : -1;
      renderPaletteResults();
      if (paletteInput) {
        paletteInput.setAttribute('aria-expanded', 'true');
        if (state.paletteResults.length) {
          paletteInput.setAttribute('aria-activedescendant', 'oabc-palette-option-' + state.paletteResults[0].id);
          paletteInput.removeAttribute('aria-invalid');
        } else {
          paletteInput.removeAttribute('aria-activedescendant');
          paletteInput.setAttribute('aria-invalid', 'true');
        }
      }
    }

    function renderPaletteResults() {
      if (!paletteResultsHost) return;
      paletteResultsHost.innerHTML = state.paletteResults.map(function (entry, index) {
        var selected = index === state.paletteIndex;
        return '<button type="button" role="option" id="oabc-palette-option-' + escapeHtml(entry.id) + '"' +
          ' data-palette-id="' + escapeHtml(entry.id) + '" aria-selected="' + (selected ? 'true' : 'false') + '"' +
          ' class="oabc-palette-option' + (selected ? ' oabc-selected' : '') + '">' +
          escapeHtml(entry.label) +
          (entry.group !== t(state.lang, 'paletteGroup')
            ? ' <small>· ' + escapeHtml(entry.group) + '</small>'
            : '') +
          '</button>';
      }).join('');
      if (paletteEmpty) paletteEmpty.hidden = state.paletteResults.length !== 0;
    }

    function setPaletteIndex(index) {
      if (!state.paletteResults.length) return;
      state.paletteIndex = Math.max(0, Math.min(index, state.paletteResults.length - 1));
      renderPaletteResults();
      if (paletteInput) {
        paletteInput.setAttribute('aria-activedescendant', 'oabc-palette-option-' + state.paletteResults[state.paletteIndex].id);
      }
    }

    function movePalette(delta) {
      var next = moveSelection(state.paletteIndex, delta, state.paletteResults.length);
      setPaletteIndex(next);
    }

    function runPalette(entry) {
      closePalette();
      goToPage(entry.page);
      if (entry.id === 'language-theme') {
        // The header controls remain the source of truth for appearance.
        announce(t(state.lang, 'appearanceInHeader'));
      }
    }

    function findPalette(id) {
      for (var i = 0; i < state.paletteResults.length; i += 1) {
        if (state.paletteResults[i].id === id) return state.paletteResults[i];
      }
      return null;
    }

    function setDrawer(open) {
      var wasOpen = state.drawerOpen;
      state.drawerOpen = !!open;
      surface.classList.toggle('oabc-drawer-open', state.drawerOpen);
      if (menuButton) menuButton.setAttribute('aria-expanded', state.drawerOpen ? 'true' : 'false');
      if (drawerScrim) drawerScrim.hidden = !state.drawerOpen;
      syncRailAccess();
      if (state.drawerOpen) {
        var first = rail ? rail.querySelector('a, button') : null;
        if (first) first.focus();
      } else if (wasOpen && menuButton && isNarrow(win)) {
        menuButton.focus();
      }
    }

    function syncRailAccess() {
      if (!rail) return;
      var narrow = isNarrow(win);
      if (!narrow && state.drawerOpen) {
        state.drawerOpen = false;
        surface.classList.remove('oabc-drawer-open');
        if (menuButton) menuButton.setAttribute('aria-expanded', 'false');
        if (drawerScrim) drawerScrim.hidden = true;
      }
      if (narrow && !state.drawerOpen) {
        rail.setAttribute('inert', '');
        rail.setAttribute('aria-hidden', 'true');
      } else {
        rail.removeAttribute('inert');
        rail.removeAttribute('aria-hidden');
      }
    }

    function showLegacy(tab, options) {
      // The existing console keeps its own auth, tabs and panels. We only
      // bring it to the front so every legacy feature stays reachable.
      // Sync the legacy language key first so the console opens in the same
      // EN/TH language the user is currently reading in OABC.
      clearRemotePassword();
      clearSurfacePasswords(legacy);
      if (state.page === 'settings' && state.settingsCategory === 'advanced') leaveRemoteAccessVisit();
      try {
        var legacyLang = normalizeLang(state.lang);
        if (win && win.localStorage) win.localStorage.setItem('orca-legacy-lang', legacyLang);
        var legacyApp = win && win.OrcaApp;
        if (legacyApp && typeof legacyApp.setLegacyLanguage === 'function') {
          // Render the non-panel chrome too (quota strip + remote badge); with
          // `render: false` they would keep the previous language until the next
          // full render. The panel views are re-rendered by the tab click below.
          legacyApp.setLegacyLanguage(legacyLang);
        }
      } catch (error) {
        // Storage or legacy app unavailable: the console still opens with its
        // stored default rather than failing the navigation.
      }
      state.legacyOpen = true;
      if (surface) surface.hidden = true;
      if (legacy) legacy.classList.remove('hidden');
      var wanted = tab || 'profile';
      var button = doc.querySelector('#legacySurface [data-tab="' + wanted + '"]');
      if (button) button.click();
      navigateHash('legacy-' + wanted);
      var destinationFocused = focusLegacyTarget(options && typeof options === 'object' ? options.focus : options);
      if (!destinationFocused) {
        var view = doc.getElementById('view');
        if (view && typeof view.focus === 'function') view.focus();
      }
    }

    function showOabc() {
      state.legacyOpen = false;
      clearRemotePassword();
      clearSurfacePasswords(legacy);
      try {
        var legacyApp = win && win.OrcaApp;
        if (legacyApp && typeof legacyApp.clearAutopickPreview === 'function') legacyApp.clearAutopickPreview();
      } catch (error) { /* legacy console unavailable */ }
      var legacyStored = readStorage(win, LEGACY_LANG_STORAGE_KEY);
      if ((legacyStored === 'en' || legacyStored === 'th') && legacyStored !== state.lang) {
        state.lang = legacyStored;
        applyLanguage();
      }
      if (legacy) legacy.classList.add('hidden');
      if (surface) surface.hidden = false;
      navigateHash('home');
      goToPage('home');
      var main = doc.getElementById('oabcMain');
      if (main) main.focus();
      syncRailAccess();
    }
  }

  function readStorage(win, key) {
    try {
      return win && win.localStorage ? win.localStorage.getItem(key) : null;
    } catch (error) {
      return null;
    }
  }

  function writeStorage(win, key, value) {
    try {
      if (win && win.localStorage) win.localStorage.setItem(key, value);
    } catch (error) { /* storage disabled: keep the in-memory choice */ }
  }

  function systemPrefersDark(win) {
    try {
      return !!(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (error) {
      return false;
    }
  }

  function narrowQuery(win) {
    try {
      return win && typeof win.matchMedia === 'function' ? win.matchMedia('(max-width: 899px)') : null;
    } catch (error) {
      return null;
    }
  }

  function isNarrow(win) {
    var query = narrowQuery(win);
    return !!(query && query.matches);
  }

  return {
    FIXTURE_URL: FIXTURE_URL,
    SNAPSHOT_URL: SNAPSHOT_URL,
    EVENTS_URL: EVENTS_URL,
    LIVE_FALLBACK_RETRY_MS: LIVE_FALLBACK_RETRY_MS,
    LIVE_FALLBACK_RETRY_LIMIT: LIVE_FALLBACK_RETRY_LIMIT,
    LIVE_POLL_INTERVAL_MS: LIVE_POLL_INTERVAL_MS,
    SSE_RECONNECT_BASE_MS: SSE_RECONNECT_BASE_MS,
    SSE_RECONNECT_MAX_MS: SSE_RECONNECT_MAX_MS,
    SSE_RECONNECT_ATTEMPT_LIMIT: SSE_RECONNECT_ATTEMPT_LIMIT,
    SSE_RECONNECT_STABILITY_MS: SSE_RECONNECT_STABILITY_MS,
    THEME_STORAGE_KEY: THEME_STORAGE_KEY,
    LANG_STORAGE_KEY: LANG_STORAGE_KEY,
    I18N: I18N,
    NAV: NAV,
    PALETTE: PALETTE,
    init: init,
    t: t,
    normalizeLang: normalizeLang,
    parseLanguagePreference: parseLanguagePreference,
    parseThemePreference: parseThemePreference,
    nextTheme: nextTheme,
    resolveTheme: resolveTheme,
    validateHomeFixture: validateHomeFixture,
    buildHomeModel: buildHomeModel,
    createHomeView: createHomeView,
    createLiveSnapshotView: createLiveSnapshotView,
    shouldApplyRevision: shouldApplyRevision,
    buildLiveHomeModel: buildLiveHomeModel,
    normalizeLiveProjects: normalizeLiveProjects,
    normalizeLiveBots: normalizeLiveBotCards,
    normalizeLiveHistory: normalizeLiveHistory,
    formatItemNumber: formatItemNumber,
    actionPolicy: actionPolicy,
    renderHome: renderHome,
    renderComingPage: renderComingPage,
    renderReadOnlyPage: renderReadOnlyPage,
    buildHelpDraft: buildHelpDraft,
    validateHelpDraft: validateHelpDraft,
    utf8ByteLength: utf8ByteLength,
    measureHelpIssueUrl: measureHelpIssueUrl,
    buildHelpIssuePreview: buildHelpIssuePreview,
    helpIssuePreviewView: helpIssuePreviewView,
    filterProjectChoices: filterProjectChoices,
    filterHistoryFixtures: filterHistoryFixtures,
    paletteEntries: paletteEntries,
    filterPalette: filterPalette,
    moveSelection: moveSelection,
    navState: navState,
    navPage: navPage,
    emitGenericNotificationPreview: emitGenericNotificationPreview,
    copyText: copyText,
    copyItemNumber: copyItemNumber,
    normalizeRemoteAccessResponse: normalizeRemoteAccessResponse,
    buildRemoteModeRequest: buildRemoteModeRequest,
    isPublicRemoteMode: isPublicRemoteMode,
    isOwnerReauthRemoteMode: isOwnerReauthRemoteMode,
    REMOTE_ACCESS_MODES: REMOTE_ACCESS_MODES,
    escapeHtml: escapeHtml
  };
});

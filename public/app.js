/*
 * app.js — Orca Console frontend controller
 * - State management, routing แท็บ, API client
 * - หน้าล็อกอิน 2 แท็บ (จับคู่มือถือด้วยรหัส / รหัสผ่านสำรอง จำ 30 วัน)
 * - #pair=<code> fragment handler (ล้าง hash ทันที)
 * - 429 lockout countdown ภาษาไทย
 * - จัดการโปรไฟล์/แผนก/รายการห้ามใช้/การตั้งค่า/โควตา/อุปกรณ์
 */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------- helpers
  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // ------------------------------------------------------------ legacy language
  // The legacy console has its own EN/TH toggle, independent of the OABC shell
  // language, so opening it from an EN OABC session never mixes EN summaries
  // with a Thai console. Default stays Thai, exactly as the legacy UI was.
  var LEGACY_LANG_KEY = 'orca-legacy-lang';
  // Shared with the OABC shell (`public/oabc.js`), so a language choice made in
  // either shell survives reopening the other. The legacy key stays for older
  // profiles that only wrote it.
  var OABC_LANG_KEY = 'oabc-lang';
  var LEGACY_CHROME = {
    en: {
      skip: 'Skip to content',
      navLabel: 'Main navigation',
      bottomLabel: 'Main navigation (mobile)',
      tabs: { profile: 'Profile', blocked: 'Blocked', departments: 'Departments', settings: 'Settings' },
      bottomTabs: { profile: 'Profile', blocked: 'Blocked', departments: 'Departments', settings: 'Settings' },
      logout: 'Sign out',
      backHome: 'Back to OABC Home',
      autoLogin: 'Click to configure security',
      quotaLabel: 'Current quota'
    },
    th: {
      skip: 'ข้ามไปยังเนื้อหาหลัก',
      navLabel: 'เมนูหลัก',
      bottomLabel: 'เมนูหลัก (มือถือ)',
      tabs: { profile: 'โปรไฟล์', blocked: 'รายการห้ามใช้', departments: 'แผนก', settings: 'การตั้งค่า' },
      bottomTabs: { profile: 'โปรไฟล์', blocked: 'ห้ามใช้', departments: 'แผนก', settings: 'ตั้งค่า' },
      logout: 'ออกจากระบบ',
      backHome: 'กลับไป OABC Home',
      autoLogin: 'คลิกเพื่อตั้งค่าความปลอดภัย',
      quotaLabel: 'โควตาปัจจุบัน'
    }
  };
  // Friendly field names for quota-policy validation errors (finding #1).
  var QUOTA_FIELD_LABELS = {
    en: {
      'policy.defaults.reserve.fiveHour': 'Reserve 5-hour threshold (%)',
      'policy.defaults.reserve.weekly': 'Reserve weekly threshold (%)',
      'policy.defaults.stop.fiveHour': 'Stop 5-hour threshold (%)',
      'policy.defaults.stop.weekly': 'Stop weekly threshold (%)',
      'policy.defaults.stop.monthly': 'Stop monthly threshold (%)',
      'policy.highFiveHour': 'High 5-hour threshold (%)',
      'policy.maxCacheAgeMinutes': 'Maximum cache age (minutes)',
      'policy.schemaVersion': 'Schema version',
      'policy.reserveFor.mode': 'Reserve mode',
      'policy.reserveFor.bots': 'Custom reserve bots',
      'policy.unknown.allowActive': 'Allow unreadable active provider',
      'policy.unknown.allowMismatch': 'Allow account mismatch',
      'policy.unknown.allowCoordinatorForWorkers': 'Allow coordinator provider for workers'
    },
    th: {
      'policy.defaults.reserve.fiveHour': 'เกณฑ์สำรอง 5 ชั่วโมง (%)',
      'policy.defaults.reserve.weekly': 'เกณฑ์สำรองรายสัปดาห์ (%)',
      'policy.defaults.stop.fiveHour': 'เกณฑ์หยุด 5 ชั่วโมง (%)',
      'policy.defaults.stop.weekly': 'เกณฑ์หยุดรายสัปดาห์ (%)',
      'policy.defaults.stop.monthly': 'เกณฑ์หยุดรายเดือน (%)',
      'policy.highFiveHour': 'เกณฑ์ 5 ชั่วโมงสูง (%)',
      'policy.maxCacheAgeMinutes': 'อายุแคชสูงสุด (นาที)',
      'policy.schemaVersion': 'เวอร์ชันสคีมา',
      'policy.reserveFor.mode': 'โหมดการสำรอง',
      'policy.reserveFor.bots': 'รายการบอทสำรอง',
      'policy.unknown.allowActive': 'อนุญาตผู้ให้บริการที่อ่านโควตาไม่ได้',
      'policy.unknown.allowMismatch': 'อนุญาตบัญชีที่ไม่ตรงกัน',
      'policy.unknown.allowCoordinatorForWorkers': 'อนุญาตผู้ให้บริการหลักสำหรับ worker'
    }
  };

  function legacyLanguage() {
    if (App && (App.lang === 'en' || App.lang === 'th')) return App.lang;
    try {
      var storage = global.localStorage;
      var stored = storage && storage.getItem(OABC_LANG_KEY);
      if (stored !== 'en' && stored !== 'th') stored = storage && storage.getItem(LEGACY_LANG_KEY);
      if (stored === 'en' || stored === 'th') return stored;
    } catch (error) {
      // Private mode or no storage: keep the legacy default.
    }
    var surface = $('legacySurface');
    var attr = surface && surface.getAttribute('data-lang');
    return attr === 'en' ? 'en' : 'th';
  }

  function legacyT(enText, thText) {
    return legacyLanguage() === 'en' ? enText : thText;
  }

  // Stable server error codes -> localized text. Every mutating route returns
  // a code, so EN mode never has to show a Thai `error.message` straight from
  // the API.
  var API_ERROR_MESSAGES = {
    RATE_LIMITED: { en: 'Too many attempts. Please wait and try again.', th: 'พยายามหลายครั้งเกินไป กรุณารอแล้วลองใหม่' },
    TOO_MANY_ATTEMPTS: { en: 'Too many attempts. Please wait and try again.', th: 'พยายามหลายครั้งเกินไป กรุณารอแล้วลองใหม่' },
    PASSWORD_LENGTH_INVALID: { en: 'The password length is invalid.', th: 'ความยาวรหัสผ่านไม่ถูกต้อง' },
    PASSWORD_ALREADY_SET: { en: 'A password has already been set.', th: 'ตั้งรหัสผ่านไปแล้ว' },
    PASSWORD_CHANGED: { en: 'The password changed. Please sign in again.', th: 'รหัสผ่านถูกเปลี่ยนแล้ว กรุณาเข้าสู่ระบบใหม่' },
    PASSWORD_NOT_SET: { en: 'No password has been set on the main PC yet.', th: 'ยังไม่ได้ตั้งรหัสผ่านบนเครื่องคอมหลัก' },
    INVALID_PASSWORD: { en: 'The password is incorrect.', th: 'รหัสผ่านไม่ถูกต้อง' },
    INVALID_CURRENT_PASSWORD: { en: 'The current password is incorrect.', th: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' },
    INVALID_NEW_PASSWORD: { en: 'The new password is invalid.', th: 'รหัสผ่านใหม่ไม่ถูกต้อง' },
    INVALID_PC_POLICY: { en: 'The password policy value is invalid.', th: 'ค่านโยบายรหัสผ่านไม่ถูกต้อง' },
    PASSWORD_POLICY_PC_ONLY: { en: 'Change the password policy on the main PC.', th: 'เปลี่ยนนโยบายรหัสผ่านบนเครื่องคอมหลักเท่านั้น' },
    PAIRING_REDEEM_FAILED: { en: 'The pairing code could not be redeemed. Please try again.', th: 'ไม่สามารถใช้รหัสจับคู่ได้ กรุณาลองใหม่' },
    PAIRING_CODE_INVALID: { en: 'The pairing code is incorrect or expired.', th: 'รหัสจับคู่ไม่ถูกต้องหรือหมดอายุแล้ว' },
    PAIRING_CANCEL_FAILED: { en: 'The pending pairing code could not be cancelled.', th: 'ไม่สามารถยกเลิกรหัสจับคู่ที่ค้างอยู่ได้' },
    DEVICE_REVOKE_FORBIDDEN: { en: 'Other devices can only be revoked on the main PC.', th: 'เพิกถอนอุปกรณ์เครื่องอื่นได้เฉพาะบนเครื่องคอมหลักเท่านั้น' },
    DEVICE_NOT_FOUND: { en: 'That device was not found.', th: 'ไม่พบอุปกรณ์นี้' },
    OWNER_REAUTH_REQUIRED: { en: 'Owner password required to confirm this change.', th: 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับการเปลี่ยนแปลงนี้' },
    OWNER_PASSWORD_REQUIRED: { en: 'Owner password required to confirm this change.', th: 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับการเปลี่ยนแปลงนี้' },
    OWNER_REAUTH_INVALID: { en: 'Owner password is incorrect.', th: 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง' },
    OWNER_REAUTH_STALE: { en: 'The owner password changed while saving. Please confirm again.', th: 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการบันทึก กรุณายืนยันใหม่' },
    INVALID_REMOTE_MODE: { en: 'The remote access mode is invalid.', th: 'โหมดการเข้าถึงระยะไกลไม่ถูกต้อง' },
    CLOUDFLARE_QUICK_TUNNEL_REJECTED: { en: 'Quick Tunnel links are rejected. Use a named tunnel bound to your own domain.', th: 'ปฏิเสธลิงก์ Quick Tunnel ต้องใช้ Named Tunnel ที่ผูกโดเมนส่วนตัวเท่านั้น' },
    REMOTE_MODE_APPLY_FAILED: { en: 'The remote access mode could not be changed.', th: 'สลับโหมดการเข้าถึงระยะไกลไม่สำเร็จ' },
    REMOTE_BULK_LOGOUT_FORBIDDEN: { en: 'Signing out every session is only available on the main PC.', th: 'การออกจากระบบทุกเซสชันทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น' },
    PC_ONLY_ACTION: { en: 'This action is only available on the main PC.', th: 'คำสั่งนี้ทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น' },
    ORCA_UNAVAILABLE: { en: 'Orca did not answer. Open Orca and try again.', th: 'ต่อ Orca ไม่ได้ เปิด Orca แล้วลองใหม่' },
    PC_ONLY_SETTINGS: { en: 'Remote access, server and desktop settings can only be changed on the main PC.', th: 'แก้ไขการตั้งค่าระยะไกล เซิร์ฟเวอร์ หรือโปรแกรมได้เฉพาะบนเครื่องคอมหลักเท่านั้น' },
    PROFILE_NOT_FOUND: { en: 'That profile was not found.', th: 'ไม่พบโปรไฟล์' },
    INVALID_SETTINGS: { en: 'The settings are invalid.', th: 'การตั้งค่าไม่ถูกต้อง' },
    INVALID_QUOTA_POLICY: { en: 'The quota policy data is invalid.', th: 'ข้อมูลนโยบายโควตาไม่ถูกต้อง' },
    QUOTA_POLICY_UNAVAILABLE: { en: 'The quota policy runtime is unavailable. Auto-pick is disabled.', th: 'ระบบนโยบายโควตาไม่พร้อมใช้งาน จึงปิด Auto-pick' },
    QUOTA_POLICY_PC_ONLY: { en: 'Quota policy can only be edited on the main PC.', th: 'แก้ไขนโยบายโควตาได้เฉพาะบนเครื่องคอมหลักเท่านั้น' },
    INVALID_POLICY: { en: 'The quota policy is invalid.', th: 'นโยบายโควตาไม่ถูกต้อง' },
    UNKNOWN_FIELD: { en: 'The request contains an unknown field.', th: 'คำขอมีฟิลด์ที่ไม่รู้จัก' },
    INVALID_INPUT: { en: 'The request contains invalid input.', th: 'ข้อมูลในคำขอไม่ถูกต้อง' },
    RESTORE_DISABLED: { en: 'Restoring from a backup is disabled in this version.', th: 'การกู้คืนจากไฟล์สำรองถูกปิดไว้ในรุ่นนี้' },
    SERVER_STOPPING: { en: 'The server is shutting down.', th: 'เซิร์ฟเวอร์กำลังปิดระบบ' },
    SSE_LIMIT: { en: 'Too many live streams. Please try again later.', th: 'จำนวนสตรีมสดเต็ม กรุณาลองใหม่ภายหลัง' },
    SETTINGS_CORRUPT: { en: 'The settings file is corrupt or unreadable. Restore it from the backups folder on the main PC.', th: 'ไฟล์การตั้งค่าเสียหายหรืออ่านไม่ได้ กรุณากู้คืนจากโฟลเดอร์ backups บนเครื่องหลัก' },
    SETUP_CONFLICT: { en: 'Setup could not be completed because the credentials changed.', th: 'ตั้งค่าไม่สำเร็จเพราะข้อมูลเข้าสู่ระบบถูกเปลี่ยน' },
    SETTINGS_INVALID_PATH: { en: 'A settings path is invalid.', th: 'พาธในการตั้งค่าไม่ถูกต้อง' },
    SETTINGS_WRITE_FAILED: { en: 'The settings could not be saved.', th: 'บันทึกการตั้งค่าไม่สำเร็จ' },
    SETTINGS_UNAVAILABLE: { en: 'The settings could not be read. Please try again.', th: 'ไม่สามารถอ่านการตั้งค่าได้ กรุณาลองใหม่' },
    'backup-settings-invalid': { en: 'The saved backup settings are invalid. Check them and try again.', th: 'การตั้งค่าการสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง กรุณาตรวจสอบแล้วลองใหม่' },
    stale: { en: 'The data changed since you loaded it. Reload and try again.', th: 'ข้อมูลถูกเปลี่ยนหลังโหลด กรุณาโหลดใหม่แล้วลองอีกครั้ง' },
    'folder-required': { en: 'Choose a valid backup folder before enabling backups.', th: 'กรุณาเลือกโฟลเดอร์สำรองข้อมูลที่ถูกต้องก่อนเปิดใช้การสำรองข้อมูล' },
    'folder-missing': { en: 'The backup folder does not exist yet. Confirm creating it to continue.', th: 'ยังไม่มีโฟลเดอร์สำรองข้อมูล ยืนยันการสร้างโฟลเดอร์เพื่อดำเนินการต่อ' },
    'folder-invalid': { en: 'The backup folder is not valid. Choose another folder.', th: 'โฟลเดอร์สำรองข้อมูลไม่ถูกต้อง กรุณาเลือกโฟลเดอร์อื่น' },
    'checkout-refused': { en: 'Folder inside a Git checkout is not allowed. The app always refuses a folder inside a Git checkout.', th: 'ห้ามใช้โฟลเดอร์ใน Git checkout แอปปฏิเสธโฟลเดอร์ที่อยู่ใน Git checkout เสมอ' },
    'same-physical-disk': { en: 'Folder is on the same physical disk as the bots. Choose a folder on a different physical disk.', th: 'โฟลเดอร์อยู่บนดิสก์เดียวกับบอท กรุณาเลือกโฟลเดอร์บนดิสก์อื่น' },
    'disk-probe-unavailable': { en: 'Could not verify physical disk separation for this folder or the disk probe timed out. Choose another folder or try again.', th: 'ตรวจสอบดิสก์จริงของโฟลเดอร์นี้ไม่สำเร็จหรือหมดเวลา กรุณาเลือกโฟลเดอร์อื่นหรือลองอีกครั้ง' },
    'invalid-input': { en: 'The request contains invalid input.', th: 'ข้อมูลในคำขอไม่ถูกต้อง' },
    busy: { en: 'Another backup task is running. Please wait and try again.', th: 'มีงานสำรองข้อมูลอื่นกำลังทำงานอยู่ กรุณารอแล้วลองใหม่' },
    'write-dir-unavailable': { en: 'The backup working folder is unavailable. Please try again.', th: 'โฟลเดอร์ทำงานของการสำรองข้อมูลไม่พร้อมใช้งาน กรุณาลองใหม่' },
    'full-disk': { en: 'There is not enough free disk space for this backup operation.', th: 'พื้นที่ดิสก์ว่างไม่พอสำหรับการสำรองข้อมูลนี้' },
    'disk-check-failed': { en: 'Free disk space could not be checked.', th: 'ไม่สามารถตรวจสอบพื้นที่ดิสก์ว่างได้' },
    'verification-failed': { en: 'A backup could not be verified. Cleanup stopped.', th: 'ตรวจสอบความถูกต้องของข้อมูลสำรองไม่สำเร็จ ระบบจึงหยุดการล้างข้อมูลสำรอง' },
    'plan-failed': { en: 'The backup cleanup plan could not be prepared, so pruning did not start. Earlier cleanup in this run may already have removed old copies.', th: 'ไม่สามารถเตรียมแผนล้างข้อมูลสำรองได้ จึงยังไม่เริ่มการตัดข้อมูลเก่า การล้างก่อนหน้าในรอบนี้อาจลบสำเนาเก่าไปแล้ว' },
    'delete-failed': { en: 'Some backup cleanup could not be completed. Check the backups and try again.', th: 'ล้างข้อมูลสำรองบางรายการไม่สำเร็จ กรุณาตรวจสอบข้อมูลสำรองแล้วลองใหม่' },
    'backup-attention': { en: 'A backup needs attention.', th: 'ข้อมูลสำรองต้องได้รับการตรวจสอบ' },
    'backup-failed': { en: 'A backup failed.', th: 'การสำรองข้อมูลล้มเหลว' },
    'backup-incomplete': { en: 'A backup was only partly completed.', th: 'การสำรองข้อมูลเสร็จเพียงบางส่วน' },
    'backup-ok': { en: 'The backup completed.', th: 'สำรองข้อมูลเสร็จแล้ว' },
    'backup-skipped': { en: 'The backup was skipped.', th: 'ข้ามการสำรองข้อมูลแล้ว' },
    'pack-failed': { en: 'A backup pack could not be created.', th: 'ไม่สามารถสร้างชุดข้อมูลสำรองได้' },
    'pack-partial': { en: 'A backup pack was only partly created.', th: 'สร้างชุดข้อมูลสำรองได้เพียงบางส่วน' },
    'protected-roots-unavailable': { en: 'The protected backup folders could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์ที่ต้องป้องกันได้' },
    'snapshot-lock-busy': { en: 'Another backup is writing right now. Please try again.', th: 'มีการเขียนข้อมูลสำรองอยู่ กรุณาลองใหม่' },
    'snapshot-lock-failed': { en: 'The backup writing lock could not be used.', th: 'ไม่สามารถใช้ล็อกการเขียนข้อมูลสำรองได้' },
    'job-lock-busy': { en: 'Another backup task is running. Please wait and try again.', th: 'มีงานสำรองข้อมูลอื่นกำลังทำงานอยู่ กรุณารอแล้วลองใหม่' },
    'job-lock-failed': { en: 'The backup task lock could not be used.', th: 'ไม่สามารถใช้ล็อกงานสำรองข้อมูลได้' },
    'lock-lost': { en: 'The backup task lock was lost. Please try again.', th: 'สูญเสียล็อกงานสำรองข้อมูล กรุณาลองใหม่' },
    'lock-release-failed': { en: 'The backup task lock could not be released cleanly. Please check before trying again.', th: 'ไม่สามารถปล่อยล็อกงานสำรองข้อมูลได้เรียบร้อย กรุณาตรวจสอบก่อนลองใหม่' },
    'publish-unresolved': { en: 'A backup pack was published but the lock loss stopped its rollback. Check the backups before trying again.', th: 'ข้อมูลสำรองถูกเผยแพร่แล้วแต่การสูญเสียล็อกทำให้ย้อนกลับไม่สำเร็จ กรุณาตรวจสอบข้อมูลสำรองก่อนลองใหม่' },
    'bot-list-failed': { en: 'The local bot list could not be read.', th: 'ไม่สามารถอ่านรายการบอทในเครื่องได้' },
    FEATURE_DISABLED: { en: 'This feature is disabled on this PC.', th: 'คุณลักษณะนี้ถูกปิดใช้งานบนเครื่องนี้' },
    STALE_PREVIEW: { en: 'The preview changed. Review the fresh diff before confirming.', th: 'ตัวอย่างการเปลี่ยนแปลงเปลี่ยนไปแล้ว ตรวจสอบ diff ใหม่อีกครั้งก่อนยืนยัน' },
    LOCK_FAILED: { en: 'The backup task lock could not be used.', th: 'ไม่สามารถใช้ล็อกงานสำรองข้อมูลได้' },
    MARKER_FOLDER_UNAVAILABLE: { en: 'The interrupted-write folder could not be read.', th: 'ไม่สามารถอ่านโฟลเดอร์งานเขียนที่ถูกขัดจังหวะได้' },
    FILE_TOO_LARGE: { en: 'The file is too large to approve.', th: 'ไฟล์ใหญ่เกินกว่าจะอนุมัติได้' },
    FILE_CHANGED: { en: 'The file changed while it was being read.', th: 'ไฟล์มีการเปลี่ยนแปลงระหว่างการอ่าน' },
    FILE_UNREADABLE: { en: 'The file could not be read safely.', th: 'ไม่สามารถอ่านไฟล์ได้อย่างปลอดภัย' },
    FILE_NOT_TEXT: { en: 'The file is not plain text and cannot be approved.', th: 'ไฟล์ไม่ใช่ข้อความธรรมดาและไม่อาจอนุมัติได้' },
    FILE_UNSAFE: { en: 'The file is not safe to approve.', th: 'ไฟล์ไม่ปลอดภัยที่จะอนุมัติ' },
    PATH_NOT_ALLOWED: { en: 'This path is excluded from secret approvals.', th: 'พาธนี้ไม่อยู่ในข้อยกเว้นการอนุมัติความลับ' },
    NAME_SECRET: { en: 'Secret-like file names cannot be approved.', th: 'ชื่อไฟล์ที่ดูเหมือนความลับไม่อาจอนุมัติได้' },
    BOT_LIST_FAILED: { en: 'The local bot list could not be read.', th: 'ไม่สามารถอ่านรายชื่อบอทในเครื่องได้' },
    BOT_NOT_RESOLVED: { en: 'The local bot could not be resolved.', th: 'ไม่สามารถระบุบอทในเครื่องได้' },
    FILE_NOT_FOUND: { en: 'The file was not found.', th: 'ไม่พบไฟล์' },
    NO_SECRET_MATCH: { en: 'No secret match was found on the selected lines.', th: 'ไม่พบข้อมูลที่ตรงกับความลับในบรรทัดที่เลือก' },
    APPROVAL_STORE_UNAVAILABLE: { en: 'The secret approval store could not be read.', th: 'ไม่สามารถอ่านที่เก็บการอนุมัติความลับได้' },
    APPROVAL_FAILED: { en: 'The secret approval could not be updated.', th: 'ไม่สามารถอัปเดตการอนุมัติความลับได้' },
    APPROVAL_STORE_WRITE_FAILED: { en: 'The secret approval store could not be saved.', th: 'ไม่สามารถบันทึกที่เก็บการอนุมัติความลับได้' },
    OABC_SECRET_APPROVAL_PC_ONLY: { en: 'Secret approval is available on the owner PC only.', th: 'การอนุมัติความลับใช้ได้เฉพาะเครื่องของเจ้าของ' },
    'done': { en: 'Files are written.', th: 'เขียนไฟล์เรียบร้อยแล้ว' },
    'untouched': { en: 'The app did not change any files.', th: 'แอปไม่ได้เปลี่ยนแปลงไฟล์ใดๆ' },
    'conflict': { en: 'The result could not be confirmed. Check the file locations before choosing recovery.', th: 'ไม่สามารถยืนยันผลลัพธ์ได้ ตรวจสอบตำแหน่งไฟล์ก่อนเลือกการกู้คืน' },
    'path-unsupported': { en: 'This file path is too long or has characters the file helper does not support, so the app did not change any files.', th: 'พาธไฟล์ยาวเกินไปหรือมีอักขระที่ตัวช่วยไฟล์ไม่รองรับ แอปจึงไม่ได้เปลี่ยนไฟล์ใดๆ' },
    'marker-unavailable': { en: 'No interrupted-write notice is available for this bot.', th: 'ไม่มีประกาศงานเขียนที่ถูกขัดจังหวะสำหรับบอทนี้' },
    'marker-unreadable': { en: 'The interrupted-write notice could not be read safely.', th: 'ไม่สามารถอ่านประกาศงานเขียนที่ถูกขัดจังหวะได้อย่างปลอดภัย' },
    'pack-unreadable': { en: 'The chosen backup copy could not be verified.', th: 'ไม่สามารถยืนยันสำเนาสำรองที่เลือกได้' },
    'checkpoint-mismatch': { en: 'The named copy does not match the interrupted write.', th: 'สำเนาที่ระบุไม่ตรงกับงานเขียนที่ถูกขัดจังหวะ' },
    'bot-mismatch': { en: 'The backup copy belongs to a different bot.', th: 'สำเนาสำรองเป็นของบอทอื่น' },
    'source-required': { en: 'Choose a verified backup copy first.', th: 'เลือกสำเนาสำรองที่ยืนยันแล้วก่อน' },
    'preview-failed': { en: 'The preview could not be prepared.', th: 'ไม่สามารถเตรียมตัวอย่างได้' },
    'confirm-failed': { en: 'The write could not be prepared.', th: 'ไม่สามารถเตรียมการเขียนได้' },
    'recover-preview-failed': { en: 'The recovery preview could not be prepared.', th: 'ไม่สามารถเตรียมตัวอย่างการกู้คืนได้' },
    'recover-failed': { en: 'The recovery could not be prepared.', th: 'ไม่สามารถเตรียมการกู้คืนได้' },
    'invalid-schedule': { en: 'The backup schedule is invalid.', th: 'ตารางการสำรองข้อมูลไม่ถูกต้อง' },
    'settings-unreadable': { en: 'The settings could not be read. Please try again.', th: 'ไม่สามารถอ่านการตั้งค่าได้ กรุณาลองใหม่' },
    skipped: { en: 'This backup step was skipped.', th: 'ข้ามขั้นตอนการสำรองข้อมูลนี้แล้ว' },
    'ok': { en: 'The operation completed.', th: 'ดำเนินการเสร็จแล้ว' },
    disabled: { en: 'Backups are turned off.', th: 'การสำรองข้อมูลถูกปิดอยู่' },
    'schedule-changed': { en: 'The backup schedule changed, so this run stopped before finishing the scheduled slot.', th: 'ตารางการสำรองข้อมูลเปลี่ยนไป รอบนี้จึงหยุดก่อนทำงานตามกำหนดเสร็จ' },
    'folder-unset': { en: 'No backup folder is chosen.', th: 'ยังไม่ได้เลือกโฟลเดอร์สำรองข้อมูล' },
    'staging-unavailable': { en: 'The backup staging folder is unavailable, so no backup pack was written.', th: 'โฟลเดอร์ชั่วคราวสำหรับสำรองข้อมูลไม่พร้อมใช้งาน จึงไม่ได้เขียนชุดข้อมูลสำรอง' },
    'lock-unavailable': { en: 'The backup lock folder is unavailable.', th: 'โฟลเดอร์ล็อกของการสำรองข้อมูลไม่พร้อมใช้งาน' },
    'target-exists': { en: 'A backup with the same identifier already exists.', th: 'มีข้อมูลสำรองรหัสเดียวกันอยู่แล้ว' },
    'staging-exists': { en: 'A temporary backup folder with the same identifier already exists.', th: 'มีโฟลเดอร์สำรองข้อมูลชั่วคราวรหัสเดียวกันอยู่แล้ว' },
    'unreadable-home': { en: 'A bot home folder could not be read.', th: 'อ่านโฟลเดอร์บ้านของบอทไม่ได้' },
    'invalid-home': { en: 'A bot home folder is not usable.', th: 'โฟลเดอร์บ้านของบอทไม่สามารถใช้งานได้' },
    'unsafe-home': { en: 'A bot home folder is not safe to use.', th: 'โฟลเดอร์บ้านของบอทไม่ปลอดภัยสำหรับใช้งาน' },
    unreadable: { en: 'A file or folder could not be read.', th: 'ไม่สามารถอ่านไฟล์หรือโฟลเดอร์ได้' },
    'not-an-object': { en: 'The saved backup settings are invalid.', th: 'การตั้งค่าการสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'unknown-field': { en: 'The backup settings contain an unknown field.', th: 'การตั้งค่าการสำรองข้อมูลมีฟิลด์ที่ไม่รู้จัก' },
    'invalid-enabled': { en: 'The saved backup enabled setting is invalid.', th: 'ค่าการเปิดใช้การสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'invalid-time': { en: 'The saved backup time is invalid.', th: 'เวลาการสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'invalid-cadence': { en: 'The saved backup cadence is invalid.', th: 'รอบการสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'invalid-retention-days': { en: 'The saved backup retention period is invalid.', th: 'ระยะเวลาเก็บข้อมูลสำรองที่บันทึกไว้ไม่ถูกต้อง' },
    'invalid-folder': { en: 'The saved backup folder value is invalid.', th: 'ค่าโฟลเดอร์สำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'unsafe-folder': { en: 'The saved backup folder path is not safe.', th: 'พาธโฟลเดอร์สำรองข้อมูลที่บันทึกไว้ไม่ปลอดภัย' },
    'invalid-extra-shared-roots': { en: 'The saved extra protected folders list is invalid.', th: 'รายการโฟลเดอร์ป้องกันเพิ่มเติมที่บันทึกไว้ไม่ถูกต้อง' },
    'invalid-extra-shared-root': { en: 'An extra protected folder entry is invalid.', th: 'รายการโฟลเดอร์ป้องกันเพิ่มเติมไม่ถูกต้อง' },
    'duplicate-extra-shared-root': { en: 'The extra protected folders list contains a duplicate.', th: 'รายการโฟลเดอร์ป้องกันเพิ่มเติมมีรายการซ้ำ' },
    'unsafe-extra-shared-root': { en: 'An extra protected folder path is not safe.', th: 'พาธโฟลเดอร์ป้องกันเพิ่มเติมไม่ปลอดภัย' },
    'invalid-stored-settings': { en: 'The saved backup settings are invalid.', th: 'การตั้งค่าการสำรองข้อมูลที่บันทึกไว้ไม่ถูกต้อง' },
    'missing-field': { en: 'A required backup setting is missing.', th: 'การตั้งค่าการสำรองข้อมูลที่จำเป็นหายไป' },
    'invalid-entry': { en: 'A bot list entry could not be used for backup.', th: 'รายการบอทไม่สามารถใช้สำหรับการสำรองข้อมูลได้' },
    'missing-id': { en: 'A bot list entry has no ID, so it was skipped.', th: 'รายการบอทไม่มีรหัส จึงข้ามรายการนี้' },
    'invalid-id': { en: 'A bot list entry has an invalid ID, so it was skipped.', th: 'รายการบอทมีรหัสไม่ถูกต้อง จึงข้ามรายการนี้' },
    'missing-name': { en: 'A bot list entry has no name, so it was skipped.', th: 'รายการบอทไม่มีชื่อ จึงข้ามรายการนี้' },
    'duplicate-id': { en: 'The bot list contains duplicate IDs, so those entries were skipped.', th: 'รายการบอทมีรหัสซ้ำ จึงข้ามรายการเหล่านั้น' },
    'invalid-request': { en: 'The backup request is invalid.', th: 'คำขอสำรองข้อมูลไม่ถูกต้อง' },
    'invalid-bots-root': { en: 'The local bots folder could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์บอทในเครื่องได้' },
    'unapproved-bots-root': { en: 'The local bots folder is not the approved folder.', th: 'โฟลเดอร์บอทในเครื่องไม่ใช่โฟลเดอร์ที่ได้รับอนุญาต' },
    'missing-bots-root': { en: 'The local bots folder does not exist.', th: 'ไม่พบโฟลเดอร์บอทในเครื่อง' },
    'bots-root-not-directory': { en: 'The local bots folder is not a folder.', th: 'โฟลเดอร์บอทในเครื่องไม่ใช่โฟลเดอร์' },
    'unsafe-bots-root': { en: 'The local bots folder is not safe to use.', th: 'โฟลเดอร์บอทในเครื่องไม่ปลอดภัยสำหรับใช้งาน' },
    'invalid-bot-id': { en: 'A bot ID is invalid, so the bot was skipped.', th: 'รหัสบอทไม่ถูกต้อง จึงข้ามบอทนี้' },
    'invalid-bot-name': { en: 'A bot name is invalid, so the bot was skipped.', th: 'ชื่อบอทไม่ถูกต้อง จึงข้ามบอทนี้' },
    'bot-not-listed': { en: 'The bot is not in the local bot list.', th: 'ไม่พบบอทนี้ในรายการบอทในเครื่อง' },
    'duplicate-bot-id': { en: 'The bot ID appears more than once, so the bot was skipped.', th: 'รหัสบอทปรากฏมากกว่าหนึ่งครั้ง จึงข้ามบอทนี้' },
    'invalid-binding': { en: 'The bot folder binding is invalid, so the bot was skipped.', th: 'การผูกโฟลเดอร์บอทไม่ถูกต้อง จึงข้ามบอทนี้' },
    'duplicate-binding': { en: 'The bot folder binding is duplicated, so the bot was skipped.', th: 'การผูกโฟลเดอร์บอทซ้ำกัน จึงข้ามบอทนี้' },
    'missing-home': { en: 'The bot home folder does not exist.', th: 'ไม่พบโฟลเดอร์บ้านของบอท' },
    'not-directory': { en: 'The bot home path is not a folder.', th: 'พาธบ้านของบอทไม่ใช่โฟลเดอร์' },
    'link-or-reparse': { en: 'The bot home is or contains a link or reparse point.', th: 'โฟลเดอร์บ้านของบอทเป็นหรือมีลิงก์หรือ reparse point' },
    'alias-collision': { en: 'The bot home name conflicts with another name.', th: 'ชื่อโฟลเดอร์บ้านของบอทขัดแย้งกับชื่ออื่น' },
    'unsafe-home-path': { en: 'The bot home path could not be verified.', th: 'ไม่สามารถตรวจสอบพาธบ้านของบอทได้' },
    'duplicate-home': { en: 'More than one bot uses the same home folder, so they were skipped.', th: 'มีบอทมากกว่าหนึ่งตัวใช้โฟลเดอร์บ้านเดียวกัน จึงข้ามบอทเหล่านี้' },
    'home-identity-unavailable': { en: 'The bot home identity could not be read.', th: 'ไม่สามารถอ่านข้อมูลระบุตัวตนโฟลเดอร์บ้านของบอทได้' },
    'identity-mismatch': { en: 'The bot home identity changed.', th: 'ข้อมูลระบุตัวตนโฟลเดอร์บ้านของบอทเปลี่ยนไป' },
    'empty-path': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'too-long': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'control-character': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'not-absolute': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'unc-path': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'device-path': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'ads-stream': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    traversal: { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'aliased-spelling': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'short-name': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'invalid-character': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'device-name': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'unsafe-approved-root': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'duplicate-root-alias': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'unsafe-protected-root': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'root-missing': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'root-not-directory': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'outside-approved-root': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'not-found': { en: 'A backup file or folder was not found.', th: 'ไม่พบไฟล์หรือโฟลเดอร์สำรองข้อมูล' },
    link: { en: 'A backup path check failed because of a link.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่านเพราะมีลิงก์' },
    'reparse-point': { en: 'A backup path check failed because of a reparse point.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่านเพราะมี reparse point' },
    hardlink: { en: 'A backup path check failed because of a hard link.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่านเพราะมี hard link' },
    'protected-scope-overlap': { en: 'A backup path overlaps a protected folder.', th: 'พาธสำรองข้อมูลทับซ้อนกับโฟลเดอร์ที่ต้องป้องกัน' },
    'invalid-root': { en: 'The backup root is invalid.', th: 'โฟลเดอร์สำรองข้อมูลหลักไม่ถูกต้อง' },
    'unsafe-root': { en: 'The backup root is not safe to use.', th: 'โฟลเดอร์สำรองข้อมูลหลักไม่ปลอดภัยสำหรับใช้งาน' },
    'root-invalid': { en: 'The backup root is not usable.', th: 'โฟลเดอร์สำรองข้อมูลหลักไม่สามารถใช้งานได้' },
    'root-changed': { en: 'The backup root changed during the operation.', th: 'โฟลเดอร์สำรองข้อมูลหลักเปลี่ยนไประหว่างดำเนินการ' },
    'capability-required': { en: 'The backup folder could not be verified.', th: 'ไม่สามารถตรวจสอบโฟลเดอร์สำรองข้อมูลได้' },
    'capability-expired': { en: 'The backup folder verification expired.', th: 'การตรวจสอบโฟลเดอร์สำรองข้อมูลหมดอายุแล้ว' },
    category: { en: 'The backup category is invalid.', th: 'หมวดหมู่ข้อมูลสำรองไม่ถูกต้อง' },
    'backup-id': { en: 'The backup identifier is invalid.', th: 'รหัสข้อมูลสำรองไม่ถูกต้อง' },
    ambiguous: { en: 'More than one backup matched the request.', th: 'มีข้อมูลสำรองมากกว่าหนึ่งรายการตรงกับคำขอ' },
    'root-mismatch': { en: 'The backup does not belong to the chosen folder.', th: 'ข้อมูลสำรองไม่ได้อยู่ในโฟลเดอร์ที่เลือก' },
    'snapshot-changed': { en: 'The backup changed during verification.', th: 'ข้อมูลสำรองเปลี่ยนไประหว่างการตรวจสอบ' },
    'lock-not-owned': { en: 'The backup task lock was lost.', th: 'สูญเสียล็อกงานสำรองข้อมูล' },
    'reader-closed': { en: 'The backup could not be read because it was already closed.', th: 'อ่านข้อมูลสำรองไม่ได้เพราะปิดไปแล้ว' },
    'folder-changed': { en: 'The backup folder changed during verification.', th: 'โฟลเดอร์สำรองข้อมูลเปลี่ยนไประหว่างการตรวจสอบ' },
    'missing-file': { en: 'A backup file is missing.', th: 'ไฟล์สำรองข้อมูลหายไป' },
    'payload-unreadable': { en: 'A backup file could not be read safely.', th: 'ไม่สามารถอ่านไฟล์สำรองข้อมูลได้อย่างปลอดภัย' },
    'hash-mismatch': { en: 'A backup file did not match its checksum.', th: 'ไฟล์สำรองข้อมูลไม่ตรงกับค่าตรวจสอบ' },
    'size-mismatch': { en: 'A backup file size did not match its record.', th: 'ขนาดไฟล์สำรองข้อมูลไม่ตรงกับบันทึก' },
    'unexpected-file': { en: 'The backup contains an unexpected file.', th: 'ข้อมูลสำรองมีไฟล์ที่ไม่คาดคิด' },
    'invalid-path': { en: 'A backup path is invalid.', th: 'พาธสำรองข้อมูลไม่ถูกต้อง' },
    'duplicate-path': { en: 'The backup contains a duplicate path.', th: 'ข้อมูลสำรองมีพาธซ้ำกัน' },
    'path-prefix': { en: 'A backup path conflicts with another path.', th: 'พาธสำรองข้อมูลขัดแย้งกับพาธอื่น' },
    'not-included': { en: 'A required file was not included in the backup.', th: 'ไฟล์ที่จำเป็นไม่ได้ถูกรวมไว้ในข้อมูลสำรอง' },
    'invalid-bots': { en: 'The bot list for cleanup is invalid.', th: 'รายการบอทสำหรับการล้างข้อมูลไม่ถูกต้อง' },
    'invalid-bot': { en: 'A bot entry for cleanup is invalid.', th: 'รายการบอทสำหรับการล้างข้อมูลไม่ถูกต้อง' },
    'invalid-bot-home': { en: 'A bot home folder for cleanup is invalid.', th: 'โฟลเดอร์บ้านของบอทสำหรับการล้างข้อมูลไม่ถูกต้อง' },
    'duplicate-bot': { en: 'The cleanup list contains a duplicate bot.', th: 'รายการล้างข้อมูลมีบอทซ้ำกัน' },
    'unexpected-entry': { en: 'The backup folder contains an unexpected entry.', th: 'โฟลเดอร์สำรองข้อมูลมีรายการที่ไม่คาดคิด' },
    'missing-verified-copy': { en: 'A verified copy of the backup is missing.', th: 'ไม่พบสำเนาข้อมูลสำรองที่ตรวจสอบแล้ว' },
    marker: { en: 'A bot has an interrupted write marker, so cleanup skipped it.', th: 'บอทมีเครื่องหมายการเขียนที่ค้างอยู่ จึงข้ามการล้างข้อมูล' },
    'marker-bot-unknown': { en: 'A write marker could not be matched to a bot, so cleanup skipped the candidate.', th: 'ไม่สามารถจับคู่เครื่องหมายการเขียนกับบอทได้ จึงข้ามรายการนั้น' },
    'owner-unknown': { en: 'The owner of a backup could not be confirmed, so cleanup skipped it.', th: 'ไม่สามารถยืนยันเจ้าของข้อมูลสำรองได้ จึงข้ามการล้างข้อมูลนั้น' },
    'kept-files': { en: 'Kept files still use this backup, so cleanup skipped it.', th: 'ยังมีไฟล์ที่เก็บไว้ใช้อ้างอิงข้อมูลสำรองนี้ จึงข้ามการล้างข้อมูล' },
    'cleaner-deleted': { en: 'An old kept copy was removed.', th: 'ลบสำเนาที่เก็บไว้เก่าแล้ว' },
    'cleaner-keep': { en: 'A kept copy was not removed because it could not be verified.', th: 'ไม่ได้ลบสำเนาที่เก็บไว้เพราะตรวจสอบไม่ผ่าน' },
    'not-a-directory': { en: 'A backup path check failed, so that step stopped.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'unexpected-entry-type': { en: 'A backup file check failed, so that step stopped.', th: 'การตรวจสอบไฟล์สำรองข้อมูลไม่ผ่าน จึงหยุดขั้นตอนนั้น' },
    'too-large': { en: 'A backup file or folder is too large.', th: 'ไฟล์หรือโฟลเดอร์สำรองข้อมูลมีขนาดใหญ่เกินไป' },
    'changed-during-read': { en: 'A backup file changed while it was being checked.', th: 'ไฟล์สำรองข้อมูลเปลี่ยนไประหว่างการตรวจสอบ' },
    'snapshot-unreadable': { en: 'A backup snapshot could not be read.', th: 'ไม่สามารถอ่านข้อมูลสำรองได้' },
    'missing-entry': { en: 'A backup snapshot is incomplete.', th: 'ข้อมูลสำรองไม่ครบถ้วน' },
    'manifest-size': { en: 'A backup manifest check failed.', th: 'การตรวจสอบรายการไฟล์สำรองข้อมูลไม่ผ่าน' },
    'hash-size': { en: 'A backup manifest check failed.', th: 'การตรวจสอบรายการไฟล์สำรองข้อมูลไม่ผ่าน' },
    'manifest-unreadable': { en: 'A backup manifest could not be read.', th: 'ไม่สามารถอ่านรายการไฟล์สำรองข้อมูลได้' },
    'hash-format': { en: 'A backup manifest check failed.', th: 'การตรวจสอบรายการไฟล์สำรองข้อมูลไม่ผ่าน' },
    'manifest-json': { en: 'A backup manifest is not valid.', th: 'รายการไฟล์สำรองข้อมูลไม่ถูกต้อง' },
    'source-not-local': { en: 'The backup is not a verified local copy.', th: 'ข้อมูลสำรองไม่ใช่สำเนาในเครื่องที่ตรวจสอบแล้ว' },
    'manifest-not-canonical': { en: 'A backup manifest check failed.', th: 'การตรวจสอบรายการไฟล์สำรองข้อมูลไม่ผ่าน' },
    'payload-link': { en: 'A backup path check failed because of a link.', th: 'การตรวจสอบพาธสำรองข้อมูลไม่ผ่านเพราะมีลิงก์' },
    'manifest-too-large': { en: 'A backup manifest is too large.', th: 'รายการไฟล์สำรองข้อมูลมีขนาดใหญ่เกินไป' },
    'duplicate-write': { en: 'A backup file could not be written because it already exists.', th: 'เขียนไฟล์สำรองข้อมูลไม่ได้เพราะมีไฟล์อยู่แล้ว' },
    cleanup: { en: 'A temporary backup folder could not be cleaned up.', th: 'ไม่สามารถล้างโฟลเดอร์สำรองข้อมูลชั่วคราวได้' },
    write: { en: 'The backup could not be written.', th: 'ไม่สามารถเขียนข้อมูลสำรองได้' },
    verify: { en: 'The backup could not be verified.', th: 'ไม่สามารถตรวจสอบข้อมูลสำรองได้' },
    publish: { en: 'The backup could not be published.', th: 'ไม่สามารถเผยแพร่ข้อมูลสำรองได้' },
    'unsupported-option': { en: 'The backup request contains an unsupported option.', th: 'คำขอสำรองข้อมูลมีตัวเลือกที่ไม่รองรับ' },
    'reader-failed': { en: 'A backup could not be read.', th: 'ไม่สามารถอ่านข้อมูลสำรองได้' },
    'invalid-reader': { en: 'A backup reader could not be used.', th: 'ไม่สามารถใช้งานตัวอ่านข้อมูลสำรองได้' },
    'invalid-policy': { en: 'The backup retention policy is invalid.', th: 'นโยบายเก็บข้อมูลสำรองไม่ถูกต้อง' },
    'invalid-now': { en: 'The backup cleanup time is invalid.', th: 'เวลาล้างข้อมูลสำรองไม่ถูกต้อง' },
    'duplicate-snapshot': { en: 'The backup list contains a duplicate entry.', th: 'รายการข้อมูลสำรองมีรายการซ้ำกัน' },
    'unverified-local-copy': { en: 'A backup copy could not be verified.', th: 'ไม่สามารถตรวจสอบสำเนาข้อมูลสำรองได้' },
    'foreign-local-copy': { en: 'An imported backup cannot be used for automatic cleanup.', th: 'ข้อมูลสำรองที่นำเข้ามาไม่สามารถใช้สำหรับการล้างอัตโนมัติได้' },
    'too-many-snapshots': { en: 'There are too many backups to evaluate.', th: 'มีข้อมูลสำรองมากเกินกว่าจะประเมินได้' },
    backslash: { en: 'A backup path contains a backslash instead of a forward slash.', th: 'พาธสำรองข้อมูลมีเครื่องหมายแบ็กสแลชแทนเครื่องหมายทับหน้า' },
    binary: { en: 'A file was skipped because it is not plain text.', th: 'ข้ามไฟล์เพราะไม่ใช่ข้อความธรรมดา' },
    'bot-id': { en: 'The backup bot ID is invalid.', th: 'รหัสบอทของข้อมูลสำรองไม่ถูกต้อง' },
    'bot-name': { en: 'The backup bot name is invalid.', th: 'ชื่อบอทของข้อมูลสำรองไม่ถูกต้อง' },
    bytes: { en: 'The backup size record is invalid.', th: 'บันทึกขนาดข้อมูลสำรองไม่ถูกต้อง' },
    consistency: { en: 'The backup consistency record is invalid.', th: 'บันทึกความครบถ้วนของข้อมูลสำรองไม่ถูกต้อง' },
    'created-at': { en: 'The backup time record is invalid.', th: 'บันทึกเวลาของข้อมูลสำรองไม่ถูกต้อง' },
    'daily-recent-day': { en: 'A recent daily backup is kept.', th: 'เก็บข้อมูลสำรองรายวันล่าสุดไว้' },
    'daily-weekly-checkpoint': { en: 'A weekly daily-backup checkpoint is kept.', th: 'เก็บจุดตรวจสอบรายสัปดาห์ของข้อมูลสำรองรายวันไว้' },
    'drive-letter': { en: 'A backup path contains a drive letter.', th: 'พาธสำรองข้อมูลมีตัวอักษรไดรฟ์' },
    'empty-segment': { en: 'A backup path contains an empty segment.', th: 'พาธสำรองข้อมูลมีส่วนของพาธว่าง' },
    'exporter-version': { en: 'The backup exporter version is invalid.', th: 'เวอร์ชันตัวส่งออกข้อมูลสำรองไม่ถูกต้อง' },
    'file-bytes': { en: 'A backup file size record is invalid.', th: 'บันทึกขนาดไฟล์สำรองข้อมูลไม่ถูกต้อง' },
    'file-hash': { en: 'A backup file hash record is invalid.', th: 'บันทึกค่าแฮชของไฟล์สำรองข้อมูลไม่ถูกต้อง' },
    'file-path': { en: 'A backup file path is invalid.', th: 'พาธไฟล์สำรองข้อมูลไม่ถูกต้อง' },
    files: { en: 'The backup file list is invalid.', th: 'รายการไฟล์สำรองข้อมูลไม่ถูกต้อง' },
    'future-dated': { en: 'A backup dated in the future was kept.', th: 'เก็บข้อมูลสำรองที่ลงวันที่ในอนาคตไว้' },
    'git-bundle-awaiting-proof': { en: 'A Git bundle was kept until its proof is available.', th: 'เก็บ Git bundle ไว้จนกว่าจะมีหลักฐานยืนยัน' },
    'git-bundle-latest-ref': { en: 'The latest Git bundle for this reference is kept.', th: 'เก็บ Git bundle ล่าสุดของข้อมูลอ้างอิงนี้ไว้' },
    'git-bundle-superseded': { en: 'An older Git bundle was replaced by a newer one.', th: 'Git bundle เก่าถูกแทนที่ด้วยอันใหม่' },
    linked: { en: 'A file was skipped because it is a link or has multiple links.', th: 'ข้ามไฟล์เพราะเป็นลิงก์หรือมีลิงก์มากกว่าหนึ่ง' },
    local: { en: 'The backup local metadata is invalid.', th: 'ข้อมูลเฉพาะเครื่องของข้อมูลสำรองไม่ถูกต้อง' },
    'missing-optional': { en: 'The backup optional-file record is invalid.', th: 'บันทึกไฟล์ทางเลือกของข้อมูลสำรองไม่ถูกต้อง' },
    'name-secret': { en: 'A file was skipped because its name looks like it contains a secret.', th: 'ข้ามไฟล์เพราะชื่อไฟล์ดูเหมือนมีข้อมูลลับ' },
    'not-nfc': { en: 'A backup path is not Unicode-normalized.', th: 'พาธสำรองข้อมูลไม่ได้อยู่ในรูปแบบ Unicode ปกติ' },
    'not-object': { en: 'The backup data is not a valid object.', th: 'ข้อมูลสำรองไม่ใช่ข้อมูลอ็อบเจกต์ที่ถูกต้อง' },
    'not-relative': { en: 'A backup path is not a safe relative path.', th: 'พาธสำรองข้อมูลไม่ใช่พาธสัมพัทธ์ที่ปลอดภัย' },
    omissions: { en: 'The backup omission list is invalid.', th: 'รายการสิ่งที่ไม่ได้สำรองข้อมูลไม่ถูกต้อง' },
    'over-limit': { en: 'A file was skipped because it is too large, the backup pack has too many files, or the pack would exceed its total size limit.', th: 'ข้ามไฟล์เพราะไฟล์มีขนาดใหญ่เกินไป ชุดข้อมูลสำรองมีไฟล์มากเกินไป หรือชุดข้อมูลสำรองจะมีขนาดรวมเกินกำหนด' },
    'pre-change-latest-scope': { en: 'The latest pre-change copy for this scope is kept.', th: 'เก็บสำเนาก่อนเปลี่ยนแปลงล่าสุดของขอบเขตนี้ไว้' },
    'pre-change-recent': { en: 'A recent pre-change copy is kept.', th: 'เก็บสำเนาก่อนเปลี่ยนแปลงล่าสุดไว้' },
    reason: { en: 'The backup reason text is invalid.', th: 'ข้อความเหตุผลของข้อมูลสำรองไม่ถูกต้อง' },
    'reserved-name': { en: 'A backup path uses a reserved device name.', th: 'พาธสำรองข้อมูลใช้ชื่ออุปกรณ์ที่สงวนไว้' },
    'schema-version': { en: 'The backup schema version is not supported.', th: 'เวอร์ชันสคีมาของข้อมูลสำรองไม่รองรับ' },
    source: { en: 'The backup source record is invalid.', th: 'บันทึกแหล่งที่มาของข้อมูลสำรองไม่ถูกต้อง' },
    'time-zone': { en: 'The backup timezone is invalid.', th: 'เขตเวลาของข้อมูลสำรองไม่ถูกต้อง' },
    'too-many-files': { en: 'The backup contains too many files.', th: 'ข้อมูลสำรองมีไฟล์มากเกินไป' },
    'too-many-omissions': { en: 'The backup has too many omission entries.', th: 'ข้อมูลสำรองมีรายการที่ไม่ได้สำรองมากเกินไป' },
    'total-bytes': { en: 'The backup total size record is invalid.', th: 'บันทึกขนาดรวมของข้อมูลสำรองไม่ถูกต้อง' },
    'trailing-dot-space': { en: 'A backup path ends with a dot or space.', th: 'พาธสำรองข้อมูลลงท้ายด้วยจุดหรือช่องว่าง' },
    'unapproved-secret': { en: 'A file was skipped because it may contain a secret that is not approved for backup.', th: 'ข้ามไฟล์เพราะอาจมีข้อมูลลับที่ยังไม่ได้อนุมัติสำหรับการสำรองข้อมูล' },
    'unknown-category': { en: 'The backup category is unknown, so cleanup kept it.', th: 'ไม่รู้จักหมวดหมู่ข้อมูลสำรอง จึงเก็บไว้ระหว่างการล้างข้อมูล' },
    'unknown-entry': { en: 'A file or folder was skipped because it is not a regular file or folder.', th: 'ข้ามไฟล์หรือโฟลเดอร์เพราะไม่ใช่ไฟล์หรือโฟลเดอร์ทั่วไป' },
    'unsafe-name': { en: 'A file was skipped because its name is not safe to store.', th: 'ข้ามไฟล์เพราะชื่อไฟล์ไม่ปลอดภัยสำหรับจัดเก็บ' },
    'unverified-manifest': { en: 'An unverified backup was kept during cleanup.', th: 'เก็บข้อมูลสำรองที่ยังไม่ได้ตรวจสอบไว้ระหว่างการล้างข้อมูล' },
    'update-over-count': { en: 'An update backup exceeded the kept copy count.', th: 'ข้อมูลสำรองก่อนอัปเดตมีจำนวนเกินกำหนดที่เก็บไว้' },
    'update-within-count': { en: 'An update backup is within the kept copy count.', th: 'ข้อมูลสำรองก่อนอัปเดตอยู่ในจำนวนที่เก็บไว้' },
    'week-start': { en: 'The backup retention week must start on Monday.', th: 'สัปดาห์การเก็บข้อมูลสำรองต้องเริ่มวันจันทร์' },
    unknown: { en: 'The backup result could not be identified.', th: 'ไม่สามารถระบุผลลัพธ์การสำรองข้อมูลได้' },
    SESSIONS_REVOKE_FAILED: { en: 'Existing sessions could not be revoked.', th: 'ไม่สามารถเพิกถอนเซสชันเดิมได้' },
    PAIRING_REVOKE_FAILED: { en: 'Pending pairing codes could not be revoked.', th: 'ไม่สามารถเพิกถอนรหัสจับคู่ที่ค้างอยู่ได้' },
    DEVICES_REVOKE_FAILED: { en: 'Paired devices could not be revoked.', th: 'ไม่สามารถเพิกถอนอุปกรณ์ที่จับคู่ไว้ได้' },
    ROLLBACK_FAILED: { en: 'The change failed and could not be rolled back. Please check the data folder.', th: 'การเปลี่ยนแปลงล้มเหลวและย้อนกลับไม่ได้ กรุณาตรวจสอบโฟลเดอร์ข้อมูล' },
    ROLLBACK_PARTIAL: { en: 'The change failed and was only partially rolled back. Please check the data folder.', th: 'การเปลี่ยนแปลงล้มเหลวและย้อนกลับได้เพียงบางส่วน กรุณาตรวจสอบโฟลเดอร์ข้อมูล' },
    AUDIT_UNAVAILABLE: { en: 'The security audit log is unavailable.', th: 'บันทึกความปลอดภัยไม่พร้อมใช้งาน' },
    AUDIT_WRITE_FAILED: { en: 'The security audit log could not be written.', th: 'เขียนบันทึกความปลอดภัยไม่สำเร็จ' },
    RESET_LOCK_TIMEOUT: { en: 'The password reset lock timed out. Please try again.', th: 'ล็อกรีเซ็ตรหัสผ่านหมดเวลา กรุณาลองใหม่' },
    RESET_RATE_LIMITED: { en: 'Too many password resets. Please wait before trying again.', th: 'รีเซ็ตรหัสผ่านหลายครั้งเกินไป กรุณารอก่อนลองใหม่' },
    BINDINGS_CORRUPT: { en: 'The project bindings file is corrupt.', th: 'ไฟล์ project-bindings เสียหาย' },
    INVALID_BINDING: { en: 'The project binding is invalid.', th: 'ข้อมูล binding ไม่ถูกต้อง' },
    REVISION_CONFLICT: { en: 'The data changed since you loaded it. Reload and try again.', th: 'ข้อมูลถูกเปลี่ยนหลังโหลด กรุณาโหลดใหม่แล้วลองอีกครั้ง' },
    REVISION_OVERFLOW: { en: 'The revision number is out of range.', th: 'หมายเลข revision เกินช่วงที่รองรับ' },
    CORRUPT_STORE: { en: 'The stored data is corrupt.', th: 'ข้อมูลที่จัดเก็บเสียหาย' },
    WRITE_FAILED: { en: 'The data could not be saved.', th: 'บันทึกข้อมูลไม่สำเร็จ' },
    NOT_OWNER_PC: { en: 'This can only be changed on the owner PC.', th: 'แก้ไขได้เฉพาะบนเครื่องเจ้าของเท่านั้น' },
    INVALID_JSON: { en: 'The request body is not valid JSON.', th: 'เนื้อหาคำขอไม่ใช่ JSON ที่ถูกต้อง' },
    UNSUPPORTED_MEDIA_TYPE: { en: 'The request must be sent as application/json.', th: 'ต้องส่งข้อมูลเป็น application/json' },
    PAYLOAD_TOO_LARGE: { en: 'The request body is too large.', th: 'ข้อมูลในคำขอใหญ่เกินไป' },
    INVALID_REQUEST: { en: 'The request is invalid.', th: 'คำขอไม่ถูกต้อง' },
    PROFILE_SAVE_FAILED: { en: 'The profile could not be saved.', th: 'บันทึกโปรไฟล์ไม่สำเร็จ' },
    PROFILE_ROLLBACK_FAILED: { en: 'The profile could not be saved and the previous files could not be fully restored; the profile may be partly changed.', th: 'บันทึกโปรไฟล์ไม่สำเร็จ และกู้คืนไฟล์เดิมไม่ครบ โปรไฟล์อาจถูกเปลี่ยนบางส่วน' },
    PROFILE_SAVE_NOT_STARTED: { en: 'The profile could not be saved, but the existing profile and active data were not changed.', th: 'บันทึกโปรไฟล์ไม่สำเร็จ แต่โปรไฟล์เดิมและข้อมูล active ไม่ถูกเปลี่ยน' },
    PROFILE_DELETE_REFUSED: { en: 'The profile was not deleted and nothing was removed. Reload the profile list and try again.', th: 'ยังไม่ได้ลบโปรไฟล์ และไม่มีข้อมูลใดถูกลบ โหลดรายการโปรไฟล์ใหม่แล้วลองอีกครั้ง' },
    PROFILE_DELETE_FAILED: { en: 'The profile was not deleted and nothing was removed. Reload the profile list and try again.', th: 'ยังไม่ได้ลบโปรไฟล์ และไม่มีข้อมูลใดถูกลบ โหลดรายการโปรไฟล์ใหม่แล้วลองอีกครั้ง' },
    PROFILE_DELETE_PARTIAL: { en: 'The profile was only partly deleted, so part of it is already gone. Reload the profile list and try again.', th: 'ลบโปรไฟล์ได้เพียงบางส่วน ข้อมูลบางส่วนถูกลบไปแล้ว โหลดรายการโปรไฟล์ใหม่แล้วลองอีกครั้ง' },
    QUOTA_POLICY_LOCK_UNAVAILABLE: { en: 'The quota policy could not be saved because the data lock (quota-policy.lock) could not be confirmed. Close Orca Console and every backend, confirm no writer is running, then delete only quota-policy.lock in the data folder and try again.', th: 'บันทึกนโยบายโควตาไม่ได้ เพราะยืนยันสถานะ lock ของข้อมูล (quota-policy.lock) ไม่สำเร็จ ปิด Orca Console และ backend ทุกตัว ตรวจว่าไม่มี writer ทำงาน แล้วลบเฉพาะไฟล์ quota-policy.lock ในโฟลเดอร์ข้อมูลก่อนลองใหม่' },
    PROFILE_LABEL_NAME: { en: 'This profile name is an internal label and cannot be saved.', th: 'ชื่อโปรไฟล์นี้เป็นป้ายกำกับภายใน จึงบันทึกเป็นชื่อโปรไฟล์ไม่ได้' },
    EXPECTED_REVISION_REQUIRED: { en: 'This profile was loaded without a revision. Load the latest values before saving.', th: 'โปรไฟล์นี้ถูกโหลดโดยไม่มี revision กรุณาโหลดค่าล่าสุดก่อนบันทึก' },
    EXPECTED_ACTIVE_REVISION_REQUIRED: { en: 'The active profile was loaded without a revision. Load the latest values before changing it.', th: 'โปรไฟล์ที่ใช้งานถูกโหลดโดยไม่มี revision กรุณาโหลดค่าล่าสุดก่อนเปลี่ยน' },
    INVALID_EXPECTED_REVISION: { en: 'The saved profile revision is not valid. Load the latest values before saving.', th: 'revision ของโปรไฟล์ที่บันทึกไว้ไม่ถูกต้อง กรุณาโหลดค่าล่าสุดก่อนบันทึก' },
    INVALID_EXPECTED_ACTIVE_REVISION: { en: 'The active-profile revision is not valid. Load the latest values before changing it.', th: 'revision ของโปรไฟล์ที่ใช้งานไม่ถูกต้อง กรุณาโหลดค่าล่าสุดก่อนเปลี่ยน' },
    PROFILE_REVISION_CONFLICT: { en: 'The data was changed somewhere else. Your draft is still here and was not saved. Load the latest values to compare before saving again.', th: 'ข้อมูลถูกแก้ไขจากที่อื่นแล้ว ฉบับร่างของคุณยังอยู่และยังไม่ได้บันทึก โหลดค่าล่าสุดเพื่อเปรียบเทียบก่อนบันทึกอีกครั้ง' },
    INVALID_HOST: { en: 'Requests from this host are not allowed.', th: 'คำขอจาก Host นี้ไม่ได้รับอนุญาต' },
    PROXY_FORBIDDEN: { en: 'Requests through this proxy are not allowed.', th: 'คำขอผ่าน proxy นี้ไม่ได้รับอนุญาต' },
    ROUTE_NOT_FOUND: { en: 'That API route was not found.', th: 'ไม่พบคำสั่ง' },
    NOT_FOUND: { en: 'That page was not found.', th: 'ไม่พบหน้า' },
    CROSS_ORIGIN_FORBIDDEN: { en: 'Cross-origin requests are not allowed.', th: 'คำขอข้ามต้นทางไม่ได้รับอนุญาต' },
    AUTH_REQUIRED: { en: 'Please sign in.', th: 'กรุณาเข้าสู่ระบบ' },
    INTERNAL_ERROR: { en: 'Something went wrong. Check the data and settings.', th: 'เกิดข้อผิดพลาด กรุณาตรวจสอบข้อมูลและการตั้งค่า' }
  };

  function quotaFieldLabel(field) {
    var labels = QUOTA_FIELD_LABELS[legacyLanguage()] || QUOTA_FIELD_LABELS.th;
    if (labels[field]) return labels[field];
    var overridePrefix = 'policy.overrides.';
    if (field && field.indexOf(overridePrefix) === 0) {
      return legacyT('Provider override: ', 'ค่าเฉพาะผู้ให้บริการ: ') + field.slice(overridePrefix.length);
    }
    return field || '';
  }

  function quotaPolicyErrorMessage(data) {
    var field = data && typeof data.field === 'string' ? quotaFieldLabel(data.field) : '';
    if (legacyLanguage() === 'en') {
      return 'Quota policy is invalid' + (field ? ': ' + field : '') + '.';
    }
    return 'นโยบายโควตาไม่ถูกต้อง' + (field ? ': ' + field : '') + '.';
  }

  function ownerReauthErrorMessage(data) {
    var code = data && data.code;
    if (code === 'OWNER_PASSWORD_REQUIRED') {
      return legacyT('Owner password required to confirm this change.', 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับการเปลี่ยนแปลงนี้');
    }
    if (code === 'OWNER_REAUTH_INVALID') {
      return legacyT('Owner password is incorrect.', 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง');
    }
    if (code === 'OWNER_REAUTH_STALE') {
      return legacyT('The owner password changed while saving. Please confirm again.', 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการบันทึก กรุณายืนยันใหม่');
    }
    if (code === 'OWNER_REAUTH_REQUIRED') {
      return legacyT('Owner password required to confirm this change.', 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับการเปลี่ยนแปลงนี้');
    }
    if (code === 'RATE_LIMITED' || code === 'TOO_MANY_ATTEMPTS') {
      return legacyT('Too many password attempts. Please wait and try again.', 'ลองรหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    }
    return null;
  }

  // Localized message for any error the API returned. Stable server codes map
  // to EN/TH here; in EN mode an unknown code falls back to a generic English
  // sentence instead of leaking the raw Thai `error.message`.
  function localizedApiError(error) {
    var data = error && error.data ? error.data : null;
    var code = data && data.code;
    var localized = ownerReauthErrorMessage(data);
    if (localized) return localized;
    if ((code === 'INVALID_POLICY' || code === 'INVALID_QUOTA_POLICY') && data && data.field) {
      return quotaPolicyErrorMessage(data);
    }
    var reason = data && typeof data.reason === 'string' ? data.reason : '';
    if ((reason === 'same-physical-disk' || reason === 'disk-probe-unavailable' || reason === 'checkout-refused')
      && API_ERROR_MESSAGES[reason]) {
      var reasonEntry = API_ERROR_MESSAGES[reason];
      return legacyT(reasonEntry.en, reasonEntry.th);
    }
    if (code && API_ERROR_MESSAGES[code]) {
      var entry = API_ERROR_MESSAGES[code];
      return legacyT(entry.en, entry.th);
    }
    if (legacyLanguage() === 'en') {
      return 'The request could not be completed. Please try again.';
    }
    return error && error.message ? error.message : '';
  }

  function setNavLabel(button, label) {
    if (!button) return;
    var icon = button.querySelector('span[aria-hidden="true"]');
    button.textContent = '';
    if (icon) button.appendChild(icon);
    button.appendChild(document.createTextNode(label));
  }

  function localizeLegacyChrome(lang) {
    var copy = LEGACY_CHROME[lang] || LEGACY_CHROME.th;
    var skip = document.querySelector('#legacySurface .skip-link');
    if (skip) skip.textContent = copy.skip;
    var topnav = $('topnav');
    if (topnav) {
      topnav.setAttribute('aria-label', copy.navLabel);
      topnav.querySelectorAll('[data-tab]').forEach(function (button) {
        setNavLabel(button, copy.tabs[button.getAttribute('data-tab')] || button.textContent);
      });
    }
    var bottomnav = $('bottomnav');
    if (bottomnav) {
      bottomnav.setAttribute('aria-label', copy.bottomLabel);
      bottomnav.querySelectorAll('[data-tab]').forEach(function (button) {
        setNavLabel(button, copy.bottomTabs[button.getAttribute('data-tab')] || button.textContent);
      });
    }
    var logout = $('logout');
    if (logout) logout.textContent = copy.logout;
    var langButton = $('legacyLang');
    if (langButton) {
      langButton.textContent = 'EN / TH';
      langButton.setAttribute('aria-label', lang === 'en' ? 'Language: English (switch to Thai)' : 'ภาษา: ไทย (สลับเป็นอังกฤษ)');
    }
    // Static chrome attributes live in index.html; localize them here so EN
    // mode never reports Thai through aria-label/title.
    var backHome = $('oabcBackHome');
    if (backHome) {
      backHome.title = copy.backHome;
      backHome.setAttribute('aria-label', copy.backHome);
    }
    var autoBadge = $('pcAutoLoginBadge');
    if (autoBadge) autoBadge.title = copy.autoLogin;
    var quotaStrip = $('quotaStrip');
    if (quotaStrip) quotaStrip.setAttribute('aria-label', copy.quotaLabel);
  }

  function applyLegacyLanguage(lang) {
    var next = lang === 'en' ? 'en' : 'th';
    var surface = $('legacySurface');
    if (surface) {
      surface.setAttribute('data-lang', next);
      surface.setAttribute('lang', next);
    }
    App.lang = next;
    // Root document language metadata follows the active console language so
    // screen readers and browser translation never see a stale Thai root in EN.
    try {
      var rootEl = document.documentElement;
      if (rootEl) {
        rootEl.lang = next;
        if (typeof rootEl.setAttribute === 'function') rootEl.setAttribute('lang', next);
      }
    } catch (error) {
      // Language metadata is best effort.
    }
    localizeLegacyChrome(next);
    localizeStaticCopy(next);
    applyAuthRuntimeCopy();
  }

  // Mirrors the `data-i18n-en`/`data-i18n-th` (plus -aria-, -title- and
  // -placeholder-) attributes in index.html, so the login page and boot status
  // are English in EN mode without a reload.
  function localizeStaticCopy(lang) {
    var key = lang === 'en' ? 'en' : 'th';
    if (!document.querySelectorAll) return;
    var nodes = document.querySelectorAll('[data-i18n-' + key + ']');
    Array.prototype.forEach.call(nodes, function (node) {
      var value = node.getAttribute('data-i18n-' + key);
      if (value != null) node.textContent = value;
    });
    var ARIA = 'data-i18n-aria-' + key;
    Array.prototype.forEach.call(document.querySelectorAll('[' + ARIA + ']'), function (node) {
      var value = node.getAttribute(ARIA);
      if (value != null) node.setAttribute('aria-label', value);
    });
    var TITLE = 'data-i18n-title-' + key;
    Array.prototype.forEach.call(document.querySelectorAll('[' + TITLE + ']'), function (node) {
      var value = node.getAttribute(TITLE);
      if (value != null) node.setAttribute('title', value);
    });
    var PLACEHOLDER = 'data-i18n-placeholder-' + key;
    Array.prototype.forEach.call(document.querySelectorAll('[' + PLACEHOLDER + ']'), function (node) {
      var value = node.getAttribute(PLACEHOLDER);
      if (value != null) node.setAttribute('placeholder', value);
    });
  }

  function setLegacyLanguage(lang, opts) {
    var next = lang === 'en' ? 'en' : 'th';
    try {
      if (global.localStorage) {
        global.localStorage.setItem(LEGACY_LANG_KEY, next);
        global.localStorage.setItem(OABC_LANG_KEY, next);
      }
    } catch (error) {
      // Ignore storage failures; the in-memory toggle still works.
    }
    applyLegacyLanguage(next);
    if (!opts || opts.render !== false) {
      // The quota strip and remote badge are rendered by renderAll(), not by
      // the panel view. Re-render them too so an in-place EN/TH toggle never
      // leaves those two pieces in the previous language.
      var owner = captureFocusOwner();
      renderQuota(false);
      renderRemoteBadge();
      if (App.editor) {
        dispatchEditor({ type: 'setLanguage', language: next }, { quiet: true });
        if (App.state) App.renderView(false);
        refreshEditorNotice(false);
      }
      // Finding 7: the same logical control keeps keyboard focus across the
      // language re-render.
      restoreFocusOwner(owner);
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Number(value) || 0));
  }

  function number(value, fallback) {
    var parsed = Number(value);
    return isFinite(parsed) ? parsed : fallback;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  var MODE_LABELS = {
    off: { en: 'This PC only', th: 'เฉพาะเครื่องนี้' },
    'tailscale-funnel': { en: 'Tailscale Funnel', th: 'Tailscale Funnel' },
    'tailscale-serve': { en: 'Tailscale private', th: 'Tailscale ส่วนตัว' },
    'cloudflare-tunnel': { en: 'Cloudflare Tunnel', th: 'Cloudflare Tunnel' }
  };

  var DEFAULT_DEPARTMENT = function () {
    return {
      workers: [],
      reviewersEnabled: false,
      reviewers: [],
      escalation: {
        enabled: true,
        failThreshold: 2,
        strategy: 'increase_effort',
        effectiveStrategy: 'increase_effort',
        maxEffort: 'high',
        returnToDesignOnFailure: true,
        escalationWorkers: []
      },
      coordinatorFallback: false,
      swarm: {
        enabled: false,
        maxWorkers: 3,
        reviewerRatio: '1:1',
        quotaGuardMinRemainingPercent: 30
      },
      autoPick: { enabled: false },
      blocked: []
    };
  };

  function normalizeChoice(choice) {
    return {
      provider: String(choice && choice.provider || ''),
      agent: String(choice && choice.agent || ''),
      model: String(choice && choice.model || ''),
      effort: String(choice && choice.effort || '')
    };
  }

  function normalizeDepartment(input) {
    var dept = input || {};
    var defaults = DEFAULT_DEPARTMENT();
    var escalation = dept.escalation || {};
    var swarm = dept.swarm || {};
    return {
      workers: (Array.isArray(dept.workers) ? dept.workers : []).map(normalizeChoice),
      reviewersEnabled: !!dept.reviewersEnabled,
      reviewers: (Array.isArray(dept.reviewers) ? dept.reviewers : []).map(normalizeChoice),
      escalation: {
        enabled: escalation.enabled !== false,
        failThreshold: clamp(number(escalation.failThreshold, 2), 1, 10),
        strategy: escalation.strategy === 'fallback_list' ? 'fallback_list' : 'increase_effort',
        effectiveStrategy: escalation.effectiveStrategy === 'fallback_list' ? 'fallback_list' : 'increase_effort',
        maxEffort: String(escalation.maxEffort || defaults.escalation.maxEffort),
        returnToDesignOnFailure: escalation.returnToDesignOnFailure !== false,
        escalationWorkers: (Array.isArray(escalation.escalationWorkers) ? escalation.escalationWorkers : []).map(normalizeChoice)
      },
      coordinatorFallback: !!dept.coordinatorFallback,
      swarm: {
        enabled: !!swarm.enabled,
        maxWorkers: clamp(number(swarm.maxWorkers, 3), 2, 5),
        reviewerRatio: '1:1',
        quotaGuardMinRemainingPercent: clamp(number(swarm.quotaGuardMinRemainingPercent, 30), 0, 90)
      },
      autoPick: { enabled: !!(dept.autoPick && dept.autoPick.enabled) },
      blocked: (Array.isArray(dept.blocked) ? dept.blocked : []).map(function (rule) {
        return {
          id: String(rule.id || ''),
          provider: String(rule.provider || ''),
          model: String(rule.model || '*'),
          effort: String(rule.effort || '*'),
          reason: String(rule.reason || '')
        };
      })
    };
  }

  function normalizeProfile(input) {
    var profile = input || {};
    var departments = {};
    Object.keys(profile.departments || {}).forEach(function (key) {
      departments[key] = normalizeDepartment(profile.departments[key]);
    });
    return {
      schemaVersion: 2,
      id: String(profile.id || ''),
      name: String(profile.name || 'โปรไฟล์ใหม่'),
      departments: departments,
      blocked: Array.isArray(profile.blocked) ? profile.blocked : [],
      savedAt: profile.savedAt,
      // Item 283 G1: the opaque revision this snapshot was read at. Save,
      // Activate and Delete must prove it, so it travels with every profile.
      revision: typeof profile.revision === 'string' ? profile.revision : null
    };
  }

  function defaultDeviceName() {
    var ua = (global.navigator && global.navigator.userAgent) || '';
    if (/Android/i.test(ua)) return 'มือถือหลัก (Android)';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'มือถือหลัก (iOS)';
    if (/Windows|Macintosh|Linux/i.test(ua)) return 'เบราว์เซอร์บนคอม';
    return 'อุปกรณ์ของฉัน';
  }

  function parseJsonSafely(text) {
    if (!text) return {};
    try { return JSON.parse(text); } catch (error) { return {}; }
  }

  // ---------------------------------------------------------------- App
  var App = {
    authenticated: false,
    isLoopbackDirect: false,
    auth: null,
    state: null,
    profile: null,
    options: {},
    warnings: [],
    tab: 'profile',
    dirty: false,
    editor: null,
    editorMessage: null,
    editorMessageOverridesLast: false,
    editorMessageKey: null,
    pendingEditorFocus: null,
    editorDialogs: {},
    modalCount: 0,
    modalRegistry: [],
    setupMode: false,
    canManageRemoteAccess: false,
    remote: null,
    remoteError: null,
    health: null,
    deptBots: {},
    deptRecords: [],
    deptSync: null,
    pendingPairCode: null,
    ui: { collapsedDepts: {}, advancedDepts: {}, selectedMode: null },
    lockoutTimer: null,
    lockoutUntil: 0,
    warningsTimer: null
  };
  // In-page generation for distinguishing a late response from a session that
  // was already replaced. This is deliberately not persisted or sent to server.
  var authSessionNumber = 0;
  var authLossHandlers = [];
  // Guard 11.6: the page phase decides which sign-out signals act. The visible
  // sign-in form is the only proof that the page is signed out: App.authenticated
  // can be false while the shell still shows after a canceled leave prompt.
  // Before auth-state answers (or after it fails), signals change nothing.
  var authStateAnswered = false;
  // Page-memory owner password used only to mint short-lived OABC operation
  // grants (H-1). It is never written to state, localStorage or sessionStorage
  // and is cleared on auth loss, logout and tab changes.
  var oabcOwnerReauthPassword = null;
  function clearOabcOwnerReauthPassword() { oabcOwnerReauthPassword = null; }

  // ---------------------------------------------------------------- modal / toast / utils
  App.toast = function (text, kind, options) {
    var el = $('toast');
    if (!el) return;
    var opts = options || {};
    if (opts.sticky) {
      var message = document.createElement('span');
      message.textContent = text;
      var dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'toast-dismiss';
      dismiss.textContent = legacyT('Dismiss', 'ปิดข้อความ');
      dismiss.setAttribute('aria-label', dismiss.textContent);
      dismiss.addEventListener('click', function () { App.clearStickyToast(); });
      el.replaceChildren(message, dismiss);
    } else {
      el.textContent = text;
    }
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.classList.remove('hidden');
    el.classList.remove('sticky');
    clearTimeout(App._toastTimer);
    App._toastTimer = null;
    if (opts.sticky) {
      el.classList.add('sticky');
      return;
    }
    el.onclick = null;
    App._toastTimer = setTimeout(function () {
      el.classList.add('hidden');
    }, 3000);
  };

  App.clearStickyToast = function () {
    var el = $('toast');
    if (!el || !el.classList.contains('sticky')) return;
    clearTimeout(App._toastTimer);
    App._toastTimer = null;
    el.classList.add('hidden');
    el.classList.remove('sticky');
    el.onclick = null;
    if (typeof el.replaceChildren === 'function') el.replaceChildren();
    else el.textContent = '';
  };

  function clearAutopickPreviewState() {
    var preview = App.ui && App.ui.autopickPreview;
    if (!preview) return;
    App.ui.autopickPreview = null;
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var cards = document.querySelectorAll('#view [data-dept-card], #deptList [data-dept-card]');
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].getAttribute('data-dept-card') !== preview.deptKey) continue;
      var live = cards[i].querySelector('[data-autopick-result]');
      if (live) live.innerHTML = '';
    }
  }

  function clearAutopickPreview() {
    // oabc.js calls this exported hook when leaving Legacy for OABC (showOabc),
    // so it is also an explicit credential boundary that drops the page-memory
    // owner reauth password. Internal Legacy state/profile updates use
    // clearAutopickPreviewState() and keep an accepted unlock intact.
    clearOabcOwnerReauthPassword();
    clearAutopickPreviewState();
  }
  App.clearAutopickPreview = clearAutopickPreview;

  App.setTab = function (tab) {
    var previous = App.tab;
    if (previous && previous !== tab) clearManagedPasswords();
    if (tab !== 'profile') clearAutopickPreviewState();
    App.tab = tab;
    if (previous === 'settings' && tab !== 'settings') App.clearStickyToast();
    // Opening Legacy Settings must not fire unsolicited protected backup reads
    // (four immediate 403s + owner prompt when reauth is required). The backup
    // workspace offers an explicit unlock/load action instead.
  };

  App.logout = async function () {
    try {
      clearManagedPasswords();
      if (global.OrcaRenderGate && typeof global.OrcaRenderGate.cancel === 'function') global.OrcaRenderGate.cancel();
      await App.api('/api/logout', { method: 'POST', body: {} });
      App.clearStickyToast();
      App.authenticated = false;
      global.location.reload();
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.copy = function (text) {
    var value = String(text == null ? '' : text);
    function done(ok) {
      App.toast(ok ? 'คัดลอกแล้ว' : 'คัดลอกไม่สำเร็จ — กรุณาคัดลอกด้วยตนเอง', ok ? 'ok' : 'danger');
    }
    try {
      var area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, value.length);
      var ok = document.execCommand('copy');
      area.remove();
      done(ok);
    } catch (error) {
      done(false);
    }
  };

  App.formatRelative = function (value) {
    var en = legacyLanguage() === 'en';
    if (!value) return en ? 'unknown time' : 'ไม่ทราบเวลา';
    var time = typeof value === 'number' ? value : new Date(value).getTime();
    if (!isFinite(time)) return en ? 'unknown time' : 'ไม่ทราบเวลา';
    var diff = Date.now() - time;
    if (diff < 0) return en ? 'just now' : 'เมื่อสักครู่';
    var minutes = Math.floor(diff / 60000);
    if (minutes < 1) return en ? 'just now' : 'เมื่อสักครู่';
    if (minutes < 60) return en ? minutes + ' min ago' : minutes + ' นาทีที่แล้ว';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return en ? hours + ' hr ago' : hours + ' ชั่วโมงที่แล้ว';
    var date = new Date(time);
    var now = new Date();
    var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate()) {
      return (en ? 'yesterday ' : 'เมื่อวาน ') + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }
    try {
      return date.toLocaleString(en ? 'en-GB' : 'th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (error) {
      return pad2(date.getDate()) + '/' + pad2(date.getMonth() + 1) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }
  };

  function pad2(value) { return (value < 10 ? '0' : '') + value; }

  App.modal = function (options) {
    var root = $('modalRoot');
    if (!root) return Promise.resolve(null);
    var previousFocus = document.activeElement;
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    var dialog = document.createElement('div');
    dialog.className = 'modal' + (options.wide ? ' wide' : '');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.tabIndex = -1;
    var titleId = 'modal-title-' + Math.random().toString(36).slice(2, 8);
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.innerHTML = '<div class="modal-head"><h2 id="' + titleId + '">' + esc(options.title || '') + '</h2>' +
      '<button type="button" class="ghost small" data-modal-close aria-label="' + esc(legacyT('Close', 'ปิด')) + '">✕</button></div>' +
      (options.bodyHtml || '') +
      (options.actions && options.actions.length ? '<div class="modal-actions"></div>' : '');
    backdrop.appendChild(dialog);
    root.appendChild(backdrop);
    document.body.style.overflow = 'hidden';

    return new Promise(function (resolve) {
      var settled = false;
      var registryEntry = {
        reducer: !!options.reducer,
        form: !!options.form || !!App.nextModalIsForm,
        dialogId: options.dialogId || null,
        close: function () { finish(null); },
        focus: function () {
          var target = dialog.querySelector('input, select, textarea, button.primary, button');
          if (target && typeof target.focus === 'function') target.focus();
          else if (typeof dialog.focus === 'function') dialog.focus();
        }
      };
      App.nextModalIsForm = false;
      App.modalCount += 1;
      App.modalRegistry.push(registryEntry);
      if (options.dialogId) {
        App.editorDialogs[options.dialogId] = { close: function () { finish(null); } };
      }
      function finish(value) {
        if (settled) return;
        settled = true;
        App.modalCount = Math.max(0, App.modalCount - 1);
        var at = App.modalRegistry.indexOf(registryEntry);
        if (at >= 0) App.modalRegistry.splice(at, 1);
        if (options.dialogId && App.editorDialogs) delete App.editorDialogs[options.dialogId];
        document.removeEventListener('keydown', onKey, true);
        backdrop.remove();
        document.body.style.overflow = '';
        if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
        resolve(value);
      }
      function attempt(value) {
        var result = value;
        if (typeof options.beforeClose === 'function') result = options.beforeClose(value, dialog);
        if (result === false && typeof options.beforeClose === 'function') return;
        finish(result);
      }
      function onKey(event) {
        if (event.key === 'Escape') { event.preventDefault(); attempt(null); return; }
        if (event.key !== 'Tab') return;
        // A modal owns keyboard focus: Tab cycles inside it so a background
        // profile button can never be reached (finding 2).
        var focusable = Array.prototype.slice.call(dialog.querySelectorAll(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter(function (node) {
          return node && node.getClientRects && node.getClientRects().length > 0
            && !node.classList.contains('hidden');
        });
        if (!focusable.length) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        var first = focusable[0];
        var last = focusable[focusable.length - 1];
        var active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
      document.addEventListener('keydown', onKey, true);
      backdrop.addEventListener('mousedown', function (event) {
        if (event.target === backdrop) attempt(null);
      });
      var closeButton = dialog.querySelector('[data-modal-close]');
      if (closeButton) closeButton.addEventListener('click', function () { attempt(null); });

      var actionsHost = dialog.querySelector('.modal-actions');
      if (actionsHost && options.actions) {
        options.actions.forEach(function (action) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = action.primary ? 'primary' : action.danger ? 'danger' : 'ghost';
          button.textContent = action.label;
          button.addEventListener('click', function () { attempt(action.value); });
          actionsHost.appendChild(button);
        });
      }
      if (typeof options.onMount === 'function') {
        options.onMount(dialog, { close: finish, attempt: attempt });
      }
      var first = dialog.querySelector('input, select, textarea, button.primary, button');
      if (first && typeof first.focus === 'function') first.focus();
    });
  };

  App.prompt = function (options) {
    var inputId = 'prompt-' + Math.random().toString(36).slice(2, 8);
    return App.modal({
      title: options.title || legacyT('Enter a value', 'กรอกข้อมูล'),
      bodyHtml: '<label class="field"><span>' + esc(options.label || '') + '</span>' +
        '<input id="' + inputId + '" maxlength="' + number(options.maxlength, 120) + '" value="' + esc(options.value || '') + '"' +
        ' placeholder="' + esc(options.placeholder || '') + '"></label>' +
        '<p class="form-error hidden" data-prompt-error></p>',
      actions: [
        { label: legacyT('Cancel', 'ยกเลิก'), value: null },
        { label: options.confirmLabel || legacyT('Save', 'บันทึก'), value: 'ok', primary: true }
      ],
      reducer: options.reducer,
      form: options.form,
      dialogId: options.dialogId,
      onMount: function (root) {
        var input = root.querySelector('#' + inputId);
        if (input) { input.focus(); input.select(); }
      },
      beforeClose: function (value, root) {
        if (value !== 'ok') return value;
        var input = root.querySelector('#' + inputId);
        var text = input ? input.value.trim() : '';
        var error = root.querySelector('[data-prompt-error]');
        if (!text && options.required !== false) {
          if (error) { error.textContent = legacyT('Please enter a value.', 'กรุณากรอกข้อมูล'); error.classList.remove('hidden'); }
          return false;
        }
        return text;
      }
    });
  };

  App.confirm = function (options) {
    return App.modal({
      title: options.title || legacyT('Confirm', 'ยืนยัน'),
      bodyHtml: '<p>' + esc(options.message || '') + '</p>' +
        (options.detail ? '<p class="profile-conflict-meta">' + esc(options.detail) + '</p>' : ''),
      actions: [
        { label: options.cancelLabel || legacyT('Cancel', 'ยกเลิก'), value: false },
        { label: options.confirmLabel || legacyT('Confirm', 'ยืนยัน'), value: true, danger: !!options.danger, primary: !options.danger }
      ],
      reducer: options.reducer,
      form: options.form,
      dialogId: options.dialogId
    }).then(function (value) { return value === true; });
  };

  // Rename and the department-rule prompt are form-owned modals, not reducer
  // dialogs. A switch or auth loss cancels them first so a delayed result can
  // never edit a newly opened record (section 6, Form adapter).
  App.closeFormModals = function () {
    (App.modalRegistry || []).slice().forEach(function (entry) {
      if (entry && entry.form) entry.close();
    });
  };

  App.formModalOpen = function () {
    return (App.modalRegistry || []).some(function (entry) { return !!(entry && entry.form); });
  };

  // ---------------------------------------------------------------- API
  function ApiError(message, status, data, retryAfterSec) {
    var error = new Error(message);
    error.name = 'ApiError';
    error.status = status;
    error.data = data;
    error.retryAfterSec = retryAfterSec;
    return error;
  }

  function isAuthEndpoint(url) {
    return url.indexOf('/api/auth-state') === 0 || url.indexOf('/api/login') === 0 ||
      url.indexOf('/api/setup') === 0 || url.indexOf('/api/pairing/redeem') === 0;
  }

  function retryAfterFrom(response, data) {
    if (data && typeof data.retryAfterSec === 'number' && data.retryAfterSec > 0) return data.retryAfterSec;
    var header = response && response.headers ? response.headers.get('retry-after') : null;
    if (header) {
      var seconds = Number(header);
      if (isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
      var date = new Date(header).getTime();
      if (isFinite(date)) return Math.max(1, Math.ceil((date - Date.now()) / 1000));
    }
    return null;
  }

  App.api = async function (url, options) {
    var opts = options || {};
    var requestSessionNumber = authSessionNumber;
    var init = { method: opts.method || 'GET', headers: Object.assign({}, opts.headers || {}) };
    if (opts.body !== undefined && opts.body !== null) {
      if (typeof opts.body === 'string') init.body = opts.body;
      else { init.body = JSON.stringify(opts.body); init.headers['content-type'] = 'application/json'; }
    }
    var response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw ApiError(legacyT(
        'Could not connect to the server. Check that the app is still running.',
        'เชื่อมต่อกับเซิร์ฟเวอร์ไม่ได้ กรุณาตรวจสอบว่าตัวโปรแกรมยังทำงานอยู่'
      ), 0, null, null);
    }
    var text = null;
    var data = {};
    var bodyReadFailed = false;
    try {
      text = await response.text();
      data = parseJsonSafely(text);
    } catch (error) {
      // Finding 4: a known non-200 status stays definite when its body cannot
      // be read, and a 401 still runs the auth handler. Only an unreadable 200
      // is ambiguous (status 0).
      bodyReadFailed = true;
    }
    if (!response.ok) {
      var message = data && data.error ? data.error : legacyT(
        'Something went wrong (HTTP ' + response.status + ')',
        'เกิดข้อผิดพลาด (HTTP ' + response.status + ')'
      );
      var retryAfter = response.status === 429 ? retryAfterFrom(response, data) : null;
      var apiError = ApiError(message, response.status, bodyReadFailed ? null : data, retryAfter);
      if (response.status === 401) {
        // Capture the phase before this reply can show the form, so the reducer
        // still knows a write arrived on a page that was already signed out.
        var phaseBeforeHandling = authPagePhase();
        apiError.authSessionNumber = requestSessionNumber;
        apiError.olderAuthSession = requestSessionNumber < authSessionNumber;
        apiError.pageSignedOut = phaseBeforeHandling === 'signedOut';
        if (!isAuthEndpoint(url) && !apiError.olderAuthSession) {
          handleUnauthorized(message, requestSessionNumber);
        }
      }
      throw apiError;
    }
    if (bodyReadFailed) {
      throw ApiError(legacyT(
        'The server reply could not be read.',
        'อ่านคำตอบจากเซิร์ฟเวอร์ไม่ได้'
      ), 0, null, null);
    }
    return data;
  };

  // ---------------------------------------------------------------- auth UI
  function setAuthTab(tab) {
    var pairTab = $('tabPair');
    var passwordTab = $('tabPassword');
    if (!pairTab || !passwordTab) return;
    var isPair = tab === 'pair';
    pairTab.setAttribute('aria-selected', String(isPair));
    passwordTab.setAttribute('aria-selected', String(!isPair));
    $('pairForm').classList.toggle('hidden', !isPair);
    $('passwordForm').classList.toggle('hidden', isPair);
    clearFormError('pair');
    clearFormError('password');
  }

  function clearFormError(which) {
    var el = $(which + 'Error');
    if (el) { el.textContent = ''; el.classList.add('hidden'); }
  }

  function setFormError(which, message) {
    var el = $(which + 'Error');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function showAuthNotice(message) {
    App.authNoticeKey = null;
    var el = $('authNotice');
    if (!el) return;
    if (!message) { el.textContent = ''; el.classList.add('hidden'); return; }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  // Notices that come from a fixed EN/TH pair remember their key so an in-place
  // language toggle can re-render them; free-form messages pass through.
  var AUTH_NOTICE_KEYS = {
    'remote-setup': {
      en: 'Please set the first password on the main PC before using this console from another device.',
      th: 'กรุณาตั้งรหัสผ่านครั้งแรกที่หน้าเครื่องคอมหลักก่อนเข้าใช้งานจากอุปกรณ์อื่น'
    }
  };

  function authNoticeKeyText(key) {
    var entry = AUTH_NOTICE_KEYS[key];
    return entry ? legacyT(entry.en, entry.th) : '';
  }

  function showAuthNoticeKey(key) {
    showAuthNotice(key ? authNoticeKeyText(key) : '');
    App.authNoticeKey = key || null;
  }

  function showAuth() {
    $('boot').classList.add('hidden');
    $('shell').classList.add('hidden');
    $('auth').classList.remove('hidden');
  }

  // Drop any rendered settings/quota DOM (which can contain a typed password
  // input) the moment the session is lost, so stale forms never stay hidden in
  // the document after a 401/logout/auth loss.
  function clearView() {
    var view = $('view');
    clearAutopickPreviewState();
    if (view) {
      if (global.OrcaRenderGate) global.OrcaRenderGate.cancel(view);
      view.innerHTML = '';
    }
  }

  function clearManagedPasswords() {
    clearOabcOwnerReauthPassword();
    var gate = global.OrcaRenderGate;
    if (!gate || typeof gate.clearPasswords !== 'function') return;
    [$('auth'), $('legacySurface'), $('oabcSurface')].forEach(function (surface) {
      if (surface) gate.clearPasswords(surface);
    });
  }

  function clearAuthPasswords() {
    var password = $('password');
    if (password) password.value = '';
    var confirm = $('passwordConfirm');
    if (confirm) confirm.value = '';
  }

  function notifyAuthLossHandlers() {
    authLossHandlers.slice().forEach(function (handler) {
      try { handler(); } catch (error) { /* auth-loss cleanup stays best effort */ }
    });
  }

  App.onAuthLoss = function (handler) {
    if (typeof handler === 'function') authLossHandlers.push(handler);
  };

  function showShell() {
    $('boot').classList.add('hidden');
    $('auth').classList.add('hidden');
    $('shell').classList.remove('hidden');
  }

  // Guard 11.6 page phases: starting, firstLoad, signedIn, resume, signedOut.
  function authFormShowing() {
    var el = $('auth');
    return !!el && !el.classList.contains('hidden');
  }

  function shellShowing() {
    var el = $('shell');
    return !!el && !el.classList.contains('hidden');
  }

  function resumeReadHeld() {
    return !!(App.editor && App.editor.reload && App.editor.reload.pending
      && App.editor.reload.pending.purpose === 'resume');
  }

  function authPagePhase() {
    if (resumeReadHeld()) return 'resume';
    if (authFormShowing()) return 'signedOut';
    if (shellShowing()) return 'signedIn';
    if (!authStateAnswered) return 'starting';
    return 'firstLoad';
  }

  function lockoutNoticeText(remaining) {
    var mm = Math.floor(remaining / 60);
    var ss = remaining % 60;
    var clock = (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
    return legacyT(
      'Too many failed attempts. Sign-in is temporarily locked. Please wait ' + clock + ' then try again.',
      'มีการลองผิดหลายครั้ง ระบบล็อกการเข้าสู่ระบบชั่วคราว กรุณารอ ' + clock + ' แล้วลองใหม่อีกครั้ง'
    );
  }

  function showLockout(seconds) {
    var el = $('authLockout');
    if (!el) return;
    var secs = Math.max(1, Math.ceil(seconds || 300));
    App.lockoutUntil = Date.now() + secs * 1000;
    el.classList.remove('hidden');
    if (App.lockoutTimer) clearInterval(App.lockoutTimer);
    function tick() {
      var remaining = Math.ceil((App.lockoutUntil - Date.now()) / 1000);
      if (remaining <= 0) {
        clearInterval(App.lockoutTimer);
        App.lockoutTimer = null;
        el.classList.add('hidden');
        el.textContent = '';
        enableAuthButtons(true);
        return;
      }
      el.textContent = lockoutNoticeText(remaining);
      enableAuthButtons(false);
    }
    tick();
    App.lockoutTimer = setInterval(tick, 1000);
  }

  function enableAuthButtons(enabled) {
    var blocked = !enabled || !!(App.auth && App.auth.needsSetup && !App.isLoopbackDirect);
    var pair = $('pairSubmit');
    var password = $('passwordSubmit');
    if (pair) pair.disabled = blocked;
    if (password) password.disabled = blocked;
  }

  // The login form fields configureAuth rewrites at runtime; index.html only
  // carries the initial data-i18n copy, so re-apply these through legacyT on
  // every language change instead of hard-coding Thai here.
  function applyAuthCopy() {
    var input = $('password');
    var toggle = $('passwordToggle');
    if (toggle) {
      var visible = !!input && input.type === 'text';
      toggle.textContent = visible ? legacyT('Hide', 'ซ่อน') : legacyT('Show', 'แสดง');
      toggle.setAttribute('aria-label', visible ? legacyT('Hide password', 'ซ่อนรหัสผ่าน') : legacyT('Show password', 'แสดงรหัสผ่าน'));
    }
    var rules = $('passwordRules');
    var submit = $('passwordSubmit');
    if (!rules && !submit) return;
    var auth = App.auth || {};
    if (auth.settingsError) return;
    if (auth.needsSetup) {
      if (rules) rules.textContent = legacyT('Set a password 8–128 characters (used for fallback sign-in).', 'ตั้งรหัสผ่าน 8–128 ตัวอักษร (ใช้สำหรับเข้าสู่ระบบสำรอง)');
      if (submit) submit.textContent = legacyT('Set password', 'ตั้งรหัสผ่าน');
      return;
    }
    if (rules) rules.textContent = legacyT('Password 8–128 characters', 'รหัสผ่าน 8–128 ตัวอักษร');
    if (submit) submit.textContent = legacyT('Sign in', 'เข้าสู่ระบบ');
  }

  // Re-render every runtime-mutated piece of the login page after an EN/TH
  // toggle so no Thai (or English) is left behind mid-session.
  function applyAuthRuntimeCopy() {
    applyAuthCopy();
    var el = $('authLockout');
    if (el && App.lockoutUntil && App.lockoutUntil > Date.now()) {
      el.textContent = lockoutNoticeText(Math.ceil((App.lockoutUntil - Date.now()) / 1000));
    }
    if (App.authNoticeKey) showAuthNoticeKey(App.authNoticeKey);
  }

  function togglePasswordVisibility() {
    var input = $('password');
    if (!input) return;
    input.type = input.type === 'text' ? 'password' : 'text';
    applyAuthCopy();
  }

  function configureAuth(authState) {
    App.auth = authState || {};
    App.isLoopbackDirect = !!App.auth.isLoopbackDirect;
    var errorBox = $('settingsErrorBox');
    var card = document.querySelector('.auth-card');
    showAuth();
    if (errorBox) errorBox.classList.toggle('hidden', !App.auth.settingsError);
    if (card) card.classList.toggle('hidden', !!App.auth.settingsError);
    if (App.auth.settingsError) {
      showAuthNotice('');
      return;
    }
    showAuthNotice('');
    var pairTab = $('tabPair');
    var rememberRow = $('rememberRow');
    var confirmRow = $('confirmRow');
    var setupPcNoPasswordRow = $('setupPcNoPasswordRow');
    var setupPcNoPassword = $('setupPcNoPassword');
    var forgotWrap = $('forgotPasswordWrap');

    if (App.auth.needsSetup) {
      App.setupMode = true;
      if (forgotWrap) forgotWrap.classList.add('hidden');
      if (!App.isLoopbackDirect) {
        if (setupPcNoPasswordRow) setupPcNoPasswordRow.classList.add('hidden');
        showAuthNoticeKey('remote-setup');
        if (pairTab) pairTab.classList.add('hidden');
        setAuthTab('password');
        $('passwordForm').classList.add('hidden');
        applyAuthCopy();
        return;
      }
      if (pairTab) pairTab.classList.add('hidden');
      setAuthTab('password');
      applyAuthCopy();
      if (rememberRow) rememberRow.classList.add('hidden');
      if (confirmRow) confirmRow.classList.remove('hidden');
      if (setupPcNoPasswordRow) setupPcNoPasswordRow.classList.remove('hidden');
      if (setupPcNoPassword) setupPcNoPassword.checked = false;
      $('passwordSubmit').disabled = false;
      $('password').autocomplete = 'new-password';
      if (App.pendingPairCode) App.pendingPairCode = null;
      return;
    }

    App.setupMode = false;
    if (pairTab) pairTab.classList.remove('hidden');
    if (rememberRow) rememberRow.classList.remove('hidden');
    if (confirmRow) confirmRow.classList.add('hidden');
    if (setupPcNoPasswordRow) setupPcNoPasswordRow.classList.add('hidden');
    if (forgotWrap) forgotWrap.classList.toggle('hidden', !App.isLoopbackDirect);
    applyAuthCopy();
    $('passwordSubmit').disabled = false;
    $('password').autocomplete = 'current-password';

    if (App.pendingPairCode) {
      $('pairCode').value = App.pendingPairCode;
      if (!$('pairDeviceName').value) $('pairDeviceName').value = defaultDeviceName();
      setAuthTab('pair');
      App.pendingPairCode = null;
    } else {
      setAuthTab(App.isLoopbackDirect ? 'password' : 'pair');
      if (!$('pairDeviceName').value) $('pairDeviceName').value = defaultDeviceName();
    }
    var focusTarget = App.isLoopbackDirect ? $('password') : $('pairCode');
    if (focusTarget) setTimeout(function () { focusTarget.focus(); }, 30);
  }

  // Guard 11.6: OUT phases hide the shell, cancel the held first read/resume,
  // Settings reloads and editor reads, close dialogs, keep every record and set
  // up the sign-in form once. A held resume leaves the old form visible, so the
  // phase is decided before anything cancels it. Starting and Signed out are
  // NONE here; a request
  // on a signed-out page settles only its own ticket.
  function handleUnauthorized(message, requestSessionNumber) {
    if (typeof requestSessionNumber === 'number' && requestSessionNumber < authSessionNumber) return;
    var phase = authPagePhase();
    if (phase === 'starting' || phase === 'signedOut') return;
    App.authLossMessage = message || null;
    App.authLossPhase = phase;
    if (App.editor) {
      dispatchEditor({ type: 'authLost' }, { quiet: true });
      App.profile = null;
    } else {
      applyAuthLossUi();
    }
    App.authLossMessage = null;
    App.authLossPhase = null;
  }

  function applyAuthLossUi() {
    var message = App.authLossMessage;
    App.authLossMessage = null;
    var resumeWasHeld = App.authLossPhase === 'resume';
    App.authLossPhase = null;
    App.clearStickyToast();
    App.authenticated = false;
    cancelFormModals();
    closeAllEditorDialogs();
    var signedOutAlready = !resumeWasHeld && authFormShowing();
    App.profile = null;
    clearView();
    if (global.OrcaRenderGate && typeof global.OrcaRenderGate.cancel === 'function') global.OrcaRenderGate.cancel();
    clearManagedPasswords();
    notifyAuthLossHandlers();
    showAuth();
    // A second signal on the already shown form changes nothing: tab, focus,
    // typed text, errors, lockout and notice stay as they are.
    if (signedOutAlready) return;
    configureAuth({ needsSetup: false, settingsError: false, isLoopbackDirect: App.isLoopbackDirect });
    showAuthNotice(message && message !== 'กรุณาเข้าสู่ระบบ'
      ? message
      : legacyT(
        'This device was revoked or the session expired. Pair again from the owner PC, or sign in with your password.',
        'สิทธิ์ของอุปกรณ์นี้ถูกเพิกถอนแล้ว หรือเซสชันหมดอายุ กรุณาจับคู่ใหม่จากเครื่องคอมหลัก หรือเข้าสู่ระบบด้วยรหัสผ่าน'));
    setAuthTab(App.isLoopbackDirect ? 'password' : 'pair');
  }

  // After the first password was set, a resume read that fails without a 401
  // (403, 500, an invalid 200) must not leave the first-password form behind:
  // its next submit would go to /api/setup instead of /api/login.
  function leaveSetupModeAfterFailedResume() {
    var confirm = $('passwordConfirm');
    if (confirm) confirm.value = '';
    configureAuth(Object.assign({}, App.auth || {}, {
      needsSetup: false,
      hasPassword: true,
      settingsError: false
    }));
  }

  App.getAuthSessionNumber = function () { return authSessionNumber; };
  App.getAuthPagePhase = function () { return authPagePhase(); };
  // OABC live refresh reuses the same login transition when its read-only
  // routes answer 401/403 after a session/device revocation.
  App.handleUnauthorized = handleUnauthorized;

  // ---------------------------------------------------------------- state loading
  App.emptyDepartment = DEFAULT_DEPARTMENT;

  App.departmentsConfig = function () {
    var config = App.config || {};
    return {
      version: number(config.version, 1),
      hidden: Array.isArray(config.hidden) ? config.hidden.slice() : [],
      overrides: config.overrides && typeof config.overrides === 'object' ? config.overrides : {},
      custom: Array.isArray(config.custom) ? config.custom.slice() : [],
      discoveredBotsCache: config.discoveredBotsCache || null,
      syncedAt: (App.deptSync && App.deptSync.syncedAt) || config.syncedAt || null
    };
  };

  App.departmentList = function () {
    var config = App.departmentsConfig();
    var overrides = config.overrides || {};
    var seen = {};
    var list = [];
    function hiddenFor(key, recordHidden) {
      var override = overrides[key];
      return !!recordHidden || config.hidden.indexOf(key) !== -1 || !!(override && override.hidden);
    }
    // W3 ส่งรายการแผนกที่รวมจากซันเดย์ + Orca CLI + custom แล้ว (source of truth)
    (App.deptRecords || []).forEach(function (record) {
      if (!record || !record.key || seen[record.key]) return;
      seen[record.key] = true;
      var override = overrides[record.key] || {};
      list.push({
        key: record.key,
        label: override.label || record.label || record.key,
        bot: record.bot || '',
        custom: record.source === 'custom',
        hidden: hiddenFor(record.key, record.hidden),
        available: record.available !== false
      });
    });
    var optionsDepts = (App.options && App.options.departments) || {};
    Object.keys(optionsDepts).forEach(function (key) {
      if (seen[key]) return;
      seen[key] = true;
      var def = optionsDepts[key] || {};
      list.push({
        key: key,
        label: (overrides[key] && overrides[key].label) || def.label || key,
        bot: def.bot || App.deptBots[key] || '',
        custom: false,
        hidden: hiddenFor(key, false)
      });
    });
    (config.custom || []).forEach(function (entry) {
      if (!entry || !entry.key || seen[entry.key]) return;
      seen[entry.key] = true;
      list.push({
        key: entry.key,
        label: (overrides[entry.key] && overrides[entry.key].label) || entry.label || entry.key,
        bot: entry.bot || App.deptBots[entry.key] || '',
        custom: true,
        hidden: hiddenFor(entry.key, false)
      });
    });
    Object.keys((App.profile && App.profile.departments) || {}).forEach(function (key) {
      if (seen[key]) return;
      seen[key] = true;
      list.push({
        key: key,
        label: (overrides[key] && overrides[key].label) || key,
        bot: App.deptBots[key] || '',
        custom: false,
        hidden: hiddenFor(key, false)
      });
    });
    list.forEach(function (item) {
      if (overrides[item.key] && overrides[item.key].label) item.label = overrides[item.key].label;
    });
    return list;
  };

  App.departmentDefinition = function (key) {
    var list = App.departmentList();
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return { key: key, label: key, bot: '', custom: false, hidden: false };
  };

  App.quota = function () {
    return (App.state && App.state.quota) || App.quotaCache || null;
  };

  App.devices = function () {
    if (App.state && Array.isArray(App.state.devices)) return App.state.devices;
    return [];
  };

  App.remoteStatus = function () {
    if (App.remote) return App.remote;
    var settings = (App.state && App.state.settings) || {};
    var remote = settings.remoteAccess || {};
    var mode = remote.mode || 'off';
    var preferred = remote.preferredMode || 'tailscale-funnel';
    var urls = {
      'tailscale-funnel': remote.tailscaleFunnel && remote.tailscaleFunnel.url,
      'tailscale-serve': remote.tailscaleServe && remote.tailscaleServe.url,
      'cloudflare-tunnel': remote.cloudflareTunnel && remote.cloudflareTunnel.hostname
        ? 'https://' + remote.cloudflareTunnel.hostname : ''
    };
    var options = ['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel', 'off'].map(function (optionMode) {
      return {
        mode: optionMode,
        available: optionMode === 'cloudflare-tunnel' ? !!(remote.cloudflareTunnel && remote.cloudflareTunnel.configured) : true,
        active: optionMode === mode,
        url: urls[optionMode] || (optionMode === mode ? null : null),
        reason: optionMode === 'cloudflare-tunnel' && !(remote.cloudflareTunnel && remote.cloudflareTunnel.configured)
          ? 'ต้องมีโดเมนส่วนตัว, ติดตั้ง cloudflared, สร้าง Named Tunnel และตั้ง Cloudflare Access Policy บนคอมก่อนเปิดใช้งาน (ไม่ใช้ Quick Tunnel ลิงก์สุ่ม)'
          : undefined
      };
    });
    return {
      mode: mode,
      preferredMode: preferred,
      bindHost: (settings.server && settings.server.bindHost) || '127.0.0.1',
      port: (settings.server && settings.server.port) || 3000,
      activeUrl: urls[mode] || null,
      tailscale: { installed: false, version: null, loggedIn: false, funnelEnabled: false, serveEnabled: false, dnsName: null },
      cloudflare: {
        installed: false,
        configured: !!(remote.cloudflareTunnel && remote.cloudflareTunnel.configured),
        hostname: (remote.cloudflareTunnel && remote.cloudflareTunnel.hostname) || '',
        tunnelName: (remote.cloudflareTunnel && remote.cloudflareTunnel.tunnelName) || '',
        accessConfigured: !!(remote.cloudflareTunnel && remote.cloudflareTunnel.accessConfigured),
        running: false
      },
      options: options
    };
  };

  App.canManage = function () {
    return !!App.canManageRemoteAccess;
  };

  App.isDesktop = function () {
    return !!(global.__ORCA_DESKTOP__ || global.__TAURI__ ||
      /Tauri/i.test((global.navigator && global.navigator.userAgent) || ''));
  };

  // Tauri v2 IPC for the shell commands. The injected desktop bootstrap exposes
  // `__TAURI_INTERNALS__`; `__TAURI__.core` is kept as a fallback.
  App.desktopInvoke = function (command, args) {
    var internals = global.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      return internals.invoke(command, args || {});
    }
    if (global.__TAURI__ && global.__TAURI__.core && typeof global.__TAURI__.core.invoke === 'function') {
      return global.__TAURI__.core.invoke(command, args || {});
    }
    return Promise.reject(new Error('desktop bridge unavailable'));
  };

  // Keep settings.desktop.autoStart and the real HKCU Run entry aligned: the
  // shell owns the OS state, so the checkbox reflects what the registry says.
  App.syncAutostart = async function () {
    if (!App.isDesktop()) return false;
    var enabled;
    try {
      enabled = await App.desktopInvoke('desktop_autostart_get', {});
    } catch (error) {
      return false;
    }
    if (typeof enabled !== 'boolean') return false;
    var settings = App.desktopSettings();
    if (settings.autoStart === enabled) return false;
    try {
      var response = await App.api('/api/settings', {
        method: 'POST',
        body: { desktop: Object.assign({}, settings, { autoStart: enabled }) }
      });
      if (response && response.settings) App.state.settings = mergeSettings(response.settings);
      else if (App.state && App.state.settings) App.state.settings.desktop.autoStart = enabled;
      syncDesktopCheckbox();
      App.renderView();
    } catch (error) {
      // เก็บค่าที่บันทึกไว้เดิมถ้าซิงก์ไม่ได้ — ไม่ทำให้หน้าจอพัง
    }
    return true;
  };

  App.desktopVersion = function () {
    return global.__ORCA_APP_VERSION__ || (App.health && App.health.version) || 'ไม่ทราบเวอร์ชัน';
  };

  App.desktopSettings = function () {
    var desktop = (App.state && App.state.settings && App.state.settings.desktop) || {};
    return {
      autoStart: desktop.autoStart !== false,
      minimizeToTray: desktop.minimizeToTray !== false,
      autoCheckUpdates: desktop.autoCheckUpdates !== false
    };
  };

  function syncDesktopCheckbox() {
    var el = document.querySelector('#view [data-desktop-autostart]');
    if (el) el.checked = App.desktopSettings().autoStart;
  }

  function syncPcPolicyCheckbox() {
    var settings = (App.state && App.state.settings) || {};
    var requireOnPc = !(settings.auth && settings.auth.requirePasswordOnPc === false);
    var el = document.querySelector('#view [data-pc-password-policy]');
    if (el) el.checked = requireOnPc;
  }

  function syncRemoteModeRadios() {
    var mode = App.remoteStatus().mode;
    var radios = document.querySelectorAll('#view input[data-mode]');
    Array.prototype.forEach.call(radios, function (radio) {
      radio.checked = radio.value === mode;
      if (radio.parentNode && radio.parentNode.classList) radio.parentNode.classList.toggle('selected', radio.checked);
    });
  }

  App.warningsForDept = function (label) {
    if (!label) return [];
    return (App.warnings || []).filter(function (warning) {
      return String(warning).indexOf('แผนก' + label) === 0 || String(warning).indexOf(label) !== -1;
    });
  };

  function mergeSettings(input) {
    var settings = input || {};
    var defaults = {
      schemaVersion: 2,
      optionsPath: '',
      sundayThresholdsPath: '',
      sundayLatestReadingPath: '',
      coordinatorProvider: '',
      auth: { requirePasswordOnPc: true },
      server: { port: 3000, bindHost: '127.0.0.1' },
      remoteAccess: {
        mode: 'off',
        preferredMode: 'tailscale-funnel',
        tailscaleFunnel: { url: '' },
        tailscaleServe: { url: '' },
        cloudflareTunnel: { configured: false, hostname: '', tunnelName: '', accessConfigured: false }
      },
      desktop: { autoStart: true, minimizeToTray: true, autoCheckUpdates: true },
      globalBlocked: []
    };
    var merged = Object.assign({}, defaults, settings);
    merged.auth = {
      requirePasswordOnPc: settings.auth && typeof settings.auth.requirePasswordOnPc === 'boolean'
        ? settings.auth.requirePasswordOnPc : true
    };
    merged.server = Object.assign({}, defaults.server, settings.server || {});
    merged.remoteAccess = Object.assign({}, defaults.remoteAccess, settings.remoteAccess || {});
    merged.remoteAccess.tailscaleFunnel = Object.assign({}, defaults.remoteAccess.tailscaleFunnel, (settings.remoteAccess && settings.remoteAccess.tailscaleFunnel) || {});
    merged.remoteAccess.tailscaleServe = Object.assign({}, defaults.remoteAccess.tailscaleServe, (settings.remoteAccess && settings.remoteAccess.tailscaleServe) || {});
    merged.remoteAccess.cloudflareTunnel = Object.assign({}, defaults.remoteAccess.cloudflareTunnel, (settings.remoteAccess && settings.remoteAccess.cloudflareTunnel) || {});
    merged.desktop = Object.assign({}, defaults.desktop, settings.desktop || {});
    merged.globalBlocked = Array.isArray(settings.globalBlocked) ? settings.globalBlocked : [];
    return merged;
  }

  function makeDepartmentsConfig(input) {
    var raw = input || {};
    return {
      version: number(raw.version, 1),
      hidden: Array.isArray(raw.hidden) ? raw.hidden.slice() : [],
      overrides: raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides) ? raw.overrides : {},
      custom: Array.isArray(raw.custom) ? raw.custom.slice() : [],
      discoveredBotsCache: raw.discoveredBotsCache && typeof raw.discoveredBotsCache === 'object'
        ? raw.discoveredBotsCache : null
    };
  }

  function normalizeDeptRecord(record) {
    if (!record || !record.key) return null;
    return {
      key: String(record.key),
      label: String(record.label || record.key),
      bot: record.bot ? String(record.bot) : '',
      source: record.source || 'sunday',
      hidden: !!record.hidden,
      available: record.available !== false
    };
  }

  function normalizeDepartmentsPayload(data) {
    if (!data) return;
    if (Array.isArray(data)) {
      App.deptRecords = data.map(normalizeDeptRecord).filter(Boolean);
      App.deptRecords.forEach(function (record) { App.deptBots[record.key] = record.bot || ''; });
      return;
    }
    // W3: { departments: DepartmentRecord[], warnings, usedCache, syncedAt, config } จาก
    // GET /api/state, GET /api/departments และ POST /api/departments/config
    if (data.config && typeof data.config === 'object') {
      App.config = makeDepartmentsConfig(data.config);
    } else if (data.hidden !== undefined || data.overrides !== undefined || data.custom !== undefined || data.discoveredBotsCache !== undefined) {
      App.config = makeDepartmentsConfig(data);
    }
    if (Array.isArray(data.departments)) {
      App.deptRecords = data.departments.map(normalizeDeptRecord).filter(Boolean);
      App.deptRecords.forEach(function (record) { App.deptBots[record.key] = record.bot || ''; });
    } else if (data.departments && typeof data.departments === 'object') {
      // โครงสร้างไฟล์ options ของซันเดย์ (fallback สำหรับเซิร์ฟเวอร์รุ่นเก่า)
      Object.keys(data.departments).forEach(function (key) {
        if (data.departments[key] && data.departments[key].bot) App.deptBots[key] = data.departments[key].bot;
      });
    }
    App.deptSync = {
      syncedAt: data.syncedAt || null,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      usedCache: !!data.usedCache
    };
  }

  App.ensureProfileDepartments = function (profile) {
    var list = App.departmentList();
    list.forEach(function (dept) {
      if (!profile.departments[dept.key]) profile.departments[dept.key] = App.emptyDepartment();
    });
  };

  function applyStatePayload(state) {
    App.state = Object.assign({}, state);
    delete App.state.activeId;
    delete App.state.activeRevision;
    App.state.settings = mergeSettings(state.settings);
    App.options = state.options || {};
    App.warnings = Array.isArray(state.warnings) ? state.warnings : [];
    App.deptBots = {};
    App.deptRecords = [];
    App.deptSync = null;
    App.config = makeDepartmentsConfig(null);
    normalizeDepartmentsPayload(state.departments);
    if (!state.departments) normalizeDepartmentsPayload(state.departmentsConfig);
    if (state.remoteAccess && state.remoteAccess.options) {
      App.remote = state.remoteAccess;
    } else {
      App.remote = null;
    }
    if (typeof state.canManageRemoteAccess === 'boolean') App.canManageRemoteAccess = state.canManageRemoteAccess;
    App.ui.selectedMode = null;
    clearAutopickPreviewState();
    if (App.state.settings && App.state.settings.auth) {
      App.auth = Object.assign({}, App.auth || {}, {
        requirePasswordOnPc: App.state.settings.auth.requirePasswordOnPc !== false
      });
    }
    App.authenticated = true;
  }

  // Section 6: App.load is split into Initial, the app-owned auth resume and a
  // Settings reload. The ticket is issued when the read starts; the reply is
  // applied under that ticket only, so an old Settings reply can never resume a
  // session, show the shell or republish newer displayed data. The ordinary
  // Settings path is shared with runEditorReload so a read after Save uses the
  // same validate/apply/supplementary pipeline as a normal load.
  function ownedReloadPending(request) {
    var pending = App.editor && App.editor.reload && App.editor.reload.pending;
    return !!(pending && pending.requestId === request.requestId && pending.key === request.targetKey);
  }

  function runOwnedReload(request, options) {
    var opts = options || {};
    var mode = opts.mode === 'resume' ? 'resume' : 'settings';
    var requestSessionNumber = authSessionNumber;
    if (!ownedReloadPending(request)) return Promise.resolve(null);
    return App.api(request.path).then(function (state) {
      // The request may have been superseded or canceled while it was in flight,
      // or a newer sign-in replaced the session that issued it.
      if (requestSessionNumber !== authSessionNumber) return null;
      if (!ownedReloadPending(request)) return null;
      var valid = editorStateApi().validateStateRead(state);
      if (mode === 'resume') {
        if (!valid.valid) {
          dispatchEditor({
            type: 'authResumeError',
            requestId: request.requestId,
            targetKey: request.targetKey,
            status: 200
          }, { quiet: true, noWarnings: true });
          return null;
        }
        applyStatePayload(state);
        dispatchEditor({
          type: 'authResumeSuccess',
          requestId: request.requestId,
          targetKey: request.targetKey,
          profiles: valid.profiles,
          selection: valid.selection,
          valid: true
        }, { quiet: true, noWarnings: true });
      } else {
        applyStatePayload(state);
        dispatchEditor({
          type: 'reloadSuccess',
          requestId: request.requestId,
          targetKey: request.targetKey,
          profiles: valid.profiles,
          selection: valid.selection,
          valid: valid.valid
        }, { quiet: true, noWarnings: true });
        if (!App.editor.auth || !App.editor.auth.lost) showShell();
      }
      syncProfileFromView();
      renderAll();
      updateDirtyBar();
      refreshSupplementary();
      loadHealth();
      if (App.isDesktop()) {
        App.syncAutostart();
      }
      return App.editor;
    }).catch(function (error) {
      if (mode === 'resume') App.authResumeFailure = error;
      if (requestSessionNumber === authSessionNumber && ownedReloadPending(request)) {
        dispatchEditor({
          type: mode === 'resume' ? 'authResumeError' : 'reloadError',
          requestId: request.requestId,
          targetKey: request.targetKey,
          status: error && typeof error.status === 'number' ? error.status : 0
        }, { quiet: true, noWarnings: true });
      }
      if (mode === 'resume') App.authResumeFailure = null;
      if (opts.throwOnError) throw error;
      return null;
    });
  }

  App.load = async function (options) {
    var opts = options || {};
    var mode = opts.mode === 'resume' ? 'resume' : 'settings';
    ensureEditor();
    var startType = mode === 'resume' ? 'authResumeStart' : 'reloadStart';
    var captured = [];
    dispatchEditor({ type: startType }, { quiet: true, noWarnings: true, captureRequests: captured });
    var request = captured.filter(function (effect) { return effect.type === 'request'; })[0];
    if (!request) return null;
    if (!ownedReloadPending(request)) return null;
    return runOwnedReload(request, { mode: mode, throwOnError: true });
  };

  function refreshSupplementary() {
    var state = App.state || {};
    var jobs = [];
    if (!state.quota) jobs.push(App.refreshQuota(null, true));
    if (!App.remote) jobs.push(App.refreshRemote(null, true));
    if (!Array.isArray(state.devices)) jobs.push(App.refreshDevices(true));
    jobs.push(App.refreshDepartments(true));
    Promise.allSettled(jobs).then(function () { renderAll(); });
  }

  async function loadHealth() {
    try {
      var health = await App.api('/api/health');
      if (health && health.ok) { App.health = health; renderRemoteBadge(); }
    } catch (error) { /* ไม่ใช่ direct loopback — ไม่เป็นไร */ }
  }

  // ---------------------------------------------------------------- rendering
  function drawRoot(root, paint, background) {
    return global.OrcaRenderGate.draw(root, paint, background);
  }

  // Background is the default for replies; local navigation/edit/discard
  // callers pass false for a direct draw from stored values.
  function renderAll(background) {
    renderQuota(background);
    renderRemoteBadge();
    renderTopbarAuth();
    renderNav();
    App.renderView(background);
  }

  function renderTopbarAuth() {
    var logoutButton = $('logout');
    var autoBadge = $('pcAutoLoginBadge');
    var requireOnPc = !(App.state && App.state.settings && App.state.settings.auth &&
      App.state.settings.auth.requirePasswordOnPc === false);
    var autoLogin = !!App.isLoopbackDirect && !requireOnPc;
    if (logoutButton) logoutButton.classList.toggle('hidden', autoLogin);
    if (autoBadge) autoBadge.classList.toggle('hidden', !autoLogin);
  }

  function renderQuota(background) {
    var host = $('quotaStrip');
    if (!host) return;
    drawRoot(host, function () {
      host.innerHTML = global.OrcaQuotaStrip.render(App);
      global.OrcaQuotaStrip.bind(host, App);
    }, background);
  }

  function renderRemoteBadge() {
    var el = $('remoteBadge');
    if (!el) return;
    var status = App.remoteStatus();
    var meta = MODE_LABELS[status.mode];
    var label = meta ? (legacyLanguage() === 'en' ? meta.en : meta.th) : status.mode;
    el.textContent = label;
    el.className = 'pill' + (status.mode === 'off' ? '' : ' ok');
    el.classList.remove('hidden');
  }

  function renderNav() {
    var buttons = document.querySelectorAll('[data-tab]');
    Array.prototype.forEach.call(buttons, function (button) {
      var active = button.getAttribute('data-tab') === App.tab;
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function paintView() {
    var view = $('view');
    if (!view || !App.state) return;
    var pickerFocused = !!(document.activeElement && document.activeElement.id === 'profileSelect');
    if (App.tab === 'profile') {
      view.innerHTML = renderProfileView();
      bindProfileBar();
      var deptList = $('deptList');
      if (deptList) global.OrcaDepartmentCard.bind(deptList, App);
    } else if (App.tab === 'blocked') {
      view.innerHTML = global.OrcaBlockedPanel.render(App);
      global.OrcaBlockedPanel.bind(view, App);
    } else if (App.tab === 'departments') {
      view.innerHTML = global.OrcaDepartmentsPanel.render(App);
      global.OrcaDepartmentsPanel.bind(view, App);
    } else if (App.tab === 'settings') {
      view.innerHTML = global.OrcaSettingsPanel.render(App);
      global.OrcaSettingsPanel.bind(view, App);
    }
    updateDirtyBar();
    applyDeleteLock(editorView());
    if (App.pendingEditorFocus) setTimeout(flushEditorFocus, 0);
    var currentView = editorView();
    if (currentView && currentView.notice && currentView.notice.actions && currentView.notice.actions.load
      && document.activeElement === document.body) {
      setTimeout(function () {
        if (document.activeElement !== document.body) return;
        var button = document.querySelector('#profileConflict [data-profile="load-latest"]');
        if (button && typeof button.focus === 'function') button.focus();
      }, 0);
    }
    if (pickerFocused) {
      var picker = $('profileSelect');
      if (picker && !picker.disabled && typeof picker.focus === 'function') picker.focus({ preventScroll: true });
    }
  }

  App.renderView = function (background) {
    var view = $('view');
    if (!view || !App.state) return;
    drawRoot(view, paintView, background);
  };

  // ---------------------------------------------------------------- profile editor adapter
  // Section 6: the pure reducer owns every draft, proof, notice and ticket.
  // This adapter only renders its view, runs its effects and routes events.
  function editorStateApi() {
    return global.OrcaProfileEditorState;
  }

  function ensureEditor() {
    if (!App.editor) {
      App.editor = editorStateApi().createState({ language: legacyLanguage() });
    }
    return App.editor;
  }

  function editorView() {
    if (!App.editor) return null;
    return editorStateApi().view(App.editor);
  }

  function editorMessage(id, params) {
    return editorStateApi().message(legacyLanguage(), id, params || {});
  }

  function dispatchEditor(event, options) {
    var opts = options || {};
    ensureEditor();
    var result = editorStateApi().transition(App.editor, event);
    App.editor = result.state;
    if (event && event.type === 'edit') {
      App.editorMessage = null;
      App.editorMessageOverridesLast = false;
      App.editorMessageKey = null;
    }
    applyEditorEffects(result.effects, opts);
    syncProfileFromView();
    if (!opts.quiet) {
      if (App.state) renderAll(!opts.direct);
      updateDirtyBar();
      if (!opts.noWarnings) scheduleWarnings();
    }
    return App.editor;
  }

  function editorKind(id) {
    if (id === 'SAVED' || id === 'SAVED_MORE' || id === 'ACTIVE' || id === 'DELETED'
      || id === 'DISCARDED' || id === 'LATEST' || id === 'STAGED' || id === 'STAGED_BACKGROUND') return 'ok';
    if (id === 'CHECK_FAILED' || id === 'STAGE_FAILED' || id === 'GONE_HINT'
      || id === 'SELECTION_UNKNOWN' || id === 'UNKNOWN_SAVE' || id === 'UNKNOWN_ACTIVATE'
      || id === 'UNKNOWN_DELETE' || id === 'REJECTED' || id === 'ACTION_CHANGED'
      || id === 'SAVE_CONFLICT' || id === 'DELETE_CONFLICT' || id === 'ACTIVATE_REJECTED') return 'danger';
    return 'warn';
  }

  function handleEditorMessage(effect) {
    var text = effect.text || '';
    if (!text) return;
    var v = editorView();
    var current = v && v.key;
    if (effect.auth) {
      showAuthNotice(text);
      return;
    }
    if (effect.detached || (effect.key && current && effect.key !== current)) {
      App.toast(text, editorKind(effect.id));
      return;
    }
    if (effect.sending) return;
    if (effect.id && App.state) {
      App.editorMessage = { id: effect.id, text: text, code: effect.code || null };
      App.editorMessageKey = effect.key || (v && v.key) || null;
      // Some actions (SAVE_FIRST, BUSY, REVIEW_FIRST, SELECTION_UNKNOWN, ...)
      // are on-screen results but not stored as the record's last action
      // message. The adapter must show the newer answer instead of a stale
      // LATEST/SAVED label.
      App.editorMessageOverridesLast = !(v && v.lastMessage && v.lastMessage.id === effect.id && v.lastMessage.text === text);
      App.toast(text, editorKind(effect.id));
    }
  }

  function applyEditorEffects(effects, opts) {
    var captured = opts && opts.captureRequests;
    (effects || []).forEach(function (effect) {
      if (!effect) return;
      if (effect.type === 'request') {
        if (captured) captured.push(effect);
        else runEditorRequest(effect);
      } else if (effect.type === 'dialog') {
        openEditorDialog(effect.dialog);
      } else if (effect.type === 'closeDialog') {
        closeEditorDialog(effect.dialogId);
      } else if (effect.type === 'closeFormModals') {
        cancelFormModals();
      } else if (effect.type === 'focus') {
        if (!App.modalCount) scheduleEditorFocus(effect);
      } else if (effect.type === 'refillDraft' || effect.type === 'adoptStart') {
        syncProfileFromView();
      } else if (effect.type === 'message') {
        handleEditorMessage(effect);
      } else if (effect.type === 'authLost') {
        onEditorAuthLost();
      } else if (effect.type === 'authResume') {
        App.editorMessage = null;
        if (effect.shell) showShell();
      } else if (effect.type === 'authResumeFailed') {
        App.editorMessage = null;
        // Guard 11.6: SIGN_IN with the localized error of the failed read. An
        // unreadable or invalid 200 has no error to add.
        var detail = App.authResumeFailure ? localizedApiError(App.authResumeFailure) : '';
        // The password is already set, so a form still in first-password mode is
        // stale: become the normal sign-in form before the notice is written.
        // This is not a sign-out (guard 11.6): no session-number change, no
        // sign-out notice and no auth-loss effects.
        if (App.setupMode) leaveSetupModeAfterFailedResume();
        showAuthNotice(editorMessage('SIGN_IN') + (detail ? ' ' + detail : ''));
      } else if (effect.type === 'settingsError') {
        App.toast(localizedApiError(ApiError(legacyT('Could not refresh the profile list.', 'ไม่สามารถรีเฟรชรายการโปรไฟล์ได้'), 500, { code: effect.reason })), 'danger');
      } else if (effect.type === 'cacheRefresh' && effect.applied) {
        syncProfileFromView();
      } else if (effect.type === 'redrawComparison') {
        refreshEditorNotice(!opts.direct);
      } else if (effect.type === 'refreshEditCount') {
        // The reducer owns the edit count; the form copy is already in place.
      } else if (effect.type === 'lockDeleteTarget') {
        renderAll(!opts.direct);
      } else if (effect.type === 'offerLoadLatest') {
        // Rendered from the notice/Unknown selection hint.
      } else if (effect.type === 'promptName' || effect.type === 'discardedRecord' || effect.type === 'writeSettled') {
        // Rendered from the reducer view; no extra DOM action.
      }
    });
  }

  function runEditorRequest(effect) {
    if (effect.operation === 'Save' || effect.operation === 'Activate' || effect.operation === 'Delete') {
      runEditorWrite(effect);
    } else if (effect.operation === 'StateRead') {
      runEditorRead(effect);
    } else if (effect.operation === 'Reload') {
      runEditorReload(effect);
    } else if (effect.operation === 'Template') {
      runEditorTemplate(effect);
    }
  }

  function editorFailureEvent(effect, operation, error) {
    var status = error && typeof error.status === 'number' ? error.status : 0;
    var data = (error && error.data) || {};
    return {
      type: operation.toLowerCase() + 'Error',
      requestId: effect.requestId,
      targetKey: effect.targetKey,
      status: status,
      olderAuthSession: !!(error && error.olderAuthSession),
      signedOut: !!(error && error.pageSignedOut),
      code: typeof data.code === 'string' ? data.code : '',
      localized: error && (error.olderAuthSession || error.pageSignedOut) ? '' : localizedApiError(error),
      currentRevision: data.currentRevision,
      currentActiveRevision: data.currentActiveRevision
    };
  }

  function runEditorWrite(effect) {
    var operation = effect.operation;
    var sentProfileId = effect.body && typeof effect.body.id === 'string' ? effect.body.id : null;
    App.api(effect.path, { method: effect.method, body: effect.body }).then(function (response) {
      if (operation === 'Save') {
        var validSave = editorStateApi().validateSaveSuccess(response, sentProfileId);
        if (!validSave.valid) {
          dispatchEditor({ type: 'saveError', requestId: effect.requestId, targetKey: effect.targetKey, status: 200, code: 'INVALID_RESPONSE' });
          return;
        }
        dispatchEditor({
          type: 'saveSuccess',
          requestId: effect.requestId,
          targetKey: effect.targetKey,
          profile: validSave.profile,
          revision: validSave.revision
        });
      } else if (operation === 'Activate') {
        var validActivate = editorStateApi().validateActivateSuccess(response);
        if (!validActivate.valid) {
          dispatchEditor({ type: 'activateError', requestId: effect.requestId, targetKey: effect.targetKey, status: 200, code: 'INVALID_RESPONSE' });
          return;
        }
        dispatchEditor({
          type: 'activateSuccess',
          requestId: effect.requestId,
          targetKey: effect.targetKey,
          activeRevision: validActivate.activeRevision
        });
      } else {
        var validDelete = editorStateApi().validateDeleteSuccess(response);
        if (!validDelete.valid) {
          dispatchEditor({ type: 'deleteError', requestId: effect.requestId, targetKey: effect.targetKey, status: 200, code: 'INVALID_RESPONSE' });
          return;
        }
        dispatchEditor({ type: 'deleteSuccess', requestId: effect.requestId, targetKey: effect.targetKey, ok: true });
      }
    }).catch(function (error) {
      dispatchEditor(editorFailureEvent(effect, operation, error));
    });
  }

  function runEditorRead(effect) {
    App.api(effect.path).then(function (response) {
      var valid = editorStateApi().validateStateRead(response);
      if (effect.purpose === 'deletePartial') {
        dispatchEditor({
          type: 'deletePartialRead',
          requestId: effect.requestId,
          targetKey: effect.targetKey,
          profiles: valid.profiles,
          selection: valid.selection,
          valid: valid.valid
        });
        return;
      }
      var type = effect.purpose === 'comparison' ? 'compareSuccess' : 'latestSuccess';
      dispatchEditor({
        type: type,
        requestId: effect.requestId,
        targetKey: effect.targetKey,
        profiles: valid.profiles,
        selection: valid.selection,
        valid: valid.valid
      });
    }).catch(function (error) {
      if (effect.purpose === 'deletePartial') {
        dispatchEditor({
          type: 'deletePartialRead',
          requestId: effect.requestId,
          targetKey: effect.targetKey,
          valid: false
        });
        return;
      }
      var type = effect.purpose === 'comparison' ? 'compareError' : 'latestError';
      var status = error && typeof error.status === 'number' ? error.status : 0;
      var data = (error && error.data) || {};
      dispatchEditor({
        type: type,
        requestId: effect.requestId,
        targetKey: effect.targetKey,
        status: status,
        olderAuthSession: !!(error && error.olderAuthSession),
        code: typeof data.code === 'string' ? data.code : ''
      });
    });
  }

  function runEditorReload(effect) {
    ensureEditor();
    runOwnedReload(effect, {
      mode: effect && effect.purpose === 'resume' ? 'resume' : 'settings',
      throwOnError: false
    });
  }

  function runEditorTemplate(effect) {
    App.api(effect.path, { method: effect.method, body: effect.body }).then(function (response) {
      var v = editorView();
      var ids = [];
      if (v) {
        v.picker.forEach(function (entry) { ids.push(entry.id); });
        v.records.forEach(function (record) { ids.push(record.profileId); });
      }
      var valid = editorStateApi().validateTemplateSuccess(response, ids);
      if (!valid.valid) {
        dispatchEditor({ type: 'templateError', requestId: effect.requestId, targetKey: effect.targetKey, status: 200, code: 'INVALID_RESPONSE' });
        return;
      }
      dispatchEditor({
        type: 'templateSuccess',
        requestId: effect.requestId,
        targetKey: effect.targetKey,
        profile: valid.profile
      });
    }).catch(function (error) {
      var status = error && typeof error.status === 'number' ? error.status : 0;
      var data = (error && error.data) || {};
      dispatchEditor({
        type: 'templateError',
        requestId: effect.requestId,
        targetKey: effect.targetKey,
        status: status,
        code: typeof data.code === 'string' ? data.code : ''
      });
    });
  }

  function dialogProfileName(dialog) {
    if (dialog && dialog.captured && dialog.captured.sentBase && dialog.captured.sentBase.profile) {
      return dialog.captured.sentBase.profile.name || dialog.captured.sentBase.profile.id;
    }
    if (dialog && dialog.selectionLabel) return dialog.selectionLabel;
    var v = editorView();
    return v && v.label ? v.label : '';
  }

  function openEditorDialog(dialog) {
    if (!dialog) return;
    if (dialog.operation === 'DiscardLatest' && App.modalCount > 0) {
      dispatchEditor({ type: 'latestDiscardCancel', dialogId: dialog.id }, { quiet: true });
      return;
    }
    if (dialog.operation === 'Template') {
      var v = editorView();
      var duplicate = dialog.source === 'Duplicate';
      App.prompt({
        title: duplicate ? legacyT('Duplicate profile', 'ทำสำเนาโปรไฟล์') : legacyT('Create a new profile', 'สร้างโปรไฟล์ใหม่'),
        label: legacyT('Profile name', 'ชื่อโปรไฟล์'),
        value: duplicate && dialog.captured ? String(dialog.captured.name || '') + legacyT(' (copy)', ' (สำเนา)') : '',
        confirmLabel: duplicate ? legacyT('Duplicate', 'ทำสำเนา') : '+ ' + legacyT('Create', 'สร้าง'),
        reducer: true,
        dialogId: dialog.id
      }).then(function (name) {
        if (name == null) {
          dispatchEditor({ type: 'templateCancel', dialogId: dialog.id }, { direct: true });
        } else {
          dispatchEditor({ type: 'templateConfirm', dialogId: dialog.id, name: name }, { direct: true });
        }
      });
      return;
    }
    var message = dialog.messageId ? editorMessage(dialog.messageId, { profile: dialogProfileName(dialog) }) : '';
    var second = dialog.selectionText
      || (dialog.messageId2 ? editorMessage(dialog.messageId2, { selection: dialog.selectionLabel || '' }) : '');
    if (dialog.operation === 'DiscardNew' || dialog.operation === 'Delete' || dialog.operation === 'Discard' || dialog.operation === 'DiscardLatest') {
      var danger = true;
      App.confirm({
        title: dialog.operation === 'Discard' || dialog.operation === 'DiscardNew'
          ? legacyT('Discard changes', 'ทิ้งการแก้ไข')
          : dialog.operation === 'DiscardLatest'
            ? legacyT('Load the latest values', 'โหลดค่าล่าสุด')
            : legacyT('Delete profile', 'ลบโปรไฟล์'),
        message: message,
        // The captured target and selection are separate lines, never one
        // paragraph where the newline collapses (finding 7).
        detail: second || null,
        confirmLabel: dialog.operation === 'Discard' || dialog.operation === 'DiscardNew'
          ? legacyT('Discard changes', 'ทิ้งการแก้ไข')
          : dialog.operation === 'DiscardLatest'
            ? legacyT('Load and discard', 'โหลดและทิ้งฉบับร่าง')
            : legacyT('Delete profile', 'ลบโปรไฟล์'),
        danger: danger,
        reducer: true,
        dialogId: dialog.id
      }).then(function (ok) {
        if (dialog.operation === 'DiscardNew' || dialog.operation === 'Delete') {
          dispatchEditor(ok
            ? { type: 'deleteConfirm', dialogId: dialog.id }
            : { type: 'deleteCancel', dialogId: dialog.id }, { direct: true });
        } else if (dialog.operation === 'DiscardLatest') {
          dispatchEditor(ok
            ? { type: 'latestDiscardConfirm', dialogId: dialog.id }
            : { type: 'latestDiscardCancel', dialogId: dialog.id }, { direct: true });
        } else {
          dispatchEditor(ok
            ? { type: 'discardConfirm', dialogId: dialog.id }
            : { type: 'discardCancel', dialogId: dialog.id }, { direct: true });
        }
      });
    }
  }

  function closeEditorDialog(dialogId) {
    var entry = (App.editorDialogs || {})[dialogId];
    if (!entry) return;
    delete App.editorDialogs[dialogId];
    entry.close();
  }

  function scheduleEditorFocus(effect) {
    App.pendingEditorFocus = effect;
    setTimeout(flushEditorFocus, 0);
  }

  function focusOwnerOf(node) {
    if (!node || node === document.body) return null;
    if (node.id) return { id: node.id };
    if (node.getAttribute) {
      var profile = node.getAttribute('data-profile');
      if (profile) return { profile: profile };
      var field = node.getAttribute('data-field');
      if (field) {
        var card = node.closest ? node.closest('[data-dept-card]') : null;
        return { field: field, deptCard: card ? card.getAttribute('data-dept-card') : null };
      }
      var dept = node.closest ? node.closest('[data-dept-card]') : null;
      if (dept) {
        var key = dept.getAttribute('data-dept-card');
        if (node.hasAttribute('data-dept-toggle')) return { dept: key, action: 'toggle' };
        var step = node.getAttribute('data-step');
        if (step) return { dept: key, action: 'step', step: step, delta: node.getAttribute('data-delta') };
        if (node.matches && node.matches('summary')) return { dept: key, action: 'advanced' };
        if (node.hasAttribute('data-review-toggle')) return { dept: key, action: 'review-toggle' };
        if (node.hasAttribute('data-add-choice')) {
          var list = node.closest('[data-choice-list]');
          return {
            dept: key,
            action: 'add-choice',
            list: list ? list.getAttribute('data-choice-list') : null
          };
        }
        if (node.hasAttribute('data-add-dept-rule')) return { dept: key, action: 'add-dept-rule' };
        if (node.hasAttribute('data-autopick-enabled')) return { dept: key, action: 'autopick' };
        if (node.hasAttribute('data-autopick-preview')) return { dept: key, action: 'autopick-preview' };
        if (node.hasAttribute('data-escalation-enabled')) return { dept: key, action: 'escalation' };
        if (node.hasAttribute('data-escalation-strategy')) {
          return { dept: key, action: 'strategy', value: String(node.value || '') };
        }
        if (node.hasAttribute('data-return-design')) return { dept: key, action: 'return-design' };
        if (node.hasAttribute('data-coordinator-fallback')) return { dept: key, action: 'coordinator-fallback' };
        if (node.hasAttribute('data-swarm-enabled')) return { dept: key, action: 'swarm' };
      }
    }
    return null;
  }

  function captureFocusOwner() {
    return focusOwnerOf(document.activeElement);
  }

  function restoreFocusOwner(owner) {
    if (!owner) return;
    var node = null;
    if (owner.id) node = document.getElementById(owner.id);
    else if (owner.profile) node = document.querySelector('[data-profile="' + owner.profile + '"]');
    else if (owner.field) {
      var escaped = owner.deptCard ? '[data-dept-card="' + String(owner.deptCard).replace(/"/g, '\\"') + '"] ' : '';
      node = document.querySelector(escaped + '[data-field="' + String(owner.field).replace(/"/g, '\\"') + '"]');
    } else if (owner.dept) {
      var cardSelector = '[data-dept-card="' + String(owner.dept).replace(/"/g, '\\"') + '"] ';
      if (owner.action === 'toggle') node = document.querySelector(cardSelector + '[data-dept-toggle]');
      else if (owner.action === 'step') node = document.querySelector(cardSelector + '[data-step="' + String(owner.step).replace(/"/g, '\\"') + '"][data-delta="' + String(owner.delta).replace(/"/g, '\\"') + '"]');
      else if (owner.action === 'advanced') node = document.querySelector(cardSelector + 'summary');
      else if (owner.action === 'review-toggle') node = document.querySelector(cardSelector + '[data-review-toggle]');
      else if (owner.action === 'add-choice' && owner.list) {
        node = document.querySelector(cardSelector + '[data-choice-list="' + String(owner.list).replace(/"/g, '\\"') + '"] [data-add-choice]');
      } else if (owner.action === 'add-dept-rule') node = document.querySelector(cardSelector + '[data-add-dept-rule]');
      else if (owner.action === 'autopick') node = document.querySelector(cardSelector + '[data-autopick-enabled]');
      else if (owner.action === 'autopick-preview') node = document.querySelector(cardSelector + '[data-autopick-preview]');
      else if (owner.action === 'escalation') node = document.querySelector(cardSelector + '[data-escalation-enabled]');
      else if (owner.action === 'strategy') {
        node = document.querySelector(cardSelector + '[data-escalation-strategy][value="' + String(owner.value).replace(/"/g, '\\"') + '"]');
      } else if (owner.action === 'return-design') node = document.querySelector(cardSelector + '[data-return-design]');
      else if (owner.action === 'coordinator-fallback') node = document.querySelector(cardSelector + '[data-coordinator-fallback]');
      else if (owner.action === 'swarm') node = document.querySelector(cardSelector + '[data-swarm-enabled]');
    }
    if (node && typeof node.focus === 'function') node.focus();
  }

  function flushEditorFocus() {
    var effect = App.pendingEditorFocus;
    if (!effect) return;
    if (App.modalCount) return;
    // Finding 7: a scheduled focus belongs to the view/decision that requested
    // it. A newer view generation or decision drops the stale request.
    var v = editorView();
    if (effect.key && (!v || v.key !== effect.key)) {
      App.pendingEditorFocus = null;
      return;
    }
    if (typeof effect.generation === 'number' && App.editor
      && App.editor.viewGeneration !== effect.generation) {
      App.pendingEditorFocus = null;
      return;
    }
    if (effect.key && typeof effect.decision === 'number' && App.editor
      && App.editor.records[effect.key] && App.editor.records[effect.key].decision !== effect.decision) {
      App.pendingEditorFocus = null;
      return;
    }
    var target = effect.target;
    var node = null;
    if (target === 'picker') node = $('profileSelect');
    else if (target === 'loadLatest') node = document.querySelector('#profileConflict [data-profile="load-latest"]');
    else if (target === 'notice') node = document.getElementById('profileNoticeHeading');
    else if (target === 'dialog') node = document.querySelector('.modal-backdrop .modal');
    else node = document.getElementById('profileEditorTitle');
    if (!node) {
      effect.attempts = (effect.attempts || 0) + 1;
      if (effect.attempts < 25) setTimeout(flushEditorFocus, 20);
      else App.pendingEditorFocus = null;
      return;
    }
    App.pendingEditorFocus = null;
    if (typeof node.focus === 'function') node.focus();
  }

  function syncProfileFromView() {
    var v = editorView();
    if (!v || !App.state) return;
    if (v.draft) {
      App.profile = normalizeProfile(v.draft);
      App.ensureProfileDepartments(App.profile);
    } else if (!v.pendingTemplate) {
      App.profile = null;
    }
    var profiles = [];
    v.picker.forEach(function (entry) {
      if (!entry.revision) return;
      profiles.push(Object.assign({}, entry.profile, { revision: entry.revision }));
    });
    App.state.profiles = profiles;
  }

  function editorDirty() {
    var v = editorView();
    return !!(v && v.status && v.status.unsaved);
  }

  function editorHasUnsavedWork() {
    var v = editorView();
    return !!(v && v.status && v.status.hasUnsavedWork);
  }

  function onEditorAuthLost() {
    applyAuthLossUi();
  }

  function visibleDepartments() {
    return App.departmentList().filter(function (dept) { return !dept.hidden; });
  }

  function warningsHtml() {
    var warnings = App.warnings || [];
    if (!warnings.length) return '';
    return '<div class="card"><div class="card-head"><h3>? ' + legacyT('Warnings (', 'คำเตือน (') + warnings.length +
      legacyT(' items - advisory only, you can still save)', ' รายการ — เตือนเพื่อให้ทราบ ยังบันทึกได้)') + '</h3></div><ul>' +
      warnings.map(function (warning) { return '<li>' + esc(warning) + '</li>'; }).join('') + '</ul></div>';
  }

  function updateWarningsPanel(background) {
    var host = $('warnings');
    if (!host) return;
    drawRoot(host, function () { host.innerHTML = warningsHtml(); }, background);
  }

  function renderProfileView() {
    var v = editorView();
    var hasDraft = !!(v && (App.profile || v.pendingTemplate || (Array.isArray(v.picker) && v.picker.length)));
    var select;
    if (!hasDraft) {
      select = '<select id="profileSelect" aria-label="' + esc(legacyT('Choose a profile', 'เลือกโปรไฟล์')) + '" disabled><option>' +
        esc(legacyT('Loading the profile list…', 'กำลังโหลดรายการโปรไฟล์…')) + '</option></select>';
    } else {
      var profiles = profileChoices(v);
      var currentId = v ? v.profileId : (App.profile && App.profile.id);
      // Guard 11.2: E (and any state without an open record) shows no record
      // selected. Without a no-selection entry the browser marks the first row
      // selected and choosing that row again fires no change event.
      var placeholder = !currentId;
      select = '<select id="profileSelect" aria-label="' + esc(legacyT('Choose a profile', 'เลือกโปรไฟล์')) + '">' +
        (placeholder ? '<option value="" selected>' + esc(legacyT('No profile selected', 'ยังไม่ได้เลือกโปรไฟล์')) + '</option>' : '') +
        profiles.map(function (p) {
          var suffix = '';
          var active = !!(v && v.selection.known && v.selection.activeId === p.id);
          if (active) suffix += legacyT(' ? active', ' · ใช้งานอยู่');
          if (p.unsaved) suffix += legacyT(' ? unsaved', ' · ยังไม่บันทึก');
          return '<option value="' + esc(p.id) + '"' + (p.id === currentId ? ' selected' : '') + '>' +
            esc(p.label + suffix) + '</option>';
        }).join('') + '</select>';
    }

    var warnings = warningsHtml();
    // A fresh isolated data directory has no options file yet. Show that as a
    // gentle setup hint, not a red error warning.
    var optionsHint = App.state && App.state.optionsError
      ? '<div class="alert info" role="status" data-options-setup-hint><strong>' +
        esc(legacyT('Setup hint', 'คำแนะนำการตั้งค่า')) + '</strong> ' +
        esc(App.state.optionsError) + '</div>' : '';
    var departments = App.profile ? visibleDepartments() : [];
    var cards = departments.length
      ? departments.map(function (dept) {
        return global.OrcaDepartmentCard.render(App, dept.key);
      }).join('')
      : '<div class="card"><p class="empty">' + legacyT('No departments shown yet - add or show one in the -Departments- tab.', 'ยังไม่มีแผนกที่แสดงอยู่ — เพิ่มหรือเปิดแผนกได้ในแท็บ “แผนก”') + '</p></div>';

    return '<div id="profileBar" class="card">' +
      '<h2 id="profileEditorTitle" class="profile-editor-title" tabindex="-1">' +
      esc(App.profile && App.profile.name ? App.profile.name : legacyT('Profile editor', 'แก้ไขโปรไฟล์')) + '</h2>' +
      '<div class="profile-toolbar">' +
      '<label class="field grow"><span>' + legacyT('Profile', 'โปรไฟล์') + '</span>' + select + '</label>' +
      '<button type="button" class="ghost" data-profile="new">+ ' + legacyT('New', 'ใหม่') + '</button>' +
      '<button type="button" class="ghost" data-profile="copy">' + legacyT('Duplicate', 'ทำสำเนา') + '</button>' +
      '<button type="button" class="ghost" data-profile="rename">' + legacyT('Rename', 'เปลี่ยนชื่อ') + '</button>' +
      '<button type="button" class="danger quiet" data-profile="delete">' + legacyT('Delete', 'ลบ') + '</button>' +
      '</div>' +
      '<div class="row-actions" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' +
      '<button type="button" class="ghost" data-profile="activate">? ' + legacyT('Use this profile', 'ใช้โปรไฟล์นี้') + '</button>' +
      '<button type="button" class="primary" data-profile="save">' + legacyT('Save profile', 'บันทึกโปรไฟล์') + '</button>' +
      '</div>' +
      actionNoticeHtml(v) +
      '<div id="profileSaveError" class="form-error hidden" role="alert"></div>' +
      editorNoticeHtml(v) +
      '<div id="dirtyFlag" class="dirty-flag hidden"><span class="dot" aria-hidden="true"></span>' +
      '<span>' + legacyT('You have unsaved changes', 'มีการแก้ไขที่ยังไม่บันทึก') + '</span><span class="spacer"></span>' +
      '<button type="button" class="ghost small" data-profile="revert">' + legacyT('Discard changes', 'ทิ้งการแก้ไข') + '</button></div>' +
      '</div>' +
      optionsHint +
      '<div id="warnings" class="warnings">' + warnings + '</div>' +
      '<div id="deptList" class="dept-list">' + cards + '</div>';
  }

  function profileChoices(v) {
    var list = [];
    var seen = {};
    if (v) {
      v.picker.forEach(function (entry) {
        if (!entry || !entry.id) return;
        seen[entry.id] = true;
        var record = (v.records || []).filter(function (item) { return item.profileId === entry.id; })[0];
        list.push({
          id: entry.id,
          label: (App.profile && App.profile.id === entry.id && App.profile.name)
            ? App.profile.name
            : (entry.label || entry.id),
          unsaved: !!(record && (record.baseState === 'N' || record.dirty))
        });
      });
    }
    if (App.profile && App.profile.id && !seen[App.profile.id]) {
      list.unshift({ id: App.profile.id, label: App.profile.name || App.profile.id, unsaved: !!(v && v.status.unsaved) });
    }
    return list;
  }

  function actionNoticeHtml(v) {
    var override = App.editorMessageOverridesLast && App.editorMessage
      && (!App.editorMessageKey || !v || App.editorMessageKey === v.key);
    var message = override ? App.editorMessage : ((v && v.lastMessage && v.lastMessage.text) ? v.lastMessage : App.editorMessage);
    if (!message) return '';
    var text = message.id ? editorMessage(message.id) : message.text;
    if (!text) return '';
    return '<p id="profileActionNotice" class="alert ' + esc(editorKind(message.id)) + '" role="status">' +
      esc(text) + '</p>';
  }

  function bindProfileBar() {
    var bar = $('profileBar');
    if (!bar) return;
    bar.onchange = function (event) {
      if (event.target && event.target.id === 'profileSelect') {
        switchProfile(event.target.value);
      }
    };
    bar.onclick = function (event) {
      var button = event.target.closest('button[data-profile]');
      if (!button) return;
      var action = button.getAttribute('data-profile');
      if (refuseWhileFormModal()) return;
      if (action === 'new') newProfile();
      else if (action === 'copy') copyProfile();
      else if (action === 'rename') renameProfile();
      else if (action === 'delete') deleteProfile();
      else if (action === 'activate') activateProfile();
      else if (action === 'save') saveProfile().catch(function () { /* handled by the notice */ });
      else if (action === 'load-latest') dispatchEditor({ type: 'loadLatest' }, { direct: true });
      else if (action === 'keep-draft') dispatchEditor({ type: 'keep' }, { direct: true });
      else if (action === 'back-to-comparison') dispatchEditor({ type: 'back' }, { direct: true });
      else if (action === 'review-save') dispatchEditor({ type: 'reviewedAction', action: 'Save' }, { direct: true });
      else if (action === 'review-activate') dispatchEditor({ type: 'reviewedAction', action: 'Activate' }, { direct: true });
      else if (action === 'review-delete') dispatchEditor({ type: 'reviewedAction', action: 'Delete' }, { direct: true });
      else if (action === 'revert') dispatchEditor({ type: 'discardPress' }, { direct: true });
    };
  }

  function findDeptCard(host, key) {
    var cards = host.querySelectorAll('[data-dept-card]');
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].getAttribute('data-dept-card') === key) return cards[i];
    }
    return null;
  }

  App.renderDepartmentCard = function (key, background, focus) {
    var host = document.getElementById('deptList');
    var card = host ? findDeptCard(host, key) : null;
    if (!card) return;
    drawRoot(card, function () {
      var liveHost = document.getElementById('deptList');
      var target = liveHost ? findDeptCard(liveHost, key) : null;
      if (!target) return;
      target.outerHTML = global.OrcaDepartmentCard.render(App, key);
      if (!focus) return;
      var next = findDeptCard(liveHost, key);
      var field = next ? next.querySelector('[data-choice-list="' + focus.list + '"] .choice-row[data-index="' + focus.index + '"] [data-field="' + focus.field + '"]') : null;
      if (field && !field.disabled && typeof field.focus === 'function') field.focus({ preventScroll: true });
    }, background);
  };

  function updateDirtyBar() {
    var el = $('dirtyFlag');
    if (el) el.classList.toggle('hidden', !editorDirty());
  }

  // Finding 6: while a Delete for this record is sent, its Rename, department
  // and blocklist controls stay disabled until the write settles. Other
  // records and global settings remain editable.
  function applyDeleteLock(v) {
    if (!v || !v.status || !v.status.deleteLocked) return;
    var rename = document.querySelector('#profileBar [data-profile="rename"]');
    if (rename) rename.disabled = true;
    var scopes = ['#deptList', '#view section[aria-labelledby="blockedTitle"]'];
    scopes.forEach(function (selector) {
      var host = document.querySelector(selector);
      if (!host) return;
      Array.prototype.forEach.call(host.querySelectorAll('button, input, select, textarea'), function (node) {
        node.disabled = true;
      });
    });
  }

  function showProfileSaveError(message) {
    var el = $('profileSaveError');
    if (!el) return false;
    el.textContent = message;
    el.classList.remove('hidden');
    return true;
  }

  function clearProfileSaveError() {
    var el = $('profileSaveError');
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }

  function profileDepartmentLabel(key) {
    var record = (App.deptRecords || []).filter(function (entry) { return entry.key === key; })[0];
    return record && record.label ? record.label : key;
  }

  // Item 283 G2 round 2 (finding 6): the comparison renders the reviewed
  // snapshot against the displayed draft. A picker cache refreshed by a
  // Settings reload never supplies a value or a name the user did not see.
  //
  // G2-SEP fix 1, round 2: a value is rendered exactly, never as a joined
  // "a/b/c" line. The encoding is reversible: backslashes are doubled and every
  // whitespace, control and invisible character has its own escape, so two
  // different input strings can never print the same text. CRLF prints as
  // \r\n, CR as \r and LF as \n (three distinct visible forms), a literal
  // backslash sequence prints its doubled backslash, an empty effort stays
  // empty, and an escape mark can never be confused with the character it
  // names. Callers still pass the result through esc(), so markup is escaped
  // as before.
  function valueText(value) {
    var text = String(value == null ? '' : value);
    var out = '';
    var index = 0;
    var length = text.length;
    var hiddenUnicode = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Z}]/u;
    function codeEscape(code) {
      var hex = code.toString(16);
      return code <= 0xffff ? '\\u' + ('000' + hex).slice(-4) : '\\u{' + hex + '}';
    }
    while (index < length) {
      var ch = text.charAt(index);
      if (ch === '\\') { out += '\\\\'; index += 1; continue; }
      if (ch === ' ') {
        // A single interior space stays a space; every other space run (two or
        // more, or at either end) is escaped so it cannot collapse or be
        // mistaken for anything else.
        var end = index + 1;
        while (end < length && text.charAt(end) === ' ') end += 1;
        var run = end - index;
        if (run === 1 && index > 0 && end < length) out += ' ';
        else out += new Array(run + 1).join('\\s');
        index = end;
        continue;
      }
      if (ch === '\r') {
        if (text.charAt(index + 1) === '\n') { out += '\\r\\n'; index += 2; continue; }
        out += '\\r';
        index += 1;
        continue;
      }
      if (ch === '\n') { out += '\\n'; index += 1; continue; }
      if (ch === '\t') { out += '\\t'; index += 1; continue; }
      var code = text.codePointAt(index);
      if (code >= 0xd800 && code <= 0xdfff) {
        // A lone surrogate would print as the same replacement glyph as any
        // other lone surrogate, so only a well-formed pair stays literal.
        var next = index + 1 < length ? text.charCodeAt(index + 1) : 0;
        var paired = code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
        if (!paired) { out += codeEscape(code); index += 1; continue; }
      }
      var scalar = String.fromCodePoint(code);
      if (scalar !== ' ' && hiddenUnicode.test(scalar)) {
        out += codeEscape(code);
        index += scalar.length;
        continue;
      }
      out += scalar;
      index += scalar.length;
    }
    return out;
  }

  function valueFieldsHtml(fields) {
    return '<dl class="profile-conflict-fields">' + fields.map(function (field) {
      return '<div class="profile-conflict-field"><dt>' + esc(field.label) + '</dt>' +
        '<dd>' + esc(valueText(field.value)) + '</dd></div>';
    }).join('') + '</dl>';
  }

  // A rule has its own labelled fields for the same reason a choice does: the
  // old "provider/model/effort — reason" line printed the same text for two
  // different rules (a "/" inside a provider, model or reason).
  function ruleComparisonFields(rule) {
    return [
      { label: legacyT('Provider', 'ผู้ให้บริการ'), value: String(rule && rule.provider || '*') },
      { label: legacyT('Model', 'โมเดล'), value: String(rule && rule.model || '*') },
      { label: legacyT('Effort', 'effort'), value: String(rule && rule.effort || '') },
      { label: legacyT('Reason', 'เหตุผล'), value: rule && typeof rule.reason === 'string' ? rule.reason : '' }
    ];
  }

  function blocklistRulesHtml(rules) {
    var list = Array.isArray(rules) ? rules : [];
    if (!list.length) {
      return '<p class="profile-conflict-meta">' + esc(legacyT('none', 'ไม่มี')) + '</p>';
    }
    return '<ul class="profile-conflict-rules">' + list.map(function (rule) {
      return '<li>' + valueFieldsHtml(ruleComparisonFields(rule)) + '</li>';
    }).join('') + '</ul>';
  }

  // Compare editable field values, never their joined presentation strings. Rule
  // ids identify records but are not profile content.
  function comparableRules(rules) {
    return (Array.isArray(rules) ? rules : []).map(function (rule) {
      return {
        provider: String(rule && rule.provider || ''),
        model: String(rule && rule.model || '*'),
        effort: String(rule && rule.effort || '*'),
        reason: String(rule && rule.reason || '')
      };
    });
  }

  function comparableDepartment(input) {
    var department = normalizeDepartment(input || {});
    department.blocked = comparableRules(department.blocked);
    return department;
  }

  function departmentValueDifferences(left, right) {
    var leftDepartment = comparableDepartment(left);
    var rightDepartment = comparableDepartment(right);
    var leftRows = departmentComparisonRows(leftDepartment);
    var rightRows = departmentComparisonRows(rightDepartment);
    return leftRows.map(function (row, index) {
      return {
        key: row.key,
        label: row.label,
        left: row.value,
        right: rightRows[index].value,
        leftChoices: row.choices || null,
        rightChoices: rightRows[index].choices || null,
        leftRules: row.key === 'blockedRules' ? leftDepartment.blocked : null,
        rightRules: row.key === 'blockedRules' ? rightDepartment.blocked : null,
        differs: JSON.stringify(row.valueForCompare) !== JSON.stringify(rightRows[index].valueForCompare)
      };
    });
  }

  // This is the single source of truth for both equality sentences and the
  // draft-vs-latest differences displayed below them.
  function profileValueDifferences(left, right) {
    var a = left || {};
    var b = right || {};
    var result = {
      name: String(a.name || '') !== String(b.name || ''),
      blocked: JSON.stringify(comparableRules(a.blocked)) !== JSON.stringify(comparableRules(b.blocked)),
      departments: []
    };
    var keys = {};
    Object.keys(a.departments && typeof a.departments === 'object' ? a.departments : {}).forEach(function (key) { keys[key] = true; });
    Object.keys(b.departments && typeof b.departments === 'object' ? b.departments : {}).forEach(function (key) { keys[key] = true; });
    Object.keys(keys).forEach(function (key) {
      var fields = departmentValueDifferences(
        a.departments && a.departments[key] || {},
        b.departments && b.departments[key] || {}
      );
      var changed = fields.filter(function (field) { return field.differs; });
      if (changed.length) result.departments.push({ key: key, fields: changed });
    });
    return result;
  }

  function hasProfileValueDifferences(differences) {
    return differences.name || differences.blocked || differences.departments.length > 0;
  }

  // G2-SEP: a choice is shown as separate labelled fields and a list as
  // separate items. There is no compact "/"-joined line at all: it printed
  // `claude/agent/model/opus/high` for two different tuples, in EN and TH.
  // Equality uses the exact provider/agent/model/effort tuple (valueForCompare).
  function choiceComparisonFields(choice) {
    var value = normalizeChoice(choice);
    return [
      { label: legacyT('Provider', 'ผู้ให้บริการ'), value: value.provider },
      { label: legacyT('Agent', 'เอเจนต์'), value: value.agent },
      { label: legacyT('Model', 'โมเดล'), value: value.model },
      { label: legacyT('Effort', 'effort'), value: value.effort }
    ];
  }

  function choiceFieldsHtml(choice) {
    return valueFieldsHtml(choiceComparisonFields(choice));
  }

  function choiceListHtml(list) {
    var choices = Array.isArray(list) ? list : [];
    if (!choices.length) return '<p class="profile-conflict-meta">' + esc(legacyT('none', 'ไม่มี')) + '</p>';
    return '<ol class="profile-conflict-choices">' + choices.map(function (choice) {
      return '<li>' + choiceFieldsHtml(choice) + '</li>';
    }).join('') + '</ol>';
  }

  function onOffText(on) {
    return on ? legacyT('on', 'เปิด') : legacyT('off', 'ปิด');
  }

  function choiceComparisonRow(label, list) {
    var choices = Array.isArray(list) ? list : [];
    return { label: label, choices: choices, value: '', valueForCompare: choices.map(normalizeChoice) };
  }

  // Every normalized department field is compared, not a count summary, so two
  // different departments can never render as identical values. Choice rows
  // keep their list so the renderer can show labelled fields and separate
  // lists; G2-SEP.
  function departmentComparisonRows(input) {
    var dept = normalizeDepartment(input || {});
    var escalation = dept.escalation;
    return [
      choiceComparisonRow(legacyT('Workers', 'คนทำ'), dept.workers),
      { label: legacyT('Reviewers enabled', 'เปิดใช้ผู้ตรวจสอบ'), value: onOffText(dept.reviewersEnabled), valueForCompare: dept.reviewersEnabled },
      choiceComparisonRow(legacyT('Reviewers', 'คนตรวจ'), dept.reviewers),
      { label: legacyT('Escalation', 'การยกระดับ'), value: onOffText(escalation.enabled), valueForCompare: escalation.enabled },
      { label: legacyT('Rounds before escalating', 'จำนวนรอบก่อนยกระดับ'), value: String(escalation.failThreshold), valueForCompare: escalation.failThreshold },
      {
        label: legacyT('Escalation strategy', 'กลยุทธ์ยกระดับ'),
        value: escalation.strategy === 'fallback_list'
          ? legacyT('use the fallback worker list', 'ใช้รายการคนทำสำรอง')
          : legacyT('raise effort', 'เพิ่ม effort'),
        valueForCompare: escalation.strategy
      },
      {
        label: legacyT('Effective escalation strategy', 'กลยุทธ์ยกระดับที่ใช้จริง'),
        value: escalation.effectiveStrategy === 'fallback_list'
          ? legacyT('use the fallback worker list', 'ใช้รายการคนทำสำรอง')
          : legacyT('raise effort', 'เพิ่ม effort'),
        valueForCompare: escalation.effectiveStrategy
      },
      { label: legacyT('Maximum effort', 'effort สูงสุด'), value: escalation.maxEffort, valueForCompare: escalation.maxEffort },
      {
        label: legacyT('Return to design on failure', 'ส่งกลับแก้แบบเมื่อพลาด'),
        value: onOffText(escalation.returnToDesignOnFailure),
        valueForCompare: escalation.returnToDesignOnFailure
      },
      choiceComparisonRow(legacyT('Escalation workers', 'คนทำเมื่อยกระดับ'), escalation.escalationWorkers),
      { label: legacyT('Coordinator decides', 'ผู้ประสานตัดสินเอง'), value: onOffText(dept.coordinatorFallback), valueForCompare: dept.coordinatorFallback },
      { label: legacyT('Swarm', 'สวอม'), value: onOffText(dept.swarm.enabled), valueForCompare: dept.swarm.enabled },
      { label: legacyT('Maximum parallel workers', 'จำนวนขนานสูงสุด'), value: String(dept.swarm.maxWorkers), valueForCompare: dept.swarm.maxWorkers },
      {
        label: legacyT('Swarm quota guard', 'เกณฑ์กันโควตาสวอม'),
        value: String(dept.swarm.quotaGuardMinRemainingPercent) + '%',
        valueForCompare: dept.swarm.quotaGuardMinRemainingPercent
      },
      { label: legacyT('Auto-pick', 'เลือกอัตโนมัติ'), value: onOffText(dept.autoPick.enabled), valueForCompare: dept.autoPick.enabled },
      // The rules row is rendered as labelled rule fields (leftRules/rightRules),
      // never as one joined string.
      { key: 'blockedRules', label: legacyT('Blocked rules', 'กฎที่ห้ามใช้'), value: '', valueForCompare: comparableRules(dept.blocked) }
    ];
  }

  function departmentRulesHtml(rules) {
    var list = Array.isArray(rules) ? rules : [];
    if (!list.length) return '<p class="profile-conflict-meta">' + esc(legacyT('none', 'ไม่มี')) + '</p>';
    return '<ul class="profile-conflict-rules">' + list.map(function (rule) {
      return '<li>' + valueFieldsHtml(ruleComparisonFields(rule)) + '</li>';
    }).join('') + '</ul>';
  }

  function departmentComparisonHtml(label, differences) {
    var changed = differences.filter(function (field) { return field.differs; }).map(function (field) {
      if (field.key === 'blockedRules') {
        return '<li><dl class="profile-conflict-fields"><div class="profile-conflict-field"><dt>' +
          esc(field.label) + '</dt></div></dl>' +
          '<p class="profile-conflict-subhead">' + esc(legacyT('Your draft', 'ฉบับร่างของคุณ')) + '</p>' +
          departmentRulesHtml(field.leftRules) +
          '<p class="profile-conflict-subhead">' + esc(legacyT('Latest', 'ค่าล่าสุด')) + '</p>' +
          departmentRulesHtml(field.rightRules) + '</li>';
      }
      if (field.leftChoices) {
        return '<li><dl class="profile-conflict-fields"><div class="profile-conflict-field"><dt>' +
          esc(field.label) + '</dt></div></dl>' +
          '<p class="profile-conflict-subhead">' + esc(legacyT('Your draft', 'ฉบับร่างของคุณ')) + '</p>' +
          choiceListHtml(field.leftChoices) +
          '<p class="profile-conflict-subhead">' + esc(legacyT('Latest', 'ค่าล่าสุด')) + '</p>' +
          choiceListHtml(field.rightChoices) + '</li>';
      }
      // Scalar rows keep their short inline sentence; the G2-SEP change is
      // scoped to choices and lists, whose parts are shown as labelled fields.
      return '<li>' + esc(field.label) + ': ' +
        esc(legacyT('your draft ', 'ฉบับร่างของคุณ ')) + esc(field.left) +
        ' · ' + esc(legacyT('latest ', 'ค่าล่าสุด ')) + esc(field.right) + '</li>';
    });
    return '<div class="profile-conflict-dept">' +
      '<dl class="profile-conflict-fields profile-conflict-department-name">' +
      '<div class="profile-conflict-field"><dt>' + esc(legacyT('Department', 'แผนก')) + '</dt>' +
      '<dd>' + esc(valueText(label)) + '</dd></div></dl>' +
      '<ul>' + changed.join('') + '</ul></div>';
  }
  // Names travel with the same snapshot as the values they name: the inspected
  // read for the latest selection, the click-time snapshot for the acted one.
  function snapshotNames(profiles, active) {
    var names = {};
    (Array.isArray(profiles) ? profiles : []).forEach(function (profile) {
      if (!profile || !profile.id) return;
      if (typeof profile.name === 'string' && profile.name) names[profile.id] = profile.name;
    });
    if (active && active.id && typeof active.name === 'string' && active.name && !names[active.id]) {
      names[active.id] = active.name;
    }
    return names;
  }

  // G2-SEP fix 2: a missing selection has its own labelled value, and changed
  // before/latest names occupy separate labelled fields. A real name always
  // goes through valueText, so a profile named none / ไม่มี remains a name.
  function selectionNameText(id, label, names) {
    if (!id) return '';
    var name = label || (names && names[id]) || id;
    return valueText(name);
  }

  function selectionComparisonHtml(attempted, inspected, names) {
    var before = attempted || { known: false, activeId: null, activeLabel: null, revision: null };
    var after = inspected || { known: false, activeId: null, activeLabel: null, revision: null };
    if (!before.known || !after.known) {
      return '<p class="profile-conflict-meta">' + esc(editorMessage('SELECTION_UNKNOWN_LABEL')) + '</p>';
    }
    if (before.activeId !== after.activeId) {
      return '<p class="profile-conflict-diff">' + esc(legacyT(
        'The active profile selection changed.', 'การเลือกโปรไฟล์ที่ใช้งานเปลี่ยนไป'
      )) + '</p>' + valueFieldsHtml([
        { label: legacyT('Selection when you acted', 'การเลือกเมื่อตอนทำรายการ'), value: before.activeId ? '“' + (before.activeLabel || (names && names[before.activeId]) || before.activeId) + '”' : legacyT('No profile selected', 'ยังไม่ได้เลือกโปรไฟล์') },
        { label: legacyT('Latest selection', 'การเลือกล่าสุด'), value: after.activeId ? '“' + (after.activeLabel || (names && names[after.activeId]) || after.activeId) + '”' : legacyT('No active profile', 'ไม่มีโปรไฟล์ที่ใช้งาน') }
      ]);
    }
    if (before.revision === after.revision) {
      return '<p class="profile-conflict-meta">' + esc(legacyT(
        'The active profile selection is unchanged.',
        'การเลือกโปรไฟล์ที่ใช้งานไม่เปลี่ยน'
      )) + '</p>';
    }
    if (after.activeId) {
      return '<p class="profile-conflict-meta">' + esc(editorMessage('VERSION_CHANGED_SELECTION', {
        selection: selectionNameText(after.activeId, after.activeLabel, names)
      })) + '</p>';
    }
    return '<p class="profile-conflict-meta">' + esc(editorMessage('VERSION_CHANGED_NO_SELECTION')) + '</p>';
  }

  function profileComparisonHtml(draft, latest, conflict) {
    var rows = [];
    var differences = profileValueDifferences(draft, latest);
    var contentDifferences = (differences.name ? 1 : 0) + (differences.blocked ? 1 : 0) + differences.departments.length;
    rows.push('<p class="profile-conflict-meta">' +
      esc(legacyT('Latest saved on the server: ', 'ค่าล่าสุดที่บันทึกบนเซิร์ฟเวอร์: ')) +
      '<strong>' + esc(valueText(latest.name)) + '</strong>' +
      (latest.savedAt ? ' · ' + esc(App.formatRelative(latest.savedAt)) : '') + '</p>');
    rows.push('<p class="profile-conflict-meta">' +
      esc(legacyT('Your draft: ', 'ฉบับร่างของคุณ: ')) +
      '<strong>' + esc(valueText(draft && draft.name || '')) + '</strong></p>');
    if (differences.name) {
      rows.push('<p class="profile-conflict-diff">' + esc(legacyT(
        'The name is different. Overwriting will replace the latest name with your draft name.',
        'ชื่อแตกต่างกัน การเขียนทับจะแทนที่ชื่อล่าสุดด้วยชื่อในฉบับร่างของคุณ'
      )) + '</p>');
    }
    if (differences.blocked) {
      var draftBlocks = draft && Array.isArray(draft.blocked) ? draft.blocked : [];
      var latestBlocks = Array.isArray(latest.blocked) ? latest.blocked : [];
      rows.push('<div class="profile-conflict-diff"><p>' + esc(legacyT(
        'The blocklist differs. Every rule of both snapshots:',
        'รายการบล็อกแตกต่างกัน กฎทั้งหมดของทั้งสองฉบับ:'
      )) + '</p>' +
        '<p class="profile-conflict-subhead">' + esc(legacyT('Your draft', 'ฉบับร่างของคุณ')) + '</p>' +
        blocklistRulesHtml(draftBlocks) +
        '<p class="profile-conflict-subhead">' + esc(legacyT('Latest', 'ค่าล่าสุด')) + '</p>' +
        blocklistRulesHtml(latestBlocks) + '</div>');
    }
    differences.departments.forEach(function (department) {
      rows.push('<div class="profile-conflict-diff">' + esc(legacyT(
        'This department differs:',
        'แผนกนี้แตกต่างกัน:'
      )) + departmentComparisonHtml(profileDepartmentLabel(department.key), department.fields) + '</div>');
    });
    if (conflict && (conflict.kind === 'activate' || conflict.kind === 'delete' || conflict.kind === 'selection')) {
      var inspectedNames = conflict.reviewed && conflict.reviewed.names ? conflict.reviewed.names : null;
      var acted = conflict.action ? {
        known: conflict.attemptedKnown !== false,
        activeId: conflict.action.activeId,
        activeLabel: conflict.action.activeName,
        revision: conflict.action.activeRevision
      } : null;
      var reviewed = conflict.reviewed ? {
        known: conflict.inspectedKnown !== false,
        activeId: conflict.reviewed.activeId,
        activeLabel: conflict.reviewed.activeLabel,
        revision: conflict.reviewed.activeRevision
      } : {
        known: conflict.inspectedKnown !== false,
        activeId: conflict.latestActiveId,
        revision: conflict.latestActiveRevision
      };
      rows.push(selectionComparisonHtml(acted, reviewed, inspectedNames));
    }
    if (!contentDifferences) {
      rows.push('<p class="profile-conflict-diff">' + esc(legacyT(
        'The latest profile values match your draft.',
        'ค่าโปรไฟล์ล่าสุดตรงกับฉบับร่างของคุณ'
      )) + '</p>');
    }
    return { html: rows.join(''), contentDifferences: contentDifferences };
  }

  function conflictOverwriteLabel(kind) {
    if (kind === 'activate') return legacyT('Activate this profile over the latest version', 'เปิดใช้งานโปรไฟล์นี้ทับค่าล่าสุด');
    if (kind === 'delete') return legacyT('Delete this profile with the latest version', 'ลบโปรไฟล์นี้ด้วยค่าล่าสุด');
    return legacyT('Save my draft over the latest version', 'บันทึกฉบับร่างทับค่าล่าสุด');
  }

  function noticeSelectionLabel(v, selection) {
    // Section 4 equality table: Unknown is never called none, changed or
    // unchanged. Only a known empty selection is SELECTION_NONE.
    if (!selection || !selection.known) return editorMessage('SELECTION_UNKNOWN_LABEL');
    if (selection.activeLabel) return selection.activeLabel;
    if (v && v.picker) {
      var entry = v.picker.filter(function (item) { return item.id === selection.activeId; })[0];
      if (entry && entry.label) return entry.label;
    }
    if (selection.activeId) return selection.activeId;
    return editorMessage('SELECTION_NONE');
  }

  function noticeNameMap(v, notice) {
    var names = {};
    if (v && v.picker) {
      v.picker.forEach(function (entry) {
        if (entry && entry.id) names[entry.id] = entry.label || entry.id;
      });
    }
    if (notice && notice.inspected) {
      if (notice.inspected.target && notice.inspected.target.profile) {
        names[notice.inspected.target.profile.id] = notice.inspected.target.label || notice.inspected.target.profile.name;
      }
      if (notice.inspected.selection && notice.inspected.selection.activeId) {
        names[notice.inspected.selection.activeId] = notice.inspected.selection.activeLabel
          || names[notice.inspected.selection.activeId] || notice.inspected.selection.activeId;
      }
    }
    return names;
  }

  function noticeComparisonHtml(v, notice) {
    var inspected = notice.inspected;
    if (!inspected) return '';
    var selection = inspected.selection || { known: false, activeId: null, activeLabel: null, revision: null };
    if (!inspected.target || !inspected.target.present) {
      var absentText = v.baseState === 'N' ? editorMessage('STAGED_ABSENT') : editorMessage('GONE_HINT');
      var attempted = notice.attempted && notice.attempted.selection
        ? notice.attempted.selection
        : { known: false, activeId: null, activeLabel: null, revision: null };
      var observedSelectionComparison = notice.operation === 'Activate' || notice.operation === 'Delete'
        ? selectionComparisonHtml(attempted, selection, noticeNameMap(v, notice))
        : '';
      return '<p class="profile-conflict-meta">' + esc(absentText) + '</p>' +
        observedSelectionComparison +
        '<p class="profile-conflict-meta">' + esc(editorMessage('DELETE_SELECTION', {
          selection: valueText(noticeSelectionLabel(v, selection))
        })) + '</p>';
    }
    var latest = normalizeProfile(inspected.target.profile);
    var latestRevision = inspected.target.revision;
    var draft = v.draft || (v.base ? v.base.profile : null);
    var names = noticeNameMap(v, notice);
    var attempted = notice.attempted || {};
    var attemptedSelection = attempted.selection || { known: false, activeId: null, activeLabel: null, revision: null };
    var compatibility = {
      kind: notice.operation === 'Activate' ? 'activate' : notice.operation === 'Delete' ? 'delete' : 'save',
      attemptedKnown: !!attemptedSelection.known,
      inspectedKnown: !!selection.known,
      action: {
        activeId: attemptedSelection.known ? attemptedSelection.activeId : null,
        activeRevision: attemptedSelection.known ? attemptedSelection.revision : null,
        // G2-SEP fix 2: only a real id supplies a name; a missing selection is
        // rendered by selectionComparisonHtml's own sentence, never as a word a
        // profile could be named.
        activeName: attemptedSelection.known && attemptedSelection.activeId
          ? noticeSelectionLabel(v, attemptedSelection) : null,
        names: names
      },
      reviewed: {
        profile: latest,
        activeId: selection.known ? selection.activeId : null,
        activeRevision: selection.known ? selection.revision : null,
        names: names
      },
      latest: latest,
      latestActiveId: selection.known ? selection.activeId : null,
      latestActiveRevision: selection.known ? selection.revision : null
    };
    var comparison = profileComparisonHtml(draft, latest, compatibility);
    var html = comparison.html;
    if (notice.operation === 'Activate' || notice.operation === 'Delete') {
      html += '<p class="profile-conflict-meta">' + esc(editorMessage('DELETE_SELECTION', {
        selection: valueText(noticeSelectionLabel(v, selection))
      })) + '</p>';
    }
    // Amendment 5 / section 4: compare the old saved base with the latest saved
    // profile, independently of the draft. A dirty draft never hides this.
    var base = v.base;
    if (base && base.profile && base.revision !== latestRevision
      && !hasProfileValueDifferences(profileValueDifferences(base.profile, latest))) {
      html += '<p class="profile-conflict-meta">' + esc(editorMessage('VERSION_CHANGED_PROFILE')) + '</p>';
    }
    return html;
  }

  function editorNoticeHtml(v) {
    if (!v) return '';
    var notice = v.notice;
    var unknownHint = '';
    if (v.selection.known === false && v.baseState !== 'E') {
      unknownHint = '<div class="alert warn" role="status"><p>' + esc(editorMessage('SELECTION_UNKNOWN')) + '</p>' +
        '<div class="profile-conflict-actions"><button type="button" class="primary" data-profile="load-latest">' +
        esc(editorMessage('LOAD')) + '</button></div></div>';
    }
    if (!notice || notice.kind === 'I') return unknownHint;
    var resultText = notice.resultText || '';
    var statusText = notice.statusText || '';
    var body = '<p>' + esc(resultText || statusText) + '</p>';
    if (resultText && statusText && resultText !== statusText) {
      body += '<p class="profile-conflict-meta">' + esc(statusText) + '</p>';
    }
    var details = '';
    if (notice.kind === 'Q') {
      details = '<p class="profile-conflict-meta">' + esc(editorMessage('CHECKING')) + '</p>';
    } else if (notice.kind === 'F') {
      details = '<p class="profile-conflict-meta">' + esc(editorMessage('CHECK_FAILED')) + '</p>';
    } else {
      details = '<div class="profile-conflict-details">' + noticeComparisonHtml(v, notice) + '</div>';
    }
    var actions = [];
    if (notice.actions.load) {
      actions.push('<button type="button" class="primary" data-profile="load-latest">' + esc(editorMessage('LOAD')) + '</button>');
    }
    if (notice.actions.keep) {
      actions.push('<button type="button" class="ghost" data-profile="keep-draft">' + esc(editorMessage('KEEP')) + '</button>');
    }
    if (notice.actions.back) {
      actions.push('<button type="button" class="ghost" data-profile="back-to-comparison">' + esc(editorMessage('BACK')) + '</button>');
    }
    if (notice.actions.reviewSave) {
      actions.push('<button type="button" class="primary" data-profile="review-save">' + esc(editorMessage('REVIEW_SAVE')) + '</button>');
    }
    if (notice.actions.reviewActivate) {
      actions.push('<button type="button" class="primary" data-profile="review-activate">' + esc(editorMessage('REVIEW_ACTIVATE')) + '</button>');
    }
    if (notice.actions.reviewDelete) {
      actions.push('<button type="button" class="danger" data-profile="review-delete">' + esc(editorMessage('REVIEW_DELETE')) + '</button>');
    }
    var actionHtml = actions.length ? '<div class="profile-conflict-actions">' + actions.join('') + '</div>' : '';
    var hintHtml = (notice.kind === 'R' || notice.kind === 'K')
      ? '<p class="profile-conflict-hint">' + esc(statusText || editorMessage('REVIEW_READY')) + '</p>' : '';
    return '<div id="profileConflict" class="alert warn profile-conflict" role="alert" aria-live="assertive">' +
      '<h3 id="profileNoticeHeading" class="profile-conflict-title" tabindex="-1">' +
      esc(editorMessage('REVIEW_READY')) + '</h3>' +
      body + details + actionHtml + hintHtml +
      '</div>' + unknownHint;
  }

  function refreshEditorNotice(background) {
    var host = document.getElementById('profileConflict');
    var html = editorNoticeHtml(editorView());
    if (host) {
      drawRoot(host, function () {
        var live = document.getElementById('profileConflict');
        if (!live) return;
        var next = editorNoticeHtml(editorView());
        if (next) live.outerHTML = next;
        else if (live.parentNode) live.parentNode.removeChild(live);
      }, background);
      return;
    }
    if (!html) {
      var hint = document.getElementById('profileSelectionHint');
      if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
    }
  }

  // ---------------------------------------------------------------- profile actions
  function cancelFormModals() {
    if (typeof App.closeFormModals === 'function') App.closeFormModals();
  }

  // Finding 2 / guard 2.2: a form-owned Rename or department-rule dialog blocks
  // every profile button and picker choice in the adapter, before the target
  // check and before N/D SAVE_FIRST. No request, no new dialog, no reducer
  // event; focus stays inside the form dialog.
  function refuseWhileFormModal() {
    if (!App.formModalOpen || !App.formModalOpen()) return false;
    App.toast(editorMessage('BUSY'), 'warn');
    (App.modalRegistry || []).slice().reverse().forEach(function (entry) {
      if (entry && entry.form && typeof entry.focus === 'function') entry.focus();
    });
    return true;
  }

  function closeAllEditorDialogs() {
    Object.keys(App.editorDialogs || {}).forEach(function (id) {
      var entry = App.editorDialogs[id];
      delete App.editorDialogs[id];
      if (entry && entry.close) entry.close();
    });
  }

  function switchProfile(id) {
    if (refuseWhileFormModal()) {
      App.renderView(false);
      return;
    }
    var v = editorView();
    if (!v || !id) return;
    var entry = (v.picker || []).filter(function (item) { return item.id === id; })[0];
    var event = { type: 'switchBack', profileId: id };
    if (entry) {
      event.profile = entry.profile;
      event.revision = entry.revision;
    } else if (App.profile && App.profile.id === id) {
      event.profile = App.profile;
      event.revision = App.profile.revision || null;
    }
    App.ui.collapsedDepts = {};
    App.ui.advancedDepts = {};
    clearAutopickPreviewState();
    dispatchEditor(event, { direct: true });
  }

  function newProfile() {
    if (refuseWhileFormModal()) return;
    dispatchEditor({ type: 'new' }, { direct: true });
  }

  function copyProfile() {
    if (refuseWhileFormModal()) return;
    dispatchEditor({ type: 'duplicate' }, { direct: true });
  }

  function renameProfile() {
    if (refuseWhileFormModal()) return;
    if (!App.profile) return;
    App.prompt({
      title: legacyT('Rename profile', 'เปลี่ยนชื่อโปรไฟล์'),
      label: legacyT('New name', 'ชื่อใหม่'),
      value: App.profile.name,
      confirmLabel: legacyT('Save name', 'บันทึกชื่อ'),
      form: true
    }).then(function (name) {
      if (name == null || !App.profile) return;
      App.profile.name = name;
      App.touch();
      renderAll(false);
    });
  }

  function deleteProfile() {
    if (refuseWhileFormModal()) return;
    if (!App.profile) return;
    dispatchEditor({ type: 'delete' }, { direct: true });
  }

  function activateProfile() {
    if (refuseWhileFormModal()) return;
    dispatchEditor({ type: 'activate' }, { direct: true });
  }

  function saveProfile(silent) {
    if (refuseWhileFormModal()) return Promise.resolve(null);
    var draft = clone(App.profile);
    if (!draft) return Promise.resolve(null);
    var invalid = global.OrcaChoiceList && global.OrcaChoiceList.invalidProfileChoice
      ? global.OrcaChoiceList.invalidProfileChoice(App.options || (App.state && App.state.options) || {}, draft)
      : null;
    if (invalid) {
      var message = legacyT('Choose a provider, agent, and model from the current list before saving.', 'กรุณาเลือกค่าย agent และโมเดลจากรายการปัจจุบันก่อนบันทึก');
      var shown = showProfileSaveError(message);
      if (!shown) App.toast(message, 'danger');
      return Promise.reject(new Error(message));
    }
    clearProfileSaveError();
    dispatchEditor({ type: 'save' }, { direct: true });
    return Promise.resolve(null);
  }

  function revertProfile() {
    if (refuseWhileFormModal()) return;
    if (!App.profile) return;
    dispatchEditor({ type: 'discardPress' }, { direct: true });
  }

  App.touch = function () {
    if (!App.profile) return;
    var v = editorView();
    if (!v || !v.profileId) return;
    clearAutopickPreviewState();
    dispatchEditor({ type: 'edit', draft: clone(App.profile) }, { quiet: true });
    var after = editorView();
    if (after && after.pendingWrite && after.pendingWrite.operation === 'Delete') {
      renderAll(false);
    } else {
      refreshEditorNotice(false);
    }
    updateDirtyBar();
    scheduleWarnings();
  };

  function scheduleWarnings() {
    if (App.warningsTimer) clearTimeout(App.warningsTimer);
    App.warningsTimer = setTimeout(function () {
      refreshWarnings();
    }, 600);
  }

  async function refreshWarnings() {
    if (!App.profile) return;
    try {
      var response = await App.api('/api/warnings?lang=' + legacyLanguage(), { method: 'POST', body: App.profile });
      var next = Array.isArray(response.warnings) ? response.warnings : [];
      var changed = JSON.stringify(next) !== JSON.stringify(App.warnings);
      App.warnings = next;
      if (changed) {
        updateWarningsPanel();
        if (App.tab === 'profile') {
          var host = document.getElementById('deptList');
          if (host) {
            var cards = host.querySelectorAll('[data-dept-card]');
            Array.prototype.forEach.call(cards, function (card) {
              App.renderDepartmentCard(card.getAttribute('data-dept-card'));
            });
          }
        }
      }
    } catch (error) { /* คำเตือนเป็นแบบไม่บังคับ */ }
  }

  // ---------------------------------------------------------------- global blocked / settings
  App.saveGlobalBlocked = async function (rules) {
    try {
      var response = await App.api('/api/settings', { method: 'POST', body: { globalBlocked: rules } });
      App.state.settings = mergeSettings(response.settings || Object.assign({}, App.state.settings, { globalBlocked: rules }));
      renderAll();
      refreshWarnings();
      App.toast(legacyT('Global blocked rule saved', 'บันทึกรายการห้ามใช้ส่วนกลางแล้ว'), 'ok');
      return true;
    } catch (error) {
      App.toast(localizedApiError(error), 'danger');
      return false;
    }
  };

  App.saveSettings = async function (patch) {
    try {
      var response = await App.api('/api/settings', { method: 'POST', body: patch });
      App.state.settings = mergeSettings(response.settings || Object.assign({}, App.state.settings, patch));
      await App.load();
      App.toast(legacyT('Settings saved', 'บันทึกการตั้งค่าแล้ว'), 'ok');
      return true;
    } catch (error) {
      App.lastApiError = error;
      App.toast(localizedApiError(error), 'danger');
      return false;
    }
  };

  App.saveQuotaPolicy = async function (policy, currentPassword, expectedRevision, expectedRelationRevision) {
    try {
      var response = await App.api('/api/quota-policy', {
        method: 'POST',
        body: {
          operation: 'edit',
          expectedRevision: expectedRevision,
          expectedRelationRevision: expectedRelationRevision == null ? '' : String(expectedRelationRevision),
          policy: policy,
          currentPassword: currentPassword
        }
      });
      if (App.state) {
        App.state.quotaPolicy = Object.assign({}, App.state.quotaPolicy || {}, {
          revision: response.revision,
          relationRevision: response.relationRevision,
          updatedAt: response.updatedAt,
          policy: response.policy,
          derived: response.derived,
          reserveProviders: response.reserveProviders,
          corrupt: false
        });
      }
      App.toast(legacyT('Quota policy saved', 'บันทึกนโยบายโควตาแล้ว'), 'ok');
      App.lastApiError = null;
      App.renderView();
      return true;
    } catch (error) {
      App.lastApiError = error;
      var data = error && error.data;
      if (data && data.field && (data.code === 'INVALID_POLICY' || data.code === 'INVALID_INPUT')) {
        App.toast(quotaPolicyErrorMessage(data), 'danger');
      } else if (data && data.code === 'QUOTA_POLICY_LOCK_UNAVAILABLE') {
        App.toast(localizedApiError(error), 'danger', { sticky: true });
      } else {
        App.toast(localizedApiError(error), 'danger');
      }
      return false;
    }
  };

  App.saveDesktopSettings = async function (patch) {
    var desktop = Object.assign({}, App.desktopSettings(), patch);
    if (App.isDesktop() && patch && typeof patch.autoStart === 'boolean') {
      try {
        var actual = await App.desktopInvoke('desktop_autostart_set', { enabled: patch.autoStart });
        if (typeof actual === 'boolean') desktop.autoStart = actual;
      } catch (error) {
        var detail = localizedApiError(error) || String(error || '');
        syncDesktopCheckbox();
        App.toast('ปรับการเปิดอัตโนมัติพร้อม Windows ไม่สำเร็จ' + (detail ? ': ' + detail : ''), 'danger');
        App.renderView();
        return;
      }
    }
    try {
      var response = await App.api('/api/settings', { method: 'POST', body: { desktop: desktop } });
      if (response.settings) App.state.settings = mergeSettings(response.settings);
      else App.state.settings.desktop = desktop;
      syncDesktopCheckbox();
      App.toast('บันทึกการตั้งค่าโปรแกรมแล้ว', 'ok');
    } catch (error) {
      syncDesktopCheckbox();
      App.toast(localizedApiError(error), 'danger');
      App.renderView();
    }
  };

  App.saveDepartmentsConfig = async function (patch) {
    var current = App.departmentsConfig();
    var next = {
      version: number(current.version, 1),
      hidden: patch.hidden !== undefined ? patch.hidden : current.hidden,
      overrides: patch.overrides !== undefined ? patch.overrides : current.overrides,
      custom: patch.custom !== undefined ? patch.custom : current.custom,
      discoveredBotsCache: current.discoveredBotsCache || null
    };
    App.config = makeDepartmentsConfig(next);
    try {
      // สัญญา REST ที่ตกลงกับ W3: { config: { version, hidden, overrides, custom, discoveredBotsCache } }
      // W3 ตอบกลับ { ok, departments, warnings, usedCache, syncedAt, config }
      var response = await App.api('/api/departments/config', { method: 'POST', body: { config: next } });
      normalizeDepartmentsPayload(response);
      App.ensureProfileDepartments(App.profile);
      renderAll();
      App.toast(legacyT('Department settings saved', 'บันทึกการจัดการแผนกแล้ว'), 'ok');
      return true;
    } catch (error) {
      App.toast(localizedApiError(error), 'danger');
      await App.refreshDepartments(true);
      renderAll();
      return false;
    }
  };

  App.syncDepartments = async function () {
    try {
      App.toast(legacyT('Syncing the department list…', 'กำลังซิงก์รายชื่อแผนก…'));
      var response = await App.api('/api/departments?refresh=1');
      normalizeDepartmentsPayload(response);
      App.ensureProfileDepartments(App.profile);
      renderAll();
      App.toast(legacyT('Department list synced', 'ซิงก์รายชื่อแผนกแล้ว'), 'ok');
    } catch (error) {
      App.toast(localizedApiError(error), 'danger');
    }
  };

  App.refreshDepartments = async function (silent) {
    try {
      var response = await App.api('/api/departments');
      normalizeDepartmentsPayload(response);
      if (!silent) { App.ensureProfileDepartments(App.profile); renderAll(); }
    } catch (error) {
      if (!silent) App.toast(localizedApiError(error), 'danger');
    }
  };

  // ---------------------------------------------------------------- quota / remote / devices
  App.refreshQuota = async function (button, silent) {
    if (button) { button.disabled = true; button.textContent = legacyT('Refreshing…', 'กำลังรีเฟรช…'); }
    try {
      var quota = await App.api('/api/quota?refresh=1&lang=' + legacyLanguage());
      App.quotaCache = quota;
      if (!App.state) App.state = {};
      App.state.quota = quota;
      renderQuota();
      if (!silent) App.toast(legacyT('Quota refreshed', 'รีเฟรชโควตาแล้ว'), 'ok');
    } catch (error) {
      if (!silent) App.toast(localizedApiError(error), 'danger');
    } finally {
      if (button) { button.disabled = false; button.textContent = '↻ ' + legacyT('Refresh', 'รีเฟรช'); }
    }
  };

  App.refreshRemote = async function (button, silent) {
    if (button) button.disabled = true;
    try {
      var response = await App.api('/api/remote-access');
      if (response.status) App.remote = response.status;
      else if (response.mode) App.remote = response;
      if (typeof response.canManageRemoteAccess === 'boolean') App.canManageRemoteAccess = response.canManageRemoteAccess;
      if (App.remote && App.remote.mode) App.state.settings.remoteAccess.mode = App.remote.mode;
      renderAll();
    } catch (error) {
      if (!silent) App.toast(localizedApiError(error), 'danger');
    } finally {
      if (button) button.disabled = false;
    }
  };

  var PUBLIC_REMOTE_MODES = ['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel'];

  App.remoteModeNeedsOwnerPassword = function (mode) {
    return PUBLIC_REMOTE_MODES.indexOf(mode) !== -1;
  };

  // Per-action owner password prompt for sensitive PC actions. The value is
  // returned once to the caller and never stored in App state or localStorage.
  App.requestOwnerPassword = function (message) {
    var inputId = 'remote-password-' + Math.random().toString(36).slice(2, 8);
    var explanation = message || legacyT(
      'This mode opens the console to the internet. Enter the current password to confirm. ' +
        'It is used only for this command and is never stored.',
      'โหมดนี้เปิดคอนโซลสู่อินเทอร์เน็ต กรุณากรอกรหัสผ่านปัจจุบันเพื่อยืนยัน ' +
        'ระบบจะใช้รหัสผ่านนี้เฉพาะคำสั่งครั้งนี้และไม่บันทึกไว้'
    );
    return App.modal({
      title: legacyT('Confirm owner', 'ยืนยันเจ้าของเครื่อง'),
      bodyHtml: '<p>' + explanation + '</p>' +
        '<label class="field"><span>' + legacyT('Current password', 'รหัสผ่านปัจจุบัน') + '</span>' +
        '<input type="password" id="' + inputId + '" autocomplete="current-password" maxlength="128"></label>' +
        '<p class="form-error hidden" data-owner-password-error></p>',
      actions: [
        { label: legacyT('Cancel', 'ยกเลิก'), value: null },
        { label: legacyT('Confirm', 'ยืนยัน'), value: 'ok', primary: true }
      ],
      onMount: function (root) {
        var input = root.querySelector('#' + inputId);
        if (input) input.focus();
      },
      beforeClose: function (value, root) {
        if (value !== 'ok') return value;
        var input = root.querySelector('#' + inputId);
        var text = input ? input.value : '';
        var error = root.querySelector('[data-owner-password-error]');
        if (!text) {
          if (error) {
            error.textContent = legacyT('Please enter the current password.', 'กรุณากรอกรหัสผ่านปัจจุบัน');
            error.classList.remove('hidden');
          }
          return false;
        }
        return text;
      }
    });
  };

  App.applyRemoteMode = async function (mode) {
    if (!mode) { App.toast('กรุณาเลือกโหมดการเข้าถึงระยะไกล', 'danger'); return; }
    if (!App.canManage()) {
      App.toast('เพื่อความปลอดภัย การเปิด/ปิดหรือเปลี่ยนโหมดการเข้าถึงระยะไกลทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น', 'danger');
      return;
    }
    try {
      var body = { mode: mode };
      if (App.remoteModeNeedsOwnerPassword(mode)) {
        var ownerPassword = await App.requestOwnerPassword();
        if (!ownerPassword) return;
        body.currentPassword = ownerPassword;
        ownerPassword = null;
      }
      var response = await App.api('/api/remote-access/mode', { method: 'POST', body: body });
      if (response.status) App.remote = response.status;
      else if (response.remoteAccess) App.remote = null;
      if (!App.remote) await App.refreshRemote(null, true);
      App.remoteError = null;
      App.ui.selectedMode = App.remote ? App.remote.mode : mode;
      if (App.remote) {
        App.state.settings.remoteAccess.mode = App.remote.mode;
        App.ui.selectedMode = App.remote.mode;
      }
      renderAll();
      App.toast('สลับโหมดการเข้าถึงระยะไกลแล้ว', 'ok');
    } catch (error) {
      var status = error && error.data && error.data.status ? error.data.status : null;
      if (status) App.remote = status;
      App.remoteError = { mode: mode, message: localizedApiError(error), status: status };
      App.ui.selectedMode = null;
      syncRemoteModeRadios();
      renderAll();
      App.toast(localizedApiError(error), 'danger');
    }
  };

  App.refreshDevices = async function (silent) {
    try {
      var response = await App.api('/api/devices');
      var devices = Array.isArray(response.devices) ? response.devices : [];
      if (!App.state) App.state = {};
      App.state.devices = devices;
      if (!silent && App.tab === 'settings') renderAll();
    } catch (error) {
      if (!silent) App.toast(localizedApiError(error), 'danger');
    }
  };

  App.revokeDevice = async function (deviceId) {
    // Guard 11.5: the session number belongs to the press, not to the send.
    // A revoke confirmed after a newer sign-in must not sign that session out.
    var revokeSessionNumber = authSessionNumber;
    var devices = App.devices();
    var device = devices.filter(function (entry) { return entry.id === deviceId; })[0];
    var ok = await App.confirm({
      title: 'เพิกถอนสิทธิ์อุปกรณ์',
      message: 'เพิกถอนสิทธิ์ “' + (device ? device.name : deviceId) + '” หรือไม่ — อุปกรณ์นั้นจะใช้งานไม่ได้ทันที',
      confirmLabel: 'เพิกถอนสิทธิ์',
      danger: true
    });
    if (!ok) return;
    try {
      await App.api('/api/devices/' + encodeURIComponent(deviceId), { method: 'DELETE' });
      if (device && device.isCurrent) {
        if (revokeSessionNumber === authSessionNumber) {
          handleUnauthorized(legacyT(
            'This device was revoked. Pair again from the owner PC, or sign in with your password.',
            'สิทธิ์ของอุปกรณ์นี้ถูกเพิกถอนแล้ว กรุณาจับคู่ใหม่จากเครื่องคอมหลัก หรือเข้าสู่ระบบด้วยรหัสผ่าน'
          ), revokeSessionNumber);
          return;
        }
        // An older revoke does not sign out the newer session. The reply also
        // cleared the shared session cookie, so the devices read that follows is
        // a new request and may still end this session through an ordinary 401.
        await App.refreshDevices(true);
        App.renderView();
        App.toast('เพิกถอนสิทธิ์อุปกรณ์แล้ว', 'ok');
        return;
      }
      await App.refreshDevices(true);
      App.renderView();
      App.toast('เพิกถอนสิทธิ์อุปกรณ์แล้ว', 'ok');
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.revokeAllDevices = async function () {
    var ok = await App.confirm({
      title: 'เพิกถอนอุปกรณ์ทั้งหมด',
      message: 'เพิกถอนสิทธิ์อุปกรณ์ที่จับคู่ทั้งหมดหรือไม่ — มือถือทุกเครื่องจะหลุดการเชื่อมต่อทันที',
      confirmLabel: 'เพิกถอนทั้งหมด',
      danger: true
    });
    if (!ok) return;
    try {
      var response = await App.api('/api/devices/revoke-all', { method: 'POST' });
      await App.refreshDevices(true);
      App.renderView();
      App.toast('เพิกถอนอุปกรณ์ทั้งหมดแล้ว' + (response && response.revokedCount ? ' (' + response.revokedCount + ' เครื่อง)' : ''), 'ok');
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.openPairing = function () {
    if (!App.canManage()) {
      App.toast('เพื่อความปลอดภัย การสร้างรหัสจับคู่มือถือทำได้เฉพาะบนเครื่องคอมหลักเท่านั้น', 'danger');
      return;
    }
    global.OrcaPairingModal.open(App);
  };

  App.openBlockedRuleEditor = function (options) {
    // A department-rule dialog is form-owned even though blocked-panel.js opens
    // it through App.modal; mark only that synchronous open as a form modal.
    App.nextModalIsForm = true;
    try {
      return global.OrcaBlockedPanel.openRuleEditor(App, options || {});
    } finally {
      App.nextModalIsForm = false;
    }
  };

  // ---------------------------------------------------------------- backup workspace (item 390 / part F)
  var BACKUP_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  // Explicit allowlist: an unrecognized response value is never treated as a
  // safe diagnostic token just because its characters fit a pattern.
  var BACKUP_DIAGNOSTIC_TOKENS = [
    'FEATURE_DISABLED', 'PC_ONLY_ACTION', 'OWNER_REAUTH_REQUIRED', 'OWNER_PASSWORD_REQUIRED',
    'OWNER_REAUTH_INVALID', 'INVALID_PASSWORD', 'OWNER_REAUTH_STALE', 'RATE_LIMITED',
    'TOO_MANY_ATTEMPTS', 'BOT_LIST_FAILED', 'STALE_PREVIEW', 'LOCK_FAILED',
    'SETTINGS_UNAVAILABLE', 'SETTINGS_WRITE_FAILED', 'INVALID_INPUT', 'NOT_FOUND',
    'owner-reauth', 'owner-reauth-required', 'owner-reauth-invalid', 'owner-reauth-stale',
    'owner-password-required', 'busy', 'stale', 'folder-required', 'folder-unset',
    'folder-invalid', 'folder-missing', 'folder-unavailable', 'packs-unavailable',
    'checkout-refused', 'same-physical-disk', 'disk-probe-unavailable', 'unsafe-label',
    'soul-changed', 'soul-missing', 'soul-unreadable', 'rules-store-unavailable',
    'conflict', 'path-unsupported', 'marker-unreadable', 'marker-unavailable',
    'pack-unreadable', 'checkpoint-mismatch', 'bot-mismatch', 'publish-unresolved',
    'preview-failed', 'confirm-failed', 'recover-preview-failed', 'recover-failed',
    'keep-failed', 'backup-failed', 'backup-incomplete', 'backup-attention', 'backup-ok',
    'backup-skipped', 'pack-failed', 'pack-partial', 'disabled', 'skipped',
    'approval-failed', 'marker-removal-failed', 'marker-unsafe', 'invalid-bot-id',
    'backup-settings-invalid', 'invalid-time', 'invalid-retention-days', 'invalid-cadence',
    'done', 'untouched', 'keep-cleared', 'secret-approved', 'secret-revoked',
    'write-dir-unavailable', 'full-disk', 'disk-check-failed', 'verification-failed',
    'plan-failed', 'delete-failed', 'lock-lost', 'lock-release-failed', 'job-lock-busy',
    'job-lock-failed', 'snapshot-lock-busy', 'snapshot-lock-failed', 'bot-list-failed',
    'bot-not-resolved', 'file-not-found', 'no-secret-match', 'approval-store-unavailable',
    'approval-store-write-failed', 'OABC_SECRET_APPROVAL_PC_ONLY', 'BOT_NOT_RESOLVED',
    'alias-collision', 'missing-home', 'missing-bots-root', 'invalid-bots-root',
    'unapproved-bots-root', 'bots-root-not-directory', 'unsafe-bots-root',
    'invalid-bot-name', 'invalid-bot-id', 'bot-not-listed', 'duplicate-bot-id',
    'duplicate-home', 'invalid-binding', 'duplicate-binding', 'not-directory',
    'link-or-reparse', 'unsafe-home-path', 'home-identity-unavailable', 'identity-mismatch',
    'invalid-response', 'settings-load-failed', 'status-load-failed',
    'interrupted-load-failed', 'bots-load-failed', 'packs-load-failed', 'save-failed',
    'error', 'invalid-input', 'protected-scope-overlap', 'unsafe-folder', 'invalid-folder',
    'invalid-base', 'not-an-object', 'missing-field', 'unknown-field'
  ];
  var BACKUP_BEFORE_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}:[0-9a-f]{64}$/;
  var BACKUP_DUE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
  var BACKUP_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
  var BACKUP_BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
  var BACKUP_PATH_INVALID = /[<>:"|?*]/;
  var BACKUP_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
  var BACKUP_RUN_OUTCOMES = ['ok', 'failed', 'incomplete', 'skipped'];
  var BACKUP_PACK_CATEGORIES = ['daily-bots', 'pre-change', 'update', 'pre-delete', 'migration', 'git-bundles'];

  function defaultBackupSettings() {
    return { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false };
  }

  function defaultBackupState() {
    return {
      loading: false,
      refreshQueued: false,
      loaded: false,
      settingsLoaded: false,
      statusLoaded: false,
      markersLoaded: false,
      settingsDisabled: false,
      statusDisabled: false,
      restoreDisabled: false,
      rulesDisabled: false,
      retryDisabled: false,
      approvalDisabled: false,
      pcOnly: false,
      settingsError: null,
      statusError: null,
      markersError: null,
      settings: defaultBackupSettings(),
      folder: { state: 'unset', folder: null, warnings: [], reason: '' },
      status: { events: [], latest: null, latestByBot: {}, summary: { total: 0, failed: 0, incomplete: 0, affectedBots: 0 }, windowsNotificationsEnabled: false },
      schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
      markers: [],
      localBots: [],
      localBotsLoaded: false,
      localBotsLoading: false,
      localBotsDisabled: false,
      localBotsError: null,
      verifiedPacks: [],
      verifiedPacksSkipped: [],
      verifiedPacksLoaded: false,
      verifiedPacksLoading: false,
      verifiedPacksDisabled: false,
      verifiedPacksError: null,
      verifiedPacksFor: null,
      windowsNotifySaving: false,
      windowsNotifyError: null,
      windowsNotifyNotice: null,
      saving: false,
      saveError: null,
      saveDraftFolder: null,
      saveDraft: null,
      saveNotice: null,
      pendingCreate: null,
      previewLoading: false,
      preview: null,
      previewRequest: null,
      previewError: null,
      previewNotice: null,
      actionLoading: false,
      actionError: null,
      actionNotice: null,
      retryLoading: false,
      retryNotice: null,
      retryError: null,
      approvalLoading: false,
      statusApprovalNotice: null,
      statusApprovalError: null,
      recoveryLoading: false,
      recovery: null,
      recoveryRequest: null,
      recoveryError: null,
      recoveryNotice: null,
      recoveryActionLoading: false,
      recoveryActionError: null,
      recoveryActionNotice: null
    };
  }

  function backupState() {
    if (!App.backup || typeof App.backup !== 'object' || Array.isArray(App.backup)) App.backup = defaultBackupState();
    var state = App.backup;
    var base = defaultBackupState();
    Object.keys(base).forEach(function (key) {
      if (state[key] === undefined) state[key] = base[key];
    });
    return state;
  }

  function backupSafeToken(value, fallback) {
    return typeof value === 'string' && BACKUP_CODE_PATTERN.test(value) ? value : fallback;
  }

  function backupDiagnosticToken(value) {
    return typeof value === 'string' && BACKUP_DIAGNOSTIC_TOKENS.indexOf(value) !== -1 ? value : '';
  }

  function backupSafeMarker(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.v !== 1 || typeof value.before !== 'string' || !BACKUP_BEFORE_PATTERN.test(value.before)) return null;
    return { v: 1, before: value.before };
  }

  function backupSafeDueKey(value) {
    return typeof value === 'string' && BACKUP_DUE_KEY_PATTERN.test(value) ? value : null;
  }

  function backupSafeAt(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 40) return '';
    return BACKUP_AT_PATTERN.test(value) ? value : '';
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
      if (BACKUP_PATH_INVALID.test(segment) || /[. ]$/.test(segment)) return '';
      if (BACKUP_RESERVED_NAME.test(segment) || /~\d/.test(segment)) return '';
    }
    return value;
  }

  function backupSafeBotId(value) {
    if (typeof value !== 'string' || !BACKUP_BOT_ID_PATTERN.test(value)) return null;
    if (/^[A-Za-z]:/.test(value)) return null;
    return value;
  }

  function backupSafeCategory(value) {
    return typeof value === 'string' && BACKUP_PACK_CATEGORIES.indexOf(value) !== -1 ? value : null;
  }

  function backupSafeCount(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function backupSanitizedOmissions(raw) {
    if (!Array.isArray(raw)) return [];
    var result = [];
    for (var i = 0; i < raw.length; i += 1) {
      var item = raw[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      var pathName = typeof item.path === 'string' ? backupSafePortablePath(item.path) : '';
      var folder = null;
      if (item.folder === '') folder = '';
      else if (typeof item.folder === 'string') folder = backupSafePortablePath(item.folder) || null;
      var lines = [];
      if (Array.isArray(item.lines)) {
        for (var j = 0; j < item.lines.length && lines.length < 200; j += 1) {
          var line = item.lines[j];
          if (typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 && lines.indexOf(line) === -1) lines.push(line);
        }
        lines.sort(function (a, b) { return a - b; });
      }
      result.push({
        path: pathName || null,
        folder: folder,
        reason: backupSafeToken(item.reason, 'unknown'),
        lines: lines,
        linesTruncated: item.linesTruncated === true || (Array.isArray(item.lines) && item.lines.length > lines.length),
        unrecordable: item.unrecordable === true
      });
    }
    return result;
  }

  function backupSanitizedBots(raw) {
    if (!Array.isArray(raw)) return [];
    var result = [];
    for (var i = 0; i < raw.length; i += 1) {
      var source = raw[i];
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      result.push({
        botId: backupSafeBotId(source.botId),
        dueKey: backupSafeDueKey(source.dueKey),
        outcome: BACKUP_RUN_OUTCOMES.indexOf(source.outcome) !== -1 ? source.outcome : 'failed',
        code: backupSafeToken(source.code, 'backup-attention'),
        reason: backupSafeToken(source.reason, '') || null,
        omissions: backupSanitizedOmissions(source.omissions),
        omissionsTruncated: source.omissionsTruncated === true,
        at: backupSafeAt(source.at),
        lastCompleteDay: backupSafeDueKey(source.lastCompleteDay)
      });
    }
    return result;
  }

  function backupSanitizedRetention(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var deleted = [];
    if (Array.isArray(raw.pruneDeleted)) {
      for (var i = 0; i < raw.pruneDeleted.length; i += 1) {
        var item = raw.pruneDeleted[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        deleted.push({
          category: backupSafeToken(item.category, 'unknown'),
          backupId: backupSafeToken(item.backupId, 'unknown'),
          botId: backupSafeBotId(item.botId)
        });
      }
    }
    var skipped = [];
    if (Array.isArray(raw.pruneSkipped)) {
      for (var j = 0; j < raw.pruneSkipped.length; j += 1) {
        var skip = raw.pruneSkipped[j];
        if (!skip || typeof skip !== 'object' || Array.isArray(skip)) continue;
        skipped.push({
          category: backupSafeToken(skip.category, 'unknown'),
          backupId: backupSafeToken(skip.backupId, 'unknown'),
          reason: backupSafeToken(skip.reason, 'unknown')
        });
      }
    }
    var failed = null;
    if (raw.pruneFailed && typeof raw.pruneFailed === 'object' && !Array.isArray(raw.pruneFailed)) {
      failed = {
        category: backupSafeToken(raw.pruneFailed.category, '') || null,
        backupId: backupSafeToken(raw.pruneFailed.backupId, '') || null,
        reason: backupSafeToken(raw.pruneFailed.reason, 'unknown')
      };
    }
    return {
      cleanerCode: backupSafeToken(raw.cleanerCode, 'unknown'),
      cleanerReason: backupSafeToken(raw.cleanerReason, '') || null,
      cleanerDeletedCount: backupSafeCount(raw.cleanerDeletedCount),
      cleanerKeptCount: backupSafeCount(raw.cleanerKeptCount),
      pruneCode: backupSafeToken(raw.pruneCode, 'unknown'),
      pruneReason: backupSafeToken(raw.pruneReason, '') || null,
      pruneDeletedCount: backupSafeCount(raw.pruneDeletedCount),
      pruneDeleted: deleted,
      pruneSkipped: skipped,
      pruneFailed: failed
    };
  }

  function backupSanitizedUnresolved(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return {
      category: backupSafeToken(raw.category, 'unknown'),
      backupId: backupSafeToken(raw.backupId, 'unknown'),
      botId: backupSafeBotId(raw.botId) || 'unknown'
    };
  }

  function backupRunDetails(data) {
    var source = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return {
      dueKey: backupSafeDueKey(source.dueKey),
      at: backupSafeAt(source.at),
      bots: backupSanitizedBots(source.bots),
      retention: backupSanitizedRetention(source.retention),
      unresolvedPublication: backupSanitizedUnresolved(source.unresolvedPublication)
    };
  }

  function backupErrorRecord(error, fallbackCode) {
    var data = error && error.data && typeof error.data === 'object' && !Array.isArray(error.data) ? error.data : {};
    var code = backupDiagnosticToken(data.code);
    var reason = backupDiagnosticToken(data.reason);
    if (!code) code = reason || backupSafeToken(fallbackCode, 'error');
    var warnings = Array.isArray(data.warnings)
      ? data.warnings.filter(function (entry) { return entry === 'same-disk'; })
      : [];
    var locations = Array.isArray(data.locations)
      ? data.locations.filter(function (entry) { return typeof entry === 'string' && entry.length > 0 && entry.length <= 1024; })
      : [];
    var details = backupRunDetails(data);
    return {
      code: code,
      reason: reason,
      status: error && typeof error.status === 'number' ? error.status : 0,
      warnings: warnings,
      locations: locations,
      marker: backupSafeMarker(data.marker),
      dueKey: details.dueKey,
      at: details.at,
      bots: details.bots,
      retention: details.retention,
      unresolvedPublication: details.unresolvedPublication
    };
  }

  function backupOutcomeRecord(value, fallbackCode) {
    var data = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    var details = backupRunDetails(data);
    return {
      code: backupDiagnosticToken(data.code) || fallbackCode || 'done',
      reason: backupDiagnosticToken(data.reason),
      locations: Array.isArray(data.locations)
        ? data.locations.filter(function (entry) { return typeof entry === 'string' && entry.length > 0 && entry.length <= 1024; })
        : [],
      marker: backupSafeMarker(data.marker),
      cleared: data.cleared === true,
      dueKey: details.dueKey,
      at: details.at,
      bots: details.bots,
      retention: details.retention,
      unresolvedPublication: details.unresolvedPublication
    };
  }

  function backupRenderIfSettings() {
    if (App.tab === 'settings' && typeof App.renderView === 'function') App.renderView(true);
    if (global.OrcaSettingsPanel && typeof global.OrcaSettingsPanel.syncBackupRefreshControl === 'function') {
      global.OrcaSettingsPanel.syncBackupRefreshControl(App);
    }
  }

  App.getBackupState = function () { return backupState(); };

  function isOabcOwnerReauthError(error) {
    var code = error && error.data && error.data.code;
    return code === 'OWNER_REAUTH_REQUIRED' || code === 'OWNER_REAUTH_INVALID';
  }

  async function mintOabcOwnerGrant(operation, password) {
    try {
      var response = await App.api('/api/oabc/owner-reauth', {
        method: 'POST',
        body: { operation: operation, currentPassword: password }
      });
      if (!response || response.ok !== true || typeof response.grant !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/.test(response.grant)) {
        var invalid = new Error('owner re-authentication grant was invalid');
        invalid.data = { code: 'OWNER_REAUTH_INVALID' };
        throw invalid;
      }
      return response.grant;
    } catch (error) {
      // Never resubmit a rejected owner password from page memory: clear the
      // cache immediately on rejection, including the fresh-prompt path.
      if (error && error.data && error.data.code === 'OWNER_REAUTH_INVALID') {
        clearOabcOwnerReauthPassword();
      }
      throw error;
    }
  }

  function withOabcGrant(init, grant) {
    var options = init && typeof init === 'object' ? Object.assign({}, init) : {};
    options.headers = Object.assign({}, options.headers || {}, { 'x-oabc-reauth': grant });
    return options;
  }

  async function promptOabcOwnerPassword() {
    var password;
    try {
      password = await App.requestOwnerPassword(legacyT(
        'Enter the current owner password to unlock local backup reads and previews. It is used only in memory for this page session and is never stored.',
        'กรุณากรอกรหัสผ่านเจ้าของเครื่องปัจจุบันเพื่อปลดล็อกการอ่านและตัวอย่างข้อมูลสำรองในเครื่อง ระบบใช้รหัสผ่านนี้ในหน่วยความจำเฉพาะหน้านี้และไม่บันทึกไว้'
      ));
    } catch (error) {
      return null;
    }
    if (typeof password === 'string' && password.length > 0) {
      oabcOwnerReauthPassword = password;
      return password;
    }
    return null;
  }

  async function oabcReadWithGrant(operation, path, init, isCurrent) {
    var current = typeof isCurrent === 'function' ? isCurrent : function () { return true; };
    var staleRequestError = function () {
      var stale = new Error('request is no longer current');
      stale.data = { code: 'STALE_REQUEST' };
      return stale;
    };
    var cached = oabcOwnerReauthPassword;
    if (cached) {
      try {
        var cachedGrant = await mintOabcOwnerGrant(operation, cached);
        if (!current()) throw staleRequestError();
        return await App.api(path, withOabcGrant(init, cachedGrant));
      } catch (error) {
        if (!isOabcOwnerReauthError(error)) throw error;
        oabcOwnerReauthPassword = null;
      }
    }
    if (!current()) throw staleRequestError();
    try {
      return await App.api(path, init);
    } catch (error) {
      if (!isOabcOwnerReauthError(error)) throw error;
      // A request invalidated while in flight (for example, the template
      // selector changed) must neither prompt for the owner password nor retry.
      if (!current()) throw staleRequestError();
      var password = await promptOabcOwnerPassword();
      if (!current()) throw staleRequestError();
      if (!password) throw error;
      var grant = await mintOabcOwnerGrant(operation, password);
      if (!current()) throw staleRequestError();
      return await App.api(path, withOabcGrant(init, grant));
    }
  }

  var OABC_BACKUP_READS = [
    { operation: 'oabc-backup-settings', path: '/api/oabc/backup/settings' },
    { operation: 'oabc-backup-status', path: '/api/oabc/backup/status' },
    { operation: 'oabc-write-interrupted', path: '/api/oabc/write/interrupted' },
    { operation: 'oabc-bots', path: '/api/oabc/bots' }
  ];

  async function loadOabcBackupReads() {
    var password = oabcOwnerReauthPassword;
    var run = async function (withGrants, secret) {
      if (!withGrants) {
        return Promise.allSettled(OABC_BACKUP_READS.map(function (entry) { return App.api(entry.path); }));
      }
      // Password verification is serialized by the server semaphore/rate
      // limiter, so mint the short-lived grants one at a time before issuing
      // the reads.
      var prepared = [];
      var failure = null;
      for (var index = 0; index < OABC_BACKUP_READS.length; index += 1) {
        var entry = OABC_BACKUP_READS[index];
        if (failure) {
          prepared.push({ ok: false, error: failure, path: entry.path });
          continue;
        }
        try {
          prepared.push({ ok: true, grant: await mintOabcOwnerGrant(entry.operation, secret), path: entry.path });
        } catch (error) {
          failure = error;
          prepared.push({ ok: false, error: error, path: entry.path });
        }
      }
      return Promise.allSettled(prepared.map(function (item) {
        if (!item.ok) return Promise.reject(item.error);
        return App.api(item.path, withOabcGrant(null, item.grant));
      }));
    };
    var results = await run(!!password, password);
    var needsUnlock = results.some(function (result) {
      return result.status === 'rejected' && isOabcOwnerReauthError(result.reason);
    });
    if (!needsUnlock) return results;
    oabcOwnerReauthPassword = null;
    var unlocked = await promptOabcOwnerPassword();
    if (!unlocked) return results;
    return run(true, unlocked);
  }

  App.loadBackup = async function (options) {
    var state = backupState();
    var queueIfLoading = !!(options && options.queueIfLoading === true);
    if (state.loading) {
      if (queueIfLoading) state.refreshQueued = true;
      return state;
    }
    var session = authSessionNumber;
    state.loading = true;
    try {
      var results = await loadOabcBackupReads();
      if (App.backup !== state || session !== authSessionNumber) return state;
      var pcOnly = false;
      function record(error, fallback) {
        var recordValue = backupErrorRecord(error, fallback);
        if (recordValue.code === 'PC_ONLY_ACTION') pcOnly = true;
        return recordValue;
      }
      if (results[0].status === 'fulfilled' && results[0].value && results[0].value.ok === true) {
        state.settings = results[0].value.settings && typeof results[0].value.settings === 'object'
          ? results[0].value.settings : defaultBackupSettings();
        state.folder = results[0].value.folder && typeof results[0].value.folder === 'object'
          ? results[0].value.folder : { state: 'unset', folder: null, warnings: [], reason: '' };
        state.settingsLoaded = true;
        state.settingsError = null;
        state.settingsDisabled = false;
      } else {
        state.settingsLoaded = false;
        state.settingsError = results[0].status === 'rejected'
          ? record(results[0].reason, 'settings-load-failed')
          : { code: 'invalid-response', reason: '', status: 200, warnings: [], locations: [], marker: null };
        if (state.settingsError.code === 'FEATURE_DISABLED') state.settingsDisabled = true;
      }
      if (results[1].status === 'fulfilled' && results[1].value && results[1].value.ok === true) {
        state.status = results[1].value.status && typeof results[1].value.status === 'object'
          ? results[1].value.status : defaultBackupState().status;
        state.schedule = results[1].value.schedule && typeof results[1].value.schedule === 'object'
          ? results[1].value.schedule : defaultBackupState().schedule;
        state.statusLoaded = true;
        state.statusError = null;
        state.statusDisabled = false;
      } else {
        state.statusLoaded = false;
        state.statusError = results[1].status === 'rejected'
          ? record(results[1].reason, 'status-load-failed')
          : { code: 'invalid-response', reason: '', status: 200, warnings: [], locations: [], marker: null };
        if (state.statusError.code === 'FEATURE_DISABLED') state.statusDisabled = true;
      }
      if (results[2].status === 'fulfilled' && results[2].value && results[2].value.ok === true) {
        state.markers = Array.isArray(results[2].value.markers) ? results[2].value.markers : [];
        state.markersLoaded = true;
        state.markersError = null;
        state.restoreDisabled = false;
      } else {
        state.markers = [];
        state.markersLoaded = false;
        state.markersError = results[2].status === 'rejected'
          ? record(results[2].reason, 'interrupted-load-failed')
          : { code: 'invalid-response', reason: '', status: 200, warnings: [], locations: [], marker: null };
        if (state.markersError.code === 'FEATURE_DISABLED') state.restoreDisabled = true;
      }
      if (results[3].status === 'fulfilled' && results[3].value && results[3].value.ok === true) {
        state.localBots = Array.isArray(results[3].value.bots) ? results[3].value.bots : [];
        state.localBotsLoaded = true;
        state.localBotsError = null;
        state.localBotsDisabled = false;
      } else {
        state.localBots = [];
        state.localBotsLoaded = false;
        state.localBotsError = results[3].status === 'rejected'
          ? record(results[3].reason, 'bots-load-failed')
          : { code: 'invalid-response', reason: '', status: 200, warnings: [], locations: [], marker: null };
        if (state.localBotsError.code === 'FEATURE_DISABLED') state.localBotsDisabled = true;
      }
      state.pcOnly = pcOnly;
      state.loaded = state.settingsLoaded && state.statusLoaded && state.markersLoaded;
    } catch (error) {
      if (App.backup === state) {
        state.settingsError = backupErrorRecord(error, 'settings-load-failed');
        state.statusError = state.settingsError;
        state.markersError = state.settingsError;
      }
    } finally {
      if (App.backup === state) {
        state.loading = false;
        var runQueuedRefresh = state.refreshQueued === true;
        state.refreshQueued = false;
        if (runQueuedRefresh && session === authSessionNumber) {
          try { await App.loadBackup(); } catch (ignored) { /* the queued read must not loop */ }
          if (App.backup === state && session === authSessionNumber) backupRenderIfSettings();
        } else if (session === authSessionNumber) {
          backupRenderIfSettings();
        }
      }
    }
    return state;
  };

  App.loadOabcBots = async function () {
    var state = backupState();
    if (state.localBotsLoading) return { ok: false, code: 'busy', reason: '' };
    state.localBotsLoading = true;
    state.localBotsError = null;
    try {
      var response = await oabcReadWithGrant('oabc-bots', '/api/oabc/bots');
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      state.localBots = response && Array.isArray(response.bots) ? response.bots : [];
      state.localBotsLoaded = true;
      state.localBotsError = null;
      state.localBotsDisabled = false;
      return { ok: true, bots: state.localBots };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'bots-load-failed');
      if (failure.code === 'FEATURE_DISABLED') state.localBotsDisabled = true;
      if (failure.code === 'PC_ONLY_ACTION') state.pcOnly = true;
      state.localBots = [];
      state.localBotsLoaded = false;
      state.localBotsError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.localBotsLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.loadOabcBackupPacks = async function (options) {
    var state = backupState();
    if (state.verifiedPacksLoading) return { ok: false, code: 'busy', reason: '' };
    var opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    var botId = null;
    if (opts.botId !== undefined && opts.botId !== null && opts.botId !== '') {
      botId = backupSafeBotId(opts.botId);
      if (!botId) return { ok: false, code: 'INVALID_INPUT', reason: '' };
    }
    var category = null;
    if (opts.category !== undefined && opts.category !== null && opts.category !== '') {
      category = backupSafeCategory(opts.category);
      if (!category) return { ok: false, code: 'INVALID_INPUT', reason: '' };
    }
    var query = '';
    if (botId) query += (query ? '&' : '?') + 'botId=' + encodeURIComponent(botId);
    if (category) query += (query ? '&' : '?') + 'category=' + encodeURIComponent(category);
    state.verifiedPacksLoading = true;
    state.verifiedPacksError = null;
    state.verifiedPacksFor = { botId: botId, category: category };
    // Rows belong to the query that produced them: drop the previous bot's
    // packs before awaiting the new query so no render can show stale rows
    // under the new target.
    state.verifiedPacks = [];
    state.verifiedPacksSkipped = [];
    state.verifiedPacksLoaded = false;
    try {
      var response = await oabcReadWithGrant('oabc-backup-packs', '/api/oabc/backup/packs' + query);
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      state.verifiedPacks = response && Array.isArray(response.packs) ? response.packs : [];
      state.verifiedPacksSkipped = response && Array.isArray(response.skipped) ? response.skipped : [];
      state.verifiedPacksLoaded = true;
      state.verifiedPacksError = null;
      state.verifiedPacksDisabled = false;
      return { ok: true, packs: state.verifiedPacks, skipped: state.verifiedPacksSkipped };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'packs-load-failed');
      if (failure.code === 'FEATURE_DISABLED') state.verifiedPacksDisabled = true;
      if (failure.code === 'PC_ONLY_ACTION') state.pcOnly = true;
      state.verifiedPacks = [];
      state.verifiedPacksSkipped = [];
      state.verifiedPacksLoaded = false;
      state.verifiedPacksError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.verifiedPacksLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  function backupSettingsDraftFromInput(input, folderOverride) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    var hasOwn = Object.prototype.hasOwnProperty;
    var draft = {};
    if (hasOwn.call(input, 'enabled')) draft.enabled = input.enabled === true;
    if (hasOwn.call(input, 'time') && typeof input.time === 'string') draft.time = input.time;
    if (hasOwn.call(input, 'cadence') && (input.cadence === 'daily' || input.cadence === 'weekly')) {
      draft.cadence = input.cadence;
    }
    if (hasOwn.call(input, 'retentionDays')
      && (typeof input.retentionDays === 'string' || typeof input.retentionDays === 'number')) {
      draft.retentionDays = input.retentionDays;
    }
    if (hasOwn.call(input, 'folder') && typeof input.folder === 'string') draft.folder = input.folder;
    if (typeof folderOverride === 'string') draft.folder = folderOverride;
    return Object.keys(draft).length ? draft : null;
  }

  App.saveBackupSettings = async function (patch, currentPassword, options) {
    var state = backupState();
    if (state.saving) return { ok: false, code: 'busy', reason: '' };
    var cleanPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? Object.assign({}, patch) : {};
    var body = { settings: cleanPatch, currentPassword: String(currentPassword == null ? '' : currentPassword) };
    if (options && options.confirmCreate === true) body.confirmCreate = true;
    var hasOwn = Object.prototype.hasOwnProperty;
    var hasFolderDraft = !!(options && typeof options.draftFolder === 'string')
      || hasOwn.call(cleanPatch, 'folder');
    var draftFolder = options && typeof options.draftFolder === 'string'
      ? options.draftFolder
      : (typeof cleanPatch.folder === 'string' ? cleanPatch.folder : '');
    var draftInput = options && options.draft && typeof options.draft === 'object' && !Array.isArray(options.draft)
      ? options.draft : null;
    var hasSettingsDraft = !!draftInput || hasFolderDraft
      || hasOwn.call(cleanPatch, 'enabled')
      || hasOwn.call(cleanPatch, 'time')
      || hasOwn.call(cleanPatch, 'cadence')
      || hasOwn.call(cleanPatch, 'retentionDays');
    var settingsDraft = hasSettingsDraft
      ? backupSettingsDraftFromInput(draftInput || cleanPatch, hasFolderDraft ? draftFolder : undefined)
      : null;
    if (hasSettingsDraft && !settingsDraft && hasFolderDraft) settingsDraft = { folder: draftFolder };
    state.saving = true;
    state.saveError = null;
    state.saveNotice = null;
    if (hasSettingsDraft && settingsDraft) {
      state.saveDraft = settingsDraft;
      if (hasFolderDraft) state.saveDraftFolder = draftFolder;
    }
    try {
      var response = await App.api('/api/oabc/backup/settings', { method: 'POST', body: body });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      if (response && response.settings && typeof response.settings === 'object') state.settings = response.settings;
      if (response && response.folder && typeof response.folder === 'object') state.folder = response.folder;
      state.settingsLoaded = true;
      state.settingsDisabled = false;
      state.saveError = null;
      if (hasSettingsDraft) {
        state.saveDraft = null;
        if (hasFolderDraft) state.saveDraftFolder = null;
      }
      state.saveNotice = 'backup-settings-saved';
      state.pendingCreate = null;
      return { ok: true, warnings: state.folder && Array.isArray(state.folder.warnings) ? state.folder.warnings : [] };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'save-failed');
      if (failure.code === 'FEATURE_DISABLED') state.settingsDisabled = true;
      if (failure.code === 'PC_ONLY_ACTION') state.pcOnly = true;
      state.saveError = failure;
      if (hasSettingsDraft && settingsDraft) {
        state.saveDraft = settingsDraft;
        if (hasFolderDraft) state.saveDraftFolder = draftFolder;
      }
      state.saveNotice = null;
      if (failure.code === 'folder-missing') {
        state.pendingCreate = {
          patch: cleanPatch,
          folder: typeof cleanPatch.folder === 'string' ? cleanPatch.folder : ''
        };
      } else {
        state.pendingCreate = null;
      }
      return { ok: false, code: failure.code, reason: failure.reason, warnings: failure.warnings };
    } finally {
      if (App.backup === state) {
        state.saving = false;
        backupRenderIfSettings();
      }
    }
  };

  App.previewBackupWrite = async function (payload) {
    var state = backupState();
    if (state.previewLoading) return { ok: false, code: 'busy', reason: '' };
    var request = payload && typeof payload === 'object' && !Array.isArray(payload) ? Object.assign({}, payload) : {};
    if (request.kind === 'rules') {
      // Rules preview requires an explicit template ID; never guess a default here.
      request.templateId = typeof request.templateId === 'string' ? request.templateId : '';
    }
    state.previewLoading = true;
    state.preview = null;
    state.previewRequest = request;
    state.previewError = null;
    state.previewNotice = null;
    try {
      var response = await oabcReadWithGrant('oabc-write-preview', '/api/oabc/write/preview', {
        method: 'POST', body: request
      }, function () { return App.backup === state && state.previewRequest === request; });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      // Discard the response when this request was invalidated or superseded
      // (for example the Rules template selector changed while it was pending).
      if (state.previewRequest !== request) return { ok: true, stale: true, preview: null };
      state.preview = response && typeof response === 'object' ? response : null;
      state.previewError = null;
      if (request.kind === 'rules') state.rulesDisabled = false;
      else if (request.kind === 'restore') state.restoreDisabled = false;
      return { ok: true, preview: state.preview };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      if (state.previewRequest !== request) return { ok: true, stale: true, preview: null };
      var failure = backupErrorRecord(error, 'preview-failed');
      if (failure.code === 'FEATURE_DISABLED') {
        if (request.kind === 'rules') state.rulesDisabled = true;
        else if (request.kind === 'restore') state.restoreDisabled = true;
      }
      if (failure.code === 'STALE_PREVIEW' || failure.code === 'PC_ONLY_ACTION') state.preview = null;
      state.previewError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state && state.previewRequest === request) {
        state.previewLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.confirmBackupWrite = async function (binding, selection, currentPassword) {
    var state = backupState();
    if (state.actionLoading) return { ok: false, code: 'busy', reason: '' };
    var outgoingBinding = binding;
    if (binding && typeof binding === 'object' && !Array.isArray(binding) && binding.kind === 'rules') {
      // Forward the explicit templateId in the Rules binding without inventing one.
      outgoingBinding = Object.assign({}, binding);
      outgoingBinding.templateId = typeof outgoingBinding.templateId === 'string' ? outgoingBinding.templateId : '';
    }
    state.actionLoading = true;
    state.actionNotice = null;
    state.actionError = null;
    try {
      var response = await App.api('/api/oabc/write/confirm', {
        method: 'POST',
        body: { binding: outgoingBinding, selection: Array.isArray(selection) ? selection.slice() : [], currentPassword: String(currentPassword == null ? '' : currentPassword) }
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var outcome = backupOutcomeRecord(response, 'done');
      state.actionNotice = outcome;
      if (binding && binding.kind === 'rules') state.rulesDisabled = false;
      else if (binding && binding.kind === 'restore') state.restoreDisabled = false;
      if (outcome.code === 'done' || outcome.code === 'untouched') state.preview = null;
      return { ok: outcome.code === 'done' || outcome.code === 'untouched', code: outcome.code, reason: outcome.reason };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'confirm-failed');
      if (failure.code === 'FEATURE_DISABLED') {
        if (binding && binding.kind === 'rules') state.rulesDisabled = true;
        else if (binding && binding.kind === 'restore') state.restoreDisabled = true;
      }
      if (failure.code === 'STALE_PREVIEW') state.preview = null;
      state.actionError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.actionLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.previewRecoverWrite = async function (payload, currentPassword) {
    var state = backupState();
    if (state.recoveryLoading) return { ok: false, code: 'busy', reason: '' };
    var request = payload && typeof payload === 'object' && !Array.isArray(payload) ? Object.assign({}, payload) : {};
    state.recoveryLoading = true;
    state.recovery = null;
    state.recoveryRequest = request;
    state.recoveryError = null;
    state.recoveryNotice = null;
    state.recoveryActionError = null;
    state.recoveryActionNotice = null;
    try {
      var response = await App.api('/api/oabc/write/recover/preview', {
        method: 'POST',
        body: Object.assign({}, request, { currentPassword: String(currentPassword == null ? '' : currentPassword) })
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      state.recovery = response && typeof response === 'object' ? response : null;
      state.restoreDisabled = false;
      return { ok: true, preview: state.recovery };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'recover-preview-failed');
      if (failure.code === 'FEATURE_DISABLED') state.restoreDisabled = true;
      state.recovery = null;
      state.recoveryError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.recoveryLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.confirmRecoverWrite = async function (binding, selection, currentPassword) {
    var state = backupState();
    if (state.recoveryActionLoading) return { ok: false, code: 'busy', reason: '' };
    state.recoveryActionLoading = true;
    state.recoveryActionNotice = null;
    state.recoveryActionError = null;
    try {
      var response = await App.api('/api/oabc/write/recover/confirm', {
        method: 'POST',
        body: {
          binding: binding,
          selection: selection && typeof selection === 'object' && !Array.isArray(selection) ? selection : {},
          currentPassword: String(currentPassword == null ? '' : currentPassword)
        }
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var outcome = backupOutcomeRecord(response, 'done');
      state.recoveryActionNotice = outcome;
      state.restoreDisabled = false;
      if (outcome.code === 'done' || outcome.code === 'untouched') state.recovery = null;
      return { ok: outcome.code === 'done' || outcome.code === 'untouched', code: outcome.code, reason: outcome.reason };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'recover-failed');
      if (failure.code === 'FEATURE_DISABLED') state.restoreDisabled = true;
      if (failure.code === 'STALE_PREVIEW') state.recovery = null;
      state.recoveryActionError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.recoveryActionLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.keepInterruptedWrite = async function (localBotId, currentPassword) {
    var state = backupState();
    if (state.recoveryActionLoading) return { ok: false, code: 'busy', reason: '' };
    state.recoveryActionLoading = true;
    state.recoveryActionNotice = null;
    state.recoveryActionError = null;
    try {
      var response = await App.api('/api/oabc/write/keep', {
        method: 'POST',
        body: { localBotId: String(localBotId == null ? '' : localBotId), currentPassword: String(currentPassword == null ? '' : currentPassword) }
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var outcome = backupOutcomeRecord(response, 'untouched');
      outcome.code = 'keep-cleared';
      state.recoveryActionNotice = outcome;
      state.restoreDisabled = false;
      state.recovery = null;
      return { ok: true, cleared: outcome.cleared };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'keep-failed');
      if (failure.code === 'FEATURE_DISABLED') state.restoreDisabled = true;
      state.recoveryActionError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.recoveryActionLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.retryBackup = async function (currentPassword) {
    var state = backupState();
    if (state.retryLoading) return { ok: false, code: 'busy', reason: '' };
    state.retryLoading = true;
    state.retryNotice = null;
    state.retryError = null;
    try {
      var response = await App.api('/api/oabc/backup/retry', {
        method: 'POST',
        body: { currentPassword: String(currentPassword == null ? '' : currentPassword) }
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var outcome = backupOutcomeRecord(response, 'backup-ok');
      state.retryNotice = outcome;
      state.retryDisabled = false;
      return { ok: outcome.code === 'backup-ok' || outcome.code === 'done', code: outcome.code, reason: outcome.reason };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'backup-failed');
      if (failure.code === 'FEATURE_DISABLED') state.retryDisabled = true;
      state.retryError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.retryLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.setSecretApproval = async function (request, currentPassword, options) {
    var state = backupState();
    if (state.approvalLoading) return { ok: false, code: 'busy', reason: '' };
    var input = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
    var target = options && options.target === 'status' ? 'status' : 'preview';
    state.approvalLoading = true;
    if (target === 'status') {
      state.statusApprovalNotice = null;
      state.statusApprovalError = null;
    } else {
      state.previewNotice = null;
      state.previewError = null;
    }
    try {
      var response = await App.api('/api/oabc/write/secret-approval', {
        method: 'POST',
        body: {
          localBotId: typeof input.localBotId === 'string' ? input.localBotId : '',
          path: typeof input.path === 'string' ? input.path : '',
          lineNumbers: Array.isArray(input.lineNumbers) ? input.lineNumbers.slice() : [],
          action: input.action === 'revoke' ? 'revoke' : 'approve',
          currentPassword: String(currentPassword == null ? '' : currentPassword)
        }
      });
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var data = response && typeof response === 'object' ? response : {};
      var action = data.action === 'revoke' ? 'revoke' : 'approve';
      var lineNumbers = Array.isArray(data.lineNumbers) ? data.lineNumbers.filter(function (n) { return Number.isSafeInteger(n) && n >= 1; }).slice(0, 100) : [];
      var pathName = typeof data.path === 'string' && data.path.length <= 1024 ? data.path : (typeof input.path === 'string' ? input.path : '');
      var notice = { code: action === 'revoke' ? 'secret-revoked' : 'secret-approved', path: pathName, lineNumbers: lineNumbers };
      state.approvalDisabled = false;
      if (target === 'status') {
        state.statusApprovalNotice = notice;
        state.statusApprovalError = null;
        if (typeof App.loadBackup === 'function') {
          try { await App.loadBackup({ queueIfLoading: true }); } catch (ignored) { /* the notice stays visible */ }
        }
      } else {
        state.previewNotice = notice;
        state.previewError = null;
      }
      return { ok: true, action: action, target: target };
    } catch (error) {
      if (App.backup !== state) return { ok: false, code: 'session-changed', reason: '' };
      var failure = backupErrorRecord(error, 'approval-failed');
      if (failure.code === 'FEATURE_DISABLED') state.approvalDisabled = true;
      if (target === 'status') state.statusApprovalError = failure;
      else state.previewError = failure;
      return { ok: false, code: failure.code, reason: failure.reason };
    } finally {
      if (App.backup === state) {
        state.approvalLoading = false;
        backupRenderIfSettings();
      }
    }
  };

  App.rememberOwnerPassword = function (password) {
    if (typeof password === 'string' && password.length > 0) oabcOwnerReauthPassword = password;
  };
  App.clearOwnerPassword = function () { clearOabcOwnerReauthPassword(); };

  App.backup = defaultBackupState();
  App.onAuthLoss(function () { App.backup = defaultBackupState(); });

  // ---------------------------------------------------------------- security / backup / desktop
  App.changePassword = async function (payload) {
    // Any password change invalidates the page-memory owner reauth password,
    // whether or not paired devices are also signed out.
    clearOabcOwnerReauthPassword();
    try {
      await App.api('/api/change-password', {
        method: 'POST',
        // signOutAllDevices = checkbox ของเจ้าของ (ค่าเริ่มต้นไม่เพิกถอนอุปกรณ์ที่จับคู่ไว้)
        body: {
          currentPassword: payload.currentPassword,
          newPassword: payload.newPassword,
          signOutAllDevices: !!payload.signOutAllDevices
        }
      });
      App.toast(payload.signOutAllDevices
        ? 'เปลี่ยนรหัสผ่านแล้ว และออกจากระบบทุกเครื่องที่จับคู่ไว้'
        : 'เปลี่ยนรหัสผ่านแล้ว (มือถือที่จับคู่ไว้ยังใช้งานได้)', 'ok');
      if (payload.signOutAllDevices) {
        // เซิร์ฟเวอร์ออกจากระบบทุกเครื่องรวมเครื่องนี้และล้าง cookie แล้ว — พาผู้ใช้กลับหน้า login
        App.clearStickyToast();
        App.authenticated = false;
        global.location.reload();
        return;
      }
      App.renderView();
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.setPcPasswordPolicy = async function (requirePasswordOnPc, currentPassword, onError) {
    var intended = !!requirePasswordOnPc;
    var current = !(App.state && App.state.settings && App.state.settings.auth &&
      App.state.settings.auth.requirePasswordOnPc === false);
    if (intended === current) { syncPcPolicyCheckbox(); return true; }
    var body = { requirePasswordOnPc: intended };
    if (currentPassword !== undefined) body.currentPassword = currentPassword;
    try {
      var response = await App.api('/api/auth/pc-policy', { method: 'POST', body: body });
      if (response && response.settings) {
        App.state.settings = mergeSettings(response.settings);
      } else if (App.state && App.state.settings) {
        App.state.settings.auth = { requirePasswordOnPc: !!requirePasswordOnPc };
      }
      App.auth = Object.assign({}, App.auth || {}, { requirePasswordOnPc: !!requirePasswordOnPc });
      syncPcPolicyCheckbox();
      if (response && response.requiresLogin) {
        App.toast('เปิดการถามรหัสผ่านบนเครื่องคอมหลักแล้ว กรุณาเข้าสู่ระบบ', 'ok');
        App.clearStickyToast();
        App.authenticated = false;
        global.location.reload();
        return true;
      }
      renderAll();
      App.toast(requirePasswordOnPc
        ? 'เปิดการถามรหัสผ่านบนเครื่องคอมหลักแล้ว'
        : 'ปิดการถามรหัสผ่านบนเครื่องคอมหลักแล้ว (มือถือและระยะไกลยังบังคับยืนยันตัวตนเสมอ)', 'ok');
      return true;
    } catch (error) {
      syncPcPolicyCheckbox();
      // With onError (the confirm dialog) the failure is shown inline and nothing re-renders.
      if (typeof onError === 'function') { onError(localizedApiError(error)); return false; }
      App.toast(localizedApiError(error), 'danger');
      renderAll();
      return false;
    }
  };

  App.setupBackupPassword = async function (password) {
    var requireOnPc = !(App.state && App.state.settings && App.state.settings.auth &&
      App.state.settings.auth.requirePasswordOnPc === false);
    try {
      await App.api('/api/setup', {
        method: 'POST',
        body: { password: password, requirePasswordOnPc: requireOnPc }
      });
      App.auth = Object.assign({}, App.auth || {}, { hasPassword: true });
      renderAll();
      App.toast('ตั้งรหัสผ่านสำรองแล้ว', 'ok');
      return true;
    } catch (error) {
      App.toast(localizedApiError(error), 'danger');
      return false;
    }
  };

  // W3 ต้องรองรับ { allPasswordSessions: true } = ล้างเฉพาะ sessions.json ทั้งหมด
  // โดยไม่แตะ devices.json (อุปกรณ์ที่จับคู่ไว้ยังใช้งานต่อ)
  App.logoutPasswordSessions = async function () {
    var ok = await App.confirm({
      title: legacyT('Sign out every password session', 'ออกจากระบบทุกเซสชันรหัสผ่าน'),
      message: legacyT(
        'Clear every session signed in with a password (paired devices are not revoked).',
        'ล้างเซสชันที่ล็อกอินด้วยรหัสผ่านทั้งหมด (อุปกรณ์ที่จับคู่ไว้ไม่ถูกเพิกถอน)'
      ),
      confirmLabel: legacyT('Sign out every session', 'ออกจากระบบทุกเซสชัน')
    });
    if (!ok) return;
    try {
      var ownerPassword = await App.requestOwnerPassword(
        legacyT(
          'Clearing every password session is a bulk revoke. Enter the current password to confirm. The password is used for this command only and is never stored.',
          'การล้างเซสชันรหัสผ่านทั้งหมดเป็นการเพิกถอนครั้งใหญ่ กรุณากรอกรหัสผ่านปัจจุบันเพื่อยืนยัน ระบบจะใช้รหัสผ่านนี้เฉพาะคำสั่งครั้งนี้และไม่บันทึกไว้'
        )
      );
      if (!ownerPassword) return;
      var response = await App.api('/api/logout', {
        method: 'POST',
        body: { allPasswordSessions: true, currentPassword: ownerPassword }
      });
      ownerPassword = null;
      if (response && response.pcAutoLoginActive) {
        App.toast(legacyT(
          'Every password session was cleared (this main PC still signs in automatically).',
          'ล้างเซสชันรหัสผ่านทั้งหมดแล้ว (เครื่องคอมหลักยังเข้าใช้งานอัตโนมัติอยู่)'
        ), 'ok');
        return;
      }
      App.authenticated = false;
      App.clearStickyToast();
      global.location.reload();
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.exportBackup = async function () {
    try {
      var response = await fetch('/api/backup/export');
      if (!response.ok) throw new Error('ส่งออกข้อมูลสำรองไม่สำเร็จ (HTTP ' + response.status + ')');
      var blob = await response.blob();
      var stamp = new Date().toISOString().slice(0, 10);
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'orca-console-backup-' + stamp + '.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      App.toast('ส่งออกข้อมูลสำรองแล้ว', 'ok');
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.importBackup = async function (file) {
    var fileName = (file && file.name) || '';
    var ok = await App.confirm({
      title: legacyT('Import backup', 'นำเข้าข้อมูลสำรอง'),
      message: legacyT('Import the backup “', 'นำเข้าข้อมูลสำรองจากไฟล์ “') + fileName +
        legacyT('”? The current data will be overwritten.', '” หรือไม่ — ข้อมูลปัจจุบันจะถูกเขียนทับ'),
      confirmLabel: legacyT('Import', 'นำเข้า'),
      danger: true
    });
    if (!ok) return;
    try {
      var text = await file.text();
      var payload;
      try { payload = JSON.parse(text); }
      catch (error) { throw new Error('ไฟล์สำรองไม่ใช่ JSON ที่ถูกต้อง'); }
      // Section 3: backup import is a Settings reload. Retained drafts and
      // notices are preserved by the reducer's ineligible-view rule.
      await App.api('/api/backup/import', { method: 'POST', body: payload });
      await App.load();
      App.toast('นำเข้าข้อมูลสำรองแล้ว', 'ok');
    } catch (error) { App.toast(localizedApiError(error), 'danger'); }
  };

  App.checkUpdates = function () {
    if (typeof global.__ORCA_CHECK_UPDATES__ === 'function') {
      global.__ORCA_CHECK_UPDATES__();
      return;
    }
    App.toast('การตรวจหาอัปเดตทำได้ในแอป Windows เท่านั้น');
  };

  // W5/Tauri ต้องฉีด window.__ORCA_OPEN_DATA_DIR__ เพื่อเปิดโฟลเดอร์
  // %USERPROFILE%\.orca\console-data ใน File Explorer
  App.openDataDir = function () {
    if (typeof global.__ORCA_OPEN_DATA_DIR__ === 'function') {
      try {
        global.__ORCA_OPEN_DATA_DIR__();
        return;
      } catch (error) {
        App.toast('เปิดโฟลเดอร์ data/ ไม่สำเร็จ', 'danger');
        return;
      }
    }
    App.toast('การเปิดโฟลเดอร์ data/ ยังไม่พร้อม — ต้องเชื่อมกับแอป Windows (W5)');
  };

  App.previewAutoPick = async function (key, button) {
    if (!App.profile || !App.profile.departments) return;
    var dept = App.profile.departments[key];
    if (!dept) return;
    var host = button.closest('.advanced-block').querySelector('[data-autopick-result]');
    if (!host) return;
    var ui = App.ui || (App.ui = {});
    var token = (ui.autopickSequence || 0) + 1;
    ui.autopickSequence = token;
    var preview = {
      token: token,
      deptKey: key,
      profileId: App.profile.id || '',
      html: '<p class="hint">' + legacyT('Calculating quota order…', 'กำลังคำนวณลำดับตามโควตา…') + '</p>'
    };
    clearAutopickPreviewState();
    ui.autopickPreview = preview;
    host.innerHTML = preview.html;
    // No detached mount registry: resolve the live host each time and paint
    // only while this preview is still current (cleared on leave or edits).
    function liveHost() {
      if (ui.autopickPreview !== preview) return null;
      if ((App.profile && (App.profile.id || '')) !== preview.profileId) return null;
      if (App.tab && App.tab !== 'profile') return null;
      if (typeof document.querySelectorAll === 'function') {
        var cards = document.querySelectorAll('#view [data-dept-card], #deptList [data-dept-card]');
        for (var i = 0; i < cards.length; i += 1) {
          if (cards[i].getAttribute('data-dept-card') !== key) continue;
          var live = cards[i].querySelector('[data-autopick-result]');
          if (live) return live;
        }
      }
      return host.isConnected === false ? null : host;
    }
    function show(html) {
      var live = liveHost();
      if (!live) return;
      preview.html = html;
      live.innerHTML = html;
    }
    try {
      var response = await App.api('/api/autopick/preview?lang=' + legacyLanguage(), {
        method: 'POST',
        // สัญญา REST ที่ตกลงกับ W3: { choices, coordinatorProvider?, blockedRules? } → AutoPickResult
        // เป็นตัวอย่างลำดับของ "คนทำ" เท่านั้น (ไม่รวมคนตรวจ/ escalation)
        body: {
          choices: dept.workers,
          coordinatorProvider: App.state.settings.coordinatorProvider,
          blockedRules: (App.state.settings.globalBlocked || []).concat(dept.blocked || [])
        }
      });
      var ordered = Array.isArray(response.ordered) ? response.ordered : [];
      var ineligible = Array.isArray(response.ineligibleItems) ? response.ineligibleItems : [];
      var html = '';
      if (response.corrupt === true) {
        html += '<p class="alert warn">' + esc(legacyT(
          'The quota policy file could not be read. The preview will be available after it is recovered.',
          'อ่านไฟล์นโยบายโควตาไม่ได้ จะดูตัวอย่างได้เมื่อกู้ไฟล์แล้ว'
        )) + '</p>';
      }
      if (ordered.length) {
        html += '<ol class="hint" style="margin:8px 0 0">' + ordered.map(function (choice) {
          return '<li>' + esc(choice.provider + ' / ' + choice.agent + ' / ' + choice.model + ' / ' + (choice.effort || legacyT('unspecified', 'ไม่ระบุ'))) + '</li>';
        }).join('') + '</ol>';
      } else {
        html += '<p class="hint">' + legacyT('No option is eligible right now.', 'ไม่มีตัวเลือกที่พร้อมใช้ในขณะนี้') + '</p>';
      }
      if (ineligible.length) {
        html += '<ul class="hint" style="margin:6px 0 0">' + ineligible.map(function (item) {
          var choice = item.choice || {};
          return '<li>' + legacyT('Blocked: ', 'ห้ามใช้: ') + esc((choice.provider || '') + ' / ' + (choice.model || '')) +
            ' — ' + esc(item.reason || item.status || '') + '</li>';
        }).join('') + '</ul>';
      }
      if (Array.isArray(response.reasons) && response.reasons.length) {
        html += '<p class="faint">' + response.reasons.map(esc).join(' · ') + '</p>';
      }
      show(html || '<p class="hint">' + legacyT('No data', 'ไม่มีข้อมูล') + '</p>');
    } catch (error) {
      show('<p class="form-error">' + esc(localizedApiError(error)) + '</p>');
    }
  };

  // ---------------------------------------------------------------- auth actions
  async function login(password) {
    clearFormError('password');
    var remember = $('rememberMe') ? $('rememberMe').checked : false;
    try {
      await App.api('/api/login', {
        method: 'POST',
        body: { password: password, rememberMe: remember, clientType: 'web' }
      });
    } catch (error) {
      if (error.status === 429) {
        setFormError('password', 'มีการลองผิดหลายครั้ง ระบบล็อกการเข้าสู่ระบบชั่วคราว');
        showLockout(error.retryAfterSec || 300);
        return;
      }
      if (error.status === 503) {
        var box = $('settingsErrorBox');
        if (box) box.classList.remove('hidden');
        setFormError('password', localizedApiError(error));
        return;
      }
      setFormError('password', localizedApiError(error) || legacyT('Sign in failed', 'เข้าสู่ระบบไม่สำเร็จ'));
      return;
    }
    clearAuthPasswords();
    authSessionNumber += 1;
    if (App.lockoutTimer) { clearInterval(App.lockoutTimer); App.lockoutTimer = null; }
    // Guard 11.6: only the sign-in request's own error may show a wrong-password
    // form error. A failed or canceled resume read shows SIGN_IN instead.
    try {
      await App.load({ mode: 'resume' });
    } catch (error) { /* the resume read owns its error handling */ }
  }

  async function setup(password) {
    clearFormError('password');
    var confirmValue = $('passwordConfirm') ? $('passwordConfirm').value : '';
    if (password.length < 8 || password.length > 128) {
      setFormError('password', 'รหัสผ่านต้องมี 8–128 ตัวอักษร');
      return;
    }
    if (password !== confirmValue) {
      setFormError('password', 'รหัสผ่านทั้งสองช่องไม่ตรงกัน');
      return;
    }
    var noPcPassword = $('setupPcNoPassword') ? $('setupPcNoPassword').checked : false;
    var requirePasswordOnPc = !noPcPassword;
    try {
      await App.api('/api/setup', {
        method: 'POST',
        body: { password: password, requirePasswordOnPc: requirePasswordOnPc }
      });
    } catch (error) {
      if (error.status === 403) {
        setFormError('password', 'การตั้งรหัสผ่านครั้งแรกทำได้เฉพาะบนเครื่องคอมหลัก (127.0.0.1) เท่านั้น');
        return;
      }
      if (error.status === 409) {
        setFormError('password', 'ตั้งรหัสผ่านไปแล้ว — กรุณาเข้าสู่ระบบ');
        App.setupMode = false;
        return;
      }
      setFormError('password', localizedApiError(error) || legacyT('Could not set the password', 'ตั้งรหัสผ่านไม่สำเร็จ'));
      return;
    }
    clearAuthPasswords();
    authSessionNumber += 1;
    App.auth = Object.assign({}, App.auth || {}, {
      hasPassword: true,
      requirePasswordOnPc: requirePasswordOnPc
    });
    try {
      await App.load({ mode: 'resume' });
    } catch (error) { /* the resume read owns its error handling */ }
  }

  async function redeemPairing(code, deviceName) {
    clearFormError('pair');
    try {
      await App.api('/api/pairing/redeem', {
        method: 'POST',
        body: { code: code, deviceName: deviceName }
      });
    } catch (error) {
      if (error.status === 429) {
        setFormError('pair', 'มีการลองผิดหลายครั้ง ระบบล็อกการเข้าสู่ระบบชั่วคราว');
        showLockout(error.retryAfterSec || 300);
        return;
      }
      if (error.status === 401) {
        setFormError('pair', 'รหัสจับคู่ไม่ถูกต้อง ถูกใช้ไปแล้ว หรือหมดอายุ (10 นาที) กรุณาสร้างรหัสใหม่บนเครื่องคอมหลัก');
        return;
      }
      if (error.status === 403) {
        setFormError('pair', 'การจับคู่ด้วยรหัสทำได้เฉพาะเครื่องที่เชื่อมต่ออยู่ — กรุณาตรวจสอบรหัสอีกครั้ง');
        return;
      }
      setFormError('pair', localizedApiError(error) || legacyT('Could not pair the device', 'จับคู่อุปกรณ์ไม่สำเร็จ'));
      return;
    }
    clearAuthPasswords();
    authSessionNumber += 1;
    if (App.lockoutTimer) { clearInterval(App.lockoutTimer); App.lockoutTimer = null; }
    // Guard 11.6: a resume read 401 is not a wrong pairing code.
    try {
      await App.load({ mode: 'resume' });
    } catch (error) { /* the resume read owns its error handling */ }
  }

  // ---------------------------------------------------------------- pairing code in URL
  function readPairHash() {
    var hash = global.location.hash || '';
    if (!hash) return null;
    var match = /(?:^#|[#&])pair=([^&]+)/.exec(hash);
    if (!match) return null;
    var code;
    try { code = decodeURIComponent(match[1]); } catch (error) { code = match[1]; }
    try {
      global.history.replaceState(null, '', global.location.pathname + global.location.search);
    } catch (error) {
      global.location.hash = '';
    }
    return code;
  }

  function openForgotPasswordGuide() {
    // ห้ามยิง HTTP หรือ IPC รีเซ็ตรหัสผ่านจากหน้าเว็บ — แสดงเฉพาะคำแนะนำวิธีทำบนเครื่องคอมหลัก
    App.modal({
      title: 'วิธีรีเซ็ตรหัสผ่านบนเครื่องคอมหลัก',
      bodyHtml: '<p>เพื่อความปลอดภัย หน้าเว็บไม่สามารถสั่งรีเซ็ตรหัสผ่านได้ ต้องทำที่หน้าเครื่องคอมหลักด้วยวิธีใดวิธีหนึ่ง:</p>' +
        '<ol>' +
        '<li><strong>โปรแกรม Windows (Tauri):</strong> คลิกขวาที่ไอคอน <strong>Orca Console</strong> ตรง System Tray (มุมขวาล่าง) แล้วเลือก <strong>“รีเซ็ตรหัสผ่าน…”</strong> จากนั้นกดยืนยันในหน้าต่างระบบ</li>' +
        '<li><strong>รุ่นหน้าเว็บ (Terminal):</strong> <strong>หยุดเซิร์ฟเวอร์ Orca Console ก่อน</strong> (ปิดหน้าต่าง <code>npm start</code>) แล้วเปิด Terminal ในโฟลเดอร์โปรเจกต์บนคอมหลักรันคำสั่ง <code>npm run reset-password</code> จากนั้นพิมพ์ <code>RESET</code> เพื่อยืนยัน</li>' +
        '</ol>' +
        '<p class="hint">หลังรีเซ็ตสำเร็จ ระบบจะออกจากระบบทุกเซสชันรหัสผ่านและพาไปตั้งรหัสผ่านใหม่ (อุปกรณ์มือถือที่จับคู่ไว้ยังคงใช้งานได้ตามเดิม)</p>',
      actions: [{ label: 'เข้าใจแล้ว', value: null, primary: true }]
    });
  }

  // ---------------------------------------------------------------- init
  function bindEvents() {
    var authTabs = document.querySelectorAll('[data-authtab]');
    Array.prototype.forEach.call(authTabs, function (button) {
      button.addEventListener('click', function () { setAuthTab(button.getAttribute('data-authtab')); });
    });

    $('passwordToggle').addEventListener('click', function () {
      togglePasswordVisibility();
    });

    $('passwordForm').addEventListener('submit', function (event) {
      event.preventDefault();
      var password = $('password').value;
      if (App.setupMode) setup(password);
      else login(password);
    });

    $('pairForm').addEventListener('submit', function (event) {
      event.preventDefault();
      var code = $('pairCode').value.trim();
      var deviceName = $('pairDeviceName').value.trim() || defaultDeviceName();
      if (!code) { setFormError('pair', 'กรุณากรอกรหัสจับคู่'); return; }
      redeemPairing(code, deviceName);
    });

    var navButtons = document.querySelectorAll('[data-tab]');
    Array.prototype.forEach.call(navButtons, function (button) {
      button.addEventListener('click', function () {
        App.setTab(button.getAttribute('data-tab'));
        renderNav();
        App.renderView(false);
        var view = $('view');
        if (view) view.focus();
      });
    });

    var forgotButton = $('forgotPasswordLink');
    if (forgotButton) {
      forgotButton.addEventListener('click', function () { openForgotPasswordGuide(); });
    }

    var pcAutoBadge = $('pcAutoLoginBadge');
    if (pcAutoBadge) {
      pcAutoBadge.addEventListener('click', function () {
        clearAutopickPreviewState();
        App.tab = 'settings';
        renderNav();
        App.renderView(false);
        var view = $('view');
        if (view) view.focus();
      });
    }

    var legacyLangButton = $('legacyLang');
    if (legacyLangButton) {
      legacyLangButton.addEventListener('click', function () {
        setLegacyLanguage(legacyLanguage() === 'en' ? 'th' : 'en');
      });
    }

    $('logout').addEventListener('click', App.logout);

    var backHome = $('oabcBackHome');
    if (backHome) backHome.addEventListener('click', App.clearStickyToast);

    global.addEventListener('beforeunload', function (event) {
      if (!editorHasUnsavedWork()) return;
      event.preventDefault();
      event.returnValue = '';
    });

    document.addEventListener('keydown', function (event) {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
        var repeatedButton = event.target && event.target.closest
          ? event.target.closest('button[data-profile]') : null;
        if (repeatedButton) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
      }
      if (event.key === 'Escape') {
        var openModal = document.querySelector('.modal-backdrop');
        if (openModal) return;
        showAuthNotice('');
      }
    });
  }

  async function init() {
    var hashCode = readPairHash();
    if (hashCode) {
      App.pendingPairCode = hashCode;
      $('pairCode').value = hashCode;
      $('pairDeviceName').value = defaultDeviceName();
    }
    bindEvents();
    applyLegacyLanguage(legacyLanguage());
    try {
      var auth = await App.api('/api/auth-state');
      authStateAnswered = true;
      App.auth = auth;
      App.isLoopbackDirect = !!auth.isLoopbackDirect;
      if (auth.authenticated) {
        await App.load();
        return;
      }
      configureAuth(auth);
    } catch (error) {
      $('boot').textContent = legacyT('Cannot connect to Orca Console: ', 'เชื่อมต่อ Orca Console ไม่ได้: ') + localizedApiError(error);
    }
  }

  App.setLegacyLanguage = setLegacyLanguage;
  App.legacyLanguage = legacyLanguage;
  App.legacyT = legacyT;
  App.saveProfile = saveProfile;
  App.activateProfile = activateProfile;
  App.switchProfile = switchProfile;
  App.deleteProfile = deleteProfile;
  App.revertProfile = revertProfile;
  App.newProfile = newProfile;
  App.copyProfile = copyProfile;
  App.localizeStaticCopy = localizeStaticCopy;
  App.configureAuth = configureAuth;
  App.showLockout = showLockout;
  App.togglePasswordVisibility = togglePasswordVisibility;
  App.localizedApiError = localizedApiError;
  App.apiErrorCodes = Object.keys(API_ERROR_MESSAGES);
  App.ownerReauthErrorMessage = ownerReauthErrorMessage;
  App.renderProfileView = renderProfileView;
  global.OrcaApp = App;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof window !== 'undefined' ? window : globalThis);

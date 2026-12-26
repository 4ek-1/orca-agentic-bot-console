/*
 * profile-editor-state.js - pure profile editor state machine (OABC P3, G2)
 *
 * One editor controller shared by the Legacy and OABC surfaces. This module
 * owns no DOM, no network and no timers: `transition` is a pure reducer that
 * returns the next state plus the effects the adapter must perform. The old
 * editor in public/app.js keeps owning live requests until the switch step, so
 * loading this script changes nothing the user sees.
 *
 * Public interface (global `OrcaProfileEditorState`):
 *   createState(options?)        -> { state } in Empty (E) / Idle (I), Unknown
 *                                   selection and empty tickets/records.
 *   transition(state, event)     -> { state, effects }
 *   view(state)                  -> current draft/base, picker, selection,
 *                                   status, notice and derived guards.
 *   message(lang, id, params?)   -> localized EN/TH text for a stable ID.
 *
 * Events are the section-2 table discriminants plus normalized replies, Edit
 * with a detached draft, and app-owned auth loss/resume. Every reply carries
 * the request id that was emitted in the matching request effect; ownership
 * (request id, operation, record, view generation, decision revision) is
 * checked before any state changes, and unmatched replies are ignored.
 *
 * Base states: E (Empty), N (NeverSaved), C (Clean), D (Dirty).
 * Notice states: I (Idle), Q (Checking), F (CheckFailed), R (Compared),
 * K (Kept), G (Gone). Pending write states are derived from `pendingWrite`:
 * Free / Saving / Activating / Deleting.
 *
 * No message is ever mutated into an older one: effects carry a stable
 * message ID plus parameters, and the renderer localizes them.
 */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------------------
  // EN / TH messages (design section 4). IDs are stable.
  // ---------------------------------------------------------------------------

  var MESSAGES = {
    SAVE_FIRST: {
      en: 'Save your changes first, then activate the profile.',
      th: 'บันทึกการแก้ไขก่อน แล้วจึงเปิดใช้งานโปรไฟล์'
    },
    SAVED: {
      en: 'Profile saved. If this profile is the active one, the change is already in use.',
      th: 'บันทึกโปรไฟล์แล้ว หากโปรไฟล์นี้กำลังใช้งาน การแก้ไขมีผลแล้ว'
    },
    SAVED_MORE: {
      en: 'Profile saved. If this profile is active, those changes are already in use. Changes made while saving still need to be saved.',
      th: 'บันทึกโปรไฟล์แล้ว หากโปรไฟล์นี้กำลังใช้งาน การแก้ไขที่บันทึกมีผลแล้ว การแก้ไขระหว่างบันทึกยังต้องกดบันทึกอีกครั้ง'
    },
    ACTIVE: {
      en: 'Profile activated.',
      th: 'เปิดใช้งานโปรไฟล์แล้ว'
    },
    DELETED: {
      en: 'Profile deleted.',
      th: 'ลบโปรไฟล์แล้ว'
    },
    DISCARDED: {
      en: 'Changes discarded.',
      th: 'ยกเลิกการแก้ไขแล้ว'
    },
    SENDING: {
      en: 'Sending your request…',
      th: 'กำลังส่งคำขอ…'
    },
    BUSY: {
      en: 'Wait for the current action to finish, then try again.',
      th: 'รอให้การดำเนินการปัจจุบันเสร็จ แล้วลองอีกครั้ง'
    },
    ACTION_CHANGED: {
      en: 'The editor changed while this dialog was open. Open the action again.',
      th: 'มีการเปลี่ยนแปลงในตัวแก้ไขระหว่างเปิดกล่องนี้ กรุณาเปิดคำสั่งอีกครั้ง'
    },
    SAVE_CONFLICT: {
      en: 'This save was not applied. Your draft is still here.',
      th: 'คำขอบันทึกครั้งนี้ไม่มีผล ฉบับร่างของคุณยังอยู่'
    },
    ACTIVATE_REJECTED: {
      en: 'This Activate request did not change the active selection. It did not change your saved profile.',
      th: 'คำขอเปิดใช้งานครั้งนี้ไม่ได้เปลี่ยนการเลือกโปรไฟล์ที่ใช้งาน และไม่ได้แก้ไขโปรไฟล์ที่บันทึกไว้'
    },
    DELETE_CONFLICT: {
      en: 'This delete was not applied. Your draft is still here.',
      th: 'คำขอลบครั้งนี้ไม่มีผล ฉบับร่างของคุณยังอยู่'
    },
    CHECKING: {
      en: 'Checking the latest saved values…',
      th: 'กำลังตรวจสอบค่าล่าสุด…'
    },
    CHECK_FAILED: {
      en: 'The latest values could not be read just now. Load the latest values to try again.',
      th: 'อ่านค่าล่าสุดไม่ได้ในขณะนี้ โหลดค่าล่าสุดเพื่อลองอีกครั้ง'
    },
    SELECTION_UNKNOWN: {
      en: 'Load the latest values to see which profile is active before changing the selection or deleting a saved profile.',
      th: 'โหลดค่าล่าสุดเพื่อดูว่าโปรไฟล์ใดกำลังใช้งาน ก่อนเปลี่ยนการเลือกหรือลบโปรไฟล์ที่บันทึกไว้'
    },
    LOAD_REQUIRED: {
      en: 'Load the latest values before continuing.',
      th: 'โหลดค่าล่าสุดก่อนดำเนินการต่อ'
    },
    REVIEW_FIRST: {
      en: 'Review the latest values in this notice before continuing.',
      th: 'ตรวจสอบค่าล่าสุดในข้อความนี้ก่อนดำเนินการต่อ'
    },
    REVIEW_READY: {
      en: 'Review the latest saved values below.',
      th: 'ตรวจสอบค่าล่าสุดที่บันทึกไว้ด้านล่าง'
    },
    KEEP_HINT: {
      en: 'Your draft stays here. Review these values and choose the action again when ready.',
      th: 'ฉบับร่างของคุณยังอยู่ ตรวจสอบค่าเหล่านี้ แล้วกดคำสั่งอีกครั้งเมื่อพร้อม'
    },
    VERSION_CHANGED_PROFILE: {
      en: 'The saved profile has a new version, but its saved values are unchanged.',
      th: 'โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน'
    },
    VERSION_CHANGED_SELECTION: {
      en: 'The active selection has a new version, but the active profile is still “{selection}”.',
      th: 'การเลือกโปรไฟล์ที่ใช้งานเป็นรุ่นใหม่ แต่โปรไฟล์ที่ใช้งานยังเป็น “{selection}”'
    },
    VERSION_CHANGED_NO_SELECTION: {
      en: 'The active selection has a new version, but there is still no active profile.',
      th: 'การเลือกโปรไฟล์ที่ใช้งานเป็นรุ่นใหม่ แต่ยังไม่มีโปรไฟล์ที่ใช้งาน'
    },
    GONE_HINT: {
      en: 'This profile no longer exists on the server. You can duplicate the draft or discard it.',
      th: 'โปรไฟล์นี้ไม่มีอยู่บนเซิร์ฟเวอร์แล้ว คุณทำสำเนาฉบับร่างหรือทิ้งฉบับร่างได้'
    },
    STAGED_ABSENT: {
      en: 'No saved copy was found for this draft.',
      th: 'ไม่พบโปรไฟล์ที่บันทึกไว้สำหรับฉบับร่างนี้'
    },
    REJECTED: {
      en: 'The server rejected the request.',
      th: 'เซิร์ฟเวอร์ปฏิเสธคำขอ'
    },
    SIGN_IN: {
      en: 'Sign in or pair again to continue.',
      th: 'เข้าสู่ระบบหรือจับคู่ใหม่เพื่อดำเนินการต่อ'
    },
    UNKNOWN_SAVE: {
      en: 'Could not confirm whether the profile was saved. Check the latest values before trying again.',
      th: 'ยืนยันไม่ได้ว่าบันทึกโปรไฟล์สำเร็จหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง'
    },
    UNKNOWN_ACTIVATE: {
      en: 'Could not confirm whether the active selection changed. Check the latest values before trying again.',
      th: 'ยืนยันไม่ได้ว่าการเลือกโปรไฟล์ที่ใช้งานเปลี่ยนหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง'
    },
    UNKNOWN_DELETE: {
      en: 'Could not confirm whether the profile was deleted. Check the latest values before trying again.',
      th: 'ยืนยันไม่ได้ว่าลบโปรไฟล์สำเร็จหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง'
    },
    DELETE_PARTIAL_CHECKING: {
      en: 'The delete was only partly applied: part of the profile was already removed. Checking what remains…',
      th: 'ลบโปรไฟล์ได้เพียงบางส่วน: ข้อมูลบางส่วนถูกลบไปแล้ว กำลังตรวจสอบว่ายังเหลืออะไร'
    },
    DELETE_PARTIAL_PROFILE_REMAINS: {
      en: 'The delete was only partly applied. Part of the profile was already removed, and the profile is still in the saved list.',
      th: 'ลบโปรไฟล์ได้เพียงบางส่วน ข้อมูลบางส่วนถูกลบไปแล้ว และโปรไฟล์ยังอยู่ในรายการที่บันทึกไว้'
    },
    DELETE_PARTIAL_PROFILE_ABSENT: {
      en: 'The delete was only partly applied. Part of the profile was already removed, and the profile is no longer in the saved list.',
      th: 'ลบโปรไฟล์ได้เพียงบางส่วน ข้อมูลบางส่วนถูกลบไปแล้ว และโปรไฟล์ไม่อยู่ในรายการที่บันทึกไว้อีกต่อไป'
    },
    DELETE_PARTIAL_READ_FAILED: {
      en: 'The delete was only partly applied: part of the profile was already removed. The remaining data could not be checked just now. Load the latest values before trying again.',
      th: 'ลบโปรไฟล์ได้เพียงบางส่วน: ข้อมูลบางส่วนถูกลบไปแล้ว แต่ตรวจสอบข้อมูลที่เหลือไม่ได้ในขณะนี้ โหลดค่าล่าสุดก่อนลองอีกครั้ง'
    },
    LATEST: {
      en: 'Latest values loaded.',
      th: 'โหลดค่าล่าสุดแล้ว'
    },
    DELETE_CONFIRM: {
      en: 'Delete the profile “{profile}”?',
      th: 'ลบโปรไฟล์ “{profile}” หรือไม่'
    },
    DELETE_DRAFT: {
      en: 'Delete “{profile}” and discard its unsaved changes?',
      th: 'ลบโปรไฟล์ “{profile}” และทิ้งการแก้ไขที่ยังไม่บันทึกหรือไม่'
    },
    DELETE_SELECTION: {
      en: 'Active profile: {selection}',
      th: 'โปรไฟล์ที่ใช้งาน: {selection}'
    },
    DISCARD_NEW: {
      en: 'This profile has never been saved. Discard your changes?',
      th: 'โปรไฟล์นี้ยังไม่เคยบันทึก ต้องการทิ้งการแก้ไขหรือไม่'
    },
    DISCARD: {
      en: 'Discard your changes?',
      th: 'ทิ้งการแก้ไขหรือไม่'
    },
    DISCARD_LATEST: {
      en: 'Load the latest values and discard the current draft?',
      th: 'โหลดค่าล่าสุดและทิ้งฉบับร่างปัจจุบันหรือไม่'
    },
    STAGED: {
      en: 'Draft created. Remember to save it.',
      th: 'สร้างฉบับร่างแล้ว อย่าลืมกดบันทึก'
    },
    STAGED_BACKGROUND: {
      en: 'Draft added. Open it from the profile list.',
      th: 'เพิ่มฉบับร่างแล้ว เปิดได้จากรายการโปรไฟล์'
    },
    STAGE_FAILED: {
      en: 'Could not create a draft.',
      th: 'สร้างฉบับร่างไม่ได้'
    },
    LOAD: {
      en: 'Load latest values',
      th: 'โหลดค่าล่าสุด'
    },
    KEEP: {
      en: 'Keep my draft',
      th: 'เก็บฉบับร่างของฉัน'
    },
    BACK: {
      en: 'Back to comparison',
      th: 'กลับไปเปรียบเทียบ'
    },
    REVIEW_SAVE: {
      en: 'Save my draft over the latest version',
      th: 'บันทึกฉบับร่างทับค่าล่าสุด'
    },
    REVIEW_ACTIVATE: {
      en: 'Activate the reviewed version',
      th: 'เปิดใช้งานโปรไฟล์รุ่นที่ตรวจแล้ว'
    },
    REVIEW_DELETE: {
      en: 'Delete the reviewed version',
      th: 'ลบโปรไฟล์รุ่นที่ตรวจแล้ว'
    },
    SELECTION_OBSERVED: {
      en: 'Latest active profile',
      th: 'โปรไฟล์ที่ใช้งานล่าสุด'
    },
    SELECTION_UNKNOWN_LABEL: {
      en: 'Active profile unknown',
      th: 'ยังไม่ทราบว่าโปรไฟล์ใดกำลังใช้งาน'
    },
    SELECTION_NONE: {
      en: 'No active profile',
      th: 'ไม่มีโปรไฟล์ที่ใช้งาน'
    },
    TARGET_RESULT: {
      en: '{profile} — {result}',
      th: '{profile} — {result}'
    }
  };

  var MESSAGE_IDS = Object.keys(MESSAGES);

  function messageText(lang, id, params) {
    var entry = MESSAGES[id];
    if (!entry) return '';
    var text = lang === 'en' ? entry.en : entry.th;
    if (!params) return text;
    return text.replace(/\{([a-zA-Z0-9_]+)\}/g, function (match, key) {
      return Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match;
    });
  }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function clone(value) {
    if (Array.isArray(value)) {
      var list = [];
      for (var i = 0; i < value.length; i += 1) list.push(clone(value[i]));
      return list;
    }
    if (value && typeof value === 'object') {
      var out = {};
      for (var key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = clone(value[key]);
      }
      return out;
    }
    return value;
  }

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function unknownSelection() {
    return { known: false, activeId: null, activeLabel: null, revision: null };
  }

  function emptyNotice() {
    return {
      kind: 'I',
      operation: null,
      resultId: null,
      inspected: null,
      attempted: null,
      loadingLatest: false
    };
  }

  function newRecord(key, profileId, label, staged) {
    return {
      key: key,
      profileId: profileId,
      label: label || profileId || '',
      staged: !!staged,
      base: null,
      draft: null,
      dirty: false,
      notice: emptyNotice(),
      decision: 0,
      editCount: 0,
      lastMessage: null
    };
  }

  function createState(options) {
    options = options || {};
    return {
      version: 1,
      language: options.language === 'th' ? 'th' : 'en',
      records: {},
      recordOrder: [],
      currentKey: null,
      viewGeneration: 0,
      selection: unknownSelection(),
      picker: [],
      pendingWrite: null,
      pendingReads: {},
      pendingEmptyRead: null,
      pendingTemplate: null,
      dialog: null,
      reload: { pending: null, lastApplied: 0, nextId: 0 },
      cacheGeneration: 0,
      nextKey: 0,
      nextRequestId: 0,
      nextDialogId: 0,
      auth: { lost: false },
      noticeSeq: 0
    };
  }

  function current(state) {
    if (!state.currentKey) return null;
    return state.records[state.currentKey] || null;
  }

  function baseState(record) {
    if (!record) return 'E';
    if (!record.base) return 'N';
    return record.dirty ? 'D' : 'C';
  }

  function findRetainedByProfile(state, profileId) {
    for (var i = 0; i < state.recordOrder.length; i += 1) {
      var record = state.records[state.recordOrder[i]];
      if (record && record.profileId === profileId) return record;
    }
    return null;
  }

  function addRecord(state, record) {
    state.records[record.key] = record;
    if (state.recordOrder.indexOf(record.key) < 0) state.recordOrder.push(record.key);
    return record;
  }

  function removeRecord(state, key) {
    delete state.records[key];
    var index = state.recordOrder.indexOf(key);
    if (index >= 0) state.recordOrder.splice(index, 1);
    delete state.pendingReads[key];
    if (state.pendingWrite && state.pendingWrite.recordKey === key) state.pendingWrite = null;
    if (state.dialog && state.dialog.key === key) state.dialog = null;
  }

  function nextRecordKey(state) {
    state.nextKey += 1;
    return 'record-' + state.nextKey;
  }

  function nextRequestId(state) {
    state.nextRequestId += 1;
    return 'req-' + state.nextRequestId;
  }

  function nextDialogId(state) {
    state.nextDialogId += 1;
    return 'dialog-' + state.nextDialogId;
  }

  function noticeSeq(state) {
    state.noticeSeq += 1;
    return state.noticeSeq;
  }

  // ---------------------------------------------------------------------------
  // Effects
  // ---------------------------------------------------------------------------

  function pushMessage(state, effects, id, params, extra) {
    var effect = {
      type: 'message',
      id: id,
      params: params || {},
      text: messageText(state.language, id, params)
    };
    if (extra) {
      for (var key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) effect[key] = extra[key];
      }
    }
    effects.push(effect);
    return effect;
  }

  function pushDetached(state, effects, record, id, params, textOverride) {
    var text = typeof textOverride === 'string' && textOverride
      ? textOverride
      : messageText(state.language, id, params);
    var wrapped = messageText(state.language, 'TARGET_RESULT', {
      profile: record.label || record.profileId,
      result: text
    });
    return pushMessage(state, effects, id, params, {
      key: record.key,
      label: record.label || record.profileId,
      detached: true,
      wrapper: 'TARGET_RESULT',
      wrapperText: wrapped,
      text: text
    });
  }

  function busy(state, effects) {
    pushMessage(state, effects, 'BUSY');
  }

  function checking(state, effects) {
    pushMessage(state, effects, 'CHECKING');
  }

  function setNotice(state, record, kind, options) {
    options = options || {};
    record.notice = {
      kind: kind,
      operation: options.operation || null,
      resultId: options.resultId || null,
      inspected: options.inspected || null,
      attempted: options.attempted ? clone(options.attempted) : null,
      loadingLatest: !!options.loadingLatest,
      seq: noticeSeq(state)
    };
  }

  function pushFocus(state, effects, record, target) {
    effects.push({
      type: 'focus',
      target: target,
      key: record ? record.key : null,
      generation: state.viewGeneration,
      decision: record ? record.decision : null
    });
  }

  function closeOpenDialog(state, effects) {
    if (!state.dialog) return;
    effects.push({ type: 'closeDialog', dialogId: state.dialog.id });
    state.dialog = null;
  }

  function validProfileProof(profile, revision) {
    return validProjectedProfile(profile) && validProof(revision);
  }

  function validProof(value) {
    return typeof value === 'string' && value !== '';
  }

  // Section 6 adapter boundary: a projected profile is a JSON object with
  // schemaVersion 2, a nonempty string id, a string name, a departments object
  // and a blocked array.
  function validProjectedProfile(profile) {
    return isObject(profile)
      && profile.schemaVersion === 2
      && typeof profile.id === 'string' && profile.id !== ''
      && typeof profile.name === 'string'
      && isObject(profile.departments)
      && Array.isArray(profile.blocked);
  }

  // Normalize one entry of the published `/api/state` list. The route spreads
  // the projected profile and adds `revision` beside it (src/routes.ts:3310).
  // Returns null when the entry is not a valid projected profile with a proof.
  function normalizeWireEntry(entry) {
    if (!validProfileProof(entry, entry && entry.revision)) return null;
    var profile = clone(entry);
    delete profile.revision;
    return {
      id: entry.id,
      label: entry.name || entry.id,
      profile: profile,
      revision: entry.revision,
      staged: false
    };
  }

  // The selection comes only from the wire fields `active` and
  // `activeRevision`: explicit null means a known empty selection, an object
  // with a nonempty id means that profile, and anything else is Unknown. A
  // normalized event cannot smuggle a known selection in without `active`.
  function wireSelection(reply, profiles) {
    if (!isObject(reply) || !('active' in reply)) return unknownSelection();
    var revision = reply.activeRevision;
    if (!validProof(revision)) return unknownSelection();
    var active = reply.active;
    if (active === null) {
      return { known: true, activeId: null, activeLabel: null, revision: revision };
    }
    if (!isObject(active) || typeof active.id !== 'string' || active.id === '') {
      return unknownSelection();
    }
    var label = typeof active.name === 'string' && active.name ? active.name : labelForId(profiles, active.id);
    return { known: true, activeId: active.id, activeLabel: label || null, revision: revision };
  }

  // Section 6: validate a full state read once at the adapter boundary. The
  // published wire shape is a flat projected-profile list plus `active` and
  // `activeRevision`; the normalized result is what read success events carry.
  function validateStateRead(reply) {
    if (!isObject(reply) || !Array.isArray(reply.profiles)) {
      return { valid: false, profiles: [], selection: unknownSelection() };
    }
    var profiles = [];
    for (var i = 0; i < reply.profiles.length; i += 1) {
      var entry = normalizeWireEntry(reply.profiles[i]);
      if (!entry) return { valid: false, profiles: [], selection: unknownSelection() };
      profiles.push(entry);
    }
    return {
      valid: true,
      profiles: profiles,
      selection: wireSelection(reply, profiles)
    };
  }

  function validateSaveSuccess(reply, sentProfileId) {
    if (!isObject(reply) || !validProjectedProfile(reply.profile) || !validProof(reply.revision)) {
      return { valid: false };
    }
    if (typeof sentProfileId !== 'string' || reply.profile.id !== sentProfileId) {
      return { valid: false };
    }
    return { valid: true, profile: clone(reply.profile), revision: reply.revision };
  }

  function validateActivateSuccess(reply) {
    if (!isObject(reply) || !validProof(reply.activeRevision)) return { valid: false };
    return { valid: true, activeRevision: reply.activeRevision };
  }

  function validateDeleteSuccess(reply) {
    return { valid: isObject(reply) && reply.ok === true };
  }

  function validateTemplateSuccess(reply, existingIds) {
    if (!isObject(reply) || !validProjectedProfile(reply.profile) || !validProof(reply.profile.id)) {
      return { valid: false };
    }
    var ids = existingIds || [];
    for (var i = 0; i < ids.length; i += 1) {
      if (ids[i] === reply.profile.id) return { valid: false };
    }
    return { valid: true, profile: clone(reply.profile) };
  }

  function validCandidate(event) {
    var profile = isObject(event.profile) ? event.profile : null;
    return validProfileProof(profile, event.revision);
  }

  function clearNotice(record) {
    record.notice = emptyNotice();
  }

  function hasPendingWork(state, record) {
    if (!record) return false;
    if (state.pendingWrite && state.pendingWrite.recordKey === record.key) return true;
    if (state.pendingReads[record.key]) return true;
    if (state.dialog && state.dialog.key === record.key) return true;
    if (state.pendingTemplate && state.pendingTemplate.key === record.key) return true;
    return false;
  }

  function blocksActions(state) {
    return !!(state.pendingWrite || state.pendingTemplate || state.dialog);
  }

  function heldRead(state, record) {
    return !!(record && state.pendingReads[record.key]);
  }

  // Guard 2.4: a held comparison or Load latest on the record, or a held
  // Load latest on the empty editor, answers CHECKING for every action that
  // would open a dialog (Save, clean Activate, Delete, Discard, New,
  // Duplicate) before any notice overlay. A held Settings reload is not an
  // editor read and does not block a dialog (guard 11.2).
  function heldEditorRead(state) {
    var record = current(state);
    if (record) return !!state.pendingReads[record.key];
    return !!state.pendingEmptyRead;
  }

  // ---------------------------------------------------------------------------
  // Reply normalization
  // ---------------------------------------------------------------------------

  // Read success events are already normalized by the adapter (§6), so the
  // reducer does not re-validate or re-map the list. It only clones where it
  // stores data.
  function readProfiles(event) {
    return Array.isArray(event.profiles) ? event.profiles : [];
  }

  function labelForId(profiles, id) {
    if (!id) return null;
    for (var i = 0; i < profiles.length; i += 1) {
      if (profiles[i].id === id) return profiles[i].label;
    }
    return null;
  }

  // Read success events are normalized by the adapter (§6): the list entries
  // and the selection were validated once before this event was emitted. The
  // reducer trusts them and does not repeat proof, id or label validation; it
  // only coalesces a non-object / explicitly unknown selection to Unknown.
  function readSelection(event) {
    var source = isObject(event.selection) ? event.selection : null;
    if (!source || source.known !== true) return unknownSelection();
    return {
      known: true,
      activeId: source.activeId === undefined ? null : source.activeId,
      activeLabel: source.activeLabel || null,
      revision: source.revision
    };
  }

  function findProfile(profiles, id) {
    for (var i = 0; i < profiles.length; i += 1) {
      if (profiles[i].id === id) return profiles[i];
    }
    return null;
  }

  function refreshPicker(state, profiles) {
    state.picker = [];
    for (var i = 0; i < profiles.length; i += 1) {
      state.picker.push({
        id: profiles[i].id,
        label: profiles[i].label,
        profile: clone(profiles[i].profile),
        revision: profiles[i].revision,
        staged: false
      });
    }
    // Keep staged drafts that only live in memory, and retained off-screen
    // drafts whose id the validated list no longer contains. The latter stay
    // reachable in the picker without adopting any stale saved proof (their
    // entry carries no revision, so the fallback and picker-open validators
    // never treat it as a saved target).
    for (var j = 0; j < state.recordOrder.length; j += 1) {
      var record = state.records[state.recordOrder[j]];
      if (!record || !record.draft) continue;
      if (!record.staged) {
        // Off-screen retained drafts whose id the validated list no longer
        // contains stay reachable here; the current record is already shown
        // in the editor, and a clean idle record has nothing to recover.
        if (record.key === state.currentKey) continue;
        if (!record.dirty && record.notice.kind === 'I') continue;
      }
      var exists = false;
      for (var k = 0; k < state.picker.length; k += 1) {
        if (state.picker[k].id === record.profileId) exists = true;
      }
      if (!exists) {
        state.picker.push({
          id: record.profileId,
          label: record.label,
          profile: clone(record.draft),
          revision: null,
          staged: record.staged
        });
      }
    }
  }

  function publishPickerEntry(state, record, profile, revision) {
    state.picker = state.picker.filter(function (entry) {
      return entry && entry.id !== record.profileId && entry.id !== profile.id;
    });
    state.picker.push({
      id: profile.id,
      label: profile.name || record.label || profile.id,
      profile: clone(profile),
      revision: revision,
      staged: false
    });
    record.profileId = profile.id;
    record.label = profile.name || record.label;
    record.staged = false;
  }

  function removePickerEntry(state, id) {
    state.picker = state.picker.filter(function (entry) {
      return !entry || entry.id !== id;
    });
  }

  function removeStagedPickerEntry(state, record) {
    if (!record) return;
    state.picker = state.picker.filter(function (entry) {
      return !entry || !(entry.staged && entry.id === record.profileId);
    });
  }

  // Every picker entry must carry a saved proof or belong to a record that is
  // still retained. A revisionless entry left behind after its retained draft
  // was removed is dead: opening it can only fail, so drop it.
  function prunePickerEntries(state) {
    var retained = {};
    for (var i = 0; i < state.recordOrder.length; i += 1) {
      var record = state.records[state.recordOrder[i]];
      if (record) retained[record.profileId] = true;
    }
    state.picker = state.picker.filter(function (entry) {
      if (!entry) return false;
      if (validProof(entry.revision)) return true;
      return !!retained[entry.id];
    });
  }

  // The one removal path for Delete success, staged Delete and confirmed
  // Discard. A successful server Delete removes that target id whatever its
  // revision: the saved row the user confirmed is gone even when a newer
  // validated list recreated the same id. Discard and staged Delete are local:
  // they remove only the record and the entry that record owns, so a saved
  // entry from a newer accepted list survives. Every path then drops picker
  // entries that have neither a saved proof nor a retained record.
  function removeRecordAndEntry(state, record, mode) {
    if (!record) return false;
    var deleting = mode === 'delete';
    if (record.staged) {
      removeStagedPickerEntry(state, record);
    } else if (record.base) {
      var entry = savedPickerEntry(state, record.profileId);
      if (deleting) removePickerEntry(state, record.profileId);
      else if (entry && entry.revision === record.base.revision) removePickerEntry(state, record.profileId);
    } else if (deleting) {
      removePickerEntry(state, record.profileId);
    }
    var wasCurrent = state.currentKey === record.key;
    removeRecord(state, record.key);
    if (wasCurrent) state.currentKey = null;
    prunePickerEntries(state);
    return wasCurrent;
  }

  function retainedByProfileId(state, id) {
    if (!id) return null;
    for (var i = 0; i < state.recordOrder.length; i += 1) {
      var record = state.records[state.recordOrder[i]];
      if (record && record.profileId === id && record.key !== state.currentKey) return record;
    }
    return null;
  }

  function savedPickerEntry(state, id) {
    for (var i = 0; i < state.picker.length; i += 1) {
      var entry = state.picker[i];
      if (entry && !entry.staged && entry.id === id
        && typeof entry.revision === 'string' && entry.revision) return entry;
    }
    return null;
  }

  function openPickerFallback(state, effects) {
    if (state.currentKey) return;
    // Guard 10.2: the saved list chooses the id first - the known active id
    // when it is listed, otherwise the first saved target - and only then is a
    // retained record reused for that id. A retained draft whose id is missing
    // from the validated list is not opened here; refreshPicker keeps it
    // reachable in the picker so its own draft is still recoverable.
    var activeId = state.selection && state.selection.known ? state.selection.activeId : null;
    var chosen = activeId ? savedPickerEntry(state, activeId) : null;
    if (!chosen) {
      for (var i = 0; i < state.picker.length; i += 1) {
        var entry = state.picker[i];
        if (entry && !entry.staged && typeof entry.revision === 'string' && entry.revision) {
          chosen = entry;
          break;
        }
      }
    }
    if (chosen) {
      var retained = retainedByProfileId(state, chosen.id);
      if (retained) {
        openRecord(state, retained, effects);
        effects.push({ type: 'refillDraft', key: state.currentKey });
        return;
      }
      // The picker list was normalized by the adapter boundary already; the
      // removal fallback installs that member directly instead of validating
      // the same normalized copy again.
      openNormalizedEntry(state, chosen, effects);
      effects.push({ type: 'refillDraft', key: state.currentKey });
      return;
    }
    // Nothing saved is left: E plus the draft-only template request (amended
    // guard 10.2, removal fallback).
    requestInitialTemplate(state, effects);
  }

  // ---------------------------------------------------------------------------
  // Read requests
  // ---------------------------------------------------------------------------

  function stateReadPath(state) {
    return '/api/state?lang=' + state.language;
  }

  function startComparison(state, record, operation, resultId, effects, attempted) {
    var requestId = nextRequestId(state);
    var originNotice = clone(record.notice);
    var superseded = state.pendingReads[record.key];
    if (superseded) effects.push({ type: 'cancelRead', requestId: superseded.requestId, key: record.key });
    delete state.pendingReads[record.key];
    // Q never owns an inspected snapshot; a pending Load latest may hold the
    // previous R/K comparison through its ticket instead (section 1).
    setNotice(state, record, 'Q', {
      operation: operation,
      resultId: resultId,
      inspected: null,
      attempted: attempted || null
    });
    record.decision += 1;
    if (resultId) {
      record.lastMessage = {
        id: resultId,
        text: messageText(state.language, resultId),
        label: record.label
      };
    }
    state.pendingReads[record.key] = {
      requestId: requestId,
      recordKey: record.key,
      viewGeneration: state.viewGeneration,
      decision: record.decision,
      operation: 'Comparison',
      originNotice: originNotice
    };
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: 'StateRead',
      purpose: 'comparison',
      method: 'GET',
      path: stateReadPath(state),
      body: null,
      targetKey: record.key
    });
    pushMessage(state, effects, 'CHECKING');
  }

  function startLatest(state, record, effects) {
    var requestId = nextRequestId(state);
    var originNotice = record ? clone(record.notice) : emptyNotice();
    var ticket = {
      requestId: requestId,
      recordKey: record ? record.key : null,
      viewGeneration: state.viewGeneration,
      decision: record ? record.decision : 0,
      operation: 'Latest',
      originNotice: originNotice,
      originInspected: originNotice.inspected || null,
      startedFromRK: originNotice.kind === 'R' || originNotice.kind === 'K'
    };
    if (record) {
      var superseded = state.pendingReads[record.key];
      if (superseded) effects.push({ type: 'cancelRead', requestId: superseded.requestId, key: record.key });
      delete state.pendingReads[record.key];
      state.pendingReads[record.key] = ticket;
      record.notice.loadingLatest = true;
    } else {
      state.pendingEmptyRead = ticket;
    }
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: 'StateRead',
      purpose: 'latest',
      method: 'GET',
      path: stateReadPath(state),
      body: null,
      targetKey: record ? record.key : null
    });
    pushMessage(state, effects, 'CHECKING');
  }

  function takeComparisonTicket(state, event, effects) {
    var record = current(state);
    if (!record) return null;
    var ticket = state.pendingReads[record.key];
    if (!ticket || ticket.operation !== 'Comparison' || ticket.requestId !== event.requestId) return null;
    if (event.targetKey !== record.key) return null;
    if (ticket.viewGeneration !== state.viewGeneration) {
      delete state.pendingReads[record.key];
      return null;
    }
    delete state.pendingReads[record.key];
    return { ticket: ticket, record: record };
  }

  function takeLatestTicket(state, event) {
    var record = current(state);
    if (!record) {
      var empty = state.pendingEmptyRead;
      if (!empty || empty.requestId !== event.requestId) return null;
      if (event.targetKey !== null) return null;
      state.pendingEmptyRead = null;
      return { ticket: empty, record: null, stale: false };
    }
    var ticket = state.pendingReads[record.key];
    if (!ticket || ticket.operation !== 'Latest' || ticket.requestId !== event.requestId) return null;
    if (event.targetKey !== record.key) return null;
    delete state.pendingReads[record.key];
    record.notice.loadingLatest = false;
    if (ticket.decision !== record.decision || ticket.viewGeneration !== state.viewGeneration) {
      return { ticket: ticket, record: record, stale: true };
    }
    return { ticket: ticket, record: record, stale: false };
  }

  function failCheckingNotice(state, record, effects) {
    if (!record || record.notice.kind !== 'Q') return;
    setNotice(state, record, 'F', {
      operation: record.notice.operation,
      resultId: record.notice.resultId,
      inspected: null,
      attempted: record.notice.attempted
    });
    record.decision += 1;
  }

  function cancelReadsFor(state, record, effects, toFailed) {
    if (!record) return;
    var ticket = state.pendingReads[record.key];
    if (!ticket) return;
    delete state.pendingReads[record.key];
    record.notice.loadingLatest = false;
    effects.push({ type: 'cancelRead', requestId: ticket.requestId, key: record.key });
    if (toFailed) failCheckingNotice(state, record, effects);
  }

  function cancelEmptyRead(state, effects) {
    var ticket = state.pendingEmptyRead;
    if (!ticket) return;
    state.pendingEmptyRead = null;
    effects.push({ type: 'cancelRead', requestId: ticket.requestId, key: null });
  }

  function cancelLatestRead(state, record, effects) {
    if (!record) return;
    var ticket = state.pendingReads[record.key];
    if (!ticket || ticket.operation !== 'Latest') return;
    delete state.pendingReads[record.key];
    record.notice.loadingLatest = false;
    effects.push({ type: 'cancelRead', requestId: ticket.requestId, key: record.key });
    // A canceled Q has an F fallback in the table: the owner must not stay
    // Checking with no ticket (guard 1.3 / 5.2).
    failCheckingNotice(state, record, effects);
  }

  // ---------------------------------------------------------------------------
  // Settings reload
  // ---------------------------------------------------------------------------

  function reloadEligible(state) {
    var record = current(state);
    if (state.pendingWrite || state.pendingTemplate || state.dialog) return false;
    if (state.pendingEmptyRead) return false;
    if (record && (baseState(record) !== 'C' || record.notice.kind !== 'I')) return false;
    if (record && state.pendingReads[record.key]) return false;
    return true;
  }

  function startReload(state, effects, purpose, followUp) {
    state.reload.nextId += 1;
    var requestId = 'reload-' + state.reload.nextId;
    var record = current(state);
    var ticketPurpose = purpose === 'resume' ? 'resume' : 'settings';
    var isFollowUp = !!followUp && ticketPurpose === 'settings';
    // 363 P (design 363-RENDER-DESIGN): an ordinary Settings reload started
    // while a Save is pending, or outstanding at Save dispatch, earns one fresh
    // ordinary-path read when that Save settles. The bit is consumed once. A
    // tagged follow-up is not ordinary and can never earn another read.
    if (ticketPurpose === 'settings' && !isFollowUp && state.pendingWrite
      && state.pendingWrite.operation === 'Save') {
      state.pendingWrite.reloadSkipped = true;
    }
    state.reload.pending = {
      requestId: requestId,
      purpose: ticketPurpose,
      followUp: isFollowUp,
      viewGeneration: state.viewGeneration,
      cacheGeneration: state.cacheGeneration,
      key: record ? record.key : null,
      decision: record ? record.decision : 0,
      eligible: reloadEligible(state),
      // Guard 11.4: auth resume with any record, current or retained off
      // screen, keeps every draft, pair, notice and selection. Only a session
      // that had no record at all runs Initial.
      hadRecord: state.recordOrder.length > 0,
      hadCurrent: !!record
    };
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: 'Reload',
      purpose: ticketPurpose,
      followUp: isFollowUp,
      method: 'GET',
      path: stateReadPath(state),
      body: null,
      targetKey: record ? record.key : null
    });
  }

  function followUpSkippedSaveReload(state, effects, pending) {
    if (!pending || pending.operation !== 'Save' || !pending.reloadSkipped) return;
    pending.reloadSkipped = false;
    if (state.auth.lost) return;
    startReload(state, effects, 'settings', true);
  }

  function applyReloadSuccess(state, event, effects) {
    var pending = state.reload.pending;
    if (!pending || pending.requestId !== event.requestId) return;
    if (event.targetKey !== pending.key) return;
    var profiles = readProfiles(event);
    var valid = event.valid !== false;
    state.reload.pending = null;
    if (!valid) {
      effects.push({ type: 'settingsError', requestId: event.requestId, reason: 'invalid-list' });
      return;
    }
    // Older cache replies cannot replace newer accepted data (section 1).
    if (pending.cacheGeneration !== state.cacheGeneration) {
      effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: false, stale: true });
      return;
    }
    var requestNumber = parseInt(String(event.requestId).replace(/^reload-/, ''), 10) || 0;
    if (requestNumber && requestNumber < state.reload.lastApplied) return;
    state.reload.lastApplied = requestNumber || state.reload.lastApplied;
    state.cacheGeneration += 1;
    refreshPicker(state, profiles);
    var record = current(state);
    var sameView = (record ? record.key : null) === pending.key
      && state.viewGeneration === pending.viewGeneration
      && (record ? record.decision : 0) === pending.decision;
    // Amendment 2 row 19: a dialog, a write, a pending template or a held
    // editor read at either end makes the reload auxiliary-only. Eligibility
    // was captured at start in `pending.eligible`; this is the end check.
    var blockedAtEnd = !!(state.pendingWrite || state.pendingTemplate || state.dialog);
    if (!record) {
      if (pending.eligible && sameView && !blockedAtEnd && !state.pendingEmptyRead) {
        initializeFromRead(state, event, profiles, effects);
        effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: true });
        return;
      }
      // Stay in E: Settings data and the picker list were refreshed above; no
      // record is opened, no template is requested and the selection is kept.
      effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: false });
      return;
    }
    if (pending.eligible && sameView && !blockedAtEnd && state.pendingReads[record.key] === undefined
      && baseState(record) === 'C' && record.notice.kind === 'I') {
      applyEligibleReload(state, record, event, profiles, effects);
      effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: true });
      return;
    }
    effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: false });
  }

  // Guard 11.4: auth resume has its own ticket purpose. A matching valid reply
  // shows the shell even when its picker data is too old to apply. With any
  // record, current or retained off screen, it refreshes Settings and the
  // eligible picker cache only: no adoption, no Gone, no open and no template.
  function applyAuthResumeSuccess(state, event, effects) {
    var pending = state.reload.pending;
    if (!pending || pending.requestId !== event.requestId) return;
    if (event.targetKey !== pending.key) return;
    if (pending.purpose !== 'resume') return;
    var valid = event.valid !== false;
    state.reload.pending = null;
    if (!valid) {
      effects.push({ type: 'authResumeFailed', requestId: event.requestId, status: event.status || 200 });
      return;
    }
    state.auth.lost = false;
    effects.push({ type: 'authResume', shell: true, refreshAuxiliary: true });
    var cacheCurrent = pending.cacheGeneration === state.cacheGeneration;
    var profiles = cacheCurrent ? readProfiles(event) : null;
    if (cacheCurrent) {
      var requestNumber = parseInt(String(event.requestId).replace(/^reload-/, ''), 10) || 0;
      if (!requestNumber || requestNumber >= state.reload.lastApplied) {
        state.reload.lastApplied = requestNumber || state.reload.lastApplied;
        state.cacheGeneration += 1;
        refreshPicker(state, profiles);
        effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: true });
      } else {
        effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: false, stale: true });
      }
    } else {
      effects.push({ type: 'cacheRefresh', requestId: event.requestId, applied: false, stale: true });
    }
    if (pending.hadRecord || state.recordOrder.length > 0) return;
    if (!cacheCurrent || !profiles) return;
    var blockedAtEnd = !!(state.pendingWrite || state.pendingTemplate || state.dialog || state.pendingEmptyRead);
    if (pending.eligible && !blockedAtEnd) {
      initializeFromRead(state, event, profiles, effects);
    }
  }

  function applyAuthResumeError(state, event, effects) {
    var pending = state.reload.pending;
    if (!pending || pending.requestId !== event.requestId) return;
    if (event.targetKey !== pending.key) return;
    if (pending.purpose !== 'resume') return;
    state.reload.pending = null;
    effects.push({ type: 'authResumeFailed', requestId: event.requestId, status: event.status || 0 });
  }

  function applyEligibleReload(state, record, event, profiles, effects) {
    var selection = readSelection(event);
    var entry = findProfile(profiles, record.profileId);
    if (!entry) {
      state.selection = selection;
      setNotice(state, record, 'G', {
        operation: record.notice.operation,
        resultId: record.notice.resultId,
        inspected: {
          target: { present: false },
          selection: clone(selection),
          selectionLabel: selectionLabel(state, selection)
        },
        attempted: record.notice.attempted
      });
      record.decision += 1;
      effects.push({ type: 'adoptStart', key: record.key });
      effects.push({ type: 'refreshSelection', key: record.key });
      return;
    }
    record.base = { profile: clone(entry.profile), revision: entry.revision };
    record.draft = clone(entry.profile);
    record.label = entry.label;
    record.dirty = false;
    clearNotice(record);
    state.selection = selection;
    effects.push({ type: 'adoptStart', key: record.key, reload: true });
    effects.push({ type: 'refillDraft', key: record.key });
    effects.push({ type: 'refreshSelection', key: record.key });
  }

  function requestInitialTemplate(state, effects) {
    if (state.pendingTemplate || state.pendingWrite) return;
    var requestId = nextRequestId(state);
    state.pendingTemplate = {
      requestId: requestId,
      key: null,
      viewGeneration: state.viewGeneration,
      decision: 0,
      source: 'initial',
      name: messageText(state.language, 'STAGED'),
      captured: null
    };
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: 'Template',
      purpose: 'initial',
      method: 'POST',
      path: '/api/profiles/new',
      body: { name: 'New profile' },
      targetKey: null
    });
  }

  function initializeFromRead(state, event, profiles, effects) {
    var selection = readSelection(event);
    state.selection = selection;
    var chosen = null;
    if (selection.known && selection.activeId) chosen = findProfile(profiles, selection.activeId);
    if (!chosen && profiles.length) chosen = profiles[0];
    if (chosen) {
      // Initial reads a validated, normalized list member; it is installed
      // directly instead of being re-validated as a raw picker candidate.
      openNormalizedEntry(state, chosen, effects);
      effects.push({ type: 'refillDraft', key: state.currentKey });
      return;
    }
    requestInitialTemplate(state, effects);
  }

  // ---------------------------------------------------------------------------
  // Write requests
  // ---------------------------------------------------------------------------

  function draftForSave(draft, expectedRevision) {
    var body = clone(draft || {});
    delete body.revision;
    delete body.expectedRevision;
    body.expectedRevision = expectedRevision;
    return body;
  }

  function beginWrite(state, record, details, effects) {
    var requestId = nextRequestId(state);
    var outstandingReload = details.operation === 'Save' && state.reload.pending
      && state.reload.pending.purpose === 'settings'
      && state.reload.pending.followUp !== true
      && state.reload.pending.cacheGeneration === state.cacheGeneration;
    // Section 1: the cache generation advances on write dispatch and on
    // settlement, so every older Settings reply is rejected by one rule.
    state.cacheGeneration += 1;
    state.pendingWrite = {
      requestId: requestId,
      recordKey: record.key,
      viewGeneration: state.viewGeneration,
      operation: details.operation,
      source: details.source || 'ordinary',
      reloadSkipped: outstandingReload === true,
      sentBase: details.sentBase ? clone(details.sentBase) : null,
      sentSelection: clone(details.sentSelection || null),
      sentDraft: details.sentDraft ? clone(details.sentDraft) : null,
      sentEditCount: record.editCount,
      sentProfileId: record.profileId,
      sentLabel: record.label,
      body: clone(details.body || null),
      path: details.path,
      method: details.method,
      originalNotice: clone(record.notice)
    };
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: details.operation,
      purpose: 'write',
      method: details.method,
      path: details.path,
      body: clone(details.body || null),
      targetKey: record.key
    });
    pushMessage(state, effects, 'SENDING', null, { sending: true, key: record.key });
  }

  function beginSave(state, record, source, inspected, effects) {
    var expectedRevision;
    var sentBase;
    if (inspected && inspected.target && inspected.target.present) {
      expectedRevision = inspected.target.revision;
      sentBase = { profile: clone(inspected.target.profile), revision: inspected.target.revision };
    } else if (record.base) {
      expectedRevision = record.base.revision;
      sentBase = clone(record.base);
    } else {
      expectedRevision = 'create';
      sentBase = null;
    }
    beginWrite(state, record, {
      operation: 'Save',
      source: source,
      sentBase: sentBase,
      sentSelection: clone(state.selection),
      sentDraft: clone(record.draft),
      body: draftForSave(record.draft, expectedRevision),
      method: 'POST',
      path: '/api/profiles'
    }, effects);
  }

  function beginActivate(state, record, source, inspected, effects) {
    var sentBase = inspected && inspected.target && inspected.target.present
      ? { profile: clone(inspected.target.profile), revision: inspected.target.revision }
      : clone(record.base);
    var sentSelection = inspected && inspected.selection
      ? clone(inspected.selection)
      : clone(state.selection);
    beginWrite(state, record, {
      operation: 'Activate',
      source: source,
      sentBase: sentBase,
      sentSelection: sentSelection,
      sentDraft: clone(record.draft),
      body: {
        id: sentBase.profile.id,
        expectedRevision: sentBase.revision,
        expectedActiveRevision: sentSelection.revision
      },
      method: 'POST',
      path: '/api/active'
    }, effects);
  }

  function beginDelete(state, record, captured, effects) {
    beginWrite(state, record, {
      operation: 'Delete',
      source: captured.source || 'ordinary',
      sentBase: clone(captured.sentBase),
      sentSelection: clone(captured.sentSelection),
      sentDraft: clone(captured.sentDraft || null),
      body: {
        expectedRevision: captured.sentBase.revision,
        expectedActiveRevision: captured.sentSelection.revision
      },
      method: 'DELETE',
      path: '/api/profiles/' + encodeURIComponent(captured.sentBase.profile.id)
    }, effects);
    effects.push({ type: 'lockDeleteTarget', key: record.key });
  }

  function takeWrite(state, operation, event) {
    var pending = state.pendingWrite;
    if (!pending) return null;
    if (pending.operation !== operation) return null;
    if (event.requestId !== pending.requestId) return null;
    // Guard 1.1: ownership must be explicit and equal, including a null key.
    if (event.targetKey !== pending.recordKey) return null;
    return pending;
  }

  function settleWrite(state) {
    var pending = state.pendingWrite;
    state.pendingWrite = null;
    state.cacheGeneration += 1;
    return pending;
  }

  // ---------------------------------------------------------------------------
  // Error classification (guard 9)
  // ---------------------------------------------------------------------------

  function classifyFailure(event, operation) {
    var status = typeof event.status === 'number' ? event.status : 0;
    var code = typeof event.code === 'string' ? event.code : '';
    // Classify by HTTP status first. An unreadable body keeps its status and
    // loses any code; only 0 or 200 (invalid/malformed success) is ambiguous.
    if (status === 0 || status === 200) return 'ambiguous';
    if (status === 401) {
      // Amendment 5: a write on an already signed-out page is a definite
      // rejection (guard 11.5 wins over guard 9), as is an older session's 401.
      if (event.olderAuthSession || event.signedOut) return 'definite';
      return 'auth';
    }
    if (status === 409 && code === 'PROFILE_REVISION_CONFLICT') return 'conflict';
    if (status === 404 && code === 'PROFILE_NOT_FOUND' && operation === 'Activate') return 'conflict';
    if (status === 503 && code === 'WRITE_FAILED' && (operation === 'Save' || operation === 'Activate')) {
      return 'definite';
    }
    // A Delete 500 with a Delete result code is a definite server contract:
    // refused/failed before any removal, or partly removed. The page must not
    // turn either into UNKNOWN_DELETE. Other 5xx stays ambiguous.
    if (status === 500 && operation === 'Delete') {
      if (code === 'PROFILE_DELETE_REFUSED' || code === 'PROFILE_DELETE_FAILED') return 'definite';
      if (code === 'PROFILE_DELETE_PARTIAL') return 'partial';
    }
    if (status >= 500) return 'ambiguous';
    return 'definite';
  }

  function localizedFailureText(state, event) {
    if (typeof event.localized === 'string' && event.localized) return event.localized;
    if (isObject(event.localized)) {
      var text = event.localized[state.language];
      if (typeof text === 'string' && text) return text;
      if (typeof event.localized.en === 'string') return event.localized.en;
    }
    if (state.language === 'th' && typeof event.localizedTh === 'string') return event.localizedTh;
    if (state.language === 'en' && typeof event.localizedEn === 'string') return event.localizedEn;
    return '';
  }

  var CONFLICT_MESSAGES = {
    Save: 'SAVE_CONFLICT',
    Activate: 'ACTIVATE_REJECTED',
    Delete: 'DELETE_CONFLICT'
  };

  var UNKNOWN_MESSAGES = {
    Save: 'UNKNOWN_SAVE',
    Activate: 'UNKNOWN_ACTIVATE',
    Delete: 'UNKNOWN_DELETE'
  };

  function failureForWrite(state, operation, event, effects, forcedKind) {
    var pending = takeWrite(state, operation, event);
    if (!pending) return null;
    var record = state.records[pending.recordKey];
    var kind = forcedKind || classifyFailure(event, operation);
    var attempted = {
      target: clone(pending.sentBase),
      selection: clone(pending.sentSelection),
      draft: clone(pending.sentDraft)
    };
    settleWrite(state);
    if (!record) {
      if (kind !== 'auth') followUpSkippedSaveReload(state, effects, pending);
      return { kind: kind, pending: pending, record: null };
    }

    if (kind === 'auth') {
      state.auth.lost = true;
      cancelReadsFor(state, record, effects, true);
      closeOpenDialog(state, effects);
      pushMessage(state, effects, 'SIGN_IN', null, { auth: true });
      effects.push({ type: 'authLost', hideShell: true });
      // Guard 11.6 write row: OUT, then OWN with REJECTED. The draft, proofs
      // and the owner's notice stay; only the pending write is cleared.
      record.lastMessage = {
        id: 'REJECTED',
        text: messageText(state.language, 'REJECTED'),
        label: record.label
      };
      if (state.currentKey === record.key) {
        pushMessage(state, effects, 'REJECTED', null, { id: 'REJECTED', key: record.key });
      } else {
        pushDetached(state, effects, record, 'REJECTED');
      }
      return { kind: kind, pending: pending, record: record };
    }

    var onScreen = state.currentKey === record.key;
    if (kind === 'partial') {
      // The server says part of the profile was removed. Read the current
      // saved list and report only that snapshot, without attributing any
      // selection change to this Delete.
      var partialReadId = nextRequestId(state);
      record.partialRead = {
        requestId: partialReadId,
        targetId: pending.sentBase && pending.sentBase.profile ? pending.sentBase.profile.id : null,
        viewGeneration: state.viewGeneration
      };
      record.lastMessage = {
        id: 'DELETE_PARTIAL_CHECKING',
        text: messageText(state.language, 'DELETE_PARTIAL_CHECKING'),
        code: typeof event.code === 'string' ? event.code : '',
        label: record.label
      };
      if (onScreen) {
        pushMessage(state, effects, 'DELETE_PARTIAL_CHECKING', null, {
          id: 'DELETE_PARTIAL_CHECKING',
          key: record.key
        });
      } else {
        pushDetached(state, effects, record, 'DELETE_PARTIAL_CHECKING');
      }
      effects.push({
        type: 'request',
        requestId: partialReadId,
        operation: 'StateRead',
        purpose: 'deletePartial',
        method: 'GET',
        path: stateReadPath(state),
        body: null,
        targetKey: record.key
      });
      return { kind: kind, pending: pending, record: record };
    }
    if (kind === 'conflict' || kind === 'ambiguous') {
      var messageId = kind === 'conflict'
        ? CONFLICT_MESSAGES[operation]
        : UNKNOWN_MESSAGES[operation];
      if (onScreen) {
        startComparison(state, record, operation, messageId, effects, attempted);
      } else {
        setNotice(state, record, 'F', {
          operation: operation,
          resultId: messageId,
          inspected: null,
          attempted: attempted
        });
        record.decision += 1;
        record.lastMessage = {
          id: messageId,
          text: messageText(state.language, messageId),
          label: record.label
        };
        pushDetached(state, effects, record, messageId);
      }
      followUpSkippedSaveReload(state, effects, pending);
      return { kind: kind, pending: pending, record: record };
    }

    // Definite rejection: preserve draft, base and the owner's notice.
    var text = localizedFailureText(state, event);
    var code = typeof event.code === 'string' ? event.code : '';
    var resultId = text ? null : 'REJECTED';
    var resultText = text || messageText(state.language, 'REJECTED');
    record.lastMessage = { id: resultId, text: resultText, code: code, label: record.label };
    if (onScreen) {
      pushMessage(state, effects, resultId, null, {
        id: resultId,
        text: resultText,
        code: code,
        key: record.key
      });
    } else {
      pushDetached(state, effects, record, resultId, null, text);
    }
    followUpSkippedSaveReload(state, effects, pending);
    return { kind: kind, pending: pending, record: record };
  }

  // ---------------------------------------------------------------------------
  // Reply application
  // ---------------------------------------------------------------------------

  function applySaveSuccess(state, event, effects) {
    var pending = takeWrite(state, 'Save', event);
    if (!pending) return;
    var record = state.records[pending.recordKey];
    settleWrite(state);
    if (!record) {
      followUpSkippedSaveReload(state, effects, pending);
      return;
    }
    // Section 6: the adapter already validated and normalized this payload; the
    // reducer only verifies that the ticket owns it.
    var profile = clone(event.profile);
    var revision = event.revision;
    var laterEdit = record.editCount !== pending.sentEditCount;
    publishPickerEntry(state, record, profile, revision);
    record.base = { profile: clone(profile), revision: revision };
    if (laterEdit) {
      record.dirty = true;
    } else {
      record.draft = clone(profile);
      record.dirty = false;
    }
    clearNotice(record);
    var messageId = laterEdit ? 'SAVED_MORE' : 'SAVED';
    record.lastMessage = { id: messageId, text: messageText(state.language, messageId), label: record.label };
    if (state.currentKey === record.key) {
      effects.push({ type: 'writeSettled', operation: 'Save', key: record.key, result: 'success' });
      pushMessage(state, effects, messageId, null, { key: record.key });
    } else {
      effects.push({ type: 'writeSettled', operation: 'Save', key: record.key, result: 'success', offScreen: true });
      pushDetached(state, effects, record, messageId);
    }
    followUpSkippedSaveReload(state, effects, pending);
  }

  function applyActivateSuccess(state, event, effects) {
    var pending = takeWrite(state, 'Activate', event);
    if (!pending) return;
    var record = state.records[pending.recordKey];
    settleWrite(state);
    var target = pending.sentBase && pending.sentBase.profile ? pending.sentBase.profile : null;
    if (!target || !pending.sentSelection || !pending.sentSelection.known) return;
    // The displayed selection is the sent target and the returned proof, never
    // the previous selection used as the CAS precondition (guard 8.2).
    state.selection = {
      known: true,
      activeId: target.id,
      activeLabel: target.name || pending.sentLabel,
      revision: event.activeRevision
    };
    if (!record) return;
    clearNotice(record);
    record.lastMessage = { id: 'ACTIVE', text: messageText(state.language, 'ACTIVE'), label: record.label };
    if (state.currentKey === record.key) {
      effects.push({ type: 'writeSettled', operation: 'Activate', key: record.key, result: 'success' });
      effects.push({ type: 'refreshSelection', key: record.key });
      pushMessage(state, effects, 'ACTIVE', null, { key: record.key });
    } else {
      effects.push({ type: 'writeSettled', operation: 'Activate', key: record.key, result: 'success', offScreen: true });
      pushDetached(state, effects, record, 'ACTIVE');
      effects.push({ type: 'refreshSelection', key: null });
    }
  }

  function applyDeleteSuccess(state, event, effects) {
    var pending = takeWrite(state, 'Delete', event);
    if (!pending) return;
    settleWrite(state);
    var record = state.records[pending.recordKey];
    var deletedId = pending.sentBase && pending.sentBase.profile ? pending.sentBase.profile.id : pending.sentProfileId;
    var deletedLabel = pending.sentBase && pending.sentBase.profile
      ? (pending.sentBase.profile.name || pending.sentLabel)
      : pending.sentLabel;
    var wasCurrent = state.currentKey === pending.recordKey;
    var invalidate = false;
    if (pending.sentSelection && pending.sentSelection.known
      && pending.sentSelection.activeId === deletedId) invalidate = true;
    if (state.selection.known && state.selection.activeId === deletedId) invalidate = true;
    if (pending.source === 'reviewed' && pending.sentSelection) {
      if (!samePair(pending.sentSelection, state.selection)) invalidate = true;
    }
    if (invalidate) state.selection = unknownSelection();
    // One removal path for Delete success, staged Delete and Discard: only this
    // record and the picker entry it owns are removed.
    if (record) removeRecordAndEntry(state, record, 'delete');
    else if (wasCurrent) state.currentKey = null;
    effects.push({ type: 'writeSettled', operation: 'Delete', key: pending.recordKey, result: 'success' });
    if (wasCurrent) {
      state.currentKey = null;
      pushMessage(state, effects, 'DELETED', null, {
        key: pending.recordKey,
        label: deletedLabel,
        detached: true,
        wrapper: 'TARGET_RESULT',
        wrapperText: messageText(state.language, 'TARGET_RESULT', {
          profile: deletedLabel,
          result: messageText(state.language, 'DELETED')
        })
      });
      openPickerFallback(state, effects);
      if (!state.currentKey) pushFocus(state, effects, null, 'picker');
    } else if (record) {
      pushDetached(state, effects, record, 'DELETED');
    } else {
      pushMessage(state, effects, 'DELETED', null, {
        key: pending.recordKey,
        label: deletedLabel,
        detached: true
      });
    }
    if (invalidate) effects.push({ type: 'refreshSelection', key: null });
  }

  function samePair(a, b) {
    var left = a || {};
    var right = b || {};
    return left.known === right.known
      && left.activeId === right.activeId
      && left.revision === right.revision;
  }

  // ---------------------------------------------------------------------------
  // Comparison / Load latest application
  // ---------------------------------------------------------------------------

  function inspectedFromRead(state, record, event, profiles) {
    var selection = readSelection(event);
    var entry = findProfile(profiles, record.profileId);
    return {
      target: entry
        ? { present: true, profile: clone(entry.profile), revision: entry.revision, label: entry.label }
        : { present: false, profile: null, revision: null, label: record.label },
      selection: clone(selection),
      selectionLabel: selectionLabel(state, selection),
      readLabel: entry ? entry.label : record.label
    };
  }

  function selectionLabel(state, selection) {
    if (!selection || !selection.known) return messageText(state.language, 'SELECTION_UNKNOWN_LABEL');
    if (selection.activeId === null) return messageText(state.language, 'SELECTION_NONE');
    return selection.activeLabel || selection.activeId;
  }

  function applyComparisonSuccess(state, event, effects) {
    var found = takeComparisonTicket(state, event, effects);
    if (!found) return;
    var record = found.record;
    // Section 6: the adapter validated the read and normalized the list, so the
    // reducer does not validate it again. A failed read arrives as compareError.
    var profiles = readProfiles(event);
    var attempted = record.notice.attempted || found.ticket.originNotice.attempted || null;
    var inspected = inspectedFromRead(state, record, event, profiles);
    var lead = record.notice;
    var operation = lead.operation || found.ticket.originNotice.operation || 'Save';
    var resultId = lead.resultId || found.ticket.originNotice.resultId || null;
    if (!inspected.target.present) {
      if (record.base && !record.staged) {
        setNotice(state, record, 'G', {
          operation: operation,
          resultId: resultId,
          inspected: inspected,
          attempted: attempted
        });
        record.decision += 1;
        pushMessage(state, effects, 'GONE_HINT');
        pushFocus(state, effects, record, 'notice');
      } else {
        setNotice(state, record, 'R', {
          operation: operation,
          resultId: resultId,
          inspected: inspected,
          attempted: attempted
        });
        record.decision += 1;
        pushMessage(state, effects, 'STAGED_ABSENT');
        pushFocus(state, effects, record, 'loadLatest');
      }
      return;
    }
    setNotice(state, record, 'R', {
      operation: operation,
      resultId: resultId,
      inspected: inspected,
      attempted: attempted
    });
    record.decision += 1;
    pushMessage(state, effects, 'REVIEW_READY');
    pushFocus(state, effects, record, 'loadLatest');
  }

  function applyComparisonFailure(state, event, effects) {
    var found = takeComparisonTicket(state, event, effects);
    if (!found) return;
    var record = found.record;
    var lead = record.notice;
    setNotice(state, record, 'F', {
      operation: lead.operation || found.ticket.originNotice.operation,
      resultId: lead.resultId || found.ticket.originNotice.resultId,
      inspected: null,
      attempted: lead.attempted || found.ticket.originNotice.attempted || null
    });
    record.decision += 1;
    pushMessage(state, effects, 'CHECK_FAILED');
  }

  function applyDeletePartialRead(state, event, effects) {
    var record = event.targetKey ? state.records[event.targetKey] : null;
    if (!record || !record.partialRead) return;
    var info = record.partialRead;
    if (info.requestId !== event.requestId) return;
    delete record.partialRead;
    var id = 'DELETE_PARTIAL_READ_FAILED';
    if (event.valid !== false) {
      var profiles = readProfiles(event);
      var present = false;
      for (var i = 0; i < profiles.length; i += 1) {
        if (profiles[i] && profiles[i].id === info.targetId) { present = true; break; }
      }
      if (!event.selection || !event.selection.known) id = 'DELETE_PARTIAL_READ_FAILED';
      else if (!present) id = 'DELETE_PARTIAL_PROFILE_ABSENT';
      // A later state read only describes its current projection. It cannot
      // attribute a selection change to this Delete, and the server currently
      // projects an unreadable active file as an empty selection.
      else id = 'DELETE_PARTIAL_PROFILE_REMAINS';
    }
    var text = messageText(state.language, id);
    record.lastMessage = { id: id, text: text, label: record.label };
    if (state.currentKey === record.key) {
      pushMessage(state, effects, id, null, { key: record.key });
    } else {
      pushDetached(state, effects, record, id);
    }
  }

  function applyLatestSuccess(state, event, effects) {
    var found = takeLatestTicket(state, event);
    if (!found) return;
    if (found.stale) {
      if (found.record) found.record.notice.loadingLatest = false;
      return;
    }
    // Section 6: the adapter validated the read once; a failed read arrives as
    // latestError/latestConflict. The normalized list is used as supplied.
    var profiles = readProfiles(event);
    refreshPicker(state, profiles);
    state.cacheGeneration += 1;
    var record = found.record;
    if (!record) {
      initializeFromRead(state, event, profiles, effects);
      var opened = current(state);
      if (opened) {
        opened.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: opened.label };
        pushMessage(state, effects, 'LATEST', null, { key: opened.key });
      } else {
        pushMessage(state, effects, 'LATEST');
        pushFocus(state, effects, null, 'picker');
      }
      return;
    }
    record.notice.loadingLatest = false;
    var ticket = found.ticket;
    var inspected = inspectedFromRead(state, record, event, profiles);
    var selection = inspected.selection;
    var attempted = ticket.originNotice.attempted || null;

    if (!inspected.target.present) {
      if (record.base && !record.staged) {
        state.selection = selection;
        setNotice(state, record, 'G', {
          operation: ticket.originNotice ? ticket.originNotice.operation : null,
          resultId: ticket.originNotice ? ticket.originNotice.resultId : null,
          inspected: inspected,
          attempted: attempted
        });
        record.decision += 1;
        pushMessage(state, effects, 'GONE_HINT');
        pushFocus(state, effects, record, 'notice');
        effects.push({ type: 'refreshSelection', key: record.key });
        return;
      }
      state.selection = selection;
      clearNotice(record);
      record.decision += 1;
      record.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: record.label };
      pushMessage(state, effects, 'LATEST');
      effects.push({ type: 'refreshSelection', key: record.key });
      pushFocus(state, effects, record, 'heading');
      return;
    }

    if (record.base && !record.staged && record.base.revision === inspected.target.revision) {
      state.selection = selection;
      clearNotice(record);
      record.decision += 1;
      record.label = inspected.target.label || record.label;
      record.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: record.label };
      pushMessage(state, effects, 'LATEST');
      effects.push({ type: 'refreshSelection', key: record.key });
      pushFocus(state, effects, record, 'heading');
      return;
    }

    var stateName = baseState(record);
    if (stateName === 'C') {
      record.base = { profile: clone(inspected.target.profile), revision: inspected.target.revision };
      record.draft = clone(inspected.target.profile);
      record.label = inspected.target.label || record.label;
      record.dirty = false;
      state.selection = selection;
      clearNotice(record);
      record.decision += 1;
      record.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: record.label };
      pushMessage(state, effects, 'LATEST');
      effects.push({ type: 'refillDraft', key: record.key });
      effects.push({ type: 'refreshSelection', key: record.key });
      effects.push({ type: 'adoptStart', key: record.key });
      pushFocus(state, effects, record, 'heading');
      return;
    }

    // D or colliding N.
    if (!ticket.startedFromRK) {
      var leadOperation = ticket.originNotice.operation || 'Save';
      var leadResult = ticket.originNotice.resultId || null;
      setNotice(state, record, 'R', {
        operation: leadOperation,
        resultId: leadResult,
        inspected: inspected,
        attempted: attempted
      });
      record.decision += 1;
      pushMessage(state, effects, 'REVIEW_READY');
      pushFocus(state, effects, record, 'loadLatest');
      return;
    }

    var previous = ticket.originInspected || { target: { present: false }, selection: unknownSelection() };
    var changed = !sameInspectedPair(previous, inspected);
    if (changed) {
      setNotice(state, record, 'R', {
        operation: ticket.originNotice.operation,
        resultId: ticket.originNotice.resultId,
        inspected: inspected,
        attempted: attempted
      });
      record.decision += 1;
      pushMessage(state, effects, 'REVIEW_READY');
      pushFocus(state, effects, record, 'loadLatest');
      return;
    }
    // Matching follow-up: explicit DISCARD_LATEST over the visible comparison.
    state.dialog = {
      id: nextDialogId(state),
      operation: 'DiscardLatest',
      key: record.key,
      generation: state.viewGeneration,
      decision: record.decision,
      captured: {
        inspected: clone(inspected),
        selection: clone(selection)
      },
      messageId: 'DISCARD_LATEST'
    };
    effects.push({ type: 'dialog', dialog: clone(state.dialog) });
    pushFocus(state, effects, record, 'dialog');
  }

  function sameInspectedPair(a, b) {
    var aTarget = a && a.target ? a.target : { present: false };
    var bTarget = b && b.target ? b.target : { present: false };
    var aSelection = a && a.selection ? a.selection : unknownSelection();
    var bSelection = b && b.selection ? b.selection : unknownSelection();
    return aTarget.present === bTarget.present
      && (!aTarget.present || aTarget.revision === bTarget.revision)
      && aSelection.known === bSelection.known
      && aSelection.activeId === bSelection.activeId
      && aSelection.revision === bSelection.revision;
  }

  function applyLatestFailureWithTicket(state, found, effects) {
    var record = found.record;
    var ticket = found.ticket;
    if (!record) {
      pushMessage(state, effects, 'CHECK_FAILED');
      return;
    }
    record.notice.loadingLatest = false;
    var origin = ticket.originNotice || emptyNotice();
    if (origin.kind === 'I') {
      clearNotice(record);
      pushMessage(state, effects, 'CHECK_FAILED');
      effects.push({ type: 'refreshSelection', key: record.key });
      return;
    }
    if (origin.kind === 'G') {
      setNotice(state, record, 'G', {
        operation: origin.operation,
        resultId: origin.resultId,
        inspected: origin.inspected,
        attempted: origin.attempted || null
      });
      record.decision += 1;
      pushMessage(state, effects, 'CHECK_FAILED');
      return;
    }
    setNotice(state, record, 'F', {
      operation: origin.operation,
      resultId: origin.resultId,
      inspected: null,
      attempted: origin.attempted || null
    });
    record.decision += 1;
    pushMessage(state, effects, 'CHECK_FAILED');
  }

  function applyLatestFailure(state, event, effects) {
    var found = takeLatestTicket(state, event);
    if (!found) return;
    if (found.stale) {
      if (found.record) found.record.notice.loadingLatest = false;
      return;
    }
    applyLatestFailureWithTicket(state, found, effects);
  }

  // ---------------------------------------------------------------------------
  // Template replies
  // ---------------------------------------------------------------------------

  function captureTemplateContent(record) {
    if (!record) return null;
    return clone(record.draft || (record.base ? record.base.profile : null));
  }

  function stageRecord(state, event, pending, effects) {
    // Section 6: the adapter validated the template payload (valid projected
    // draft with an unused id) before emitting templateSuccess.
    var profile = clone(event.profile);
    if (pending.source === 'duplicate' && pending.captured) {
      var content = clone(pending.captured);
      content.id = profile.id;
      content.name = pending.name;
      delete content.revision;
      delete content.savedAt;
      content.schemaVersion = 2;
      profile = content;
    } else {
      delete profile.revision;
    }
    var originCurrent = pending.key === state.currentKey
      && pending.viewGeneration === state.viewGeneration
      && (pending.key === null || (state.records[pending.key] && state.records[pending.key].decision === pending.decision));
    var record = newRecord(nextRecordKey(state), profile.id, profile.name || pending.name || profile.id, true);
    record.draft = clone(profile);
    record.dirty = false;
    record.decision = 1;
    addRecord(state, record);
    state.picker.push({
      id: profile.id,
      label: record.label,
      profile: clone(profile),
      revision: null,
      staged: true
    });
    if (originCurrent) {
      // Staging is a navigation: retain the source record through the normal
      // helper so held reads and dialogs are canceled (guard 10.1/12). A form
      // dialog the user did not press a switch for closes before the staged
      // record opens (section 6).
      effects.push({ type: 'closeFormModals' });
      retainCurrent(state, effects);
      if (!state.currentKey) cancelEmptyRead(state, effects);
      openRecord(state, record, effects);
      record.lastMessage = { id: 'STAGED', text: messageText(state.language, 'STAGED'), label: record.label };
      pushMessage(state, effects, 'STAGED', null, { key: record.key });
    } else {
      record.lastMessage = {
        id: 'STAGED_BACKGROUND',
        text: messageText(state.language, 'STAGED_BACKGROUND'),
        label: record.label
      };
      pushMessage(state, effects, 'STAGED_BACKGROUND', null, { key: record.key });
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Selection / open helpers
  // ---------------------------------------------------------------------------

  function openRecord(state, record, effects) {
    state.currentKey = record.key;
    state.viewGeneration += 1;
    record.decision += 1;
    pushFocus(state, effects, record, 'heading');
  }

  function openNormalizedEntry(state, entry, effects) {
    // Section 6: a validated read member (or its normalized picker copy) is
    // installed as the saved base without a second validator pass.
    var record = newRecord(nextRecordKey(state), entry.id, entry.label || entry.id, false);
    record.base = { profile: clone(entry.profile), revision: entry.revision };
    record.draft = clone(entry.profile);
    record.dirty = false;
    record.decision = 1;
    addRecord(state, record);
    openRecord(state, record, effects);
    return record;
  }

  function openCandidate(state, event, effects) {
    // Raw picker ingress keeps the §6 check: only a complete saved pair can
    // become a clean record from a picker-open event.
    var profile = isObject(event.profile) ? event.profile : null;
    var revision = typeof event.revision === 'string' ? event.revision : null;
    if (!validProfileProof(profile, revision)) return false;
    openNormalizedEntry(state, {
      id: profile.id,
      label: profile.name || profile.id,
      profile: profile,
      revision: revision
    }, effects);
    return true;
  }

  function retainCurrent(state, effects) {
    var record = current(state);
    if (!record) {
      // Switching away from E still invalidates the E-owned New/Duplicate
      // prompt (guard 2.2): there is no record to retain, but the open dialog
      // must close exactly as a record-owned one does.
      closeOpenDialog(state, effects);
      return;
    }
    var stateName = baseState(record);
    var retain = stateName === 'N' || stateName === 'D'
      || (stateName === 'C' && (hasPendingWork(state, record) || record.notice.kind !== 'I'));
    if (!retain) {
      removeRecord(state, record.key);
      state.currentKey = null;
      closeOpenDialog(state, effects);
      return;
    }
    cancelReadsFor(state, record, effects, true);
    record.decision += 1;
    closeOpenDialog(state, effects);
  }

  function switchTo(state, event, effects) {
    var targetId = typeof event.profileId === 'string' ? event.profileId
      : (typeof event.id === 'string' ? event.id : null);
    if (!targetId) return;
    var currentRecord = current(state);
    if (currentRecord && currentRecord.profileId === targetId) {
      // A same target leaves the editor alone.
      return;
    }
    var retained = findRetainedByProfile(state, targetId);
    var hasCandidate = validCandidate(event);
    if (!retained && !hasCandidate) return;
    cancelEmptyRead(state, effects);
    retainCurrent(state, effects);
    if (retained) {
      openRecord(state, retained, effects);
      return;
    }
    openCandidate(state, event, effects);
  }

  function requireTicket(state, event, operations, effects, mode) {
    var cancel = mode === 'cancel';
    var dialog = state.dialog;
    if (!dialog) {
      if (cancel) return null;
      if (!current(state)) return null;
      pushMessage(state, effects, 'ACTION_CHANGED');
      return null;
    }
    if (event.dialogId !== dialog.id) {
      if (cancel) return null;
      pushMessage(state, effects, 'ACTION_CHANGED');
      return null;
    }
    if (operations.indexOf(dialog.operation) < 0) {
      if (cancel) return null;
      pushMessage(state, effects, 'ACTION_CHANGED');
      return null;
    }
    var record = dialog.key ? state.records[dialog.key] : null;
    var changed = dialog.generation !== state.viewGeneration
      || (record ? dialog.decision !== record.decision : false)
      || (dialog.key !== state.currentKey && dialog.key !== null);
    if (changed) {
      if (cancel) return null;
      state.dialog = null;
      pushMessage(state, effects, 'ACTION_CHANGED');
      return null;
    }
    return dialog;
  }

  function closeDialog(state, effects, dialog) {
    state.dialog = null;
    effects.push({ type: 'closeDialog', dialogId: dialog.id });
  }

  // ---------------------------------------------------------------------------
  // Event handlers
  // ---------------------------------------------------------------------------

  function onEdit(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (!isObject(event.draft)) return;
    if (state.pendingWrite && state.pendingWrite.operation === 'Delete'
      && state.pendingWrite.recordKey === record.key) {
      busy(state, effects);
      effects.push({ type: 'refillDraft', key: record.key });
      return;
    }
    closeOpenDialog(state, effects);
    cancelLatestRead(state, record, effects);
    record.draft = clone(event.draft);
    record.dirty = true;
    record.editCount += 1;
    record.decision += 1;
    var kind = record.notice.kind;
    if (kind === 'R' || kind === 'K' || kind === 'G') {
      effects.push({ type: 'redrawComparison', key: record.key });
    }
    effects.push({ type: 'refreshEditCount', key: record.key, editCount: record.editCount });
  }

  function blockOverlay(state, record, effects) {
    switch (record.notice.kind) {
      case 'Q':
        checking(state, effects);
        return true;
      case 'F':
        pushMessage(state, effects, 'LOAD_REQUIRED');
        return true;
      case 'R':
      case 'K':
        pushMessage(state, effects, 'REVIEW_FIRST');
        pushFocus(state, effects, record, 'notice');
        return true;
      case 'G':
        pushMessage(state, effects, 'GONE_HINT');
        return true;
      default:
        return false;
    }
  }

  function onSave(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (blocksActions(state)) return busy(state, effects);
    if (heldRead(state, record)) return checking(state, effects);
    if (blockOverlay(state, record, effects)) return;
    if (!isObject(record.draft)) return;
    beginSave(state, record, 'ordinary', null, effects);
  }

  function onActivate(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (blocksActions(state)) return busy(state, effects);
    var stateName = baseState(record);
    if (stateName === 'N' || stateName === 'D') {
      pushMessage(state, effects, 'SAVE_FIRST');
      return;
    }
    if (heldRead(state, record)) return checking(state, effects);
    if (blockOverlay(state, record, effects)) return;
    if (!state.selection.known) {
      pushMessage(state, effects, 'SELECTION_UNKNOWN');
      effects.push({ type: 'offerLoadLatest', key: record.key });
      return;
    }
    beginActivate(state, record, 'ordinary', null, effects);
  }

  function openDeleteDialog(state, record, options) {
    var captured = clone(options.captured);
    var selectionText = null;
    if (options.messageId2 && captured && captured.sentSelection) {
      selectionText = selectionLabel(state, captured.sentSelection);
    }
    var dialog = {
      id: nextDialogId(state),
      operation: options.operation || 'Delete',
      key: record.key,
      generation: state.viewGeneration,
      decision: record.decision,
      source: options.source || 'ordinary',
      captured: captured,
      messageId: options.messageId,
      messageId2: options.messageId2 || null,
      selectionLabel: selectionText,
      selectionText: selectionText
        ? messageText(state.language, 'DELETE_SELECTION', { selection: selectionText })
        : null
    };
    state.dialog = dialog;
    return dialog;
  }

  function onDelete(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (blocksActions(state)) return busy(state, effects);
    if (heldRead(state, record)) return checking(state, effects);
    if (blockOverlay(state, record, effects)) return;
    var stateName = baseState(record);
    if (stateName === 'N') {
      var dialog = openDeleteDialog(state, record, {
        operation: 'DiscardNew',
        captured: { sentBase: null, sentSelection: clone(state.selection), sentDraft: clone(record.draft) },
        messageId: 'DISCARD_NEW'
      });
      effects.push({ type: 'dialog', dialog: clone(dialog) });
      return;
    }
    if (!state.selection.known) {
      pushMessage(state, effects, 'SELECTION_UNKNOWN');
      effects.push({ type: 'offerLoadLatest', key: record.key });
      return;
    }
    var isDirty = stateName === 'D';
    var deleteDialog = openDeleteDialog(state, record, {
      source: 'ordinary',
      captured: {
        sentBase: clone(record.base),
        sentSelection: clone(state.selection),
        sentDraft: clone(record.draft)
      },
      messageId: isDirty ? 'DELETE_DRAFT' : 'DELETE_CONFIRM',
      messageId2: 'DELETE_SELECTION'
    });
    effects.push({ type: 'dialog', dialog: clone(deleteDialog) });
  }

  function onDeleteConfirm(state, event, effects) {
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    var dialog = requireTicket(state, event, ['DiscardNew', 'Delete'], effects);
    if (!dialog) return;
    var record = state.records[dialog.key];
    if (!record) {
      closeDialog(state, effects, dialog);
      return;
    }
    if (dialog.operation === 'DiscardNew') {
      closeDialog(state, effects, dialog);
      // Local staged Delete shares the single removal path (no picker entry of
      // a saved collision, no validated newer list touched).
      removeRecordAndEntry(state, record, 'discard');
      effects.push({ type: 'discardedRecord', key: dialog.key });
      pushMessage(state, effects, 'DISCARDED', null, { label: record.label, detached: true });
      openPickerFallback(state, effects);
      if (!state.currentKey) pushFocus(state, effects, null, 'picker');
      return;
    }
    if (!dialog.captured || !dialog.captured.sentBase || !dialog.captured.sentSelection
      || !dialog.captured.sentSelection.known) {
      closeDialog(state, effects, dialog);
      pushMessage(state, effects, 'SELECTION_UNKNOWN');
      effects.push({ type: 'offerLoadLatest', key: record.key });
      return;
    }
    closeDialog(state, effects, dialog);
    beginDelete(state, record, dialog.captured, effects);
  }

  function onDeleteCancel(state, event, effects) {
    var dialog = requireTicket(state, event, ['DiscardNew', 'Delete'], effects, 'cancel');
    if (!dialog) return;
    closeDialog(state, effects, dialog);
  }

  function onLoadLatest(state, event, effects) {
    if (blocksActions(state)) return busy(state, effects);
    var record = current(state);
    startLatest(state, record, effects);
  }

  function onKeep(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (state.dialog) return busy(state, effects);
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    var kind = record.notice.kind;
    if (kind === 'Q') return checking(state, effects);
    if (kind === 'F') return pushMessage(state, effects, 'CHECK_FAILED');
    if (kind === 'G') return pushMessage(state, effects, 'GONE_HINT');
    if (kind !== 'R') return;
    var inspected = record.notice.inspected;
    if (!inspected || !inspected.target || !inspected.target.present) {
      pushMessage(state, effects, 'LOAD_REQUIRED');
      return;
    }
    cancelLatestRead(state, record, effects);
    setNotice(state, record, 'K', {
      operation: record.notice.operation,
      resultId: record.notice.resultId,
      inspected: inspected,
      attempted: record.notice.attempted
    });
    record.decision += 1;
    pushMessage(state, effects, 'KEEP_HINT');
  }

  function onBack(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (state.dialog) return busy(state, effects);
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    if (record.notice.kind !== 'K') return;
    cancelLatestRead(state, record, effects);
    setNotice(state, record, 'R', {
      operation: record.notice.operation,
      resultId: record.notice.resultId,
      inspected: record.notice.inspected,
      attempted: record.notice.attempted
    });
    record.decision += 1;
    pushMessage(state, effects, 'REVIEW_READY');
  }

  function onDiscardPress(state, event, effects) {
    var record = current(state);
    if (state.pendingWrite || state.pendingTemplate || state.dialog) return busy(state, effects);
    if (!record) {
      // Row 15 E: CHECKING while the empty editor holds a Load latest, else no
      // control and no effect.
      if (heldEditorRead(state)) checking(state, effects);
      return;
    }
    // Guard 2.4: no discard dialog while an editor read is held, including the
    // clean idle case that otherwise renders no control.
    if (heldEditorRead(state)) return checking(state, effects);
    var stateName = baseState(record);
    if (stateName === 'C' && record.notice.kind === 'I') return;
    var dialog = {
      id: nextDialogId(state),
      operation: 'Discard',
      key: record.key,
      generation: state.viewGeneration,
      decision: record.decision,
      captured: { base: clone(record.base), draft: clone(record.draft) },
      messageId: stateName === 'N' ? 'DISCARD_NEW' : 'DISCARD'
    };
    state.dialog = dialog;
    effects.push({ type: 'dialog', dialog: clone(dialog) });
  }

  function onDiscardConfirm(state, event, effects) {
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    var dialog = requireTicket(state, event, ['Discard'], effects);
    if (!dialog) return;
    var record = state.records[dialog.key];
    if (!record) {
      closeDialog(state, effects, dialog);
      return;
    }
    closeDialog(state, effects, dialog);
    if (!record.base || record.notice.kind === 'G') {
      // Confirmed discard removes N/G even when an old base is still displayed
      // (guard 10.3): a confirmed Gone record must not be restored. A staged
      // draft removes only its own staged entry, so a saved collision stays,
      // and a recreated entry from a newer validated list stays too.
      removeRecordAndEntry(state, record, 'discard');
      effects.push({ type: 'discardedRecord', key: record.key });
      pushMessage(state, effects, 'DISCARDED', null, { label: record.label, detached: true });
      openPickerFallback(state, effects);
      if (!state.currentKey) pushFocus(state, effects, null, 'picker');
      return;
    }
    record.draft = clone(record.base.profile);
    record.dirty = false;
    clearNotice(record);
    cancelReadsFor(state, record, effects, false);
    record.decision += 1;
    record.lastMessage = { id: 'DISCARDED', text: messageText(state.language, 'DISCARDED'), label: record.label };
    pushMessage(state, effects, 'DISCARDED', null, { key: record.key });
    effects.push({ type: 'refillDraft', key: record.key });
  }

  function onDiscardCancel(state, event, effects) {
    var dialog = requireTicket(state, event, ['Discard'], effects, 'cancel');
    if (!dialog) return;
    closeDialog(state, effects, dialog);
  }

  function requestTemplateDialog(state, source, effects) {
    var record = current(state);
    if (state.pendingWrite || state.pendingTemplate || state.dialog) return busy(state, effects);
    // Guard 12.1 -> 2.4: New and Duplicate open no prompt while a comparison
    // or Load latest is held. The held-read check comes before the Duplicate
    // "no current record" rule so E answers CHECKING instead of nothing.
    if (heldEditorRead(state)) return checking(state, effects);
    if (source === 'Duplicate' && !record) return;
    var dialog = {
      id: nextDialogId(state),
      operation: 'Template',
      key: record ? record.key : null,
      generation: state.viewGeneration,
      decision: record ? record.decision : 0,
      source: source,
      captured: source === 'Duplicate' ? captureTemplateContent(record) : null,
      messageId: null
    };
    state.dialog = dialog;
    effects.push({ type: 'dialog', dialog: clone(dialog) });
    effects.push({ type: 'promptName', source: source, dialogId: dialog.id });
  }

  function onNew(state, event, effects) {
    requestTemplateDialog(state, 'New', effects);
  }

  function onDuplicate(state, event, effects) {
    requestTemplateDialog(state, 'Duplicate', effects);
  }

  function onTemplateConfirm(state, event, effects) {
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    var dialog = requireTicket(state, event, ['Template'], effects);
    if (!dialog) return;
    var name = typeof event.name === 'string' ? event.name.trim() : '';
    if (!name) return;
    closeDialog(state, effects, dialog);
    var requestId = nextRequestId(state);
    state.pendingTemplate = {
      requestId: requestId,
      key: dialog.key,
      viewGeneration: dialog.generation,
      decision: dialog.decision,
      source: dialog.source === 'Duplicate' ? 'duplicate' : (dialog.source === 'New' ? 'new' : dialog.source),
      name: name,
      captured: dialog.captured ? clone(dialog.captured) : null
    };
    effects.push({
      type: 'request',
      requestId: requestId,
      operation: 'Template',
      purpose: 'stage',
      method: 'POST',
      path: '/api/profiles/new',
      body: { name: name },
      targetKey: dialog.key
    });
  }

  function onTemplateCancel(state, event, effects) {
    var dialog = requireTicket(state, event, ['Template'], effects, 'cancel');
    if (!dialog) return;
    closeDialog(state, effects, dialog);
  }

  function onTemplateSuccess(state, event, effects) {
    var pending = state.pendingTemplate;
    if (!pending || pending.requestId !== event.requestId) return;
    if (event.targetKey !== pending.key) return;
    state.pendingTemplate = null;
    stageRecord(state, event, pending, effects);
  }

  function announceStageFailed(state, pending, effects) {
    var record = pending.key ? state.records[pending.key] : null;
    if (record) {
      record.lastMessage = {
        id: 'STAGE_FAILED',
        text: messageText(state.language, 'STAGE_FAILED'),
        label: record.label
      };
      pushDetached(state, effects, record, 'STAGE_FAILED');
    } else {
      pushMessage(state, effects, 'STAGE_FAILED');
    }
  }

  function onTemplateError(state, event, effects) {
    var pending = state.pendingTemplate;
    if (!pending || pending.requestId !== event.requestId) return;
    if (event.targetKey !== pending.key) return;
    state.pendingTemplate = null;
    announceStageFailed(state, pending, effects);
  }

  function onReviewedAction(state, event, effects) {
    var record = current(state);
    if (!record) return;
    if (blocksActions(state)) return busy(state, effects);
    if (event.action === 'Activate') {
      var earlyState = baseState(record);
      if (earlyState === 'N' || earlyState === 'D') {
        pushMessage(state, effects, 'SAVE_FIRST');
        return;
      }
    }
    if (heldRead(state, record)) return checking(state, effects);
    if (record.notice.kind !== 'K') return;
    var inspected = record.notice.inspected;
    if (!inspected || !inspected.target) return;
    var action = event.action;
    if (action === 'Save') {
      if (!inspected.target.present) return pushMessage(state, effects, 'LOAD_REQUIRED');
      beginSave(state, record, 'reviewed', inspected, effects);
      return;
    }
    if (action === 'Activate') {
      var stateName = baseState(record);
      if (stateName !== 'C') return pushMessage(state, effects, 'SAVE_FIRST');
      if (!inspected.target.present || !inspected.selection || !inspected.selection.known) {
        return pushMessage(state, effects, 'LOAD_REQUIRED');
      }
      record.base = { profile: clone(inspected.target.profile), revision: inspected.target.revision };
      record.draft = clone(inspected.target.profile);
      record.label = inspected.target.label || record.label;
      record.dirty = false;
      effects.push({ type: 'refillDraft', key: record.key });
      beginActivate(state, record, 'reviewed', inspected, effects);
      return;
    }
    if (action === 'Delete') {
      if (baseState(record) === 'N') return;
      if (!inspected.selection || !inspected.selection.known || !inspected.target.present) {
        return pushMessage(state, effects, 'LOAD_REQUIRED');
      }
      var dialog = openDeleteDialog(state, record, {
        operation: 'Delete',
        source: 'reviewed',
        captured: {
          sentBase: { profile: clone(inspected.target.profile), revision: inspected.target.revision },
          sentSelection: clone(inspected.selection),
          sentDraft: clone(record.draft)
        },
        messageId: baseState(record) === 'D' ? 'DELETE_DRAFT' : 'DELETE_CONFIRM',
        messageId2: 'DELETE_SELECTION'
      });
      effects.push({ type: 'dialog', dialog: clone(dialog) });
    }
  }

  function onLatestDiscardConfirm(state, event, effects) {
    if (state.pendingWrite || state.pendingTemplate) return busy(state, effects);
    var dialog = requireTicket(state, event, ['DiscardLatest'], effects);
    if (!dialog) return;
    var record = state.records[dialog.key];
    if (!record) {
      closeDialog(state, effects, dialog);
      return;
    }
    closeDialog(state, effects, dialog);
    var inspected = dialog.captured.inspected;
    if (!inspected || !inspected.target.present) {
      state.selection = clone(dialog.captured.selection);
      clearNotice(record);
      record.decision += 1;
      record.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: record.label };
      pushMessage(state, effects, 'LATEST');
      effects.push({ type: 'refreshSelection', key: record.key });
      pushFocus(state, effects, record, 'heading');
      return;
    }
    record.base = { profile: clone(inspected.target.profile), revision: inspected.target.revision };
    record.draft = clone(inspected.target.profile);
    record.label = inspected.target.label || record.label;
    record.dirty = false;
    publishPickerEntry(state, record, inspected.target.profile, inspected.target.revision);
    state.selection = clone(dialog.captured.selection);
    clearNotice(record);
    record.decision += 1;
    record.lastMessage = { id: 'LATEST', text: messageText(state.language, 'LATEST'), label: record.label };
    pushMessage(state, effects, 'LATEST');
    effects.push({ type: 'refillDraft', key: record.key });
    effects.push({ type: 'refreshSelection', key: record.key });
    effects.push({ type: 'adoptStart', key: record.key });
    pushFocus(state, effects, record, 'heading');
  }

  function onLatestDiscardCancel(state, event, effects) {
    var dialog = requireTicket(state, event, ['DiscardLatest'], effects, 'cancel');
    if (!dialog) return;
    closeDialog(state, effects, dialog);
    pushFocus(state, effects, state.records[dialog.key] || null, 'loadLatest');
  }

  function onReloadStart(state, event, effects) {
    startReload(state, effects, 'settings');
  }

  function onAuthResumeStart(state, event, effects) {
    startReload(state, effects, 'resume');
  }

  function onAuthLost(state, event, effects) {
    state.auth.lost = true;
    // Auth loss cancels an earned Save follow-up without clearing the write.
    if (state.pendingWrite) state.pendingWrite.reloadSkipped = false;
    var record = current(state);
    if (record) {
      cancelReadsFor(state, record, effects, true);
    }
    cancelEmptyRead(state, effects);
    if (state.reload.pending) {
      effects.push({ type: 'cancelRead', requestId: state.reload.pending.requestId, key: state.reload.pending.key });
      state.reload.pending = null;
    }
    closeOpenDialog(state, effects);
    effects.push({ type: 'authLost', hideShell: true });
  }

  // ---------------------------------------------------------------------------
  // transition
  // ---------------------------------------------------------------------------

  var HANDLERS = {
    edit: onEdit,
    save: onSave,
    activate: onActivate,
    delete: onDelete,
    deleteConfirm: onDeleteConfirm,
    deleteCancel: onDeleteCancel,
    loadLatest: onLoadLatest,
    keep: onKeep,
    back: onBack,
    switchAway: switchTo,
    switchBack: switchTo,
    new: onNew,
    duplicate: onDuplicate,
    discardPress: onDiscardPress,
    discardConfirm: onDiscardConfirm,
    discardCancel: onDiscardCancel,
    reloadStart: onReloadStart,
    reloadSuccess: applyReloadSuccess,
    authResumeStart: onAuthResumeStart,
    authResumeSuccess: applyAuthResumeSuccess,
    authResumeError: applyAuthResumeError,
    reloadError: function (state, event, effects) {
      var pending = state.reload.pending;
      if (!pending || pending.requestId !== event.requestId) return;
      if (event.targetKey !== pending.key) return;
      state.reload.pending = null;
      effects.push({ type: 'settingsError', requestId: event.requestId, reason: 'read-failed' });
    },
    reloadLate: function () {},
    saveSuccess: applySaveSuccess,
    saveConflict: function (state, event, effects) { failureForWrite(state, 'Save', event, effects, 'conflict'); },
    saveError: function (state, event, effects) { failureForWrite(state, 'Save', event, effects); },
    saveLate: applySaveSuccess,
    activateSuccess: applyActivateSuccess,
    activateConflict: function (state, event, effects) { failureForWrite(state, 'Activate', event, effects, 'conflict'); },
    activateError: function (state, event, effects) { failureForWrite(state, 'Activate', event, effects); },
    activateLate: applyActivateSuccess,
    deleteSuccess: applyDeleteSuccess,
    deleteConflict: function (state, event, effects) { failureForWrite(state, 'Delete', event, effects, 'conflict'); },
    deleteError: function (state, event, effects) { failureForWrite(state, 'Delete', event, effects); },
    deleteLate: applyDeleteSuccess,
    compareSuccess: applyComparisonSuccess,
    compareConflict: applyComparisonFailure,
    compareError: applyComparisonFailure,
    compareLate: function () {},
    deletePartialRead: applyDeletePartialRead,
    latestSuccess: applyLatestSuccess,
    latestConflict: applyLatestFailure,
    latestError: applyLatestFailure,
    latestLate: function () {},
    serverRestart: function () {},
    targetDeleted: function () {},
    reviewedAction: onReviewedAction,
    latestDiscardConfirm: onLatestDiscardConfirm,
    latestDiscardCancel: onLatestDiscardCancel,
    templateConfirm: onTemplateConfirm,
    templateCancel: onTemplateCancel,
    templateSuccess: onTemplateSuccess,
    templateError: onTemplateError,
    templateLate: function (state, event, effects) {
      var pending = state.pendingTemplate;
      if (!pending || pending.requestId !== event.requestId) return;
      if (event.targetKey !== pending.key) return;
      state.pendingTemplate = null;
      stageRecord(state, event, pending, effects);
    },
    authLost: onAuthLost,
    setLanguage: function (state, event) {
      state.language = event.language === 'th' ? 'th' : 'en';
    }
  };

  function transition(state, event) {
    var next = clone(state);
    var effects = [];
    if (!event || typeof event.type !== 'string') return { state: next, effects: effects };
    var handler = HANDLERS[event.type];
    if (!handler) return { state: next, effects: effects };
    handler(next, event, effects);
    return { state: next, effects: effects };
  }

  // ---------------------------------------------------------------------------
  // view
  // ---------------------------------------------------------------------------

  function noticeView(state, record) {
    if (!record) return null;
    var notice = record.notice;
    var statusId = null;
    var resultId = notice.resultId;
    if (notice.loadingLatest && (notice.kind === 'R' || notice.kind === 'K')) {
      statusId = 'CHECKING';
    } else if (notice.kind === 'Q') {
      statusId = 'CHECKING';
    } else if (notice.kind === 'F') {
      statusId = 'CHECK_FAILED';
    } else if (notice.kind === 'R') {
      statusId = notice.inspected && !notice.inspected.target.present ? 'STAGED_ABSENT' : 'REVIEW_READY';
    } else if (notice.kind === 'K') {
      statusId = 'KEEP_HINT';
    } else if (notice.kind === 'G') {
      statusId = 'GONE_HINT';
    }
    var inspected = notice.inspected || null;
    var present = !!(inspected && inspected.target && inspected.target.present);
    var hasSelection = !!(inspected && inspected.selection && inspected.selection.known);
    return {
      kind: notice.kind,
      operation: notice.operation,
      resultId: resultId,
      resultText: resultId ? messageText(state.language, resultId) : null,
      statusId: statusId,
      statusText: statusId ? messageText(state.language, statusId) : null,
      inspected: clone(inspected),
      attempted: clone(notice.attempted),
      targetPresent: present,
      selectionKnown: hasSelection,
      selectionLabel: inspected ? inspected.selectionLabel : null,
      actions: {
        load: statusId === 'CHECKING' || notice.kind === 'R' || notice.kind === 'K'
          || notice.kind === 'G' || notice.kind === 'F',
        keep: notice.kind === 'R' && present,
        back: notice.kind === 'K',
        reviewSave: notice.kind === 'K' && present,
        reviewActivate: notice.kind === 'K' && present && hasSelection && baseState(record) === 'C',
        reviewDelete: notice.kind === 'K' && present && hasSelection && baseState(record) !== 'N'
      }
    };
  }

  function view(state) {
    var record = current(state);
    var status = record ? baseState(record) : 'E';
    var selection = state.selection || unknownSelection();
    var hasUnsavedWork = false;
    for (var i = 0; i < state.recordOrder.length; i += 1) {
      var retained = state.records[state.recordOrder[i]];
      if (retained && (baseState(retained) === 'N' || retained.dirty)) hasUnsavedWork = true;
    }
    var pendingWrite = state.pendingWrite ? {
      operation: state.pendingWrite.operation,
      key: state.pendingWrite.recordKey,
      sending: true
    } : null;
    var deleteTargetKey = state.pendingWrite && state.pendingWrite.operation === 'Delete'
      ? state.pendingWrite.recordKey
      : null;
    var pendingRead = record && state.pendingReads[record.key] ? {
      operation: state.pendingReads[record.key].operation,
      loading: true
    } : null;
    var notice = noticeView(state, record);
    var canLoadLatest = !blocksActions(state);
    var reviewedTarget = notice && notice.kind === 'K' && notice.targetPresent;
    return {
      language: state.language,
      baseState: status,
      key: record ? record.key : null,
      profileId: record ? record.profileId : null,
      label: record ? record.label : null,
      staged: record ? record.staged : false,
      base: record ? clone(record.base) : null,
      draft: record ? clone(record.draft) : null,
      dirty: record ? !!record.dirty : false,
      decision: record ? record.decision : 0,
      editCount: record ? record.editCount : 0,
      notice: notice,
      selection: {
        known: !!selection.known,
        activeId: selection.activeId,
        activeLabel: selection.activeLabel,
        revision: selection.revision,
        label: selectionLabel(state, selection)
      },
      picker: clone(state.picker),
      records: state.recordOrder.map(function (key) {
        var item = state.records[key];
        return {
          key: key,
          profileId: item.profileId,
          label: item.label,
          staged: item.staged,
          baseState: baseState(item),
          notice: item.notice.kind,
          dirty: item.dirty,
          current: state.currentKey === key
        };
      }),
      pendingWrite: pendingWrite,
      pendingRead: pendingRead,
      pendingTemplate: state.pendingTemplate ? { key: state.pendingTemplate.key, source: state.pendingTemplate.source } : null,
      dialog: state.dialog ? clone(state.dialog) : null,
      auth: { lost: !!state.auth.lost },
      status: {
        unsaved: !!(record && (status === 'N' || record.dirty)),
        hasUnsavedWork: hasUnsavedWork,
        sending: !!pendingWrite,
        loading: !!pendingRead,
        deleteLocked: !!(record && deleteTargetKey === record.key),
        selectionBaselineInvalid: !selection.known,
        canOverwrite: !!(reviewedTarget),
        canLoadLatest: canLoadLatest,
        canSave: !!record && !blocksActions(state),
        canActivate: !!record && !blocksActions(state),
        canDelete: !!record && !blocksActions(state),
        canDuplicate: !!record && !blocksActions(state),
        canDiscard: !!record && !blocksActions(state),
        canKeep: !!(notice && notice.actions.keep),
        canBack: !!(notice && notice.actions.back),
        canReviewSave: !!(notice && notice.actions.reviewSave),
        canReviewActivate: !!(notice && notice.actions.reviewActivate),
        canReviewDelete: !!(notice && notice.actions.reviewDelete)
      },
      lastMessage: record && record.lastMessage ? clone(record.lastMessage) : null
    };
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------

  global.OrcaProfileEditorState = {
    createState: createState,
    transition: transition,
    view: view,
    message: messageText,
    MESSAGES: MESSAGES,
    MESSAGE_IDS: MESSAGE_IDS,
    validateStateRead: validateStateRead,
    validateSaveSuccess: validateSaveSuccess,
    validateActivateSuccess: validateActivateSuccess,
    validateDeleteSuccess: validateDeleteSuccess,
    validateTemplateSuccess: validateTemplateSuccess,
    isProjectedProfile: validProjectedProfile
  };
})(typeof window !== 'undefined' ? window : globalThis);

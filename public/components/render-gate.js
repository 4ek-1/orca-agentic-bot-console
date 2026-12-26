/* render-gate.js — item 363 simple drawing helper. Background draws are held
 * while their root is occupied; direct draws apply at once from stored state. */
(function (global) {
  'use strict';
  var doc = global.document, pending = new Map();
  var pointer = null, key = null, ime = null, flushTimer = null, note = null, announceEl = null;
  var textForm = null, releasedText = null;
  var TEXT_TYPES = ['text', 'search', 'number', 'email', 'url', 'tel'];
  var NOTE_STYLE = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;display:none;gap:8px;align-items:center;padding:8px 12px;background:#1f2937;color:#fff;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.35)';
  var ANNOUNCE_STYLE = 'position:fixed;left:12px;bottom:64px;z-index:2147483647;margin:0;padding:6px 10px;background:#1f2937;color:#fff;border-radius:6px';
  function connected(el) { return !!el && el.isConnected !== false; }
  function inside(root, el) { return connected(root) && connected(el) && (root === el || root.contains(el)); }
  function textField(el) {
    if (!el || !el.matches) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT' || (el.type || '').toLowerCase() === 'password') return false;
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    return type === '' || TEXT_TYPES.indexOf(type) !== -1;
  }
  function ownerForm(el) { return !el ? null : (el.form || (typeof el.closest === 'function' ? el.closest('form') : null)); }
  function passwords(root) { return root && root.querySelectorAll ? root.querySelectorAll('input[type="password"]') : []; }
  function filledPassword(root) { var l = passwords(root); for (var i = 0; i < l.length; i += 1) if (l[i].value) return true; return false; }
  function clearPasswords(root) { var l = passwords(root), c = false; for (var i = 0; i < l.length; i += 1) if (l[i].value) { l[i].value = ''; c = true; } return c; }
  function openSelect(root) { try { return !!(root && root.querySelector && root.querySelector('select:open')); } catch (e) { return false; } }
  function occupied(root, expired) {
    var active = doc && doc.activeElement;
    if (active && active !== releasedText && inside(root, active) && textField(active)) return true;
    if (textForm && inside(root, textForm)) return true;
    if (filledPassword(root)) return true;
    if (expired) return false;
    if (pointer && inside(root, pointer.target)) return true;
    if (key && inside(root, key)) return true;
    if (ime && inside(root, ime)) return true;
    return openSelect(root);
  }
  function releaseFormText(form) {
    if (!form || form !== textForm) return; textForm = null;
    var active = doc && doc.activeElement;
    if (active && textField(active) && form.contains(active)) releasedText = active;
  }
  function ensureUi() {
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return;
    if (!note) {
      note = doc.createElement('div'); note.setAttribute('data-refresh-pending', '');
      note.setAttribute('role', 'status'); note.style.cssText = NOTE_STYLE;
      var span = doc.createElement('span'); span.textContent = 'Refresh pending. Refreshing or leaving discards unsaved form text. ';
      var btn = doc.createElement('button'); btn.type = 'button'; btn.setAttribute('data-refresh-now', ''); btn.textContent = 'Refresh now';
      btn.addEventListener('click', function (event) { event.preventDefault(); refreshAll(); });
      note.appendChild(span); note.appendChild(btn); doc.body.appendChild(note);
    }
    if (!announceEl) {
      announceEl = doc.createElement('p'); announceEl.setAttribute('data-render-announce', '');
      announceEl.setAttribute('role', 'status'); announceEl.setAttribute('aria-live', 'polite'); announceEl.style.cssText = ANNOUNCE_STYLE;
      announceEl.hidden = true; doc.body.appendChild(announceEl);
    }
  }
  function announce(message) { ensureUi(); if (!announceEl) return; announceEl.textContent = message || ''; announceEl.hidden = !message; }
  function updateNote() { if (note) note.style.display = pending.size ? 'block' : 'none'; }
  function cleanupDetached() {
    Array.from(pending.keys()).forEach(function (root) { if (!connected(root)) drop(root); });
    if (pointer && !connected(pointer.target)) pointer = null;
    if (key && !connected(key)) key = null; if (ime && !connected(ime)) ime = null;
    if (textForm && !connected(textForm)) textForm = null;
    if (releasedText && !connected(releasedText)) releasedText = null;
  }
  function drop(root) {
    var entry = pending.get(root); if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer); pending.delete(root); updateNote();
  }
  function dropWithin(root) {
    Array.from(pending.keys()).forEach(function (other) { if (other === root || (root.contains && root.contains(other))) drop(other); });
  }
  function arm(root, entry) {
    if (entry.timer) clearTimeout(entry.timer);
    var ms = Number(api.deadlineMs); if (!(ms >= 0)) ms = 120000;
    entry.timer = setTimeout(function () {
      entry.timer = null; if (pending.get(root) !== entry) return;
      if (!connected(root)) { drop(root); cleanupDetached(); return; }
      if (clearPasswords(root)) announce('Password cleared after inactivity.');
      entry.expired = true; flush();
    }, ms);
  }
  function flush() {
    cleanupDetached();
    Array.from(pending.keys()).forEach(function (root) {
      var entry = pending.get(root);
      if (!entry || pending.get(root) !== entry || occupied(root, entry.expired)) return;
      drop(root); dropWithin(root); if (connected(root)) entry.paint();
    });
    cleanupDetached(); updateNote();
  }
  function schedule() { if (!flushTimer) flushTimer = setTimeout(function () { flushTimer = null; flush(); }, 0); }
  function recheck() { if (pending.size) schedule(); }
  function activity(event) {
    var target = event && event.target;
    if (releasedText && target === releasedText) releasedText = null;
    if (!target || !pending.size) return;
    Array.from(pending.entries()).forEach(function (pair) {
      if (inside(pair[0], target)) { pair[1].expired = false; arm(pair[0], pair[1]); }
    });
  }
  function refresh(root) {
    var entry = pending.get(root);
    if (!entry) return;
    if (textForm && inside(root, textForm)) textForm = null;
    if (releasedText && inside(root, releasedText)) releasedText = null;
    clearPasswords(root); drop(root); dropWithin(root);
    if (connected(root)) entry.paint();
    cleanupDetached(); updateNote();
  }
  function refreshAll() { Array.from(pending.keys()).forEach(refresh); cleanupDetached(); updateNote(); }
  function cancel(root) {
    if (root) { if (textForm && inside(root, textForm)) textForm = null; if (releasedText && inside(root, releasedText)) releasedText = null; dropWithin(root); }
    else { Array.from(pending.keys()).forEach(drop); pointer = key = ime = null; textForm = releasedText = null; if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; } }
    cleanupDetached(); updateNote();
  }
  function draw(root, paint, background) {
    if (!root || typeof paint !== 'function') return;
    if (background !== false) {
      var entry = pending.get(root);
      if (entry) { entry.paint = paint; schedule(); return; }
      if (occupied(root, false)) {
        entry = { paint: paint, timer: null, expired: false };
        pending.set(root, entry); arm(root, entry); ensureUi(); updateNote(); schedule(); return;
      }
    }
    dropWithin(root); if (connected(root)) paint();
    cleanupDetached(); updateNote();
  }
  function listen(name, handler) { if (typeof global.addEventListener === 'function') global.addEventListener(name, handler, true); }
  listen('pointerdown', function (e) { pointer = { target: e.target, id: e.pointerId }; activity(e); recheck(); });
  listen('pointerup', function (e) { if (pointer && pointer.id === e.pointerId) pointer = null; recheck(); });
  listen('pointercancel', function (e) { if (pointer && pointer.id === e.pointerId) pointer = null; recheck(); }); listen('lostpointercapture', function (e) { if (pointer && pointer.id === e.pointerId) pointer = null; recheck(); });
  listen('pointermove', function (e) { if (pointer && pointer.id === e.pointerId && e.buttons === 0) pointer = null; recheck(); });
  listen('keydown', function (e) { key = e.target; activity(e); recheck(); }); listen('keyup', function () { key = null; recheck(); });
  listen('compositionstart', function (e) { ime = e.target; activity(e); recheck(); }); listen('compositionend', function () { ime = null; recheck(); });
  listen('focusin', function (e) {
    releasedText = null;
    var form = textField(e.target) ? ownerForm(e.target) : null;
    if (form) textForm = form; else if (textForm && !inside(textForm, e.target)) textForm = null;
    activity(e); recheck();
  });
  listen('focusout', function (e) {
    if (key && (e.target === key || (key.contains && key.contains(e.target)))) key = null;
    if (ime && (e.target === ime || (ime.contains && ime.contains(e.target)))) ime = null;
    var next = e.relatedTarget;
    if (textForm && (e.target === textForm || (textForm.contains && textForm.contains(e.target))) && !(next && textForm.contains && textForm.contains(next))) textForm = null;
    if (releasedText && e.target === releasedText) releasedText = null;
    recheck();
  });
  listen('input', function (e) { activity(e); recheck(); }); listen('change', recheck); listen('click', recheck);
  listen('submit', function (e) { releaseFormText(e.target); recheck(); });
  listen('reset', function (e) { releaseFormText(e.target); recheck(); });
  listen('blur', function (e) { if (e.target === global || e.target === doc) { pointer = key = ime = null; recheck(); } });
  listen('visibilitychange', function () { if (doc && doc.visibilityState === 'hidden') pointer = key = ime = null; recheck(); });
  listen('pagehide', function () { cancel(); });
  var api = { deadlineMs: 120000, draw: draw, refresh: refresh, refreshAll: refreshAll, cancel: cancel,
    pending: function (root) { return pending.has(root); }, clearPasswords: clearPasswords };
  global.OrcaRenderGate = api;
})(typeof window !== 'undefined' ? window : globalThis);

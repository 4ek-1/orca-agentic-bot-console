import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import { rm } from 'node:fs/promises';
import { Store, PROFILE_CREATE_REVISION, defaultProfile } from './store';
import { createServerV2 } from './server-v2';
import { createSuiteTempDir } from './test-temp-dirs';

// Item 283 G2, design section 6 steps 1-2. These tests exercise the pure
// profile editor reducer from public/components/profile-editor-state.js with
// normalized events and normalized replies. No server, DOM or timers are used.

const projectRoot = path.resolve(__dirname, '..');
const stateScript = fs.readFileSync(
  path.join(projectRoot, 'public', 'components', 'profile-editor-state.js'),
  'utf8',
);

function loadStateApi(): any {
  const sandbox: any = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(stateScript, sandbox, { filename: 'profile-editor-state.js' });
  assert.ok(sandbox.OrcaProfileEditorState, 'profile-editor-state.js must expose OrcaProfileEditorState');
  return sandbox.OrcaProfileEditorState;
}

const API = loadStateApi();

function plain(value: any): any {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function send(state: any, event: any): { state: any; effects: any[] } {
  const result = API.transition(state, event);
  return { state: plain(result.state), effects: plain(result.effects) };
}

function run(state: any, event: any): any {
  return send(state, event).state;
}

function view(state: any): any {
  return plain(API.view(state));
}

function requests(effects: any[]): any[] {
  return effects.filter((effect) => effect && effect.type === 'request');
}

function requestOf(effects: any[], operation?: string): any {
  const found = requests(effects).filter((effect) => !operation || effect.operation === operation);
  assert.equal(found.length, 1, `expected exactly one ${operation || ''} request, saw ${found.length}`);
  return found[0];
}

function messageIds(effects: any[]): string[] {
  return effects
    .filter((effect) => effect && effect.type === 'message' && effect.id)
    .map((effect) => effect.id);
}

function dialogOf(effects: any[]): any {
  const dialog = effects.find((effect) => effect && effect.type === 'dialog');
  assert.ok(dialog, 'expected a dialog effect');
  return dialog.dialog;
}

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------

function profile(id: string, name: string, extra?: Record<string, unknown>): any {
  return {
    schemaVersion: 2,
    id,
    name,
    departments: {},
    blocked: [],
    ...(extra || {}),
  };
}

function pair(id: string, name: string, revision: string, extra?: Record<string, unknown>) {
  return { id, label: name, profile: profile(id, name, extra), revision };
}

const P1 = pair('profile-1', 'Work profile', 'rev-1');
const P2 = pair('profile-2', 'Second profile', 'rev-b');

function selectionFor(activeId: string | null, activeLabel: string | null, revision: string) {
  return { known: true, activeId, activeLabel, revision };
}

function setSelection(
  state: any,
  pairs: any[],
  selection: any,
): any {
  const start = send(state, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  return run(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: pairs,
    selection,
  });
}

function addPickerEntries(state: any, pairs: any[], selection: any): any {
  const start = send(state, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  return run(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: view(start.state).key,
    profiles: pairs,
    selection,
  });
}

function openClean(pairValue = P1, selection: any = selectionFor(P1.profile.id, P1.profile.name, 'sel-1')): any {
  let state = API.createState({ language: 'en' });
  state = run(state, {
    type: 'switchBack',
    profileId: pairValue.profile.id,
    profile: pairValue.profile,
    revision: pairValue.revision,
  });
  assert.equal(view(state).baseState, 'C');
  return setSelection(state, [pairValue], selection);
}

function dirtyState(
  pairValue = P1,
  selection: any = selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  draftName = 'Draft A',
): any {
  let state = openClean(pairValue, selection);
  state = run(state, {
    type: 'edit',
    draft: { ...pairValue.profile, name: draftName },
  });
  assert.equal(view(state).baseState, 'D');
  return state;
}

function stageNew(draft: any): any {
  let state = API.createState({ language: 'en' });
  const opened = send(state, { type: 'new' });
  const dialog = dialogOf(opened.effects);
  const confirmed = send(opened.state, {
    type: 'templateConfirm',
    dialogId: dialog.id,
    name: draft.name,
  });
  const request = requestOf(confirmed.effects, 'Template');
  state = run(confirmed.state, {
    type: 'templateSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profile: draft,
  });
  assert.equal(view(state).baseState, 'N');
  return state;
}

function newState(): any {
  return stageNew(profile('profile-new', 'New draft'));
}

function withNotice(base: 'N' | 'C' | 'D', notice: 'I' | 'Q' | 'F' | 'R' | 'K' | 'G'): any {
  let state = base === 'N' ? newState() : base === 'C' ? openClean() : dirtyState();
  if (notice === 'I') return state;
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
    code: 'PROFILE_REVISION_CONFLICT',
    currentRevision: null,
  });
  state = conflict.state;
  assert.equal(view(state).notice.kind, 'Q');
  if (notice === 'Q') return state;
  const read = requestOf(conflict.effects, 'StateRead');
  if (notice === 'F') {
    state = run(state, { type: 'compareError', requestId: read.requestId, targetKey: read.targetKey });
    assert.equal(view(state).notice.kind, 'F');
    return state;
  }
  const id = state.pendingWrite ? null : view(state).profileId;
  const present = pair(id || 'profile-1', 'Server copy', 'rev-2');
  if (notice === 'G') {
    state = run(state, {
      type: 'compareSuccess',
      requestId: read.requestId,
      targetKey: read.targetKey,
      profiles: [],
      selection: selectionFor(null, null, 'sel-2'),
    });
    assert.equal(view(state).notice.kind, 'G');
    return state;
  }
  state = run(state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [present],
    selection: selectionFor(present.profile.id, present.profile.name, 'sel-2'),
  });
  assert.equal(view(state).notice.kind, 'R');
  if (notice === 'R') return state;
  state = run(state, { type: 'keep' });
  assert.equal(view(state).notice.kind, 'K');
  return state;
}

function stalePickerClean(): any {
  // C/I with displayed base rev-1 but a newer picker entry rev-2.
  let state = openClean();
  const start = send(state, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const switched = send(start.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const reloaded = send(switched.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [pair('profile-1', 'Work profile', 'rev-2'), P2],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  const back = send(reloaded.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(back.state).base.revision, 'rev-1');
  assert.equal(
    view(back.state).picker.find((entry: any) => entry.id === 'profile-1').revision,
    'rev-2',
  );
  return back.state;
}

// ---------------------------------------------------------------------------
// T1 - Save ownership, busy writes and settlement
// ---------------------------------------------------------------------------

test('T1 pure: a held Save is the only write and its result owns the record', () => {
  let state = dirtyState();
  const first = send(state, { type: 'save' });
  const write = requestOf(first.effects, 'Save');
  assert.equal(write.method, 'POST');
  assert.equal(write.path, '/api/profiles');
  assert.equal(write.body.expectedRevision, 'rev-1');
  assert.equal(Object.prototype.hasOwnProperty.call(write.body, 'revision'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(write.body, 'expectedActiveRevision'), false);
  assert.deepEqual(messageIds(first.effects), ['SENDING']);
  const draftB = { ...P1.profile, name: 'Draft B' };
  const edited = send(first.state, { type: 'edit', draft: draftB });
  assert.equal(view(edited.state).baseState, 'D');
  const second = send(edited.state, { type: 'save' });
  assert.deepEqual(messageIds(second.effects), ['BUSY']);
  assert.equal(requests(second.effects).length, 0, 'no queue and no second write');

  const settled = send(second.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Server normalized' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).baseState, 'D');
  assert.equal(view(settled.state).draft.name, 'Draft B', 'the exact later draft survives');
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.equal(view(settled.state).draft.revision, undefined);
  assert.deepEqual(messageIds(settled.effects), ['SAVED_MORE']);

  const next = send(settled.state, { type: 'save' });
  const nextWrite = requestOf(next.effects, 'Save');
  assert.equal(nextWrite.body.expectedRevision, 'rev-2');
  assert.deepEqual(nextWrite.body, { ...draftB, expectedRevision: 'rev-2' });
});

test('T1 pure: a matching Save replaces the draft and clears dirty', () => {
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const settled = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Server content' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).baseState, 'C');
  assert.equal(view(settled.state).dirty, false);
  assert.equal(view(settled.state).draft.name, 'Server content');
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.deepEqual(messageIds(settled.effects), ['SAVED']);
});

test('T1 pure: 400 keeps the old base and draft; 409 becomes Checking', () => {
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const rejected = send(saved.state, {
    type: 'saveError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 400,
    code: 'INVALID_JSON',
    localized: { en: 'The request was invalid.', th: 'คำขอไม่ถูกต้อง' },
  });
  assert.equal(view(rejected.state).base.revision, 'rev-1');
  assert.equal(view(rejected.state).draft.name, 'Draft A');
  assert.equal(view(rejected.state).baseState, 'D');
  assert.equal(view(rejected.state).notice.kind, 'I');
  assert.equal(requests(rejected.effects).length, 0, 'a definite rejection sends no read or retry');
  const shown = rejected.effects.find((effect: any) => effect.type === 'message');
  assert.equal(shown.text, 'The request was invalid.');

  const savedAgain = send(state, { type: 'save' });
  const writeAgain = requestOf(savedAgain.effects, 'Save');
  const conflict = send(savedAgain.state, {
    type: 'saveConflict',
    requestId: writeAgain.requestId,
    targetKey: writeAgain.targetKey,
    code: 'PROFILE_REVISION_CONFLICT',
    currentRevision: null,
  });
  assert.equal(view(conflict.state).notice.kind, 'Q');
  assert.equal(view(conflict.state).notice.resultId, 'SAVE_CONFLICT');
  assert.equal(view(conflict.state).draft.name, 'Draft A');
  const read = requestOf(conflict.effects, 'StateRead');
  assert.equal(read.method, 'GET');
  assert.equal(read.path, '/api/state?lang=en');
});

test('T1 pure: a detached Save result updates its owner without focus change', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const switched = send(saved.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  assert.equal(view(switched.state).profileId, 'profile-2');
  const settled = send(switched.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Owner saved' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).profileId, 'profile-2', 'focus stays on the open record');
  assert.equal(view(settled.state).draft.name, P2.profile.name);
  const owner = view(settled.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.baseState, 'C');
  const detached = settled.effects.find(
    (effect: any) => effect.type === 'message' && effect.id === 'SAVED' && effect.detached,
  );
  assert.ok(detached, 'the result is announced with the target label');
  assert.equal(detached.label, 'Owner saved');
  assert.match(detached.wrapperText, /Owner saved/);
  assert.equal(settled.effects.some((effect: any) => effect.type === 'focus'), false);
});

test('T1 pure: a duplicate Save reply is ignored', () => {
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const reply = {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Only once' },
    revision: 'rev-2',
  };
  const settled = send(saved.state, reply);
  const repeated = send(settled.state, reply);
  assert.deepEqual(repeated.effects, []);
  assert.equal(view(repeated.state).base.revision, 'rev-2');
});

// ---------------------------------------------------------------------------
// T2 - Load latest adoption, comparison refresh and failed reads
// ---------------------------------------------------------------------------

test('T2 pure: changed D content first gives Compared, then a matching read asks before adopting', () => {
  const state = dirtyState();
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  assert.equal(read.path, '/api/state?lang=en');
  assert.equal(read.body, null);
  assert.deepEqual(messageIds(latest.effects), ['CHECKING']);

  const changed = { ...P1.profile, name: 'Server changed' };
  const compared = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair(changed.id, changed.name, 'rev-2')],
    selection: selectionFor('profile-1', 'Server changed', 'sel-2'),
  });
  assert.equal(view(compared.state).notice.kind, 'R');
  assert.equal(view(compared.state).notice.statusId, 'REVIEW_READY');
  assert.equal(view(compared.state).notice.targetPresent, true);
  assert.equal(view(compared.state).draft.name, 'Draft A', 'a changed read never adopts the draft');
  assert.equal(view(compared.state).base.revision, 'rev-1');
  assert.equal(requests(compared.effects).length, 0, 'a comparison reply never writes');

  const second = send(compared.state, { type: 'loadLatest' });
  const secondRead = requestOf(second.effects, 'StateRead');
  const matching = send(second.state, {
    type: 'latestSuccess',
    requestId: secondRead.requestId,
    targetKey: secondRead.targetKey,
    profiles: [pair(changed.id, changed.name, 'rev-2')],
    selection: selectionFor('profile-1', 'Server changed', 'sel-2'),
  });
  assert.equal(view(matching.state).notice.kind, 'R');
  const dialog = view(matching.state).dialog;
  assert.ok(dialog, 'a matching follow-up opens the discard confirmation');
  assert.equal(dialog.operation, 'DiscardLatest');
  assert.equal(dialog.messageId, 'DISCARD_LATEST');
  assert.equal(view(matching.state).draft.name, 'Draft A');

  const cancelled = send(matching.state, {
    type: 'latestDiscardCancel',
    dialogId: dialog.id,
  });
  assert.equal(view(cancelled.state).notice.kind, 'R');
  assert.equal(view(cancelled.state).draft.name, 'Draft A');
  const focus = cancelled.effects.find((effect: any) => effect.type === 'focus');
  assert.equal(focus.target, 'loadLatest');

  // Confirm the captured read.
  const third = send(cancelled.state, { type: 'loadLatest' });
  const thirdRead = requestOf(third.effects, 'StateRead');
  const again = send(third.state, {
    type: 'latestSuccess',
    requestId: thirdRead.requestId,
    targetKey: thirdRead.targetKey,
    profiles: [pair(changed.id, changed.name, 'rev-2')],
    selection: selectionFor('profile-1', 'Server changed', 'sel-2'),
  });
  const confirm = send(again.state, {
    type: 'latestDiscardConfirm',
    dialogId: view(again.state).dialog.id,
  });
  assert.equal(view(confirm.state).baseState, 'C');
  assert.equal(view(confirm.state).draft.name, 'Server changed');
  assert.equal(view(confirm.state).base.revision, 'rev-2');
  assert.equal(view(confirm.state).selection.revision, 'sel-2');
  assert.deepEqual(messageIds(confirm.effects), ['LATEST']);
  const heading = confirm.effects.find((effect: any) => effect.type === 'focus');
  assert.equal(heading.target, 'heading');
});

test('T2 pure: a changed follow-up re-renders Compared and waits', () => {
  let state = withNotice('D', 'R');
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const changedAgain = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Server third', 'rev-3')],
    selection: selectionFor('profile-1', 'Server third', 'sel-3'),
  });
  assert.equal(view(changedAgain.state).notice.kind, 'R');
  assert.equal(view(changedAgain.state).dialog, null);
  assert.equal(view(changedAgain.state).notice.inspected.target.revision, 'rev-3');
  assert.equal(view(changedAgain.state).draft.name, 'Draft A');
});

test('T2 pure: a held Load latest is invalidated by edit, undo, Keep/Back and switch', () => {
  const state = dirtyState();
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const undoDraft = { ...P1.profile, name: 'Draft A' };
  const editOne = send(latest.state, { type: 'edit', draft: { ...undoDraft, name: 'Typed' } });
  const editTwo = send(editOne.state, { type: 'edit', draft: undoDraft });
  assert.equal(view(editTwo.state).baseState, 'D');
  assert.equal(view(editTwo.state).notice.kind, 'I');
  const late = send(editTwo.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Server changed', 'rev-2')],
    selection: selectionFor('profile-1', 'Server changed', 'sel-2'),
  });
  assert.deepEqual(late.effects, []);
  assert.equal(view(late.state).draft.name, 'Draft A');
  assert.equal(view(late.state).base.revision, 'rev-1');

  // Keep while loading, then Back, then release: still ignored.
  let compared = withNotice('D', 'R');
  const held = send(compared, { type: 'loadLatest' });
  const heldRead = requestOf(held.effects, 'StateRead');
  const kept = send(held.state, { type: 'keep' });
  assert.equal(view(kept.state).notice.kind, 'K');
  assert.deepEqual(messageIds(kept.effects), ['KEEP_HINT']);
  const back = send(kept.state, { type: 'back' });
  assert.equal(view(back.state).notice.kind, 'R');
  const released = send(back.state, {
    type: 'latestSuccess',
    requestId: heldRead.requestId,
    targetKey: heldRead.targetKey,
    profiles: [pair('profile-1', 'Another', 'rev-9')],
    selection: selectionFor('profile-1', 'Another', 'sel-9'),
  });
  assert.deepEqual(released.effects, []);
  assert.equal(view(released.state).draft.name, 'Draft A');
  assert.equal(view(released.state).notice.inspected.target.revision, 'rev-2');

  // A switch cancels the read and the reply has no effect on the new record.
  let switched = dirtyState();
  const inFlight = send(switched, { type: 'loadLatest' });
  const inFlightRead = requestOf(inFlight.effects, 'StateRead');
  const move = send(inFlight.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const ignored = send(move.state, {
    type: 'latestSuccess',
    requestId: inFlightRead.requestId,
    targetKey: inFlightRead.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.deepEqual(ignored.effects, []);
  assert.equal(view(ignored.state).profileId, 'profile-2');
  assert.equal(view(ignored.state).draft.name, P2.profile.name);
});

test('T2 pure: failed Load latest follows the origin notice and never claims absence', () => {
  const cases: Array<['N' | 'C' | 'D', 'I' | 'Q' | 'F' | 'R' | 'K' | 'G', string]> = [
    ['C', 'I', 'I'],
    ['C', 'Q', 'F'],
    ['C', 'F', 'F'],
    ['D', 'R', 'F'],
    ['D', 'K', 'F'],
    ['C', 'G', 'G'],
  ];
  for (const [base, notice, expected] of cases) {
    let state = withNotice(base, notice);
    const latest = send(state, { type: 'loadLatest' });
    const read = requestOf(latest.effects, 'StateRead');
    const failed = send(latest.state, { type: 'latestError', requestId: read.requestId, targetKey: read.targetKey });
    assert.equal(view(failed.state).notice.kind, expected, `${base}/${notice}`);
    if (expected !== 'G') {
      assert.notEqual(view(failed.state).notice.kind, 'G', `${base}/${notice} must not claim absence`);
    }
    assert.deepEqual(messageIds(failed.effects), ['CHECK_FAILED']);
    assert.equal(requests(failed.effects).length, 0);
  }

  // E remains E and the ticket is cleared.
  const empty = API.createState();
  const emptyLatest = send(empty, { type: 'loadLatest' });
  const emptyRead = requestOf(emptyLatest.effects, 'StateRead');
  const emptyFailed = send(emptyLatest.state, { type: 'latestConflict', requestId: emptyRead.requestId, targetKey: emptyRead.targetKey });
  assert.equal(view(emptyFailed.state).baseState, 'E');
  assert.deepEqual(messageIds(emptyFailed.effects), ['CHECK_FAILED']);
});

// ---------------------------------------------------------------------------
// T3 - Proof source for ordinary and reviewed selection writes
// ---------------------------------------------------------------------------

test('T3 pure: ordinary Activate and Delete use the displayed proof, not a newer picker entry', () => {
  const state = stalePickerClean();
  const activated = send(state, { type: 'activate' });
  const activateRequest = requestOf(activated.effects, 'Activate');
  assert.equal(activateRequest.body.expectedRevision, 'rev-1');
  assert.equal(activateRequest.body.expectedActiveRevision, 'sel-1');

  const cancelled = send(activated.state, {
    type: 'activateError',
    requestId: activateRequest.requestId,
    targetKey: activateRequest.targetKey,
    status: 400,
    code: 'INVALID_REQUEST',
    localized: 'No',
  });
  const deleted = send(cancelled.state, { type: 'delete' });
  const dialog = dialogOf(deleted.effects);
  assert.equal(dialog.captured.sentBase.revision, 'rev-1');
  const confirmed = send(deleted.state, {
    type: 'deleteConfirm',
    dialogId: dialog.id,
  });
  const deleteRequest = requestOf(confirmed.effects, 'Delete');
  assert.equal(deleteRequest.body.expectedRevision, 'rev-1');
  assert.equal(deleteRequest.body.expectedActiveRevision, 'sel-1');
  const conflict = send(confirmed.state, {
    type: 'deleteConflict',
    requestId: deleteRequest.requestId,
    targetKey: deleteRequest.targetKey,
    currentRevision: 'rev-2',
  });
  assert.equal(view(conflict.state).notice.kind, 'Q');
  assert.equal(view(conflict.state).notice.resultId, 'DELETE_CONFLICT');
});

test('T3 pure: a completed notice blocks ordinary actions and reviewed writes use inspected proofs', () => {
  const state = withNotice('C', 'K');
  const blockedActivate = send(state, { type: 'activate' });
  assert.deepEqual(messageIds(blockedActivate.effects), ['REVIEW_FIRST']);
  assert.equal(requests(blockedActivate.effects).length, 0);

  const reviewed = send(state, { type: 'reviewedAction', action: 'Activate' });
  const activateRequest = requestOf(reviewed.effects, 'Activate');
  assert.equal(activateRequest.body.expectedRevision, 'rev-2');
  assert.equal(activateRequest.body.expectedActiveRevision, 'sel-2');
  assert.equal(activateRequest.body.id, 'profile-1');
  assert.equal(
    requests(reviewed.effects).some((effect) => effect.operation === 'Save'),
    false,
    'reviewed Activate never sends a Save',
  );

  const deletePress = send(state, { type: 'reviewedAction', action: 'Delete' });
  assert.equal(requests(deletePress.effects).length, 0, 'reviewed Delete waits for confirmation');
  const dialog = dialogOf(deletePress.effects);
  assert.equal(dialog.captured.sentBase.revision, 'rev-2');
  const confirmed = send(deletePress.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const deleteRequest = requestOf(confirmed.effects, 'Delete');
  assert.equal(deleteRequest.body.expectedRevision, 'rev-2');
  assert.equal(deleteRequest.body.expectedActiveRevision, 'sel-2');
});

test('T3 pure: REVIEW_FIRST and CHECKING never issue a queued write', () => {
  for (const notice of ['R', 'K'] as const) {
    const clean = withNotice('C', notice);
    for (const pressed of ['save', 'activate', 'delete'] as const) {
      const result = send(clean, { type: pressed });
      assert.equal(requests(result.effects).length, 0, `C/${notice}/${pressed}`);
      assert.deepEqual(messageIds(result.effects), ['REVIEW_FIRST'], `C/${notice}/${pressed}`);
    }
    const dirty = withNotice('D', notice);
    for (const pressed of ['save', 'delete'] as const) {
      const result = send(dirty, { type: pressed });
      assert.equal(requests(result.effects).length, 0, `D/${notice}/${pressed}`);
      assert.deepEqual(messageIds(result.effects), ['REVIEW_FIRST'], `D/${notice}/${pressed}`);
    }
    const dirtyActivate = send(dirty, { type: 'activate' });
    assert.deepEqual(messageIds(dirtyActivate.effects), ['SAVE_FIRST'], `D/${notice}/activate`);
    assert.equal(requests(dirtyActivate.effects).length, 0);
  }
  const checking = withNotice('C', 'Q');
  const saved = send(checking, { type: 'save' });
  assert.deepEqual(messageIds(saved.effects), ['CHECKING']);
  assert.equal(requests(saved.effects).length, 0);
});

// ---------------------------------------------------------------------------
// T4 - Reviewed Save and create collisions
// ---------------------------------------------------------------------------

test('T4 pure: Keep sends nothing and a reviewed Save uses the inspected revision', () => {
  let state = dirtyState();
  const firstSave = send(state, { type: 'save' });
  const write = requestOf(firstSave.effects, 'Save');
  const conflict = send(firstSave.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Reviewed', 'rev-2')],
    selection: selectionFor('profile-1', 'Reviewed', 'sel-2'),
  });
  const kept = send(compared.state, { type: 'keep' });
  assert.equal(view(kept.state).notice.kind, 'K');
  assert.equal(requests(kept.effects).length, 0, 'Keep never writes');

  const reviewed = send(kept.state, { type: 'reviewedAction', action: 'Save' });
  const reviewedRequest = requestOf(reviewed.effects, 'Save');
  assert.equal(reviewedRequest.body.expectedRevision, 'rev-2');
  assert.equal(reviewedRequest.body.name, 'Draft A');
  assert.equal(reviewedRequest.body.revision, undefined);

  const secondConflict = send(reviewed.state, {
    type: 'saveConflict',
    requestId: reviewedRequest.requestId,
    targetKey: reviewedRequest.targetKey,
  });
  assert.equal(view(secondConflict.state).notice.kind, 'Q');
  assert.equal(view(secondConflict.state).notice.resultId, 'SAVE_CONFLICT');
  assert.ok(
    view(secondConflict.state).decision > view(reviewed.state).decision,
    'opening a new notice advances the decision revision',
  );
  assert.equal(view(secondConflict.state).notice.inspected, null, 'Q never owns the previous snapshot');
});

test('T4 pure: a reviewed Save success installs the returned pair and shows SAVED', () => {
  const state = withNotice('D', 'K');
  const reviewed = send(state, { type: 'reviewedAction', action: 'Save' });
  const request = requestOf(reviewed.effects, 'Save');
  const settled = send(reviewed.state, {
    type: 'saveSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profile: { ...P1.profile, name: 'Reviewed saved' },
    revision: 'rev-2b',
  });
  assert.equal(view(settled.state).baseState, 'C');
  assert.equal(view(settled.state).base.revision, 'rev-2b');
  assert.equal(view(settled.state).draft.name, 'Reviewed saved');
  assert.deepEqual(messageIds(settled.effects), ['SAVED']);
});

test('T4 pure: the first Save of a staged draft uses the create marker and a collision uses the inspected proof', () => {
  const staged = newState();
  const saved = send(staged, { type: 'save' });
  const first = requestOf(saved.effects, 'Save');
  assert.equal(first.body.expectedRevision, 'create');
  assert.equal(first.body.id, 'profile-new');

  const conflict = send(saved.state, {
    type: 'saveConflict',
    requestId: first.requestId,
    targetKey: first.targetKey,
  });
  const read = requestOf(conflict.effects, 'StateRead');
  const present = pair('profile-new', 'Existing', 'rev-x');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [present],
    selection: selectionFor(null, null, 'sel-x'),
  });
  assert.equal(view(compared.state).notice.kind, 'R');
  assert.equal(view(compared.state).notice.inspected.target.present, true);
  const kept = send(compared.state, { type: 'keep' });
  // A restart is unobserved: all captured tokens stay.
  const restarted = send(kept.state, { type: 'serverRestart' });
  assert.deepEqual(restarted.effects, []);
  const reviewed = send(restarted.state, { type: 'reviewedAction', action: 'Save' });
  const reviewedRequest = requestOf(reviewed.effects, 'Save');
  assert.equal(reviewedRequest.body.expectedRevision, 'rev-x');
});

// ---------------------------------------------------------------------------
// T6 - Selection Unknown after an active Delete
// ---------------------------------------------------------------------------

test('T6 pure: deleting the active profile shows Unknown, and picker Open keeps it', () => {
  let state = addPickerEntries(
    openClean(),
    [P1, P2],
    selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  );
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirm = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const request = requestOf(confirm.effects, 'Delete');
  const settled = send(confirm.state, {
    type: 'deleteSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).profileId, P2.profile.id, 'the next saved profile opens');
  assert.equal(view(settled.state).selection.known, false);
  assert.deepEqual(messageIds(settled.effects), ['DELETED']);
  assert.equal(requests(settled.effects).length, 0, 'no automatic state read follows Delete');
});

test('T6 pure: an active Delete with nothing saved left requests the draft template', () => {
  const state = openClean();
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirm = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const request = requestOf(confirm.effects, 'Delete');
  const settled = send(confirm.state, {
    type: 'deleteSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).baseState, 'E');
  assert.equal(view(settled.state).selection.known, false);
  const template = requestOf(settled.effects, 'Template');
  assert.equal(template.body.name, 'New profile');
  assert.equal(view(settled.state).pendingTemplate.source, 'initial');
});

test('T6 pure: a picker Open keeps Unknown and blocks writes until the selection is read', () => {
  let state = addPickerEntries(
    openClean(),
    [P1, P2],
    selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  );
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirm = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const request = requestOf(confirm.effects, 'Delete');
  state = run(confirm.state, {
    type: 'deleteSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    ok: true,
  });
  assert.equal(view(state).profileId, P2.profile.id);
  assert.equal(view(state).selection.known, false, 'picker Open installs only the profile pair');

  const activate = send(state, { type: 'activate' });
  assert.deepEqual(messageIds(activate.effects), ['SELECTION_UNKNOWN']);
  assert.equal(requests(activate.effects).length, 0);
  const offer = activate.effects.find((effect: any) => effect.type === 'offerLoadLatest');
  assert.ok(offer, 'the hint offers Load latest');

  const deletePress = send(state, { type: 'delete' });
  assert.deepEqual(messageIds(deletePress.effects), ['SELECTION_UNKNOWN']);
  assert.equal(requests(deletePress.effects).length, 0);

  const dirty = send(state, {
    type: 'edit',
    draft: { ...P2.profile, name: 'Dirty second' },
  });
  const dirtyActivate = send(dirty.state, { type: 'activate' });
  assert.deepEqual(messageIds(dirtyActivate.effects), ['SAVE_FIRST']);
  assert.equal(requests(dirtyActivate.effects).length, 0);
});

test('T6 pure: failed and successful reads are the only selection recovery', () => {
  let state = addPickerEntries(
    openClean(),
    [P1, P2],
    selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  );
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirm = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const request = requestOf(confirm.effects, 'Delete');
  state = run(confirm.state, {
    type: 'deleteSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    ok: true,
  });

  const failed = send(state, { type: 'loadLatest' });
  const failedRead = requestOf(failed.effects, 'StateRead');
  const failedState = send(failed.state, { type: 'latestError', requestId: failedRead.requestId, targetKey: failedRead.targetKey });
  assert.equal(view(failedState.state).selection.known, false);
  assert.deepEqual(messageIds(failedState.effects), ['CHECK_FAILED']);
  const stillBlocked = send(failedState.state, { type: 'activate' });
  assert.deepEqual(messageIds(stillBlocked.effects), ['SELECTION_UNKNOWN']);

  const retry = send(failedState.state, { type: 'loadLatest' });
  const retryRead = requestOf(retry.effects, 'StateRead');
  const recovered = send(retry.state, {
    type: 'latestSuccess',
    requestId: retryRead.requestId,
    targetKey: retryRead.targetKey,
    profiles: [P1, P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.equal(view(recovered.state).selection.known, true);
  assert.equal(view(recovered.state).selection.activeId, P2.profile.id);
  const activate = send(recovered.state, { type: 'activate' });
  assert.equal(requestOf(activate.effects, 'Activate').body.expectedActiveRevision, 'sel-b');

  // An eligible clean Settings reload also recovers a known selection.
  let reloaded = openClean(P2, { known: false, activeId: null, activeLabel: null, revision: null });
  const start = send(reloaded, { type: 'reloadStart' });
  const reloadRequest = requestOf(start.effects, 'Reload');
  reloaded = run(start.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: reloadRequest.targetKey,
    profiles: [P1, P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.equal(view(reloaded).selection.known, true);

  // A dirty reload is ineligible and preserves Unknown.
  const dirty = run(reloaded, { type: 'edit', draft: { ...P2.profile, name: 'Dirty' } });
  const dirtyStateUnknown = { ...dirty, selection: { known: false, activeId: null, activeLabel: null, revision: null } };
  const dirtyStart = send(dirtyStateUnknown, { type: 'reloadStart' });
  const dirtyRequest = requestOf(dirtyStart.effects, 'Reload');
  const dirtyReload = send(dirtyStart.state, {
    type: 'reloadSuccess',
    requestId: dirtyRequest.requestId,
    targetKey: dirtyRequest.targetKey,
    profiles: [P1, P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.equal(view(dirtyReload.state).selection.known, false);
  assert.equal(view(dirtyReload.state).draft.name, 'Dirty');
});

test('T6 pure: staged Delete stays local and removes the draft', () => {
  const staged = newState();
  const press = send(staged, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  assert.equal(dialog.operation, 'DiscardNew');
  assert.equal(requests(press.effects).length, 0);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  assert.equal(view(confirmed.state).baseState, 'E');
  const template = requestOf(confirmed.effects, 'Template');
  assert.equal(template.body.name, 'New profile', 'the removal fallback requests a draft');
  assert.deepEqual(messageIds(confirmed.effects), ['DISCARDED']);
});

// ---------------------------------------------------------------------------
// T8 - Conflicts never claim absence without a successful read
// ---------------------------------------------------------------------------

test('T8 pure: Activate conflicts give Checking, then Compared or CheckFailed, never Gone', () => {
  const state = openClean();
  const activated = send(state, { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  const conflict = send(activated.state, {
    type: 'activateConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  assert.equal(view(conflict.state).notice.kind, 'Q');
  assert.equal(view(conflict.state).notice.resultId, 'ACTIVATE_REJECTED');
  assert.equal(view(conflict.state).base.revision, 'rev-1');
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Work profile', 'rev-2')],
    selection: selectionFor('profile-2', 'Second profile', 'sel-2'),
  });
  assert.equal(view(compared.state).notice.kind, 'R');
  assert.notEqual(view(compared.state).notice.kind, 'G');
  assert.equal(view(compared.state).notice.inspected.target.present, true);
  assert.equal(view(compared.state).notice.selectionLabel, 'Second profile');

  const failed = send(conflict.state, { type: 'compareError', requestId: read.requestId, targetKey: read.targetKey });
  assert.equal(view(failed.state).notice.kind, 'F');
  assert.deepEqual(messageIds(failed.effects), ['CHECK_FAILED']);
});

test('T8 pure: confirmed absence gives Gone with the observed selection, including none', () => {
  let state = openClean();
  const activated = send(state, { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  const conflict = send(activated.state, { type: 'activateConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const gone = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');
  assert.equal(view(gone.state).notice.selectionLabel, 'No active profile');
  assert.equal(view(gone.state).base.revision, 'rev-1', 'the old profile pair is retained');
  assert.equal(view(gone.state).draft.name, 'Work profile');
});

test('T8 pure: Activate 404 checks the latest values before saying gone', () => {
  const state = openClean();
  const activated = send(state, { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  const missing = send(activated.state, {
    type: 'activateError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 404,
    code: 'PROFILE_NOT_FOUND',
  });
  assert.equal(view(missing.state).notice.kind, 'Q');
  assert.equal(view(missing.state).notice.resultId, 'ACTIVATE_REJECTED');
  assert.notEqual(view(missing.state).notice.kind, 'G');
  const read = requestOf(missing.effects, 'StateRead');
  const gone = send(missing.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');
});

test('T8 pure: read snapshots with missing revisions cannot establish absence', () => {
  const state = openClean();
  const activated = send(state, { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  const conflict = send(activated.state, { type: 'activateConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  // Section 6 refuses the wire body before any comparison event is emitted.
  assert.equal(API.validateStateRead({ profiles: [{ ...P1.profile }] }).valid, false);
  const invalid = send(conflict.state, {
    type: 'compareError',
    requestId: read.requestId,
    targetKey: read.targetKey,
    status: 200,
  });
  assert.equal(view(invalid.state).notice.kind, 'F');
  assert.notEqual(view(invalid.state).notice.kind, 'G');

  const latest = send(state, { type: 'loadLatest' });
  const latestRead = requestOf(latest.effects, 'StateRead');
  assert.equal(API.validateStateRead({ profiles: [{ ...P1.profile, id: 'profile-1' }] }).valid, false);
  const invalidLatest = send(latest.state, {
    type: 'latestError',
    requestId: latestRead.requestId,
    targetKey: latestRead.targetKey,
    status: 200,
  });
  assert.notEqual(view(invalidLatest.state).notice.kind, 'G');
  assert.equal(view(invalidLatest.state).base.revision, 'rev-1');
});

test('T8 pure: Save and Delete 409 with currentRevision null retain the draft and never guess', () => {
  let dirty = dirtyState();
  const saved = send(dirty, { type: 'save' });
  const saveWrite = requestOf(saved.effects, 'Save');
  const saveConflict = send(saved.state, {
    type: 'saveConflict',
    requestId: saveWrite.requestId,
    targetKey: saveWrite.targetKey,
    code: 'PROFILE_REVISION_CONFLICT',
    currentRevision: null,
  });
  assert.equal(view(saveConflict.state).notice.kind, 'Q');
  assert.equal(view(saveConflict.state).draft.name, 'Draft A');
  assert.equal(view(saveConflict.state).base.revision, 'rev-1');
  assert.notEqual(view(saveConflict.state).notice.kind, 'G');

  let clean = openClean();
  const deleted = send(clean, { type: 'delete' });
  const dialog = dialogOf(deleted.effects);
  const confirmed = send(deleted.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const deleteWrite = requestOf(confirmed.effects, 'Delete');
  const deleteConflict = send(confirmed.state, {
    type: 'deleteConflict',
    requestId: deleteWrite.requestId,
    targetKey: deleteWrite.targetKey,
    currentRevision: null,
  });
  assert.equal(view(deleteConflict.state).notice.kind, 'Q');
  assert.equal(view(deleteConflict.state).base.revision, 'rev-1');
  assert.notEqual(view(deleteConflict.state).notice.kind, 'G');

  const saveRequest = requestOf(saved.effects, 'Save');
  assert.equal(Object.prototype.hasOwnProperty.call(saveRequest.body, 'currentActiveRevision'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saveRequest.body, 'expectedActiveRevision'), false);
});

// ---------------------------------------------------------------------------
// T9 - Settings reload eligibility and cache freshness
// ---------------------------------------------------------------------------

test('T9 pure: an eligible clean reload adopts both pairs; ineligible views keep them', () => {
  let clean = openClean();
  const start = send(clean, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const adopted = send(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [pair('profile-1', 'Reloaded', 'rev-2')],
    selection: selectionFor('profile-1', 'Reloaded', 'sel-2'),
  });
  assert.equal(view(adopted.state).baseState, 'C');
  assert.equal(view(adopted.state).draft.name, 'Reloaded');
  assert.equal(view(adopted.state).base.revision, 'rev-2');
  assert.equal(view(adopted.state).selection.revision, 'sel-2');

  for (const notice of ['R', 'K'] as const) {
    const state = withNotice('D', notice);
    const reload = send(state, { type: 'reloadStart' });
    const reloadRequest = requestOf(reload.effects, 'Reload');
    const result = send(reload.state, {
      type: 'reloadSuccess',
      requestId: reloadRequest.requestId,
      targetKey: reloadRequest.targetKey,
      profiles: [pair('profile-1', 'Newer', 'rev-9')],
      selection: selectionFor('profile-1', 'Newer', 'sel-9'),
    });
    assert.equal(view(result.state).draft.name, 'Draft A', `${notice} draft preserved`);
    assert.equal(view(result.state).base.revision, 'rev-1', `${notice} base preserved`);
    assert.equal(view(result.state).notice.kind, notice);
    assert.equal(view(result.state).selection.revision, 'sel-1');
  }

  let staged = newState();
  const stagedStart = send(staged, { type: 'reloadStart' });
  const stagedRequest = requestOf(stagedStart.effects, 'Reload');
  const stagedResult = send(stagedStart.state, {
    type: 'reloadSuccess',
    requestId: stagedRequest.requestId,
    targetKey: stagedRequest.targetKey,
    profiles: [pair('profile-new', 'Saved elsewhere', 'rev-new')],
    selection: selectionFor('profile-new', 'Saved elsewhere', 'sel-new'),
  });
  assert.equal(view(stagedResult.state).baseState, 'N');
  assert.equal(view(stagedResult.state).draft.name, 'New draft');
});

test('T9 pure: an eligible clean reload omitting the saved target shows Gone and keeps the pair', () => {
  const clean = openClean();
  const start = send(clean, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const gone = send(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');
  assert.equal(view(gone.state).base.revision, 'rev-1');
  assert.equal(view(gone.state).draft.name, 'Work profile');
  assert.equal(view(gone.state).selection.activeId, P2.profile.id);
});

test('T9 pure: edits, writes and late replies cannot be undone by a stale reload', () => {
  let state = dirtyState();
  const start = send(state, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const edited = send(start.state, { type: 'edit', draft: { ...P1.profile, name: 'Typed during reload' } });
  const late = send(edited.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.equal(view(late.state).draft.name, 'Typed during reload');
  assert.equal(view(late.state).base.revision, 'rev-1');

  // A write acknowledged during the reload cannot be undone by the older list.
  let saving = dirtyState();
  const writeStart = send(saving, { type: 'reloadStart' });
  const writeReload = requestOf(writeStart.effects, 'Reload');
  const saved = send(writeStart.state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const settled = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Acknowledged' },
    revision: 'rev-ack',
  });
  const stale = send(settled.state, {
    type: 'reloadSuccess',
    requestId: writeReload.requestId,
    targetKey: writeReload.targetKey,
    profiles: [pair('profile-1', 'Old cache', 'rev-old')],
    selection: selectionFor('profile-1', 'Old cache', 'sel-old'),
  });
  assert.equal(view(stale.state).base.revision, 'rev-ack');
  assert.equal(view(stale.state).draft.name, 'Acknowledged');
  assert.deepEqual(stale.effects, [], 'the fresh follow-up ticket supersedes the skipped pre-Save read');

  // Older reload replies are ignored once a newer reload owns the ticket.
  let older = openClean();
  const first = send(older, { type: 'reloadStart' });
  const firstRequest = requestOf(first.effects, 'Reload');
  const second = send(first.state, { type: 'reloadStart' });
  const secondRequest = requestOf(second.effects, 'Reload');
  const ignored = send(second.state, {
    type: 'reloadSuccess',
    requestId: firstRequest.requestId,
    targetKey: firstRequest.targetKey,
    profiles: [pair('profile-1', 'First', 'rev-first')],
    selection: selectionFor('profile-1', 'First', 'sel-first'),
  });
  assert.deepEqual(ignored.effects, []);
  const applied = send(ignored.state, {
    type: 'reloadSuccess',
    requestId: secondRequest.requestId,
    targetKey: secondRequest.targetKey,
    profiles: [pair('profile-1', 'Second', 'rev-second')],
    selection: selectionFor('profile-1', 'Second', 'sel-second'),
  });
  assert.equal(view(applied.state).base.revision, 'rev-second');
});

test('T9 pure: reload errors keep the editor and auth resume is explicit', () => {
  const state = openClean();
  const start = send(state, { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const failed = send(start.state, { type: 'reloadError', requestId: request.requestId, targetKey: request.targetKey });
  assert.equal(view(failed.state).base.revision, 'rev-1');
  assert.equal(view(failed.state).draft.name, 'Work profile');
  assert.equal(failed.effects[0].type, 'settingsError');

  const resumeStart = send(failed.state, { type: 'authResumeStart' });
  const resumeRequest = requestOf(resumeStart.effects, 'Reload');
  const resumed = send(resumeStart.state, {
    type: 'authResumeSuccess',
    requestId: resumeRequest.requestId,
    targetKey: resumeRequest.targetKey,
    profiles: [pair('profile-1', 'Work profile', 'rev-1')],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
    valid: true,
  });
  assert.equal(view(resumed.state).auth.lost, false);
  assert.equal(resumed.effects.some((effect: any) => effect.type === 'authResume'), true);

  // A held Settings reload is canceled by auth loss and its reply cannot
  // replace the retained editor proofs after the shell is hidden.
  const held = openClean();
  const heldStart = send(held, { type: 'reloadStart' });
  const heldRequest = requestOf(heldStart.effects, 'Reload');
  const lost = send(heldStart.state, { type: 'authLost' });
  assert.equal(view(lost.state).auth.lost, true);
  assert.ok(lost.effects.some((effect: any) => effect.type === 'cancelRead'
    && effect.requestId === heldRequest.requestId), 'the held reload is canceled');
  const late = send(lost.state, {
    type: 'reloadSuccess',
    requestId: heldRequest.requestId,
    targetKey: heldRequest.targetKey,
    profiles: [pair('profile-1', 'Hidden replacement', 'rev-9')],
    selection: selectionFor('profile-1', 'Hidden replacement', 'sel-9'),
  });
  assert.deepEqual(late.effects, [], 'a reply after auth loss is ignored');
  assert.equal(view(late.state).base.revision, 'rev-1');
  assert.equal(view(late.state).draft.name, 'Work profile');
});

// ---------------------------------------------------------------------------
// 363 build-order piece 1 (design 363-RENDER-SIMPLE, read-after-Save contract
// kept from 363-RENDER-DESIGN): one read after a Save settles when its Settings
// reload was skipped.
// ---------------------------------------------------------------------------

test('363 PB6: a pre-Save Settings GET earns one fresh read after Save in both reply orders', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const savedPair = pair(P2.profile.id, 'Saved fallback', 'rev-saved');
  const recovered = selectionFor(P2.profile.id, 'Saved fallback', 'sel-recovered');

  function startPreSaveReload() {
    let state = openClean(P2, unknown);
    state = run(state, { type: 'edit', draft: { ...P2.profile, name: 'Saved fallback' } });
    const reloadStart = send(state, { type: 'reloadStart' });
    const preReload = requestOf(reloadStart.effects, 'Reload');
    const pressed = send(reloadStart.state, { type: 'save' });
    const write = requestOf(pressed.effects, 'Save');
    assert.equal(view(pressed.state).selection.known, false, 'the overlapping Save starts with Unknown selection');
    return { state: pressed.state, preReload, write };
  }

  // Order 1: the pre-Save GET replies during Save, then Save settles.
  const first = startPreSaveReload();
  const preReply = send(first.state, {
    type: 'reloadSuccess',
    requestId: first.preReload.requestId,
    targetKey: first.preReload.targetKey,
    profiles: [P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-pre'),
  });
  assert.equal(requests(preReply.effects).filter((effect: any) => effect.operation === 'Reload').length, 0,
    'the pre-Save reply returns before Save and starts no read of its own');
  assert.equal(view(preReply.state).selection.known, false, 'the skipped pre-Save reply does not adopt selection');
  const savedFirst = send(preReply.state, {
    type: 'saveSuccess',
    requestId: first.write.requestId,
    targetKey: first.write.targetKey,
    profile: savedPair.profile,
    revision: savedPair.revision,
  });
  assert.equal(view(savedFirst.state).selection.known, false, 'the Save reply never sets the selection');
  const followUp = requestOf(savedFirst.effects, 'Reload');
  assert.notEqual(followUp.requestId, first.preReload.requestId, 'the follow-up is a fresh ticket');
  assert.equal(followUp.followUp, true, 'the follow-up is one tagged ordinary Settings read');
  const resolved = send(savedFirst.state, {
    type: 'reloadSuccess',
    requestId: followUp.requestId,
    targetKey: followUp.targetKey,
    profiles: [savedPair],
    selection: recovered,
  });
  assert.equal(view(resolved.state).selection.known, true, 'the fresh read restores the selection');
  assert.equal(view(resolved.state).selection.revision, 'sel-recovered');
  assert.equal(view(resolved.state).baseState, 'C');
  assert.deepEqual(requests(resolved.effects), [], 'the restored read cannot earn another');

  // Order 2: Save replies first, then the old pre-Save GET arrives late.
  const second = startPreSaveReload();
  const saveFirst = send(second.state, {
    type: 'saveSuccess',
    requestId: second.write.requestId,
    targetKey: second.write.targetKey,
    profile: savedPair.profile,
    revision: savedPair.revision,
  });
  const followUp2 = requestOf(saveFirst.effects, 'Reload');
  assert.notEqual(followUp2.requestId, second.preReload.requestId);
  const late = send(saveFirst.state, {
    type: 'reloadSuccess',
    requestId: second.preReload.requestId,
    targetKey: second.preReload.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P2.profile.id, 'Stale label', 'sel-stale'),
  });
  assert.deepEqual(late.effects, [], 'the older pre-Save reply is ignored after Save superseded it');
  assert.equal(view(late.state).selection.known, false);
  const resolved2 = send(late.state, {
    type: 'reloadSuccess',
    requestId: followUp2.requestId,
    targetKey: followUp2.targetKey,
    profiles: [savedPair],
    selection: recovered,
  });
  assert.equal(view(resolved2.state).selection.known, true);
  assert.equal(view(resolved2.state).selection.revision, 'sel-recovered');
  assert.deepEqual(requests(resolved2.effects), []);
});

test('363 PB6: a Settings GET started during Save earns one follow-up in both reply orders', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const savedPair = pair(P2.profile.id, 'Saved overlap', 'rev-overlap');
  const recovered = selectionFor(P2.profile.id, 'Saved overlap', 'sel-overlap');

  function startDuringSave() {
    let state = openClean(P2, unknown);
    state = run(state, { type: 'edit', draft: { ...P2.profile, name: 'Saved overlap' } });
    const pressed = send(state, { type: 'save' });
    const write = requestOf(pressed.effects, 'Save');
    const reloadStart = send(pressed.state, { type: 'reloadStart' });
    const during = requestOf(reloadStart.effects, 'Reload');
    return { state: reloadStart.state, during, write };
  }

  const first = startDuringSave();
  const duringLate = send(first.state, {
    type: 'saveSuccess',
    requestId: first.write.requestId,
    targetKey: first.write.targetKey,
    profile: savedPair.profile,
    revision: savedPair.revision,
  });
  const followUp = requestOf(duringLate.effects, 'Reload');
  assert.notEqual(followUp.requestId, first.during.requestId);
  assert.equal(followUp.followUp, true);
  const staleReply = send(duringLate.state, {
    type: 'reloadSuccess',
    requestId: first.during.requestId,
    targetKey: first.during.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P2.profile.id, 'stale', 'sel-stale'),
  });
  assert.deepEqual(staleReply.effects, [], 'the during-Save reply is stale after Save settled');
  const resolved = send(staleReply.state, {
    type: 'reloadSuccess',
    requestId: followUp.requestId,
    targetKey: followUp.targetKey,
    profiles: [savedPair],
    selection: recovered,
  });
  assert.equal(view(resolved.state).selection.known, true);
  assert.equal(view(resolved.state).selection.revision, 'sel-overlap');
  assert.deepEqual(requests(resolved.effects), []);

  const second = startDuringSave();
  const duringReply = send(second.state, {
    type: 'reloadSuccess',
    requestId: second.during.requestId,
    targetKey: second.during.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P2.profile.id, 'stale', 'sel-stale'),
  });
  assert.equal(view(duringReply.state).selection.known, false, 'a read during Save cannot adopt selection');
  assert.equal(requests(duringReply.effects).filter((effect: any) => effect.operation === 'Reload').length, 0);
  const cacheEffect = duringReply.effects.find((effect: any) => effect.type === 'cacheRefresh');
  assert.ok(cacheEffect && cacheEffect.applied === false, 'the during-Save reply is auxiliary only');
  const savedLater = send(duringReply.state, {
    type: 'saveSuccess',
    requestId: second.write.requestId,
    targetKey: second.write.targetKey,
    profile: savedPair.profile,
    revision: savedPair.revision,
  });
  const followUp2 = requestOf(savedLater.effects, 'Reload');
  assert.notEqual(followUp2.requestId, second.during.requestId);
  assert.equal(view(savedLater.state).selection.known, false);
  const resolved2 = send(savedLater.state, {
    type: 'reloadSuccess',
    requestId: followUp2.requestId,
    targetKey: followUp2.targetKey,
    profiles: [savedPair],
    selection: recovered,
  });
  assert.equal(view(resolved2.state).selection.known, true);
  assert.equal(view(resolved2.state).selection.revision, 'sel-overlap');
  assert.deepEqual(requests(resolved2.effects), []);
});

test('363 PB3: the fresh follow-up reload supersedes the old Settings GET and becomes the next Save baseline', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const savedPair = pair(P2.profile.id, 'PB3 saved', 'rev-pb3-saved');
  const freshPair = pair(P2.profile.id, 'PB3 fresh', 'rev-pb3-fresh');
  const freshSelection = selectionFor(P2.profile.id, 'PB3 fresh', 'sel-pb3-fresh');
  let state = openClean(P2, unknown);
  state = run(state, { type: 'edit', draft: { ...P2.profile, name: 'PB3 saved' } });
  const pressed = send(state, { type: 'save' });
  const write = requestOf(pressed.effects, 'Save');
  const reloadStart = send(pressed.state, { type: 'reloadStart' });
  const oldGet = requestOf(reloadStart.effects, 'Reload');
  const saved = send(reloadStart.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: savedPair.profile,
    revision: savedPair.revision,
  });
  const followUp = requestOf(saved.effects, 'Reload');
  assert.equal(followUp.followUp, true);
  const oldReply = send(saved.state, {
    type: 'reloadSuccess',
    requestId: oldGet.requestId,
    targetKey: oldGet.targetKey,
    profiles: [pair(P2.profile.id, 'PB3 old', 'rev-pb3-old')],
    selection: selectionFor(P2.profile.id, 'PB3 old', 'sel-pb3-old'),
  });
  assert.deepEqual(oldReply.effects, [], 'the old Settings GET cannot republish after the follow-up ticket');
  assert.equal(view(oldReply.state).base.revision, 'rev-pb3-saved');
  const fresh = send(oldReply.state, {
    type: 'reloadSuccess',
    requestId: followUp.requestId,
    targetKey: followUp.targetKey,
    profiles: [freshPair],
    selection: freshSelection,
  });
  assert.equal(view(fresh.state).baseState, 'C');
  assert.equal(view(fresh.state).base.revision, 'rev-pb3-fresh');
  assert.equal(view(fresh.state).selection.activeLabel, 'PB3 fresh');
  assert.equal(view(fresh.state).selection.revision, 'sel-pb3-fresh');
  assert.deepEqual(requests(fresh.effects), [], 'the follow-up earns no further read');
  const editedAgain = run(fresh.state, {
    type: 'edit',
    draft: { ...freshPair.profile, name: 'Next PB3 save' },
  });
  const nextSave = send(editedAgain, { type: 'save' });
  const nextWrite = requestOf(nextSave.effects, 'Save');
  assert.equal(nextWrite.body.expectedRevision, 'rev-pb3-fresh',
    'the next Save uses the fresh follow-up baseline');
});

test('363 PB7: design 08 states both reply orders and the before/during overlap contract', () => {
  const doc = fs.readFileSync(path.join(projectRoot, 'docs', 'design', '08-profile-editor-state.md'), 'utf8');
  assert.match(doc, /Save leaves selection alone\. An ordinary Settings reload skipped by an overlapping Save earns one fresh Settings read after that Save settles\./,
    'line 30 replacement wording is present');
  assert.match(doc, /No automatic selection read follows Delete\./, 'the Delete paragraph keeps no automatic read');
  assert.match(doc, /Adopt the complete saved pair and selection only for the same eligible C\/I view and decision at both ends, with no editor read, dialog, template or write pending at either end and no intervening write\./,
    'line 207 replacement wording is present');
  assert.match(doc, /A valid list missing the target enters G, retains the old profile pair and shows the read's selection\./,
    'line 207 keeps the Gone wording');
  assert.match(doc, /An ordinary Settings reload outstanding at Save dispatch with a current cache generation, or started during Save, earns one ordinary-path Settings read on settlement\./,
    'line 208 covers a read started before Save and one started during Save');
  assert.match(doc, /Success and failure qualify\. Auth loss cancels it\./, 'line 208 covers success, failure and auth loss');
  assert.match(doc, /and this follow-up earns no further read\./i, 'line 208 forbids loops');
  assert.match(doc, /Backup import uses the same reload rules\./, 'line 208 keeps backup import');
});

test('363 P3: Save 200, 400, 409 and network 0 each earn one follow-up; later edits stay and 409/abort still refresh', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const savedPair = pair(P1.profile.id, 'P3 saved', 'rev-p3');

  function overlappingSave() {
    let state = openClean(P1, unknown);
    state = run(state, { type: 'edit', draft: { ...P1.profile, name: 'P3 draft' } });
    const pressed = send(state, { type: 'save' });
    const write = requestOf(pressed.effects, 'Save');
    const reloadStart = send(pressed.state, { type: 'reloadStart' });
    const during = requestOf(reloadStart.effects, 'Reload');
    return { state: reloadStart.state, write, during };
  }

  // 200: later edit after Save keeps the draft and does not loop.
  const ok = overlappingSave();
  const typedDuring = send(ok.state, { type: 'edit', draft: { ...P1.profile, name: 'Typed after P3' } });
  const okSaved = send(typedDuring.state, {
    type: 'saveSuccess',
    requestId: ok.write.requestId,
    targetKey: ok.write.targetKey,
    profile: { ...P1.profile, name: 'P3 saved' },
    revision: 'rev-p3',
  });
  assert.equal(view(okSaved.state).draft.name, 'Typed after P3', 'later edits are never overwritten');
  assert.equal(messageIds(okSaved.effects).includes('SAVED_MORE'), true);
  const okFollowUp = requestOf(okSaved.effects, 'Reload');
  assert.equal(okFollowUp.followUp, true);
  const okReply = send(okSaved.state, {
    type: 'reloadSuccess',
    requestId: okFollowUp.requestId,
    targetKey: okFollowUp.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P1.profile.id, 'P3 saved', 'sel-p3'),
  });
  assert.equal(view(okReply.state).draft.name, 'Typed after P3');
  assert.equal(view(okReply.state).selection.known, false, 'an ineligible clean guard does not adopt selection');
  assert.deepEqual(requests(okReply.effects), [], 'the follow-up earns no further read');

  // 400: definite failure still qualifies once and keeps the draft/base.
  const bad = overlappingSave();
  const badReload = send(bad.state, {
    type: 'reloadSuccess',
    requestId: bad.during.requestId,
    targetKey: bad.during.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, 'old', 'sel-old'),
  });
  const badSettled = send(badReload.state, {
    type: 'saveError',
    requestId: bad.write.requestId,
    targetKey: bad.write.targetKey,
    status: 400,
    code: 'INVALID_REQUEST',
    localized: 'The profile could not be saved.',
  });
  assert.equal(view(badSettled.state).baseState, 'D');
  assert.equal(view(badSettled.state).draft.name, 'P3 draft');
  const badFollowUp = requestOf(badSettled.effects, 'Reload');
  assert.equal(badFollowUp.followUp, true);
  assert.equal(requests(badSettled.effects).filter((effect: any) => effect.operation === 'Reload').length, 1);

  // 409: the comparison ticket is issued before the single follow-up read.
  const conflict = overlappingSave();
  const conflictSettled = send(conflict.state, {
    type: 'saveError',
    requestId: conflict.write.requestId,
    targetKey: conflict.write.targetKey,
    status: 409,
    code: 'PROFILE_REVISION_CONFLICT',
  });
  const conflictRequests = requests(conflictSettled.effects);
  const compareIndex = conflictRequests.findIndex((effect: any) => effect.operation === 'StateRead' && effect.purpose === 'comparison');
  const reloadIndex = conflictRequests.findIndex((effect: any) => effect.operation === 'Reload');
  assert.ok(compareIndex !== -1, '409 opens the comparison ticket');
  assert.ok(reloadIndex !== -1, '409 also earns the single follow-up read');
  assert.ok(reloadIndex > compareIndex, 'the follow-up read is issued after the comparison ticket');
  assert.equal(conflictRequests[reloadIndex].followUp, true);
  const compare = conflictRequests[compareIndex];
  const follow = conflictRequests[reloadIndex];
  // Either reply order: the comparison and follow-up both settle without a loop.
  // A 409 leaves the editor dirty/notice, so the follow-up is auxiliary-only:
  // it refreshes Settings but never adopts selection over the conflict.
  const compareReply = send(conflictSettled.state, {
    type: 'compareSuccess',
    requestId: compare.requestId,
    targetKey: compare.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P1.profile.id, 'P3 saved', 'sel-conflict'),
  });
  const conflictResolved = send(compareReply.state, {
    type: 'reloadSuccess',
    requestId: follow.requestId,
    targetKey: follow.targetKey,
    profiles: [savedPair],
    selection: selectionFor(P1.profile.id, 'P3 saved', 'sel-conflict'),
  });
  assert.deepEqual(requests(compareReply.effects), []);
  assert.deepEqual(requests(conflictResolved.effects), []);
  assert.equal(view(conflictResolved.state).selection.known, false, 'a conflicted Save only refreshes auxiliary Settings');
  assert.equal(view(conflictResolved.state).draft.name, 'P3 draft');

  // Network failure / status 0: ambiguous failure still qualifies once.
  const aborted = overlappingSave();
  const abortedSettled = send(aborted.state, {
    type: 'saveError',
    requestId: aborted.write.requestId,
    targetKey: aborted.write.targetKey,
    status: 0,
  });
  const abortedRequests = requests(abortedSettled.effects);
  assert.equal(abortedRequests.filter((effect: any) => effect.operation === 'Reload').length, 1);
  assert.equal(abortedRequests.filter((effect: any) => effect.operation === 'StateRead').length, 1);

  // Auth loss cancels the read and consumes the Save with no follow-up.
  const auth = overlappingSave();
  const authSettled = send(auth.state, {
    type: 'saveError',
    requestId: auth.write.requestId,
    targetKey: auth.write.targetKey,
    status: 401,
  });
  assert.equal(requests(authSettled.effects).filter((effect: any) => effect.operation === 'Reload').length, 0);
  assert.equal(authSettled.effects.some((effect: any) => effect.type === 'authLost'), true);
});

test('363 P3: Delete never earns an automatic read even when a reload overlapped it', () => {
  let state = addPickerEntries(
    openClean(),
    [P1, P2],
    selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  );
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirm = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirm.effects, 'Delete');
  const reloadStart = send(confirm.state, { type: 'reloadStart' });
  requestOf(reloadStart.effects, 'Reload');
  const settled = send(reloadStart.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(requests(settled.effects).filter((effect: any) => effect.operation === 'Reload').length, 0,
    'no automatic reload follows Delete');
  assert.equal(view(settled.state).selection.known, false);
});

test('363 fix round 1: a tagged follow-up cannot earn another follow-up when a second Save overlaps it', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const firstSaved = { ...P2.profile, name: 'First tagged save' };
  const secondSaved = { ...P2.profile, name: 'Second tagged save' };

  function pendingTaggedFollowUp() {
    let state = openClean(P2, unknown);
    state = run(state, { type: 'edit', draft: { ...P2.profile, name: 'First draft' } });
    const save = send(state, { type: 'save' });
    const write = requestOf(save.effects, 'Save');
    const during = send(save.state, { type: 'reloadStart' });
    requestOf(during.effects, 'Reload');
    const settled = send(during.state, {
      type: 'saveSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      profile: firstSaved,
      revision: 'rev-tagged-1',
    });
    const followUp = requestOf(settled.effects, 'Reload');
    assert.equal(followUp.followUp, true, 'the first settlement issues the tagged follow-up');
    let edited = run(settled.state, { type: 'edit', draft: { ...P2.profile, name: 'Second draft' } });
    const secondSave = send(edited, { type: 'save' });
    const secondWrite = requestOf(secondSave.effects, 'Save');
    return { followUp, secondWrite, state: secondSave.state };
  }

  // Success of the second Save must not treat the tagged follow-up as an
  // ordinary skipped Settings read and issue another one.
  const success = pendingTaggedFollowUp();
  const successSettled = send(success.state, {
    type: 'saveSuccess',
    requestId: success.secondWrite.requestId,
    targetKey: success.secondWrite.targetKey,
    profile: secondSaved,
    revision: 'rev-tagged-2',
  });
  assert.equal(
    requests(successSettled.effects).filter((effect: any) => effect.operation === 'Reload').length,
    0,
    'a tagged follow-up outstanding at a second Save earns no new follow-up on success',
  );
  const successReply = send(successSettled.state, {
    type: 'reloadSuccess',
    requestId: success.followUp.requestId,
    targetKey: success.followUp.targetKey,
    profiles: [pair(P2.profile.id, secondSaved.name, 'rev-tagged-2')],
    selection: selectionFor(P2.profile.id, secondSaved.name, 'sel-tagged-2'),
  });
  assert.equal(
    requests(successReply.effects).filter((effect: any) => effect.operation === 'Reload').length,
    0,
    'the stale tagged reply earns no further read either',
  );

  // Failure of the second Save must not earn a follow-up from the tagged read.
  const failure = pendingTaggedFollowUp();
  const failureSettled = send(failure.state, {
    type: 'saveError',
    requestId: failure.secondWrite.requestId,
    targetKey: failure.secondWrite.targetKey,
    status: 400,
    code: 'INVALID_REQUEST',
    localized: 'The profile could not be saved.',
  });
  assert.equal(
    requests(failureSettled.effects).filter((effect: any) => effect.operation === 'Reload').length,
    0,
    'a tagged follow-up outstanding at a second Save earns no new follow-up on failure',
  );
});

test('363 fix round 1: auth loss cancels the earned Save follow-up for delayed old 401 and 200 replies', () => {
  const unknown = { known: false, activeId: null, activeLabel: null, revision: null };
  const saved = { ...P2.profile, name: 'Signed in again' };

  function signedInWithHeldSave() {
    let state = openClean(P2, unknown);
    state = run(state, { type: 'edit', draft: { ...P2.profile, name: 'Before loss' } });
    const save = send(state, { type: 'save' });
    const write = requestOf(save.effects, 'Save');
    const during = send(save.state, { type: 'reloadStart' });
    const heldReload = requestOf(during.effects, 'Reload');
    const lost = send(during.state, { type: 'authLost' });
    assert.equal(view(lost.state).auth.lost, true);
    assert.ok(lost.effects.some((effect: any) => effect.type === 'cancelRead'
      && effect.requestId === heldReload.requestId), 'auth loss cancels the held Settings GET');
    const resumeStart = send(lost.state, { type: 'authResumeStart' });
    const resume = requestOf(resumeStart.effects, 'Reload');
    const resumed = send(resumeStart.state, {
      type: 'authResumeSuccess',
      requestId: resume.requestId,
      targetKey: resume.targetKey,
      profiles: [P2],
      selection: unknown,
      valid: true,
    });
    assert.equal(view(resumed.state).auth.lost, false, 'same-page sign-in succeeds');
    assert.ok(resumed.effects.some((effect: any) => effect.type === 'authResume'), 'the shell resumes');
    return { state: resumed.state, write };
  }

  // Delayed older-session 401 settles the held Save with no tagged GET.
  const older = signedInWithHeldSave();
  const rejected = send(older.state, {
    type: 'saveError',
    requestId: older.write.requestId,
    targetKey: older.write.targetKey,
    status: 401,
    olderAuthSession: true,
  });
  assert.equal(requests(rejected.effects).filter((effect: any) => effect.operation === 'Reload').length, 0,
    'the old 401 issues no tagged GET in the new session');
  assert.equal(messageIds(rejected.effects).includes('REJECTED'), true,
    'auth loss keeps the pending Save so its delayed 401 still settles');

  // Delayed old 200 settles the held Save with no tagged GET either.
  const ok = signedInWithHeldSave();
  const applied = send(ok.state, {
    type: 'saveSuccess',
    requestId: ok.write.requestId,
    targetKey: ok.write.targetKey,
    profile: saved,
    revision: 'rev-after-relogin',
  });
  assert.equal(requests(applied.effects).filter((effect: any) => effect.operation === 'Reload').length, 0,
    'the old 200 issues no tagged GET in the new session');
  assert.equal(view(applied.state).base.revision, 'rev-after-relogin',
    'auth loss keeps the pending Save so its delayed success still settles');
});

// ---------------------------------------------------------------------------
// T10 - Late replies after a switch
// ---------------------------------------------------------------------------

test('T10 pure: an off-screen Save settles its owner and never touches the new editor', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const switched = send(saved.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const settled = send(switched.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Owner result' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).profileId, 'profile-2');
  assert.equal(view(settled.state).draft.name, P2.profile.name);
  assert.equal(view(settled.state).notice.kind, 'I');
  const owner = view(settled.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.baseState, 'C');
  const detached = settled.effects.find((effect: any) => effect.type === 'message' && effect.detached);
  assert.equal(detached.label, 'Owner result');
});

test('T10 pure: an off-screen conflict becomes Failed on the owner with no GET', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const switched = send(saved.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const conflict = send(switched.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  assert.equal(view(conflict.state).profileId, 'profile-2');
  assert.equal(requests(conflict.effects).length, 0, 'no comparison read while off screen');
  const owner = view(conflict.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.notice, 'F');
  const detached = conflict.effects.find((effect: any) => effect.type === 'message' && effect.detached);
  assert.equal(detached.id, 'SAVE_CONFLICT');
});

test('T10 pure: ambiguous, missing and definite replies keep the right owner state', () => {
  // Ambiguous Activate.
  let clean = openClean();
  const activated = send(clean, { type: 'activate' });
  const activateWrite = requestOf(activated.effects, 'Activate');
  let switched = send(activated.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  let result = send(switched.state, {
    type: 'activateError',
    requestId: activateWrite.requestId,
    targetKey: activateWrite.targetKey,
    status: 0,
  });
  let owner = view(result.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.notice, 'F');
  assert.equal(
    result.effects.find((effect: any) => effect.type === 'message' && effect.detached).id,
    'UNKNOWN_ACTIVATE',
  );
  assert.equal(requests(result.effects).length, 0);

  // Activate 404.
  clean = openClean();
  const activated2 = send(clean, { type: 'activate' });
  const write2 = requestOf(activated2.effects, 'Activate');
  switched = send(activated2.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  result = send(switched.state, {
    type: 'activateError',
    requestId: write2.requestId,
    targetKey: write2.targetKey,
    status: 404,
    code: 'PROFILE_NOT_FOUND',
  });
  owner = view(result.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.notice, 'F');
  assert.equal(
    result.effects.find((effect: any) => effect.type === 'message' && effect.detached).id,
    'ACTIVATE_REJECTED',
  );

  // Definite rejection keeps the reviewed decision and announces owner text.
  const kept = withNotice('D', 'K');
  const reviewed = send(kept, { type: 'reviewedAction', action: 'Save' });
  const reviewedWrite = requestOf(reviewed.effects, 'Save');
  switched = send(reviewed.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  result = send(switched.state, {
    type: 'saveError',
    requestId: reviewedWrite.requestId,
    targetKey: reviewedWrite.targetKey,
    status: 400,
    code: 'PROFILE_SAVE_FAILED',
    localized: { en: 'Rollback is unknown.', th: 'ไม่ทราบผลการย้อนกลับ' },
  });
  owner = view(result.state).records.find((record: any) => record.profileId === 'profile-1');
  assert.equal(owner.notice, 'K', 'the reviewed decision survives a definite failure');
  assert.equal(requests(result.effects).length, 0);
  const announced = result.effects.find((effect: any) => effect.type === 'message' && effect.detached);
  assert.equal(announced.text, 'Rollback is unknown.');
  assert.equal(announced.label, 'Work profile');
});

test('T10 pure: reopening the owner before settlement applies the reply once', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  let switched = send(saved.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  switched = send(switched.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  const reply = {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Reopened result' },
    revision: 'rev-2',
  };
  const settled = send(switched.state, reply);
  assert.equal(view(settled.state).profileId, P1.profile.id);
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.equal(view(settled.state).draft.name, 'Reopened result');
  const duplicate = send(settled.state, reply);
  assert.deepEqual(duplicate.effects, []);
});

test('T10 pure: an off-screen Delete success removes only its target', () => {
  let state = openClean();
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirmed.effects, 'Delete');
  const switched = send(confirmed.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const settled = send(switched.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).profileId, P2.profile.id);
  assert.equal(view(settled.state).selection.known, false, 'the deleted active selection is invalidated');
  assert.equal(view(settled.state).records.some((record: any) => record.profileId === 'profile-1'), false);
  const detached = settled.effects.find((effect: any) => effect.type === 'message' && effect.detached);
  assert.equal(detached.id, 'DELETED');
});

// ---------------------------------------------------------------------------
// T12 - Missing targets, guard 9 rows and auth
// ---------------------------------------------------------------------------

test('T12 pure: Gone only after a valid absent read, and Duplicate keeps the draft', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
    currentRevision: null,
  });
  const latest = send(conflict.state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const gone = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');
  assert.equal(view(gone.state).draft.name, 'Draft A');
  assert.equal(view(gone.state).base.revision, 'rev-1');

  const duplicate = send(gone.state, { type: 'duplicate' });
  const dialog = dialogOf(duplicate.effects);
  assert.equal(dialog.source, 'Duplicate');
  const confirmed = send(duplicate.state, {
    type: 'templateConfirm',
    dialogId: dialog.id,
    name: 'Duplicate of Work profile',
  });
  const template = requestOf(confirmed.effects, 'Template');
  assert.deepEqual(template.body, { name: 'Duplicate of Work profile' });
  assert.equal(Object.prototype.hasOwnProperty.call(template.body, 'expectedRevision'), false);
  const staged = send(confirmed.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: template.targetKey,
    profile: profile('profile-copy', 'Duplicate of Work profile'),
  });
  assert.equal(view(staged.state).baseState, 'N');
  const firstSave = send(staged.state, { type: 'save' });
  const create = requestOf(firstSave.effects, 'Save');
  assert.equal(create.body.expectedRevision, 'create');
  assert.equal(create.body.id, 'profile-copy');
  assert.equal(create.body.name, 'Duplicate of Work profile');
  assert.equal(create.body.revision, undefined);
  assert.equal(create.body.savedAt, undefined);
});

interface ErrorRow {
  status: number;
  code: string;
  expected: 'definite' | 'conflict' | 'ambiguous' | 'auth';
}

const SAVE_ERROR_ROWS: ErrorRow[] = [
  { status: 400, code: 'EXPECTED_REVISION_REQUIRED', expected: 'definite' },
  { status: 400, code: 'INVALID_EXPECTED_REVISION', expected: 'definite' },
  { status: 400, code: 'INVALID_JSON', expected: 'definite' },
  { status: 400, code: 'INVALID_REQUEST', expected: 'definite' },
  { status: 400, code: 'PROFILE_LABEL_NAME', expected: 'definite' },
  { status: 400, code: 'PROFILE_SAVE_NOT_STARTED', expected: 'definite' },
  { status: 400, code: 'PROFILE_ROLLBACK_FAILED', expected: 'definite' },
  { status: 400, code: 'PROFILE_SAVE_FAILED', expected: 'definite' },
  { status: 400, code: 'SOMETHING_ELSE', expected: 'definite' },
  { status: 403, code: 'PROXY_FORBIDDEN', expected: 'definite' },
  { status: 404, code: 'ROUTE_NOT_FOUND', expected: 'definite' },
  { status: 404, code: 'PROFILE_NOT_FOUND', expected: 'definite' },
  { status: 429, code: 'RATE_LIMITED', expected: 'definite' },
  { status: 401, code: 'AUTH_REQUIRED', expected: 'auth' },
  { status: 409, code: 'PROFILE_REVISION_CONFLICT', expected: 'conflict' },
  { status: 409, code: 'SOMETHING_ELSE', expected: 'definite' },
  { status: 413, code: 'PAYLOAD_TOO_LARGE', expected: 'definite' },
  { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', expected: 'definite' },
  { status: 503, code: 'WRITE_FAILED', expected: 'definite' },
  { status: 503, code: 'SERVER_STOPPING', expected: 'ambiguous' },
  { status: 500, code: 'INTERNAL_ERROR', expected: 'ambiguous' },
  { status: 0, code: '', expected: 'ambiguous' },
];

test('T12 pure: guard 9 rows classify every Save failure', () => {
  for (const row of SAVE_ERROR_ROWS) {
    const state = dirtyState();
    const saved = send(state, { type: 'save' });
    const write = requestOf(saved.effects, 'Save');
    const failed = send(saved.state, {
      type: 'saveError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: row.status,
      code: row.code,
      localized: { en: 'Existing copy.', th: 'ข้อความเดิม' },
    });
    const label = `${row.status} ${row.code}`;
    assert.equal(requests(failed.effects).filter((effect) => effect.operation === 'Save').length, 0, `${label}: no retry`);
    assert.equal(view(failed.state).base.revision, 'rev-1', `${label}: base kept`);
    assert.equal(view(failed.state).draft.name, 'Draft A', `${label}: draft kept`);
    if (row.expected === 'definite') {
      assert.equal(view(failed.state).notice.kind, 'I', `${label}: notice kept`);
      assert.equal(requests(failed.effects).length, 0, `${label}: no read`);
      const message = failed.effects.find((effect: any) => effect.type === 'message');
      assert.equal(message.text, 'Existing copy.', `${label}: existing localized copy`);
      assert.notEqual(message.id, 'UNKNOWN_SAVE', `${label}: no uncertainty`);
    } else if (row.expected === 'conflict') {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(view(failed.state).notice.resultId, 'SAVE_CONFLICT', label);
      requestOf(failed.effects, 'StateRead');
    } else if (row.expected === 'ambiguous') {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(view(failed.state).notice.resultId, 'UNKNOWN_SAVE', label);
      requestOf(failed.effects, 'StateRead');
    } else {
      assert.equal(view(failed.state).auth.lost, true, label);
      assert.deepEqual(messageIds(failed.effects), ['SIGN_IN', 'REJECTED'], label);
      assert.ok(failed.effects.find((effect: any) => effect.type === 'authLost'), label);
      assert.equal(view(failed.state).pendingWrite, null, `${label}: pending write cleared`);
      assert.equal(view(failed.state).draft.name, 'Draft A', `${label}: draft kept`);
    }
  }
});

test('T12 pure: Activate and Delete use the same status rows', () => {
  const cases: Array<{ op: 'Activate' | 'Delete'; status: number; code: string; expected: string }> = [
    { op: 'Activate', status: 400, code: 'EXPECTED_ACTIVE_REVISION_REQUIRED', expected: 'definite' },
    { op: 'Activate', status: 400, code: 'INVALID_EXPECTED_ACTIVE_REVISION', expected: 'definite' },
    { op: 'Activate', status: 404, code: 'PROFILE_NOT_FOUND', expected: 'conflict' },
    { op: 'Activate', status: 503, code: 'WRITE_FAILED', expected: 'definite' },
    { op: 'Activate', status: 503, code: 'SETTINGS_CORRUPT', expected: 'ambiguous' },
    { op: 'Delete', status: 400, code: 'EXPECTED_ACTIVE_REVISION_REQUIRED', expected: 'definite' },
    { op: 'Delete', status: 409, code: 'PROFILE_REVISION_CONFLICT', expected: 'conflict' },
    { op: 'Delete', status: 503, code: 'WRITE_FAILED', expected: 'ambiguous' },
    { op: 'Delete', status: 500, code: 'INTERNAL_ERROR', expected: 'ambiguous' },
  ];
  for (const row of cases) {
    let state = openClean();
    let press = send(state, { type: row.op === 'Activate' ? 'activate' : 'delete' });
    let confirmed = press;
    if (row.op === 'Delete') {
      confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id });
    }
    const write = requestOf(confirmed.effects, row.op);
    const failed = send(confirmed.state, {
      type: row.op === 'Activate' ? 'activateError' : 'deleteError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: row.status,
      code: row.code,
      localized: { en: 'Existing copy.', th: 'ข้อความเดิม' },
    });
    const label = `${row.op} ${row.status} ${row.code}`;
    assert.equal(view(failed.state).base.revision, 'rev-1', label);
    if (row.expected === 'definite') {
      assert.equal(view(failed.state).notice.kind, 'I', label);
      assert.equal(requests(failed.effects).length, 0, label);
      const message = failed.effects.find((effect: any) => effect.type === 'message');
      assert.equal(message.text, 'Existing copy.', label);
    } else if (row.expected === 'conflict') {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(
        view(failed.state).notice.resultId,
        row.op === 'Activate' ? 'ACTIVATE_REJECTED' : 'DELETE_CONFLICT',
        label,
      );
    } else {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(
        view(failed.state).notice.resultId,
        row.op === 'Activate' ? 'UNKNOWN_ACTIVATE' : 'UNKNOWN_DELETE',
        label,
      );
    }
  }
});

test('T12 pure: auth loss hides the shell, keeps records in memory and resumes', () => {
  const state = dirtyState();
  const lost = send(state, { type: 'authLost' });
  assert.equal(view(lost.state).auth.lost, true);
  assert.equal(view(lost.state).records.length, 1, 'the draft record stays in memory');
  const hide = lost.effects.find((effect: any) => effect.type === 'authLost');
  assert.equal(hide.hideShell, true);
  const resumeStart = send(lost.state, { type: 'authResumeStart' });
  const resumeRequest = requestOf(resumeStart.effects, 'Reload');
  const resumed = send(resumeStart.state, {
    type: 'authResumeSuccess',
    requestId: resumeRequest.requestId,
    targetKey: resumeRequest.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(view(resumed.state).auth.lost, false);
  assert.equal(view(resumed.state).draft.name, 'Draft A');
});

// Friday point a and Amendment 5 row 1: on a page that is already signed out a
// current write 401 settles only its own ticket. It is a definite rejection.
test('T12 pure: a current write 401 on a signed-out page is REJECTED, not a second sign-out', () => {
  for (const operation of ['Save', 'Activate'] as const) {
    let state = dirtyState();
    let press = send(state, { type: operation === 'Save' ? 'save' : 'activate' });
    assert.equal(view(press.state).baseState, 'D');
    if (operation === 'Activate') {
      // D Activate is SAVE_FIRST, so use a clean record with a stale selection.
      state = openClean();
      press = send(state, { type: 'activate' });
    }
    const write = requestOf(press.effects, operation);
    const failed = send(press.state, {
      type: write.operation === 'Delete' ? 'deleteError' : operation.toLowerCase() + 'Error',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: 401,
      code: 'AUTH_REQUIRED',
      signedOut: true,
    });
    const label = `${operation} signed-out 401`;
    assert.equal(view(failed.state).auth.lost, false, `${label}: no second auth loss`);
    assert.equal(failed.effects.find((effect: any) => effect.type === 'authLost'), undefined, `${label}: no OUT effect`);
    assert.equal(view(failed.state).pendingWrite, null, `${label}: pending write cleared`);
    assert.equal(view(failed.state).base.revision, 'rev-1', `${label}: proof kept`);
    assert.deepEqual(messageIds(failed.effects), ['REJECTED'], `${label}: REJECTED only`);
    assert.equal(view(failed.state).lastMessage.id, 'REJECTED', `${label}: owner records REJECTED`);
    assert.equal(view(failed.state).notice.kind, 'I', `${label}: notice kept`);
  }
  // Delete: a saved dirty record needs its confirmation before the write.
  const dirty = dirtyState();
  const deletePress = send(dirty, { type: 'delete' });
  const confirmed = send(deletePress.state, { type: 'deleteConfirm', dialogId: dialogOf(deletePress.effects).id });
  const deleteWrite = requestOf(confirmed.effects, 'Delete');
  const deleteFailed = send(confirmed.state, {
    type: 'deleteError',
    requestId: deleteWrite.requestId,
    targetKey: deleteWrite.targetKey,
    status: 401,
    signedOut: true,
  });
  assert.equal(view(deleteFailed.state).auth.lost, false);
  assert.equal(deleteFailed.effects.find((effect: any) => effect.type === 'authLost'), undefined);
  assert.deepEqual(messageIds(deleteFailed.effects), ['REJECTED']);
  assert.equal(view(deleteFailed.state).draft.name, 'Draft A');
});

test('T12 pure: a current 401 while signed in signs out once and still settles the write', () => {
  const state = dirtyState();
  const press = send(state, { type: 'save' });
  const write = requestOf(press.effects, 'Save');
  const failed = send(press.state, {
    type: 'saveError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 401,
    code: 'AUTH_REQUIRED',
    signedOut: false,
  });
  assert.equal(view(failed.state).auth.lost, true);
  assert.equal(messageIds(failed.effects).filter((id) => id === 'SIGN_IN').length, 1, 'SIGN_IN once');
  assert.ok(failed.effects.find((effect: any) => effect.type === 'authLost'));
  assert.deepEqual(messageIds(failed.effects), ['SIGN_IN', 'REJECTED']);
  assert.equal(view(failed.state).pendingWrite, null);
  assert.equal(view(failed.state).lastMessage.id, 'REJECTED');
});

test('T12 pure: a template 401 from an older session or a signed-out page gives STAGE_FAILED and nothing else', () => {
  for (const flags of [{ olderAuthSession: true }, { signedOut: true }]) {
    const state = openClean();
    const press = send(state, { type: 'new' });
    const dialog = dialogOf(press.effects);
    const confirmed = send(press.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Name' });
    const template = requestOf(confirmed.effects, 'Template');
    const failed = send(confirmed.state, {
      type: 'templateError',
      requestId: template.requestId,
      targetKey: template.targetKey,
      status: 401,
      ...flags,
    });
    const label = JSON.stringify(flags);
    assert.deepEqual(messageIds(failed.effects), ['STAGE_FAILED'], label);
    assert.equal(failed.effects.find((effect: any) => effect.type === 'authLost'), undefined, label);
    assert.equal(view(failed.state).auth.lost, false, label);
    assert.equal(view(failed.state).pendingTemplate, null, label);
  }
});

// ---------------------------------------------------------------------------
// T13 - Full event matrix
// ---------------------------------------------------------------------------

function eventSet(): Record<string, any> {
  const p = P1.profile;
  const events: Record<string, any> = {
    edit: { type: 'edit', draft: { ...p, name: 'Changed' } },
    save: { type: 'save' },
    activate: { type: 'activate' },
    delete: { type: 'delete' },
    deleteConfirm: { type: 'deleteConfirm', dialogId: 'missing' },
    deleteCancel: { type: 'deleteCancel', dialogId: 'missing' },
    loadLatest: { type: 'loadLatest' },
    keep: { type: 'keep' },
    back: { type: 'back' },
    switchAway: { type: 'switchAway', profileId: 'profile-2', profile: P2.profile, revision: P2.revision },
    switchBack: { type: 'switchBack', profileId: 'profile-2', profile: P2.profile, revision: P2.revision },
    new: { type: 'new' },
    duplicate: { type: 'duplicate' },
    discardPress: { type: 'discardPress' },
    discardConfirm: { type: 'discardConfirm', dialogId: 'missing' },
    discardCancel: { type: 'discardCancel', dialogId: 'missing' },
    reloadStart: { type: 'reloadStart' },
    reloadSuccess: {
      type: 'reloadSuccess', requestId: 'missing',
      profiles: [pair('profile-1', 'Work profile', 'rev-2')],
      selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
    },
    reloadError: { type: 'reloadError', requestId: 'missing' },
    reloadLate: { type: 'reloadLate', requestId: 'missing' },
    saveSuccess: { type: 'saveSuccess', requestId: 'missing', profile: p, revision: 'rev-2' },
    saveConflict: { type: 'saveConflict', requestId: 'missing' },
    saveError: { type: 'saveError', requestId: 'missing', status: 500, code: 'INTERNAL_ERROR' },
    saveLate: { type: 'saveLate', requestId: 'missing', profile: p, revision: 'rev-2' },
    activateSuccess: { type: 'activateSuccess', requestId: 'missing', activeRevision: 'sel-2' },
    activateConflict: { type: 'activateConflict', requestId: 'missing' },
    activateError: { type: 'activateError', requestId: 'missing', status: 500, code: 'INTERNAL_ERROR' },
    activateLate: { type: 'activateLate', requestId: 'missing', activeRevision: 'sel-2' },
    deleteSuccess: { type: 'deleteSuccess', requestId: 'missing' },
    deleteConflict: { type: 'deleteConflict', requestId: 'missing' },
    deleteError: { type: 'deleteError', requestId: 'missing', status: 500, code: 'INTERNAL_ERROR' },
    deleteLate: { type: 'deleteLate', requestId: 'missing' },
    compareSuccess: {
      type: 'compareSuccess', requestId: 'missing',
      profiles: [pair('profile-1', 'Work profile', 'rev-2')],
      selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
    },
    compareConflict: { type: 'compareConflict', requestId: 'missing' },
    compareError: { type: 'compareError', requestId: 'missing' },
    compareLate: { type: 'compareLate', requestId: 'missing' },
    latestSuccess: {
      type: 'latestSuccess', requestId: 'missing',
      profiles: [pair('profile-1', 'Work profile', 'rev-2')],
      selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
    },
    latestConflict: { type: 'latestConflict', requestId: 'missing' },
    latestError: { type: 'latestError', requestId: 'missing' },
    latestLate: { type: 'latestLate', requestId: 'missing' },
    serverRestart: { type: 'serverRestart' },
    targetDeleted: { type: 'targetDeleted' },
    reviewedAction: { type: 'reviewedAction', action: 'Save' },
    latestDiscardConfirm: { type: 'latestDiscardConfirm', dialogId: 'missing' },
    latestDiscardCancel: { type: 'latestDiscardCancel', dialogId: 'missing' },
    templateConfirm: { type: 'templateConfirm', dialogId: 'missing', name: 'Name' },
    templateCancel: { type: 'templateCancel', dialogId: 'missing' },
    templateSuccess: { type: 'templateSuccess', requestId: 'missing', profile: profile('staged', 'Staged') },
    templateError: { type: 'templateError', requestId: 'missing', status: 400, code: 'INVALID_REQUEST' },
    templateLate: { type: 'templateLate', requestId: 'missing', profile: profile('staged', 'Staged') },
  };
  return events;
}

test('T13 pure: unreachable inputs are exactly inert', () => {
  const events = eventSet();
  assert.equal(Object.keys(events).length, 50, '50 live rows, excluding retired row 10');
  // E has no target: every target action and every reply has zero effects.
  const impossibleForEmpty = [
    'edit', 'save', 'activate', 'delete', 'deleteConfirm', 'deleteCancel', 'keep', 'back',
    'duplicate', 'discardPress', 'discardConfirm', 'discardCancel', 'saveSuccess', 'saveConflict',
    'saveError', 'saveLate', 'activateSuccess', 'activateConflict', 'activateError', 'activateLate',
    'deleteSuccess', 'deleteConflict', 'deleteError', 'deleteLate', 'compareSuccess',
    'compareConflict', 'compareError', 'compareLate', 'reviewedAction', 'latestDiscardConfirm',
    'latestDiscardCancel', 'templateConfirm', 'templateCancel', 'templateSuccess', 'templateError',
    'templateLate',
  ];
  for (const name of impossibleForEmpty) {
    const before = JSON.stringify(events[name]);
    const result = send(API.createState(), events[name]);
    assert.deepEqual(result.effects, [], `E/${name} must have zero effects`);
    assert.equal(JSON.stringify(events[name]), before, `E/${name} does not mutate the event`);
  }
  // A staged draft cannot send Activate or Delete, so their replies are inert
  // even when they carry a plausible id.
  for (const name of ['activateSuccess', 'activateConflict', 'activateError', 'activateLate',
    'deleteSuccess', 'deleteConflict', 'deleteError', 'deleteLate']) {
    const result = send(newState(), { ...events[name], requestId: 'req-real' });
    assert.deepEqual(result.effects, [], `N/${name} is impossible for a staged draft`);
  }
  // The base-level presses E can reach keep their exact single effect.
  const loadEmpty = send(API.createState(), { type: 'loadLatest' });
  assert.equal(requestOf(loadEmpty.effects, 'StateRead').purpose, 'latest');
  const newEmpty = send(API.createState(), { type: 'new' });
  assert.equal(dialogOf(newEmpty.effects).operation, 'Template');
  const reloadEmpty = send(API.createState(), { type: 'reloadStart' });
  assert.equal(requestOf(reloadEmpty.effects, 'Reload').method, 'GET');
});

test('T13 pure: selection, dialog and duplicate-ticket discriminators', () => {
  const unknown = openClean(P1, { known: false, activeId: null, activeLabel: null, revision: null });
  const activate = send(unknown, { type: 'activate' });
  assert.deepEqual(messageIds(activate.effects), ['SELECTION_UNKNOWN']);
  assert.equal(requests(activate.effects).length, 0);
  const deletePress = send(unknown, { type: 'delete' });
  assert.deepEqual(messageIds(deletePress.effects), ['SELECTION_UNKNOWN']);
  assert.equal(requests(deletePress.effects).length, 0);

  const clean = openClean();
  const press = send(clean, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const wrong = send(press.state, { type: 'deleteConfirm', dialogId: 'stale-dialog' });
  assert.deepEqual(messageIds(wrong.effects), ['ACTION_CHANGED']);
  assert.equal(requests(wrong.effects).length, 0);
  assert.ok(view(wrong.state).dialog, 'the original ticket is untouched');
  const right = send(wrong.state, { type: 'deleteConfirm', dialogId: dialog.id });
  requestOf(right.effects, 'Delete');

  // A duplicate comparison reply has no ticket and no effect.
  const activated = send(openClean(), { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  const conflict = send(activated.state, { type: 'activateConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  const repeated = send(compared.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  assert.deepEqual(repeated.effects, []);
});

test('T13 pure: a staged draft cannot reach Gone from a valid read', () => {
  const staged = newState();
  const saved = send(staged, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const missing = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(missing.state).notice.kind, 'R');
  assert.equal(view(missing.state).notice.statusId, 'STAGED_ABSENT');
  assert.notEqual(view(missing.state).notice.kind, 'G');
});

test('T13 pure: design press rows 01-21 and 44-48 match the overlay table exactly', () => {
  const expectations: Array<{
    base: 'N' | 'C' | 'D';
    notice: 'I' | 'Q' | 'F' | 'R' | 'K' | 'G';
    press: string;
    event?: any;
    message?: string;
    request?: string;
    purpose?: string;
    dialog?: string;
    noticeAfter?: string;
    decisionDelta?: number;
    edit?: boolean;
  }> = [];
  for (const notice of ['I', 'Q', 'F', 'R', 'K', 'G'] as const) {
    for (const base of ['N', 'C', 'D'] as const) {
      // A staged draft has no saved target to confirm absent: a missing read
      // gives R/STAGED_ABSENT, so N+G is unreachable by a valid read.
      if (base === 'N' && notice === 'G') continue;
      expectations.push({
        base, notice, press: 'edit',
        event: { type: 'edit', draft: { ...P1.profile, name: 'Changed' } },
        decisionDelta: 1, edit: true,
      });
      expectations.push({
        base, notice, press: 'save',
        message: notice === 'I' ? undefined : notice === 'Q' ? 'CHECKING'
          : notice === 'F' ? 'LOAD_REQUIRED' : notice === 'G' ? 'GONE_HINT' : 'REVIEW_FIRST',
        request: notice === 'I' ? 'Save' : undefined,
      });
      expectations.push({
        base, notice, press: 'activate',
        message: base === 'N' || base === 'D' ? 'SAVE_FIRST'
          : notice === 'I' ? undefined : notice === 'Q' ? 'CHECKING'
            : notice === 'F' ? 'LOAD_REQUIRED' : notice === 'G' ? 'GONE_HINT' : 'REVIEW_FIRST',
        request: base === 'C' && notice === 'I' ? 'Activate' : undefined,
      });
      expectations.push({
        base, notice, press: 'delete',
        message: notice === 'Q' ? 'CHECKING' : notice === 'F' ? 'LOAD_REQUIRED'
          : notice === 'G' ? 'GONE_HINT' : notice === 'R' || notice === 'K' ? 'REVIEW_FIRST' : undefined,
        dialog: notice === 'I' ? (base === 'N' ? 'DiscardNew' : 'Delete') : undefined,
      });
      expectations.push({
        base, notice, press: 'loadLatest',
        message: 'CHECKING', request: 'StateRead', purpose: 'latest',
      });
      expectations.push({
        base, notice, press: 'keep',
        message: notice === 'I' ? undefined : notice === 'Q' ? 'CHECKING'
          : notice === 'F' ? 'CHECK_FAILED' : notice === 'G' ? 'GONE_HINT'
            : notice === 'R' ? 'KEEP_HINT' : undefined,
        noticeAfter: notice === 'R' ? 'K' : notice,
        decisionDelta: notice === 'R' ? 1 : 0,
      });
      expectations.push({
        base, notice, press: 'back',
        message: notice === 'K' ? 'REVIEW_READY' : undefined,
        noticeAfter: notice === 'K' ? 'R' : notice,
        decisionDelta: notice === 'K' ? 1 : 0,
      });
      expectations.push({
        base, notice, press: 'discardPress',
        message: notice === 'Q' ? 'CHECKING' : undefined,
        dialog: notice === 'Q' ? undefined
          : base === 'N' ? 'Discard' : base === 'D' ? 'Discard' : notice === 'I' ? undefined : 'Discard',
      });
      expectations.push({
        base, notice, press: 'new',
        message: notice === 'Q' ? 'CHECKING' : undefined,
        dialog: notice === 'Q' ? undefined : 'Template',
      });
      expectations.push({
        base, notice, press: 'duplicate',
        message: notice === 'Q' ? 'CHECKING' : undefined,
        dialog: notice === 'Q' ? undefined : 'Template',
      });
      expectations.push({
        base, notice, press: 'switchAway',
        event: { type: 'switchAway', profileId: P2.profile.id, profile: P2.profile, revision: P2.revision },
      });
      expectations.push({ base, notice, press: 'reloadStart', request: 'Reload', purpose: 'settings' });
    }
  }
  for (const row of expectations) {
    const state = withNotice(row.base, row.notice);
    const before = view(state);
    const event = row.event || { type: row.press };
    const result = send(state, event);
    const label = `${row.base}/${row.notice}/${row.press}`;
    const after = view(result.state);
    if (row.message) {
      assert.deepEqual(messageIds(result.effects), [row.message], `${label} message`);
    } else {
      assert.equal(
        messageIds(result.effects).filter((id) => id !== 'SENDING').length,
        0,
        `${label} unexpected message ${messageIds(result.effects).join(',')}`,
      );
    }
    if (row.request) {
      const sent = requestOf(result.effects, row.request);
      if (row.purpose) assert.equal(sent.purpose, row.purpose, `${label} purpose`);
      if (row.request === 'Save' || row.request === 'Activate' || row.request === 'Delete') {
        assert.equal(after.pendingWrite.operation, row.request, `${label} owns the write`);
      }
    } else {
      assert.equal(
        requests(result.effects).filter((effect) => effect.operation === 'Save' || effect.operation === 'Activate' || effect.operation === 'Delete').length,
        0,
        `${label} must not write`,
      );
    }
    if (row.dialog) {
      const dialog = dialogOf(result.effects);
      assert.equal(dialog.operation, row.dialog, `${label} dialog`);
      assert.equal(after.dialog.id, dialog.id, `${label} dialog ticket`);
      if (row.dialog === 'Delete') {
        assert.equal(dialog.messageId2, 'DELETE_SELECTION', `${label} second line`);
      }
    } else {
      assert.equal(after.dialog, null, `${label} no dialog`);
    }
    assert.equal(after.notice.kind, row.press === 'switchAway' ? 'I' : (row.noticeAfter || row.notice), `${label} notice`);
    if (row.press !== 'switchAway') {
      assert.equal(after.decision, before.decision + (row.decisionDelta || 0), `${label} decision`);
    }
    if (row.edit) {
      assert.equal(after.draft.name, 'Changed', `${label} draft`);
      assert.equal(after.editCount, before.editCount + 1, `${label} edit count`);
      assert.equal(after.baseState, row.base === 'N' ? 'N' : 'D', `${label} base after edit`);
      assert.equal(after.base ? after.base.revision : null, before.base ? before.base.revision : null, `${label} base proof`);
      assert.equal(after.notice.kind, row.notice === 'Q' ? 'Q' : row.notice, `${label} retained notice`);
    } else if (row.press === 'switchAway') {
      assert.equal(after.profileId, P2.profile.id, `${label} opens the target`);
      assert.deepEqual(after.selection, before.selection, `${label} selection unchanged`);
    } else if (row.press !== 'back') {
      assert.deepEqual(after.selection, before.selection, `${label} selection unchanged`);
      assert.equal(after.base ? after.base.revision : null, before.base ? before.base.revision : null, `${label} base unchanged`);
    }
  }
});

test('T13 pure: SAVE_FIRST precedes held reads and notices; Q/F/R/K block without a read', () => {
  for (const notice of ['Q', 'F', 'R', 'K', 'G'] as const) {
    const dirty = withNotice('D', notice);
    const activated = send(dirty, { type: 'activate' });
    assert.deepEqual(messageIds(activated.effects), ['SAVE_FIRST'], `D/${notice} Activate`);
    assert.equal(requests(activated.effects).length, 0, `D/${notice} sends nothing`);

    const held = withNotice('C', notice);
    const latest = send(held, { type: 'loadLatest' });
    const heldState = latest.state;
    // N/D Activate still answers SAVE_FIRST while a Load latest is held.
    const dirtyHeld = withNotice('D', 'I');
    const dirtyLatest = send(dirtyHeld, { type: 'loadLatest' });
    const dirtyActivate = send(dirtyLatest.state, { type: 'activate' });
    assert.deepEqual(messageIds(dirtyActivate.effects), ['SAVE_FIRST']);
    assert.equal(requests(dirtyActivate.effects).length, 0);
    // A clean editor answers CHECKING while a Load latest is held.
    const cleanLatest = send(withNotice('C', 'I'), { type: 'loadLatest' });
    const cleanSave = send(cleanLatest.state, { type: 'save' });
    assert.deepEqual(messageIds(cleanSave.effects), ['CHECKING']);
    assert.equal(requests(cleanSave.effects).length, 0);
    assert.ok(heldState);
  }
});

test('T13 pure: a pending Delete locks its target and pressed actions use displayed proofs', () => {
  const state = openClean();
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  assert.equal(view(confirmed.state).pendingWrite.operation, 'Delete');
  const draftBefore = view(confirmed.state).draft;
  const edit = send(confirmed.state, { type: 'edit', draft: { ...draftBefore, name: 'Nope' } });
  assert.deepEqual(messageIds(edit.effects), ['BUSY']);
  assert.deepEqual(view(edit.state).draft, draftBefore);
  for (const pressed of ['save', 'activate', 'delete', 'loadLatest'] as const) {
    const blocked = send(edit.state, { type: pressed });
    assert.deepEqual(messageIds(blocked.effects), ['BUSY'], pressed);
    assert.equal(requests(blocked.effects).length, 0, pressed);
  }

  // Displayed proof at press time, never the newer picker entry.
  const stale = stalePickerClean();
  const savePress = send(stale, { type: 'save' });
  assert.equal(requestOf(savePress.effects, 'Save').body.expectedRevision, 'rev-1');
  const activatePress = send(stale, { type: 'activate' });
  const activateBody = requestOf(activatePress.effects, 'Activate').body;
  assert.equal(activateBody.expectedRevision, 'rev-1');
  assert.equal(activateBody.expectedActiveRevision, 'sel-1');
  for (const body of [activateBody]) {
    assert.notEqual(body.expectedRevision, 'rev-2', 'never uses the refreshed cache token');
    assert.notEqual(body.expectedActiveRevision, 'sel-2', 'never uses a newer selection token');
  }
});

// ---------------------------------------------------------------------------
// Review fix round 1 - one regression per reported finding
// ---------------------------------------------------------------------------

test('G2 fix 1 (High): Activate success displays the sent target with the returned proof', () => {
  // B is active while A is open.
  let state = openClean(P1, selectionFor(P2.profile.id, P2.profile.name, 'sel-b'));
  const activated = send(state, { type: 'activate' });
  const write = requestOf(activated.effects, 'Activate');
  assert.equal(write.body.id, P1.profile.id);
  assert.equal(write.body.expectedActiveRevision, 'sel-b');
  const settled = send(activated.state, {
    type: 'activateSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    activeRevision: 'sel-a2',
  });
  assert.deepEqual(view(settled.state).selection, {
    known: true,
    activeId: P1.profile.id,
    activeLabel: P1.profile.name,
    revision: 'sel-a2',
    label: P1.profile.name,
  });
  assert.equal(view(settled.state).notice.kind, 'I');
  assert.deepEqual(messageIds(settled.effects), ['ACTIVE']);

  // The same holds when the editor switches away before settlement.
  state = openClean(P1, selectionFor(P2.profile.id, P2.profile.name, 'sel-b'));
  const held = send(state, { type: 'activate' });
  const heldWrite = requestOf(held.effects, 'Activate');
  const switched = send(held.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const detached = send(switched.state, {
    type: 'activateSuccess',
    requestId: heldWrite.requestId,
    targetKey: heldWrite.targetKey,
    activeRevision: 'sel-a3',
  });
  assert.equal(view(detached.state).profileId, P2.profile.id);
  assert.equal(view(detached.state).selection.activeId, P1.profile.id);
  assert.equal(view(detached.state).selection.revision, 'sel-a3');
});

test('G2 fix 2 (High): Initial opens the saved fallback and removals open the next editor', () => {
  // E with [A,B] and B selected opens B.
  const start = send(API.createState(), { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const opened = send(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: null,
    profiles: [P1, P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.equal(view(opened.state).baseState, 'C');
  assert.equal(view(opened.state).profileId, P2.profile.id);
  assert.equal(view(opened.state).base.revision, P2.revision);
  assert.equal(view(opened.state).selection.revision, 'sel-b');
  assert.equal(
    opened.effects.find((effect: any) => effect.type === 'focus').target,
    'heading',
    'Initial focuses the opened saved editor',
  );

  // A valid empty list with a known-none selection still requests the draft.
  const empty = send(API.createState(), { type: 'reloadStart' });
  const emptyRequest = requestOf(empty.effects, 'Reload');
  const emptyDone = send(empty.state, {
    type: 'reloadSuccess',
    requestId: emptyRequest.requestId,
    targetKey: null,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(emptyDone.state).baseState, 'E');
  assert.equal(requestOf(emptyDone.effects, 'Template').targetKey, null);
  assert.equal(view(emptyDone.state).pendingTemplate.source, 'initial');

  // A malformed selection is Unknown; it never manufactures an active id from
  // the fallback profile's revision.
  const malformed = API.createState();
  const malformedStart = send(malformed, { type: 'reloadStart' });
  const malformedRequest = requestOf(malformedStart.effects, 'Reload');
  const malformedDone = send(malformedStart.state, {
    type: 'reloadSuccess',
    requestId: malformedRequest.requestId,
    targetKey: null,
    profiles: [P1],
    selection: { activeId: 42, revision: 'sel-bad' },
  });
  assert.equal(view(malformedDone.state).profileId, P1.profile.id, 'the fallback target still opens');
  assert.equal(view(malformedDone.state).selection.known, false);

  // Deleting the current profile opens the next saved picker entry.
  let state = openClean(P1);
  const reload = send(state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  state = run(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: view(reload.state).key,
    profiles: [P1, P2],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const deleteWrite = requestOf(confirmed.effects, 'Delete');
  const deleted = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: deleteWrite.requestId,
    targetKey: deleteWrite.targetKey,
    ok: true,
  });
  assert.equal(view(deleted.state).profileId, P2.profile.id, 'the next saved profile opens');
  assert.equal(view(deleted.state).baseState, 'C');

  // Discarding the current staged draft opens the next saved picker entry.
  state = openClean(P1);
  const reload2 = send(state, { type: 'reloadStart' });
  const reload2Request = requestOf(reload2.effects, 'Reload');
  state = run(reload2.state, {
    type: 'reloadSuccess',
    requestId: reload2Request.requestId,
    targetKey: view(reload2.state).key,
    profiles: [P1, P2],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  const newPress = send(state, { type: 'new' });
  const newDialog = dialogOf(newPress.effects);
  const staged = send(newPress.state, { type: 'templateConfirm', dialogId: newDialog.id, name: 'New draft' });
  const template = requestOf(staged.effects, 'Template');
  state = run(staged.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: template.targetKey,
    profile: profile('profile-new', 'New draft'),
  });
  assert.equal(view(state).baseState, 'N');
  const discard = send(state, { type: 'discardPress' });
  const discardDialog = dialogOf(discard.effects);
  const discarded = send(discard.state, { type: 'discardConfirm', dialogId: discardDialog.id });
  assert.equal(view(discarded.state).profileId, P1.profile.id, 'the saved profile reopens');
  assert.equal(view(discarded.state).baseState, 'C');
});

test('G2 fix 3 (Medium): confirming Discard on Gone removes the record despite its old base', () => {
  const gone = withNotice('C', 'G');
  assert.equal(view(gone).notice.kind, 'G');
  const press = send(gone, { type: 'discardPress' });
  const dialog = dialogOf(press.effects);
  assert.equal(dialog.operation, 'Discard');
  const confirmed = send(press.state, { type: 'discardConfirm', dialogId: dialog.id });
  assert.equal(view(confirmed.state).baseState, 'E');
  assert.equal(view(confirmed.state).profileId, null);
  assert.equal(view(confirmed.state).records.length, 0);
  assert.deepEqual(messageIds(confirmed.effects), ['DISCARDED']);
});

test('G2 fix 4 (Medium): canceling a superseded recovery read turns Checking into Failed', () => {
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  const comparison = requestOf(conflict.effects, 'StateRead');
  const latest = send(conflict.state, { type: 'loadLatest' });
  assert.equal(view(latest.state).notice.kind, 'Q');
  assert.ok(latest.state.pendingReads[view(latest.state).key], 'the superseding latest owns the read');
  assert.equal(comparison.requestId !== requestOf(latest.effects, 'StateRead').requestId, true);
  const edited = send(latest.state, {
    type: 'edit',
    draft: { ...P1.profile, name: 'Typed after recovery' },
  });
  assert.equal(view(edited.state).notice.kind, 'F');
  assert.equal(view(edited.state).notice.resultId, 'SAVE_CONFLICT');
  assert.equal(edited.state.pendingReads[view(edited.state).key], undefined);
  assert.deepEqual(messageIds(edited.effects), [], 'the fallback is silent');
  const saveAgain = send(edited.state, { type: 'save' });
  assert.deepEqual(messageIds(saveAgain.effects), ['LOAD_REQUIRED'], 'the owner no longer says CHECKING');
  assert.equal(requests(saveAgain.effects).length, 0);
});

test('G2 fix 5 (Medium): a reply with a different target never settles the owner', () => {
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const wrong = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: 'record-other',
    profile: { ...P1.profile, name: 'Wrong owner' },
    revision: 'rev-9',
  });
  assert.deepEqual(wrong.effects, []);
  assert.equal(view(wrong.state).base.revision, 'rev-1');
  assert.equal(wrong.state.pendingWrite.operation, 'Save', 'the real write is still pending');
  const right = send(wrong.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Right owner' },
    revision: 'rev-2',
  });
  assert.equal(view(right.state).base.revision, 'rev-2');

  // Comparison, Latest, Template and Reload replies check their target too.
  let clean = openClean();
  const activated = send(clean, { type: 'activate' });
  const activateWrite = requestOf(activated.effects, 'Activate');
  const conflicted = send(activated.state, { type: 'activateConflict', requestId: activateWrite.requestId, targetKey: activateWrite.targetKey });
  const compareWrite = requestOf(conflicted.effects, 'StateRead');
  const wrongCompare = send(conflicted.state, {
    type: 'compareSuccess',
    requestId: compareWrite.requestId,
    targetKey: 'record-other',
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-2'),
  });
  assert.deepEqual(wrongCompare.effects, []);
  assert.equal(view(wrongCompare.state).notice.kind, 'Q');
  assert.ok(wrongCompare.state.pendingReads[view(wrongCompare.state).key], 'the comparison ticket survives');

  clean = dirtyState();
  const latest = send(clean, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const wrongLatest = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: 'record-other',
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.deepEqual(wrongLatest.effects, []);
  assert.ok(wrongLatest.state.pendingReads[view(wrongLatest.state).key], 'the latest ticket survives');

  clean = openClean();
  const newPress = send(clean, { type: 'new' });
  const newDialog = dialogOf(newPress.effects);
  const confirmed = send(newPress.state, { type: 'templateConfirm', dialogId: newDialog.id, name: 'Name' });
  const templateWrite = requestOf(confirmed.effects, 'Template');
  const wrongTemplate = send(confirmed.state, {
    type: 'templateSuccess',
    requestId: templateWrite.requestId,
    targetKey: 'record-other',
    profile: profile('profile-new', 'Name'),
  });
  assert.deepEqual(wrongTemplate.effects, []);
  assert.ok(wrongTemplate.state.pendingTemplate, 'the template ticket survives');

  clean = openClean();
  const reload = send(clean, { type: 'reloadStart' });
  const reloadWrite = requestOf(reload.effects, 'Reload');
  const wrongReload = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadWrite.requestId,
    targetKey: 'record-other',
    profiles: [pair('profile-1', 'Other', 'rev-9')],
    selection: selectionFor('profile-1', 'Other', 'sel-9'),
  });
  assert.deepEqual(wrongReload.effects, []);
  assert.ok(wrongReload.state.reload.pending, 'the reload ticket survives');
});

test('G2 fix 6 (Medium): notices keep the attempted pairs, rejection history and revision', () => {
  const state = dirtyState();
  const decisionBefore = view(state).decision;
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, {
    type: 'saveConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  const notice = view(conflict.state).notice;
  assert.equal(notice.kind, 'Q');
  assert.equal(notice.inspected, null, 'Q does not own the inspected snapshot');
  assert.equal(notice.attempted.target.revision, 'rev-1');
  assert.equal(notice.attempted.selection.revision, 'sel-1');
  assert.equal(view(conflict.state).decision, decisionBefore + 1, 'a new Q advances the decision');

  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.equal(view(compared.state).notice.attempted.target.revision, 'rev-1');
  assert.equal(view(compared.state).notice.attempted.selection.revision, 'sel-1');

  // Confirmed absence keeps the rejected action's result identity.
  const latest = send(conflict.state, { type: 'loadLatest' });
  const latestRead = requestOf(latest.effects, 'StateRead');
  const gone = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestRead.requestId,
    targetKey: latestRead.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');
  assert.equal(view(gone.state).notice.operation, 'Save');
  assert.equal(view(gone.state).notice.resultId, 'SAVE_CONFLICT');
  assert.equal(view(gone.state).notice.attempted.selection.revision, 'sel-1');

  // A reviewed Delete records the inspected pairs that failed, not the
  // displayed ordinary ones.
  const kept = withNotice('C', 'K');
  const reviewed = send(kept, { type: 'reviewedAction', action: 'Delete' });
  const dialog = dialogOf(reviewed.effects);
  assert.equal(dialog.captured.sentBase.revision, 'rev-2');
  assert.equal(dialog.captured.sentSelection.revision, 'sel-2');
  const confirmed = send(reviewed.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const deleteWrite = requestOf(confirmed.effects, 'Delete');
  const rejected = send(confirmed.state, {
    type: 'deleteConflict',
    requestId: deleteWrite.requestId,
    targetKey: deleteWrite.targetKey,
  });
  assert.equal(view(rejected.state).notice.kind, 'Q');
  assert.equal(view(rejected.state).notice.attempted.target.revision, 'rev-2');
  assert.equal(view(rejected.state).notice.attempted.selection.revision, 'sel-2');
});

test('G2 fix 7 (Medium): an accepted Latest is not overwritten by a held older Settings reply', () => {
  const state = openClean(P1, selectionFor(P1.profile.id, P1.profile.name, 'sel-1'));
  const reload = send(state, { type: 'reloadStart' });
  const reloadWrite = requestOf(reload.effects, 'Reload');
  const latest = send(reload.state, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const adopted = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: latestWrite.targetKey,
    profiles: [pair('profile-1', 'Newest', 'rev-3')],
    selection: selectionFor('profile-1', 'Newest', 'sel-3'),
  });
  assert.equal(view(adopted.state).base.revision, 'rev-3');
  const stale = send(adopted.state, {
    type: 'reloadSuccess',
    requestId: reloadWrite.requestId,
    targetKey: reloadWrite.targetKey,
    profiles: [pair('profile-1', 'Older', 'rev-1')],
    selection: selectionFor('profile-1', 'Older', 'sel-1'),
  });
  assert.equal(view(stale.state).base.revision, 'rev-3');
  const cache = stale.effects.find((effect: any) => effect.type === 'cacheRefresh');
  assert.equal(cache.applied, false);
  assert.equal(cache.stale, true);
  const picker = view(stale.state).picker.find((entry: any) => entry.id === 'profile-1');
  assert.equal(picker.revision, 'rev-3', 'the picker keeps the newer accepted revision');
  assert.equal(picker.label, 'Newest');

  // Reopening from the picker cannot display the older cache entry.
  const away = send(stale.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const back = send(away.state, {
    type: 'switchBack',
    profileId: 'profile-1',
    profile: picker.profile,
    revision: picker.revision,
  });
  assert.equal(view(back.state).base.revision, 'rev-3');
});

test('G2 fix 8 (Medium): invalid successful reply content never becomes editor state', () => {
  // Section 6: the adapter validates first and the reducer refuses the payload
  // as the operation's ambiguous error rather than storing any of it.
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  assert.equal(API.validateSaveSuccess({ profile: { name: 'Bad' }, revision: 'rev-2' }, 'profile-1').valid, false);
  const malformedSave = send(saved.state, {
    type: 'saveError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 200,
  });
  assert.equal(view(malformedSave.state).notice.kind, 'Q');
  assert.equal(view(malformedSave.state).notice.resultId, 'UNKNOWN_SAVE');
  assert.equal(view(malformedSave.state).profileId, 'profile-1');
  assert.equal(view(malformedSave.state).base.revision, 'rev-1');
  assert.equal(saved.state.pendingWrite.operation, 'Save');

  // Latest with a numeric active id is normalized to Unknown at the adapter
  // boundary; the reducer trusts that normalized selection.
  state = openClean();
  const latest = send(state, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const numericWire = API.validateStateRead({
    profiles: [{ ...P1.profile, revision: P1.revision }],
    active: 7,
    activeRevision: 'sel-x',
  });
  assert.equal(numericWire.valid, true);
  assert.equal(numericWire.selection.known, false);
  const numeric = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: latestWrite.targetKey,
    profiles: numericWire.profiles,
    selection: numericWire.selection,
  });
  assert.equal(view(numeric.state).selection.known, false);

  // A picker candidate with an empty revision leaves the current editor alone.
  state = openClean(P1);
  const emptyRevision = send(state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: '',
  });
  assert.equal(view(emptyRevision.state).profileId, P1.profile.id);
  assert.equal(view(emptyRevision.state).baseState, 'C');
  assert.equal(view(emptyRevision.state).base.revision, 'rev-1');

  // Activate success without a returned proof is ambiguous.
  state = openClean();
  const activated = send(state, { type: 'activate' });
  const activateWrite = requestOf(activated.effects, 'Activate');
  assert.equal(API.validateActivateSuccess({ activeRevision: '' }).valid, false);
  const emptyProof = send(activated.state, {
    type: 'activateError',
    requestId: activateWrite.requestId,
    targetKey: activateWrite.targetKey,
    status: 200,
  });
  assert.equal(view(emptyProof.state).notice.kind, 'Q');
  assert.equal(view(emptyProof.state).notice.resultId, 'UNKNOWN_ACTIVATE');
  assert.equal(view(emptyProof.state).selection.revision, 'sel-1');

  // A Delete reply that says ok:false is not a removal.
  state = openClean();
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const deleteWrite = requestOf(confirmed.effects, 'Delete');
  assert.equal(API.validateDeleteSuccess({ ok: false }).valid, false);
  const notDeleted = send(confirmed.state, {
    type: 'deleteError',
    requestId: deleteWrite.requestId,
    targetKey: deleteWrite.targetKey,
    status: 200,
  });
  assert.equal(view(notDeleted.state).profileId, P1.profile.id);
  assert.equal(view(notDeleted.state).notice.kind, 'Q');
  assert.equal(view(notDeleted.state).notice.resultId, 'UNKNOWN_DELETE');
});

test('G2 fix 9 (Medium): auth loss and staging cancel reads and keep one current owner', () => {
  // A malformed template success reports STAGE_FAILED instead of clearing silently.
  let state = openClean();
  const press = send(state, { type: 'new' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Name' });
  const template = requestOf(confirmed.effects, 'Template');
  const malformed = send(confirmed.state, {
    type: 'templateError',
    requestId: template.requestId,
    targetKey: template.targetKey,
    status: 200,
  });
  assert.deepEqual(messageIds(malformed.effects), ['STAGE_FAILED']);
  assert.equal(view(malformed.state).profileId, P1.profile.id);
  assert.equal(view(malformed.state).pendingTemplate, null);

  // Ordinary New on a clean idle record drops it instead of retaining it.
  state = openClean();
  const newPress = send(state, { type: 'new' });
  const newDialog = dialogOf(newPress.effects);
  const stagedConfirm = send(newPress.state, { type: 'templateConfirm', dialogId: newDialog.id, name: 'Second' });
  const stagedWrite = requestOf(stagedConfirm.effects, 'Template');
  const staged = send(stagedConfirm.state, {
    type: 'templateSuccess',
    requestId: stagedWrite.requestId,
    targetKey: stagedWrite.targetKey,
    profile: profile('profile-new', 'Second'),
  });
  assert.equal(view(staged.state).baseState, 'N');
  assert.equal(view(staged.state).records.length, 1, 'the clean idle source is not retained');

  // Amendment 2 guard 2.4: New while a Load latest is held answers CHECKING
  // and opens nothing. After the read settles, New prompts normally and the
  // clean idle source is dropped instead of retained.
  state = openClean();
  const held = send(state, { type: 'loadLatest' });
  const heldWrite = requestOf(held.effects, 'StateRead');
  const sourceKey = view(held.state).key;
  const heldNewPress = send(held.state, { type: 'new' });
  assert.deepEqual(messageIds(heldNewPress.effects), ['CHECKING']);
  assert.equal(view(heldNewPress.state).dialog, null, 'no template prompt while the read is held');
  assert.equal(
    heldNewPress.effects.filter((effect: any) => effect.type === 'promptName' || effect.type === 'dialog').length,
    0,
  );
  assert.equal(heldNewPress.state.pendingReads[sourceKey].requestId, heldWrite.requestId, 'the read is kept');
  const heldSettled = send(heldNewPress.state, {
    type: 'latestSuccess',
    requestId: heldWrite.requestId,
    targetKey: heldWrite.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  assert.equal(view(heldSettled.state).baseState, 'C');
  const heldNewPress2 = send(heldSettled.state, { type: 'new' });
  const heldNew = dialogOf(heldNewPress2.effects);
  const heldConfirm = send(heldNewPress2.state, { type: 'templateConfirm', dialogId: heldNew.id, name: 'Third' });
  const heldTemplate = requestOf(heldConfirm.effects, 'Template');
  const heldStaged = send(heldConfirm.state, {
    type: 'templateSuccess',
    requestId: heldTemplate.requestId,
    targetKey: heldTemplate.targetKey,
    profile: profile('profile-new', 'Third'),
  });
  assert.equal(view(heldStaged.state).baseState, 'N');
  assert.equal(heldStaged.state.pendingReads[sourceKey], undefined, 'the settled read owns no ticket');
  assert.equal(view(heldStaged.state).records.length, 1, 'the clean idle source is not retained');
  const reopened = send(heldStaged.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(reopened.state).profileId, P1.profile.id);
  const late = send(reopened.state, {
    type: 'latestSuccess',
    requestId: heldWrite.requestId,
    targetKey: heldWrite.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.deepEqual(late.effects, []);
  assert.equal(view(late.state).base.revision, 'rev-1');
});

test('G2 fix 10 (Medium): dialog and focus effects carry and honor their owning tickets', () => {
  // Focus effects carry the owning record, generation and decision.
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  const focus = compared.effects.find((effect: any) => effect.type === 'focus');
  assert.equal(focus.target, 'loadLatest');
  assert.equal(focus.key, view(compared.state).key);
  assert.equal(typeof focus.generation, 'number');
  assert.equal(typeof focus.decision, 'number');

  // A same-proof Latest still focuses the heading.
  let clean = openClean();
  const latest = send(clean, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const same = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: latestWrite.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  const heading = same.effects.find((effect: any) => effect.type === 'focus');
  assert.ok(heading);
  assert.equal(heading.target, 'heading');

  // Edit and switch close an open dialog with an explicit cancellation effect.
  clean = dirtyState();
  const press = send(clean, { type: 'delete' });
  const openDialog = dialogOf(press.effects);
  const edited = send(press.state, { type: 'edit', draft: { ...P1.profile, name: 'While modal' } });
  const closeOnEdit = edited.effects.find((effect: any) => effect.type === 'closeDialog');
  assert.equal(closeOnEdit.dialogId, openDialog.id);
  assert.equal(view(edited.state).dialog, null);

  const press2 = send(clean, { type: 'delete' });
  const openDialog2 = dialogOf(press2.effects);
  const switched = send(press2.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const closeOnSwitch = switched.effects.find((effect: any) => effect.type === 'closeDialog');
  assert.equal(closeOnSwitch.dialogId, openDialog2.id);

  // A stale cancel is inert, not ACTION_CHANGED against the new editor.
  clean = dirtyState();
  const oldPress = send(clean, { type: 'discardPress' });
  const oldDialog = dialogOf(oldPress.effects);
  const afterEdit = send(oldPress.state, { type: 'edit', draft: { ...P1.profile, name: 'Edited' } });
  const newPress = send(afterEdit.state, { type: 'discardPress' });
  const newDialog = dialogOf(newPress.effects);
  const staleCancel = send(newPress.state, { type: 'discardCancel', dialogId: oldDialog.id });
  assert.deepEqual(staleCancel.effects, []);
  assert.equal(view(staleCancel.state).dialog.id, newDialog.id);
});

test('G2 fix 11 (Low): on-screen results and adoption own the last message and label', () => {
  // On-screen Save success records the result on the current record.
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const settled = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Saved on screen' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).lastMessage.id, 'SAVED');
  assert.equal(view(settled.state).lastMessage.text, API.message('en', 'SAVED'));

  // An off-screen conflict records its result on the owner for reopening.
  state = dirtyState();
  const heldSave = send(state, { type: 'save' });
  const heldWrite = requestOf(heldSave.effects, 'Save');
  const away = send(heldSave.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  const offScreen = send(away.state, {
    type: 'saveConflict',
    requestId: heldWrite.requestId,
    targetKey: heldWrite.targetKey,
  });
  const back = send(offScreen.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(back.state).lastMessage.id, 'SAVE_CONFLICT');
  assert.equal(view(back.state).lastMessage.label, P1.profile.name);

  // Adoption updates the record label with the adopted name.
  state = openClean();
  const latest = send(state, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const adopted = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: latestWrite.targetKey,
    profiles: [pair('profile-1', 'Renamed profile', 'rev-3')],
    selection: selectionFor('profile-1', 'Renamed profile', 'sel-3'),
  });
  assert.equal(view(adopted.state).label, 'Renamed profile');
  assert.equal(view(adopted.state).draft.name, 'Renamed profile');
});

test('G2 fix 12 (Low): the discard dialog state does not share its reply references', () => {
  let state = dirtyState();
  const latest = send(state, { type: 'loadLatest' });
  const latestWrite = requestOf(latest.effects, 'StateRead');
  const compared = API.transition(latest.state, {
    type: 'latestSuccess',
    requestId: latestWrite.requestId,
    targetKey: latestWrite.targetKey,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  const second = API.transition(compared.state, { type: 'loadLatest' });
  const secondWrite = requestOf(plain(second.effects), 'StateRead');
  const replyProfiles = [pair('profile-1', 'Server', 'rev-2')];
  const replySelection = selectionFor('profile-1', 'Server', 'sel-2');
  const dialog = API.transition(second.state, {
    type: 'latestSuccess',
    requestId: secondWrite.requestId,
    targetKey: secondWrite.targetKey,
    profiles: replyProfiles,
    selection: replySelection,
  });
  assert.ok(dialog.state.dialog, 'the matching follow-up opens the dialog');
  assert.equal(dialog.state.dialog.captured.inspected.target.revision, 'rev-2');
  replyProfiles[0].revision = 'hacked';
  replyProfiles[0].profile.name = 'Hacked';
  replySelection.activeLabel = 'Hacked';
  assert.equal(
    dialog.state.dialog.captured.inspected.target.revision,
    'rev-2',
    'mutating the reply cannot reach the dialog snapshot',
  );
  assert.equal(dialog.state.dialog.captured.inspected.target.profile.name, 'Server');
  assert.equal(dialog.state.dialog.captured.selection.activeLabel, 'Server');
});



test('T1 pure: a Save settled after edit-and-undo keeps the exact current draft', () => {
  const state = dirtyState(); // edit count 1, draft "Draft A"
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const typed = send(saved.state, { type: 'edit', draft: { ...P1.profile, name: 'Typed' } });
  const undone = send(typed.state, { type: 'edit', draft: { ...P1.profile, name: 'Draft A' } });
  assert.equal(view(undone.state).editCount, 3, 'edit and undo both count');
  const settled = send(undone.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Server' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).baseState, 'D');
  assert.equal(view(settled.state).draft.name, 'Draft A', 'the exact current draft survives');
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.deepEqual(messageIds(settled.effects), ['SAVED_MORE']);
  const next = send(settled.state, { type: 'save' });
  assert.equal(requestOf(next.effects, 'Save').body.expectedRevision, 'rev-2');
});

test('T2 pure: successful Load latest resolves independently from every origin notice', () => {
  const changedPair = pair('profile-1', 'Server', 'rev-2');
  const changedSelection = selectionFor('profile-1', 'Server', 'sel-2');
  const cases: Array<{
    base: 'N' | 'C' | 'D';
    notice: 'I' | 'Q' | 'F' | 'R' | 'K' | 'G';
    profiles: any[];
    selection: any;
    expected: 'C' | 'R';
    dialog: boolean;
  }> = [
    { base: 'C', notice: 'I', profiles: [changedPair], selection: changedSelection, expected: 'C', dialog: false },
    { base: 'C', notice: 'Q', profiles: [changedPair], selection: changedSelection, expected: 'C', dialog: false },
    { base: 'C', notice: 'G', profiles: [changedPair], selection: changedSelection, expected: 'C', dialog: false },
    { base: 'D', notice: 'I', profiles: [changedPair], selection: changedSelection, expected: 'R', dialog: false },
    { base: 'D', notice: 'Q', profiles: [changedPair], selection: changedSelection, expected: 'R', dialog: false },
    { base: 'D', notice: 'F', profiles: [changedPair], selection: changedSelection, expected: 'R', dialog: false },
    { base: 'D', notice: 'R', profiles: [pair('profile-1', 'Third', 'rev-3')], selection: selectionFor('profile-1', 'Third', 'sel-3'), expected: 'R', dialog: false },
    { base: 'D', notice: 'R', profiles: [changedPair], selection: changedSelection, expected: 'R', dialog: true },
    { base: 'D', notice: 'K', profiles: [changedPair], selection: changedSelection, expected: 'R', dialog: true },
    { base: 'N', notice: 'I', profiles: [pair('profile-new', 'Collision', 'rev-c')], selection: selectionFor('profile-new', 'Collision', 'sel-c'), expected: 'R', dialog: false },
  ];
  for (const row of cases) {
    let state = withNotice(row.base, row.notice);
    const latest = send(state, { type: 'loadLatest' });
    const read = requestOf(latest.effects, 'StateRead');
    const result = send(latest.state, {
      type: 'latestSuccess',
      requestId: read.requestId,
      targetKey: read.targetKey,
      profiles: row.profiles,
      selection: row.selection,
    });
    const label = `${row.base}/${row.notice}/${row.expected}`;
    if (row.dialog) {
      assert.equal(view(result.state).notice.kind, row.notice, `${label} keeps the visible comparison`);
    } else if (row.expected === 'R') {
      assert.equal(view(result.state).notice.kind, 'R', label);
      assert.equal(view(result.state).baseState, row.base, label);
      assert.equal(view(result.state).draft.name, row.base === 'N' ? 'New draft' : 'Draft A', label);
    } else {
      assert.equal(view(result.state).baseState, 'C', label);
      assert.equal(view(result.state).notice.kind, 'I', label);
      assert.equal(view(result.state).base.revision, 'rev-2', label);
    }
    assert.equal(!!view(result.state).dialog, row.dialog, label);
    assert.equal(requests(result.effects).length, 0, label);
  }
});

test('T4 pure: a saved profile restart round trip keeps the reviewed proof', () => {
  const kept = withNotice('C', 'K');
  const restarted = send(kept, { type: 'serverRestart' });
  assert.deepEqual(restarted.effects, []);
  assert.equal(view(restarted.state).notice.kind, 'K');
  assert.equal(view(restarted.state).notice.inspected.target.revision, 'rev-2');
  const reviewed = send(restarted.state, { type: 'reviewedAction', action: 'Save' });
  const write = requestOf(reviewed.effects, 'Save');
  assert.equal(write.body.expectedRevision, 'rev-2');
  const settled = send(reviewed.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'After restart' },
    revision: 'rev-3',
  });
  assert.equal(view(settled.state).baseState, 'C');
  assert.equal(view(settled.state).base.revision, 'rev-3');
  assert.deepEqual(messageIds(settled.effects), ['SAVED']);
});

test('T6 pure: a held Delete then a concurrent picker selection stays Unknown', () => {
  const state = openClean();
  const press = send(state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirmed.effects, 'Delete');
  const moved = send(confirmed.state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  assert.equal(view(moved.state).profileId, P2.profile.id);
  assert.equal(moved.state.pendingWrite.operation, 'Delete', 'the write survives the switch');
  const settled = send(moved.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).profileId, P2.profile.id);
  assert.equal(view(settled.state).selection.known, false);
  assert.equal(view(settled.state).records.some((record: any) => record.profileId === P1.profile.id), false);
  const blocked = send(settled.state, { type: 'activate' });
  assert.deepEqual(messageIds(blocked.effects), ['SELECTION_UNKNOWN']);
  assert.equal(requests(blocked.effects).length, 0);
});

test('T8 pure: profile-only, selection-only and dual conflicts stay independent', () => {
  const cases: Array<{ targetRevision: string; selection: any; selectionRev: string; label: string }> = [
    { targetRevision: 'rev-2', selection: selectionFor('profile-1', 'Work profile', 'sel-1'), selectionRev: 'sel-1', label: 'profile only' },
    { targetRevision: 'rev-1', selection: selectionFor('profile-2', 'Second profile', 'sel-2'), selectionRev: 'sel-2', label: 'selection only' },
    { targetRevision: 'rev-2', selection: selectionFor('profile-2', 'Second profile', 'sel-2'), selectionRev: 'sel-2', label: 'both' },
  ];
  for (const row of cases) {
    const state = openClean();
    const activated = send(state, { type: 'activate' });
    const write = requestOf(activated.effects, 'Activate');
    const conflict = send(activated.state, { type: 'activateConflict', requestId: write.requestId, targetKey: write.targetKey });
    const read = requestOf(conflict.effects, 'StateRead');
    const compared = send(conflict.state, {
      type: 'compareSuccess',
      requestId: read.requestId,
      targetKey: read.targetKey,
      profiles: [pair('profile-1', 'Work profile', row.targetRevision)],
      selection: row.selection,
    });
    assert.equal(view(compared.state).notice.kind, 'R', row.label);
    assert.equal(view(compared.state).notice.inspected.target.revision, row.targetRevision, row.label);
    assert.equal(view(compared.state).notice.inspected.selection.revision, row.selectionRev, row.label);
    assert.equal(view(compared.state).notice.selectionLabel, row.selection.activeLabel, row.label);
    assert.equal(view(compared.state).selection.revision, 'sel-1', `${row.label}: comparison never adopts`);
  }
});

test('T12 pure: guard 9 also covers the remaining Activate and Delete rows', () => {
  const rows: Array<{ op: 'Activate' | 'Delete'; status: number; code: string; expected: 'definite' | 'ambiguous' }> = [
    { op: 'Activate', status: 403, code: 'PROXY_FORBIDDEN', expected: 'definite' },
    { op: 'Activate', status: 429, code: 'RATE_LIMITED', expected: 'definite' },
    { op: 'Activate', status: 500, code: 'INTERNAL_ERROR', expected: 'ambiguous' },
    { op: 'Activate', status: 0, code: '', expected: 'ambiguous' },
    { op: 'Delete', status: 403, code: 'PROXY_FORBIDDEN', expected: 'definite' },
    { op: 'Delete', status: 404, code: 'ROUTE_NOT_FOUND', expected: 'definite' },
    { op: 'Delete', status: 0, code: '', expected: 'ambiguous' },
  ];
  for (const row of rows) {
    const press = send(openClean(), { type: row.op === 'Activate' ? 'activate' : 'delete' });
    let confirmed = press;
    if (row.op === 'Delete') {
      confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id });
    }
    const write = requestOf(confirmed.effects, row.op);
    const failed = send(confirmed.state, {
      type: row.op === 'Activate' ? 'activateError' : 'deleteError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: row.status,
      code: row.code,
      localized: 'Existing copy.',
    });
    const label = `${row.op} ${row.status} ${row.code}`;
    if (row.expected === 'definite') {
      assert.equal(view(failed.state).notice.kind, 'I', label);
      assert.equal(requests(failed.effects).length, 0, label);
      assert.equal(failed.effects.find((effect: any) => effect.type === 'message').text, 'Existing copy.', label);
    } else {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(
        view(failed.state).notice.resultId,
        row.op === 'Activate' ? 'UNKNOWN_ACTIVATE' : 'UNKNOWN_DELETE',
        label,
      );
      requestOf(failed.effects, 'StateRead');
    }
  }
});

test('T13 pure: write replies settle every legal base with exact state and messages', () => {
  const bases: Array<['N' | 'C' | 'D', () => any]> = [
    ['N', () => newState()],
    ['C', () => openClean()],
    ['D', () => dirtyState()],
  ];
  for (const [base, make] of bases) {
    // Save success installs the returned pair and clears the notice.
    let state = make();
    let press = send(state, { type: 'save' });
    let write = requestOf(press.effects, 'Save');
    let settled = send(press.state, {
      type: 'saveSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      profile: { ...(base === 'N' ? profile('profile-new', 'New draft') : P1.profile), name: `${base} saved` },
      revision: 'rev-s',
    });
    const label = `${base} Save success`;
    assert.equal(view(settled.state).baseState, 'C', label);
    assert.equal(view(settled.state).base.revision, 'rev-s', label);
    assert.equal(view(settled.state).draft.name, `${base} saved`, label);
    assert.equal(settled.state.pendingWrite, null, label);
    assert.deepEqual(messageIds(settled.effects), ['SAVED'], label);
    assert.equal(view(settled.state).lastMessage.id, 'SAVED', label);
    assert.equal(requests(settled.effects).length, 0, label);

    // Save conflict enters Checking with a comparison read and attempted pairs.
    state = make();
    press = send(state, { type: 'save' });
    write = requestOf(press.effects, 'Save');
    const before = view(press.state).decision;
    const conflict = send(press.state, {
      type: 'saveConflict',
      requestId: write.requestId,
      targetKey: write.targetKey,
      code: 'PROFILE_REVISION_CONFLICT',
    });
    assert.equal(view(conflict.state).notice.kind, 'Q', `${base} Save conflict`);
    assert.equal(view(conflict.state).notice.resultId, 'SAVE_CONFLICT', `${base} Save conflict`);
    if (base === 'N') {
      assert.equal(view(conflict.state).notice.attempted.selection.known, false, 'N attempted selection');
    } else {
      assert.equal(view(conflict.state).notice.attempted.selection.revision, 'sel-1', `${base} attempted selection`);
    }
    assert.equal(view(conflict.state).decision, before + 1, `${base} decision`);
    assert.equal(requestOf(conflict.effects, 'StateRead').path, '/api/state?lang=en', `${base} read`);

    // A definite 400 preserves the base/draft and uses the localized copy.
    state = make();
    press = send(state, { type: 'save' });
    write = requestOf(press.effects, 'Save');
    const definite = send(press.state, {
      type: 'saveError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: 400,
      code: 'PROFILE_SAVE_FAILED',
      localized: 'Existing copy.',
    });
    assert.equal(view(definite.state).notice.kind, 'I', `${base} definite notice`);
    const definiteBase = view(definite.state).base;
    assert.equal(definiteBase ? definiteBase.revision : null, base === 'N' ? null : 'rev-1', `${base} definite base`);
    assert.equal(
      view(definite.state).draft.name,
      base === 'N' ? 'New draft' : base === 'D' ? 'Draft A' : 'Work profile',
      `${base} definite draft`,
    );
    assert.equal(definite.effects.find((effect: any) => effect.type === 'message').text, 'Existing copy.', `${base} definite copy`);
    assert.equal(requests(definite.effects).length, 0, `${base} no retry`);

    // An ambiguous transport failure becomes UNKNOWN + comparison.
    state = make();
    press = send(state, { type: 'save' });
    write = requestOf(press.effects, 'Save');
    const ambiguous = send(press.state, {
      type: 'saveError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: 0,
    });
    assert.equal(view(ambiguous.state).notice.kind, 'Q', `${base} ambiguous`);
    assert.equal(view(ambiguous.state).notice.resultId, 'UNKNOWN_SAVE', `${base} ambiguous`);
    requestOf(ambiguous.effects, 'StateRead');
  }

  // Activate success uses the sent target and returned proof on every saved base.
  for (const [base, make] of [['C', () => openClean()], ['D', () => dirtyState()]] as Array<['C' | 'D', () => any]>) {
    let state = make();
    let press = send(state, { type: 'activate' });
    if (base === 'D') {
      assert.deepEqual(messageIds(press.effects), ['SAVE_FIRST'], 'dirty Activate sends nothing');
      continue;
    }
    const write = requestOf(press.effects, 'Activate');
    const settled = send(press.state, {
      type: 'activateSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      activeRevision: 'sel-new',
    });
    assert.equal(view(settled.state).selection.activeId, P1.profile.id, 'Activate target');
    assert.equal(view(settled.state).selection.revision, 'sel-new', 'Activate proof');
    assert.deepEqual(messageIds(settled.effects), ['ACTIVE']);

    const conflict = send(press.state, {
      type: 'activateConflict',
      requestId: write.requestId,
      targetKey: write.targetKey,
    });
    assert.equal(view(conflict.state).notice.resultId, 'ACTIVATE_REJECTED');
    assert.equal(requests(conflict.effects).length, 1);

    const duplicate = send(settled.state, {
      type: 'activateSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      activeRevision: 'sel-late',
    });
    assert.deepEqual(duplicate.effects, []);
  }

  // Delete success removes the target and shows DELETED; conflict keeps it.
  for (const make of [() => openClean(), () => dirtyState()]) {
    let press = send(make(), { type: 'delete' });
    const dialog = dialogOf(press.effects);
    let confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
    let write = requestOf(confirmed.effects, 'Delete');
    const settled = send(confirmed.state, {
      type: 'deleteSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      ok: true,
    });
    assert.equal(view(settled.state).records.length, 0);
    assert.equal(view(settled.state).selection.known, false);
    assert.deepEqual(messageIds(settled.effects), ['DELETED']);
    const duplicate = send(settled.state, {
      type: 'deleteSuccess',
      requestId: write.requestId,
      targetKey: write.targetKey,
      ok: true,
    });
    assert.deepEqual(duplicate.effects, []);

    press = send(make(), { type: 'delete' });
    const conflictDialog = dialogOf(press.effects);
    confirmed = send(press.state, { type: 'deleteConfirm', dialogId: conflictDialog.id });
    write = requestOf(confirmed.effects, 'Delete');
    const conflict = send(confirmed.state, {
      type: 'deleteConflict',
      requestId: write.requestId,
      targetKey: write.targetKey,
    });
    assert.equal(view(conflict.state).notice.resultId, 'DELETE_CONFLICT');
    assert.equal(view(conflict.state).records.length, 1);
  }
});

test('T13 pure: the section 2 row table matches every reachable cell exactly', () => {
  const UNKNOWN = { known: false, activeId: null, activeLabel: null, revision: null };

  function keyTag(key: any): string {
    // Exact record keys, not a family name: a wrong owner must not compare
    // equal to the current record.
    return key === null || key === undefined ? 'null' : String(key);
  }

  function writeTicket(t: any): any {
    if (!t) return null;
    return {
      requestId: t.requestId,
      operation: t.operation,
      key: t.recordKey,
      generation: t.viewGeneration,
      source: t.source,
      body: t.body || null,
      path: t.path,
      method: t.method,
    };
  }

  function readTicket(t: any): any {
    if (!t) return null;
    return {
      requestId: t.requestId,
      operation: t.operation,
      key: t.recordKey,
      generation: t.viewGeneration,
      decision: t.decision,
    };
  }

  function templateTicket(t: any): any {
    if (!t) return null;
    return {
      requestId: t.requestId,
      key: t.key,
      generation: t.viewGeneration,
      decision: t.decision,
      source: t.source,
      name: t.name,
    };
  }

  function effectTokens(effects: any[]): string[] {
    return effects.map((effect: any) => {
      switch (effect.type) {
        case 'request':
          return `request ${effect.operation} ${effect.method} ${effect.path} ${effect.body === null ? 'null' : JSON.stringify(effect.body)} target=${keyTag(effect.targetKey)}`;
        case 'message': {
          let token = `message ${effect.id}`;
          const params = effect.params || {};
          if (Object.keys(params).length) token += ` params=${JSON.stringify(params)}`;
          if (effect.key !== undefined && effect.key !== null) token += ` owner=${keyTag(effect.key)}`;
          if (effect.label !== undefined && effect.label !== null) token += ` label=${effect.label}`;
          if (effect.code) token += ` code=${effect.code}`;
          if (effect.detached) token += ' detached';
          if (effect.wrapper) token += ` wrapper=${effect.wrapper}`;
          if (effect.sending) token += ' sending';
          if (effect.auth) token += ' auth';
          return token;
        }
        case 'focus':
          return `focus ${effect.target} ${keyTag(effect.key)}`;
        case 'dialog':
          return `dialog ${effect.dialog.operation} ${effect.dialog.messageId || ''} ${effect.dialog.messageId2 || ''} ${effect.dialog.selectionLabel || ''}`.replace(/\s+$/, '');
        case 'closeDialog':
          return 'closeDialog';
        case 'cancelRead':
          return 'cancelRead';
        case 'refillDraft':
          return 'refillDraft';
        case 'adoptStart':
          return 'adoptStart';
        case 'refreshSelection':
          return 'refreshSelection';
        case 'writeSettled':
          return `writeSettled ${effect.operation} ${effect.result}${effect.offScreen ? ' off' : ''}`;
        case 'settingsError':
          return `settingsError ${effect.reason}`;
        case 'cacheRefresh':
          return `cacheRefresh ${effect.applied ? 'applied' : 'not-applied'}${effect.stale ? ' stale' : ''}`;
        case 'refreshEditCount':
          return 'refreshEditCount';
        case 'redrawComparison':
          return 'redrawComparison';
        case 'offerLoadLatest':
          return 'offerLoadLatest';
        case 'promptName':
          return `promptName ${effect.source}`;
        case 'lockDeleteTarget':
          return 'lockDeleteTarget';
        case 'discardedRecord':
          return 'discardedRecord';
        case 'authLost':
          return 'authLost';
        case 'authResume':
          return 'authResume';
        default:
          return effect.type;
      }
    });
  }

  function summary(state: any): any {
    const v = view(state);
    return {
      language: v.language,
      baseState: v.baseState,
      profileId: v.profileId,
      label: v.label,
      staged: v.staged,
      dirty: v.dirty,
      base: v.base,
      draft: v.draft,
      baseRevision: v.base ? v.base.revision : null,
      draftName: v.draft ? v.draft.name : null,
      selection: {
        known: v.selection.known,
        activeId: v.selection.activeId,
        activeLabel: v.selection.activeLabel,
        revision: v.selection.revision,
      },
      notice: v.notice ? {
        kind: v.notice.kind,
        operation: v.notice.operation,
        resultId: v.notice.resultId,
        targetPresent: v.notice.targetPresent,
        statusId: v.notice.statusId,
      } : null,
      // Full proofs reachable from the state: the inspected comparison
      // snapshot, the attempted pairs and the dialog's captured payload.
      inspected: v.notice ? v.notice.inspected : null,
      attempted: v.notice ? v.notice.attempted : null,
      lastMessage: v.lastMessage ? v.lastMessage.id : null,
      decision: v.decision,
      editCount: v.editCount,
      pendingWrite: v.pendingWrite ? v.pendingWrite.operation : null,
      pendingWriteTicket: writeTicket(state.pendingWrite),
      pendingRead: v.pendingRead ? v.pendingRead.operation : null,
      pendingReadTicket: readTicket(v.key ? state.pendingReads[v.key] : null),
      pendingEmptyRead: !!state.pendingEmptyRead,
      pendingEmptyReadTicket: readTicket(state.pendingEmptyRead),
      pendingTemplate: v.pendingTemplate ? v.pendingTemplate.source : null,
      pendingTemplateTicket: templateTicket(state.pendingTemplate),
      dialog: v.dialog ? {
        operation: v.dialog.operation,
        messageId: v.dialog.messageId || null,
        messageId2: v.dialog.messageId2 || null,
        selectionLabel: v.dialog.selectionLabel || null,
        captured: v.dialog.captured || null,
      } : null,
      authLost: v.auth.lost,
      reloadPending: !!state.reload.pending,
      records: v.records.map((record: any) => ({
        profileId: record.profileId,
        baseState: record.baseState,
        dirty: record.dirty,
        notice: record.notice,
        staged: record.staged,
        current: record.current,
      })),
      picker: v.picker.map((entry: any) => ({ id: entry.id, revision: entry.revision, staged: entry.staged })),
    };
  }

  function postWriteTicket(requestId: string, operation: string, key: string, fields: any): any {
    return {
      requestId: requestId,
      operation: operation,
      key: key,
      generation: 1,
      source: 'ordinary',
      ...fields,
    };
  }

  function postReadTicket(requestId: string, operation: string, key: any, generation: number, decision: number): any {
    return {
      requestId: requestId,
      operation: operation,
      key: key,
      generation: generation,
      decision: decision,
    };
  }

  function postTemplateTicket(requestId: string, generation: number, fields: any): any {
    return {
      requestId: requestId,
      key: null,
      generation: generation,
      decision: 0,
      source: 'initial',
      name: 'Draft created. Remember to save it.',
      ...fields,
    };
  }

  function openDelete(state: any): any {
    const press = send(state, { type: 'delete' });
    return press.state;
  }

  function latestDialog(state: any): any {
    const first = send(state, { type: 'loadLatest' });
    const firstRead = requestOf(first.effects, 'StateRead');
    const compared = send(first.state, {
      type: 'latestSuccess',
      requestId: firstRead.requestId,
      targetKey: firstRead.targetKey,
      profiles: [pair('profile-1', 'Server', 'rev-2')],
      selection: selectionFor('profile-1', 'Server', 'sel-2'),
    });
    return compared.state;
  }

  function withPicker(): any {
    return addPickerEntries(
      openClean(),
      [P1, P2],
      selectionFor('profile-1', 'Work profile', 'sel-1'),
    );
  }

  function stagedPending(): any {
    const press = send(openClean(), { type: 'new' });
    const dialog = dialogOf(press.effects);
    const confirmed = send(press.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Cell draft' });
    return confirmed.state;
  }

  function reloadAct(state: any, profiles: any[], selection: any): any {
    assert.ok(state.reload.pending, 'the reload must be held');
    return {
      type: 'reloadSuccess',
      requestId: state.reload.pending.requestId,
      targetKey: state.reload.pending.key,
      profiles,
      selection,
    };
  }

  // A write ticket cannot exist on E in the state model; this synthetic
  // fixture still exercises the defensive start/end guard that Amendment 2
  // names ("a write or template request is pending").
  function emptyWithForeignWrite(base?: any): any {
    const state = base ? plain(base) : API.createState();
    state.pendingWrite = {
      requestId: 'foreign-req',
      recordKey: 'record-foreign',
      viewGeneration: state.viewGeneration,
      operation: 'Save',
      source: 'ordinary',
      sentBase: null,
      sentSelection: null,
      sentDraft: null,
      sentEditCount: 0,
      sentProfileId: 'profile-foreign',
      sentLabel: 'Foreign',
      body: null,
      path: '/api/profiles',
      method: 'POST',
      originalNotice: null,
    };
    return state;
  }

  interface Cell {
    row: string;
    make: () => any;
    act: (state: any) => any;
    changes: any;
    tokens: string[];
    inert?: boolean;
  }

  const cells: Cell[] = [
    // 01 Edit
    { row: '01 Edit C/I', make: () => openClean(), act: () => ({ type: 'edit', draft: { ...P1.profile, name: 'Cell edit' } }),
      changes: (b: any) => ({ baseState: 'D', dirty: true, draft: { ...P1.profile, name: 'Cell edit' }, draftName: 'Cell edit', decision: b.decision + 1, editCount: b.editCount + 1,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'I', staged: false, current: true }] }),
      tokens: ['refreshEditCount'] },
    { row: '01 Edit N/I', make: () => newState(), act: () => ({ type: 'edit', draft: { ...profile('profile-new', 'New draft'), name: 'Staged edit' } }),
      changes: (b: any) => ({ draft: { ...profile('profile-new', 'New draft'), name: 'Staged edit' }, draftName: 'Staged edit', dirty: true, decision: b.decision + 1, editCount: b.editCount + 1,
        records: [{ profileId: 'profile-new', baseState: 'N', dirty: true, notice: 'I', staged: true, current: true }] }),
      tokens: ['refreshEditCount'] },
    { row: '01 Edit D/R redraw', make: () => withNotice('D', 'R'), act: () => ({ type: 'edit', draft: { ...P1.profile, name: 'Cell edit' } }),
      changes: (b: any) => ({ baseState: 'D', dirty: true, draft: { ...P1.profile, name: 'Cell edit' }, draftName: 'Cell edit', decision: b.decision + 1, editCount: b.editCount + 1 }),
      tokens: ['redrawComparison', 'refreshEditCount'] },
    // 02 Save press
    { row: '02 Save E', make: () => API.createState(), act: () => ({ type: 'save' }), changes: {}, tokens: [] },
    { row: '02 Save N/I create', make: () => newState(), act: () => ({ type: 'save' }),
      changes: (b: any) => ({ pendingWrite: 'Save', pendingWriteTicket: postWriteTicket('req-2', 'Save', 'record-1', {
        body: { schemaVersion: 2, id: 'profile-new', name: 'New draft', departments: {}, blocked: [], expectedRevision: 'create' },
        path: '/api/profiles', method: 'POST',
      }) }),
      tokens: ['request Save POST /api/profiles {"schemaVersion":2,"id":"profile-new","name":"New draft","departments":{},"blocked":[],"expectedRevision":"create"} target=record-1', 'message SENDING owner=record-1 sending'] },
    { row: '02 Save C/I', make: () => openClean(), act: () => ({ type: 'save' }),
      changes: (b: any) => ({ pendingWrite: 'Save', pendingWriteTicket: postWriteTicket('req-1', 'Save', 'record-1', {
        body: { schemaVersion: 2, id: 'profile-1', name: 'Work profile', departments: {}, blocked: [], expectedRevision: 'rev-1' },
        path: '/api/profiles', method: 'POST',
      }) }),
      tokens: ['request Save POST /api/profiles {"schemaVersion":2,"id":"profile-1","name":"Work profile","departments":{},"blocked":[],"expectedRevision":"rev-1"} target=record-1', 'message SENDING owner=record-1 sending'] },
    { row: '02 Save D/Q', make: () => withNotice('D', 'Q'), act: () => ({ type: 'save' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '02 Save C/F', make: () => withNotice('C', 'F'), act: () => ({ type: 'save' }), changes: {}, tokens: ['message LOAD_REQUIRED'] },
    { row: '02 Save C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'save' }), changes: {}, tokens: ['message REVIEW_FIRST', 'focus notice record-1'] },
    { row: '02 Save C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'save' }), changes: {}, tokens: ['message REVIEW_FIRST', 'focus notice record-1'] },
    { row: '02 Save C/G', make: () => withNotice('C', 'G'), act: () => ({ type: 'save' }), changes: {}, tokens: ['message GONE_HINT'] },
    // 03 Activate press
    { row: '03 Activate E', make: () => API.createState(), act: () => ({ type: 'activate' }), changes: {}, tokens: [] },
    { row: '03 Activate N/I', make: () => newState(), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message SAVE_FIRST'] },
    { row: '03 Activate D/Q', make: () => withNotice('D', 'Q'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message SAVE_FIRST'] },
    { row: '03 Activate C/Q', make: () => withNotice('C', 'Q'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '03 Activate C/F', make: () => withNotice('C', 'F'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message LOAD_REQUIRED'] },
    { row: '03 Activate C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message REVIEW_FIRST', 'focus notice record-1'] },
    { row: '03 Activate C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message REVIEW_FIRST', 'focus notice record-1'] },
    { row: '03 Activate C/G', make: () => withNotice('C', 'G'), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message GONE_HINT'] },
    { row: '03 Activate C/I', make: () => openClean(), act: () => ({ type: 'activate' }),
      changes: (b: any) => ({ pendingWrite: 'Activate', pendingWriteTicket: postWriteTicket('req-1', 'Activate', 'record-1', {
        body: { id: 'profile-1', expectedRevision: 'rev-1', expectedActiveRevision: 'sel-1' },
        path: '/api/active', method: 'POST',
      }) }),
      tokens: ['request Activate POST /api/active {"id":"profile-1","expectedRevision":"rev-1","expectedActiveRevision":"sel-1"} target=record-1', 'message SENDING owner=record-1 sending'] },
    { row: '03 Activate C/I Unknown', make: () => openClean(P1, UNKNOWN), act: () => ({ type: 'activate' }), changes: {}, tokens: ['message SELECTION_UNKNOWN', 'offerLoadLatest'] },
    // 04 Delete press
    { row: '04 Delete E', make: () => API.createState(), act: () => ({ type: 'delete' }), changes: {}, tokens: [] },
    { row: '04 Delete N/I', make: () => newState(), act: () => ({ type: 'delete' }),
      changes: { dialog: { operation: 'DiscardNew', messageId: 'DISCARD_NEW', messageId2: null, selectionLabel: null,
        captured: {
          sentBase: null,
          sentSelection: { known: false, activeId: null, activeLabel: null, revision: null },
          sentDraft: profile('profile-new', 'New draft'),
        } } }, tokens: ['dialog DiscardNew DISCARD_NEW'] },
    { row: '04 Delete C/I', make: () => openClean(), act: () => ({ type: 'delete' }),
      changes: { dialog: { operation: 'Delete', messageId: 'DELETE_CONFIRM', messageId2: 'DELETE_SELECTION', selectionLabel: 'Work profile',
        captured: {
          sentBase: { profile: P1.profile, revision: 'rev-1' },
          sentSelection: selectionFor('profile-1', 'Work profile', 'sel-1'),
          sentDraft: P1.profile,
        } } },
      tokens: ['dialog Delete DELETE_CONFIRM DELETE_SELECTION Work profile'] },
    { row: '04 Delete D/I', make: () => dirtyState(), act: () => ({ type: 'delete' }),
      changes: { dialog: { operation: 'Delete', messageId: 'DELETE_DRAFT', messageId2: 'DELETE_SELECTION', selectionLabel: 'Work profile',
        captured: {
          sentBase: { profile: P1.profile, revision: 'rev-1' },
          sentSelection: selectionFor('profile-1', 'Work profile', 'sel-1'),
          sentDraft: { ...P1.profile, name: 'Draft A' },
        } } },
      tokens: ['dialog Delete DELETE_DRAFT DELETE_SELECTION Work profile'] },
    { row: '04 Delete C/Q', make: () => withNotice('C', 'Q'), act: () => ({ type: 'delete' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '04 Delete C/F', make: () => withNotice('C', 'F'), act: () => ({ type: 'delete' }), changes: {}, tokens: ['message LOAD_REQUIRED'] },
    { row: '04 Delete C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'delete' }), changes: {}, tokens: ['message REVIEW_FIRST', 'focus notice record-1'] },
    { row: '04 Delete C/G', make: () => withNotice('C', 'G'), act: () => ({ type: 'delete' }), changes: {}, tokens: ['message GONE_HINT'] },
    { row: '04 Delete C/I Unknown', make: () => openClean(P1, UNKNOWN), act: () => ({ type: 'delete' }), changes: {}, tokens: ['message SELECTION_UNKNOWN', 'offerLoadLatest'] },
    // 05 Delete confirm
    { row: '05 Delete confirm N/I local', make: () => openDelete(newState()), act: (s: any) => ({ type: 'deleteConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ baseState: 'E', profileId: null, label: null, staged: false, dirty: false, base: null, draft: null, baseRevision: null, draftName: null,
        decision: 0, lastMessage: null, notice: null, dialog: null, records: [], picker: [], pendingTemplate: 'initial',
        pendingTemplateTicket: postTemplateTicket('req-2', 1, {}) }),
      tokens: ['closeDialog', 'discardedRecord', 'message DISCARDED label=New draft detached', 'request Template POST /api/profiles/new {"name":"New profile"} target=null', 'focus picker null'] },
    { row: '05 Delete confirm C/I', make: () => openDelete(openClean()), act: (s: any) => ({ type: 'deleteConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ dialog: null, pendingWrite: 'Delete', pendingWriteTicket: postWriteTicket('req-1', 'Delete', 'record-1', {
        body: { expectedRevision: 'rev-1', expectedActiveRevision: 'sel-1' },
        path: '/api/profiles/profile-1', method: 'DELETE',
      }) }),
      tokens: ['closeDialog', 'request Delete DELETE /api/profiles/profile-1 {"expectedRevision":"rev-1","expectedActiveRevision":"sel-1"} target=record-1', 'message SENDING owner=record-1 sending', 'lockDeleteTarget'] },
    { row: '05 Delete confirm D/I', make: () => openDelete(dirtyState()), act: (s: any) => ({ type: 'deleteConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ dialog: null, pendingWrite: 'Delete', pendingWriteTicket: postWriteTicket('req-1', 'Delete', 'record-1', {
        body: { expectedRevision: 'rev-1', expectedActiveRevision: 'sel-1' },
        path: '/api/profiles/profile-1', method: 'DELETE',
      }) }),
      tokens: ['closeDialog', 'request Delete DELETE /api/profiles/profile-1 {"expectedRevision":"rev-1","expectedActiveRevision":"sel-1"} target=record-1', 'message SENDING owner=record-1 sending', 'lockDeleteTarget'] },
    // 06 Delete cancel
    { row: '06 Delete cancel N/I', make: () => openDelete(newState()), act: (s: any) => ({ type: 'deleteCancel', dialogId: s.dialog.id }),
      changes: { dialog: null }, tokens: ['closeDialog'] },
    { row: '06 Delete cancel C/I', make: () => openDelete(openClean()), act: (s: any) => ({ type: 'deleteCancel', dialogId: s.dialog.id }),
      changes: { dialog: null }, tokens: ['closeDialog'] },
    // 07 Load latest press
    { row: '07 Load latest E', make: () => API.createState(), act: () => ({ type: 'loadLatest' }),
      changes: (b: any) => ({ pendingEmptyRead: true, pendingEmptyReadTicket: postReadTicket('req-1', 'Latest', null, 0, 0) }),
      tokens: ['request StateRead GET /api/state?lang=en null target=null', 'message CHECKING'] },
    { row: '07 Load latest N/I', make: () => newState(), act: () => ({ type: 'loadLatest' }),
      changes: (b: any) => ({ pendingRead: 'Latest', pendingReadTicket: postReadTicket('req-2', 'Latest', 'record-1', 1, 2) }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    { row: '07 Load latest C/I', make: () => openClean(), act: () => ({ type: 'loadLatest' }),
      changes: (b: any) => ({ pendingRead: 'Latest', pendingReadTicket: postReadTicket('req-1', 'Latest', 'record-1', 1, 2) }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    { row: '07 Load latest D/I', make: () => dirtyState(), act: () => ({ type: 'loadLatest' }),
      changes: (b: any) => ({ pendingRead: 'Latest', pendingReadTicket: postReadTicket('req-1', 'Latest', 'record-1', 1, 3) }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    // 08 Keep
    { row: '08 Keep E', make: () => API.createState(), act: () => ({ type: 'keep' }), changes: {}, tokens: [] },
    { row: '08 Keep N/I', make: () => newState(), act: () => ({ type: 'keep' }), changes: {}, tokens: [] },
    { row: '08 Keep C/Q', make: () => withNotice('C', 'Q'), act: () => ({ type: 'keep' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '08 Keep C/F', make: () => withNotice('C', 'F'), act: () => ({ type: 'keep' }), changes: {}, tokens: ['message CHECK_FAILED'] },
    { row: '08 Keep C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'keep' }),
      changes: (b: any) => ({ notice: { ...b.notice, kind: 'K', statusId: 'KEEP_HINT' }, decision: b.decision + 1,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'K', staged: false, current: true }] }),
      tokens: ['message KEEP_HINT'] },
    { row: '08 Keep C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'keep' }), changes: {}, tokens: [] },
    { row: '08 Keep C/G', make: () => withNotice('C', 'G'), act: () => ({ type: 'keep' }), changes: {}, tokens: ['message GONE_HINT'] },
    // 09 Back
    { row: '09 Back C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'back' }),
      changes: (b: any) => ({ notice: { ...b.notice, kind: 'R', statusId: 'REVIEW_READY' }, decision: b.decision + 1,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'R', staged: false, current: true }] }),
      tokens: ['message REVIEW_READY'] },
    { row: '09 Back C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'back' }), changes: {}, tokens: [] },
    // 11 Switch away / 12 switch back
    { row: '11 Switch away C/I', make: () => withPicker(), act: () => ({ type: 'switchAway', profileId: P2.profile.id, profile: P2.profile, revision: P2.revision }),
      changes: { profileId: 'profile-2', label: 'Second profile', base: { profile: P2.profile, revision: 'rev-b' }, draft: P2.profile, baseRevision: 'rev-b', draftName: 'Second profile',
        records: [{ profileId: 'profile-2', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true }] },
      tokens: ['focus heading record-2'] },
    { row: '11 Switch away D/I retains', make: () => addPickerEntries(dirtyState(), [P1, P2], selectionFor('profile-1', 'Work profile', 'sel-1')),
      act: () => ({ type: 'switchAway', profileId: P2.profile.id, profile: P2.profile, revision: P2.revision }),
      changes: { baseState: 'C', dirty: false, decision: 2, editCount: 0, profileId: 'profile-2', label: 'Second profile', base: { profile: P2.profile, revision: 'rev-b' }, draft: P2.profile, baseRevision: 'rev-b', draftName: 'Second profile',
        records: [
          { profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'I', staged: false, current: false },
          { profileId: 'profile-2', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true },
        ] },
      tokens: ['focus heading record-2'] },
    { row: '12 Switch back retained', make: () => {
      const state = send(dirtyState(), { type: 'switchBack', profileId: P2.profile.id, profile: P2.profile, revision: P2.revision }).state;
      return state;
    }, act: () => ({ type: 'switchBack', profileId: P1.profile.id, profile: P1.profile, revision: P1.revision }),
      changes: { decision: 5, profileId: 'profile-1', label: 'Work profile', dirty: true, baseState: 'D', base: { profile: P1.profile, revision: 'rev-1' }, draft: { ...P1.profile, name: 'Draft A' }, baseRevision: 'rev-1', draftName: 'Draft A', editCount: 1,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'I', staged: false, current: true }] },
      tokens: ['focus heading record-1'] },
    // 13 New / 14 Duplicate
    { row: '13 New E', make: () => API.createState(), act: () => ({ type: 'new' }),
      changes: { dialog: { operation: 'Template', messageId: null, messageId2: null, selectionLabel: null, captured: null } },
      tokens: ['dialog Template', 'promptName New'] },
    { row: '13 New C', make: () => openClean(), act: () => ({ type: 'new' }),
      changes: { dialog: { operation: 'Template', messageId: null, messageId2: null, selectionLabel: null, captured: null } },
      tokens: ['dialog Template', 'promptName New'] },
    { row: '14 Duplicate E', make: () => API.createState(), act: () => ({ type: 'duplicate' }), changes: {}, tokens: [] },
    { row: '14 Duplicate C', make: () => openClean(), act: () => ({ type: 'duplicate' }),
      changes: { dialog: { operation: 'Template', messageId: null, messageId2: null, selectionLabel: null, captured: P1.profile } },
      tokens: ['dialog Template', 'promptName Duplicate'] },
    // 15 Discard press
    { row: '15 Discard press N/I', make: () => newState(), act: () => ({ type: 'discardPress' }),
      changes: { dialog: { operation: 'Discard', messageId: 'DISCARD_NEW', messageId2: null, selectionLabel: null,
        captured: { base: null, draft: profile('profile-new', 'New draft') } } },
      tokens: ['dialog Discard DISCARD_NEW'] },
    { row: '15 Discard press C/I', make: () => openClean(), act: () => ({ type: 'discardPress' }), changes: {}, tokens: [] },
    { row: '15 Discard press D/I', make: () => dirtyState(), act: () => ({ type: 'discardPress' }),
      changes: { dialog: { operation: 'Discard', messageId: 'DISCARD', messageId2: null, selectionLabel: null,
        captured: { base: { profile: P1.profile, revision: 'rev-1' }, draft: { ...P1.profile, name: 'Draft A' } } } },
      tokens: ['dialog Discard DISCARD'] },
    { row: '15 Discard press C/R', make: () => withNotice('C', 'R'), act: () => ({ type: 'discardPress' }),
      changes: { dialog: { operation: 'Discard', messageId: 'DISCARD', messageId2: null, selectionLabel: null,
        captured: { base: { profile: P1.profile, revision: 'rev-1' }, draft: P1.profile } } },
      tokens: ['dialog Discard DISCARD'] },
    // 16 Discard confirm
    { row: '16 Discard confirm N/I', make: () => {
      const press = send(newState(), { type: 'discardPress' });
      return press.state;
    }, act: (s: any) => ({ type: 'discardConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ baseState: 'E', profileId: null, label: null, staged: false, dirty: false, base: null, draft: null, baseRevision: null, draftName: null,
        decision: 0, lastMessage: null, notice: null, dialog: null, records: [], picker: [], pendingTemplate: 'initial',
        pendingTemplateTicket: postTemplateTicket('req-2', 1, {}) }),
      tokens: ['closeDialog', 'discardedRecord', 'message DISCARDED label=New draft detached', 'request Template POST /api/profiles/new {"name":"New profile"} target=null', 'focus picker null'] },
    { row: '16 Discard confirm D/I', make: () => {
      const press = send(dirtyState(), { type: 'discardPress' });
      return press.state;
    }, act: (s: any) => ({ type: 'discardConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ baseState: 'C', dirty: false, draft: P1.profile, draftName: 'Work profile', notice: { kind: 'I', operation: null, resultId: null, targetPresent: false, statusId: null },
        lastMessage: 'DISCARDED', dialog: null, decision: b.decision + 1,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true }] }),
      tokens: ['closeDialog', 'message DISCARDED owner=record-1', 'refillDraft'] },
    { row: '16 Discard confirm C/G', make: () => {
      const press = send(withNotice('C', 'G'), { type: 'discardPress' });
      return press.state;
    }, act: (s: any) => ({ type: 'discardConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ baseState: 'E', profileId: null, label: null, staged: false, dirty: false, base: null, draft: null, baseRevision: null, draftName: null,
        decision: 0, lastMessage: null, notice: null, inspected: null, attempted: null, dialog: null, records: [], picker: [], pendingTemplate: 'initial',
        pendingTemplateTicket: postTemplateTicket('req-3', 1, {}) }),
      tokens: ['closeDialog', 'discardedRecord', 'message DISCARDED label=Work profile detached', 'request Template POST /api/profiles/new {"name":"New profile"} target=null', 'focus picker null'] },
    // 17 Discard cancel
    { row: '17 Discard cancel D/I', make: () => send(dirtyState(), { type: 'discardPress' }).state,
      act: (s: any) => ({ type: 'discardCancel', dialogId: s.dialog.id }), changes: { dialog: null }, tokens: ['closeDialog'] },
    // 18 Reload start
    { row: '18 Reload start C/I', make: () => openClean(), act: () => ({ type: 'reloadStart' }),
      changes: { reloadPending: true },
      tokens: ['request Reload GET /api/state?lang=en null target=record-1'] },
    // 19 Reload success
    { row: '19 Reload success E', make: () => send(API.createState(), { type: 'reloadStart' }).state,
      act: (s: any) => ({ type: 'reloadSuccess', requestId: s.reload.pending.requestId, targetKey: null,
        profiles: [P1], selection: selectionFor('profile-1', 'Work profile', 'sel-1') }),
      changes: { baseState: 'C', profileId: 'profile-1', label: 'Work profile', base: { profile: P1.profile, revision: 'rev-1' }, draft: P1.profile, baseRevision: 'rev-1', draftName: 'Work profile',
        notice: { kind: 'I', operation: null, resultId: null, targetPresent: false, statusId: null },
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-1' },
        reloadPending: false, decision: 2, records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true }],
        picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['focus heading record-1', 'refillDraft', 'cacheRefresh applied'] },
    { row: '19 Reload success C/I', make: () => send(openClean(), { type: 'reloadStart' }).state,
      act: (s: any) => ({ type: 'reloadSuccess', requestId: s.reload.pending.requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Work profile', 'rev-2')], selection: selectionFor('profile-1', 'Work profile', 'sel-2') }),
      changes: { base: { profile: pair('profile-1', 'Work profile', 'rev-2').profile, revision: 'rev-2' }, draft: pair('profile-1', 'Work profile', 'rev-2').profile,
        baseRevision: 'rev-2', selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-2' },
        reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] },
      tokens: ['adoptStart', 'refillDraft', 'refreshSelection', 'cacheRefresh applied'] },
    { row: '19 Reload success D/I', make: () => send(dirtyState(), { type: 'reloadStart' }).state,
      act: (s: any) => ({ type: 'reloadSuccess', requestId: s.reload.pending.requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Work profile', 'rev-2')], selection: selectionFor('profile-1', 'Work profile', 'sel-2') }),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    // 20 Reload error
    { row: '20 Reload error C/I', make: () => send(openClean(), { type: 'reloadStart' }).state,
      act: (s: any) => ({ type: 'reloadError', requestId: s.reload.pending.requestId, targetKey: s.currentKey }),
      changes: { reloadPending: false }, tokens: ['settingsError read-failed'] },
    // Amendment 2: a held editor read answers CHECKING for every press that
    // would open a dialog (guard 2.4), including New/Discard from E.
    { row: '13 New E held Load latest', make: () => send(API.createState(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'new' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '13 New C held Load latest', make: () => send(openClean(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'new' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '13 New D held comparison', make: () => withNotice('D', 'Q'),
      act: () => ({ type: 'new' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '14 Duplicate E held Load latest', make: () => send(API.createState(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'duplicate' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '14 Duplicate C held Load latest', make: () => send(openClean(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'duplicate' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '15 Discard press E held Load latest', make: () => send(API.createState(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'discardPress' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '15 Discard press D held Load latest', make: () => send(dirtyState(), { type: 'loadLatest' }).state,
      act: () => ({ type: 'discardPress' }), changes: {}, tokens: ['message CHECKING'] },
    { row: '15 Discard press C/R held Load latest', make: () => send(withNotice('C', 'R'), { type: 'loadLatest' }).state,
      act: () => ({ type: 'discardPress' }), changes: {}, tokens: ['message CHECKING'] },
    // Guard 11.2: a held settings reload never blocks a dialog.
    { row: '13 New C held Settings reload', make: () => send(openClean(), { type: 'reloadStart' }).state,
      act: () => ({ type: 'new' }),
      changes: { dialog: { operation: 'Template', messageId: null, messageId2: null, selectionLabel: null, captured: null } },
      tokens: ['dialog Template', 'promptName New'] },
    { row: '15 Discard press D held Settings reload', make: () => send(dirtyState(), { type: 'reloadStart' }).state,
      act: () => ({ type: 'discardPress' }),
      changes: { dialog: { operation: 'Discard', messageId: 'DISCARD', messageId2: null, selectionLabel: null,
        captured: { base: { profile: P1.profile, revision: 'rev-1' }, draft: { ...P1.profile, name: 'Draft A' } } } },
      tokens: ['dialog Discard DISCARD'] },
    // Amendment 2 row 19 E: each blocker at the start or at the end of the
    // reload leaves E and requests no template.
    { row: '19 Reload success E blocked at start by Load latest', make: () => {
        const held = send(API.createState(), { type: 'loadLatest' });
        return send(held.state, { type: 'reloadStart' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at end by Load latest', make: () => {
        const started = send(API.createState(), { type: 'reloadStart' });
        return send(started.state, { type: 'loadLatest' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at start by dialog', make: () => {
        const opened = send(API.createState(), { type: 'new' });
        return send(opened.state, { type: 'reloadStart' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at end by dialog', make: () => {
        const started = send(API.createState(), { type: 'reloadStart' });
        return send(started.state, { type: 'new' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at start by pending template', make: () => {
        const opened = send(API.createState(), { type: 'new' });
        const confirmed = send(opened.state, {
          type: 'templateConfirm', dialogId: dialogOf(opened.effects).id, name: 'Cell draft',
        });
        return send(confirmed.state, { type: 'reloadStart' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at end by pending template', make: () => {
        const started = send(API.createState(), { type: 'reloadStart' });
        const opened = send(started.state, { type: 'new' });
        const confirmed = send(opened.state, {
          type: 'templateConfirm', dialogId: dialogOf(opened.effects).id, name: 'Cell draft',
        });
        return confirmed.state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at start by a write', make: () => {
        const state = emptyWithForeignWrite();
        return send(state, { type: 'reloadStart' }).state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocked at end by a write', make: () => {
        const started = send(API.createState(), { type: 'reloadStart' });
        return emptyWithForeignWrite(started.state);
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    // Start-only blockers: the blocker is gone by the time Settings settles, so
    // these fail if the start eligibility captured in the ticket is skipped.
    { row: '19 Reload success E blocker only at start (New dialog canceled)', make: () => {
        const opened = send(API.createState(), { type: 'new' });
        const started = send(opened.state, { type: 'reloadStart' });
        const canceled = send(started.state, { type: 'templateCancel', dialogId: started.state.dialog.id });
        assert.equal(canceled.state.dialog, null, 'the New prompt closes before Settings settles');
        assert.deepEqual(requests(canceled.effects), [], 'cancel sends nothing');
        return canceled.state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    { row: '19 Reload success E blocker only at start (held Latest settles)', make: () => {
        const held = send(API.createState(), { type: 'loadLatest' });
        const started = send(held.state, { type: 'reloadStart' });
        const failed = send(started.state, { type: 'latestError', requestId: started.state.pendingEmptyRead.requestId, targetKey: null });
        assert.equal(failed.state.pendingEmptyRead, null, 'the held Latest settles before Settings replies');
        return failed.state;
      },
      act: (s: any) => reloadAct(s, [P1], selectionFor('profile-1', 'Work profile', 'sel-1')),
      changes: { reloadPending: false, picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['cacheRefresh not-applied'] },
    // The five deliberately inert rows have no state, effect or message change.
    { row: '21 Settings reload late C/I', make: () => send(openClean(), { type: 'reloadStart' }).state,
      act: (s: any) => ({ type: 'reloadLate', requestId: s.reload.pending.requestId, targetKey: s.currentKey }),
      changes: {}, tokens: [] },
    { row: '37 Comparison late D/Q', make: () => withNotice('D', 'Q'),
      act: (s: any) => ({ type: 'compareLate', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: {}, tokens: [] },
    { row: '41 Load latest late C/I', make: () => send(openClean(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestLate', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: {}, tokens: [] },
    { row: '42 Server restart C/I', make: () => openClean(), act: () => ({ type: 'serverRestart' }), changes: {}, tokens: [] },
    { row: '43 Target deleted elsewhere D/R', make: () => withNotice('D', 'R'), act: () => ({ type: 'targetDeleted' }), changes: {}, tokens: [] },
    // 22 Save success
    { row: '22 Save success C/I', make: () => send(openClean(), { type: 'save' }).state,
      act: (s: any) => ({ type: 'saveSuccess', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey,
        profile: { ...P1.profile, name: 'Server' }, revision: 'rev-2' }),
      changes: { label: 'Server', base: { profile: { ...P1.profile, name: 'Server' }, revision: 'rev-2' }, draft: { ...P1.profile, name: 'Server' },
        baseRevision: 'rev-2', draftName: 'Server', lastMessage: 'SAVED', pendingWrite: null, pendingWriteTicket: null,
        picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] },
      tokens: ['writeSettled Save success', 'message SAVED owner=record-1'] },
    // 23 Save conflict
    { row: '23 Save conflict D/I', make: () => send(dirtyState(), { type: 'save' }).state,
      act: (s: any) => ({ type: 'saveConflict', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey }),
      changes: (b: any) => ({ pendingWrite: null, pendingWriteTicket: null, pendingRead: 'Comparison', pendingReadTicket: postReadTicket('req-2', 'Comparison', 'record-1', 1, b.decision + 1), lastMessage: 'SAVE_CONFLICT', decision: b.decision + 1,
        attempted: { target: { profile: P1.profile, revision: 'rev-1' }, selection: selectionFor('profile-1', 'Work profile', 'sel-1'), draft: { ...P1.profile, name: 'Draft A' } },
        notice: { kind: 'Q', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'CHECKING' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'Q', staged: false, current: true }] }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    // 24 Save error definite
    { row: '24 Save error D/I definite', make: () => send(dirtyState(), { type: 'save' }).state,
      act: (s: any) => ({ type: 'saveError', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey,
        status: 400, code: 'INVALID_JSON', localized: 'Bad request.' }),
      changes: { pendingWrite: null, pendingWriteTicket: null, lastMessage: null },
      tokens: ['message null owner=record-1 code=INVALID_JSON'] },
    // 25 Save late
    { row: '25 Save late C/I', make: () => send(openClean(), { type: 'save' }).state,
      act: (s: any) => ({ type: 'saveLate', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey,
        profile: { ...P1.profile, name: 'Late' }, revision: 'rev-2' }),
      changes: { label: 'Late', base: { profile: { ...P1.profile, name: 'Late' }, revision: 'rev-2' }, draft: { ...P1.profile, name: 'Late' },
        baseRevision: 'rev-2', draftName: 'Late', lastMessage: 'SAVED', pendingWrite: null, pendingWriteTicket: null,
        picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] },
      tokens: ['writeSettled Save success', 'message SAVED owner=record-1'] },
    // 26 Activate success
    { row: '26 Activate success C/I', make: () => send(openClean(), { type: 'activate' }).state,
      act: (s: any) => ({ type: 'activateSuccess', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey, activeRevision: 'sel-new' }),
      changes: { pendingWrite: null, pendingWriteTicket: null, lastMessage: 'ACTIVE',
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-new' } },
      tokens: ['writeSettled Activate success', 'refreshSelection', 'message ACTIVE owner=record-1'] },
    // 27 Activate conflict
    { row: '27 Activate conflict C/I', make: () => send(openClean(), { type: 'activate' }).state,
      act: (s: any) => ({ type: 'activateConflict', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey }),
      changes: (b: any) => ({ pendingWrite: null, pendingWriteTicket: null, pendingRead: 'Comparison', pendingReadTicket: postReadTicket('req-2', 'Comparison', 'record-1', 1, b.decision + 1), lastMessage: 'ACTIVATE_REJECTED', decision: b.decision + 1,
        attempted: { target: { profile: P1.profile, revision: 'rev-1' }, selection: selectionFor('profile-1', 'Work profile', 'sel-1'), draft: P1.profile },
        notice: { kind: 'Q', operation: 'Activate', resultId: 'ACTIVATE_REJECTED', targetPresent: false, statusId: 'CHECKING' } ,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'Q', staged: false, current: true }] }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    // 28 Activate error definite
    { row: '28 Activate error C/I definite', make: () => send(openClean(), { type: 'activate' }).state,
      act: (s: any) => ({ type: 'activateError', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey,
        status: 400, code: 'INVALID_JSON', localized: 'Bad activate.' }),
      changes: { pendingWrite: null, pendingWriteTicket: null, lastMessage: null }, tokens: ['message null owner=record-1 code=INVALID_JSON'] },
    // 29 Activate late
    { row: '29 Activate late C/I', make: () => send(openClean(), { type: 'activate' }).state,
      act: (s: any) => ({ type: 'activateLate', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey, activeRevision: 'sel-late' }),
      changes: { pendingWrite: null, pendingWriteTicket: null, lastMessage: 'ACTIVE',
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-late' } },
      tokens: ['writeSettled Activate success', 'refreshSelection', 'message ACTIVE owner=record-1'] },
    // 30 Delete success
    { row: '30 Delete success C/I', make: () => {
      const press = send(openClean(), { type: 'delete' });
      return send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id }).state;
    }, act: (s: any) => ({ type: 'deleteSuccess', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey, ok: true }),
      changes: (b: any) => ({ baseState: 'E', profileId: null, label: null, staged: false, dirty: false, base: null, draft: null, baseRevision: null, draftName: null,
        decision: 0, pendingWrite: null, pendingWriteTicket: null, lastMessage: null, notice: null, records: [], picker: [],
        selection: { known: false, activeId: null, activeLabel: null, revision: null }, pendingTemplate: 'initial',
        pendingTemplateTicket: postTemplateTicket('req-2', 1, {}) }),
      tokens: ['writeSettled Delete success', 'message DELETED owner=record-1 label=Work profile detached wrapper=TARGET_RESULT', 'request Template POST /api/profiles/new {"name":"New profile"} target=null', 'focus picker null', 'refreshSelection'] },
    // 31 Delete conflict
    { row: '31 Delete conflict C/I', make: () => {
      const press = send(openClean(), { type: 'delete' });
      return send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id }).state;
    }, act: (s: any) => ({ type: 'deleteConflict', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey }),
      changes: (b: any) => ({ pendingWrite: null, pendingWriteTicket: null, pendingRead: 'Comparison', pendingReadTicket: postReadTicket('req-2', 'Comparison', 'record-1', 1, b.decision + 1), lastMessage: 'DELETE_CONFLICT', decision: b.decision + 1,
        attempted: { target: { profile: P1.profile, revision: 'rev-1' }, selection: selectionFor('profile-1', 'Work profile', 'sel-1'), draft: P1.profile },
        notice: { kind: 'Q', operation: 'Delete', resultId: 'DELETE_CONFLICT', targetPresent: false, statusId: 'CHECKING' } ,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'Q', staged: false, current: true }] }),
      tokens: ['request StateRead GET /api/state?lang=en null target=record-1', 'message CHECKING'] },
    // 32 Delete error definite
    { row: '32 Delete error C/I definite', make: () => {
      const press = send(openClean(), { type: 'delete' });
      return send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id }).state;
    }, act: (s: any) => ({ type: 'deleteError', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey,
        status: 400, code: 'INVALID_JSON', localized: 'Bad delete.' }),
      changes: { pendingWrite: null, pendingWriteTicket: null, lastMessage: null }, tokens: ['message null owner=record-1 code=INVALID_JSON'] },
    // 33 Delete late
    { row: '33 Delete late C/I', make: () => {
      const press = send(openClean(), { type: 'delete' });
      return send(press.state, { type: 'deleteConfirm', dialogId: dialogOf(press.effects).id }).state;
    }, act: (s: any) => ({ type: 'deleteLate', requestId: s.pendingWrite.requestId, targetKey: s.pendingWrite.recordKey, ok: true }),
      changes: (b: any) => ({ baseState: 'E', profileId: null, label: null, staged: false, dirty: false, base: null, draft: null, baseRevision: null, draftName: null,
        decision: 0, pendingWrite: null, pendingWriteTicket: null, lastMessage: null, notice: null, records: [], picker: [],
        selection: { known: false, activeId: null, activeLabel: null, revision: null }, pendingTemplate: 'initial',
        pendingTemplateTicket: postTemplateTicket('req-2', 1, {}) }),
      tokens: ['writeSettled Delete success', 'message DELETED owner=record-1 label=Work profile detached wrapper=TARGET_RESULT', 'request Template POST /api/profiles/new {"name":"New profile"} target=null', 'focus picker null', 'refreshSelection'] },
    // 34 Comparison success
    { row: '34 Compare success D/Q present', make: () => {
      const state = withNotice('D', 'Q');
      return state;
    }, act: (s: any) => ({ type: 'compareSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Server', 'rev-2')], selection: selectionFor('profile-1', 'Server', 'sel-2') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        inspected: { target: { present: true, profile: pair('profile-1', 'Server', 'rev-2').profile, revision: 'rev-2', label: 'Server' },
          selection: selectionFor('profile-1', 'Server', 'sel-2'), selectionLabel: 'Server', readLabel: 'Server' },
        notice: { kind: 'R', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: true, statusId: 'REVIEW_READY' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'R', staged: false, current: true }] }),
      tokens: ['message REVIEW_READY', 'focus loadLatest record-1'] },
    { row: '34 Compare success D/Q absent', make: () => withNotice('D', 'Q'),
      act: (s: any) => ({ type: 'compareSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [], selection: selectionFor(null, null, 'sel-none') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        inspected: { target: { present: false, profile: null, revision: null, label: 'Work profile' },
          selection: selectionFor(null, null, 'sel-none'), selectionLabel: 'No active profile', readLabel: 'Work profile' },
        notice: { kind: 'G', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'GONE_HINT' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'G', staged: false, current: true }] }),
      tokens: ['message GONE_HINT', 'focus notice record-1'] },
    { row: '34 Compare success N/Q absent', make: () => withNotice('N', 'Q'),
      act: (s: any) => ({ type: 'compareSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [], selection: selectionFor(null, null, 'sel-none') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        inspected: { target: { present: false, profile: null, revision: null, label: 'New draft' },
          selection: selectionFor(null, null, 'sel-none'), selectionLabel: 'No active profile', readLabel: 'New draft' },
        notice: { kind: 'R', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'STAGED_ABSENT' } ,
        records: [{ profileId: 'profile-new', baseState: 'N', dirty: false, notice: 'R', staged: true, current: true }] }),
      tokens: ['message STAGED_ABSENT', 'focus loadLatest record-1'] },
    // 35/36 Comparison failure
    { row: '35 Compare conflict D/Q', make: () => withNotice('D', 'Q'),
      act: (s: any) => ({ type: 'compareConflict', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        notice: { kind: 'F', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'CHECK_FAILED' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'F', staged: false, current: true }] }),
      tokens: ['message CHECK_FAILED'] },
    { row: '36 Compare error D/Q', make: () => withNotice('D', 'Q'),
      act: (s: any) => ({ type: 'compareError', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        notice: { kind: 'F', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'CHECK_FAILED' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'F', staged: false, current: true }] }),
      tokens: ['message CHECK_FAILED'] },
    // 38 Latest success
    { row: '38 Latest success E', make: () => send(API.createState(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingEmptyRead.requestId, targetKey: null,
        profiles: [P1], selection: selectionFor('profile-1', 'Work profile', 'sel-1') }),
      changes: { baseState: 'C', profileId: 'profile-1', label: 'Work profile', base: { profile: P1.profile, revision: 'rev-1' }, draft: P1.profile, baseRevision: 'rev-1', draftName: 'Work profile',
        notice: { kind: 'I', operation: null, resultId: null, targetPresent: false, statusId: null },
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-1' },
        pendingEmptyRead: false, pendingEmptyReadTicket: null, pendingRead: null, pendingReadTicket: null, decision: 2, lastMessage: 'LATEST',
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true }],
        picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }] },
      tokens: ['focus heading record-1', 'refillDraft', 'message LATEST owner=record-1'] },
    { row: '38 Latest success N/I absent', make: () => send(newState(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [], selection: selectionFor(null, null, 'sel-none') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null, lastMessage: 'LATEST', notice: { kind: 'I', operation: null, resultId: null, targetPresent: false, statusId: null },
        selection: { known: true, activeId: null, activeLabel: null, revision: 'sel-none' } }),
      tokens: ['message LATEST', 'refreshSelection', 'focus heading record-1'] },
    { row: '38 Latest success C/I same proof', make: () => send(openClean(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [P1], selection: selectionFor('profile-1', 'Work profile', 'sel-2') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null, lastMessage: 'LATEST', selection: { known: true, activeId: 'profile-1', activeLabel: 'Work profile', revision: 'sel-2' } }),
      tokens: ['message LATEST', 'refreshSelection', 'focus heading record-1'] },
    { row: '38 Latest success C/I changed', make: () => send(openClean(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Changed', 'rev-2')], selection: selectionFor('profile-1', 'Changed', 'sel-2') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null, base: { profile: pair('profile-1', 'Changed', 'rev-2').profile, revision: 'rev-2' },
        draft: pair('profile-1', 'Changed', 'rev-2').profile, baseRevision: 'rev-2', draftName: 'Changed', label: 'Changed', lastMessage: 'LATEST',
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Changed', revision: 'sel-2' },
        picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] }),
      tokens: ['message LATEST', 'refillDraft', 'refreshSelection', 'adoptStart', 'focus heading record-1'] },
    { row: '38 Latest success D/I changed', make: () => send(dirtyState(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Server', 'rev-2')], selection: selectionFor('profile-1', 'Server', 'sel-2') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        inspected: { target: { present: true, profile: pair('profile-1', 'Server', 'rev-2').profile, revision: 'rev-2', label: 'Server' },
          selection: selectionFor('profile-1', 'Server', 'sel-2'), selectionLabel: 'Server', readLabel: 'Server' },
        picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }],
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'R', staged: false, current: true }],
        notice: { kind: 'R', operation: 'Save', resultId: null, targetPresent: true, statusId: 'REVIEW_READY' } }),
      tokens: ['message REVIEW_READY', 'focus loadLatest record-1'] },
    { row: '38 Latest success D/R matching', make: () => send(withNotice('D', 'R'), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Server', 'rev-2')], selection: selectionFor('profile-1', 'Server', 'sel-2') }),
      changes: (b: any) => ({ pendingRead: null, pendingReadTicket: null, picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }], notice: { ...b.notice, statusId: 'REVIEW_READY' },
        dialog: { operation: 'DiscardLatest', messageId: 'DISCARD_LATEST', messageId2: null, selectionLabel: null,
          captured: {
            inspected: { target: { present: true, profile: pair('profile-1', 'Server', 'rev-2').profile, revision: 'rev-2', label: 'Server' },
              selection: selectionFor('profile-1', 'Server', 'sel-2'), selectionLabel: 'Server', readLabel: 'Server' },
            selection: selectionFor('profile-1', 'Server', 'sel-2'),
          } } }),
      tokens: ['dialog DiscardLatest DISCARD_LATEST', 'focus dialog record-1'] },
    { row: '38 Latest success D/R changed', make: () => send(withNotice('D', 'R'), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestSuccess', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey,
        profiles: [pair('profile-1', 'Third', 'rev-3')], selection: selectionFor('profile-1', 'Third', 'sel-3') }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        inspected: { target: { present: true, profile: pair('profile-1', 'Third', 'rev-3').profile, revision: 'rev-3', label: 'Third' },
          selection: selectionFor('profile-1', 'Third', 'sel-3'), selectionLabel: 'Third', readLabel: 'Third' },
        picker: [{ id: 'profile-1', revision: 'rev-3', staged: false }],
        notice: { kind: 'R', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: true, statusId: 'REVIEW_READY' } }),
      tokens: ['message REVIEW_READY', 'focus loadLatest record-1'] },
    // 39/40 Latest failure
    { row: '39 Latest conflict D/Q', make: () => send(withNotice('D', 'Q'), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestConflict', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        notice: { kind: 'F', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'CHECK_FAILED' } ,
        records: [{ profileId: 'profile-1', baseState: 'D', dirty: true, notice: 'F', staged: false, current: true }] }),
      tokens: ['message CHECK_FAILED'] },
    { row: '40 Latest error D/G', make: () => send(withNotice('D', 'G'), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestError', requestId: s.pendingReads[s.currentKey].requestId, targetKey: s.currentKey }),
      changes: (b: any) => ({ decision: b.decision + 1, pendingRead: null, pendingReadTicket: null,
        notice: { kind: 'G', operation: 'Save', resultId: 'SAVE_CONFLICT', targetPresent: false, statusId: 'GONE_HINT' } }),
      tokens: ['message CHECK_FAILED'] },
    { row: '40 Latest error E/I', make: () => send(API.createState(), { type: 'loadLatest' }).state,
      act: (s: any) => ({ type: 'latestError', requestId: s.pendingEmptyRead.requestId, targetKey: null }),
      changes: { pendingEmptyRead: false, pendingEmptyReadTicket: null }, tokens: ['message CHECK_FAILED'] },
    // 44 Reviewed action
    { row: '44 Reviewed Save C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'reviewedAction', action: 'Save' }),
      changes: (b: any) => ({ pendingWrite: 'Save', pendingWriteTicket: postWriteTicket('req-3', 'Save', 'record-1', {
        source: 'reviewed',
        body: { schemaVersion: 2, id: 'profile-1', name: 'Work profile', departments: {}, blocked: [], expectedRevision: 'rev-2' },
        path: '/api/profiles', method: 'POST',
      }) }),
      tokens: ['request Save POST /api/profiles {"schemaVersion":2,"id":"profile-1","name":"Work profile","departments":{},"blocked":[],"expectedRevision":"rev-2"} target=record-1', 'message SENDING owner=record-1 sending'] },
    { row: '44 Reviewed Activate C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'reviewedAction', action: 'Activate' }),
      changes: (b: any) => ({ pendingWrite: 'Activate', pendingWriteTicket: postWriteTicket('req-3', 'Activate', 'record-1', {
        source: 'reviewed',
        body: { id: 'profile-1', expectedRevision: 'rev-2', expectedActiveRevision: 'sel-2' },
        path: '/api/active', method: 'POST',
      }), base: { profile: pair('profile-1', 'Server copy', 'rev-2').profile, revision: 'rev-2' },
        draft: pair('profile-1', 'Server copy', 'rev-2').profile, baseRevision: 'rev-2', draftName: 'Server copy', label: 'Server copy' }),
      tokens: ['refillDraft', 'request Activate POST /api/active {"id":"profile-1","expectedRevision":"rev-2","expectedActiveRevision":"sel-2"} target=record-1', 'message SENDING owner=record-1 sending'] },
    { row: '44 Reviewed Delete C/K', make: () => withNotice('C', 'K'), act: () => ({ type: 'reviewedAction', action: 'Delete' }),
      changes: { dialog: { operation: 'Delete', messageId: 'DELETE_CONFIRM', messageId2: 'DELETE_SELECTION', selectionLabel: 'Server copy',
        captured: {
          sentBase: { profile: pair('profile-1', 'Server copy', 'rev-2').profile, revision: 'rev-2' },
          sentSelection: selectionFor('profile-1', 'Server copy', 'sel-2'),
          sentDraft: P1.profile,
        } } },
      tokens: ['dialog Delete DELETE_CONFIRM DELETE_SELECTION Server copy'] },
    { row: '44 Reviewed action C/Q', make: () => withNotice('C', 'Q'), act: () => ({ type: 'reviewedAction', action: 'Save' }), changes: {}, tokens: ['message CHECKING'] },
    // 45 Latest discard confirm
    { row: '45 Latest discard confirm D/R', make: () => latestDialog(withNotice('D', 'R')),
      act: (s: any) => ({ type: 'latestDiscardConfirm', dialogId: s.dialog.id }),
      changes: (b: any) => ({ baseState: 'C', base: { profile: pair('profile-1', 'Server', 'rev-2').profile, revision: 'rev-2' },
        draft: pair('profile-1', 'Server', 'rev-2').profile, baseRevision: 'rev-2', draftName: 'Server', label: 'Server', dirty: false,
        selection: { known: true, activeId: 'profile-1', activeLabel: 'Server', revision: 'sel-2' },
        notice: { kind: 'I', operation: null, resultId: null, targetPresent: false, statusId: null },
        inspected: null, attempted: null,
        dialog: null, decision: b.decision + 1, lastMessage: 'LATEST',
        picker: [{ id: 'profile-1', revision: 'rev-2', staged: false }] ,
        records: [{ profileId: 'profile-1', baseState: 'C', dirty: false, notice: 'I', staged: false, current: true }] }),
      tokens: ['closeDialog', 'message LATEST', 'refillDraft', 'refreshSelection', 'adoptStart', 'focus heading record-1'] },
    // 46 Latest discard cancel
    { row: '46 Latest discard cancel', make: () => latestDialog(withNotice('D', 'R')),
      act: (s: any) => ({ type: 'latestDiscardCancel', dialogId: s.dialog.id }),
      changes: { dialog: null }, tokens: ['closeDialog', 'focus loadLatest record-1'] },
    // 47/48 Template confirm/cancel
    { row: '47 Template confirm C', make: () => send(openClean(), { type: 'new' }).state,
      act: (s: any) => ({ type: 'templateConfirm', dialogId: s.dialog.id, name: 'Cell draft' }),
      changes: (b: any) => ({ dialog: null, pendingTemplate: 'new', pendingTemplateTicket: postTemplateTicket('req-1', 1, {
        key: 'record-1', decision: 2, source: 'new', name: 'Cell draft',
      }) }),
      tokens: ['closeDialog', 'request Template POST /api/profiles/new {"name":"Cell draft"} target=record-1'] },
    { row: '48 Template cancel C', make: () => send(openClean(), { type: 'new' }).state,
      act: (s: any) => ({ type: 'templateCancel', dialogId: s.dialog.id }), changes: { dialog: null }, tokens: ['closeDialog'] },
    // 49 Template success
    { row: '49 Template success C', make: () => stagedPending(),
      act: (s: any) => ({ type: 'templateSuccess', requestId: s.pendingTemplate.requestId, targetKey: s.pendingTemplate.key,
        profile: profile('profile-cell', 'Cell draft') }),
      changes: { profileId: 'profile-cell', label: 'Cell draft', staged: true, base: null, draft: profile('profile-cell', 'Cell draft'), baseState: 'N', baseRevision: null, draftName: 'Cell draft',
        dirty: false, pendingTemplate: null, pendingTemplateTicket: null, lastMessage: 'STAGED',
        records: [{ profileId: 'profile-cell', baseState: 'N', dirty: false, notice: 'I', staged: true, current: true }],
        picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }, { id: 'profile-cell', revision: null, staged: true }] },
      tokens: ['closeFormModals', 'focus heading record-2', 'message STAGED owner=record-2'] },
    // 50 Template error
    { row: '50 Template error C', make: () => stagedPending(),
      act: (s: any) => ({ type: 'templateError', requestId: s.pendingTemplate.requestId, targetKey: s.pendingTemplate.key, status: 400 }),
      changes: { pendingTemplate: null, pendingTemplateTicket: null, lastMessage: 'STAGE_FAILED' },
      tokens: ['message STAGE_FAILED owner=record-1 label=Work profile detached wrapper=TARGET_RESULT'] },
    // 51 Template late
    { row: '51 Template late C', make: () => stagedPending(),
      act: (s: any) => ({ type: 'templateLate', requestId: s.pendingTemplate.requestId, targetKey: s.pendingTemplate.key,
        profile: profile('profile-cell', 'Cell draft') }),
      changes: { profileId: 'profile-cell', label: 'Cell draft', staged: true, base: null, draft: profile('profile-cell', 'Cell draft'), baseState: 'N', baseRevision: null, draftName: 'Cell draft',
        dirty: false, pendingTemplate: null, pendingTemplateTicket: null, lastMessage: 'STAGED',
        records: [{ profileId: 'profile-cell', baseState: 'N', dirty: false, notice: 'I', staged: true, current: true }],
        picker: [{ id: 'profile-1', revision: 'rev-1', staged: false }, { id: 'profile-cell', revision: null, staged: true }] },
      tokens: ['closeFormModals', 'focus heading record-2', 'message STAGED owner=record-2'] },
    // App-owned events
    { row: 'App authLost', make: () => send(withNotice('D', 'R'), { type: 'discardPress' }).state,
      act: () => ({ type: 'authLost' }),
      changes: { authLost: true, dialog: null },
      tokens: ['closeDialog', 'authLost'] },
    { row: 'App authResume', make: () => run(send(openClean(), { type: 'authLost' }).state, { type: 'authResume' }),
      act: () => ({ type: 'authResume' }), changes: {}, tokens: [] },
    { row: 'App setLanguage', make: () => openClean(), act: () => ({ type: 'setLanguage', language: 'th' }),
      changes: { language: 'th' }, tokens: [] },
  ];

  const failures: string[] = [];
  for (const cell of cells) {
    const before = cell.make();
    const beforeSummary = summary(before);
    const event = cell.act(before);
    const result = send(before, event);
    const label = cell.row;
    const actualSummary = summary(result.state);
    const expected = typeof cell.changes === 'function'
      ? { ...beforeSummary, ...cell.changes(beforeSummary) }
      : { ...beforeSummary, ...cell.changes };
    try {
      assert.deepEqual(actualSummary, expected, `${label}: exact state`);
    } catch (error: any) {
      failures.push(`${label} state: ${error.message.split('\n').slice(0, 30).join(' | ')}`);
    }
    try {
      assert.deepEqual(effectTokens(result.effects), cell.tokens, `${label}: exact effects`);
    } catch (error: any) {
      failures.push(`${label} effects: ${error.message.split('\n').slice(0, 30).join(' | ')}`);
    }

    // Focus effects compare in full: the owned key, the view generation and
    // the record decision at emit time. A wrong record key (or generation or
    // decision) is a mismatch even when the target name is right.
    try {
      for (const effect of result.effects) {
        if (!effect || effect.type !== 'focus') continue;
        assert.equal(effect.key, result.state.currentKey, `${label}: focus key owns the current record`);
        assert.equal(effect.generation, result.state.viewGeneration, `${label}: focus generation`);
        if (effect.key) {
          assert.ok(result.state.records[effect.key], `${label}: focus key names a record`);
          assert.equal(effect.decision, result.state.records[effect.key].decision, `${label}: focus decision`);
        } else {
          assert.equal(effect.decision, null, `${label}: picker focus owns no record decision`);
        }
      }
      for (const effect of result.effects) {
        if (!effect || effect.type !== 'closeDialog') continue;
        assert.equal(typeof effect.dialogId, 'string', `${label}: closeDialog carries its ticket`);
        assert.ok(effect.dialogId, `${label}: closeDialog ticket is not empty`);
        assert.ok(before.dialog, `${label}: closeDialog has an open ticket to close`);
        assert.equal(effect.dialogId, before.dialog.id, `${label}: closeDialog names the exact open ticket`);
      }
      for (const effect of result.effects) {
        if (!effect || effect.type !== 'cancelRead') continue;
        assert.equal(typeof effect.requestId, 'string', `${label}: cancelRead carries its ticket`);
        assert.ok(effect.requestId, `${label}: cancelRead ticket is not empty`);
      }
    } catch (error: any) {
      failures.push(`${label} focus: ${error.message.split('\n').slice(0, 10).join(' | ')}`);
    }

    // Dialog effects are the dialog ticket itself, so the effect and the state
    // must agree in full (including the captured proofs).
    try {
      for (const effect of result.effects) {
        if (!effect || effect.type !== 'dialog') continue;
        assert.ok(effect.dialog && typeof effect.dialog.id === 'string' && effect.dialog.id);
        assert.deepEqual(plain(effect.dialog), result.state.dialog, `${label}: dialog effect is the stored ticket`);
      }
    } catch (error: any) {
      failures.push(`${label} dialog: ${error.message.split('\n').slice(0, 10).join(' | ')}`);
    }

    // Message effects compare in full: the id and parameters select the text,
    // and the owner key, label, detached marker and wrapper are explicit.
    try {
      for (const effect of result.effects) {
        if (!effect || effect.type !== 'message') continue;
        if (effect.id) {
          assert.equal(
            effect.text,
            API.message(result.state.language, effect.id, effect.params || {}),
            `${label}: message text for ${effect.id}`,
          );
        } else {
          assert.equal(typeof effect.text, 'string', `${label}: localized failure text`);
        }
      }
    } catch (error: any) {
      failures.push(`${label} message: ${error.message.split('\n').slice(0, 10).join(' | ')}`);
    }

    // Every request effect carries the ticket the state owns for it.
    try {
      const requests = result.effects.filter((effect: any) => effect && effect.type === 'request');
      for (const request of requests) {
        const owned = request.operation === 'Reload'
          ? (result.state.reload.pending && result.state.reload.pending.requestId)
          : request.operation === 'Template'
            ? (result.state.pendingTemplate && result.state.pendingTemplate.requestId)
            : request.operation === 'StateRead'
              ? ((result.state.pendingEmptyRead && result.state.pendingEmptyRead.requestId)
                || Object.keys(result.state.pendingReads || {})
                  .map((key: string) => result.state.pendingReads[key].requestId)
                  .find((id: string) => id === request.requestId))
              : (result.state.pendingWrite && result.state.pendingWrite.requestId);
        assert.equal(owned, request.requestId, `${label}: request ticket ${request.operation}`);
      }
    } catch (error: any) {
      failures.push(`${label} ticket: ${error.message.split('\n').slice(0, 10).join(' | ')}`);
    }
  }
  assert.deepEqual(failures, [], `T13 cell mismatches:\n${failures.join('\n')}`);
});

test('Amendment Q1: a staged collision offers reviewed Save only and discards locally', () => {
  let state = openClean();
  state = addPickerEntries(state, [P1], selectionFor(P1.profile.id, P1.profile.name, 'sel-1'));
  const newPress = send(state, { type: 'new' });
  const dialog = dialogOf(newPress.effects);
  const confirmed = send(newPress.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Collision' });
  const template = requestOf(confirmed.effects, 'Template');
  state = run(confirmed.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: template.targetKey,
    profile: profile('profile-new', 'Collision'),
  });
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-new', 'Existing', 'rev-x')],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  assert.equal(view(compared.state).notice.kind, 'R');
  const kept = send(compared.state, { type: 'keep' });
  assert.equal(view(kept.state).notice.kind, 'K');
  assert.equal(view(kept.state).status.canReviewSave, true);
  assert.equal(view(kept.state).status.canReviewDelete, false, 'N has no reviewed Delete');
  assert.equal(view(kept.state).notice.actions.reviewDelete, false);

  const reviewedDelete = send(kept.state, { type: 'reviewedAction', action: 'Delete' });
  assert.deepEqual(reviewedDelete.effects, [], 'N reviewed Delete has no control');
  const ordinary = send(kept.state, { type: 'delete' });
  assert.deepEqual(messageIds(ordinary.effects), ['REVIEW_FIRST']);
  assert.equal(requests(ordinary.effects).length, 0);
  const discard = send(kept.state, { type: 'discardPress' });
  assert.equal(dialogOf(discard.effects).operation, 'Discard');
  const reviewedSave = send(kept.state, { type: 'reviewedAction', action: 'Save' });
  assert.equal(requestOf(reviewedSave.effects, 'Save').body.expectedRevision, 'rev-x');
});

test('Amendment Q2: confirmed collision adoption clears staged status and installs the pair', () => {
  let state = openClean();
  state = addPickerEntries(state, [P1], selectionFor(P1.profile.id, P1.profile.name, 'sel-1'));
  const newPress = send(state, { type: 'new' });
  const dialog = dialogOf(newPress.effects);
  const confirmed = send(newPress.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Collision' });
  const template = requestOf(confirmed.effects, 'Template');
  state = run(confirmed.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: template.targetKey,
    profile: profile('profile-new', 'Collision'),
  });
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const present = pair('profile-new', 'Existing', 'rev-x');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [present],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  const kept = send(compared.state, { type: 'keep' });
  const latest = send(kept.state, { type: 'loadLatest' });
  const latestRead = requestOf(latest.effects, 'StateRead');
  const matching = send(latest.state, {
    type: 'latestSuccess',
    requestId: latestRead.requestId,
    targetKey: latestRead.targetKey,
    profiles: [present],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  const discard = view(matching.state).dialog;
  assert.ok(discard, 'the matching follow-up opens DISCARD_LATEST');
  const adopted = send(matching.state, { type: 'latestDiscardConfirm', dialogId: discard.id });
  assert.equal(view(adopted.state).baseState, 'C');
  assert.equal(view(adopted.state).staged, false, 'staged status cleared');
  assert.equal(view(adopted.state).profileId, 'profile-new');
  assert.equal(view(adopted.state).base.revision, 'rev-x');
  assert.equal(view(adopted.state).draft.name, 'Existing');
  const picker = view(adopted.state).picker.find((entry: any) => entry.id === 'profile-new');
  assert.equal(picker.revision, 'rev-x');
  assert.equal(picker.staged, false);
  const next = send(adopted.state, { type: 'save' });
  assert.equal(requestOf(next.effects, 'Save').body.expectedRevision, 'rev-x');
});

test('Amendment Q3: Keep and Back are BUSY with a dialog; Edit closes it', () => {
  const state = withNotice('D', 'R');
  const press = send(state, { type: 'discardPress' });
  const dialog = dialogOf(press.effects);
  const kept = send(press.state, { type: 'keep' });
  assert.deepEqual(messageIds(kept.effects), ['BUSY']);
  assert.equal(view(kept.state).dialog.id, dialog.id, 'the ticket is intact');
  assert.equal(view(kept.state).notice.kind, 'R');
  const back = send(press.state, { type: 'back' });
  assert.deepEqual(messageIds(back.effects), ['BUSY']);
  assert.equal(view(back.state).dialog.id, dialog.id);
  const edited = send(press.state, { type: 'edit', draft: { ...P1.profile, name: 'Edited' } });
  const close = edited.effects.find((effect: any) => effect.type === 'closeDialog');
  assert.equal(close.dialogId, dialog.id);
  assert.equal(view(edited.state).dialog, null);
  const stale = send(edited.state, { type: 'discardConfirm', dialogId: dialog.id });
  assert.deepEqual(messageIds(stale.effects), ['ACTION_CHANGED']);
});

test('Amendment Q4: unreadable errors use the status and Delete needs ok:true', () => {
  const cases: Array<{ status: number; code: string; expected: 'definite' | 'ambiguous' }> = [
    { status: 403, code: '', expected: 'definite' },
    { status: 409, code: '', expected: 'definite' },
    { status: 503, code: '', expected: 'ambiguous' },
  ];
  for (const row of cases) {
    const saved = send(dirtyState(), { type: 'save' });
    const write = requestOf(saved.effects, 'Save');
    const failed = send(saved.state, {
      type: 'saveError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: row.status,
      code: row.code,
      malformed: true,
    });
    const label = `${row.status} unreadable`;
    if (row.expected === 'definite') {
      assert.equal(view(failed.state).notice.kind, 'I', label);
      assert.equal(requests(failed.effects).length, 0, label);
    } else {
      assert.equal(view(failed.state).notice.kind, 'Q', label);
      assert.equal(view(failed.state).notice.resultId, 'UNKNOWN_SAVE', label);
      requestOf(failed.effects, 'StateRead');
    }
  }

  for (const okValue of [undefined, false]) {
    const press = send(openClean(), { type: 'delete' });
    const dialog = dialogOf(press.effects);
    const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
    const write = requestOf(confirmed.effects, 'Delete');
    const reply = {
      ok: okValue,
    };
    assert.equal(API.validateDeleteSuccess(reply).valid, false, `ok=${String(okValue)} is not a success`);
    const result = send(confirmed.state, {
      type: 'deleteError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status: 200,
    });
    assert.equal(view(result.state).profileId, P1.profile.id, `ok=${String(okValue)} keeps the record`);
    assert.equal(view(result.state).notice.kind, 'Q');
    assert.equal(view(result.state).notice.resultId, 'UNKNOWN_DELETE');
  }

  const press = send(openClean(), { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirmed.effects, 'Delete');
  const removed = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(removed.state).profileId, null);
});

test('Item 295: Delete result codes are definite and a partial delete reads what remains', () => {
  const deleteFailure = (status: number, code: string) => {
    const press = send(openClean(), { type: 'delete' });
    const dialog = dialogOf(press.effects);
    const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
    const write = requestOf(confirmed.effects, 'Delete');
    return send(confirmed.state, {
      type: 'deleteError',
      requestId: write.requestId,
      targetKey: write.targetKey,
      status,
      code,
      localized: code === 'PROFILE_DELETE_FAILED' || code === 'PROFILE_DELETE_REFUSED'
        ? {
          en: 'The profile was not deleted and nothing was removed. Reload the profile list and try again.',
          th: 'ยังไม่ได้ลบโปรไฟล์ และไม่มีข้อมูลใดถูกลบ โหลดรายการโปรไฟล์ใหม่แล้วลองอีกครั้ง',
        }
        : undefined,
    });
  };

  for (const code of ['PROFILE_DELETE_REFUSED', 'PROFILE_DELETE_FAILED']) {
    const refused = deleteFailure(500, code);
    const shown = view(refused.state);
    assert.equal(shown.notice.resultId, null, `${code}: no unknown result`);
    assert.equal(shown.notice.kind, 'I', `${code}: no comparison`);
    assert.equal(shown.profileId, P1.profile.id, `${code}: the record stays`);
    assert.equal(shown.lastMessage.text,
      'The profile was not deleted and nothing was removed. Reload the profile list and try again.',
      `${code}: definite refusal text`);
    assert.equal(requests(refused.effects).length, 0, `${code}: no read after a refusal`);
  }

  const partial = deleteFailure(500, 'PROFILE_DELETE_PARTIAL');
  assert.notEqual(view(partial.state).notice.resultId, 'UNKNOWN_DELETE');
  assert.deepEqual(messageIds(partial.effects), ['DELETE_PARTIAL_CHECKING']);
  const read = requestOf(partial.effects, 'StateRead');
  assert.equal(read.purpose, 'deletePartial');
  const stillThere = send(partial.state, {
    type: 'deletePartialRead',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(view(stillThere.state).lastMessage.id, 'DELETE_PARTIAL_PROFILE_REMAINS');
  assert.match(view(stillThere.state).lastMessage.text, /still in the saved list/);
  assert.deepEqual(messageIds(stillThere.effects), ['DELETE_PARTIAL_PROFILE_REMAINS']);

  const selectionRemoved = send(partial.state, {
    type: 'deletePartialRead',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [P1],
    selection: selectionFor(null, null, 'sel-2'),
    valid: true,
  });
  assert.equal(view(selectionRemoved.state).lastMessage.id, 'DELETE_PARTIAL_PROFILE_REMAINS');
  assert.match(view(selectionRemoved.state).lastMessage.text, /still in the saved list/);
  assert.doesNotMatch(view(selectionRemoved.state).lastMessage.text, /active selection|selection was removed/);

  const selectionUnknown = send(partial.state, {
    type: 'deletePartialRead',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [P1],
    selection: { known: false, activeId: null, activeLabel: null, revision: null },
    valid: true,
  });
  assert.equal(view(selectionUnknown.state).lastMessage.id, 'DELETE_PARTIAL_READ_FAILED');
  assert.match(view(selectionUnknown.state).lastMessage.text, /could not be checked/i);

  const readFailed = send(partial.state, {
    type: 'deletePartialRead',
    requestId: read.requestId,
    targetKey: read.targetKey,
    valid: false,
  });
  assert.equal(view(readFailed.state).lastMessage.id, 'DELETE_PARTIAL_READ_FAILED');
  assert.doesNotMatch(view(readFailed.state).lastMessage.text, /unknown/i);

  const absentWithUnknownSelection = send(partial.state, {
    type: 'deletePartialRead',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: { known: false, activeId: null, activeLabel: null, revision: null },
    valid: true,
  });
  assert.equal(view(absentWithUnknownSelection.state).lastMessage.id, 'DELETE_PARTIAL_READ_FAILED');
  assert.match(view(absentWithUnknownSelection.state).lastMessage.text, /could not be checked/i);

  // A real ambiguous failure is still unknown.
  const ambiguous = deleteFailure(500, 'INTERNAL_ERROR');
  assert.equal(view(ambiguous.state).notice.kind, 'Q');
  assert.equal(view(ambiguous.state).notice.resultId, 'UNKNOWN_DELETE');
});

test('Amendment Q5: saved Delete confirmations show the captured selection line', () => {
  const press = send(openClean(), { type: 'delete' });
  const dialog = dialogOf(press.effects);
  assert.equal(dialog.messageId, 'DELETE_CONFIRM');
  assert.equal(dialog.messageId2, 'DELETE_SELECTION');
  assert.equal(dialog.selectionLabel, 'Work profile');
  assert.equal(dialog.selectionText, 'Active profile: Work profile');

  const none = send(openClean(P1, selectionFor(null, null, 'sel-none')), { type: 'delete' });
  assert.equal(dialogOf(none.effects).selectionLabel, 'No active profile');

  const unknown = send(openClean(P1, { known: false, activeId: null, activeLabel: null, revision: null }), { type: 'delete' });
  assert.deepEqual(messageIds(unknown.effects), ['SELECTION_UNKNOWN']);
  assert.equal(view(unknown.state).dialog, null, 'unknown selection opens no dialog');

  const staged = send(newState(), { type: 'delete' });
  const stagedDialog = dialogOf(staged.effects);
  assert.equal(stagedDialog.operation, 'DiscardNew');
  assert.equal(stagedDialog.messageId2, null, 'local staged Delete has no second line');

  const reviewed = send(withNotice('C', 'K'), { type: 'reviewedAction', action: 'Delete' });
  const reviewedDialog = dialogOf(reviewed.effects);
  assert.equal(reviewedDialog.messageId2, 'DELETE_SELECTION');
  assert.equal(reviewedDialog.selectionLabel, 'Server copy');
});

test('High: the section 6 validator accepts a real /api/state fixture response', async () => {
  const dir = await createSuiteTempDir('orca-editor-state-');
  const store = new Store(dir);
  await store.init();
  let server: Server | null = null;
  try {
    server = createServerV2(store, { publicDir: path.resolve('public') });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const jsonHeaders = { 'content-type': 'application/json' };

    const setup = await fetch(`${base}/api/setup`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ password: 'fixture-password-283' }),
    });
    assert.equal(setup.status, 200);
    const cookie = (setup.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);

    const draft = defaultProfile('Fixture profile', {});
    const save = await fetch(`${base}/api/profiles`, {
      method: 'POST',
      headers: { ...jsonHeaders, cookie },
      body: JSON.stringify({ ...draft, expectedRevision: PROFILE_CREATE_REVISION }),
    });
    assert.equal(save.status, 200);
    const saved = await save.json() as any;
    const firstState = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
    assert.equal(firstState.active, null, 'a fresh save does not move the selection');
    const activate = await fetch(`${base}/api/active`, {
      method: 'POST',
      headers: { ...jsonHeaders, cookie },
      body: JSON.stringify({
        id: saved.profile.id,
        expectedRevision: saved.revision,
        expectedActiveRevision: firstState.activeRevision,
      }),
    });
    assert.equal(activate.status, 200);
    const stateResponse = await fetch(`${base}/api/state`, { headers: { cookie } });
    assert.equal(stateResponse.status, 200);
    const wire = await stateResponse.json() as any;

    // The route publishes flat projected profiles with `revision` beside them.
    assert.equal(Array.isArray(wire.profiles), true);
    assert.equal(wire.profiles.length, 1);
    assert.equal(wire.profiles[0].id, saved.profile.id);
    assert.equal(typeof wire.profiles[0].revision, 'string');
    assert.equal(Object.prototype.hasOwnProperty.call(wire.profiles[0], 'profile'), false);
    assert.equal(wire.active.id, saved.profile.id);
    assert.equal(typeof wire.activeRevision, 'string');

    const validated = API.validateStateRead(wire);
    assert.equal(validated.valid, true);
    assert.equal(validated.profiles.length, 1);
    assert.equal(validated.profiles[0].id, saved.profile.id);
    assert.equal(validated.profiles[0].revision, wire.profiles[0].revision);
    assert.equal(validated.profiles[0].profile.name, 'Fixture profile');
    assert.equal(validated.profiles[0].profile.revision, undefined);
    assert.equal(validated.selection.known, true);
    assert.equal(validated.selection.activeId, saved.profile.id);
    assert.equal(validated.selection.revision, wire.activeRevision);
    assert.equal(validated.selection.activeLabel, 'Fixture profile');

    // The reducer consumes the adapter's normalized result and opens the
    // active saved profile as Clean.
    const start = send(API.createState(), { type: 'reloadStart' });
    const request = requestOf(start.effects, 'Reload');
    const opened = send(start.state, {
      type: 'reloadSuccess',
      requestId: request.requestId,
      targetKey: null,
      profiles: validated.profiles,
      selection: validated.selection,
    });
    assert.equal(view(opened.state).baseState, 'C');
    assert.equal(view(opened.state).profileId, saved.profile.id);
    assert.equal(view(opened.state).base.revision, wire.profiles[0].revision);
    assert.equal(view(opened.state).selection.revision, wire.activeRevision);

    // An explicit active selection is required: the old normalized-only shape
    // cannot smuggle a Known selection into a raw read.
    const noActive = API.validateStateRead({ profiles: [], activeId: 'A', activeRevision: 's' });
    assert.equal(noActive.valid, true);
    assert.equal(noActive.selection.known, false);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('High: the other four section 6 validators accept real route reply bodies', async () => {
  const dir = await createSuiteTempDir('orca-editor-state-wire-');
  const store = new Store(dir);
  await store.init();
  let server: Server | null = null;
  try {
    server = createServerV2(store, { publicDir: path.resolve('public') });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const jsonHeaders = { 'content-type': 'application/json' };
    const setup = await fetch(`${base}/api/setup`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ password: 'fixture-password-283' }),
    });
    assert.equal(setup.status, 200);
    const cookie = (setup.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
    const auth = { ...jsonHeaders, cookie };
    const getState = async (): Promise<any> => {
      const response = await fetch(`${base}/api/state`, { headers: { cookie } });
      assert.equal(response.status, 200);
      return response.json() as Promise<any>;
    };

    // An empty saved list with nothing active is valid and keeps a known empty
    // selection (explicit `active: null` plus the selection revision).
    const emptyWire = await getState();
    assert.deepEqual(emptyWire.profiles, []);
    assert.equal(emptyWire.active, null);
    assert.equal(typeof emptyWire.activeRevision, 'string');
    const emptyRead = API.validateStateRead(emptyWire);
    assert.equal(emptyRead.valid, true);
    assert.deepEqual(plain(emptyRead.profiles), []);
    assert.equal(emptyRead.selection.known, true);
    assert.equal(emptyRead.selection.activeId, null);
    assert.equal(emptyRead.selection.revision, emptyWire.activeRevision);

    // Template reply: {profile} in the projected shape with a fresh id.
    const templateResponse = await fetch(`${base}/api/profiles/new`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Fixture draft' }),
    });
    assert.equal(templateResponse.status, 200);
    const templateWire = await templateResponse.json() as any;
    assert.equal(Object.prototype.hasOwnProperty.call(templateWire, 'profile'), true);
    const template = API.validateTemplateSuccess(templateWire, []);
    assert.equal(template.valid, true);
    assert.equal(typeof template.profile.id, 'string');
    assert.equal(template.profile.schemaVersion, 2);
    assert.equal(
      API.validateTemplateSuccess(templateWire, [template.profile.id]).valid,
      false,
      'a reused template id is refused',
    );

    // Save reply: {profile, revision} for the sent target.
    const saveResponse = await fetch(`${base}/api/profiles`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        ...template.profile,
        name: 'Fixture saved',
        expectedRevision: PROFILE_CREATE_REVISION,
      }),
    });
    assert.equal(saveResponse.status, 200);
    const saveWire = await saveResponse.json() as any;
    assert.equal(Array.isArray(saveWire.profile.blocked), true);
    assert.equal(typeof saveWire.revision, 'string');
    const saved = API.validateSaveSuccess(saveWire, saveWire.profile.id);
    assert.equal(saved.valid, true);
    assert.equal(saved.revision, saveWire.revision);
    assert.equal(
      API.validateSaveSuccess(saveWire, 'another-target').valid,
      false,
      'a different returned id is refused',
    );

    // Activate reply: {ok, activeRevision}; the target comes from the request.
    const beforeActive = await getState();
    // A real nonempty saved list with nothing active goes through the validator.
    assert.equal(beforeActive.profiles.length, 1);
    assert.equal(beforeActive.profiles[0].id, saved.profile.id);
    assert.equal(beforeActive.active, null);
    const noneActive = API.validateStateRead(beforeActive);
    assert.equal(noneActive.valid, true);
    assert.equal(noneActive.profiles.length, 1);
    assert.equal(noneActive.profiles[0].id, saved.profile.id);
    assert.equal(typeof noneActive.profiles[0].revision, 'string');
    assert.equal(noneActive.profiles[0].profile.name, 'Fixture saved');
    assert.equal(noneActive.selection.known, true);
    assert.equal(noneActive.selection.activeId, null);
    assert.equal(noneActive.selection.revision, beforeActive.activeRevision);
    const activateResponse = await fetch(`${base}/api/active`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        id: saved.profile.id,
        expectedRevision: saved.revision,
        expectedActiveRevision: beforeActive.activeRevision,
      }),
    });
    assert.equal(activateResponse.status, 200);
    const activateWire = await activateResponse.json() as any;
    const activated = API.validateActivateSuccess(activateWire);
    assert.equal(activated.valid, true);
    assert.equal(typeof activated.activeRevision, 'string');
    assert.equal(API.validateActivateSuccess({ ok: true }).valid, false, 'a proof is required');

    // The state read with a saved active profile carries both proofs.
    const activeWire = await getState();
    assert.equal(activeWire.active.id, saved.profile.id);
    const activeRead = API.validateStateRead(activeWire);
    assert.equal(activeRead.valid, true);
    assert.equal(activeRead.selection.known, true);
    assert.equal(activeRead.selection.activeId, saved.profile.id);
    assert.equal(activeRead.selection.revision, activeWire.activeRevision);
    assert.equal(typeof activeRead.profiles[0].revision, 'string');

    // Delete reply: {ok:true} only.
    const deleteResponse = await fetch(`${base}/api/profiles/${encodeURIComponent(saved.profile.id)}`, {
      method: 'DELETE',
      headers: auth,
      body: JSON.stringify({
        expectedRevision: saved.revision,
        expectedActiveRevision: activeWire.activeRevision,
      }),
    });
    assert.equal(deleteResponse.status, 200);
    const deleteWire = await deleteResponse.json() as any;
    assert.deepEqual(deleteWire, { ok: true });
    assert.equal(API.validateDeleteSuccess(deleteWire).valid, true);
    assert.equal(API.validateDeleteSuccess({}).valid, false, 'a missing ok is not a success');
    assert.equal(API.validateDeleteSuccess({ ok: 'true' }).valid, false);

    // Empty again, with the same known-empty selection contract.
    const afterWire = await getState();
    assert.deepEqual(afterWire.profiles, []);
    assert.equal(afterWire.active, null);
    assert.equal(API.validateStateRead(afterWire).selection.known, true);
    assert.equal(API.validateStateRead(afterWire).selection.activeId, null);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('G2 re-review round 2 Medium: a removal fallback reopens the known active profile and retained drafts', () => {
  const P3 = pair('profile-3', 'Third profile', 'rev-c');
  // [B, C, A] with A active; open C and delete it. The fallback opens A, not
  // the first saved entry.
  let state = openClean(P2, selectionFor(P1.profile.id, P1.profile.name, 'sel-1'));
  state = addPickerEntries(state, [P1, P2, P3], selectionFor(P1.profile.id, P1.profile.name, 'sel-1'));
  state = run(state, {
    type: 'switchBack',
    profileId: P3.profile.id,
    profile: P3.profile,
    revision: P3.revision,
  });
  assert.equal(view(state).profileId, P3.profile.id);
  let press = send(state, { type: 'delete' });
  let dialog = dialogOf(press.effects);
  let confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  let write = requestOf(confirmed.effects, 'Delete');
  const removedC = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(removedC.state).profileId, P1.profile.id, 'the known active profile opens');
  assert.equal(view(removedC.state).base.revision, P1.revision);
  assert.equal(view(removedC.state).selection.activeId, P1.profile.id, 'the selection is untouched');

  // Dirty A retained off screen; open B and delete B. The fallback reopens the
  // retained dirty A instead of creating a second clean record for its id.
  state = dirtyState();
  const away = send(state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  });
  assert.equal(view(away.state).profileId, P2.profile.id);
  assert.equal(view(away.state).records.filter((record: any) => record.profileId === P1.profile.id).length, 1);
  press = send(away.state, { type: 'delete' });
  dialog = dialogOf(press.effects);
  confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  write = requestOf(confirmed.effects, 'Delete');
  const removedB = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(removedB.state).profileId, P1.profile.id, 'the retained A reopens');
  assert.equal(view(removedB.state).dirty, true, 'its draft is still dirty');
  assert.equal(view(removedB.state).draft.name, 'Draft A');
  assert.equal(
    view(removedB.state).records.filter((record: any) => record.profileId === P1.profile.id).length,
    1,
    'one record per profile id',
  );
});

test('G2 re-review round 2 Medium: discarding a staged collision keeps the saved picker entry', () => {
  const collision = pair('profile-new', 'Saved collision', 'rev-c');
  let state = newState();
  const reload = send(state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  state = run(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: view(reload.state).key,
    profiles: [collision],
    selection: { known: false, activeId: null, activeLabel: null, revision: null },
  });
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const compared = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [collision],
    selection: { known: false, activeId: null, activeLabel: null, revision: null },
  });
  assert.equal(view(compared.state).notice.kind, 'R', 'a colliding N first shows the comparison');
  const press = send(compared.state, { type: 'discardPress' });
  const dialog = dialogOf(press.effects);
  const discarded = send(press.state, { type: 'discardConfirm', dialogId: dialog.id });
  assert.equal(requests(discarded.effects).length, 0, 'no HTTP Delete and no new template');
  assert.equal(view(discarded.state).baseState, 'C', 'the saved collision opens');
  assert.equal(view(discarded.state).profileId, 'profile-new');
  assert.equal(view(discarded.state).base.revision, 'rev-c');
  assert.equal(
    view(discarded.state).picker.some((entry: any) => entry.id === 'profile-new' && entry.staged === false),
    true,
    'the saved picker entry survives the staged discard',
  );
  assert.deepEqual(messageIds(discarded.effects), ['DISCARDED']);
});

test('G2 part 1 round 4 (Medium): switching from E closes the E-owned dialog', () => {
  // Row 19 keeps E while the New prompt is open. Selecting the refreshed saved
  // entry is a switch, and a switch invalidates the dialog even when E owns it.
  const opened = send(API.createState(), { type: 'new' });
  const dialog = dialogOf(opened.effects);
  const started = send(opened.state, { type: 'reloadStart' });
  const reload = requestOf(started.effects, 'Reload');
  const settled = send(started.state, {
    type: 'reloadSuccess',
    requestId: reload.requestId,
    targetKey: reload.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(settled.state).baseState, 'E', 'row 19 keeps E while the prompt is open');
  assert.equal(view(settled.state).dialog.operation, 'Template');
  assert.equal(
    view(settled.state).picker.filter((entry: any) => !entry.staged).length,
    1,
    'the refreshed saved entry is selectable',
  );

  const switched = send(settled.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(switched.state).baseState, 'C');
  assert.equal(view(switched.state).profileId, P1.profile.id);
  assert.equal(switched.state.dialog, null, 'the E-owned dialog closes on switch');
  const close = switched.effects.filter((effect: any) => effect.type === 'closeDialog');
  assert.equal(close.length, 1, 'the switch emits one dialog close');
  assert.equal(close[0].dialogId, dialog.id, 'the close names the E-owned ticket');

  const staleCancel = send(switched.state, { type: 'templateCancel', dialogId: dialog.id });
  assert.deepEqual(staleCancel.effects, [], 'the old ticket cancel is silently inert');
  assert.deepEqual(messageIds(staleCancel.effects), []);
  const save = send(switched.state, { type: 'save' });
  assert.equal(requestOf(save.effects, 'Save').body.expectedRevision, P1.revision, 'the opened editor accepts actions');
});

test('G2 part 1 round 4 (Medium): one removal path keeps a saved entry from a newer list', () => {
  // Accept Latest proving A absent, then accept a Settings list that recreates
  // the same id at a newer revision. Confirming Discard must remove only the
  // Gone record and leave the freshly validated saved entry alone.
  let state = openClean();
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const gone = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(gone.state).notice.kind, 'G');

  const reload = send(gone.state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  const refreshed = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: reloadRequest.targetKey,
    profiles: [pair('profile-1', 'Recreated', 'rev-2')],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(refreshed.state).notice.kind, 'G', 'Settings does not adopt over the Gone record');
  assert.equal(
    view(refreshed.state).picker.find((entry: any) => entry.id === 'profile-1').revision,
    'rev-2',
    'the newer saved entry is in the picker',
  );

  const press = send(refreshed.state, { type: 'discardPress' });
  const dialog = dialogOf(press.effects);
  const discarded = send(press.state, { type: 'discardConfirm', dialogId: dialog.id });
  assert.deepEqual(requests(discarded.effects), [], 'no template request replaces the live saved entry');
  assert.equal(view(discarded.state).profileId, 'profile-1');
  assert.equal(view(discarded.state).baseState, 'C');
  assert.equal(view(discarded.state).base.revision, 'rev-2', 'the recreated revision is the displayed base');
  assert.equal(
    view(discarded.state).picker.filter((entry: any) => entry.id === 'profile-1' && !entry.staged).length,
    1,
    'the validated saved entry survives',
  );
  assert.deepEqual(messageIds(discarded.effects), ['DISCARDED']);
});

test('G2 part 1 round 4 (Medium): the fallback never opens a retained id missing from the list', () => {
  // Retain dirty A off screen, refresh to a list that only has B while the
  // selection is still A, then delete B. The fallback uses the saved list, so
  // it requests the draft template instead of opening retained A; A's draft
  // stays retained and reachable from the picker.
  let state = dirtyState();
  state = send(state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  }).state;
  const reload = send(state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  const refreshed = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: reloadRequest.targetKey,
    profiles: [P2],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
  });
  assert.equal(view(refreshed.state).profileId, P2.profile.id);
  assert.equal(view(refreshed.state).selection.activeId, P1.profile.id, 'the selection still names the unlisted A');
  assert.ok(
    view(refreshed.state).picker.some((entry: any) => entry.id === P1.profile.id && entry.revision === null),
    'the retained draft is reachable in the picker',
  );

  let press = send(refreshed.state, { type: 'delete' });
  let dialog = dialogOf(press.effects);
  let confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  let write = requestOf(confirmed.effects, 'Delete');
  const removed = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(removed.state).baseState, 'E', 'the unlisted retained A is not opened');
  assert.equal(view(removed.state).profileId, null);
  const template = requestOf(removed.effects, 'Template');
  assert.equal(template.path, '/api/profiles/new');
  const retainedKey = Object.keys(removed.state.records)
    .find((key: string) => removed.state.records[key].profileId === P1.profile.id);
  assert.ok(retainedKey, 'the retained record key exists');
  const retainedRecord = removed.state.records[retainedKey as string];
  assert.ok(retainedRecord, 'the retained dirty record is still in memory');
  assert.equal(retainedRecord.dirty, true);
  assert.equal(retainedRecord.draft.name, 'Draft A');
  assert.ok(
    view(removed.state).picker.some((entry: any) => entry.id === P1.profile.id && entry.revision === null),
    'the retained draft remains reachable',
  );

  const staged = send(removed.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: template.targetKey,
    profile: profile('profile-new', 'New draft'),
  });
  const reopened = send(staged.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(reopened.state).profileId, P1.profile.id, 'the picker entry reopens the retained draft');
  assert.equal(view(reopened.state).baseState, 'D');
  assert.equal(view(reopened.state).draft.name, 'Draft A');
});

test('G2 part 2 (Medium): Delete success removes the target whatever its revision and never reopens it', () => {
  // Reviewer row 30: open A at a1, keep B listed, reject the first Delete,
  // compare A at a2, refresh Settings to A a2 and B while the editor still
  // displays a1, Keep, then confirm a reviewed Delete. The successful Delete
  // removes A a2 from the picker even though the record was based on a1, so the
  // fallback opens B instead of resurrecting the deleted A.
  let state = addPickerEntries(openClean(), [P1, P2], selectionFor('profile-1', 'Work profile', 'sel-1'));
  let press = send(state, { type: 'delete' });
  let dialog = dialogOf(press.effects);
  let confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  let write = requestOf(confirmed.effects, 'Delete');
  const conflict = send(confirmed.state, {
    type: 'deleteConflict',
    requestId: write.requestId,
    targetKey: write.targetKey,
  });
  const read = requestOf(conflict.effects, 'StateRead');
  const compared = send(conflict.state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Work profile', 'rev-2'), P2],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  assert.equal(view(compared.state).notice.kind, 'R');
  const kept = send(compared.state, { type: 'keep' });
  assert.equal(view(kept.state).notice.kind, 'K');

  const reload = send(kept.state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  const refreshed = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: reloadRequest.targetKey,
    profiles: [pair('profile-1', 'Work profile', 'rev-2'), P2],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  assert.equal(view(refreshed.state).base.revision, 'rev-1', 'the editor still displays a1');
  assert.equal(
    view(refreshed.state).picker.find((entry: any) => entry.id === 'profile-1').revision,
    'rev-2',
    'the newer list is in the picker',
  );

  const reviewed = send(refreshed.state, { type: 'reviewedAction', action: 'Delete' });
  const reviewedDialog = dialogOf(reviewed.effects);
  const deleting = send(reviewed.state, { type: 'deleteConfirm', dialogId: reviewedDialog.id });
  const reviewedWrite = requestOf(deleting.effects, 'Delete');
  const settled = send(deleting.state, {
    type: 'deleteSuccess',
    requestId: reviewedWrite.requestId,
    targetKey: reviewedWrite.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).profileId, P2.profile.id, 'B opens, not the deleted A');
  assert.equal(view(settled.state).base.revision, P2.revision);
  assert.deepEqual(
    view(settled.state).picker.filter((entry: any) => entry.id === 'profile-1'),
    [],
    'the deleted id is gone whatever its picker revision',
  );
  assert.ok(view(settled.state).picker.some((entry: any) => entry.id === 'profile-2' && entry.revision === P2.revision));
});

test('G2 part 2 (Low): removing a retained draft leaves no revisionless dead picker entry', () => {
  // Edit A, switch to B, refresh to a list that only contains B, reopen A from
  // its revisionless retained entry and settle a successful Delete. Both the
  // record and its dead picker row must be gone.
  let state = dirtyState();
  state = send(state, {
    type: 'switchBack',
    profileId: P2.profile.id,
    profile: P2.profile,
    revision: P2.revision,
  }).state;
  const reload = send(state, { type: 'reloadStart' });
  const reloadRequest = requestOf(reload.effects, 'Reload');
  const refreshed = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: reloadRequest.targetKey,
    profiles: [P2],
    selection: selectionFor(P2.profile.id, P2.profile.name, 'sel-b'),
  });
  assert.ok(
    view(refreshed.state).picker.some((entry: any) => entry.id === P1.profile.id && entry.revision === null),
    'the retained draft is reachable through a revisionless entry',
  );

  const reopened = send(refreshed.state, {
    type: 'switchBack',
    profileId: P1.profile.id,
    profile: P1.profile,
    revision: P1.revision,
  });
  assert.equal(view(reopened.state).profileId, P1.profile.id);
  assert.equal(view(reopened.state).baseState, 'D');
  const press = send(reopened.state, { type: 'delete' });
  const dialog = dialogOf(press.effects);
  const confirmed = send(press.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirmed.effects, 'Delete');
  const settled = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.equal(view(settled.state).profileId, P2.profile.id, 'the remaining saved profile opens');
  assert.deepEqual(
    view(settled.state).picker.filter((entry: any) => entry.id === P1.profile.id),
    [],
    'no dead revisionless entry survives the record removal',
  );
});

test('G2 part 1 round 4 (Medium): the reducer trusts normalized read members and selection', () => {
  // An adapter-normalized member is installed as received; the projected-profile
  // validator belongs to the adapter boundary, not a second reducer pass.
  const normalized = {
    id: 'profile-1',
    label: 'Adapter member',
    revision: 'rev-x',
    profile: { schemaVersion: 1, id: 'profile-1', name: 'Adapter member', departments: {}, blocked: [] },
  };
  const start = send(API.createState(), { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const opened = send(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: null,
    profiles: [normalized],
    selection: { known: true, activeId: 'profile-1', activeLabel: 'Adapter member', revision: 'sel-x' },
  });
  assert.equal(view(opened.state).baseState, 'C');
  assert.equal(view(opened.state).profileId, 'profile-1');
  assert.equal(view(opened.state).base.revision, 'rev-x');
  assert.equal(view(opened.state).selection.activeId, 'profile-1');
  assert.equal(view(opened.state).selection.revision, 'sel-x');

  // Picker Open is raw ingress and still refuses the same incomplete profile.
  const raw = send(API.createState(), {
    type: 'switchBack',
    profileId: 'profile-1',
    profile: { schemaVersion: 1, id: 'profile-1', name: 'Raw', departments: {}, blocked: [] },
    revision: 'rev-x',
  });
  assert.equal(view(raw.state).baseState, 'E');
  assert.deepEqual(raw.effects, []);
});

test('G2 re-review round 2 Medium: every reply family requires an explicit target key', () => {
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const missingTarget = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    profile: { ...P1.profile, name: 'No owner' },
    revision: 'rev-2',
  });
  assert.deepEqual(missingTarget.effects, [], 'a missing target key is not ownership');
  assert.equal(missingTarget.state.pendingWrite.operation, 'Save', 'the write stays pending');

  const latest = send(dirtyState(), { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const missingLatest = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    profiles: [pair('profile-1', 'Server', 'rev-2')],
    selection: selectionFor('profile-1', 'Server', 'sel-2'),
  });
  assert.deepEqual(missingLatest.effects, []);
  assert.ok(missingLatest.state.pendingReads[view(missingLatest.state).key], 'the read stays pending');

  const clean = openClean();
  const newPress = send(clean, { type: 'new' });
  const newDialog = dialogOf(newPress.effects);
  const confirmed = send(newPress.state, { type: 'templateConfirm', dialogId: newDialog.id, name: 'Name' });
  const template = requestOf(confirmed.effects, 'Template');
  const missingTemplate = send(confirmed.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    profile: profile('profile-new', 'Name'),
  });
  assert.deepEqual(missingTemplate.effects, []);
  assert.ok(missingTemplate.state.pendingTemplate, 'the template stays pending');

  const reload = send(openClean(), { type: 'reloadStart' });
  const reloadWrite = requestOf(reload.effects, 'Reload');
  const missingReload = send(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadWrite.requestId,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-2'),
  });
  assert.deepEqual(missingReload.effects, []);
  assert.ok(missingReload.state.reload.pending, 'the reload stays pending');
});

test('G2 re-review round 2 Medium: the reducer trusts the section 6 validation boundary', () => {
  // Section 6 forbids the adapter from emitting this payload; the reducer must
  // not run a second validation pass that a future adapter would duplicate.
  const state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const settled = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, schemaVersion: 1, name: 'Adapter-normalized' },
    revision: 'rev-2',
  });
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.equal(view(settled.state).draft.name, 'Adapter-normalized');
  assert.deepEqual(messageIds(settled.effects), ['SAVED']);

  // A fresh comparison ticket keeps no old inspection or origin flags.
  const conflictState = withNotice('D', 'Q');
  const ticket = conflictState.pendingReads[view(conflictState).key];
  assert.equal(ticket.operation, 'Comparison');
  assert.equal('originInspected' in ticket, false);
  assert.equal('startedFromRK' in ticket, false);
});

test('G2 re-review round 2 Medium: N LATEST focuses the heading and E LATEST focuses once', () => {
  let state = newState();
  const latest = send(state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const absent = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(absent.state).baseState, 'N');
  assert.equal(view(absent.state).notice.kind, 'I');
  assert.equal(view(absent.state).lastMessage.id, 'LATEST');
  const focuses = absent.effects.filter((effect: any) => effect.type === 'focus');
  assert.equal(focuses.length, 1);
  assert.equal(focuses[0].target, 'heading');
  assert.equal(focuses[0].key, view(absent.state).key);

  const empty = API.createState();
  const emptyLatest = send(empty, { type: 'loadLatest' });
  const emptyRead = requestOf(emptyLatest.effects, 'StateRead');
  const opened = send(emptyLatest.state, {
    type: 'latestSuccess',
    requestId: emptyRead.requestId,
    targetKey: emptyRead.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(opened.state).baseState, 'C');
  const openedFocuses = opened.effects.filter((effect: any) => effect.type === 'focus');
  assert.equal(openedFocuses.length, 1, 'no duplicate focus with a null key');
  assert.equal(openedFocuses[0].target, 'heading');
  assert.equal(openedFocuses[0].key, view(opened.state).key);
});

test('G2 re-review round 2 Medium: an empty Latest read blocks an eligible Settings adoption', () => {
  let state = API.createState();
  const latest = send(state, { type: 'loadLatest' });
  const editorRead = requestOf(latest.effects, 'StateRead');
  state = latest.state;
  assert.ok(state.pendingEmptyRead);

  const reload = send(state, { type: 'reloadStart' });
  const reloadWrite = requestOf(reload.effects, 'Reload');
  assert.equal(
    reload.state.reload.pending.eligible,
    false,
    'a pending editor read makes Settings ineligible',
  );
  state = run(reload.state, {
    type: 'reloadSuccess',
    requestId: reloadWrite.requestId,
    targetKey: null,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(state).baseState, 'E', 'Settings did not open over the held editor read');
  assert.ok(state.pendingEmptyRead, 'the editor read still owns its ticket');

  const original = send(state, {
    type: 'latestSuccess',
    requestId: editorRead.requestId,
    targetKey: editorRead.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(original.state).baseState, 'C', 'the original Latest reply still has an effect');
});

test('G2 re-review round 2 Low: every on-screen result owns the last action message', () => {
  // Save, then accept a same-proof Latest on the owner.
  let state = dirtyState();
  const saved = send(state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const savedOk = send(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Saved' },
    revision: 'rev-2',
  });
  assert.equal(view(savedOk.state).lastMessage.id, 'SAVED');
  const latest = send(savedOk.state, { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const latestOk = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: read.targetKey,
    profiles: [pair('profile-1', 'Saved', 'rev-2')],
    selection: selectionFor('profile-1', 'Saved', 'sel-2'),
  });
  assert.equal(view(latestOk.state).lastMessage.id, 'LATEST');

  // Staging owns STAGED on the staged record.
  const staged = newState();
  assert.equal(view(staged).lastMessage.id, 'STAGED');

  // A confirmed discard that restores the base owns DISCARDED.
  const discarded = send(dirtyState(), { type: 'discardPress' });
  const dialog = dialogOf(discarded.effects);
  const restored = send(discarded.state, { type: 'discardConfirm', dialogId: dialog.id });
  assert.equal(view(restored.state).lastMessage.id, 'DISCARDED');
});

test('G2 re-review round 2 Low: write dispatch and settlement advance the cache generation', () => {
  const state = dirtyState();
  const reload = send(state, { type: 'reloadStart' });
  const reloadWrite = requestOf(reload.effects, 'Reload');
  const generationAtStart = reload.state.cacheGeneration;
  const saved = send(reload.state, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  assert.equal(saved.state.cacheGeneration, generationAtStart + 1, 'dispatch advances the cache');
  const lateReload = run(saved.state, {
    type: 'reloadSuccess',
    requestId: reloadWrite.requestId,
    targetKey: reloadWrite.targetKey,
    profiles: [pair('profile-1', 'Newer cache', 'rev-9')],
    selection: selectionFor('profile-1', 'Newer cache', 'sel-9'),
  });
  assert.equal(view(lateReload).base.revision, 'rev-1', 'the older reload cannot replace the editor');
  const settled = run(saved.state, {
    type: 'saveSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    profile: { ...P1.profile, name: 'Settled' },
    revision: 'rev-2',
  });
  assert.equal(settled.cacheGeneration, saved.state.cacheGeneration + 1, 'settlement advances the cache');
});

test('Amendment F8: the adapter validators are pure and use the published wire shape', () => {
  const valid = profile('profile-a', 'A');
  assert.equal(API.isProjectedProfile(valid), true);
  assert.equal(API.isProjectedProfile({ ...valid, schemaVersion: 1 }), false);
  assert.equal(API.isProjectedProfile({ ...valid, id: '' }), false);
  assert.equal(API.isProjectedProfile({ ...valid, departments: null }), false);
  assert.equal(API.isProjectedProfile({ ...valid, blocked: null }), false);

  // src/routes.ts:3310-3324 publishes a flat projected profile with `revision`
  // beside it, then `active` and `activeRevision` at the top level.
  const read = API.validateStateRead({
    profiles: [{ ...valid, revision: 'rev-a' }],
    active: { ...valid, revision: 'rev-a' },
    activeRevision: 'sel-a',
  });
  assert.equal(read.valid, true);
  assert.deepEqual(plain(read.profiles[0]), {
    id: 'profile-a',
    label: 'A',
    profile: valid,
    revision: 'rev-a',
    staged: false,
  });
  assert.equal(read.selection.known, true);
  assert.equal(read.selection.activeId, 'profile-a');
  assert.equal(read.selection.activeLabel, 'A');
  assert.equal(read.selection.revision, 'sel-a');
  const none = API.validateStateRead({
    profiles: [{ ...valid, revision: 'rev-a' }],
    active: null,
    activeRevision: 'sel-none',
  });
  assert.equal(none.selection.known, true);
  assert.equal(none.selection.activeId, null);
  const noProof = API.validateStateRead({
    profiles: [{ ...valid, revision: 'rev-a' }],
    active: { ...valid, revision: 'rev-a' },
  });
  assert.equal(noProof.valid, true, 'the list is valid');
  assert.equal(noProof.selection.known, false, 'a missing active revision is Unknown');
  const noActiveField = API.validateStateRead({
    profiles: [{ ...valid, revision: 'rev-a' }],
    activeId: 'profile-a',
    activeRevision: 'sel-a',
  });
  assert.equal(noActiveField.valid, true, 'the list is still valid');
  assert.equal(noActiveField.selection.known, false, 'a normalized-only activeId must not become Known');
  const badList = API.validateStateRead({
    profiles: [{ ...valid, revision: '' }],
    active: null,
    activeRevision: 'sel-none',
  });
  assert.equal(badList.valid, false);
  const nestedList = API.validateStateRead({
    profiles: [{ profile: valid, revision: 'rev-a' }],
    active: null,
    activeRevision: 'sel-none',
  });
  assert.equal(nestedList.valid, false, 'the nested pair shape is not the published wire shape');

  assert.equal(API.validateSaveSuccess({ profile: valid, revision: 'rev-b' }, 'profile-a').valid, true);
  assert.equal(API.validateSaveSuccess({ profile: valid, revision: 'rev-b' }, 'profile-b').valid, false);
  assert.equal(API.validateSaveSuccess({ profile: valid, revision: '' }, 'profile-a').valid, false);
  assert.equal(API.validateActivateSuccess({ activeRevision: 'sel-b' }).valid, true);
  assert.equal(API.validateActivateSuccess({ activeRevision: '' }).valid, false);
  assert.equal(API.validateDeleteSuccess({ ok: true }).valid, true);
  assert.equal(API.validateDeleteSuccess({ ok: false }).valid, false);
  assert.equal(API.validateDeleteSuccess({}).valid, false);
  const draft = profile('profile-t', 'T');
  assert.equal(API.validateTemplateSuccess({ profile: draft }, []).valid, true);
  assert.equal(API.validateTemplateSuccess({ profile: draft }, ['profile-t']).valid, false);
  assert.equal(API.validateTemplateSuccess({ profile: { ...draft, schemaVersion: 1 } }, []).valid, false);
});

test('Amendment F9 and T12: invalid 200 payloads take their adapter error paths', () => {
  // A future adapter following section 6 validates first and emits the
  // operation's error event; the reducer never validates the same payload a
  // second time.
  let saved = send(dirtyState(), { type: 'save' });
  let write = requestOf(saved.effects, 'Save');
  assert.equal(API.validateSaveSuccess({ profile: { ...P1.profile, schemaVersion: 1 }, revision: 'rev-2' }, P1.profile.id).valid, false);
  const badSave = send(saved.state, {
    type: 'saveError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 200,
  });
  assert.equal(view(badSave.state).notice.kind, 'Q');
  assert.equal(view(badSave.state).notice.resultId, 'UNKNOWN_SAVE');

  const activated = send(openClean(), { type: 'activate' });
  write = requestOf(activated.effects, 'Activate');
  assert.equal(API.validateActivateSuccess({ activeRevision: 7 }).valid, false);
  const badActivate = send(activated.state, {
    type: 'activateError',
    requestId: write.requestId,
    targetKey: write.targetKey,
    status: 200,
  });
  assert.equal(view(badActivate.state).notice.kind, 'Q');
  assert.equal(view(badActivate.state).notice.resultId, 'UNKNOWN_ACTIVATE');

  const latest = send(dirtyState(), { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  assert.equal(API.validateStateRead({ profiles: [{ ...P1.profile, blocked: null, revision: 'rev-2' }] }).valid, false);
  const badRead = send(latest.state, {
    type: 'latestError',
    requestId: read.requestId,
    targetKey: read.targetKey,
    status: 200,
  });
  assert.equal(view(badRead.state).notice.kind, 'I', 'failed L from I stays I');
  assert.deepEqual(messageIds(badRead.effects), ['CHECK_FAILED']);

  const newPress = send(newState(), { type: 'duplicate' });
  const dialog = dialogOf(newPress.effects);
  const confirmed = send(newPress.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Copy' });
  const template = requestOf(confirmed.effects, 'Template');
  assert.equal(API.validateTemplateSuccess({ profile: { ...P1.profile, schemaVersion: 1 } }, []).valid, false);
  const badTemplate = send(confirmed.state, {
    type: 'templateError',
    requestId: template.requestId,
    targetKey: template.targetKey,
    status: 200,
  });
  assert.deepEqual(messageIds(badTemplate.effects), ['STAGE_FAILED']);
  assert.equal(view(badTemplate.state).baseState, 'N');
});

test('Amendment T8: attempted pairs and the result lead survive F and new Q drops inspection', () => {
  const saved = send(dirtyState(), { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const read = requestOf(conflict.effects, 'StateRead');
  const failed = send(conflict.state, { type: 'compareError', requestId: read.requestId, targetKey: read.targetKey });
  assert.equal(view(failed.state).notice.kind, 'F');
  assert.equal(view(failed.state).notice.resultId, 'SAVE_CONFLICT');
  assert.equal(view(failed.state).notice.attempted.target.revision, 'rev-1');
  assert.equal(view(failed.state).notice.attempted.selection.revision, 'sel-1');

  // A new Q from a reviewed failure drops the earlier inspection.
  const kept = withNotice('D', 'K');
  assert.ok(view(kept).notice.inspected);
  const reviewed = send(kept, { type: 'reviewedAction', action: 'Save' });
  const reviewedWrite = requestOf(reviewed.effects, 'Save');
  const newQ = send(reviewed.state, { type: 'saveConflict', requestId: reviewedWrite.requestId, targetKey: reviewedWrite.targetKey });
  assert.equal(view(newQ.state).notice.kind, 'Q');
  assert.equal(view(newQ.state).notice.inspected, null);
});

test('High finding 1 addendum: reviewed Activate couples the inspected target and returned proof', () => {
  const state = withNotice('C', 'K');
  const reviewed = send(state, { type: 'reviewedAction', action: 'Activate' });
  const write = requestOf(reviewed.effects, 'Activate');
  assert.equal(write.body.id, P1.profile.id);
  assert.equal(write.body.expectedRevision, 'rev-2');
  assert.equal(write.body.expectedActiveRevision, 'sel-2');
  const settled = send(reviewed.state, {
    type: 'activateSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    activeRevision: 'sel-reviewed',
  });
  assert.equal(view(settled.state).selection.activeId, P1.profile.id);
  assert.equal(view(settled.state).selection.revision, 'sel-reviewed');
  assert.equal(view(settled.state).baseState, 'C');
  assert.equal(view(settled.state).base.revision, 'rev-2');
  assert.deepEqual(messageIds(settled.effects), ['ACTIVE']);
});

test('Amendment F2/F4: invalid selection proofs stay Unknown and the original comparison survives Edit', () => {
  // The adapter rejects a known selection without its proof; the reducer trusts
  // the normalized Unknown selection it emits.
  const missingWire = API.validateStateRead({
    profiles: [
      { ...P1.profile, revision: P1.revision },
      { ...P2.profile, revision: P2.revision },
    ],
    active: { id: P2.profile.id, name: P2.profile.name },
  });
  assert.equal(missingWire.valid, true);
  assert.equal(missingWire.selection.known, false, 'no active proof means Unknown');
  const start = send(API.createState(), { type: 'reloadStart' });
  const request = requestOf(start.effects, 'Reload');
  const missingProof = send(start.state, {
    type: 'reloadSuccess',
    requestId: request.requestId,
    targetKey: null,
    profiles: missingWire.profiles,
    selection: missingWire.selection,
  });
  assert.equal(view(missingProof.state).profileId, P1.profile.id, 'Initial opens the first saved target');
  assert.equal(view(missingProof.state).selection.known, false, 'no active id is inferred');

  const raw = send(API.createState(), { type: 'reloadStart' });
  const rawRequest = requestOf(raw.effects, 'Reload');
  // The adapter validates the published wire body once and emits the
  // normalized profiles/selection; it also keeps an explicit active id that is
  // not in the saved list.
  const wire = API.validateStateRead({
    profiles: [{ ...P1.profile, revision: P1.revision }],
    active: { ...P2.profile, revision: 'rev-b' },
    activeRevision: 'sel-b',
  });
  assert.equal(wire.valid, true);
  const rawRead = send(raw.state, {
    type: 'reloadSuccess',
    requestId: rawRequest.requestId,
    targetKey: null,
    profiles: wire.profiles,
    selection: wire.selection,
  });
  assert.equal(view(rawRead.state).selection.known, true, 'a valid active proof is kept');
  assert.equal(view(rawRead.state).selection.activeId, P2.profile.id);
  assert.equal(view(rawRead.state).profileId, P1.profile.id, 'an unlisted active id opens the first saved target');

  // A Q whose ticket is the original comparison survives Edit.
  const dirty = dirtyState();
  const saved = send(dirty, { type: 'save' });
  const write = requestOf(saved.effects, 'Save');
  const conflict = send(saved.state, { type: 'saveConflict', requestId: write.requestId, targetKey: write.targetKey });
  const comparisonRequest = requestOf(conflict.effects, 'StateRead');
  const edited = send(conflict.state, { type: 'edit', draft: { ...P1.profile, name: 'While checking' } });
  assert.equal(view(edited.state).notice.kind, 'Q');
  assert.ok(edited.state.pendingReads[view(edited.state).key], 'the original comparison ticket is retained');
  assert.equal(edited.state.pendingReads[view(edited.state).key].requestId, comparisonRequest.requestId);
});

test('Amendment 2 T2/T9: a held editor read answers CHECKING for every dialog press', () => {
  for (const base of ['N', 'C', 'D'] as const) {
    const source = base === 'N' ? newState() : base === 'C' ? openClean() : dirtyState();
    const held = send(source, { type: 'loadLatest' });
    const read = requestOf(held.effects, 'StateRead');
    const key = view(held.state).key;
    for (const press of ['new', 'duplicate', 'discardPress']) {
      const pressed = send(held.state, { type: press });
      assert.deepEqual(messageIds(pressed.effects), ['CHECKING'], `${base}/${press}`);
      assert.equal(pressed.state.dialog, null, `${base}/${press} opens nothing`);
      assert.deepEqual(requests(pressed.effects), [], `${base}/${press} requests nothing`);
      assert.equal(pressed.state.pendingReads[key].requestId, read.requestId, `${base}/${press} keeps the read`);
    }
    // Load latest again is still available and supersedes the old read.
    const again = send(held.state, { type: 'loadLatest' });
    const second = requestOf(again.effects, 'StateRead');
    assert.notEqual(second.requestId, read.requestId);
    assert.equal(again.state.pendingReads[key].requestId, second.requestId);
    // Switching away still works and cancels the read.
    const switched = send(held.state, {
      type: 'switchBack',
      profileId: P2.profile.id,
      profile: P2.profile,
      revision: P2.revision,
    });
    assert.equal(switched.state.pendingReads[key], undefined, `${base} switch cancels the read`);
    assert.ok(switched.effects.some((effect: any) => effect.type === 'cancelRead'), `${base} cancel effect`);
    assert.equal(view(switched.state).profileId, P2.profile.id, `${base} switch opens the target`);
  }

  // The empty editor holds a Load latest the same way (rows 13-15 on E).
  const emptyHeld = send(API.createState(), { type: 'loadLatest' });
  for (const press of ['new', 'duplicate', 'discardPress']) {
    const pressed = send(emptyHeld.state, { type: press });
    assert.deepEqual(messageIds(pressed.effects), ['CHECKING'], `E/${press}`);
    assert.equal(pressed.state.dialog, null, `E/${press} opens nothing`);
    assert.deepEqual(requests(pressed.effects), [], `E/${press} requests nothing`);
    assert.ok(pressed.state.pendingEmptyRead, `E/${press} keeps the empty read`);
  }

  // A held comparison behaves like a held Load latest.
  const comparison = withNotice('D', 'Q');
  for (const press of ['new', 'duplicate', 'discardPress']) {
    const pressed = send(comparison, { type: press });
    assert.deepEqual(messageIds(pressed.effects), ['CHECKING'], `Q/${press}`);
    assert.equal(pressed.state.dialog, null, `Q/${press} opens nothing`);
    assert.ok(pressed.state.pendingReads[pressed.state.currentKey], `Q/${press} keeps the comparison`);
  }

  // Guard 11.2: a background Settings reload does not block a dialog.
  const reloading = send(dirtyState(), { type: 'reloadStart' }).state;
  const whileReloading = send(reloading, { type: 'new' });
  assert.equal(dialogOf(whileReloading.effects).operation, 'Template');
  const discardWhileReloading = send(reloading, { type: 'discardPress' });
  assert.equal(dialogOf(discardWhileReloading.effects).operation, 'Discard');
});

test('Amendment 2 row 19 E: a blocker at the start or the end keeps the empty editor', () => {
  // End-only blocker: a Load latest starts after the Settings reload began.
  const started = send(API.createState(), { type: 'reloadStart' });
  const reloadRequest = requestOf(started.effects, 'Reload');
  assert.equal(started.state.reload.pending.eligible, true);
  const held = send(started.state, { type: 'loadLatest' });
  const editorRead = requestOf(held.effects, 'StateRead');
  const settled = send(held.state, {
    type: 'reloadSuccess',
    requestId: reloadRequest.requestId,
    targetKey: null,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(settled.state).baseState, 'E', 'no record is opened');
  assert.equal(view(settled.state).selection.known, false, 'selection stays alone');
  assert.deepEqual(requests(settled.effects), [], 'no template or record request');
  assert.deepEqual(messageIds(settled.effects), []);
  assert.ok(settled.state.pendingEmptyRead, 'the held read keeps its ticket');
  assert.deepEqual(view(settled.state).picker.map((entry: any) => entry.id), ['profile-1'], 'picker refreshed');
  const applied = send(settled.state, {
    type: 'latestSuccess',
    requestId: editorRead.requestId,
    targetKey: editorRead.targetKey,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(applied.state).baseState, 'C', 'the original Latest reply still applies');

  // A dialog open at either end keeps E and stays open.
  for (const mode of ['start', 'end'] as const) {
    let reloadRequest: any;
    let state: any;
    if (mode === 'start') {
      const prompt = send(API.createState(), { type: 'new' });
      const reloading = send(prompt.state, { type: 'reloadStart' });
      reloadRequest = requestOf(reloading.effects, 'Reload');
      state = reloading.state;
    } else {
      const reloading = send(API.createState(), { type: 'reloadStart' });
      reloadRequest = requestOf(reloading.effects, 'Reload');
      state = send(reloading.state, { type: 'new' }).state;
    }
    const response = send(state, {
      type: 'reloadSuccess',
      requestId: reloadRequest.requestId,
      targetKey: null,
      profiles: [P1],
      selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
    });
    assert.equal(view(response.state).baseState, 'E', `${mode} dialog keeps E`);
    assert.equal(view(response.state).dialog.operation, 'Template', `${mode} dialog survives`);
    assert.deepEqual(requests(response.effects), [], `${mode} dialog starts no request`);
  }

  // A pending template at either end keeps E and requests no second template.
  for (const mode of ['start', 'end'] as const) {
    let reloadRequest: any;
    let state: any;
    if (mode === 'start') {
      const prompt = send(API.createState(), { type: 'new' });
      const confirmed = send(prompt.state, {
        type: 'templateConfirm',
        dialogId: dialogOf(prompt.effects).id,
        name: 'Held',
      });
      const reloading = send(confirmed.state, { type: 'reloadStart' });
      reloadRequest = requestOf(reloading.effects, 'Reload');
      state = reloading.state;
    } else {
      const reloading = send(API.createState(), { type: 'reloadStart' });
      reloadRequest = requestOf(reloading.effects, 'Reload');
      const prompt = send(reloading.state, { type: 'new' });
      const confirmed = send(prompt.state, {
        type: 'templateConfirm',
        dialogId: dialogOf(prompt.effects).id,
        name: 'Held',
      });
      state = confirmed.state;
    }
    const response = send(state, {
      type: 'reloadSuccess',
      requestId: reloadRequest.requestId,
      targetKey: null,
      profiles: [P1],
      selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
    });
    assert.equal(view(response.state).baseState, 'E', `${mode} template keeps E`);
    assert.equal(view(response.state).pendingTemplate.source, 'new', `${mode} template survives`);
    assert.deepEqual(requests(response.effects), [], `${mode} template starts no request`);
  }

  // Otherwise the same reload is Initial.
  const eligible = send(API.createState(), { type: 'reloadStart' });
  const eligibleRequest = requestOf(eligible.effects, 'Reload');
  const adopted = send(eligible.state, {
    type: 'reloadSuccess',
    requestId: eligibleRequest.requestId,
    targetKey: null,
    profiles: [P1],
    selection: selectionFor('profile-1', 'Work profile', 'sel-1'),
  });
  assert.equal(view(adopted.state).baseState, 'C');
  assert.equal(view(adopted.state).profileId, P1.profile.id);
});

test('Amendment 2 row 38 E: empty-list LATEST focuses the picker, then the template heading', () => {
  const latest = send(API.createState(), { type: 'loadLatest' });
  const read = requestOf(latest.effects, 'StateRead');
  const absent = send(latest.state, {
    type: 'latestSuccess',
    requestId: read.requestId,
    targetKey: null,
    profiles: [],
    selection: selectionFor(null, null, 'sel-none'),
  });
  assert.equal(view(absent.state).baseState, 'E');
  assert.equal(view(absent.state).key, null);
  const template = requestOf(absent.effects, 'Template');
  const pickerFocus = absent.effects.filter((effect: any) => effect.type === 'focus');
  assert.equal(pickerFocus.length, 1, 'one picker focus');
  assert.equal(pickerFocus[0].target, 'picker');
  assert.equal(pickerFocus[0].key, null);

  const opened = send(absent.state, {
    type: 'templateSuccess',
    requestId: template.requestId,
    targetKey: null,
    profile: profile('profile-fresh', 'Fresh draft'),
  });
  assert.equal(view(opened.state).baseState, 'N');
  const headingFocus = opened.effects.filter((effect: any) => effect.type === 'focus');
  assert.equal(headingFocus.length, 1, 'one heading focus when the template opens');
  assert.equal(headingFocus[0].target, 'heading');
  assert.equal(headingFocus[0].key, view(opened.state).key);

  // A template failure keeps the picker focus: no focus effect is applied.
  const failed = send(absent.state, {
    type: 'templateError',
    requestId: template.requestId,
    targetKey: null,
    status: 400,
  });
  assert.equal(failed.effects.filter((effect: any) => effect.type === 'focus').length, 0);
  assert.deepEqual(messageIds(failed.effects), ['STAGE_FAILED']);
  assert.equal(view(failed.state).baseState, 'E');
});

test('Amendment 3 A: auth resume has its own ticket and keeps every record, pair, notice and selection', () => {
  // Dirty record with a completed comparison: every owned value must survive.
  let state = withNotice('D', 'R');
  const before = view(state);
  assert.equal(state.reload.pending, null);
  const started = send(state, { type: 'authResumeStart' });
  const request = requestOf(started.effects, 'Reload');
  assert.equal(request.purpose, 'resume', 'auth resume issues its own ticket purpose');
  assert.equal(started.state.reload.pending.purpose, 'resume');
  const changed = pair(P1.profile.id, 'Server copy', 'rev-9');
  const resumed = send(started.state, {
    type: 'authResumeSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [changed],
    selection: selectionFor('profile-2', 'Second profile', 'sel-9'),
    valid: true,
  });
  const after = view(resumed.state);
  assert.equal(after.draft.name, before.draft.name, 'the resume never replaces the draft');
  assert.equal(after.base.revision, before.base.revision, 'the resume never adopts a base pair');
  assert.equal(after.notice.kind, 'R', 'the resume keeps the open notice');
  assert.equal(after.selection.revision, before.selection.revision, 'the resume keeps the displayed selection');
  assert.equal(after.picker[0].revision, 'rev-9', 'the eligible picker cache is refreshed');
  assert.equal(requests(resumed.effects).filter((effect: any) => effect.operation === 'Template').length, 0,
    'a resume with a record requests no template');
  assert.equal(view(resumed.state).notice.kind === 'G', false, 'a resume never enters Gone');
  const shell = resumed.effects.filter((effect: any) => effect.type === 'authResume');
  assert.equal(shell.length, 1, 'the matching valid resume effect is emitted');
  assert.equal(shell[0].shell, true, 'the matching valid resume reply shows the shell');

  // Unknown stays Unknown even when the resume read knows a selection.
  let unknown = openClean(P1, { known: false, activeId: null, activeLabel: null, revision: null });
  unknown = run(unknown, { type: 'edit', draft: { ...P1.profile, name: 'Draft A' } });
  unknown = run(unknown, { type: 'authLost' });
  const unknownStart = send(unknown, { type: 'authResumeStart' });
  const unknownRequest = requestOf(unknownStart.effects, 'Reload');
  const unknownResumed = send(unknownStart.state, {
    type: 'authResumeSuccess',
    requestId: unknownRequest.requestId,
    targetKey: unknownRequest.targetKey,
    profiles: [pair(P1.profile.id, 'Server copy', 'rev-10')],
    selection: selectionFor('profile-2', 'Second profile', 'sel-10'),
    valid: true,
  });
  assert.equal(view(unknownResumed.state).selection.known, false, 'Unknown selection stays Unknown on resume');
  assert.equal(view(unknownResumed.state).draft.name, 'Draft A', 'the dirty draft survives the resume');

  // A retained record with no current record keeps E: no open, no template.
  let retainedOnly = dirtyState();
  retainedOnly = plain(retainedOnly);
  retainedOnly.currentKey = null;
  retainedOnly.viewGeneration += 1;
  const retainedStart = send(retainedOnly, { type: 'authResumeStart' });
  const retainedRequest = requestOf(retainedStart.effects, 'Reload');
  const retainedResumed = send(retainedStart.state, {
    type: 'authResumeSuccess',
    requestId: retainedRequest.requestId,
    targetKey: retainedRequest.targetKey,
    profiles: [pair('profile-9', 'New other', 'rev-other')],
    selection: selectionFor('profile-9', 'New other', 'sel-other'),
    valid: true,
  });
  assert.equal(view(retainedResumed.state).baseState, 'E', 'E with only off-screen records stays E');
  assert.equal(requests(retainedResumed.effects).filter((effect: any) => effect.operation === 'Template').length, 0,
    'E with only off-screen records requests no template');
  assert.equal(retainedResumed.state.recordOrder.length, 1, 'the retained record survives');
});

test('Amendment 3 A: a resume with no record runs Initial, and an old Settings reply can never resume', () => {
  const empty = API.createState({ language: 'en' });
  const started = send(empty, { type: 'authResumeStart' });
  const request = requestOf(started.effects, 'Reload');
  const resumed = send(started.state, {
    type: 'authResumeSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(view(resumed.state).baseState, 'C', 'a resume with no record runs Initial');
  assert.equal(view(resumed.state).selection.known, true, 'Initial takes the resume read selection');
  assert.equal(requests(resumed.effects).filter((effect: any) => effect.operation === 'Template').length, 0,
    'a resume with no record requests no template');

  // An old Settings reply that arrives after auth loss is inert.
  const clean = openClean();
  const settings = send(clean, { type: 'reloadStart' });
  const settingsRequest = requestOf(settings.effects, 'Reload');
  const lost = send(settings.state, { type: 'authLost' });
  const beforeLate = view(lost.state);
  const late = send(lost.state, {
    type: 'reloadSuccess',
    requestId: settingsRequest.requestId,
    targetKey: settingsRequest.targetKey,
    profiles: [pair(P1.profile.id, 'Server copy', 'rev-99')],
    selection: selectionFor('profile-2', 'Second profile', 'sel-99'),
    valid: true,
  });
  assert.deepEqual(view(late.state), beforeLate, 'an old Settings reply changes no editor state');
  assert.equal(late.effects.filter((effect: any) => effect.type === 'authResume').length, 0,
    'an old Settings reply never resumes or shows the shell');

  // Another auth loss cancels a held resume.
  const resume = send(clean, { type: 'authResumeStart' });
  const resumeRequest = requestOf(resume.effects, 'Reload');
  const lostAgain = send(resume.state, { type: 'authLost' });
  assert.equal(lostAgain.state.reload.pending, null, 'auth loss cancels the resume ticket');
  const canceled = send(lostAgain.state, {
    type: 'authResumeSuccess',
    requestId: resumeRequest.requestId,
    targetKey: resumeRequest.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(canceled.effects.filter((effect: any) => effect.type === 'authResume').length, 0,
    'a canceled resume reply never shows the shell');

  // A failed resume read keeps records and reports the sign-in failure.
  const failedStart = send(run(dirtyState(), { type: 'authLost' }), { type: 'authResumeStart' });
  const failedRequest = requestOf(failedStart.effects, 'Reload');
  const failed = send(failedStart.state, {
    type: 'authResumeError',
    requestId: failedRequest.requestId,
    targetKey: failedRequest.targetKey,
    status: 500,
  });
  assert.equal(failed.effects.filter((effect: any) => effect.type === 'authResumeFailed').length, 1,
    'a failed resume uses the sign-in failure path');
  assert.equal(view(failed.state).draft.name, 'Draft A', 'a failed resume keeps the draft');
  assert.equal(failed.state.auth.lost, true, 'the shell stays hidden after a failed resume');
});

test('Amendment 3 A resumes: reply target, ticket purpose, cache freshness and validity each gate the shell', () => {
  const clean = openClean();
  const started = send(clean, { type: 'authResumeStart' });
  const resumeRequest = requestOf(started.effects, 'Reload');
  assert.equal(resumeRequest.purpose, 'resume');

  // A resume reply for another record key settles nothing and shows no shell.
  const wrongTarget = send(started.state, {
    type: 'authResumeSuccess',
    requestId: resumeRequest.requestId,
    targetKey: 'record-not-the-owner',
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(wrongTarget.effects.filter((effect: any) => effect.type === 'authResume').length, 0,
    'a resume success with the wrong target key never shows the shell');
  assert.notEqual(wrongTarget.state.reload.pending, null, 'a wrong-target resume success leaves its ticket held');

  // A resume reply delivered for a Settings ticket never resumes the session.
  const settings = send(openClean(), { type: 'reloadStart' });
  const settingsRequest = requestOf(settings.effects, 'Reload');
  assert.equal(settingsRequest.purpose, 'settings');
  const wrongPurposeSuccess = send(settings.state, {
    type: 'authResumeSuccess',
    requestId: settingsRequest.requestId,
    targetKey: settingsRequest.targetKey,
    profiles: [P1],
    selection: selectionFor(P1.profile.id, P1.profile.name, 'sel-1'),
    valid: true,
  });
  assert.equal(wrongPurposeSuccess.effects.filter((effect: any) => effect.type === 'authResume').length, 0,
    'a resume success cannot settle a Settings ticket or show the shell');
  const wrongPurposeError = send(settings.state, {
    type: 'authResumeError',
    requestId: settingsRequest.requestId,
    targetKey: settingsRequest.targetKey,
    status: 500,
  });
  assert.equal(wrongPurposeError.effects.filter((effect: any) => effect.type === 'authResumeFailed').length, 0,
    'a resume error cannot settle a Settings ticket');
  assert.notEqual(wrongPurposeError.state.reload.pending, null, 'a wrong-purpose resume error leaves its ticket held');

  // A resume error for another record key is inert too.
  const wrongTargetError = send(started.state, {
    type: 'authResumeError',
    requestId: resumeRequest.requestId,
    targetKey: 'record-not-the-owner',
    status: 500,
  });
  assert.equal(wrongTargetError.effects.filter((effect: any) => effect.type === 'authResumeFailed').length, 0,
    'a resume error with the wrong target key settles nothing');

  // The matching reply shows the shell even when its picker generation is stale.
  const freshStart = send(openClean(), { type: 'authResumeStart' });
  const freshRequest = requestOf(freshStart.effects, 'Reload');
  const rotated = send(freshStart.state, { type: 'save' });
  requestOf(rotated.effects, 'Save');
  assert.ok(rotated.state.cacheGeneration > freshStart.state.cacheGeneration,
    'the held write rotates the cache generation');
  const staleReply = send(rotated.state, {
    type: 'authResumeSuccess',
    requestId: freshRequest.requestId,
    targetKey: freshRequest.targetKey,
    profiles: [pair(P1.profile.id, 'Server copy', 'rev-9')],
    selection: selectionFor(P1.profile.id, 'Server copy', 'sel-9'),
    valid: true,
  });
  const staleShell = staleReply.effects.filter((effect: any) => effect.type === 'authResume');
  assert.equal(staleShell.length, 1, 'a matching resume shows the shell even when its picker data is too old');
  assert.equal(staleShell[0].shell, true);
  assert.equal(staleReply.effects.filter((effect: any) => effect.type === 'cacheRefresh' && effect.applied === true).length, 0,
    'a stale matching resume applies no picker cache');

  // An invalid successful payload uses the resume failure path, not the shell.
  const invalidStart = send(run(openClean(), { type: 'authLost' }), { type: 'authResumeStart' });
  const invalidRequest = requestOf(invalidStart.effects, 'Reload');
  const invalid = send(invalidStart.state, {
    type: 'authResumeSuccess',
    requestId: invalidRequest.requestId,
    targetKey: invalidRequest.targetKey,
    profiles: [],
    selection: selectionFor(null, null, 'sel-0'),
    valid: false,
  });
  assert.equal(invalid.effects.filter((effect: any) => effect.type === 'authResume').length, 0,
    'an invalid successful resume never shows the shell');
  assert.equal(invalid.effects.filter((effect: any) => effect.type === 'authResumeFailed').length, 1,
    'an invalid successful resume takes the failure path');
  assert.equal(invalid.state.reload.pending, null, 'the invalid resume clears its own ticket');
  assert.equal(invalid.state.auth.lost, true, 'the shell stays hidden after an invalid resume reply');
});

test('Amendment 3 D: on E the target check comes first, while New, Duplicate and Discard keep CHECKING', () => {
  let state = API.createState({ language: 'en' });
  const held = send(state, { type: 'loadLatest' });
  const read = requestOf(held.effects, 'StateRead');
  assert.equal(held.state.pendingEmptyRead.requestId, read.requestId, 'E holds its Load latest');
  const empty = held.state;

  for (const type of ['save', 'activate', 'delete']) {
    const result = send(empty, { type });
    assert.equal(result.effects.length, 0, `E ${type} has no effect even with a held Load latest`);
  }
  for (const type of ['new', 'duplicate', 'discardPress']) {
    const result = send(empty, { type });
    assert.deepEqual(messageIds(result.effects), ['CHECKING'], `E ${type} keeps CHECKING while Load latest is held`);
    assert.equal(result.effects.filter((effect: any) => effect.type === 'dialog').length, 0,
      `E ${type} opens no dialog while Load latest is held`);
  }
});

test('Finding 6: a sent Delete exposes deleteLocked until it settles', () => {
  const pressed = send(openClean(), { type: 'delete' });
  const dialog = dialogOf(pressed.effects);
  const confirmed = send(pressed.state, { type: 'deleteConfirm', dialogId: dialog.id });
  const write = requestOf(confirmed.effects, 'Delete');
  assert.equal(view(confirmed.state).status.deleteLocked, true, 'the open record reports its sent Delete lock');
  const settled = send(confirmed.state, {
    type: 'deleteSuccess',
    requestId: write.requestId,
    targetKey: write.targetKey,
    ok: true,
  });
  assert.notEqual(view(settled.state).status.deleteLocked, true, 'settlement releases the lock');
});

test('Amendment 3 B: a template reply that opens its staged record cancels form dialogs first', () => {
  let state = API.createState({ language: 'en' });
  const opened = send(state, { type: 'new' });
  const dialog = dialogOf(opened.effects);
  const confirmed = send(opened.state, { type: 'templateConfirm', dialogId: dialog.id, name: 'Fresh' });
  const request = requestOf(confirmed.effects, 'Template');
  const staged = send(confirmed.state, {
    type: 'templateSuccess',
    requestId: request.requestId,
    targetKey: request.targetKey,
    profile: profile('profile-fresh', 'Fresh'),
  });
  const close = staged.effects.findIndex((effect: any) => effect.type === 'closeFormModals');
  const focus = staged.effects.findIndex((effect: any) => effect.type === 'focus');
  assert.ok(close >= 0, 'a template switch emits the form-dialog close');
  assert.ok(focus > close, 'the form dialog closes before the staged heading focus');
});

test('profile editor state is packaged, loaded before app.js and exported as a classic global', async () => {
  const rules: any = await new Function('specifier', 'return import(specifier)')(
    pathToFileURL(path.join(projectRoot, 'scripts', 'artifact-rules.mjs')).href,
  );
  assert.ok(
    rules.PUBLIC_FILES.includes('components/profile-editor-state.js'),
    'PUBLIC_FILES must include the new component',
  );
  const index = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
  const stateTag = '<script src="/components/profile-editor-state.js"></script>';
  const appTag = '<script src="/app.js"></script>';
  assert.ok(index.includes(stateTag), 'index.html must load the state script');
  assert.ok(index.indexOf(stateTag) < index.indexOf(appTag), 'the state script loads immediately before app.js');
  assert.equal(
    index.slice(index.indexOf(stateTag) + stateTag.length, index.indexOf(appTag)).trim(),
    '',
    'nothing sits between the state script and app.js',
  );
  assert.match(stateScript, /\(function \(global\) \{/);
  assert.match(stateScript, /global\.OrcaProfileEditorState = \{/);
  assert.equal(stateScript.includes('import '), false, 'a classic script, not a module');
});

test('message table contains the EN/TH stable IDs from section 4', () => {
  const ids = [
    'SAVE_FIRST', 'SAVED', 'SAVED_MORE', 'ACTIVE', 'DELETED', 'DISCARDED', 'SENDING',
    'BUSY', 'ACTION_CHANGED', 'SAVE_CONFLICT', 'ACTIVATE_REJECTED', 'DELETE_CONFLICT',
    'CHECKING', 'CHECK_FAILED', 'SELECTION_UNKNOWN', 'LOAD_REQUIRED', 'REVIEW_FIRST',
    'REVIEW_READY', 'KEEP_HINT', 'VERSION_CHANGED_PROFILE', 'VERSION_CHANGED_SELECTION',
    'VERSION_CHANGED_NO_SELECTION', 'GONE_HINT', 'STAGED_ABSENT',
    'REJECTED', 'SIGN_IN', 'UNKNOWN_SAVE', 'UNKNOWN_ACTIVATE', 'UNKNOWN_DELETE', 'LATEST',
    'DELETE_CONFIRM', 'DELETE_DRAFT', 'DELETE_SELECTION', 'DISCARD_NEW', 'DISCARD', 'DISCARD_LATEST',
    'STAGED', 'STAGED_BACKGROUND', 'STAGE_FAILED', 'LOAD', 'KEEP', 'BACK',
    'REVIEW_SAVE', 'REVIEW_ACTIVATE', 'REVIEW_DELETE', 'SELECTION_OBSERVED',
    'SELECTION_UNKNOWN_LABEL', 'SELECTION_NONE', 'TARGET_RESULT',
  ];
  const thai = /[\u0E00-\u0E7F]/;
  for (const id of ids) {
    const en = API.message('en', id);
    const th = API.message('th', id);
    assert.equal(typeof en, 'string', id);
    assert.equal(typeof th, 'string', id);
    assert.ok(en.length > 0, `${id} EN`);
    assert.ok(th.length > 0, `${id} TH`);
    if (id !== 'TARGET_RESULT') {
      assert.equal(thai.test(en), false, `${id} EN must not contain Thai`);
      assert.equal(thai.test(th), true, `${id} TH must contain Thai`);
    }
  }
  assert.equal(
    API.message('en', 'DELETE_DRAFT', { profile: 'Work profile' }),
    'Delete “Work profile” and discard its unsaved changes?',
  );
  assert.equal(
    API.message('th', 'DELETE_DRAFT', { profile: 'Work profile' }),
    'ลบโปรไฟล์ “Work profile” และทิ้งการแก้ไขที่ยังไม่บันทึกหรือไม่',
  );
  assert.equal(API.message('en', 'TARGET_RESULT', { profile: 'A', result: 'B' }), 'A — B');
});

# Profile editor conflict states (shared reducer)

This document holds sections 1-4 of the accepted item 283 G2 editor-state design: the state model, the transition tables and guards, the button/confirmation order, and the EN/TH message table. It is the normative description for `public/components/profile-editor-state.js` and the `app.js` adapter; section 5 (finding map/tests) and section 6 (build notes) stay in the working design record.

## 1. State model

One editor controller shared by Legacy and OABC. All assignments in this section occur inside the pure `transition` reducer, at the named transition below. The existing authenticated API and response projections remain in use. A profile revision is an opaque string. The selection revision is a separate opaque string, even for an observed empty selection. Never interpret, sort or synthesize either string.

| Owned value | Allowed values and meaning | Transition that changes it |
|---|---|---|
| Current record key and view generation | No record, or one local record key. Generation increases on every entry, including switching away and returning to the same key. A record key is stable across navigation and independent of server revision. | Open / Close |
| Retained records | Current record plus off-screen records with pending work, a draft or notice. A record carries its own immutable base, draft, notice and decision counter. This record store replaces the separate stash. Lookup by profile id for picker reopening, with a stable local key retained until removal. | Open / Close / Discard / write settlement |
| Displayed profile base | None, new template with a staged id, or saved pair {profile, revision}. The base is the saved content the draft is based on. Render that saved content where needed for comparison. Editable fields in the form come from the draft. Read snapshots with missing/invalid revisions cannot become saved bases. | Open / Adopt / Save success / Discard |
| Draft and dirty flag | Detached editable snapshot and a flag set by Edit. Save success without a later edit, Adopt and Discard clear the flag. An edit followed by undo stays dirty. N stays N until first successful Save or confirmed adoption of a saved collision (row 45). | Edit / Open / Adopt / Save success / Discard |
| Displayed selection | Unknown, or {activeId: id or null, activeLabel: projected name or localized fallback, revision}. Unknown has no token and uses an explicit unknown label. The active-selection indicator and CAS proof share this value. | Open from initial read / Adopt / matching Activate success / active Delete invalidation / eligible reload |
| Notice | Idle, Checking, CheckFailed, Compared, Kept or Gone. Non-idle retains cause, original action/result, and the attempted profile/selection pairs. Keep the rejection or UNKNOWN lead and attempted pairs through Q/F/R/K/G until the notice closes or a new operation replaces it. Compared, Kept and Gone carry an immutable inspected snapshot. Gone requires confirmed absence. | Begin comparison / comparison reply / Keep / Back / Adopt / write settlement |
| Inspected snapshot | {target: present saved pair or confirmed absent, selection: observed pair or unknown}. Target and selected labels come from that read; original selection label comes from the attempted action. Only Compared, Kept and Gone own it, or a pending Load latest holds it as the previously displayed comparison. No 409 body is an inspected snapshot. | comparison reply / Load latest reply |
| Decision revision | Monotonic counter per record. Increase on every Edit, navigation away/return, Keep, Back, discard, new notice and accepted explicit adoption. An edit followed by undo still increments twice. | corresponding reducer transition |
| Edit count | Monotonic per record, incremented only by Edit. Save captures this count to distinguish later typing from navigation and notice decisions. | Edit |
| Pending write | At most one in this page. Immutable {requestId, recordKey, viewGeneration, operation, sentBase, sentSelection, sentDraft, sentEditCount, source, originalNotice}. Sent versions, payload and confirmation scope remain fixed. Settles even if record is off screen. | Send / matching write reply |
| Pending editor read | Per record at most one relevant comparison or Load latest read, with requestId, recordKey, generation and decision revision. Comparison uses ownership and request id; edits may redraw comparison without replacing local content. Load latest also requires unchanged decision revision. | Begin read / supersede / matching read reply |
| Dialog ticket | At most one current dialog {id, operation, key, generation, decision, captured pairs, draft if needed}. Valid Cancel closes it. Edit, switch and auth loss invalidate the ticket and emit a close effect. Keep/Back while it is open return BUSY and leave it intact. | Open dialog / dialog resolution / invalidation |
| Reload ticket and cache generation | Monotonic request id and the editor view/decision at issuance; the cache generation advances on write dispatch, write settlement and accepted Load latest. Older cache replies cannot replace newer accepted data or undo a write. The picker is a list for display and candidate discovery. Picker Open installs only the profile pair from a validated candidate or retained record. Displayed selection, including Unknown, stays as it was. | Reload start/reply / write dispatch/settlement / Open |
| New/Duplicate ticket | Prompt snapshots the Duplicate source; the non-writing template request carries record key and view generation and decision. Its reply can add a staged record even after navigation, without opening it over another draft. | Stage start/reply |
| Last action message | Stable message ID and parameters on the owning record, or a detached result announced with the target label and no editor focus change. Every on-screen result also updates this field, and detached results are stored on their owner. Notice copy is derived independently. | Reducer action and settlement |
| Record label | The name of the current opened or adopted profile (or the existing fallback). Adopting a different name updates the label with the pair. | Open / Adopt / Save success |

Base states are Empty (E), NeverSaved (N), Clean (C), Dirty (D). N stays N even when the template is edited or unchanged. C has no edit since the base was set. D has an edit since then. Named notice states are Idle (I), Checking (Q), CheckFailed (F), Compared (R), Kept (K), Gone (G). Pending write states are Free, Saving, Activating, Deleting. The confirmation and read dimensions are independent. Section 2 gives the compositional table. For example, a clean editor with a Delete conflict and a held recovery read is C/R/Free with a Load latest ticket. UI flags such as unsaved, canOverwrite, selectionBaselineInvalid, sending and loading are derived. No lineage map, optimistic picker token, implicit Save, or mutation queue.

Open adopts the complete saved profile pair. Initial alone initializes selection from the initial read. Opening another profile after active Delete leaves selection Unknown. Save success installs the returned pair as base. If the edit count is unchanged, replace the draft with returned content and clear dirty. Otherwise retain the current draft exactly, mark D and show SAVED_MORE; the next Save sends it with the returned base revision and server normalization runs again. Edit and failed Save leave the base pair intact. The selection indicator and revision update together on eligible clean Settings reload, explicit adoption or matching Activate success. Save leaves selection alone. An ordinary Settings reload skipped by an overlapping Save earns one fresh Settings read after that Save settles.

A retained record wins over picker content when reopened. Off-screen Save success updates the owning record and list entry; its edits survive. A matching success may also update the same record when reopened, preserving later edits, but never replaces another record or steals focus. A detached Activate success updates the global active indicator as an explicit committed write result, without changing the new record's draft, base, notice or focus. Its proof comes from the sent selection target and the reply, never a later read. Delete success removes the target row, honors the discard the user confirmed, and invalidates the selection if the captured active id was the target. Invalidate also if the current indicator names that target, or the captured selection was reviewed and differs from the displayed pair. Show Unknown rather than guessing none. No automatic selection read follows Delete. While Delete is sent, edits to its target are disabled, including on reopen. Other editors remain editable.

Keep can arm only a visibly inspected snapshot. Load latest preserves drafts until any necessary discard is explicitly confirmed (guard 7). Duplicate can stage a gone target's draft under a fresh id. On auth loss hide the shell and cancel reads/dialogs, keeping records in memory for same-page login. The existing beforeunload prompt covers reload and logout when any record has a draft to lose.

### Current contract and source
References describe the shipped editor contract. `src/routes.ts:3300–3324` projects state including the saved list and selection. `src/routes.ts:3345–3376` constructs a template with no saved write. Save requires expectedRevision and returns {profile, revision}; early stale Save and queued CAS report 409, including currentRevision:null for an absent saved target, without currentActiveRevision (`src/routes.ts:3383–3490,3558–3568`, `src/store.ts:2753–2766`). Activate checks existence before CAS and returns 404 PROFILE_NOT_FOUND for missing, or 409 for either proof; success returns the transaction's activeRevision (`src/routes.ts:3673–3713`, `src/store.ts:2808–2835`). Delete checks both proofs and returns {ok:true}; missing saved target gives 409 currentRevision:null (`src/routes.ts:3656–3671`, `src/store.ts:3188–3242`). No client sends the create marker to Activate or Delete. The in-memory revision key (`src/store.ts:750,812–852`) invalidates every old saved and selection proof on restart, including stash and inspected snapshots. Each first request using those old proofs conflicts if its target is still present. One recovery can refresh both proofs; a Save recovery alone need not change the selection proof.

Successful state read means a valid authenticated/authorized existing response, with a structurally valid saved-profile list. Only such a response can establish target absence. Existing backend unreadable-file omissions are bounded by its documented behavior and remain outside G2 .

## 2. Transition tables

Read the base cell and apply its notice overlay. The last column names that overlay. The second table expands every distinct overlay; its base row applies to all events marked base. Pending operations, tickets and whether selection is known are guards in §2.1. A cell gives the next state and any named request or message. An omitted component is retained. Stay, no control and no ticket mean unchanged with no request or new message; the latter two are impossible from a valid rendered control or matching reply. “Impossible” also means no effect or message: E has no target, staged profiles cannot have sent Activate/Delete, and adoption confirmation is only issued for N/D. For duplicate or late local events, apply the ticket guards first. “Cancel” closes a dialog with no request or message.

### Legend

| Cell | Meaning |
|---|---|
| E / N / C / D | Empty / NeverSaved / Clean / Dirty, §1. |
| I / Q / F | Idle / Checking / CheckFailed, guard 5. Q(op) starts comparison. |
| R / K / G | Compared / Kept / confirmed Gone, guards 5–7. |
| W / U | Send captured write (4) / require a displayed selection (3). |
| L / Compare / Read failed | Issue Load latest / accept comparison / show failed read, guard 5. |
| Adopt / Adopt ticket | Apply Load latest result / apply confirmed captured result, guard 7. |
| T | Match reply ticket or ignore it, guard 1. |
| S / V / J | Save / Activate / Delete success, guard 8. |
| X | Classify write error, guard 9. |
| Open / Initial / Discard / Retain | Open record / initialize / explicitly discard / keep record off screen, guard 10. |
| Stage / Staged | Request template / receive staged draft, guard 12. |

### Base states

For rows 22–41 the columns describe the event's **owning record**, including its notice in the overlay. If a write completes off screen, apply its cell to that record. Detached reads whose tickets were canceled have no effect.

| Event | E | N | C | D | Overlay |
|---|---|---|---|---|---|
| 01 Edit | impossible | N/edit | D/edit | D/edit | edit |
| 02 Save press | impossible | W(Save, create) | W(Save) | W(Save) | block |
| 03 Activate press | impossible | SAVE_FIRST | W(Activate) or U | SAVE_FIRST | block |
| 04 Delete press | impossible | local dialog DISCARD_NEW | dialog DELETE_CONFIRM or U | dialog DELETE_DRAFT or U | block |
| 05 Delete confirm | impossible | remove staged → Open; DISCARDED | W(Delete) | W(Delete) | base |
| 06 Delete cancel | impossible | cancel | cancel | cancel | base |
| 07 Load latest press | L | L | L | L | latest |
| 08 Keep | impossible | overlay | overlay | overlay | keep |
| 09 Back | impossible | overlay | overlay | overlay | back |
| 10 Dismiss (retired) | no control | no control | no control | no control | base |
| 11 Switch away | Open | retain → Open | retain if pending/notice → Open | retain → Open | base |
| 12 Switch back | Open | Open | Open | Open | base |
| 13 New | prompt New (2.4) | prompt New (2.4) | prompt New (2.4) | prompt New (2.4) | base |
| 14 Duplicate | CHECKING if L held (2.4), else impossible | prompt Duplicate (2.4) | prompt Duplicate (2.4) | prompt Duplicate (2.4) | base |
| 15 Discard press | CHECKING if L held (2.4), else impossible | dialog DISCARD_NEW (2.4) | dialog DISCARD if notice, else stay (2.4) | dialog DISCARD (2.4) | base |
| 16 Discard confirm | impossible | remove → Open; DISCARDED | Discard | Discard | base |
| 17 Discard cancel | impossible | cancel | cancel | cancel | base |
| 18 Settings reload start | reload GET | reload GET | reload GET | reload GET | base |
| 19 Settings reload success | Initial if eligible E (11.2), else stay; Settings/eligible cache only | stay; auxiliary/cache | eligible refresh or stay | stay; auxiliary/cache | base |
| 20 Settings reload error | stay | stay | stay | stay | base |
| 21 Settings reload late | stay | stay | stay | stay | base |
| 22 Save success | impossible | S | S | S | base |
| 23 Save 409 PROFILE_REVISION_CONFLICT | impossible | Q(Save) | Q(Save) | Q(Save) | base |
| 24 Save error | impossible | X(Save) | X(Save) | X(Save) | base |
| 25 Save late or superseded | T | T | T | T | base |
| 26 Activate success | impossible | impossible | V | V | base |
| 27 Activate 409 PROFILE_REVISION_CONFLICT | impossible | impossible | Q(Activate) | Q(Activate) | base |
| 28 Activate error | impossible | impossible | X(Activate) | X(Activate) | base |
| 29 Activate late or superseded | T | T | T | T | base |
| 30 Delete success | impossible | impossible | J | J | base |
| 31 Delete 409 PROFILE_REVISION_CONFLICT | impossible | impossible | Q(Delete) | Q(Delete) | base |
| 32 Delete error | impossible | impossible | X(Delete) | X(Delete) | base |
| 33 Delete late or superseded | T | T | T | T | base |
| 34 Comparison success | impossible | overlay | overlay | overlay | compare |
| 35 Comparison 409 | impossible | overlay | overlay | overlay | readfail |
| 36 Comparison error | impossible | overlay | overlay | overlay | readfail |
| 37 Comparison late or superseded | stay | stay | stay | stay | base |
| 38 Load latest success | Initial; focus picker if empty (7.5) | Adopt | Adopt | Adopt | base |
| 39 Load latest 409 | Read failed by origin (5.4) | Read failed by origin (5.4) | Read failed by origin (5.4) | Read failed by origin (5.4) | base |
| 40 Load latest error | Read failed by origin (5.4) | Read failed by origin (5.4) | Read failed by origin (5.4) | Read failed by origin (5.4) | base |
| 41 Load latest late or superseded | stay | stay | stay | stay | base |
| 42 Server restart | stay | stay | stay | stay | base |
| 43 Target deleted elsewhere | stay | stay | stay | stay | base |
| 44 Reviewed action press | impossible | overlay | overlay | overlay | review |
| 45 Load latest discard confirm | impossible | Adopt saved pair → C, clear staged | impossible | Adopt ticket | base |
| 46 Load latest discard cancel | impossible | cancel | impossible | cancel | base |
| 47 Template name confirm | Stage | Stage | Stage | Stage | base |
| 48 Template name cancel | cancel | cancel | cancel | cancel | base |
| 49 Template success | Staged | Staged | Staged | Staged | base |
| 50 Template error including 409 | stay; STAGE_FAILED | stay; STAGE_FAILED | stay; STAGE_FAILED | stay; STAGE_FAILED | base |
| 51 Template late or superseded | T | T | T | T | base |

### Notice overlays

| Overlay | Idle I | Checking Q | Failed F | Compared R | Kept K | Gone G |
|---|---|---|---|---|---|---|
| base | base | base | base | base | base | base |
| edit | base | base; retain original comparison ticket only; canceled replacement L → F | base | base; redraw | base; redraw | base; redraw |
| block | base | CHECKING | LOAD_REQUIRED | REVIEW_FIRST | REVIEW_FIRST | GONE_HINT |
| latest | L | L with F fallback | L | L | L | L |
| keep | no control | CHECKING | CHECK_FAILED | K; KEEP_HINT if eligible, else LOAD_REQUIRED | no control | GONE_HINT |
| back | no control | no control | no control | no control | R; REVIEW_READY | no control |
| compare | no ticket | Compare | no ticket | no ticket | no ticket | no ticket |
| readfail | no ticket | F; CHECK_FAILED | no ticket | no ticket | no ticket | no ticket |
| review | no control | no control | no control | no control | Reviewed dispatch (N: Save only) | no control |

A bare message ID means stay and send nothing. REVIEW_FIRST refocuses the notice. Keep requires a visible, present comparison and an eligible reviewed action. Keep and Back can invalidate a held Load latest only with no dialog open. With a dialog open they give BUSY and keep its ticket. Edit, switch and auth loss still invalidate and close an open dialog. No Dismiss control or event is emitted. Row 10 reserves the old number. It needs no event, reducer branch or test. The old selection-only Keep→Dismiss branch (public/app.js:2244–2250) is replaced by U plus explicit Load latest. Existing resolution paths are Load latest, Keep/Back, switch and confirmed Discard. Restart and external deletion are unobserved until a server reply; keep all captured tokens.

### 2.1 Guards and effects

1. **Reply ownership (T).**
   1. Ignore missing, duplicate and superseded tickets, including cache updates and messages. Match request id, operation and target key for every reply, including a null key when no record owns the ticket. A different target key is ignored even with the same request id. A valid write always settles its owner.
   2. Comparison matches request id, record and view generation. Load latest also matches decision revision.
   3. Switch cancels reads; canceled Q becomes F. Matching off-screen write replies settle as follows:
      - 409 PROFILE_REVISION_CONFLICT or Activate 404 PROFILE_NOT_FOUND → F and the operation's conflict message on the owner. No GET.
      - Ambiguous result → F and UNKNOWN_<op> on the owner. No GET.
      - Definite rejection → keep the owner's notice, store the localized text there and announce it with the target label. No GET.
      - Success → update the owner/cache and announce the labeled result without moving focus.
2. **Pending and modal.**
   1. During a write or template request, Save, Activate, Delete, reviewed actions, staging and Load latest return BUSY. No queue. A hung write blocks profile writes until page reload, as with the old queue; no timeout is added.
   2. Modal-blocked actions return BUSY. Keep and Back return BUSY without invalidating the open ticket. Edit, switch and auth loss that reach the reducer invalidate the ticket and emit CloseDialog with that ticket. Confirm of an invalidated ticket reports ACTION_CHANGED. Cancel closes only its own ticket; stale Cancel changes nothing and shows no message.
   3. Edit is allowed during Save/Activate. Return BUSY for edit of the sent Delete target or discard of a record with a pending write.
   4. After BUSY checks for a write, pending template or open dialog, N/D Activate gives SAVE_FIRST before the read and notice checks. A held comparison or Load latest on the record makes Save, clean Activate, Delete, Discard, New and Duplicate give CHECKING before any notice overlay. On E the target check comes first: Save, Activate and Delete have no effect even with a held Load latest; only New, Duplicate and Discard give CHECKING (rows 13–15). Reviewed write presses use the same guard. In every notice, Discard and New/Duplicate open no dialog while this guard holds, including New from E. A held Settings reload does not block a dialog. Load latest again and switching away remain available during an editor read. No comparison or Load latest reply can settle with a reducer dialog already open; the matching Load latest may itself emit the discard dialog after releasing its read ticket.
3. **U.** On an eligible clean Activate or saved Delete with unknown selection, return SELECTION_UNKNOWN and offer Load latest; send nothing. While an open notice blocks the action, its notice message takes precedence. Unknown selection blocks saved Delete before confirmation. Staged Delete is local; in R/K the notice blocks ordinary Delete with REVIEW_FIRST, so use Discard (row 15) to remove the staged draft.
4. **W(op).** Freeze proof and payload at press, or retain them through Delete confirmation. Send once and show SENDING.
   1. Save POST /api/profiles sends the record's draft with revision metadata removed and expectedRevision from displayed base, create for N, or inspected profile for reviewed Save.
   2. Activate POST /api/active sends {id, expectedRevision, expectedActiveRevision}. Delete DELETE /api/profiles/{encoded id} sends {expectedRevision, expectedActiveRevision}. Ordinary writes use displayed pairs. Reviewed writes use both pairs from the same inspected snapshot. See public/app.js:2585–2610,2644–2662,2807–2817.
5. **Q, L, Compare and failed reads.**
   1. A new Q drops the previous inspection, advances decision revision, captures the attempted pairs and result lead, and sends GET /api/state?lang=<language>, with no proofs. Show CHECKING and the operation result (SAVE_CONFLICT, ACTIVATE_REJECTED, DELETE_CONFLICT or UNKNOWN).
   2. L uses the same GET and shows CHECKING. Supersede any older read. Capture the origin notice and, for R/K, its inspected snapshot. Keep the old comparison visible until the reply. If L replaces Q and is canceled, return to F with the original result lead. Row 01 retains a Q read only when it is the original comparison.
   3. Compare records R/REVIEW_READY for presence, G/GONE_HINT for confirmed absence of a saved target, or R/STAGED_ABSENT for absence of an N id. Show observed selection for Activate/Delete, including when the target is absent. Comparison never adopts either pair.
   4. On a matching failed read (including 409 or malformed response), clear the read ticket so guard 2.4 ends. Preserve both pairs and the draft and show CHECK_FAILED. A current 401/403 while the first read is held or after it failed still shows the sign-in form (guard 11.6). A 401 on an already signed-out page changes nothing on the form.
      - Failed comparison → F with no overwrite authorization.
      - Failed L from I → I with no other changes. Save can proceed and the Unknown-selection hint still offers Load latest.
      - Failed L from Q/F/R/K → F with no overwrite authorization.
      - Failed L from G → G. E remains E.
6. **Reviewed dispatch.**
   1. Keep arms the visible present snapshot in K. Back returns R. Neither sends a request.
   2. Reviewed Save uses the inspected profile proof. For dirty Activate/Delete conflict offer it as a separate button when a present snapshot exists. It never changes selection. An N create collision offers only reviewed Save.
   3. Reviewed Activate requires C and a known inspected selection. Adopt the inspected profile pair at press, then send its two inspected proofs. The displayed selection updates on success.
   4. Reviewed Delete requires C or D, a known inspected selection and confirmation with the inspected target and selection, explicitly including discard if dirty. If an eligible target lacks a required proof, show LOAD_REQUIRED before opening any dialog. N is ineligible: it can only discard its staged draft locally.
7. **Adopt (38,45).** An accepted successful L advances the cache generation, including when it only updates the comparison.
   1. Confirmed absence of a saved target → G, preserve draft/base and display the inspected selection. N with no saved copy → retain N, adopt selection, clear notice. A present pair with the same base revision → retain draft and dirty flag, adopt selection, clear notice. Report LATEST for the latter two.
   2. Changed pair on C → adopt both displayed pairs and returned draft, clear notice, LATEST.
   3. Changed pair on D or colliding N when L began outside R/K → display R/REVIEW_READY, no dialog or adoption. Preserve the existing rejection lead if any. For a notice without a rejected action, use Save as reviewed action without reporting a rejected Save.
   4. Changed pair on D or colliding N when L began in R/K → compare the read's profile/selection proof pair and presence with the snapshot visible at press. If different, show fresh R/REVIEW_READY (including the refreshed selection if it changed), retain the draft and wait for another press. If identical, open DISCARD_LATEST over the visible comparison and retain old displayed pairs. Confirm adopts the captured read. A staged collision becomes C with the saved pair and staged status cleared; later Save, Activate and Delete use ordinary saved-record rules. Cancel leaves the prior R/K and draft. Event 45/46 needs that ticket.
   5. Adoption clears dirty only when replacing the draft. Show Unknown if the read has no valid selection proof. LATEST focuses the heading, including unchanged content. Exception: LATEST on E with a valid empty list focuses the picker. When the resulting template opens, focus its heading. If the template fails, keep focus on the picker. Focus the Gone notice after confirmed absence.
8. **S, V, J.**
   1. S installs the returned saved pair. Matching edit count → replace draft, C/SAVED. Later edit → keep entire draft as typed, D/SAVED_MORE. Clear owner's notice and publish returned profile in picker. Selection stays.
   2. V displays sent target and returned activeRevision together, closes owning notice and shows ACTIVE.
   3. J removes the confirmed target, invalidates selection per §1 and shows DELETED. Use Open fallback only when deleting current. No automatic state GET.
9. **X(op).** Clear pending and preserve draft and proof. Classify by HTTP status first. For a non-200 reply with an unreadable body, use the same status with no known code (403 is definite, 409 follows other-409, 503 is ambiguous). An unreadable or invalid 200 is ambiguous, including Delete 200 without ok:true. Read failures use guard 5.4. A definitive reviewed failure keeps the existing decision. Use REJECTED only as the fallback when existing localized copy is unavailable. Existing localized text reports rollback or paired generic failure without promising unchanged data. Another Save still uses CAS. No automatic retry.

   | Status and code | Routes / outcome |
   |---|---|
   | 400 EXPECTED_REVISION_REQUIRED, INVALID_EXPECTED_REVISION, INVALID_JSON, INVALID_REQUEST | All, existing localized definite rejection. |
   | 400 EXPECTED_ACTIVE_REVISION_REQUIRED, INVALID_EXPECTED_ACTIVE_REVISION | Activate/Delete, existing localized definite rejection. |
   | 400 PROFILE_LABEL_NAME, PROFILE_SAVE_NOT_STARTED, PROFILE_ROLLBACK_FAILED, PROFILE_SAVE_FAILED | Save, existing localized response. Last two do not establish unchanged data. |
   | 400 other, 403 any, 404 other than PROFILE_NOT_FOUND, 429 any | Existing localized definite rejection. Observed gate codes include INVALID_HOST, PROXY_FORBIDDEN, CROSS_ORIGIN_FORBIDDEN, ROUTE_NOT_FOUND. |
   | 401 AUTH_REQUIRED or other 401, current or unknown session number, while signed in or while a resume is held | Existing unauthorized flow, SIGN_IN once. App.api normally runs it before the reply reaches the reducer, so that reply then takes the next row. |
   | 401, current or unknown session number, already signed out with no resume held (guard 11.5 wins) | Definite rejection, REJECTED stored on the owner. Clear this pending write; keep its draft, proofs and notice. No SIGN_IN, auth-loss effect, comparison, focus move or change to the sign-in form. |
   | Any 401, older session number | Definite rejection, REJECTED. Clear this pending write; keep its draft, proofs and notice. No SIGN_IN, auth-loss effect or comparison. |
   | 404 PROFILE_NOT_FOUND | Activate → Q(Activate) with ACTIVATE_REJECTED. It does not prove absence in the editor. On other routes, unexpected but definitive rejection. |
   | 409 PROFILE_REVISION_CONFLICT | Rows 23/27/31. Other 409 uses existing localized rejection. |
   | 413 PAYLOAD_TOO_LARGE, 415 UNSUPPORTED_MEDIA_TYPE | Existing localized body rejection before write. |
   | 503 WRITE_FAILED | Save/Activate catalog read failed before writing. Existing localized text and same draft/proofs. No such Delete branch. |
   | 500 PROFILE_DELETE_REFUSED (server) | Delete refused before removing anything (unreadable data, an unprovable revision, a `"create"` Delete that found the file, or a revision that resolves to no matching file). The server contract is definite: the UI shows the localized refused result, says that nothing was removed, keeps the record and sends no comparison. |
   | 500 PROFILE_DELETE_FAILED (store internal) | A failure before any removal inside `deleteProfile`. `src/routes.ts` maps it to the HTTP `500 PROFILE_DELETE_REFUSED` response, so the page normally never receives this code. If a response ever carries it, it has the same meaning as refused (nothing was removed) and is handled as a definite refusal, never as UNKNOWN. |
   | 500 PROFILE_DELETE_PARTIAL (server) | Delete removed part of the profile and then failed: at least one part is already gone. The server contract is definite, so the UI shows a partial result, never UNKNOWN_DELETE. It then reads `/api/state` once and reports only what the current read shows. Missing, invalid or unreadable selection evidence is reported as not checked even when the target is absent; a later selection snapshot never attributes a selection change to this Delete. The current state route maps an active-file read failure to `active: null` with a proof, so the UI cannot distinguish that failure from an empty selection and makes no claim about selection in partial-Delete copy. |
   | 0 after send; 5xx except 503 WRITE_FAILED on Save/Activate and the Delete codes above; malformed/invalid 200 (including wrong Save id or missing/false Delete ok) | UNKNOWN and Q when on screen. Includes 500 INTERNAL_ERROR and conservative handling of shared 503 SERVER_STOPPING / SETTINGS_CORRUPT. Keep UNKNOWN through comparison. |

   Sources: src/routes.ts:1493–1508,3383–3478,3485–3615,3656–3713; src/server-v2.ts:407–439,535–624; src/store.ts:2753–2835,2864–2961,3188–3242. No status/code pair is both definite and ambiguous in the server contract; the three `PROFILE_DELETE_*` results are definite (refused/failed before removal, or partial) and the reducer handles them that way. The quota-policy write is not a profile-editor outcome: `POST /api/quota-policy` returns `500 QUOTA_POLICY_LOCK_UNAVAILABLE` to the quota card, whose own EN/TH text in `public/app.js` names `quota-policy.lock` and the safe recovery, so it is not a row in this table.
10. **Open, Initial, Discard, Retain.**
    1. Switch increments view generation, invalidates tickets and retains N/D/notices/pending records. Reopen retained records before considering a fresh candidate. Open a valid complete saved candidate as C. Picker Open installs only its profile pair, leaving displayed selection unchanged, including Unknown. A same or missing target leaves the editor alone.
    2. Initial takes selection from the initial validated read. Initial and removal fallback open the known active id if it is in the list, otherwise the first saved target. With no valid selection proof keep Unknown and never infer an active id from the opened target. If the list is empty use E plus the draft-only template request.
    3. Confirmed discard removes N/G or restores displayed saved base, clears notice and cancels reads. Show DISCARDED. No write.
11. **Settings reload.**
    1. Send the existing GET and refresh auxiliary Settings and eligible picker cache. Reject older cache results or results whose captured cache generation differs, including after a newer accepted Load latest.
    2. Editor adoption has two eligibility cases:
       - E runs Initial only if the same E view has no held Load latest, open dialog, pending write or pending template at both start and finish. Otherwise stay E, refresh Settings and eligible picker cache only, preserve selection, and emit no record-open or template effect. In E the picker shows no record selected; choosing the only listed entry still opens it.
       - Adopt the complete saved pair and selection only for the same eligible C/I view and decision at both ends, with no editor read, dialog, template or write pending at either end and no intervening write. A valid list missing the target enters G, retains the old profile pair and shows the read's selection.
    3. An ordinary Settings reload outstanding at Save dispatch with a current cache generation, or started during Save, earns one ordinary-path Settings read on settlement. Success and failure qualify. Auth loss cancels it. Existing eligibility protects new drafts, and this follow-up earns no further read. Other ineligible reads retain drafts and displayed pairs. Errors keep existing Settings error handling. Backup import uses the same reload rules.
    4. **Auth resume.** Same-page login, setup and pairing redemption send an app-owned auth resume event, outside the 50 events, with its own ticket purpose issued when the read starts. With any record, current or retained off screen, keep every draft, base pair, notice and displayed selection (Unknown stays Unknown) and refresh Settings and the eligible picker cache only: no adoption, no Gone, no open and no template request. With no record at all run Initial under the same E conditions. The matching valid resume reply shows the shell even when its picker data is too old to apply; an old Settings reply never resumes the session or shows the shell, and another auth loss cancels the resume. A failed resume keeps all records and shows SIGN_IN with the localized error; only the sign-in request's own error may show a wrong-password or wrong-code error. After first-password setup succeeds, a failed resume read (including 403 or 500) leaves setup mode and shows the normal sign-in form with that error, without a sign-out transition or session-number change; the next submit is login. A later ordinary Settings reload follows row 19; a fresh page stays Initial.
    5. **Live refresh after same-page sign-in (guard 11.7).** When a same-page sign-in follows a sign-out or a canceled page leave, restart the OABC live snapshot refresh after the matching resume shows the shell. Start one snapshot read, one event stream and one poll timer, and reset stream reconnect backoff. A refresh that is already running is left alone. Requests, streams and timers from before the restart are inert; while signed out, no refresh restarts.
12. **Stage / Staged.**
    1. Apply guard 2 before opening New/Duplicate, including New from E. A held comparison or Load latest gives CHECKING with no prompt. Capture source and view/decision at prompt. Confirm sends POST /api/profiles/new {name}, no proof or saved write.
    2. New uses returned template. Duplicate uses captured content, fresh returned id and prompted name, clearing saved metadata.
    3. Success adds N. Open only if origin is still current (STAGED), using the same Switch transition and ticket invalidation as picker navigation. Otherwise keep it in the picker (STAGED_BACKGROUND). Failure, including malformed template reply, keeps source and shows STAGE_FAILED.

**Coverage** — 4 base states × 50 live events (excluding retired row 10) = 200 base cells. Six notice substitutions for each cell give 24 × 50 = **1,200** pairs including impossible states. Free, Saving, Activating and Deleting each use the same tables after the pending guard, for **4,800** conceptual cells. Known/unknown selection and ticket checks in §2.1 specialize the cells without adding another displayed state. App-owned auth loss and auth resume (guard 11.4) and the adapter-level form-dialog BUSY rule (guard 2.2) are outside the 50 events. The only network effects in these tables are W, Q/L/reload/initial reads and Stage.

## 3. Button and confirmation order

Use the same guards for keyboard and pointer. Auxiliary warnings requests do not count as effects of a profile button. Step 1 of every list below, and Rename, first refuses an open form dialog (Rename or department rule) with BUSY in the adapter: no request, no new dialog, no reducer event, and focus stays in the form dialog. A picker choice is refused the same way and the picker shows the open record again; a template reply that opens its staged record and auth loss still cancel the form dialog first. “Modal” in the later checks means a reducer dialog.

**Save**

1. Require target and no blocking write/template/modal. A held editor read shows CHECKING.
2. Apply the notice overlay (Q CHECKING, F LOAD_REQUIRED, R/K REVIEW_FIRST, G GONE_HINT). Otherwise validate the record draft, capture its base or create for N, and send W(Save).

**Activate**

1. Require target and no blocking write/template/modal.
2. N/D → SAVE_FIRST with zero requests, including reviewed Activate.
3. A held read shows CHECKING. Otherwise apply the notice overlay as for Save, then require known displayed selection. If unknown, U.
4. Send W(Activate) once. No Save or preflight.

**Delete**

1. Require target and no blocking write/template/modal. A held read shows CHECKING. Then apply the notice overlay as for Save.
2. N opens local DISCARD_NEW. For a saved target require known displayed selection, else U.
3. Keep DELETE_CONFIRM or DELETE_DRAFT for the target, then render DELETE_SELECTION on its own line from the captured selection name or SELECTION_NONE. Unknown is refused before either saved Delete dialog. Local DISCARD_NEW has no second line. Cancel closes the ticket. Valid confirm sends W(Delete) with the frozen pairs, or discards N locally. Lock edit of a sent Delete target.

**Load latest**

1. Refuse pending write/template/modal with BUSY. Offer the button in notices and the Unknown selection hint.
2. Request L with current ownership and origin comparison. A repeat supersedes the old read.
3. On success follow guard 7. Changed content for D/N first gets a visible comparison; if a later read from R/K differs, show the new comparison and wait. Only a matching comparison permits the discard dialog. Confirm adopts the captured read, cancel retains the draft and returns focus. An edit or switch invalidates the ticket.
4. On failure clear the ticket and show CHECK_FAILED. L from I stays I and can be retried through the Unknown-selection hint. Other origins follow guard 5.4.

**Keep, Back and reviewed actions**

1. Keep requires an eligible visible comparison, moves R→K and shows KEEP_HINT. Back moves K→R. With an open dialog, both give BUSY and preserve the ticket. Otherwise they advance decision revision, cancel held L and send nothing. Edit, switch or auth loss can still invalidate and close the dialog.
2. For a reviewed press run the same local pending, draft and held-read checks first. Require K with present inspected target and relevant proofs, then follow guard 6. Delete still needs confirmation. A new 409 replaces the decision.

**Switch, New/Duplicate and discard**

1. Switch retains drafts and invalidates view-owned tickets. Open the retained record or saved profile pair, leaving displayed selection unchanged.
2. After the BUSY check, during held comparison or Load latest, New, Duplicate and Discard give CHECKING and open no dialog. This includes New from E and applies in every notice. A Settings reload does not block the dialog. Otherwise New/Duplicate prompts for a name and stages a draft. Duplicate can preserve a gone target's edits under a new id; Save remains separate.
3. Confirm explicit discard with the original ticket. Restore the saved base or remove N/G. Cancel leaves the draft.

### Reload callers and authentication

| In the previous editor | Did the user choose to discard the editor? | Replacement |
|---|---|---|
| public/app.js:2943 Settings Save | No. App.load at 1316–1363 only protects a matching conflict. Dirty saved edits without a conflict are replaced by the saved entry and dirty becomes false. A missing/staged draft is also mishandled as a fresh clean editor. | Use the Settings reload rows. With a notice or pending work do not adopt either editor proof. |
| public/app.js:3391 backup import | The prompt covers stored data, not editor drafts. | Treat reload as Settings reload. HTTP import remains disabled (src/routes.ts:4327–4335). |
| public/app.js:3478 login | No. | Send auth resume (guard 11.4), not a Settings reload. With any record, current or off screen, keep drafts, pairs, notices and selection without rebasing; refresh Settings and eligible cache only. Use Initial only when no record exists. |
| public/app.js:3517 setup | No. Normally no editor exists. | Same auth resume rule. |
| public/app.js:3540 pairing redemption | No. It may be recovery after revocation. | Same auth resume rule. |
| public/app.js:3686 authenticated init | No. A fresh document has no in-memory draft. | Initial only on fresh controller. A current 401/403 while this read is held cancels it and shows the sign-in form; a signal after the first read failed still shows it. |

On a sign-out signal `handleUnauthorized` decides by the visible page phase, not `App.authenticated`: Starting (auth-state has not answered or failed) and Signed out (the sign-in form is showing, no resume held) are NONE; First load (auth-state said signed in, neither shell nor form shown), Signed in and Resume held hide the shell, cancel reads (including the held first read, Settings reloads and a held auth resume), close invalidated dialogs and set up the sign-in form once. A current write 401 on a signed-out page settles only its own ticket with REJECTED, keeping the draft, proofs and notice and leaving the form's tab, focus, typed text, errors and lockout untouched. Only the sign-in request's own error may show a wrong-password or wrong-code error; a resume read that fails shows SIGN_IN with the localized error. While a resume is held the old sign-in form is still visible but the page is not signed out: a current sign-out signal sets up the form again in normal sign-in mode (never first-password mode) with a fresh sign-out notice in the console's language. Same-page login, setup or pairing sends auth resume (guard 11.4), keeping their prior pairs; only its matching valid reply shows the shell, and an old Settings reply never does. Revoke this device captures the session number when Revoke is pressed, before the confirmation; an older revoke does not sign out a newer session, and the devices read that follows can still end it through an ordinary current 401. Leave logout (3649–3655) unchanged. Broaden beforeunload (3658–3661) to any N or dirty record, including retained records; it is the existing page-leave prompt for logout/reload.

## 4. EN / TH messages

Stable IDs are module output or renderer IDs. Reuse existing EN/TH word pairs where marked. Substitute labels as escaped text. Display result and comparison status independently, so a transition can show both. Existing button labels and existing localized API code details outside this table keep their established wording.

| ID | English | ไทย | Status |
|---|---|---|---|
| SAVE_FIRST | Save your changes first, then activate the profile. | บันทึกการแก้ไขก่อน แล้วจึงเปิดใช้งานโปรไฟล์ | Existing intent, shorter |
| SAVED | Profile saved. If this profile is the active one, the change is already in use. | บันทึกโปรไฟล์แล้ว หากโปรไฟล์นี้กำลังใช้งาน การแก้ไขมีผลแล้ว | Reuse EN, same TH intent |
| SAVED_MORE | Profile saved. If this profile is active, those changes are already in use. Changes made while saving still need to be saved. | บันทึกโปรไฟล์แล้ว หากโปรไฟล์นี้กำลังใช้งาน การแก้ไขที่บันทึกมีผลแล้ว การแก้ไขระหว่างบันทึกยังต้องกดบันทึกอีกครั้ง | New |
| ACTIVE | Profile activated. | เปิดใช้งานโปรไฟล์แล้ว | Existing result |
| DELETED | Profile deleted. | ลบโปรไฟล์แล้ว | Reuse, app.js:2642 |
| DISCARDED | Changes discarded. | ยกเลิกการแก้ไขแล้ว | Reuse, app.js:2766 |
| SENDING | Sending your request… | กำลังส่งคำขอ… | New |
| BUSY | Wait for the current action to finish, then try again. | รอให้การดำเนินการปัจจุบันเสร็จ แล้วลองอีกครั้ง | New |
| ACTION_CHANGED | The editor changed while this dialog was open. Open the action again. | มีการเปลี่ยนแปลงในตัวแก้ไขระหว่างเปิดกล่องนี้ กรุณาเปิดคำสั่งอีกครั้ง | New |
| SAVE_CONFLICT | This save was not applied. Your draft is still here. | คำขอบันทึกครั้งนี้ไม่มีผล ฉบับร่างของคุณยังอยู่ | Changed, app.js:2173–2176 |
| ACTIVATE_REJECTED | This Activate request did not change the active selection. It did not change your saved profile. | คำขอเปิดใช้งานครั้งนี้ไม่ได้เปลี่ยนการเลือกโปรไฟล์ที่ใช้งาน และไม่ได้แก้ไขโปรไฟล์ที่บันทึกไว้ | Changed, independent of presence |
| DELETE_CONFLICT | This delete was not applied. Your draft is still here. | คำขอลบครั้งนี้ไม่มีผล ฉบับร่างของคุณยังอยู่ | Changed, app.js:2149–2157 |
| CHECKING | Checking the latest saved values… | กำลังตรวจสอบค่าล่าสุด… | Reuse, app.js:2180 |
| CHECK_FAILED | The latest values could not be read just now. Load the latest values to try again. | อ่านค่าล่าสุดไม่ได้ในขณะนี้ โหลดค่าล่าสุดเพื่อลองอีกครั้ง | Reuse, app.js:2183–2184 |
| SELECTION_UNKNOWN | Load the latest values to see which profile is active before changing the selection or deleting a saved profile. | โหลดค่าล่าสุดเพื่อดูว่าโปรไฟล์ใดกำลังใช้งาน ก่อนเปลี่ยนการเลือกหรือลบโปรไฟล์ที่บันทึกไว้ | Changed, app.js:2144–2148 |
| LOAD_REQUIRED | Load the latest values before continuing. | โหลดค่าล่าสุดก่อนดำเนินการต่อ | New |
| REVIEW_FIRST | Review the latest values in this notice before continuing. | ตรวจสอบค่าล่าสุดในข้อความนี้ก่อนดำเนินการต่อ | New |
| REVIEW_READY | Review the latest saved values below. | ตรวจสอบค่าล่าสุดที่บันทึกไว้ด้านล่าง | New |
| KEEP_HINT | Your draft stays here. Review these values and choose the action again when ready. | ฉบับร่างของคุณยังอยู่ ตรวจสอบค่าเหล่านี้ แล้วกดคำสั่งอีกครั้งเมื่อพร้อม | Changed, based on app.js:2206–2209 |
| VERSION_CHANGED_PROFILE | The saved profile has a new version, but its saved values are unchanged. | โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน | New, replaces VERSION_CHANGED |
| VERSION_CHANGED_SELECTION | The active selection has a new version, but the active profile is still “{selection}”. | การเลือกโปรไฟล์ที่ใช้งานเป็นรุ่นใหม่ แต่โปรไฟล์ที่ใช้งานยังเป็น “{selection}” | New, replaces VERSION_CHANGED |
| VERSION_CHANGED_NO_SELECTION | The active selection has a new version, but there is still no active profile. | การเลือกโปรไฟล์ที่ใช้งานเป็นรุ่นใหม่ แต่ยังไม่มีโปรไฟล์ที่ใช้งาน | New, same rule when both pairs have no active profile |
| GONE_HINT | This profile no longer exists on the server. You can duplicate the draft or discard it. | โปรไฟล์นี้ไม่มีอยู่บนเซิร์ฟเวอร์แล้ว คุณทำสำเนาฉบับร่างหรือทิ้งฉบับร่างได้ | Changed, confirmed absence only |
| STAGED_ABSENT | No saved copy was found for this draft. | ไม่พบโปรไฟล์ที่บันทึกไว้สำหรับฉบับร่างนี้ | New |
| REJECTED | The server rejected the request. | เซิร์ฟเวอร์ปฏิเสธคำขอ | New fallback; append localized code detail if safe |
| SIGN_IN | Sign in or pair again to continue. | เข้าสู่ระบบหรือจับคู่ใหม่เพื่อดำเนินการต่อ | Existing auth wording, shortened |
| UNKNOWN_SAVE | Could not confirm whether the profile was saved. Check the latest values before trying again. | ยืนยันไม่ได้ว่าบันทึกโปรไฟล์สำเร็จหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง | New |
| UNKNOWN_ACTIVATE | Could not confirm whether the active selection changed. Check the latest values before trying again. | ยืนยันไม่ได้ว่าการเลือกโปรไฟล์ที่ใช้งานเปลี่ยนหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง | New |
| UNKNOWN_DELETE | Could not confirm whether the profile was deleted. Check the latest values before trying again. | ยืนยันไม่ได้ว่าลบโปรไฟล์สำเร็จหรือไม่ ตรวจสอบค่าล่าสุดก่อนลองอีกครั้ง | New |
| DELETE_PARTIAL_CHECKING | The delete was only partly applied: part of the profile was already removed. Checking what remains… | ลบโปรไฟล์ได้เพียงบางส่วน: ข้อมูลบางส่วนถูกลบไปแล้ว กำลังตรวจสอบว่ายังเหลืออะไร | New |
| DELETE_PARTIAL_PROFILE_REMAINS | The delete was only partly applied. Part of the profile was already removed, and the profile is still in the saved list. | ลบโปรไฟล์ได้เพียงบางส่วน ข้อมูลบางส่วนถูกลบไปแล้ว และโปรไฟล์ยังอยู่ในรายการที่บันทึกไว้ | New |
| DELETE_PARTIAL_PROFILE_ABSENT | The delete was only partly applied. Part of the profile was already removed, and the profile is no longer in the saved list. | ลบโปรไฟล์ได้เพียงบางส่วน ข้อมูลบางส่วนถูกลบไปแล้ว และโปรไฟล์ไม่อยู่ในรายการที่บันทึกไว้อีกต่อไป | New |
| DELETE_PARTIAL_READ_FAILED | The delete was only partly applied: part of the profile was already removed. The remaining data could not be checked just now. Load the latest values before trying again. | ลบโปรไฟล์ได้เพียงบางส่วน: ข้อมูลบางส่วนถูกลบไปแล้ว แต่ตรวจสอบข้อมูลที่เหลือไม่ได้ในขณะนี้ โหลดค่าล่าสุดก่อนลองอีกครั้ง | New |
| LATEST | Latest values loaded. | โหลดค่าล่าสุดแล้ว | Existing behavior, stable result |
| DELETE_CONFIRM | Delete the profile “{profile}”? | ลบโปรไฟล์ “{profile}” หรือไม่ | Reuse, app.js:2561–2563 |
| DELETE_DRAFT | Delete “{profile}” and discard its unsaved changes? | ลบโปรไฟล์ “{profile}” และทิ้งการแก้ไขที่ยังไม่บันทึกหรือไม่ | New |
| DELETE_SELECTION | Active profile: {selection} | โปรไฟล์ที่ใช้งาน: {selection} | New second line for saved Delete confirmation |
| DISCARD_NEW | This profile has never been saved. Discard your changes? | โปรไฟล์นี้ยังไม่เคยบันทึก ต้องการทิ้งการแก้ไขหรือไม่ | Reuse wording, app.js:2718 |
| DISCARD | Discard your changes? | ทิ้งการแก้ไขหรือไม่ | Existing action wording |
| DISCARD_LATEST | Load the latest values and discard the current draft? | โหลดค่าล่าสุดและทิ้งฉบับร่างปัจจุบันหรือไม่ | New explicit confirmation |
| STAGED | Draft created. Remember to save it. | สร้างฉบับร่างแล้ว อย่าลืมกดบันทึก | Changed, covers New and Duplicate |
| STAGED_BACKGROUND | Draft added. Open it from the profile list. | เพิ่มฉบับร่างแล้ว เปิดได้จากรายการโปรไฟล์ | Changed |
| STAGE_FAILED | Could not create a draft. | สร้างฉบับร่างไม่ได้ | New fallback |
| LOAD / KEEP / BACK | Load latest values / Keep my draft / Back to comparison | โหลดค่าล่าสุด / เก็บฉบับร่างของฉัน / กลับไปเปรียบเทียบ | Reuse, app.js:2203–2217 |
| REVIEW_SAVE | Save my draft over the latest version | บันทึกฉบับร่างทับค่าล่าสุด | Reuse wording |
| REVIEW_ACTIVATE | Activate the reviewed version | เปิดใช้งานโปรไฟล์รุ่นที่ตรวจแล้ว | Changed to identify profile content |
| REVIEW_DELETE | Delete the reviewed version | ลบโปรไฟล์รุ่นที่ตรวจแล้ว | Changed to identify profile content |
| SELECTION_OBSERVED / SELECTION_UNKNOWN_LABEL / SELECTION_NONE | Latest active profile / Active profile unknown / No active profile | โปรไฟล์ที่ใช้งานล่าสุด / ยังไม่ทราบว่าโปรไฟล์ใดกำลังใช้งาน / ไม่มีโปรไฟล์ที่ใช้งาน | Existing terms, unknown is new |
| TARGET_RESULT | {profile} — {result} | {profile} — {result} | New wrapper for detached result |

Compare the old saved base to the inspected profile to identify changed stored fields. Also show the current draft alongside the inspected profile when it differs from the base. Keep established comparison field labels in public/app.js:1927–2137 (profile name, full blocklist and reasons, departments, choices, thresholds, strategy, maximum effort, swarm, auto-pick and department rules). Include changed values for any additional projected editable field. Reuse existing None labels. User-entered names and opaque projected labels stay as supplied. For changed selection use original captured and read selection names, never picker labels. For Activate/Delete, mark which changed independently by comparing the attempted profile token to the inspected present profile token and the attempted selection token to the inspected known selection token. If a read lacks a proof, label that component unavailable instead of calling it equal. When both differ show both comparisons. If profile is absent, show absence plus the same independent selection comparison, including changed id, unchanged pair, version-only, known none and Unknown. Department blocked-rule differences render both sides as separately labeled rule lists; keep the structural field comparison and do not format both sides as joined strings. Keep comparison scrolling and wrapping within the current notice and use real text labels in both languages.

**Equality texts.** These are all the places that say or imply that values are equal. `VERSION_CHANGED` and its sentence “The values shown are the same” are removed.

| Text | Compare | Show only when |
|---|---|---|
| VERSION_CHANGED_PROFILE | The old saved base with the inspected saved profile. Take content and revision from the same pair on each side. Never use the draft. | Both are saved pairs, the revisions differ and every compared field is equal. Not for N or an absent target. |
| VERSION_CHANGED_SELECTION, VERSION_CHANGED_NO_SELECTION | The attempted selection pair with the selection from the same inspected read. | Activate or Delete notice, both known, revisions differ and the active id is the same (or none in both). {selection} is the name from the inspected read. |
| Existing “The active profile selection is unchanged.” | Same two selection pairs. | Both known, and id and revision are both equal. |
| Existing “The active profile selection changed…” | Same two selection pairs. | Both known and the ids differ. A new version alone uses the sentence above. |
| Existing “The latest profile values match your draft.” | The current draft with the inspected profile. | Every compared field is equal. It speaks about the draft only and can stand beside VERSION_CHANGED_PROFILE. |
| SELECTION_UNKNOWN_LABEL | None. | Either selection is Unknown. Say only that it is unknown: not changed, unchanged or SELECTION_NONE. |
| SAVE_CONFLICT, ACTIVATE_REJECTED, DELETE_CONFLICT | None. | They speak only about this request, never about the saved values. |
| LATEST, REVIEW_READY, KEEP_HINT, REJECTED, UNKNOWN_* and rollback errors | None. | They make no statement about equality. |

Compared fields are the name, every blocklist rule in order (provider, model, effort, reason), every normalized department field, and any additional projected editable field. Ignore rule ids, savedAt and revisions. One field-value comparison supplies the profile equality sentence, the draft equality sentence and the displayed difference list. Compare rule and choice components structurally, never through joined display text. Show department-rule sides as separate lists so separator text in a reason cannot make the two sides look identical. Show profile and selection changes independently. When selection ids differ, render the acted and latest names in separate labelled fields, with quoted names, so the name boundary remains visible in both EN and TH; a missing selection has its own labelled value that remains distinct from a real name equal to that label. Escape values with the shipped Unicode-property rule: Default_Ignorable_Code_Point, control, format, surrogate, private-use, unassigned and separator characters are escaped except ordinary U+0020. A dirty draft changes neither comparison; its differences from the latest values are listed separately under “Your draft”. After a server restart both versions change, so both comparisons can appear.

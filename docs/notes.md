# Running notes (source material for the README)

Decisions, limitations and findings, recorded as they happen so M7 is assembly rather than recall.

## Identity model

- **Element id** `{site, counter}`: counter is a Lamport timestamp. Used only for ordering and for references
  (`origin`, `target`, cursor anchors). Lamport counters jump forward on receipt, so they are NOT contiguous per site.
- **Op envelope** `{site, seq}`: `seq` is contiguous from 1 per site and is carried by every op, deletes included.
  The state vector is `site -> max contiguous seq`. Dedupe, causal buffering, the server's ingest rules and
  the SQLite unique index `(doc_id, site, seq)` all key off the envelope, never the Lamport counter.
- `HEAD = {site: '', counter: 0}` is a sentinel "element" before the document start.
- Site ids must be non-empty and must not be an `Object.prototype` member name (`constructor`, `__proto__`, ...).
  State vectors are plain objects, so such a site id would read inherited values through `sv[site] ?? 0`.
  Site ids come from untrusted clients, so both the CRDT and the protocol validators reject them.

## CRDT (RGA)

- Insert rule: start right after the origin, skip every following element with a GREATER id (counter, then site),
  insert before the first smaller one. Descendants always have larger counters than their ancestors, so the scan
  skips whole sibling subtrees and never leaves the origin's subtree.
- Delete = tombstone flag. Idempotent, commutes with everything. A delete whose target has not arrived is buffered.
- Causal delivery: an op applies when `seq == sv[site]+1` AND its dependency (insert: origin, delete: target) exists.
- Elements are single Unicode code points. Lone surrogates are rejected (they are not valid in JSON/UTF-8).
  A ZWJ emoji sequence is several elements; deleting one of them can break the glyph. Grapheme-cluster awareness
  is future work.
- Cursor anchor X means "immediately AFTER element X"; HEAD means the start. A tombstoned anchor resolves to
  the position after the nearest surviving predecessor. An anchor whose element has not arrived resolves to `null`.
- Snapshots include tombstones: later ops may reference tombstoned elements as origins.
- `mergeSnapshot` is a join: idempotent, commutative, associative (property-tested), so it is safe to merge a
  snapshot into a replica that has unsynced local edits.
- `Doc.opsSince` returns `null` after a snapshot restore/merge (the log no longer has the history). The server
  therefore never uses it; reconnect diffs come from the Store's op log.

## Interleaving behaviour (pinned by tests)

- Forward typing (each char inserted after the previous) is a chain of children: two concurrent runs at the same
  position stay contiguous (`A{40}B{40}` or `B{40}A{40}`), also under random delivery order.
- Repeated insertion at the SAME index (typing backwards, or always at position 0) creates siblings of one origin.
  Two such concurrent runs interleave character by character (`BABA...`) when the clocks run in lock step.
  This is a known RGA limitation; Fugue/FugueMax fix it. Documented, not fixed.

## Server / protocol

- Server is a relay + persister. The per-room `Doc` is used ONLY to build snapshots; it is never consulted to accept
  or reject an op.
- Ingest per site, `last` = highest stored seq: `seq <= last` duplicate (not stored, not rebroadcast, still acked);
  `seq == last+1` persist -> broadcast -> ack; `seq > last+1` reject the WHOLE batch and send `resync{fromSeq}`.
- `ack{site, seq: N}` = "the server has durably stored every op from `site` with seq <= N". Nothing about delivery
  to other clients. Clients keep ops in the outbox until acked and resend all unacked ops after reconnecting.
- Reconnect: client sends its state vector; server answers with the Store's op diff, or a snapshot if the log was
  compacted past the client (`Store.opsSince` returns `null`). The client MERGES the snapshot, so its own unacked
  edits survive.
- Validation: every frame is parsed by hand-written guards. Malformed input closes only that socket (1008);
  oversize frames are closed by `ws` (1009); binary frames get 1003. Limits: 1 MiB per frame, 5000 ops per message,
  docId `[A-Za-z0-9_-]{1,64}`, name <= 40 chars. Validators also enforce `id.counter > origin.counter` and
  `id.site == op.site`, because the server relays ops WITHOUT applying them, and an op that would make a client's
  `apply` throw must never be stored or forwarded.
- An op batch must contain only the sender's own site (otherwise 1008).
- One live connection per `(room, site)`: a newer connection supersedes (closes) the stale one.
- `Store` is synchronous by design (better-sqlite3 is synchronous), which makes persist -> broadcast -> ack trivially
  ordered with no interleaving between concurrent messages. An async backend (Postgres) would need a per-document
  serialization queue. Listed as future work.

## Known limitations (so far)

- **Fresh site id per page load.** A reload loses unsynced offline edits (they exist only in memory). Reusing a site
  id would need the server to report the client's last durable seq so numbering can continue.
- `Doc` stores elements in an array: index<->id lookup and splices are O(n). A balanced tree / skip list would be O(log n).
- No tombstone GC. Safe GC needs causal stability (every replica has seen the delete and no concurrent op can
  still reference the tombstone as an origin), which requires tracking every replica's state vector, and
  offline/unknown replicas make that unbounded. Documented as future work.
- Run-length merging is optional and only attempted after M7, and only if all property tests pass with it.

## Test environment finding (honest note)

On Node 24.15 / Windows / vitest 2.1.9 the WebSocket integration suite intermittently died with
`Worker exited unexpectedly` (exit code `0xC0000409`, a native fast-fail) in roughly 5-15% of runs.

Evidence it is the runtime and not the code:

- No assertion ever failed; the whole worker process was killed, so there is no JS error or stack trace.
- It happened with both the `forks` and `threads` pools and was not tied to any single test (removing the oversize-frame,
  binary-frame and validation groups did not fix it).
- The same hostile-input traffic replayed in plain Node (300 iterations), a no-app-code `ws` churn test, and a relay
  boot/close loop inside vitest did NOT reproduce it.
- **On Node 22 LTS: 0 crashes in 53 runs** (45 server-suite runs + 8 full-suite runs, all 95/95 passing), versus several
  crashes in a comparable number of Node 24 runs.

Conclusion: not proven to be a Node 24 bug (no minimal repro), but strongly correlated with it. Recommendation: develop and run
tests on **Node 22 LTS**. No code mitigation was added (a retry would hide real failures). Failures that carry an assertion
message are real; a bare "Worker exited unexpectedly" on Node 24 is this known environment issue.

## M3: client editor

### Layering (everything below the React line is pure and fuzzable)

| Layer | File | Knows about |
|---|---|---|
| Binding | `apps/client/src/binding.ts` | strings, `Doc`. No React, no DOM, no I/O. |
| Engine | `apps/client/src/collab.ts` (`CollabClient`) | socket (injected), timers (injected), outbox, backoff. |
| Glue | `apps/client/src/controller.ts` (`EditorController`) | events from a text widget; no DOM types. |
| React | `useCollab.ts`, `Editor.tsx`, `App.tsx` | lifecycle + `useSyncExternalStore`; nothing else. |

### Binding decisions

- **Two coordinate systems, converted explicitly.** DOM `selectionStart/End` are UTF-16 units; the CRDT indexes code points.
  `utf16ToCp` / `cpToUtf16` are the only conversion points. Tested with emoji, a ZWJ family (5 code points / 8 units), flags.
- **Edit detection = predict, then verify.** `beforeinput` (`inputType`, `data`, selection) predicts the edit. The prediction is
  used ONLY if applying it to the old text gives exactly the textarea's new value. Otherwise (browser deleted a whole grapheme,
  autocorrect, paste with `data === null`, undo substitutes, drops) fall back to a code-point prefix/suffix diff.
  This is what makes trusting `beforeinput` safe. Mutant "trust the prediction without verifying" fails 17 tests.
- **Repeated text ("aa" -> "aaa").** For a pure insert/delete every position in the ambiguous window yields the same text. In the
  `beforeinput` path the selection disambiguates (caret in the middle inserts in the middle). In the diff fallback the caret
  AFTER the edit picks the position. Without any caret the leftmost position is chosen (still the right text).
- **Sanitizing happens before the CRDT.** CRLF/CR -> LF; lone surrogates -> U+FFFD. The controller then rewrites the textarea to the
  normalized document text and keeps the caret (`mapSelectionToDoc`).
- **Selections anchor to element ids** ("immediately AFTER X", HEAD = start). Consequences, by design: a remote insert exactly AT
  the caret lands after it (caret stays); a remote insert at the very start of a non-collapsed selection becomes part of it.
- **Uncontrolled textarea.** A controlled one would wipe IME composition and fight the caret. The DOM owns the value while the
  user types; the controller publishes a new value only when the document text differs from the DOM (remote change or
  normalization), applied in `useLayoutEffect` so the caret never visibly jumps.
- **Undo/redo is disabled** (option (a)): `beforeinput` with `historyUndo`/`historyRedo` is cancelled. Setting `.value`
  programmatically destroys the native undo stack, and a meaningful "undo MY last edit" in a shared document needs per-user op
  tracking. Listed under known limitations. A local-only undo stack is future work.
- **IME.** Between `compositionstart` and `compositionend` DOM changes are ignored and REMOTE changes are held (so the DOM is not
  rewritten under the IME). At `compositionend` the net change is applied as one edit via the diff path, then held remote
  changes are applied in order.

### CollabClient decisions

- **Optimistic and non-blocking.** `localOps()` runs after the doc was already edited. Ops are batched into one `op` message per
  frame (`setTimeout(16)`, not `requestAnimationFrame`, so it still fires in a background tab). Offline typing just stays in the outbox.
- **Outbox invariant.** An op leaves the outbox only when `ack{seq >= op.seq}` arrives. The FIRST ack after (re)joining carries
  the server's stored seq for our site, and everything above it is (re)sent. So a drop mid-send needs no special case.
  Server dedupe on `(docId, site, seq)` makes resends harmless; the integration test asserts the store appended each seq exactly once.
- **`resync{fromSeq}`** trims below the gap (the server has it) and resends from `fromSeq`. If those ops were already discarded
  locally the error is surfaced in `lastError` instead of looping.
- **Backoff** is `random() * min(max, base * 2^attempt)` (full jitter) and resets to 0 on a successful join.
- **Nothing fails silently.** Server `error` messages, malformed frames, and abnormal close codes land in `lastError` (shown in the UI).
- **StrictMode.** The effect connects in a microtask that the first cleanup cancels, and cleanup uses `goOffline()`, not
  `destroy()`: StrictMode runs effect -> cleanup -> effect on the same instance, and `destroy()` is permanent.

### Bugs the tests found (worth telling in an interview)

1. **DOM != doc for one notification.** `applyLocal` called `collab.localOps()` (which notifies subscribers) BEFORE making the
   textarea consistent, so a subscriber saw the doc ahead of the DOM. Found by the fuzz test's per-notification invariant.
   Fix: publish the view first, then queue the ops.
2. **Mutation testing leaked a mutant.** An interrupted mutation run left a mutant in `collab.ts`. Lesson: mutate with a
   script that always restores in `finally`, and `grep` for leftovers before reporting. (Done; final scan is clean.)
3. **PowerShell `ConvertTo-Json` writes a UTF-8 BOM** which Vite's JSON loader rejects (`Failed to load PostCSS config`).
   Root `package.json` is now written without a BOM.

### Test layout (client)

- `binding.test.ts` 39: conversions, each edit type, emoji/ZWJ, CRLF, repeated text, replace-selection, surrogate sanitizing, caret anchoring.
- `controller.test.ts` 20: simulated textarea: typing, paste, IME, undo policy, remote caret preservation.
- `collab.test.ts` 30: fake socket + manual timers: outbox, ack trim, resend, resync, backoff, offline toggle, held remote.
- `net.integration.test.ts` 8: FUZZ (3 and 2 clients, real binding, real relay, real WebSockets, DOM == doc after every step) and
  mid-send connection kills (frames 1, 2, 1+2+3+5) asserting no lost / no duplicated ops.
- `editor.dom.test.ts` 9: the real React components in jsdom (native listeners, `useLayoutEffect` caret restore, StrictMode single socket).
- Waits are event-driven (`subscribe` callbacks). `waitUntil` has a watchdog that only converts a hang into a readable failure.

### Mutants (client)

All fail the suite: UTF-16->cp conversion off-by-one (12 tests), cp->UTF-16 (7), skip ack-based outbox trim (13), resend from seq 0
ignoring the server's ack (7), selection not re-resolved after remote edits (19), diff ignoring the caret (17), no lone-surrogate
sanitizing (2), trusting `beforeinput` without verification (17).

### Known limitations (client)

- No undo/redo (see above). Site id is per page load: a reload drops unsynced offline edits.
- ZWJ sequences / flags are several elements; a remote delete or concurrent edit can split a grapheme. Not grapheme-cluster aware.
- Remote text inserted at the caret lands after it (anchor rule), which is the usual collaborative-editor behaviour but worth knowing.
- A remote change rewrites `textarea.value`, which on some browsers resets scroll position. Mitigation (preserve `scrollTop`) is not done.
- Spellcheck is off (it would also fire `insertReplacementText`, which IS handled via the diff path).

## M4: presence, cursors, heartbeat

### Design

- **Presence is ephemeral and never touches the op log, the state vector or snapshots.** It lives in a per-room
  `siteId -> {name, color, anchor, head, lastSeen}` map on the server and in a peer table on each client.
  A restart starts with an empty table. Pinned by a `CountingStore` test (zero store writes from presence).
- **Cursors are CRDT anchors ("immediately after element X", HEAD = start), never integer indexes.** An index is only ever
  derived on the receiver, from the document it has RIGHT NOW (`resolvePeers`), and re-derived on every document change
  (memoised on `(peer table, docRev)`; `docRev` is bumped by local ops, remote ops and held-ops resume).
- **Resolution rules:** delivered+visible -> just after it; tombstoned -> after its nearest surviving predecessor;
  undelivered -> `null` = the cursor is HIDDEN, never snapped. A selection with one undelivered endpoint is hidden too.
  A selection whose ends collapse renders as a caret.
- **Ordering invariant (written next to the tick in `server.ts`):** ops are broadcast immediately, presence on a later
  tick (`presenceTickMs`, coalesced to the latest per site). So presence is never delivered before the ops it references.
  The client mirrors it: every presence send flushes the outbox first. Test: an insert and a presence anchored on it sent back
  to back, the observer never sees presence first.
- **Server picks colors** from a fixed palette, least-used in the room. The client `join` has no `color`; a stray one is ignored.
- **Names** are sanitized server-side (`sanitizeName`: strip control/surrogate/bidi chars, trim, 32 code points, "Anonymous <animal>"
  fallback seeded by site id). Renaming = the optional `name` on a client `presence` message; the server echoes the sanitized one.
- **Supersede:** a new connection for the same site closes the old socket with 1008 and the peer is replaced in place (color and
  cursor kept). No `leave`, one upsert. The client does NOT reconnect-loop on that close: status `superseded`, stays offline until
  `goOnline()`. (Two tabs never collide in practice: the site id is random per page load.)
- **Heartbeat:** client pings every 10 s; ANY inbound frame counts as liveness (a big sync ahead of the pong must not kill a healthy
  link). Server evicts a conn silent for `interval * missLimit` (30 s) with close 4000 "heartbeat timeout"; the client abandons a silent
  socket after 15 s with 4001 and reconnects. `leave` is broadcast exactly once even if the socket's own `close` fires afterwards
  (`dropConn` detaches `conn.room` first). Clock and intervals are injectable (`Scheduler` on the server, `Timers` on the client).
- **Limits (all in `LIMITS`, all injectable):** 50 peers/room (room_full + close 1013); 30 presence msgs/s/socket (excess dropped,
  close 1008 only after 5 consecutive seconds over); a malformed presence closes only that socket.
- **Reconnect:** client wipes the peer table on ANY disconnect (a stale list is worse than none), re-sends its cursor after every
  join ack (null included), and a rename made offline rides on the next join.
- **Rendering:** a hidden mirror `<div>` with the textarea's font/padding/border/line-height/width/scroll holds the same text with
  empty marker spans; carets = marker rects, selections = `Range.getClientRects()` merged to one rect per visual line. Overlay is
  `pointer-events: none` + `aria-hidden`. Names are React text children only (no `dangerouslySetInnerHTML`, nothing in a style
  string/selector); colors go through `safeColor` (`^#[0-9a-f]{6}$` else grey).

### Bugs found while building M4 (worth telling in an interview)

1. **The fuzz found a protocol-level cursor bug.** After a REMOTE delete removed the element under my caret, my local caret
   correctly re-anchored on its surviving predecessor P, but the cursor I had ANNOUNCED stayed anchored on the tombstone X.
   A concurrent insert between P and X then rendered on the wrong side of my caret for every peer. Symptom in the fuzz:
   `s1 sees s0 at 5..5, but s0's own selection is 4..4`. Fix: `EditorController.remoteMutation` re-announces the (possibly
   re-anchored) selection. Deterministic regression test in `collab.presence.test.ts`, confirmed to fail without the fix.
   Lesson: an anchor stored on the wire is a promise about the document at that moment; when the local replica changes what the
   caret anchors to, the promise must be renewed.
2. **Escape in the name box renamed you.** `Escape` called `blur()`, `onBlur` ran `commit()` synchronously with the STALE draft
   (state updates are not applied yet) and sent the half-typed name. Found by the new DOM test. Fix: a `cancelled` ref makes that blur a cancel.
3. **Test bug:** `'xé😀'[i]` indexes UTF-16 units and produced a lone surrogate; use an array of code points.
4. **Test-time reasoning bug:** `ManualTimers.advance(10_000)` itself fires the pending reconnect timer, so a following
   `fireTimeout()` threw "no pending timeout". A "pong inside the window" test had a vacuous assertion; rewritten to assert
   ping -> pong inside window -> still online and not closed.
5. **Eviction vs. close double-leave.** Heartbeat eviction removes the conn from `conns` before `dropConn`, and `dropConn` detaches
   `conn.room` first, so the later `close` event is a no-op. A redundant `discardRoomIfEmpty` in the room-full path was removed.
6. **Tooling:** a "revert the fix, run, re-apply" check using `git diff > $env:TEMP\x.patch` produced an EMPTY patch on PowerShell 5.1
   (redirect encoding), so the fix was reverted and not restored until I noticed and re-applied it by hand. Use `git stash` or
   `git diff --output=<file>` for that pattern instead.

### Tests added in M4

- `packages/protocol` validate: 16. Server `presence.integration.test.ts`: 27 (real WebSockets + `ManualScheduler`).
- Client `presence.test.ts` 33 (pure resolution, emoji/ZWJ, replicas-agree property), `collab.presence.test.ts` 40
  (peer table, re-resolution, outgoing throttle/ordering, rename, disconnect, heartbeat, superseded, controller wiring, regression),
  `presence.dom.test.ts` 39 (`RemoteCursors` structure with a fake `Measurer`, XSS/CSS-injection names and colors, `OnlineList`
  rename flow, localStorage helpers, `safeColor`, `mirrorSegments`, `selectionToCursor`).
- **Presence in the real-server fuzz** (`net.integration.test.ts`): clients move/extend selections randomly. After EVERY step,
  for every observer Y and peer X: what Y draws is either hidden (an anchor Y has not received) or exactly where an INDEPENDENT oracle
  (walk of `toSnapshot()` nodes, not `resolveAnchor`) puts X's anchors. At quiescence, every Y draws every X at exactly the
  range X sees for its own caret. Presence arrives on a trailing edge, so convergence is awaited event-driven.

### Mutants (M4): all six required mutants killed

| # | Mutant | Failing tests |
|---|--------|---------------|
| 1 | `selectionToCursor` sends integer indexes as anchors | 12 |
| 2 | `remoteCursors()` memo ignores `docRev` (no re-resolve after ops) | 4 |
| 3 | `resolveAnchor` returns the successor position for a tombstone | 17 |
| 4 | Server heartbeat eviction disabled | 4 |
| 5 | `leave` not broadcast in `dropConn` | 8 |
| 6 | Presence cursor written to the op log (`store.appendOps`) | 1 ("never persisted") |

Each was applied alone, run, restored with `git checkout -- <file>`, and verified with `git status` + a grep for leftovers.
Mutant 6 is killed by exactly one test, so the "presence never persisted" guarantee rests on a single assertion; M5 (a real
SQLite store) should strengthen it by also asserting row counts.

### Known limitations (M4)

- No idle/away state: a peer is "online" while its socket is alive, even if its tab is in the background.
- Cursor labels are approximate under heavy browser zoom, and label placement uses viewport top 0 (it flips below near the top of
  the TEXTAREA, not of the scrolled page).
- The overlay assumes the textarea may be resized (`resize: both`); the mirror re-syncs on `ResizeObserver`, but a resize drag that
  does not trigger a layout (rare) may lag one frame.
- Presence resolution is O(n) per peer per document change (`Doc.resolveAnchor` walks the node list). Fine at demo scale; an
  id -> index structure would be the fix.
- Presence is not authenticated: any client can claim any name (sanitized) and any site can be superseded by a client that
  knows its site id. Out of scope (no auth), listed as future work.
- jsdom has no layout, so the real `measureDom` is only verified by eye (checklist below).

### Manual by-eye checklist (pixel alignment is not unit-testable)

Overlay alignment, per remote peer (use a second tab typing into the same doc):

1. **Scroll:** paste ~200 lines, scroll the textarea; the remote caret/selection stays glued to the same characters.
2. **Resize:** drag the textarea corner (`resize: both`) and resize the window; carets re-wrap with the text, no drift.
3. **Wrapped lines:** a selection spanning a wrapped paragraph draws one rect per visual line, none over the gaps.
4. **Blank lines / trailing newline:** a caret after a final `\n` sits on the new empty line, not one line up.
5. **Labels near edges:** at the first line the label flips BELOW the caret; near the right edge it grows leftwards; it fades out
   after a moment and re-appears when the peer moves.
6. **Emoji:** a caret after `😀` or a ZWJ family emoji sits after the whole glyph, not inside it.
7. **Zoom 150%/200%:** carets stay on the right line (labels may be a few px off: known).

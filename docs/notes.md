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
- **On Node 22 LTS: 0 worker crashes in 53 runs** (45 server-suite runs + 8 full-suite runs, all 95/95 passing at the time; that count says nothing about assertion failures, and a separate flake, "chaos flake" below, was found later), versus several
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
3. **Test bug:** `'xÃƒÂ©Ã°Å¸Ëœâ‚¬'[i]` indexes UTF-16 units and produced a lone surrogate; use an array of code points.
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
2. **Resize:** resize the browser window (the textarea no longer has a drag handle since the UI polish pass: `resize: none`); carets re-wrap with the text, no drift.
3. **Wrapped lines:** a selection spanning a wrapped paragraph draws one rect per visual line, none over the gaps.
4. **Blank lines / trailing newline:** a caret after a final `\n` sits on the new empty line, not one line up.
5. **Labels near edges:** at the first line the label flips BELOW the caret; near the right edge it grows leftwards; it fades out
   after a moment and re-appears when the peer moves.
6. **Emoji:** a caret after `Ã°Å¸Ëœâ‚¬` or a ZWJ family emoji sits after the whole glyph, not inside it.
7. **Zoom 150%/200%:** carets stay on the right line (labels may be a few px off: known).

## M5: SQLite persistence, snapshots, compaction

### Design

- **One contract, two implementations.** `Store` (`apps/server/src/store.ts`) has `InMemoryStore` and `SqliteStore`. The decision logic is
  not duplicated: `planAppend` (idempotency / conflict / gap), `checkSnapshotAcceptable`, `behindFloor` and `encodeOp` are shared functions
  both stores call. The parametrized suite `test/store.contract.ts` runs against both (plus SQLite as `:memory:` and as a WAL file).
  "Any difference between the two stores is a bug in one of them" is enforced, not just stated.
- **Schema (user_version = 1).**
  `ops(doc_id, site, seq, counter, payload, PRIMARY KEY(doc_id, site, seq))` and
  `snapshots(doc_id PRIMARY KEY, state_vector, payload, created_at)`.
  - The PK *is* the idempotency key. Replay order is the implicit rowid (live rows only ever get larger rowids, compaction deletes without
    renumbering, so "appended earlier" == "smaller rowid"). `AUTOINCREMENT` was not needed: it only guarantees that rowids of *deleted*
    rows are never reused, which nothing here depends on.
  - **The compaction floor is the snapshot row's `state_vector` column**, not a separate table. The floor and the snapshot that justifies it
    are written by one statement, so they cannot disagree and "advance the floor" cannot be forgotten. (Mutant 5 shows the suite would
    notice if it were.) The column duplicates the vector inside the payload; a mismatch is reported as corruption on load.
  - The durable state vector is *derived* (per site: max(floor, max seq in `ops`)). No counters to keep in sync.
- **Versioning.** `PRAGMA user_version`. Startup: newer than the code knows -> `StoreError('schema')`, database untouched. Version 0 but
  already has tables (not our file) -> refuse, untouched. Older -> run `MIGRATIONS[v]` each in its own transaction *including* the version
  bump, so a crash mid-migration leaves the old version.
- **Relay is the only place that knows about rooms.**
  - Load = latest snapshot, then the log tail through `Doc.apply`, then **checks**: `pendingCount() === 0` and replayed state vector ==
    the store's. Either failing means "the log references an element that is not there" (lost/damaged row).
  - Any load failure (corrupt row, schema, failed check) -> `error{code:'room_unavailable'}` + close 1013 for **that socket only**, logged
    loudly (`ERROR room "x" failed to load ...`). It is not cached: fix the row and the next join works. Other rooms and the process are
    unaffected (tested with two rooms in one DB).
  - Idle unload: when the last client leaves, `Scheduler.after(idleRoomMs)` (default 30 s, injectable); a rejoin inside the window cancels
    it and does not touch the store. On `close()` rooms are dropped immediately (no timers left behind: every test asserts `sched.pending === 0`).
  - `opsSinceSnapshot` is **seeded with the replayed tail length**, so a restart doesn't reset the "snapshot every N ops" counter
    (otherwise a server that restarts often would never compact).
- **Order is still persist -> broadcast -> ack**, and the snapshot is taken *after* the ack. The ack must not wait for an O(n) snapshot, and a
  failing snapshot must not turn an already-true ack into an error. A failed snapshot is logged, the counter is reset (retry after another
  `snapshotEveryOps`, not on every batch), and the log simply keeps growing. Tested with an injected failure.
- **The whole op batch goes to the store, duplicates included** (the relay used to pass only the "fresh" ops). Otherwise the store's
  conflict check could never fire: a client that lost its state and reuses `(site, seq)` with different content is now closed with a
  protocol error (1008) instead of being silently acked as a "duplicate" whose content was never compared.
- **Presence never touches the DB.** Nothing in the presence path calls the store. Test: 300 presence messages (with unique marker names) from two
  clients plus a leave, then the *entire* `ops` and `snapshots` tables (all columns), the state vector and the row counts are identical, and the
  marker string appears in no stored payload. Mutant 7 (write a snapshot on cursor change) is caught by it.
- **DB location**: `DB_PATH` env var, default `data/docs.db` **at the repo root** (resolved from the source file's location, not from the cwd:
  `npm run dev` runs with the workspace dir as cwd and a cwd-relative default would silently create `apps/server/data`). `data/` and `*.db*` are gitignored.
  `SNAPSHOT_EVERY_OPS` env var exists mainly so the crash test can force compaction within a few dozen ops.
- **`npm run db:inspect [-- path] [-- --ops]`** prints, per document: op rows, snapshot size/age, the floor, state vector, element/tombstone counts, text.
  It goes through `SqliteStore` (so it applies the same validation as the server) and a separate read-only connection for the physical facts.
  Safe while the server runs (WAL).

### Durability choice: `journal_mode=WAL`, `synchronous=FULL`

Ack means "durably stored", so the default is FULL.

- In WAL mode, `synchronous=NORMAL` does **not** fsync the WAL on every commit. A *process* crash is still safe (the OS has the bytes), but a
  *power loss* can lose the most recent commits (the database stays consistent, it just rolls back to an earlier point). That would be an
  acked-but-lost op, which this system must never produce.
- FULL fsyncs the WAL on every commit. Measured here (Windows, NVMe, Node 22, one transaction per 5-op typing burst, 300 commits):

  | synchronous | median | p95 | max |
  |---|---|---|---|
  | FULL (default) | 2.37 ms | 3.99 ms | 5.91 ms |
  | NORMAL | 0.20 ms | 0.67 ms | 2.55 ms |

  ~2 ms per commit is invisible to typing (the client applies edits optimistically and batches; the cost is ack latency, never keystroke latency)
  but it *is* ~10x on commit throughput and it blocks the event loop (the store is synchronous). The relay batches a client's burst into one
  transaction, which is what keeps this fine. If a deployment ever needs more throughput the knob is `new SqliteStore(path, {synchronous:'NORMAL'})`;
  the tradeoff above is the price. The property test uses NORMAL (it is about logic, and thousands of FULL commits would only slow it down).
- What is and is not tested: the crash test kills the process with SIGKILL, so it proves *process-crash* safety. It cannot prove power-loss
  safety (the OS page cache survives a process kill). That part rests on SQLite's documented WAL+FULL guarantee, not on a test here.

### Snapshot cost (measured; why `snapshotEveryOps` defaults to 1000)

Snapshot building is **synchronous and O(document size)** (all elements incl. tombstones, not O(ops)): it blocks the event loop for its duration.
`SqliteStore.saveSnapshot` = serialize + write + delete covered ops, one transaction. 20 % of elements are tombstones in these runs.

| elements | `toSnapshot` | `saveSnapshot` (serialize+write+compact) | `loadSnapshot` (parse+validate) | `Doc.fromSnapshot` | size on disk |
|---|---|---|---|---|---|
| 1 000 | 0.5 ms | 7 ms | 7 ms | 2 ms | ~0.6 MiB |
| 10 000 | 2.7 ms | 74 ms | 29 ms | 48 ms | ~8 MiB |
| 50 000 | 2.5 ms | 240 ms | 123 ms | 631 ms | ~35 MiB |

Reading it honestly:
- `toSnapshot` itself is cheap; the cost is JSON serialization + the write. 240 ms stall at 50k characters is a visible hiccup for every
  room on this process. That is the price of "one process, synchronous store".
- `Doc.fromSnapshot` is **super-linear** (50k elements: 631 ms vs 48 ms at 10k): `integrate` uses `Array.indexOf` + `splice` per node. Loading a very
  large document stalls the loop. The fix is an id -> index structure or a balanced tree; listed as a limitation, not done (a 50k-character
  document is far beyond this project's target).
- ~700 bytes per element on disk (JSON, field names repeated, tombstones kept). Compact binary encoding / run-length merging would cut this a lot.
- Default 1000: for a typical document a snapshot every 1000 ops costs single-digit ms, and keeps the replay tail (and log size) bounded to ~1000 rows.
  Snapshot cost depends on *document size*, not on `snapshotEveryOps`, so a large document wants a *larger* interval, not a smaller one.

### Bugs / surprises found while building M5 (worth telling in an interview)

1. **The old in-memory store was less strict than the real one would have been.** It trusted `appendOps` input blindly (no comparison of duplicates),
   computed the floor as a per-site max, returned `[]` for an unknown doc and let `saveSnapshot` raise the stored state vector. Writing the contract suite
   first exposed all of these; the fix was to extract one planner and make the *snapshot-ahead-of-the-log* case an error in both.
2. **The relay never let the store see duplicates**, so "conflicting duplicate" was dead code in the real path. Found when wiring the conflict check to
   the relay: sending only `fresh` ops to `appendOps` made a reused `(site, seq)` with different content look like a harmless duplicate.
3. **Idle-unload broke every presence test** (`sched.pending` was 1 at teardown): the room's unload timer outlived the relay. Fixed with a `closing` flag so
   shutdown unloads at once instead of arming a timer. Good catch by an assertion that exists precisely for this ("shutdown cancelled every timer").
4. **A test race, not a server bug:** `client.close()` resolves when the *client* sees the close, which can be before the *server's* close handler has run.
   Asserting `roomCount()` right after produced "expected 1 to be 0". The fix is event-driven (`leave()` waits for the server's reaction: the unload timer
   being armed, or the "unloaded" log line), not a sleep.
5. **Crash test, first version was flaky (4 of 5 runs failed) and the cause was my kill condition, not the server.** I killed after "N acks in total". The relay
   drains one socket's backlog before the next, so one client could be 30 acks ahead while another had none, and the assertion "every client has something
   acked" failed. Fixed by waiting until *every* client has made progress, then killing while the rest of the backlog is still in flight (10/10 runs pass).
6. **`tsx`'s CLI spawns a second process.** Killing the wrapper would leave the real server running (and holding the DB open). The crash test therefore runs
   `node --import tsx src/main.ts`, a single process, and asserts `signalCode === 'SIGKILL'`.

### Tests added in M5 (counts at the end of M5)

Full run on Node 22: **525 passed, 0 failed, 19 files**. New in M5: `store.memory` 28, `store.sqlite` 88 (contract x2 + SQLite specifics),
`validateSnapshot` 31, `persistence.integration` 25, `crash.integration` 1, `store.property` 3.
(Do not count from `--reporter=verbose`: it prints slow tests twice. Use `--reporter=json`.)

- **Property test** (`store.property.test.ts`): random commands over 3 replicas (insert, delete, flush outbox to the server, pull, compact, restart, redeliver duplicates)
  - three generators: general, compaction-heavy, long-offline. After **every step** it compares InMemoryStore, SqliteStore (real file) and an independent oracle
  (the list of accepted ops + per-site floor, sharing no code with either store) on 7+ probe state vectors. `opsSince` must be `null` (iff behind the floor)
  or *exactly* the missing ops in arrival order. After every `restart` the rebuilt document must equal the pre-restart snapshot, tombstones and clock included.
  At the end all replicas, the server Doc and a final reload must agree.

### Mutants (M5): all seven required mutants killed

Each applied alone, suite run, restored with `git checkout`, `git status` clean afterwards.

| # | Mutant | Killed by |
|---|---|---|
| 1 | `planAppend` ignores a conflicting duplicate (`if (false && ...)`) | contract suite (both stores, 4 failures in sqlite files + 2 in memory) + relay conflict test |
| 2 | Ack sent *before* `appendOps` | persistence "a batch whose persist FAILS is never acked" |
| 3 | `saveSnapshot` deletes covered ops but never writes the snapshot row | SQLite atomicity + contract + property + integration tests |
| 4 | `loadSnapshot` drops tombstones | property test (12 failures) + restart tests |
| 5 | `behindFloor` always false (floor never honoured: a partial diff is served) | contract, property, relay and persistence tests (20 failures) |
| 6 | Replay skips the log tail when a snapshot exists | persistence "restart replays exactly the tail" |
| 7 | Presence change writes a snapshot to the store | "presence never touches the database" + the presence CountingStore test |

Surprise worth noting: mutant 2 (ack before commit) is caught by *one* test, and only because that test makes the commit fail. A test that only checks
the happy path cannot distinguish "ack then persist" from "persist then ack" because both complete within one synchronous handler. The failing-commit test
is what gives the ordering claim teeth.

### Known limitations (M5)

- **Tombstone growth.** Tombstones are never collected; snapshots and replay cost grow with every character ever typed, not with the visible text.
  GC needs *causal stability*: a tombstone may be dropped only when every replica (including offline ones that may still reference it as an origin or
  cursor anchor) has seen the delete. With unbounded-offline clients and no membership list the server cannot know that, so GC is deliberately not done.
- **Snapshot size / cost** is O(elements) and JSON-encoded (table above); the stall is on the event loop.
- **Single process.** One relay process per database file. The in-memory room map + SQLite assume nothing else writes the same rows. Scaling out would
  need a shared pub/sub for broadcast and per-document ownership (one process owns a room at a time) or an async store with a per-document queue.
  Two processes on one file would not corrupt SQLite, but the relay's check-then-append of seqs and the in-memory `Doc` would diverge.
- **Event-loop blocking** during snapshot, room load (`Doc.fromSnapshot` super-linear, see above) and every FULL-synchronous commit.
- **No power-loss test** (only process-kill). See durability section.
- **No migrations beyond v1** exist yet; the machinery (ordered `MIGRATIONS`, transactional bump, refuse-newer) is tested, but only with the v1 step.
- **A room that fails to load is refused, not repaired.** There is no repair tool; `db:inspect` shows what is damaged.

### Manual checks (see the milestone report for exact steps)

Persistence by hand: type in two tabs, Ctrl+C the server, restart, reload; kill hard with `taskkill /F` mid-typing; go offline in a tab, edit,
restart the server, go online; and look inside the file with `npm run db:inspect`.

**Corrected in M6 (step 3).** The M5 report said to stop the server as a stand-in for "offline". The real toggle exists (and since M6 behaves
exactly as described below), so use it: click **Go offline** in tab A (status becomes `offline` at once and the "N unsynced" counter turns amber),
edit in A, optionally edit in B, then stop and restart the server (`Ctrl+C`, `npm run dev`), click **Go online** in A (it reconnects immediately,
no backoff wait) and confirm A's edit merges with nothing duplicated (ops are deduplicated by `(site, seq)`).

**To exercise the "behind the compaction floor" (snapshot) path by hand**, start the server with a tiny snapshot interval, e.g. in PowerShell
`$env:SNAPSHOT_EVERY_OPS='10'; npm run dev` (bash: `SNAPSHOT_EVERY_OPS=10 npm run dev`). Go offline in tab A, type more than 10 characters in tab B
(the counter counts ops, i.e. one per inserted or deleted character; `npm run db:inspect` shows the floor moving), then **Go online** in A: it should receive a snapshot,
merge it, and keep its own unsynced edits. The variable name is verified against [`apps/server/src/main.ts`](../apps/server/src/main.ts).

### Server environment variables (all read in `apps/server/src/main.ts`)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3001` | WebSocket/HTTP port |
| `HOST` | `0.0.0.0` | bind address |
| `DB_PATH` | `<repo>/data/docs.db` | SQLite file (relative values resolve against the cwd) |
| `SNAPSHOT_EVERY_OPS` | `1000` (relay default) | acked ops between snapshots/compactions |

## M6: offline/reconnect semantics, deterministic simulation, real-WebSocket chaos

### Offline toggle: what M3 had vs what M6 changed

M3 already had the "Go offline / Go online" button. `goOffline` called `ws.close(1000)` and only set status `offline` when the socket's close event
arrived; `goOnline` reset the attempt counter and opened a socket only if none existed, so a pending backoff timer was not cancelled.
M6 made the toggle a real semantic:

- `goOffline` **detaches** the socket first: status is `offline` immediately, and a late close or late frames from that socket are ignored by the
  stale-socket guards. It also cancels any pending reconnect timer.
- `goOnline` cancels pending backoff and connects **now**.
- The backoff counter resets on a **successful join** (first ack), not on the socket opening. An open that never joins does not reset it.
- `networkChanged(online)` (the browser's `online`/`offline` events) is a **no-op while the user has the manual toggle on**. Neither event may bring
  a client back that the user took offline. A superseded client is not revived by it either.
- `beforeunload` asks for confirmation only while `pendingOps().length > 0`.
- **Latent bug found while doing this:** `flush` split frames by op count only (5000). With a 64-char site id, 5000 ops exceed the relay's 1 MB frame
  limit, so a long offline session could not sync at all (the relay closes the socket with 1009 and the client reconnects into the same failure).
  `flush` now also splits by bytes (`FRAME_BYTE_BUDGET = maxMessageBytes / 2`). Tested with a 64-char id and 10,000 ops.

### The simulation (`npm run sim`)

`apps/client/simulation/`. Everything real except the network and the clock:

- **Real:** `CollabClient`, `EditorController`, the text binding (driven through a simulated textarea), the relay (`relay.attach`, no listener), and
  the store (a real SQLite file, or `InMemoryStore` with `--store memory`).
- **Virtual:** the clock (`VirtualClock`, one event queue; client timers and the relay's `Scheduler` both run on it), the PRNG (mulberry32 with
  labelled forks so adding a random choice in one place does not shift any other stream), and the network (`SimNet`).
- **Network model (TCP-shaped):** frames on one connection arrive in order and are never lost while it is up; different connections reorder against
  each other; latency with spikes; a **partition** holds frames and delivers them on heal, or resets the connection if it outlasts a TCP timeout;
  connect attempts into a partition time out; **drop** = RST; **server restart** kills every connection and refuses new ones until it is back (the
  relay is rebuilt from the same store); close-handshake timeouts; and **duplicate delivery** of client `op` frames (an at-least-once hop).
- **Plan:** a seeded list of steps (type, erase, move selection, offline, online, browser online/offline event, drop, partition, restart, idle) with
  a virtual-time gap between them. Typing goes through the real binding, so emoji (surrogate pairs), newlines and combining marks occur.
- **Invariants checked continuously** (after every step and every wait): no `spurious-supersede`, `offline-not-honoured`, `backoff-not-reset`,
  `dom-doc-mismatch`, `ack-beyond-issued`, `server-error-log`, and at every restart `acked-op-lost`.
- **End-state invariants** after healing everything and draining: (1) all client texts and full CRDT states identical; (2) every acked op is in the
  store exactly once per `(site, seq)` (`acked-op-lost`, `duplicate-op-stored`, `log-gap`); (3) no unsynced ops; (4) the store replayed
  (snapshot + tail) equals the clients, and a **fresh joiner** gets the same document; (5) presence rows and every client's peer table contain exactly
  the live sites (no ghosts, none missing, cursors equal to what each owner holds).
- **Budget and watchdog:** a step budget, a per-run wall budget, an event cap and a virtual-time convergence budget (15 min). A stall becomes a
  `StallError` carrying the last events, never a hang.
- **Reproduction:** the seed is printed first; on failure it is printed again with the exact replay command (POSIX and PowerShell forms). A
  ddmin-style **shrinker** reduces a failing plan to the steps that matter (bounded, and it only keeps candidates that fail with the *same* invariant).
- `SEED`, `CLIENTS`, `STEPS`, `RUNS`, `STORE`, `SNAPSHOT_EVERY` env vars or the matching `--flags`; `--no-shrink`.

**What the sim does NOT model (on purpose):** clock skew (heartbeats compare each side's own clock); byte-level corruption or truncated frames; power
loss and torn disk writes (only whole-process death is modelled, and a restart rebuilds from what the store reports durable); loss of a frame *inside* a
live connection (TCP does not do that; the protocol's `resync` path is covered by a unit test instead); a page reload (new site id, so unsynced
offline edits are lost, a documented limitation); malicious clients; and multiple relays.

### Real-WebSocket chaos (`npm run sim:chaos`)

Same plan generator and the same end-state checks, but real `ws` sockets and a real relay on real time, behind a small `net`-only TCP proxy
(`proxy.ts`) that **delays** bytes (order preserved per direction), **severs** a connection (RST), or **half-opens** it (stays open at both ends,
silently swallows everything; only heartbeats find it). Heartbeats are shortened to 100 ms. It checks that the real stack matches the model.
It is *not* deterministic: a seed fixes the plan and the victims, not the interleaving. Server restarts are skipped (the port would have to be
reclaimed; the virtual sim and `persistence.integration` cover them). Pacing between steps is the fault schedule, not a wait for a result; convergence
is awaited by subscription with a watchdog.

### Reconnect checklist (`apps/client/test/reconnect.test.ts`, 22 tests)

The real client talks to the real relay through `test/link.ts`, a manual network where every frame waits in a queue until the test delivers it. That
lets a test aim at a state the random sim reaches only by luck: "the relay stored the batch and wrote the ack, the ack is still on the wire".
Covered: disconnect before / during / after an ack (including a partial batch); server restart while offline (SQLite); behind the compaction floor vs not
vs exactly at it; a `resync` mid-reconnect, late, and after a real gap; superseded (1008) does not loop (10 simulated minutes, browser events, and a
deliberate takeover); remote ops while editing offline with the caret and a non-collapsed selection preserved; and 10,000 offline ops with a 1-char and a
64-char site id (order, frame limits, no duplicates, no 1009), plus a link that dies mid-flush and resumes where the relay stopped.

### Bugs found by the sim

1. **Stale join evicts the live connection (REAL PRODUCT BUG). Seed 59** (`SEED=59 CLIENTS=4 STEPS=300 STORE=memory npm run sim`, minimal plan of 4
   steps: `c3` types, then the browser reports `offline` while its `join` is still crossing the network).
   - *What happened:* the client opened connection N, the browser said "offline" before N's `join` arrived, so the client abandoned N and reconnected
     (N+1, joined, online). N's `join` then reached the relay *after* N+1's (different TCP connections keep no order between them). The relay saw a
     second connection for an already-held site, took it for a second tab, and closed the **live** N+1 with `1008 superseded`. The client obeyed the
     supersede rule and stayed offline until the user clicked "Go online".
   - *Root cause:* the relay decided "who is newer" by arrival of the `join`, not by when the connection was accepted.
   - *Fix:* each connection gets a monotonic accept id; a `join` from a connection **older** than the one that holds the site is refused (closed
     1008) instead of displacing it. A genuinely newer connection (a second tab) still takes over. `apps/server/src/server.ts`.
   - *Regression tests:* `reconnect.test.ts` "REGRESSION (sim seed 59)" (fails without the fix, verified with `git stash`), "a genuinely NEWER
     connection still takes over", and seed 59 pinned in `sim.deterministic.test.ts`.
   - *Why nothing else caught it:* it needs the *relay's* view (join order across two connections of one client); client-only fakes cannot produce it, and
     the real-WS tests never abandon a connection with a join in flight.
2. **Sim network hole (not a product bug). Seed 143.** After a server restart a connection is dead, but its "your socket is gone" notification was a
   frame held by a partition; when the partition then ended in a TCP reset, those held frames were discarded and nobody told the client's socket. The
   client sat in `connecting` forever with no event pending (`did-not-quiesce`). A real OS notices at the TCP timeout; the model now does too.
   Pinned as a regression seed. This is listed because a sim that deadlocks on its own model gives false failures, which erodes trust in real ones.
3. **Sim blind spots found by the mutants (fixed in the sim, not the product):** the sim could not see (a) a client that came back after the user took
   it offline, (b) a backoff counter that is never reset, (c) the relay's `(site, seq)` dedupe, because no honest client resends a stored op (the join
   ack tells it what the relay holds). New invariants `offline-not-honoured` and `backoff-not-reset`, a `duplicateChance` fault (a client op frame
   delivered twice), and a counter of duplicate ops reaching the store (2,440 over 150 runs, all absorbed).

No other product bug was found. Final-code soaks: 358 runs, 123,000 steps (listed under Numbers), plus a few hundred more runs while developing. Seed 59 was found at run 59 of the first soak.

### Mutants (M6): all seven killed, each by the suite AND by the sim

Each was applied alone, run against the full suite and `npm run sim`, then restored (`git checkout`, `git status`, grep for `MUTANT`).

| # | Mutant | Suite failures | Sim (default budget) |
|---|--------|----------------|----------------------|
| 1 | reconnect does not resend unacked ops (`sentUpTo` jumps to the end of the outbox) | 38 in 5 files | `did-not-quiesce`, seed 1 |
| 2 | outbox trimmed on send, not on ack | 27 in 4 files | `did-not-quiesce`, seed 1 |
| 3 | manual offline does not block `networkChanged` | 5 (collab, editor.dom, reconnect) | **first run: NOT caught** by the sim; after adding `offline-not-honoured`: seed 1, step 68 |
| 4 | backoff never reset on a successful join | 2 (collab) | **first run: NOT caught**; after adding `backoff-not-reset`: seed 1, step 65 |
| 5 | server dedupe removed (`planAppend` stores a resend again) | 11 in 7 files | **first run: NOT caught**; after adding duplicate delivery: `server-error-log`, seed 2 (memory) and seed 1 (sqlite) |
| 6 | snapshot fallback skipped when behind the floor (empty diff instead) | 25 in 6 files | `did-not-quiesce`, seed 1 |
| 7 | CRDT tie-break broken (`compareIds` ignores the site id) | 43 in 13 files (10 are the CRDT property tests) | `convergence`, seed 1, **with the CRDT unit tests out of the picture** |

Mutants 3, 4 and 5 are the useful ones: they survived the sim at first, and each exposed an invariant or fault the sim lacked. The sim is only as good as
its invariants; the mutants are how that was measured. Mutant 2 of M5 (ack before persist) was also strengthened this milestone: 1 failing test before, **8 now**
(6 in `durability.order`, 1 in `persistence.integration`, 1 in `crash.integration`).

### Numbers (Node 22, Windows)

- Full suite: **606 tests in 23 files, 39 s** (M5 baseline 525 / 19). Added: `durability.order` 7, `crash.integration` +1, `collab` +15, `editor.dom` +4,
  `reconnect` 22, `sim.deterministic` 29, `chaos` 4.
- `npm run sim` default (4 clients x 300 steps, SQLite): about 0.3 s of simulation, about 2 s with npm and Node start-up. Averaged over the soaks below, a
  4-client x 300-step run takes about 0.2 s on memory and 0.25 s on SQLite.
- Soaks, all green on the final code: memory seeds 1 to 250 (75,000 steps, 50 s); memory 6 clients x 400 steps, seeds 1000 to 1059 (24,000 steps, 20 s); SQLite
  seeds 100 to 139 (12,000 steps, 10 s); SQLite 8 clients x 1,500 steps, seeds 7000 to 7007 (12,000 steps, 24 s). Chaos: 12 runs of 4 clients x 200 steps on SQLite
  (about 3 s each, 36.7 s total), each with 4 to 12 severed and 4 to 9 half-open connections.
- The `npm test` slice: 8 memory seeds + 2 regression seeds + 3 SQLite seeds, determinism, watchdog, shrinker, CLI; and 3 chaos seeds. About 7 s and 14 s.

### Known limitations (M6)

- A reload creates a new site id, so unsynced offline edits are lost (documented; the outbox is not persisted on purpose).
- The model is TCP-shaped and single-process; see "What the sim does NOT model".
- The chaos run is not reproducible bit for bit.
- A relay that restarts while a `join` is in flight is handled by the same reconnect path, but its timing is only covered by the sim, not by a hand-written test.

## M7: polish, audit, fresh clone

### npm audit triage (run on the final lockfile; `--force` never used)

`npm audit` reports 6 findings (3 moderate, 1 high, 2 critical). `npm audit --omit=dev` reports **0**, as does `--omit=dev` on the server workspace: nothing
that ships to or runs in production (express, ws, better-sqlite3, react) is flagged. Every finding is in the dev toolchain. The tool's only offered fix for
each is a **semver-major** jump (vitest 2 -> 5, vite 5 -> 8), which M7 does not take: it is a toolchain migration, not a safe patch.

| Package (path) | Sev | Reaches runtime? | Non-breaking fix? | Reachable in this repo? | Decision |
|---|---|---|---|---|---|
| `vitest` 2.1.9 (direct, dev) | critical | no | no (needs vitest 5) | The advisories concern the Vitest **UI server** and `vi.mock` redirects. The repo uses neither: no `vi.mock`/`vi.doMock`, no `@vitest/ui`, tests run via `vitest run` only | not fixed, documented |
| `@vitest/mocker`, `vite-node` (via vitest) | moderate | no | no | same as above | not fixed |
| `tinypool` (via vitest) | critical | no | no | prototype-pollution gadget through worker *options*; options are fixed in `vitest.config.ts`, not attacker-controlled | not fixed |
| `vite` 5.4.21 (direct, client dev) | high | no (dev server only, not in the built bundle) | no (needs vite 8) | The advisories are about the **dev server** (path traversal / fs.deny bypass / cross-origin requests). **This was reachable in v1.0.0 as first tagged**: `vite.config.ts` had `host: true`, so anyone on the same network could reach the dev server. Fixed afterwards: it now binds `127.0.0.1` unless `DEV_HOST` is set (opt-in, `DEV_HOST=true` for all interfaces). Still not patched itself (needs vite 8), so keep `DEV_HOST` off on untrusted networks | not fixed, documented |
| `esbuild` <=0.24.2 (via vite) | moderate | no | no | dev server accepts cross-origin requests; same exposure as vite | not fixed |

Nothing was auto-fixed, so no re-run was needed for audit changes. Upgrading vitest/vite is listed under future work.
### Fresh-clone check (committed HEAD cloned to a temp dir, Node 22.24 via `npx -p node@22`)

| Step | Result |
|---|---|
| `npm ci` (first attempt, no `.npmrc`) | **FAILED**: npm ran `node-gyp rebuild` for `better-sqlite3` 13.2.0 and aborted ("Could not find any Visual Studio installation": the machine has VS 2026 without a C++ toolset). The package ships `prebuilds/win32-x64.node` and its `package.json` has `gypfile:false`, so it should not need a compiler. Reproduced 3 times. `npm ci --ignore-scripts` succeeded and the prebuilt binary loaded |
| Fix | `.npmrc` with `ignore-scripts=true` (commit `be6ea4e`). Only three lockfile entries have install scripts: `esbuild` (two versions) and `fsevents` (macOS only). Root cause: see "Why ignore-scripts" below |
| `npm ci` (with fix) | OK, 0 gyp output, 58.9 s, prebuilt binary present |
| `npm test` | 606 passed / 0 failed / 23 files (74.8 s wall incl. start-up) |
| `npm run typecheck` | 0 errors |
| `npm run sim` | PASS (random seed, SQLite) |
| `npm run sim:chaos -- --seed 1 --runs 2` | 2 passed, 8.9 s |
| `npm run db:inspect -- <missing file>` | exits 1 with "no database at ..." (intended) |
| `npm run dev` smoke | relay `/healthz` returned `{"ok":true,"rooms":0}`; Vite served `/doc/demo` (200, has `#root` and a module script); a real WebSocket `join` returned `sync,ack` both directly (`:3001/ws`) and through the Vite proxy (`:5173/ws`) |

Not verified: a browser was not driven (no screenshot, no by-eye check of the cursor overlay) and the GitHub Actions workflow has never run. Linux was tested afterwards, see below.

### README claims that could not be verified (and what was done)

| Claim area | Status |
|---|---|
| Demo GIF / screenshot | placeholder only; the author adds the media |
| "Offline toggle, cursors, live sync in two tabs" | covered by tests and the dev smoke above, but **not driven in a real browser by me**; the manual by-eye checklist in the M4 section is still the check for overlay alignment |
| OT statements (production use, hard-to-get-right peer-to-peer algorithms) | general background, not checked against sources here; the README words them cautiously and says so |
| Prototype-name site id "bug" | recorded in M1 as a hazard designed against, **not** as a failing test; the README says that explicitly instead of calling it a test discovery |
| WAL `synchronous=FULL` cost | re-measured on the final code (3 runs); absolute values differ from the M5 table (2.4 ms vs ~1 ms median), so the README gives ranges and says they vary |
| `Doc.fromSnapshot` at 50k | re-measured: 895 to 1,046 ms (3 runs), M5 said 631 ms; both reported |
| Power-loss durability | rests on SQLite's documented WAL+FULL behaviour; no test can show it (SIGKILL only proves process crash) |
| Linux / macOS install and CI | not run |
### Final verification before v1.0.0 (Node 22.24, Windows)

- `npm test`: **606 passed, 0 failed, 23 files** (per-file counts match the README table; vitest-reported 48.8 s, 64 to 82 s wall including `npx` start-up).
- `npm run typecheck`: 0 errors in 4 workspaces. No `MUTANT` markers, no stray files, no node processes left running.
- Sim 100 runs (seed 1, 30,000 steps): memory 20.2 s and 24.6 s, SQLite 33.8 s and 38.6 s. Chaos 5 runs: 21.8 s and 22.1 s. All passed.
### Why `ignore-scripts=true` (better-sqlite3 binary acquisition, investigated after v1.0.0 was first tagged)

**How the package gets its binary** (read from the installed 13.2.0 tarball, not from memory): `package.json` has no `install` script and no `prebuild-install`
dependency (only `node-addon-api`). The tarball bundles `prebuilds/{darwin,linux,linuxmusl,win32}-{x64,arm64}.node`; I read the executable headers of all
eight and each matches its filename (Mach-O arm64/x86_64, ELF aarch64/x86-64, PE arm64/x64). At runtime `lib/binding.js` loads `build/Release/better_sqlite3.node`
if one was compiled, otherwise `prebuilds/<platform>-<arch>.node` (musl detected from `/proc/self/maps`). So a compiler is never required to *run* it.

**Why `npm ci` still invoked node-gyp:** the package sets `gypfile: false` (the registry metadata for 13.2.0 confirms it) to tell npm not to run the implicit
`node-gyp rebuild` for packages that have a `binding.gyp`. A lockfile entry does not store that field, so installing from the lockfile makes npm fall back to
"has `binding.gyp` => run `node-gyp rebuild`". I confirmed by hand-adding `gypfile: false` to the lock entry (install then works with no `.npmrc`) and that
npm drops the field again the next time it rewrites the lockfile, so that is not a durable fix. `binding.gyp` itself skips compilation when a prebuild exists, but
node-gyp must still find Python and a C++ toolchain to *configure*, and that is the step that failed.

**Linux results** (Docker Desktop, Node 22.24, `git clone` of the committed tree):

| Image | `.npmrc` | Result |
|---|---|---|
| `node:22-bookworm` amd64 (has gcc, g++, make, python3) | removed | `npm ci` OK. node-gyp ran and **compiled nothing** (`build/Release` held only `.deps` and `obj.target`, no `.node`); the prebuilt binary was used |
| `node:22-slim` amd64 (no compiler) | removed | **`npm ci` FAILED**: `gyp ERR! find Python` |
| `node:22-slim` amd64 | present | `npm install` OK, 0 gyp output, binary loads |
| `node:22-slim` arm64 (QEMU emulation) | present | `npm install` OK, 0 gyp output, binary loads. Install and load only, tests not run |
| `node:22-bookworm` amd64 | present | `npm ci` OK; **606 tests pass, 23 files**; typecheck 0 errors; `sim` (5 runs) and `sim:chaos` (2 runs) pass |
| `node:22-alpine` amd64 (musl) | present | `npm install` OK; loader selected `linuxmusl-x64.node`; **606 tests pass** |

So without the workaround Linux works only where a toolchain happens to be installed; with it, Linux installs everywhere tested. The workaround is kept.

**Side effects found while testing:**

- `npm install` on Alpine rewrote `package-lock.json`, but only line endings (my copy came from a Windows checkout, CRLF), plus dropping `libc` hints and adding two fields. Not
  investigated further and not committed. A `"license": "MIT"` line missing from the root lock entry (left over from M7.3) was committed separately.
- A claim I had written was **wrong**: `npm rebuild better-sqlite3 --ignore-scripts=false` does not compile it; it runs the same no-op gyp step and exits 0. What does compile
  (verified on bookworm: produces `build/Release/better_sqlite3.node`, 2.2 MB) is `cd node_modules/better-sqlite3 && npm run build-release`. README and `.npmrc` corrected.
- A final "does a compile happen after an `npm ci` with `.npmrc`" check I attempted was invalid (shell quoting error), and I discarded it. It is not part of the evidence above.

**Not tested:** macOS (Intel and Apple silicon), Windows arm64, Linux arm64 beyond install and load, the GitHub Actions workflow itself, any Node version other than 22.


## Post-v1.0.0 bug: caret jumped back after every keystroke (found by hand in Chrome)

**Symptom.** With the document open (status online, 0 unsynced, 2 peers), after each typed character the caret returned to where typing began; End then typing did the same. All 606 tests passed.

**Reproduction.** Real Chrome was not available to me, so this was reproduced in jsdom with the real `useCollab` + `<Editor>` and a fake socket. Before the fix, 6 of the 7 new jsdom tests failed with the caret at `[0, 0]` instead of `[n, n]`; the one that passed types into an **empty** document with no remote change. The 1-peer case reproduces as soon as the document arrives non-empty from the server, because that `sync` is a remote mutation. So the trigger is "any remote change has happened", not "two tabs", and not the presence re-announce path (that only sends a presence message and writes nothing to the textarea; checked by reading `remoteMutation` / `setCursor`).

**Checks asked for.**
- (a) Local selection anchor after each local edit: `applyLocal` always calls `collab.setCursor(...)`, so the *announced* anchor was right. The *view* `selection` was the stale part.
- (b) The layout effect did rewrite the selection unconditionally when `view.selection` was non-null, with no comparison to the DOM.
- (c) The M4 re-announce does not touch the textarea.

**Root cause.** `publish()` puts a `selection` in the view state meaning "restore the caret here once". `applyLocal`'s normal path set `{...state, text}` and kept that old `selection`. A local edit notifies the client, `useCollab` re-renders `<Editor>`, `view.text` has changed, so the layout effect re-ran and applied the old selection over the caret the browser had just placed.

**Fix.** `applyLocal` sets `selection: null` on the normal path (`controller.ts`). `Editor.tsx` calls `setSelectionRange` only when the DOM selection differs from `view.selection`. Reverting only the controller line: all 13 new tests fail. Reverting only the Editor guard: all pass. So the controller line is the fix and the guard is defence in depth.

**Why the old tests missed it.** `SimTextarea` re-applied the view only on controller notifications; local edits notify the client, not the controller, so the layout-effect re-run never happened there. `editor.dom` typed single bursts and never had a non-null `view.selection` before typing. The fuzz compared text and cursors but not the caret after each keystroke. `SimTextarea` now also listens to the client and gates on `(rev, text, selection)` like React's dependency list, and has an `end()` helper.

**Not tested.** A real browser. jsdom's `setSelectionRange` and focus model are a close but not identical model of Chrome.

## UI polish pass (CSS and layout only)

**Scope.** `styles.css`, `App.tsx` (markup), `OnlineList.tsx` (avatars, hint), new `CopyLink.tsx`. Not touched, checked with `git diff` against HEAD: `Editor.tsx`, `RemoteCursors.tsx`, `controller.ts`, `collab.ts`, `binding.ts`, `presence.ts`, `useCollab.ts`, `packages/*`, `apps/server`.

**Overlay-sensitive CSS choices.** `RemoteCursors` copies font, line-height, padding and border widths from the textarea's computed style into the mirror, so changing those on `.editor` is safe by construction; what it cannot follow is anything outside the copied list. So: `.editor` keeps `box-sizing: border-box`, no `letter-spacing` / `word-spacing` surprises (both are copied anyway), `white-space` is the textarea default (`pre-wrap`), and I removed `resize: both` (now `resize: none`) so the box can only change size through layout, which the ResizeObserver sees. The font changed from monospace 15px/1.6 to a proportional 16px/1.7, and padding from 16px to 28px 32px, so the mirror must match in the browser: **this is the part only a human can verify** (checklist below).

**Contrast, measured** with the WCAG relative-luminance formula (script run once, not committed): text on paper 15.8 (light) / 12.7 (dark); muted on surface 7.6 / 7.3; status pills 6.4 to 6.9 (light), 8.6 to 9.4 (dark); primary button 6.2 / 8.6; focus ring 6.2 / 8.8; unsynced and error text 6.3 to 9.7. Avatar letters on the 10 server-palette colors, taking the better of white and #1f2328 (`readableOn()`): **6 reach 4.5:1** (#d6336c 4.62 white, #7048e8 5.55 white, #c2255c 5.66 white, #364fc7 6.77 white, #2f9e44 4.59 dark, #f08c00 6.36 dark) and **4 do not** (#e8590c 4.41 dark, #0c8599 4.35 white, #5c940d 4.29 dark, #1c7ed6 4.20 white). With white everywhere, 6 of 10 also fail (the same four plus #2f9e44 3.45 and #f08c00 2.48 are worse), so the helper fixes two of them and improves two more without reaching AA. The letters are 12px bold, which does not qualify as large text. The palette lives in the server and was out of scope. Remote cursor *labels* (white on peer color, 11px) were **not** changed and have the same sub-4.5 cases; they are transient and the overlay is out of scope.

**Not done / limits.** No visual regression test: jsdom does not load the stylesheet. Dark mode follows the OS only (no toggle). The avatar letters are drawn by CSS `content: attr(data-initial)`, so they are not selectable or copyable, and they are `aria-hidden`.

### Manual checklist after any CSS change (caret + overlay alignment)

Use two tabs on the same `/doc/<id>`, tab A and tab B. Do this in light and dark mode, at 100% zoom, then once at a narrow width (about 400px).

**Caret behaviour (tab A, local):**
1. Click in the empty page, type `hello world`. The caret stays after each character (never jumps back).
2. Press **Home**, then type `X`. The caret stays right after the `X`; type `YZ`, caret after `Z`.
3. Click in the middle of a word and type 3 letters: caret after the third.
4. Press **End**, type `!!!`: they appear at the end, caret after them.
5. **With B typing:** keep A's caret in the middle of a line. In B, type at the start of the document: A's text shifts, A's caret stays on the same character and A can keep typing without it being pulled back. Then have B type at the end: A's caret does not move.
6. Select a word in A, type over it: the selection is replaced and the caret is after the new text.

**Overlay alignment (look at tab A while B moves):**
7. B's caret sits exactly between the same two characters as in B (zoom into a short line; compare a few positions: start, middle, end of line, after a space).
8. B selects across a wrapped paragraph: one highlight per visual line, edges on glyph boundaries, none over the gap between lines.
9. B's caret after a trailing newline sits on the new empty line.
10. Paste ~200 lines in A, scroll A: B's caret and selection stay glued to the same characters while scrolling.
11. Resize the window so the text re-wraps: B's caret follows its character, no drift.
12. B near the first line: label is below the caret; near the right edge: label grows leftwards; it fades after a moment and returns when B moves.
13. Compare the first line at 100%, 150% and 200% zoom: the caret stays on the right line (labels may be a few px off, known).

**New UI:**
14. Status pill shows a colored dot: green online, amber connecting, red offline. Click **Go offline**: pill turns red, the button becomes the blue **Go online**, and the Demo switch is on. The header and the Demo panel show the same unsynced count.
15. Type in A while offline: the counter rises. Go online: it returns to 0, and B has the text.
16. **Copy link**: shows "Link copied"; paste into a new tab to open the same doc. (On a non-localhost http origin the Clipboard API is unavailable and it says "Could not copy: use the address bar".)
17. Alone in a doc: the Online card shows the hint. Open a second tab: the hint disappears and the second avatar appears with its initials in its server color. Your row shows a highlighted "(you)". Rename yourself: the avatar initials update.
18. Narrow width (about 400px): one column, nothing clipped horizontally, the page scrolls, the paper stays at least 320px tall, Online and Demo cards sit below it.
19. Tab through the page: every button, the name input and the textarea show a visible focus ring in both schemes.

## Chaos flake: `server-error-log: protocol error: join first` (found after v1.0.0)

**Symptom.** In 2 of my first 9 full-suite runs, one test in `chaos.test.ts` failed: `server-error-log: protocol error: join first`. The relay logs every protocol error and the chaos run fails on any, so a log line fired that should not have.

**Rates, measured** (Node 22, Windows, vitest 2.1.9, JSON reporter, every failure kept). Counts are test runs, not tests:

| Mode | Runs | Failing runs |
|---|---|---|
| `chaos.test.ts` alone, before the fix | 100 | 1 (seed 1) |
| full suite, one at a time, before the fix | 30 | 0 |
| full suite, two at once (CPU load), before the fix | 30 | 19 (34 failing chaos tests; 5 more in `persistence.integration`, which time out) |
| `chaos.test.ts` alone, after the fix | 100 | 0 test failures, plus 1 run whose JSON was never written (2.4 s, no log) and that passed when repeated; not counted as a test result |
| full suite, one at a time, after the fix | 30 | 0 (647 tests each) |
| full suite, two at once, after the fix | 30 | 2, none of them chaos: `crash.integration` "server did not start" in both, and one `sim.deterministic` "stall: wall-clock budget exceeded" |

The first attempt at the isolated loop was invalid: an `if`-expression returned a bare string instead of an array, so it ran the whole suite, not the chaos file. Those results (11 of 100 failing, across several files) were discarded and the loop was redone. So, honestly: it fails alone, rarely (1 in 100), and much more often (19 of 30 runs) when the machine is loaded. Under 2-at-once load the other failures are timeouts in other files; those are load effects on tests with wall-clock budgets and were not investigated.

**Which check fires.** `handlePresence` and `handleOps` in `apps/server/src/server.ts` throw `ProtocolError('join first')` when `conn.room` is null. Not a truncated frame (the frames parsed), not a stale join (that logs `stale join ... refused` and was never in the log before the error), not a join after supersede (the superseded connection's `room` is nulled and it is closed with 1008 plus a reason; no `join first` was logged next to a supersede in any captured failure).

**What the evidence shows.** With temporary diagnostics in the relay (since reverted), 4 failures were captured with connection ids. In all 4 the offending connection had been evicted by the heartbeat sweep immediately before the error (silent for 369 to 415 ms against the 300 ms deadline: 100 ms interval x 3), and its first late frame was an `op`. The chaos relay logs the sweep as `heartbeat timeout: cN`, directly above the error, in the 8 failures that had the context line.

**Mechanism (inferred, one step not directly observed).** A stall in the relay's event loop (CPU contention) makes the sweep timer run before the socket reads: the connection looks silent, is evicted (`conns.delete`, `dropConn` sets `room = null`), and the frames already in its socket buffer are then delivered to the same `message()` handler. I did not measure the loop lag inside a failing run. What I did verify: a pure 450 ms synchronous stall injected into the chaos run (no other load) reproduces `join first` in 4 of 18 runs before the fix, and 0 of 18 with no stall.

**Which of the three:** none of (a), (b) or (c) as stated, and closest to (b). The test assertion is right: a log line `protocol error` for a client that did nothing wrong IS a relay bug, because the relay is blaming the client for its own eviction (and sends it an `error` frame and a second close code). It is not the seed-59 class (an old join arriving after a new one: that is refused by the stale-join check and still is). It is the same shape one step later: a frame arriving at a connection the relay has already moved on from. It is not a test-timing issue, since the fault is injected by the load, not by a test assertion racing the proxy. I did not see the proxy's severing or half-open faults produce it: in every captured failure the heartbeat sweep ran first. I did not test this by turning those faults off.

**Fix.** `ClientConn.retired`, set on heartbeat eviction, on being superseded by a newer join, and on a refused stale join. `message()` returns early for a retired connection: no log, no `error` frame, no store write, no ack, no second close. The assertion in `chaos.ts` was not loosened (it only got more context in its failure message). `apps/server/test/eviction.test.ts`: 9 tests, 6 fail without the fix.

**After the fix.** Injecting the same 450 ms stall: `join first` in 0 of 30 runs (800 ms: 0 of 30). The loops above.

**Not fixed, on purpose.** A stall longer than the deadline still evicts healthy clients, because liveness is judged by frames processed, not bytes received. They reconnect and resync and the end-state invariants held in every run I checked, but there is no dedicated test for it. That would be a design change.

**Not tested.** Linux and macOS, other CPU loads, Node 24, and the effect of the 3 clients x 80 steps size. The "first failure that wasn't captured" (a single failing test in my first full run) was not identified; the failures I did capture are all this one.
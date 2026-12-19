# Google Docs-lite

A real-time collaborative plain-text editor built on a **hand-written RGA sequence CRDT** (no Yjs, no Automerge). Several browsers edit one document at the same time, keep editing while offline, and converge by merging operations. The server is a relay and persister, not an authority. The project exists to show careful reasoning about concurrency and eventual consistency, so the tests, the simulation and this document matter more than the UI.

> **Demo media goes here.** Add a GIF or screenshot of two tabs with live cursors and the offline toggle, for example `docs/demo.gif`, and embed it with `![demo](docs/demo.gif)`.

## Contents

1. [Overview and quick start](#1-overview-and-quick-start)
2. [Architecture](#2-architecture)
3. [CRDT design](#3-crdt-design)
4. [CRDT vs Operational Transformation](#4-crdt-vs-operational-transformation)
5. [Protocol](#5-protocol)
6. [Presence](#6-presence)
7. [Persistence](#7-persistence)
8. [Testing strategy](#8-testing-strategy)
9. [Bugs the tests found](#9-bugs-the-tests-found)
10. [Known limitations](#10-known-limitations)
11. [Interview talking points](#11-interview-talking-points)
12. [Future work](#12-future-work)

How to read the claims: every statement about behaviour names the test file that checks it. A passing test, a property test, a fuzz run or a simulation is **evidence, not proof**. Where this document says "checked", it says how. Numbers were measured on the final code, on Node 22.24 on Windows, and are repeated in [Testing strategy](#8-testing-strategy) with the command that produced them. Timings vary by machine and by run, so ranges are given where I saw them vary.

---

## 1. Overview and quick start

Clients apply their own edits to a local CRDT replica immediately and never block typing on the network. Every edit becomes an operation with a unique ID that is sent to a small WebSocket relay, which stores it in SQLite (append-only log plus periodic snapshots) and forwards it to the other clients. Replicas converge because the CRDT's merge does not depend on the order in which operations arrive, and cursors are anchored to CRDT element IDs, so they stay correct while remote edits land.

```
nvm use            # Node 22 is pinned in .nvmrc (engines: >=22 <23)
npm install && npm run dev
```

Then open two tabs on <http://localhost:5173/doc/demo> (<http://127.0.0.1:5173/doc/demo> works too). The Vite dev server listens on **127.0.0.1 only**, so it is not reachable from other machines. To open the demo from a phone or a second computer, opt in with `DEV_HOST=true npm run dev` (PowerShell: `$env:DEV_HOST='true'; npm run dev`), or `DEV_HOST=<address>` for one interface. That exposes Vite's dev server, which has open advisories (section 10), so do it only on a network you trust. Note the relay itself (port 3001) still binds `0.0.0.0` by default; set `HOST=127.0.0.1` to restrict it, though the browser only talks to it through the Vite proxy. You should see:

- live sync between the tabs, and each tab's name and colour in the online list;
- the other tab's caret and selection with a name label;
- a status pill with a coloured dot (online, connecting, offline, superseded), a **Go offline / Go online** button, and the unsynced count in the header. Go offline in one tab, type in both, then go online: both texts merge, nothing is lost. The **Demo** card repeats the offline switch and the count;
- avatar circles with initials in each peer's server-assigned colour, a highlighted "(you)", a **Copy link** button, and a hint when you are the only one in the document. The page follows the OS light or dark setting and collapses to one column on narrow screens.

`/` redirects to a fresh random document. Any `/doc/<id>` (letters, digits, `_`, `-`, up to 64 characters) is its own room. The Vite dev server (port 5173) proxies `/ws` to the relay (port 3001), and the database is created at `data/docs.db`.

**Node version.** Use Node 22 LTS. On Node 24.15 / Windows the vitest worker for the WebSocket suite intermittently died with `0xC0000409` (a native fast-fail, no assertion failure). The evidence and the decision are in [`docs/notes.md`](docs/notes.md#test-environment-finding-honest-note). A bare "Worker exited unexpectedly" on Node 24 is that known problem; a failure with an assertion message is real.

**Install scripts are disabled** by the repo's [`.npmrc`](.npmrc) (`ignore-scripts=true`). `better-sqlite3` has no install script: it bundles prebuilt binaries for Linux (glibc and musl), macOS and Windows on x64 and arm64, and picks one at runtime. But the lockfile does not record the package's `gypfile: false`, so a plain `npm ci` makes npm run `node-gyp` for it anyway. That is a no-op build when a prebuilt binary exists, but node-gyp still needs Python and a C++ toolchain just to configure, and the install fails without them. Skipping install scripts avoids it, and nothing else here needs one (esbuild's postinstall is an optimisation, `fsevents` is macOS-only). To compile it from source instead, run `cd node_modules/better-sqlite3 && npm run build-release` (needs a toolchain; `npm rebuild --ignore-scripts=false` does not do this).

**What was tested.** Windows x64 (Node 22.24): the full suite. Linux, in Docker with Node 22.24: install on `node:22-slim` (no compiler) for amd64 and, under emulation, arm64, where the binary loaded; install plus the full suite (606 passing), typecheck, `sim` and `sim:chaos` on Debian bookworm amd64 (glibc); install plus the full suite (606 passing) on Alpine amd64 (musl, which loads the separate `linuxmusl-x64` binary). **Not tested:** macOS (neither Intel nor Apple silicon), Windows arm64, the GitHub Actions workflow itself, the test suite on Linux arm64 (install and binary load only), and any Node version other than 22.


### Scripts (all from the repo root)

| Command | What it does |
|---|---|
| `npm run dev` | relay (`apps/server`) and Vite client (`apps/client`) together |
| `npm test` | the whole vitest suite (`vitest run`); `npm run test:watch` for watch mode |
| `npm run typecheck` | `tsc --noEmit` in every workspace |
| `npm run sim` | deterministic network simulation. Flags or env: `--seed N --runs R --clients C --steps S --store memory\|sqlite --no-shrink` (`SEED`, `RUNS`, `CLIENTS`, `STEPS`, `STORE`) |
| `npm run sim:chaos` | the same plans over real WebSockets through a fault-injecting TCP proxy (same flags) |
| `npm run db:inspect` | print what is in the SQLite file: op rows, snapshot, compaction floor, state vector, text. Optional `-- path/to.db` and `-- --ops` |

Server environment variables (read in [`apps/server/src/main.ts`](apps/server/src/main.ts)):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3001` | relay HTTP/WebSocket port |
| `HOST` | `0.0.0.0` | relay bind address (the Vite dev server has its own, `DEV_HOST`, default `127.0.0.1`) |
| `DB_PATH` | `<repo>/data/docs.db` | SQLite file |
| `SNAPSHOT_EVERY_OPS` | `1000` | stored ops between snapshots. Use a small value such as `10` to watch compaction: PowerShell `$env:SNAPSHOT_EVERY_OPS='10'; npm run dev` |

### Repository layout

```
packages/crdt       the RGA CRDT. Framework-free, no I/O. Doc, ids, snapshots, cursor anchors
packages/protocol   message types, hand-written validators, limits, close codes
apps/server         relay (ws + Express), Store interface, InMemoryStore, SqliteStore, db:inspect
apps/client         React UI, CollabClient (network engine), EditorController, text binding, simulation/
docs/notes.md       running engineering notes: decisions, bug stories, mutant tables, audit triage
```

---

## 2. Architecture

The CRDT package knows nothing about sockets, the DOM or SQLite. The text binding (DOM text and selection to CRDT operations and back) is separate from the CRDT, and the network engine (`CollabClient`) is separate from both. Everything below the React line is plain TypeScript that tests drive directly.

### 2.1 Components

```mermaid
flowchart LR
  subgraph Browser["Browser tab"]
    UI["React UI: textarea and cursor overlay"]
    CTL["EditorController and text binding"]
    CC["CollabClient: outbox, acks, backoff, heartbeat"]
    R1["Doc: CRDT replica"]
    UI --> CTL
    CTL --> R1
    CTL --> CC
    CC --> R1
  end
  subgraph Server["Relay process"]
    WS["ws server and validators"]
    ROOM["Room: peers, presence table, Doc for snapshots only"]
    ST["Store interface"]
    WS --> ROOM
    ROOM --> ST
  end
  DB[("SQLite: ops log and snapshots")]
  CC <-->|"WebSocket JSON messages"| WS
  ST --> DB
```

The relay's per-room `Doc` is used only to build snapshots. It is never consulted to accept or reject an operation, and replay for reconnecting clients comes from the Store's log.

### 2.2 A local edit, through ack and broadcast

```mermaid
sequenceDiagram
  participant A as Client A
  participant R as Relay
  participant S as SQLite store
  participant B as Client B
  A->>A: edit applied to local replica at once
  Note over A: ops wait in the outbox, batched about 16 ms
  A->>R: op message with the new ops
  R->>R: check seq continuity, drop duplicates
  R->>S: appendOps in one transaction
  S-->>R: committed
  R->>B: op message from A
  R->>A: ack up to seq N
  Note over A: ops up to N leave the outbox
  B->>B: apply, or buffer until causal dependencies arrive
  R->>S: maybe snapshot, after the ack
```

The order is fixed: **persist, then broadcast, then ack**. If the commit throws, nothing is broadcast and nothing is acked. Checked by [`durability.order.test.ts`](apps/server/test/durability.order.test.ts#L91) (call order on a recording store, and what an independent connection to the file sees at the instant of each frame) and by killing the process in [`crash.integration.test.ts`](apps/server/test/crash.integration.test.ts#L187).

### 2.3 Reconnect: ops path vs snapshot path

```mermaid
sequenceDiagram
  participant C as Reconnecting client
  participant R as Relay
  participant S as Store
  C->>R: join with docId, site, state vector
  R->>S: opsSince(state vector)
  alt log still covers the client
    S-->>R: the missing ops
    R->>C: sync with ops only
  else new client, or compacted past it
    S-->>R: null
    R->>C: sync with a full snapshot
    Note over C: the snapshot is merged, local unacked edits are kept
  end
  R->>C: ack with the stored seq for this site
  Note over C: resend every outbox op above that seq
  R->>C: presence with the full peer list
```

The relay answers a reconnecting client from the **Store's log**, not from its in-memory `Doc`. A client with an empty state vector always gets a snapshot. A client whose vector is behind the compaction floor gets a snapshot and **merges** it, so its own unsynced edits survive. Checked by [`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L211) (behind, at, and after-restart floors) and by the manual-network checklist in [`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L198).


---

## 3. CRDT design

Source: [`packages/crdt/src/doc.ts`](packages/crdt/src/doc.ts) and [`types.ts`](packages/crdt/src/types.ts). It has no I/O and no framework imports, so it can be property-tested directly.

### 3.1 Two identifiers, deliberately separate

| | Element ID | Op envelope |
|---|---|---|
| Shape | `{site, counter}` | `{site, seq}` |
| Names | one character (one Unicode code point) | one operation (insert **or** delete) |
| Number | `counter` is a **Lamport timestamp**; it jumps forward when remote ops arrive, so it is **not** contiguous per site | `seq` is **contiguous from 1** per site; every op, deletes included, takes the next number |
| Used for | ordering concurrent inserts, and being referenced by `origin`, `target` and cursor anchors | dedupe, causal buffering, the state vector, the server's ingest rules and the SQLite key `(doc_id, site, seq)` |

They are separate because they answer different questions. Ordering concurrent inserts needs a number that reflects causality (a Lamport clock), and that number necessarily has gaps. Detecting "have I seen everything this site sent, in order?" needs a gap-free counter. Using one number for both would either break the ordering rule or make gap detection impossible. The **state vector** is `site -> highest contiguous seq applied`.

An insert is `{type:'insert', site, seq, id, origin, value}`: `origin` is the element it goes immediately after (`HEAD`, the sentinel `{site:'', counter:0}`, for the start of the document). A delete is `{type:'delete', site, seq, target}`.

### 3.2 The insert rule

Elements form a tree: each element's parent is its `origin`. The document is the **pre-order walk** of that tree, with the children of each node ordered by **descending** `(counter, site)` (`compareIds` in [`types.ts`](packages/crdt/src/types.ts#L116): Lamport counter first, then site id as a plain string comparison).

To integrate a new element ([`integrate`](packages/crdt/src/doc.ts#L324)): find its origin, step to the position right after it, then skip every following element whose id is **greater** than the new id, and insert before the first smaller one. Because a child always has a larger counter than its parent, skipping a larger sibling also skips that sibling's whole subtree, and the scan can never run out of the origin's subtree. The `Doc` validates that invariant (`id.counter > origin.counter`) on every incoming insert.

### 3.3 Deletes are tombstones

A delete sets a `deleted` flag on the target; the element stays in the sequence. Tombstones are needed because a concurrent insert may name a deleted element as its origin, and because cursor anchors may point at one. A delete is idempotent (setting a flag twice is setting it once) and commutes with every other operation. A delete that arrives before the insert it targets waits in the buffer.

### 3.4 Causal delivery

`Doc.apply(op)` ([`doc.ts`](packages/crdt/src/doc.ts#L239)) drops an op whose `seq` is at or below the state vector (a duplicate), otherwise parks it in a per-site queue. An op is *applied* only when both hold: `seq == stateVector[site] + 1`, and its dependency exists (an insert's `origin`, a delete's `target`). Applying one op can unblock others, so the queue is drained until nothing more can move. Ops that never become ready stay buffered (`pendingCount()`), they are never applied out of order.

### 3.5 Why replicas converge

This is an argument, and the property tests below are the evidence that the implementation matches it.

1. An insert op carries a fixed `id`, `origin` and `value`. Nothing about those depends on which replica applies it or when. So any replica that has applied the same **set** of inserts holds the same tree: same nodes, same parent edges.
2. The sequence is a function of that tree alone: pre-order walk, children sorted by descending `(counter, site)`. `(counter, site)` is a total order on ids (two different elements never share both, because the site generated them with a strictly increasing clock). So the sequence is determined by the set of inserts, not by their arrival order.
3. The integration rule computes exactly that position (section 3.2), given that the origin is already present. The causal buffer guarantees the origin is present before an insert is applied.
4. A delete only sets a flag that is never cleared. "Set of tombstoned ids" is a grow-only set, so union is commutative, associative and idempotent.
5. Duplicates are ignored by the `seq` check. So two replicas that have received the same set of ops (in any order, with any duplicates) are in the same state. Because the transport is "everything the other side lacks, eventually", they receive the same set.

What is **not** covered by this argument: that the relay and the sync protocol really deliver the full set (that is what the integration tests, the simulation and the chaos run check), and that the code matches the argument (property tests, below).

### 3.6 Worked example: two concurrent inserts at the same position

Both sites start from an empty document and type one character at position 0 while disconnected from each other. This is the scenario in [`doc.test.ts`](packages/crdt/test/doc.test.ts#L86).

```
Site A:  insert 'a'  id={A,1}  origin=HEAD  seq=1
Site B:  insert 'b'  id={B,1}  origin=HEAD  seq=1
```

Both ops have the same origin and the same counter, so the tie is broken by site id: `"B" > "A"`, so `{B,1}` is the larger id and sorts first among HEAD's children.

| Replica | Step | Scan after HEAD | Result |
|---|---|---|---|
| A | applies its own `a` | nothing follows HEAD | `a` |
| A | receives B's `b` `{B,1}` | next element is `{A,1}`; it is **not** greater than `{B,1}`, so stop here and insert before it | `b a` |
| B | applies its own `b` | nothing follows HEAD | `b` |
| B | receives A's `a` `{A,1}` | next element is `{B,1}`; it **is** greater than `{A,1}`, so skip it; end of list | `b a` |

Both replicas read `ba`. The test asserts exactly that for the same pair of ops, and a second test shows that when one site's clock is further ahead, the higher **counter** wins whatever the site names are (`'xyBA'`, [`doc.test.ts`](packages/crdt/test/doc.test.ts#L98)).

### 3.7 What checks this

| Claim | Checked by |
|---|---|
| Replicas converge after every op is delivered in a random order with duplicates; internal state, tombstones and tree shape are identical, nothing is left buffered | [`convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts#L73): 2-5 replicas, up to 80 steps, 400 random histories (fast-check) |
| Delivery order does not matter, including strictly reversed delivery | same file: 300 and 200 random histories |
| Idempotent, commutative, associative (snapshot merge is a join) | same file, `algebraic properties`: 200 / 500 / 200 random histories |
| Out-of-order delivery is buffered and drained correctly | [`doc.test.ts`](packages/crdt/test/doc.test.ts#L137) (unit) and the "causal buffering" property (300 histories) |
| A single replica behaves like a plain array of code points | same property file, 300 histories |
| A surviving cursor anchor tracks the same logical position on every replica | same file, 200 histories |
| Concurrent insert ordering and tie-breaks | [`doc.test.ts`](packages/crdt/test/doc.test.ts#L85) |

---

## 4. CRDT vs Operational Transformation

**What each does.** *Operational Transformation* keeps operations as positional edits ("insert `x` at index 4"). When two users' edits are concurrent, a transformation function rewrites one edit so it still means the right thing after the other has been applied. *A CRDT* changes the data model so that every character has a stable identity and operations refer to identities, not indexes. Merging is then a deterministic function of the set of operations, and no rewriting of concurrent operations is needed.

**What OT is good at.** OT is mature and has shipped in production collaborative editors. It stores no per-character identity or tombstones, so the document stays compact, and its behaviour for rich text is well explored. It does not inherently need a central server, but the practical designs do: with a central server that totalizes the order of operations you only need transformation functions for pairs of operations. Without one, transformation functions must satisfy extra conditions (often called TP1 and TP2) that are known to be hard to get right (the OT literature has examples of published peer-to-peer algorithms later found to be incorrect; I have not re-verified specific cases here).

**What a CRDT costs.** Every element carries an id and an origin, deletes leave tombstones, and the sequence only grows unless you do garbage collection, which needs knowledge about what every replica has seen (section 10). Interleaving behaviour of concurrent runs is a property of the specific CRDT (section 10).

**Why a CRDT here.**

- The requirement is a relay-only server: it stores and forwards, it does not serialise or transform. With a CRDT the server does not need to understand the document at all. It dedupes by `(site, seq)` and forwards.
- Offline editing is the normal case, not an exception. A client that edits for ten minutes offline produces operations that were never transformed against anything the server did meanwhile. With a CRDT they simply merge. With server-side OT, the server has to transform a long divergent history against what others wrote, or the client must.
- Reconnection is uniform: "send me what I lack" works for new clients, short outages and long outages, and the merge is idempotent.
- The correctness argument fits on a page (section 3.5) and is testable by the property "any delivery order gives the same state".

**What I gave up.** Memory and storage proportional to characters ever typed, not to the visible text. No rich text. A known interleaving anomaly in one scenario. If the product were a long-lived, heavily edited rich-text document with a central server anyway, OT (or a CRDT with garbage collection and run-length encoding) would be worth a second look.

---

## 5. Protocol

Types and the long-form description live in [`packages/protocol/src/messages.ts`](packages/protocol/src/messages.ts). Messages are JSON text frames over one WebSocket at `/ws`. Every incoming frame is parsed by hand-written guards in [`validate.ts`](packages/protocol/src/validate.ts) (tested in [`validate.test.ts`](packages/protocol/test/validate.test.ts) and [`validateSnapshot.test.ts`](packages/protocol/test/validateSnapshot.test.ts)); there is no schema library.

### 5.1 Messages

| Direction | `type` | Payload | Meaning |
|---|---|---|---|
| client to server | `join` | `v`, `docId`, `site`, `name`, `stateVector` | enter a room; the state vector says what the client already has (empty for a brand-new client). There is deliberately no colour field |
| client to server | `op` | `ops[]` | the sender's own new operations, in `seq` order. Every op must carry the sender's `site` |
| client to server | `presence` | `cursor?` (`{head, anchor}` or `null`), `name?` | cursor as CRDT anchors; absent means unchanged |
| client to server | `ping` | | heartbeat |
| server to client | `sync` | `ops[]` **or** `snapshot`, plus `stateVector` | what the joiner lacks. Exactly one of `ops` / `snapshot` is set |
| server to client | `op` | `from`, `ops[]` | another client's ops, already stored |
| server to client | `ack` | `site`, `seq` | see 5.2 |
| server to client | `resync` | `site`, `fromSeq` | a gap was detected; resend from `fromSeq` |
| server to client | `presence` | `full`, `peers[]` | `full: true` replaces the peer table, `false` is an upsert of changed peers |
| server to client | `leave` | `site` | a peer left or was evicted |
| server to client | `pong` | | heartbeat reply |
| server to client | `error` | `code`, `message` | `room_full`, `superseded`, `protocol` or `room_unavailable` |

### 5.2 Ack semantics

`ack {site, seq: N}` means exactly this: **the server has durably stored every op from `site` with `seq <= N`**. It says nothing about whether other clients have received them. Durable means the SQLite transaction has committed (with `synchronous=FULL`, see section 7). The relay sends it only after the commit returns. The first ack after a join carries the server's stored seq for that site, which tells the client what to (re)send.

A client keeps an op in its **outbox** until an ack with `seq >= op.seq` arrives, and after a reconnect it resends everything above the server's stored seq. Resends are safe because of the ingest rules.

### 5.3 Ingest rules (server, per site)

Let `last` be the highest seq the store holds for that site.

| Incoming | Action |
|---|---|
| `seq <= last` | duplicate: not stored again, not rebroadcast, still covered by the ack |
| `seq == last + 1` | store, then broadcast, then ack |
| `seq > last + 1` | **gap**: the whole batch is rejected (nothing stored or relayed) and the server sends `resync {fromSeq: last + 1}` |
| `op.site` differs from the joined site | protocol error, socket closed (1008) |
| a duplicate whose content differs from the stored op | protocol error, socket closed (a client that lost its state and reused its site id) |

The whole batch is handed to the store, duplicates included, so the store's conflict check can see them ([`relay.integration.test.ts`](apps/server/test/relay.integration.test.ts#L142) covers dup, gap, whole-batch rejection and persist-before-ack; [`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L529) covers the conflicting duplicate).

### 5.4 Resync

On `resync {fromSeq}` the client trims what the server already has and resends from `fromSeq`. If those ops were already discarded locally, the error is surfaced in the UI (`lastError`) rather than looping. Tested in [`collab.test.ts`](apps/client/test/collab.test.ts#L221) and [`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L282).

### 5.5 Limits and close codes

All limits are in `LIMITS` ([`messages.ts`](packages/protocol/src/messages.ts#L85)): 1 MiB per frame (enforced by `ws`, close 1009), 5000 ops per message, site id up to 64 characters, docId `[A-Za-z0-9_-]{1,64}`, 50 peers per room, 30 presence messages per second per socket. The client splits frames by **bytes** as well as by op count so that a long offline session still fits under the frame limit ([`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L506): 10,000 offline ops with a 1-character and a 64-character site id).

| Close code | Meaning |
|---|---|
| 1008 | policy: malformed or hostile message, rate abuse, or `superseded` (a newer connection took this site) |
| 1013 | try again later: room full or room unavailable |
| 1003 | binary frame received |
| 1009 | frame larger than 1 MiB |
| 4000 | server evicted the peer after missed heartbeats |

The client does not reconnect after a `superseded` close; it stays offline until the user presses Go online, because two tabs sharing one site id would otherwise fight forever ([`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L347)).


---

## 6. Presence

Presence (who is online, name, colour, caret and selection) is **ephemeral**. It lives in a per-room map on the relay and in a peer table on each client. It never touches the op log, the state vector or snapshots, and a relay restart starts with nobody present. Protocol details are in the header of [`messages.ts`](packages/protocol/src/messages.ts#L32).

**Cursors are CRDT anchors, not integers.** A cursor is `{head, anchor}`, each an element id meaning "immediately **after** this element" (`HEAD` means the start of the document). An integer index is derived only on the receiver, from the document it has right now (`resolvePeers` in [`presence.ts`](apps/client/src/presence.ts#L127)), and is re-derived on every document change. So when a remote insert lands before a peer's caret, the caret follows its character. Resolution rules:

| Anchor element is... | The cursor is drawn... |
|---|---|
| present and visible | just after it |
| deleted (tombstone) | after its nearest surviving predecessor |
| not delivered yet | **hidden**, never snapped to a guess |

A selection with one undelivered end is hidden too. Checked by [`presence.test.ts`](apps/client/test/presence.test.ts#L71) (pure resolution, including emoji), the anchor property in [`convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts#L284) (200 random histories), and a fuzz in [`net.integration.test.ts`](apps/client/test/net.integration.test.ts#L184) that moves selections randomly through the real binding and relay and compares what each observer draws against an independent oracle.

**Ordering invariant.** The relay persists and broadcasts ops synchronously while handling the sender's message, and flushes presence on a later tick (30 ms, latest state per site wins). One socket's messages are processed in order. So a presence update can never reach an observer before the ops it was sent after, and a cursor on a just-typed character never references an element the observer has not been sent. The client mirrors this by flushing its outbox before every presence send. Checked by [`presence.integration.test.ts`](apps/server/test/presence.integration.test.ts#L200). If it were ever violated, the observer would hide the cursor (table above), not misplace it.

**Join and leave.** The joiner gets the **full** peer list once, itself included, which is how it learns its server-chosen colour and sanitized name. Everyone else gets one coalesced upsert. The relay picks the colour from a fixed palette (least used in the room); a client cannot choose one. Names are sanitized on the server (control and bidi characters stripped, trimmed, at most 32 code points, otherwise "Anonymous <animal>") and rendered only as React text children; colours pass through a strict `#rrggbb` check ([`presence.dom.test.ts`](apps/client/test/presence.dom.test.ts) has hostile-name and hostile-colour cases). A client wipes its peer table on any disconnect and re-announces its cursor after every join.

**Heartbeat and cleanup.** The client sends `ping` every 10 s. Any inbound frame counts as liveness, so a large sync ahead of a pong cannot get a healthy client evicted. The relay evicts a peer silent for 3 intervals (30 s): it broadcasts `leave` exactly once (even though the socket's own close event fires afterwards) and closes the socket with 4000. A client that gets no `pong` within 15 s abandons its socket and reconnects. Clean closes broadcast `leave` immediately. Checked by [`presence.integration.test.ts`](apps/server/test/presence.integration.test.ts#L235) (virtual time through a `ManualScheduler`, no sleeps) and [`collab.presence.test.ts`](apps/client/test/collab.presence.test.ts#L369).

**Limits.** 50 peers per room (`room_full`, close 1013), 30 presence messages per second per socket (excess is dropped; the socket is closed only after 5 consecutive seconds over the limit), and a malformed presence message closes only the sender's socket ([`presence.integration.test.ts`](apps/server/test/presence.integration.test.ts#L438)).

**Why ephemeral.** Presence changes many times per second and is meaningless after a disconnect. Persisting it would add write load and stale rows with no benefit. That presence causes no store writes, and leaves the `ops` and `snapshots` tables identical under heavy presence traffic, is checked by [`presence.integration.test.ts`](apps/server/test/presence.integration.test.ts#L519) and [`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L448).

**Not modelled.** Presence is unauthenticated: a client can claim any (sanitized) name. A site id that someone else knows can be superseded. There is no "idle" state: a peer is online while its socket is alive.

---

## 7. Persistence

Source: [`sqliteStore.ts`](apps/server/src/sqliteStore.ts) (header comment is the long form) and [`store.ts`](apps/server/src/store.ts).

### 7.1 Schema (version 1, `PRAGMA user_version`)

```sql
CREATE TABLE ops (
  doc_id  TEXT    NOT NULL,
  site    TEXT    NOT NULL,
  seq     INTEGER NOT NULL CHECK (seq >= 1),
  counter INTEGER NOT NULL,          -- Lamport counter, for inspection only
  payload TEXT    NOT NULL,          -- canonical JSON of the op
  PRIMARY KEY (doc_id, site, seq)    -- the primary key IS the idempotency key
);
CREATE TABLE snapshots (
  doc_id       TEXT    PRIMARY KEY,  -- only the latest snapshot per document
  state_vector TEXT    NOT NULL,     -- also the compaction FLOOR
  payload      TEXT    NOT NULL,
  created_at   INTEGER NOT NULL
);
```

- **Append-only log + snapshots.** Ops are appended; every `SNAPSHOT_EVERY_OPS` (default 1000) stored ops the relay writes a snapshot **after** acking, and the ops the snapshot covers are deleted in the same transaction ("compaction").
- **The floor is the snapshot's state vector.** The floor and the snapshot that justifies it are one row written by one statement, so they cannot disagree.
- **Replay order** is the table's implicit rowid. Live rows only ever get larger rowids, so "appended earlier" means "smaller rowid".
- **The durable state vector is derived**, per site `max(floor, highest seq still in ops)`. There are no counters to keep in sync.
- A database written by a newer build is refused and left untouched. Older ones are migrated, each step in its own transaction including the version bump.
- Everything read back goes through the protocol validators. A damaged row makes **that room** return `room_unavailable` (close 1013) while other rooms and the process carry on ([`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L558)).

### 7.2 Durability: WAL with `synchronous=FULL`

`journal_mode=WAL, synchronous=FULL` is the default. An ack means "durably stored", and in WAL mode `synchronous=NORMAL` does not fsync the log on every commit: a *process* crash is safe, but a *power loss* can roll back the most recent commits, which would be an acked-but-lost op.

Measured on the final code (Windows, Node 22.24, one transaction per 5-op typing burst, 300 commits; three runs, ranges shown):

| synchronous | median commit | p95 |
|---|---|---|
| `FULL` (default) | 0.87 to 1.04 ms | 1.31 to 1.61 ms |
| `NORMAL` | 0.19 to 0.28 ms | 0.48 to 0.55 ms |

So `FULL` costs roughly 4x per commit on this machine, under 1.1 ms in absolute terms. It is ack latency, never keystroke latency, because clients apply edits locally first. Disk and OS make this number vary a lot (an earlier run on the same machine measured about 2.4 ms median for `FULL`), so treat it as an order of magnitude, not a promise. The store is synchronous, so a commit also blocks the event loop for its duration.

What is tested and what is not: the crash test ([7.4](#74-room-lifecycle-and-the-sigkill-test)) proves **process-crash** safety. It cannot prove power-loss safety, because the OS page cache survives a process kill. That part rests on SQLite's documented WAL+`FULL` behaviour.

### 7.3 Atomic compaction, the floor, and the snapshot fallback

- `appendOps` and `saveSnapshot` are each one `BEGIN IMMEDIATE` transaction. A failure at any point leaves the old state or the new state ([`store.sqlite.test.ts`](apps/server/test/store.sqlite.test.ts#L208) injects failures with SQLite triggers).
- A snapshot failure never costs an ack or a connection: it is logged, the counter resets, and the log keeps growing until the next attempt ([`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L331)).
- `Store.opsSince(doc, stateVector)` returns the missing ops, **or `null` if the log no longer covers the client** (its vector is behind the floor). The relay then sends a snapshot instead. The client **merges** it (the merge is idempotent and keeps unsynced local edits). A client exactly *at* the floor gets only the later ops. See the reconnect diagram in section 2.3, and [`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L211).
- Two store implementations share their decision logic (`planAppend`, `behindFloor`, `checkSnapshotAcceptable`) and one contract suite ([`store.contract.ts`](apps/server/test/store.contract.ts)) runs against both. A property test ([`store.property.test.ts`](apps/server/test/store.property.test.ts)) runs random histories (edits, flushes, compactions, restarts, duplicate delivery) against `InMemoryStore`, `SqliteStore` and an independent oracle, checking after every step: 150, 100 and 100 random histories over three generators.

### 7.4 Room lifecycle and the SIGKILL test

- **Load:** a room is built on first join from the latest snapshot plus the log tail, then checked: nothing left pending, and the replayed state vector equals the store's. A failed check refuses the room rather than serving a wrong document.
- **Unload:** 30 s after the last client leaves (injectable scheduler). A rejoin inside that window cancels it and touches nothing. Presence goes with the room ([`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L354)).
- **Restart:** a new client gets the full state; a reconnecting client gets only what it missed, across a restart ([`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L126)).
- **Crash:** [`crash.integration.test.ts`](apps/server/test/crash.integration.test.ts#L130) runs the real server (`src/main.ts`) as a child process on a temp file with compaction every 20 ops, `SIGKILL`s it three times while three clients are mid-typing, restarts it on the same file, and checks that every op a client saw acked is in the file, nothing is duplicated, and all replicas (and a fresh one) are identical. A second test kills the process in the same event-loop turn as the **first** ack (batches of 1, 40 and 3000 ops) and reads the file with an independent connection ([line 187](apps/server/test/crash.integration.test.ts#L187)). Those are two tests, so this is evidence for the "ack after commit" order, not a proof.

### 7.5 Single-process assumption and scaling out

**One relay process per database file.** Room state (peers, presence, the per-room `Doc`) lives in that process, and the store assumes nothing else writes the same rows. The store is synchronous (`better-sqlite3`), which makes persist-then-broadcast-then-ack trivially ordered with no interleaving between concurrent messages.

To scale out you would need: a shared pub/sub (for example Redis or NATS) so a broadcast reaches clients connected to other relay processes; **per-document ownership** (route a document to one process at a time, for example by consistent hashing, so ordering and dedupe stay local), or an async store (Postgres) with a per-document serialisation queue; presence moved to a shared ephemeral store or kept per owner; and a way to move a room when its owner dies. None of that is built or tested here.

---

## 8. Testing strategy

All counts below are from a run on the final code, on **Node 22.24 (Windows)**, with `npm test` (vitest 2.1.9): **647 tests in 25 files, all passing**; `npm run typecheck` is clean. Thirty consecutive full runs of the final code all passed; each took 21.7 to 106.4 s wall-clock including `npx` start-up (mean 45.7 s). Timing varies from run to run and machine to machine.

| Tests | File | What it covers |
|---|---|---|
| 35 | [`crdt/test/doc.test.ts`](packages/crdt/test/doc.test.ts) | insert/delete, ordering, causal buffering, cursor anchors, snapshots, emoji |
| 14 | [`crdt/test/convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts) | property tests (fast-check) and the pinned interleaving behaviour |
| 16 | [`protocol/test/validate.test.ts`](packages/protocol/test/validate.test.ts) | message guards, hostile input |
| 31 | [`protocol/test/validateSnapshot.test.ts`](packages/protocol/test/validateSnapshot.test.ts) | snapshot structural invariants |
| 28 | [`server/test/store.memory.test.ts`](apps/server/test/store.memory.test.ts) | store contract on `InMemoryStore` |
| 88 | [`server/test/store.sqlite.test.ts`](apps/server/test/store.sqlite.test.ts) | contract on SQLite (memory and WAL file) plus SQLite specifics |
| 3 | [`server/test/store.property.test.ts`](apps/server/test/store.property.test.ts) | random histories vs oracle |
| 39 | [`server/test/relay.integration.test.ts`](apps/server/test/relay.integration.test.ts) | real WebSockets: concurrency, joins, ingest rules, hostile input |
| 27 | [`server/test/presence.integration.test.ts`](apps/server/test/presence.integration.test.ts) | presence, heartbeat, limits |
| 25 | [`server/test/persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts) | restart, floor, lifecycle, damaged rooms |
| 7 | [`server/test/durability.order.test.ts`](apps/server/test/durability.order.test.ts) | persist-then-broadcast-then-ack ordering |
| 9 | [`server/test/eviction.test.ts`](apps/server/test/eviction.test.ts) | late frames from evicted, superseded and stale connections are dropped |
| 2 | [`server/test/crash.integration.test.ts`](apps/server/test/crash.integration.test.ts) | SIGKILL recovery |
| 39 | [`client/test/binding.test.ts`](apps/client/test/binding.test.ts) | text/selection to ops, UTF-16 vs code points |
| 27 | [`client/test/controller.test.ts`](apps/client/test/controller.test.ts) | simulated textarea: typing, paste, IME, remote caret, caret while typing |
| 44 | [`client/test/collab.test.ts`](apps/client/test/collab.test.ts) | outbox, acks, resync, backoff, offline toggle |
| 33 | [`client/test/presence.test.ts`](apps/client/test/presence.test.ts) | pure cursor resolution |
| 40 | [`client/test/collab.presence.test.ts`](apps/client/test/collab.presence.test.ts) | peer table, heartbeat, wiring |
| 39 | [`client/test/presence.dom.test.ts`](apps/client/test/presence.dom.test.ts) | cursor overlay and online list in jsdom |
| 18 | [`client/test/ui.dom.test.ts`](apps/client/test/ui.dom.test.ts) | avatars, initials, copy-link, empty hint (structure and safety only) |
| 20 | [`client/test/editor.dom.test.ts`](apps/client/test/editor.dom.test.ts) | real React components in jsdom, caret while typing |
| 8 | [`client/test/net.integration.test.ts`](apps/client/test/net.integration.test.ts) | fuzz: real binding + real relay + real WebSockets |
| 22 | [`client/test/reconnect.test.ts`](apps/client/test/reconnect.test.ts) | reconnect checklist over a manual network |
| 29 | [`client/test/sim.deterministic.test.ts`](apps/client/test/sim.deterministic.test.ts) | fixed-seed simulations, determinism, shrinker, CLI |
| 4 | [`client/test/chaos.test.ts`](apps/client/test/chaos.test.ts) | real WebSockets through a faulty TCP proxy |
| **647** | 25 files | |

Those rows add up to 647. There are no sleeps in the tests: waits are event-driven, and time-dependent code takes an injected clock (`ManualScheduler`, `ManualTimers`, a virtual clock in the simulation).

**Unit tests** pin the exact behaviour (tie-breaks, buffering, tombstones, anchors).

**Property tests** ([`convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts)): each generated history is a random session on 2-5 replicas with random inserts, deletes and partial syncs (a random subset of missing ops, shuffled, with duplicates), so replicas are concurrent in a realistic way. At the end every op is delivered to every replica in a random order with duplicates. The assertions are: identical text, identical internal state (tombstones and tree shape), identical state vectors, nothing left buffered, and no inserted element lost. The numbers of random histories per property are in the table in section 3.7. That is "property-tested over N random histories", not a proof.

**Mutation checks.** I broke the code on purpose, one change at a time, and checked that something fails. It measures whether the tests can see a given bug. Summary (full tables in [`docs/notes.md`](docs/notes.md)):

| Where | Mutant | Result |
|---|---|---|
| CRDT / sim | `compareIds` ignores the site id (tie-break broken) | 43 failing tests in 13 files, including the CRDT property tests; the simulation also fails with the CRDT unit tests out of the picture |
| Server | ack sent before `appendOps` | caught by **one** test at first, because only a failing commit distinguishes the orders. Strengthened in M6 to 8 tests (call-order, file-visible-at-ack, SIGKILL-at-first-ack) |
| Server | `behindFloor` always false (floor not honoured) | 20 failures across contract, property, relay and persistence tests |
| Server | `loadSnapshot` drops tombstones | killed by the property test (12 failures) and restart tests |
| Server | presence cursor written to the op log | killed by **one** test at first ("presence is never persisted"), strengthened with row-level checks in M5 |
| Client | outbox trimmed on send instead of on ack | 27 failures in 4 files |
| Server | `(site, seq)` dedupe removed (`planAppend` stores a resend again) | 11 failures in 7 files. **Survived the simulation at first** |
| Client | manual offline does not block the browser's `online` event | 5 failures. **Survived the simulation at first** |
| Client | reconnect backoff never reset on a successful join | 2 failures. **Survived the simulation at first** |

The three that survived the simulation are the useful ones. Each showed that the simulation lacked a check (`offline-not-honoured`, `backoff-not-reset`) or a fault (duplicate delivery of client op frames). Those were added and the mutants then fail the simulation too. A simulation is only as good as its invariants. Mutation testing is how I measured that. It does not prove the suite is complete.

**The fuzz oracle** ([`net.integration.test.ts`](apps/client/test/net.integration.test.ts#L184)): 3 and 2 real clients type random edits (emoji and newlines included) through the real binding, to a real relay, over real WebSockets. After **every step** the textarea must equal the document, and every observer's drawn cursors must be hidden or equal to an independent walk of the snapshot (not the code under test); at quiescence all replicas must be identical.

**The deterministic simulation** (`npm run sim`, [`apps/client/simulation/`](apps/client/simulation)): the real `CollabClient`, `EditorController`, binding, relay and store, on a virtual clock and a seeded random generator, over a TCP-shaped network model. Faults: latency spikes, partitions (held frames, or a reset if they outlast a TCP timeout), connection drops, server restarts, close-handshake timeouts, duplicated client `op` frames, the user toggling offline, and the browser's `online`/`offline` events. After every step it checks invariants (no spurious supersede, the user's offline choice honoured, backoff resets, textarea equals document, no ack beyond what was issued, no server error log, and no acked op lost at a restart). After healing and draining it checks that all client texts and CRDT states are identical, every acked op is in the store exactly once per `(site, seq)`, no unsynced ops remain, store replay equals the clients, a fresh joiner gets the same document, and presence has no ghosts. A failing seed is printed with its replay command and shrunk to the steps that matter. A run is a pure function of its seed.

Measured on the final code (Node 22, 4 clients x 300 steps):

| Command | Result |
|---|---|
| `npm run sim` (random seed, SQLite) | 1 run, passed; about 2.6 s end to end including `npx` and Node start-up |
| `npm run sim -- --seed 1 --runs 100 --store memory --no-shrink` | all 100 passed, 30,000 steps, 20.2 s and 24.6 s in two runs |
| `npm run sim -- --seed 1 --runs 100 --store sqlite --no-shrink` | all 100 passed, 30,000 steps, 33.8 s and 38.6 s in two runs |
| `npm run sim:chaos -- --seed 1 --runs 5` | all 5 passed, 21.8 s and 22.1 s in two runs (about 4 to 5 s per run) |

Those are 200 simulated runs and 5 chaos runs. Over the whole project more were run while developing, and the soaks found one real bug (section 9). Passing runs show **no violation was found in those seeds**. They do not show there is none.

**Chaos** (`npm run sim:chaos`, [`chaos.ts`](apps/client/simulation/chaos.ts), [`proxy.ts`](apps/client/simulation/proxy.ts)): the same plan generator and end-state checks, but real `ws` sockets and a real relay on real time behind a TCP proxy that delays bytes, severs connections (RST), or half-opens them (silently swallows traffic, so only heartbeats can notice). It checks that the real stack matches the model. It is **not deterministic**: a seed fixes the plan and the victims, not the interleaving.

**What the simulation and chaos do NOT model:** power loss and torn disk writes (only whole-process death), clock skew (each side's heartbeat uses its own clock), byte-level corruption or truncated frames, loss of a frame inside a live TCP connection (TCP does not do that; the `resync` path is covered by unit tests instead), malicious clients, multiple relays, and **page reloads** (a reload makes a new site id, see section 10). Chaos also does not restart the server (the port would have to be reclaimed). The deterministic simulation and `persistence.integration` cover restarts.


---

## 9. Bugs the tests found

Six stories, each with what failed, the cause, the fix and the test that now pins it. The long forms are in [`docs/notes.md`](docs/notes.md).

**1. Site ids named like `Object.prototype` members.** State vectors are plain objects, and the code reads them as `sv[site] ?? 0`. A client that picks the site id `constructor` or `__proto__` would read an *inherited* value (a function, or the prototype) instead of `undefined`, which corrupts seq checks. Site ids come from untrusted clients, so this is reachable over the wire. Fix: `isUsableSiteId` rejects empty ids and `Object.prototype` member names in the CRDT, and the protocol validators reject them at the edge, including inside state vectors and cursor anchors. Pinned by [`doc.test.ts`](packages/crdt/test/doc.test.ts#L38), [`validate.test.ts`](packages/protocol/test/validate.test.ts#L35), [`validateSnapshot.test.ts`](packages/protocol/test/validateSnapshot.test.ts#L61) and [`relay.integration.test.ts`](apps/server/test/relay.integration.test.ts#L262). *Honest note:* my notes record this as a hazard identified and designed against, not as a failing test I then fixed, so I am not claiming a test discovered it.

**2. Notify before the view is consistent.** In the client binding, `applyLocal` queued ops with `collab.localOps()` (which notifies subscribers) *before* it made the textarea consistent with the document. A subscriber therefore saw the document one edit ahead of the DOM for one notification. Found by the fuzz test's per-notification invariant ("textarea equals document after every step"). Fix: publish the view first, then queue the ops. The fuzz in [`net.integration.test.ts`](apps/client/test/net.integration.test.ts#L184) is what keeps it fixed.

**3. The stale announced cursor after a remote delete.** When a *remote* delete removed the element under my caret, my local caret correctly re-anchored on its surviving predecessor P, but the cursor I had *announced* to others stayed anchored on the tombstone X. A concurrent insert between P and X then rendered on the wrong side of my caret for every other peer. The fuzz reported it as `s1 sees s0 at 5..5, but s0's own selection is 4..4`. Fix: `EditorController.remoteMutation` re-announces the (possibly re-anchored) selection. The lesson: an anchor sent on the wire is a promise about the document at that moment, and when the local replica changes what the caret anchors to, the promise has to be renewed. Pinned by the regression test at [`collab.presence.test.ts`](apps/client/test/collab.presence.test.ts#L578), which I confirmed fails without the fix.

**4. The stale-join eviction (simulation seed 59).** The only real *product* bug the simulation found. Reproduce with `SEED=59 CLIENTS=4 STEPS=300 STORE=memory npm run sim`; the shrinker reduced the plan to four steps: a client types, then the browser reports `offline` while its `join` is still crossing the network.
- *What happened:* the client opened connection N; the browser said "offline" before N's `join` arrived, so the client abandoned N and reconnected (N+1, joined, online). N's `join` then reached the relay *after* N+1's, because different TCP connections keep no order between them. The relay took it for a second tab holding the same site and closed the **live** N+1 with `1008 superseded`. The client obeyed the supersede rule and stayed offline until the user pressed Go online.
- *Cause:* the relay decided "who is newer" by when the `join` *arrived*, not by when the connection was *accepted*.
- *Fix:* every connection gets a monotonic accept id, and a `join` from a connection **older** than the one holding the site is refused instead of displacing it ([`server.ts`](apps/server/src/server.ts#L321)). A genuinely newer connection (a second tab) still takes over.
- *Tests:* [`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L384) ("REGRESSION (sim seed 59)", fails without the fix, checked with `git stash`), a test that a newer connection still takes over, and seed 59 pinned in [`sim.deterministic.test.ts`](apps/client/test/sim.deterministic.test.ts#L29).
- *Why nothing else caught it:* it needs the relay's view of join order across two connections of one client. Client-only fakes cannot produce that, and the real-WebSocket tests never abandon a connection with a join in flight.

**5. The caret jumped back after every keystroke (found by hand, in Chrome, not by a test).** After any remote change, typing moved the caret back to where it had been before the keystroke; End then typing did the same.
- *Cause:* `EditorController.publish()` stores a `selection` in the view as a one-shot instruction ("restore the caret here after a remote change"). The local-edit path then updated `text` but kept that old `selection`. Every local edit also notifies the client, which re-renders `<Editor>`, and the layout effect re-applied the stale `selection` over the caret the browser had just placed. Receiving a non-empty document from the server is itself a remote change (the `sync`), so a single tab was enough to trigger it. In the jsdom test, typing into an empty document with no remote change passes even without the fix.
- *Fix:* `applyLocal` clears `selection` on the normal path, and the layout effect writes the selection only when it differs from the DOM's. Reverting only the controller change leaves all 13 new tests failing; reverting only the Editor guard leaves them passing. So the stale selection is the cause, and the guard is defence in depth.
- *Tests:* 7 in [`controller.test.ts`](apps/client/test/controller.test.ts) and 6 in [`editor.dom.test.ts`](apps/client/test/editor.dom.test.ts) fail without the fix (checked with `git stash`); they assert `selectionStart`/`selectionEnd` after every keystroke.
- *Why nothing caught it:* `SimTextarea` applied the view only when the controller notified, and a local edit does not notify the controller, so the layout-effect re-run never happened in the simulation. The jsdom tests typed one burst, or never had a remote change first. The fuzz compared text and cursors, never the caret after each keystroke. `SimTextarea` now models the effect, gated on the same deps as React.

**6. Frames from a connection the relay had just evicted were logged as protocol errors (found as a chaos test that failed in a few percent of runs).** `chaos.test.ts` failed with `server-error-log: protocol error: join first`.
- *Cause:* when the relay's event loop stalls for longer than the heartbeat deadline, its timer sweep runs before it reads the frames already waiting on healthy sockets. Their `lastSeen` is stale, so it evicts them (detaches the connection, closes with 4000). The queued `op` and `presence` frames are then delivered to the detached connection, `conn.room` is null, and the handler throws `join first`: a protocol error log, an `error` frame, and a second close with 1008. The client did nothing wrong. It is the same class as the stale-join bug (a frame arriving at a connection the relay has already moved on from), not an ordering bug in the CRDT or the sync.
- *Fix:* `ClientConn.retired`, set when the relay evicts a connection, supersedes it with a newer join, or refuses a stale join. `message()` drops everything from a retired connection. A real violation on a live connection (op or presence before join) is still a protocol error; two tests pin that.
- *Evidence:* in 4 failures with the diagnostics on, every offending connection had been evicted by the heartbeat sweep first, silent for 369 to 415 ms against a 300 ms deadline, and its first late frame was an `op` each time. Injecting a 450 ms event-loop stall into the chaos run gave `join first` in 4 of 18 runs before the fix and 0 of 30 after (0 of 30 at 800 ms too). I did not measure event-loop lag inside the failing runs themselves.
- *Tests:* 9 in [`eviction.test.ts`](apps/server/test/eviction.test.ts), in-process and on a manual clock, 6 of which fail without the fix (checked with `git stash`).
- *Not fixed, on purpose:* a stall longer than the deadline still evicts healthy clients. They reconnect and resync, and the chaos convergence invariants held in every run, but there is no separate test for "no edit is lost after a spurious eviction". Detecting liveness from bytes received rather than frames processed would avoid the eviction; that is a design change, not part of this fix.
Also found along the way, and worth knowing: a latent frame-size bug (a long offline session could not sync because 5000 ops with a 64-character site id exceed the 1 MiB frame limit; the client now splits frames by bytes) and a hole in the simulation's own network model (seed 143, not a product bug). Both are in the notes.

---

## 10. Known limitations

- **Tombstone growth, and why GC needs causal stability.** Deleted elements are never removed, so memory, snapshots and replay cost grow with every character ever typed, not with the visible text. A tombstone can only be dropped when every replica has seen the delete **and** no concurrent or offline operation can still reference it as an origin or a cursor anchor. That needs to know every replica's state vector, and offline clients with no membership list make "every replica" unbounded. So GC is deliberately not done. A snapshot of 50,000 elements is about 5.2 MiB of JSON (see the table below).
- **RGA interleaving on repeated insertion at the same index.** Forward typing keeps two concurrent runs contiguous (`AÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ABÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦B`), also under random delivery order. But two users who each repeatedly insert at the *same index* (typing backwards, or always at position 0) create siblings of one origin, and with lock-step clocks their runs interleave character by character (`BABAÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦`). The result converges and loses nothing; it may just read oddly. This is a known RGA limitation (Fugue and FugueMax address it). Both behaviours are pinned: [`convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts#L326) (forward typing) and [line 351](packages/crdt/test/convergence.property.test.ts#L351) (repeated insertion at one index, asserting `'BA'.repeat(40)`).
- **O(n) element and anchor lookups.** `Doc` keeps elements in an array. Finding an element's index, inserting (`indexOf` plus `splice`), and resolving a cursor anchor are linear in the number of elements, tombstones included, and presence resolution repeats it per peer per document change. Fine at demo scale. A balanced tree or skip list, or an id-to-index map, is the fix.
- **`Doc.fromSnapshot` at 50k elements.** Measured on the final code (Node 22.24, Windows, 20% tombstones, three runs):

  | Elements (visible) | `toSnapshot` | `saveSnapshot` (serialise + write + compact) | `loadSnapshot` (read + validate) | `Doc.fromSnapshot` | JSON payload |
  |---|---|---|---|---|---|
  | 1,000 (800) | 0.4 to 0.7 ms | 2 to 3 ms | 2 ms | 1 ms | 0.10 MiB |
  | 10,000 (8,000) | 1.1 to 4.1 ms | 26 to 34 ms | 18 to 20 ms | 16 to 30 ms | 1.02 MiB |
  | 50,000 (40,000) | 25 to 28 ms | 278 to 364 ms | 123 to 178 ms | **895 to 1,046 ms** | 5.19 MiB |

  `fromSnapshot` grows faster than linearly (roughly 30 to 60x slower going from 10k to 50k elements, for 5x the data) because each node is integrated with `indexOf` plus `splice`. A single page-load or room-load of a 50,000-element document costs about a second of CPU. An earlier run measured 631 ms; the machine's timings vary, hence the range.
- **Snapshots block the event loop.** Building and writing a snapshot is synchronous and proportional to document size. At 50k elements the table above is a 280 to 360 ms stall for every room on that process. It happens after the ack, so it never delays an acknowledgement, but it delays everything else. The default interval is 1000 ops, and a large document wants a *larger* interval, because the cost depends on document size, not on the interval.
- **No undo/redo.** The browser's native undo is cancelled because setting `textarea.value` programmatically destroys its stack, and a meaningful "undo *my* last edit" in a shared document needs per-user operation tracking.
- **A fresh `siteId` per page load.** Unsynced offline edits live only in memory, so a **reload or closed tab loses edits that were never acknowledged** (the client shows a `beforeunload` confirmation while there are unsynced ops, and the header shows the count). Edits that were acked are safe. Reusing a site id would need the server to report the client's last durable seq so numbering can continue, plus an outbox persisted in the browser. Not built. This is the main reason the offline demo is a toggle, not "close the laptop".
- **Plain text only, no auth.** No formatting, comments, permissions or accounts. Anyone with the URL can edit, anyone can claim any display name, and a client that learns another's site id can supersede it.
- **Not grapheme-aware.** One element is one Unicode code point. A ZWJ emoji or a flag is several elements, so a concurrent edit or remote delete can split a grapheme cluster.
- **Node 24 on Windows.** On Node 24.15 with vitest 2.1.9 the WebSocket suite intermittently died with `Worker exited unexpectedly` (exit `0xC0000409`, a native fast-fail, no JS error) in roughly 5 to 15% of runs, while 53 runs on Node 22 had none (that count is about worker crashes only; assertion failures are a different matter, see section 9, story 6). It is strongly correlated with Node 24, not proven to be a Node bug, and no retry was added because that would hide real failures. The repo pins `engines: ">=22 <23"` and `.nvmrc` to 22. The evidence is in [`docs/notes.md`](docs/notes.md#test-environment-finding-honest-note). A failure with an assertion message is real; a bare worker crash on Node 24 is this issue.
- **Dev tooling advisories.** `npm audit` reports 6 findings, all in the dev toolchain (vitest, vite, esbuild); `npm audit --omit=dev` reports none. They need semver-major upgrades and were not taken. See [`docs/notes.md`](docs/notes.md#npm-audit-triage-run-on-the-final-lockfile---force-never-used). The Vite dev server now binds `127.0.0.1` by default, so these advisories are not reachable from other machines unless you opt in with `DEV_HOST=true` (section 1). The relay, which has no such advisories, still binds `0.0.0.0` by default.

---

## 11. Interview talking points

Each answer is one line, followed by where to point.

1. **Why does it converge?** Every insert has a fixed id and origin, so the set of inserts defines one tree; the document is its pre-order walk with siblings sorted by `(counter, site)`; deletes are a grow-only set of tombstone flags; duplicates are ignored. So the state is a function of the *set* of ops, not their order. *Point to:* section 3.5, [`doc.ts`](packages/crdt/src/doc.ts#L324), [`convergence.property.test.ts`](packages/crdt/test/convergence.property.test.ts#L73).
2. **Two users insert at the same spot?** Both ops name the same origin; the one with the higher Lamport counter (then the higher site id) is placed first, on every replica, so both read the same text. *Point to:* section 3.6, [`doc.test.ts`](packages/crdt/test/doc.test.ts#L85).
3. **What does an ack mean?** "The server has durably stored every op from this site up to seq N" and nothing about other clients. The relay persists, then broadcasts, then acks, and the client keeps ops in its outbox until acked. *Point to:* section 5.2, [`durability.order.test.ts`](apps/server/test/durability.order.test.ts#L91), [`crash.integration.test.ts`](apps/server/test/crash.integration.test.ts#L187).
4. **How do you test concurrency?** Four layers with different blind spots: property tests on the CRDT (random histories, shuffled delivery with duplicates), a real-WebSocket fuzz with an independent oracle, a deterministic seeded simulation on a virtual clock with fault injection, and a chaos run over real sockets. Then mutation checks to measure what those can actually see. *Point to:* section 8, [`apps/client/simulation/`](apps/client/simulation).
5. **Reconnect after compaction?** The relay asks the store for the missing ops; if the log was compacted past the client's state vector it gets `null` and sends a snapshot instead. The client merges the snapshot (idempotent) and keeps its unsynced edits, then resends anything above the server's ack. *Point to:* section 2.3, [`persistence.integration.test.ts`](apps/server/test/persistence.integration.test.ts#L211), [`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L198).
6. **How would you scale out?** Not built. The relay assumes one process per database. Scaling needs a shared pub/sub, per-document ownership (or an async store with a per-document queue), shared or per-owner presence, and room hand-off. The CRDT itself needs no change. *Point to:* section 7.5, [`sqliteStore.ts`](apps/server/src/sqliteStore.ts#L43).
7. **CRDT vs OT?** With a relay-only server and offline editing as the normal case, a CRDT merges without a central transformer and with one idempotent "send me what I lack" path. The cost is per-character metadata, tombstones and interleaving quirks. *Point to:* section 4.
8. **Tombstone growth?** Real and unsolved: memory and snapshot size track characters ever typed. Safe GC needs causal stability across all replicas, including offline ones, which a relay with no membership list cannot know. *Point to:* section 10, [`docs/notes.md`](docs/notes.md).
9. **Why are cursors element ids and not indexes?** An index is a claim about a document version; an id is stable across remote edits. The index is derived on the receiver from its own document each time, and an undelivered anchor hides the cursor instead of guessing. *Point to:* section 6, [`presence.ts`](apps/client/src/presence.ts#L127), [`presence.test.ts`](apps/client/test/presence.test.ts#L71).
10. **What would you do about a bug a test could not find?** Seed 59: a stale `join` evicting a live connection. Only the simulation could produce it, because it needs two TCP connections to reorder against each other. The fix was a monotonic connection id, and the lesson was to measure the simulation itself with mutants. *Point to:* section 9, [`reconnect.test.ts`](apps/client/test/reconnect.test.ts#L384).

---

## 12. Future work

Out of scope for this project and not built: **authentication**, **rich-text formatting**, **comments**, **permissions**, **mobile support**.

Engineering work I would do next, roughly in order of value:

- **Tombstone garbage collection**, once causal stability can be established (a membership list and per-replica state vectors, or epoch-based compaction).
- **Run-length merging** of consecutive characters into one element, to cut memory, snapshot size and `fromSnapshot` time (the 50k-element figure above is dominated by per-element cost). It must keep every property test and the simulation green.
- **A tree or skip list for the sequence** (or an id-to-index map), to remove the O(n) lookups in `Doc` and in cursor resolution.
- **A faster `Doc.fromSnapshot`** (bulk build instead of per-node `indexOf` plus `splice`).
- **Outbox persistence with stable site ids**, so a reload does not lose unsynced offline edits.
- **Horizontal scaling**: shared pub/sub, per-document ownership, an async store with a per-document queue (section 7.5).
- **Interleaving-free sequence algorithm** (Fugue or similar) to remove the repeated-insertion anomaly.
- **Moving snapshots off the event loop** (a worker thread, or incremental snapshots).
- **Local-only undo/redo**, **grapheme-aware editing**, and upgrading vitest and vite past the dev-tool advisories.

---

*Licensed under the MIT License, see [`LICENSE`](LICENSE). Engineering notes, decisions and the full mutant tables are in [`docs/notes.md`](docs/notes.md).*

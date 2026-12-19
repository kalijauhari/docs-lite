/**
 * The relay: accepts WebSocket connections, persists ops, and fans them out.
 *
 * ## Role (important for the design story)
 * The server is a RELAY AND PERSISTER, not an authority. It never decides what the
 * document says and never rejects an op for semantic reasons; clients converge via the
 * CRDT alone. All the server enforces is transport hygiene: well-formed messages, size
 * limits, and per-site seq contiguity (so the log is gap-free and dedupe is exact).
 *
 * The `Doc` held per room is used ONLY to produce snapshots (new-client sync and
 * compaction). It is never consulted to accept or reject an op, and reconnect diffs
 * come from the Store's op log, never from `Doc.opsSince`.
 *
 * ## Ordering guarantee: persist -> broadcast -> ack
 * Everything below is synchronous (Node is single-threaded; the Store is synchronous),
 * so one client message is handled atomically with respect to every other message.
 * There is no window in which a peer can observe an op that is not yet in the Store.
 *
 * ## Presence (see the protocol header for the wire rules)
 * Presence lives ONLY in `Room.clients` (RAM). Nothing in this file passes presence to the
 * Store, the Doc, the state vector or a snapshot.
 *
 * ## Room lifecycle
 * A room is loaded from the Store on first join: latest snapshot, then the later ops replayed through
 * `Doc.apply`. The result is CHECKED (nothing left buffered, state vector equal to the store's); a room
 * that fails the check, or whose rows fail validation, is refused with `room_unavailable` for the joining
 * socket only. Other rooms and the process are unaffected. When the last client leaves, the room's Doc
 * is dropped after `idleRoomMs` (so a quick reload does not re-read the database) and rebuilt from the
 * Store on the next join.
 *
 * ## Snapshots
 * After `snapshotEveryOps` new ops a room snapshots and compacts. Building a snapshot is synchronous
 * and O(document size), so it blocks the event loop for that long (see docs/notes.md for measurements).
 * It runs AFTER the ack: the ack must not wait for it, and its failure must not undo an ack that was
 * already truthfully sent.
 */
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { Doc, type Op, type StateVector } from '@docs-lite/crdt';
import {
  LIMITS,
  PROTOCOL_VERSION,
  ProtocolError,
  parseClientMessage,
  type ClientMessage,
  CLOSE,
  HEARTBEAT_REASON,
  SUPERSEDED_REASON,
  sanitizeName,
  type ClientPresenceMessage,
  type CursorState,
  type ErrorCode,
  type JoinMessage,
  type PeerInfo,
  type ServerMessage,
} from '@docs-lite/protocol';
import { pickColor } from './palette.js';
import { realScheduler, type Cancel, type Scheduler } from './scheduler.js';
import { InMemoryStore, StoreError, type Store } from './store.js';

/**
 * Default `snapshotEveryOps`. Snapshot cost is O(document size), not O(ops), so this trades replay
 * length on load (and log size) against how often the event loop stalls. See docs/notes.md.
 */
export const DEFAULT_SNAPSHOT_EVERY_OPS = 1000;
/** Default time an empty room stays loaded. */
export const DEFAULT_IDLE_ROOM_MS = 30_000;

/** The LIMITS that govern presence/heartbeat, overridable per relay so tests are fast. */
export interface RelayLimits {
  maxPeersPerRoom: number;
  presencePerSecond: number;
  presenceAbuseSeconds: number;
  presenceTickMs: number;
  heartbeatIntervalMs: number;
  heartbeatMissLimit: number;
}

export interface RelayOptions {
  store?: Store;
  /** 0 = pick an ephemeral port (tests). */
  port?: number;
  host?: string;
  /** false = do not listen on a port; connections come in only through `relay.attach()` (the simulator). Default true. */
  listen?: boolean;
  /** Write a snapshot (and compact the log) after this many new ops per room. 0 = never. */
  snapshotEveryOps?: number;
  /** Drop a room's in-memory Doc this long after its last client leaves. 0 = immediately. */
  idleRoomMs?: number;
  log?: (msg: string) => void;
  /** Override presence/heartbeat limits (tests). Defaults come from `LIMITS`. */
  limits?: Partial<RelayLimits>;
  /** Injectable clock/timers (tests advance time by hand). Defaults to real time. */
  scheduler?: Scheduler;
}

/**
 * The only things the relay needs from a connection. `ws` sockets are adapted to it below; the simulator
 * (apps/client/simulation) supplies its own, so the REAL relay logic runs under a virtual network and clock.
 */
export interface RelaySocket {
  readonly isOpen: boolean;
  send(data: string): void;
  close(code: number, reason: string): void;
  /** Hard stop, no closing handshake (shutdown). */
  terminate(): void;
}

/** What a transport calls on the relay for one attached socket. */
export interface RelayConnection {
  /** One frame arrived (`isBinary` frames are refused). */
  message(data: string, isBinary: boolean): void;
  /** The socket is gone (clean close, reset, or timeout). Idempotent. */
  closed(): void;
}

export interface Relay {
  readonly port: number;
  readonly store: Store;
  readonly http: HttpServer;
  /** The Express app (currently only serves /healthz). */
  readonly app: express.Express;
  /** Number of rooms currently loaded in memory. */
  roomCount(): number;
  /** Presence rows currently held for `docId` (RAM only; empty if the room is not loaded). Diagnostics/tests. */
  peers(docId: string): PeerInfo[];
  /** Serve a connection that did not come through the built-in WebSocket server. */
  attach(socket: RelaySocket): RelayConnection;
  close(): Promise<void>;
}

interface ClientConn {
  /** Accept order (monotonic per relay). A join from an OLDER connection must never displace a newer one. */
  id: number;
  ws: RelaySocket;
  room: Room | null;
  site: string;
  name: string;
  color: string;
  cursor: CursorState | null;
  /** Clock time of the last frame of ANY kind from this socket (heartbeat liveness). */
  lastSeen: number;
  /**
   * The relay has cut this connection off (heartbeat eviction, or a newer connection took its site) and told the
   * socket to close. Frames the peer had already sent are still in flight and may be delivered before the close
   * completes. They are not protocol violations and must have no effect, so `message()` drops them.
   */
  retired: boolean;
  /** Presence rate window: start time, messages in it, completed consecutive over-limit windows. */
  winStart: number;
  winCount: number;
  overWindows: number;
}

interface Room {
  docId: string;
  /** Snapshot source only. See file header. */
  doc: Doc;
  /** The live peer map, keyed by site: at most one connection per site. */
  clients: Map<string, ClientConn>;
  /** Ops stored since the last snapshot (seeded with the replayed tail on load). */
  opsSinceSnapshot: number;
  /** Peers changed since the last tick -> whether the sender must also receive its own record. */
  dirty: Map<ClientConn, boolean>;
  cancelFlush: Cancel | null;
  /** Pending idle unload, set while the room has no clients. */
  cancelUnload: Cancel | null;
}

const WS_CLOSE_UNSUPPORTED = 1003;
const WS_CLOSE_INTERNAL = 1011;

function sameAnchor(a: { site: string; counter: number }, b: { site: string; counter: number }): boolean {
  return a.site === b.site && a.counter === b.counter;
}

function sameCursor(a: CursorState | null, b: CursorState | null): boolean {
  if (a === null || b === null) return a === b;
  return sameAnchor(a.head, b.head) && sameAnchor(a.anchor, b.anchor);
}

export function startRelay(opts: RelayOptions = {}): Promise<Relay> {
  const store: Store = opts.store ?? new InMemoryStore();
  const snapshotEvery = opts.snapshotEveryOps ?? DEFAULT_SNAPSHOT_EVERY_OPS;
  const idleRoomMs = opts.idleRoomMs ?? DEFAULT_IDLE_ROOM_MS;
  const log = opts.log ?? (() => {});
  const clock = opts.scheduler ?? realScheduler;
  const lim: RelayLimits = {
    maxPeersPerRoom: LIMITS.maxPeersPerRoom,
    presencePerSecond: LIMITS.presencePerSecond,
    presenceAbuseSeconds: LIMITS.presenceAbuseSeconds,
    presenceTickMs: LIMITS.presenceTickMs,
    heartbeatIntervalMs: LIMITS.heartbeatIntervalMs,
    heartbeatMissLimit: LIMITS.heartbeatMissLimit,
    ...opts.limits,
  };
  const rooms = new Map<string, Room>();
  /** Every open socket, joined or not (an unjoined half-open socket must be reaped too). */
  const conns = new Set<ClientConn>();
  let nextConnId = 0;
  /** Set by `close()`: rooms that empty during shutdown are dropped at once instead of scheduling an unload timer. */
  let closing = false;

  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => void res.json({ ok: true, rooms: rooms.size }));

  const http = createHttpServer(app);
  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: LIMITS.maxMessageBytes });

  function send(ws: RelaySocket, msg: ServerMessage): void {
    if (ws.isOpen) ws.send(JSON.stringify(msg));
  }

  /**
   * Rebuild a document from durable state and CHECK the result. Throws on anything suspicious; the caller
   * turns that into `room_unavailable` for one socket.
   *  - latest snapshot (validated by the store), then the log tail through `Doc.apply`;
   *  - `pendingCount() === 0`: a buffered op after replay means the log references an element that was
   *    never stored (a lost or damaged row);
   *  - replayed state vector === the store's: catches ops that were skipped or never applied.
   */
  function rebuildRoomDoc(docId: string): { doc: Doc; replayed: number } {
    const snap = store.loadSnapshot(docId);
    const doc = snap ? Doc.fromSnapshot('server', snap) : new Doc('server');
    const tail = store.opsSince(docId, doc.stateVector());
    if (!tail) throw new StoreError('log tail is missing: compacted past its own snapshot', 'corrupt');
    doc.applyAll(tail);
    if (doc.pendingCount() !== 0) {
      throw new StoreError(`${doc.pendingCount()} op(s) still buffered after replay: the log references missing elements`, 'corrupt');
    }
    const want = store.stateVector(docId);
    const have = doc.stateVector();
    for (const site of new Set([...Object.keys(want), ...Object.keys(have)])) {
      if ((want[site] ?? 0) !== (have[site] ?? 0)) {
        throw new StoreError(`replayed state vector disagrees with the store for site ${site}: ${have[site] ?? 0} vs ${want[site] ?? 0}`, 'corrupt');
      }
    }
    return { doc, replayed: tail.length };
  }

  function loadRoom(docId: string): Room {
    const existing = rooms.get(docId);
    if (existing) {
      existing.cancelUnload?.();
      existing.cancelUnload = null;
      return existing;
    }
    const { doc, replayed } = rebuildRoomDoc(docId);
    const room: Room = { docId, doc, clients: new Map(), opsSinceSnapshot: replayed, dirty: new Map(), cancelFlush: null, cancelUnload: null };
    rooms.set(docId, room);
    log(`room "${docId}" loaded (${replayed} op(s) replayed)`);
    return room;
  }

  const peerInfo = (c: ClientConn): PeerInfo => ({ site: c.site, name: c.name, color: c.color, cursor: c.cursor });

  /**
   * Queue `conn`'s record for the next presence tick. Latest state per site wins (the
   * record is read at flush time), which is the coalescing the protocol promises.
   *
   * ORDERING INVARIANT (do not "optimise" this into an immediate send): ops are persisted
   * and broadcast synchronously inside `handleOps`, while presence is only ever sent from
   * `flushPresence`, on a LATER tick. A client's socket delivers its messages in order, so
   * "op, then presence anchored on it" is handled op-first, and the op reaches every observer
   * before any presence that references it. An observer therefore can't be handed a cursor
   * whose element it has not been sent; if it ever is (rejected gap batch, offline observer)
   * it hides the cursor instead of guessing a position.
   */
  function markDirty(room: Room, conn: ClientConn, includeSelf: boolean): void {
    room.dirty.set(conn, (room.dirty.get(conn) ?? false) || includeSelf);
    if (!room.cancelFlush) room.cancelFlush = clock.after(() => flushPresence(room), lim.presenceTickMs);
  }

  function flushPresence(room: Room): void {
    room.cancelFlush = null;
    const changed: Array<{ conn: ClientConn; self: boolean }> = [];
    for (const [conn, self] of room.dirty) if (room.clients.get(conn.site) === conn) changed.push({ conn, self });
    room.dirty.clear();
    if (changed.length === 0) return;
    for (const recipient of room.clients.values()) {
      const peers = changed.filter((c) => c.conn !== recipient || c.self).map((c) => peerInfo(c.conn));
      if (peers.length > 0) send(recipient.ws, { type: 'presence', full: false, peers });
    }
  }

  /** When the last client leaves, schedule the room's unload (immediately if `idleRoomMs` is 0). */
  function retireRoomIfEmpty(room: Room): void {
    if (room.clients.size > 0) return;
    room.cancelFlush?.();
    room.cancelFlush = null;
    room.dirty.clear();
    room.cancelUnload?.();
    const unload = (): void => {
      room.cancelUnload = null;
      if (room.clients.size === 0 && rooms.get(room.docId) === room) {
        rooms.delete(room.docId);
        log(`room "${room.docId}" unloaded`);
      }
    };
    if (idleRoomMs <= 0 || closing) unload();
    else room.cancelUnload = clock.after(unload, idleRoomMs);
  }

  function reject(conn: ClientConn, code: ErrorCode, message: string, closeCode: number): void {
    send(conn.ws, { type: 'error', code, message });
    conn.ws.close(closeCode, message.slice(0, 100));
  }

  function handleJoin(conn: ClientConn, msg: JoinMessage): void {
    if (conn.room) throw new ProtocolError('already joined');
    let room: Room;
    try {
      room = loadRoom(msg.docId);
    } catch (err) {
      // One bad document must not take the process (or any other room) down.
      log(`ERROR room "${msg.docId}" failed to load, refusing its clients: ${err instanceof Error ? err.message : String(err)}`);
      return reject(conn, 'room_unavailable', 'this document is temporarily unavailable', CLOSE.tryAgainLater);
    }

    // A site has at most one live connection per room: a reconnect supersedes a stale socket.
    // The newcomer takes over the old peer's color and cursor, so observers see an in-place
    // upsert, never a leave-then-join flicker. The old socket is told why and gets NO `leave`
    // (it is detached first, so its close event is a no-op).
    const previous = room.clients.get(msg.site);
    if (previous && previous.id > conn.id) {
      // A STALE join: this socket was opened BEFORE the one that holds the site, so its client has long since
      // moved on (it abandoned this socket and reconnected), and the join only now crawled through the network.
      // Evicting the live connection for it would tell a healthy client "opened elsewhere" and leave it offline.
      // The client can only have opened this socket before the other one if it has already abandoned it, so the
      // close below normally reaches a socket nobody listens to. For two real tabs sharing a site id it is simply
      // true: a newer connection holds the site.
      log(`stale join for ${msg.site} refused (connection ${conn.id} is older than ${previous.id})`);
      conn.retired = true; // whatever else this abandoned socket had in flight is moot too
      conn.ws.close(CLOSE.policy, SUPERSEDED_REASON);
      return;
    }
    if (!previous && room.clients.size >= lim.maxPeersPerRoom) {
      return reject(conn, 'room_full', 'room is full', CLOSE.tryAgainLater);
    }
    if (previous) {
      room.dirty.delete(previous);
      previous.room = null;
      previous.retired = true;
      previous.ws.close(CLOSE.policy, SUPERSEDED_REASON);
    }

    conn.site = msg.site;
    conn.name = sanitizeName(msg.name, msg.site);
    conn.color = previous?.color ?? pickColor([...room.clients.values()].map((c) => c.color));
    conn.cursor = previous?.cursor ?? null;
    const stored = store.stateVector(room.docId);

    // Brand-new client (empty vector): full snapshot. Reconnecting client: log diff from the
    // STORE; if the store's log was compacted past it, fall back to a snapshot. The client
    // merges a snapshot idempotently and keeps its own unacked edits.
    const diff = Object.keys(msg.stateVector).length === 0 ? null : store.opsSince(room.docId, msg.stateVector);
    if (diff) send(conn.ws, { type: 'sync', ops: diff, stateVector: stored });
    else send(conn.ws, { type: 'sync', snapshot: room.doc.toSnapshot(), stateVector: stored });
    send(conn.ws, { type: 'ack', site: msg.site, seq: stored[msg.site] ?? 0 });

    conn.room = room;
    room.clients.set(conn.site, conn); // replaces `previous` in place
    // The joiner gets the COMPLETE list once (itself included: that is how it learns its
    // assigned color and sanitized name); everyone else gets one coalesced upsert.
    send(conn.ws, { type: 'presence', full: true, peers: [...room.clients.values()].map(peerInfo) });
    markDirty(room, conn, false);
  }

  /** Per-socket presence rate limit. Returns false when this message must be dropped. */
  function admitPresence(conn: ClientConn): boolean {
    const now = clock.now();
    const elapsed = now - conn.winStart;
    if (elapsed >= 1000) {
      conn.overWindows = conn.winCount > lim.presencePerSecond && elapsed < 2000 ? conn.overWindows + 1 : 0;
      conn.winStart = now;
      conn.winCount = 0;
    }
    conn.winCount++;
    if (conn.winCount <= lim.presencePerSecond) return true;
    // Over the limit: drop. Only a socket that stays over for N consecutive windows is closed.
    if (conn.overWindows + 1 >= lim.presenceAbuseSeconds) {
      log(`presence flood from ${conn.site}`);
      conn.ws.close(CLOSE.policy, 'presence rate limit exceeded');
    }
    return false;
  }

  function handlePresence(conn: ClientConn, msg: ClientPresenceMessage): void {
    const room = conn.room;
    if (!room) throw new ProtocolError('join first');
    if (!admitPresence(conn)) return;
    let changed = false;
    let renamed = false;
    if (msg.cursor !== undefined && !sameCursor(conn.cursor, msg.cursor)) {
      conn.cursor = msg.cursor;
      changed = true;
    }
    if (msg.name !== undefined) {
      const name = sanitizeName(msg.name, conn.site);
      if (name !== conn.name) {
        conn.name = name;
        changed = renamed = true;
      }
    }
    if (changed) markDirty(room, conn, renamed);
  }

  function handleOps(conn: ClientConn, ops: Op[]): void {
    const room = conn.room;
    if (!room) throw new ProtocolError('join first');
    for (const op of ops) if (op.site !== conn.site) throw new ProtocolError('op.site does not match joined site');

    const stored: StateVector = store.stateVector(room.docId);
    const last = stored[conn.site] ?? 0;
    let next = last + 1;
    const fresh: Op[] = [];
    for (const op of ops) {
      if (op.seq <= last) continue; // duplicate: not stored, not rebroadcast, still covered by the ack
      if (op.seq === next) {
        fresh.push(op);
        next++;
      } else if (op.seq < next) {
        continue; // duplicate within this batch
      } else {
        // Gap: reject the whole batch (nothing stored or relayed) and ask for a resend.
        send(conn.ws, { type: 'resync', site: conn.site, fromSeq: last + 1 });
        return;
      }
    }

    // 1. persist. The WHOLE batch goes to the store, duplicates included: it skips identical ones and
    // rejects a duplicate whose content differs (same site+seq, different op: a client that lost its
    // state and reused its site id). Without this the store's conflict check could never fire.
    try {
      store.appendOps(room.docId, ops);
    } catch (err) {
      if (err instanceof StoreError && err.code === 'conflict') throw new ProtocolError(err.message);
      throw err; // anything else (disk full, I/O): internal error, socket closed, NO ack was sent
    }
    if (fresh.length > 0) {
      room.doc.applyAll(fresh); // snapshot source only
      const relayed: ServerMessage = { type: 'op', from: conn.site, ops: fresh };
      for (const c of room.clients.values()) if (c !== conn) send(c.ws, relayed); // 2. broadcast
      room.opsSinceSnapshot += fresh.length;
    }
    send(conn.ws, { type: 'ack', site: conn.site, seq: next - 1 }); // 3. ack (durably stored up to here)
    maybeSnapshot(room);
  }

  /** Compact after the ack. Failure is logged and non-fatal: the ops are already durable and acked. */
  function maybeSnapshot(room: Room): void {
    if (snapshotEvery <= 0 || room.opsSinceSnapshot < snapshotEvery) return;
    room.opsSinceSnapshot = 0; // retry after another `snapshotEvery` ops, not on every batch
    try {
      store.saveSnapshot(room.docId, room.doc.toSnapshot());
    } catch (err) {
      log(`ERROR snapshot of "${room.docId}" failed (the log keeps growing until one succeeds): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function handleMessage(conn: ClientConn, msg: ClientMessage): void {
    switch (msg.type) {
      case 'join':
        return handleJoin(conn, msg);
      case 'op':
        return handleOps(conn, msg.ops);
      case 'presence':
        return handlePresence(conn, msg);
      case 'ping':
        return send(conn.ws, { type: 'pong' });
    }
  }

  /**
   * Remove a peer and tell the room. Idempotent by construction: it detaches `conn.room`
   * first, so a heartbeat eviction followed by the socket's own close event (or the reverse)
   * broadcasts `leave` exactly once.
   */
  function dropConn(conn: ClientConn): void {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    if (room.clients.get(conn.site) === conn) room.clients.delete(conn.site);
    room.dirty.delete(conn); // a departed peer must not be resurrected by a pending upsert
    for (const c of room.clients.values()) send(c.ws, { type: 'leave', site: conn.site });
    retireRoomIfEmpty(room);
  }

  // Half-open sockets (laptop lid closed, NAT dropped) never emit `close`; this is the only
  // thing that removes them. Any frame refreshes `lastSeen`, so a busy peer is never evicted.
  const cancelHeartbeat = clock.every(() => {
    const deadline = lim.heartbeatIntervalMs * lim.heartbeatMissLimit;
    for (const conn of [...conns]) {
      if (clock.now() - conn.lastSeen < deadline) continue;
      log(`heartbeat timeout: ${conn.site || '(unjoined)'}`);
      conns.delete(conn); // evict once; the socket's own late close event is then a no-op
      conn.retired = true;
      dropConn(conn);
      conn.ws.close(CLOSE.heartbeat, HEARTBEAT_REASON);
    }
  }, lim.heartbeatIntervalMs);

  /** Serve one connection, whatever carries it (a `ws` socket, or the simulator's). */
  function attach(ws: RelaySocket): RelayConnection {
    const now = clock.now();
    const conn: ClientConn = {
      id: nextConnId++,
      ws, room: null, site: '', name: '', color: '', cursor: null,
      lastSeen: now, retired: false, winStart: now, winCount: 0, overWindows: 0,
    };
    conns.add(conn);
    return {
      message(data, isBinary) {
        if (conn.retired) return; // already cut off by us; whatever was in flight is moot (see ClientConn.retired)
        conn.lastSeen = clock.now();
        try {
          if (isBinary) throw new ProtocolError('binary frames are not supported');
          handleMessage(conn, parseClientMessage(data));
        } catch (err) {
          if (err instanceof ProtocolError) {
            log(`protocol error: ${err.message}`);
            send(ws, { type: 'error', code: 'protocol', message: err.message });
            ws.close(err.message.startsWith('binary') ? WS_CLOSE_UNSUPPORTED : CLOSE.policy, err.message.slice(0, 100));
          } else {
            log(`internal error: ${String(err)}`);
            ws.close(WS_CLOSE_INTERNAL, 'internal error');
          }
        }
      },
      closed() {
        conns.delete(conn);
        dropConn(conn);
      },
    };
  }

  wss.on('connection', (socket: WebSocket) => {
    const rc = attach({
      get isOpen() {
        return socket.readyState === WebSocket.OPEN;
      },
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      terminate: () => socket.terminate(),
    });
    socket.on('message', (data: RawData, isBinary: boolean) => rc.message(data.toString(), isBinary));
    socket.on('close', () => rc.closed());
    socket.on('error', (err) => log(`socket error: ${err.message}`));
  });

  return new Promise<Relay>((resolve, reject) => {
    const ready = (port: number): void =>
      resolve({
        port,
        store,
        http,
        app,
        roomCount: () => rooms.size,
        peers: (docId) => [...(rooms.get(docId)?.clients.values() ?? [])].map(peerInfo),
        attach,
        close: () =>
          new Promise<void>((done) => {
            closing = true;
            cancelHeartbeat();
            for (const room of rooms.values()) {
              room.cancelFlush?.();
              room.cancelUnload?.();
            }
            for (const c of [...conns]) c.ws.terminate();
            for (const c of wss.clients) c.terminate();
            wss.close(() => {
              http.close(() => {
                store.close?.();
                done();
              });
              http.closeAllConnections();
            });
          }),
      });
    if (opts.listen === false) return ready(0);
    http.once('error', reject);
    http.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
      http.off('error', reject);
      ready((http.address() as AddressInfo).port);
    });
  });
}

export { PROTOCOL_VERSION };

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
import { InMemoryStore, type Store } from './store.js';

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
  /** Write a snapshot (and compact the log) after this many new ops per room. 0 = never. */
  snapshotEveryOps?: number;
  log?: (msg: string) => void;
  /** Override presence/heartbeat limits (tests). Defaults come from `LIMITS`. */
  limits?: Partial<RelayLimits>;
  /** Injectable clock/timers (tests advance time by hand). Defaults to real time. */
  scheduler?: Scheduler;
}

export interface Relay {
  readonly port: number;
  readonly store: Store;
  readonly http: HttpServer;
  /** Express app, so later milestones can add static hosting. */
  readonly app: express.Express;
  /** Number of rooms currently loaded in memory. */
  roomCount(): number;
  close(): Promise<void>;
}

interface ClientConn {
  ws: WebSocket;
  room: Room | null;
  site: string;
  name: string;
  color: string;
  cursor: CursorState | null;
  /** Clock time of the last frame of ANY kind from this socket (heartbeat liveness). */
  lastSeen: number;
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
  opsSinceSnapshot: number;
  /** Peers changed since the last tick -> whether the sender must also receive its own record. */
  dirty: Map<ClientConn, boolean>;
  cancelFlush: Cancel | null;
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
  const snapshotEvery = opts.snapshotEveryOps ?? 0;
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

  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => void res.json({ ok: true, rooms: rooms.size }));

  const http = createHttpServer(app);
  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: LIMITS.maxMessageBytes });

  function send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function loadRoom(docId: string): Room {
    let room = rooms.get(docId);
    if (room) return room;
    const snap = store.loadSnapshot(docId);
    const doc = snap ? Doc.fromSnapshot('server', snap) : new Doc('server');
    const tail = store.opsSince(docId, doc.stateVector());
    if (!tail) throw new Error(`store cannot supply log tail for ${docId}`);
    doc.applyAll(tail);
    room = { docId, doc, clients: new Map(), opsSinceSnapshot: 0, dirty: new Map(), cancelFlush: null };
    rooms.set(docId, room);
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

  function discardRoomIfEmpty(room: Room): void {
    if (room.clients.size > 0) return;
    room.cancelFlush?.();
    room.cancelFlush = null;
    room.dirty.clear();
    rooms.delete(room.docId);
  }

  function reject(conn: ClientConn, code: ErrorCode, message: string, closeCode: number): void {
    send(conn.ws, { type: 'error', code, message });
    conn.ws.close(closeCode, message.slice(0, 100));
  }

  function handleJoin(conn: ClientConn, msg: JoinMessage): void {
    if (conn.room) throw new ProtocolError('already joined');
    const room = loadRoom(msg.docId);

    // A site has at most one live connection per room: a reconnect supersedes a stale socket.
    // The newcomer takes over the old peer's color and cursor, so observers see an in-place
    // upsert, never a leave-then-join flicker. The old socket is told why and gets NO `leave`
    // (it is detached first, so its close event is a no-op).
    const previous = room.clients.get(msg.site);
    if (!previous && room.clients.size >= lim.maxPeersPerRoom) {
      return reject(conn, 'room_full', 'room is full', CLOSE.tryAgainLater);
    }
    if (previous) {
      room.dirty.delete(previous);
      previous.room = null;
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

    if (fresh.length > 0) {
      store.appendOps(room.docId, fresh); // 1. persist
      room.doc.applyAll(fresh); // snapshot source only
      const relayed: ServerMessage = { type: 'op', from: conn.site, ops: fresh };
      for (const c of room.clients.values()) if (c !== conn) send(c.ws, relayed); // 2. broadcast
      room.opsSinceSnapshot += fresh.length;
      if (snapshotEvery > 0 && room.opsSinceSnapshot >= snapshotEvery) {
        store.saveSnapshot(room.docId, room.doc.toSnapshot());
        room.opsSinceSnapshot = 0;
      }
    }
    send(conn.ws, { type: 'ack', site: conn.site, seq: next - 1 }); // 3. ack (durably stored up to here)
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
    discardRoomIfEmpty(room);
  }

  // Half-open sockets (laptop lid closed, NAT dropped) never emit `close`; this is the only
  // thing that removes them. Any frame refreshes `lastSeen`, so a busy peer is never evicted.
  const cancelHeartbeat = clock.every(() => {
    const deadline = lim.heartbeatIntervalMs * lim.heartbeatMissLimit;
    for (const conn of [...conns]) {
      if (clock.now() - conn.lastSeen < deadline) continue;
      log(`heartbeat timeout: ${conn.site || '(unjoined)'}`);
      conns.delete(conn); // evict once; the socket's own late close event is then a no-op
      dropConn(conn);
      conn.ws.close(CLOSE.heartbeat, HEARTBEAT_REASON);
    }
  }, lim.heartbeatIntervalMs);

  wss.on('connection', (ws) => {
    const now = clock.now();
    const conn: ClientConn = {
      ws, room: null, site: '', name: '', color: '', cursor: null,
      lastSeen: now, winStart: now, winCount: 0, overWindows: 0,
    };
    conns.add(conn);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      conn.lastSeen = clock.now();
      try {
        if (isBinary) throw new ProtocolError('binary frames are not supported');
        handleMessage(conn, parseClientMessage(data.toString()));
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
    });
    ws.on('close', () => {
      conns.delete(conn);
      dropConn(conn);
    });
    ws.on('error', (err) => log(`socket error: ${err.message}`));
  });

  return new Promise<Relay>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
      http.off('error', reject);
      const port = (http.address() as AddressInfo).port;
      resolve({
        port,
        store,
        http,
        app,
        roomCount: () => rooms.size,
        close: () =>
          new Promise<void>((done) => {
            cancelHeartbeat();
            for (const room of rooms.values()) room.cancelFlush?.();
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
    });
  });
}

export { PROTOCOL_VERSION };

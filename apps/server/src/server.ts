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
  type CursorState,
  type JoinMessage,
  type PeerInfo,
  type ServerMessage,
} from '@docs-lite/protocol';
import { InMemoryStore, type Store } from './store.js';

export interface RelayOptions {
  store?: Store;
  /** 0 = pick an ephemeral port (tests). */
  port?: number;
  host?: string;
  /** Write a snapshot (and compact the log) after this many new ops per room. 0 = never. */
  snapshotEveryOps?: number;
  log?: (msg: string) => void;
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
}

interface Room {
  docId: string;
  /** Snapshot source only. See file header. */
  doc: Doc;
  clients: Set<ClientConn>;
  opsSinceSnapshot: number;
}

const WS_CLOSE_POLICY = 1008;
const WS_CLOSE_UNSUPPORTED = 1003;
const WS_CLOSE_INTERNAL = 1011;

export function startRelay(opts: RelayOptions = {}): Promise<Relay> {
  const store: Store = opts.store ?? new InMemoryStore();
  const snapshotEvery = opts.snapshotEveryOps ?? 0;
  const log = opts.log ?? (() => {});
  const rooms = new Map<string, Room>();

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
    room = { docId, doc, clients: new Set(), opsSinceSnapshot: 0 };
    rooms.set(docId, room);
    return room;
  }

  function peers(room: Room): PeerInfo[] {
    return [...room.clients].map((c) => ({ site: c.site, name: c.name, color: c.color, cursor: c.cursor }));
  }

  function broadcastPresence(room: Room): void {
    const msg: ServerMessage = { type: 'presence', peers: peers(room) };
    for (const c of room.clients) send(c.ws, msg);
  }

  function handleJoin(conn: ClientConn, msg: JoinMessage): void {
    if (conn.room) throw new ProtocolError('already joined');
    const room = loadRoom(msg.docId);

    // A site has at most one live connection per room: a reconnect supersedes a stale socket.
    for (const other of room.clients) {
      if (other.site === msg.site) {
        room.clients.delete(other);
        other.room = null;
        other.ws.close(WS_CLOSE_POLICY, 'superseded by a newer connection');
      }
    }

    conn.site = msg.site;
    conn.name = msg.name;
    conn.color = msg.color;
    const stored = store.stateVector(room.docId);

    // Brand-new client (empty vector): full snapshot. Reconnecting client: log diff from the
    // STORE; if the store's log was compacted past it, fall back to a snapshot. The client
    // merges a snapshot idempotently and keeps its own unacked edits.
    const diff = Object.keys(msg.stateVector).length === 0 ? null : store.opsSince(room.docId, msg.stateVector);
    if (diff) send(conn.ws, { type: 'sync', ops: diff, stateVector: stored });
    else send(conn.ws, { type: 'sync', snapshot: room.doc.toSnapshot(), stateVector: stored });
    send(conn.ws, { type: 'ack', site: msg.site, seq: stored[msg.site] ?? 0 });

    conn.room = room;
    room.clients.add(conn);
    broadcastPresence(room);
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
      for (const c of room.clients) if (c !== conn) send(c.ws, relayed); // 2. broadcast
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
      case 'presence': {
        if (!conn.room) throw new ProtocolError('join first');
        conn.cursor = msg.cursor;
        return broadcastPresence(conn.room);
      }
      case 'ping':
        return send(conn.ws, { type: 'pong' });
    }
  }

  function dropConn(conn: ClientConn): void {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    room.clients.delete(conn);
    if (room.clients.size === 0) rooms.delete(room.docId);
    else {
      for (const c of room.clients) send(c.ws, { type: 'leave', site: conn.site });
      broadcastPresence(room);
    }
  }

  wss.on('connection', (ws) => {
    const conn: ClientConn = { ws, room: null, site: '', name: '', color: '', cursor: null };

    ws.on('message', (data: RawData, isBinary: boolean) => {
      try {
        if (isBinary) throw new ProtocolError('binary frames are not supported');
        handleMessage(conn, parseClientMessage(data.toString()));
      } catch (err) {
        if (err instanceof ProtocolError) {
          log(`protocol error: ${err.message}`);
          send(ws, { type: 'error', message: err.message });
          ws.close(err.message.startsWith('binary') ? WS_CLOSE_UNSUPPORTED : WS_CLOSE_POLICY, err.message.slice(0, 100));
        } else {
          log(`internal error: ${String(err)}`);
          ws.close(WS_CLOSE_INTERNAL, 'internal error');
        }
      }
    });
    ws.on('close', () => dropConn(conn));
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

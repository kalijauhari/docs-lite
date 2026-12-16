/**
 * Wire protocol shared by client and server. Transport: one JSON text frame per message.
 *
 * ## Connection lifecycle
 *   1. Client opens `ws://host/ws` and sends `join`.
 *   2. Server replies `sync` (state the client lacks), then `ack`.
 *   3. Client sends `op` batches; server persists, relays to others, then acks.
 *   4. On any later reconnect the client sends a fresh `join` carrying its state
 *      vector and RESENDS every op the server hasn't acked.
 *
 * ## Op identity and dedupe
 * Every op carries `{site, seq}` with `seq` contiguous from 1 per site (see the CRDT
 * package). `(docId, site, seq)` is the dedupe key everywhere: the server drops
 * duplicates, so a client may resend as often as it likes.
 *
 * ## `ack` semantics (precise)
 *   `ack {site, seq: N}` means: "the server has DURABLY STORED every op from `site`
 *   with seq <= N for this document."
 * It says nothing about whether other clients have received them. The server sends it
 * only after the store write has completed, and never before the relay's broadcast
 * is queued (persist -> broadcast -> ack). A client may discard an op from its outbox
 * only when an ack covers it, and must resend all unacked ops after reconnecting.
 *
 * ## Server ingest rules, per site, with `last` = highest stored seq for that site:
 *   - `seq <= last`   duplicate: not stored, not rebroadcast, but still covered by the ack.
 *   - `seq == last+1` store, broadcast to the other clients, ack.
 *   - `seq >  last+1` gap: the WHOLE batch is rejected (nothing from it is stored or
 *     relayed) and the server sends `resync` naming the first seq it is missing; the
 *     client resends everything from there. Ops in a batch must all belong to the
 *     sender's own site; anything else is a protocol violation and closes the socket.
 *
 * ## Presence
 * Presence is EPHEMERAL, in-memory only. It never touches the op log, the state vector
 * or snapshots, and a server restart starts with nobody present.
 *
 *   - Cursors are CRDT anchors ("after element X"; HEAD = start of doc), never integer
 *     indexes, so they stay correct while remote ops arrive. A client re-resolves peers
 *     against its own document on EVERY document change. An anchor whose element has not
 *     been delivered yet resolves to nothing and the cursor is hidden until it is.
 *   - `join` carries a display `name` but no color. The server sanitizes the name
 *     (control chars stripped, trimmed, <= LIMITS.maxNameLength, else "Anonymous <animal>")
 *     and PICKS the color from a fixed palette (least-used in the room), so a color is never
 *     user-controlled.
 *   - Client `presence {cursor?, name?}`: `cursor` absent = unchanged, `null` = no cursor.
 *     `name` renames the sender (sanitized again; this is the only rename path).
 *   - Server `presence {full, peers}`: `full: true` is the complete peer list, sent once to
 *     the joiner right after `ack` (it REPLACES the client's peer table). `full: false` is
 *     an UPSERT of only the peers that changed, sent to everyone in the room, the sender
 *     included (that is how a sender learns its sanitized name and assigned color).
 *     `leave {site}` removes a peer. No other message ever carries the whole list.
 *   - Coalescing: upserts are batched on a short tick, latest state per site wins.
 *   - Ordering invariant: ops are persisted and broadcast SYNCHRONOUSLY while handling the
 *     sender's message; presence is only flushed on the later tick. And one socket's
 *     messages are processed in order, so a client's presence can never reach anyone before
 *     the ops it was sent after. A cursor anchored on a just-typed character therefore never
 *     references an element the observer has not been sent (and if it ever did, e.g. after
 *     a rejected gap batch, the observer simply hides it).
 *   - Superseded connection: a new `join` for a site that is already connected closes the
 *     OLD socket with 1008 / SUPERSEDED_REASON and replaces it in place. No `leave` is sent;
 *     observers just see an upsert. A client that receives this close must NOT reconnect
 *     (two tabs fighting for one site would loop forever); it stays offline and says why.
 *   - Heartbeat: the client sends `ping` every LIMITS.heartbeatIntervalMs and the server
 *     answers `pong`. Any frame counts as liveness. A peer silent for
 *     LIMITS.heartbeatMissLimit intervals is evicted: `leave` is broadcast (exactly once,
 *     even if the close event fires afterwards) and the socket is closed with
 *     4000 / HEARTBEAT_REASON. A client that sees no `pong` within
 *     LIMITS.heartbeatTimeoutMs closes its socket and reconnects.
 *   - Limits: at most LIMITS.maxPeersPerRoom peers (join beyond that gets
 *     `error {code: 'room_full'}` and close 1013); at most LIMITS.presencePerSecond presence
 *     messages per second per socket (excess is DROPPED; the socket is closed with 1008 only
 *     after LIMITS.presenceAbuseSeconds consecutive seconds over the limit).
 *   - A malformed presence message closes only the sender's socket.
 *
 * ## Known limitation
 * Site ids are generated fresh per page load. A reload therefore loses unsynced
 * offline edits (they live only in memory; the client shows a `beforeunload` warning while
 * edits are unsynced). Reusing a site id would require the server to tell the client its
 * last durable seq so numbering could continue; out of scope.
 */
import type { Anchor, Op, Snapshot, StateVector } from '@docs-lite/crdt';

export const PROTOCOL_VERSION = 1;

/** Hard limits enforced by the server (and respected by the client). */
export const LIMITS = {
  /** Max size of one incoming frame, in bytes. Passed to `ws` as maxPayload. */
  maxMessageBytes: 1024 * 1024,
  /** Max ops in one `op` message. */
  maxOpsPerMessage: 5000,
  /** Max display-name length AFTER sanitizing (code points). */
  maxNameLength: 32,
  /** Max display-name length accepted on the wire BEFORE sanitizing (UTF-16 units). */
  maxRawNameLength: 128,
  /** Max docId length. */
  maxDocIdLength: 64,
  maxSiteIdLength: 64,
  /** Max simultaneous peers in one room. */
  maxPeersPerRoom: 50,
  /** Max `presence` messages per second per socket; excess is dropped. */
  presencePerSecond: 30,
  /** Close a socket only after this many CONSECUTIVE seconds over the presence limit. */
  presenceAbuseSeconds: 5,
  /** Server batches presence upserts on this tick. */
  presenceTickMs: 30,
  /** Client ping period. */
  heartbeatIntervalMs: 10_000,
  /** Server evicts a peer silent for this many heartbeat intervals. */
  heartbeatMissLimit: 3,
  /** Client reconnects if no `pong` arrives this long after a `ping`. */
  heartbeatTimeoutMs: 15_000,
} as const;

/** WebSocket close codes / reasons the client has to recognise. */
export const CLOSE = {
  policy: 1008,
  tryAgainLater: 1013,
  heartbeat: 4000,
} as const;
export const SUPERSEDED_REASON = 'superseded by a newer connection';
export const HEARTBEAT_REASON = 'heartbeat timeout';

/** docId charset: letters, digits, `_`, `-`; 1..maxDocIdLength chars. */
export const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Presence is ephemeral. Cursors are CRDT anchors (after-element ids), never integer indexes. */
export interface CursorState {
  /** Caret (the moving end of a selection). */
  head: Anchor;
  /** Other end of the selection; equals `head` when collapsed. */
  anchor: Anchor;
}

export interface PeerInfo {
  site: string;
  name: string;
  color: string;
  cursor: CursorState | null;
}

// ----------------------------- client -> server -----------------------------

export interface JoinMessage {
  type: 'join';
  v: number;
  docId: string;
  site: string;
  /** Requested display name; the server sanitizes it. There is deliberately no color. */
  name: string;
  /** What the client already has. Empty for a brand-new client. */
  stateVector: StateVector;
}

export interface ClientOpMessage {
  type: 'op';
  ops: Op[];
}

export interface ClientPresenceMessage {
  type: 'presence';
  /** Absent = unchanged, null = no cursor. */
  cursor?: CursorState | null;
  /** Rename (sanitized by the server). */
  name?: string;
}

export interface PingMessage {
  type: 'ping';
}

export type ClientMessage = JoinMessage | ClientOpMessage | ClientPresenceMessage | PingMessage;

// ----------------------------- server -> client -----------------------------

/**
 * State the joining client lacks. Exactly one of `ops` / `snapshot` is set:
 *   - `ops`: the store's op log covered the client's state vector (cheap reconnect).
 *   - `snapshot`: it could not (new client, or the log was compacted past the client);
 *     the client MERGES it (safe: the CRDT merge is idempotent) and keeps its own edits.
 */
export interface SyncMessage {
  type: 'sync';
  ops?: Op[];
  snapshot?: Snapshot;
  /** The server's stored state vector after this sync. */
  stateVector: StateVector;
}

export interface ServerOpMessage {
  type: 'op';
  /** Site that authored these ops. */
  from: string;
  ops: Op[];
}

/** See "ack semantics" above. */
export interface AckMessage {
  type: 'ack';
  site: string;
  seq: number;
}

/** The client sent a seq gap; it must resend its ops starting at `fromSeq`. */
export interface ResyncMessage {
  type: 'resync';
  site: string;
  fromSeq: number;
}

export interface ServerPresenceMessage {
  type: 'presence';
  /** true: complete peer list (replace the table). false: upsert of changed peers only. */
  full: boolean;
  peers: PeerInfo[];
}

export interface LeaveMessage {
  type: 'leave';
  site: string;
}

export interface PongMessage {
  type: 'pong';
}

/**
 * `room_unavailable`: the server could not load this document from storage (damaged row, schema
 * mismatch, replay left buffered ops). Only the joining socket is refused; other rooms are unaffected.
 * The client treats it as a normal server error and its backoff-reconnect applies.
 */
export type ErrorCode = 'room_full' | 'superseded' | 'protocol' | 'room_unavailable';

export interface ErrorMessage {
  type: 'error';
  message: string;
  code?: ErrorCode;
}

export type ServerMessage =
  | SyncMessage
  | ServerOpMessage
  | AckMessage
  | ResyncMessage
  | ServerPresenceMessage
  | LeaveMessage
  | PongMessage
  | ErrorMessage;

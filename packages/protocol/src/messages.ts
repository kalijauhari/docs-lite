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
 * ## Known limitation
 * Site ids are generated fresh per page load. A reload therefore loses unsynced
 * offline edits (they live only in memory). Reusing a site id would require the server
 * to tell the client its last durable seq so numbering could continue; out of scope.
 */
import type { Anchor, Op, Snapshot, StateVector } from '@docs-lite/crdt';

export const PROTOCOL_VERSION = 1;

/** Hard limits enforced by the server (and respected by the client). */
export const LIMITS = {
  /** Max size of one incoming frame, in bytes. Passed to `ws` as maxPayload. */
  maxMessageBytes: 1024 * 1024,
  /** Max ops in one `op` message. */
  maxOpsPerMessage: 5000,
  /** Max display-name length. */
  maxNameLength: 40,
  /** Max docId length. */
  maxDocIdLength: 64,
  maxSiteIdLength: 64,
} as const;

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
  name: string;
  color: string;
  /** What the client already has. Empty for a brand-new client. */
  stateVector: StateVector;
}

export interface ClientOpMessage {
  type: 'op';
  ops: Op[];
}

export interface ClientPresenceMessage {
  type: 'presence';
  cursor: CursorState | null;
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
  peers: PeerInfo[];
}

export interface LeaveMessage {
  type: 'leave';
  site: string;
}

export interface PongMessage {
  type: 'pong';
}

export interface ErrorMessage {
  type: 'error';
  message: string;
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

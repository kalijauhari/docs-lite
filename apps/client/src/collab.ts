/**
 * CollabClient: the framework-free engine behind the `useCollab` hook.
 *
 * Owns the WebSocket, the `Doc` replica, the outbox and the connection status. No React, no DOM;
 * the socket factory and timers are injected so tests can drop connections and fire timers
 * deterministically (no sleeps).
 *
 * ## Local edits never wait for the network
 * `localOps()` is called AFTER the edit was applied to the local Doc (optimistic). The ops go into
 * the outbox and are flushed on the next "frame" (batching: a burst of keystrokes is one frame on
 * the wire). If the socket is down, they simply stay in the outbox.
 *
 * ## Outbox / ack / resend (exactly-once effect from at-least-once delivery)
 *  - An op stays in the outbox until an `ack{site, seq}` covers its seq. `ack` means "durably
 *    stored on the server" (see the protocol package), so trimming on ack is safe.
 *  - On every (re)connect we send `join` with our state vector; the server's first `ack` tells us
 *    how much of OUR site it already has. We then (re)send EVERY outbox op above that. Resends are
 *    harmless: the server dedupes on `(docId, site, seq)` and the CRDT dedupes on the same key.
 *  - `resync{fromSeq}` means the server saw a gap: resend from that seq.
 *  - A connection dropped mid-send needs no special casing: whatever was not acked is resent.
 *
 * ## Reconnect
 * Exponential backoff with FULL jitter (`random() * min(max, base * 2^attempt)`), reset to zero when
 * a join succeeds (first ack).
 *
 * Two different things can end a connection, and they must not be confused:
 *  - a NETWORK failure (drop, heartbeat timeout, browser `offline` event): `wantOnline` stays true, status is
 *    `connecting`, and backoff keeps retrying;
 *  - the user's OFFLINE toggle (`goOffline`): `wantOnline` becomes false. The socket is detached at once (status
 *    is `offline` immediately, not when the browser finally reports `close`), no retry is scheduled, and NOTHING
 *    but `goOnline()` brings it back, including the browser's `online` event (`networkChanged`).
 * `goOnline()` connects immediately and cancels any pending backoff timer.
 *
 * A close with 1008 + SUPERSEDED_REASON means another connection took over this site id: we must NOT
 * reconnect (the two would evict each other forever). Status becomes `superseded` and we stay offline
 * until the user explicitly calls `goOnline()`.
 *
 * ## Frames
 * `flush` chunks the outbox by op count AND by encoded size: a frame over LIMITS.maxMessageBytes is dropped by
 * the server's transport (close 1009), which would make a long offline session unable to ever sync.
 *
 * ## Holding remote changes (IME composition)
 * While `pauseRemote()` is in effect, incoming `op`/`sync` payloads are queued and applied, in
 * order, by `resumeRemote()`. Acks are still processed. This keeps the textarea stable mid-composition.
 *
 * ## Presence (ephemeral; never touches the outbox, the state vector or the doc)
 *  - Outgoing: `setCursor` / `setName` record the desired state and arm a throttled send. A send
 *    ALWAYS flushes the outbox first, so on the wire a client's presence follows every op it was
 *    produced after (the server preserves per-socket order; see the protocol header).
 *      * selection-only change: trailing edge, PRESENCE_TRAILING_MS after the first change;
 *      * change caused by the user's own edit (`urgent`): next frame, i.e. batched with the op frame;
 *      * both are spaced >= PRESENCE_MIN_GAP_MS apart so we stay under the server's per-second limit
 *        (it DROPS excess, and a dropped final position would leave a stale remote cursor).
 *  - Incoming: the peer table is maintained here (`full` replaces, upserts merge, `leave` removes).
 *    It is wiped on every disconnect, so a cursor can never outlive the connection that reported it.
 *    After a (re)join the current cursor is re-sent once.
 *  - `remoteCursors()` resolves every peer's anchors against the CURRENT doc. It is memoised on
 *    (peer table, docRev), and `docRev` is bumped by EVERY document change, local or remote, so a
 *    cursor is re-resolved when ops arrive after the presence message, not only when presence does.
 *
 * ## Heartbeat
 * While joined we `ping` every heartbeatIntervalMs. ANY inbound frame proves the link is alive (a big
 * `sync` queued ahead of the `pong` must not make a healthy connection look dead). If nothing at all
 * arrives within heartbeatTimeoutMs of a ping, the socket is considered half-open: we abandon it
 * immediately (a half-open WebSocket may take minutes to report `close`) and reconnect.
 *
 * ## Known limitation
 * The site id is fresh per page load, so a reload loses unsynced offline edits. If the server loses
 * history we already had acked (e.g. an in-memory store restarted), a `resync` for ops we no longer
 * hold cannot be served; that is surfaced in `lastError` rather than hidden.
 */
import { Doc, type Op } from '@docs-lite/crdt';
import {
  CLOSE,
  HEARTBEAT_REASON,
  LIMITS,
  PROTOCOL_VERSION,
  SUPERSEDED_REASON,
  type ClientMessage,
  type ClientPresenceMessage,
  type CursorState,
  type ServerMessage,
} from '@docs-lite/protocol';
import { EMPTY_PEERS, applyPresenceMessage, removePeer, resolvePeers, type PeerRange, type PeerTable } from './presence.js';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export const WS_OPEN = 1;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Run `fn` on the next "frame" (batching boundary). */
  nextFrame(fn: () => void): void;
  /** Milliseconds on a monotonic-enough clock (presence send spacing). */
  now(): number;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  // ~one animation frame, but unlike requestAnimationFrame it still fires in a background tab.
  nextFrame: (fn) => void setTimeout(fn, 16),
  now: () => Date.now(),
};

/** Trailing-edge delay for selection-only presence changes. */
export const PRESENCE_TRAILING_MS = 50;
/** Minimum spacing between two presence frames (25/s, safely under LIMITS.presencePerSecond). */
export const PRESENCE_MIN_GAP_MS = 40;
/** Close code the client uses when it abandons a silent connection. */
export const CLIENT_CLOSE_NO_PONG = 4001;
/**
 * Target size of one `op` frame, well under LIMITS.maxMessageBytes so the JSON wrapper and a few oversize
 * ops cannot push a frame over the server's limit.
 */
export const FRAME_BYTE_BUDGET = LIMITS.maxMessageBytes / 2;

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4; // a surrogate pair is 4 bytes in total
      i++;
    } else n += 3;
  }
  return n;
}



export type ConnStatus = 'connecting' | 'online' | 'offline' | 'superseded';

export interface CollabState {
  status: ConnStatus;
  /** Local ops not yet acked by the server. */
  unacked: number;
  lastError: string | null;
  /** Consecutive failed connection attempts (0 when connected). */
  attempt: number;
  /** Bumped every time remote data changed the document, so event-driven waiters can wake up. */
  remoteRev: number;
  /** Bumped on EVERY document change (local or remote). Remote cursors are re-resolved against it. */
  docRev: number;
  /** Everyone the server last told us about, ourselves included. Empty while disconnected. */
  peers: PeerTable;
}

export interface CollabOptions {
  url: string;
  docId: string;
  site: string;
  /** Requested display name. The server sanitizes it and echoes the result back in `peers`. */
  name: string;
  createSocket: (url: string) => SocketLike;
  timers?: Timers;
  random?: () => number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Ping period while joined (default LIMITS.heartbeatIntervalMs). */
  heartbeatIntervalMs?: number;
  /** Abandon the socket if nothing arrives this long after a ping (default LIMITS.heartbeatTimeoutMs). */
  heartbeatTimeoutMs?: number;
  /** Start connecting immediately (default true). */
  autoConnect?: boolean;
}

function sameAnchor(a: { site: string; counter: number }, b: { site: string; counter: number }): boolean {
  return a.site === b.site && a.counter === b.counter;
}

export function sameCursor(a: CursorState | null, b: CursorState | null): boolean {
  if (a === null || b === null) return a === b;
  return sameAnchor(a.head, b.head) && sameAnchor(a.anchor, b.anchor);
}

export class CollabClient {
  readonly doc: Doc;
  readonly site: string;
  /**
   * Wraps every remote mutation of the doc. The editor controller uses it to capture the caret
   * before and restore it after. Must call `mutate` exactly once.
   */
  wrapRemote: (mutate: () => void) => void = (mutate) => mutate();

  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly heartbeatMs: number;
  private readonly heartbeatTimeoutMs: number;
  private ws: SocketLike | null = null;
  private joined = false;
  private wantOnline = true;
  private destroyed = false;
  private outbox: Op[] = [];
  /** Highest own seq already sent on the CURRENT connection. */
  private sentUpTo = 0;
  private flushScheduled = false;
  private retryHandle: unknown = null;
  private paused = false;
  private heldRemote: Array<() => void> = [];
  private listeners = new Set<() => void>();
  private state: CollabState = {
    status: 'offline',
    unacked: 0,
    lastError: null,
    attempt: 0,
    remoteRev: 0,
    docRev: 0,
    peers: EMPTY_PEERS,
  };

  // --- heartbeat
  private beatHandle: unknown = null;
  private pongHandle: unknown = null;

  // --- presence (outgoing)
  private name: string;
  private nameDirty = false;
  private localCursor: CursorState | null = null;
  /** What the server last heard on THIS connection. `undefined` = nothing yet. */
  private lastSentCursor: CursorState | null | undefined = undefined;
  private lastPresenceAt = -Infinity;
  private presenceGen = 0;
  private presenceDueAt: number | null = null;
  private presenceHandle: unknown = null;

  // --- presence (incoming), memoised resolution
  private cursorMemo: { peers: PeerTable; docRev: number; value: ReadonlyMap<string, PeerRange | null> } | null = null;

  constructor(private readonly opts: CollabOptions) {
    this.site = opts.site;
    this.name = opts.name;
    this.doc = new Doc(opts.site);
    this.timers = opts.timers ?? realTimers;
    this.random = opts.random ?? Math.random;
    this.baseMs = opts.backoffBaseMs ?? 250;
    this.maxMs = opts.backoffMaxMs ?? 10_000;
    this.heartbeatMs = opts.heartbeatIntervalMs ?? LIMITS.heartbeatIntervalMs;
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? LIMITS.heartbeatTimeoutMs;
    if (opts.autoConnect ?? true) this.open();
  }

  // ------------------------------------------------------------------ state

  getState(): CollabState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private set(patch: Partial<CollabState>): void {
    const next = { ...this.state, ...patch, unacked: this.outbox.length };
    const prev = this.state;
    if (
      next.status === prev.status &&
      next.unacked === prev.unacked &&
      next.lastError === prev.lastError &&
      next.attempt === prev.attempt &&
      next.remoteRev === prev.remoteRev &&
      next.docRev === prev.docRev &&
      next.peers === prev.peers
    )
      return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  /** Ops not yet acked, oldest first (for tests/diagnostics). */
  pendingOps(): readonly Op[] {
    return this.outbox;
  }

  // ------------------------------------------------------------------ local edits

  /** Register ops that were ALREADY applied to `doc` locally. Never blocks. */
  localOps(ops: readonly Op[]): void {
    if (ops.length === 0) return;
    this.outbox.push(...ops);
    this.set({ docRev: this.state.docRev + 1 });
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.timers.nextFrame(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  /** Send every outbox op above `sentUpTo`, in frames within BOTH protocol limits (op count and bytes). */
  flush(): void {
    const ws = this.ws;
    if (!ws || !this.joined || ws.readyState !== WS_OPEN) return;
    const pending = this.outbox.filter((op) => op.seq > this.sentUpTo);
    let chunk: Op[] = [];
    let bytes = 0;
    const emit = (): void => {
      if (chunk.length === 0) return;
      this.send({ type: 'op', ops: chunk });
      this.sentUpTo = chunk[chunk.length - 1]!.seq;
      chunk = [];
      bytes = 0;
    };
    for (const op of pending) {
      const size = utf8Length(JSON.stringify(op)) + 1; // +1: the comma between array elements
      if (chunk.length >= LIMITS.maxOpsPerMessage || (chunk.length > 0 && bytes + size > FRAME_BYTE_BUDGET)) emit();
      chunk.push(op);
      bytes += size;
    }
    emit();
  }

  private send(msg: ClientMessage): void {
    this.ws?.send(JSON.stringify(msg));
  }

  // ------------------------------------------------------------------ connection

  private open(): void {
    if (this.destroyed || this.ws) return;
    this.set({ status: 'connecting' });
    const ws = this.opts.createSocket(this.opts.url);
    this.ws = ws;
    this.joined = false;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.nameDirty = false; // the join below carries the current name
      this.send({
        type: 'join',
        v: PROTOCOL_VERSION,
        docId: this.opts.docId,
        site: this.site,
        name: this.name,
        stateVector: this.doc.stateVector(),
      });
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;
      this.heardFromServer();
      try {
        if (typeof ev.data !== 'string') throw new Error('non-text frame from server');
        this.handle(JSON.parse(ev.data) as ServerMessage);
      } catch (err) {
        this.set({ lastError: `bad message from server: ${err instanceof Error ? err.message : String(err)}` });
      }
    };
    ws.onerror = () => {
      /* a close event always follows; handled there */
    };
    ws.onclose = (ev) => this.onSocketClosed(ws, ev);
  }

  /** Single place where a connection ends (server close, network drop, or our own heartbeat abandon). */
  private onSocketClosed(ws: SocketLike, ev: { code: number; reason: string }): void {
    if (ws !== this.ws) return; // a stale socket (already replaced or abandoned)
    this.ws = null;
    this.joined = false;
    this.stopHeartbeat();
    this.cancelPresenceTimer();
    // Remote cursors must not outlive the connection that reported them. The next `full` list repopulates.
    const wipe = { peers: EMPTY_PEERS };

    if (ev.code === CLOSE.policy && ev.reason === SUPERSEDED_REASON) {
      // Another connection took over our site id. Reconnecting would evict THAT one, which would
      // reconnect and evict us, forever. Stay offline, say why, and let the user decide.
      this.wantOnline = false;
      this.clearRetry();
      this.set({
        ...wipe,
        status: 'superseded',
        lastError: 'This document was opened elsewhere with the same identity, so this tab went offline. Go online to take over.',
      });
      return;
    }

    const note = ev.code !== 1000 && ev.code !== 1005 ? `connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})` : null;
    const errorPatch = note && !this.state.lastError ? { lastError: note } : {};
    if (!this.wantOnline || this.destroyed) {
      this.set({ ...wipe, status: 'offline', ...errorPatch });
      return;
    }
    this.set({ ...wipe, status: 'connecting', ...errorPatch });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.retryHandle !== null || this.destroyed) return;
    const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** this.state.attempt);
    const delay = Math.floor(this.random() * ceiling); // full jitter
    this.set({ attempt: this.state.attempt + 1 });
    this.retryHandle = this.timers.setTimeout(() => {
      this.retryHandle = null;
      this.open();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryHandle !== null) {
      this.timers.clearTimeout(this.retryHandle);
      this.retryHandle = null;
    }
  }

  /**
   * Leave the network (demo "offline" toggle). Local edits keep working and queue in the outbox.
   * The socket is DETACHED first, so status flips to `offline` right now and anything the dying socket
   * still delivers (its late frames, its `close`) is ignored by the stale-socket guards.
   */
  goOffline(): void {
    this.wantOnline = false;
    this.clearRetry();
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    this.stopHeartbeat();
    this.cancelPresenceTimer();
    this.set({ status: 'offline', peers: EMPTY_PEERS });
    if (ws) {
      try {
        ws.close(1000, 'going offline');
      } catch {
        /* already dead */
      }
    }
  }

  /** Reconnect NOW (no backoff wait) and resume automatic reconnecting. */
  goOnline(): void {
    if (this.destroyed) return;
    this.wantOnline = true;
    this.clearRetry();
    this.set({ attempt: 0, ...(this.state.status === 'superseded' ? { lastError: null } : {}) });
    if (!this.ws) this.open();
  }

  /**
   * The browser's `online` / `offline` events. They are HINTS about the network and never override the user:
   *  - `online`: if we want to be online and have no socket, try now instead of waiting out the backoff;
   *  - `offline`: abandon the current socket now (it may take minutes to notice it is dead) and let the
   *    normal backoff take over.
   * With the manual offline toggle on (`wantOnline` false) both are no-ops.
   */
  networkChanged(online: boolean): void {
    if (!this.wantOnline || this.destroyed) return;
    if (online) {
      if (this.ws) return;
      this.clearRetry();
      this.open();
      return;
    }
    const ws = this.ws;
    if (!ws) return;
    this.onSocketClosed(ws, { code: 1006, reason: 'network offline' });
    try {
      ws.close(1000, 'network offline');
    } catch {
      /* already dead */
    }
  }

  destroy(): void {
    this.goOffline();
    this.destroyed = true;
    this.listeners.clear();
  }

  // ------------------------------------------------------------------ heartbeat

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.beatHandle = this.timers.setTimeout(() => this.beat(), this.heartbeatMs);
  }

  private beat(): void {
    this.beatHandle = null;
    const ws = this.ws;
    if (!ws || !this.joined || ws.readyState !== WS_OPEN) return;
    this.send({ type: 'ping' });
    // One outstanding deadline at a time: it is cleared by ANY inbound frame.
    this.pongHandle ??= this.timers.setTimeout(() => this.onNoPong(), this.heartbeatTimeoutMs);
    this.beatHandle = this.timers.setTimeout(() => this.beat(), this.heartbeatMs);
  }

  private heardFromServer(): void {
    if (this.pongHandle !== null) {
      this.timers.clearTimeout(this.pongHandle);
      this.pongHandle = null;
    }
  }

  private onNoPong(): void {
    this.pongHandle = null;
    const ws = this.ws;
    if (!ws) return;
    // Treat the connection as closed NOW. A half-open socket's own `close` event can take minutes, so
    // we must not wait for it: route through the normal close path first, then ask the socket to go.
    this.onSocketClosed(ws, { code: CLIENT_CLOSE_NO_PONG, reason: HEARTBEAT_REASON });
    try {
      ws.close(CLIENT_CLOSE_NO_PONG, HEARTBEAT_REASON);
    } catch {
      /* already dead */
    }
  }

  private stopHeartbeat(): void {
    if (this.beatHandle !== null) this.timers.clearTimeout(this.beatHandle);
    if (this.pongHandle !== null) this.timers.clearTimeout(this.pongHandle);
    this.beatHandle = this.pongHandle = null;
  }

  // ------------------------------------------------------------------ server messages

  private handle(msg: ServerMessage): void {
    switch (msg.type) {
      case 'sync':
        this.applyRemote(() => {
          if (msg.snapshot) this.doc.mergeSnapshot(msg.snapshot); // idempotent join: our unacked edits survive
          if (msg.ops) this.doc.applyAll(msg.ops);
        });
        break;
      case 'op':
        this.applyRemote(() => void this.doc.applyAll(msg.ops));
        break;
      case 'ack':
        if (msg.site !== this.site) break;
        this.trim(msg.seq);
        if (!this.joined) {
          // First ack of a connection: the join succeeded. Resend everything the server lacks.
          this.joined = true;
          this.sentUpTo = msg.seq;
          this.lastSentCursor = undefined;
          this.set({ status: 'online', lastError: null, attempt: 0 });
          this.flush();
          this.startHeartbeat();
          // Re-announce where our cursor is. ALWAYS, even when it is null: a superseded connection's
          // cursor survives on the server, and a stale one must be overwritten (null clears it).
          this.sendPresenceNow();
        }
        break;
      case 'resync': {
        if (msg.site !== this.site) break;
        this.trim(msg.fromSeq - 1); // the server has everything below the gap
        const first = this.outbox[0];
        if (first && first.seq > msg.fromSeq) {
          this.set({ lastError: `server asked to resend from seq ${msg.fromSeq}, but ops below ${first.seq} were already acked and discarded` });
          break;
        }
        this.sentUpTo = msg.fromSeq - 1;
        this.flush();
        break;
      }
      case 'error':
        this.set({ lastError: `server error: ${msg.message}` });
        break;
      case 'presence':
        this.set({ peers: applyPresenceMessage(this.state.peers, msg) });
        break;
      case 'leave':
        this.set({ peers: removePeer(this.state.peers, msg.site) });
        break;
      case 'pong':
        break; // liveness is handled for every frame in onmessage
    }
  }

  private trim(upToSeq: number): void {
    let n = 0;
    while (n < this.outbox.length && this.outbox[n]!.seq <= upToSeq) n++;
    if (n > 0) this.outbox = this.outbox.slice(n);
    this.set({});
  }

  private applyRemote(mutate: () => void): void {
    if (this.paused) {
      this.heldRemote.push(mutate);
      return;
    }
    this.wrapRemote(mutate);
    this.set({ remoteRev: this.state.remoteRev + 1, docRev: this.state.docRev + 1 });
  }

  /** Queue incoming document changes (IME composition). Acks keep flowing. */
  pauseRemote(): void {
    this.paused = true;
  }

  /** Apply everything held since `pauseRemote()`, in order, as one wrapped mutation. */
  resumeRemote(): void {
    if (!this.paused) return;
    this.paused = false;
    const held = this.heldRemote;
    this.heldRemote = [];
    if (held.length === 0) return;
    this.wrapRemote(() => held.forEach((m) => m()));
    this.set({ remoteRev: this.state.remoteRev + 1, docRev: this.state.docRev + 1 });
  }

  // ------------------------------------------------------------------ presence: incoming

  /**
   * Every OTHER peer's cursor, resolved against the doc as it is right now. `null` = an anchor has not
   * been delivered yet (hide it). Memoised on (peer table, docRev): any document change invalidates it.
   */
  remoteCursors(): ReadonlyMap<string, PeerRange | null> {
    const { peers, docRev } = this.state;
    if (this.cursorMemo && this.cursorMemo.peers === peers && this.cursorMemo.docRev === docRev) return this.cursorMemo.value;
    const others = [...peers.values()].filter((p) => p.site !== this.site);
    const value = resolvePeers(this.doc, others);
    this.cursorMemo = { peers, docRev, value };
    return value;
  }

  // ------------------------------------------------------------------ presence: outgoing

  /** The cursor this client wants peers to see (what the next/last presence frame carries). Diagnostics/sim. */
  currentCursor(): CursorState | null {
    return this.localCursor;
  }

  /**
   * Record where the local caret/selection is (as anchors). `urgent` = caused by the user's own edit:
   * sent on the next frame, right behind the op frame. Otherwise sent on a ~50 ms trailing edge.
   * Never blocks and never throws; offline it is simply remembered and re-sent after the next join.
   */
  setCursor(cursor: CursorState | null, urgent = false): void {
    if (sameCursor(this.localCursor, cursor)) return;
    this.localCursor = cursor;
    this.armPresence(urgent);
  }

  /** Rename ourselves. The server sanitizes it and echoes the result in the peer table. */
  setName(name: string): void {
    if (name === this.name) return;
    this.name = name;
    this.nameDirty = true;
    this.armPresence(true);
  }

  private canSendPresence(): boolean {
    return !!this.ws && this.joined && this.ws.readyState === WS_OPEN;
  }

  private armPresence(urgent: boolean): void {
    if (!this.canSendPresence()) return; // sent after the next join instead
    const now = this.timers.now();
    const delay = urgent ? Math.max(0, PRESENCE_MIN_GAP_MS - (now - this.lastPresenceAt)) : PRESENCE_TRAILING_MS;
    if (this.presenceDueAt !== null && this.presenceDueAt <= now + delay) return; // an earlier send is already armed
    this.cancelPresenceTimer();
    const gen = ++this.presenceGen;
    this.presenceDueAt = now + delay;
    const fire = (): void => {
      if (gen !== this.presenceGen) return; // superseded by an earlier arm
      this.presenceDueAt = null;
      this.presenceHandle = null;
      this.sendPresenceNow();
    };
    if (delay === 0) this.timers.nextFrame(fire);
    else this.presenceHandle = this.timers.setTimeout(fire, delay);
  }

  private cancelPresenceTimer(): void {
    if (this.presenceHandle !== null) this.timers.clearTimeout(this.presenceHandle);
    this.presenceHandle = null;
    this.presenceDueAt = null;
    this.presenceGen++; // also neutralises a pending nextFrame callback
  }

  private sendPresenceNow(): void {
    if (!this.canSendPresence()) return;
    // Ops first, presence second: this client's cursor may be anchored on an op still in the outbox.
    this.flush();
    const msg: ClientPresenceMessage = { type: 'presence' };
    if (this.nameDirty) {
      msg.name = this.name;
      this.nameDirty = false;
    }
    const cursorChanged = this.lastSentCursor === undefined || !sameCursor(this.lastSentCursor, this.localCursor);
    if (cursorChanged) {
      msg.cursor = this.localCursor;
      this.lastSentCursor = this.localCursor;
    }
    if (msg.cursor === undefined && msg.name === undefined) return;
    this.send(msg);
    this.lastPresenceAt = this.timers.now();
  }
}

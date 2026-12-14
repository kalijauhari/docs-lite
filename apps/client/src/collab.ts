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
 * a join succeeds (first ack). Going offline manually (`goOffline`) stops reconnecting.
 *
 * ## Holding remote changes (IME composition)
 * While `pauseRemote()` is in effect, incoming `op`/`sync` payloads are queued and applied, in
 * order, by `resumeRemote()`. Acks are still processed. This keeps the textarea stable mid-composition.
 *
 * ## Known limitation
 * The site id is fresh per page load, so a reload loses unsynced offline edits. If the server loses
 * history we already had acked (e.g. an in-memory store restarted), a `resync` for ops we no longer
 * hold cannot be served; that is surfaced in `lastError` rather than hidden.
 */
import { Doc, type Op } from '@docs-lite/crdt';
import { LIMITS, PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '@docs-lite/protocol';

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
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  // ~one animation frame, but unlike requestAnimationFrame it still fires in a background tab.
  nextFrame: (fn) => void setTimeout(fn, 16),
};

export type ConnStatus = 'connecting' | 'online' | 'offline';

export interface CollabState {
  status: ConnStatus;
  /** Local ops not yet acked by the server. */
  unacked: number;
  lastError: string | null;
  /** Consecutive failed connection attempts (0 when connected). */
  attempt: number;
  /** Bumped every time remote data changed the document, so event-driven waiters can wake up. */
  remoteRev: number;
}

export interface CollabOptions {
  url: string;
  docId: string;
  site: string;
  name: string;
  color: string;
  createSocket: (url: string) => SocketLike;
  timers?: Timers;
  random?: () => number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Start connecting immediately (default true). */
  autoConnect?: boolean;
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
  private state: CollabState = { status: 'offline', unacked: 0, lastError: null, attempt: 0, remoteRev: 0 };

  constructor(private readonly opts: CollabOptions) {
    this.site = opts.site;
    this.doc = new Doc(opts.site);
    this.timers = opts.timers ?? realTimers;
    this.random = opts.random ?? Math.random;
    this.baseMs = opts.backoffBaseMs ?? 250;
    this.maxMs = opts.backoffMaxMs ?? 10_000;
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
    if (next.status === this.state.status && next.unacked === this.state.unacked && next.lastError === this.state.lastError && next.attempt === this.state.attempt && next.remoteRev === this.state.remoteRev) return;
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
    this.set({});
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

  /** Send every outbox op above `sentUpTo`, chunked to the protocol limit. */
  flush(): void {
    const ws = this.ws;
    if (!ws || !this.joined || ws.readyState !== WS_OPEN) return;
    const pending = this.outbox.filter((op) => op.seq > this.sentUpTo);
    for (let i = 0; i < pending.length; i += LIMITS.maxOpsPerMessage) {
      const chunk = pending.slice(i, i + LIMITS.maxOpsPerMessage);
      this.send({ type: 'op', ops: chunk });
      this.sentUpTo = chunk[chunk.length - 1]!.seq;
    }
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
      this.send({
        type: 'join',
        v: PROTOCOL_VERSION,
        docId: this.opts.docId,
        site: this.site,
        name: this.opts.name,
        color: this.opts.color,
        stateVector: this.doc.stateVector(),
      });
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;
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
    ws.onclose = (ev) => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.joined = false;
      const note = ev.code !== 1000 && ev.code !== 1005 ? `connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})` : null;
      if (!this.wantOnline || this.destroyed) {
        this.set({ status: 'offline', ...(note && !this.state.lastError ? { lastError: note } : {}) });
        return;
      }
      this.set({ status: 'connecting', ...(note && !this.state.lastError ? { lastError: note } : {}) });
      this.scheduleReconnect();
    };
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

  /** Leave the network (demo "offline" toggle). Local edits keep working and queue in the outbox. */
  goOffline(): void {
    this.wantOnline = false;
    if (this.retryHandle !== null) {
      this.timers.clearTimeout(this.retryHandle);
      this.retryHandle = null;
    }
    const ws = this.ws;
    if (ws) ws.close(1000, 'going offline');
    else this.set({ status: 'offline' });
  }

  goOnline(): void {
    if (this.destroyed) return;
    this.wantOnline = true;
    this.set({ attempt: 0 });
    if (!this.ws) this.open();
  }

  destroy(): void {
    this.goOffline();
    this.destroyed = true;
    this.listeners.clear();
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
          this.set({ status: 'online', lastError: null, attempt: 0 });
          this.flush();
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
      case 'leave':
      case 'pong':
        break; // presence arrives in M4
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
    this.set({ remoteRev: this.state.remoteRev + 1 });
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
    this.set({ remoteRev: this.state.remoteRev + 1 });
  }
}

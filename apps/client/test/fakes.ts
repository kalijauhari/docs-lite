/** Deterministic test doubles for CollabClient: fake sockets and manually-fired timers. No real time. */
import { WS_OPEN, type SocketLike, type Timers } from '../src/collab.js';
import type { ClientMessage, ServerMessage } from '@docs-lite/protocol';

export class FakeSocket implements SocketLike {
  readyState = 0;
  sent: ClientMessage[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closedByClient: { code?: number; reason?: string } | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    if (this.readyState !== WS_OPEN) throw new Error('send on a socket that is not open');
    this.sent.push(JSON.parse(data) as ClientMessage);
  }
  close(code?: number, reason?: string): void {
    this.closedByClient = { code, reason };
    this.drop(code ?? 1000, reason ?? '');
  }

  // --- test controls
  accept(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }
  deliver(msg: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** Simulate the network dropping: the client sees `close`. Anything it sent earlier stays sent. */
  drop(code = 1006, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  opMessages(): Array<Extract<ClientMessage, { type: 'op' }>> {
    return this.sent.filter((m): m is Extract<ClientMessage, { type: 'op' }> => m.type === 'op');
  }
  sentSeqs(): number[] {
    return this.opMessages().flatMap((m) => m.ops.map((o) => o.seq));
  }
}

export class ManualTimers implements Timers {
  private nextId = 1;
  private timeouts = new Map<number, { fn: () => void; ms: number; at: number }>();
  private frames: Array<() => void> = [];
  private clock = 0;
  readonly scheduledDelays: number[] = [];

  now(): number {
    return this.clock;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timeouts.set(id, { fn, ms, at: this.clock + ms });
    this.scheduledDelays.push(ms);
    return id;
  }

  /**
   * Advance the clock, firing every timeout that falls due (in due-time order, ties by creation order).
   * Timeouts scheduled by a callback that also fall due inside the window are fired too.
   * Frames are NOT run: call `frame()` for those (they model a render/batching boundary).
   */
  advance(ms: number): void {
    const target = this.clock + ms;
    for (;;) {
      let next: [number, { fn: () => void; at: number }] | undefined;
      for (const e of this.timeouts) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timeouts.delete(next[0]);
      this.clock = Math.max(this.clock, next[1].at);
      next[1].fn();
    }
    this.clock = target;
  }
  clearTimeout(handle: unknown): void {
    this.timeouts.delete(handle as number);
  }
  nextFrame(fn: () => void): void {
    this.frames.push(fn);
  }

  get pendingTimeouts(): number {
    return this.timeouts.size;
  }
  get pendingFrames(): number {
    return this.frames.length;
  }
  /** Run the batching frame. */
  frame(): void {
    const f = this.frames;
    this.frames = [];
    f.forEach((fn) => fn());
  }
  /** Fire the (single) pending reconnect timer. */
  fireTimeout(): void {
    const [id, t] = [...this.timeouts.entries()][0] ?? [];
    if (id === undefined || !t) throw new Error('no pending timeout');
    this.timeouts.delete(id);
    t.fn();
  }
}

/** Collects every socket the client creates so tests can address the current one. */
export function socketFactory(): { create: (url: string) => SocketLike; sockets: FakeSocket[]; last: () => FakeSocket } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    create: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    last: () => sockets[sockets.length - 1]!,
  };
}

/** A browser frame, so edits made within the same ~frame are batched on the wire like they are in real life. */
export const FRAME_MS = 16;

/**
 * A virtual clock: ONE event queue shared by the client timers, the relay's scheduler and the simulated
 * network, so a run is a single totally-ordered sequence of events (by time, then by creation order).
 * Nothing here ever waits on real time; `advanceTo` just runs whatever falls due.
 */
import type { Timers } from '../src/collab.js';
import type { Cancel, Scheduler } from '../../server/src/index.js';

export interface Handle {
  readonly id: number;
  at: number;
  cancelled: boolean;
}

interface Entry extends Handle {
  seq: number;
  fn: () => void;
  label: string;
}

/** Thrown when a run makes no progress (an event storm at one instant, or too many events overall). */
export class StallError extends Error {
  constructor(
    message: string,
    readonly recent: string[],
  ) {
    super(message);
    this.name = 'StallError';
  }
}

export class VirtualClock {
  private t = 0;
  private seq = 0;
  private queue: Entry[] = []; // sorted by (at, seq)
  private ring: string[] = [];
  private eventsRun = 0;
  /** Hard cap on events run in one `advanceTo`/`runWhile` call (a livelock at a single instant trips this). */
  maxEventsPerCall = 200_000;
  /** Optional wall-clock deadline (ms since epoch). Only ever turns a hang into a StallError. */
  wallDeadline: number | null = null;

  now(): number {
    return this.t;
  }

  get totalEvents(): number {
    return this.eventsRun;
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Most recent executed events, oldest first (printed when a run stalls or fails). */
  recent(n = 60): string[] {
    return this.ring.slice(-n);
  }

  schedule(delayMs: number, fn: () => void, label: string): Handle {
    const e: Entry = { id: this.seq, seq: this.seq++, at: this.t + Math.max(0, delayMs), cancelled: false, fn, label };
    // Binary search for the insertion point (stable: later seq goes after equal times).
    let lo = 0;
    let hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.queue[mid]!.at <= e.at) lo = mid + 1;
      else hi = mid;
    }
    this.queue.splice(lo, 0, e);
    return e;
  }

  cancel(h: Handle | null | undefined): void {
    if (!h || h.cancelled) return;
    h.cancelled = true;
    const i = this.queue.findIndex((e) => e === h);
    if (i >= 0) this.queue.splice(i, 1);
  }

  /** Time of the next event, or null if the queue is empty. */
  nextAt(): number | null {
    return this.queue.length === 0 ? null : this.queue[0]!.at;
  }

  private runOne(): void {
    const e = this.queue.shift()!;
    this.t = Math.max(this.t, e.at);
    this.eventsRun++;
    this.ring.push(`t=${this.t} ${e.label}`);
    if (this.ring.length > 400) this.ring.splice(0, 200);
    e.fn();
  }

  private guard(ran: number): void {
    if (ran > this.maxEventsPerCall) {
      throw new StallError(`stall: more than ${this.maxEventsPerCall} events without finishing (virtual time ${this.t} ms)`, this.recent());
    }
    // Keyed on the TOTAL event count, not this call's: a run made of many short calls must still be caught.
    if (this.wallDeadline !== null && (this.eventsRun & 255) === 0 && Date.now() > this.wallDeadline) {
      throw new StallError(`stall: wall-clock budget exceeded (virtual time ${this.t} ms, ${this.eventsRun} events)`, this.recent());
    }
  }

  /** Run every event due at or before `target`, then set the clock to `target`. */
  advanceTo(target: number): void {
    let ran = 0;
    while (this.queue.length > 0 && this.queue[0]!.at <= target) {
      this.runOne();
      this.guard(++ran);
    }
    this.t = Math.max(this.t, target);
  }

  advanceBy(ms: number): void {
    this.advanceTo(this.t + ms);
  }

  /**
   * Run events (advancing time as needed) until `done()` holds or `maxVirtualMs` have passed.
   * Returns whether `done()` held. The predicate is checked before the first event and after every event.
   */
  runUntil(done: () => boolean, maxVirtualMs: number): boolean {
    const limit = this.t + maxVirtualMs;
    let ran = 0;
    while (!done()) {
      const next = this.nextAt();
      if (next === null || next > limit) {
        this.t = Math.max(this.t, Math.min(limit, next ?? limit));
        return done();
      }
      this.runOne();
      this.guard(++ran);
    }
    return true;
  }

  // ---- adapters -------------------------------------------------------------------------------------------

  /** The client's `Timers`. `nextFrame` fires one browser frame later, so a burst of edits is one wire frame. */
  timers(owner: string): Timers {
    return {
      setTimeout: (fn, ms) => this.schedule(ms, fn, `${owner} timeout(${Math.round(ms)})`),
      clearTimeout: (h) => this.cancel(h as Handle),
      nextFrame: (fn) => void this.schedule(FRAME_MS, fn, `${owner} frame`),
      now: () => this.t,
    };
  }

  /** The relay's `Scheduler`. */
  scheduler(owner: string): Scheduler {
    return {
      now: () => this.t,
      after: (fn, ms): Cancel => {
        const h = this.schedule(ms, fn, `${owner} after(${ms})`);
        return () => this.cancel(h);
      },
      every: (fn, ms): Cancel => {
        let h: Handle;
        let stopped = false;
        const tick = (): void => {
          if (stopped) return;
          h = this.schedule(ms, tick, `${owner} every(${ms})`);
          fn();
        };
        h = this.schedule(ms, tick, `${owner} every(${ms})`);
        return () => {
          stopped = true;
          this.cancel(h);
        };
      },
    };
  }
}

/**
 * Time source for everything time-dependent in the relay (heartbeat eviction, presence
 * coalescing, presence rate windows). Injectable so tests advance time by hand and never
 * sleep. Production uses `realScheduler`.
 */
export type Cancel = () => void;

export interface Scheduler {
  /** Milliseconds, monotonic enough for interval arithmetic. */
  now(): number;
  /** Run `fn` every `ms` until cancelled. */
  every(fn: () => void, ms: number): Cancel;
  /** Run `fn` once after `ms` unless cancelled. */
  after(fn: () => void, ms: number): Cancel;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  every(fn, ms) {
    const h = setInterval(fn, ms);
    h.unref();
    return () => clearInterval(h);
  },
  after(fn, ms) {
    const h = setTimeout(fn, ms);
    h.unref();
    return () => clearTimeout(h);
  },
};

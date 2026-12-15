/**
 * Deterministic clock for tests. Nothing here ever waits on real time: `advance(ms)` runs
 * every timer that falls due, in order, synchronously.
 */
import type { Cancel, Scheduler } from '../src/scheduler.js';

interface Timer {
  id: number;
  at: number;
  fn: () => void;
  period: number | null;
}

export class ManualScheduler implements Scheduler {
  private t = 0;
  private seq = 0;
  private timers: Timer[] = [];
  private addWaiters: Array<() => void> = [];

  /**
   * Resolves the next time ANY timer is scheduled. Lets a test wait, without sleeping, for the server to
   * have reacted to something (e.g. armed an idle-unload timer after a socket closed).
   */
  nextAdded(): Promise<void> {
    return new Promise((resolve) => this.addWaiters.push(resolve));
  }

  now(): number {
    return this.t;
  }

  every(fn: () => void, ms: number): Cancel {
    return this.add(fn, ms, ms);
  }

  after(fn: () => void, ms: number): Cancel {
    return this.add(fn, ms, null);
  }

  private add(fn: () => void, ms: number, period: number | null): Cancel {
    const timer: Timer = { id: this.seq++, at: this.t + ms, fn, period };
    this.timers.push(timer);
    for (const w of this.addWaiters.splice(0)) w();
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }

  /** Number of timers currently scheduled (to assert nothing leaks after shutdown). */
  get pending(): number {
    return this.timers.length;
  }

  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.t = due.at;
      if (due.period === null) this.timers = this.timers.filter((x) => x !== due);
      else due.at += due.period;
      due.fn();
    }
    this.t = target;
  }
}

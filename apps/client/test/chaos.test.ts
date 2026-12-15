/**
 * The real-stack chaos run in `npm test`: real `ws` + real relay + a fault-injecting TCP proxy, fixed seeds, small and
 * bounded. The long version is `npm run sim:chaos`. Event-driven waits only; the one watchdog in chaos.ts turns a hang
 * into a failure and never paces a passing run.
 */
import { describe, expect, it } from 'vitest';
import { runChaos } from '../simulation/chaos.js';
import { DEFAULT_CONFIG, type SimConfig } from '../simulation/plan.js';

const cfg = (over: Partial<SimConfig>): SimConfig => ({ ...DEFAULT_CONFIG, clients: 3, steps: 80, snapshotEvery: 15, ...over });

describe('chaos: real WebSockets through a fault-injecting TCP proxy', () => {
  for (const [seed, store] of [
    [1, 'memory'],
    [2, 'memory'],
    [3, 'sqlite'],
  ] as const) {
    it(`seed ${seed} (${store}): delays, severs and half-open sockets, then everything converges and the invariants hold`, async () => {
      const r = await runChaos(cfg({ seed, store }));
      if (!r.ok) throw new Error(`seed ${seed}: ${r.failure}\nreplay: SEED=${seed} CLIENTS=3 STEPS=80 STORE=${store} npm run sim:chaos`);
      expect(r.stats.steps).toBe(80);
      expect(r.stats.finalOps).toBeGreaterThan(0);
    }, 60_000);
  }

  it('really injects faults (a green run proves something): connections were severed and clients reconnected', async () => {
    let severed = 0;
    let halfOpened = 0;
    let reconnects = 0;
    for (const seed of [4, 5, 6]) {
      const r = await runChaos(cfg({ seed, store: 'memory', steps: 120 }));
      expect(r.failure).toBeUndefined();
      severed += r.stats.severed;
      halfOpened += r.stats.halfOpened;
      reconnects += r.stats.reconnects;
    }
    expect(severed).toBeGreaterThan(0);
    expect(halfOpened).toBeGreaterThan(0);
    expect(reconnects).toBeGreaterThan(0);
  }, 90_000);
});

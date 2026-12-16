/**
 * The quick, fixed-seed slice of the simulation that runs in `npm test`. The long soak is `npm run sim`.
 *
 * Also tests the simulator's own machinery (determinism, the plan shrinker, the CLI/replay command and the
 * stall watchdog), because a simulator nobody tests can quietly stop testing anything.
 */
import { describe, expect, it } from 'vitest';
import { parseArgs, replayCommand } from '../simulation/cli.js';
import { StallError, VirtualClock } from '../simulation/clock.js';
import { DEFAULT_CONFIG, generatePlan, type SimConfig, type Step } from '../simulation/plan.js';
import { shrink } from '../simulation/shrink.js';
import { formatFailure, runSim } from '../simulation/world.js';

const cfg = (over: Partial<SimConfig>): SimConfig => ({ ...DEFAULT_CONFIG, ...over });

describe('simulation: fixed seeds (the quick slice of `npm run sim`)', () => {
  // Memory store: fast, so several seeds. Each run ends with the full end-state invariant check.
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`memory store, seed ${seed}: 4 clients x 300 steps converge and satisfy every invariant`, async () => {
      const r = await runSim(cfg({ seed, store: 'memory' }));
      if (!r.ok) throw new Error(formatFailure(r, replayCommand(r.config)));
      expect(r.stats.stepsRun).toBe(300);
    }, 60_000);
  }

  // Seeds that once found a bug. 59: a stale join evicted the live connection (product bug, fixed in the relay).
  // 143: a restart-broken connection's reset was swallowed by a partition (a hole in the sim's network model).
  for (const seed of [59, 143]) {
    it(`memory store, REGRESSION seed ${seed}: passes`, async () => {
      const r = await runSim(cfg({ seed, store: 'memory' }));
      if (!r.ok) throw new Error(formatFailure(r, replayCommand(r.config)));
    }, 60_000);
  }

  // SQLite store: the real durable path (WAL file, atomic compaction), fewer seeds because it is slower.
  for (const seed of [100, 101, 102]) {
    it(`sqlite store, seed ${seed}: 4 clients x 300 steps converge and satisfy every invariant`, async () => {
      const r = await runSim(cfg({ seed, store: 'sqlite' }));
      if (!r.ok) throw new Error(formatFailure(r, replayCommand(r.config)));
    }, 60_000);
  }

  it('the chosen seeds really exercise the interesting paths (so a green run means something)', async () => {
    const paths = new Map<string, number>();
    let restarts = 0;
    let partitions = 0;
    for (const seed of [1, 2, 3, 4]) {
      const r = await runSim(cfg({ seed, store: 'memory' }));
      expect(r.ok).toBe(true);
      for (const [k, n] of Object.entries(r.stats.paths)) paths.set(k, (paths.get(k) ?? 0) + n);
      restarts += r.stats.restarts;
      partitions += r.stats.partitions;
    }
    const has = (frag: string): boolean => [...paths.keys()].some((k) => k.includes(frag) && paths.get(k)! > 0);
    expect(has('behind the floor')).toBe(true); // the snapshot fallback for a reconnecting client
    expect(has('ops diff')).toBe(true); // the incremental path
    expect(has('snapshot to a new replica')).toBe(true);
    expect(restarts).toBeGreaterThan(0);
    expect(partitions).toBeGreaterThan(0);
  }, 60_000);
});

describe('simulation: determinism', () => {
  it('the same seed gives the identical plan and the identical run (modulo wall time)', async () => {
    const c = cfg({ seed: 7, store: 'memory', steps: 150 });
    expect(generatePlan(c)).toEqual(generatePlan(c));
    const a = await runSim(c);
    const b = await runSim(c);
    expect(a.ok && b.ok).toBe(true);
    const strip = (s: typeof a.stats): Omit<typeof a.stats, 'wallMs'> => {
      const { wallMs: _wall, ...rest } = s;
      return rest;
    };
    expect(strip(b.stats)).toEqual(strip(a.stats)); // events, frames, paths, final size: all identical
  }, 60_000);

  it('different seeds give different plans', () => {
    expect(generatePlan(cfg({ seed: 1 }))).not.toEqual(generatePlan(cfg({ seed: 2 })));
  });

  it('the store backend does not change what the clients do, only where the relay keeps it', async () => {
    const c = cfg({ seed: 11, steps: 120 });
    const mem = await runSim({ ...c, store: 'memory' });
    const sql = await runSim({ ...c, store: 'sqlite' });
    expect(mem.ok && sql.ok).toBe(true);
    expect(sql.stats.finalChars).toBe(mem.stats.finalChars);
    expect(sql.stats.finalOps).toBe(mem.stats.finalOps);
  }, 60_000);
});

describe('simulation: watchdog', () => {
  it('an event storm at one instant becomes a StallError carrying the last events, not a hang', () => {
    const clock = new VirtualClock();
    clock.maxEventsPerCall = 500;
    const again = (): void => void clock.schedule(0, again, 'storm');
    clock.schedule(0, again, 'storm');
    let err: unknown;
    try {
      clock.advanceTo(10);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StallError);
    expect((err as StallError).recent.length).toBeGreaterThan(0);
    expect((err as StallError).recent.at(-1)).toContain('storm');
  });

  it('a wall-clock deadline in the past stops a long run with a StallError', () => {
    const clock = new VirtualClock();
    clock.wallDeadline = Date.now() - 1;
    const again = (): void => void clock.schedule(1, again, 'tick');
    clock.schedule(1, again, 'tick');
    expect(() => clock.advanceTo(10_000_000)).toThrow(StallError);
  });

  it('runUntil returns false (never hangs) when the condition can never hold', () => {
    const clock = new VirtualClock();
    clock.schedule(5, () => undefined, 'one');
    expect(clock.runUntil(() => false, 1000)).toBe(false);
    expect(clock.now()).toBeGreaterThanOrEqual(5);
  });

  it('a run that exhausts its wall budget fails with invariant "stall" and prints recent events', async () => {
    const r = await runSim(cfg({ seed: 3, store: 'memory', wallBudgetMs: -1 }));
    expect(r.ok).toBe(false);
    expect(r.failure!.invariant).toBe('stall');
    expect(r.failure!.recentEvents.length).toBeGreaterThan(0);
    expect(formatFailure(r, replayCommand(r.config))).toContain('last events before the failure');
  }, 30_000);
});

describe('simulation: shrinker', () => {
  const plan = generatePlan(cfg({ seed: 5, steps: 80 }));
  // A synthetic bug: the "run" fails iff the plan still contains two specific steps. A correct shrinker must
  // find exactly those two, whatever else the plan holds.
  const culprits = [plan[17]!, plan[63]!];
  const fakeRun = (invariant = 'convergence') => async (_c: SimConfig, p: Step[]) =>
    culprits.every((s) => p.includes(s)) ? { ok: false, failure: { invariant } as never } : { ok: true };

  it('reduces a failing plan to the steps that matter', async () => {
    const min = await shrink(cfg({ seed: 5 }), plan, 'convergence', { run: fakeRun() });
    expect(min).toHaveLength(2);
    expect(min).toEqual(culprits); // order preserved
  });

  it('only keeps candidates that fail with the SAME invariant', async () => {
    // Dropping step 17 turns the failure into a different invariant; the shrinker must not follow it.
    const run = async (_c: SimConfig, p: Step[]) =>
      p.includes(culprits[1]!) ? { ok: false, failure: { invariant: p.includes(culprits[0]!) ? 'convergence' : 'other' } as never } : { ok: true };
    const min = await shrink(cfg({ seed: 5 }), plan, 'convergence', { run });
    expect(min).toContain(culprits[0]);
    expect(min).toContain(culprits[1]);
    expect(min).toHaveLength(2);
  });

  it('is bounded by maxRuns', async () => {
    let calls = 0;
    const run = async (_c: SimConfig, p: Step[]) => {
      calls++;
      return culprits.every((s) => p.includes(s)) ? { ok: false, failure: { invariant: 'convergence' } as never } : { ok: true };
    };
    await shrink(cfg({ seed: 5 }), plan, 'convergence', { run, maxRuns: 7 });
    expect(calls).toBeLessThanOrEqual(7);
  });

  it('a plan that is already minimal comes back unchanged', async () => {
    const tiny = culprits;
    const min = await shrink(cfg({ seed: 5 }), tiny, 'convergence', { run: fakeRun() });
    expect(min).toEqual(tiny);
  });
});

describe('simulation: CLI and replay command', () => {
  it('flags and env vars are equivalent; flags win', () => {
    const fromEnv = parseArgs([], { SEED: '42', CLIENTS: '6', STEPS: '1000', STORE: 'memory', SNAPSHOT_EVERY: '5' });
    expect(fromEnv.cfg).toMatchObject({ seed: 42, clients: 6, steps: 1000, store: 'memory', snapshotEvery: 5 });
    const fromFlags = parseArgs(['--seed', '42', '--clients=6', '--steps', '1000', '--store', 'memory', '--snapshot-every', '5'], {});
    expect(fromFlags.cfg).toEqual(fromEnv.cfg);
    expect(parseArgs(['--seed', '9'], { SEED: '42' }).cfg.seed).toBe(9);
  });

  it('with no seed it picks a fresh one and says so', () => {
    const p = parseArgs([], {}, () => 123456);
    expect(p.cfg.seed).toBe(123456);
    expect(p.randomSeed).toBe(true);
    expect(parseArgs(['--seed', '0'], {}).randomSeed).toBe(false); // seed 0 is a legitimate explicit seed
  });

  it('rejects bad input instead of silently using a default', () => {
    expect(() => parseArgs(['--seed', 'abc'], {})).toThrow(/SEED/);
    expect(() => parseArgs(['--clients', '0'], {})).toThrow(/CLIENTS/);
    expect(() => parseArgs(['--store', 'redis'], {})).toThrow(/store/);
    expect(() => parseArgs(['stray'], {})).toThrow(/unexpected/);
  });

  it('the printed replay command parses back to exactly the same config', () => {
    const original = cfg({ seed: 987654, clients: 7, steps: 123, store: 'memory', snapshotEvery: 3 });
    const printed = replayCommand(original);
    const env: Record<string, string> = {};
    for (const m of printed.split('   (PowerShell')[0]!.split(' ')) {
      const eq = m.indexOf('=');
      if (eq > 0) env[m.slice(0, eq)] = m.slice(eq + 1);
    }
    expect(parseArgs([], env).cfg).toEqual({ ...original, wallBudgetMs: DEFAULT_CONFIG.wallBudgetMs });
    expect(printed).toContain('$env:SEED=');
    expect(printed).toContain('npm run sim');
  });
});

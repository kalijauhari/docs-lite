/**
 * `npm run sim`: run the deterministic simulation.
 *
 *   npm run sim                              random seed, 4 clients, 300 steps
 *   SEED=42 npm run sim                      that seed, exactly
 *   SEED=42 CLIENTS=6 STEPS=1000 npm run sim
 *   npm run sim -- --seed 42 --clients 6 --steps 1000
 *   npm run sim -- --runs 50                 50 consecutive seeds starting from the seed (a soak)
 *   npm run sim -- --store memory            InMemoryStore instead of a SQLite file (several times faster)
 *   npm run sim -- --no-shrink               do not try to minimise a failing plan
 *
 * The seed is printed FIRST. On failure it is printed again with the exact command that replays it.
 * Exit code: 0 all runs passed, 1 a run failed, 2 bad usage.
 */
import { DEFAULT_CONFIG, describeStep, type SimConfig, type Step } from './plan.js';
import { formatFailure, runSim, type SimResult } from './world.js';
import { shrink } from './shrink.js';

function parseArgs(argv: string[]): { cfg: SimConfig; runs: number; shrink: boolean; randomSeed: boolean } {
  const flags = new Map<string, string>();
  let doShrink = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--no-shrink') doShrink = false;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else flags.set(a.slice(2), argv[++i] ?? '');
    } else throw new Error(`unexpected argument "${a}"`);
  }
  const num = (name: string, env: string, dflt: number): number => {
    const raw = flags.get(name) ?? process.env[env];
    if (raw === undefined || raw === '') return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${env}/--${name} must be a non-negative integer, got "${raw}"`);
    return n;
  };
  const seedGiven = (flags.get('seed') ?? process.env.SEED ?? '') !== '';
  // A fresh seed per invocation is the point of `npm run sim`; derive it from the clock only here, in the CLI.
  const seed = seedGiven ? num('seed', 'SEED', 0) : (Date.now() ^ (process.pid << 8)) >>> 0;
  const store = (flags.get('store') ?? process.env.STORE ?? DEFAULT_CONFIG.store) as SimConfig['store'];
  if (store !== 'sqlite' && store !== 'memory') throw new Error(`--store must be "sqlite" or "memory", got "${store}"`);
  const clients = num('clients', 'CLIENTS', DEFAULT_CONFIG.clients);
  if (clients < 1 || clients > 40) throw new Error('CLIENTS must be between 1 and 40');
  return {
    cfg: {
      ...DEFAULT_CONFIG,
      seed,
      clients,
      steps: num('steps', 'STEPS', DEFAULT_CONFIG.steps),
      store,
      snapshotEvery: num('snapshot-every', 'SNAPSHOT_EVERY', DEFAULT_CONFIG.snapshotEvery),
    },
    runs: num('runs', 'RUNS', 1),
    shrink: doShrink,
    randomSeed: !seedGiven,
  };
}

export function replayCommand(cfg: SimConfig): string {
  const parts = [`SEED=${cfg.seed}`, `CLIENTS=${cfg.clients}`, `STEPS=${cfg.steps}`];
  if (cfg.store !== DEFAULT_CONFIG.store) parts.push(`STORE=${cfg.store}`);
  if (cfg.snapshotEvery !== DEFAULT_CONFIG.snapshotEvery) parts.push(`SNAPSHOT_EVERY=${cfg.snapshotEvery}`);
  // PowerShell and POSIX shells set env vars differently; print both so it can be pasted as-is.
  return `${parts.join(' ')} npm run sim   (PowerShell: ${parts.map((p) => `$env:${p.replace('=', "='")}'`).join('; ')}; npm run sim)`;
}

function summary(r: SimResult): string {
  const s = r.stats;
  const kinds = Object.entries(s.byKind)
    .map(([k, n]) => `${k}:${n}`)
    .join(' ');
  return [
    `  steps ${s.stepsRun}/${r.plan.length} (${kinds})`,
    `  virtual time ${(s.virtualMs / 1000).toFixed(0)}s, ${s.events} events, wall ${s.wallMs}ms`,
    `  faults: ${s.restarts} restart(s), ${s.drops} drop(s), ${s.partitions} partition(s) (${s.tcpResets} became TCP resets, ${s.heldFrames} frames held), ${s.connectFails}/${s.connects} connects failed`,
    `  traffic: ${s.framesToServer} frames up, ${s.framesToClient} down, ${s.snapshotsSaved} snapshot(s) saved`,
    `  paths: ${Object.entries(s.paths).map(([k, n]) => `${k} x${n}`).join('; ') || '(none)'}`,
    `  result: ${s.finalChars} chars from ${s.finalOps} ops`,
  ].join('\n');
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`sim: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const { cfg: base, runs } = parsed;
  console.log(`sim seed=${base.seed} clients=${base.clients} steps=${base.steps} store=${base.store} runs=${runs}${parsed.randomSeed ? '  (random seed; pass SEED=<n> to repeat)' : ''}`);

  let totalSteps = 0;
  let totalWall = 0;
  for (let i = 0; i < runs; i++) {
    const cfg = { ...base, seed: (base.seed + i) >>> 0 };
    if (runs > 1) console.log(`\n--- run ${i + 1}/${runs}  seed=${cfg.seed}`);
    const r = await runSim(cfg);
    totalSteps += r.stats.stepsRun;
    totalWall += r.stats.wallMs;
    if (r.ok) {
      console.log(`PASS seed=${cfg.seed}\n${summary(r)}`);
      continue;
    }
    console.error('\n' + formatFailure(r, replayCommand(cfg)));
    if (parsed.shrink) {
      console.error('\nshrinking the plan (dropping steps while it still fails)...');
      const min = await shrink(cfg, r.plan, r.failure!.invariant);
      console.error(`\nminimal plan: ${min.length} of ${r.plan.length} steps still fail with "${r.failure!.invariant}":`);
      min.forEach((s: Step, k: number) => console.error('  ' + describeStep(s, k)));
    }
    console.error(`\nreplay: ${replayCommand(cfg)}`);
    return 1;
  }
  console.log(`\nall ${runs} run(s) passed: ${totalSteps} steps total, ${(totalWall / 1000).toFixed(1)}s wall`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

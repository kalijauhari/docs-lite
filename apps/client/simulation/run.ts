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
import { parseArgs, replayCommand, summary, type ParsedArgs } from './cli.js';
import { describeStep, type Step } from './plan.js';
import { shrink } from './shrink.js';
import { formatFailure, runSim } from './world.js';

async function main(): Promise<number> {
  let parsed: ParsedArgs;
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

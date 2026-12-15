/**
 * `npm run sim:chaos`: the real-stack chaos run (real ws sockets, real relay, fault-injecting TCP proxy).
 *
 *   SEED=7 npm run sim:chaos
 *   npm run sim:chaos -- --seed 7 --clients 4 --steps 200 --runs 10 --store sqlite
 *
 * Same flags and env vars as `npm run sim`. Exit code: 0 all passed, 1 a run failed, 2 bad usage.
 * The seed fixes the plan and the victims, not the exact real-time interleaving (see chaos.ts).
 */
import { parseArgs, replayCommand } from './cli.js';
import { runChaos } from './chaos.js';

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`sim:chaos: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const { cfg: base, runs } = parsed;
  console.log(`chaos seed=${base.seed} clients=${base.clients} steps=${base.steps} store=${base.store} runs=${runs}${parsed.randomSeed ? '  (random seed; pass SEED=<n> to repeat)' : ''}`);
  let wall = 0;
  for (let i = 0; i < runs; i++) {
    const cfg = { ...base, seed: (base.seed + i) >>> 0 };
    const r = await runChaos(cfg);
    wall += r.wallMs;
    const s = r.stats;
    if (r.ok) {
      console.log(`PASS seed=${cfg.seed}  ${s.steps} steps, ${s.severed} severed, ${s.halfOpened} half-open, ${s.connections} connections (${s.reconnects} reconnects), ${s.finalOps} ops -> ${s.finalChars} chars, ${r.wallMs}ms`);
      continue;
    }
    console.error(`CHAOS FAILED seed=${cfg.seed}\n${r.failure}\n\nreplay: ${replayCommand(cfg).replace('npm run sim', 'npm run sim:chaos')}`);
    return 1;
  }
  console.log(`\nall ${runs} run(s) passed in ${(wall / 1000).toFixed(1)}s`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

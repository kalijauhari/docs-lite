/**
 * Argument parsing and report formatting for `npm run sim`, kept free of side effects (no `main`, no
 * `process.exit`) so tests can import it. See run.ts for usage.
 */
import { DEFAULT_CONFIG, type SimConfig } from './plan.js';
import type { SimResult } from './world.js';

export interface ParsedArgs {
  cfg: SimConfig;
  runs: number;
  shrink: boolean;
  randomSeed: boolean;
}

/** `env` is injected so tests do not depend on (or mutate) the real environment. */
export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env, clockSeed: () => number = () => (Date.now() ^ (process.pid << 8)) >>> 0): ParsedArgs {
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
  const num = (name: string, envName: string, dflt: number): number => {
    const raw = flags.get(name) ?? env[envName];
    if (raw === undefined || raw === '') return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${envName}/--${name} must be a non-negative integer, got "${raw}"`);
    return n;
  };
  const seedGiven = (flags.get('seed') ?? env.SEED ?? '') !== '';
  // A fresh seed per invocation is the point of `npm run sim`; derive it from the clock only here, in the CLI.
  const seed = seedGiven ? num('seed', 'SEED', 0) : clockSeed();
  const store = (flags.get('store') ?? env.STORE ?? DEFAULT_CONFIG.store) as SimConfig['store'];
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

/** The command that reproduces `cfg` exactly. Both POSIX and PowerShell forms, so it can be pasted as-is. */
export function replayCommand(cfg: SimConfig): string {
  const parts = [`SEED=${cfg.seed}`, `CLIENTS=${cfg.clients}`, `STEPS=${cfg.steps}`];
  if (cfg.store !== DEFAULT_CONFIG.store) parts.push(`STORE=${cfg.store}`);
  if (cfg.snapshotEvery !== DEFAULT_CONFIG.snapshotEvery) parts.push(`SNAPSHOT_EVERY=${cfg.snapshotEvery}`);
  return `${parts.join(' ')} npm run sim   (PowerShell: ${parts.map((p) => `$env:${p.replace('=', "='")}'`).join('; ')}; npm run sim)`;
}

export function summary(r: SimResult): string {
  const s = r.stats;
  const kinds = Object.entries(s.byKind)
    .map(([k, n]) => `${k}:${n}`)
    .join(' ');
  return [
    `  steps ${s.stepsRun}/${r.plan.length} (${kinds})`,
    `  virtual time ${(s.virtualMs / 1000).toFixed(0)}s, ${s.events} events, wall ${s.wallMs}ms`,
    `  faults: ${s.restarts} restart(s), ${s.drops} drop(s), ${s.partitions} partition(s) (${s.tcpResets} became TCP resets, ${s.heldFrames} frames held), ${s.connectFails}/${s.connects} connects failed`,
    `  traffic: ${s.framesToServer} frames up, ${s.framesToClient} down, ${s.snapshotsSaved} snapshot(s) saved, ${s.resentOps} duplicate op(s) reached the store`,
    `  paths: ${Object.entries(s.paths).map(([k, n]) => `${k} x${n}`).join('; ') || '(none)'}`,
    `  result: ${s.finalChars} chars from ${s.finalOps} ops`,
  ].join('\n');
}

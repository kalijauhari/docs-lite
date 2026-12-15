/**
 * A run is a PLAN: a list of concrete steps generated up front from the seed. Keeping the plan separate from
 * the execution is what makes two things possible:
 *   - exact replay (same seed + config => same plan => same run), and
 *   - shrinking: drop steps from the plan and re-run, with nothing else changing.
 *
 * Positions are stored as fractions of the document length (resolved when the step runs), so a step stays
 * meaningful when earlier steps were dropped.
 */
import { Rng } from './prng.js';

export type Step =
  | { kind: 'type'; client: number; at: number; text: string; wait: number }
  | { kind: 'erase'; client: number; at: number; len: number; mode: 'backspace' | 'cut' | 'forward'; wait: number }
  | { kind: 'move'; client: number; at: number; len: number; wait: number }
  | { kind: 'offline'; client: number; wait: number }
  | { kind: 'online'; client: number; wait: number }
  | { kind: 'netEvent'; client: number; online: boolean; wait: number }
  | { kind: 'drop'; client: number; wait: number }
  | { kind: 'partition'; client: number; durationMs: number; wait: number }
  | { kind: 'restart'; downMs: number; snapshotEvery: number; wait: number }
  | { kind: 'idle'; wait: number };

export interface SimConfig {
  seed: number;
  clients: number;
  steps: number;
  /** 'sqlite' = a real SqliteStore on a temp file; 'memory' = InMemoryStore (same contract, much faster). */
  store: 'sqlite' | 'memory';
  /** Starting snapshot cadence (ops per snapshot); each restart picks its own. 0 = never compact. */
  snapshotEvery: number;
  /** Wall-clock budget for one run, in ms. Only ever turns a hang into a failure. */
  wallBudgetMs: number;
}

export const DEFAULT_CONFIG: SimConfig = {
  seed: 1,
  clients: 4,
  steps: 300,
  store: 'sqlite',
  snapshotEvery: 20,
  wallBudgetMs: 120_000,
};

const ALPHABET = ['a', 'b', 'c', 'd', 'e', ' ', 'x', 'y', 'z', '\n', 'é', 'é', '日', '😀', '👍🏽'];

/** Relative weights of each step kind. */
const KINDS = ['type', 'erase', 'move', 'offline', 'online', 'netEvent', 'drop', 'partition', 'restart', 'idle'] as const;
const WEIGHTS = [44, 14, 8, 5, 6, 3, 5, 4, 2, 4];

function wait(rng: Rng): number {
  // Mostly a few hundred ms (edits overlap with in-flight traffic); sometimes long enough for timers to matter.
  const r = rng.next();
  if (r < 0.7) return rng.between(0, 120);
  if (r < 0.93) return rng.between(120, 1500);
  if (r < 0.99) return rng.between(1500, 12_000);
  return rng.between(12_000, 70_000);
}

export function generatePlan(cfg: SimConfig): Step[] {
  const rng = new Rng(cfg.seed).fork('plan');
  const steps: Step[] = [];
  for (let i = 0; i < cfg.steps; i++) {
    const kind = KINDS[rng.weighted(WEIGHTS)]!;
    const client = rng.int(cfg.clients);
    const w = wait(rng);
    switch (kind) {
      case 'type': {
        const n = rng.chance(0.85) ? rng.between(1, 4) : rng.between(5, 40);
        let text = '';
        for (let k = 0; k < n; k++) text += rng.pick(ALPHABET);
        steps.push({ kind, client, at: rng.next(), text, wait: w });
        break;
      }
      case 'erase':
        steps.push({ kind, client, at: rng.next(), len: rng.chance(0.7) ? 1 : rng.between(2, 12), mode: rng.pick(['backspace', 'cut', 'forward'] as const), wait: w });
        break;
      case 'move':
        steps.push({ kind, client, at: rng.next(), len: rng.chance(0.6) ? 0 : rng.between(1, 10), wait: w });
        break;
      case 'offline':
      case 'online':
      case 'drop':
        steps.push({ kind, client, wait: w });
        break;
      case 'netEvent':
        steps.push({ kind, client, online: rng.chance(0.5), wait: w });
        break;
      case 'partition':
        steps.push({ kind, client, durationMs: rng.chance(0.7) ? rng.between(500, 20_000) : rng.between(20_000, 90_000), wait: w });
        break;
      case 'restart':
        steps.push({ kind, downMs: rng.chance(0.5) ? 0 : rng.between(100, 25_000), snapshotEvery: rng.pick([0, 1, 3, 7, 20, 50]), wait: w });
        break;
      case 'idle':
        steps.push({ kind, wait: rng.between(500, 45_000) });
        break;
    }
  }
  return steps;
}

export function describeStep(s: Step, i: number): string {
  const n = String(i).padStart(4, ' ');
  switch (s.kind) {
    case 'type':
      return `${n} c${s.client} type ${JSON.stringify(s.text)} at ${s.at.toFixed(2)} (+${s.wait}ms)`;
    case 'erase':
      return `${n} c${s.client} erase ${s.len} (${s.mode}) at ${s.at.toFixed(2)} (+${s.wait}ms)`;
    case 'move':
      return `${n} c${s.client} select ${s.len} at ${s.at.toFixed(2)} (+${s.wait}ms)`;
    case 'netEvent':
      return `${n} c${s.client} browser '${s.online ? 'online' : 'offline'}' event (+${s.wait}ms)`;
    case 'partition':
      return `${n} c${s.client} partition ${s.durationMs}ms (+${s.wait}ms)`;
    case 'restart':
      return `${n} server restart (down ${s.downMs}ms, snapshotEvery ${s.snapshotEvery}) (+${s.wait}ms)`;
    case 'idle':
      return `${n} idle (+${s.wait}ms)`;
    default:
      return `${n} c${s.client} ${s.kind} (+${s.wait}ms)`;
  }
}

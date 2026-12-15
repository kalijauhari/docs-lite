/**
 * Plan shrinking (delta debugging, kept small on purpose): given a plan that fails with a given invariant,
 * repeatedly try to drop chunks of steps and keep any smaller plan that still fails with the SAME invariant.
 *
 * Every candidate is a full deterministic re-run, so a candidate that "fails differently" is simply not kept.
 * The wait times of dropped steps are dropped with them (a shorter plan also means less virtual time), which can
 * change timer interleavings; that is fine, only "still fails the same way" matters.
 *
 * Bounded by `maxRuns` and a wall-clock budget: shrinking is a convenience, never a reason to hang.
 */
import type { SimConfig, Step } from './plan.js';
import { runSim, type SimResult } from './world.js';

export interface ShrinkOptions {
  maxRuns?: number;
  budgetMs?: number;
  /** The runner; injectable so the shrinking algorithm itself can be tested without a full simulation. */
  run?: (cfg: SimConfig, plan: Step[]) => Promise<Pick<SimResult, 'ok' | 'failure'>>;
}

export async function shrink(cfg: SimConfig, plan: Step[], invariant: string, opts: ShrinkOptions = {}): Promise<Step[]> {
  const maxRuns = opts.maxRuns ?? 150;
  const deadline = Date.now() + (opts.budgetMs ?? 120_000);
  const run = opts.run ?? ((c, p) => runSim(c, p));
  let runs = 0;
  const stillFails = async (candidate: Step[]): Promise<boolean> => {
    runs++;
    const r = await run({ ...cfg, steps: candidate.length, wallBudgetMs: 20_000 }, candidate);
    return !r.ok && r.failure!.invariant === invariant;
  };

  let best = plan;
  let chunk = Math.max(1, Math.floor(best.length / 2));
  while (chunk >= 1 && runs < maxRuns && Date.now() < deadline) {
    let progressed = false;
    for (let start = 0; start < best.length && runs < maxRuns && Date.now() < deadline; ) {
      const candidate = [...best.slice(0, start), ...best.slice(start + chunk)];
      if (candidate.length > 0 && (await stillFails(candidate))) {
        best = candidate; // keep the smaller plan; the same `start` now points at new steps
        progressed = true;
      } else {
        start += chunk;
      }
    }
    if (!progressed || chunk === 1) chunk = chunk === 1 ? 0 : Math.floor(chunk / 2);
  }
  return best;
}

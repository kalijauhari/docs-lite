/** Test helpers: seeded PRNG and a small multi-replica harness. */
import { Doc, type Op } from '../src/index.js';

/** mulberry32: tiny deterministic PRNG so fast-check can shrink a single integer seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** A random permutation of `ops` with some ops duplicated (0-2 extra copies each). */
export function scrambleWithDuplicates(ops: readonly Op[], rand: () => number): Op[] {
  const withDupes: Op[] = [];
  for (const op of ops) {
    withDupes.push(op);
    const extra = Math.floor(rand() * 3);
    for (let i = 0; i < extra; i++) withDupes.push(op);
  }
  return shuffle(withDupes, rand);
}

export function makeReplicas(n: number): Doc[] {
  return Array.from({ length: n }, (_, i) => new Doc(`site${String.fromCharCode(65 + i)}`));
}

export function deliver(to: Doc, ops: readonly Op[]): void {
  for (const op of ops) to.apply(op);
}

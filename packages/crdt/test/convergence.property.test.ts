/**
 * Property-based tests (fast-check) for convergence.
 *
 * Generator discipline (important for validity): a replica only ever creates ops
 * from ITS OWN CURRENT STATE via insertAt/deleteAt, so every op's causal past is
 * exactly what that replica had applied at the time. Concurrency arises because
 * replicas receive each other's ops only at random, partial sync points. At the
 * end every op is delivered to every replica in a random permutation containing
 * duplicates, and all replicas must end with identical state.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Doc, type Op } from '../src/index.js';
import { makeReplicas, rng, scrambleWithDuplicates, shuffle } from './helpers.js';

const ALPHABET = ['a', 'b', 'c', 'x', 'y', 'z', '😀', 'é', ' ', '\n'];

interface Scenario {
  seed: number;
  replicas: number;
  steps: number;
  /** Probability (0-1) that a step is a delete rather than an insert. */
  deleteBias: number;
  /** Probability (0-1) that a step is a partial sync instead of an edit. */
  syncBias: number;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  seed: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
  replicas: fc.integer({ min: 2, max: 5 }),
  steps: fc.integer({ min: 1, max: 80 }),
  deleteBias: fc.double({ min: 0, max: 0.6, noNaN: true }),
  syncBias: fc.double({ min: 0, max: 0.5, noNaN: true }),
});

/**
 * Run a random concurrent session. Returns the replicas and every op ever generated.
 * Partial syncs deliver a random subset of the ops a peer lacks, in random order
 * and with duplicates, which also exercises the causal buffer mid-run.
 */
function runSession(s: Scenario): { docs: Doc[]; allOps: Op[] } {
  const rand = rng(s.seed);
  const docs = makeReplicas(s.replicas);
  const allOps: Op[] = [];
  for (let step = 0; step < s.steps; step++) {
    const doc = docs[Math.floor(rand() * docs.length)]!;
    if (rand() < s.syncBias) {
      const from = docs[Math.floor(rand() * docs.length)]!;
      const missing = from.opsSince(doc.stateVector()) ?? [];
      const subset = missing.filter(() => rand() < 0.6);
      for (const op of scrambleWithDuplicates(subset, rand)) doc.apply(op);
    } else if (doc.length > 0 && rand() < s.deleteBias) {
      allOps.push(doc.deleteAt(Math.floor(rand() * doc.length)));
    } else {
      const ch = ALPHABET[Math.floor(rand() * ALPHABET.length)]!;
      allOps.push(doc.insertAt(Math.floor(rand() * (doc.length + 1)), ch));
    }
  }
  return { docs, allOps };
}

function assertConverged(docs: Doc[]): void {
  const first = docs[0]!;
  for (const d of docs) {
    expect(d.text()).toBe(first.text());
    expect(d.sameStateAs(first)).toBe(true); // including tombstones and tree shape
    expect(d.stateVector()).toEqual(first.stateVector());
    expect(d.pendingCount()).toBe(0);
  }
}

describe('convergence (property-based)', () => {
  it('all replicas converge after delivery of every op in a random order with duplicates', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer({ min: 0, max: 2 ** 31 - 1 }), (s, deliverySeed) => {
        const { docs, allOps } = runSession(s);
        const rand = rng(deliverySeed);
        for (const d of docs) for (const op of scrambleWithDuplicates(allOps, rand)) d.apply(op);
        assertConverged(docs);
        // Nothing was lost: converged text only contains ops that were generated.
        expect(docs[0]!.totalElements).toBe(allOps.filter((o) => o.type === 'insert').length);
      }),
      { numRuns: 400 },
    );
  });

  it('is independent of delivery order: two different permutations give identical state', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer(), fc.integer(), (s, seed1, seed2) => {
        const { allOps } = runSession(s);
        const x = new Doc('observerX');
        const y = new Doc('observerY');
        for (const op of shuffle(allOps, rng(seed1))) x.apply(op);
        for (const op of shuffle(allOps, rng(seed2))) y.apply(op);
        expect(x.text()).toBe(y.text());
        expect(x.sameStateAs(y)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('strictly reversed delivery (worst case for the causal buffer) still converges', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const { docs, allOps } = runSession(s);
        const lagging = new Doc('lagging');
        for (const op of [...allOps].reverse()) lagging.apply(op);
        for (const d of docs) for (const op of allOps) d.apply(op);
        expect(lagging.pendingCount()).toBe(0);
        expect(lagging.text()).toBe(docs[0]!.text());
        assertConverged(docs);
      }),
      { numRuns: 200 },
    );
  });

  it('a mid-session replica joined from a snapshot converges with the rest', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer(), (s, seed) => {
        const { docs, allOps } = runSession(s);
        const rand = rng(seed);
        // Snapshot an arbitrary replica as-is (it may be missing ops), then feed everything.
        const donor = docs[Math.floor(rand() * docs.length)]!;
        const joiner = Doc.fromSnapshot('joiner', donor.toSnapshot());
        for (const op of scrambleWithDuplicates(allOps, rand)) joiner.apply(op);
        for (const d of docs) for (const op of allOps) d.apply(op);
        expect(joiner.text()).toBe(docs[0]!.text());
        expect(joiner.sameStateAs(docs[0]!)).toBe(true);
        expect(joiner.pendingCount()).toBe(0);
      }),
      { numRuns: 200 },
    );
  });

  it('opsSince + snapshot-merge sync: any two replicas converge by exchanging diffs', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const { docs } = runSession(s);
        for (let round = 0; round < 2; round++) {
          for (const a of docs) {
            for (const b of docs) {
              if (a === b) continue;
              for (const op of a.opsSince(b.stateVector()) ?? []) b.apply(op);
            }
          }
        }
        assertConverged(docs);
      }),
      { numRuns: 200 },
    );
  });
});

describe('algebraic properties', () => {
  it('idempotency: re-applying every op any number of times changes nothing', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const { docs, allOps } = runSession(s);
        const d = docs[0]!;
        for (const op of allOps) d.apply(op);
        const before = d.toSnapshot();
        for (let i = 0; i < 3; i++) for (const op of allOps) expect(d.apply(op)).toEqual([]);
        expect(d.toSnapshot()).toEqual(before);
      }),
      { numRuns: 200 },
    );
  });

  it('commutativity: concurrent ops applied in either order give the same state', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...ALPHABET), { minLength: 0, maxLength: 6 }),
        fc.nat(6),
        fc.nat(6),
        fc.boolean(),
        fc.boolean(),
        (base, i1, i2, del1, del2) => {
          const [a, b] = makeReplicas(2) as [Doc, Doc];
          const common = a.insertText(0, base.join(''));
          for (const op of common) b.apply(op);
          const mk = (d: Doc, idx: number, del: boolean): Op =>
            del && d.length > 0 ? d.deleteAt(idx % d.length) : d.insertAt(idx % (d.length + 1), 'Q');
          const opA = mk(a, i1, del1);
          const opB = mk(b, i2, del2);
          // Fresh observers at the shared base, applying the two concurrent ops in opposite orders.
          const o1 = new Doc('o1');
          const o2 = new Doc('o2');
          for (const op of common) (o1.apply(op), o2.apply(op));
          o1.apply(opA);
          o1.apply(opB);
          o2.apply(opB);
          o2.apply(opA);
          expect(o1.text()).toBe(o2.text());
          expect(o1.sameStateAs(o2)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('associativity: snapshot merge (join) is associative, commutative and idempotent', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer(), (s, seed) => {
        const { docs } = runSession({ ...s, replicas: Math.max(3, s.replicas) });
        void seed;
        const [a, b, c] = docs as [Doc, Doc, Doc];
        const join = (...xs: Doc[]): Doc => {
          const out = new Doc('merger');
          for (const x of xs) out.mergeSnapshot(x.toSnapshot());
          return out;
        };
        // (a ⊔ b) ⊔ c
        const left = new Doc('merger');
        left.mergeSnapshot(join(a, b).toSnapshot());
        left.mergeSnapshot(c.toSnapshot());
        // a ⊔ (b ⊔ c)
        const right = new Doc('merger');
        right.mergeSnapshot(a.toSnapshot());
        right.mergeSnapshot(join(b, c).toSnapshot());
        // commuted: c ⊔ b ⊔ a, and idempotent: a ⊔ a ⊔ ... included twice
        const commuted = join(c, b, a, a, b);
        for (const other of [right, commuted]) {
          expect(left.text()).toBe(other.text());
          expect(left.sameStateAs(other)).toBe(true);
          expect(left.stateVector()).toEqual(other.stateVector());
        }
      }),
      { numRuns: 200 },
    );
  });

  it('causal buffering: any permutation of one site\'s ops yields the in-order result', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(30), fc.constantFrom(...ALPHABET), fc.boolean()), { minLength: 1, maxLength: 40 }),
        fc.integer(),
        (script, seed) => {
          const author = new Doc('author');
          const ops: Op[] = [];
          for (const [idx, ch, del] of script) {
            if (del && author.length > 0) ops.push(author.deleteAt(idx % author.length));
            else ops.push(author.insertAt(idx % (author.length + 1), ch));
          }
          const inOrder = new Doc('r1');
          for (const op of ops) inOrder.apply(op);
          const shuffled = new Doc('r2');
          for (const op of shuffle(ops, rng(seed))) shuffled.apply(op);
          expect(shuffled.text()).toBe(author.text());
          expect(inOrder.text()).toBe(author.text());
          expect(shuffled.pendingCount()).toBe(0);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('local editing semantics: a single replica behaves exactly like a plain array of code points', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(50), fc.constantFrom(...ALPHABET), fc.boolean()), { maxLength: 60 }),
        (script) => {
          const doc = new Doc('solo');
          const model: string[] = [];
          for (const [idx, ch, del] of script) {
            if (del && model.length > 0) {
              const i = idx % model.length;
              doc.deleteAt(i);
              model.splice(i, 1);
            } else {
              const i = idx % (model.length + 1);
              doc.insertAt(i, ch);
              model.splice(i, 0, ch);
            }
            expect(doc.text()).toBe(model.join(''));
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('cursor anchors under concurrency (property-based)', () => {
  it('a surviving anchor tracks the same logical position on every replica', () => {
    fc.assert(
      fc.property(scenarioArb, fc.integer(), (s, seed) => {
        const { docs, allOps } = runSession(s);
        const rand = rng(seed);
        const owner = docs[0]!;
        const anchor = owner.anchorAt(Math.floor(rand() * (owner.length + 1)));
        // Everyone that knows the anchor's element must resolve it identically after convergence.
        for (const d of docs) for (const op of scrambleWithDuplicates(allOps, rand)) d.apply(op);
        const resolved = new Set(docs.map((d) => d.resolveAnchor(anchor)));
        expect(resolved.size).toBe(1);
        const pos = [...resolved][0]!;
        expect(pos).not.toBeNull();
        expect(pos!).toBeGreaterThanOrEqual(0);
        expect(pos!).toBeLessThanOrEqual(docs[0]!.length);
      }),
      { numRuns: 200 },
    );
  });
});

/**
 * Interleaving documentation tests. These do not hide RGA's behavior; they pin it.
 *
 *  - FORWARD typing (each char inserted after the previous one) by two concurrent
 *    users at the same position does NOT interleave: each user's run stays contiguous,
 *    because each new char is a child of the previous char, so a run is one chain.
 *  - REPEATED INSERTION AT THE SAME INDEX (typing "abc" by inserting each char at
 *    position 0, or backwards typing) creates SIBLINGS of one origin, not a chain.
 *    Siblings sort by id, descending, and they are not tied to the other user's
 *    siblings, so this pattern CAN interleave with a concurrent same-index run.
 *    Known RGA limitation; Fugue/FugueMax fix it with extra origin info.
 */
describe('interleaving behavior (documented)', () => {
  const LONG = 40;

  function typeForward(d: Doc, at: number, ch: string, n: number): Op[] {
    const ops: Op[] = [];
    for (let i = 0; i < n; i++) ops.push(d.insertAt(at + i, ch));
    return ops;
  }

  it('forward typing: two long concurrent runs at the same position stay contiguous', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const opsA = typeForward(a, 0, 'A', LONG);
    const opsB = typeForward(b, 0, 'B', LONG);
    for (const op of opsB) a.apply(op);
    for (const op of opsA) b.apply(op);
    expect(a.text()).toBe(b.text());
    expect(a.text()).toMatch(/^(A{40}B{40}|B{40}A{40})$/);
  });

  it('forward typing contiguity also holds when ops are delivered in random order', () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const [a, b] = makeReplicas(2) as [Doc, Doc];
        const opsA = typeForward(a, 0, 'A', LONG);
        const opsB = typeForward(b, 0, 'B', LONG);
        const rand = rng(seed);
        const c = new Doc('observer');
        for (const op of shuffle([...opsA, ...opsB], rand)) c.apply(op);
        expect(c.text()).toMatch(/^(A{40}B{40}|B{40}A{40})$/);
      }),
      { numRuns: 100 },
    );
  });

  it('repeated insertion at the same index: converges, but runs MAY interleave (known RGA limitation)', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const opsA: Op[] = [];
    const opsB: Op[] = [];
    for (let i = 0; i < LONG; i++) {
      opsA.push(a.insertAt(0, 'A')); // each insert is a sibling under HEAD
      opsB.push(b.insertAt(0, 'B'));
    }
    for (const op of opsB) a.apply(op);
    for (const op of opsA) b.apply(op);
    // Correctness (the CRDT contract): identical on both replicas, nothing lost.
    expect(a.text()).toBe(b.text());
    expect(a.text()).toHaveLength(2 * LONG);
    expect([...a.text()].filter((c) => c === 'A')).toHaveLength(LONG);
    // Documented behavior: with lock-step clocks siblings alternate by (counter, site),
    // i.e. the two runs interleave character by character.
    expect(a.text()).toBe('BA'.repeat(LONG));
  });
});

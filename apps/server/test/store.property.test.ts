/**
 * Property test: random op histories x random compaction points x random restarts.
 *
 * Model (mirrors what the relay does):
 *   - N replicas edit locally. Local ops go into the replica's OUTBOX (it may be "offline" for a while).
 *   - `flush(r)`: the outbox ARRIVES at the server: persisted to both stores in order, applied to the
 *     reference Doc (the server's Doc, the source of snapshots). Arrival order is therefore causal.
 *   - `pull(r)`: a replica asks `opsSince(its state vector)`; on `null` (behind the floor) it merges the
 *     reference snapshot, exactly like the relay's fallback. Its own unflushed ops survive the merge.
 *   - `compact`: snapshot of the reference Doc -> `saveSnapshot` on both stores.
 *   - `restart`: close + reopen the SQLite file, rebuild the document the way the relay does (latest
 *     snapshot + replay of the tail) and demand it equals the pre-restart state, tombstones included.
 *   - `redeliver`: re-send already-stored ops (duplicate delivery after a lost ack).
 *
 * Three implementations are compared after EVERY step: InMemoryStore, SqliteStore (a real file), and an
 * independent ORACLE that is just the list of every op ever accepted plus the per-site floor. Any divergence
 * between them is a bug. The oracle shares no code with either store.
 *
 * (SQLite runs with synchronous=NORMAL here: this test is about logic, not about fsync, and FULL would make
 * thousands of generated transactions needlessly slow. Durability is covered by the crash test.)
 */
import fc from 'fast-check';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Doc, type Op, type StateVector } from '@docs-lite/crdt';
import { SqliteStore } from '../src/sqliteStore.js';
import { InMemoryStore, type Store } from '../src/store.js';

const root = mkdtempSync(join(tmpdir(), 'docs-lite-prop-'));
let fileNo = 0;
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const SITES = ['A', 'B', 'C'] as const;
const ALPHABET = ['a', 'b', 'c', 'x', ' ', '\u{1F600}', '\u00e9'];
const DOC_ID = 'doc';

type Cmd =
  | { k: 'insert'; r: number; u: number; ch: number; n: number }
  | { k: 'delete'; r: number; u: number; n: number }
  | { k: 'flush'; r: number }
  | { k: 'pull'; r: number }
  | { k: 'compact' }
  | { k: 'restart' }
  | { k: 'redeliver'; u: number; len: number; whole: boolean }
  | { k: 'probe' };

const unit = fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true });
const replica = fc.integer({ min: 0, max: SITES.length - 1 });
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ k: fc.constant('insert' as const), r: replica, u: unit, ch: fc.integer({ min: 0, max: ALPHABET.length - 1 }), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant('delete' as const), r: replica, u: unit, n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 5, arbitrary: fc.record({ k: fc.constant('flush' as const), r: replica }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant('pull' as const), r: replica }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('compact' as const) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('restart' as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('redeliver' as const), u: unit, len: fc.integer({ min: 1, max: 6 }), whole: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('probe' as const) }) },
);

const keysOf = (ops: readonly Op[] | null): string[] | null => ops && ops.map((o) => `${o.site}${o.seq}`);

/** The oracle: no store code, just the facts. */
class Oracle {
  readonly accepted: Op[] = [];
  readonly seen = new Set<string>();
  floor: StateVector = {};

  accept(ops: readonly Op[]): void {
    for (const op of ops) {
      const key = `${op.site}#${op.seq}`;
      if (!this.seen.has(key)) {
        this.seen.add(key);
        this.accepted.push(op);
      }
    }
  }
  compact(sv: StateVector): void {
    for (const [s, n] of Object.entries(sv)) if (n > 0) this.floor[s] = Math.max(this.floor[s] ?? 0, n);
  }
  opsSince(sv: StateVector): Op[] | null {
    for (const [s, f] of Object.entries(this.floor)) if ((sv[s] ?? 0) < f) return null;
    return this.accepted.filter((op) => op.seq > (sv[op.site] ?? 0));
  }
}

/** Rebuild a document exactly like `rebuildRoomDoc` in the relay. */
function rebuild(store: Store): Doc {
  const snap = store.loadSnapshot(DOC_ID);
  const doc = snap ? Doc.fromSnapshot('server', snap) : new Doc('server');
  const tail = store.opsSince(DOC_ID, doc.stateVector());
  expect(tail, 'the log must always cover the gap above its own snapshot').not.toBeNull();
  doc.applyAll(tail!);
  expect(doc.pendingCount(), 'nothing may stay buffered after replay').toBe(0);
  return doc;
}

function runHistory(cmds: Cmd[]): void {
  const path = join(root, `h${fileNo++}`, 'docs.db');
  const mem = new InMemoryStore();
  let sql = new SqliteStore(path, { synchronous: 'NORMAL' });
  const oracle = new Oracle();
  const ref = new Doc('server'); // the relay's Doc: every accepted op, in arrival order
  const reps = SITES.map((s) => new Doc(s));
  const outbox: Op[][] = SITES.map(() => []);
  let lastSv: StateVector = {};

  const both = (fn: (s: Store) => void): void => {
    fn(mem);
    fn(sql);
  };

  /** Compare the three implementations on a handful of state vectors. `u` seeds the fabricated ones. */
  function compareAll(label: string, u = 0.5): void {
    const refSv = ref.stateVector();
    const probes: StateVector[] = [{}, refSv, lastSv, ...reps.map((d) => d.stateVector())];
    probes.push(Object.fromEntries(Object.entries(refSv).map(([s, n]) => [s, Math.floor(n * u)]))); // an arbitrary point inside history
    probes.push(Object.fromEntries(Object.entries(refSv).map(([s, n]) => [s, Math.floor(n * (1 - u))])));
    probes.push({ ...refSv, Z: 5 }); // a site the store has never heard of
    for (const sv of probes) {
      const want = oracle.opsSince(sv);
      const gotMem = mem.opsSince(DOC_ID, sv);
      const gotSql = sql.opsSince(DOC_ID, sv);
      // Either null (iff behind the floor) or EXACTLY the missing ops, in arrival order: nothing else is allowed.
      expect(keysOf(gotMem), `${label}: InMemory opsSince(${JSON.stringify(sv)})`).toEqual(keysOf(want));
      expect(keysOf(gotSql), `${label}: Sqlite opsSince(${JSON.stringify(sv)})`).toEqual(keysOf(want));
    }
    expect(mem.stateVector(DOC_ID), `${label}: InMemory stateVector`).toEqual(refSv);
    expect(sql.stateVector(DOC_ID), `${label}: Sqlite stateVector`).toEqual(refSv);
    expect(sql.loadSnapshot(DOC_ID), `${label}: snapshots differ between stores`).toEqual(mem.loadSnapshot(DOC_ID));
  }

  try {
    for (const [i, c] of cmds.entries()) {
      const label = `step ${i} ${JSON.stringify(c)}`;
      switch (c.k) {
        case 'insert': {
          const d = reps[c.r]!;
          outbox[c.r]!.push(...d.insertText(Math.floor(c.u * (d.length + 1)), ALPHABET[c.ch]!.repeat(c.n)));
          break;
        }
        case 'delete': {
          const d = reps[c.r]!;
          if (d.length === 0) break;
          const at = Math.floor(c.u * d.length);
          outbox[c.r]!.push(...d.deleteRange(at, Math.min(c.n, d.length - at)));
          break;
        }
        case 'flush': {
          const ops = outbox[c.r]!.splice(0);
          if (ops.length === 0) break;
          both((s) => s.appendOps(DOC_ID, ops));
          oracle.accept(ops);
          ref.applyAll(ops);
          expect(ref.pendingCount(), `${label}: arrival order must be causal`).toBe(0);
          break;
        }
        case 'pull': {
          const d = reps[c.r]!;
          const diff = sql.opsSince(DOC_ID, d.stateVector());
          if (diff) d.applyAll(diff);
          else d.mergeSnapshot(ref.toSnapshot()); // the relay's fallback for a client behind the floor
          break;
        }
        case 'compact': {
          const snap = ref.toSnapshot();
          both((s) => s.saveSnapshot(DOC_ID, snap));
          oracle.compact(snap.stateVector);
          lastSv = snap.stateVector;
          break;
        }
        case 'redeliver': {
          // Duplicate delivery of ALREADY-ACCEPTED ops (a lost ack made the client resend). Must be a no-op.
          if (oracle.accepted.length === 0) break;
          const from = Math.floor(c.u * oracle.accepted.length);
          const dup = c.whole ? oracle.accepted.slice() : oracle.accepted.slice(from, from + c.len);
          const before = JSON.stringify(sql.opsSince(DOC_ID, {}));
          both((s) => s.appendOps(DOC_ID, dup));
          expect(JSON.stringify(sql.opsSince(DOC_ID, {})), `${label}: redelivery changed the log`).toBe(before);
          break;
        }
        case 'restart': {
          const before = ref.toSnapshot();
          sql.close();
          sql = new SqliteStore(path, { synchronous: 'NORMAL' });
          const loaded = rebuild(sql);
          // Full state including tombstones, element order, clock and state vector.
          expect(loaded.toSnapshot(), `${label}: state changed across a restart`).toEqual(before);
          expect(loaded.sameStateAs(ref)).toBe(true);
          // ... and the in-memory store (which never restarts) rebuilds to the same thing.
          expect(rebuild(mem).toSnapshot()).toEqual(before);
          break;
        }
        case 'probe':
          break;
      }
      compareAll(label, 'u' in c ? c.u : 0.5);
    }

    // Quiesce: everyone sends and receives everything. All replicas, the server Doc, and a reload must agree.
    for (const box of outbox) {
      const ops = box.splice(0);
      if (ops.length > 0) {
        both((s) => s.appendOps(DOC_ID, ops));
        oracle.accept(ops);
        ref.applyAll(ops);
      }
    }
    for (const d of reps) {
      const diff = sql.opsSince(DOC_ID, d.stateVector());
      if (diff) d.applyAll(diff);
      else d.mergeSnapshot(ref.toSnapshot());
    }
    for (const d of reps) {
      expect(d.pendingCount()).toBe(0);
      expect(d.sameStateAs(ref), 'a replica diverged from the server Doc').toBe(true);
      expect(d.text()).toBe(ref.text());
    }
    sql.close();
    sql = new SqliteStore(path, { synchronous: 'NORMAL' });
    expect(rebuild(sql).toSnapshot()).toEqual(ref.toSnapshot());
    compareAll('final');
  } finally {
    sql.close();
  }
}

describe('store property tests (InMemory vs SQLite vs oracle)', () => {
  it('random histories with random compaction points and restarts: reload == pre-restart state, opsSince is null or exactly the missing ops', () => {
    fc.assert(fc.property(fc.array(cmdArb, { minLength: 1, maxLength: 70 }), (cmds) => runHistory(cmds)), { numRuns: 150 });
  });

  it('compaction-heavy: a snapshot after almost every step, restarts in between', () => {
    const heavy = fc.array(
      fc.oneof(
        { weight: 6, arbitrary: cmdArb },
        { weight: 5, arbitrary: fc.constant<Cmd>({ k: 'compact' }) },
        { weight: 3, arbitrary: fc.constant<Cmd>({ k: 'restart' }) },
      ),
      { minLength: 5, maxLength: 80 },
    );
    fc.assert(fc.property(heavy, (cmds) => runHistory(cmds)), { numRuns: 100 });
  });

  it('long offline stretches: replicas pile up unflushed ops, then everything arrives at once', () => {
    const edits = fc.array(fc.oneof(
      { weight: 5, arbitrary: fc.record({ k: fc.constant('insert' as const), r: replica, u: unit, ch: fc.integer({ min: 0, max: ALPHABET.length - 1 }), n: fc.integer({ min: 1, max: 3 }) }) },
      { weight: 2, arbitrary: fc.record({ k: fc.constant('delete' as const), r: replica, u: unit, n: fc.integer({ min: 1, max: 3 }) }) },
    ), { minLength: 5, maxLength: 40 });
    const tail = fc.array(fc.oneof(
      fc.record({ k: fc.constant('flush' as const), r: replica }),
      fc.record({ k: fc.constant('pull' as const), r: replica }),
      fc.constant<Cmd>({ k: 'compact' }),
      fc.constant<Cmd>({ k: 'restart' }),
    ), { minLength: 1, maxLength: 20 });
    fc.assert(fc.property(edits, tail, (e, t) => runHistory([...e, ...t])), { numRuns: 100 });
  });
});

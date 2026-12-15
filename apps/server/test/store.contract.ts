/**
 * The Store contract, as an executable suite. It is run against EVERY implementation
 * (store.memory.test.ts, store.sqlite.test.ts). Any behavioural difference between two
 * stores is a bug in one of them; this file is where that gets caught.
 *
 * It is a plain function (not a *.test.ts file) so vitest does not run it on its own.
 */
import { describe, expect, it } from 'vitest';
import { Doc, type DeleteOp, type InsertOp, type Op, type Snapshot } from '@docs-lite/crdt';
import { encodeOp, StoreError, type Store } from '../src/store.js';

/** Two independent sites' histories. Each site's ops are causal and seq-contiguous from 1. */
export interface Fixture {
  /** site "a": 3 inserts "abc" (seq 1-3) then deletes "b" (seq 4), then inserts "d" (seq 5). */
  a: Op[];
  /** site "b": 2 inserts "zz" (seq 1-2). Concurrent with all of `a`. */
  b: Op[];
}

export function fixture(): Fixture {
  const a = new Doc('a');
  const ops: Op[] = [...a.insertText(0, 'abc'), ...a.deleteRange(1, 1), ...a.insertText(2, 'd')];
  const b = new Doc('b');
  return { a: ops, b: b.insertText(0, 'zz') };
}

/** Snapshot of a replica that has applied exactly `ops` (which must be causally ordered). */
export function snapshotOf(ops: readonly Op[]): Snapshot {
  const d = new Doc('snapshotter');
  d.applyAll(ops);
  if (d.pendingCount() !== 0) throw new Error('fixture ops are not causally ordered');
  return d.toSnapshot();
}

function keys(ops: readonly Op[] | null): string[] | null {
  return ops && ops.map((o) => `${o.site}${o.seq}`);
}

export function storeContract(name: string, make: () => Store | Promise<Store>): void {
  async function fresh(): Promise<Store> {
    return make();
  }

  describe(`Store contract: ${name}`, () => {
    describe('empty / unknown document', () => {
      it('has an empty state vector, no snapshot, and nothing to send', async () => {
        const s = await fresh();
        expect(s.stateVector('nope')).toEqual({});
        expect(s.loadSnapshot('nope')).toBeNull();
        expect(s.opsSince('nope', {})).toEqual([]);
        s.close?.();
      });
    });

    describe('appendOps', () => {
      it('stores ops and advances the state vector per site', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        s.appendOps('d', f.b);
        expect(s.stateVector('d')).toEqual({ a: 5, b: 2 });
        s.close?.();
      });

      it('is idempotent: re-appending the same ops changes nothing', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const before = keys(s.opsSince('d', {}));
        s.appendOps('d', f.a);
        s.appendOps('d', f.a.slice(1, 3));
        expect(keys(s.opsSince('d', {}))).toEqual(before);
        expect(s.stateVector('d')).toEqual({ a: 5 });
        s.close?.();
      });

      it('is idempotent inside one batch (duplicates are dropped, order is kept)', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', [f.a[0]!, f.a[0]!, f.a[1]!, f.a[0]!, f.a[2]!]);
        expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2', 'a3']);
        s.close?.();
      });

      it('throws on a gap and stores NOTHING from that batch', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 2));
        // a3 is valid, a5 skips a4: the whole batch must be rejected, including a3.
        expect(() => s.appendOps('d', [f.a[2]!, f.a[4]!])).toThrowError(StoreError);
        try {
          s.appendOps('d', [f.a[2]!, f.a[4]!]);
        } catch (e) {
          expect((e as StoreError).code).toBe('gap');
        }
        expect(s.stateVector('d')).toEqual({ a: 2 });
        expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2']);
        s.close?.();
      });

      it('throws on a first op that is not seq 1 (gap from zero)', async () => {
        const s = await fresh();
        const f = fixture();
        expect(() => s.appendOps('d', [f.a[1]!])).toThrowError(/gap/);
        expect(s.stateVector('d')).toEqual({});
        s.close?.();
      });

      it('throws on a CONFLICTING duplicate and stores nothing from that batch', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 2));
        const evil = { ...(f.a[1] as InsertOp), value: 'X' } as Op; // same (a, 2), different content
        const fresh3 = f.a[2]!;
        let code: string | undefined;
        try {
          s.appendOps('d', [fresh3, evil]);
        } catch (e) {
          expect(e).toBeInstanceOf(StoreError);
          code = (e as StoreError).code;
        }
        expect(code).toBe('conflict');
        expect(s.stateVector('d')).toEqual({ a: 2 });
        expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2']);
        // The stored op is still the original one.
        expect(encodeOp(s.opsSince('d', {})![1]!)).toBe(encodeOp(f.a[1]!));
        s.close?.();
      });

      it('a conflict inside a single batch (same seq twice, different content) is also rejected', async () => {
        const s = await fresh();
        const f = fixture();
        const evil = { ...(f.a[0] as InsertOp), value: 'X' } as Op;
        expect(() => s.appendOps('d', [f.a[0]!, evil])).toThrowError(/conflict/);
        expect(s.stateVector('d')).toEqual({});
        s.close?.();
      });

      it('keeps documents isolated from each other', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('one', f.a);
        s.appendOps('two', f.b);
        expect(s.stateVector('one')).toEqual({ a: 5 });
        expect(s.stateVector('two')).toEqual({ b: 2 });
        expect(keys(s.opsSince('two', {}))).toEqual(['b1', 'b2']);
        s.close?.();
      });

      it('accepts delete ops and round-trips both op kinds byte-for-byte', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const back = s.opsSince('d', {})!;
        expect(back.map(encodeOp)).toEqual(f.a.map(encodeOp));
        expect(back.filter((o): o is DeleteOp => o.type === 'delete')).toHaveLength(1);
        s.close?.();
      });
    });

    describe('opsSince', () => {
      it('returns everything for an empty state vector, in append order', async () => {
        const s = await fresh();
        const f = fixture();
        // Interleave the two sites; the append order is what must come back.
        s.appendOps('d', [f.a[0]!, f.a[1]!]);
        s.appendOps('d', [f.b[0]!]);
        s.appendOps('d', [f.a[2]!, f.a[3]!]);
        s.appendOps('d', [f.b[1]!, f.a[4]!]);
        expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2', 'b1', 'a3', 'a4', 'b2', 'a5']);
        s.close?.();
      });

      it('returns EXACTLY the ops the caller is missing', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', [f.a[0]!, f.a[1]!, f.b[0]!, f.a[2]!, f.a[3]!, f.b[1]!, f.a[4]!]);
        expect(keys(s.opsSince('d', { a: 2 }))).toEqual(['b1', 'a3', 'a4', 'b2', 'a5']);
        expect(keys(s.opsSince('d', { a: 5, b: 1 }))).toEqual(['b2']);
        expect(keys(s.opsSince('d', { a: 5, b: 2 }))).toEqual([]);
        expect(keys(s.opsSince('d', { b: 2 }))).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
        s.close?.();
      });

      it('treats a state vector that is AHEAD of the store as "nothing missing" for that site', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 2));
        expect(keys(s.opsSince('d', { a: 99 }))).toEqual([]);
        s.close?.();
      });

      it('ignores sites it has never heard of', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 2));
        expect(keys(s.opsSince('d', { stranger: 7 }))).toEqual(['a1', 'a2']);
        s.close?.();
      });
    });

    describe('snapshots and compaction', () => {
      it('round-trips a snapshot, tombstones included', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        s.appendOps('d', f.b);
        const snap = snapshotOf([...f.a, ...f.b]);
        expect(snap.nodes.some((n) => n.deleted)).toBe(true); // the fixture really has a tombstone
        s.saveSnapshot('d', snap);
        expect(s.loadSnapshot('d')).toEqual(snap);
        const restored = Doc.fromSnapshot('srv', s.loadSnapshot('d')!);
        expect(restored.text()).toBe(snapshotText(snap));
        expect(restored.toSnapshot()).toEqual(snap);
        s.close?.();
      });

      it('loadSnapshot returns a private copy', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const snap = snapshotOf(f.a);
        s.saveSnapshot('d', snap);
        const copy = s.loadSnapshot('d')!;
        copy.nodes.length = 0;
        copy.stateVector['a'] = 0;
        expect(s.loadSnapshot('d')).toEqual(snap);
        s.close?.();
      });

      it('saveSnapshot copies its argument (later mutation does not leak in)', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const snap = snapshotOf(f.a);
        const pristine = structuredClone(snap);
        s.saveSnapshot('d', snap);
        snap.nodes.length = 0;
        expect(s.loadSnapshot('d')).toEqual(pristine);
        s.close?.();
      });

      it('compacts: the covered ops are gone and a caller behind the floor gets null', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', [...f.a, ...f.b]);
        s.saveSnapshot('d', snapshotOf([...f.a.slice(0, 3), ...f.b]));
        expect(s.opsSince('d', {})).toBeNull();
        expect(s.opsSince('d', { a: 2, b: 2 })).toBeNull(); // behind a's floor (3)
        expect(s.opsSince('d', { a: 3 })).toBeNull(); // behind b's floor (2)
        s.close?.();
      });

      it('after compaction a caller AT the floor gets exactly the later ops, not a snapshot', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', [...f.a, ...f.b]);
        s.saveSnapshot('d', snapshotOf([...f.a.slice(0, 3), ...f.b]));
        expect(keys(s.opsSince('d', { a: 3, b: 2 }))).toEqual(['a4', 'a5']);
        expect(keys(s.opsSince('d', { a: 4, b: 2 }))).toEqual(['a5']);
        expect(keys(s.opsSince('d', { a: 5, b: 2 }))).toEqual([]);
        s.close?.();
      });

      it('the floor is PER SITE: a site the snapshot does not cover keeps its log', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', [...f.a, ...f.b]);
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3))); // covers a1..a3, nothing of b
        expect(keys(s.opsSince('d', { a: 3 }))).toEqual(['a4', 'a5', 'b1', 'b2']);
        expect(s.opsSince('d', { a: 2 })).toBeNull();
        s.close?.();
      });

      it('compaction does not change the state vector, and appending continues seamlessly', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 4));
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 4)));
        expect(s.stateVector('d')).toEqual({ a: 4 });
        s.appendOps('d', [f.a[4]!]);
        expect(s.stateVector('d')).toEqual({ a: 5 });
        expect(keys(s.opsSince('d', { a: 4 }))).toEqual(['a5']);
        s.close?.();
      });

      it('a gap is still detected after compaction (the floor counts as "stored")', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 3));
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)));
        expect(() => s.appendOps('d', [f.a[4]!])).toThrowError(/gap/);
        s.close?.();
      });

      it('ops already compacted away are skipped silently when re-sent (late duplicates)', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 3));
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)));
        s.appendOps('d', f.a.slice(0, 3));
        expect(s.stateVector('d')).toEqual({ a: 3 });
        expect(keys(s.opsSince('d', { a: 3 }))).toEqual([]);
        s.close?.();
      });

      it('a second snapshot compacts further and advances the floor', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 2)));
        expect(keys(s.opsSince('d', { a: 2 }))).toEqual(['a3', 'a4', 'a5']);
        s.saveSnapshot('d', snapshotOf(f.a.slice(0, 4)));
        expect(s.opsSince('d', { a: 2 })).toBeNull();
        expect(keys(s.opsSince('d', { a: 4 }))).toEqual(['a5']);
        expect(s.loadSnapshot('d')).toEqual(snapshotOf(f.a.slice(0, 4)));
        s.close?.();
      });

      it('re-saving the same snapshot is a no-op', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const snap = snapshotOf(f.a.slice(0, 3));
        s.saveSnapshot('d', snap);
        s.saveSnapshot('d', snap);
        expect(keys(s.opsSince('d', { a: 3 }))).toEqual(['a4', 'a5']);
        expect(s.loadSnapshot('d')).toEqual(snap);
        s.close?.();
      });

      it('REFUSES a snapshot that is ahead of the log, and changes nothing', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a.slice(0, 2));
        let code: string | undefined;
        try {
          s.saveSnapshot('d', snapshotOf(f.a)); // claims a1..a5, the store only has a1..a2
        } catch (e) {
          expect(e).toBeInstanceOf(StoreError);
          code = (e as StoreError).code;
        }
        expect(code).toBe('snapshot');
        expect(s.loadSnapshot('d')).toBeNull();
        expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2']); // nothing was compacted
        s.close?.();
      });

      it('REFUSES a snapshot older than the compaction floor, and changes nothing', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('d', f.a);
        const newer = snapshotOf(f.a.slice(0, 4));
        s.saveSnapshot('d', newer);
        let code: string | undefined;
        try {
          s.saveSnapshot('d', snapshotOf(f.a.slice(0, 2)));
        } catch (e) {
          expect(e).toBeInstanceOf(StoreError);
          code = (e as StoreError).code;
        }
        expect(code).toBe('snapshot');
        expect(s.loadSnapshot('d')).toEqual(newer);
        expect(keys(s.opsSince('d', { a: 4 }))).toEqual(['a5']);
        s.close?.();
      });

      it('snapshots of different documents do not interfere', async () => {
        const s = await fresh();
        const f = fixture();
        s.appendOps('one', f.a);
        s.appendOps('two', f.a);
        s.saveSnapshot('one', snapshotOf(f.a));
        expect(s.loadSnapshot('two')).toBeNull();
        expect(keys(s.opsSince('two', {}))).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
        expect(s.opsSince('one', {})).toBeNull();
        s.close?.();
      });
    });
  });
}

function snapshotText(snap: Snapshot): string {
  return snap.nodes
    .filter((n) => !n.deleted)
    .map((n) => n.value)
    .join('');
}

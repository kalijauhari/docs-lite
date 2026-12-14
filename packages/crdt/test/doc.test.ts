import { describe, expect, it } from 'vitest';
import { Doc, HEAD, compareIds, type InsertOp, type Op } from '../src/index.js';
import { deliver, makeReplicas } from './helpers.js';

describe('local editing', () => {
  it('inserts and reads text', () => {
    const d = new Doc('A');
    d.insertText(0, 'hello');
    expect(d.text()).toBe('hello');
    d.insertAt(5, '!');
    d.insertAt(0, '>');
    expect(d.text()).toBe('>hello!');
    expect(d.length).toBe(7);
  });

  it('deletes by index and keeps tombstones', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcd');
    d.deleteAt(1);
    expect(d.text()).toBe('acd');
    expect(d.length).toBe(3);
    expect(d.totalElements).toBe(4);
    d.deleteRange(0, 2);
    expect(d.text()).toBe('d');
  });

  it('rejects out-of-range indexes and invalid values', () => {
    const d = new Doc('A');
    expect(() => d.insertAt(1, 'x')).toThrow(RangeError);
    expect(() => d.insertAt(-1, 'x')).toThrow(RangeError);
    expect(() => d.insertAt(0, 'xy')).toThrow(RangeError);
    expect(() => d.insertAt(0, '')).toThrow(RangeError);
    expect(() => d.insertAt(0, '\ud83d')).toThrow(RangeError); // lone surrogate
    expect(() => d.deleteAt(0)).toThrow(RangeError);
    expect(() => new Doc('')).toThrow(RangeError);
  });

  it('rejects site ids that would alias Object.prototype members in a state vector', () => {
    for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(() => new Doc(bad)).toThrow(RangeError);
    }
    const d = new Doc('A');
    const op = d.insertAt(0, 'x');
    expect(() => new Doc('B').apply({ ...op, site: 'constructor', id: { site: 'constructor', counter: 1 } })).toThrow(RangeError);
  });
  it('numbers every op (inserts and deletes) contiguously from 1 per site', () => {
    const d = new Doc('A');
    const ops: Op[] = [...d.insertText(0, 'abc'), d.deleteAt(0), ...d.insertText(0, 'z')];
    expect(ops.map((o) => o.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(d.stateVector()).toEqual({ A: 5 });
  });

  it('element ids use Lamport counters that jump on receipt (not contiguous per site)', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const ops = a.insertText(0, 'xyz'); // counters 1,2,3
    deliver(b, ops);
    const bop = b.insertAt(3, 'q') as InsertOp;
    expect(bop.id.counter).toBe(4); // jumped past A's 3
    expect(bop.seq).toBe(1); // but its per-site seq is still contiguous from 1
  });
});

describe('unicode', () => {
  it('treats an emoji as ONE element (code point), not two UTF-16 units', () => {
    const d = new Doc('A');
    d.insertText(0, 'a😀b');
    expect(d.length).toBe(3);
    expect(d.text()).toBe('a😀b');
    d.deleteAt(1);
    expect(d.text()).toBe('ab'); // no half-emoji left behind
    expect(d.totalElements).toBe(3);
  });

  it('keeps emoji intact across replicas and concurrent edits', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const opsA = a.insertText(0, '👨‍👩‍👧x'); // ZWJ sequence = several code points, each its own element
    deliver(b, opsA);
    const opsB = b.insertAt(0, '🎉');
    deliver(a, [opsB]);
    expect(a.text()).toBe(b.text());
    expect(Array.from(a.text())).toContain('🎉');
  });
});

describe('concurrent insert ordering', () => {
  it('orders concurrent inserts at the same position by (counter, site), higher first', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const oa = a.insertAt(0, 'a');
    const ob = b.insertAt(0, 'b');
    expect(oa.id.counter).toBe(ob.id.counter); // same counter -> site breaks the tie
    expect(compareIds(ob.id, oa.id)).toBeGreaterThan(0); // siteB > siteA
    deliver(a, [ob]);
    deliver(b, [oa]);
    expect(a.text()).toBe('ba');
    expect(b.text()).toBe('ba');
  });

  it('higher Lamport counter wins regardless of site id', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const base = a.insertText(0, 'xy'); // counters 1,2
    deliver(b, base);
    const oa = a.insertAt(2, 'A'); // after y, counter 3
    // b advances its clock further with extra edits, then inserts at the same spot
    b.insertAt(0, '1');
    b.deleteAt(0);
    const ob = b.insertAt(2, 'B'); // after y, counter 4 (> oa's 3)
    expect(ob.id.counter).toBeGreaterThan(oa.id.counter);
    deliver(a, [...b.opsSince({ siteA: 2 })!]);
    deliver(b, [oa]);
    expect(a.text()).toBe(b.text());
    expect(a.text()).toBe('xyBA'); // higher counter placed first
  });

  it('a later insert after an earlier concurrent one keeps its causal subtree contiguous', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const a1 = a.insertText(0, 'AA'); // A types "AA"
    const b1 = b.insertText(0, 'BB'); // B concurrently types "BB"
    deliver(a, b1);
    deliver(b, a1);
    expect(a.text()).toBe('BBAA'); // forward typing does not interleave
    expect(b.text()).toBe('BBAA');
  });

  it('delete of a concurrently-inserted-after element does not affect it', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const base = a.insertText(0, 'ab');
    deliver(b, base);
    const del = a.deleteAt(0); // A deletes 'a'
    const ins = b.insertAt(1, 'X'); // B inserts after 'a' concurrently
    deliver(a, [ins]);
    deliver(b, [del]);
    expect(a.text()).toBe('Xb');
    expect(b.text()).toBe('Xb');
  });
});

describe('causal delivery buffering', () => {
  it('buffers an insert until its origin arrives', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const [o1, o2, o3] = a.insertText(0, 'abc') as [Op, Op, Op];
    expect(b.apply(o3)).toEqual([]);
    expect(b.apply(o2)).toEqual([]);
    expect(b.pendingCount()).toBe(2);
    expect(b.text()).toBe('');
    const applied = b.apply(o1);
    expect(applied).toEqual([o1, o2, o3]); // reports everything it unblocked, in causal order
    expect(b.text()).toBe('abc');
    expect(b.pendingCount()).toBe(0);
  });

  it('buffers a delete that arrives before the insert it targets', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const ins = a.insertAt(0, 'x');
    deliver(b, [ins]);
    const del = b.deleteAt(0);
    const c = new Doc('C');
    expect(c.apply(del)).toEqual([]); // target unknown to C
    expect(c.pendingCount()).toBe(1);
    c.apply(ins);
    expect(c.text()).toBe(''); // insert then delete both applied
    expect(c.pendingCount()).toBe(0);
  });

  it('buffers an op whose origin is from a THIRD site (cross-site dependency)', () => {
    const [a, b, c] = makeReplicas(3) as [Doc, Doc, Doc];
    const oa = a.insertAt(0, 'a');
    deliver(b, [oa]);
    const ob = b.insertAt(1, 'b'); // depends on a's element
    expect(c.apply(ob)).toEqual([]);
    expect(c.text()).toBe('');
    c.apply(oa);
    expect(c.text()).toBe('ab');
  });

  it('holds back an op with a per-site seq gap even if its dependency exists', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const [o1, , o3] = [a.insertAt(0, 'x'), a.deleteAt(0), a.insertAt(0, 'y')] as [Op, Op, Op];
    b.apply(o1);
    b.apply(o3); // origin is HEAD (met) but seq 2 is missing
    expect(b.text()).toBe('x');
    expect(b.pendingCount()).toBe(1);
  });

  it('drops duplicates silently', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const ops = a.insertText(0, 'hi');
    deliver(b, ops);
    expect(b.apply(ops[0]!)).toEqual([]);
    deliver(b, ops);
    expect(b.text()).toBe('hi');
    expect(b.totalElements).toBe(2);
  });

  it('rejects structurally invalid ops without corrupting state', () => {
    const b = new Doc('B');
    const bad: InsertOp = {
      type: 'insert',
      site: 'A',
      seq: 1,
      id: { site: 'A', counter: 1 },
      origin: { site: 'A', counter: 1 }, // not older than itself
      value: 'x',
    };
    expect(() => b.apply(bad)).toThrow(RangeError);
    expect(() => b.apply({ ...bad, id: { site: 'Z', counter: 2 } })).toThrow(RangeError);
    expect(() => b.apply({ ...bad, seq: 0 })).toThrow(RangeError);
    expect(b.pendingCount()).toBe(0);
    expect(b.text()).toBe('');
  });
});

describe('cursor anchoring (anchor X = "immediately AFTER element X"; HEAD = start)', () => {
  it('position 0 anchors to HEAD and resolves to 0 on any document', () => {
    const d = new Doc('A');
    expect(d.anchorAt(0)).toEqual(HEAD);
    d.insertText(0, 'abc');
    expect(d.resolveAnchor(HEAD)).toBe(0);
  });

  it('anchors to the element before the position and resolves back to it', () => {
    const d = new Doc('A');
    d.insertText(0, 'abc');
    for (let pos = 0; pos <= 3; pos++) expect(d.resolveAnchor(d.anchorAt(pos))).toBe(pos);
    expect(d.anchorAt(2)).toEqual(d.idAtIndex(1));
  });

  it('follows its element when remote text is inserted BEFORE it', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    const anchor = b.anchorAt(2); // after 'b'
    deliver(b, [a.insertAt(0, 'X'), a.insertAt(0, 'Y')]);
    expect(b.text()).toBe('YXabc');
    expect(b.resolveAnchor(anchor)).toBe(4); // still right after 'b'
  });

  it('is unaffected by remote text inserted AFTER its element', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    const anchor = b.anchorAt(1); // after 'a'
    deliver(b, [a.insertAt(3, 'Z')]);
    expect(b.resolveAnchor(anchor)).toBe(1);
  });

  it('a HEAD anchor stays at the start when remote text is inserted at the start', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    deliver(b, [a.insertAt(0, 'Q')]);
    expect(b.resolveAnchor(HEAD)).toBe(0);
  });

  it('tombstoned anchor resolves to the nearest surviving predecessor', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcde');
    const anchor = d.anchorAt(3); // after 'c'
    d.deleteAt(2); // delete 'c' itself
    expect(d.text()).toBe('abde');
    expect(d.resolveAnchor(anchor)).toBe(2); // just after 'b'
  });

  it('resolves through a run of tombstones to the last survivor before them', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcde');
    const anchor = d.anchorAt(4); // after 'd'
    d.deleteRange(1, 3); // delete b, c, d
    expect(d.text()).toBe('ae');
    expect(d.resolveAnchor(anchor)).toBe(1); // after 'a'
  });

  it('tombstoned first element resolves to position 0', () => {
    const d = new Doc('A');
    d.insertText(0, 'abc');
    const anchor = d.anchorAt(1); // after 'a'
    d.deleteAt(0);
    expect(d.resolveAnchor(anchor)).toBe(0);
  });

  it('a deletion arriving remotely moves the anchor the same way', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    const anchor = b.anchorAt(2); // after 'b'
    deliver(b, [a.deleteAt(1)]); // A deletes 'b'
    expect(b.text()).toBe('ac');
    expect(b.resolveAnchor(anchor)).toBe(1);
  });

  it('returns null for an anchor whose element has not been delivered yet', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    a.insertText(0, 'abc');
    expect(b.resolveAnchor(a.anchorAt(2))).toBeNull();
  });

  it('rejects out-of-range positions', () => {
    const d = new Doc('A');
    expect(() => d.anchorAt(1)).toThrow(RangeError);
    expect(() => d.anchorAt(-1)).toThrow(RangeError);
  });
});

describe('snapshots', () => {
  it('round-trips through JSON including tombstones', () => {
    const d = new Doc('A');
    d.insertText(0, 'hello');
    d.deleteRange(1, 2);
    const snap = JSON.parse(JSON.stringify(d.toSnapshot()));
    expect(snap.nodes).toHaveLength(5); // tombstones are included
    expect(snap.nodes.filter((n: { deleted: boolean }) => n.deleted)).toHaveLength(2);
    const copy = Doc.fromSnapshot('B', snap);
    expect(copy.text()).toBe(d.text());
    expect(copy.stateVector()).toEqual(d.stateVector());
    expect(copy.totalElements).toBe(5);
  });

  it('a restored replica accepts later ops that reference tombstoned elements', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    const insAfterB = b.insertAt(2, 'X'); // after 'b'
    a.deleteAt(1); // A tombstones 'b'
    const restored = Doc.fromSnapshot('C', a.toSnapshot());
    restored.apply(insAfterB); // origin 'b' is a tombstone in the snapshot
    expect(restored.text()).toBe('aXc');
  });

  it('merging a snapshot is idempotent and reports unblocked buffered ops', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const ops = a.insertText(0, 'abc');
    b.apply(ops[2]!); // buffered, waiting on ops 1 and 2
    expect(b.pendingCount()).toBe(1);
    b.mergeSnapshot(a.toSnapshot());
    expect(b.text()).toBe('abc');
    expect(b.pendingCount()).toBe(0);
    const before = b.toSnapshot();
    b.mergeSnapshot(a.toSnapshot());
    expect(b.toSnapshot()).toEqual(before);
  });

  it('merge ORs tombstones and unions divergent state', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    deliver(b, a.insertText(0, 'abc'));
    a.deleteAt(0);
    b.insertAt(3, 'Z');
    b.mergeSnapshot(a.toSnapshot());
    a.mergeSnapshot(b.toSnapshot());
    expect(a.text()).toBe('bcZ');
    expect(b.text()).toBe('bcZ');
    expect(a.stateVector()).toEqual(b.stateVector());
  });

  it('opsSince returns exactly the missing ops, in causal order', () => {
    const [a, b] = makeReplicas(2) as [Doc, Doc];
    const first = a.insertText(0, 'ab');
    deliver(b, first);
    const later = [a.insertAt(2, 'c'), a.deleteAt(0)];
    expect(a.opsSince(b.stateVector())).toEqual(later);
    expect(a.opsSince(a.stateVector())).toEqual([]);
    expect(a.opsSince({})).toHaveLength(4);
  });

  it('opsSince returns null when this replica no longer has the history (snapshot-built)', () => {
    const a = new Doc('A');
    a.insertText(0, 'abc');
    const restored = Doc.fromSnapshot('S', a.toSnapshot());
    const next = a.insertAt(3, 'd');
    restored.apply(next);
    expect(restored.opsSince({})).toBeNull(); // can't serve a client with no history
    expect(restored.opsSince({ A: 3 })).toEqual([next]); // but can serve one holding the snapshot's prefix
  });
});

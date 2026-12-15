import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Doc, HEAD, type Op } from '@docs-lite/crdt';
import type { PeerInfo, ServerPresenceMessage } from '@docs-lite/protocol';
import {
  EMPTY_PEERS,
  applyPresenceMessage,
  labelPlacement,
  mergeLineRects,
  removePeer,
  resolveCursor,
  resolvePeers,
  toUtf16,
} from '../src/presence.js';

const FAMILY = '👨‍👩‍👧'; // 5 code points (3 emoji + 2 ZWJ), 8 UTF-16 units
const FLAG = '🇯🇵'; // 2 code points, 4 UTF-16 units

/** What a remote peer would put on the wire for a selection over `doc` (code points). */
function peer(doc: Doc, site: string, anchorPos: number, headPos: number): PeerInfo {
  return { site, name: site, color: '#1c7ed6', cursor: { anchor: doc.anchorAt(anchorPos), head: doc.anchorAt(headPos) } };
}

function docWith(text: string, site = 'A'): Doc {
  const d = new Doc(site);
  d.insertText(0, text);
  return d;
}

const range = (doc: Doc, p: PeerInfo) => resolvePeers(doc, [p]).get(p.site);

describe('resolvePeers: shapes', () => {
  it('resolves a caret (anchor == head) to a collapsed range', () => {
    const d = docWith('hello');
    expect(range(d, peer(d, 'P', 3, 3))).toEqual({ start: 3, end: 3, direction: 'none', head: 3 });
  });

  it('resolves a forward selection', () => {
    const d = docWith('hello');
    expect(range(d, peer(d, 'P', 1, 4))).toEqual({ start: 1, end: 4, direction: 'forward', head: 4 });
  });

  it('resolves a reversed (backward) selection: start < end, head on the start', () => {
    const d = docWith('hello');
    expect(range(d, peer(d, 'P', 4, 1))).toEqual({ start: 1, end: 4, direction: 'backward', head: 1 });
  });

  it('HEAD is the start of the document, for caret and selection', () => {
    const d = docWith('hello');
    expect(range(d, peer(d, 'P', 0, 0))).toEqual({ start: 0, end: 0, direction: 'none', head: 0 });
    expect(range(d, peer(d, 'P', 0, 5))).toEqual({ start: 0, end: 5, direction: 'forward', head: 5 });
    const p: PeerInfo = { site: 'P', name: 'P', color: '#000000', cursor: { anchor: HEAD, head: HEAD } };
    expect(range(d, p)).toMatchObject({ start: 0, end: 0 });
  });

  it('resolves everything to 0 in an empty document', () => {
    const d = new Doc('A');
    const p: PeerInfo = { site: 'P', name: 'P', color: '#000000', cursor: { anchor: HEAD, head: HEAD } };
    expect(range(d, p)).toEqual({ start: 0, end: 0, direction: 'none', head: 0 });
  });

  it('peers without a cursor are absent from the result; one entry per peer with a cursor', () => {
    const d = docWith('abc');
    const withCursor = peer(d, 'P', 1, 1);
    const without: PeerInfo = { site: 'Q', name: 'Q', color: '#000000', cursor: null };
    const out = resolvePeers(d, [withCursor, without]);
    expect([...out.keys()]).toEqual(['P']);
  });
});

describe('resolvePeers: remote edits move the cursor, because the anchor is an element id', () => {
  it('text inserted BEFORE the cursor shifts the resolved index', () => {
    const d = docWith('hello');
    const p = peer(d, 'P', 3, 3); // between "hel" and "lo"
    expect(range(d, p)).toMatchObject({ start: 3 });
    d.insertText(0, '>>>'); // a remote edit before it
    expect(range(d, p)).toMatchObject({ start: 6, end: 6 });
    expect(d.text().slice(0, 6)).toBe('>>>hel');
  });

  it('text inserted AFTER the cursor leaves it alone', () => {
    const d = docWith('hello');
    const p = peer(d, 'P', 2, 2);
    d.insertText(5, '!!!');
    expect(range(d, p)).toMatchObject({ start: 2, end: 2 });
  });

  it('a selection grows when text is inserted inside it, and shifts when inserted before it', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 2, 4); // "cd"
    d.insertText(3, 'XY'); // inside
    expect(range(d, p)).toMatchObject({ start: 2, end: 6 });
    d.insertText(0, '--');
    expect(range(d, p)).toMatchObject({ start: 4, end: 8 });
  });
});

describe('resolvePeers: tombstoned anchors resolve to the nearest surviving predecessor', () => {
  it('a caret whose element was deleted falls back to just after its surviving predecessor', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 4, 4); // after "d"
    d.deleteRange(3, 1); // delete "d" itself
    expect(d.text()).toBe('abcef');
    expect(range(d, p)).toMatchObject({ start: 3, end: 3 }); // after "c", not after "e", not 0
  });

  it('deleting a run under the cursor falls back to the survivor BEFORE the run, not the one after', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 4, 4);
    d.deleteRange(1, 4); // "bcde" gone, "a" and "f" remain
    expect(d.text()).toBe('af');
    expect(range(d, p)).toMatchObject({ start: 1, end: 1 });
  });

  it('a cursor whose predecessors are ALL deleted falls back to the start of the document', () => {
    const d = docWith('abc');
    const p = peer(d, 'P', 2, 2);
    d.deleteRange(0, 3);
    expect(range(d, p)).toMatchObject({ start: 0, end: 0 });
  });

  it('a selection whose endpoints both collapse renders as a caret', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 2, 5); // "cde"
    d.deleteRange(2, 3); // the whole selected text is deleted
    expect(range(d, p)).toEqual({ start: 2, end: 2, direction: 'none', head: 2 });
  });

  it('a selection that only partly collapses shrinks to the survivors', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 1, 5); // "bcde"
    d.deleteRange(3, 2); // delete "de": end anchor (after "e") falls back after "c"
    expect(d.text()).toBe('abcf');
    expect(range(d, p)).toMatchObject({ start: 1, end: 3, direction: 'forward' });
  });

  it('a reversed selection that collapses is a caret too (direction does not survive)', () => {
    const d = docWith('abcdef');
    const p = peer(d, 'P', 5, 2);
    d.deleteRange(2, 3);
    expect(range(d, p)).toEqual({ start: 2, end: 2, direction: 'none', head: 2 });
  });
});

describe('resolvePeers: undelivered anchors hide the cursor (never snap)', () => {
  /** Author A types; B has NOT received it yet. */
  function setup() {
    const a = new Doc('A');
    const ops: Op[] = a.insertText(0, 'hello');
    const b = new Doc('B');
    return { a, b, ops };
  }

  it('is null while the anchor element has not arrived, then resolves the moment it does', () => {
    const { a, b, ops } = setup();
    const p = peer(a, 'A', 3, 3);
    expect(range(b, p)).toBeNull();
    b.applyAll(ops.slice(0, 2)); // only "he": element 3 ("l") is still missing
    expect(range(b, p)).toBeNull();
    b.applyAll(ops.slice(2));
    expect(range(b, p)).toEqual({ start: 3, end: 3, direction: 'none', head: 3 });
  });

  it('does NOT snap to 0 or to the end of the document while hidden', () => {
    const { a, b } = setup();
    b.insertText(0, 'unrelated local text');
    const out = resolvePeers(b, [peer(a, 'A', 3, 3)]);
    expect(out.has('A')).toBe(true);
    expect(out.get('A')).toBeNull();
  });

  it('a selection with only ONE delivered endpoint is hidden entirely', () => {
    const { a, b, ops } = setup();
    b.applyAll(ops.slice(0, 2)); // anchor after "e" (pos 2) delivered, head after "o" (pos 5) is not
    const p = peer(a, 'A', 2, 5);
    expect(range(b, p)).toBeNull();
    expect(resolveCursor(b, p.cursor!.head, p.cursor!.anchor)).toBeNull(); // either argument order
    b.applyAll(ops.slice(2));
    expect(range(b, p)).toEqual({ start: 2, end: 5, direction: 'forward', head: 5 });
  });

  it('HEAD is always deliverable, so a HEAD-anchored cursor never hides', () => {
    const b = new Doc('B');
    const p: PeerInfo = { site: 'A', name: 'A', color: '#000000', cursor: { anchor: HEAD, head: HEAD } };
    expect(range(b, p)).not.toBeNull();
  });

  it('an anchor delivered and THEN tombstoned still resolves (tombstone != undelivered)', () => {
    const { a, b, ops } = setup();
    const p = peer(a, 'A', 3, 3);
    b.applyAll(ops);
    b.deleteRange(2, 1);
    expect(range(b, p)).toMatchObject({ start: 2, end: 2 });
  });
});

describe('resolvePeers + toUtf16: emoji and ZWJ sequences', () => {
  it('converts code-point ranges to UTF-16 offsets around astral characters', () => {
    const text = `a😀b${FLAG}c`; // cp: a 😀 b 🇯 🇵 c
    const d = docWith(text);
    const p = peer(d, 'P', 1, 3); // selects "😀b"
    const r = range(d, p)!;
    expect(r).toMatchObject({ start: 1, end: 3 });
    const u = toUtf16(d.text(), r);
    expect(d.text().slice(u.start, u.end)).toBe('😀b');
    expect(u).toMatchObject({ start: 1, end: 4 });
  });

  it('a selection over a ZWJ family emoji covers the whole sequence in UTF-16 (8 units)', () => {
    const text = `x${FAMILY}y`;
    const d = docWith(text);
    const p = peer(d, 'P', 1, 6); // the 5 code points of the family
    const u = toUtf16(d.text(), range(d, p)!);
    expect(d.text().slice(u.start, u.end)).toBe(FAMILY);
    expect(u.end - u.start).toBe(8);
  });

  it('a caret INSIDE a ZWJ sequence (between code points) maps to a valid UTF-16 offset, never inside a surrogate pair', () => {
    const d = docWith(`x${FAMILY}y`);
    for (let cp = 1; cp <= 6; cp++) {
      const u = toUtf16(d.text(), range(d, peer(d, 'P', cp, cp))!);
      const t = d.text();
      const splitsPair = u.start > 0 && u.start < t.length && t.charCodeAt(u.start - 1) >= 0xd800 && t.charCodeAt(u.start - 1) <= 0xdbff && t.charCodeAt(u.start) >= 0xdc00 && t.charCodeAt(u.start) <= 0xdfff;
      expect(splitsPair, `cp ${cp}`).toBe(false);
    }
  });

  it('deleting one code point out of a ZWJ sequence under a selection keeps the range well-formed', () => {
    const d = docWith(`x${FAMILY}y`);
    const p = peer(d, 'P', 1, 6);
    d.deleteRange(2, 1); // remove the first ZWJ... (code point 2 is the ZWJ after the first emoji)
    const r = range(d, p)!;
    expect(r.start).toBe(1);
    expect(r.end).toBe(5);
    const u = toUtf16(d.text(), r);
    expect(d.text().slice(u.start, u.end)).toBe(Array.from(d.text()).slice(1, 5).join(''));
  });

  it('a backward selection across emoji keeps `head` on the start in UTF-16', () => {
    const d = docWith(`a😀b😀c`);
    const u = toUtf16(d.text(), range(d, peer(d, 'P', 4, 1))!);
    expect(u).toMatchObject({ start: 1, end: 6, direction: 'backward', head: 1 });
  });
});

describe('resolvePeers: replicas agree (property)', () => {
  type Step = { replica: number; kind: 'ins' | 'del'; at: number; ch: string };

  it('after convergence, every replica resolves every peer cursor to the same index, in any delivery order', () => {
    const chars = ['a', 'b', 'é', '😀', '\n'];
    const step = fc.record({
      replica: fc.integer({ min: 0, max: 2 }),
      kind: fc.constantFrom<'ins' | 'del'>('ins', 'ins', 'del'),
      at: fc.nat({ max: 50 }),
      ch: fc.constantFrom(...chars),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), fc.array(fc.nat(), { minLength: 3, maxLength: 3 }), fc.integer(), (steps: Step[], curs, seed) => {
        const docs = [new Doc('R0'), new Doc('R1'), new Doc('R2')];
        const all: Op[] = [];
        // Phase 1: each replica edits concurrently on its own copy (no delivery in between).
        for (const s of steps) {
          const d = docs[s.replica]!;
          if (s.kind === 'ins') all.push(d.insertAt(s.at % (d.length + 1), s.ch));
          else if (d.length > 0) all.push(d.deleteAt(s.at % d.length));
        }
        // Peer cursors captured by each replica at the end of ITS local edits.
        const peers: PeerInfo[] = docs.map((d, i) => peer(d, `R${i}`, curs[i]! % (d.length + 1), curs[(i + 1) % 3]! % (d.length + 1)));
        // Phase 2: everything is delivered everywhere, in a different shuffled order per replica, with duplicates.
        let s = seed >>> 0;
        const rnd = (): number => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
        for (const d of docs) {
          const order = [...all, ...all.slice(0, 5)].sort(() => rnd() - 0.5);
          d.applyAll(order);
        }
        const texts = new Set(docs.map((d) => d.text()));
        expect(texts.size).toBe(1);
        const resolved = docs.map((d) => JSON.stringify([...resolvePeers(d, peers)]));
        expect(new Set(resolved).size).toBe(1);
        // And a resolved range is always inside the document and ordered.
        for (const [, r] of resolvePeers(docs[0]!, peers)) {
          expect(r).not.toBeNull();
          expect(r!.start).toBeGreaterThanOrEqual(0);
          expect(r!.end).toBeLessThanOrEqual(docs[0]!.length);
          expect(r!.start).toBeLessThanOrEqual(r!.end);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('never resolves to a WRONG position mid-delivery: it is either null (undelivered) or the position after the same element', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 12 }), fc.nat(), fc.integer(), (text, cut, seed) => {
        const author = new Doc('A');
        const ops = author.insertText(0, text);
        const n = Array.from(text).length;
        const pos = cut % (n + 1);
        const p = peer(author, 'A', pos, pos);
        const observer = new Doc('B');
        let s = seed >>> 0;
        const order = [...ops];
        for (let i = order.length - 1; i > 0; i--) {
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
          const j = s % (i + 1);
          [order[i], order[j]] = [order[j]!, order[i]!];
        }
        for (const op of order) {
          observer.apply(op); // causal buffering holds back ops whose origin hasn't arrived
          const r = range(observer, p);
          if (!r) continue; // null: hidden because the anchor is not delivered yet
          // Delivered: it must sit exactly after the element it was anchored on.
          expect(r.start).toBe(pos);
          expect(r.end).toBe(pos);
        }
        expect(range(observer, p)).toMatchObject({ start: pos, end: pos });
      }),
      { numRuns: 150 },
    );
  });
});

describe('peer table', () => {
  const info = (site: string, name = site): PeerInfo => ({ site, name, color: '#1c7ed6', cursor: null });
  const msg = (full: boolean, ...peers: PeerInfo[]): ServerPresenceMessage => ({ type: 'presence', full, peers });

  it('a full list REPLACES the table; an upsert merges and overwrites by site', () => {
    let t = applyPresenceMessage(EMPTY_PEERS, msg(true, info('A'), info('B')));
    expect([...t.keys()]).toEqual(['A', 'B']);
    t = applyPresenceMessage(t, msg(false, info('B', 'Bee'), info('C')));
    expect([...t.keys()].sort()).toEqual(['A', 'B', 'C']);
    expect(t.get('B')?.name).toBe('Bee');
    t = applyPresenceMessage(t, msg(true, info('Z')));
    expect([...t.keys()]).toEqual(['Z']); // stale peers dropped
  });

  it('never mutates the previous table (useSyncExternalStore needs a new identity)', () => {
    const t0 = applyPresenceMessage(EMPTY_PEERS, msg(true, info('A')));
    const t1 = applyPresenceMessage(t0, msg(false, info('B')));
    expect(t1).not.toBe(t0);
    expect(t0.size).toBe(1);
    expect(EMPTY_PEERS.size).toBe(0);
  });

  it('removePeer drops one site, and is a no-op (same identity) for an unknown one', () => {
    const t = applyPresenceMessage(EMPTY_PEERS, msg(true, info('A'), info('B')));
    expect([...removePeer(t, 'A').keys()]).toEqual(['B']);
    expect(removePeer(t, 'nope')).toBe(t);
  });
});

describe('overlay geometry helpers', () => {
  it('mergeLineRects collapses several rects on one visual line into one, and keeps separate lines apart', () => {
    const merged = mergeLineRects([
      { left: 10, top: 0, width: 30, height: 20 },
      { left: 40, top: 1, width: 25, height: 19 }, // same line, second text run
      { left: 0, top: 20, width: 50, height: 20 }, // next line
      { left: 50, top: 20, width: 0, height: 0 }, // zero-height artefact at a wrap point
    ]);
    expect(merged).toEqual([
      { left: 10, top: 0, width: 55, height: 20 },
      { left: 0, top: 20, width: 50, height: 20 },
    ]);
  });

  it('mergeLineRects sorts top-to-bottom and returns [] for no rects', () => {
    expect(mergeLineRects([])).toEqual([]);
    const m = mergeLineRects([
      { left: 0, top: 40, width: 5, height: 20 },
      { left: 0, top: 0, width: 5, height: 20 },
    ]);
    expect(m.map((r) => r.top)).toEqual([0, 40]);
  });

  it('labelPlacement flips below the caret when there is no room above', () => {
    expect(labelPlacement(100, 18, 0)).toBe('above');
    expect(labelPlacement(10, 18, 0)).toBe('below');
    expect(labelPlacement(18, 18, 0)).toBe('above'); // exactly fits
    expect(labelPlacement(150, 18, 140)).toBe('below'); // viewport scrolled: top edge is 140
  });
});

import { describe, expect, it } from 'vitest';
import { Doc, type Snapshot } from '@docs-lite/crdt';
import { ProtocolError, validateSnapshot } from '../src/index.js';

/** A real snapshot with concurrent inserts, a tombstone, and an astral character. */
function realSnapshot(): Snapshot {
  const a = new Doc('A');
  const b = new Doc('B');
  const opsA = a.insertText(0, 'hi\u{1F600}x');
  b.applyAll(opsA);
  const opsB = b.insertText(1, 'QQ'); // concurrent with the next line
  const del = a.deleteRange(0, 1);
  const opsA2 = a.insertText(1, 'z');
  a.applyAll(opsB);
  b.applyAll([...del, ...opsA2]);
  expect(a.sameStateAs(b)).toBe(true);
  return a.toSnapshot();
}

const bad = (mut: (s: any) => void): unknown => {
  const s = JSON.parse(JSON.stringify(realSnapshot()));
  mut(s);
  return s;
};

describe('validateSnapshot', () => {
  it('accepts a real snapshot (tombstones, astral chars, concurrent siblings) and returns an equal copy', () => {
    const snap = realSnapshot();
    expect(snap.nodes.some((n) => n.deleted)).toBe(true);
    const wire = JSON.parse(JSON.stringify(snap));
    const out = validateSnapshot(wire);
    expect(out).toEqual(snap);
    expect(out).not.toBe(wire);
    expect(out.nodes[0]).not.toBe(wire.nodes[0]);
  });

  it('accepts the empty snapshot', () => {
    expect(validateSnapshot({ version: 1, clock: 0, stateVector: {}, nodes: [] })).toEqual({
      version: 1,
      clock: 0,
      stateVector: {},
      nodes: [],
    });
  });

  it('everything it accepts, Doc.fromSnapshot accepts and round-trips', () => {
    const snap = realSnapshot();
    const doc = Doc.fromSnapshot('srv', validateSnapshot(JSON.parse(JSON.stringify(snap))));
    expect(doc.toSnapshot()).toEqual(snap);
  });

  const rejects: [string, (s: any) => void][] = [
    ['wrong version', (s) => (s.version = 2)],
    ['missing version', (s) => delete s.version],
    ['negative clock', (s) => (s.clock = -1)],
    ['fractional clock', (s) => (s.clock = 1.5)],
    ['string clock', (s) => (s.clock = '9')],
    ['clock below the largest counter', (s) => (s.clock = 1)],
    ['stateVector not an object', (s) => (s.stateVector = [])],
    ['stateVector with a negative seq', (s) => (s.stateVector = { A: -1 })],
    ['stateVector with a prototype-polluting site', (s) => (s.stateVector = JSON.parse('{"__proto__": 1}'))],
    ['nodes not an array', (s) => (s.nodes = {})],
    ['node that is null', (s) => (s.nodes[0] = null)],
    ['node value of two code points', (s) => (s.nodes[0].value = 'ab')],
    ['node value empty', (s) => (s.nodes[0].value = '')],
    ['node deleted not a boolean', (s) => (s.nodes[0].deleted = 'no')],
    ['node deleted missing', (s) => delete s.nodes[0].deleted],
    ['node id counter 0', (s) => (s.nodes[0].id.counter = 0)],
    ['node id site empty (HEAD cannot be a node)', (s) => (s.nodes[0].id = { site: '', counter: 0 })],
    ['node counter not above origin counter', (s) => (s.nodes[1].id.counter = 1)],
    ['duplicate node id', (s) => (s.nodes[2].id = { ...s.nodes[1].id })],
    ['node before its origin', (s) => s.nodes.reverse()],
    ['origin that does not exist', (s) => (s.nodes[1].origin = { site: 'ghost', counter: 1 })],
  ];
  for (const [name, mut] of rejects) {
    it(`rejects: ${name}`, () => {
      expect(() => validateSnapshot(bad(mut))).toThrowError(ProtocolError);
    });
  }

  it.each([null, undefined, 7, 'x', [], true])('rejects a non-object: %j', (v) => {
    expect(() => validateSnapshot(v)).toThrowError(ProtocolError);
  });

  it('does not copy stray fields through', () => {
    const wire = JSON.parse(JSON.stringify(realSnapshot()));
    wire.extra = 'x';
    wire.nodes[0].extra = 'y';
    const out = validateSnapshot(wire) as any;
    expect(out.extra).toBeUndefined();
    expect(out.nodes[0].extra).toBeUndefined();
  });
});

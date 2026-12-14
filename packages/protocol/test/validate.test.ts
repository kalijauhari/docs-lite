import { describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import {
  LIMITS,
  PROTOCOL_VERSION,
  ProtocolError,
  anonymousName,
  isValidDocId,
  parseClientMessage,
  sanitizeName,
  validateOp,
} from '../src/index.js';

const join = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'join', v: PROTOCOL_VERSION, docId: 'doc-1_A', site: 'S', name: 'Ann', stateVector: { S: 2 }, ...patch });

describe('parseClientMessage', () => {
  it('accepts a valid join, op, presence and ping', () => {
    expect(parseClientMessage(join())).toMatchObject({ type: 'join', docId: 'doc-1_A', stateVector: { S: 2 } });
    const d = new Doc('S');
    const ops = [d.insertAt(0, '😀'), d.deleteAt(0)];
    expect(parseClientMessage(JSON.stringify({ type: 'op', ops }))).toEqual({ type: 'op', ops });
    const cursor = { head: { site: '', counter: 0 }, anchor: { site: 'S', counter: 4 } };
    expect(parseClientMessage(JSON.stringify({ type: 'presence', cursor }))).toEqual({ type: 'presence', cursor });
    expect(parseClientMessage('{"type":"ping"}')).toEqual({ type: 'ping' });
  });

  it('strips unknown extra properties from ops (no smuggling into the log)', () => {
    const d = new Doc('S');
    const op = { ...d.insertAt(0, 'a'), evil: 'payload' };
    const parsed = parseClientMessage(JSON.stringify({ type: 'op', ops: [op] }));
    expect(JSON.stringify(parsed)).not.toContain('evil');
  });

  it('rejects hostile state vectors and prototype pollution attempts', () => {
    expect(() => parseClientMessage(join({ stateVector: JSON.parse('{"__proto__": 5}') }))).toThrow(ProtocolError);
    expect(() => parseClientMessage(join({ stateVector: { constructor: 1 } }))).toThrow(ProtocolError);
    expect(() => parseClientMessage(join({ stateVector: { S: 1.5 } }))).toThrow(ProtocolError);
    expect(() => parseClientMessage(join({ stateVector: { S: Number.MAX_SAFE_INTEGER + 2 } }))).toThrow(ProtocolError);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('rejects oversize frames and ops over the per-message limit', () => {
    expect(() => parseClientMessage('x'.repeat(LIMITS.maxMessageBytes + 1))).toThrow(ProtocolError);
    expect(() => parseClientMessage(JSON.stringify({ type: 'op', ops: new Array(LIMITS.maxOpsPerMessage + 1).fill(0) }))).toThrow(
      /ops must have/,
    );
  });

  it('rejects a malformed cursor', () => {
    expect(() => parseClientMessage(JSON.stringify({ type: 'presence', cursor: { head: 1, anchor: 2 } }))).toThrow(ProtocolError);
    expect(() => parseClientMessage(JSON.stringify({ type: 'presence' }))).toThrow(ProtocolError);
  });

  it('presence: cursor and name are independently optional; null cursor is distinct from absent', () => {
    expect(parseClientMessage('{"type":"presence","cursor":null}')).toEqual({ type: 'presence', cursor: null });
    expect(parseClientMessage('{"type":"presence","name":"Bo"}')).toEqual({ type: 'presence', name: 'Bo' });
    expect(() => parseClientMessage('{"type":"presence","name":5}')).toThrow(ProtocolError);
    expect(() => parseClientMessage(JSON.stringify({ type: 'presence', name: 'x'.repeat(LIMITS.maxRawNameLength + 1) }))).toThrow(ProtocolError);
  });

  it('cursor anchors go through the same id validators as ops (no prototype-name sites, no bad counters)', () => {
    const at = (site: unknown, counter: unknown) => ({ site, counter });
    const bad = [
      { head: at('__proto__', 1), anchor: at('S', 1) },
      { head: at('S', 1), anchor: at('constructor', 1) },
      { head: at('S', 0), anchor: at('S', 1) }, // counter 0 only valid for HEAD (site '')
      { head: at('S', -1), anchor: at('S', 1) },
      { head: at('S', 1.5), anchor: at('S', 1) },
      { head: at('', 3), anchor: at('S', 1) },
      { head: at('x'.repeat(65), 1), anchor: at('S', 1) },
    ];
    for (const cursor of bad) expect(() => parseClientMessage(JSON.stringify({ type: 'presence', cursor }))).toThrow(ProtocolError);
  });

  it('join no longer carries a color: a stray one is ignored, never copied', () => {
    const parsed = parseClientMessage(join({ color: 'red;background:url(//evil)' }));
    expect(parsed).not.toHaveProperty('color');
    expect(JSON.stringify(parsed)).not.toContain('evil');
  });
});

describe('sanitizeName', () => {
  it('strips control, bidi-override and separator characters, then trims', () => {
    expect(sanitizeName('  Ann\u0000\u0007\n\t  ', 'S')).toBe('Ann');
    expect(sanitizeName('A\u202Enn\u2066', 'S')).toBe('Ann');
    expect(sanitizeName('A\u2028B\u2029C', 'S')).toBe('ABC');
    expect(sanitizeName('\u001b[31mred', 'S')).toBe('[31mred'); // ESC removed, the rest is inert text
  });

  it('caps at 32 CODE POINTS without splitting a surrogate pair', () => {
    const name = sanitizeName('😀'.repeat(40), 'S');
    expect(Array.from(name)).toHaveLength(LIMITS.maxNameLength);
    expect(name).toBe('😀'.repeat(LIMITS.maxNameLength));
    expect(sanitizeName('a'.repeat(100), 'S')).toHaveLength(LIMITS.maxNameLength);
  });

  it('keeps ZWJ emoji sequences and ordinary unicode intact', () => {
    expect(sanitizeName('👩‍💻 Zoë', 'S')).toBe('👩‍💻 Zoë');
  });

  it('falls back to a stable "Anonymous <animal>" when empty or not a string', () => {
    for (const raw of ['', '   ', '\u0000\u0001', '\u202E', 42, null, undefined, {}]) {
      expect(sanitizeName(raw, 'site-1')).toBe(anonymousName('site-1'));
    }
    expect(anonymousName('site-1')).toMatch(/^Anonymous [A-Z][a-z]+$/);
    expect(anonymousName('site-1')).toBe(anonymousName('site-1'));
  });

  it('a lone surrogate cannot survive (it would break JSON/utf-8 encoders downstream)', () => {
    expect(sanitizeName('a\uD800b', 'S')).toBe('ab');
  });

  it('markup is NOT escaped here: it is returned as inert text and the UI renders text only', () => {
    expect(sanitizeName('<img src=x onerror=alert(1)>', 'S')).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('validateOp mirrors the invariants Doc.apply enforces', () => {
  it('everything the validator accepts, Doc.apply accepts (no stored op can crash a client)', () => {
    const d = new Doc('S');
    const e = new Doc('T');
    for (const op of [d.insertAt(0, 'a'), d.insertAt(1, '😀'), d.deleteAt(0)]) {
      expect(() => e.apply(validateOp(JSON.parse(JSON.stringify(op))))).not.toThrow();
    }
  });
});

describe('isValidDocId', () => {
  it('enforces length and charset', () => {
    expect(isValidDocId('abc-DEF_123')).toBe(true);
    for (const bad of ['', 'a b', 'a/b', '..', 'é', 'a'.repeat(65), 7, null, undefined]) expect(isValidDocId(bad)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import { LIMITS, PROTOCOL_VERSION, ProtocolError, isValidDocId, parseClientMessage, validateOp } from '../src/index.js';

const join = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'join', v: PROTOCOL_VERSION, docId: 'doc-1_A', site: 'S', name: 'Ann', color: '#fff', stateVector: { S: 2 }, ...patch });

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

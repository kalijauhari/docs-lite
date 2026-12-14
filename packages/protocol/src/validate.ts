/**
 * Hand-written runtime validators for incoming (untrusted) client messages.
 *
 * The server never relies on TypeScript types for network input. Everything is checked
 * here, including the structural invariants `Doc.apply` throws on, because the server
 * stores and relays ops WITHOUT running them through a Doc: an op that would make a
 * client's `apply` throw must never be stored or forwarded.
 */
import { isSingleCodePoint, isUsableSiteId, type Anchor, type ElementId, type Op, type StateVector } from '@docs-lite/crdt';
import {
  DOC_ID_PATTERN,
  LIMITS,
  PROTOCOL_VERSION,
  type ClientMessage,
  type ClientPresenceMessage,
  type CursorState,
} from './messages.js';

export class ProtocolError extends Error {
  override readonly name = 'ProtocolError';
}

function fail(msg: string): never {
  throw new ProtocolError(msg);
}

type Json = Record<string, unknown>;

function isObject(x: unknown): x is Json {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function isSafeUint(x: unknown, min: number): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min;
}

function str(o: Json, key: string, maxLen: number): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length > maxLen) fail(`"${key}" must be a string of at most ${maxLen} chars`);
  return v;
}

export function isValidDocId(x: unknown): x is string {
  return typeof x === 'string' && DOC_ID_PATTERN.test(x);
}

function siteId(x: unknown, what: string): string {
  if (typeof x !== 'string' || x.length > LIMITS.maxSiteIdLength || !isUsableSiteId(x)) fail(`invalid ${what}`);
  return x;
}

function elementId(x: unknown, what: string, allowHead: boolean): ElementId {
  if (!isObject(x)) return fail(`${what} must be an object`);
  if (allowHead && x['site'] === '' && x['counter'] === 0) return { site: '', counter: 0 };
  return { site: siteId(x['site'], `${what}.site`), counter: isSafeUint(x['counter'], 1) ? x['counter'] : fail(`${what}.counter invalid`) };
}

export function validateOp(x: unknown): Op {
  if (!isObject(x)) return fail('op must be an object');
  const site = siteId(x['site'], 'op.site');
  const seq = isSafeUint(x['seq'], 1) ? x['seq'] : fail('op.seq must be an integer >= 1');
  if (x['type'] === 'insert') {
    const id = elementId(x['id'], 'op.id', false);
    const origin = elementId(x['origin'], 'op.origin', true);
    const value = x['value'];
    if (typeof value !== 'string' || !isSingleCodePoint(value)) fail('op.value must be exactly one Unicode code point');
    if (id.site !== site) fail('op.id.site must equal op.site');
    if (!(id.counter > origin.counter)) fail('op.id.counter must exceed op.origin.counter');
    return { type: 'insert', site, seq, id, origin, value };
  }
  if (x['type'] === 'delete') {
    return { type: 'delete', site, seq, target: elementId(x['target'], 'op.target', false) };
  }
  return fail('unknown op type');
}

export function validateStateVector(x: unknown): StateVector {
  if (!isObject(x)) return fail('stateVector must be an object');
  const keys = Object.keys(x);
  if (keys.length > 1000) fail('stateVector too large');
  const out: StateVector = Object.create(null) as StateVector;
  for (const k of keys) {
    siteId(k, 'stateVector key');
    const v = x[k];
    if (!isSafeUint(v, 0)) fail('stateVector values must be non-negative integers');
    out[k] = v;
  }
  return { ...out };
}

function anchor(x: unknown, what: string): Anchor {
  return elementId(x, what, true);
}

function cursor(x: unknown): CursorState | null {
  if (x === null) return null;
  if (!isObject(x)) return fail('cursor must be an object or null');
  return { head: anchor(x['head'], 'cursor.head'), anchor: anchor(x['anchor'], 'cursor.anchor') };
}

/** Parse + validate one raw frame. Throws ProtocolError for anything malformed. */
export function parseClientMessage(raw: string): ClientMessage {
  if (raw.length > LIMITS.maxMessageBytes) fail('message too large');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail('invalid JSON');
  }
  if (!isObject(data)) return fail('message must be an object');
  switch (data['type']) {
    case 'join': {
      if (data['v'] !== PROTOCOL_VERSION) fail(`unsupported protocol version (want ${PROTOCOL_VERSION})`);
      if (!isValidDocId(data['docId'])) fail('invalid docId');
      // `color` is not part of join any more: the server picks it. A stray one is ignored
      // (never copied), so an old client can't smuggle a CSS string through.
      return {
        type: 'join',
        v: PROTOCOL_VERSION,
        docId: data['docId'],
        site: siteId(data['site'], 'site'),
        name: str(data, 'name', LIMITS.maxRawNameLength),
        stateVector: validateStateVector(data['stateVector']),
      };
    }
    case 'op': {
      const ops = data['ops'];
      if (!Array.isArray(ops)) return fail('ops must be an array');
      if (ops.length === 0 || ops.length > LIMITS.maxOpsPerMessage) fail(`ops must have 1..${LIMITS.maxOpsPerMessage} entries`);
      return { type: 'op', ops: ops.map(validateOp) };
    }
    case 'presence': {
      const hasCursor = 'cursor' in data;
      const hasName = 'name' in data;
      if (!hasCursor && !hasName) return fail('presence needs "cursor" and/or "name"');
      const out: ClientPresenceMessage = { type: 'presence' };
      if (hasCursor) out.cursor = cursor(data['cursor']);
      if (hasName) out.name = str(data, 'name', LIMITS.maxRawNameLength);
      return out;
    }
    case 'ping':
      return { type: 'ping' };
    default:
      return fail('unknown message type');
  }
}

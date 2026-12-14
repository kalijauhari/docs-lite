/**
 * Integration tests: real `ws` server on an ephemeral port, real WebSocket clients.
 * No timing sleeps anywhere: every wait is an event-driven promise (see helpers.ts).
 */
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, PROTOCOL_VERSION, type SyncMessage } from '@docs-lite/protocol';
import { startRelay, type Relay, type RelayOptions } from '../src/index.js';
import { TestClient, waitConverged } from './helpers.js';

let relay: Relay;
let clients: TestClient[] = [];

async function boot(opts: RelayOptions = {}): Promise<void> {
  relay = await startRelay(opts);
}

function client(site: string, docId = 'room1'): TestClient {
  const c = new TestClient(relay.port, site, docId);
  clients.push(c);
  return c;
}

beforeEach(async () => {
  clients = [];
  await boot();
});

// Clean shutdown after EVERY test: if close() ever hangs, the test run times out and fails.
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  await relay.close();
});

describe('concurrent editing', () => {
  it('converges with 4 clients typing and deleting concurrently', async () => {
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((s) => client(s)) as [TestClient, TestClient, TestClient, TestClient];
    await Promise.all([a, b, c, d].map((x) => x.join()));

    // Everyone edits at once, with no waiting between sends: truly concurrent.
    a.type(0, 'alpha ');
    b.type(0, 'bravo ');
    c.type(0, 'charlie ');
    d.type(0, 'delta 😀');
    a.eraseRange(1, 2);
    b.type(3, '!!');
    d.eraseRange(0, 1);

    const expected = { A: 8, B: 8, C: 8, D: 8 };
    // seqs: A=6+2=8, B=6+2=8, C=8 chars ('charlie ')=8, D=7 ('delta ' + emoji)+1 delete=8
    await waitConverged([a, b, c, d], expected);
    const text = a.doc.text();
    for (const x of [b, c, d]) expect(x.doc.text()).toBe(text);
    for (const x of [a, b, c, d]) expect(x.doc.sameStateAs(a.doc)).toBe(true);
    await Promise.all([a, b, c, d].map((x) => x.waitFor(() => x.acked === 8)));
    expect(relay.store.stateVector('room1')).toEqual(expected);
  });

  it('keeps rooms isolated from each other', async () => {
    const a = client('A', 'room1');
    const b = client('B', 'room2');
    await Promise.all([a.join(), b.join()]);
    const ops = a.type(0, 'only in room1');
    await a.waitFor(() => a.acked === ops.length);
    await b.barrier();
    expect(b.doc.text()).toBe('');
    expect(relay.store.stateVector('room2')).toEqual({});
  });
});

describe('joining and reconnecting', () => {
  it('gives a late joiner the full state, tombstones included', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'hello world');
    a.eraseRange(5, 6); // delete " world"
    await a.waitFor(() => a.acked === 17);

    const late = client('Late');
    await late.join();
    const sync = late.received.find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeDefined();
    expect(sync.ops).toBeUndefined();
    expect(late.doc.text()).toBe('hello');
    expect(late.doc.totalElements).toBe(a.doc.totalElements); // tombstones came along
    expect(late.doc.sameStateAs(a.doc)).toBe(true);
  });

  it('serves a reconnecting client ONLY the ops it is missing, from the store log', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'abc');
    await waitConverged([b], { A: 3 });
    await b.close();

    a.type(3, 'def');
    await a.waitFor(() => a.acked === 6);

    const syncsBefore = b.count('sync');
    await b.join(); // reconnect with b's current state vector
    expect(b.count('sync')).toBe(syncsBefore + 1);
    const sync = b.received.filter((m): m is SyncMessage => m.type === 'sync').at(-1)!;
    expect(sync.snapshot).toBeUndefined();
    expect(sync.ops).toHaveLength(3); // d, e, f; not a, b, c again
    expect(b.doc.text()).toBe('abcdef');
  });

  it('falls back to a snapshot when the log was compacted past the client, and keeps its offline edit', async () => {
    await relay.close();
    await boot({ snapshotEveryOps: 3 });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'a');
    await waitConverged([b], { A: 1 });
    await b.close();

    // While B is away: A's edits trigger a snapshot, which compacts the log past B's vector.
    a.type(1, 'bcd');
    await a.waitFor(() => a.acked === 4);
    // ...and B edits offline.
    const offline = b.doc.insertText(1, 'X');
    expect(b.doc.text()).toBe('aX');

    const before = b.received.length;
    await b.join(); // sv = {A:1, B:1}; the store can no longer cover A's gap from its log
    const sync = b.received.slice(before).find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeDefined();
    expect(sync.ops).toBeUndefined();

    // The client resends its unacked op (the store doesn't have it: ack for B is 0).
    expect(b.acked).toBe(0);
    b.send({ type: 'op', ops: offline });
    await Promise.all([a, b].map((x) => x.waitFor(() => x.doc.text().includes('X') && x.doc.length === 5)));
    expect(b.doc.text()).toBe(a.doc.text());
    expect(b.doc.sameStateAs(a.doc)).toBe(true);
    await b.waitFor(() => b.acked === 1);
  });
});

describe('ingest rules', () => {
  it('ignores a duplicate op: not stored twice, not rebroadcast, but still acked', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const ops = a.type(0, 'abc');
    await a.waitFor(() => a.acked === 3);
    await waitConverged([b], { A: 3 });
    const acksBefore = a.count('ack');

    a.send({ type: 'op', ops }); // exact resend of everything
    a.send({ type: 'op', ops: [ops[1]!] }); // and a single old op
    await a.waitFor(() => a.count('ack') === acksBefore + 2);
    expect(a.received.filter((m) => m.type === 'ack').at(-1)).toMatchObject({ seq: 3 }); // still covered by the ack
    await b.barrier();

    expect(b.count('op')).toBe(1); // only the original broadcast, no rebroadcast of duplicates
    expect(b.doc.text()).toBe('abc');
    expect(relay.store.stateVector('room1')).toEqual({ A: 3 });
    expect(relay.store.opsSince('room1', {})).toHaveLength(3);
  });

  it('dedupes duplicates inside one batch and stores the fresh tail', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const first = a.doc.insertText(0, 'ab');
    const second = a.doc.insertText(2, 'c');
    a.send({ type: 'op', ops: [...first, ...first, ...second] });
    await a.waitFor(() => a.acked === 3);
    await waitConverged([b], { A: 3 });
    expect(b.doc.text()).toBe('abc');
    expect(relay.store.opsSince('room1', {})).toHaveLength(3);
  });

  it('rejects a seq gap with `resync`: nothing stored or relayed, and a resend then succeeds', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const ops = a.doc.insertText(0, 'abc'); // seqs 1,2,3, applied locally only
    a.send({ type: 'op', ops: [ops[1]!, ops[2]!] }); // seq 1 is missing

    await a.waitFor(() => a.count('resync') === 1);
    expect(a.received.find((m) => m.type === 'resync')).toEqual({ type: 'resync', site: 'A', fromSeq: 1 });
    await b.barrier();
    expect(b.count('op')).toBe(0);
    expect(relay.store.stateVector('room1')).toEqual({});
    expect(a.closed).toBeNull(); // a gap is recoverable, not a protocol violation

    a.send({ type: 'op', ops }); // resend from the requested seq
    await a.waitFor(() => a.acked === 3);
    await waitConverged([b], { A: 3 });
    expect(b.doc.text()).toBe('abc');
  });

  it('rejects the WHOLE batch on a gap, even valid ops before it', async () => {
    const a = client('A');
    await a.join();
    const ops = a.doc.insertText(0, 'abcd');
    a.send({ type: 'op', ops: [ops[0]!, ops[1]!, ops[3]!] }); // 1,2 fine, then 4 (gap at 3)
    await a.waitFor(() => a.count('resync') === 1);
    expect(relay.store.stateVector('room1')).toEqual({});
    expect(a.received.find((m) => m.type === 'resync')).toMatchObject({ fromSeq: 1 });
  });

  it('persists before it acks: the store already has the ops when the ack arrives', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'xyz');
    await a.waitFor(() => a.acked === 3);
    expect(relay.store.stateVector('room1')).toEqual({ A: 3 }); // ack(N) implies stored(N)
  });
});

describe('validation and hostile input', () => {
  it('a malformed message closes only that socket; others and the server carry on', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);

    a.sendRaw('this is not json');
    await a.waitClosed();
    expect(a.closed?.code).toBe(1008);
    expect(a.received.some((m) => m.type === 'error')).toBe(true);

    expect(b.closed).toBeNull();
    await b.waitFor(() => b.count('leave') === 1); // B is told A left
    b.type(0, 'still works');
    await b.waitFor(() => b.acked === 11);

    const c = client('C');
    await c.join(); // the server still accepts new clients
    expect(c.doc.text()).toBe('still works');
  });

  const badMessages: Array<[string, () => string]> = [
    ['unknown message type', () => JSON.stringify({ type: 'explode' })],
    ['non-object JSON', () => '[1,2,3]'],
    ['missing type', () => JSON.stringify({ hello: 1 })],
    ['op before join', () => JSON.stringify({ type: 'op', ops: [] })],
    ['presence before join', () => JSON.stringify({ type: 'presence', cursor: null })],
  ];
  for (const [name, make] of badMessages) {
    it(`closes the socket on: ${name}`, async () => {
      const c = client('Z');
      await c.open();
      c.sendRaw(make());
      await c.waitClosed();
      expect(c.closed?.code).toBe(1008);
    });
  }

  const badJoins: Array<[string, Record<string, unknown>]> = [
    ['docId with path characters', { docId: '../etc/passwd' }],
    ['empty docId', { docId: '' }],
    ['over-long docId', { docId: 'a'.repeat(LIMITS.maxDocIdLength + 1) }],
    ['docId with unicode', { docId: 'doc😀' }],
    ['non-string docId', { docId: 42 }],
    ['wrong protocol version', { v: 99 }],
    ['empty site', { site: '' }],
    ['site named like an Object.prototype member', { site: 'constructor' }],
    ['site named __proto__', { site: '__proto__' }],
    ['over-long name', { name: 'n'.repeat(LIMITS.maxNameLength + 1) }],
    ['state vector with negative seq', { stateVector: { A: -1 } }],
    ['state vector that is not an object', { stateVector: 5 }],
  ];
  for (const [name, patch] of badJoins) {
    it(`closes the socket on bad join: ${name}`, async () => {
      const c = client('Z');
      await c.open();
      c.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'ok', site: 'Z', name: 'Z', color: '#000', stateVector: {}, ...patch } as never);
      await c.waitClosed();
      expect(c.closed?.code).toBe(1008);
      expect(relay.roomCount()).toBeLessThanOrEqual(0);
    });
  }

  it('closes the socket on a second join', async () => {
    const c = client('A');
    await c.join();
    c.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'room1', site: 'A', name: 'A', color: '#000', stateVector: {} });
    await c.waitClosed();
    expect(c.closed?.code).toBe(1008);
  });

  it('closes the socket on invalid ops and relays nothing', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const good = a.doc.insertAt(0, 'x');
    const bad: unknown[] = [
      { ...good, value: 'xy' }, // not one code point
      { ...good, value: '\ud83d' }, // lone surrogate
      { ...good, seq: 0 },
      { ...good, seq: 1.5 },
      { ...good, id: { site: 'A', counter: 0 } }, // counter must exceed origin's (HEAD = 0)
      { ...good, id: { site: 'B', counter: 1 } }, // id.site != op.site
      { ...good, origin: { site: 'A', counter: 1 } }, // origin not older than id
      { ...good, type: 'upsert' },
      { type: 'delete', site: 'A', seq: 1, target: { site: '', counter: 0 } }, // can't delete HEAD
    ];
    for (const op of bad) {
      const c = client('A');
      // fresh socket per bad op, same site: each join supersedes nothing since previous closed
      await c.join({});
      c.send({ type: 'op', ops: [op] } as never);
      await c.waitClosed();
      expect(c.closed?.code, JSON.stringify(op)).toBe(1008);
    }
    await b.barrier();
    expect(b.count('op')).toBe(0);
    expect(relay.store.stateVector('room1')).toEqual({});
  });

  it('closes the socket when an op claims another site', async () => {
    const a = client('A');
    const evil = client('Evil');
    await Promise.all([a.join(), evil.join()]);
    const forged = a.doc.insertAt(0, 'x'); // authored by site A
    evil.send({ type: 'op', ops: [forged] });
    await evil.waitClosed();
    expect(evil.closed?.code).toBe(1008);
    expect(relay.store.stateVector('room1')).toEqual({});
  });

  it(`closes the socket when a batch exceeds ${LIMITS.maxOpsPerMessage} ops`, async () => {
    const c = client('A');
    await c.join();
    c.sendRaw(JSON.stringify({ type: 'op', ops: new Array(LIMITS.maxOpsPerMessage + 1).fill({}) }));
    await c.waitClosed();
    expect(c.closed?.code).toBe(1008);
  });

  it('closes the socket on an empty ops batch', async () => {
    const c = client('A');
    await c.join();
    c.send({ type: 'op', ops: [] });
    await c.waitClosed();
    expect(c.closed?.code).toBe(1008);
  });

  it('closes the socket on an oversize frame (1009) without affecting others', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.sendRaw('x'.repeat(LIMITS.maxMessageBytes + 1));
    await a.waitClosed();
    expect(a.closed?.code).toBe(1009);
    expect(b.closed).toBeNull();
    await b.barrier();
  });

  it('closes the socket on a binary frame (1003)', async () => {
    const c = client('A');
    await c.open();
    c.sendRaw(Buffer.from([1, 2, 3]), true);
    await c.waitClosed();
    expect(c.closed?.code).toBe(1003);
  });

  it('does not crash on a socket that vanishes mid-join', async () => {
    const raw = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    await new Promise<void>((r) => raw.once('open', () => r()));
    raw.send(JSON.stringify({ type: 'join', v: PROTOCOL_VERSION, docId: 'gone', site: 'G', name: 'G', color: '#000', stateVector: {} }));
    raw.terminate();
    const c = client('A');
    await c.join(); // server is alive and serving
    expect(c.closed).toBeNull();
  });

  it('a new connection for the same site supersedes the stale one', async () => {
    const first = client('A');
    await first.join();
    const second = new TestClient(relay.port, 'A');
    clients.push(second);
    await second.join();
    await first.waitClosed();
    expect(first.closed?.code).toBe(1008);
    expect(second.closed).toBeNull();
  });
});

describe('http and shutdown', () => {
  it('serves /healthz', async () => {
    const res = await fetch(`http://127.0.0.1:${relay.port}/healthz`);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it('shuts down cleanly with clients still connected, and stops accepting connections', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const port = relay.port;
    await relay.close();
    await Promise.all([a.waitClosed(), b.waitClosed()]);
    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once('open', () => (ws.terminate(), resolve(false)));
      ws.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
    await boot(); // afterEach closes whatever relay is current
  });
});

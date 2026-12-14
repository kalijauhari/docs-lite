/**
 * Presence over real WebSockets (ephemeral port). Time is a ManualScheduler, so heartbeat
 * and coalescing are driven by `advance()`; there are no sleeps. To know the server has
 * processed something we use a ping/pong barrier (one socket's messages are handled in
 * order, so the pong proves everything sent before it was processed).
 */
import { WebSocket } from 'ws';
import type { Op, Snapshot } from '@docs-lite/crdt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOSE, HEARTBEAT_REASON, LIMITS, PROTOCOL_VERSION, SUPERSEDED_REASON } from '@docs-lite/protocol';
import { InMemoryStore, startRelay, type Relay, type RelayOptions } from '../src/index.js';
import { PALETTE } from '../src/palette.js';
import { ManualScheduler } from './manualScheduler.js';
import { TestClient } from './helpers.js';

/** Counts every write that would make presence "durable". Presence must never cause one. */
class CountingStore extends InMemoryStore {
  appends = 0;
  snapshots = 0;
  override appendOps(docId: string, ops: readonly Op[]): void {
    this.appends++;
    super.appendOps(docId, ops);
  }
  override saveSnapshot(docId: string, snapshot: Snapshot): void {
    this.snapshots++;
    super.saveSnapshot(docId, snapshot);
  }
}

let relay: Relay;
let sched: ManualScheduler;
let clients: TestClient[] = [];

async function boot(opts: RelayOptions = {}): Promise<void> {
  sched = new ManualScheduler();
  // Generous presence rate by default: only the rate-limit tests lower it.
  relay = await startRelay({ scheduler: sched, ...opts, limits: { presencePerSecond: 100_000, ...opts.limits } });
}

function client(site: string, docId = 'room1', name = site): TestClient {
  const c = new TestClient(relay.port, site, docId, name);
  clients.push(c);
  return c;
}

/** Run the coalescing tick so queued upserts go out. */
const flush = (): void => sched.advance(LIMITS.presenceTickMs);
const cursorAt = (site: string, counter: number) => ({ head: { site, counter }, anchor: { site, counter } });

beforeEach(async () => {
  clients = [];
  await boot();
});

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  await relay.close();
  expect(sched.pending).toBe(0); // shutdown cancelled every timer
});

describe('join / leave', () => {
  it('a joiner gets the full list once; existing peers get one upsert for the newcomer only', async () => {
    const a = client('A');
    const b = client('B');
    await a.join();
    flush();
    await b.join();
    flush();
    await a.waitFor(() => a.peers.has('B'));

    const full = b.presenceLog.filter((p) => p.full);
    expect(full).toHaveLength(1);
    expect(full[0]!.peers.map((p) => p.site).sort()).toEqual(['A', 'B']);

    const upserts = a.presenceLog.filter((p) => !p.full);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.peers.map((p) => p.site)).toEqual(['B']); // ONLY the changed peer, never the whole list
    expect(b.presenceLog.filter((p) => !p.full)).toHaveLength(0); // the joiner is not echoed about itself
  });

  it('leave is broadcast on a clean close, and the peer disappears for everyone', async () => {
    const [a, b, c] = ['A', 'B', 'C'].map((s) => client(s)) as [TestClient, TestClient, TestClient];
    await Promise.all([a.join(), b.join(), c.join()]);
    flush();
    await Promise.all([a, b, c].map((x) => x.waitFor(() => x.peers.size === 3)));
    await a.close();
    await Promise.all([b, c].map((x) => x.waitFor(() => x.count('leave') === 1)));
    expect([...b.peers.keys()].sort()).toEqual(['B', 'C']);
    expect([...c.peers.keys()].sort()).toEqual(['B', 'C']);
  });

  it('a late joiner sees every existing peer cursor immediately, even before any tick', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'hello');
    await a.waitFor(() => a.acked === 5);
    a.sendPresence({ head: a.doc.anchorAt(2), anchor: a.doc.anchorAt(5) });
    await a.barrier();
    const late = client('Late');
    await late.join(); // no flush(): the full list is sent synchronously on join
    expect(late.peers.get('A')?.cursor).toEqual({ head: a.doc.anchorAt(2), anchor: a.doc.anchorAt(5) });
    expect(late.doc.text()).toBe('hello');
    expect(late.doc.resolveAnchor(late.peers.get('A')!.cursor!.head)).toBe(2);
    expect(late.doc.resolveAnchor(late.peers.get('A')!.cursor!.anchor)).toBe(5);
  });

  it('a pending upsert never resurrects a peer that already left', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    a.sendPresence(cursorAt('A', 1));
    await a.barrier(); // server queued the upsert but the tick has not run
    await a.close();
    await b.waitFor(() => b.count('leave') === 1);
    flush();
    await b.barrier();
    expect(b.peers.has('A')).toBe(false);
    expect(b.presenceLog.some((p) => !p.full && p.peers.some((x) => x.site === 'A' && x.cursor))).toBe(false);
  });
});

describe('coalescing and echo rules', () => {
  it('keeps only the latest presence per site per tick', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    await b.barrier();
    const before = b.count('presence');
    for (let i = 1; i <= 5; i++) a.sendPresence(cursorAt('A', i));
    await a.barrier();
    flush();
    await b.waitFor(() => b.count('presence') > before);
    await b.barrier();
    expect(b.count('presence') - before).toBe(1); // five updates, one message
    expect(b.peers.get('A')?.cursor).toEqual(cursorAt('A', 5)); // the latest wins
  });

  it('a cursor-only change is not echoed to its sender; a rename is (that is how it learns its sanitized name)', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    await a.barrier();
    const before = a.count('presence');
    a.sendPresence(cursorAt('A', 1));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor !== null);
    await a.barrier();
    expect(a.count('presence')).toBe(before);

    a.send({ type: 'presence', name: '  Zed\u0000  ' });
    await a.barrier();
    flush();
    await a.waitFor(() => a.peers.get('A')?.name === 'Zed');
    await b.waitFor(() => b.peers.get('A')?.name === 'Zed');
  });

  it('an unchanged cursor produces no broadcast at all', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    a.sendPresence(cursorAt('A', 1));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor !== null);
    const n = b.count('presence');
    a.sendPresence(cursorAt('A', 1));
    a.sendPresence(cursorAt('A', 1));
    await a.barrier();
    flush();
    await b.barrier();
    expect(b.count('presence')).toBe(n);
  });

  it('null clears a cursor; an absent key leaves it alone', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    a.sendPresence(cursorAt('A', 1));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor !== null);
    a.send({ type: 'presence', name: 'Renamed' }); // no cursor key
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.name === 'Renamed');
    expect(b.peers.get('A')?.cursor).toEqual(cursorAt('A', 1));
    a.sendPresence(null);
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor === null);
  });
});

describe('ordering: presence can never overtake the ops it references', () => {
  it('an insert and a presence anchored on it, sent back to back, never reach an observer presence-first', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();

    const N = 60;
    for (let i = 0; i < N; i++) {
      a.send({ type: 'op', ops: a.doc.insertText(a.doc.length, ['x', 'é', '😀'][i % 3]!) });
      a.sendPresence(a.caretAt(a.doc.length)); // anchored on the element just inserted
      if (i % 4 === 3) {
        await a.barrier();
        flush(); // ticks interleave with the stream
      }
    }
    await a.barrier();
    flush();
    await b.waitFor(() => b.doc.stateVector()['A'] === N);
    await b.waitFor(() => {
      const c = b.peers.get('A')?.cursor;
      return !!c && b.doc.resolveAnchor(c.head) === b.doc.length;
    });

    // Every cursor B was EVER told about resolved, in B's doc at that very moment: the op it
    // anchors on had always arrived first. (null here would mean presence overtook the op.)
    const seen = b.presenceLog.flatMap((e) => e.heads);
    expect(seen.length).toBeGreaterThan(0);
    for (const h of seen) expect(h.pos, 'presence arrived before the op it anchors on').not.toBeNull();
    // And no cursor ever pointed past the end of what B had.
    for (const e of b.presenceLog) for (const h of e.heads) expect(h.pos!).toBeLessThanOrEqual(Array.from(e.text).length);
    expect(b.doc.text()).toBe(a.doc.text());
  });
});

describe('heartbeat', () => {
  const interval = LIMITS.heartbeatIntervalMs;

  it('evicts a silent client after 3 missed intervals: leave broadcast, socket closed 4000', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    await b.waitFor(() => b.peers.has('A'));

    for (let i = 0; i < 2; i++) {
      sched.advance(interval);
      await b.barrier(); // B keeps talking, A stays silent
    }
    expect(a.closed).toBeNull(); // 2 intervals of silence is not enough
    sched.advance(interval); // the 3rd
    await a.waitClosed();
    expect(a.closed).toEqual({ code: CLOSE.heartbeat, reason: HEARTBEAT_REASON });
    await b.waitFor(() => !b.peers.has('A'));
    expect(b.closed).toBeNull();
  });

  it('broadcasts leave exactly once even though the evicted socket also fires its own close event', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    for (let i = 0; i < 3; i++) {
      sched.advance(interval);
      await b.barrier();
    }
    await a.waitClosed(); // the close handshake finished => the server-side close event has fired
    await b.barrier(); // anything a second leave would have sent is here by now
    expect(b.received.filter((m) => m.type === 'leave')).toEqual([{ type: 'leave', site: 'A' }]);
  });

  it('any traffic counts as liveness: a client that only pings is never evicted', async () => {
    const a = client('A');
    await a.join();
    for (let i = 0; i < 20; i++) {
      sched.advance(interval);
      await a.barrier();
    }
    expect(a.closed).toBeNull();
  });

  it('reaps a socket that never joined', async () => {
    const c = client('Z');
    await c.open();
    sched.advance(interval * LIMITS.heartbeatMissLimit);
    await c.waitClosed();
    expect(c.closed?.code).toBe(CLOSE.heartbeat);
  });

  it('an evicted peer that reconnects is a normal join again', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    for (let i = 0; i < 3; i++) {
      sched.advance(interval);
      await b.barrier();
    }
    await a.waitClosed();
    const a2 = client('A');
    await a2.join();
    flush();
    await b.waitFor(() => b.peers.has('A'));
    expect(a2.peers.size).toBe(2);
  });
});

describe('superseded connection', () => {
  it('replaces the old socket in place: closed 1008 with a reason, NO leave, color and cursor kept', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    a.sendPresence(cursorAt('A', 3));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor !== null);
    const color = b.peers.get('A')!.color;
    const upsertsBefore = b.presenceLog.filter((p) => !p.full).length;

    const a2 = client('A');
    await a2.join();
    await a.waitClosed();
    expect(a.closed).toEqual({ code: 1008, reason: SUPERSEDED_REASON });
    flush();
    await b.waitFor(() => b.presenceLog.filter((p) => !p.full).length > upsertsBefore);
    await b.barrier();

    expect(b.count('leave')).toBe(0); // no leave-then-join flicker
    expect(b.peers.get('A')?.color).toBe(color);
    expect(b.peers.get('A')?.cursor).toEqual(cursorAt('A', 3));
    expect(a2.peers.get('A')?.color).toBe(color);
    expect([...b.peers.keys()].sort()).toEqual(['A', 'B']);
    expect(a2.closed).toBeNull();
  });

  it('the superseded socket dying later does not remove the live replacement', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    const a2 = client('A');
    await a2.join();
    await a.waitClosed();
    await b.barrier();
    flush();
    await b.barrier();
    expect(b.peers.has('A')).toBe(true);
    await a2.close();
    await b.waitFor(() => !b.peers.has('A'));
    expect(b.count('leave')).toBe(1);
  });
});

describe('validation, sanitizing and server-chosen colors', () => {
  it('sanitizes names on join: control chars stripped, trimmed, capped, empty -> Anonymous', async () => {
    const cases: Array<[string, (n: string) => boolean]> = [
      ['  Ann\u0000\u0007\n ', (n) => n === 'Ann'],
      ['x'.repeat(100), (n) => n === 'x'.repeat(LIMITS.maxNameLength)],
      ['😀'.repeat(50), (n) => Array.from(n).length === LIMITS.maxNameLength],
      ['\u0000\u0001   ', (n) => /^Anonymous [A-Z][a-z]+$/.test(n)],
      ['<img src=x onerror=alert(1)>', (n) => n === '<img src=x onerror=alert(1)>'],
    ];
    for (const [i, [raw, ok]] of cases.entries()) {
      const c = client(`N${i}`, 'names', raw);
      await c.join();
      const name = c.peers.get(`N${i}`)!.name;
      expect(ok(name), JSON.stringify(name)).toBe(true);
    }
  });

  it('picks the color itself: a client-supplied color is ignored, and colors are least-used from the palette', async () => {
    const raw = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    await new Promise<void>((r) => raw.once('open', () => r()));
    const got = new Promise<{ peers: Array<{ color: string }> }>((resolve) =>
      raw.on('message', (d) => {
        const m = JSON.parse(d.toString()) as { type: string; full?: boolean; peers: Array<{ color: string }> };
        if (m.type === 'presence' && m.full) resolve(m);
      }),
    );
    raw.send(JSON.stringify({ type: 'join', v: PROTOCOL_VERSION, docId: 'c', site: 'R', name: 'R', color: 'red;background:url(//evil)', stateVector: {} }));
    const msg = await got;
    expect(PALETTE as readonly string[]).toContain(msg.peers[0]!.color);
    raw.close();

    const cs = Array.from({ length: PALETTE.length + 2 }, (_, i) => client(`P${i}`, 'palette'));
    for (const c of cs) await c.join();
    const colors = cs.map((c) => c.peers.get(c.site)!.color);
    expect(new Set(colors.slice(0, PALETTE.length)).size).toBe(PALETTE.length); // distinct until the palette runs out
    for (const col of colors) expect(col).toMatch(/^#[0-9a-f]{6}$/);
    expect(colors[PALETTE.length]).toBe(colors[0]); // then least-used, earliest first
  });

  it('malformed presence closes only the sender', async () => {
    const a = client('A');
    const b = client('B');
    const c = client('C');
    await Promise.all([a.join(), b.join(), c.join()]);
    const bad: unknown[] = [
      { type: 'presence' }, // neither cursor nor name
      { type: 'presence', cursor: { head: 1, anchor: 2 } },
      { type: 'presence', cursor: { head: { site: '__proto__', counter: 1 }, anchor: { site: 'A', counter: 1 } } },
      { type: 'presence', cursor: { head: { site: 'A', counter: -4 }, anchor: { site: 'A', counter: 1 } } },
      { type: 'presence', cursor: 5 },
      { type: 'presence', name: 42 },
      { type: 'presence', name: 'n'.repeat(LIMITS.maxRawNameLength + 1) },
    ];
    for (const [i, msg] of bad.entries()) {
      const x = client(`Bad${i}`);
      await x.join();
      x.sendRaw(JSON.stringify(msg));
      await x.waitClosed();
      expect(x.closed?.code, JSON.stringify(msg)).toBe(1008);
    }
    expect(a.closed).toBeNull();
    expect(b.closed).toBeNull();
    expect(c.closed).toBeNull();
  });

  it('an oversized presence frame closes only that socket', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    b.sendRaw(JSON.stringify({ type: 'presence', name: 'x'.repeat(LIMITS.maxMessageBytes + 10) }));
    await b.waitClosed();
    expect(b.closed?.code).toBe(1009); // ws: message too big
    await a.waitFor(() => a.count('leave') === 1);
    expect(a.closed).toBeNull();
    a.type(0, 'ok');
    await a.waitFor(() => a.acked === 2);
  });

  it('presence before join is a protocol error', async () => {
    const c = client('Z');
    await c.open();
    c.sendPresence(null);
    await c.waitClosed();
    expect(c.closed?.code).toBe(1008);
  });
});

describe('limits', () => {
  it('rejects a join beyond maxPeersPerRoom with a typed error and close 1013; a reconnecting member still gets in', async () => {
    await relay.close();
    await boot({ limits: { maxPeersPerRoom: 3 } });
    const members = ['A', 'B', 'C'].map((s) => client(s));
    for (const m of members) await m.join();

    const d = client('D');
    await d.open();
    d.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'room1', site: 'D', name: 'D', stateVector: {} });
    await d.waitClosed();
    expect(d.closed?.code).toBe(CLOSE.tryAgainLater);
    expect(d.received.find((m) => m.type === 'error')).toMatchObject({ type: 'error', code: 'room_full' });
    expect(members.every((m) => m.closed === null)).toBe(true);

    const a2 = client('A'); // supersede does not need a free seat
    await a2.join();
    expect(a2.closed).toBeNull();

    await members[1]!.close();
    await members[2]!.waitFor(() => members[2]!.count('leave') >= 1);
    const e = client('E');
    await e.join(); // a seat opened up
    expect(e.closed).toBeNull();
  });

  it('drops presence over the per-second limit (does not close), keeping only what was admitted', async () => {
    await relay.close();
    await boot({ limits: { presencePerSecond: 5, presenceAbuseSeconds: 3 } });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    flush();
    for (let i = 1; i <= 10; i++) a.sendPresence(cursorAt('A', i));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor !== null);
    expect(b.peers.get('A')?.cursor).toEqual(cursorAt('A', 5)); // messages 6..10 were dropped
    expect(a.closed).toBeNull();

    sched.advance(1000); // a fresh window admits again
    a.sendPresence(cursorAt('A', 11));
    await a.barrier();
    flush();
    await b.waitFor(() => b.peers.get('A')?.cursor?.head.counter === 11);
  });

  it('closes with 1008 only after the socket stays over the limit for N consecutive seconds', async () => {
    await relay.close();
    await boot({ limits: { presencePerSecond: 5, presenceAbuseSeconds: 3 } });
    const a = client('A');
    await a.join();
    const burst = (): void => {
      for (let i = 0; i < 10; i++) a.sendPresence(cursorAt('A', i + 1));
    };
    burst(); // second 1 over
    await a.barrier();
    sched.advance(1000);
    burst(); // second 2 over
    await a.barrier();
    expect(a.closed).toBeNull();
    sched.advance(1000);
    burst(); // second 3 over => closed (no barrier: the socket is going away)
    await a.waitClosed();
    expect(a.closed?.code).toBe(1008);
  });

  it('a quiet second resets the abuse counter', async () => {
    await relay.close();
    await boot({ limits: { presencePerSecond: 5, presenceAbuseSeconds: 3 } });
    const a = client('A');
    await a.join();
    for (const n of [10, 10, 2, 10, 10, 2, 10, 10]) {
      for (let i = 0; i < n; i++) a.sendPresence(cursorAt('A', i + 1));
      await a.barrier();
      sched.advance(1000);
    }
    expect(a.closed).toBeNull();
  });
});

describe('presence is never persisted', () => {
  it('causes no store writes and leaves the op log and state vector identical under heavy presence traffic', async () => {
    const store = new CountingStore();
    await relay.close();
    await boot({ store, snapshotEveryOps: 1 });
    const a = client('A', 'room1', 'PresenceMarker-A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'hello');
    await a.waitFor(() => a.acked === 5);

    const view = () => ({
      sv: store.stateVector('room1'),
      log: JSON.stringify(store.opsSince('room1', {})),
      snap: JSON.stringify(store.loadSnapshot('room1')),
    });
    const before = view();
    const writes = { appends: store.appends, snapshots: store.snapshots };
    expect(writes.appends).toBe(1);

    for (let i = 0; i < 200; i++) {
      a.sendPresence({ head: a.doc.anchorAt(i % 6), anchor: a.doc.anchorAt(0) }, i % 7 === 0 ? `PresenceMarker-${i}` : undefined);
      if (i % 20 === 0) {
        await a.barrier();
        flush();
      }
    }
    await a.barrier();
    flush();
    await b.barrier();

    expect({ appends: store.appends, snapshots: store.snapshots }).toEqual(writes);
    expect(view()).toEqual(before);
    expect(before.snap).not.toContain('PresenceMarker');
    expect(before.log).not.toContain('PresenceMarker');
  });

  it('a restarted relay (same store) starts with nobody present; the document survives, the cursors do not', async () => {
    const store = new InMemoryStore();
    await relay.close();
    await boot({ store });
    const a = client('A');
    await a.join();
    a.type(0, 'doc');
    await a.waitFor(() => a.acked === 3);
    a.sendPresence(a.caretAt(2));
    await a.barrier();
    flush();
    await a.close();
    await relay.close();

    await boot({ store });
    expect(relay.roomCount()).toBe(0);
    const c = client('C');
    await c.join();
    expect([...c.peers.keys()]).toEqual(['C']); // A's cursor did not survive the restart
    expect(c.doc.text()).toBe('doc');
  });
});

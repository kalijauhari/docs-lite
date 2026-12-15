import { describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import { LIMITS, PROTOCOL_VERSION } from '@docs-lite/protocol';
import { CollabClient } from '../src/collab.js';
import { ManualTimers, socketFactory } from './fakes.js';

function setup(over: Partial<ConstructorParameters<typeof CollabClient>[0]> = {}) {
  const timers = new ManualTimers();
  const f = socketFactory();
  const client = new CollabClient({
    url: 'ws://test/ws',
    docId: 'room',
    site: 'A',
    name: 'Ann',
    createSocket: f.create,
    timers,
    random: () => 0.5,
    ...over,
  });
  /** Connect and complete the join handshake with `serverHas` own ops already stored. */
  const connect = (serverHas = 0) => {
    const s = f.last();
    s.accept();
    expect(s.sent[0]).toMatchObject({ type: 'join', v: PROTOCOL_VERSION, docId: 'room', site: client.site });
    s.deliver({ type: 'sync', ops: [], stateVector: {} });
    s.deliver({ type: 'ack', site: client.site, seq: serverHas });
    return s;
  };
  const type = (text: string, at = client.doc.length) => client.localOps(client.doc.insertText(at, text));
  return { client, timers, f, connect, type };
}

describe('connection lifecycle', () => {
  it('connects, joins with its state vector, and becomes online on the first ack', () => {
    const { client, f } = setup();
    expect(client.getState().status).toBe('connecting');
    const s = f.last();
    s.accept();
    expect(client.getState().status).toBe('connecting'); // not online until the server acked the join
    s.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(client.getState().status).toBe('online');
  });

  it('does not connect with autoConnect:false until goOnline()', () => {
    const { client, f } = setup({ autoConnect: false });
    expect(f.sockets).toHaveLength(0);
    client.goOnline();
    expect(f.sockets).toHaveLength(1);
  });

  it('goOnline() while a socket exists does not open a second one', () => {
    const { client, f } = setup();
    client.goOnline();
    expect(f.sockets).toHaveLength(1);
  });
});

describe('local edits are optimistic and batched', () => {
  it('applies immediately and sends nothing until the frame, even while offline', () => {
    const { client, timers, f } = setup();
    client.localOps(client.doc.insertText(0, 'hi')); // socket not even open yet
    expect(client.doc.text()).toBe('hi'); // never blocked on the network
    expect(f.last().sent).toHaveLength(0);
    expect(client.getState().unacked).toBe(2);
    timers.frame(); // flush with no connection: must not throw, ops stay queued
    expect(client.pendingOps()).toHaveLength(2);
  });

  it('batches a burst of keystrokes into ONE message per frame', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    for (const ch of 'hello') type(ch);
    expect(timers.pendingFrames).toBe(1); // one scheduled flush for the whole burst
    expect(s.opMessages()).toHaveLength(0);
    timers.frame();
    expect(s.opMessages()).toHaveLength(1);
    expect(s.sentSeqs()).toEqual([1, 2, 3, 4, 5]);
    expect(client.doc.text()).toBe('hello');
  });

  it('chunks within BOTH protocol limits (op count and bytes), in order, with nothing lost or repeated', () => {
    const { timers, connect, type } = setup();
    const s = connect();
    const n = LIMITS.maxOpsPerMessage * 2 + 10;
    type('x'.repeat(n));
    timers.frame();
    const frames = s.opMessages();
    for (const m of frames) {
      expect(m.ops.length).toBeLessThanOrEqual(LIMITS.maxOpsPerMessage);
      expect(new TextEncoder().encode(JSON.stringify(m)).length).toBeLessThan(LIMITS.maxMessageBytes);
    }
    expect(s.sentSeqs()).toEqual(Array.from({ length: n }, (_, i) => i + 1));
  });

  it('a frame is split by BYTES even when the op count is far below the limit (long site ids)', () => {
    const site = 'S'.repeat(LIMITS.maxSiteIdLength); // ~4 copies of the site id per op
    const { timers, connect, type } = setup({ site });
    const s = connect();
    type('x'.repeat(LIMITS.maxOpsPerMessage));
    timers.frame();
    const frames = s.opMessages();
    expect(frames.length).toBeGreaterThan(1); // 5000 such ops are ~2 MB: one frame would be dropped by the server
    for (const m of frames) expect(new TextEncoder().encode(JSON.stringify(m)).length).toBeLessThan(LIMITS.maxMessageBytes);
    expect(s.sentSeqs()).toHaveLength(LIMITS.maxOpsPerMessage);
  });

  it('does not send the same op twice on one connection', () => {
    const { timers, connect, type } = setup();
    const s = connect();
    type('ab');
    timers.frame();
    type('c');
    timers.frame();
    expect(s.sentSeqs()).toEqual([1, 2, 3]);
  });
});

describe('outbox: kept until acked, resent after reconnect', () => {
  it('keeps ops in the outbox until an ack covers them, then trims exactly that prefix', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('abcd');
    timers.frame();
    expect(client.getState().unacked).toBe(4);
    s.deliver({ type: 'ack', site: 'A', seq: 2 });
    expect(client.pendingOps().map((o) => o.seq)).toEqual([3, 4]);
    expect(client.getState().unacked).toBe(2);
    s.deliver({ type: 'ack', site: 'A', seq: 4 });
    expect(client.getState().unacked).toBe(0);
  });

  it('ignores acks for other sites', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('ab');
    timers.frame();
    s.deliver({ type: 'ack', site: 'OTHER', seq: 99 });
    expect(client.getState().unacked).toBe(2);
  });

  it('DROP MID-SEND: resends exactly the unacked ops after reconnect: no loss, no duplicates', () => {
    const { client, timers, f, connect, type } = setup();
    const s1 = connect();
    type('abcdef'); // seq 1..6
    timers.frame();
    s1.deliver({ type: 'ack', site: 'A', seq: 2 }); // server stored only 1..2 before the connection died
    s1.drop();
    expect(client.getState().status).toBe('connecting');
    type('gh'); // typing while disconnected: seq 7,8 (optimistic)
    expect(client.doc.text()).toBe('abcdefgh');

    timers.fireTimeout(); // reconnect
    const s2 = f.last();
    expect(s2).not.toBe(s1);
    s2.accept();
    // The server actually had 1..4 (ops 3,4 landed but their ack was lost with the connection).
    s2.deliver({ type: 'sync', ops: [], stateVector: {} });
    s2.deliver({ type: 'ack', site: 'A', seq: 4 });
    expect(s2.sentSeqs()).toEqual([5, 6, 7, 8]); // only what the server lacks
    s2.deliver({ type: 'ack', site: 'A', seq: 8 });
    expect(client.getState()).toMatchObject({ status: 'online', unacked: 0 });

    // Simulate the server's dedupe-by-(site,seq): union of everything it ever received is gapless and unique.
    const received = new Set<number>([...s1.sentSeqs(), ...s2.sentSeqs()]);
    expect([...received].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const sentOnS2 = s2.sentSeqs();
    expect(new Set(sentOnS2).size).toBe(sentOnS2.length); // no duplicates within the resend
  });

  it('on reconnect the join carries the CURRENT state vector (so the server can diff)', () => {
    const { client, f, timers, connect, type } = setup();
    const s1 = connect();
    s1.deliver({ type: 'op', from: 'B', ops: new Doc('B').insertText(0, 'zz') });
    type('a');
    timers.frame();
    s1.drop();
    timers.fireTimeout();
    f.last().accept();
    expect(f.last().sent[0]).toMatchObject({ type: 'join', stateVector: { A: 1, B: 2 } });
    expect(client.doc.text()).toBe('zza'); // remote 'zz' applied, then our local 'a' appended
  });

  it('resends everything unacked even if NOTHING was acked before the drop', () => {
    const { f, timers, connect, type } = setup();
    const s1 = connect();
    type('xyz');
    timers.frame();
    s1.drop();
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(s2.sentSeqs()).toEqual([1, 2, 3]);
  });

  it('a drop BEFORE the first send still delivers everything after reconnect', () => {
    const { f, timers, client, type } = setup();
    type('abc'); // never connected
    expect(client.getState().unacked).toBe(3);
    f.last().drop(); // first connection attempt failed
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(s2.sentSeqs()).toEqual([1, 2, 3]);
  });

  it('ignores events from a stale (replaced) socket', () => {
    const { client, f, timers, connect } = setup();
    const s1 = connect();
    s1.drop();
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    s1.deliver({ type: 'op', from: 'B', ops: new Doc('B').insertText(0, 'ghost') }); // late message on the dead socket
    expect(client.doc.text()).toBe('');
  });
});

describe('resync', () => {
  it('re-sends from the requested seq', () => {
    const { timers, connect, type } = setup();
    const s = connect();
    type('abcd');
    timers.frame();
    expect(s.sentSeqs()).toEqual([1, 2, 3, 4]);
    s.deliver({ type: 'resync', site: 'A', fromSeq: 3 });
    expect(s.sentSeqs().slice(4)).toEqual([3, 4]); // resent from 3; 1..2 are known stored
  });

  it('surfaces an error instead of looping if the requested ops were already discarded', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('abcd');
    timers.frame();
    s.deliver({ type: 'ack', site: 'A', seq: 3 }); // trimmed 1..3
    s.deliver({ type: 'resync', site: 'A', fromSeq: 2 });
    expect(client.getState().lastError).toMatch(/already acked and discarded/);
  });
});

describe('reconnect backoff', () => {
  it('exponential with full jitter, capped, and reset after a successful join', () => {
    const rnd = 0.999999;
    const { client, timers, f } = setup({ random: () => rnd, backoffBaseMs: 100, backoffMaxMs: 1000 });
    const ceilings = [100, 200, 400, 800, 1000, 1000];
    for (const ceiling of ceilings) {
      f.last().drop(1006);
      expect(timers.scheduledDelays.at(-1)!).toBe(ceiling - 1); // floor(0.999999 * ceiling): the top of the jitter window
      timers.fireTimeout();
    }
    expect(client.getState().attempt).toBe(ceilings.length);
    // success resets
    const s = f.last();
    s.accept();
    s.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(client.getState()).toMatchObject({ status: 'online', attempt: 0 });
    s.drop();
    expect(timers.scheduledDelays.at(-1)!).toBeLessThanOrEqual(100); // back to the base
  });

  it('jitter spreads delays: random() = 0 gives an immediate retry', () => {
    const { timers, f } = setup({ random: () => 0 });
    f.last().drop();
    expect(timers.scheduledDelays.at(-1)).toBe(0);
  });

  it('schedules only one retry at a time', () => {
    const { timers, f } = setup();
    f.last().drop();
    expect(timers.pendingTimeouts).toBe(1);
  });
});

describe('manual offline / online (demo toggle)', () => {
  it('goOffline closes cleanly, stops reconnecting, keeps accepting local edits', () => {
    const { client, timers, f, connect, type } = setup();
    const s = connect();
    client.goOffline();
    expect(s.closedByClient?.code).toBe(1000);
    expect(client.getState().status).toBe('offline');
    expect(timers.pendingTimeouts).toBe(0); // no reconnect scheduled
    type('offline edit');
    timers.frame();
    expect(f.sockets).toHaveLength(1);
    expect(client.doc.text()).toBe('offline edit');
    expect(client.getState().unacked).toBe('offline edit'.length);
  });

  it('goOnline resyncs and delivers everything typed offline', () => {
    const { client, f, timers, connect, type } = setup();
    const s1 = connect();
    client.goOffline();
    type('later');
    client.goOnline();
    expect(f.sockets).toHaveLength(2);
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(s2.sentSeqs()).toEqual([1, 2, 3, 4, 5]);
    s2.deliver({ type: 'ack', site: 'A', seq: 5 });
    expect(client.getState()).toMatchObject({ status: 'online', unacked: 0 });
    void s1;
    void timers;
  });

  it('goOffline cancels a pending reconnect timer', () => {
    const { client, timers, f } = setup();
    f.last().drop();
    expect(timers.pendingTimeouts).toBe(1);
    client.goOffline();
    expect(timers.pendingTimeouts).toBe(0);
    expect(client.getState().status).toBe('offline');
  });
});
describe('M6 offline semantics', () => {
  it('goOffline flips the status IMMEDIATELY, even though the socket has not reported close yet', () => {
    const { client, f, connect } = setup();
    const s = connect();
    s.close = () => undefined; // a socket whose close handshake never completes (dead network)
    client.goOffline();
    expect(client.getState().status).toBe('offline');
    expect(s.readyState).toBe(1); // the socket itself is still "open" as far as the browser knows
    expect(f.sockets).toHaveLength(1);
  });

  it('frames and the late close of a detached socket cannot change anything', () => {
    const { client, timers, f, connect, type } = setup();
    const s = connect();
    client.goOffline();
    type('x');
    s.deliver({ type: 'ack', site: 'A', seq: 1 }); // a late ack on the dead socket
    s.deliver({ type: 'presence', full: true, peers: [{ site: 'Z', name: 'Z', color: '#000', cursor: null }] });
    s.drop(1006);
    expect(client.getState()).toMatchObject({ status: 'offline', unacked: 1 });
    expect(client.getState().peers.size).toBe(0);
    expect(timers.pendingTimeouts).toBe(0); // and the late close did not schedule a reconnect
    expect(f.sockets).toHaveLength(1);
  });

  it('a NETWORK failure keeps retrying; the manual toggle does not (that is the difference)', () => {
    const net = setup();
    net.connect();
    net.f.last().drop(1006);
    expect(net.client.getState().status).toBe('connecting');
    expect(net.timers.pendingTimeouts).toBe(1);

    const manual = setup();
    manual.connect();
    manual.client.goOffline();
    expect(manual.client.getState().status).toBe('offline');
    expect(manual.timers.pendingTimeouts).toBe(0);
  });

  it('goOnline connects at once and cancels the pending backoff timer (no waiting out the delay)', () => {
    const { client, timers, f } = setup({ random: () => 0.999999, backoffBaseMs: 10_000 });
    f.last().drop(1006); // a long backoff is now pending
    expect(timers.pendingTimeouts).toBe(1);
    client.goOffline();
    client.goOnline();
    expect(f.sockets).toHaveLength(2); // connected immediately
    expect(timers.pendingTimeouts).toBe(0);
  });

  it('goOnline while a backoff timer is pending (no manual toggle involved) also skips the wait, once', () => {
    const { client, timers, f } = setup({ random: () => 0.999999, backoffBaseMs: 10_000 });
    f.last().drop(1006);
    client.goOnline();
    expect(f.sockets).toHaveLength(2);
    expect(timers.pendingTimeouts).toBe(0); // the stale timer must not open a third socket later
    expect(client.getState().attempt).toBe(0);
  });

  it('the backoff counter resets on a successful join and ONLY then', () => {
    const { client, timers, f } = setup({ random: () => 0.5, backoffBaseMs: 100 });
    for (let i = 0; i < 3; i++) {
      f.last().drop(1006);
      timers.fireTimeout();
    }
    expect(client.getState().attempt).toBe(3);
    f.last().accept(); // TCP/WebSocket open is NOT a successful join
    expect(client.getState().attempt).toBe(3);
    f.last().deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(client.getState().attempt).toBe(0);
  });

  it('a join that never completes does not reset the counter (open, then dropped before the first ack)', () => {
    const { client, timers, f } = setup({ random: () => 0.5, backoffBaseMs: 100 });
    for (let i = 0; i < 4; i++) {
      f.last().accept();
      f.last().drop(1006);
      if (i < 3) timers.fireTimeout();
    }
    expect(client.getState().attempt).toBe(4);
  });

  describe('networkChanged (browser online/offline events)', () => {
    it('online: reconnects immediately instead of waiting out the backoff', () => {
      const { client, timers, f } = setup({ random: () => 0.999999, backoffBaseMs: 10_000 });
      f.last().drop(1006);
      client.networkChanged(true);
      expect(f.sockets).toHaveLength(2);
      expect(timers.pendingTimeouts).toBe(0);
    });

    it('online: does nothing while a socket exists', () => {
      const { client, f, connect } = setup();
      connect();
      client.networkChanged(true);
      expect(f.sockets).toHaveLength(1);
    });

    it('offline: abandons the live socket at once and lets backoff take over', () => {
      const { client, timers, connect } = setup();
      const s = connect();
      client.networkChanged(false);
      expect(client.getState().status).toBe('connecting');
      expect(s.closedByClient?.reason).toBe('network offline');
      expect(timers.pendingTimeouts).toBe(1);
    });

    it('NEVER overrides the manual toggle: neither event reconnects a client the user took offline', () => {
      const { client, timers, f, connect, type } = setup();
      connect();
      client.goOffline();
      type('unsynced');
      client.networkChanged(true);
      client.networkChanged(false);
      client.networkChanged(true);
      timers.advance(60_000);
      timers.frame();
      expect(f.sockets).toHaveLength(1);
      expect(client.getState()).toMatchObject({ status: 'offline', unacked: 8 });
    });

    it('goOnline after the toggle is the only way back, and the events work again afterwards', () => {
      const { client, f, connect } = setup();
      connect();
      client.goOffline();
      client.networkChanged(true);
      expect(f.sockets).toHaveLength(1);
      client.goOnline();
      expect(f.sockets).toHaveLength(2);
      f.last().drop(1006);
      client.networkChanged(true); // wantOnline again: the hint is honoured
      expect(f.sockets).toHaveLength(3);
    });

    it('a superseded client is not revived by the browser coming back online', () => {
      const { client, f, connect } = setup();
      const s = connect();
      s.drop(1008, 'superseded by a newer connection');
      expect(client.getState().status).toBe('superseded');
      client.networkChanged(true);
      expect(f.sockets).toHaveLength(1);
    });
  });
});



describe('incoming messages', () => {
  it('merges a snapshot sync and keeps unacked local edits (idempotent join)', () => {
    const { client, type, f } = setup();
    type('mine'); // typed before the first sync
    const other = new Doc('B');
    other.insertText(0, 'theirs');
    const s = f.last();
    s.accept();
    s.deliver({ type: 'sync', snapshot: other.toSnapshot(), stateVector: other.stateVector() });
    s.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect([...client.doc.text()].sort().join('')).toBe([...'minetheirs'].sort().join(''));
    expect(client.getState().unacked).toBe(4); // our edits are still pending, not lost
  });

  it('applies relayed ops and sync ops', () => {
    const { client, connect } = setup();
    const s = connect();
    const b = new Doc('B');
    const ops = b.insertText(0, 'hey');
    s.deliver({ type: 'op', from: 'B', ops: ops.slice(0, 2) });
    expect(client.doc.text()).toBe('he');
    s.deliver({ type: 'op', from: 'B', ops }); // overlap = duplicates
    expect(client.doc.text()).toBe('hey');
  });

  it('buffers out-of-order remote ops until their dependency arrives', () => {
    const { client, connect } = setup();
    const s = connect();
    const ops = new Doc('B').insertText(0, 'abc');
    s.deliver({ type: 'op', from: 'B', ops: [ops[2]!] });
    expect(client.doc.text()).toBe('');
    s.deliver({ type: 'op', from: 'B', ops: [ops[0]!, ops[1]!] });
    expect(client.doc.text()).toBe('abc');
  });

  it('surfaces server errors and malformed frames instead of swallowing them', () => {
    const { client, connect } = setup();
    const s = connect();
    s.deliver({ type: 'error', message: 'nope' });
    expect(client.getState().lastError).toBe('server error: nope');
    s.onmessage?.({ data: '{not json' });
    expect(client.getState().lastError).toMatch(/bad message from server/);
    s.onmessage?.({ data: new ArrayBuffer(2) });
    expect(client.getState().lastError).toMatch(/non-text frame/);
  });

  it('records an abnormal close code, and clears it once reconnected', () => {
    const { client, timers, f, connect } = setup();
    const s = connect();
    s.drop(1008, 'policy');
    expect(client.getState().lastError).toMatch(/1008: policy/);
    timers.fireTimeout();
    f.last().accept();
    f.last().deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(client.getState().lastError).toBeNull();
  });
});

describe('pauseRemote / resumeRemote (IME composition)', () => {
  it('holds remote changes, still processes acks, then applies in order', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    const b = new Doc('B');
    const ops = b.insertText(0, 'ab');
    client.pauseRemote();
    s.deliver({ type: 'op', from: 'B', ops: [ops[0]!] });
    s.deliver({ type: 'op', from: 'B', ops: [ops[1]!] });
    expect(client.doc.text()).toBe('');
    type('x');
    timers.frame();
    s.deliver({ type: 'ack', site: 'A', seq: 1 });
    expect(client.getState().unacked).toBe(0); // acks flow during composition
    client.resumeRemote();
    expect([...client.doc.text()].sort().join('')).toBe('abx');
  });

  it('resume without pause is a no-op', () => {
    const { client } = setup();
    expect(() => client.resumeRemote()).not.toThrow();
  });
});

describe('subscribe', () => {
  it('notifies on state changes and stops after unsubscribe/destroy', () => {
    const { client, connect, type } = setup();
    let n = 0;
    const off = client.subscribe(() => n++);
    connect();
    expect(n).toBeGreaterThan(0);
    const before = n;
    type('a');
    expect(n).toBeGreaterThan(before);
    off();
    const after = n;
    type('b');
    expect(n).toBe(after);
    client.destroy();
    expect(client.getState().status).toBe('offline');
  });
});

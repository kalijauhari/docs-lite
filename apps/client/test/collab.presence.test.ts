/**
 * CollabClient presence + heartbeat, with fake sockets and a manual clock: no real time, no network.
 */
import { describe, expect, it } from 'vitest';
import { Doc, type Op } from '@docs-lite/crdt';
import { CLOSE, HEARTBEAT_REASON, LIMITS, SUPERSEDED_REASON, parseClientMessage, type ClientMessage, type CursorState, type PeerInfo } from '@docs-lite/protocol';
import { CLIENT_CLOSE_NO_PONG, CollabClient, PRESENCE_MIN_GAP_MS, PRESENCE_TRAILING_MS } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { ManualTimers, socketFactory, type FakeSocket } from './fakes.js';
import { SimTextarea } from './sim.js';

const HB = 10_000;
const HB_TIMEOUT = 15_000;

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
    heartbeatIntervalMs: HB,
    heartbeatTimeoutMs: HB_TIMEOUT,
    ...over,
  });
  const connect = (serverHas = 0, peers: PeerInfo[] = []): FakeSocket => {
    const s = f.last();
    s.accept();
    s.deliver({ type: 'sync', ops: [], stateVector: {} });
    s.deliver({ type: 'ack', site: 'A', seq: serverHas });
    s.deliver({ type: 'presence', full: true, peers: [info('A', 'Ann'), ...peers] });
    return s;
  };
  const type = (text: string, at = client.doc.length): Op[] => {
    const ops = client.doc.insertText(at, text);
    client.localOps(ops);
    return ops;
  };
  return { client, timers, f, connect, type };
}

const info = (site: string, name = site, cursor: CursorState | null = null): PeerInfo => ({ site, name, color: '#1c7ed6', cursor });
const presenceMsgs = (s: FakeSocket) => s.sent.filter((m): m is Extract<ClientMessage, { type: 'presence' }> => m.type === 'presence');
const caret = (doc: Doc, pos: number): CursorState => ({ head: doc.anchorAt(pos), anchor: doc.anchorAt(pos) });

describe('peer table', () => {
  it('full replaces, upserts merge by site, leave removes, and our own record is kept in the table', () => {
    const { client, connect } = setup();
    const s = connect(0, [info('B', 'Bob')]);
    expect([...client.getState().peers.keys()].sort()).toEqual(['A', 'B']);
    s.deliver({ type: 'presence', full: false, peers: [info('B', 'Bobby'), info('C')] });
    expect([...client.getState().peers.keys()].sort()).toEqual(['A', 'B', 'C']);
    expect(client.getState().peers.get('B')?.name).toBe('Bobby');
    s.deliver({ type: 'leave', site: 'B' });
    expect([...client.getState().peers.keys()].sort()).toEqual(['A', 'C']);
    s.deliver({ type: 'presence', full: true, peers: [info('A')] });
    expect([...client.getState().peers.keys()]).toEqual(['A']);
  });

  it('notifies subscribers when the peer table changes', () => {
    const { client, connect } = setup();
    const s = connect();
    let n = 0;
    client.subscribe(() => n++);
    s.deliver({ type: 'presence', full: false, peers: [info('B')] });
    expect(n).toBe(1);
  });

  it('remote cursors never include ourselves', () => {
    const { client, connect, type } = setup();
    const s = connect();
    type('hello');
    s.deliver({ type: 'presence', full: false, peers: [info('A', 'Ann', caret(client.doc, 2)), info('B', 'Bob', caret(client.doc, 3))] });
    expect([...client.remoteCursors().keys()]).toEqual(['B']);
  });
});

describe('remote cursors are re-resolved against the CURRENT document', () => {
  it('a remote edit that arrives AFTER the presence message moves the cursor', () => {
    const { client, connect, type } = setup();
    const s = connect();
    const ops = type('hello');
    s.deliver({ type: 'presence', full: false, peers: [info('B', 'Bob', caret(client.doc, 2))] });
    expect(client.remoteCursors().get('B')).toMatchObject({ start: 2, end: 2 });

    const c = new Doc('C');
    c.applyAll(ops);
    s.deliver({ type: 'op', from: 'C', ops: c.insertText(0, 'XX') }); // no new presence message
    expect(client.doc.text()).toBe('XXhello');
    expect(client.remoteCursors().get('B')).toMatchObject({ start: 4, end: 4 });
  });

  it('a LOCAL edit before the cursor moves it too', () => {
    const { client, connect, type } = setup();
    const s = connect();
    type('hello');
    s.deliver({ type: 'presence', full: false, peers: [info('B', 'Bob', caret(client.doc, 3))] });
    type('>>', 0);
    expect(client.remoteCursors().get('B')).toMatchObject({ start: 5, end: 5 });
  });

  it('is memoised: the same object until something changes', () => {
    const { client, connect, type } = setup();
    const s = connect();
    type('hello');
    s.deliver({ type: 'presence', full: false, peers: [info('B', 'Bob', caret(client.doc, 3))] });
    const a = client.remoteCursors();
    expect(client.remoteCursors()).toBe(a);
    type('!');
    expect(client.remoteCursors()).not.toBe(a);
  });

  it('hides a cursor whose anchor is not delivered yet, and shows it the moment the op arrives', () => {
    const { client, connect } = setup();
    const s = connect();
    const c = new Doc('C');
    const ops = c.insertText(0, 'abc');
    // C's presence overtook its ops (e.g. a rejected batch): anchor (C,3) is unknown here.
    s.deliver({ type: 'presence', full: false, peers: [info('C', 'Cy', caret(c, 3))] });
    expect(client.remoteCursors().get('C')).toBeNull();
    s.deliver({ type: 'op', from: 'C', ops: ops.slice(0, 2) });
    expect(client.remoteCursors().get('C')).toBeNull(); // still missing the third element
    s.deliver({ type: 'op', from: 'C', ops: ops.slice(2) });
    expect(client.remoteCursors().get('C')).toMatchObject({ start: 3, end: 3 });
  });

  it('a peer without a cursor has no entry', () => {
    const { client, connect } = setup();
    connect(0, [info('B')]);
    expect(client.remoteCursors().has('B')).toBe(false);
  });
});

describe('outgoing presence', () => {
  it('sends ANCHORS, never integer indexes: every presence frame passes the server validator', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    timers.advance(1000);
    type('héllo 😀');
    client.setCursor(caret(client.doc, 3), true);
    timers.frame();
    client.setCursor({ head: client.doc.anchorAt(6), anchor: client.doc.anchorAt(1) }, false);
    timers.advance(PRESENCE_TRAILING_MS);
    const sent = presenceMsgs(s);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const m of sent) {
      const parsed = parseClientMessage(JSON.stringify(m)); // throws on an index or any malformed anchor
      expect(parsed.type).toBe('presence');
      if (m.cursor) {
        for (const a of [m.cursor.head, m.cursor.anchor]) {
          expect(typeof a).toBe('object');
          expect(typeof a.site).toBe('string');
          expect(Number.isInteger(a.counter)).toBe(true);
        }
      }
    }
    expect(sent.at(-1)!.cursor).toEqual({ head: client.doc.anchorAt(6), anchor: client.doc.anchorAt(1) });
  });

  it('a selection-only change goes out on a ~50ms trailing edge, latest wins', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('hello world');
    timers.frame();
    timers.advance(1000);
    const before = presenceMsgs(s).length;

    client.setCursor(caret(client.doc, 1));
    timers.advance(PRESENCE_TRAILING_MS - 1);
    expect(presenceMsgs(s)).toHaveLength(before); // nothing yet
    client.setCursor(caret(client.doc, 4));
    client.setCursor(caret(client.doc, 7));
    timers.advance(1);
    const sent = presenceMsgs(s).slice(before);
    expect(sent).toHaveLength(1); // one frame for three changes
    expect(sent[0]!.cursor).toEqual(caret(client.doc, 7));
  });

  it('a change caused by the user\'s own edit is sent on the next frame, BEHIND the op frame', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    timers.advance(1000);
    const mark = s.sent.length;
    type('hi'); // schedules the op flush
    client.setCursor(caret(client.doc, 2), true);
    expect(s.sent.slice(mark)).toHaveLength(0); // nothing sent synchronously: typing never waits on the network
    timers.frame();
    const after = s.sent.slice(mark);
    expect(after.map((m) => m.type)).toEqual(['op', 'presence']); // ops first, presence second
    expect(after[1]).toMatchObject({ cursor: caret(client.doc, 2) });
  });

  it('presence flushes the outbox first even if it fires before the op frame does', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    timers.advance(1000);
    const mark = s.sent.length;
    type('hi');
    client.setCursor(caret(client.doc, 2), false);
    timers.advance(PRESENCE_TRAILING_MS); // the trailing presence timer fires; the op frame has not run
    const kinds = s.sent.slice(mark).map((m) => m.type);
    expect(kinds).toEqual(['op', 'presence']);
  });

  it('spaces presence frames at least PRESENCE_MIN_GAP_MS apart (stays under the server limit)', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('abcdef');
    timers.frame();
    timers.advance(1000);
    const base = presenceMsgs(s).length;

    client.setCursor(caret(client.doc, 1), true);
    timers.frame();
    expect(presenceMsgs(s)).toHaveLength(base + 1);
    client.setCursor(caret(client.doc, 2), true); // immediately after
    timers.frame();
    expect(presenceMsgs(s)).toHaveLength(base + 1); // held back
    timers.advance(PRESENCE_MIN_GAP_MS);
    timers.frame();
    expect(presenceMsgs(s)).toHaveLength(base + 2);
    expect(presenceMsgs(s).at(-1)!.cursor).toEqual(caret(client.doc, 2)); // and the last position is never lost
  });

  it('does not resend an unchanged cursor', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('abc');
    timers.frame();
    client.setCursor(caret(client.doc, 2));
    timers.advance(PRESENCE_TRAILING_MS);
    const n = presenceMsgs(s).length;
    client.setCursor(caret(client.doc, 2));
    timers.advance(1000);
    expect(presenceMsgs(s)).toHaveLength(n);
  });

  it('while offline, setCursor never throws or sends; the cursor is announced after the next join', () => {
    const { client, timers, f, connect, type } = setup();
    const s1 = connect();
    type('hello');
    timers.frame();
    s1.drop(1006);
    expect(() => client.setCursor(caret(client.doc, 3), true)).not.toThrow();
    timers.advance(10_000); // fires the reconnect timer
    const s2 = f.last();
    expect(s2).not.toBe(s1);
    expect(presenceMsgs(s2)).toHaveLength(0);
    s2.accept();
    s2.deliver({ type: 'sync', ops: [], stateVector: {} });
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(presenceMsgs(s2).at(-1)!.cursor).toEqual(caret(client.doc, 3));
  });

  it('after a reconnect the current cursor is re-sent exactly once, even though it did not change', () => {
    const { client, timers, f, connect, type } = setup();
    const s1 = connect();
    type('hello');
    timers.frame();
    client.setCursor(caret(client.doc, 2));
    timers.advance(PRESENCE_TRAILING_MS);
    expect(presenceMsgs(s1).at(-1)!.cursor).toEqual(caret(client.doc, 2));
    s1.drop(1006);
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'sync', ops: [], stateVector: {} });
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    const sent = presenceMsgs(s2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.cursor).toEqual(caret(client.doc, 2));
    timers.advance(5000);
    expect(presenceMsgs(s2)).toHaveLength(1); // no repeat
  });

  it('never touches the outbox, the state vector or the document', () => {
    const { client, timers, connect, type } = setup();
    const s = connect();
    type('abc');
    timers.frame();
    s.deliver({ type: 'ack', site: 'A', seq: 3 });
    const sv = JSON.stringify(client.doc.stateVector());
    const text = client.doc.text();
    for (let i = 0; i <= 3; i++) {
      client.setCursor(caret(client.doc, i), true);
      timers.advance(1000);
      timers.frame();
    }
    client.setName('Zed');
    timers.frame();
    s.deliver({ type: 'presence', full: false, peers: [info('B', 'Bob', caret(client.doc, 1))] });
    expect(client.pendingOps()).toHaveLength(0);
    expect(JSON.stringify(client.doc.stateVector())).toBe(sv);
    expect(client.doc.text()).toBe(text);
  });
});

describe('renaming', () => {
  it('sends the new name as a presence message and uses it for later joins', () => {
    const { client, timers, f, connect } = setup();
    const s1 = connect();
    timers.advance(1000);
    client.setName('Zed');
    timers.frame();
    expect(presenceMsgs(s1).at(-1)).toMatchObject({ name: 'Zed' });
    s1.drop(1006);
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    expect(s2.sent[0]).toMatchObject({ type: 'join', name: 'Zed' });
  });

  it('a rename made while offline rides on the next join and is not sent twice', () => {
    const { client, timers, f, connect } = setup();
    const s1 = connect();
    s1.drop(1006);
    client.setName('Offline Zed');
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    expect(s2.sent[0]).toMatchObject({ type: 'join', name: 'Offline Zed' });
    s2.deliver({ type: 'sync', ops: [], stateVector: {} });
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(presenceMsgs(s2).some((m) => m.name !== undefined)).toBe(false);
  });

  it('shows the SERVER sanitized name (it comes back through the peer table)', () => {
    const { client, connect } = setup();
    const s = connect();
    client.setName('  Zed\u0000 ');
    s.deliver({ type: 'presence', full: false, peers: [info('A', 'Zed')] });
    expect(client.getState().peers.get('A')?.name).toBe('Zed');
  });
});

describe('disconnect and reconnect', () => {
  it('wipes remote peers on every kind of disconnect: network drop, manual offline, server close', () => {
    for (const how of ['drop', 'offline', 'server-close'] as const) {
      const { client, connect } = setup();
      const s = connect(0, [info('B', 'Bob', null)]);
      expect(client.getState().peers.has('B')).toBe(true);
      if (how === 'drop') s.drop(1006);
      else if (how === 'offline') client.goOffline();
      else s.drop(1001, 'going away');
      expect(client.getState().peers.size, how).toBe(0);
      expect(client.remoteCursors().size, how).toBe(0);
    }
  });

  it('a peer that left while we were disconnected does not reappear after reconnecting', () => {
    const { client, timers, f, connect } = setup();
    const s1 = connect(0, [info('B'), info('C')]);
    s1.drop(1006);
    timers.fireTimeout();
    const s2 = f.last();
    s2.accept();
    s2.deliver({ type: 'sync', ops: [], stateVector: {} });
    s2.deliver({ type: 'ack', site: 'A', seq: 0 });
    expect(client.getState().peers.size).toBe(0); // joined, but the full list has not arrived: no stale peers
    s2.deliver({ type: 'presence', full: true, peers: [info('A'), info('C')] }); // B left meanwhile
    expect([...client.getState().peers.keys()].sort()).toEqual(['A', 'C']);
  });
});

describe('heartbeat', () => {
  it('pings every interval while joined', () => {
    const { timers, connect } = setup();
    const s = connect();
    const pings = () => s.sent.filter((m) => m.type === 'ping').length;
    expect(pings()).toBe(0);
    timers.advance(HB);
    expect(pings()).toBe(1);
    s.deliver({ type: 'pong' });
    timers.advance(HB);
    s.deliver({ type: 'pong' });
    expect(pings()).toBe(2);
  });

  it('abandons the socket and reconnects when no pong arrives within the timeout', () => {
    const { client, timers, f, connect } = setup();
    const s = connect(0, [info('B')]);
    timers.advance(HB); // ping #1 at t=10s
    timers.advance(HB_TIMEOUT - 1);
    expect(client.getState().status).toBe('online'); // not yet
    timers.advance(1);
    expect(client.getState().status).toBe('connecting');
    expect(s.closedByClient).toEqual({ code: CLIENT_CLOSE_NO_PONG, reason: HEARTBEAT_REASON });
    expect(client.getState().peers.size).toBe(0); // the peers it reported are no longer trustworthy
    expect(timers.pendingTimeouts).toBe(1); // a reconnect is scheduled
    timers.fireTimeout();
    expect(f.sockets).toHaveLength(2);
  });

  it('a pong inside the window keeps the connection', () => {
    const { client, timers, connect } = setup();
    const s = connect();
    timers.advance(HB); // ping #1
    expect(s.sent.filter((m) => m.type === 'ping')).toHaveLength(1);
    timers.advance(HB_TIMEOUT - 1); // just inside the window
    s.deliver({ type: 'pong' });
    timers.advance(1); // the old deadline passes
    expect(client.getState().status).toBe('online');
    expect(s.closedByClient).toBeNull();
  });

  it('ANY inbound frame proves liveness, not just pong (a big sync ahead of the pong must not kill a healthy link)', () => {
    const { client, timers, connect } = setup();
    const s = connect();
    timers.advance(HB); // ping #1
    timers.advance(HB_TIMEOUT - 1);
    s.deliver({ type: 'op', from: 'B', ops: [] });
    timers.advance(1);
    expect(client.getState().status).toBe('online');
    expect(s.closedByClient).toBeNull();
  });

  it('keeps pinging forever on a healthy link, and stops pinging after a disconnect', () => {
    const { timers, connect } = setup();
    const s = connect();
    for (let i = 0; i < 30; i++) {
      timers.advance(HB);
      s.deliver({ type: 'pong' });
    }
    expect(s.closedByClient).toBeNull();
    expect(s.sent.filter((m) => m.type === 'ping')).toHaveLength(30);
    s.drop(1006);
    const n = s.sent.length;
    expect(timers.pendingTimeouts).toBe(1); // only the reconnect timer: heartbeat timers are gone
    timers.advance(HB * 5);
    expect(s.sent).toHaveLength(n);
  });

  it('a late pong after the connection was abandoned is ignored (stale socket)', () => {
    const { client, timers, f, connect } = setup();
    const s = connect();
    timers.advance(HB + HB_TIMEOUT);
    timers.fireTimeout();
    const s2 = f.last();
    s.deliver({ type: 'presence', full: false, peers: [info('Ghost')] }); // from the abandoned socket
    expect(client.getState().peers.has('Ghost')).toBe(false);
    expect(s2).not.toBe(s);
  });

  it('uses the protocol defaults when not overridden', () => {
    expect(LIMITS.heartbeatIntervalMs).toBe(10_000);
    expect(LIMITS.heartbeatTimeoutMs).toBe(15_000);
    expect(LIMITS.heartbeatMissLimit).toBe(3);
  });
});

describe('superseded by another tab', () => {
  it('does NOT reconnect: stays offline with status "superseded" and an explanation', () => {
    const { client, timers, f, connect } = setup();
    const s = connect();
    s.drop(CLOSE.policy, SUPERSEDED_REASON);
    expect(client.getState().status).toBe('superseded');
    expect(client.getState().lastError).toMatch(/opened elsewhere/);
    expect(client.getState().peers.size).toBe(0);
    expect(timers.pendingTimeouts).toBe(0); // no retry scheduled
    timers.advance(10 * 60_000);
    expect(f.sockets).toHaveLength(1); // and nothing ever reconnects on its own
  });

  it('keeps accepting local edits while superseded, and keeps them queued', () => {
    const { client, connect, type } = setup();
    connect().drop(CLOSE.policy, SUPERSEDED_REASON);
    type('still typing');
    expect(client.doc.text()).toBe('still typing');
    expect(client.getState().unacked).toBe(12);
  });

  it('goOnline() is the only way back: it reconnects once and clears the message', () => {
    const { client, f, connect } = setup();
    connect().drop(CLOSE.policy, SUPERSEDED_REASON);
    client.goOnline();
    expect(f.sockets).toHaveLength(2);
    expect(client.getState().lastError).toBeNull();
    expect(client.getState().status).toBe('connecting');
  });

  it('a 1008 with ANY OTHER reason (e.g. a protocol error) still reconnects normally', () => {
    const { client, timers, f, connect } = setup();
    connect().drop(CLOSE.policy, 'invalid JSON');
    expect(client.getState().status).toBe('connecting');
    timers.fireTimeout();
    expect(f.sockets).toHaveLength(2);
  });

  it('a heartbeat-evicted client (4000) reconnects normally', () => {
    const { client, timers, f, connect } = setup();
    connect().drop(CLOSE.heartbeat, HEARTBEAT_REASON);
    expect(client.getState().status).toBe('connecting');
    timers.fireTimeout();
    expect(f.sockets).toHaveLength(2);
  });
});

describe('controller -> presence wiring (anchors, not indexes)', () => {
  function withEditor() {
    const s = setup();
    const ctrl = new EditorController(s.client);
    const ta = new SimTextarea(ctrl);
    const sock = s.connect();
    s.timers.advance(1000);
    return { ...s, ctrl, ta, sock };
  }

  it('typing publishes the caret anchored on the element just typed, right behind the op frame', () => {
    const { client, timers, ta, sock } = withEditor();
    const mark = sock.sent.length;
    ta.type('hello');
    timers.frame();
    const after = sock.sent.slice(mark);
    expect(after.map((m) => m.type)).toEqual(['op', 'presence']);
    const cursor = (after[1] as Extract<ClientMessage, { type: 'presence' }>).cursor!;
    expect(cursor.head).toEqual(client.doc.anchorAt(5));
    expect(cursor.anchor).toEqual(client.doc.anchorAt(5));
  });

  it('moving the caret without editing publishes the new anchors on the trailing edge', () => {
    const { client, timers, ctrl, ta, sock } = withEditor();
    ta.type('hello world');
    timers.frame();
    timers.advance(1000);
    const n = presenceMsgs(sock).length;
    ta.select(2, 7);
    ctrl.selectionChanged({ ...ta.sel });
    timers.advance(PRESENCE_TRAILING_MS);
    const sent = presenceMsgs(sock);
    expect(sent).toHaveLength(n + 1);
    expect(sent.at(-1)!.cursor).toEqual({ anchor: client.doc.anchorAt(2), head: client.doc.anchorAt(7) });
  });

  it('a backward selection puts the caret (head) on the START', () => {
    const { client, timers, ctrl, ta, sock } = withEditor();
    ta.type('hello world');
    timers.frame();
    timers.advance(1000);
    ta.select(2, 7, 'backward');
    ctrl.selectionChanged({ ...ta.sel });
    timers.advance(PRESENCE_TRAILING_MS);
    expect(presenceMsgs(sock).at(-1)!.cursor).toEqual({ anchor: client.doc.anchorAt(7), head: client.doc.anchorAt(2) });
  });

  it('ignores selection events while composing (the DOM holds interim IME text the doc does not have)', () => {
    const { timers, ctrl, ta, sock } = withEditor();
    ta.type('ab');
    timers.frame();
    timers.advance(1000);
    const n = presenceMsgs(sock).length;
    ta.compositionStart();
    ta.compose('かな');
    ctrl.selectionChanged({ start: 2, end: 4, direction: 'none' });
    timers.advance(1000);
    expect(presenceMsgs(sock)).toHaveLength(n);
  });

  it('emoji: a caret after a ZWJ family emoji anchors on its LAST code point', () => {
    const { client, timers, ta, sock } = withEditor();
    const family = '👨‍👩‍👧';
    ta.type(`x${family}y`);
    timers.frame();
    timers.advance(1000);
    ta.select(1 + family.length);
    const ctrlSel = { ...ta.sel };
    // caret between the family emoji and "y"
    ta.ctrl.selectionChanged(ctrlSel);
    timers.advance(PRESENCE_TRAILING_MS);
    expect(presenceMsgs(sock).at(-1)!.cursor!.head).toEqual(client.doc.anchorAt(6));
  });



  it('REGRESSION (found by the fuzz): when a remote delete re-anchors MY caret, the new anchor is re-announced', () => {
    // Without this, peers keep drawing me on the tombstone X while my own caret sits after X's surviving
    // predecessor; a concurrent insert between the two then lands on the wrong side of my caret for them.
    const { client, timers, ctrl, ta, sock } = withEditor();
    ta.type('abc');
    timers.frame();
    timers.advance(1000);
    ta.select(2); // caret between "b" and "c"
    ctrl.selectionChanged({ ...ta.sel });
    timers.advance(PRESENCE_TRAILING_MS);
    const bId = client.doc.anchorAt(2);
    expect(presenceMsgs(sock).at(-1)!.cursor!.head).toEqual(bId);

    const remote = new Doc('R');
    remote.applyAll(client.doc.opsSince({})!);
    const del = remote.deleteRange(1, 1); // delete "b": my caret's anchor is now a tombstone
    client.wrapRemote(() => void client.doc.applyAll(del));
    expect(client.doc.text()).toBe('ac');
    timers.advance(PRESENCE_TRAILING_MS);

    const last = presenceMsgs(sock).at(-1)!.cursor!;
    expect(last.head).toEqual(client.doc.anchorAt(1)); // "a": a live element, no longer the tombstone
    expect(last.head).not.toEqual(bId);
  });
});

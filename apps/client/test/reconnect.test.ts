/**
 * The reconnect correctness checklist. One test (or a tight group) per way a connection can end, each aimed at an
 * exact point that the randomised simulator can only hit by luck.
 *
 * The real `CollabClient` talks to the real relay through `Link` (test/link.ts): every frame waits in a queue until the
 * test delivers it, so "the relay has stored the batch and written the ack, but the ack has not arrived" is a
 * state a test can ask for, not hope for. No sleeps; time is ManualTimers / ManualScheduler.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { LIMITS, SUPERSEDED_REASON } from '@docs-lite/protocol';
import { DOC, TestWorld, type TestClient, type WorldOptions } from './link.js';

const worlds: TestWorld[] = [];
async function world(opts: WorldOptions = {}): Promise<TestWorld> {
  const w = await new TestWorld(opts).start();
  worlds.push(w);
  return w;
}
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((w) => w.stop()));
});

const seqs = (c: TestClient, linkIndex = -1): number[] => (linkIndex === -1 ? c.link() : c.link()).ops().map((o) => o.seq);
const noErrors = (w: TestWorld): void => expect(w.log.filter((l) => /ERROR|protocol error|internal error/.test(l))).toEqual([]);

/** Type, then let the batching frame run so the op frame is WRITTEN (and sits in the link's queue). */
function typeAndWrite(c: TestClient, text: string): void {
  c.type(text);
  c.timers.frame();
}

/**
 * Let `ms` of time pass in 1 s steps, delivering traffic between steps, like a real network would. (One big
 * `advance` would run a heartbeat and its pong deadline back to back, before any pong could arrive.)
 */
function passTime(w: TestWorld, clients: TestClient[], ms: number, each: () => void = () => undefined): void {
  for (let t = 0; t < ms; t += 1000) {
    for (const c of clients) c.timers.advance(1000);
    w.sched.advance(1000);
    each();
    w.settle();
  }
}

describe('1. a disconnect before, during and after an ack', () => {
  it('BEFORE: the relay never saw the batch -> the client resends all of it, stored exactly once', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'abc');
    const l1 = a.link();
    expect(l1.opFrames()).toHaveLength(1);
    l1.cut(); // the frame was written to the socket but died in flight

    expect(a.client.getState().status).toBe('connecting');
    expect(w.logSeqs()).toEqual([]); // the relay really never saw it
    const l2 = a.reconnect();
    w.settle();

    expect(seqs(a)).toEqual([1, 2, 3]); // resent on the new link, once
    expect(l2.opFrames()).toHaveLength(1);
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3']);
    expect(a.client.pendingOps()).toHaveLength(0);
    expect(w.rebuilt().text()).toBe('abc');
    noErrors(w);
  });

  it('DURING: the relay stored the batch and wrote the ack, which was lost -> NOTHING is resent, stored once', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'abc');
    const l1 = a.link();
    l1.deliverToServer(); // the relay persists and writes the ack ...
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3']);
    expect(l1.sentToClient.some((m) => m.type === 'ack' && m.seq === 3)).toBe(true);
    expect(a.client.pendingOps()).toHaveLength(3); // ... but the client has not got it
    l1.cut(); // the ack dies on the wire

    const l2 = a.reconnect();
    w.settle();

    // The join ack on the new link says "I have A up to 3": that is how the lost ack is recovered.
    expect(a.client.pendingOps()).toHaveLength(0);
    expect(l2.ops()).toEqual([]); // nothing was resent
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3']);
    noErrors(w);
  });

  it('DURING (partial): the relay stored the first of two batches only -> exactly the rest is resent', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'ab');
    typeAndWrite(a, 'cd');
    const l1 = a.link();
    expect(l1.opFrames()).toHaveLength(2);
    l1.deliverUntilOpFrames(1); // the relay stores A:1-2 and writes ack(2); batch 2 is still on the wire
    expect(w.logSeqs()).toEqual(['A:1', 'A:2']);
    l1.cut();

    const l2 = a.reconnect();
    w.settle();

    expect(l2.ops().map((o) => o.seq)).toEqual([3, 4]); // 1-2 are NOT resent
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3', 'A:4']);
    expect(a.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  });

  it('AFTER: the ack arrived, then the link died -> nothing to resend; later offline edits go out alone', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'abc');
    const l1 = a.link();
    l1.deliverToServer();
    l1.deliverToClient(); // the ack is received
    expect(a.client.pendingOps()).toHaveLength(0);
    l1.cut();

    a.type('d'); // typed while the link is down
    a.timers.frame();
    expect(a.client.pendingOps().map((o) => o.seq)).toEqual([4]);
    const l2 = a.reconnect();
    w.settle();

    expect(l2.ops().map((o) => o.seq)).toEqual([4]);
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3', 'A:4']);
    expect(w.rebuilt().text()).toBe('abcd');
    noErrors(w);
  });

  it('another client sees every op exactly once whichever way the first link died', async () => {
    const w = await world();
    const a = w.join('A');
    const b = w.join('B');
    typeAndWrite(a, 'abc');
    a.link().deliverToServer();
    a.link().cut(); // stored + broadcast to B, ack lost
    a.reconnect();
    w.settle();
    expect(b.ta.value).toBe('abc');
    expect(b.client.doc.sameStateAs(a.client.doc)).toBe(true);
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3']);
  });
});

describe('2. the server restarts while the client is offline', () => {
  it('everyone rejoins a freshly loaded room from SQLite; offline and in-flight edits all arrive once', async () => {
    const w = await world({ store: 'sqlite' });
    const a = w.join('A');
    const b = w.join('B');
    a.type('hello');
    w.settle();

    a.client.goOffline();
    a.type(' from A'); // offline edit
    a.timers.frame();
    typeAndWrite(b, ' from B'); // B's frame is written but never delivered: the server dies first

    expect(w.relay.roomCount()).toBe(1);
    await w.restartRelay(); // the old process is gone; a NEW relay loads the room from the database
    expect(w.relay.roomCount()).toBe(0); // fresh: nothing in memory yet
    expect(w.logSeqs().every((s) => s.startsWith('A:'))).toBe(true); // only A's first five ops were durable

    a.client.goOnline();
    a.link().open();
    b.reconnect();
    w.settle();

    expect(w.relay.roomCount()).toBe(1); // loaded from the store by the first join
    const text = a.client.doc.text();
    expect(text).toContain('hello');
    expect(text).toContain(' from A');
    expect(text).toContain(' from B');
    expect(b.client.doc.text()).toBe(text);
    expect(w.rebuilt().text()).toBe(text); // and the database agrees
    const log = w.logSeqs();
    expect(new Set(log).size).toBe(log.length); // no op stored twice
    expect(log).toHaveLength(5 + ' from A'.length + ' from B'.length);
    expect(a.client.pendingOps()).toHaveLength(0);
    expect(b.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  });

  it('a client that was fully synced before the restart rejoins with an (empty) ops diff, not a snapshot', async () => {
    const w = await world({ store: 'sqlite' });
    const a = w.join('A');
    a.type('hello');
    w.settle();
    await w.restartRelay();
    const l = a.reconnect();
    w.settle();
    expect(l.firstSync()?.snapshot).toBeUndefined();
    expect(l.firstSync()?.ops).toEqual([]);
    expect(a.client.getState().status).toBe('online');
    expect(w.rebuilt().text()).toBe('hello');
  });
});

describe('3. reconnecting behind the compaction floor vs not', () => {
  /** A and B online with A's "hello" synced; A then goes offline and types "Z" locally. snapshotEveryOps = 10. */
  async function setup() {
    const w = await world({ snapshotEveryOps: 10 });
    const a = w.join('A');
    const b = w.join('B');
    a.type('hello'); // 5 ops
    w.settle();
    a.client.goOffline();
    a.type('Z');
    a.timers.frame();
    return { w, a, b };
  }

  it('NOT behind (the log still covers the gap): an ops diff, no snapshot', async () => {
    const { w, a, b } = await setup();
    b.type('abc'); // 8 ops since the snapshot < 10: no compaction yet
    w.settle();
    expect(w.durable.loadSnapshot(DOC)).toBeNull();

    a.client.goOnline();
    const l = a.link();
    l.open();
    w.settle();

    const sync = l.firstSync()!;
    expect(sync.snapshot).toBeUndefined();
    expect(sync.ops).toHaveLength(3);
    expect(a.client.doc.text()).toBe(b.client.doc.text());
    expect(a.client.doc.text()).toContain('Z');
    expect(a.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  });

  it('BEHIND the floor (the relay compacted what A is missing): a snapshot, and A keeps its offline edit', async () => {
    const { w, a, b } = await setup();
    b.type('x'.repeat(12)); // crosses snapshotEveryOps: the log below the snapshot is deleted
    w.settle();
    expect(w.durable.loadSnapshot(DOC)).not.toBeNull();
    expect(w.durable.opsSince(DOC, a.client.doc.stateVector())).toBeNull(); // the log really cannot cover A's gap

    a.client.goOnline();
    const l = a.link();
    l.open();
    w.settle();

    const sync = l.firstSync()!;
    expect(sync.snapshot).toBeDefined();
    expect(sync.ops).toBeUndefined();
    expect(a.client.doc.text()).toBe(b.client.doc.text());
    expect(a.client.doc.text()).toContain('Z'); // the unacked offline edit survived the snapshot merge
    expect(a.client.doc.text()).toContain('x'.repeat(12));
    expect(a.client.pendingOps()).toHaveLength(0);
    expect(w.durable.stateVector(DOC)).toMatchObject({ A: 6, B: 12 }); // and it was stored
    expect(w.rebuilt().text()).toBe(a.client.doc.text());
    noErrors(w);
  });

  it('EXACTLY AT the floor is not behind it: compaction happened, but A has everything below it -> ops diff', async () => {
    const w = await world({ snapshotEveryOps: 10 });
    const a = w.join('A');
    const b = w.join('B');
    a.type('hello');
    w.settle();
    b.type('x'.repeat(12)); // compaction happens while A is ONLINE, so A receives every op
    w.settle();
    expect(w.durable.loadSnapshot(DOC)).not.toBeNull();
    a.client.goOffline();
    b.type('yz');
    w.settle();

    a.client.goOnline();
    const l = a.link();
    l.open();
    w.settle();

    const sync = l.firstSync()!;
    expect(sync.snapshot).toBeUndefined();
    expect(sync.ops).toHaveLength(2);
    expect(a.client.doc.text()).toBe(b.client.doc.text());
    noErrors(w);
  });
});

describe('4. a `resync` arriving around a reconnect', () => {
  it('mid-reconnect (before the join ack): no ops are sent on the unjoined link; they follow the ack, once', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'ab');
    typeAndWrite(a, 'cde');
    const l1 = a.link();
    l1.deliverUntilOpFrames(1); // the relay stored A:1-2 (its ack is lost with the link)
    l1.cut();

    const l2 = a.reconnect();
    l2.deliverToServer(); // the join reaches the relay, which answers sync + ack(2) + presence ...
    // ... and a `resync` (consistent with what the relay really has: it holds A up to 2) overtakes them.
    l2.toClient.unshift({ kind: 'frame', data: JSON.stringify({ type: 'resync', site: 'A', fromSeq: 3 }) });
    l2.deliverToClient(1);

    expect(a.client.getState().status).toBe('connecting'); // not joined yet
    expect(l2.ops()).toEqual([]); // so nothing may be sent yet
    w.settle();

    expect(a.client.getState().status).toBe('online');
    expect(l2.ops().map((o) => o.seq)).toEqual([3, 4, 5]); // exactly once, after the ack
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3', 'A:4', 'A:5']);
    expect(a.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  });

  it('a late `resync` on a link the client has already abandoned is ignored', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'ab');
    const l1 = a.link();
    a.client.goOffline(); // detaches l1
    l1.inject({ type: 'resync', site: 'A', fromSeq: 1 });
    l1.deliverToClient(); // delivered to a dead socket: the client must not react
    expect(a.client.getState()).toMatchObject({ status: 'offline', lastError: null });
    expect(w.net.linksOf('A')).toHaveLength(1); // no reconnect either
  });

  it('right after a reconnect, a REAL gap makes the relay resync and the client resends from the gap', async () => {
    const w = await world();
    const a = w.join('A');
    typeAndWrite(a, 'ab');
    w.settle();
    a.link().cut();
    a.reconnect();
    w.settle();
    expect(a.client.getState().status).toBe('online');

    const l = a.link();
    typeAndWrite(a, 'x'); // A:3
    typeAndWrite(a, 'y'); // A:4
    // The first of the two batches never reaches the relay (not something TCP does; it is what resync is FOR).
    const firstOp = l.toServer.findIndex((d) => (JSON.parse(d) as { type: string }).type === 'op');
    l.toServer.splice(firstOp, 1);
    w.settle();

    expect(l.sentToClient.some((m) => m.type === 'resync' && m.fromSeq === 3)).toBe(true);
    expect(w.logSeqs()).toEqual(['A:1', 'A:2', 'A:3', 'A:4']); // in order, once each
    expect(a.client.pendingOps()).toHaveLength(0);
    expect(w.rebuilt().text()).toBe('abxy');
    noErrors(w);
  });
});

describe('5. superseded (1008) does not reconnect-loop', () => {
  it('the displaced tab goes to "superseded" and stays quiet; the new tab is never evicted back', async () => {
    const w = await world();
    const t1 = w.join('A', 'tab1');
    const t2 = w.join('A', 'tab2'); // the same identity opened in a second tab
    expect(t1.link().closedByRelay).toBe(1008);
    expect(t1.client.getState().status).toBe('superseded');
    expect(t2.client.getState().status).toBe('online');
    expect(t1.timers.pendingTimeouts).toBe(0); // no retry armed

    // Ten minutes pass, the browser says "online" a few times: still nothing.
    passTime(w, [t1, t2], 10 * 60_000, () => t1.client.networkChanged(true));
    expect(w.net.linksOf('tab1')).toHaveLength(1);
    expect(w.net.linksOf('tab2')).toHaveLength(1);
    expect(t1.client.getState().status).toBe('superseded');
    expect(t2.client.getState().status).toBe('online');
    expect(t1.link().sentToClient.some((m) => m.type === 'error')).toBe(false);
  });

  it('"Go online" in the displaced tab takes over ONCE; the tab it displaces does not fight back', async () => {
    const w = await world();
    const t1 = w.join('A', 'tab1');
    const t2 = w.join('A', 'tab2');
    t1.client.goOnline(); // the user chooses to take over
    t1.link().open();
    w.settle();

    expect(t1.client.getState().status).toBe('online');
    expect(t2.client.getState().status).toBe('superseded');
    passTime(w, [t1, t2], 10 * 60_000);
    expect(w.net.linksOf('tab1')).toHaveLength(2); // the original and the takeover, nothing since
    expect(w.net.linksOf('tab2')).toHaveLength(1);
    expect(t1.client.getState().status).toBe('online');
    expect(t2.client.getState().status).toBe('superseded');
    void SUPERSEDED_REASON;
  });

  it('REGRESSION (sim seed 59): a STALE join from a connection the client already abandoned must not evict its live one', async () => {
    // The client opens connection 1, the browser reports "offline" before its join has crossed the network, the client
    // abandons it and reconnects (connection 2, joined and online). Connection 1's join then finally arrives. Different TCP
    // connections do not keep order between them, so that is legal. Before the fix the relay took it for a second tab:
    // it closed the LIVE connection 2 with 1008 "superseded" and the client, correctly obeying, stayed offline for good.
    const w = await world();
    const a = w.add('A');
    a.client.goOnline();
    const l1 = a.link();
    l1.slow = true; // what the client hangs up on keeps crawling towards the relay
    l1.open();
    expect(l1.toServer).toHaveLength(1); // the join, written but not delivered
    a.client.networkChanged(false); // abandons l1
    const l2 = a.reconnect();
    l2.pump();
    expect(a.client.getState().status).toBe('online');

    l1.deliverToServer(); // the stale join arrives AFTER connection 2 holds the site
    l2.pump();

    expect(l2.closedByRelay).toBeNull(); // the live connection was left alone
    expect(l1.closedByRelay).toBe(1008); // the stale one was refused
    expect(a.client.getState()).toMatchObject({ status: 'online', lastError: null });
    expect(w.relay.peers(DOC).map((p) => p.site)).toEqual(['A']);
    expect(w.log.some((m) => m.includes('stale join'))).toBe(true);

    // and the client is genuinely usable: an edit made now reaches the store
    a.type('still here');
    w.settle();
    expect(w.logSeqs()).toHaveLength('still here'.length);
    expect(a.client.pendingOps()).toHaveLength(0);
  });

  it('a genuinely NEWER connection with the same site id still takes over (the guard does not break real supersede)', async () => {
    const w = await world();
    const t1 = w.join('A', 'tab1');
    const t2 = w.join('A', 'tab2'); // accepted later, so its id is higher
    expect(t1.client.getState().status).toBe('superseded');
    expect(t2.client.getState().status).toBe('online');
    expect(w.log.some((m) => m.includes('stale join'))).toBe(false);
  });
});

describe('6. remote ops arrive while the user edits offline: they merge on reconnect and the caret holds', () => {
  async function twoWithText() {
    const w = await world();
    const a = w.join('A');
    const b = w.join('B');
    a.type('hello world');
    w.settle();
    expect(b.ta.value).toBe('hello world');
    return { w, a, b };
  }

  it('a collapsed caret stays glued to the text it was next to', async () => {
    const { w, a, b } = await twoWithText();
    a.client.goOffline();
    a.ta.selectCp(5);
    a.ctrl.selectionChanged({ ...a.ta.sel });
    a.ta.type('!'); // "hello! world", caret right after the "!"
    expect(a.ta.value).toBe('hello! world');

    // Meanwhile B edits before, at, and after A's caret. A is offline: it sees none of it.
    b.ta.selectCp(0);
    b.ta.type('[B]');
    b.ta.selectCp(8); // right after "hello" in "[B]hello world"
    b.ta.type('?');
    b.type(' end');
    w.settle();
    expect(a.ta.value).toBe('hello! world');

    a.client.goOnline();
    const l = a.link();
    l.open();
    w.settle();

    const text = a.client.doc.text();
    expect(l.firstSync()?.ops?.length).toBeGreaterThan(0); // an ops diff, merged into the live document
    expect(b.client.doc.text()).toBe(text);
    expect(text).toContain('[B]');
    expect(text).toContain('?');
    expect(text.endsWith(' end')).toBe(true);
    expect(a.ta.value).toBe(text);
    const bang = text.indexOf('!');
    expect(a.ta.sel).toMatchObject({ start: bang + 1, end: bang + 1 }); // moved right by B's "[B]", still after "!"
    expect(a.client.doc.sameStateAs(b.client.doc)).toBe(true);
    expect(a.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  });

  it('a non-collapsed selection keeps covering the same words', async () => {
    const { w, a, b } = await twoWithText();
    a.client.goOffline();
    a.ta.selectCp(0);
    a.ta.type('#'); // offline edit at the front: "#hello world"
    a.ta.selectCp(7, 12); // "world"
    a.ctrl.selectionChanged({ ...a.ta.sel });
    expect(a.ta.value.slice(a.ta.sel.start, a.ta.sel.end)).toBe('world');

    b.ta.selectCp(0);
    b.ta.type('>>> '); // lands before everything
    b.ta.selectCp(b.ta.value.indexOf('world') - 1); // before the SPACE that precedes the selected word
    b.ta.type('big');
    b.type(' wide'); // after the selected word
    w.settle();

    a.client.goOnline();
    a.link().open();
    w.settle();

    const text = a.client.doc.text();
    expect(b.client.doc.text()).toBe(text);
    expect(text).toContain('#');
    expect(text).toContain('>>> ');
    expect(text).toContain('big');
    expect(text.endsWith(' wide')).toBe(true);
    // Text inserted strictly OUTSIDE the selection, on either side, moves it but never changes what it covers.
    expect(a.ta.value.slice(a.ta.sel.start, a.ta.sel.end)).toBe('world');
    noErrors(w);
  });
});

describe('7. 10,000 offline ops flush in order, in frames within the limits, without duplicates', () => {
  for (const siteLength of [1, LIMITS.maxSiteIdLength]) {
    it(`site id of ${siteLength} char(s): ${siteLength === 1 ? 'split by op count' : 'split by BYTES (a 64-char id makes 5000 ops exceed 1 MB)'}`, async () => {
      const site = 'A'.repeat(siteLength);
      const w = await world();
      const a = w.join(site);
      const b = w.join('B');
      a.client.goOffline();
      a.ta.paste('x'.repeat(10_000));
      a.timers.frame();
      expect(a.client.pendingOps()).toHaveLength(10_000);
      expect(w.net.linksOf(site)).toHaveLength(1); // nothing was sent while offline

      a.client.goOnline();
      const l = a.link();
      l.open();
      w.settle();

      const frames = l.opFrames();
      const flat = frames.flatMap((f) => f.ops.map((o) => o.seq));
      expect(flat).toEqual(Array.from({ length: 10_000 }, (_, i) => i + 1)); // in order, no gaps, no duplicates
      for (const f of frames) expect(f.ops.length).toBeLessThanOrEqual(LIMITS.maxOpsPerMessage);
      expect(Math.max(...l.frameBytes)).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
      expect(l.closedByRelay).toBeNull(); // the relay never had to close this link for an oversized frame
      expect(frames.length).toBeGreaterThanOrEqual(siteLength === 1 ? 2 : 6);

      expect(w.logSeqs()).toEqual(Array.from({ length: 10_000 }, (_, i) => `${site}:${i + 1}`));
      expect(a.client.pendingOps()).toHaveLength(0);
      expect(b.client.doc.text()).toBe('x'.repeat(10_000));
      noErrors(w);
    }, 60_000);
  }

  it('a link that dies in the middle of the flush resumes where the relay stopped, not from the start', async () => {
    const w = await world();
    const a = w.join('A');
    a.client.goOffline();
    a.ta.paste('x'.repeat(10_000));
    a.timers.frame();
    a.client.goOnline();
    const l1 = a.link();
    l1.open();
    l1.deliverToServer(); // join
    l1.deliverToClient(); // sync + ack: the client now flushes everything
    expect(l1.opFrames().length).toBeGreaterThanOrEqual(2);
    l1.deliverUntilOpFrames(1); // only the first frame reaches the relay
    const stored = w.logSeqs().length;
    expect(stored).toBeGreaterThan(0);
    expect(stored).toBeLessThan(10_000);
    l1.cut();

    const l2 = a.reconnect();
    w.settle();

    expect(l2.ops()[0]!.seq).toBe(stored + 1); // resumes exactly after what the relay holds
    expect(w.logSeqs()).toHaveLength(10_000);
    expect(new Set(w.logSeqs()).size).toBe(10_000);
    expect(a.client.pendingOps()).toHaveLength(0);
    noErrors(w);
  }, 60_000);
});

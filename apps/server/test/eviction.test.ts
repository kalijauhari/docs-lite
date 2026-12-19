/**
 * A connection the relay has already EVICTED (heartbeat) is detached and told to close. Frames that were already in
 * its socket buffer when the sweep ran still get delivered afterwards (a stalled event loop runs the timer sweep
 * before it reads pending I/O). Those late frames are NOT protocol violations: the client did nothing wrong, it was
 * simply cut off. They must be dropped silently: no `protocol error` log, no `error` frame, no second close with a
 * different code, nothing stored, and no resurrected room membership.
 *
 * Found by the chaos run (`join first` under CPU load; docs/notes.md, "chaos flake"). Deterministic here: an
 * in-process connection and a manual clock, so the "late frame" is delivered at an exact point, no sleeps.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import { CLOSE, LIMITS } from '@docs-lite/protocol';
import { InMemoryStore, startRelay, type Relay } from '../src/index.js';
import { LoopSocket } from './loopSocket.js';
import { ManualScheduler } from './manualScheduler.js';

const DOC = 'evicted';
const DEADLINE = LIMITS.heartbeatIntervalMs * LIMITS.heartbeatMissLimit;

let relay: Relay;
let sched: ManualScheduler;
let store: InMemoryStore;
let logs: string[];

async function boot(): Promise<void> {
  logs = [];
  sched = new ManualScheduler();
  store = new InMemoryStore();
  relay = await startRelay({ store, listen: false, scheduler: sched, snapshotEveryOps: 0, log: (m) => logs.push(m) });
}

afterEach(async () => {
  await relay?.close();
});

const protocolErrors = (): string[] => logs.filter((l) => /protocol error|internal error|ERROR/.test(l));
const errorFrames = (s: LoopSocket): number => s.frames.filter((f) => f.type === 'error').length;

/** Join `site`, then let it go silent past the heartbeat deadline while `keepAlive` (if any) keeps talking. */
function evict(victim: LoopSocket, keepAlive?: LoopSocket): void {
  for (let i = 0; i < LIMITS.heartbeatMissLimit; i++) {
    sched.advance(LIMITS.heartbeatIntervalMs);
    keepAlive?.say({ type: 'ping' });
  }
  expect(victim.closeCode).toBe(CLOSE.heartbeat);
}

describe('late frames from a connection the relay already evicted', () => {
  it('a late OP is dropped: no protocol error, no error frame, close code unchanged, nothing stored, no ack', async () => {
    await boot();
    const a = new LoopSocket('A').attachTo(relay);
    a.join(DOC);
    evict(a);
    const framesBefore = a.frames.length;

    a.say({ type: 'op', ops: new Doc('A').insertText(0, 'late') });

    expect(protocolErrors()).toEqual([]);
    expect(errorFrames(a)).toBe(0);
    expect(a.frames.length).toBe(framesBefore); // not even an ack: the client must resend after reconnecting
    expect(a.closeCode).toBe(CLOSE.heartbeat); // not re-closed with 1008
    expect(store.stateVector(DOC)).toEqual({});
  });

  it('a late PRESENCE is dropped the same way', async () => {
    await boot();
    const a = new LoopSocket('A').attachTo(relay);
    a.join(DOC);
    evict(a);

    a.say({ type: 'presence', cursor: null });

    expect(protocolErrors()).toEqual([]);
    expect(errorFrames(a)).toBe(0);
    expect(a.closeCode).toBe(CLOSE.heartbeat);
  });

  it('a late JOIN from a socket evicted before it joined does not put it in the room', async () => {
    await boot();
    const z = new LoopSocket('Z').attachTo(relay);
    sched.advance(DEADLINE); // never joined: reaped as "(unjoined)"
    expect(z.closeCode).toBe(CLOSE.heartbeat);
    const framesBefore = z.frames.length;

    z.join(DOC);

    expect(relay.peers(DOC)).toEqual([]);
    expect(z.frames.length).toBe(framesBefore); // no sync, no ack, no presence list
    expect(protocolErrors()).toEqual([]);
  });

  it('the rest of the room is unaffected: exactly one leave, and no resurrected peer', async () => {
    await boot();
    const a = new LoopSocket('A').attachTo(relay);
    const b = new LoopSocket('B').attachTo(relay);
    a.join(DOC);
    b.join(DOC);
    evict(a, b);
    sched.advance(LIMITS.presenceTickMs);

    a.say({ type: 'op', ops: new Doc('A').insertText(0, 'late') });
    a.say({ type: 'presence', cursor: null });
    sched.advance(LIMITS.presenceTickMs);

    expect(relay.peers(DOC).map((p) => p.site)).toEqual(['B']);
    expect(b.frames.filter((f) => f.type === 'leave')).toEqual([{ type: 'leave', site: 'A' }]);
    expect(b.frames.filter((f) => f.type === 'op')).toEqual([]); // the late op was never relayed
  });

  it('the evicted site reconnects normally and its resend is stored and acked exactly once', async () => {
    await boot();
    const a = new LoopSocket('A').attachTo(relay);
    a.join(DOC);
    const doc = new Doc('A');
    const ops = doc.insertText(0, 'hi');
    evict(a);
    a.say({ type: 'op', ops }); // lost: dropped, never acked

    const a2 = new LoopSocket('A').attachTo(relay);
    a2.join(DOC, {}); // the client still has the ops unacked, and the server confirms it holds none
    expect(a2.frames.find((f) => f.type === 'ack')).toMatchObject({ seq: 0 });
    a2.say({ type: 'op', ops });

    expect(a2.frames.filter((f) => f.type === 'ack').pop()).toMatchObject({ seq: 2 });
    expect(store.stateVector(DOC)).toEqual({ A: 2 });
    expect(protocolErrors()).toEqual([]);
  });
});

describe('late frames from the other ways the relay cuts a connection off', () => {
  it('a SUPERSEDED connection (a newer join took its site): its late op and presence are dropped, the newer one is untouched', async () => {
    await boot();
    const old = new LoopSocket('A').attachTo(relay);
    old.join(DOC);
    const fresh = new LoopSocket('A').attachTo(relay);
    fresh.join(DOC);
    expect(old.closeCode).toBe(CLOSE.policy);
    const framesBefore = old.frames.length;

    old.say({ type: 'op', ops: new Doc('A').insertText(0, 'late') });
    old.say({ type: 'presence', cursor: null });

    expect(protocolErrors()).toEqual([]);
    expect(old.frames.length).toBe(framesBefore);
    expect(store.stateVector(DOC)).toEqual({});
    expect(relay.peers(DOC).map((p) => p.site)).toEqual(['A']);
    expect(fresh.closeCode).toBeNull();
  });

  it('a STALE join refusal: the abandoned socket\'s later frames are dropped too', async () => {
    await boot();
    const older = new LoopSocket('A').attachTo(relay); // opened first ...
    const newer = new LoopSocket('A').attachTo(relay);
    newer.join(DOC); // ... but the newer one joins first
    older.join(DOC); // the old socket's join crawls in late: refused
    expect(logs.some((l) => l.startsWith('stale join'))).toBe(true);

    older.say({ type: 'op', ops: new Doc('A').insertText(0, 'late') });

    expect(protocolErrors()).toEqual([]);
    expect(store.stateVector(DOC)).toEqual({});
    expect(newer.closeCode).toBeNull();
  });
});

describe('the guard does not swallow real protocol violations', () => {
  it('presence before join on a LIVE connection is still a protocol error, with an error frame and close 1008', async () => {
    await boot();
    const z = new LoopSocket('Z').attachTo(relay);

    z.say({ type: 'presence', cursor: null });

    expect(protocolErrors()).toEqual(['protocol error: join first']);
    expect(errorFrames(z)).toBe(1);
    expect(z.closeCode).toBe(CLOSE.policy);
  });

  it('an op before join on a LIVE connection is still a protocol error', async () => {
    await boot();
    const z = new LoopSocket('Z').attachTo(relay);

    z.say({ type: 'op', ops: new Doc('Z').insertText(0, 'x') });

    expect(protocolErrors()).toEqual(['protocol error: join first']);
    expect(z.closeCode).toBe(CLOSE.policy);
  });
});

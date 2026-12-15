/**
 * Client <-> real relay over real WebSockets (ephemeral port).
 *  1. FUZZ: random textarea edits on 3 clients go through the real binding and the real server; they must
 *     converge, and every textarea must equal its Doc text after every step and after every remote change.
 *  2. RESEND: drop the connection mid-send, reconnect, and verify no lost and no duplicated ops.
 * All waits are event-driven.
 */
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { startRelay, InMemoryStore, type Relay } from '../../server/src/index.js';
import { utf16ToCp } from '../src/binding.js';
import { allOnline, convergenceReport, converged, netClient, newPlan, waitUntil, yieldToIo, type NetClient } from './net.js';

let relay: Relay | null = null;
let live: NetClient[] = [];

afterEach(async () => {
  for (const c of live) c.client.destroy();
  live = [];
  await relay?.close();
  relay = null;
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Typed text can contain anything a keyboard/IME produces. Pasted text may also have CRLF and lone surrogates.
const TYPED = ['a', 'a', 'a', 'b', 'é', '😀', '\n', ' ', 'zz', '👨‍👩‍👧', '🇯🇵', 'aa'];
const PASTED = [...TYPED, 'x\r\ny', 'q\ud83dq', '\ude00', 'a\rb', 'paste'];

type Action = string;

/** Perform one random textarea action on `c`. Returns a label for failure messages. */
function randomAction(c: NetClient, rand: () => number): Action {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const n = Array.from(c.ta.value).length;
  const r = rand();
  if (r < 0.34) {
    const s = pick(TYPED);
    c.ta.type(s);
    return `type ${JSON.stringify(s)}`;
  }
  if (r < 0.42) {
    const s = pick(PASTED);
    const reportData = rand() < 0.7;
    c.ta.paste(s, reportData);
    return `paste ${JSON.stringify(s)} data=${reportData}`;
  }
  if (r < 0.5) return (c.ta.enter(), 'enter');
  if (r < 0.64) return (c.ta.backspace(), 'backspace');
  if (r < 0.72) return (c.ta.deleteForward(), 'delete');
  if (r < 0.78) return (c.ta.cut(), 'cut');
  if (r < 0.9) {
    const a = Math.floor(rand() * (n + 1));
    const b = rand() < 0.5 ? a : Math.floor(rand() * (n + 1));
    c.ta.selectCp(Math.min(a, b), Math.max(a, b));
    c.ctrl.selectionChanged(c.ta.sel); // what Editor.tsx does on `selectionchange`
    return `select ${a}..${b}`;
  }
  // rawSet: a change with no beforeinput (drag-drop / undo substitute / extension): replace a random range.
  const cps = Array.from(c.ta.value);
  const i = Math.floor(rand() * (cps.length + 1));
  const j = Math.min(cps.length, i + Math.floor(rand() * 3));
  const ins = pick(TYPED);
  const next = [...cps.slice(0, i), ins, ...cps.slice(j)].join('');
  c.ta.rawSet(next, c.ta.value.length === 0 ? next.length : cps.slice(0, i).join('').length + ins.length);
  return `rawSet [${i},${j}) -> ${JSON.stringify(ins)}`;
}

// ---------------------------------------------------------------------------
// Presence invariants
// ---------------------------------------------------------------------------

/** X's own selection, in code points: what X sees. */
function ownRange(x: NetClient): { start: number; end: number } {
  const s = x.ta.sel;
  return { start: utf16ToCp(x.ta.value, s.start), end: utf16ToCp(x.ta.value, s.end) };
}

const fmt = (r: { start: number; end: number } | null | undefined): string => (r ? `${r.start}..${r.end}` : String(r));

/**
 * Independent oracle for "where is this anchor": walk the replica's snapshot (document order, tombstones
 * included) and count visible elements up to and including the anchor. HEAD = 0; unknown = null.
 * (Same definition as `Doc.resolveAnchor`, but computed from the public snapshot, not through it.)
 */
function oraclePosition(y: NetClient, anchor: { site: string; counter: number }): number | null {
  if (anchor.site === '' && anchor.counter === 0) return 0;
  let visible = 0;
  for (const n of y.client.doc.toSnapshot().nodes) {
    if (!n.deleted) visible++;
    if (n.id.site === anchor.site && n.id.counter === anchor.counter) return visible;
  }
  return null;
}

/**
 * SAFETY, checkable at ANY instant (ops and presence in flight): what Y draws for X is either hidden
 * (an anchor Y has not received: never snapped) or exactly where Y's own replica puts X's anchors. Never
 * out of range.
 */
function presenceSafetyViolation(y: NetClient): string | null {
  const doc = y.client.doc;
  const cursors = y.client.remoteCursors();
  for (const p of y.client.getState().peers.values()) {
    if (p.site === y.site || !p.cursor) continue;
    const got = cursors.get(p.site);
    const a = oraclePosition(y, p.cursor.anchor);
    const h = oraclePosition(y, p.cursor.head);
    if (a === null || h === null) {
      if (got !== null) return `${y.site} draws ${p.site} at ${fmt(got)} although an anchor is undelivered`;
      continue;
    }
    if (!got) return `${y.site} hides ${p.site} although both anchors are delivered`;
    if (got.end > doc.length) return `${y.site}: ${p.site} out of range ${fmt(got)} of ${doc.length}`;
    if (got.start !== Math.min(a, h) || got.end !== Math.max(a, h) || got.head !== h) {
      return `${y.site}: ${p.site} drawn at ${fmt(got)} head=${got.head}, but its anchors sit at ${a}/${h}`;
    }
  }
  return null;
}

/** CONVERGENCE: at quiescence every Y draws X exactly where X's own caret is. */
function presenceMismatch(clients: NetClient[]): string | null {
  for (const y of clients) {
    const cursors = y.client.remoteCursors();
    for (const x of clients) {
      if (x === y) continue;
      const got = cursors.get(x.site);
      const want = ownRange(x);
      if (!got || got.start !== want.start || got.end !== want.end) return `${y.site} sees ${x.site} at ${fmt(got)}, but ${x.site}'s own selection is ${fmt(want)}`;
    }
  }
  return null;
}

async function runFuzz(seed: number, steps: number, clientsN: number): Promise<void> {
  relay = await startRelay({ store: new InMemoryStore() });
  const rand = mulberry32(seed);
  live = Array.from({ length: clientsN }, (_, i) => netClient(relay!, `s${i}`));
  live.forEach((c) => c.client.goOnline());
  await allOnline(live);
  live.forEach((c) => c.ctrl.selectionChanged(c.ta.sel)); // everyone announces a cursor (at the start)

  const trace: string[] = [];
  for (let step = 0; step < steps; step++) {
    const c = live[Math.floor(rand() * live.length)]!;
    trace.push(`${c.site}: ${randomAction(c, rand)}`);
    // After EVERY step each textarea must equal its Doc text.
    for (const x of live) {
      if (x.ta.value !== x.client.doc.text()) {
        throw new Error(`textarea != doc after step ${step} (${trace.at(-1)}) on ${x.site}\nDOM : ${JSON.stringify(x.ta.value)}\ndoc : ${JSON.stringify(x.client.doc.text())}\n${trace.join('\n')}`);
      }
      const bad = presenceSafetyViolation(x);
      if (bad) throw new Error(`presence safety violated after step ${step} (${trace.at(-1)}): ${bad}\n${trace.join('\n')}`);
    }
    if (rand() < 0.3) await yieldToIo(); // let remote ops interleave with local typing
  }

  await waitUntil(live, () => converged(live, relay!), () => convergenceReport(live, relay!));
  const texts = live.map((c) => c.client.doc.text());
  expect(new Set(texts).size, `texts diverged:\n${texts.map((t) => JSON.stringify(t)).join('\n')}\n${trace.join('\n')}`).toBe(1);
  for (const c of live) {
    expect(c.ta.value).toBe(c.client.doc.text());
    expect(c.client.doc.sameStateAs(live[0]!.client.doc)).toBe(true);
    expect(c.client.doc.pendingCount()).toBe(0);
    expect(c.violations).toEqual([]);
  }

  // Presence converges too: every replica draws every peer exactly where that peer's own caret is.
  // Event-driven: re-checked on every client state change (presence arrives on a ~50 ms trailing edge).
  await waitUntil(live, () => presenceMismatch(live) === null, () => `presence did not converge: ${presenceMismatch(live)}\n${trace.join('\n')}`);
  for (const y of live) expect(presenceSafetyViolation(y)).toBeNull();
}

describe('fuzz: random textarea edits -> real binding -> real server -> converge', () => {
  it('3 clients, random interleavings (property-based)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 2 ** 31 - 1 }), fc.integer({ min: 5, max: 70 }), async (seed, steps) => {
        await runFuzz(seed, steps, 3);
        for (const c of live) c.client.destroy();
        live = [];
        await relay!.close();
        relay = null;
      }),
      { numRuns: 25 },
    );
  }, 120_000);

  it('2 clients hammering the same few characters (repeated text, tombstones)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 2 ** 31 - 1 }), async (seed) => {
        await runFuzz(seed, 60, 2);
        for (const c of live) c.client.destroy();
        live = [];
        await relay!.close();
        relay = null;
      }),
      { numRuns: 10 },
    );
  }, 120_000);

  it('a late joiner converges to the same text and its textarea shows it', async () => {
    relay = await startRelay();
    const a = netClient(relay, 'A');
    live = [a];
    a.client.goOnline();
    await allOnline(live);
    a.ta.type('hello 😀 world');
    a.ta.select(5);
    a.ta.backspace();
    await waitUntil(live, () => converged(live, relay!), () => convergenceReport(live, relay!));

    const late = netClient(relay, 'Late');
    live.push(late);
    late.client.goOnline();
    await allOnline(live);
    await waitUntil(live, () => converged(live, relay!) && late.ta.value === a.ta.value, () => convergenceReport(live, relay!));
    expect(late.ta.value).toBe('hell 😀 world');
  });
});

describe('outbox resend over a real connection that dies mid-send', () => {
  /** A store that records exactly which ops it durably appended. */
  class SpyStore extends InMemoryStore {
    appended: string[] = [];
    override appendOps(docId: string, ops: Parameters<InMemoryStore['appendOps']>[1]): void {
      super.appendOps(docId, ops);
      for (const o of ops) this.appended.push(`${o.site}:${o.seq}`);
    }
  }

  async function scenario(killAfterOpFrames: number[]): Promise<void> {
    const store = new SpyStore();
    relay = await startRelay({ store });
    const sender = netClient(relay, 'S', 'doc', newPlan(killAfterOpFrames));
    const observer = netClient(relay, 'O');
    live = [sender, observer];
    live.forEach((c) => c.client.goOnline());
    await allOnline(live);

    // Several separate frames of typing (a microtask yield between bursts), so the connection can die between them.
    const words = ['alpha ', 'beta ', 'gamma ', '😀 ', 'delta ', 'epsilon'];
    for (const w of words) {
      sender.ta.type(w);
      await Promise.resolve();
      await yieldToIo();
    }
    const total = Array.from(words.join('')).length;

    await waitUntil(live, () => converged(live, relay!) && observer.ta.value === sender.ta.value, () => convergenceReport(live, relay!));

    // 1. no lost ops: the server holds exactly seq 1..total for the sender, contiguous.
    expect(relay.store.stateVector('doc')).toEqual({ S: total });
    // 2. no duplicates durably stored: each (site, seq) appended exactly once, in order.
    expect(store.appended).toEqual(Array.from({ length: total }, (_, i) => `S:${i + 1}`));
    // 3. the observer was never sent a duplicate or a gap by the relay.
    expect(observer.plan.received).toEqual(Array.from({ length: total }, (_, i) => `S:${i + 1}`));
    // 4. text identical everywhere, outbox empty.
    expect(observer.client.doc.text()).toBe(words.join(''));
    expect(sender.client.doc.text()).toBe(words.join(''));
    expect(sender.client.pendingOps()).toHaveLength(0);
    // The scenario really did reconnect (otherwise it proves nothing).
    expect(sender.plan.connections).toBeGreaterThan(killAfterOpFrames.length > 0 ? 1 : 0);
    // Resends happened on the wire (so dedupe, not luck, kept the log clean) when the kill hit before the ack.
    expect(sender.plan.sentSeqs.length).toBeGreaterThanOrEqual(total);
    expect(sender.violations).toEqual([]);
    expect(observer.violations).toEqual([]);
  }

  it('no kill: baseline (every op sent exactly once)', async () => {
    await scenario([]);
    const s = live[0]!;
    expect(s.plan.sentSeqs).toEqual(Array.from({ length: s.plan.sentSeqs.length }, (_, i) => i + 1)); // strictly once, in order
  });

  it('connection killed right after the 1st op frame', async () => {
    await scenario([1]);
  });

  it('connection killed after the 2nd op frame', async () => {
    await scenario([2]);
  });

  it('connection killed repeatedly (frames 1, 2, 3, 5)', async () => {
    await scenario([1, 2, 3, 5]);
  });

  it('typing while disconnected (offline) is delivered after reconnect', async () => {
    const store = new SpyStore();
    relay = await startRelay({ store });
    const a = netClient(relay, 'A');
    const b = netClient(relay, 'B');
    live = [a, b];
    live.forEach((c) => c.client.goOnline());
    await allOnline(live);
    a.ta.type('online ');
    await waitUntil(live, () => converged(live, relay!), () => convergenceReport(live, relay!));

    a.client.goOffline();
    await waitUntil(live, () => a.client.getState().status === 'offline');
    a.ta.type('offline-A');
    b.ta.select(0);
    b.ta.type('B-live ');
    await waitUntil(live, () => b.client.pendingOps().length === 0);
    expect(a.ta.value).toBe('online offline-A'); // optimistic, never blocked

    a.client.goOnline();
    await waitUntil(live, () => converged(live, relay!) && a.ta.value === b.ta.value, () => convergenceReport(live, relay!));
    expect(a.ta.value).toHaveLength('B-live online offline-A'.length);
    expect([...a.ta.value].sort().join('')).toBe([...'B-live online offline-A'].sort().join(''));
    const dup = store.appended.filter((x, i) => store.appended.indexOf(x) !== i);
    expect(dup).toEqual([]);
  });
});

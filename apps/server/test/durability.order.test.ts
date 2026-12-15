/**
 * Durability ORDER, observed at the instant of each write.
 *
 * `persistence.integration.test.ts` checks the order from the outside, over real sockets. A real socket cannot
 * show the one thing that matters here: what the database held AT THE MOMENT the relay wrote an ack. These tests
 * attach in-process connections (`relay.attach`) whose `send` runs synchronously inside the relay's own call, so:
 *
 *  (a) a recording store logs `appendOps` start/end next to every frame written, giving one total order;
 *  (b) an independent SQLite connection reads the FILE inside each frame callback. If an ack (or a broadcast)
 *      leaves before its rows are committed, that read comes up short.
 *
 * Each one fails on its own if the relay acks (or broadcasts) before persisting.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Doc, type Op, type Snapshot } from '@docs-lite/crdt';
import type { ServerMessage } from '@docs-lite/protocol';
import { InMemoryStore, SqliteStore, startRelay, type Relay } from '../src/index.js';
import { LoopSocket } from './loopSocket.js';
import { ManualScheduler } from './manualScheduler.js';

const DOC = 'order';

/** One shared timeline: store calls and wire frames, in the order they really happened. */
class Timeline {
  readonly events: string[] = [];
  push(e: string): void {
    this.events.push(e);
  }
  since(mark: number): string[] {
    return this.events.slice(mark);
  }
}

class RecordingStore extends InMemoryStore {
  failAppend = false;
  constructor(private readonly tl: Timeline) {
    super();
  }
  override appendOps(docId: string, ops: readonly Op[]): void {
    this.tl.push(`append:start(${ops.length})`);
    if (this.failAppend) {
      this.tl.push('append:throw');
      throw new Error('injected disk error');
    }
    super.appendOps(docId, ops);
    this.tl.push('append:end');
  }
  override saveSnapshot(docId: string, snapshot: Snapshot): void {
    this.tl.push('snapshot:start');
    super.saveSnapshot(docId, snapshot);
    this.tl.push('snapshot:end');
  }
}

let relay: Relay;
let tl: Timeline;
const open: LoopSocket[] = [];
let dir: string | null = null;

const label = (site: string, m: ServerMessage): string | null =>
  m.type === 'ack' ? `${site}<-ack(${m.seq})` : m.type === 'op' ? `${site}<-op(${m.ops.map((o) => o.seq).join(',')})` : null;

function connect(site: string): LoopSocket {
  const s = new LoopSocket(site, (who, m) => {
    const l = label(who, m);
    if (l) tl.push(l);
  }).attachTo(relay);
  open.push(s);
  return s;
}

function ops(site: string, text: string): Op[] {
  return new Doc(site).insertText(0, text);
}

beforeEach(() => {
  tl = new Timeline();
});

afterEach(async () => {
  open.length = 0;
  await relay?.close();
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  dir = null;
});

describe('(a) call order on a recording store', () => {
  async function boot(snapshotEveryOps = 0): Promise<RecordingStore> {
    const store = new RecordingStore(tl);
    relay = await startRelay({ store, listen: false, scheduler: new ManualScheduler(), snapshotEveryOps, log: () => undefined });
    return store;
  }

  it('appendOps RETURNS before the broadcast and before the ack: start, end, op, ack', async () => {
    await boot();
    const a = connect('A');
    const b = connect('B');
    a.join(DOC);
    b.join(DOC);
    const mark = tl.events.length;

    a.say({ type: 'op', ops: ops('A', 'abc') });

    expect(tl.since(mark)).toEqual(['append:start(3)', 'append:end', 'B<-op(1,2,3)', 'A<-ack(3)']);
  });

  it('holds for every batch of a longer session, not just the first', async () => {
    await boot();
    const a = connect('A');
    a.join(DOC);
    const doc = new Doc('A');
    const mark = tl.events.length;
    for (let i = 0; i < 25; i++) a.say({ type: 'op', ops: doc.insertText(doc.length, 'xy') });

    const ev = tl.since(mark);
    expect(ev).toHaveLength(25 * 3); // start, end, ack per batch (nobody else is in the room)
    for (let i = 0; i < 25; i++) expect(ev.slice(i * 3, i * 3 + 3)).toEqual(['append:start(2)', 'append:end', `A<-ack(${(i + 1) * 2})`]);
  });

  it('a resent batch is persisted-then-acked too, even when every op in it is a duplicate', async () => {
    await boot();
    const a = connect('A');
    a.join(DOC);
    const batch = ops('A', 'abc');
    a.say({ type: 'op', ops: batch });
    const mark = tl.events.length;

    a.say({ type: 'op', ops: batch });

    expect(tl.since(mark)).toEqual(['append:start(3)', 'append:end', 'A<-ack(3)']); // and nothing was re-broadcast
  });

  it('a FAILING appendOps writes no frame at all: no ack, no broadcast', async () => {
    const store = await boot();
    const a = connect('A');
    const b = connect('B');
    a.join(DOC);
    b.join(DOC);
    store.failAppend = true;
    const mark = tl.events.length;

    a.say({ type: 'op', ops: ops('A', 'abc') });

    expect(tl.since(mark)).toEqual(['append:start(3)', 'append:throw']); // nothing after the throw
    expect(a.closeCode).toBe(1011);
    expect(b.frames.filter((m) => m.type === 'op')).toHaveLength(0);
  });

  it('the snapshot is written AFTER the ack, never before it', async () => {
    await boot(3); // snapshot every 3 ops
    const a = connect('A');
    a.join(DOC);
    const mark = tl.events.length;

    a.say({ type: 'op', ops: ops('A', 'abc') });

    expect(tl.since(mark)).toEqual(['append:start(3)', 'append:end', 'A<-ack(3)', 'snapshot:start', 'snapshot:end']);
  });
});

describe('(b) what an independent connection to the FILE sees at the instant of each frame', () => {
  let raw: Database.Database;
  /** One entry per frame written to a client: rows visible for the writer's seqs at that very instant. */
  const seen: Array<{ frame: string; visible: number }> = [];

  const visibleSeq = (site: string): number =>
    Number(raw.prepare('SELECT COALESCE(MAX(seq), 0) FROM ops WHERE doc_id = ? AND site = ?').pluck().get(DOC, site));

  async function bootSqlite(): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), 'docs-lite-order-'));
    const path = join(dir, 'docs.db');
    relay = await startRelay({ store: new SqliteStore(path), listen: false, scheduler: new ManualScheduler(), snapshotEveryOps: 0, log: () => undefined });
    raw = new Database(path, { fileMustExist: true });
  }

  afterEach(() => {
    raw?.close();
    seen.length = 0;
  });

  function watch(site: string, writer: string): LoopSocket {
    const s = new LoopSocket(site, (_who, m) => {
      // Called synchronously from inside relay.send: the relay has not returned yet.
      if (m.type === 'ack' && m.site === writer) seen.push({ frame: `ack(${m.seq})`, visible: visibleSeq(writer) });
      if (m.type === 'op' && m.from === writer) seen.push({ frame: `op(${m.ops[m.ops.length - 1]!.seq})`, visible: visibleSeq(writer) });
    }).attachTo(relay);
    open.push(s);
    return s;
  }

  it('every ack and every broadcast arrives only once its rows are committed in the file', async () => {
    await bootSqlite();
    const a = watch('A', 'A');
    const b = watch('B', 'A');
    a.join(DOC);
    b.join(DOC);
    seen.length = 0;

    const doc = new Doc('A');
    for (let i = 0; i < 10; i++) a.say({ type: 'op', ops: doc.insertText(doc.length, 'abc') });

    // 10 batches, each observed twice (A's ack, B's broadcast).
    expect(seen).toHaveLength(20);
    for (const { frame, visible } of seen) {
      const seq = Number(/\((\d+)\)/.exec(frame)![1]);
      expect(visible, `${frame} left the relay while the file held only seq ${visible}`).toBeGreaterThanOrEqual(seq);
    }
  });

  it('a resent duplicate batch is acked only against rows that are really there', async () => {
    await bootSqlite();
    const a = watch('A', 'A');
    a.join(DOC);
    const batch = new Doc('A').insertText(0, 'abcd');
    a.say({ type: 'op', ops: batch });
    seen.length = 0;

    a.say({ type: 'op', ops: batch });

    expect(seen).toEqual([{ frame: 'ack(4)', visible: 4 }]);
  });
});

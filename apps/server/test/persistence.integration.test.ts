/**
 * Persistence integration tests: real `ws` sockets, a REAL SQLite file in a temp directory, no sleeps.
 * "Restart" means: close the relay (which closes the store), then boot a new relay on the same file.
 * Time (idle unload, presence ticks) is a ManualScheduler advanced by hand.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Op, Snapshot } from '@docs-lite/crdt';
import { LIMITS, PROTOCOL_VERSION, type ErrorMessage, type SyncMessage } from '@docs-lite/protocol';
import { startRelay, type Relay, type RelayOptions } from '../src/index.js';
import { SqliteStore } from '../src/sqliteStore.js';
import { ManualScheduler } from './manualScheduler.js';
import { TestClient, waitConverged } from './helpers.js';

/** SqliteStore that records what the relay asks of it (and can be made to fail on demand). */
class SpyStore extends SqliteStore {
  snapshotLoads = 0;
  snapshotSaves = 0;
  failSnapshots = false;
  override loadSnapshot(docId: string): Snapshot | null {
    this.snapshotLoads++;
    return super.loadSnapshot(docId);
  }
  override saveSnapshot(docId: string, snapshot: Snapshot): void {
    this.snapshotSaves++;
    if (this.failSnapshots) throw new Error('injected snapshot failure');
    super.saveSnapshot(docId, snapshot);
  }
}

let dir: string;
let dbPath: string;
let relay: Relay;
let sched: ManualScheduler;
let store: SpyStore;
let logs: string[];
let logListeners: Array<() => void>;
let clients: TestClient[];
const rawDbs: Database.Database[] = [];

async function boot(opts: RelayOptions = {}): Promise<void> {
  sched = new ManualScheduler();
  store = new SpyStore(dbPath);
  relay = await startRelay({
    store,
    scheduler: sched,
    snapshotEveryOps: 0,
    log: (m) => {
      logs.push(m);
      for (const l of [...logListeners]) l();
    },
    ...opts,
    limits: { presencePerSecond: 100_000, ...opts.limits },
  });
  // A restarted relay listens on a new ephemeral port; clients that survive the restart must follow it.
  for (const c of clients) c.port = relay.port;
}

/** Resolves once a server log line containing `text` exists (event-driven, no sleeping). */
function logged(text: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (logs.some((l) => l.includes(text))) {
        logListeners = logListeners.filter((l) => l !== check);
        resolve();
      }
    };
    logListeners.push(check);
    check();
  });
}

/**
 * Disconnect `c` and wait until the SERVER has processed it. `c.close()` resolves when the client sees the
 * close, which can be before the server's own close handler ran. With an idle delay the observable reaction
 * is the unload timer being armed; with no delay it is the unload itself being logged.
 */
async function leave(c: TestClient, opts: { immediateUnload?: boolean } = {}): Promise<void> {
  const reacted = opts.immediateUnload ? logged(`room "${c.docId}" unloaded`) : sched.nextAdded();
  await c.close();
  await reacted;
}

/** Clean shutdown of the current relay (closes its store, checkpointing the WAL). */
async function stop(): Promise<void> {
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  await relay.close();
}

function client(site: string, docId = 'room1'): TestClient {
  const c = new TestClient(relay.port, site, docId);
  clients.push(c);
  return c;
}

/** A second connection to the same file, as an outside observer (what `sqlite3` would see). */
function raw(): Database.Database {
  const d = new Database(dbPath, { fileMustExist: true });
  rawDbs.push(d);
  return d;
}
const rowCount = (table: 'ops' | 'snapshots', docId = 'room1'): number =>
  Number(raw().prepare(`SELECT COUNT(*) FROM ${table} WHERE doc_id = ?`).pluck().get(docId));

const flush = (): void => sched.advance(LIMITS.presenceTickMs);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'docs-lite-persist-'));
  dbPath = join(dir, 'docs.db');
  logs = [];
  logListeners = [];
  clients = [];
  await boot();
});

afterEach(async () => {
  for (const d of rawDbs.splice(0)) d.close();
  await stop();
  expect(sched.pending).toBe(0); // shutdown cancelled every timer, including idle-unload timers
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('restart (real file, clean shutdown)', () => {
  it('a new client gets the FULL state after a restart: text and tombstones', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'hello world');
    a.eraseRange(5, 6); // delete " world"
    await a.waitFor(() => a.acked === 17);
    const liveSnapshot = a.doc.toSnapshot();
    expect(liveSnapshot.nodes.filter((n) => n.deleted)).toHaveLength(6);

    await stop();
    await boot();
    expect(relay.roomCount()).toBe(0); // nothing in memory: it has to come from the file

    const late = client('Late');
    await late.join();
    expect(late.doc.text()).toBe('hello');
    expect(late.doc.totalElements).toBe(11); // 5 live + 6 tombstones
    expect(late.doc.toSnapshot()).toEqual(liveSnapshot);
  });

  it('a reconnecting client gets ONLY the ops it missed, never a snapshot, across a restart', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'abc');
    await waitConverged([b], { A: 3 });
    await b.close();
    a.type(3, 'def');
    await a.waitFor(() => a.acked === 6);

    await stop();
    await boot();

    const before = b.received.length;
    await b.join(); // B's own state vector: {A:3}
    const sync = b.received.slice(before).find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeUndefined();
    expect(sync.ops).toHaveLength(3);
    expect(b.doc.text()).toBe('abcdef');
  });

  it('a client that was OFFLINE across the restart keeps its edit and it merges', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'base');
    await waitConverged([b], { A: 4 });
    await b.close();

    const offline = b.doc.insertText(4, '-B'); // B edits while disconnected (and the server is about to restart)
    a.type(4, '-A');
    await a.waitFor(() => a.acked === 6);

    await stop();
    await boot();
    await Promise.all([a.join(), b.join()]);
    b.send({ type: 'op', ops: offline }); // the client's outbox resend
    await b.waitFor(() => b.acked === 2);
    await waitConverged([a, b], { A: 6, B: 2 });
    expect(a.doc.text()).toBe(b.doc.text());
    expect(a.doc.text()).toHaveLength(8);
    expect(a.doc.sameStateAs(b.doc)).toBe(true);

    await stop();
    await boot();
    const late = client('Late');
    await late.join();
    expect(late.doc.text()).toBe(a.doc.text());
  });

  it('the state vector and acks survive: a restarted server does not hand out an old ack', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'xyz');
    await a.waitFor(() => a.acked === 3);
    await stop();
    await boot();
    const again = client('A'); // same site, fresh socket, still holds its doc
    again.doc.applyAll(a.doc.opsSince({})!);
    await again.join();
    expect(again.acked).toBe(3);
  });
});

describe('compaction and the floor (reconnect paths)', () => {
  it('a client BEHIND the floor gets a snapshot, and its offline edit survives the merge', async () => {
    await stop();
    await boot({ snapshotEveryOps: 3 });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'a');
    await waitConverged([b], { A: 1 });
    await b.close();

    a.type(1, 'bcd'); // 4 ops total: crosses the threshold, snapshot + compaction
    await a.waitFor(() => a.acked === 4);
    expect(rowCount('snapshots')).toBe(1);
    expect(rowCount('ops')).toBe(0); // everything is covered by the snapshot

    const offline = b.doc.insertText(1, 'X');
    const before = b.received.length;
    await b.join(); // sv {A:1, B:1}: behind A's floor (4)
    const sync = b.received.slice(before).find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeDefined();
    expect(sync.ops).toBeUndefined();

    b.send({ type: 'op', ops: offline });
    await b.waitFor(() => b.acked === 1);
    await waitConverged([a, b], { A: 4, B: 1 });
    expect(a.doc.text()).toBe(b.doc.text());
    expect(a.doc.text()).toContain('X');
    expect(a.doc.sameStateAs(b.doc)).toBe(true);
  });

  it('the same, across a restart: floor and snapshot come back from the file', async () => {
    await stop();
    await boot({ snapshotEveryOps: 3 });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'a');
    await waitConverged([b], { A: 1 });
    await b.close();
    a.type(1, 'bcd');
    await a.waitFor(() => a.acked === 4);
    const offline = b.doc.insertText(1, 'X');

    await stop();
    await boot({ snapshotEveryOps: 3 });
    const before = b.received.length;
    await b.join();
    const sync = b.received.slice(before).find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeDefined();
    b.send({ type: 'op', ops: offline });
    await b.waitFor(() => b.acked === 1);
    expect(b.doc.text()).toHaveLength(5);
    expect(b.doc.text()).toContain('X');
  });

  it('a client AT the floor gets only the later ops, not a snapshot', async () => {
    await stop();
    await boot({ snapshotEveryOps: 3 });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'abc'); // 3 ops: snapshot, floor {A:3}
    await waitConverged([b], { A: 3 });
    await a.waitFor(() => a.acked === 3);
    expect(rowCount('snapshots')).toBe(1);
    await b.close(); // B holds exactly the floor

    a.type(3, 'de'); // 2 ops after the floor: below the threshold, they stay in the log
    await a.waitFor(() => a.acked === 5);
    expect(rowCount('ops')).toBe(2);

    const before = b.received.length;
    await b.join();
    const sync = b.received.slice(before).find((m): m is SyncMessage => m.type === 'sync')!;
    expect(sync.snapshot).toBeUndefined();
    expect(sync.ops).toHaveLength(2);
    expect(b.doc.text()).toBe('abcde');
  });

  it('after a snapshot the log only holds ops newer than it, and a restart replays exactly those', async () => {
    await stop();
    await boot({ snapshotEveryOps: 4 });
    const a = client('A');
    await a.join();
    a.type(0, 'abcd'); // snapshot at 4
    a.type(4, 'ef'); // tail of 2
    a.eraseRange(0, 1); // delete 'a' -> tail of 3 (a tombstone ABOVE the snapshot)
    await a.waitFor(() => a.acked === 7);
    expect(rowCount('ops')).toBe(3);

    await stop();
    await boot({ snapshotEveryOps: 4 });
    const late = client('Late');
    await late.join();
    expect(late.doc.text()).toBe('bcdef');
    expect(late.doc.totalElements).toBe(6);
    expect(late.doc.sameStateAs(a.doc)).toBe(true);
  });

  it('the replayed tail counts toward the next snapshot (a restart does not reset the counter)', async () => {
    await stop();
    await boot({ snapshotEveryOps: 5 });
    const a = client('A');
    await a.join();
    a.type(0, 'abc'); // 3 of 5, no snapshot yet
    await a.waitFor(() => a.acked === 3);
    expect(rowCount('snapshots')).toBe(0);

    await stop();
    await boot({ snapshotEveryOps: 5 });
    const a2 = client('A');
    a2.doc.applyAll(a.doc.opsSince({})!);
    await a2.join();
    a2.type(3, 'de'); // 3 replayed + 2 new = 5 -> snapshot now
    await a2.waitFor(() => a2.acked === 5);
    expect(rowCount('snapshots')).toBe(1);
    expect(rowCount('ops')).toBe(0);
  });

  it('a FAILING snapshot never costs the ack or the connection; the log just keeps growing', async () => {
    await stop();
    await boot({ snapshotEveryOps: 2 });
    store.failSnapshots = true;
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'abcd');
    await a.waitFor(() => a.acked === 4); // acked despite the failed snapshot
    await waitConverged([b], { A: 4 });
    expect(a.closed).toBeNull();
    expect(rowCount('ops')).toBe(4);
    expect(logs.some((l) => l.includes('ERROR') && l.includes('snapshot'))).toBe(true);
    expect(store.snapshotSaves).toBe(1); // not retried on every batch, only after another `snapshotEveryOps`

    store.failSnapshots = false;
    a.type(4, 'ef');
    await a.waitFor(() => a.acked === 6);
    expect(rowCount('snapshots')).toBe(1); // recovered by itself
    expect(rowCount('ops')).toBe(0);
  });
});

describe('room lifecycle: idle unload and reload', () => {
  it('unloads an empty room after the idle delay, and the document survives the reload', async () => {
    await stop();
    await boot({ idleRoomMs: 1000 });
    const a = client('A');
    await a.join();
    a.type(0, 'kept');
    a.eraseRange(0, 1);
    await a.waitFor(() => a.acked === 5);
    const loadsBefore = store.snapshotLoads;
    expect(relay.roomCount()).toBe(1);

    await leave(a);
    expect(relay.roomCount()).toBe(1); // still loaded: the delay has not elapsed
    sched.advance(999);
    expect(relay.roomCount()).toBe(1);
    sched.advance(1);
    expect(relay.roomCount()).toBe(0); // unloaded

    const late = client('Late');
    await late.join();
    expect(store.snapshotLoads).toBe(loadsBefore + 1); // rebuilt from the store
    expect(late.doc.text()).toBe('ept');
    expect(late.doc.totalElements).toBe(4);
    expect(relay.roomCount()).toBe(1);
  });

  it('a rejoin INSIDE the delay cancels the unload and does not touch the store', async () => {
    await stop();
    await boot({ idleRoomMs: 1000 });
    const a = client('A');
    await a.join();
    a.type(0, 'x');
    await a.waitFor(() => a.acked === 1);
    const loads = store.snapshotLoads;
    await leave(a);
    sched.advance(500);

    const b = client('B');
    await b.join();
    expect(store.snapshotLoads).toBe(loads); // still in memory
    sched.advance(10_000); // the old timer must be dead
    expect(relay.roomCount()).toBe(1);
    expect(b.doc.text()).toBe('x');
  });

  it('a room that empties, refills and empties again is unloaded once, on the LAST departure + delay', async () => {
    await stop();
    await boot({ idleRoomMs: 1000 });
    const a = client('A');
    await a.join();
    await leave(a);
    sched.advance(600);
    const b = client('B');
    await b.join();
    await leave(b);
    sched.advance(600); // 1200ms after A left, but only 600 after B left
    expect(relay.roomCount()).toBe(1);
    sched.advance(400);
    expect(relay.roomCount()).toBe(0);
  });

  it('idleRoomMs: 0 unloads at once', async () => {
    await stop();
    await boot({ idleRoomMs: 0 });
    const a = client('A');
    await a.join();
    a.type(0, 'q');
    await a.waitFor(() => a.acked === 1);
    await leave(a, { immediateUnload: true });
    expect(relay.roomCount()).toBe(0);
    const b = client('B');
    await b.join();
    expect(b.doc.text()).toBe('q');
  });

  it('unloading drops presence: a reloaded room starts with nobody and no cursors', async () => {
    await stop();
    await boot({ idleRoomMs: 1000 });
    const a = client('A');
    await a.join();
    a.type(0, 'abc');
    await a.waitFor(() => a.acked === 3);
    a.sendPresence(a.caretAt(2));
    await a.barrier();
    flush();
    await leave(a);
    sched.advance(1000);
    const b = client('B');
    await b.join();
    expect([...b.peers.keys()]).toEqual(['B']);
  });
});

describe('presence never touches the database', () => {
  it('ops rows, snapshot rows and the state vector are identical after heavy presence traffic', async () => {
    await stop();
    await boot({ snapshotEveryOps: 1000 });
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    a.type(0, 'hello');
    await a.waitFor(() => a.acked === 5);
    await waitConverged([b], { A: 5 });

    const dump = (): unknown => ({
      ops: raw().prepare('SELECT * FROM ops ORDER BY rowid').all(),
      snapshots: raw().prepare('SELECT * FROM snapshots').all(),
      sv: store.stateVector('room1'),
      counts: [rowCount('ops'), rowCount('snapshots')],
    });
    const before = dump();
    expect(before).toMatchObject({ counts: [5, 0], sv: { A: 5 } });

    for (let i = 0; i < 300; i++) {
      a.sendPresence({ head: a.doc.anchorAt(i % 6), anchor: a.doc.anchorAt(0) }, i % 9 === 0 ? `UniqueMarker-${i}` : undefined);
      b.sendPresence(b.caretAt(i % 6));
      if (i % 25 === 0) {
        await Promise.all([a.barrier(), b.barrier()]);
        flush();
      }
    }
    await Promise.all([a.barrier(), b.barrier()]);
    flush();
    await a.close(); // a leave is presence too
    await b.barrier();

    expect(dump()).toEqual(before);
    const everything = JSON.stringify(raw().prepare('SELECT payload FROM ops UNION ALL SELECT payload FROM snapshots').all());
    expect(everything).not.toContain('UniqueMarker');
  });
});

describe('durability ordering: persist, THEN broadcast, THEN ack', () => {
  it('a batch whose persist FAILS is never acked and never broadcast', async () => {
    const a = client('A');
    const b = client('B');
    await Promise.all([a.join(), b.join()]);
    raw().exec(`CREATE TRIGGER boom BEFORE INSERT ON ops WHEN NEW.seq = 4 BEGIN SELECT RAISE(ABORT, 'injected disk error'); END`);

    a.type(0, 'abcde'); // seq 1..5 in ONE batch: the 4th row fails, so the whole transaction rolls back
    await a.waitClosed();
    expect(a.closed?.code).toBe(1011); // internal error, nothing leaked to the client
    expect(a.acked).toBe(0); // ... and above all: no ack
    await b.barrier();
    expect(b.doc.text()).toBe(''); // no broadcast either
    expect(rowCount('ops')).toBe(0); // all-or-nothing
    expect(logs.some((l) => l.includes('injected disk error'))).toBe(true);
  });

  it('whenever a client has seen an ack, those rows are already visible to an independent connection', async () => {
    const a = client('A');
    await a.join();
    const seen: number[] = [];
    for (let i = 0; i < 20; i++) {
      a.type(i, String.fromCharCode(97 + i));
      await a.waitFor(() => a.acked === i + 1);
      seen.push(rowCount('ops')); // a fresh query on a second connection, right after the ack
    }
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('the process survives the failure: other clients and rooms keep working', async () => {
    const a = client('A');
    const other = client('O', 'room2');
    await Promise.all([a.join(), other.join()]);
    raw().exec(`CREATE TRIGGER boom BEFORE INSERT ON ops WHEN NEW.doc_id = 'room1' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    a.type(0, 'x');
    await a.waitClosed();
    other.type(0, 'fine');
    await other.waitFor(() => other.acked === 4);
    expect(rowCount('ops', 'room2')).toBe(4);
  });
});

describe('ingest conflicts reach the store', () => {
  it('a client that reuses a (site, seq) with DIFFERENT content is closed with a protocol error, and nothing changes', async () => {
    const a = client('A');
    await a.join();
    a.type(0, 'ab');
    await a.waitFor(() => a.acked === 2);
    const stored = JSON.stringify(raw().prepare('SELECT payload FROM ops ORDER BY rowid').all());

    // Same site, same seq 2, but a different character: what a client with a lost/reset state might send.
    const forged: Op = { ...(a.doc.opsSince({})![1] as Extract<Op, { type: 'insert' }>), value: 'Z' };
    a.send({ type: 'op', ops: [forged] });
    await a.waitClosed();
    expect(a.closed?.code).toBe(1008);
    expect(a.received.find((m): m is ErrorMessage => m.type === 'error')).toMatchObject({ code: 'protocol' });
    expect(JSON.stringify(raw().prepare('SELECT payload FROM ops ORDER BY rowid').all())).toBe(stored);
  });

  it('an honest duplicate (identical content) is still just skipped and acked', async () => {
    const a = client('A');
    await a.join();
    const ops = a.type(0, 'ab');
    await a.waitFor(() => a.acked === 2);
    a.send({ type: 'op', ops });
    await a.barrier();
    expect(a.closed).toBeNull();
    expect(rowCount('ops')).toBe(2);
  });
});

describe('a damaged room fails alone', () => {
  async function seedTwoRooms(): Promise<void> {
    const bad = client('A', 'bad');
    const good = client('G', 'good');
    await Promise.all([bad.join(), good.join()]);
    bad.type(0, 'doomed');
    good.type(0, 'healthy');
    await Promise.all([bad.waitFor(() => bad.acked === 6), good.waitFor(() => good.acked === 7)]);
    await stop();
    clients = [];
  }

  it('an unparseable op row: the joiner gets room_unavailable (1013); every other room still works', async () => {
    await seedTwoRooms();
    const d = new Database(dbPath);
    d.prepare(`UPDATE ops SET payload = 'garbage' WHERE doc_id = 'bad' AND seq = 3`).run();
    d.close();
    await boot();

    const victim = client('V', 'bad');
    await victim.open();
    victim.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'bad', site: 'V', name: 'V', stateVector: {} });
    await victim.waitClosed();
    expect(victim.closed?.code).toBe(1013);
    expect(victim.received.find((m): m is ErrorMessage => m.type === 'error')).toMatchObject({ code: 'room_unavailable' });
    expect(victim.received.some((m) => m.type === 'sync')).toBe(false); // it never saw a wrong document
    expect(logs.some((l) => l.includes('ERROR') && l.includes('"bad"'))).toBe(true);
    expect(relay.roomCount()).toBe(0);

    const fine = client('F', 'good');
    await fine.join();
    expect(fine.doc.text()).toBe('healthy');
    fine.type(7, '!');
    await fine.waitFor(() => fine.acked === 1);
  });

  it('a MISSING middle row (the log references an element that is gone): refused, not served wrong', async () => {
    await seedTwoRooms();
    const d = new Database(dbPath);
    d.prepare(`DELETE FROM ops WHERE doc_id = 'bad' AND seq = 3`).run();
    d.close();
    await boot();

    const victim = client('V', 'bad');
    await victim.open();
    victim.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'bad', site: 'V', name: 'V', stateVector: {} });
    await victim.waitClosed();
    expect(victim.received.find((m): m is ErrorMessage => m.type === 'error')).toMatchObject({ code: 'room_unavailable' });
    expect(logs.some((l) => l.includes('buffered after replay'))).toBe(true);
  });

  it('a damaged SNAPSHOT row is refused the same way', async () => {
    await stop();
    await boot({ snapshotEveryOps: 3 });
    const a = client('A', 'bad');
    await a.join();
    a.type(0, 'abcd');
    await a.waitFor(() => a.acked === 4);
    await stop();
    clients = [];
    const d = new Database(dbPath);
    d.prepare(`UPDATE snapshots SET payload = '{"version":1}' WHERE doc_id = 'bad'`).run();
    d.close();
    await boot();

    const victim = client('V', 'bad');
    await victim.open();
    victim.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'bad', site: 'V', name: 'V', stateVector: {} });
    await victim.waitClosed();
    expect(victim.received.find((m): m is ErrorMessage => m.type === 'error')).toMatchObject({ code: 'room_unavailable' });
  });

  it('the failure is not cached: once the row is repaired, the next join succeeds', async () => {
    await seedTwoRooms();
    const d = new Database(dbPath);
    const original = d.prepare(`SELECT payload FROM ops WHERE doc_id = 'bad' AND seq = 3`).pluck().get() as string;
    d.prepare(`UPDATE ops SET payload = 'garbage' WHERE doc_id = 'bad' AND seq = 3`).run();
    d.close();
    await boot();

    const v1 = client('V1', 'bad');
    await v1.open();
    v1.send({ type: 'join', v: PROTOCOL_VERSION, docId: 'bad', site: 'V1', name: 'V', stateVector: {} });
    await v1.waitClosed();

    raw().prepare(`UPDATE ops SET payload = ? WHERE doc_id = 'bad' AND seq = 3`).run(original);
    const v2 = client('V2', 'bad');
    await v2.join();
    expect(v2.doc.text()).toBe('doomed');
  });
});

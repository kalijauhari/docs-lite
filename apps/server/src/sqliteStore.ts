/**
 * SQLite implementation of `Store` (better-sqlite3, synchronous). It runs the same contract suite as
 * `InMemoryStore` (test/store.contract.ts) and shares its decision logic (`planAppend`,
 * `checkSnapshotAcceptable`, `behindFloor`, `encodeOp` in store.ts), so the two cannot drift apart.
 *
 * ## Schema (version 1)
 *
 *   ops(doc_id, site, seq, counter, payload, PRIMARY KEY (doc_id, site, seq))
 *     The append-only log. The primary key IS the idempotency key. `payload` is the canonical JSON of the
 *     op (`encodeOp`). `counter` is the Lamport counter, kept as a queryable column for inspection only.
 *     Replay order is the table's implicit rowid. Rowids of live rows only ever grow (a new row gets
 *     max(rowid)+1, and compaction deletes rows without renumbering), so for any two surviving rows the one
 *     appended first has the smaller rowid. That is all replay order needs, so AUTOINCREMENT (which only adds
 *     a bookkeeping table and a guarantee about never reusing the numbers of DELETED rows) is not used.
 *
 *   snapshots(doc_id PRIMARY KEY, state_vector, payload, created_at)
 *     The latest snapshot of a document. `state_vector` is ALSO the document's compaction floor: the
 *     per-site seq at/below which op rows no longer exist. It is deliberately not a separate table: the
 *     floor and the snapshot that justifies it are one row written by one statement, so they cannot disagree
 *     and "advance the floor" cannot be forgotten or half-done. (`payload` repeats the vector inside the
 *     snapshot; a mismatch between the two is reported as corruption on load.)
 *
 * The durable state vector is derived, never stored: per site, max(floor, highest seq still in `ops`).
 * No counters to keep in sync.
 *
 * ## Durability
 *   journal_mode=WAL, synchronous=FULL (default). In WAL mode, synchronous=NORMAL does not fsync the WAL on
 *   every commit, so a power loss (not a process crash) can lose the most recent commits while still leaving
 *   the database consistent. Ack means "durably stored", so the default is FULL. Both are covered by the
 *   crash test for process death; only FULL also covers power loss. See docs/notes.md for measured cost.
 *
 * ## Atomicity
 *   Each `appendOps` call is one transaction, and so is each `saveSnapshot` (upsert snapshot + delete covered
 *   ops). Transactions are BEGIN IMMEDIATE: the write lock is taken BEFORE the state is read, so planning and
 *   writing see the same state even if another connection exists. A crash or throw at any point leaves either
 *   the old state or the new state (test/store.sqlite.test.ts injects failures with SQLite triggers).
 *
 * ## Reads are validated
 *   Everything read from the database goes back through the protocol validators. A bad row raises
 *   `StoreError('corrupt')` naming the document; the relay turns that into "this room is unavailable" rather
 *   than a crashed process or a silently wrong document.
 *
 * ## Single process
 *   One relay process per database file. Nothing here coordinates several processes writing the same rows
 *   (see README "single-process assumption").
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Op, Snapshot, StateVector } from '@docs-lite/crdt';
import { validateOp, validateSnapshot, validateStateVector } from '@docs-lite/protocol';
import { StoreError, behindFloor, checkSnapshotAcceptable, encodeOp, opCounter, planAppend, type Store } from './store.js';

/** The schema version this build writes and understands. */
export const SCHEMA_VERSION = 1;

/** MIGRATIONS[i] upgrades a database from version i to i+1. Append only; never edit a shipped entry. */
const MIGRATIONS: ReadonlyArray<(db: Database.Database) => void> = [
  (db) => {
    db.exec(`
      CREATE TABLE ops (
        doc_id  TEXT    NOT NULL,
        site    TEXT    NOT NULL,
        seq     INTEGER NOT NULL CHECK (seq >= 1),
        counter INTEGER NOT NULL,
        payload TEXT    NOT NULL,
        PRIMARY KEY (doc_id, site, seq)
      );
      CREATE TABLE snapshots (
        doc_id       TEXT    PRIMARY KEY,
        state_vector TEXT    NOT NULL,
        payload      TEXT    NOT NULL,
        created_at   INTEGER NOT NULL
      );
    `);
  },
];

export interface SqliteStoreOptions {
  /** Default 'FULL'. 'NORMAL' is faster but can lose the last commits on power loss (WAL mode). */
  synchronous?: 'FULL' | 'NORMAL';
  /** Clock for `created_at` (injectable for tests). Default `Date.now`. */
  now?: () => number;
}

interface OpRow {
  site: string;
  seq: number;
  payload: string;
}

export class SqliteStore implements Store {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private closed = false;

  private readonly qFloor: Database.Statement;
  private readonly qMaxSeq: Database.Statement;
  private readonly qOne: Database.Statement;
  private readonly qInsert: Database.Statement;
  private readonly qOpsOfDoc: Database.Statement;
  private readonly qMaxPerSite: Database.Statement;
  private readonly qSnapshot: Database.Statement;
  private readonly qUpsertSnapshot: Database.Statement;
  private readonly qDeleteCovered: Database.Statement;
  private readonly txAppend: Database.Transaction<(docId: string, ops: readonly Op[]) => void>;
  private readonly txSnapshot: Database.Transaction<(docId: string, snapshot: Snapshot) => void>;

  /** `path` is a file path, or ':memory:'. Parent directories of a file path are created. */
  constructor(
    readonly path: string,
    opts: SqliteStoreOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    try {
      // Pragmas first, outside any transaction (journal_mode cannot change inside one).
      this.db.pragma('journal_mode = WAL');
      this.db.pragma(`synchronous = ${opts.synchronous ?? 'FULL'}`);
      this.db.pragma('busy_timeout = 5000');
      this.migrate();

      this.qFloor = this.db.prepare('SELECT state_vector FROM snapshots WHERE doc_id = ?');
      this.qMaxSeq = this.db.prepare('SELECT MAX(seq) AS m FROM ops WHERE doc_id = ? AND site = ?');
      this.qOne = this.db.prepare('SELECT site, seq, payload FROM ops WHERE doc_id = ? AND site = ? AND seq = ?');
      this.qInsert = this.db.prepare('INSERT INTO ops (doc_id, site, seq, counter, payload) VALUES (?, ?, ?, ?, ?)');
      this.qOpsOfDoc = this.db.prepare('SELECT site, seq, payload FROM ops WHERE doc_id = ? ORDER BY rowid');
      this.qMaxPerSite = this.db.prepare('SELECT site, MAX(seq) AS m FROM ops WHERE doc_id = ? GROUP BY site');
      this.qSnapshot = this.db.prepare('SELECT state_vector, payload FROM snapshots WHERE doc_id = ?');
      this.qUpsertSnapshot = this.db.prepare(
        `INSERT INTO snapshots (doc_id, state_vector, payload, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (doc_id) DO UPDATE SET state_vector = excluded.state_vector, payload = excluded.payload, created_at = excluded.created_at`,
      );
      this.qDeleteCovered = this.db.prepare('DELETE FROM ops WHERE doc_id = ? AND site = ? AND seq <= ?');

      this.txAppend = this.db.transaction((docId: string, ops: readonly Op[]) => this.appendInTx(docId, ops));
      this.txSnapshot = this.db.transaction((docId: string, snapshot: Snapshot) => this.snapshotInTx(docId, snapshot));
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  /** `'wal'` for a file database. (`'memory'` for ':memory:', where WAL does not apply.) */
  get journalMode(): string {
    return String(this.db.pragma('journal_mode', { simple: true }));
  }

  /** The PRAGMA synchronous level in effect: 'FULL' | 'NORMAL' | ... (numeric codes mapped). */
  get synchronous(): string {
    const n = Number(this.db.pragma('synchronous', { simple: true }));
    return ['OFF', 'NORMAL', 'FULL', 'EXTRA'][n] ?? String(n);
  }

  get schemaVersion(): number {
    return Number(this.db.pragma('user_version', { simple: true }));
  }

  // -------------------------------------------------------------------------
  // Schema versioning
  // -------------------------------------------------------------------------

  private migrate(): void {
    const found = Number(this.db.pragma('user_version', { simple: true }));
    if (found > SCHEMA_VERSION) {
      throw new StoreError(
        `database schema is version ${found}, but this build only understands up to ${SCHEMA_VERSION}; refusing to touch it (upgrade the server)`,
        'schema',
      );
    }
    if (found === 0) {
      const tables = (this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n;
      if (tables > 0) {
        throw new StoreError('database is not empty but has no schema version: it was not created by this application; refusing to touch it', 'schema');
      }
    }
    for (let v = found; v < SCHEMA_VERSION; v++) {
      // Each step is its own transaction, and the version bump is inside it: a crash mid-migration
      // leaves the previous version intact.
      this.db.transaction(() => {
        MIGRATIONS[v]!(this.db);
        this.db.pragma(`user_version = ${v + 1}`);
      }).immediate();
    }
  }

  // -------------------------------------------------------------------------
  // Store
  // -------------------------------------------------------------------------

  appendOps(docId: string, ops: readonly Op[]): void {
    if (ops.length === 0) return;
    this.txAppend.immediate(docId, ops);
  }

  private appendInTx(docId: string, ops: readonly Op[]): void {
    const floor = this.floorOf(docId);
    const last = new Map<string, number>();
    const view = {
      last: (site: string): number => {
        let v = last.get(site);
        if (v === undefined) {
          const m = (this.qMaxSeq.get(docId, site) as { m: number | null }).m ?? 0;
          v = Math.max(m, floor[site] ?? 0);
          last.set(site, v);
        }
        return v;
      },
      existing: (site: string, seq: number): Op | undefined => {
        const row = this.qOne.get(docId, site, seq) as OpRow | undefined;
        return row ? this.decodeOp(docId, row) : undefined;
      },
    };
    for (const op of planAppend(view, ops)) {
      this.qInsert.run(docId, op.site, op.seq, opCounter(op), encodeOp(op));
    }
  }

  opsSince(docId: string, stateVector: StateVector): Op[] | null {
    const floor = this.floorOf(docId);
    if (behindFloor(stateVector, floor)) return null;
    const out: Op[] = [];
    for (const row of this.qOpsOfDoc.iterate(docId) as IterableIterator<OpRow>) {
      // Filter on the indexed columns BEFORE parsing the payload.
      if (row.seq > (stateVector[row.site] ?? 0)) out.push(this.decodeOp(docId, row));
    }
    return out;
  }

  stateVector(docId: string): StateVector {
    const sv = new Map<string, number>();
    for (const [site, f] of Object.entries(this.floorOf(docId))) if (f > 0) sv.set(site, f);
    for (const row of this.qMaxPerSite.all(docId) as { site: string; m: number }[]) {
      sv.set(row.site, Math.max(sv.get(row.site) ?? 0, row.m));
    }
    return Object.fromEntries(sv);
  }

  loadSnapshot(docId: string): Snapshot | null {
    const row = this.qSnapshot.get(docId) as { state_vector: string; payload: string } | undefined;
    if (!row) return null;
    try {
      const snap = validateSnapshot(JSON.parse(row.payload));
      const column = validateStateVector(JSON.parse(row.state_vector));
      if (JSON.stringify(sortedEntries(column)) !== JSON.stringify(sortedEntries(snap.stateVector))) {
        throw new Error('state_vector column does not match the snapshot payload');
      }
      return snap;
    } catch (e) {
      throw corrupt(docId, 'snapshot', e);
    }
  }

  saveSnapshot(docId: string, snapshot: Snapshot): void {
    this.txSnapshot.immediate(docId, snapshot);
  }

  private snapshotInTx(docId: string, snapshot: Snapshot): void {
    const floor = this.floorOf(docId);
    const sv = this.stateVector(docId);
    checkSnapshotAcceptable(snapshot, sv, floor);
    // One statement writes the snapshot AND the new floor (its state_vector column) ...
    this.qUpsertSnapshot.run(docId, JSON.stringify(snapshot.stateVector), JSON.stringify(snapshot), this.now());
    // ... and, in the same transaction, the ops it covers are deleted.
    for (const [site, seq] of Object.entries(snapshot.stateVector)) {
      if (seq > 0) this.qDeleteCovered.run(docId, site, seq);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  /** The compaction floor of a document: the state vector of its latest snapshot ({} if none). */
  private floorOf(docId: string): StateVector {
    const row = this.qFloor.get(docId) as { state_vector: string } | undefined;
    if (!row) return {};
    try {
      return validateStateVector(JSON.parse(row.state_vector));
    } catch (e) {
      throw corrupt(docId, 'compaction floor', e);
    }
  }

  private decodeOp(docId: string, row: OpRow): Op {
    try {
      const op = validateOp(JSON.parse(row.payload));
      if (op.site !== row.site || op.seq !== row.seq) throw new Error(`payload is for ${op.site}#${op.seq}`);
      return op;
    } catch (e) {
      throw corrupt(docId, `op ${row.site}#${row.seq}`, e);
    }
  }
}

function sortedEntries(sv: StateVector): [string, number][] {
  return Object.entries(sv)
    .filter(([, v]) => v > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function corrupt(docId: string, what: string, cause: unknown): StoreError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const err = new StoreError(`document "${docId}": stored ${what} is damaged: ${detail}`, 'corrupt');
  (err as { cause?: unknown }).cause = cause;
  return err;
}


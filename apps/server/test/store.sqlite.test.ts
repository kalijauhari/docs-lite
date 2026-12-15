import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Doc, type Op } from '@docs-lite/crdt';
import { SCHEMA_VERSION, SqliteStore } from '../src/sqliteStore.js';
import { encodeOp, StoreError } from '../src/store.js';
import { fixture, snapshotOf, storeContract } from './store.contract.js';

const root = mkdtempSync(join(tmpdir(), 'docs-lite-sqlite-'));
let n = 0;
const nextPath = (): string => join(root, `db${n++}`, 'docs.db');
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// The same suite InMemoryStore runs: any difference between the two is a bug in one of them.
storeContract('SqliteStore (:memory:)', () => new SqliteStore(':memory:'));
storeContract('SqliteStore (file, WAL)', () => new SqliteStore(nextPath()));

const keys = (ops: readonly Op[] | null): string[] | null => ops && ops.map((o) => `${o.site}${o.seq}`);

describe('SqliteStore specifics', () => {
  let path: string;
  const open: SqliteStore[] = [];
  const raws: Database.Database[] = [];
  const store = (p = path, o?: ConstructorParameters<typeof SqliteStore>[1]): SqliteStore => {
    const s = new SqliteStore(p, o);
    open.push(s);
    return s;
  };
  const raw = (p = path): Database.Database => {
    mkdirSync(dirname(p), { recursive: true });
    const d = new Database(p);
    raws.push(d);
    return d;
  };
  beforeEach(() => {
    path = nextPath();
  });
  afterEach(() => {
    for (const r of raws.splice(0)) r.close();
    for (const s of open.splice(0)) s.close();
  });

  describe('configuration', () => {
    it('uses WAL and synchronous=FULL by default (ack means durably stored)', () => {
      const s = store();
      expect(s.journalMode).toBe('wal');
      expect(s.synchronous).toBe('FULL');
    });

    it('synchronous can be relaxed explicitly', () => {
      expect(store(path, { synchronous: 'NORMAL' }).synchronous).toBe('NORMAL');
    });

    it('creates missing parent directories', () => {
      store(join(root, 'a', 'b', 'c', 'docs.db'));
      expect(existsSync(join(root, 'a', 'b', 'c', 'docs.db'))).toBe(true);
    });

    it('close() is idempotent', () => {
      const s = store();
      s.close();
      expect(() => s.close()).not.toThrow();
    });
  });

  describe('schema versioning (PRAGMA user_version)', () => {
    it('stamps a new database with the current version', () => {
      expect(store().schemaVersion).toBe(SCHEMA_VERSION);
    });

    it('creates the documented tables with the documented primary keys', () => {
      store();
      const r = raw();
      const cols = (t: string) => (r.pragma(`table_info(${t})`) as { name: string; pk: number }[]).map((c) => [c.name, c.pk]);
      expect(cols('ops')).toEqual([['doc_id', 1], ['site', 2], ['seq', 3], ['counter', 0], ['payload', 0]]);
      expect(cols('snapshots')).toEqual([['doc_id', 1], ['state_vector', 0], ['payload', 0], ['created_at', 0]]);
    });

    it('re-opening an up-to-date database is a no-op that keeps the data', () => {
      const f = fixture();
      const a = store();
      a.appendOps('d', f.a);
      a.close();
      const b = store();
      expect(b.schemaVersion).toBe(SCHEMA_VERSION);
      expect(b.stateVector('d')).toEqual({ a: 5 });
    });

    it('REFUSES a database written by a newer build, and leaves it untouched', () => {
      store().close();
      const r = raw();
      r.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
      r.close();
      let err: unknown;
      try {
        new SqliteStore(path);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(StoreError);
      expect((err as StoreError).code).toBe('schema');
      expect((err as StoreError).message).toMatch(/newer|only understands/);
      const check = raw();
      expect(check.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION + 1);
    });

    it('REFUSES a non-empty database that has no version (not ours), and does not modify it', () => {
      const r = raw();
      r.exec('CREATE TABLE something_else (x)');
      r.close();
      expect(() => new SqliteStore(path)).toThrowError(/not created by this application/);
      const check = raw();
      expect(check.pragma('user_version', { simple: true })).toBe(0);
      expect((check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name)).toEqual([
        'something_else',
      ]);
    });
  });

  describe('durability across close/reopen', () => {
    it('log, snapshot, floor and state vector all survive a reopen', () => {
      const f = fixture();
      const a = store();
      a.appendOps('d', [...f.a, ...f.b]);
      const snap = snapshotOf([...f.a.slice(0, 3), ...f.b]);
      a.saveSnapshot('d', snap);
      a.close();

      const b = store();
      expect(b.stateVector('d')).toEqual({ a: 5, b: 2 });
      expect(b.loadSnapshot('d')).toEqual(snap);
      expect(b.opsSince('d', {})).toBeNull(); // the floor survived
      expect(keys(b.opsSince('d', { a: 3, b: 2 }))).toEqual(['a4', 'a5']);
    });

    it('append order (replay order) survives reopen, compaction, and later appends', () => {
      const f = fixture();
      const a = store();
      a.appendOps('d', [f.a[0]!, f.a[1]!]);
      a.appendOps('d', [f.b[0]!]);
      a.appendOps('d', [f.a[2]!, f.b[1]!]);
      a.saveSnapshot('d', snapshotOf([f.a[0]!, f.a[1]!, f.b[0]!]));
      a.appendOps('d', [f.a[3]!, f.a[4]!]);
      a.close();
      const b = store();
      expect(keys(b.opsSince('d', { a: 2, b: 1 }))).toEqual(['a3', 'b2', 'a4', 'a5']);
    });

    it('an in-memory database starts empty every time', () => {
      const a = new SqliteStore(':memory:');
      a.appendOps('d', fixture().a);
      a.close();
      const b = new SqliteStore(':memory:');
      expect(b.stateVector('d')).toEqual({});
      b.close();
    });

    it('records created_at from the injected clock', () => {
      const s = store(path, { now: () => 1234 });
      const f = fixture();
      s.appendOps('d', f.a);
      s.saveSnapshot('d', snapshotOf(f.a));
      expect(raw().prepare('SELECT created_at FROM snapshots').pluck().get()).toBe(1234);
    });
  });

  describe('what is physically stored', () => {
    it('one row per op, with the Lamport counter in its own column and canonical JSON as payload', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      const rows = raw().prepare('SELECT doc_id, site, seq, counter, payload FROM ops ORDER BY rowid').all() as {
        doc_id: string;
        site: string;
        seq: number;
        counter: number;
        payload: string;
      }[];
      expect(rows.map((r) => `${r.doc_id}/${r.site}${r.seq}`)).toEqual(['d/a1', 'd/a2', 'd/a3', 'd/a4', 'd/a5']);
      expect(rows.map((r) => r.payload)).toEqual(f.a.map(encodeOp));
      expect(rows[0]!.counter).toBe(1);
    });

    it('the primary key itself rejects a duplicate (defence in depth under planAppend)', () => {
      const s = store();
      s.appendOps('d', fixture().a.slice(0, 1));
      expect(() =>
        raw().prepare("INSERT INTO ops (doc_id, site, seq, counter, payload) VALUES ('d', 'a', 1, 1, '{}')").run(),
      ).toThrowError(/UNIQUE|PRIMARY/);
    });

    it('compaction physically removes the covered rows and keeps one snapshot row per document', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)));
      s.saveSnapshot('d', snapshotOf(f.a.slice(0, 4)));
      const r = raw();
      expect(r.prepare('SELECT COUNT(*) FROM ops').pluck().get()).toBe(1);
      expect(r.prepare('SELECT COUNT(*) FROM snapshots').pluck().get()).toBe(1);
      expect(r.prepare('SELECT state_vector FROM snapshots').pluck().get()).toBe('{"a":4}');
    });
  });

  describe('atomicity (failures injected with SQLite triggers)', () => {
    it('appendOps: a failure on the LAST row of a batch leaves none of the batch behind', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a.slice(0, 1));
      raw().exec(`CREATE TRIGGER boom BEFORE INSERT ON ops WHEN NEW.seq = 4 BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      expect(() => s.appendOps('d', f.a.slice(1, 5))).toThrowError(/injected/); // a2, a3 fine; a4 explodes
      expect(s.stateVector('d')).toEqual({ a: 1 });
      expect(keys(s.opsSince('d', {}))).toEqual(['a1']);
      // The store is still usable afterwards (the transaction was rolled back, not left open).
      raw().exec('DROP TRIGGER boom');
      s.appendOps('d', f.a.slice(1, 5));
      expect(s.stateVector('d')).toEqual({ a: 5 });
    });

    it('saveSnapshot: if deleting the covered ops fails, the snapshot and the floor are NOT written either', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      raw().exec(`CREATE TRIGGER boom BEFORE DELETE ON ops BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      expect(() => s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)))).toThrowError(/injected/);
      expect(s.loadSnapshot('d')).toBeNull();
      expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']); // no floor, all ops still there
      expect(s.stateVector('d')).toEqual({ a: 5 });
    });

    it('saveSnapshot: if writing the snapshot fails, no op is deleted', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      raw().exec(`CREATE TRIGGER boom BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      expect(() => s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)))).toThrowError(/injected/);
      expect(keys(s.opsSince('d', {}))).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
      expect(s.loadSnapshot('d')).toBeNull();
    });

    it('saveSnapshot: a failure while REPLACING a snapshot keeps the previous snapshot AND its floor', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      const first = snapshotOf(f.a.slice(0, 2));
      s.saveSnapshot('d', first);
      raw().exec(`CREATE TRIGGER boom BEFORE DELETE ON ops BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      expect(() => s.saveSnapshot('d', snapshotOf(f.a.slice(0, 4)))).toThrowError(/injected/);
      expect(s.loadSnapshot('d')).toEqual(first);
      expect(keys(s.opsSince('d', { a: 2 }))).toEqual(['a3', 'a4', 'a5']); // old floor (2), old log intact
      expect(s.opsSince('d', { a: 1 })).toBeNull();
    });

    it('a refused snapshot (ahead of the log) writes nothing at all', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a.slice(0, 2));
      expect(() => s.saveSnapshot('d', snapshotOf(f.a))).toThrowError(StoreError);
      expect(raw().prepare('SELECT COUNT(*) FROM snapshots').pluck().get()).toBe(0);
      expect(raw().prepare('SELECT COUNT(*) FROM ops').pluck().get()).toBe(2);
    });
  });

  describe('reads are validated: a damaged row fails ONE document with StoreError(corrupt), not the process', () => {
    function corruptCode(fn: () => unknown): string | undefined {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(StoreError);
        return (e as StoreError).code;
      }
      return undefined;
    }

    it('garbage op payload', () => {
      const s = store();
      s.appendOps('d', fixture().a);
      raw().prepare("UPDATE ops SET payload = 'not json' WHERE seq = 2").run();
      expect(corruptCode(() => s.opsSince('d', {}))).toBe('corrupt');
    });

    it('op payload that parses but is not a valid op', () => {
      const s = store();
      s.appendOps('d', fixture().a);
      raw().prepare(`UPDATE ops SET payload = '{"type":"insert","site":"a","seq":2}' WHERE seq = 2`).run();
      expect(corruptCode(() => s.opsSince('d', {}))).toBe('corrupt');
    });

    it('op payload whose (site, seq) disagrees with its row (a swapped/misplaced row)', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      raw().prepare('UPDATE ops SET payload = ? WHERE seq = 2').run(encodeOp(f.a[2]!));
      expect(corruptCode(() => s.opsSince('d', {}))).toBe('corrupt');
    });

    it('names the document in the message', () => {
      const s = store();
      s.appendOps('my-doc', fixture().a);
      raw().prepare("UPDATE ops SET payload = 'x' WHERE seq = 1").run();
      expect(() => s.opsSince('my-doc', {})).toThrowError(/my-doc/);
    });

    it('a damaged op does not affect other documents', () => {
      const s = store();
      const f = fixture();
      s.appendOps('bad', f.a);
      s.appendOps('good', f.a);
      raw().prepare("UPDATE ops SET payload = 'x' WHERE doc_id = 'bad' AND seq = 1").run();
      expect(corruptCode(() => s.opsSince('bad', {}))).toBe('corrupt');
      expect(keys(s.opsSince('good', {}))).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    });

    it('appendOps comparing against a damaged stored op reports corruption instead of guessing', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a.slice(0, 2));
      raw().prepare("UPDATE ops SET payload = 'x' WHERE seq = 2").run();
      expect(corruptCode(() => s.appendOps('d', [f.a[1]!]))).toBe('corrupt');
    });

    it('garbage snapshot payload', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      s.saveSnapshot('d', snapshotOf(f.a));
      raw().prepare("UPDATE snapshots SET payload = '{broken'").run();
      expect(corruptCode(() => s.loadSnapshot('d'))).toBe('corrupt');
    });

    it('structurally invalid snapshot (a node placed before its origin)', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      const snap = snapshotOf(f.a);
      snap.nodes.reverse();
      s.saveSnapshot('d', snapshotOf(f.a)); // a legitimate row first, then damage it
      raw().prepare('UPDATE snapshots SET payload = ?').run(JSON.stringify(snap));
      expect(corruptCode(() => s.loadSnapshot('d'))).toBe('corrupt');
    });

    it('state_vector column that disagrees with the snapshot payload', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      s.saveSnapshot('d', snapshotOf(f.a));
      raw().prepare(`UPDATE snapshots SET state_vector = '{"a":1}'`).run();
      expect(corruptCode(() => s.loadSnapshot('d'))).toBe('corrupt');
    });

    it('a damaged floor makes opsSince and appendOps fail loudly rather than serve a wrong diff', () => {
      const s = store();
      const f = fixture();
      s.appendOps('d', f.a);
      s.saveSnapshot('d', snapshotOf(f.a.slice(0, 3)));
      raw().prepare(`UPDATE snapshots SET state_vector = 'oops'`).run();
      expect(corruptCode(() => s.opsSince('d', {}))).toBe('corrupt');
      expect(corruptCode(() => s.appendOps('d', [f.a[0]!]))).toBe('corrupt');
    });
  });

  describe('behaves like the doc it stores', () => {
    it('a snapshot + the later ops rebuild exactly the original replica, tombstones included', () => {
      const live = new Doc('live');
      const ops: Op[] = [...live.insertText(0, 'hello world'), ...live.deleteRange(2, 3), ...live.insertText(0, '\u{1F600}')];
      const s = store();
      s.appendOps('d', ops.slice(0, 8));
      s.saveSnapshot('d', snapshotOf(ops.slice(0, 8)));
      s.appendOps('d', ops.slice(8));
      s.close();

      const s2 = store();
      const rebuilt = Doc.fromSnapshot('srv', s2.loadSnapshot('d')!);
      rebuilt.applyAll(s2.opsSince('d', rebuilt.stateVector())!);
      expect(rebuilt.pendingCount()).toBe(0);
      expect(rebuilt.sameStateAs(live)).toBe(true);
      expect(rebuilt.text()).toBe(live.text());
    });
  });
});

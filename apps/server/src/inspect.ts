/**
 * Look inside the database file without modifying any document. Safe to run while the server is up
 * (WAL readers do not block the writer). Physical facts come from a read-only connection; the logical
 * ones (state vector, text) from `SqliteStore`, i.e. through exactly the validation the server applies.
 * Like the server, `SqliteStore` would apply a pending schema migration or refuse a newer schema, so
 * this tool exits with that error instead of reporting every document as damaged.
 *
 *   npm run db:inspect                 # default database (data/docs.db at the repo root)
 *   npm run db:inspect -- path/to.db   # another file
 *   npm run db:inspect -- --ops        # also list every op row
 *
 * Prints, per document: how many op rows are in the log, the snapshot (if any) and its age, the
 * compaction floor, the durable state vector, and the text a client would see.
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Doc } from '@docs-lite/crdt';
import { SqliteStore } from './sqliteStore.js';

const args = process.argv.slice(2);
const listOps = args.includes('--ops');
const positional = args.filter((a) => !a.startsWith('--'));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const path = resolve(positional[0] ?? process.env['DB_PATH'] ?? resolve(repoRoot, 'data', 'docs.db'));

if (!existsSync(path)) {
  console.error(`no database at ${path}`);
  process.exit(1);
}

let store: SqliteStore;
try {
  store = new SqliteStore(path);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
const raw = new Database(path, { readonly: true, fileMustExist: true });
console.log(`database ${path}`);
console.log(`schema user_version=${String(raw.pragma('user_version', { simple: true }))} journal_mode=${String(raw.pragma('journal_mode', { simple: true }))}`);

const docs = raw
  .prepare('SELECT doc_id FROM (SELECT doc_id FROM ops UNION SELECT doc_id FROM snapshots) ORDER BY doc_id')
  .all() as { doc_id: string }[];
console.log(`${docs.length} document(s)\n`);

const opCount = raw.prepare('SELECT COUNT(*) FROM ops WHERE doc_id = ?').pluck();
const snapRow = raw.prepare('SELECT state_vector, length(payload) AS bytes, created_at FROM snapshots WHERE doc_id = ?');
const opRows = raw.prepare('SELECT rowid, site, seq, counter, payload FROM ops WHERE doc_id = ? ORDER BY rowid');

for (const { doc_id: id } of docs) {
  const snap = snapRow.get(id) as { state_vector: string; bytes: number; created_at: number } | undefined;
  console.log(`== ${id}`);
  console.log(`   ops rows in log : ${String(opCount.get(id))}`);
  if (snap) {
    console.log(`   snapshot        : ${snap.bytes} bytes, taken ${new Date(snap.created_at).toISOString()}`);
    console.log(`   compaction floor: ${snap.state_vector}   (ops at/below this are deleted)`);
  } else {
    console.log('   snapshot        : none (the whole history is in the log)');
  }
  try {
    const sv = store.stateVector(id);
    const s = store.loadSnapshot(id);
    const doc = s ? Doc.fromSnapshot('inspect', s) : new Doc('inspect');
    doc.applyAll(store.opsSince(id, doc.stateVector()) ?? []);
    const text = doc.text();
    console.log(`   state vector    : ${JSON.stringify(sv)}`);
    console.log(`   elements        : ${doc.totalElements} (${doc.totalElements - [...text].length} tombstones), pending=${doc.pendingCount()}`);
    console.log(`   text            : ${JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}...` : text)}`);
  } catch (e) {
    console.log(`   !! DAMAGED: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (listOps) for (const r of opRows.all(id) as { rowid: number; site: string; seq: number; counter: number; payload: string }[]) {
    console.log(`   #${r.rowid} ${r.site}:${r.seq} counter=${r.counter} ${r.payload}`);
  }
  console.log('');
}
raw.close();
store.close();

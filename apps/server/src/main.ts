import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay } from './server.js';
import { SqliteStore } from './sqliteStore.js';

// DB_PATH overrides the location (relative paths resolve against the CURRENT directory, as usual).
// The default is `data/docs.db` at the REPOSITORY ROOT, not the cwd: `npm run dev` runs this with the
// workspace directory as cwd, and a cwd-relative default would silently create apps/server/data.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dbPath = process.env['DB_PATH'] ? resolve(process.env['DB_PATH']) : resolve(repoRoot, 'data', 'docs.db');

const port = Number(process.env['PORT'] ?? 3001);
// Unset -> the relay's default. Mostly a test hook (the crash test needs compaction to happen within a few dozen ops).
const snapshotEveryOps = process.env['SNAPSHOT_EVERY_OPS'] === undefined ? undefined : Number(process.env['SNAPSHOT_EVERY_OPS']);
const store = new SqliteStore(dbPath);
const relay = await startRelay({
  port,
  host: process.env['HOST'] ?? '0.0.0.0',
  store,
  ...(snapshotEveryOps === undefined ? {} : { snapshotEveryOps }),
  log: (m) => console.log(`[server] ${m}`),
});
console.log(`[server] listening on :${relay.port}, database ${dbPath} (journal=${store.journalMode}, synchronous=${store.synchronous})`);

// relay.close() also closes the store (checkpointing the WAL).
const shutdown = (): void => void relay.close().then(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/**
 * Crash recovery: run the REAL server (src/main.ts, SqliteStore on a temp file) as a child process,
 * SIGKILL it while clients are typing, restart it on the same file, and prove that no op a client had
 * seen acked was lost.
 *
 * SIGKILL gives the process no chance to flush, checkpoint or close anything, which is exactly the
 * "crash" case. What it does NOT model is power loss (the OS page cache survives a process kill); that
 * is what `synchronous=FULL` is for, and it is documented rather than tested (docs/notes.md).
 *
 * The child is `node --import tsx ...`, a SINGLE process. `tsx`'s own CLI wraps the program in a second
 * process, and killing the wrapper would leave the real server running.
 *
 * Event-driven throughout: we wait for the child's "listening" line and for acks, never for time.
 * Each client lives across all crashes, keeps its own replica, and keeps an outbox of every op it ever
 * made, exactly like the real client: after a reconnect it resends whatever the server's ack says is missing.
 */
import Database from 'better-sqlite3';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Op } from '@docs-lite/crdt';
import { TestClient } from './helpers.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Watchdog only: turns a hang into a failure. Never reached in a healthy run. */
const WATCHDOG_MS = 90_000;
const DOC = 'crashdoc';

interface Server {
  child: ChildProcess;
  port: number;
  /** SIGKILL and wait until the process is really gone. */
  kill(): Promise<void>;
}

const running: Server[] = [];

function startServer(dbPath: string, env: Record<string, string> = {}): Promise<Server> {
  return new Promise((resolveServer, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
      cwd: repoRoot,
      env: { ...process.env, DB_PATH: dbPath, PORT: '0', HOST: '127.0.0.1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const server: Server = {
      child,
      port: 0,
      async kill() {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      },
    };
    running.push(server);
    const watchdog = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), WATCHDOG_MS);
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /listening on :(\d+)/.exec(out);
      if (m && server.port === 0) {
        server.port = Number(m[1]);
        clearTimeout(watchdog);
        resolveServer(server);
      }
    });
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    child.once('exit', (code, signal) => {
      clearTimeout(watchdog);
      if (server.port === 0) reject(new Error(`server exited before listening (code ${code}, signal ${signal}):\n${out}`));
    });
  });
}

/** What the SERVER-SIDE FILE holds for `site`: highest seq across the log and the compaction floor. */
function storedSeq(dbPath: string, site: string): number {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    const fromLog = db.prepare('SELECT MAX(seq) FROM ops WHERE doc_id = ? AND site = ?').pluck().get(DOC, site) as number | null;
    const snap = db.prepare('SELECT state_vector FROM snapshots WHERE doc_id = ?').pluck().get(DOC) as string | undefined;
    const floor = snap ? ((JSON.parse(snap) as Record<string, number>)[site] ?? 0) : 0;
    return Math.max(fromLog ?? 0, floor);
  } finally {
    db.close();
  }
}

let dir: string;
let dbPath: string;
let clients: TestClient[];
/** Every op each site ever made, in seq order (the client's outbox; nothing is ever trimmed here). */
let outbox: Map<string, Op[]>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'docs-lite-crash-'));
  dbPath = join(dir, 'docs.db');
  clients = [];
  outbox = new Map();
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => undefined);
  for (const s of running.splice(0)) await s.kill();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Connect `c` to `server`, then resend every outbox op the server's ack says it lacks. */
async function connect(c: TestClient, server: Server): Promise<void> {
  c.port = server.port;
  const before = c.received.length;
  await c.join();
  const ack = c.received
    .slice(before)
    .filter((m) => m.type === 'ack' && m.site === c.site)
    .map((m) => (m.type === 'ack' ? m.seq : 0))
    .at(-1)!;
  const missing = (outbox.get(c.site) ?? []).filter((op) => op.seq > ack);
  if (missing.length > 0) c.send({ type: 'op', ops: missing });
}

function typeSome(c: TestClient, i: number): void {
  const ch = String.fromCharCode(97 + ((i + c.site.charCodeAt(0)) % 26));
  const ops = c.type(Math.min(i, c.doc.length), ch); // optimistic local apply + send, never waits
  outbox.set(c.site, [...(outbox.get(c.site) ?? []), ...ops]);
}

describe('crash recovery (child process, SIGKILL)', () => {
  it(
    'every acked op survives SIGKILL while clients are mid-typing, across three crashes, with compaction in play',
    async () => {
      const sites = ['A', 'B', 'C'];
      clients = sites.map((s) => new TestClient(0, s, DOC));
      const everAcked = new Map<string, number>(sites.map((s) => [s, 0]));

      for (let cycle = 0; cycle < 3; cycle++) {
        // Compaction every 20 ops, so crashes land before, between and after snapshots.
        const server = await startServer(dbPath, { SNAPSHOT_EVERY_OPS: '20' });
        await Promise.all(clients.map((c) => connect(c, server)));
        const base = new Map(clients.map((c) => [c.site, c.acked] as const));

        // Blast ops from every client without waiting for acks. The server drains one socket's backlog at a
        // time, so acks arrive unevenly (one client can be 30 ahead while another has none). Kill the instant
        // EVERY client has made some progress, while the rest of the backlog is still unacked and in flight.
        for (let i = 0; i < 40; i++) for (const c of clients) typeSome(c, i);
        const progress = 5 + cycle * 5;
        await Promise.all(clients.map((c) => c.waitFor(() => clients.every((x) => x.acked - base.get(x.site)! >= progress))));
        const ackedAtKill = new Map(clients.map((c) => [c.site, c.acked] as const));
        await server.kill();
        expect(server.child.signalCode).toBe('SIGKILL');
        await Promise.all(clients.map((c) => c.waitClosed()));

        // The file is still a valid database and already holds every op that was acked, before anyone reconnects.
        for (const [site, acked] of ackedAtKill) {
          expect(storedSeq(dbPath, site), `cycle ${cycle}, site ${site}, acked ${acked}`).toBeGreaterThanOrEqual(acked);
          everAcked.set(site, Math.max(everAcked.get(site) ?? 0, acked));
        }
      }
      expect([...everAcked.values()].every((n) => n > 0)).toBe(true);

      // Final restart (default snapshot cadence). Everyone reconnects and resends; a FRESH client joins with nothing.
      const server = await startServer(dbPath);
      await Promise.all(clients.map((c) => connect(c, server)));
      const made = new Map(sites.map((s) => [s, outbox.get(s)!.length] as const));
      await Promise.all(clients.map((c) => c.waitFor(() => c.acked === made.get(c.site))));

      const fresh = new TestClient(server.port, 'Fresh', DOC);
      clients.push(fresh);
      await fresh.join();
      const covers = (c: TestClient): boolean => sites.every((s) => (c.doc.stateVector()[s] ?? 0) >= made.get(s)!);
      await Promise.all([...clients].map((c) => c.waitFor(() => covers(c))));

      // 1) Nothing acked was lost. 2) Nothing was duplicated or reordered: every replica is byte-identical.
      for (const s of sites) {
        expect(fresh.doc.stateVector()[s]).toBe(made.get(s));
        expect(fresh.doc.stateVector()[s]!).toBeGreaterThanOrEqual(everAcked.get(s)!);
      }
      expect(fresh.doc.pendingCount()).toBe(0);
      for (const c of clients) expect(c.doc.sameStateAs(fresh.doc)).toBe(true);
      expect(fresh.doc.text()).toHaveLength(sites.reduce((n, s) => n + made.get(s)!, 0));
    },
    WATCHDOG_MS * 2,
  );

  it(
    'SIGKILL the instant the FIRST ack is seen: the acked op is already in the file (batches of 1, 40 and 3000)',
    async () => {
      // The kill follows the first ack with nothing in between (the wait resolves in the same event-loop turn
      // that parsed the ack frame). If the server ever acked before the row was committed, or committed it
      // later (e.g. on a timer), this is the window in which the row would be lost.
      for (const size of [1, 40, 3000]) {
        const path = join(dir, `first-ack-${size}.db`);
        const server = await startServer(path);
        const c = new TestClient(server.port, `K${size}`, DOC);
        clients.push(c);
        await c.join();

        c.type(0, 'x'.repeat(size));
        await c.waitFor(() => c.acked >= 1);
        const ackedAtFirstAck = c.acked;
        await server.kill();
        expect(server.child.signalCode).toBe('SIGKILL');
        await c.waitClosed();

        const db = new Database(path, { fileMustExist: true });
        try {
          expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          const stored = db.prepare('SELECT MAX(seq) FROM ops WHERE doc_id = ? AND site = ?').pluck().get(DOC, c.site) as number | null;
          expect(stored ?? 0, `batch of ${size}: acked ${ackedAtFirstAck} but the file holds ${stored}`).toBeGreaterThanOrEqual(ackedAtFirstAck);
        } finally {
          db.close();
        }
      }
    },
    WATCHDOG_MS * 2,
  );
});

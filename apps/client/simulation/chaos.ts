/**
 * The REAL-stack chaos run. Same plan generator and same end-state invariants as the virtual-time simulation (world.ts),
 * but nothing is simulated: real `ws` sockets and a real relay on real time, with a fault-injecting TCP proxy in
 * between (proxy.ts) that delays bytes, severs connections and half-opens them.
 *
 * What it is for: checking that the real stack behaves like the model. Differences it can expose that the virtual run
 * cannot: `ws` close handshakes, real heartbeat eviction of half-open sockets, partial TCP reads, event-loop ordering.
 * What it is NOT: deterministic. A seed fixes the plan and the choice of victims, not the exact interleaving, so a
 * failure here is reproduced with the virtual sim first (`npm run sim`) and only then, if it does not reproduce there,
 * with `npm run sim:chaos` again (same seed, similar but not identical schedule). That asymmetry is by design.
 *
 * Timing: heartbeats are shortened (100 ms) so a half-open socket is found in well under a second; the plan's waits are
 * scaled down to at most 12 ms. That pacing is the FAULT SCHEDULE (how long a fault stays in place), never a wait for
 * a result: every "has it converged?" question is answered event-driven (client state subscriptions), and the only
 * timer in the wait is a watchdog that turns a hang into a failure.
 *
 * Not modelled here: server restarts (the port would have to be reclaimed; the virtual sim and test/persistence cover
 * them) and long partitions (`drop`/`partition` steps become sever / half-open of a random live connection).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Doc } from '@docs-lite/crdt';
import { CollabClient, type SocketLike } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { InMemoryStore, SqliteStore, startRelay, type Relay, type Store } from '../../server/src/index.js';
import { SimTextarea } from '../test/sim.js';
import { applyEditStep } from './edit.js';
import { generatePlan, type SimConfig, type Step } from './plan.js';
import { Rng } from './prng.js';
import { FaultProxy } from './proxy.js';

const DOC = 'chaosdoc';
const HEARTBEAT_MS = 100;
const MAX_PACE_MS = 12;

export interface ChaosStats {
  steps: number;
  severed: number;
  halfOpened: number;
  connections: number;
  reconnects: number;
  bytesUp: number;
  bytesDown: number;
  finalChars: number;
  finalOps: number;
  skippedRestarts: number;
}

export interface ChaosResult {
  ok: boolean;
  seed: number;
  failure?: string;
  stats: ChaosStats;
  wallMs: number;
}

class WsSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  private readonly ws: WebSocket;
  constructor(url: string, counter: { n: number }) {
    counter.n++;
    this.ws = new WebSocket(url);
    this.ws.onopen = (e) => this.onopen?.(e);
    this.ws.onerror = (e) => this.onerror?.(e);
    this.ws.onclose = (e) => this.onclose?.({ code: e.code, reason: e.reason });
    this.ws.onmessage = (e) => this.onmessage?.({ data: e.data });
  }
  get readyState(): number {
    return this.ws.readyState;
  }
  send(data: string): void {
    this.ws.send(data);
  }
  close(code?: number, reason?: string): void {
    // A half-open socket can sit in CLOSING for the 30 s handshake timeout; the client has already abandoned it.
    if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    else this.ws.close(code, reason);
  }
}

interface Peer {
  site: string;
  client: CollabClient;
  ctrl: EditorController;
  ta: SimTextarea;
  domViolations: string[];
}

export async function runChaos(cfg: SimConfig, plan: Step[] = generatePlan(cfg)): Promise<ChaosResult> {
  const started = Date.now();
  const rng = new Rng(cfg.seed);
  const dir = cfg.store === 'sqlite' ? mkdtempSync(join(tmpdir(), 'docs-lite-chaos-')) : null;
  const store: Store = dir ? new SqliteStore(join(dir, 'chaos.db'), { synchronous: 'NORMAL' }) : new InMemoryStore();
  const log: string[] = [];
  const stats: ChaosStats = { steps: 0, severed: 0, halfOpened: 0, connections: 0, reconnects: 0, bytesUp: 0, bytesDown: 0, finalChars: 0, finalOps: 0, skippedRestarts: 0 };
  let relay: Relay | null = null;
  let proxy: FaultProxy | null = null;
  const peers: Peer[] = [];
  const counter = { n: 0 };
  let failure: string | undefined;

  try {
    relay = await startRelay({
      store,
      port: 0,
      snapshotEveryOps: cfg.snapshotEvery,
      limits: { heartbeatIntervalMs: HEARTBEAT_MS },
      log: (m) => log.push(m),
    });
    proxy = new FaultProxy(relay.port, rng.fork('proxy'), 600);
    const proxyPort = await proxy.listen();
    proxy.setDelay(0, 15);

    for (let i = 0; i < cfg.clients; i++) {
      const site = `c${i}`;
      const jitter = rng.fork(`backoff:${i}`);
      const client = new CollabClient({
        url: `ws://127.0.0.1:${proxyPort}/ws`,
        docId: DOC,
        site,
        name: `User ${i}`,
        createSocket: (url) => new WsSocket(url, counter),
        timers: {
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
          nextFrame: (fn) => queueMicrotask(fn),
          now: () => Date.now(),
        },
        random: () => jitter.next(),
        backoffBaseMs: 15,
        backoffMaxMs: 150,
        heartbeatIntervalMs: HEARTBEAT_MS,
        heartbeatTimeoutMs: 250,
        autoConnect: false,
      });
      const ctrl = new EditorController(client);
      const ta = new SimTextarea(ctrl);
      const peer: Peer = { site, client, ctrl, ta, domViolations: [] };
      client.subscribe(() => {
        if (!ctrl.isComposing && ta.value !== client.doc.text()) peer.domViolations.push(`${site}: DOM != doc`);
      });
      peers.push(peer);
    }
    for (const p of peers) p.client.goOnline();

    // ---- the fault schedule
    for (const step of plan) {
      stats.steps++;
      if (!applyEditStep(peers[(step as { client?: number }).client ?? 0]!, step)) {
        const p = peers[(step as { client?: number }).client ?? 0]!;
        switch (step.kind) {
          case 'offline':
            p.client.goOffline();
            break;
          case 'online':
            p.client.goOnline();
            break;
          case 'netEvent':
            p.client.networkChanged(step.online);
            break;
          case 'drop':
            proxy.sever();
            break;
          case 'partition':
            proxy.halfOpen();
            break;
          case 'restart':
            stats.skippedRestarts++;
            break;
          case 'idle':
            break;
        }
      }
      await new Promise<void>((r) => setTimeout(r, Math.min(MAX_PACE_MS, step.wait / 10)));
    }

    // ---- heal and drain (event-driven; the watchdog only turns a hang into a failure)
    proxy.setDelay(0, 0);
    for (const p of peers) if (p.client.getState().status === 'offline' || p.client.getState().status === 'superseded') p.client.goOnline();
    const quiet = (): boolean => {
      if (!relay) return false;
      const sv = store.stateVector(DOC);
      const sites = new Set(relay.peers(DOC).map((x) => x.site));
      return peers.every((p) => {
        const s = p.client.getState();
        if (s.status !== 'online' || p.client.pendingOps().length !== 0 || p.client.doc.pendingCount() !== 0) return false;
        const mine = p.client.doc.stateVector();
        for (const k of new Set([...Object.keys(sv), ...Object.keys(mine)])) if ((sv[k] ?? 0) !== (mine[k] ?? 0)) return false;
        return sites.has(p.site);
      }) && sites.size === peers.length;
    };
    await new Promise<void>((resolve, reject) => {
      const offs: Array<() => void> = [];
      const watchdog = setTimeout(() => {
        offs.forEach((o) => o());
        reject(new Error(`did not converge within 30 s of healing\n${describe(peers, store)}\nrelay log tail:\n${log.slice(-10).join('\n')}`));
      }, 30_000);
      const check = (): void => {
        if (quiet()) {
          clearTimeout(watchdog);
          offs.forEach((o) => o());
          resolve();
        }
      };
      for (const p of peers) offs.push(p.client.subscribe(check));
      check();
    });
    // Everything has settled, but a late frame may still be in a socket buffer: yield once and re-check.
    await new Promise<void>((r) => setImmediate(r));
    if (!quiet()) throw new Error('state changed again right after converging\n' + describe(peers, store));

    verify(peers, store, relay, log);
    stats.finalChars = peers[0]!.client.doc.text().length;
    stats.finalOps = Object.values(peers[0]!.client.doc.stateVector()).reduce((a, b) => a + b, 0);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    for (const p of peers) p.client.destroy();
    if (proxy) {
      stats.severed = proxy.stats.severed;
      stats.halfOpened = proxy.stats.halfOpened;
      stats.bytesUp = proxy.stats.bytesUp;
      stats.bytesDown = proxy.stats.bytesDown;
      await proxy.close();
    }
    stats.connections = counter.n;
    stats.reconnects = Math.max(0, counter.n - cfg.clients);
    try {
      await relay?.close();
    } catch {
      /* best effort */
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  return { ok: failure === undefined, seed: cfg.seed, failure, stats, wallMs: Date.now() - started };
}

function describe(peers: Peer[], store: Store): string {
  return [`store sv=${JSON.stringify(store.stateVector(DOC))}`, ...peers.map((p) => `  ${p.site}: status=${p.client.getState().status} unacked=${p.client.pendingOps().length} sv=${JSON.stringify(p.client.doc.stateVector())} err=${p.client.getState().lastError ?? '-'}`)].join('\n');
}

/** The same end-state invariants as the virtual sim (see world.ts verifyEndState / verifyPresence). */
function verify(peers: Peer[], store: Store, relay: Relay, log: string[]): void {
  const badAt = log.findIndex((l) => /protocol error|internal error|ERROR/.test(l));
  if (badAt >= 0) {
    // The relay log around the first error is the evidence: which connection, and what happened to it just before.
    const context = log.slice(Math.max(0, badAt - 12), badAt + 4).map((l, i) => `  ${Math.max(0, badAt - 12) + i === badAt ? '>>' : '  '} ${l}`);
    throw new Error(`server-error-log: ${log[badAt]}\nrelay log around it:\n${context.join('\n')}`);
  }
  const ref = peers[0]!;
  const text = ref.client.doc.text();
  for (const p of peers) {
    if (p.domViolations.length > 0) throw new Error(`dom-doc-mismatch: ${p.domViolations[0]}`);
    if (p.client.doc.text() !== text) throw new Error(`convergence: ${p.site} text ${JSON.stringify(p.client.doc.text())} != ${ref.site} ${JSON.stringify(text)}`);
    if (!p.client.doc.sameStateAs(ref.client.doc)) throw new Error(`convergence: ${p.site} has the same text but a different CRDT state`);
    if (p.ta.value !== text) throw new Error(`dom-doc-mismatch: ${p.site} textarea differs from the document`);
    if (p.client.pendingOps().length !== 0) throw new Error(`unsynced-ops: ${p.site}`);
    if (p.client.getState().status === 'superseded') throw new Error(`spurious-supersede: ${p.site}`);
  }
  const sv = store.stateVector(DOC);
  for (const p of peers) {
    const made = p.client.doc.stateVector()[p.site] ?? 0;
    if ((sv[p.site] ?? 0) !== made) throw new Error(`store-vs-client: ${p.site} made ${made} op(s), the store holds ${sv[p.site] ?? 0}`);
  }
  const snap = store.loadSnapshot(DOC);
  const base = snap ? snap.stateVector : {};
  const tail = store.opsSince(DOC, base);
  if (!tail) throw new Error('store-replay: log tail missing');
  const last = new Map<string, number>();
  for (const op of tail) {
    const expect = (last.get(op.site) ?? base[op.site] ?? 0) + 1;
    if (op.seq !== expect) throw new Error(`${op.seq < expect ? 'duplicate-op-stored' : 'log-gap'}: ${op.site} seq ${op.seq}, expected ${expect}`);
    last.set(op.site, op.seq);
  }
  const rebuilt = snap ? Doc.fromSnapshot('verify', snap) : new Doc('verify');
  rebuilt.applyAll(tail);
  if (rebuilt.text() !== text || !rebuilt.sameStateAs(ref.client.doc)) throw new Error(`store-replay: the store replays to ${JSON.stringify(rebuilt.text())}, the clients have ${JSON.stringify(text)}`);
  const rows = new Set(relay.peers(DOC).map((r) => r.site));
  for (const s of rows) if (!peers.some((p) => p.site === s)) throw new Error(`ghost-peer: the relay lists ${s}`);
  for (const p of peers) {
    if (!rows.has(p.site)) throw new Error(`missing-peer: ${p.site}`);
    const table = p.client.getState().peers;
    for (const s of table.keys()) if (!peers.some((q) => q.site === s)) throw new Error(`ghost-peer: ${p.site}'s table has ${s}`);
  }
}

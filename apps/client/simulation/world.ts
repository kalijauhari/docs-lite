/**
 * The simulation world: N real clients (CollabClient + EditorController + simulated textarea, so edits go
 * through the REAL binding), ONE real relay on a real store (SqliteStore on a temp file by default), and a
 * simulated network, all on one virtual clock and one seeded PRNG.
 *
 * Invariants are checked at three points:
 *   - continuously (after every step): no client ever ends up `superseded` (each site has exactly one client, so
 *     that can only be a connection of its OWN replacing it), DOM text == doc text, the relay logged no
 *     protocol/internal error, an ack never exceeds what the client made;
 *   - at every server restart: everything that was ever ACKED is already in the store (durability);
 *   - at the end, after the network is healed and the system is drained to quiescence: convergence, exactly-once
 *     storage, no unsynced ops, store replay == clients, presence consistency, clean teardown.
 *
 * Model limits (what this does NOT cover) are listed in docs/notes.md: clock skew, byte-level corruption, power
 * loss, malicious clients, frame loss inside a live connection, and a page reload (new site id).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Doc, type Op, type Snapshot } from '@docs-lite/crdt';
import { sameCursorState } from './util.js';
import { applyEditStep } from './edit.js';
import { CollabClient } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { InMemoryStore, SqliteStore, startRelay, type Store } from '../../server/src/index.js';
import { SimTextarea } from '../test/sim.js';
import { VirtualClock, StallError } from './clock.js';
import { SimNet } from './network.js';
import { describeStep, generatePlan, type SimConfig, type Step } from './plan.js';
import { Rng } from './prng.js';

export const DOC_ID = 'simdoc';

export interface SimFailure {
  invariant: string;
  message: string;
  stepIndex: number;
  virtualMs: number;
  recentEvents: string[];
  serverLog: string[];
  clientStates: string[];
}

export interface SimStats {
  stepsRun: number;
  byKind: Record<string, number>;
  virtualMs: number;
  events: number;
  wallMs: number;
  restarts: number;
  snapshotsSaved: number;
  /** Ops that reached the store a second time (resent after a lost ack or a reconnect) and had to be deduplicated. */
  resentOps: number;
  connects: number;
  connectFails: number;
  drops: number;
  tcpResets: number;
  partitions: number;
  heldFrames: number;
  framesToServer: number;
  framesToClient: number;
  paths: Record<string, number>;
  finalChars: number;
  finalOps: number;
}

export interface SimResult {
  ok: boolean;
  config: SimConfig;
  plan: Step[];
  failure?: SimFailure;
  stats: SimStats;
}

class InvariantError extends Error {
  constructor(
    readonly invariant: string,
    message: string,
  ) {
    super(message);
  }
}

interface SimClient {
  idx: number;
  site: string;
  client: CollabClient;
  ctrl: EditorController;
  ta: SimTextarea;
  domViolations: string[];
  everSuperseded: boolean;
  /** The user clicked "Go offline" and has not clicked "Go online" since. */
  userOffline: boolean;
}

interface Counters {
  snapshots: number;
  /** Ops the relay was handed that the store already held (resends after a lost ack / reconnect). */
  resent: number;
}

class CountingSqlite extends SqliteStore {
  constructor(
    path: string,
    private readonly counters: Counters,
  ) {
    super(path, { synchronous: 'NORMAL' });
  }
  override saveSnapshot(docId: string, snapshot: Snapshot): void {
    super.saveSnapshot(docId, snapshot);
    this.counters.snapshots++;
  }
  override appendOps(docId: string, ops: readonly Op[]): void {
    this.counters.resent += countResent(this.stateVector(docId), ops);
    super.appendOps(docId, ops);
  }
}

class CountingMemory extends InMemoryStore {
  constructor(private readonly counters: Counters) {
    super();
  }
  override saveSnapshot(docId: string, snapshot: Snapshot): void {
    super.saveSnapshot(docId, snapshot);
    this.counters.snapshots++;
  }
  override appendOps(docId: string, ops: readonly Op[]): void {
    this.counters.resent += countResent(this.stateVector(docId), ops);
    super.appendOps(docId, ops);
  }
}

/** Ops in a batch the store already holds: a client resent something that was stored (the dedupe path). */
function countResent(sv: Record<string, number>, ops: readonly Op[]): number {
  let n = 0;
  for (const op of ops) if (op.seq <= (sv[op.site] ?? 0)) n++;
  return n;
}

export class World {
  readonly clock = new VirtualClock();
  readonly rng: Rng;
  readonly net: SimNet;
  readonly clients: SimClient[] = [];
  private readonly counters: Counters = { snapshots: 0, resent: 0 };
  private readonly dir: string;
  private memStore: InMemoryStore | null = null;
  private store: Store | null = null;
  private pendingStart: { at: number; snapshotEvery: number } | null = null;
  private readonly serverLog: string[] = [];
  private stepIndex = -1;
  private readonly byKind: Record<string, number> = {};
  private extra: CollabClient | null = null;

  constructor(
    readonly cfg: SimConfig,
    readonly plan: Step[] = generatePlan(cfg),
  ) {
    this.rng = new Rng(cfg.seed);
    this.net = new SimNet(this.clock, this.rng.fork('net'));
    this.dir = mkdtempSync(join(tmpdir(), 'docs-lite-sim-'));
    this.clock.wallDeadline = Date.now() + cfg.wallBudgetMs;
    for (let i = 0; i < cfg.clients; i++) this.clients.push(this.makeClient(i));
  }

  private makeClient(idx: number): SimClient {
    const site = `c${idx}`;
    const backoff = this.rng.fork(`backoff:${idx}`);
    const client = new CollabClient({
      url: 'sim://relay/ws',
      docId: DOC_ID,
      site,
      name: `User ${idx}`,
      createSocket: this.net.socketFactory(idx),
      timers: this.clock.timers(site),
      random: () => backoff.next(),
      autoConnect: false,
    });
    const ctrl = new EditorController(client);
    const ta = new SimTextarea(ctrl);
    const sc: SimClient = { idx, site, client, ctrl, ta, domViolations: [], everSuperseded: false, userOffline: false };
    client.subscribe(() => {
      if (client.getState().status === 'superseded') sc.everSuperseded = true;
      if (ta.value !== client.doc.text()) sc.domViolations.push(`${site}: textarea ${JSON.stringify(ta.value)} != doc ${JSON.stringify(client.doc.text())}`);
    });
    return sc;
  }

  // ------------------------------------------------------------------ server lifecycle

  private async startServer(snapshotEvery: number): Promise<void> {
    let store: Store;
    if (this.cfg.store === 'memory') {
      store = this.memStore ??= new CountingMemory(this.counters);
    } else {
      store = new CountingSqlite(join(this.dir, 'sim.db'), this.counters);
    }
    // Durability, checked at the only moment it can be: the server has just come back. Everything ever ACKED
    // (as recorded when the relay wrote the ack) must already be in the store.
    const sv = store.stateVector(DOC_ID);
    for (const [site, acked] of this.net.ackedMax) {
      if ((sv[site] ?? 0) < acked) throw new InvariantError('acked-op-lost', `after a restart the store has ${site} up to seq ${sv[site] ?? 0}, but the relay had acked up to ${acked}`);
    }
    this.store = store;
    this.net.relay = await startRelay({
      store,
      listen: false,
      scheduler: this.clock.scheduler('server'),
      snapshotEveryOps: snapshotEvery,
      log: (m) => {
        this.serverLog.push(`t=${this.clock.now()} ${m}`);
        if (this.serverLog.length > 300) this.serverLog.splice(0, 150);
      },
    });
  }

  private async restart(downMs: number, snapshotEvery: number): Promise<void> {
    if (!this.net.relay || this.pendingStart) return; // already down
    await this.net.stopServer();
    this.pendingStart = { at: this.clock.now() + downMs, snapshotEvery };
  }

  // ------------------------------------------------------------------ time

  /** Advance virtual time, starting the server again when its downtime ends (that part is async). */
  private async advance(ms: number): Promise<void> {
    const target = this.clock.now() + ms;
    for (;;) {
      const p = this.pendingStart;
      const stop = p && p.at <= target ? Math.max(p.at, this.clock.now()) : target;
      this.clock.advanceTo(stop);
      if (p && stop >= p.at) {
        this.pendingStart = null;
        await this.startServer(p.snapshotEvery);
        continue;
      }
      return;
    }
  }

  // ------------------------------------------------------------------ steps

  private exec(s: Step): void | Promise<void> {
    this.byKind[s.kind] = (this.byKind[s.kind] ?? 0) + 1;
    if (s.kind === 'restart') return this.restart(s.downMs, s.snapshotEvery);
    if (s.kind === 'idle') return;
    const c = this.clients[s.client]!;
    if (applyEditStep(c, s)) return;
    switch (s.kind) {
      case 'offline':
        c.client.goOffline();
        c.userOffline = true;
        return;
      case 'online':
        c.client.goOnline();
        c.userOffline = false;
        return;
      case 'netEvent':
        c.client.networkChanged(s.online);
        return;
      case 'drop':
        this.net.drop(c.idx);
        return;
      case 'partition':
        this.net.partition(c.idx, s.durationMs);
        return;
    }
  }

  // ------------------------------------------------------------------ invariants

  private checkContinuous(): void {
    for (const c of this.clients) {
      if (c.everSuperseded) throw new InvariantError('spurious-supersede', `${c.site} was told it was superseded, but no other connection uses its site id: it was displaced by one of its OWN stale connections`);
      // "Go offline" means offline: nothing (a browser `online` event, a backoff timer, a stale close) may bring the
      // client back until the user clicks "Go online". Checked after every step AND every wait.
      if (c.userOffline && c.client.getState().status !== 'offline') {
        throw new InvariantError('offline-not-honoured', `${c.site}: the user took it offline, but its status is "${c.client.getState().status}"`);
      }
      // Backoff belongs to a run of FAILED attempts. A client that is online has just succeeded, so its counter is 0;
      // if it is not, the next outage starts from an inflated delay (and an outage-free client is penalised for old ones).
      const st = c.client.getState();
      if (st.status === 'online' && st.attempt !== 0) throw new InvariantError('backoff-not-reset', `${c.site}: online with reconnect attempt counter ${st.attempt}`);
      if (c.domViolations.length > 0) throw new InvariantError('dom-doc-mismatch', c.domViolations[0]!);
      const issued = c.client.doc.stateVector()[c.site] ?? 0;
      const acked = this.net.ackedMax.get(c.site) ?? 0;
      if (acked > issued) throw new InvariantError('ack-beyond-issued', `${c.site}: acked ${acked} but only issued ${issued}`);
    }
    const bad = this.serverLog.find((l) => /protocol error|internal error|ERROR/.test(l));
    if (bad) throw new InvariantError('server-error-log', bad);
  }

  private converged(): boolean {
    const relay = this.net.relay;
    const store = this.store;
    if (!relay || !store) return false;
    const sv = store.stateVector(DOC_ID);
    return this.clients.every((c) => {
      const s = c.client.getState();
      if (s.status !== 'online' || c.client.pendingOps().length !== 0 || c.client.doc.pendingCount() !== 0) return false;
      const mine = c.client.doc.stateVector();
      const sites = new Set([...Object.keys(sv), ...Object.keys(mine)]);
      for (const site of sites) if ((sv[site] ?? 0) !== (mine[site] ?? 0)) return false;
      return true;
    });
  }

  /** Heal everything, bring the clients back, and run until the system is quiet; then check the end state. */
  private async drainAndVerify(): Promise<void> {
    this.net.healAll();
    if (!this.net.relay) {
      this.pendingStart = null;
      await this.startServer(this.cfg.snapshotEvery);
    }
    for (const c of this.clients) {
      if (c.client.getState().status === 'offline') c.client.goOnline(); // the user "clicks Go online"
      c.userOffline = false;
    }

    const BUDGET = 15 * 60_000;
    for (let attempt = 0; ; attempt++) {
      if (!this.clock.runUntil(() => this.converged(), BUDGET)) {
        throw new InvariantError('did-not-quiesce', `the system did not converge within ${BUDGET / 1000}s of virtual time after the network healed\n${this.describeClients().join('\n')}`);
      }
      // Quiet = still converged after another few seconds (late presence ticks, heartbeats, stray frames).
      await this.advance(5000);
      if (this.converged()) break;
      if (attempt > 20) throw new InvariantError('did-not-quiesce', `converged, then diverged again ${attempt} times`);
    }
    this.checkContinuous();
    this.verifyEndState();
    await this.verifyFreshJoiner();
    this.verifyPresence();
    this.verifyTeardown();
  }

  private verifyEndState(): void {
    const store = this.store!;
    const ref = this.clients[0]!;
    const text = ref.client.doc.text();

    // (1) every client: identical text AND identical full CRDT state (tombstones included).
    for (const c of this.clients) {
      if (c.client.doc.text() !== text) throw new InvariantError('convergence', `${c.site} text differs from ${ref.site}:\n  ${ref.site}: ${JSON.stringify(text)}\n  ${c.site}: ${JSON.stringify(c.client.doc.text())}`);
      if (!c.client.doc.sameStateAs(ref.client.doc)) throw new InvariantError('convergence', `${c.site} has the same text as ${ref.site} but a different CRDT state (tombstones/ids differ)`);
      if (c.ta.value !== text) throw new InvariantError('dom-doc-mismatch', `${c.site}: textarea ${JSON.stringify(c.ta.value)} != doc ${JSON.stringify(text)}`);
    }

    // (3) nobody has anything unsynced.
    for (const c of this.clients) {
      if (c.client.pendingOps().length !== 0 || c.client.getState().unacked !== 0) throw new InvariantError('unsynced-ops', `${c.site} still has ${c.client.pendingOps().length} unacked op(s)`);
    }

    // (2) every op ever acked is in the store exactly once per (site, seq); and nothing a client made is missing.
    const sv = store.stateVector(DOC_ID);
    for (const [site, acked] of this.net.ackedMax) {
      if ((sv[site] ?? 0) < acked) throw new InvariantError('acked-op-lost', `${site}: acked up to ${acked}, store has ${sv[site] ?? 0}`);
    }
    for (const c of this.clients) {
      const made = c.client.doc.stateVector()[c.site] ?? 0;
      if ((sv[c.site] ?? 0) !== made) throw new InvariantError('store-vs-client', `${c.site} made ${made} op(s) but the store holds ${sv[c.site] ?? 0}`);
    }
    const snap = store.loadSnapshot(DOC_ID);
    const base = snap ? snap.stateVector : {};
    const tail = store.opsSince(DOC_ID, base);
    if (!tail) throw new InvariantError('store-replay', 'the log tail is missing (compacted past its own snapshot)');
    const seen = new Map<string, number>();
    for (const op of tail) {
      const k = `${op.site}#${op.seq}`;
      const prev = seen.get(op.site) ?? base[op.site] ?? 0;
      if (op.seq <= prev) throw new InvariantError('duplicate-op-stored', `op ${k} is stored more than once (the log already reached ${prev})`);
      const expect = prev + 1;
      if (op.seq !== expect) throw new InvariantError('log-gap', `log for ${op.site} jumps to seq ${op.seq}, expected ${expect}`);
      seen.set(op.site, op.seq);
    }

    // (4) the state rebuilt from the store (snapshot + tail) equals what the clients have.
    const rebuilt = snap ? Doc.fromSnapshot('verify', snap) : new Doc('verify');
    rebuilt.applyAll(tail);
    if (rebuilt.pendingCount() !== 0) throw new InvariantError('store-replay', `${rebuilt.pendingCount()} op(s) stay buffered when the store is replayed`);
    if (rebuilt.text() !== text || !rebuilt.sameStateAs(ref.client.doc)) {
      throw new InvariantError('store-replay', `the store replays to ${JSON.stringify(rebuilt.text())} but the clients have ${JSON.stringify(text)}`);
    }
  }

  /** A brand-new client must get the same document from the relay's in-memory room (the snapshot path). */
  private async verifyFreshJoiner(): Promise<void> {
    const extra = new CollabClient({
      url: 'sim://relay/ws',
      docId: DOC_ID,
      site: 'fresh',
      name: 'Fresh',
      createSocket: this.net.socketFactory(this.cfg.clients),
      timers: this.clock.timers('fresh'),
      random: () => 0,
      autoConnect: false,
    });
    this.extra = extra;
    extra.goOnline();
    const ref = this.clients[0]!.client.doc;
    const ok = this.clock.runUntil(() => extra.getState().status === 'online' && extra.doc.sameStateAs(ref), 5 * 60_000);
    if (!ok) throw new InvariantError('fresh-joiner', `a new client did not reach the final state: has ${JSON.stringify(extra.doc.text())}, want ${JSON.stringify(ref.text())}`);
    // Presence is a separate, coalesced stream: wait (in virtual time) until every peer table has caught up with
    // the join. If it never does, the check in verifyPresence() reports exactly what is missing.
    const everyoneSeesEveryone = (): boolean => [...this.clients.map((c) => c.client), extra].every((v) => {
      const table = v.getState().peers;
      return [...this.clients.map((c) => c.site), 'fresh'].every((s) => table.has(s));
    });
    this.clock.runUntil(everyoneSeesEveryone, 5 * 60_000);
    await this.advance(1000);
  }

  /** (5) No ghost peers, and every peer table agrees with the relay and with the owner's own cursor. */
  private verifyPresence(): void {
    const relay = this.net.relay!;
    const server = new Map(relay.peers(DOC_ID).map((p) => [p.site, p]));
    const live = new Set([...this.clients.map((c) => c.site), 'fresh']);
    for (const site of server.keys()) if (!live.has(site)) throw new InvariantError('ghost-peer', `the relay lists ${site} as present but no such client is online`);
    for (const site of live) if (!server.has(site)) throw new InvariantError('missing-peer', `${site} is online but the relay has no presence row for it`);
    for (const c of this.clients) {
      const row = server.get(c.site)!;
      if (!sameCursorState(row.cursor, c.client.currentCursor())) {
        throw new InvariantError('presence-cursor', `the relay holds a stale cursor for ${c.site}: ${JSON.stringify(row.cursor)} vs the client's ${JSON.stringify(c.client.currentCursor())}`);
      }
    }
    for (const viewer of [...this.clients.map((c) => c.client), this.extra!]) {
      const table = viewer.getState().peers;
      for (const site of table.keys()) if (!live.has(site)) throw new InvariantError('ghost-peer', `${viewer.site}'s peer table contains ${site}, who is gone`);
      for (const site of live) {
        const seen = table.get(site);
        if (!seen) throw new InvariantError('missing-peer', `${viewer.site}'s peer table lacks ${site}`);
        const row = server.get(site)!;
        // A sender's own cursor is never echoed back to it (only name/color changes are; see the protocol
        // header), so its own row legitimately carries no cursor. That cursor is checked against the relay above.
        const cursorOk = site === viewer.site || sameCursorState(seen.cursor, row.cursor);
        if (seen.name !== row.name || seen.color !== row.color || !cursorOk) {
          throw new InvariantError('presence-stale', `${viewer.site} sees ${site} as ${JSON.stringify(seen)} but the relay has ${JSON.stringify(row)}`);
        }
      }
    }
  }

  /** Everyone leaves: the relay must end with no peers and no loaded rooms (no ghosts, no leaks). */
  private verifyTeardown(): void {
    const relay = this.net.relay!;
    for (const c of this.clients) c.client.goOffline();
    this.extra!.goOffline();
    const ok = this.clock.runUntil(() => relay.peers(DOC_ID).length === 0 && relay.roomCount() === 0, 5 * 60_000);
    if (!ok) throw new InvariantError('ghost-peer', `after every client left the relay still holds ${relay.peers(DOC_ID).map((p) => p.site).join(', ') || '(no peers, but the room is not unloaded)'}`);
  }

  // ------------------------------------------------------------------ run

  describeClients(): string[] {
    return this.clients.map((c) => {
      const s = c.client.getState();
      return `  ${c.site}: status=${s.status} unacked=${s.unacked} attempt=${s.attempt} partitioned=${this.net.isPartitioned(c.idx)} sv=${JSON.stringify(c.client.doc.stateVector())} err=${s.lastError ?? '-'}`;
    });
  }

  private stats(wallMs: number, ok: boolean): SimStats {
    const n = this.net.stats;
    const ref = this.clients[0]!.client.doc;
    return {
      stepsRun: Math.max(0, this.stepIndex + 1),
      byKind: { ...this.byKind },
      virtualMs: this.clock.now(),
      events: this.clock.totalEvents,
      wallMs,
      restarts: n.restarts,
      snapshotsSaved: this.counters.snapshots,
      resentOps: this.counters.resent,
      connects: n.connects,
      connectFails: n.connectFails,
      drops: n.drops,
      tcpResets: n.resets,
      partitions: n.partitions,
      heldFrames: n.heldFrames,
      framesToServer: n.framesToServer,
      framesToClient: n.framesToClient,
      paths: Object.fromEntries([...this.net.paths].sort()),
      finalChars: ok ? ref.text().length : 0,
      finalOps: ok ? Object.values(ref.stateVector()).reduce((a, b) => a + b, 0) : 0,
    };
  }

  async run(): Promise<SimResult> {
    const started = Date.now();
    let failure: SimFailure | undefined;
    try {
      await this.startServer(this.cfg.snapshotEvery);
      for (const c of this.clients) c.client.goOnline();
      await this.advance(200);
      for (let i = 0; i < this.plan.length; i++) {
        this.stepIndex = i;
        const step = this.plan[i]!;
        await this.exec(step);
        this.checkContinuous();
        await this.advance(step.wait);
        this.checkContinuous();
      }
      this.stepIndex = this.plan.length - 1;
      await this.drainAndVerify();
    } catch (err) {
      failure = {
        invariant: err instanceof InvariantError ? err.invariant : err instanceof StallError ? 'stall' : 'exception',
        message: err instanceof Error ? (err instanceof InvariantError || err instanceof StallError ? err.message : `${err.name}: ${err.message}\n${err.stack ?? ''}`) : String(err),
        stepIndex: this.stepIndex,
        virtualMs: this.clock.now(),
        recentEvents: err instanceof StallError ? err.recent : this.clock.recent(40),
        serverLog: this.serverLog.slice(-25),
        clientStates: this.describeClients(),
      };
    } finally {
      await this.dispose();
    }
    return { ok: !failure, config: this.cfg, plan: this.plan, failure, stats: this.stats(Date.now() - started, !failure) };
  }

  private async dispose(): Promise<void> {
    try {
      await this.net.relay?.close();
    } catch {
      /* best effort */
    }
    this.net.relay = null;
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

export async function runSim(cfg: SimConfig, plan?: Step[]): Promise<SimResult> {
  return new World(cfg, plan).run();
}

export function formatFailure(r: SimResult, replay: string): string {
  const f = r.failure!;
  const lines = [
    `SIM FAILED  seed=${r.config.seed}  invariant=${f.invariant}  at step ${f.stepIndex}/${r.plan.length}  (virtual t=${f.virtualMs}ms)`,
    f.message,
    '',
    'client states:',
    ...f.clientStates,
    '',
    'last server log lines:',
    ...f.serverLog.map((l) => '  ' + l),
    '',
    'last events before the failure:',
    ...f.recentEvents.map((l) => '  ' + l),
    '',
    `replay: ${replay}`,
  ];
  return lines.join('\n');
}

export { describeStep };

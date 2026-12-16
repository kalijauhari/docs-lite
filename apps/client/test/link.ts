/**
 * A MANUAL network for reconnect tests: the real `CollabClient` talks to the real relay (`relay.attach`), but
 * every frame sits in a queue until the test delivers it. That is what lets a test cut the connection at an exact
 * point ("the relay has stored and acked the batch, the ack is still on the wire") which neither a real socket
 * nor the randomised simulator can aim at.
 *
 * Still TCP-like: frames on one link are delivered in order unless a test reorders the queue on purpose, and a
 * frame is never lost on a live link (only `cut()` loses what is in flight, with both ends told).
 * No timers, no sleeps: time is `ManualTimers` (client) and `ManualScheduler` (relay).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Doc } from '@docs-lite/crdt';
import { LIMITS, type ClientMessage, type ServerMessage } from '@docs-lite/protocol';
import { CollabClient, type SocketLike } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { InMemoryStore, SqliteStore, startRelay, type Relay, type RelayConnection, type RelaySocket, type Store } from '../../server/src/index.js';
import { ManualScheduler } from '../../server/test/manualScheduler.js';
import { ManualTimers } from './fakes.js';
import { SimTextarea } from './sim.js';

export const DOC = 'room';

type Wire = { kind: 'frame'; data: string } | { kind: 'close'; code: number; reason: string };

export class Link {
  /** Frames the client wrote that have not reached the relay yet. Tests may reorder or clear it. */
  toServer: string[] = [];
  /** What the relay wrote that has not reached the client yet. */
  toClient: Wire[] = [];
  /** Everything the client ever wrote on this link / everything the relay ever wrote (for assertions). */
  readonly sentToServer: ClientMessage[] = [];
  readonly sentToClient: ServerMessage[] = [];
  /** Byte length of every frame the client wrote. */
  readonly frameBytes: number[] = [];
  /** Set when the relay closed this link: its close code. */
  closedByRelay: number | null = null;
  serverOpen = false;
  /**
   * A SLOW path: when the client hangs up, the bytes it already wrote (and its close) are NOT delivered at once; they
   * arrive when the test calls `deliverToServer()`. That is a connection the client abandoned while its `join` was
   * still crawling through the network, and it can then arrive after a NEWER connection's join (different TCP
   * connections do not keep order between them).
   */
  slow = false;
  private pendingHangup = false;
  readonly client: ClientEnd;
  private rc: RelayConnection | null = null;

  constructor(
    private readonly net: ManualNet,
    readonly site: string,
  ) {
    this.client = new ClientEnd(this);
  }

  /** The connection is established: the relay attaches it and the client's `onopen` runs (it sends `join`). */
  open(): void {
    const c = this.client;
    if (c.readyState !== 0) return;
    const relay = this.net.relay;
    if (!relay) return this.failClient(1006, ''); // server down: connection refused
    this.rc = relay.attach(new ServerEnd(this));
    this.serverOpen = true;
    c.readyState = 1;
    c.onopen?.({});
  }

  /** Deliver up to `n` queued client->relay frames, in order. Returns how many were delivered. */
  deliverToServer(n = Infinity): number {
    let done = 0;
    while (done < n && this.toServer.length > 0) {
      const data = this.toServer.shift()!;
      done++;
      if (!this.serverOpen) continue; // the relay has closed this socket: it reads nothing more
      if (Buffer.byteLength(data) > LIMITS.maxMessageBytes) {
        // What `ws` does with `maxPayload`: the relay's socket is closed with 1009, the frame never reaches it.
        this.serverOpen = false;
        this.closedByRelay = 1009;
        this.toClient.push({ kind: 'close', code: 1009, reason: 'message too big' });
        this.rc?.closed();
        continue;
      }
      this.rc!.message(data, false);
    }
    if (this.pendingHangup && this.toServer.length === 0) {
      this.pendingHangup = false;
      if (this.serverOpen) {
        this.serverOpen = false;
        this.rc?.closed();
      }
    }
    return done;
  }

  /** Deliver queued client->relay frames, in order, up to and including the `n`th `op` frame. */
  deliverUntilOpFrames(n: number): void {
    let seen = 0;
    while (seen < n && this.toServer.length > 0) {
      const data = this.toServer[0]!;
      this.deliverToServer(1);
      if ((JSON.parse(data) as { type: string }).type === 'op') seen++;
    }
  }

  /** Deliver up to `n` queued relay->client frames (or the close), in order. */
  deliverToClient(n = Infinity): number {
    let done = 0;
    while (done < n && this.toClient.length > 0) {
      const w = this.toClient.shift()!;
      done++;
      if (this.client.readyState === 3) continue;
      if (w.kind === 'frame') this.client.onmessage?.({ data: w.data });
      else {
        this.client.readyState = 3;
        this.client.onclose?.({ code: w.code, reason: w.reason });
        this.rc?.closed(); // the closing handshake's echo reaches the relay
      }
    }
    return done;
  }

  /** Deliver everything in both directions until nothing is queued. */
  pump(): void {
    while (this.toServer.length > 0 || this.toClient.length > 0) {
      this.deliverToServer();
      this.deliverToClient();
    }
  }

  get queued(): number {
    return this.toServer.length + this.toClient.length;
  }

  /** The network dies: whatever is in flight is lost and both ends are told. */
  cut(): void {
    this.toServer = [];
    this.toClient = [];
    if (this.serverOpen) {
      this.serverOpen = false;
      this.rc?.closed();
    }
    this.failClient(1006, '');
  }

  /** Put a message on the wire towards the client, as if the relay had sent it. */
  inject(msg: ServerMessage): void {
    this.toClient.push({ kind: 'frame', data: JSON.stringify(msg) });
  }

  /** Called by the client socket's `close()`: data already written is still delivered first (TCP), then it hangs up. */
  clientHangsUp(): void {
    if (this.slow) {
      this.client.readyState = 3;
      this.pendingHangup = true;
      return;
    }
    this.deliverToServer();
    if (this.serverOpen) {
      this.serverOpen = false;
      this.rc?.closed();
    }
    this.client.readyState = 3;
  }

  failClient(code: number, reason: string): void {
    const c = this.client;
    if (c.readyState === 3) return;
    c.readyState = 3;
    c.onclose?.({ code, reason });
  }

  ops(): Array<{ seq: number }> {
    return this.sentToServer.flatMap((m) => (m.type === 'op' ? m.ops : []));
  }
  opFrames(): Array<Extract<ClientMessage, { type: 'op' }>> {
    return this.sentToServer.filter((m): m is Extract<ClientMessage, { type: 'op' }> => m.type === 'op');
  }
  /** The first `sync` the relay sent on this link. */
  firstSync(): Extract<ServerMessage, { type: 'sync' }> | undefined {
    return this.sentToClient.find((m): m is Extract<ServerMessage, { type: 'sync' }> => m.type === 'sync');
  }
}

class ClientEnd implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  constructor(private readonly link: Link) {}
  send(data: string): void {
    if (this.readyState === 0) throw new Error('InvalidStateError: still connecting');
    if (this.readyState !== 1) return;
    this.link.toServer.push(data);
    this.link.sentToServer.push(JSON.parse(data) as ClientMessage);
    this.link.frameBytes.push(Buffer.byteLength(data));
  }
  close(): void {
    if (this.readyState === 3) return;
    this.link.clientHangsUp();
  }
}

class ServerEnd implements RelaySocket {
  constructor(private readonly link: Link) {}
  get isOpen(): boolean {
    return this.link.serverOpen;
  }
  send(data: string): void {
    if (!this.link.serverOpen) return;
    this.link.sentToClient.push(JSON.parse(data) as ServerMessage);
    this.link.toClient.push({ kind: 'frame', data });
  }
  close(code: number, reason: string): void {
    if (!this.link.serverOpen) return;
    this.link.serverOpen = false;
    this.link.closedByRelay = code;
    this.link.toClient.push({ kind: 'close', code, reason });
  }
  terminate(): void {
    this.link.serverOpen = false;
    this.link.toServer = [];
    this.link.toClient = [];
    this.link.failClient(1006, '');
  }
}

export class ManualNet {
  relay: Relay | null = null;
  readonly links: Link[] = [];
  /** `tag` identifies a client (normally its site id; two tabs sharing a site id need distinct tags). */
  linksOf(tag: string): Link[] {
    return this.links.filter((l) => l.site === tag);
  }
  factory(tag: string): (url: string) => SocketLike {
    return () => {
      const l = new Link(this, tag);
      this.links.push(l);
      return l.client;
    };
  }
}

export interface TestClient {
  site: string;
  client: CollabClient;
  timers: ManualTimers;
  ctrl: EditorController;
  ta: SimTextarea;
  /** The most recent link this client created. */
  link(): Link;
  /** The client's retry timer fires and the new connection is established (the join is queued, not delivered). */
  reconnect(): Link;
  /** Type at the end through the real binding (so the caret behaves as in the browser). */
  type(text: string): void;
}

export interface WorldOptions {
  store?: 'memory' | 'sqlite';
  snapshotEveryOps?: number;
}

export class TestWorld {
  readonly net = new ManualNet();
  readonly sched = new ManualScheduler();
  readonly log: string[] = [];
  readonly clients = new Map<string, TestClient>();
  private store!: Store;
  private dir: string | null = null;
  private dbPath = '';

  constructor(private readonly opts: WorldOptions = {}) {}

  get relay(): Relay {
    return this.net.relay!;
  }

  async start(): Promise<this> {
    if (this.opts.store === 'sqlite') {
      this.dir = mkdtempSync(join(tmpdir(), 'docs-lite-reconnect-'));
      this.dbPath = join(this.dir, 'room.db');
      this.store = new SqliteStore(this.dbPath, { synchronous: 'NORMAL' });
    } else {
      this.store = new InMemoryStore();
    }
    await this.boot();
    return this;
  }

  private async boot(): Promise<void> {
    this.net.relay = await startRelay({
      store: this.store,
      listen: false,
      scheduler: this.sched,
      snapshotEveryOps: this.opts.snapshotEveryOps ?? 0,
      log: (m) => this.log.push(m),
    });
  }

  /** Stop the relay (every connection dies, the process "exits") and start a NEW one on the same durable data. */
  async restartRelay(): Promise<void> {
    await this.net.relay!.close();
    this.net.relay = null;
    if (this.opts.store === 'sqlite') this.store = new SqliteStore(this.dbPath, { synchronous: 'NORMAL' });
    await this.boot();
  }

  async stop(): Promise<void> {
    try {
      await this.net.relay?.close();
    } catch {
      /* best effort */
    }
    this.net.relay = null;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  /** The store the relay is using right now. */
  get durable(): Store {
    return this.store;
  }

  add(site: string, tag = site): TestClient {
    const timers = new ManualTimers();
    const client = new CollabClient({
      url: 'ws://test/ws',
      docId: DOC,
      site,
      name: site,
      createSocket: this.net.factory(tag),
      timers,
      random: () => 0, // a retry is due immediately; the backoff curve itself is unit-tested elsewhere
      autoConnect: false,
    });
    const ctrl = new EditorController(client);
    const ta = new SimTextarea(ctrl);
    const tc: TestClient = {
      site,
      client,
      timers,
      ctrl,
      ta,
      link: () => this.net.linksOf(tag).at(-1)!,
      reconnect: () => {
        if (timers.pendingTimeouts !== 1) throw new Error(`${tag}: expected exactly one pending retry timer, found ${timers.pendingTimeouts}`);
        timers.fireTimeout();
        const l = this.net.linksOf(tag).at(-1)!;
        l.open();
        return l;
      },
      type: (text) => {
        ta.selectCp(ta.value.length);
        ta.type(text);
      },
    };
    this.clients.set(tag, tc);
    return tc;
  }

  /** `add` + first connection, fully settled and online. */
  join(site: string, tag = site): TestClient {
    const tc = this.add(site, tag);
    tc.client.goOnline();
    tc.link().open();
    this.settle();
    if (tc.client.getState().status !== 'online') throw new Error(`${site} did not come online`);
    return tc;
  }

  /** Run batching frames and deliver every queued frame on every link, until nothing is left to do. */
  settle(maxRounds = 10_000): void {
    for (let round = 0; ; round++) {
      if (round > maxRounds) throw new Error('settle: still moving after ' + maxRounds + ' rounds (a message loop?)');
      let moved = false;
      for (const c of this.clients.values()) {
        if (c.timers.pendingFrames > 0) {
          c.timers.frame();
          moved = true;
        }
      }
      for (const l of this.net.links) if (l.deliverToServer() + l.deliverToClient() > 0) moved = true;
      if (!moved) return;
    }
  }

  /** The relay's durable op log for the room as (site, seq) pairs in log order. Requires that nothing was compacted. */
  logSeqs(): string[] {
    const ops = this.store.opsSince(DOC, {});
    if (!ops) throw new Error('log was compacted: logSeqs() needs the whole log');
    return ops.map((o) => `${o.site}:${o.seq}`);
  }

  /** The state the store alone would rebuild (snapshot + tail). */
  rebuilt(): Doc {
    const snap = this.store.loadSnapshot(DOC);
    const d = snap ? Doc.fromSnapshot('verify', snap) : new Doc('verify');
    const tail = this.store.opsSince(DOC, snap ? snap.stateVector : {});
    if (!tail) throw new Error('log tail missing');
    d.applyAll(tail);
    return d;
  }
}

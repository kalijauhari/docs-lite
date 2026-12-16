/**
 * The simulated network. It models TCP/WebSocket, not UDP:
 *
 *  - Frames on ONE connection arrive in order (FIFO per direction) and are never lost while the connection
 *    stays up. Latency is per frame, but a later frame can never overtake an earlier one on the same connection.
 *  - Different connections are independent, so frames from different clients DO reorder against each other.
 *  - A PARTITION does not drop frames: TCP would retransmit. It holds them, and delivers them in order when the
 *    partition heals. If it lasts longer than the TCP timeout the connection is RESET, and then whatever was in
 *    flight is lost, with both ends told. New connection attempts during a partition just time out.
 *  - A DROP (RST, NAT reset, ...) kills one connection at once; in-flight frames die with it.
 *  - A server RESTART kills every connection and refuses new ones until the server is back.
 *
 * Losing a frame in the middle of a live connection is deliberately impossible: it is not something a WebSocket
 * can do, and modelling it would produce "bugs" that cannot happen.
 *
 * The relay side is the REAL relay (`relay.attach`); the client side is the REAL `CollabClient` (it only sees a
 * `SocketLike`). Everything runs on one `VirtualClock`.
 */
import type { SocketLike } from '../src/collab.js';
import type { Relay, RelayConnection, RelaySocket } from '../../server/src/index.js';
import type { Handle, VirtualClock } from './clock.js';
import type { Rng } from './prng.js';

export interface NetConfig {
  minLatencyMs: number;
  maxLatencyMs: number;
  /** Chance that a frame takes a latency spike (up to `spikeMaxMs`) instead of a normal latency. */
  spikeChance: number;
  spikeMaxMs: number;
  /** A connect attempt into a partition fails after a time in this range. */
  connectFailMs: [number, number];
  /** A partition longer than a time in this range resets the connection. */
  tcpTimeoutMs: [number, number];
  /** `ws` gives up on a close handshake after this long (30 s by default). */
  closeTimeoutMs: number;
  /**
   * Chance that a client->relay `op` frame is delivered a SECOND time, later, on the same connection (an at-least-once
   * hop: a retrying proxy, a middlebox, a client library that resends on a lost ack). TCP alone never does this and the
   * protocol itself never resends a stored op (the join ack tells the client what the relay holds), so without this fault
   * the relay's `(site, seq)` dedupe is never exercised by the sim. It is a defence-in-depth property, and this is how it
   * is tested end to end.
   */
  duplicateChance: number;
  /** A duplicate arrives this long after the original. */
  duplicateDelayMs: [number, number];
}

export const DEFAULT_NET: NetConfig = {
  minLatencyMs: 1,
  maxLatencyMs: 60,
  spikeChance: 0.03,
  spikeMaxMs: 1500,
  connectFailMs: [1000, 6000],
  tcpTimeoutMs: [15_000, 60_000],
  closeTimeoutMs: 30_000,
  duplicateChance: 0.02,
  duplicateDelayMs: [0, 3000],
};

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

interface Partition {
  held: Array<() => void>;
  tcpReset: Handle;
  heal: Handle | null;
}

export interface NetStats {
  connects: number;
  connectFails: number;
  drops: number;
  resets: number;
  restarts: number;
  partitions: number;
  heldFrames: number;
  duplicates: number;
  framesToServer: number;
  framesToClient: number;
}

export class SimNet {
  /** null while the server is down. */
  relay: Relay | null = null;
  readonly conns = new Set<SimConn>();
  /** How often each interesting protocol path was taken (proves a run exercised more than the happy path). */
  readonly paths = new Map<string, number>();
  tally(path: string): void {
    this.paths.set(path, (this.paths.get(path) ?? 0) + 1);
  }
  /** Highest seq the relay ever ACKED for each site (recorded when the ack is written, not when it arrives). */
  readonly ackedMax = new Map<string, number>();
  readonly stats: NetStats = { connects: 0, connectFails: 0, drops: 0, resets: 0, restarts: 0, partitions: 0, heldFrames: 0, duplicates: 0, framesToServer: 0, framesToClient: 0 };
  /** Its own stream, so deciding whether to duplicate a frame never shifts any other random choice. */
  readonly dupRng: Rng;
  private readonly partitions = new Map<number, Partition>();
  private nextConnId = 0;

  constructor(
    readonly clock: VirtualClock,
    private readonly rng: Rng,
    readonly cfg: NetConfig = DEFAULT_NET,
  ) {
    this.dupRng = rng.fork('duplicates');
  }

  latency(rng: Rng): number {
    const c = this.cfg;
    return rng.chance(c.spikeChance) ? rng.between(c.maxLatencyMs, c.spikeMaxMs) : rng.between(c.minLatencyMs, c.maxLatencyMs);
  }

  isPartitioned(clientIdx: number): boolean {
    return this.partitions.has(clientIdx);
  }

  /** The `createSocket` for client `idx`. */
  socketFactory(idx: number): (url: string) => SocketLike {
    return () => {
      for (const c of this.conns) if (c.isDead) this.conns.delete(c);
      const id = this.nextConnId++;
      const conn = new SimConn(this, idx, id, this.rng.fork(`conn:${idx}:${id}`));
      this.conns.add(conn);
      return conn.clientSocket;
    };
  }

  liveConns(clientIdx: number): SimConn[] {
    return [...this.conns].filter((c) => c.clientIdx === clientIdx && !c.broken);
  }

  // ---- faults --------------------------------------------------------------------------------------------

  /** Kill the client's connection(s) outright (RST). In-flight frames are lost. */
  drop(clientIdx: number): void {
    for (const c of this.liveConns(clientIdx)) {
      this.stats.drops++;
      c.kill({ clientLocal: true, serverNotified: true });
    }
  }

  /**
   * Hold every frame to/from the client for `durationMs`, then deliver them in order. If that is longer than the
   * TCP timeout the connection is reset instead, and what was in flight is lost.
   */
  partition(clientIdx: number, durationMs: number): void {
    if (this.partitions.has(clientIdx)) return;
    this.startPartition(clientIdx, durationMs);
  }

  /** Partition `clientIdx` and never heal it (a client that vanished for good). */
  blackhole(clientIdx: number): void {
    if (this.partitions.has(clientIdx)) return;
    this.startPartition(clientIdx, null);
  }

  private startPartition(clientIdx: number, durationMs: number | null): void {
    this.stats.partitions++;
    const [lo, hi] = this.cfg.tcpTimeoutMs;
    this.partitions.set(clientIdx, {
      held: [],
      tcpReset: this.clock.schedule(this.rng.between(lo, hi), () => this.resetPartitioned(clientIdx), `net reset c${clientIdx} (tcp timeout)`),
      heal: durationMs === null ? null : this.clock.schedule(durationMs, () => this.heal(clientIdx), `net heal c${clientIdx}`),
    });
  }

  /** End the partition now (a no-op when there is none). */
  heal(clientIdx: number): void {
    const p = this.partitions.get(clientIdx);
    if (!p) return;
    this.partitions.delete(clientIdx);
    this.clock.cancel(p.tcpReset);
    this.clock.cancel(p.heal);
    // Redeliver in the order the frames were held. They run at "now", ahead of any frame sent after the heal
    // (those take at least `minLatencyMs`), so per-connection order is preserved.
    for (const fn of p.held) this.clock.schedule(0, fn, `net held-frame c${clientIdx}`);
  }

  healAll(): void {
    for (const idx of [...this.partitions.keys()]) this.heal(idx);
  }

  private resetPartitioned(clientIdx: number): void {
    const p = this.partitions.get(clientIdx);
    if (!p) return;
    for (const c of this.liveConns(clientIdx)) {
      this.stats.resets++;
      c.kill({ clientLocal: true, serverNotified: true });
    }
    p.held.length = 0; // those frames were in the dead connection's buffers
    // A connection that was ALREADY broken (the server restarted) may have its "your socket is dead" notification stuck in
    // the frames just discarded. The client's OS would find out by itself at the TCP timeout, which is now: make sure it does.
    for (const c of this.conns) {
      if (c.clientIdx === clientIdx && c.broken && c.clientSocket.readyState !== CLOSED) {
        this.clock.schedule(this.latency(this.rng), () => c.clientSocket.finish(1006, ''), `c${clientIdx}#${c.id} client sees reset (tcp timeout)`);
      }
    }
  }

  /** @internal Hold `fn` until the client's partition heals. Returns false if the client is not partitioned. */
  holdIfPartitioned(clientIdx: number, fn: () => void): boolean {
    const p = this.partitions.get(clientIdx);
    if (!p) return false;
    p.held.push(fn);
    this.stats.heldFrames++;
    return true;
  }

  // ---- server lifecycle --------------------------------------------------------------------------------------

  /** Take the server away: every connection dies (the clients find out when the reset reaches them). */
  async stopServer(): Promise<void> {
    const relay = this.relay;
    if (!relay) return;
    this.relay = null;
    this.stats.restarts++;
    for (const c of [...this.conns]) if (!c.broken) c.kill({ clientLocal: false, serverNotified: false });
    await relay.close();
  }
}

/** One TCP/WebSocket connection between a client and the relay. */
export class SimConn {
  readonly clientSocket: SimClientSocket;
  private readonly serverSocket: SimServerSocket;
  private rc: RelayConnection | null = null;
  /** The server end believes the socket is open. */
  serverOpen = false;
  /** Torn down: nothing in flight is delivered any more. */
  broken = false;
  private cancelled = false;
  private readonly lastAt = { c2s: 0, s2c: 0 };
  private readonly tag: string;

  constructor(
    private readonly net: SimNet,
    readonly clientIdx: number,
    readonly id: number,
    private readonly rng: Rng,
  ) {
    this.tag = `c${clientIdx}#${id}`;
    this.clientSocket = new SimClientSocket(this);
    this.serverSocket = new SimServerSocket(this);
    this.net.stats.connects++;
    const clock = net.clock;
    if (!net.relay) {
      clock.schedule(net.latency(rng), () => this.failConnect(), `${this.tag} connect refused (server down)`);
    } else if (net.isPartitioned(clientIdx)) {
      const [lo, hi] = net.cfg.connectFailMs;
      clock.schedule(rng.between(lo, hi), () => this.failConnect(), `${this.tag} connect timeout (partition)`);
    } else {
      clock.schedule(net.latency(rng), () => this.establish(), `${this.tag} connect`);
    }
  }

  /** Closed at the client and at the server (or broken): nothing more can happen on it. */
  get isDead(): boolean {
    return this.clientSocket.readyState === CLOSED && !this.serverOpen;
  }

  private failConnect(): void {
    if (this.clientSocket.readyState !== CONNECTING) return;
    this.net.stats.connectFails++;
    this.broken = true;
    this.clientSocket.finish(1006, '');
  }

  private establish(): void {
    const relay = this.net.relay;
    if (this.cancelled || this.broken || this.clientSocket.readyState !== CONNECTING) return;
    if (!relay || this.net.isPartitioned(this.clientIdx)) return this.failConnect(); // a fault landed first
    this.rc = relay.attach(this.serverSocket);
    this.serverOpen = true;
    this.net.clock.schedule(this.net.latency(this.rng), () => {
      if (this.broken || this.cancelled || this.clientSocket.readyState !== CONNECTING) return;
      this.clientSocket.readyState = OPEN;
      this.clientSocket.onopen?.({});
    }, `${this.tag} open`);
  }

  /** Put an event on the wire: FIFO per direction, subject to the partition hold. */
  private wire(dir: 'c2s' | 's2c', label: string, fn: () => void): void {
    const clock = this.net.clock;
    const at = Math.max(this.lastAt[dir], clock.now() + this.net.latency(this.rng));
    this.lastAt[dir] = at;
    clock.schedule(at - clock.now(), () => {
      if (this.broken) return;
      const run = (): void => {
        if (!this.broken) fn();
      };
      if (!this.net.holdIfPartitioned(this.clientIdx, run)) run();
    }, `${this.tag} ${dir} ${label}`);
  }

  // ---- client -> server --------------------------------------------------------------------------------------

  /** Set when this connection's `join` carried a non-empty state vector (a RECONNECT, not a brand-new replica). */
  private rejoin = false;

  clientSend(data: string): void {
    this.net.stats.framesToServer++;
    const m = JSON.parse(data) as { type: string; stateVector?: Record<string, number> };
    if (m.type === 'join') this.rejoin = Object.keys(m.stateVector ?? {}).length > 0;
    this.wire('c2s', m.type, () => {
      if (this.serverOpen) this.rc?.message(data, false);
    });
    if (m.type === 'op' && this.net.dupRng.chance(this.net.cfg.duplicateChance)) {
      const [lo, hi] = this.net.cfg.duplicateDelayMs;
      this.net.stats.duplicates++;
      this.net.clock.schedule(this.net.dupRng.between(lo, hi), () => {
        if (this.broken) return;
        const run = (): void => {
          if (!this.broken && this.serverOpen) this.rc?.message(data, false); // the same bytes, again
        };
        if (!this.net.holdIfPartitioned(this.clientIdx, run)) run();
      }, `${this.tag} c2s op (DUPLICATE delivery)`);
    }
  }

  clientClose(code: number, reason: string): void {
    const s = this.clientSocket;
    if (s.readyState >= CLOSING) return;
    if (s.readyState === CONNECTING) {
      this.cancelled = true;
      this.net.clock.schedule(this.net.latency(this.rng), () => {
        if (this.serverOpen) {
          this.serverOpen = false;
          this.rc?.closed();
        }
        s.finish(1006, '');
      }, `${this.tag} connect cancelled`);
      return;
    }
    s.readyState = CLOSING;
    this.wire('c2s', `close(${code})`, () => {
      // The server got the close frame: the socket is closed from its point of view, and it echoes.
      if (this.serverOpen) {
        this.serverOpen = false;
        this.rc?.closed();
      }
      this.wire('s2c', 'close-echo', () => s.finish(code, reason));
    });
    // If the handshake can never complete (partition), the browser gives up on its own.
    this.net.clock.schedule(this.net.cfg.closeTimeoutMs, () => s.finish(1006, ''), `${this.tag} close timeout (client)`);
  }

  // ---- server -> client --------------------------------------------------------------------------------------

  serverSend(data: string): void {
    if (!this.serverOpen) return;
    this.net.stats.framesToClient++;
    const msg = JSON.parse(data) as { type: string; site?: string; seq?: number; snapshot?: unknown; ops?: unknown[] };
    if (msg.type === 'ack' && msg.site !== undefined && msg.seq !== undefined) {
      this.net.ackedMax.set(msg.site, Math.max(this.net.ackedMax.get(msg.site) ?? 0, msg.seq));
    }
    if (msg.type === 'sync') {
      if (msg.snapshot) this.net.tally(this.rejoin ? 'sync: SNAPSHOT to a reconnecting client (behind the floor)' : 'sync: snapshot to a new replica');
      else this.net.tally((msg.ops?.length ?? 0) > 0 ? 'sync: ops diff to a reconnecting client' : 'sync: empty diff (already up to date)');
    }
    else if (msg.type === 'resync' || msg.type === 'error') this.net.tally(msg.type);
    this.wire('s2c', msg.type, () => {
      if (this.clientSocket.readyState !== CLOSED) this.clientSocket.onmessage?.({ data });
    });
  }

  serverClose(code: number, reason: string): void {
    if (!this.serverOpen) return;
    this.serverOpen = false;
    this.net.tally(`server closes socket: ${code}`);
    this.wire('s2c', `close(${code})`, () => {
      this.clientSocket.finish(code, reason);
      this.wire('c2s', 'close-echo', () => this.rc?.closed());
    });
    // The echo can be lost to a partition; `ws` then times the handshake out and reports the close anyway.
    this.net.clock.schedule(this.net.cfg.closeTimeoutMs, () => this.rc?.closed(), `${this.tag} close timeout (server)`);
  }

  serverTerminate(): void {
    this.kill({ clientLocal: false, serverNotified: false });
  }

  /**
   * Tear the connection down NOW. `clientLocal`: the client's OS notices on its own (RST/timeout), otherwise the
   * notification has to cross the network (and is held by a partition). `serverNotified`: tell the relay too.
   */
  kill(opts: { clientLocal: boolean; serverNotified: boolean }): void {
    if (this.broken) return;
    this.broken = true;
    const wasOpen = this.serverOpen;
    this.serverOpen = false;
    const clock = this.net.clock;
    const s = this.clientSocket;
    if (s.readyState !== CLOSED) {
      const notify = (): void => s.finish(1006, '');
      if (opts.clientLocal) clock.schedule(this.net.latency(this.rng), notify, `${this.tag} client sees reset`);
      else {
        clock.schedule(this.net.latency(this.rng), () => {
          if (!this.net.holdIfPartitioned(this.clientIdx, notify)) notify();
        }, `${this.tag} client sees reset`);
      }
    }
    if (opts.serverNotified && wasOpen) {
      clock.schedule(this.net.latency(this.rng), () => this.rc?.closed(), `${this.tag} server sees reset`);
    }
  }
}

class SimClientSocket implements SocketLike {
  readyState = CONNECTING;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;

  constructor(private readonly conn: SimConn) {}

  send(data: string): void {
    if (this.readyState === CONNECTING) throw new Error('InvalidStateError: still connecting');
    if (this.readyState !== OPEN) return; // like a browser: silently discarded once closing/closed
    this.conn.clientSend(data);
  }

  close(code?: number, reason?: string): void {
    this.conn.clientClose(code ?? 1000, reason ?? '');
  }

  /** The connection is over as far as the client is concerned. Idempotent. */
  finish(code: number, reason: string): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.onclose?.({ code, reason });
  }
}

class SimServerSocket implements RelaySocket {
  constructor(private readonly conn: SimConn) {}
  get isOpen(): boolean {
    return this.conn.serverOpen;
  }
  send(data: string): void {
    this.conn.serverSend(data);
  }
  close(code: number, reason: string): void {
    this.conn.serverClose(code, reason);
  }
  terminate(): void {
    this.conn.serverTerminate();
  }
}

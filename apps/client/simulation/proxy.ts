/**
 * A fault-injecting TCP proxy for the REAL-WebSocket chaos run (chaos.ts). Clients connect to the proxy, the proxy
 * connects to the relay, and bytes are forwarded between them with:
 *
 *   - DELAY      each chunk is held for a random time, but order is preserved per direction (it is still TCP);
 *   - SEVER      both sockets of a connection are destroyed at once (RST: whatever is in flight is lost);
 *   - HALF-OPEN  the connection stays "open" at both ends but the proxy silently stops forwarding and discards
 *                everything, which is what a dead NAT entry or a closed laptop lid looks like. Neither end gets a
 *                `close`; only heartbeats can find it. After `halfOpenHoldMs` the proxy destroys it so nothing leaks.
 *
 * Node's `net` only: no dependency. Randomness comes from the injected seeded Rng; real timing does not, so a seed fixes
 * the PLAN and the choice of victims, not the exact interleaving (that is what the virtual-time sim is for).
 */
import { connect, createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Rng } from './prng.js';

export interface ProxyStats {
  accepted: number;
  severed: number;
  halfOpened: number;
  bytesUp: number;
  bytesDown: number;
}

class Pair {
  blackholed = false;
  dead = false;
  private readonly dirs: Direction[];
  private holdTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly proxy: FaultProxy,
    readonly client: Socket,
    readonly upstream: Socket,
  ) {
    this.dirs = [new Direction(this, client, upstream, 'up'), new Direction(this, upstream, client, 'down')];
    const kill = (): void => this.destroy();
    client.on('close', kill);
    upstream.on('close', kill);
    client.on('error', () => undefined); // a reset is expected here; 'close' follows
    upstream.on('error', () => undefined);
  }

  blackhole(holdMs: number): void {
    if (this.blackholed || this.dead) return;
    this.blackholed = true;
    for (const d of this.dirs) d.clear();
    this.holdTimer = setTimeout(() => this.destroy(), holdMs);
  }

  destroy(): void {
    if (this.dead) return;
    this.dead = true;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    for (const d of this.dirs) d.clear();
    this.client.destroy();
    this.upstream.destroy();
    this.proxy.forget(this);
  }
}

class Direction {
  private queue: Array<{ at: number; chunk: Buffer }> = [];
  private lastAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ended = false;

  constructor(
    private readonly pair: Pair,
    src: Socket,
    private readonly dst: Socket,
    dir: 'up' | 'down',
  ) {
    src.on('data', (chunk: Buffer) => {
      if (pair.blackholed || pair.dead) return; // swallowed
      pair.proxy.count(dir, chunk.length);
      const at = Math.max(this.lastAt, Date.now() + pair.proxy.delay());
      this.lastAt = at; // never earlier than the previous chunk: TCP does not reorder
      this.queue.push({ at, chunk });
      this.pump();
    });
    src.on('end', () => {
      this.ended = true;
      this.pump();
    });
  }

  private pump(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pair.dead || this.pair.blackholed) return;
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      const wait = head.at - Date.now();
      if (wait > 0) {
        this.timer = setTimeout(() => this.pump(), wait);
        return;
      }
      this.queue.shift();
      this.dst.write(head.chunk);
    }
    if (this.ended) this.dst.end();
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }
}

export class FaultProxy {
  readonly stats: ProxyStats = { accepted: 0, severed: 0, halfOpened: 0, bytesUp: 0, bytesDown: 0 };
  private readonly pairs = new Set<Pair>();
  private readonly server: Server;
  private minDelay = 0;
  private maxDelay = 0;
  port = 0;

  constructor(
    private readonly targetPort: number,
    private readonly rng: Rng,
    private readonly halfOpenHoldMs = 1500,
  ) {
    this.server = createServer((client) => {
      this.stats.accepted++;
      const upstream = connect(this.targetPort, '127.0.0.1'); // writes made before it connects are buffered by net
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      this.pairs.add(new Pair(this, client, upstream));
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  setDelay(minMs: number, maxMs: number): void {
    this.minDelay = minMs;
    this.maxDelay = Math.max(minMs, maxMs);
  }

  delay(): number {
    return this.minDelay + Math.floor(this.rng.next() * (this.maxDelay - this.minDelay + 1));
  }

  count(dir: 'up' | 'down', n: number): void {
    if (dir === 'up') this.stats.bytesUp += n;
    else this.stats.bytesDown += n;
  }

  forget(p: Pair): void {
    this.pairs.delete(p);
  }

  get live(): number {
    return [...this.pairs].filter((p) => !p.blackholed).length;
  }

  private pickLive(): Pair | undefined {
    const live = [...this.pairs].filter((p) => !p.blackholed && !p.dead);
    return live.length === 0 ? undefined : live[this.rng.int(live.length)];
  }

  /** Reset one random live connection. Returns false if there was none. */
  sever(): boolean {
    const p = this.pickLive();
    if (!p) return false;
    this.stats.severed++;
    p.destroy();
    return true;
  }

  /** Turn one random live connection into a silent black hole. Returns false if there was none. */
  halfOpen(): boolean {
    const p = this.pickLive();
    if (!p) return false;
    this.stats.halfOpened++;
    p.blackhole(this.halfOpenHoldMs);
    return true;
  }

  async close(): Promise<void> {
    for (const p of [...this.pairs]) p.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

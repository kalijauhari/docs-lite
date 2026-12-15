/**
 * Integration-test client. Deliberately minimal (no outbox/reconnect logic; that is the
 * real client's job in M3/M6). Every wait is event-driven: `waitFor` re-evaluates its
 * predicate on each socket event, so there are NO timing sleeps anywhere in the tests.
 */
import { WebSocket } from 'ws';
import { Doc, type Op, type StateVector } from '@docs-lite/crdt';
import { PROTOCOL_VERSION, type ClientMessage, type CursorState, type PeerInfo, type ServerMessage } from '@docs-lite/protocol';

export class TestClient {
  readonly doc: Doc;
  readonly received: ServerMessage[] = [];
  /** Peer table built exactly the way a real client must: `full` replaces, upserts merge, `leave` removes. */
  readonly peers = new Map<string, PeerInfo>();
  /** Every presence message observed, in arrival order, tagged with the doc text at that moment. */
  readonly presenceLog: Array<{
    full: boolean;
    peers: PeerInfo[];
    text: string;
    sv: StateVector;
    /** For each peer cursor in the message: where its head resolved in OUR doc at arrival (null = undelivered). */
    heads: Array<{ site: string; pos: number | null }>;
  }> = [];
  /** Highest seq the server has acked for our own site. */
  acked = 0;
  closed: { code: number; reason: string } | null = null;
  private ws!: WebSocket;
  private listeners = new Set<() => void>();

  constructor(
    /** Mutable: a restarted relay listens on a new ephemeral port, and the same client object reconnects to it. */
    public port: number,
    readonly site: string,
    readonly docId = 'room1',
    readonly name = site,
  ) {
    this.doc = new Doc(site);
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }

  /** Resolves when `pred()` is true (checked now, and after every socket event). */
  waitFor(pred: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if (pred()) {
          this.listeners.delete(check);
          resolve();
        }
      };
      this.listeners.add(check);
      check();
    });
  }

  /** Open the socket. Does not join. */
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.closed = null;
      this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`);
      this.ws.on('open', () => resolve());
      this.ws.on('error', (e) => reject(e));
      this.ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        this.received.push(msg);
        this.handle(msg);
        this.notify();
      });
      this.ws.on('close', (code, reason) => {
        this.closed = { code, reason: reason.toString() };
        this.notify();
      });
    });
  }

  private handle(msg: ServerMessage): void {
    switch (msg.type) {
      case 'sync':
        if (msg.snapshot) this.doc.mergeSnapshot(msg.snapshot);
        if (msg.ops) this.doc.applyAll(msg.ops);
        break;
      case 'op':
        this.doc.applyAll(msg.ops);
        break;
      case 'ack':
        if (msg.site === this.site) this.acked = Math.max(this.acked, msg.seq);
        break;
      case 'presence':
        if (msg.full) this.peers.clear();
        for (const p of msg.peers) this.peers.set(p.site, p);
        this.presenceLog.push({
          full: msg.full,
          peers: msg.peers,
          text: this.doc.text(),
          sv: this.doc.stateVector(),
          heads: msg.peers.filter((p) => p.cursor).map((p) => ({ site: p.site, pos: this.doc.resolveAnchor(p.cursor!.head) })),
        });
        break;
      case 'leave':
        this.peers.delete(msg.site);
        break;
      default:
        break;
    }
  }

  sendRaw(data: string | Buffer, binary = false): void {
    this.ws.send(data, { binary });
  }

  send(msg: ClientMessage): void {
    this.sendRaw(JSON.stringify(msg));
  }

  /** Open, join with our current state vector, and wait for the server's first ack. */
  async join(stateVector: StateVector = this.doc.stateVector()): Promise<void> {
    await this.open();
    const before = this.received.length;
    this.send({ type: 'join', v: PROTOCOL_VERSION, docId: this.docId, site: this.site, name: this.name, stateVector });
    // `ack` precedes the full peer list on the wire; wait for both so `peers` is populated.
    await this.waitFor(() => {
      const mine = this.received.slice(before);
      return mine.some((m) => m.type === 'ack') && mine.some((m) => m.type === 'presence' && m.full);
    });
  }

  sendPresence(cursor: CursorState | null, name?: string): void {
    this.send({ type: 'presence', cursor, ...(name === undefined ? {} : { name }) });
  }

  /** Caret anchored after our own element at `index` (a real, delivered element). */
  caretAt(index: number): CursorState {
    const a = this.doc.anchorAt(index);
    return { head: a, anchor: a };
  }

  /** Type text locally (optimistic) and send the resulting ops. Returns them. */
  type(index: number, text: string): Op[] {
    const ops = this.doc.insertText(index, text);
    this.send({ type: 'op', ops });
    return ops;
  }

  eraseRange(index: number, count: number): Op[] {
    const ops = this.doc.deleteRange(index, count);
    this.send({ type: 'op', ops });
    return ops;
  }

  /** Ping/pong barrier: once this resolves, everything the server sent us earlier has arrived. */
  async barrier(): Promise<void> {
    const pongs = this.received.filter((m) => m.type === 'pong').length;
    this.send({ type: 'ping' });
    await this.waitFor(() => this.received.filter((m) => m.type === 'pong').length > pongs);
  }

  count(type: ServerMessage['type']): number {
    return this.received.filter((m) => m.type === type).length;
  }

  waitClosed(): Promise<void> {
    return this.waitFor(() => this.closed !== null);
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    this.ws.close();
    return this.waitClosed();
  }
}

/** Resolves when every client's doc text is identical and covers `expected` ops in total. */
export function waitConverged(clients: TestClient[], expectedSv: StateVector): Promise<void> {
  const covers = (c: TestClient): boolean => Object.entries(expectedSv).every(([s, n]) => (c.doc.stateVector()[s] ?? 0) >= n);
  return Promise.all(clients.map((c) => c.waitFor(() => covers(c)))).then(() => undefined);
}

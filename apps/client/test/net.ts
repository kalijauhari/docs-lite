/**
 * Test harness: real CollabClient + EditorController + simulated textarea, talking to the REAL relay
 * over REAL WebSockets (the `ws` package). Event-driven waits only; the only scheduling primitive used
 * is `queueMicrotask` (batching boundary) and, optionally, a setImmediate *yield* (not a timed sleep).
 */
import { WebSocket } from 'ws';
import { CollabClient, type SocketLike, type Timers } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { SimTextarea } from './sim.js';
import type { Relay } from '../../server/src/index.js';

/** Batch on a microtask (one frame == one synchronous burst) and use real timers for reconnect. */
export const testTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  nextFrame: (fn) => queueMicrotask(fn),
  now: () => Date.now(),
};

export interface SocketPlan {
  /** Op frames sent so far (across reconnects). */
  opFrames: number;
  /** Kill the underlying socket right after these (1-based) op frames are written. */
  killAfterOpFrames: Set<number>;
  /** Every own seq written to any socket, in order (duplicates show resends). */
  sentSeqs: number[];
  /** Every (from:seq) the server relayed to this client, in order. */
  received: string[];
  connections: number;
}

export function newPlan(killAfterOpFrames: number[] = []): SocketPlan {
  return { opFrames: 0, killAfterOpFrames: new Set(killAfterOpFrames), sentSeqs: [], received: [], connections: 0 };
}

/** A real ws socket that can be killed mid-send, and that records what crossed the wire. */
class RecordingSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  private readonly ws: WebSocket;

  constructor(url: string, private readonly plan: SocketPlan) {
    plan.connections++;
    this.ws = new WebSocket(url);
    this.ws.onopen = (e) => this.onopen?.(e);
    this.ws.onerror = (e) => this.onerror?.(e);
    this.ws.onclose = (e) => this.onclose?.({ code: e.code, reason: e.reason });
    this.ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data) as { type: string; from?: string; ops?: Array<{ seq: number }> };
        if (m.type === 'op') for (const o of m.ops!) plan.received.push(`${m.from}:${o.seq}`);
      }
      this.onmessage?.({ data: e.data });
    };
  }
  get readyState(): number {
    return this.ws.readyState;
  }
  send(data: string): void {
    this.ws.send(data);
    const m = JSON.parse(data) as { type: string; ops?: Array<{ seq: number }> };
    if (m.type === 'op') {
      this.plan.sentSeqs.push(...m.ops!.map((o) => o.seq));
      this.plan.opFrames++;
      if (this.plan.killAfterOpFrames.has(this.plan.opFrames)) this.ws.terminate(); // connection dies mid-send
    }
  }
  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }
}

export interface NetClient {
  site: string;
  client: CollabClient;
  ctrl: EditorController;
  ta: SimTextarea;
  plan: SocketPlan;
  /** Invariant violations seen by the live DOM==doc check. */
  violations: string[];
}

export function netClient(relay: Relay, site: string, docId = 'doc', plan: SocketPlan = newPlan()): NetClient {
  const client = new CollabClient({
    url: `ws://127.0.0.1:${relay.port}/ws`,
    docId,
    site,
    name: site,
   
    createSocket: (url) => new RecordingSocket(url, plan),
    timers: testTimers,
    random: () => 0, // reconnect immediately; backoff itself is unit-tested with fake timers
    autoConnect: false,
  });
  const ctrl = new EditorController(client);
  const ta = new SimTextarea(ctrl);
  const violations: string[] = [];
  // Whenever the client reports a change, the DOM value must already equal the doc text.
  client.subscribe(() => {
    if (!ctrl.isComposing && ta.value !== client.doc.text()) violations.push(`${site}: DOM ${JSON.stringify(ta.value)} != doc ${JSON.stringify(client.doc.text())}`);
  });
  return { site, client, ctrl, ta, plan, violations };
}

/**
 * Resolve when `pred()` holds, re-checking on every client state change. The wait is EVENT-DRIVEN, never
 * polled. A watchdog only turns a hang into a readable failure: if nothing happens within `deadlineMs` it
 * rejects with `describe()`. It does not pace the test, it never fires in a passing run.
 */
export function waitUntil(clients: NetClient[], pred: () => boolean, describe: () => string = () => 'condition not reached', deadlineMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const offs: Array<() => void> = [];
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      offs.forEach((o) => o());
      if (watchdog) clearTimeout(watchdog);
    };
    const check = (): void => {
      if (pred()) {
        finish();
        resolve();
      }
    };
    for (const c of clients) offs.push(c.client.subscribe(check));
    watchdog = setTimeout(() => {
      finish();
      reject(new Error('waitUntil deadline: ' + describe()));
    }, deadlineMs);
    check();
  });
}

export const allOnline = (clients: NetClient[]): Promise<void> =>
  waitUntil(clients, () => clients.every((c) => c.client.getState().status === 'online'), () => 'clients not online: ' + clients.map((c) => c.site + '=' + c.client.getState().status).join(', '));

/** Everything the clients typed is acked and everyone has everything the server stored. */
export function convergenceReport(clients: NetClient[], relay: Relay, docId = 'doc'): string {
  return 'server sv=' + JSON.stringify(relay.store.stateVector(docId)) + ' | ' + clients.map((c) => c.site + ': unacked=' + c.client.pendingOps().length + ' sv=' + JSON.stringify(c.client.doc.stateVector())).join(' | ');
}

export function converged(clients: NetClient[], relay: Relay, docId = 'doc'): boolean {
  const server = JSON.stringify(sorted(relay.store.stateVector(docId)));
  return clients.every((c) => c.client.pendingOps().length === 0 && JSON.stringify(sorted(c.client.doc.stateVector())) === server);
}

function sorted(sv: Record<string, number>): Array<[string, number]> {
  return Object.entries(sv).sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Yield to the event loop once (lets socket I/O interleave with local edits). Not a timed sleep. */
export const yieldToIo = (): Promise<void> => new Promise((r) => setImmediate(r));

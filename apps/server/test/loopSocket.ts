/**
 * An in-process connection for the relay (via `relay.attach()`): no network, no timers. Every frame the relay
 * writes is handed to `onFrame` SYNCHRONOUSLY, at the instant of the write. That is what lets a test look at the
 * store at the exact moment an ack or broadcast leaves the relay, which a real socket can never show.
 */
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '@docs-lite/protocol';
import type { Relay, RelayConnection, RelaySocket } from '../src/index.js';

export class LoopSocket implements RelaySocket {
  isOpen = true;
  closeCode: number | null = null;
  readonly frames: ServerMessage[] = [];
  private conn: RelayConnection | null = null;

  constructor(
    readonly site: string,
    private readonly onFrame: (site: string, msg: ServerMessage) => void = () => undefined,
  ) {}

  /** Connect to `relay` (the relay's side of the pipe is `relay.attach(this)`). */
  attachTo(relay: Relay): this {
    this.conn = relay.attach(this);
    return this;
  }

  send(data: string): void {
    const msg = JSON.parse(data) as ServerMessage;
    this.frames.push(msg);
    this.onFrame(this.site, msg);
  }

  close(code: number): void {
    this.isOpen = false;
    this.closeCode = code;
  }

  terminate(): void {
    this.isOpen = false;
  }

  /** Client -> relay. */
  say(msg: ClientMessage): void {
    this.conn!.message(JSON.stringify(msg), false);
  }

  join(docId: string, stateVector: Record<string, number> = {}): void {
    this.say({ type: 'join', v: PROTOCOL_VERSION, docId, site: this.site, name: this.site, stateVector });
  }

  /** The socket went away (the relay's close handler runs). */
  hangUp(): void {
    this.isOpen = false;
    this.conn!.closed();
  }
}

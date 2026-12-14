/**
 * Persistence boundary for the relay. The relay depends ONLY on this interface, so the
 * in-memory implementation (M2) and the SQLite one (M5) are interchangeable.
 *
 * Interface is synchronous on purpose: better-sqlite3 is synchronous, and a sync store
 * makes "persist, THEN broadcast, THEN ack" trivially ordered with no interleaving
 * between concurrent messages. An async backend (Postgres) would need a per-document
 * serialization queue in the relay; that is listed as future work.
 *
 * ## Contract
 *  - `appendOps` is durable when it returns, and idempotent on `(docId, site, seq)`:
 *    ops already present are skipped. Ops for a site must arrive contiguously (the relay
 *    guarantees it); a gap throws `StoreError` rather than corrupting the log.
 *    Append order is the order `opsSince` returns, and that order is causal because the
 *    relay persists an op BEFORE any other client can see it.
 *  - `opsSince(docId, sv)` returns every stored op the holder of `sv` is missing, or
 *    `null` if the log has been compacted past `sv` and cannot cover the gap. The relay
 *    then falls back to a full snapshot. It is the ONLY source of reconnect diffs;
 *    `Doc.opsSince` on the server's Doc is deliberately not used (it returns null after
 *    snapshot restores).
 *  - `saveSnapshot` stores the snapshot AND compacts: ops covered by
 *    `snapshot.stateVector` may be discarded. Snapshots include tombstones.
 */
import type { Op, Snapshot, StateVector } from '@docs-lite/crdt';

export class StoreError extends Error {
  override readonly name = 'StoreError';
}

export interface Store {
  appendOps(docId: string, ops: readonly Op[]): void;
  opsSince(docId: string, stateVector: StateVector): Op[] | null;
  /** Highest durably stored seq per site (log + compacted history). */
  stateVector(docId: string): StateVector;
  loadSnapshot(docId: string): Snapshot | null;
  saveSnapshot(docId: string, snapshot: Snapshot): void;
  close?(): void;
}

interface DocRecord {
  ops: Op[];
  sv: StateVector;
  /** Per-site seq at/below which the log has been compacted away. */
  base: StateVector;
  snapshot: Snapshot | null;
}

export class InMemoryStore implements Store {
  private docs = new Map<string, DocRecord>();

  private rec(docId: string): DocRecord {
    let r = this.docs.get(docId);
    if (!r) this.docs.set(docId, (r = { ops: [], sv: {}, base: {}, snapshot: null }));
    return r;
  }

  appendOps(docId: string, ops: readonly Op[]): void {
    const r = this.rec(docId);
    for (const op of ops) {
      const last = r.sv[op.site] ?? 0;
      if (op.seq <= last) continue; // idempotent
      if (op.seq !== last + 1) throw new StoreError(`gap for site ${op.site}: have ${last}, got ${op.seq}`);
      r.ops.push(op);
      r.sv[op.site] = op.seq;
    }
  }

  opsSince(docId: string, stateVector: StateVector): Op[] | null {
    const r = this.docs.get(docId);
    if (!r) return [];
    for (const [site, base] of Object.entries(r.base)) {
      if ((stateVector[site] ?? 0) < base) return null;
    }
    return r.ops.filter((op) => op.seq > (stateVector[op.site] ?? 0));
  }

  stateVector(docId: string): StateVector {
    return { ...(this.docs.get(docId)?.sv ?? {}) };
  }

  loadSnapshot(docId: string): Snapshot | null {
    const s = this.docs.get(docId)?.snapshot;
    return s ? structuredClone(s) : null;
  }

  saveSnapshot(docId: string, snapshot: Snapshot): void {
    const r = this.rec(docId);
    r.snapshot = structuredClone(snapshot);
    for (const [site, seq] of Object.entries(snapshot.stateVector)) {
      if (seq > (r.sv[site] ?? 0)) r.sv[site] = seq;
      r.base[site] = Math.max(r.base[site] ?? 0, seq);
    }
    r.ops = r.ops.filter((op) => op.seq > (snapshot.stateVector[op.site] ?? 0));
  }
}

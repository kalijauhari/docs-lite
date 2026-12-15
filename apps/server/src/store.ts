/**
 * Persistence boundary for the relay. The relay depends ONLY on this interface, so the
 * in-memory implementation and the SQLite one are interchangeable. Both run the SAME
 * contract test suite (test/store.contract.ts): any behavioural difference is a bug in one of them.
 *
 * Interface is synchronous on purpose: better-sqlite3 is synchronous, and a sync store
 * makes "persist, THEN broadcast, THEN ack" trivially ordered with no interleaving
 * between concurrent messages. An async backend (Postgres) would need a per-document
 * serialization queue in the relay; that is listed as future work.
 *
 * ## Contract
 *  - `appendOps` is durable when it returns, ALL-OR-NOTHING per call, and idempotent on
 *    `(docId, site, seq)`:
 *      * an op already stored with identical content is skipped;
 *      * the same `(site, seq)` with DIFFERENT content throws `StoreError` (a conflict is a bug
 *        or an attack, never something to paper over; nothing from the batch is stored);
 *      * `seq <= compaction floor` is skipped: the op is covered by the snapshot and its
 *        original bytes are gone, so it cannot be compared (the relay never sends one);
 *      * a gap (`seq > last + 1`) throws `StoreError`; nothing from the batch is stored.
 *    Append order is the order `opsSince` returns, and that order is causal because the
 *    relay persists an op BEFORE any other client can see it.
 *  - `opsSince(docId, sv)` returns every stored op the holder of `sv` is missing, in append
 *    order, or `null` if the log has been compacted past `sv` (some site's seq in `sv` is
 *    below that site's compaction floor) and so cannot cover the gap. The relay then falls
 *    back to a full snapshot. It is the ONLY source of reconnect diffs;
 *    `Doc.opsSince` on the server's Doc is deliberately not used (it returns null after
 *    snapshot restores).
 *  - `stateVector` is the highest durably stored seq per site (log + compacted history).
 *  - `saveSnapshot` stores the snapshot AND compacts, atomically: the snapshot, the new
 *    floor and the deletion of the covered ops become visible together or not at all.
 *    Snapshots include tombstones. Refused with `StoreError` when
 *      * the snapshot claims ops the store has never seen (`sv > stored`), or
 *      * it is OLDER than the current floor (`sv < floor` for some site): saving it would
 *        discard the newer snapshot while the ops between the two are already deleted.
 *    Re-saving the same snapshot is a no-op.
 *  - `loadSnapshot` returns a private copy (mutating it never affects the store).
 */
import type { Op, Snapshot, StateVector } from '@docs-lite/crdt';

/**
 * `conflict`  the same (site, seq) arrived with different content (client bug or attack).
 * `gap`       a seq was skipped (relay bug: the relay checks contiguity first).
 * `snapshot`  a snapshot was refused (ahead of the log, or older than the compaction floor).
 * `corrupt`   something read back from durable storage failed validation.
 * `schema`    the database was written by a newer build, or is not ours.
 */
export type StoreErrorCode = 'conflict' | 'gap' | 'snapshot' | 'corrupt' | 'schema';

export class StoreError extends Error {
  override readonly name = 'StoreError';
  constructor(
    message: string,
    readonly code: StoreErrorCode,
  ) {
    super(message);
  }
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

// ---------------------------------------------------------------------------
// Shared semantics (used by BOTH implementations, so they cannot drift apart)
// ---------------------------------------------------------------------------

/**
 * Canonical JSON for an op: fixed key order, only the protocol's fields. Two ops are "the same op"
 * iff their encodings are equal. This is also the exact payload SQLite stores.
 */
export function encodeOp(op: Op): string {
  const id = (e: { site: string; counter: number }) => ({ site: e.site, counter: e.counter });
  return JSON.stringify(
    op.type === 'insert'
      ? { type: 'insert', site: op.site, seq: op.seq, id: id(op.id), origin: id(op.origin), value: op.value }
      : { type: 'delete', site: op.site, seq: op.seq, target: id(op.target) },
  );
}

/** The Lamport counter of the element an op creates (insert) or targets (delete). Informational. */
export function opCounter(op: Op): number {
  return op.type === 'insert' ? op.id.counter : op.target.counter;
}

/** What `planAppend` needs to know about the current durable state of one document. */
export interface AppendView {
  /** Highest durably stored seq for `site` (log + compacted history). 0 if none. */
  last(site: string): number;
  /** The stored op at `(site, seq)` if it is still in the log (compacted ops are gone). */
  existing(site: string, seq: number): Op | undefined;
}

/**
 * Decide, WITHOUT writing anything, which ops of `ops` must be inserted. Throws `StoreError` for a gap
 * or for a conflicting duplicate. Because nothing is written until the whole batch has been planned,
 * a bad op anywhere in the batch leaves the store untouched (all-or-nothing).
 */
export function planAppend(view: AppendView, ops: readonly Op[]): Op[] {
  const lastInBatch = new Map<string, number>();
  const stagedByKey = new Map<string, Op>();
  const out: Op[] = [];
  for (const op of ops) {
    const last = lastInBatch.get(op.site) ?? view.last(op.site);
    if (op.seq <= last) {
      const key = `${op.seq}@${op.site}`;
      const prior = stagedByKey.get(key) ?? view.existing(op.site, op.seq);
      if (prior && encodeOp(prior) !== encodeOp(op)) {
        throw new StoreError(`conflicting op for ${op.site}#${op.seq}: a different op is already stored there`, 'conflict');
      }
      continue; // identical duplicate (or already compacted away)
    }
    if (op.seq !== last + 1) throw new StoreError(`gap for site ${op.site}: have ${last}, got ${op.seq}`, 'gap');
    out.push(op);
    stagedByKey.set(`${op.seq}@${op.site}`, op);
    lastInBatch.set(op.site, op.seq);
  }
  return out;
}

/** Throws unless `snapshot` may be saved over the current `(sv, floor)`. Shared by both stores. */
export function checkSnapshotAcceptable(snapshot: Snapshot, sv: StateVector, floor: StateVector): void {
  for (const [site, seq] of Object.entries(snapshot.stateVector)) {
    if (seq > (sv[site] ?? 0)) {
      throw new StoreError(`snapshot is ahead of the log for site ${site}: snapshot has ${seq}, store has ${sv[site] ?? 0}`, 'snapshot');
    }
  }
  for (const [site, f] of Object.entries(floor)) {
    if ((snapshot.stateVector[site] ?? 0) < f) {
      throw new StoreError(
        `snapshot is older than the compaction floor for site ${site}: snapshot has ${snapshot.stateVector[site] ?? 0}, floor is ${f}`,
        'snapshot',
      );
    }
  }
}

/** True if a holder of `theirs` is behind the compaction floor (the log cannot cover its gap). */
export function behindFloor(theirs: StateVector, floor: StateVector): boolean {
  for (const [site, f] of Object.entries(floor)) if ((theirs[site] ?? 0) < f) return true;
  return false;
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

interface DocRecord {
  ops: Op[];
  byKey: Map<string, Op>;
  sv: StateVector;
  /** Per-site seq at/below which the log has been compacted away. */
  floor: StateVector;
  snapshot: Snapshot | null;
}

export class InMemoryStore implements Store {
  private docs = new Map<string, DocRecord>();

  private rec(docId: string): DocRecord {
    let r = this.docs.get(docId);
    if (!r) this.docs.set(docId, (r = { ops: [], byKey: new Map(), sv: {}, floor: {}, snapshot: null }));
    return r;
  }

  appendOps(docId: string, ops: readonly Op[]): void {
    const r = this.rec(docId);
    const toInsert = planAppend({ last: (s) => r.sv[s] ?? 0, existing: (s, q) => r.byKey.get(`${q}@${s}`) }, ops);
    for (const op of toInsert) {
      r.ops.push(op);
      r.byKey.set(`${op.seq}@${op.site}`, op);
      r.sv[op.site] = op.seq;
    }
  }

  opsSince(docId: string, stateVector: StateVector): Op[] | null {
    const r = this.docs.get(docId);
    if (!r) return [];
    if (behindFloor(stateVector, r.floor)) return null;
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
    checkSnapshotAcceptable(snapshot, r.sv, r.floor);
    r.snapshot = structuredClone(snapshot);
    for (const [site, seq] of Object.entries(snapshot.stateVector)) {
      if (seq > 0) r.floor[site] = Math.max(r.floor[site] ?? 0, seq);
    }
    const kept = r.ops.filter((op) => op.seq > (snapshot.stateVector[op.site] ?? 0));
    for (const op of r.ops) if (op.seq <= (snapshot.stateVector[op.site] ?? 0)) r.byKey.delete(`${op.seq}@${op.site}`);
    r.ops = kept;
  }
}

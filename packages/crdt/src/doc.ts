/**
 * RGA (Replicated Growable Array) sequence CRDT with tombstones.
 *
 * This module is deliberately framework-free and performs NO I/O: no sockets,
 * no timers, no randomness, no clocks. Everything is a deterministic function of
 * the sequence of operations applied, which is what makes it property-testable.
 *
 * ## Model
 * The document is a tree: every element has an `origin` (the element it was
 * inserted immediately after; `HEAD` for the root). The visible text is the
 * pre-order traversal of that tree in which the children of a node are visited in
 * DESCENDING element-id order (`compareIds`: Lamport counter, then site id).
 * Deleted elements stay in the tree as tombstones.
 *
 * ## Why this converges
 * The tree (set of nodes + origin edges) is a pure function of the SET of insert
 * ops applied, and the traversal order is a pure function of the tree plus the
 * total order on ids. Hence two replicas that have applied the same set of ops
 * have the same text, regardless of delivery order or duplication. The integration
 * rule below ("skip over greater ids") computes exactly that traversal
 * incrementally; see `integrate()` for the argument that it is correct.
 *
 * ## Delivery
 * `apply()` implements causal delivery with a buffer. An op is applied only when
 *   1. it is the next op from its site (`seq === stateVector[site] + 1`), and
 *   2. the element it depends on exists (insert: its `origin`; delete: its `target`).
 * Otherwise it is held in a pending buffer and retried whenever something else
 * is applied. Ops with `seq <= stateVector[site]` are duplicates and are dropped.
 *
 * Complexity: this is a clarity-first implementation. Elements live in an array,
 * so index<->id lookups and splices are O(n). A balanced tree / skip list would
 * make these O(log n); that is documented as future work.
 */
import {
  HEAD,
  compareIds,
  idEquals,
  idKey,
  isHead,
  isSingleCodePoint,
  isUsableSiteId,
  type Anchor,
  type DeleteOp,
  type ElementId,
  type InsertOp,
  type Op,
  type SiteId,
  type Snapshot,
  type StateVector,
} from './types.js';

interface Node {
  readonly id: ElementId;
  readonly origin: ElementId;
  readonly value: string;
  deleted: boolean;
}


export class Doc {
  readonly site: SiteId;

  /** All elements (including tombstones) in document order. */
  private nodes: Node[] = [];
  private byId = new Map<string, Node>();
  /** Lamport clock: the highest element counter this replica has seen. */
  private clock = 0;
  /** site -> highest contiguous seq applied. */
  private sv: StateVector = {};
  /** Causal-delivery buffer: site -> (seq -> op). */
  private pending = new Map<SiteId, Map<number, Op>>();
  /** Applied ops in application order (which is a causal order). */
  private log: Op[] = [];
  /** Per-site seq below which `log` has no entries (set when loaded from a snapshot). */
  private logBase: StateVector = {};

  constructor(site: SiteId) {
    if (!isUsableSiteId(site)) throw new RangeError('invalid site id (empty, or an Object.prototype member name)');
    this.site = site;
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** Visible text. */
  text(): string {
    let out = '';
    for (const n of this.nodes) if (!n.deleted) out += n.value;
    return out;
  }

  /** Number of visible elements (Unicode code points). */
  get length(): number {
    let n = 0;
    for (const node of this.nodes) if (!node.deleted) n++;
    return n;
  }

  /** Total elements including tombstones (for diagnostics / tombstone-growth reporting). */
  get totalElements(): number {
    return this.nodes.length;
  }

  stateVector(): StateVector {
    return { ...this.sv };
  }

  /** Number of ops waiting on missing dependencies. */
  pendingCount(): number {
    let n = 0;
    for (const q of this.pending.values()) n += q.size;
    return n;
  }

  /** True if the element exists locally (HEAD always exists). */
  has(id: ElementId): boolean {
    return isHead(id) || this.byId.has(idKey(id));
  }

  /** Id of the visible element at code-point `index`. */
  idAtIndex(index: number): ElementId {
    let seen = 0;
    for (const n of this.nodes) {
      if (n.deleted) continue;
      if (seen === index) return n.id;
      seen++;
    }
    throw new RangeError(`index ${index} out of range [0, ${seen})`);
  }

  // ---------------------------------------------------------------------------
  // Cursor anchoring
  // ---------------------------------------------------------------------------

  /**
   * Anchor for the cursor position `pos` (0..length).
   * Anchor semantics are "immediately AFTER element X"; position 0 is `HEAD`.
   */
  anchorAt(pos: number): Anchor {
    if (pos < 0 || pos > this.length) throw new RangeError(`position ${pos} out of range`);
    return pos === 0 ? HEAD : this.idAtIndex(pos - 1);
  }

  /**
   * Current visible position of an anchor = number of visible elements at or before it.
   *  - HEAD -> 0.
   *  - X visible -> position just after X.
   *  - X tombstoned -> position just after the nearest surviving predecessor
   *    (falls out of the same count, since X itself contributes nothing).
   *  - X not known locally yet (its insert hasn't been delivered) -> null.
   */
  resolveAnchor(anchor: Anchor): number | null {
    if (isHead(anchor)) return 0;
    const target = this.byId.get(idKey(anchor));
    if (!target) return null;
    let pos = 0;
    for (const n of this.nodes) {
      if (!n.deleted) pos++;
      if (n === target) return pos;
    }
    return null; // unreachable
  }

  // ---------------------------------------------------------------------------
  // Local edits (generate an op and apply it immediately)
  // ---------------------------------------------------------------------------

  /** Insert one code point so that it ends up at visible `index`. */
  insertAt(index: number, value: string): InsertOp {
    if (!isSingleCodePoint(value)) throw new RangeError('insert value must be exactly one Unicode code point');
    if (index < 0 || index > this.length) throw new RangeError(`index ${index} out of range`);
    const op: InsertOp = {
      type: 'insert',
      site: this.site,
      seq: (this.sv[this.site] ?? 0) + 1,
      id: { site: this.site, counter: this.clock + 1 },
      origin: index === 0 ? HEAD : this.idAtIndex(index - 1),
      value,
    };
    this.integrateInsert(op);
    this.markApplied(op);
    return op;
  }

  /** Delete the visible element at `index` (tombstones it). */
  deleteAt(index: number): DeleteOp {
    const op: DeleteOp = {
      type: 'delete',
      site: this.site,
      seq: (this.sv[this.site] ?? 0) + 1,
      target: this.idAtIndex(index),
    };
    this.tombstone(op.target);
    this.markApplied(op);
    return op;
  }

  /** Insert a string (by code points) at `index`; returns one op per code point. */
  insertText(index: number, text: string): InsertOp[] {
    const ops: InsertOp[] = [];
    let i = index;
    for (const ch of text) ops.push(this.insertAt(i++, ch));
    return ops;
  }

  /** Delete `count` visible elements starting at `index`. */
  deleteRange(index: number, count: number): DeleteOp[] {
    const ops: DeleteOp[] = [];
    // Resolve ids first so deletions don't shift the indexes we still need.
    const ids: ElementId[] = [];
    for (let i = 0; i < count; i++) ids.push(this.idAtIndex(index + i));
    for (const target of ids) {
      const op: DeleteOp = {
        type: 'delete',
        site: this.site,
        seq: (this.sv[this.site] ?? 0) + 1,
        target,
      };
      this.tombstone(target);
      this.markApplied(op);
      ops.push(op);
    }
    return ops;
  }

  // ---------------------------------------------------------------------------
  // Remote ops
  // ---------------------------------------------------------------------------

  /**
   * Deliver an op (local-origin ops are applied by insertAt/deleteAt already).
   * Safe to call with duplicates and in any order. Returns the ops that were
   * actually integrated as a result of this call, in application order: empty for
   * a duplicate or an op that had to be buffered; possibly more than one when this
   * op unblocked buffered ones.
   * @throws RangeError for structurally invalid ops (never for merely out-of-order ones).
   */
  apply(op: Op): Op[] {
    this.validate(op);
    if (op.seq <= (this.sv[op.site] ?? 0)) return []; // duplicate
    let q = this.pending.get(op.site);
    if (!q) this.pending.set(op.site, (q = new Map()));
    if (!q.has(op.seq)) q.set(op.seq, op);
    return this.drain();
  }

  applyAll(ops: readonly Op[]): Op[] {
    const applied: Op[] = [];
    for (const op of ops) applied.push(...this.apply(op));
    return applied;
  }

  private validate(op: Op): void {
    if (!isUsableSiteId(op.site) || !Number.isInteger(op.seq) || op.seq < 1) throw new RangeError('invalid op envelope');
    if (op.type === 'insert') {
      if (op.id.site !== op.site) throw new RangeError('insert id.site must equal op.site');
      if (!isSingleCodePoint(op.value)) throw new RangeError('insert value must be one code point');
      // Lamport invariant the integration rule relies on: a child is newer than its origin.
      if (!(op.id.counter > op.origin.counter)) throw new RangeError('insert id.counter must exceed origin.counter');
    } else if (op.type !== 'delete') {
      throw new RangeError('unknown op type');
    }
  }

  private dependencyMet(op: Op): boolean {
    return this.has(op.type === 'insert' ? op.origin : op.target);
  }

  private drain(): Op[] {
    const applied: Op[] = [];
    let progress = true;
    while (progress) {
      progress = false;
      for (const [site, q] of this.pending) {
        const op = q.get((this.sv[site] ?? 0) + 1);
        if (!op || !this.dependencyMet(op)) continue;
        q.delete(op.seq);
        if (q.size === 0) this.pending.delete(site);
        if (op.type === 'insert') this.integrateInsert(op);
        else this.tombstone(op.target);
        this.markApplied(op);
        applied.push(op);
        progress = true;
      }
    }
    return applied;
  }

  private markApplied(op: Op): void {
    this.sv[op.site] = op.seq;
    this.log.push(op);
  }

  // ---------------------------------------------------------------------------
  // Integration
  // ---------------------------------------------------------------------------

  private tombstone(target: ElementId): void {
    const node = this.byId.get(idKey(target));
    if (node) node.deleted = true; // idempotent
  }

  private integrateInsert(op: InsertOp): void {
    this.integrate(op.id, op.origin, op.value, false);
  }

  /**
   * The RGA integration rule. Insert the new element right after its origin, but
   * first skip every following element whose id is GREATER than the new id.
   *
   * Why this is right: after `origin` come, in order, the subtrees of origin's
   * children sorted by descending id, then whatever follows origin's whole subtree.
   *  - Every descendant has a larger Lamport counter than its ancestors, so if a
   *    child's id exceeds ours, so do all of its descendants: the whole sibling
   *    subtree is skipped, and we stop at the first child (or later element)
   *    smaller than us: exactly the sorted position among siblings.
   *  - Elements after origin's subtree belong to an ancestor's later (smaller-id)
   *    sibling. Our counter exceeds origin's, which exceeds that ancestor-sibling
   *    subtree root's, so we always stop before leaving origin's subtree.
   * No scan can run past the origin's subtree, and concurrent siblings are ordered
   * by (counter, site) the same way on every replica.
   */
  private integrate(id: ElementId, origin: ElementId, value: string, deleted: boolean): Node {
    const existing = this.byId.get(idKey(id));
    if (existing) {
      if (deleted) existing.deleted = true;
      return existing;
    }
    let pos = 0;
    if (!isHead(origin)) {
      const o = this.byId.get(idKey(origin));
      if (!o) throw new RangeError('integrate: origin missing (causal delivery violated)');
      pos = this.nodes.indexOf(o) + 1;
    }
    while (pos < this.nodes.length && compareIds(this.nodes[pos]!.id, id) > 0) pos++;
    const node: Node = { id, origin, value, deleted };
    this.nodes.splice(pos, 0, node);
    this.byId.set(idKey(id), node);
    if (id.counter > this.clock) this.clock = id.counter;
    return node;
  }

  // ---------------------------------------------------------------------------
  // Snapshots, state-vector diffs
  // ---------------------------------------------------------------------------

  /** Full replica state, INCLUDING tombstones. JSON-safe. */
  toSnapshot(): Snapshot {
    return {
      version: 1,
      clock: this.clock,
      stateVector: this.stateVector(),
      nodes: this.nodes.map((n) => ({
        id: { site: n.id.site, counter: n.id.counter },
        origin: { site: n.origin.site, counter: n.origin.counter },
        value: n.value,
        deleted: n.deleted,
      })),
    };
  }

  static fromSnapshot(site: SiteId, snapshot: Snapshot): Doc {
    const doc = new Doc(site);
    doc.mergeSnapshot(snapshot);
    doc.logBase = { ...doc.sv };
    return doc;
  }

  /**
   * Merge a snapshot into this replica (used for new clients and as the fallback
   * when an ops diff can't cover a reconnecting client's gap). Safe at any time
   * because it is just a bulk, idempotent application of "insert element" and
   * "tombstone element": nodes we already have are left alone (tombstone flag is
   * OR-ed), unknown nodes are integrated with the normal rule.
   *
   * Nodes are in document order, which is a pre-order of the tree, so every origin
   * appears before its children.
   *
   * The state vector becomes the per-site max of the two. This is sound because
   * each state vector asserts "every op up to seq k from this site is reflected
   * in the state", and the merged state reflects both. Buffered ops the snapshot
   * already covers are discarded; ops that were waiting only on a missing seq may
   * now be ready, so we drain.
   */
  mergeSnapshot(snapshot: Snapshot): Op[] {
    if (snapshot.version !== 1) throw new RangeError('unsupported snapshot version');
    for (const n of snapshot.nodes) this.integrate(n.id, n.origin, n.value, n.deleted);
    if (snapshot.clock > this.clock) this.clock = snapshot.clock;
    for (const [site, seq] of Object.entries(snapshot.stateVector)) {
      if (seq > (this.sv[site] ?? 0)) this.sv[site] = seq;
    }
    // The log no longer contains a complete history below the new vector.
    for (const [site, seq] of Object.entries(this.sv)) this.logBase[site] = Math.max(this.logBase[site] ?? 0, seq);
    for (const [site, q] of this.pending) {
      for (const seq of [...q.keys()]) if (seq <= (this.sv[site] ?? 0)) q.delete(seq);
      if (q.size === 0) this.pending.delete(site);
    }
    return this.drain();
  }

  /**
   * Applied ops the holder of `theirs` is missing, in causal order, or `null` if
   * this replica's log cannot cover the gap (it was built from / merged with a
   * snapshot that discarded the older ops). Callers then fall back to a snapshot.
   */
  opsSince(theirs: StateVector): Op[] | null {
    for (const [site, base] of Object.entries(this.logBase)) {
      if ((theirs[site] ?? 0) < base) return null;
    }
    return this.log.filter((op) => op.seq > (theirs[op.site] ?? 0));
  }

  /** Cheap structural equality of two replicas' full state (tests/diagnostics). */
  sameStateAs(other: Doc): boolean {
    if (this.nodes.length !== other.nodes.length) return false;
    return this.nodes.every((n, i) => {
      const m = other.nodes[i]!;
      return idEquals(n.id, m.id) && idEquals(n.origin, m.origin) && n.value === m.value && n.deleted === m.deleted;
    });
  }
}

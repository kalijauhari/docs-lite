/**
 * Core types for the RGA sequence CRDT.
 *
 * Two DIFFERENT identifiers are in play and must not be confused:
 *
 *  1. `ElementId {site, counter}` - identifies one character (an element of the
 *     sequence). `counter` is a LAMPORT timestamp. It is used only for
 *     (a) ordering concurrent inserts and (b) being referenced by other ops/cursors.
 *     Lamport counters jump forward when remote ops are received, so they are NOT
 *     contiguous per site.
 *
 *  2. `{site, seq}` on every op (the "envelope") - a per-site sequence number that
 *     IS contiguous from 1 (every op a site generates, inserts AND deletes, gets
 *     the next number). This is what the state vector, deduplication, and the
 *     server's `UNIQUE(doc_id, site, seq)` index are based on.
 */

export type SiteId = string;

/** Identity of one element (character). `counter` is a Lamport timestamp. */
export interface ElementId {
  readonly site: SiteId;
  readonly counter: number;
}

/**
 * Sentinel "element" that precedes the whole document. Used as the origin of an
 * insert at position 0 and as the cursor anchor for "start of document".
 * Real sites must have a non-empty id, so this can never collide with a real element.
 */
export const HEAD: ElementId = Object.freeze({ site: '', counter: 0 });

/**
 * A cursor anchor. Semantics (used consistently everywhere): an anchor `X` means
 * **"immediately AFTER element X"**; `HEAD` means "at the very start".
 * If X has been deleted (tombstoned) the anchor resolves to the nearest surviving
 * predecessor, i.e. the position just after the last visible element at or before X.
 */
export type Anchor = ElementId;

/** Envelope fields carried by every op. `seq` is contiguous per site, starting at 1. */
export interface OpEnvelope {
  readonly site: SiteId;
  readonly seq: number;
}

export interface InsertOp extends OpEnvelope {
  readonly type: 'insert';
  /** Identity (Lamport timestamp) of the new element. `id.site === site`. */
  readonly id: ElementId;
  /** The element this one was inserted immediately after (HEAD for start). */
  readonly origin: ElementId;
  /** Exactly one Unicode code point. */
  readonly value: string;
}

export interface DeleteOp extends OpEnvelope {
  readonly type: 'delete';
  /** The element to tombstone. */
  readonly target: ElementId;
}

export type Op = InsertOp | DeleteOp;

/** site -> highest contiguous `seq` applied from that site. */
export type StateVector = Record<SiteId, number>;

export interface SnapshotNode {
  id: ElementId;
  origin: ElementId;
  value: string;
  /** Tombstones are part of the snapshot: they are needed so later ops can still reference them. */
  deleted: boolean;
}

/** Full, serializable replica state (JSON-safe). Contains tombstones. */
export interface Snapshot {
  version: 1;
  /** Lamport clock high-water mark. */
  clock: number;
  stateVector: StateVector;
  /** All elements, in document order, including tombstones. */
  nodes: SnapshotNode[];
}

/**
 * A site id is usable if it is non-empty (empty is reserved for HEAD) and is not
 * the name of an Object.prototype member. State vectors are plain objects keyed by
 * site id, so a site called "constructor" or "__proto__" would read back inherited
 * values from `sv[site] ?? 0`. Site ids come from untrusted clients; reject them.
 */
export function isUsableSiteId(site: string): boolean {
  return site !== '' && !(site in Object.prototype);
}

/** Exactly one Unicode code point, and not a lone surrogate (which is invalid in JSON/UTF-8). */
export function isSingleCodePoint(value: string): boolean {
  if (value.length === 0 || value.length > 2) return false;
  const cp = value.codePointAt(0)!;
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  return value.length === (cp > 0xffff ? 2 : 1);
}

export function isHead(id: ElementId): boolean {
  return id.counter === 0 && id.site === '';
}

export function idEquals(a: ElementId, b: ElementId): boolean {
  return a.counter === b.counter && a.site === b.site;
}

/**
 * Total order on element ids: Lamport counter first, then site id (string compare).
 * This is the deterministic tie-break for concurrent inserts at the same position.
 */
export function compareIds(a: ElementId, b: ElementId): number {
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  if (a.site === b.site) return 0;
  return a.site < b.site ? -1 : 1;
}

/** Stable string key for Map lookups. */
export function idKey(id: ElementId): string {
  return `${id.counter}@${id.site}`;
}

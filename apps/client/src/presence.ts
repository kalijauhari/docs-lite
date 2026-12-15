/**
 * Pure presence model: no DOM, no React, no I/O.
 *
 *   wire PeerInfo (anchors)  --resolvePeers(doc)-->  code-point ranges  --toUtf16-->  DOM offsets
 *
 * Remote cursors are CRDT anchors ("immediately after element X", HEAD = start of doc), never
 * integer indexes, so an index is only ever derived HERE, from the document the client has
 * RIGHT NOW. Callers must re-run `resolvePeers` after every document change (local edit,
 * remote op, snapshot merge), not only when a presence message arrives: a peer's anchor is
 * stable while the index it maps to moves with every edit before it.
 *
 * Resolution rules (all inherited from `Doc.resolveAnchor`):
 *   - HEAD resolves to 0.
 *   - A delivered, visible element resolves to the position just after it.
 *   - A TOMBSTONED element resolves to the position just after its nearest surviving
 *     predecessor (what the cursor "falls back" to when the text under it is deleted).
 *   - An element this replica has not received yet resolves to `null`. The peer is then
 *     HIDDEN (null range): never snapped to the start, the end, or "the closest thing". It
 *     appears the moment the op that defines the anchor is delivered, because the next
 *     `resolvePeers` call finds it. A selection with only ONE endpoint delivered is also
 *     hidden, for the same reason: a half-known selection would be a wrong selection.
 */
import type { Anchor, Doc } from '@docs-lite/crdt';
import type { CursorState, PeerInfo, ServerPresenceMessage } from '@docs-lite/protocol';
import { captureSelection, cpToUtf16, type Selection, type SelectionDirection } from './binding.js';

/**
 * The local selection (UTF-16 offsets into the CURRENT `doc.text()`) as wire anchors.
 * `head` is the moving end: the end for a forward/collapsed selection, the start for a backward one.
 */
export function selectionToCursor(doc: Doc, sel: Selection): CursorState {
  const a = captureSelection(doc, sel);
  return a.direction === 'backward' ? { head: a.start, anchor: a.end } : { head: a.end, anchor: a.start };
}

// ---------------------------------------------------------------------------
// Rendering safety
// ---------------------------------------------------------------------------

const COLOR_PATTERN = /^#[0-9a-f]{6}$/;
export const FALLBACK_COLOR = '#6e7781';

/**
 * The server only ever sends palette colors, but a color ends up in a `style` attribute, so the client
 * re-validates it instead of trusting the wire. Anything else renders as neutral grey.
 */
export function safeColor(c: unknown): string {
  return typeof c === 'string' && COLOR_PATTERN.test(c) ? c : FALLBACK_COLOR;
}

// ---------------------------------------------------------------------------
// Mirror layout plan
// ---------------------------------------------------------------------------

export type MirrorSegment = { kind: 'text'; text: string } | { kind: 'marker'; offset: number };

/**
 * A trailing ZERO WIDTH SPACE is appended to the mirror text. Without it, a caret after a final "\n"
 * sits on a line box that CSS treats as zero-height (no content), so it would be measured one line
 * too high. It follows every marker, so it never shifts a measured position, and a zero-width break
 * opportunity at the very end cannot change how earlier text wraps.
 */
export const MIRROR_TAIL = '\u200b';

/**
 * Split `text` at the given UTF-16 offsets into text segments and empty marker spans. Markers are
 * what the DOM layer measures; an EMPTY inline span adds no soft-wrap opportunity, so the mirror wraps
 * exactly like the textarea. Offsets must come from `toUtf16` (never inside a surrogate pair).
 */
export function mirrorSegments(text: string, offsets: Iterable<number>): MirrorSegment[] {
  const cuts = [...new Set(offsets)].filter((o) => Number.isInteger(o) && o >= 0 && o <= text.length).sort((a, b) => a - b);
  const out: MirrorSegment[] = [];
  let prev = 0;
  for (const o of cuts) {
    if (o > prev) out.push({ kind: 'text', text: text.slice(prev, o) });
    out.push({ kind: 'marker', offset: o });
    prev = o;
  }
  out.push({ kind: 'text', text: text.slice(prev) + MIRROR_TAIL });
  return out;
}

// ---------------------------------------------------------------------------
// Peer table (wire state -> immutable snapshot the UI subscribes to)
// ---------------------------------------------------------------------------

export type PeerTable = ReadonlyMap<string, PeerInfo>;

export const EMPTY_PEERS: PeerTable = new Map();

/**
 * `full: true` REPLACES the table (the joiner's one complete list); `full: false` merges the
 * upserted peers into it. Always returns a new Map so `useSyncExternalStore` sees a change.
 */
export function applyPresenceMessage(table: PeerTable, msg: ServerPresenceMessage): PeerTable {
  const next = new Map(msg.full ? [] : table);
  for (const p of msg.peers) next.set(p.site, p);
  return next;
}

export function removePeer(table: PeerTable, site: string): PeerTable {
  if (!table.has(site)) return table;
  const next = new Map(table);
  next.delete(site);
  return next;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** A remote selection in CODE POINTS. `start <= end`; `start === end` is a caret. */
export interface PeerRange {
  start: number;
  end: number;
  /** Which end the caret (head) is on. `'none'` for a caret / collapsed selection. */
  direction: SelectionDirection;
  /** Code-point index of the moving end: `end` for forward, `start` for backward/none. */
  head: number;
}

/**
 * Resolve every peer's cursor against `doc`. `peers` must already exclude the local site.
 * The map has one entry per peer that HAS a cursor: the range, or `null` when an anchor is
 * not delivered yet (hidden). Peers with no cursor at all are absent.
 */
export function resolvePeers(doc: Doc, peers: Iterable<PeerInfo>): Map<string, PeerRange | null> {
  const out = new Map<string, PeerRange | null>();
  for (const p of peers) {
    if (!p.cursor) continue;
    out.set(p.site, resolveCursor(doc, p.cursor.anchor, p.cursor.head));
  }
  return out;
}

export function resolveCursor(doc: Doc, anchor: Anchor, head: Anchor): PeerRange | null {
  const a = doc.resolveAnchor(anchor);
  const h = doc.resolveAnchor(head);
  if (a === null || h === null) return null; // undelivered: hide, never guess
  if (a === h) return { start: a, end: a, direction: 'none', head: h }; // caret, or a selection whose ends collapsed
  return h > a
    ? { start: a, end: h, direction: 'forward', head: h }
    : { start: h, end: a, direction: 'backward', head: h };
}

/** A range in UTF-16 offsets of the text it was resolved against, ready for DOM Range APIs. */
export interface PeerRangeUtf16 {
  start: number;
  end: number;
  direction: SelectionDirection;
  head: number;
}

/**
 * Code points -> UTF-16 offsets. `text` MUST be `doc.text()` of the same doc the ranges were
 * resolved against (the same instant), or the offsets are meaningless.
 */
export function toUtf16(text: string, range: PeerRange): PeerRangeUtf16 {
  return {
    start: cpToUtf16(text, range.start),
    end: cpToUtf16(text, range.end),
    direction: range.direction,
    head: cpToUtf16(text, range.head),
  };
}

// ---------------------------------------------------------------------------
// Overlay geometry helpers (pure, so they can be unit-tested without layout)
// ---------------------------------------------------------------------------

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * `Range.getClientRects()` returns one rect per line box fragment, and often SEVERAL per
 * line (one per inline box / text run, and a zero-width one at wrap points). Merge rects on
 * the same visual line into a single rect so a wrapped selection renders as exactly one bar
 * per line. Two rects are on the same line when their vertical extents overlap by more than
 * half the shorter one.
 */
export function mergeLineRects(rects: readonly Rect[]): Rect[] {
  const lines: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  for (const r of rects) {
    if (r.height <= 0) continue;
    const top = r.top;
    const bottom = r.top + r.height;
    const line = lines.find((l) => Math.min(l.bottom, bottom) - Math.max(l.top, top) > Math.min(l.bottom - l.top, bottom - top) / 2);
    if (line) {
      line.left = Math.min(line.left, r.left);
      line.right = Math.max(line.right, r.left + r.width);
      line.top = Math.min(line.top, top);
      line.bottom = Math.max(line.bottom, bottom);
    } else {
      lines.push({ left: r.left, right: r.left + r.width, top, bottom });
    }
  }
  return lines
    .sort((a, b) => a.top - b.top)
    .map((l) => ({ left: l.left, top: l.top, width: l.right - l.left, height: l.bottom - l.top }));
}

/**
 * Where to put a caret's name label: above the caret, unless there is not enough room
 * above it inside the visible box, then below. Pure arithmetic on already-measured numbers.
 */
export function labelPlacement(caretTop: number, labelHeight: number, viewportTop: number): 'above' | 'below' {
  return caretTop - labelHeight < viewportTop ? 'below' : 'above';
}

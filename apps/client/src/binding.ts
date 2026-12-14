/**
 * Pure editor binding: textarea <-> CRDT. No React, no DOM, no I/O, so it can be unit-tested
 * and fuzzed directly.
 *
 * ## Coordinate systems (the #1 source of bugs here)
 *  - The DOM (`value`, `selectionStart/End`) counts UTF-16 code units.
 *  - The CRDT indexes Unicode CODE POINTS (an emoji is 1 element, not 2).
 *  - Everything in this file converts explicitly: `utf16ToCp` / `cpToUtf16`. `Edit` is in code points.
 *
 * ## Detecting an edit
 *  1. PRIMARY: `beforeinput` supplies `inputType`, `data` and the selection at that moment. From
 *     those we PREDICT the edit (typing replaces the selection, Backspace removes the char before
 *     the caret, ...). The prediction is only accepted if applying it to `before` yields EXACTLY
 *     the textarea's `after` value. Browsers sometimes do something different (Backspace over a
 *     ZWJ emoji family deletes the whole grapheme, autocorrect, ...), and verification makes that
 *     safe instead of silently corrupting the document.
 *  2. FALLBACK (paste/drop/cut/undo, or a failed prediction): prefix/suffix diff on code points.
 *     A diff is ambiguous when text repeats ("aa" -> "aaa": which `a` is new?). For a pure
 *     insertion or deletion every position in the ambiguous window gives the same text, so the
 *     caret after the edit is used to pick the intended one.
 *
 * ## Sanitizing
 * Text entering the CRDT is normalized first: CRLF/CR -> LF, lone surrogates -> U+FFFD (the CRDT
 * rejects lone surrogates; throwing on a paste would be a bad user experience).
 *
 * ## Carets and selections
 * Selections are anchored to element ids ("immediately AFTER element X", HEAD = start), never to
 * integer indexes, so they survive remote edits. A tombstoned anchor resolves to its nearest
 * surviving predecessor. Consequences of the "after X" rule, documented rather than hidden:
 *  - text a remote user inserts exactly AT the caret lands AFTER the caret (caret stays put);
 *  - text inserted at the very start of a non-collapsed selection becomes part of the selection.
 */
import type { Anchor, Doc, Op } from '@docs-lite/crdt';

export type SelectionDirection = 'forward' | 'backward' | 'none';

/** A DOM selection, in UTF-16 offsets. `start <= end` always (DOM convention). */
export interface Selection {
  start: number;
  end: number;
  direction: SelectionDirection;
}

export interface SelectionAnchors {
  start: Anchor;
  end: Anchor;
  direction: SelectionDirection;
}

/** One contiguous replacement, in CODE POINTS relative to the text before the edit. */
export interface Edit {
  index: number;
  deleteCount: number;
  insert: string;
}

export interface InputHint {
  /** `InputEvent.inputType` from the `beforeinput` that preceded this change. */
  inputType?: string | undefined;
  /** `InputEvent.data`. May be null (paste into a textarea, line breaks). */
  data?: string | null | undefined;
  /** DOM selection captured at `beforeinput` time (before the browser changed the value). */
  selectionBefore?: Selection | undefined;
  /** DOM selection after the change (used only to disambiguate repeated text in the diff). */
  selectionAfter?: Selection | undefined;
}

export class BindingError extends Error {
  override readonly name = 'BindingError';
}

// ---------------------------------------------------------------------------
// Unicode helpers
// ---------------------------------------------------------------------------

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** CRLF/CR -> LF, lone surrogates -> U+FFFD. Applied to every string before it can reach the CRDT. */
export function normalizeInput(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(LONE_SURROGATE, '\uFFFD');
}

export function cpLength(s: string): number {
  return Array.from(s).length;
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * UTF-16 offset -> code-point index. Offsets are clamped to the text. An offset that points INTO a
 * surrogate pair (the caret cannot legally be there, but be defensive) rounds down to the start
 * of that code point.
 */
export function utf16ToCp(text: string, offset: number): number {
  let o = Math.max(0, Math.min(text.length, Math.trunc(offset)));
  if (o > 0 && o < text.length && isHigh(text.charCodeAt(o - 1)) && isLow(text.charCodeAt(o))) o--;
  let n = 0;
  for (let i = 0; i < o; ) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    n++;
  }
  return n;
}

/** Code-point index -> UTF-16 offset. Indexes are clamped to the text. */
export function cpToUtf16(text: string, cp: number): number {
  let i = 0;
  for (let n = 0; n < cp && i < text.length; n++) i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  return i;
}

// ---------------------------------------------------------------------------
// Edit detection
// ---------------------------------------------------------------------------

function applyEdit(b: readonly string[], e: Edit): string {
  return b.slice(0, e.index).join('') + e.insert + b.slice(e.index + e.deleteCount).join('');
}

function predictEdit(b: readonly string[], before: string, hint: InputHint): Edit | null {
  const sel = hint.selectionBefore;
  if (!hint.inputType || !sel) return null;
  const s = utf16ToCp(before, Math.min(sel.start, sel.end));
  const e = utf16ToCp(before, Math.max(sel.start, sel.end));
  const collapsed = s === e;
  switch (hint.inputType) {
    case 'insertText':
    case 'insertFromPaste':
    case 'insertFromDrop':
    case 'insertReplacementText':
    case 'insertFromYank':
      return hint.data == null ? null : { index: s, deleteCount: e - s, insert: normalizeInput(hint.data) };
    case 'insertLineBreak':
    case 'insertParagraph':
      return { index: s, deleteCount: e - s, insert: '\n' };
    case 'deleteContentBackward':
      if (!collapsed) return { index: s, deleteCount: e - s, insert: '' };
      return s === 0 ? null : { index: s - 1, deleteCount: 1, insert: '' };
    case 'deleteContentForward':
      if (!collapsed) return { index: s, deleteCount: e - s, insert: '' };
      return s >= b.length ? null : { index: s, deleteCount: 1, insert: '' };
    case 'deleteByCut':
    case 'deleteByDrag':
      return collapsed ? null : { index: s, deleteCount: e - s, insert: '' };
    default:
      return null;
  }
}

/** Prefix/suffix diff on code points. `caret` (code points, after the edit) disambiguates repeated text. */
function diffEdit(b: readonly string[], a: readonly string[], caret: number | undefined): Edit {
  const minLen = Math.min(b.length, a.length);
  let p = 0;
  while (p < minLen && b[p] === a[p]) p++;
  let s = 0;
  while (s < minLen - p && b[b.length - 1 - s] === a[a.length - 1 - s]) s++;
  const deleteCount = b.length - p - s;
  const insLen = a.length - p - s;
  let index = p;
  if (caret !== undefined && (deleteCount === 0 || insLen === 0)) {
    // Pure insertion or pure deletion: every index in [lo, hi] yields the same text. Pick the one
    // whose end-of-edit position matches where the browser put the caret.
    let sf = 0;
    while (sf < minLen && b[b.length - 1 - sf] === a[a.length - 1 - sf]) sf++;
    const lo = minLen - sf;
    const hi = p;
    const wanted = deleteCount === 0 ? caret - insLen : caret;
    index = Math.max(lo, Math.min(hi, wanted));
  }
  return { index, deleteCount, insert: a.slice(index, index + insLen).join('') };
}

/**
 * Work out what the user did. `before` is the document text, `after` the textarea value.
 * Returns null if nothing changed (after normalization).
 */
export function detectEdit(before: string, after: string, hint: InputHint = {}): Edit | null {
  const afterN = normalizeInput(after);
  if (afterN === before) return null;
  const b = Array.from(before);
  const predicted = predictEdit(b, before, hint);
  if (predicted && applyEdit(b, predicted) === afterN) return predicted;
  const sel = hint.selectionAfter;
  const caret = sel && afterN === after && sel.start === sel.end ? utf16ToCp(afterN, sel.start) : undefined;
  return diffEdit(b, Array.from(afterN), caret);
}

/**
 * Translate a textarea change into CRDT ops, applying them to `doc` immediately (optimistic).
 * `before` MUST equal `doc.text()`; the binding is stateless and trusts the doc as the truth.
 * Returns the ops (to send) and the edit that was recognized (sanitized insert text).
 */
export function editToOps(doc: Doc, before: string, after: string, hint: InputHint = {}): { ops: Op[]; edit: Edit | null } {
  if (doc.text() !== before) throw new BindingError('editToOps: `before` does not match the document text');
  const edit = detectEdit(before, after, hint);
  if (!edit) return { ops: [], edit: null };
  const ops: Op[] = [];
  if (edit.deleteCount > 0) ops.push(...doc.deleteRange(edit.index, edit.deleteCount));
  if (edit.insert !== '') ops.push(...doc.insertText(edit.index, edit.insert));
  return { ops, edit };
}

// ---------------------------------------------------------------------------
// Selections anchored to element ids
// ---------------------------------------------------------------------------

/** Anchor a DOM selection (relative to the CURRENT doc text) to element ids. */
export function captureSelection(doc: Doc, sel: Selection): SelectionAnchors {
  const text = doc.text();
  const clamp = (cp: number): number => Math.max(0, Math.min(doc.length, cp));
  return {
    start: doc.anchorAt(clamp(utf16ToCp(text, Math.min(sel.start, sel.end)))),
    end: doc.anchorAt(clamp(utf16ToCp(text, Math.max(sel.start, sel.end)))),
    direction: sel.direction,
  };
}

/** Resolve anchors against the CURRENT doc text. A tombstoned anchor resolves to its surviving predecessor. */
export function resolveSelection(doc: Doc, anchors: SelectionAnchors): Selection {
  const text = doc.text();
  const len = doc.length;
  const s = Math.min(doc.resolveAnchor(anchors.start) ?? len, len);
  const e = Math.min(doc.resolveAnchor(anchors.end) ?? len, len);
  return { start: cpToUtf16(text, Math.min(s, e)), end: cpToUtf16(text, Math.max(s, e)), direction: anchors.direction };
}

/** Collapsed selection at code-point index `cp` of `text`. */
export function caretAt(text: string, cp: number): Selection {
  const o = cpToUtf16(text, cp);
  return { start: o, end: o, direction: 'none' };
}

/**
 * Run `mutate` (which applies remote ops or merges a snapshot into `doc`) while keeping
 * `selection` glued to its anchors. Anchors are captured BEFORE the mutation and resolved after.
 * Precondition: `selection` is relative to the current `doc.text()`.
 */
export function followSelection<T>(doc: Doc, selection: Selection | null, mutate: () => T): { result: T; text: string; selection: Selection | null } {
  const anchors = selection ? captureSelection(doc, selection) : null;
  const result = mutate();
  return { result, text: doc.text(), selection: anchors ? resolveSelection(doc, anchors) : null };
}

/** Apply remote ops and return the new text plus the local selection, adjusted to follow its anchors. */
export function applyRemote(doc: Doc, ops: readonly Op[], localSelection: Selection | null): { text: string; selection: Selection | null; applied: Op[] } {
  const { result, text, selection } = followSelection(doc, localSelection, () => doc.applyAll(ops));
  return { text, selection, applied: result };
}
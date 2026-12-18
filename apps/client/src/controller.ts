/**
 * EditorController: glue between a text-input widget and a `CollabClient`, with no DOM and no React.
 * The React component forwards native events here; tests drive it with a simulated textarea.
 *
 * ## Why the textarea is UNCONTROLLED
 * A React-controlled textarea resets its DOM value to state whenever `onChange` does not update that
 * state. During IME composition we deliberately ignore changes until `compositionend`, so a controlled
 * textarea would wipe the composition. Instead the DOM owns the value while the user types, and the
 * controller pushes a new value into the DOM ONLY when the document text differs from it (a remote
 * change, or normalization such as CRLF -> LF). The view applies `{text, selection}` in a layout
 * effect, i.e. before the browser paints, so the caret never visibly jumps.
 *
 * ## Undo/redo (design decision, listed under known limitations)
 * Setting `textarea.value` programmatically destroys the browser's native undo stack, and a shared
 * CRDT document has no meaningful "undo my last keystroke" without per-user operation tracking. So
 * undo/redo is DISABLED: `beforeinput` with `historyUndo`/`historyRedo` is cancelled. A local-only
 * undo stack would be the next step, but correct semantics under concurrent edits are non-trivial.
 *
 * ## IME composition
 * Between `compositionstart` and `compositionend`: DOM changes are ignored (they are interim) and
 * remote changes are HELD (so the DOM is not rewritten under the IME). At `compositionend` the net
 * change is applied as one edit via the diff fallback, then the held remote changes are applied.
 */
import {
  caretAt,
  cpLength,
  cpToUtf16,
  editToOps,
  followSelection,
  normalizeInput,
  type InputHint,
  type Selection,
} from './binding.js';
import type { CollabClient } from './collab.js';
import { selectionToCursor } from './presence.js';

export interface ViewState {
  /** The value the DOM textarea must hold. */
  text: string;
  /** When non-null, the view must (re)apply this selection after setting the value. */
  selection: Selection | null;
  /** Bumped whenever the view has something to apply. */
  rev: number;
}

export interface EditorView {
  readSelection(): Selection;
}

const HISTORY_INPUT_TYPES = new Set(['historyUndo', 'historyRedo']);

export class EditorController {
  private state: ViewState;
  private view: EditorView | null = null;
  private hint: InputHint | null = null;
  private composing = false;
  private listeners = new Set<() => void>();

  constructor(readonly collab: CollabClient) {
    this.state = { text: collab.doc.text(), selection: null, rev: 0 };
    collab.wrapRemote = (mutate) => this.remoteMutation(mutate);
  }

  // ------------------------------------------------------------------ view plumbing

  attachView(view: EditorView | null): void {
    this.view = view;
  }

  getState(): ViewState {
    return this.state;
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  private publish(selection: Selection | null): void {
    this.state = { text: this.collab.doc.text(), selection, rev: this.state.rev + 1 };
    for (const l of [...this.listeners]) l();
  }

  get isComposing(): boolean {
    return this.composing;
  }

  /**
   * Call when the user moves the caret / changes the selection WITHOUT editing (arrow keys, clicks,
   * drag-select, focus). Publishes the selection to peers as element anchors. Throttled by the client.
   *
   * Ignored while composing (the DOM holds interim IME text the doc does not have) and whenever the DOM
   * value is not the doc text (a transient state inside an event), because offsets are only meaningful
   * against the text they were read from. The next event carries the position instead.
   */
  selectionChanged(selection: Selection): void {
    if (this.composing) return;
    const doc = this.collab.doc;
    if (this.state.text !== doc.text()) return;
    this.collab.setCursor(selectionToCursor(doc, clampToText(selection, this.state.text)), false);
  }

  // ------------------------------------------------------------------ DOM events -> controller

  /**
   * Call from the native `beforeinput` listener. Returns true if the event must be cancelled
   * (`preventDefault`). Records what the browser is about to do, for `input()` to use.
   */
  beforeInput(e: { inputType: string; data: string | null; selection: Selection }): boolean {
    if (HISTORY_INPUT_TYPES.has(e.inputType)) return true;
    if (this.composing || e.inputType.includes('Composition')) return false;
    this.hint = { inputType: e.inputType, data: e.data, selectionBefore: e.selection };
    return false;
  }

  /** Call from the native `input` event with the textarea's new value and selection. */
  input(value: string, selection: Selection): void {
    if (this.composing) return; // interim composition text; the net change is applied at compositionend
    const hint = this.hint;
    this.hint = null;
    this.applyLocal(value, selection, hint ?? {});
  }

  compositionStart(): void {
    if (this.composing) return;
    this.composing = true;
    this.hint = null;
    this.collab.pauseRemote();
  }

  compositionEnd(value: string, selection: Selection): void {
    if (!this.composing) return;
    this.composing = false;
    this.hint = null;
    this.applyLocal(value, selection, {}); // net change, via the diff fallback
    this.collab.resumeRemote();
  }

  private applyLocal(value: string, selection: Selection, hint: InputHint): void {
    const doc = this.collab.doc;
    const before = doc.text();
    const { ops } = editToOps(doc, before, value, { ...hint, selectionAfter: selection }); // optimistic: already applied to the doc
    const text = doc.text();
    // Make the view consistent BEFORE anyone is notified of the new ops, so a listener never observes DOM != doc.
    let caret = selection;
    if (text !== value) {
      // The doc normalized something (CRLF, lone surrogate). Fix the DOM and keep the caret where it was.
      caret = this.mapSelectionToDoc(value, selection, text);
      this.publish(caret);
    } else {
      // The DOM already holds `text` and the browser already placed the caret. Drop any selection an earlier
      // remote mutation left in the view: it is a one-shot instruction ("restore this once"), and keeping it
      // would make the next layout-effect run rewind the caret to where it was BEFORE this keystroke.
      this.state = { ...this.state, text, selection: null };
    }
    this.collab.localOps(ops); // queue for the network (never blocks)
    // The caret after the user's OWN edit: sent behind the op frame (urgent), anchored on the element the
    // edit just created or on its surviving neighbour. Anchors, never indexes.
    this.collab.setCursor(selectionToCursor(doc, clampToText(caret, text)), true);
  }

  /** Map a selection expressed against raw DOM `value` onto the normalized doc `text`. */
  private mapSelectionToDoc(value: string, sel: Selection, text: string): Selection {
    // The caret's new position is the length of the normalized text before it.
    const cp = (offset: number): number => Math.min(cpLength(normalizeInput(value.slice(0, offset))), cpLength(text));
    return { start: cpToUtf16(text, cp(sel.start)), end: cpToUtf16(text, cp(sel.end)), direction: sel.direction };
  }
  // ------------------------------------------------------------------ remote changes -> view

  private remoteMutation(mutate: () => void): void {
    const sel = this.view ? this.view.readSelection() : null;
    const doc = this.collab.doc;
    const textBefore = doc.text();
    // The selection read from the DOM is relative to the DOM value. It equals the doc text except
    // transiently inside an input event, which is synchronous, so a mismatch means "no view yet".
    const usable = sel && this.state.text === textBefore ? clampToText(sel, textBefore) : null;
    const { text, selection } = followSelection(doc, usable, mutate);
    if (text === textBefore) return; // e.g. duplicate or buffered ops: nothing visible changed
    this.publish(selection ?? caretAt(text, cpLength(text)));
    // The selection just FOLLOWED its anchors, which can re-anchor it: if the element under the caret was
    // deleted, the caret now sits after its surviving predecessor P, while the cursor we last announced is
    // still anchored on the tombstone X. A concurrent insert between P and X would then be drawn on the
    // wrong side of our caret by every peer. So re-announce what we now have (a no-op when unchanged; we
    // do not rely on the browser firing `selectionchange` for a programmatic caret restore).
    if (selection && !this.composing) this.collab.setCursor(selectionToCursor(doc, clampToText(selection, text)), false);
  }
}

function clampToText(sel: Selection, text: string): Selection {
  const max = text.length;
  return { start: Math.min(sel.start, max), end: Math.min(sel.end, max), direction: sel.direction };
}

/**
 * A simulated <textarea> for tests. It drives EditorController through the same event sequence a real
 * browser does (beforeinput -> value change -> input) and applies controller view updates the way the
 * React layout effect does (set value, then restore the selection). No DOM, so it is fast and
 * deterministic, and it lets the fuzz test run thousands of edits through the REAL binding.
 *
 * Offsets are UTF-16 code units, like the real thing.
 */
import type { Selection } from '../src/binding.js';
import { cpToUtf16 } from '../src/binding.js';
import type { EditorController } from '../src/controller.js';

export class SimTextarea {
  value = '';
  sel: Selection = { start: 0, end: 0, direction: 'none' };
  /** How many times the controller asked us to cancel an event. */
  cancelled = 0;
  /** The deps React compares before re-running the layout effect (see Editor.tsx). */
  private applied: { rev: number; text: string; selection: Selection | null } | null = null;

  constructor(readonly ctrl: EditorController) {
    ctrl.attachView({ readSelection: () => ({ ...this.sel }) });
    ctrl.subscribe(() => this.applyView());
    // In the app, a LOCAL edit does not notify the controller, but it does notify the client, which makes
    // useCollab re-render <Editor>. React then re-runs the layout effect if (rev, text, selection) changed.
    // Modelling that render is what exposes a stale `selection` being re-applied after a keystroke.
    ctrl.collab.subscribe(() => this.applyView());
  }

  /** What <Editor>'s useLayoutEffect does, gated on its deps exactly like React gates it. */
  private applyView(): void {
    const v = this.ctrl.getState();
    const prev = this.applied;
    this.applied = { rev: v.rev, text: v.text, selection: v.selection };
    if (prev && prev.rev === v.rev && prev.text === v.text && prev.selection === v.selection) return;
    if (this.value !== v.text) {
      this.value = v.text;
      this.sel = { start: v.text.length, end: v.text.length, direction: 'none' }; // setting .value moves the caret to the end
    }
    if (v.selection) this.sel = { ...v.selection };
  }

  select(start: number, end = start, direction: Selection['direction'] = 'none'): void {
    this.sel = { start: Math.min(start, end), end: Math.max(start, end), direction };
  }

  /** The End key: collapse the caret to the end of the text. */
  end(): void {
    this.select(this.value.length);
  }

  /** Select by code-point indexes. */
  selectCp(startCp: number, endCp = startCp): void {
    this.select(cpToUtf16(this.value, startCp), cpToUtf16(this.value, endCp));
  }

  private replaceSelection(inputType: string, data: string | null, hintData: string | null, insert: string): void {
    const sel = { ...this.sel };
    const cancel = this.ctrl.beforeInput({ inputType, data: hintData, selection: sel });
    if (cancel) {
      this.cancelled++;
      return;
    }
    this.value = this.value.slice(0, sel.start) + insert + this.value.slice(sel.end);
    const caret = sel.start + insert.length;
    this.sel = { start: caret, end: caret, direction: 'none' };
    void data;
    this.ctrl.input(this.value, { ...this.sel });
  }

  type(text: string): void {
    this.replaceSelection('insertText', text, text, text);
  }

  /** Paste. `reportData:false` models browsers whose beforeinput has data === null for paste. */
  paste(text: string, reportData = true): void {
    this.replaceSelection('insertFromPaste', text, reportData ? text : null, text);
  }

  enter(): void {
    this.replaceSelection('insertLineBreak', '\n', null, '\n');
  }

  cut(): void {
    if (this.sel.start === this.sel.end) return;
    this.replaceSelection('deleteByCut', null, null, '');
  }

  /** Delete one code point (what Backspace/Delete do on a collapsed caret for non-grapheme text). */
  backspace(): void {
    const { start, end } = this.sel;
    if (start !== end) return this.replaceSelection('deleteContentBackward', null, null, '');
    if (start === 0) return;
    const prev = start >= 2 && /[\uDC00-\uDFFF]/.test(this.value[start - 1]!) && /[\uD800-\uDBFF]/.test(this.value[start - 2]!) ? 2 : 1;
    this.sel = { start: start - prev, end: start, direction: 'none' };
    this.replaceSelectionKeepingHintSelection('deleteContentBackward', start);
  }

  deleteForward(): void {
    const { start, end } = this.sel;
    if (start !== end) return this.replaceSelection('deleteContentForward', null, null, '');
    if (start >= this.value.length) return;
    const next = /[\uD800-\uDBFF]/.test(this.value[start]!) && start + 1 < this.value.length ? 2 : 1;
    this.sel = { start, end: start + next, direction: 'none' };
    this.replaceSelectionKeepingHintSelection('deleteContentForward', start);
  }

  /**
   * A collapsed-caret delete: the BROWSER's beforeinput reports the caret (collapsed), but the removed
   * range is computed by the browser. The value change is what we apply.
   */
  private replaceSelectionKeepingHintSelection(inputType: string, caret: number): void {
    const range = { ...this.sel };
    const collapsed: Selection = { start: caret, end: caret, direction: 'none' };
    const cancel = this.ctrl.beforeInput({ inputType, data: null, selection: collapsed });
    if (cancel) {
      this.cancelled++;
      this.sel = collapsed;
      return;
    }
    this.value = this.value.slice(0, range.start) + this.value.slice(range.end);
    this.sel = { start: range.start, end: range.start, direction: 'none' };
    this.ctrl.input(this.value, { ...this.sel });
  }

  /** A change with NO beforeinput (undo/redo substitutes, drag-drop in some browsers, extensions). */
  rawSet(value: string, caret = value.length): void {
    this.value = value;
    this.sel = { start: caret, end: caret, direction: 'none' };
    this.ctrl.input(value, { ...this.sel });
  }

  historyUndo(): boolean {
    const cancel = this.ctrl.beforeInput({ inputType: 'historyUndo', data: null, selection: { ...this.sel } });
    if (cancel) this.cancelled++;
    return cancel;
  }

  private comp: { start: number; end: number } | null = null;

  compositionStart(): void {
    this.comp = { start: this.sel.start, end: this.sel.end };
    this.ctrl.compositionStart();
  }
  /** Interim composition text REPLACES the previous interim text (like a real IME); the controller must ignore it. */
  compose(interim: string): void {
    const c = this.comp ?? { start: this.sel.start, end: this.sel.end };
    this.value = this.value.slice(0, c.start) + interim + this.value.slice(c.end);
    this.comp = { start: c.start, end: c.start + interim.length };
    this.sel = { start: this.comp.end, end: this.comp.end, direction: 'none' };
    this.ctrl.input(this.value, { ...this.sel });
  }  compositionEnd(): void {
    this.comp = null;
    this.ctrl.compositionEnd(this.value, { ...this.sel });
  }
}

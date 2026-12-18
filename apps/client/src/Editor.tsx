import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { Selection } from './binding.js';
import type { EditorController, ViewState } from './controller.js';
import type { PeerRange, PeerTable } from './presence.js';
import { RemoteCursors, type Measurer } from './RemoteCursors.js';

function readSelection(el: HTMLTextAreaElement): Selection {
  return { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection ?? 'none' };
}

export interface EditorPresence {
  peers: PeerTable;
  /** Resolved against `text` (the same instant). null = anchor not delivered yet. */
  cursors: ReadonlyMap<string, PeerRange | null>;
  text: string;
  selfSite: string;
  /** Tests inject a fake measurer: jsdom has no layout. */
  measure?: Measurer;
}

/**
 * Plain <textarea>, deliberately UNCONTROLLED (see EditorController). Native events are forwarded to
 * the controller; the controller's `view` tells us when to write a value back into the DOM.
 * Listeners are attached natively because React's synthetic onBeforeInput is not the real
 * `beforeinput` event and does not expose `inputType`.
 *
 * Remote cursors are drawn by <RemoteCursors>, an overlay that sits on top of the textarea and ignores
 * the pointer, so it can never interfere with typing, clicking or selecting.
 */
export function Editor({
  controller,
  view,
  disabled,
  presence,
}: {
  controller: EditorController;
  view: ViewState;
  disabled?: boolean;
  presence?: EditorPresence;
}): JSX.Element {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [textarea, setTextarea] = useState<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = ref.current!;
    setTextarea(el);
    controller.attachView({ readSelection: () => readSelection(el) });
    const onBeforeInput = (e: Event): void => {
      const ie = e as InputEvent;
      if (controller.beforeInput({ inputType: ie.inputType, data: ie.data, selection: readSelection(el) })) e.preventDefault();
    };
    const onInput = (): void => controller.input(el.value, readSelection(el));
    const onCompStart = (): void => controller.compositionStart();
    const onCompEnd = (): void => controller.compositionEnd(el.value, readSelection(el));
    // Moving the caret or selecting text changes no value, so none of the events above fire. `selectionchange`
    // is the one event that covers keyboard, mouse, touch and programmatic changes; it fires on `document`.
    const onSelection = (): void => {
      if (document.activeElement === el) controller.selectionChanged(readSelection(el));
    };
    el.addEventListener('beforeinput', onBeforeInput);
    el.addEventListener('input', onInput);
    el.addEventListener('compositionstart', onCompStart);
    el.addEventListener('compositionend', onCompEnd);
    el.addEventListener('focus', onSelection);
    document.addEventListener('selectionchange', onSelection);
    return () => {
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('input', onInput);
      el.removeEventListener('compositionstart', onCompStart);
      el.removeEventListener('compositionend', onCompEnd);
      el.removeEventListener('focus', onSelection);
      document.removeEventListener('selectionchange', onSelection);
      controller.attachView(null);
    };
  }, [controller]);

  // Push document changes into the DOM before paint, then restore the caret/selection that followed
  // its element anchors. Writes ONLY what differs from the DOM, so ordinary typing is untouched: the
  // browser already owns the caret after a keystroke, and rewriting it (even to the same place) is wrong
  // whenever `view.selection` is stale.
  useLayoutEffect(() => {
    const el = ref.current!;
    if (el.value !== view.text) el.value = view.text; // setting .value moves the caret to the end
    const sel = view.selection;
    if (sel && (el.selectionStart !== sel.start || el.selectionEnd !== sel.end)) {
      el.setSelectionRange(sel.start, sel.end, sel.direction); // also when unfocused: kept for when focus returns
    }
  }, [view.rev, view.text, view.selection]);

  return (
    <div className="editor-wrap">
      <textarea
        ref={ref}
        className="editor"
        defaultValue=""
        disabled={disabled}
        spellCheck={false}
        autoFocus
        aria-label="Document"
      />
      {presence && (
        <RemoteCursors
          textarea={textarea}
          text={presence.text}
          peers={presence.peers}
          cursors={presence.cursors}
          selfSite={presence.selfSite}
          {...(presence.measure ? { measure: presence.measure } : {})}
        />
      )}
    </div>
  );
}

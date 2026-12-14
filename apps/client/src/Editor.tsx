import { useEffect, useLayoutEffect, useRef } from 'react';
import type { Selection } from './binding.js';
import type { EditorController, ViewState } from './controller.js';

function readSelection(el: HTMLTextAreaElement): Selection {
  return { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection ?? 'none' };
}

/**
 * Plain <textarea>, deliberately UNCONTROLLED (see EditorController). Native events are forwarded to
 * the controller; the controller's `view` tells us when to write a value back into the DOM.
 * Listeners are attached natively because React's synthetic onBeforeInput is not the real
 * `beforeinput` event and does not expose `inputType`.
 */
export function Editor({ controller, view, disabled }: { controller: EditorController; view: ViewState; disabled?: boolean }): JSX.Element {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current!;
    controller.attachView({ readSelection: () => readSelection(el) });
    const onBeforeInput = (e: Event): void => {
      const ie = e as InputEvent;
      if (controller.beforeInput({ inputType: ie.inputType, data: ie.data, selection: readSelection(el) })) e.preventDefault();
    };
    const onInput = (): void => controller.input(el.value, readSelection(el));
    const onCompStart = (): void => controller.compositionStart();
    const onCompEnd = (): void => controller.compositionEnd(el.value, readSelection(el));
    el.addEventListener('beforeinput', onBeforeInput);
    el.addEventListener('input', onInput);
    el.addEventListener('compositionstart', onCompStart);
    el.addEventListener('compositionend', onCompEnd);
    return () => {
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('input', onInput);
      el.removeEventListener('compositionstart', onCompStart);
      el.removeEventListener('compositionend', onCompEnd);
      controller.attachView(null);
    };
  }, [controller]);

  // Push document changes into the DOM before paint, then restore the caret/selection that followed
  // its element anchors. Only writes when the value really differs, so ordinary typing is untouched.
  useLayoutEffect(() => {
    const el = ref.current!;
    if (el.value !== view.text) el.value = view.text;
    const sel = view.selection;
    if (sel && document.activeElement === el) el.setSelectionRange(sel.start, sel.end, sel.direction);
    else if (sel) el.setSelectionRange(sel.start, sel.end, sel.direction); // keep it for when focus returns
  }, [view.rev, view.text, view.selection]);

  return (
    <textarea
      ref={ref}
      className="editor"
      defaultValue=""
      disabled={disabled}
      spellCheck={false}
      autoFocus
      aria-label="Document"
    />
  );
}

// @vitest-environment jsdom
/**
 * The real React layer in jsdom: native beforeinput/input listeners, the uncontrolled textarea, and the
 * useLayoutEffect that writes remote changes back and restores the caret. Uses react-dom + act only
 * (no extra testing libraries).
 */
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import { Editor } from '../src/Editor.js';
import { parseDocPath } from '../src/App.js';
import { CollabClient } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { useCollab, type Collab } from '../src/useCollab.js';
import { ManualTimers, socketFactory, type FakeSocket } from './fakes.js';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(node: ReturnType<typeof createElement>): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function harness() {
  const timers = new ManualTimers();
  const f = socketFactory();
  const client = new CollabClient({ url: 'ws://t', docId: 'd', site: 'A', name: 'A', createSocket: f.create, timers, autoConnect: false });
  const controller = new EditorController(client);
  const Wrapper = (): ReturnType<typeof createElement> => {
    const view = (useSyncView(controller));
    return createElement(Editor, { controller, view });
  };
  return { client, controller, Wrapper };
}

import { useSyncExternalStore } from 'react';
function useSyncView(controller: EditorController) {
  return useSyncExternalStore(
    (l) => controller.subscribe(l),
    () => controller.getState(),
  );
}

const textarea = (): HTMLTextAreaElement => host!.querySelector('textarea')!;

/** Dispatch the events a browser fires for typing `data` at the current selection. */
function typeInto(el: HTMLTextAreaElement, data: string): void {
  const start = el.selectionStart;
  const end = el.selectionEnd;
  act(() => {
    el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
    el.value = el.value.slice(0, start) + data + el.value.slice(end);
    el.setSelectionRange(start + data.length, start + data.length);
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data, bubbles: true }));
  });
}

describe('<Editor> in jsdom', () => {
  it('turns native typing into CRDT ops (beforeinput + input)', () => {
    const { client, Wrapper } = harness();
    mount(createElement(Wrapper));
    typeInto(textarea(), 'h');
    typeInto(textarea(), 'i');
    expect(client.doc.text()).toBe('hi');
    expect(client.pendingOps()).toHaveLength(2);
    expect(textarea().value).toBe('hi');
  });

  it('writes a remote change into the DOM and keeps the local caret on its element', () => {
    const { client, Wrapper } = harness();
    mount(createElement(Wrapper));
    typeInto(textarea(), 'hello');
    const remote = new Doc('R');
    remote.applyAll(client.doc.opsSince({})!);
    textarea().focus();
    textarea().setSelectionRange(3, 3);

    act(() => client.wrapRemote(() => void client.doc.applyAll(remote.insertText(0, 'XY'))));
    expect(textarea().value).toBe('XYhello');
    expect(textarea().selectionStart).toBe(5); // still after "hel"
    expect(textarea().selectionEnd).toBe(5);

    act(() => client.wrapRemote(() => void client.doc.applyAll(remote.insertText(7, '!'))));
    expect(textarea().value).toBe('XYhello!');
    expect(textarea().selectionStart).toBe(5); // insert after the caret leaves it
  });

  it('caret when the character under it is deleted remotely', () => {
    const { client, Wrapper } = harness();
    mount(createElement(Wrapper));
    typeInto(textarea(), 'abcde');
    const remote = new Doc('R');
    remote.applyAll(client.doc.opsSince({})!);
    textarea().setSelectionRange(3, 3);
    act(() => client.wrapRemote(() => void client.doc.applyAll(remote.deleteRange(2, 1))));
    expect(textarea().value).toBe('abde');
    expect(textarea().selectionStart).toBe(2);
  });

  it('cancels undo/redo beforeinput events', () => {
    const { Wrapper } = harness();
    mount(createElement(Wrapper));
    const ev = new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true });
    act(() => void textarea().dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    const normal = new InputEvent('beforeinput', { inputType: 'insertText', data: 'x', bubbles: true, cancelable: true });
    act(() => void textarea().dispatchEvent(normal));
    expect(normal.defaultPrevented).toBe(false);
  });

  it('IME: composition events defer the edit until compositionend', () => {
    const { client, Wrapper } = harness();
    mount(createElement(Wrapper));
    const el = textarea();
    act(() => void el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    act(() => {
      el.value = 'に';
      el.setSelectionRange(1, 1);
      el.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data: 'に', bubbles: true }));
    });
    expect(client.doc.text()).toBe('');
    act(() => {
      el.value = '日本';
      el.setSelectionRange(2, 2);
      el.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
    });
    expect(client.doc.text()).toBe('日本');
  });

  it('unmount removes the native listeners and detaches the view', () => {
    const { client, Wrapper } = harness();
    mount(createElement(Wrapper));
    const el = textarea();
    act(() => root!.unmount());
    root = createRoot(host!);
    el.value = 'zzz';
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'z', bubbles: true }));
    expect(client.doc.text()).toBe('');
  });
});

describe('useCollab', () => {
  function Probe({ onValue, socketFactory: sf }: { onValue: (c: Collab) => void; socketFactory: ReturnType<typeof socketFactory> }): ReturnType<typeof createElement> {
    const collab = useCollab({ docId: 'probe', name: 'P', url: 'ws://t/ws', createSocket: sf.create });
    onValue(collab);
    return createElement(Editor, { controller: collab.controller, view: collab.view });
  }

  it('connects once, even under StrictMode, and closes the socket on unmount', async () => {
    const sf = socketFactory();
    let latest: Collab | null = null;
    mount(createElement(StrictMode, null, createElement(Probe, { onValue: (c: Collab) => (latest = c), socketFactory: sf })));
    await act(async () => void (await Promise.resolve()));
    expect(sf.sockets).toHaveLength(1); // StrictMode's double-effect did not leak a second socket
    const s: FakeSocket = sf.last();
    act(() => {
      s.accept();
      s.deliver({ type: 'ack', site: latest!.client.site, seq: 0 });
    });
    expect(latest!.status.status).toBe('online');
    act(() => root!.unmount());
    expect(s.readyState).toBe(3);
  });

  it('exposes the offline toggle and unsynced count', async () => {
    const sf = socketFactory();
    let latest: Collab | null = null;
    mount(createElement(Probe, { onValue: (c: Collab) => (latest = c), socketFactory: sf }));
    await act(async () => void (await Promise.resolve()));
    act(() => {
      sf.last().accept();
      sf.last().deliver({ type: 'ack', site: latest!.client.site, seq: 0 });
    });
    act(() => latest!.goOffline());
    expect(latest!.status.status).toBe('offline');
    typeInto(textarea(), 'ab');
    expect(latest!.status.unacked).toBe(2);
  });

  async function mountProbe() {
    const sf = socketFactory();
    let latest: Collab | null = null;
    mount(createElement(Probe, { onValue: (c: Collab) => (latest = c), socketFactory: sf }));
    await act(async () => void (await Promise.resolve()));
    act(() => {
      sf.last().accept();
      sf.last().deliver({ type: 'ack', site: latest!.client.site, seq: 0 });
    });
    return { sf, collab: () => latest! };
  }

  /** Fire `beforeunload` the way a browser does and report whether the page asked to stay. */
  function unloadPrompts(): boolean {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  }

  it('beforeunload asks the user to stay while edits are unsynced, and not otherwise', async () => {
    const { sf, collab } = await mountProbe();
    expect(unloadPrompts()).toBe(false); // nothing to lose
    act(() => collab().goOffline());
    typeInto(textarea(), 'ab');
    expect(collab().status.unacked).toBe(2);
    expect(unloadPrompts()).toBe(true); // a reload would drop these (new site id)
    act(() => collab().goOnline());
    act(() => {
      sf.last().accept();
      sf.last().deliver({ type: 'ack', site: collab().client.site, seq: 0 });
      sf.last().deliver({ type: 'ack', site: collab().client.site, seq: 2 });
    });
    expect(collab().status.unacked).toBe(0);
    expect(unloadPrompts()).toBe(false); // synced again: no prompt
  });

  it('the beforeunload guard is removed on unmount', async () => {
    const { collab } = await mountProbe();
    act(() => collab().goOffline());
    typeInto(textarea(), 'x');
    expect(unloadPrompts()).toBe(true);
    act(() => root!.unmount());
    root = createRoot(host!);
    expect(unloadPrompts()).toBe(false);
  });

  it('the window online/offline events reach the client, and never override the manual toggle', async () => {
    const { sf, collab } = await mountProbe();
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
    act(() => collab().goOffline());
    act(() => void window.dispatchEvent(new Event('online')));
    act(() => void window.dispatchEvent(new Event('offline')));
    act(() => void window.dispatchEvent(new Event('online')));
    expect(sf.sockets).toHaveLength(1); // the user's choice stands
    expect(collab().status.status).toBe('offline');

    act(() => collab().goOnline());
    expect(sf.sockets).toHaveLength(2);
    act(() => sf.last().drop(1006)); // a network failure; the next backoff timer is real, so use the event instead
    act(() => void window.dispatchEvent(new Event('online')));
    expect(sf.sockets).toHaveLength(3); // the hint is honoured when the user wants to be online
  });

  it('the window listeners are removed on unmount', async () => {
    const { sf } = await mountProbe();
    act(() => root!.unmount());
    root = createRoot(host!);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(sf.sockets).toHaveLength(1);
  });
});

/**
 * REGRESSION: "after each typed character the caret jumps back to where typing started".
 * These mount the app's real wiring (useCollab -> <Editor>, which re-renders on EVERY client change, local
 * or remote) and type several characters in a row. Earlier tests typed one burst, or never had a
 * non-null `view.selection` (set by any remote mutation, including the initial sync of a non-empty doc).
 */
describe('caret while typing (real useCollab + <Editor> layout effect)', () => {
  function Probe({ onValue, sf }: { onValue: (c: Collab) => void; sf: ReturnType<typeof socketFactory> }): ReturnType<typeof createElement> {
    const collab = useCollab({ docId: 'caret', name: 'A', url: 'ws://t/ws', createSocket: sf.create });
    onValue(collab);
    return createElement(Editor, { controller: collab.controller, view: collab.view });
  }

  /** Mount, connect, and let the server's `sync` deliver `initial` (authored by a remote site). */
  async function open(initial: string) {
    const sf = socketFactory();
    let latest: Collab | null = null;
    mount(createElement(Probe, { onValue: (c: Collab) => (latest = c), sf }));
    await act(async () => void (await Promise.resolve()));
    const remote = new Doc('R');
    const ops = initial ? remote.insertText(0, initial) : [];
    act(() => {
      sf.last().accept();
      sf.last().deliver({ type: 'sync', ops, stateVector: remote.stateVector() });
      sf.last().deliver({ type: 'ack', site: latest!.client.site, seq: 0 });
    });
    const remoteInsert = (index: number, text: string): void =>
      act(() => sf.last().deliver({ type: 'op', from: 'R', ops: remote.insertText(index, text) }));
    return { collab: () => latest!, remote, remoteInsert };
  }

  const caretAt = (n: number): void => expect([textarea().selectionStart, textarea().selectionEnd]).toEqual([n, n]);

  /** Type `s` one character at a time, asserting the caret after EVERY keystroke. */
  function typeSeq(s: string, startCaret: number): void {
    const value = textarea().value;
    let i = 0;
    for (const ch of s) {
      typeInto(textarea(), ch);
      i += ch.length;
      caretAt(startCaret + i);
      expect(textarea().value).toBe(value.slice(0, startCaret) + s.slice(0, i) + value.slice(startCaret));
    }
  }

  it('1 peer, empty document: several characters in a row', async () => {
    await open('');
    textarea().focus();
    typeSeq('hello', 0);
  });

  it('1 peer, document loaded from the server: several characters at the end', async () => {
    const { collab } = await open('abc');
    textarea().focus();
    textarea().setSelectionRange(3, 3);
    typeSeq('xyz', 3);
    expect(collab().client.doc.text()).toBe('abcxyz');
  });

  it('typing in the middle keeps the caret after each character', async () => {
    const { collab } = await open('abcdef');
    textarea().focus();
    textarea().setSelectionRange(3, 3);
    typeSeq('123', 3);
    expect(collab().client.doc.text()).toBe('abc123def');
  });

  it('End, then typing, appends at the end', async () => {
    const { collab } = await open('abcdef');
    textarea().focus();
    textarea().setSelectionRange(2, 2);
    typeSeq('1', 2);
    textarea().setSelectionRange(textarea().value.length, textarea().value.length); // End
    const len = textarea().value.length;
    typeSeq('XYZ', len);
    expect(collab().client.doc.text()).toBe('ab1cdefXYZ');
  });

  it('2 peers: a remote insert BEFORE the caret shifts it, and later typing is not rewound', async () => {
    const { collab, remoteInsert } = await open('abcdef');
    textarea().focus();
    textarea().setSelectionRange(3, 3);
    typeSeq('1', 3); // abc1def, caret 4
    remoteInsert(0, 'RR'); // RRabc1def: the caret follows its element
    caretAt(6);
    typeSeq('234', 6);
    expect(collab().client.doc.text()).toBe('RRabc1234def');
  });

  it('2 peers: a remote insert AFTER the caret leaves it, and later typing is not rewound', async () => {
    const { collab, remoteInsert } = await open('abcdef');
    textarea().focus();
    textarea().setSelectionRange(3, 3);
    typeSeq('1', 3); // abc1def, caret 4
    remoteInsert(6, '!'); // the remote replica never saw "1": its end of text is 6 -> abc1def!
    caretAt(4);
    typeSeq('234', 4);
    expect(collab().client.doc.text()).toBe('abc1234def!');
  });

  it('2 peers: a remote edit between two keystrokes does not pull the caret back to an older position', async () => {
    const { remoteInsert } = await open('abc');
    textarea().focus();
    textarea().setSelectionRange(3, 3);
    typeSeq('xy', 3); // abcxy, caret 5
    remoteInsert(0, 'R');
    caretAt(6);
    typeInto(textarea(), 'z');
    caretAt(7);
    remoteInsert(0, 'S');
    caretAt(8);
    typeInto(textarea(), 'w');
    caretAt(9);
    expect(textarea().value).toBe('SRabcxyzw');
  });
});

describe('routing', () => {
  it('parses /doc/:id and rejects everything else', () => {
    expect(parseDocPath('/doc/abc-123_X')).toBe('abc-123_X');
    expect(parseDocPath('/doc/abc/')).toBe('abc');
    for (const bad of ['/', '/doc', '/doc/', '/doc/a b', '/doc/a/b', '/other/x', '/doc/' + 'a'.repeat(65)]) expect(parseDocPath(bad)).toBeNull();
  });
});

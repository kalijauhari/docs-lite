/**
 * EditorController behaviour with a simulated textarea (real binding, real CollabClient, fake socket):
 * IME composition, undo/redo policy, normalization, caret preservation, remote changes.
 */
import { describe, expect, it } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import { CollabClient } from '../src/collab.js';
import { EditorController } from '../src/controller.js';
import { ManualTimers, socketFactory } from './fakes.js';
import { SimTextarea } from './sim.js';

function editor(site = 'A') {
  const timers = new ManualTimers();
  const f = socketFactory();
  const client = new CollabClient({ url: 'ws://t', docId: 'd', site, name: site, createSocket: f.create, timers, autoConnect: false });
  const ctrl = new EditorController(client);
  const ta = new SimTextarea(ctrl);
  /** Deliver a remote author's ops through the client, exactly as the socket would. */
  const remote = new Doc('R');
  const receive = (ops: ReturnType<Doc['insertText']> | ReturnType<Doc['deleteRange']>) => client.wrapRemote(() => void client.doc.applyAll(ops));
  return { client, ctrl, ta, remote, receive, timers };
}

describe('typing and the view', () => {
  it('local typing goes into the doc and the outbox; the DOM value is not rewritten', () => {
    const { client, ta, ctrl } = editor();
    const revBefore = ctrl.getState().rev;
    ta.type('h');
    ta.type('i');
    expect(client.doc.text()).toBe('hi');
    expect(ta.value).toBe('hi');
    expect(client.pendingOps()).toHaveLength(2);
    expect(ctrl.getState().rev).toBe(revBefore); // nothing pushed into the DOM: no caret jump while typing
  });

  it('typing in the middle, deleting and replacing a selection', () => {
    const { client, ta } = editor();
    ta.type('hello world');
    ta.select(5);
    ta.type(',');
    expect(client.doc.text()).toBe('hello, world');
    ta.selectCp(7, 12);
    ta.type('there');
    expect(client.doc.text()).toBe('hello, there');
    ta.select(5);
    ta.deleteForward();
    expect(client.doc.text()).toBe('hello there');
    ta.select(5);
    ta.backspace();
    expect(client.doc.text()).toBe('hell there');
    expect(ta.value).toBe(client.doc.text());
  });

  it('REPEATED TEXT: typing "a" in the middle of "aa" inserts at the caret', () => {
    const { client, ta } = editor();
    ta.type('aa');
    ta.select(1);
    const before = client.doc.idAtIndex(1); // the second 'a'
    ta.type('a');
    expect(client.doc.text()).toBe('aaa');
    expect(client.doc.idAtIndex(2)).toEqual(before); // original 2nd 'a' is now last; the new one was inserted in the middle
  });

  it('emoji: typing, caret math and backspace over an astral char', () => {
    const { client, ta } = editor();
    ta.type('a😀b');
    expect(client.doc.length).toBe(3);
    ta.select(3); // between 😀 and b (UTF-16 offset 3)
    ta.backspace();
    expect(client.doc.text()).toBe('ab');
    expect(client.doc.length).toBe(2);
  });

  it('enter inserts a newline', () => {
    const { client, ta } = editor();
    ta.type('ab');
    ta.select(1);
    ta.enter();
    expect(client.doc.text()).toBe('a\nb');
  });

  it('cut removes the selection', () => {
    const { client, ta } = editor();
    ta.type('abcdef');
    ta.select(1, 4);
    ta.cut();
    expect(client.doc.text()).toBe('aef');
  });
});

describe('paste, normalization, sanitizing', () => {
  it('paste with and without beforeinput data (data=null falls back to the diff)', () => {
    const { client, ta } = editor();
    ta.paste('abc');
    ta.select(1);
    ta.paste('XY', false);
    expect(client.doc.text()).toBe('aXYbc');
    expect(ta.value).toBe('aXYbc');
  });

  it('CRLF in a paste is normalized to LF and the textarea is corrected', () => {
    const { client, ta } = editor();
    ta.paste('a\r\nb\r\nc');
    expect(client.doc.text()).toBe('a\nb\nc');
    expect(ta.value).toBe('a\nb\nc'); // DOM corrected to the document text
    expect(ta.sel).toEqual({ start: 5, end: 5, direction: 'none' }); // caret still at the end of the pasted text
  });

  it('pasted lone surrogates become U+FFFD; nothing throws; DOM matches doc', () => {
    const { client, ta } = editor();
    expect(() => ta.paste('x\ud83dy\ude00z')).not.toThrow();
    expect(client.doc.text()).toBe('x\uFFFDy\uFFFDz');
    expect(ta.value).toBe(client.doc.text());
  });

  it('a raw change with no beforeinput (drag-drop, extensions) goes through the diff fallback', () => {
    const { client, ta } = editor();
    ta.type('hello');
    ta.rawSet('he--llo', 4);
    expect(client.doc.text()).toBe('he--llo');
  });
});

describe('undo / redo are disabled (design decision (a))', () => {
  it('cancels historyUndo and historyRedo before they can desync the DOM', () => {
    const { client, ta, ctrl } = editor();
    ta.type('abc');
    expect(ta.historyUndo()).toBe(true);
    expect(ctrl.beforeInput({ inputType: 'historyRedo', data: null, selection: ta.sel })).toBe(true);
    expect(client.doc.text()).toBe('abc');
    expect(ta.cancelled).toBe(1);
  });
});

describe('IME composition', () => {
  it('ignores interim composition text and applies the NET change once at compositionend', () => {
    const { client, ta } = editor();
    ta.type('ab');
    ta.select(1);
    ta.compositionStart();
    const opsBefore = client.pendingOps().length;
    ta.compose('k');
    ta.compose('ka');
    ta.compose('か');
    expect(client.doc.text()).toBe('ab'); // nothing leaked into the CRDT mid-composition
    expect(client.pendingOps()).toHaveLength(opsBefore);
    ta.compositionEnd();
    expect(client.doc.text()).toBe('aかb');
    expect(client.pendingOps()).toHaveLength(opsBefore + 1); // exactly one op for the committed character
  });

  it('holds remote changes during composition, then applies them after the composition commits', () => {
    const { client, ta, remote, receive } = editor();
    ta.type('ab');
    const base = new Doc('R');
    base.applyAll(client.doc.opsSince({})!);
    ta.select(2);
    ta.compositionStart();
    ta.compose('x');
    client.pauseRemote(); // CollabClient already paused by compositionStart; idempotent
    const ops = base.insertText(0, 'R:');
    // arrive via the socket path (held while paused)
    (client as unknown as { applyRemote(m: () => void): void }).applyRemote(() => void client.doc.applyAll(ops));
    expect(client.doc.text()).toBe('ab');
    expect(ta.value).toBe('abx');
    ta.compositionEnd();
    expect(client.doc.text()).toBe('R:abx');
    expect(ta.value).toBe('R:abx');
    void remote;
    void receive;
  });
});

describe('remote changes and caret preservation', () => {
  function withText(text: string) {
    const e = editor();
    e.ta.type(text);
    e.remote.applyAll(e.client.doc.opsSince({})!);
    return e;
  }

  it('a remote insert BEFORE the caret shifts the caret and the textarea', () => {
    const { ta, remote, receive } = withText('hello');
    ta.select(3);
    receive(remote.insertText(0, 'XY'));
    expect(ta.value).toBe('XYhello');
    expect(ta.sel).toEqual({ start: 5, end: 5, direction: 'none' });
  });

  it('a remote insert AFTER the caret leaves it alone', () => {
    const { ta, remote, receive } = withText('hello');
    ta.select(2);
    receive(remote.insertText(5, '!!'));
    expect(ta.value).toBe('hello!!');
    expect(ta.sel.start).toBe(2);
  });

  it('a remote delete of the character under the caret moves it to the surviving predecessor', () => {
    const { ta, remote, receive } = withText('abcde');
    ta.select(3); // after 'c'
    receive(remote.deleteRange(2, 1));
    expect(ta.value).toBe('abde');
    expect(ta.sel.start).toBe(2);
  });

  it('preserves a backward selection across a remote edit', () => {
    const { ta, remote, receive } = withText('abcdef');
    ta.select(1, 5, 'backward');
    receive(remote.insertText(0, '>>'));
    expect(ta.sel).toEqual({ start: 3, end: 7, direction: 'backward' });
  });

  it('emoji before the caret: caret offset stays correct in UTF-16 units', () => {
    const { ta, remote, receive } = withText('😀😀x');
    ta.select(4); // after both emoji
    receive(remote.insertText(0, 'a'));
    expect(ta.value).toBe('a😀😀x');
    expect(ta.sel.start).toBe(5);
  });

  it('a no-op remote delivery (duplicates) does not touch the view', () => {
    const { ta, ctrl, remote, receive } = withText('abc');
    const ops = remote.insertText(3, 'd');
    receive(ops);
    const rev = ctrl.getState().rev;
    ta.select(1);
    receive(ops);
    expect(ctrl.getState().rev).toBe(rev);
    expect(ta.sel.start).toBe(1);
  });

  it('typing continues to work after a remote edit rewrote the value', () => {
    const { client, ta, remote, receive } = withText('ab');
    ta.select(2);
    receive(remote.insertText(0, 'R'));
    ta.type('!');
    expect(client.doc.text()).toBe('Rab!');
    expect(ta.value).toBe('Rab!');
  });
});

/**
 * REGRESSION: the caret jumped back after every keystroke once any remote change had been applied.
 * SimTextarea now re-runs its "layout effect" on every client notification (local edits included), gated on
 * the same deps as React, so a stale `view.selection` is re-applied exactly like in the browser.
 */
describe('caret while typing, after a remote change (regression)', () => {
  /** An editor whose document was loaded from a remote author, with the textarea showing it. */
  function loaded(text: string) {
    const e = editor();
    e.receive(e.remote.insertText(0, text));
    return e;
  }
  const caret = (ta: SimTextarea): [number, number] => [ta.sel.start, ta.sel.end];

  /** Type one character at a time, asserting the caret after EVERY keystroke. */
  function typeSeq(ta: SimTextarea, s: string, from: number): void {
    let n = 0;
    for (const ch of s) {
      ta.type(ch);
      n += ch.length;
      expect(caret(ta)).toEqual([from + n, from + n]);
    }
  }

  it('several characters in a row at the end', () => {
    const { ta, client } = loaded('abc');
    ta.end();
    typeSeq(ta, 'xyz', 3);
    expect(client.doc.text()).toBe('abcxyz');
  });

  it('several characters in the middle', () => {
    const { ta, client } = loaded('abcdef');
    ta.select(3);
    typeSeq(ta, '123', 3);
    expect(client.doc.text()).toBe('abc123def');
  });

  it('End, then typing', () => {
    const { ta, client } = loaded('abcdef');
    ta.select(2);
    typeSeq(ta, '1', 2);
    ta.end();
    typeSeq(ta, 'XYZ', 7);
    expect(client.doc.text()).toBe('ab1cdefXYZ');
  });

  it('a remote insert before the caret shifts it; later typing is not rewound', () => {
    const { ta, client, receive, remote } = loaded('abcdef');
    ta.select(3);
    typeSeq(ta, '1', 3);
    receive(remote.insertText(0, 'RR'));
    expect(caret(ta)).toEqual([6, 6]);
    typeSeq(ta, '234', 6);
    expect(client.doc.text()).toBe('RRabc1234def');
  });

  it('a remote insert after the caret leaves it; later typing is not rewound', () => {
    const { ta, client, receive, remote } = loaded('abcdef');
    ta.select(3);
    typeSeq(ta, '1', 3);
    receive(remote.insertText(6, '!'));
    expect(caret(ta)).toEqual([4, 4]);
    typeSeq(ta, '234', 4);
    expect(client.doc.text()).toBe('abc1234def!');
  });

  it('a remote edit between keystrokes never pulls the caret back to an older position', () => {
    const { ta, receive, remote } = loaded('abc');
    ta.end();
    typeSeq(ta, 'xy', 3);
    receive(remote.insertText(0, 'R'));
    expect(caret(ta)).toEqual([6, 6]);
    ta.type('z');
    expect(caret(ta)).toEqual([7, 7]);
    receive(remote.insertText(0, 'S'));
    ta.type('w');
    expect(caret(ta)).toEqual([9, 9]);
    expect(ta.value).toBe('SRabcxyzw');
  });

  it('a local edit leaves no stale selection behind in the view', () => {
    const { ta, ctrl, receive, remote } = loaded('abc');
    receive(remote.insertText(0, 'R')); // publishes a selection
    expect(ctrl.getState().selection).not.toBeNull();
    ta.end();
    ta.type('x');
    expect(ctrl.getState().selection).toBeNull();
    expect(ctrl.getState().text).toBe('Rabcx');
  });
});

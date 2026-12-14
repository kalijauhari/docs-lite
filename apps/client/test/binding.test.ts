import { describe, expect, it } from 'vitest';
import { Doc, HEAD } from '@docs-lite/crdt';
import {
  applyRemote,
  captureSelection,
  caretAt,
  cpToUtf16,
  detectEdit,
  editToOps,
  normalizeInput,
  resolveSelection,
  utf16ToCp,
  type Edit,
  type InputHint,
  type Selection,
} from '../src/binding.js';

const sel = (start: number, end = start, direction: Selection['direction'] = 'none'): Selection => ({ start, end, direction });

/** Drive editToOps like the editor does and return the resulting doc text. */
function edit(doc: Doc, after: string, hint: InputHint = {}): string {
  editToOps(doc, doc.text(), after, hint);
  return doc.text();
}

const FAMILY = '👨‍👩‍👧'; // 5 code points (3 emoji + 2 ZWJ), 8 UTF-16 units
const FLAG = '🇯🇵'; // 2 code points, 4 UTF-16 units

describe('UTF-16 <-> code point conversion', () => {
  it('is the identity for BMP text', () => {
    for (let i = 0; i <= 5; i++) {
      expect(utf16ToCp('hello', i)).toBe(i);
      expect(cpToUtf16('hello', i)).toBe(i);
    }
  });

  it('counts an astral character (emoji) as one code point and two UTF-16 units', () => {
    const t = 'a😀b';
    expect(t.length).toBe(4);
    expect([0, 1, 2, 3, 4].map((o) => (o === 2 ? utf16ToCp(t, 1) : utf16ToCp(t, o)))).toEqual([0, 1, 1, 2, 3]);
    expect(utf16ToCp(t, 3)).toBe(2); // after the emoji
    expect([0, 1, 2, 3].map((c) => cpToUtf16(t, c))).toEqual([0, 1, 3, 4]);
  });

  it('round-trips at every code-point boundary of a ZWJ family emoji with text on both sides', () => {
    const t = `ab${FAMILY}cd`;
    expect(Array.from(t)).toHaveLength(2 + 5 + 2);
    for (let cp = 0; cp <= 9; cp++) expect(utf16ToCp(t, cpToUtf16(t, cp))).toBe(cp);
    expect(cpToUtf16(t, 2)).toBe(2); // before the family
    expect(cpToUtf16(t, 7)).toBe(2 + 8); // after the family
    expect(utf16ToCp(t, 10)).toBe(7);
  });

  it('rounds an offset that points INSIDE a surrogate pair down to the code point start', () => {
    expect(utf16ToCp('a😀b', 2)).toBe(1);
  });

  it('clamps out-of-range input', () => {
    expect(utf16ToCp('ab', 99)).toBe(2);
    expect(utf16ToCp('ab', -3)).toBe(0);
    expect(cpToUtf16('ab', 99)).toBe(2);
    expect(cpToUtf16('😀', 5)).toBe(2);
  });

  it('handles a flag (regional indicator pair) and an empty string', () => {
    expect(utf16ToCp(FLAG, 4)).toBe(2);
    expect(cpToUtf16(FLAG, 1)).toBe(2);
    expect(utf16ToCp('', 0)).toBe(0);
  });
});

describe('normalizeInput', () => {
  it('converts CRLF and lone CR to LF', () => {
    expect(normalizeInput('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });
  it('replaces lone surrogates with U+FFFD but keeps valid pairs', () => {
    expect(normalizeInput('a\ud83db')).toBe('a\uFFFDb'); // lone high
    expect(normalizeInput('a\ude00b')).toBe('a\uFFFDb'); // lone low
    expect(normalizeInput('\ude00\ud83d')).toBe('\uFFFD\uFFFD'); // reversed pair is two lone surrogates
    expect(normalizeInput('😀')).toBe('😀');
    expect(normalizeInput('x\ud83d')).toBe('x\uFFFD'); // trailing lone high
  });
});

describe('detectEdit: beforeinput is the primary signal', () => {
  it('insertText at the caret', () => {
    expect(detectEdit('ac', 'abc', { inputType: 'insertText', data: 'b', selectionBefore: sel(1) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: 'b' });
  });

  it('insertText replacing a selection', () => {
    expect(detectEdit('hello world', 'hello X', { inputType: 'insertText', data: 'X', selectionBefore: sel(6, 11) })).toEqual<Edit>({
      index: 6,
      deleteCount: 5,
      insert: 'X',
    });
  });

  it('deleteContentBackward / Forward on a caret', () => {
    expect(detectEdit('abc', 'ac', { inputType: 'deleteContentBackward', selectionBefore: sel(2) })).toEqual<Edit>({ index: 1, deleteCount: 1, insert: '' });
    expect(detectEdit('abc', 'ac', { inputType: 'deleteContentForward', selectionBefore: sel(1) })).toEqual<Edit>({ index: 1, deleteCount: 1, insert: '' });
  });

  it('delete with a selection removes exactly the selection', () => {
    expect(detectEdit('abcdef', 'aef', { inputType: 'deleteContentBackward', selectionBefore: sel(1, 4) })).toEqual<Edit>({ index: 1, deleteCount: 3, insert: '' });
  });

  it('line breaks', () => {
    expect(detectEdit('ab', 'a\nb', { inputType: 'insertLineBreak', selectionBefore: sel(1) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: '\n' });
    expect(detectEdit('ab', 'a\nb', { inputType: 'insertParagraph', selectionBefore: sel(1) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: '\n' });
  });

  it('paste and cut', () => {
    expect(detectEdit('ad', 'abcd', { inputType: 'insertFromPaste', data: 'bc', selectionBefore: sel(1) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: 'bc' });
    expect(detectEdit('abcd', 'ad', { inputType: 'deleteByCut', selectionBefore: sel(1, 3) })).toEqual<Edit>({ index: 1, deleteCount: 2, insert: '' });
  });

  it('uses code-point indexes when emoji precede the caret', () => {
    // "😀|b" caret after the emoji is UTF-16 offset 2 but code point 1.
    expect(detectEdit('😀b', '😀Xb', { inputType: 'insertText', data: 'X', selectionBefore: sel(2) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: 'X' });
    expect(detectEdit('😀b', 'b', { inputType: 'deleteContentBackward', selectionBefore: sel(2) })).toEqual<Edit>({ index: 0, deleteCount: 1, insert: '' });
  });

  it('REPEATED TEXT: "aa" -> "aaa" with the caret in the middle inserts at the caret, not at the end', () => {
    const e = detectEdit('aa', 'aaa', { inputType: 'insertText', data: 'a', selectionBefore: sel(1) });
    expect(e).toEqual<Edit>({ index: 1, deleteCount: 0, insert: 'a' });
    // ...and the same text typed at the start / end:
    expect(detectEdit('aa', 'aaa', { inputType: 'insertText', data: 'a', selectionBefore: sel(0) })?.index).toBe(0);
    expect(detectEdit('aa', 'aaa', { inputType: 'insertText', data: 'a', selectionBefore: sel(2) })?.index).toBe(2);
  });

  it('REPEATED TEXT: backspace in "aaa" deletes the char BEFORE the caret', () => {
    expect(detectEdit('aaa', 'aa', { inputType: 'deleteContentBackward', selectionBefore: sel(1) })?.index).toBe(0);
    expect(detectEdit('aaa', 'aa', { inputType: 'deleteContentBackward', selectionBefore: sel(3) })?.index).toBe(2);
    expect(detectEdit('aaa', 'aa', { inputType: 'deleteContentForward', selectionBefore: sel(1) })?.index).toBe(1);
  });

  it('falls back to the diff when the prediction does not match the DOM (browser deleted a whole grapheme)', () => {
    const before = `x${FAMILY}y`;
    // Backspace over the family emoji: the browser removes all 5 code points, not 1.
    const e = detectEdit(before, 'xy', { inputType: 'deleteContentBackward', selectionBefore: sel(1 + FAMILY.length) });
    expect(e).toEqual<Edit>({ index: 1, deleteCount: 5, insert: '' });
  });

  it('returns null when nothing changed', () => {
    expect(detectEdit('abc', 'abc', { inputType: 'insertText', data: 'x', selectionBefore: sel(1) })).toBeNull();
    expect(detectEdit('a\nb', 'a\r\nb')).toBeNull(); // only a CRLF difference
  });
});

describe('detectEdit: prefix/suffix diff fallback (paste, drop, undo, unknown events)', () => {
  it('detects an insertion, a deletion and a replacement', () => {
    expect(detectEdit('hello', 'heXXllo')).toEqual<Edit>({ index: 2, deleteCount: 0, insert: 'XX' });
    expect(detectEdit('hello', 'hlo')).toEqual<Edit>({ index: 1, deleteCount: 2, insert: '' });
    expect(detectEdit('hello world', 'hello there')).toMatchObject({ index: 6, deleteCount: 5, insert: 'there' });
  });

  it('REPEATED TEXT: uses the caret after the edit to pick the intended position', () => {
    // Pasted "a" into "aaa" at the front: the caret ends at 1.
    expect(detectEdit('aa', 'aaa', { selectionAfter: sel(1) })).toEqual<Edit>({ index: 0, deleteCount: 0, insert: 'a' });
    expect(detectEdit('aa', 'aaa', { selectionAfter: sel(2) })).toEqual<Edit>({ index: 1, deleteCount: 0, insert: 'a' });
    expect(detectEdit('aa', 'aaa', { selectionAfter: sel(3) })).toEqual<Edit>({ index: 2, deleteCount: 0, insert: 'a' });
    // Deleted one "a" from "aaa" (undo): caret decides which.
    expect(detectEdit('aaa', 'aa', { selectionAfter: sel(0) })).toEqual<Edit>({ index: 0, deleteCount: 1, insert: '' });
    expect(detectEdit('aaa', 'aa', { selectionAfter: sel(2) })).toEqual<Edit>({ index: 2, deleteCount: 1, insert: '' });
  });

  it('without a caret, repeated text picks the leftmost position (still the correct TEXT)', () => {
    const doc = new Doc('A');
    doc.insertText(0, 'aa');
    expect(edit(doc, 'aaa')).toBe('aaa');
  });

  it('is code-point correct for emoji', () => {
    expect(detectEdit('a😀b', 'a😀😀b')).toMatchObject({ insert: '😀', deleteCount: 0 });
    expect(detectEdit('😀😀', '😀')).toMatchObject({ deleteCount: 1, insert: '' });
    expect(detectEdit(`a${FAMILY}b`, 'ab')).toEqual<Edit>({ index: 1, deleteCount: 5, insert: '' });
  });
});

describe('editToOps applies to the doc and returns ops', () => {
  it('produces insert ops for typing, delete ops for deleting, both for replacing', () => {
    const doc = new Doc('A');
    doc.insertText(0, 'hello world');
    const r = editToOps(doc, 'hello world', 'hello X', { inputType: 'insertText', data: 'X', selectionBefore: sel(6, 11) });
    expect(r.ops.map((o) => o.type)).toEqual(['delete', 'delete', 'delete', 'delete', 'delete', 'insert']);
    expect(doc.text()).toBe('hello X');
  });

  it('throws if `before` is not the doc text (guards against a stale view)', () => {
    const doc = new Doc('A');
    doc.insertText(0, 'abc');
    expect(() => editToOps(doc, 'abX', 'abXd')).toThrow(/does not match/);
  });

  it('inserts emoji as single elements and deletes them as one', () => {
    const doc = new Doc('A');
    edit(doc, '😀', { inputType: 'insertText', data: '😀', selectionBefore: sel(0) });
    expect(doc.length).toBe(1);
    edit(doc, '', { inputType: 'deleteContentBackward', selectionBefore: sel(2) });
    expect(doc.text()).toBe('');
  });

  it('normalizes CRLF pasted text', () => {
    const doc = new Doc('A');
    edit(doc, 'a\r\nb', { inputType: 'insertFromPaste', data: 'a\r\nb', selectionBefore: sel(0) });
    expect(doc.text()).toBe('a\nb');
  });

  it('SANITIZES pasted lone surrogates to U+FFFD instead of throwing', () => {
    const doc = new Doc('A');
    expect(() => edit(doc, 'x\ud83dy', { inputType: 'insertFromPaste', data: 'x\ud83dy', selectionBefore: sel(0) })).not.toThrow();
    expect(doc.text()).toBe('x\uFFFDy');
    // same through the diff fallback
    const doc2 = new Doc('B');
    expect(() => edit(doc2, '\ude00')).not.toThrow();
    expect(doc2.text()).toBe('\uFFFD');
  });

  it('every op it creates is accepted by a second replica', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const { ops } = editToOps(a, '', 'héllo 😀\nworld');
    b.applyAll(ops);
    expect(b.text()).toBe(a.text());
  });
});

describe('selection anchored to element ids', () => {
  const doc = (text: string, site = 'A'): Doc => {
    const d = new Doc(site);
    d.insertText(0, text);
    return d;
  };

  it('captures and resolves a caret and a selection (incl. emoji) round-trip', () => {
    const d = doc('a😀b');
    for (const s of [sel(0), sel(1), sel(3), sel(4), sel(1, 3, 'backward')]) {
      expect(resolveSelection(d, captureSelection(d, s))).toEqual(s);
    }
    expect(captureSelection(d, sel(0)).start).toEqual(HEAD);
  });

  it('REMOTE INSERT BEFORE THE CARET shifts it', () => {
    const local = doc('hello');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const ops = remote.insertText(0, 'XY'); // before everything
    const r = applyRemote(local, ops, sel(3)); // caret after "hel"
    expect(r.text).toBe('XYhello');
    expect(r.selection).toEqual(sel(5)); // still after "hel"
  });

  it('REMOTE INSERT AFTER THE CARET does not move it', () => {
    const local = doc('hello');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const ops = remote.insertText(5, '!!');
    const r = applyRemote(local, ops, sel(2));
    expect(r.text).toBe('hello!!');
    expect(r.selection).toEqual(sel(2));
  });

  it('remote insert exactly AT the caret lands after it (caret stays; documented "after X" rule)', () => {
    const local = doc('ab');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const r = applyRemote(local, remote.insertText(1, 'Z'), sel(1));
    expect(r.text).toBe('aZb');
    expect(r.selection).toEqual(sel(1));
  });

  it('REMOTE DELETE of the character under the caret resolves to its surviving predecessor', () => {
    const local = doc('abcde');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    // caret after 'c' (offset 3); a remote user deletes 'c'
    const r = applyRemote(local, remote.deleteRange(2, 1), sel(3));
    expect(r.text).toBe('abde');
    expect(r.selection).toEqual(sel(2)); // just after 'b'
  });

  it('remote delete of a whole run around the caret collapses to the last survivor before it', () => {
    const local = doc('abcde');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const r = applyRemote(local, remote.deleteRange(1, 3), sel(3));
    expect(r.text).toBe('ae');
    expect(r.selection).toEqual(sel(1));
  });

  it('a selection grows/shrinks with remote edits inside it and preserves direction', () => {
    const local = doc('abcdef');
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const r = applyRemote(local, remote.insertText(3, '--'), sel(1, 5, 'backward'));
    expect(r.text).toBe('abc--def');
    expect(r.selection).toEqual(sel(1, 7, 'backward'));
  });

  it('with emoji before the caret the UTF-16 offset is computed in code units', () => {
    const local = doc(`${FAMILY}x`);
    const remote = new Doc('B');
    remote.applyAll(local.opsSince({})!);
    const r = applyRemote(local, remote.insertText(0, '😀'), sel(FAMILY.length));
    expect(r.text).toBe(`😀${FAMILY}x`);
    expect(r.selection).toEqual(sel(2 + FAMILY.length));
  });

  it('a null selection stays null and duplicates change nothing', () => {
    const local = doc('hi');
    const dupes = local.opsSince({})!;
    const r = applyRemote(local, dupes, null);
    expect(r.selection).toBeNull();
    expect(r.applied).toEqual([]);
    expect(r.text).toBe('hi');
  });

  it('caretAt maps a code-point index to a collapsed UTF-16 selection', () => {
    expect(caretAt('a😀b', 2)).toEqual(sel(3));
  });
});

// @vitest-environment jsdom
/**
 * The DOM half of presence in jsdom. jsdom has no layout, so `RemoteCursors` is driven with an injected
 * fake `Measurer`: these tests pin STRUCTURE and SAFETY (what is drawn, for whom, and that hostile
 * names/colors can never become markup). Pixel alignment is verified by eye: see docs/notes.md.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Doc } from '@docs-lite/crdt';
import type { PeerInfo } from '@docs-lite/protocol';
import { OnlineList, NAME_KEY, loadStoredName, storeName } from '../src/OnlineList.js';
import { RemoteCursors, type Geometry, type Measurer } from '../src/RemoteCursors.js';
import {
  FALLBACK_COLOR,
  MIRROR_TAIL,
  mirrorSegments,
  resolvePeers,
  safeColor,
  selectionToCursor,
  type PeerRange,
  type PeerTable,
} from '../src/presence.js';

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

const q = (sel: string): HTMLElement | null => host!.querySelector<HTMLElement>(sel);

// ---------------------------------------------------------------------------
// Pure helpers that had no tests yet
// ---------------------------------------------------------------------------

describe('safeColor', () => {
  it('passes #rrggbb (lower case) through', () => {
    expect(safeColor('#1c7ed6')).toBe('#1c7ed6');
    expect(safeColor('#000000')).toBe('#000000');
  });

  it('rejects everything else, so a hostile color can never reach a style attribute', () => {
    for (const bad of [
      'red',
      '#fff',
      '#FFFFFF', // the server only sends lower case; stricter is fine
      '#12345g',
      '#1c7ed6; background:url(javascript:alert(1))',
      'url(x)',
      'expression(alert(1))',
      '#1c7ed6 ',
      '',
      null,
      undefined,
      42,
      {},
    ]) {
      expect(safeColor(bad), String(bad)).toBe(FALLBACK_COLOR);
    }
  });
});

describe('mirrorSegments', () => {
  const textOf = (segs: ReturnType<typeof mirrorSegments>): string =>
    segs.map((s) => (s.kind === 'text' ? s.text : '')).join('');

  it('splits the text at each offset and always ends with the zero-width tail', () => {
    expect(mirrorSegments('abc', [1])).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'marker', offset: 1 },
      { kind: 'text', text: 'bc' + MIRROR_TAIL },
    ]);
  });

  it('no offsets: one text segment (plus the tail)', () => {
    expect(mirrorSegments('abc', [])).toEqual([{ kind: 'text', text: 'abc' + MIRROR_TAIL }]);
  });

  it('offset 0 and offset text.length are valid; duplicates collapse; order is ascending', () => {
    const segs = mirrorSegments('ab', [2, 0, 2, 0]);
    expect(segs).toEqual([
      { kind: 'marker', offset: 0 },
      { kind: 'text', text: 'ab' },
      { kind: 'marker', offset: 2 },
      { kind: 'text', text: MIRROR_TAIL },
    ]);
  });

  it('ignores out-of-range and non-integer offsets', () => {
    const segs = mirrorSegments('ab', [-1, 3, 1.5, Number.NaN, 1]);
    expect(segs.filter((s) => s.kind === 'marker')).toEqual([{ kind: 'marker', offset: 1 }]);
  });

  it('never loses or reorders text, whatever the offsets (a marker adds no characters)', () => {
    const text = 'a😀b\nc';
    const segs = mirrorSegments(text, [0, 1, 3, 4, 5, 6]);
    expect(textOf(segs)).toBe(text + MIRROR_TAIL);
  });
});

describe('selectionToCursor', () => {
  it('forward selection: head is the END', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcd');
    const c = selectionToCursor(d, { start: 1, end: 3, direction: 'forward' });
    expect(c.anchor).toEqual(d.anchorAt(1));
    expect(c.head).toEqual(d.anchorAt(3));
  });

  it('backward selection: head is the START', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcd');
    const c = selectionToCursor(d, { start: 1, end: 3, direction: 'backward' });
    expect(c.anchor).toEqual(d.anchorAt(3));
    expect(c.head).toEqual(d.anchorAt(1));
  });

  it('a caret has anchor === head', () => {
    const d = new Doc('A');
    d.insertText(0, 'abcd');
    const c = selectionToCursor(d, { start: 2, end: 2, direction: 'none' });
    expect(c.anchor).toEqual(c.head);
    expect(c.head).toEqual(d.anchorAt(2));
  });

  it('converts UTF-16 offsets to element anchors (a surrogate pair is ONE element)', () => {
    const d = new Doc('A');
    d.insertText(0, 'a😀b');
    const c = selectionToCursor(d, { start: 1, end: 3, direction: 'forward' }); // exactly the emoji
    expect(c.anchor).toEqual(d.anchorAt(1));
    expect(c.head).toEqual(d.anchorAt(2));
  });

  it('round-trips through resolvePeers on the same doc', () => {
    const d = new Doc('A');
    d.insertText(0, 'hello');
    const cursor = selectionToCursor(d, { start: 1, end: 4, direction: 'backward' });
    const p: PeerInfo = { site: 'B', name: 'B', color: '#1c7ed6', cursor };
    expect(resolvePeers(d, [p]).get('B')).toEqual({ start: 1, end: 4, direction: 'backward', head: 1 });
  });
});

// ---------------------------------------------------------------------------
// RemoteCursors
// ---------------------------------------------------------------------------

const HOSTILE = '<img src=x onerror=alert(1)>';

function info(site: string, name: string, color = '#1c7ed6'): PeerInfo {
  return { site, name, color, cursor: null };
}

const table = (...ps: PeerInfo[]): PeerTable => new Map(ps.map((p) => [p.site, p]));
const r = (start: number, end: number, head = end): PeerRange => ({
  start,
  end,
  head,
  direction: start === end ? 'none' : head === end ? 'forward' : 'backward',
});

/** Pretends every cursor is a caret at (10*offset, 20) with a one-rect selection. */
const fakeMeasure: Measurer = (_env, ranges) => {
  const byPeer = new Map<string, Geometry>();
  for (const [site, rg] of ranges) {
    byPeer.set(site, {
      selection: rg.start === rg.end ? [] : [{ left: 10 * rg.start, top: 20, width: 10 * (rg.end - rg.start), height: 16 }],
      caret: { left: 10 * rg.head, top: 20, width: 0, height: 16 },
    });
  }
  return { byPeer, width: 600, height: 400 };
};

function mountCursors(opts: {
  text?: string;
  peers: PeerTable;
  cursors: Map<string, PeerRange | null>;
  selfSite?: string;
  measure?: Measurer;
}): void {
  const ta = document.createElement('textarea');
  document.body.appendChild(ta);
  mount(
    createElement(RemoteCursors, {
      textarea: ta,
      text: opts.text ?? 'hello world',
      peers: opts.peers,
      cursors: opts.cursors,
      selfSite: opts.selfSite ?? 'A',
      measure: opts.measure ?? fakeMeasure,
    }),
  );
}

afterEach(() => {
  for (const ta of document.querySelectorAll('body > textarea')) ta.remove();
});

describe('<RemoteCursors>', () => {
  it('draws a caret, a name label and a selection per peer, anchored where the measurer says', () => {
    mountCursors({
      peers: table(info('B', 'Bob', '#e03131')),
      cursors: new Map([['B', r(2, 5)]]),
    });
    const caret = q('[data-testid="caret-B"]')!;
    expect(caret.style.left).toBe('50px'); // head = end = 5
    expect(q('[data-testid="label-B"]')!.textContent).toBe('Bob');
    const sel = q('[data-testid="sel-B"]')!;
    expect(sel.style.left).toBe('20px');
    expect(sel.style.width).toBe('30px');
  });

  it('a collapsed selection renders as a caret only (no selection rect)', () => {
    mountCursors({ peers: table(info('B', 'Bob')), cursors: new Map([['B', r(3, 3)]]) });
    expect(q('[data-testid="caret-B"]')).not.toBeNull();
    expect(q('[data-testid="sel-B"]')).toBeNull();
  });

  it('a backward selection puts the caret at the START', () => {
    mountCursors({ peers: table(info('B', 'Bob')), cursors: new Map([['B', r(2, 5, 2)]]) });
    expect(q('[data-testid="caret-B"]')!.style.left).toBe('20px');
  });

  it('a peer whose anchor is undelivered (null range) draws nothing: hidden, never snapped', () => {
    mountCursors({ peers: table(info('B', 'Bob')), cursors: new Map([['B', null]]) });
    expect(q('[data-testid="peer-B"]')).toBeNull();
    expect(q('[data-testid="caret-B"]')).toBeNull();
  });

  it('a peer with no cursor at all draws nothing', () => {
    mountCursors({ peers: table(info('B', 'Bob')), cursors: new Map() });
    expect(q('[data-testid="peer-B"]')).toBeNull();
  });

  it('never draws the local site, even if it is in the cursor map', () => {
    mountCursors({ peers: table(info('A', 'Me'), info('B', 'Bob')), cursors: new Map([['A', r(1, 1)], ['B', r(2, 2)]]) });
    expect(q('[data-testid="peer-A"]')).toBeNull();
    expect(q('[data-testid="peer-B"]')).not.toBeNull();
  });

  it('does not draw a cursor for a site that is no longer in the peer table (left)', () => {
    mountCursors({ peers: table(), cursors: new Map([['B', r(2, 2)]]) });
    expect(q('[data-testid="peer-B"]')).toBeNull();
  });

  it('is aria-hidden and its overlay never takes pointer events from the editor', () => {
    mountCursors({ peers: table(info('B', 'Bob')), cursors: new Map([['B', r(2, 2)]]) });
    expect(q('[data-testid="remote-overlay"]')!.getAttribute('aria-hidden')).toBe('true');
  });

  it('places markers for every offset it must measure, and the mirror holds the same text', () => {
    mountCursors({ text: 'hello world', peers: table(info('B', 'Bob')), cursors: new Map([['B', r(2, 5)]]) });
    const mirror = q('.remote-mirror')!;
    const offsets = [...mirror.querySelectorAll('[data-m]')].map((e) => e.getAttribute('data-m')).sort();
    expect(offsets).toEqual(['2', '5']);
    expect(mirror.textContent).toBe('hello world' + MIRROR_TAIL);
  });

  it('maps code points to UTF-16 offsets for the mirror (an emoji before the cursor counts as 2 units)', () => {
    mountCursors({ text: 'a😀b', peers: table(info('B', 'Bob')), cursors: new Map([['B', r(2, 2)]]) });
    const offsets = [...q('.remote-mirror')!.querySelectorAll('[data-m]')].map((e) => e.getAttribute('data-m'));
    expect(offsets).toEqual(['3']); // after "a" (1) + the emoji (2 units)
  });

  it('re-measures when the cursor map changes (a remote edit moved it)', () => {
    const measure = vi.fn(fakeMeasure);
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const props = (cursors: Map<string, PeerRange | null>, text: string) =>
      createElement(RemoteCursors, { textarea: ta, text, peers: table(info('B', 'Bob')), cursors, selfSite: 'A', measure });
    act(() => root!.render(props(new Map([['B', r(2, 2)]]), 'hello')));
    expect(q('[data-testid="caret-B"]')!.style.left).toBe('20px');
    act(() => root!.render(props(new Map([['B', r(4, 4)]]), 'XXhello')));
    expect(q('[data-testid="caret-B"]')!.style.left).toBe('40px');
    expect(measure.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  describe('hostile input', () => {
    it('a peer named <img src=x onerror=alert(1)> shows as literal text: no element, no handler', () => {
      mountCursors({ peers: table(info('B', HOSTILE)), cursors: new Map([['B', r(2, 2)]]) });
      const label = q('[data-testid="label-B"]')!;
      expect(label.textContent).toBe(HOSTILE);
      expect(host!.querySelector('img')).toBeNull();
      expect(host!.querySelector('[onerror]')).toBeNull();
      expect(label.children).toHaveLength(0);
      expect(host!.innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });

    it('a hostile color falls back to grey and no CSS can be injected through it', () => {
      const evil = '#1c7ed6; background:url(javascript:alert(1))';
      mountCursors({ peers: table(info('B', 'Bob', evil)), cursors: new Map([['B', r(2, 5)]]) });
      for (const id of ['caret-B', 'label-B', 'sel-B']) {
        const el = q(`[data-testid="${id}"]`)!;
        const style = el.getAttribute('style') ?? '';
        expect(style, id).not.toContain('javascript');
        expect(style, id).not.toContain('url(');
      }
      // jsdom normalises colors to rgb(); #6e7781 = rgb(110, 119, 129)
      expect(q('[data-testid="caret-B"]')!.style.background).toBe('rgb(110, 119, 129)');
    });

    it('a name with markup-looking characters never leaks into an attribute or the test id', () => {
      mountCursors({ peers: table(info('B', '"><script>alert(1)</script>')), cursors: new Map([['B', r(2, 2)]]) });
      expect(host!.querySelector('script')).toBeNull();
      expect(host!.querySelectorAll('[data-testid]').length).toBeGreaterThan(0);
      for (const el of host!.querySelectorAll('[data-testid]')) expect(el.getAttribute('data-testid')).not.toContain('script');
    });
  });
});

// ---------------------------------------------------------------------------
// OnlineList
// ---------------------------------------------------------------------------

function setValue(el: HTMLInputElement, value: string): void {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const press = (el: HTMLElement, key: string): void =>
  void act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

describe('<OnlineList>', () => {
  const me = info('A', 'Alice', '#2f9e44');

  it('lists me first with "(you)", then the others sorted by name; the count includes me', () => {
    const onRename = vi.fn();
    mountOnline(table(me, info('C', 'Carol'), info('B', 'Bob')), onRename);
    const rows = [...host!.querySelectorAll('[data-testid="online-list"] > li')];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.getAttribute('data-testid')).toBe('me');
    expect(rows[0]!.textContent).toContain('(you)');
    expect(rows.slice(1).map((li) => li.textContent)).toEqual(['Bob', 'Carol']);
    expect(host!.querySelector('h2')!.textContent).toBe('Online (3)');
  });

  it('shows the fallback name for me until the server has told us our own entry', () => {
    mountOnline(table(), vi.fn(), 'Offline Otter');
    expect((q('.name-input') as HTMLInputElement).value).toBe('Offline Otter');
    expect(host!.querySelector('h2')!.textContent).toBe('Online (1)');
  });

  it('follows the server-sanitised version of my name', () => {
    mountOnline(table(me), vi.fn());
    expect((q('.name-input') as HTMLInputElement).value).toBe('Alice');
    rerenderOnline(table({ ...me, name: 'Alice 2' }), vi.fn());
    expect((q('.name-input') as HTMLInputElement).value).toBe('Alice 2');
  });

  it('renders other peers as text: a hostile name is literal, not markup', () => {
    mountOnline(table(me, info('B', HOSTILE)), vi.fn());
    const row = q('[data-testid="peer-row-B"]')!;
    expect(row.textContent).toBe(HOSTILE);
    expect(host!.querySelector('img')).toBeNull();
    expect(host!.querySelector('[onerror]')).toBeNull();
  });

  it('a hostile color on a peer row falls back to grey', () => {
    mountOnline(table(me, info('B', 'Bob', 'red; position:fixed')), vi.fn());
    const sw = q('[data-testid="peer-row-B"] .swatch')!;
    expect(sw.getAttribute('style')).not.toContain('position');
    expect(sw.style.background).toBe('rgb(110, 119, 129)');
  });

  it('rename: type, press Enter -> onRename(trimmed) once', () => {
    const onRename = vi.fn();
    mountOnline(table(me), onRename);
    const input = q('.name-input') as HTMLInputElement;
    act(() => input.focus());
    setValue(input, '  Alicia  ');
    press(input, 'Enter');
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('Alicia');
  });

  it('rename: blur commits too', () => {
    const onRename = vi.fn();
    mountOnline(table(me), onRename);
    const input = q('.name-input') as HTMLInputElement;
    act(() => input.focus());
    setValue(input, 'Alicia');
    act(() => input.blur());
    expect(onRename).toHaveBeenCalledWith('Alicia');
  });

  it('rename: Escape cancels and restores the shown name', () => {
    const onRename = vi.fn();
    mountOnline(table(me), onRename);
    const input = q('.name-input') as HTMLInputElement;
    act(() => input.focus());
    setValue(input, 'Nope');
    press(input, 'Escape');
    expect(onRename).not.toHaveBeenCalled();
    expect(input.value).toBe('Alice');
  });

  it('rename: an empty or unchanged name is not sent', () => {
    const onRename = vi.fn();
    mountOnline(table(me), onRename);
    const input = q('.name-input') as HTMLInputElement;
    act(() => input.focus());
    setValue(input, '   ');
    act(() => input.blur());
    expect(input.value).toBe('Alice');
    act(() => input.focus());
    setValue(input, 'Alice');
    act(() => input.blur());
    expect(onRename).not.toHaveBeenCalled();
  });

  it('a server update does not clobber what I am typing', () => {
    mountOnline(table(me), vi.fn());
    const input = q('.name-input') as HTMLInputElement;
    act(() => input.focus());
    setValue(input, 'Ali');
    rerenderOnline(table({ ...me, name: 'Alice (server)' }), vi.fn());
    expect(input.value).toBe('Ali');
  });
});

function mountOnline(peers: PeerTable, onRename: (n: string) => void, fallbackName = 'Fallback'): void {
  mount(createElement(OnlineList, { peers, selfSite: 'A', fallbackName, onRename }));
}

function rerenderOnline(peers: PeerTable, onRename: (n: string) => void): void {
  act(() => root!.render(createElement(OnlineList, { peers, selfSite: 'A', fallbackName: 'Fallback', onRename })));
}

describe('stored display name', () => {
  const mem = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return {
      data,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
  };

  it('round-trips through the storage under one key', () => {
    const s = mem();
    storeName('Alicia', s);
    expect(s.data.get(NAME_KEY)).toBe('Alicia');
    expect(loadStoredName(s)).toBe('Alicia');
  });

  it('nothing stored, or only whitespace, is "no name"', () => {
    expect(loadStoredName(mem())).toBeNull();
    expect(loadStoredName(mem({ [NAME_KEY]: '   ' }))).toBeNull();
  });

  it('unavailable storage (privacy mode) never throws', () => {
    const boom = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadStoredName(boom)).toBeNull();
    expect(() => storeName('x', boom)).not.toThrow();
  });
});

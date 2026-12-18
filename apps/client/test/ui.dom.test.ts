// @vitest-environment jsdom
/**
 * UI polish (CSS + layout only): the small pure helpers and the new pieces of markup. jsdom has no layout
 * and does not load the stylesheet, so this pins STRUCTURE and SAFETY only. Visual quality, contrast as
 * rendered, narrow-width behaviour and cursor-overlay alignment are checked by eye (docs/notes.md).
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PeerInfo } from '@docs-lite/protocol';
import { CopyLink } from '../src/CopyLink.js';
import { OnlineList, initials, readableOn } from '../src/OnlineList.js';
import { safeColor, type PeerTable } from '../src/presence.js';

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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(node: ReturnType<typeof createElement>): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const q = (sel: string): HTMLElement | null => host!.querySelector<HTMLElement>(sel);

const HOSTILE = '<img src=x onerror=alert(1)>';
const info = (site: string, name: string, color = '#1c7ed6'): PeerInfo => ({ site, name, color }) as PeerInfo;
const table = (...ps: PeerInfo[]): PeerTable => new Map(ps.map((p) => [p.site, p]));

describe('initials', () => {
  it('uses the first letters of the first two words, upper-cased', () => {
    expect(initials('Ada')).toBe('A');
    expect(initials('ada lovelace')).toBe('AL');
    expect(initials('  Grace   Brewster  Murray Hopper ')).toBe('GB');
  });

  it('takes whole code points, not UTF-16 halves', () => {
    expect(initials('\u{1F600} smile')).toBe('\u{1F600}S');
  });

  it('falls back to "?" for an empty name', () => {
    expect(initials('')).toBe('?');
    expect(initials('   ')).toBe('?');
  });

  it('passes markup through as plain characters (it only ever lands in an escaped attribute)', () => {
    expect(initials(HOSTILE)).toBe('<S'); // words "<img" and "src=x"
  });
});

describe('readableOn (avatar letter color)', () => {
  // Measured with the WCAG formula: white on these server-palette colors is below 4.5:1, dark is above it.
  it('picks dark text where white would fail AA', () => {
    for (const c of ['#2f9e44', '#e8590c', '#5c940d', '#f08c00']) expect(readableOn(c)).toBe('#1f2328');
  });

  it('picks white text on the dark palette colors', () => {
    for (const c of ['#7048e8', '#c2255c', '#364fc7', '#d6336c']) expect(readableOn(c)).toBe('#ffffff');
  });

  it('only ever returns one of two constants, for any validated color', () => {
    for (const c of ['#000000', '#ffffff', '#6e7781', safeColor('red; position:fixed')]) {
      expect(['#ffffff', '#1f2328']).toContain(readableOn(c));
    }
  });
});

describe('<OnlineList> avatars and empty hint', () => {
  const me = info('A', 'Alice Smith', '#2f9e44');
  const mountList = (peers: PeerTable, emptyHint?: string): void =>
    mount(createElement(OnlineList, { peers, selfSite: 'A', fallbackName: 'Fallback', onRename: vi.fn(), ...(emptyHint ? { emptyHint } : {}) }));

  it('draws an avatar per row in the server color, with initials as an attribute, not as text', () => {
    mountList(table(me, info('B', 'Bob Jones', '#7048e8')));
    const mine = q('[data-testid="me"] .avatar')!;
    expect(mine.getAttribute('data-initial')).toBe('AS');
    expect(mine.style.background).toBe('rgb(47, 158, 68)');
    expect(mine.textContent).toBe('');
    const theirs = q('[data-testid="peer-row-B"] .avatar')!;
    expect(theirs.getAttribute('data-initial')).toBe('BJ');
    expect(theirs.style.background).toBe('rgb(112, 72, 232)');
    expect(q('[data-testid="peer-row-B"]')!.textContent).toBe('Bob Jones');
  });

  it('hides the avatar from assistive technology (the name is already read)', () => {
    mountList(table(me));
    expect(q('.avatar')!.getAttribute('aria-hidden')).toBe('true');
  });

  it('highlights "(you)" with its own class', () => {
    mountList(table(me));
    expect(q('[data-testid="me"] .you')!.textContent).toBe('(you)');
  });

  it('a hostile name is still literal text and the initial is an escaped attribute', () => {
    mountList(table(me, info('B', HOSTILE)));
    expect(q('[data-testid="peer-row-B"]')!.textContent).toBe(HOSTILE);
    expect(host!.querySelector('img')).toBeNull();
    expect(host!.querySelector('[onerror]')).toBeNull();
    expect(q('[data-testid="peer-row-B"] .avatar')!.getAttribute('data-initial')).toBe('<S');
  });

  it('a hostile color falls back to grey on the avatar and cannot inject style', () => {
    mountList(table(me, info('B', 'Bob', 'red; position:fixed')));
    const av = q('[data-testid="peer-row-B"] .avatar')!;
    expect(av.getAttribute('style')).not.toContain('position');
    expect(av.style.background).toBe('rgb(110, 119, 129)');
  });

  it('shows the hint only when nobody else is here', () => {
    mountList(table(me), 'Only you');
    expect(q('[data-testid="empty-hint"]')!.textContent).toBe('Only you');
    act(() => root!.render(createElement(OnlineList, { peers: table(me, info('B', 'Bob')), selfSite: 'A', fallbackName: 'F', onRename: vi.fn(), emptyHint: 'Only you' })));
    expect(q('[data-testid="empty-hint"]')).toBeNull();
  });

  it('shows no hint when none is given', () => {
    mountList(table(me));
    expect(q('[data-testid="empty-hint"]')).toBeNull();
  });
});

describe('<CopyLink>', () => {
  const click = async (): Promise<void> => {
    await act(async () => {
      q('[data-testid="copy-link"]')!.click();
      await Promise.resolve();
    });
  };

  it('writes the URL to the clipboard and says so in a live region', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    mount(createElement(CopyLink, { getUrl: () => 'http://x/doc/abc' }));
    expect(q('[data-testid="copy-status"]')!.getAttribute('role')).toBe('status');
    expect(q('[data-testid="copy-status"]')!.textContent).toBe('');
    await click();
    expect(writeText).toHaveBeenCalledWith('http://x/doc/abc');
    expect(q('[data-testid="copy-status"]')!.textContent).toBe('Link copied');
  });

  it('reports failure when the Clipboard API is missing (insecure context)', async () => {
    vi.stubGlobal('navigator', {});
    mount(createElement(CopyLink, { getUrl: () => 'http://x/doc/abc' }));
    await click();
    expect(q('[data-testid="copy-status"]')!.textContent).toContain('Could not copy');
  });

  it('reports failure when the browser refuses', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    mount(createElement(CopyLink, { getUrl: () => 'http://x/doc/abc' }));
    await click();
    expect(q('[data-testid="copy-status"]')!.textContent).toContain('Could not copy');
  });

  it('clears the message after the feedback delay (virtual time)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    mount(createElement(CopyLink, { getUrl: () => 'http://x/doc/abc' }));
    await click();
    expect(q('[data-testid="copy-status"]')!.textContent).toBe('Link copied');
    act(() => void vi.advanceTimersByTime(2500));
    expect(q('[data-testid="copy-status"]')!.textContent).toBe('');
  });
});

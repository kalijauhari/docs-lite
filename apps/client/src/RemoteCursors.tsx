/**
 * The DOM half of remote cursors. All decisions (where a cursor is, in code points / UTF-16) are made by
 * the pure layer in presence.ts; this file only turns UTF-16 offsets into pixels and draws them.
 *
 * ## How positions are measured
 * A <textarea> exposes no per-character geometry. So we render a hidden MIRROR <div> with the same font,
 * padding, border, line-height, wrapping and (content) width, holding the SAME text, and read the
 * geometry from there:
 *   - the mirror is split at every offset we need (empty `<span data-m=offset>` markers);
 *   - a caret = the marker's client rect;
 *   - a selection = `Range.getClientRects()` from the start marker to the end marker, merged to ONE rect
 *     per visual line (browsers return several rects per line).
 * The mirror is scrolled to the textarea's `scrollTop/Left`, and everything is re-measured on scroll, on
 * resize (ResizeObserver) and on every render (a document or presence change).
 *
 * Everything drawn is `pointer-events: none` and `aria-hidden`: it never intercepts a click or a
 * selection drag, and screen readers do not read it.
 *
 * ## Safety
 * Peer names are user-controlled. They are rendered ONLY as React text children (never as HTML, never in
 * a style string, attribute or selector). Colors go into `style` only after `safeColor()` re-validates
 * them against `^#[0-9a-f]{6}$`.
 *
 * jsdom has no layout, so the measurer is injectable (`measure`) to test the structure; the real
 * measurer is verified by eye (see docs/notes.md, "manual checklist").
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react';
import {
  labelPlacement,
  mergeLineRects,
  mirrorSegments,
  safeColor,
  toUtf16,
  type PeerRange,
  type PeerRangeUtf16,
  type PeerTable,
  type Rect,
} from './presence.js';

export interface Geometry {
  /** One rect per visual line, relative to the overlay's top-left. */
  selection: Rect[];
  /** The caret (head) rect, relative to the overlay; null if it could not be measured. */
  caret: Rect | null;
}

export interface Measurement {
  byPeer: ReadonlyMap<string, Geometry>;
  /** Visible box of the overlay. */
  width: number;
  height: number;
}

export interface MeasureEnv {
  textarea: HTMLTextAreaElement;
  mirror: HTMLElement;
  container: HTMLElement;
}

export type Measurer = (env: MeasureEnv, ranges: ReadonlyMap<string, PeerRangeUtf16>) => Measurement;

/** Properties that decide where text wraps and how tall a line is. */
const COPIED = [
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant', 'font-stretch', 'font-kerning',
  'letter-spacing', 'word-spacing', 'line-height', 'text-transform', 'text-indent', 'text-align', 'text-rendering',
  'tab-size', 'direction', 'word-break',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
] as const;

export const LABEL_HEIGHT = 18;

function syncMirror(env: MeasureEnv): void {
  const { textarea: ta, mirror, container } = env;
  const cs = getComputedStyle(ta);
  for (const p of COPIED) mirror.style.setProperty(p, cs.getPropertyValue(p));
  mirror.style.boxSizing = 'border-box';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  // Content width must equal the textarea's: clientWidth excludes a vertical scrollbar, borders are added back.
  const bw = parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
  mirror.style.width = `${ta.clientWidth + (Number.isFinite(bw) ? bw : 0)}px`;
  mirror.style.height = `${ta.offsetHeight}px`;
  // The overlay container sits exactly on the textarea.
  container.style.left = `${ta.offsetLeft}px`;
  container.style.top = `${ta.offsetTop}px`;
  container.style.width = `${ta.offsetWidth}px`;
  container.style.height = `${ta.offsetHeight}px`;
  mirror.scrollTop = ta.scrollTop;
  mirror.scrollLeft = ta.scrollLeft;
}

export const measureDom: Measurer = (env, ranges) => {
  syncMirror(env);
  const { mirror, container, textarea } = env;
  const origin = container.getBoundingClientRect();
  const rel = (r: { left: number; top: number; width: number; height: number }): Rect => ({
    left: r.left - origin.left,
    top: r.top - origin.top,
    width: r.width,
    height: r.height,
  });
  const lineHeight = parseFloat(getComputedStyle(textarea).lineHeight) || parseFloat(getComputedStyle(textarea).fontSize) * 1.3 || 18;
  const markers = new Map<number, Element>();
  for (const el of mirror.querySelectorAll('[data-m]')) markers.set(Number(el.getAttribute('data-m')), el);

  const markerRect = (offset: number): Rect | null => {
    const el = markers.get(offset);
    if (!el) return null;
    const r = el.getClientRects()[0] ?? el.getBoundingClientRect();
    return rel({ left: r.left, top: r.top, width: 0, height: r.height > 0 ? r.height : lineHeight });
  };

  const byPeer = new Map<string, Geometry>();
  for (const [site, r] of ranges) {
    let selection: Rect[] = [];
    const a = markers.get(r.start);
    const b = markers.get(r.end);
    if (r.start !== r.end && a && b && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.setStartAfter(a);
      range.setEndBefore(b);
      if (typeof range.getClientRects === 'function') selection = mergeLineRects(Array.from(range.getClientRects(), rel));
    }
    byPeer.set(site, { selection, caret: markerRect(r.head) });
  }
  return { byPeer, width: origin.width, height: origin.height };
};

export interface RemoteCursorsProps {
  /** The textarea to overlay (null until it mounts). */
  textarea: HTMLTextAreaElement | null;
  /** `doc.text()` the cursors were resolved against. */
  text: string;
  peers: PeerTable;
  /** From `resolvePeers`: null = anchor not delivered yet (hidden, never snapped). */
  cursors: ReadonlyMap<string, PeerRange | null>;
  selfSite: string;
  measure?: Measurer;
}

export function RemoteCursors({ textarea, text, peers, cursors, selfSite, measure = measureDom }: RemoteCursorsProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [tick, setTick] = useState(0);
  const [measured, setMeasured] = useState<Measurement | null>(null);

  // What we can draw: delivered cursors of peers we know and that are not us.
  const ranges = useMemo(() => {
    const out = new Map<string, PeerRangeUtf16>();
    for (const [site, r] of cursors) if (r && site !== selfSite && peers.has(site)) out.set(site, toUtf16(text, r));
    return out;
  }, [cursors, peers, selfSite, text]);

  const segments = useMemo(() => {
    const offsets: number[] = [];
    for (const r of ranges.values()) offsets.push(r.start, r.end, r.head);
    return mirrorSegments(text, offsets);
  }, [ranges, text]);

  // Re-measure on scroll and resize.
  useEffect(() => {
    if (!textarea) return;
    const bump = (): void => setTick((t) => t + 1);
    textarea.addEventListener('scroll', bump, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(bump);
    ro?.observe(textarea);
    window.addEventListener('resize', bump);
    return () => {
      textarea.removeEventListener('scroll', bump);
      ro?.disconnect();
      window.removeEventListener('resize', bump);
    };
  }, [textarea]);

  // Measure after the mirror DOM is committed and before paint, so a cursor never shows at a stale spot.
  useLayoutEffect(() => {
    if (!textarea || !containerRef.current || !mirrorRef.current) return;
    setMeasured(measure({ textarea, mirror: mirrorRef.current, container: containerRef.current }, ranges));
  }, [textarea, ranges, segments, tick, measure]);

  return (
    <div ref={containerRef} className="remote-overlay" aria-hidden="true" data-testid="remote-overlay">
      <div ref={mirrorRef} className="remote-mirror">
        {segments.map((s, i) =>
          s.kind === 'text' ? <Fragment key={i}>{s.text}</Fragment> : <span key={i} data-m={s.offset} />,
        )}
      </div>
      {[...ranges.keys()].map((site) => {
        const peer = peers.get(site)!;
        const g = measured?.byPeer.get(site);
        if (!g) return null;
        const color = safeColor(peer.color);
        return (
          <div key={site} className="remote-peer" data-testid={`peer-${site}`}>
            {g.selection.map((r, i) => (
              <div
                key={i}
                className="remote-selection"
                data-testid={`sel-${site}`}
                style={{ left: r.left, top: r.top, width: r.width, height: r.height, background: color }}
              />
            ))}
            {g.caret && measured && isVisible(g.caret, measured) && <Caret site={site} name={peer.name} color={color} caret={g.caret} box={measured} />}
          </div>
        );
      })}
    </div>
  );
}

function isVisible(c: Rect, box: Measurement): boolean {
  return c.top + c.height > 0 && c.top < box.height && c.left >= -1 && c.left <= box.width + 1;
}

function Caret({ site, name, color, caret, box }: { site: string; name: string; color: string; caret: Rect; box: Measurement }): JSX.Element {
  const below = labelPlacement(caret.top, LABEL_HEIGHT, 0) === 'below';
  // Near the right edge, grow the label leftwards so it is never clipped.
  const nearRight = caret.left > box.width - 140;
  const label: CSSProperties = {
    top: below ? caret.top + caret.height : caret.top - LABEL_HEIGHT,
    background: color,
    ...(nearRight ? { right: Math.max(0, box.width - caret.left) } : { left: caret.left }),
  };
  return (
    <>
      <div
        className="remote-caret"
        data-testid={`caret-${site}`}
        style={{ left: caret.left, top: caret.top, height: caret.height, background: color }}
      />
      {/*
        `key` includes the caret position, so the label's fade-out animation restarts whenever the peer moves
        and the name is only on screen for a moment: it never sits on top of the text for long. The name is a
        React TEXT child: whatever it contains is displayed literally.
      */}
      <div
        key={`${Math.round(caret.left)}:${Math.round(caret.top)}`}
        className={below ? 'remote-label below' : 'remote-label'}
        data-testid={`label-${site}`}
        style={label}
      >
        {name}
      </div>
    </>
  );
}

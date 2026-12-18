import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { safeColor, type PeerTable } from './presence.js';

/**
 * One or two capital letters for an avatar: the first code points of the first two words. Pure; the result is
 * only ever put in a `data-initial` attribute (React escapes it), never parsed as markup.
 */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (w: string | undefined): string => Array.from(w ?? '')[0] ?? '';
  const out = words.length >= 2 ? first(words[0]) + first(words[1]) : first(words[0]);
  return (out || '?').toUpperCase();
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Text color with the better WCAG contrast on a `#rrggbb` background. The server palette includes light colors
 * (e.g. #f08c00) where white text is only ~2.3:1; this picks dark text there. Input must already have passed
 * `safeColor`, so the result is one of two constants.
 */
export function readableOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lum = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  const onWhite = 1.05 / (lum + 0.05);
  const onDark = (lum + 0.05) / (0.017 + 0.05); // #1f2328 has relative luminance ~0.017
  return onWhite >= onDark ? '#ffffff' : '#1f2328';
}

/** The avatar circle: background is the server-assigned (re-validated) color; the letters come from CSS. */
function Avatar({ name, color }: { name: string; color: unknown }): JSX.Element {
  const bg = safeColor(color);
  return <span className="swatch avatar" aria-hidden="true" data-initial={initials(name)} style={{ background: bg, color: readableOn(bg) }} />;
}

/** localStorage key for the user's chosen display name. */
export const NAME_KEY = 'docs-lite:name';

export function loadStoredName(storage: Pick<Storage, 'getItem'> = localStorage): string | null {
  try {
    const v = storage.getItem(NAME_KEY);
    return v && v.trim() !== '' ? v : null;
  } catch {
    return null; // storage can be unavailable (privacy mode); the name just won't persist
  }
}

export function storeName(name: string, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(NAME_KEY, name);
  } catch {
    /* see loadStoredName */
  }
}

/**
 * Who is here: avatar + name, "(you)" on yourself, and an editable display name for you.
 * Names are rendered as React text only (the avatar letters are a `data-initial` attribute drawn by CSS, so a
 * row's text content is still exactly the name). The list shows the SERVER's (sanitized) version of every
 * name, including ours; our own edit box holds what we typed until the server echoes the sanitized result.
 */
export function OnlineList({
  peers,
  selfSite,
  fallbackName,
  onRename,
  emptyHint,
}: {
  peers: PeerTable;
  selfSite: string;
  /** Shown for "you" before the server has told us our sanitized name (or while offline). */
  fallbackName: string;
  onRename: (name: string) => void;
  /** Rendered under the list when nobody else is here. The caller decides the wording (e.g. offline vs online). */
  emptyHint?: ReactNode;
}): JSX.Element {
  const me = peers.get(selfSite);
  const shownName = me?.name ?? fallbackName;
  const [draft, setDraft] = useState(shownName);
  const [editing, setEditing] = useState(false);
  // Escape calls blur(), which runs `commit` synchronously with the STALE draft (state updates are not
  // applied yet). This flag makes that blur a cancel instead of a rename.
  const cancelled = useRef(false);

  // Follow the server's version (sanitized, or changed elsewhere) unless the user is mid-edit.
  useEffect(() => {
    if (!editing) setDraft(shownName);
  }, [shownName, editing]);

  const commit = (): void => {
    setEditing(false);
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(shownName);
      return;
    }
    const next = draft.trim();
    if (next === '' || next === shownName) {
      setDraft(shownName);
      return;
    }
    onRename(next);
  };

  const others = [...peers.values()].filter((p) => p.site !== selfSite).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.site < b.site ? -1 : 1));

  return (
    <aside className="card online-card" aria-label="Online">
      <h2>Online ({others.length + 1})</h2>
      <ul data-testid="online-list">
        <li data-testid="me">
          <Avatar name={shownName} color={me?.color} />
          <input
            className="name-input"
            aria-label="Your display name"
            value={draft}
            maxLength={32}
            onFocus={() => setEditing(true)}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                cancelled.current = true;
                e.currentTarget.blur();
              }
            }}
          />
          <span className="you">(you)</span>
        </li>
        {others.map((p) => (
          <li key={p.site} data-testid={`peer-row-${p.site}`}>
            <Avatar name={p.name} color={p.color} />
            <span className="peer-name">{p.name}</span>
          </li>
        ))}
      </ul>
      {others.length === 0 && emptyHint != null && (
        <p className="hint" data-testid="empty-hint">
          {emptyHint}
        </p>
      )}
    </aside>
  );
}

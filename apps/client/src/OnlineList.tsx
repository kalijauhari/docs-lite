import { useEffect, useRef, useState, type JSX } from 'react';
import { safeColor, type PeerTable } from './presence.js';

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
 * Who is here: color swatch + name, "(you)" on yourself, and an editable display name for you.
 * Names are rendered as React text only. The list shows the SERVER's (sanitized) version of every name,
 * including ours; our own edit box holds what we typed until the server echoes the sanitized result.
 */
export function OnlineList({
  peers,
  selfSite,
  fallbackName,
  onRename,
}: {
  peers: PeerTable;
  selfSite: string;
  /** Shown for "you" before the server has told us our sanitized name (or while offline). */
  fallbackName: string;
  onRename: (name: string) => void;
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
    <aside className="online" aria-label="Online">
      <h2>Online ({others.length + 1})</h2>
      <ul data-testid="online-list">
        <li data-testid="me">
          <span className="swatch" style={{ background: safeColor(me?.color) }} />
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
          <span className="muted">(you)</span>
        </li>
        {others.map((p) => (
          <li key={p.site} data-testid={`peer-row-${p.site}`}>
            <span className="swatch" style={{ background: safeColor(p.color) }} />
            <span className="peer-name">{p.name}</span>
          </li>
        ))}
      </ul>
    </aside>
  );
}

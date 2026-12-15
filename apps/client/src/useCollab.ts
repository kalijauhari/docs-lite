import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { CollabClient, type CollabState, type SocketLike } from './collab.js';
import { EditorController, type ViewState } from './controller.js';
import type { PeerRange } from './presence.js';

export interface UseCollabOptions {
  docId: string;
  /** Requested display name (the server sanitizes it; the sanitized one comes back in `status.peers`). */
  name: string;
  /** Override for tests. Defaults to same-origin `/ws` (proxied by Vite in dev). */
  url?: string;
  createSocket?: (url: string) => SocketLike;
}

export interface Collab {
  controller: EditorController;
  client: CollabClient;
  status: CollabState;
  view: ViewState;
  /** Our own site id (to tell "you" apart in the peer table). */
  site: string;
  /** `doc.text()` for THIS render: the text `cursors` were resolved against. */
  docText: string;
  /** Other peers' cursors resolved against `docText` (null = anchor not delivered yet, hide it). */
  cursors: ReadonlyMap<string, PeerRange | null>;
  goOffline(): void;
  goOnline(): void;
  setName(name: string): void;
}

/** A fresh site id per page load (see CollabClient's known-limitations note). */
function newSiteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return 's' + Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
}

function defaultUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws`;
}

/**
 * React adapter. All logic lives in CollabClient / EditorController; this hook only owns their
 * lifecycle and exposes their state through useSyncExternalStore.
 */
export function useCollab(opts: UseCollabOptions): Collab {
  const siteRef = useRef<string>();
  siteRef.current ??= newSiteId();

  const { client, controller } = useMemo(() => {
    const client = new CollabClient({
      url: opts.url ?? defaultUrl(),
      docId: opts.docId,
      site: siteRef.current!,
      name: opts.name,
      createSocket: opts.createSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike),
      autoConnect: false,
    });
    return { client, controller: new EditorController(client) };
    // A new document id means a brand-new replica. A later name change goes through setName(), not here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.docId]);

  useEffect(() => {
    // StrictMode runs effect -> cleanup -> effect synchronously. Connecting in a microtask that the first
    // cleanup cancels means no throwaway socket is opened, and cleanup uses goOffline() (NOT destroy():
    // that is permanent, and the second effect run must be able to bring the same client back online).
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) client.goOnline();
    });
    // The browser's connectivity events are hints. `networkChanged` ignores them while the user has the
    // manual offline toggle on, so they can never override it.
    const onNet = (): void => client.networkChanged(navigator.onLine);
    window.addEventListener('online', onNet);
    window.addEventListener('offline', onNet);
    // A reload creates a NEW site id, so edits that were never acked are lost (documented limitation; the
    // outbox is deliberately not persisted). Warn instead of losing them silently.
    const onUnload = (e: BeforeUnloadEvent): void => {
      if (client.pendingOps().length === 0) return;
      e.preventDefault();
      e.returnValue = ''; // legacy browsers need this to show the prompt
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onNet);
      window.removeEventListener('offline', onNet);
      window.removeEventListener('beforeunload', onUnload);
      client.goOffline();
    };
  }, [client]);

  const status = useSyncExternalStore(
    (l) => client.subscribe(l),
    () => client.getState(),
  );
  const view = useSyncExternalStore(
    (l) => controller.subscribe(l),
    () => controller.getState(),
  );

  // `status.docRev` changes on EVERY document change (local or remote), so both of these are recomputed
  // whenever ops arrive, not only when a presence message does.
  const docText = useMemo(() => client.doc.text(), [client, status.docRev]);
  const cursors = client.remoteCursors();

  return {
    controller,
    client,
    status,
    view,
    site: client.site,
    docText,
    cursors,
    goOffline: () => client.goOffline(),
    goOnline: () => client.goOnline(),
    setName: (n) => client.setName(n),
  };
}

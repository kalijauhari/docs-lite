import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { CollabClient, type CollabState, type SocketLike } from './collab.js';
import { EditorController, type ViewState } from './controller.js';

export interface UseCollabOptions {
  docId: string;
  name: string;
  color: string;
  /** Override for tests. Defaults to same-origin `/ws` (proxied by Vite in dev). */
  url?: string;
  createSocket?: (url: string) => SocketLike;
}

export interface Collab {
  controller: EditorController;
  client: CollabClient;
  status: CollabState;
  view: ViewState;
  goOffline(): void;
  goOnline(): void;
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
      color: opts.color,
      createSocket: opts.createSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike),
      autoConnect: false,
    });
    return { client, controller: new EditorController(client) };
    // A new document id means a brand-new replica; name/color are fixed per session (M4 adds updates).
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
    return () => {
      cancelled = true;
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

  return { controller, client, status, view, goOffline: () => client.goOffline(), goOnline: () => client.goOnline() };
}

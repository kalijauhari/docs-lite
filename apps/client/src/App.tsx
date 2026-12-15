import { useState, type JSX } from 'react';
import { Editor } from './Editor.js';
import { OnlineList, loadStoredName, storeName } from './OnlineList.js';
import { useCollab } from './useCollab.js';

/** `/doc/:id` -> id, or null for any other path. Mirrors the server's docId charset. */
export function parseDocPath(pathname: string): string | null {
  const m = /^\/doc\/([A-Za-z0-9_-]{1,64})\/?$/.exec(pathname);
  return m ? m[1]! : null;
}

export function randomDocId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
}

const NAMES = ['Ada', 'Grace', 'Alan', 'Edsger', 'Barbara', 'Donald', 'Margaret', 'Linus'];

function DocPage({ docId }: { docId: string }): JSX.Element {
  const [name] = useState(() => loadStoredName() ?? NAMES[Math.floor(Math.random() * NAMES.length)]!);
  const collab = useCollab({ docId, name });
  const { status } = collab;
  const offline = status.status === 'offline' || status.status === 'superseded';

  return (
    <div className="page">
      <header className="bar">
        <strong>Docs-lite</strong>
        <span className="muted">doc: {docId}</span>
        <span className={`pill ${status.status}`} data-testid="status">
          {status.status}
        </span>
        <span className={status.unacked > 0 ? 'unsynced' : 'muted'} data-testid="unacked">
          {status.unacked} unsynced
        </span>
        <button type="button" data-testid="toggle-offline" onClick={() => (offline ? collab.goOnline() : collab.goOffline())}>
          {offline ? 'Go online' : 'Go offline'}
        </button>
        {status.status === 'connecting' && <span className="muted">reconnecting (attempt {status.attempt})</span>}
        {status.status === 'offline' && status.unacked > 0 && (
          <span className="muted">your edits are kept here and will sync when you go online</span>
        )}
        {status.lastError && (
          <span className="error" role="alert">
            {status.lastError}
          </span>
        )}
      </header>
      <div className="workspace">
        <Editor
          controller={collab.controller}
          view={collab.view}
          presence={{ peers: status.peers, cursors: collab.cursors, text: collab.docText, selfSite: collab.site }}
        />
        <OnlineList
          peers={status.peers}
          selfSite={collab.site}
          fallbackName={name}
          onRename={(n) => {
            storeName(n);
            collab.setName(n);
          }}
        />
      </div>
    </div>
  );
}

export function App(): JSX.Element {
  const docId = parseDocPath(location.pathname);
  if (docId === null) {
    // `/` (and anything else) redirects to a fresh random document.
    location.replace(`/doc/${randomDocId()}`);
    return <p>Redirecting...</p>;
  }
  return <DocPage key={docId} docId={docId} />;
}

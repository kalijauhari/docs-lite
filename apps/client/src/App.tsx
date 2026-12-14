import { useState } from 'react';
import { Editor } from './Editor.js';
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
  const [name] = useState(() => NAMES[Math.floor(Math.random() * NAMES.length)]!);
  const collab = useCollab({ docId, name, color: '#3b82d4' });
  const { status } = collab;
  const online = status.status === 'online';

  return (
    <div className="page">
      <header className="bar">
        <strong>Docs-lite</strong>
        <span className="muted">doc: {docId}</span>
        <span className={`pill ${status.status}`} data-testid="status">
          {status.status}
        </span>
        <span className="muted" data-testid="unacked">
          {status.unacked} unsynced
        </span>
        <button type="button" onClick={() => (status.status === 'offline' ? collab.goOnline() : collab.goOffline())}>
          {status.status === 'offline' ? 'Go online' : 'Go offline'}
        </button>
        <span className="muted">you: {name}</span>
        {!online && status.status !== 'offline' && <span className="muted">reconnecting (attempt {status.attempt})</span>}
        {status.lastError && (
          <span className="error" role="alert">
            {status.lastError}
          </span>
        )}
      </header>
      <Editor controller={collab.controller} view={collab.view} />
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

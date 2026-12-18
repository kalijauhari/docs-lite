import { useState, type JSX } from 'react';
import { CopyLink } from './CopyLink.js';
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

  const toggle = (): void => (offline ? collab.goOnline() : collab.goOffline());
  const hasNotice = status.status === 'connecting' || (status.status === 'offline' && status.unacked > 0) || status.lastError;

  return (
    <div className="page">
      <header className="bar">
        <div className="bar-row">
          <strong className="brand">Docs-lite</strong>
          <span className="doc-id muted" title={docId}>
            doc: {docId}
          </span>
          <span className="bar-spacer" />
          <span className={`pill ${status.status}`} data-testid="status">
            <span className="dot" aria-hidden="true" />
            {status.status}
          </span>
          <span className={status.unacked > 0 ? 'unsynced' : 'muted'} data-testid="unacked">
            {status.unacked} unsynced
          </span>
          <button type="button" className={offline ? 'btn primary' : 'btn'} data-testid="toggle-offline" onClick={toggle}>
            {offline ? 'Go online' : 'Go offline'}
          </button>
          <CopyLink />
        </div>
        {hasNotice && (
          <div className="bar-row notices">
            {status.status === 'connecting' && <span className="muted">reconnecting (attempt {status.attempt})</span>}
            {status.status === 'offline' && status.unacked > 0 && (
              <span className="muted">your edits are kept here and will sync when you go online</span>
            )}
            {status.lastError && (
              <span className="error" role="alert">
                {status.lastError}
              </span>
            )}
          </div>
        )}
      </header>
      <main className="workspace">
        <Editor
          controller={collab.controller}
          view={collab.view}
          presence={{ peers: status.peers, cursors: collab.cursors, text: collab.docText, selfSite: collab.site }}
        />
        <div className="side">
          <OnlineList
            peers={status.peers}
            selfSite={collab.site}
            fallbackName={name}
            onRename={(n) => {
              storeName(n);
              collab.setName(n);
            }}
            emptyHint={
              status.status === 'online'
                ? 'Only you are here. Use "Copy link" and open it in a second tab to see live cursors.'
                : 'Not connected. Other people appear here once you are online.'
            }
          />
          <section className="card demo" aria-label="Demo">
            <h2>Demo</h2>
            <p className="muted small">Open this page in a second tab. Go offline, type in both, then go online: both edits merge and nothing is lost.</p>
            <button
              type="button"
              role="switch"
              aria-checked={offline}
              className={offline ? 'btn switch on' : 'btn switch'}
              data-testid="demo-offline"
              onClick={toggle}
            >
              <span className="knob" aria-hidden="true" />
              Simulate offline
            </button>
            <p className={status.unacked > 0 ? 'unsynced small' : 'muted small'} data-testid="demo-unacked">
              {status.unacked} unsynced {status.unacked === 1 ? 'edit' : 'edits'}
            </p>
          </section>
        </div>
      </main>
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

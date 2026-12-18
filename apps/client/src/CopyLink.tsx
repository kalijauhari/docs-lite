import { useEffect, useRef, useState, type JSX } from 'react';

type CopyState = 'idle' | 'copied' | 'failed';

const FEEDBACK_MS = 2500;

/**
 * "Copy link" button. Uses the async Clipboard API, which only exists in secure contexts (https or
 * localhost / 127.0.0.1). Anywhere else, or if the browser refuses, it says so and the URL in the address
 * bar is still the link to share. The feedback is a polite live region, not just a color change.
 */
export function CopyLink({ getUrl = () => location.href }: { getUrl?: () => string }): JSX.Element {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async (): Promise<void> => {
    let next: CopyState = 'copied';
    try {
      await navigator.clipboard.writeText(getUrl());
    } catch {
      next = 'failed';
    }
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), FEEDBACK_MS);
  };

  return (
    <span className="copy">
      <button type="button" className="btn" data-testid="copy-link" onClick={() => void copy()}>
        Copy link
      </button>
      <span className={`copy-note ${state}`} role="status" data-testid="copy-status">
        {state === 'copied' ? 'Link copied' : state === 'failed' ? 'Could not copy: use the address bar' : ''}
      </span>
    </span>
  );
}

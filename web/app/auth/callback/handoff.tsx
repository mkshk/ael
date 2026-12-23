'use client';

import { useEffect, useState } from 'react';
import { errorMessage, handoff, type Handoff as HandoffLinks } from '../../../lib/callback';

type State = { phase: 'reading' } | { phase: 'empty' } | { phase: 'ready'; links: HandoffLinks };

export function Handoff() {
  const [state, setState] = useState<State>({ phase: 'reading' });

  useEffect(() => {
    const links = handoff(window.location.search, window.location.hash);
    // Keep the code out of the address bar and the browser history.
    window.history.replaceState(null, '', window.location.pathname);
    if (!links) {
      setState({ phase: 'empty' });
      return;
    }
    setState({ phase: 'ready', links });
    // Try to open the app once. The browser may ask first; the button below does the same.
    window.location.href = links.deepLink;
  }, []);

  return (
    <div className="handoff">
      <div className="card" data-testid="handoff" data-phase={state.phase}>
        {state.phase === 'reading' ? (
          <>
            <h1>Signing in to AEL</h1>
            <p className="muted">One moment…</p>
            <noscript>
              <p>This page needs JavaScript to pass the sign-in on to AEL. You can also type the code from the email in AEL.</p>
            </noscript>
          </>
        ) : null}
        {state.phase === 'empty' ? (
          <>
            <h1>Nothing to sign in with</h1>
            <p className="muted">
              This page opens AEL after you click the link in a sign-in email, and this visit has no sign-in in it. Go back to AEL
              to send a new email, or type the code from the email in AEL.
            </p>
          </>
        ) : null}
        {state.phase === 'ready' && state.links.error ? (
          <>
            <h1>This link did not work</h1>
            <p className="muted" data-testid="handoff-error">
              {errorMessage(state.links.error.code)}
            </p>
            <div className="actions">
              <a className="button" href={state.links.deepLink}>
                Open AEL
              </a>
            </div>
          </>
        ) : null}
        {state.phase === 'ready' && !state.links.error ? (
          <>
            <h1>Opening AEL</h1>
            <p className="muted">
              Your browser may ask whether to open AEL. Allow it, and AEL finishes signing you in. You can close this tab
              afterwards.
            </p>
            <div className="actions">
              <a className="button primary" href={state.links.deepLink} data-testid="handoff-open">
                Open AEL
              </a>
            </div>
            <div className="fallback">
              {state.links.loopback ? (
                <p>
                  AEL did not open? If AEL is running on this computer,{' '}
                  <a href={state.links.loopback} data-testid="handoff-loopback">
                    finish signing in this way
                  </a>
                  .
                </p>
              ) : null}
              <p>
                Reading the email on another device? The link works only on the computer where AEL sent it, and opening it
                used it up. In AEL, send a new email and type its code instead.
              </p>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

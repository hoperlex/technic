import { useEffect, useState } from 'react';
import { Button } from 'antd';
import { useLocation } from 'react-router';
import { isSsoUnavailable } from '@shared/api';
import { SsoLoginNotice } from './SsoLoginNotice';
import { enterThroughSso, readSsoEntry, spendSsoSuppressOnce, useSsoConfig } from './ssoLogin';

// A drawn divider, not antd's `Divider`: that component alone pulled a chunk of its own into the
// entry's closure, which is budgeted to the byte.
const DIVIDER = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  margin: '16px 0',
  color: 'rgba(128, 128, 128, 0.9)',
} as const;
const RULE = { flex: 1, border: 0, borderTop: '1px solid rgba(128, 128, 128, 0.3)' } as const;

interface FromState {
  from?: { pathname?: string; search?: string; hash?: string };
}

/**
 * The su10 part of the login page (D2, D3, A13): the words of `?sso_error=`, the button above the
 * form, and the decision to leave for su10 before the form is shown.
 *
 * `leaving` is the page's own guess that this visit might leave (the marker, or a foreign
 * referrer), made in the entry chunk without the server's word. While it holds the page draws a
 * spinner and this component draws nothing; it settles the guess — `onStay` when the visit stays,
 * `location.assign` when it goes. Once the page has the form on screen it only draws the head.
 */
export function SsoLoginHead({ leaving, onStay }: { leaving: boolean; onStay: () => void }) {
  const location = useLocation();
  const { config, pending } = useSsoConfig();
  // Read once: the waiver is spent right below, and a re-render must not turn «blocked» into «go».
  const ssoDown = isSsoUnavailable();
  const [entry] = useState(() => readSsoEntry(location.search, ssoDown));
  useEffect(() => {
    spendSsoSuppressOnce();
  }, []);

  // Where su10 takes the person after signing in: the page they were on when the portal sent them
  // here, query and hash included (the server accepts only a relative path and falls back to `/`).
  const from = (location.state as FromState | null)?.from;
  const returnUrl = from?.pathname ? `${from.pathname}${from.search ?? ''}${from.hash ?? ''}` : '/';

  const sso = config?.enabled ? config : null;
  // The marker of a previous su10 sign-in, or an arrival from su10's own pages (A13).
  const go =
    leaving &&
    !entry.blocked &&
    !!sso &&
    (entry.marker ||
      (entry.referrerOrigin !== null && sso.entryOrigins.includes(entry.referrerOrigin)));
  useEffect(() => {
    if (go && sso) enterThroughSso(sso.loginPath, returnUrl, true);
    else if (leaving && (entry.blocked || !pending)) onStay();
    // The page reads `leaving` once; the rest is fixed while `go` holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go, leaving, pending]);

  if (leaving) return null;
  const ssoError = new URLSearchParams(location.search).get('sso_error');
  return (
    <>
      {(ssoError || ssoDown) && <SsoLoginNotice code={ssoError ?? 'unavailable'} />}
      {sso && (
        <>
          <Button
            size="large"
            block
            onClick={() => enterThroughSso(sso.loginPath, returnUrl, false)}
          >
            Войти через su10
          </Button>
          <div style={DIVIDER}>
            <hr style={RULE} />
            или
            <hr style={RULE} />
          </div>
        </>
      )}
    </>
  );
}

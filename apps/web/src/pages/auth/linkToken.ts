import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

/**
 * The one-time token of a mail link (email confirmation, password reset).
 *
 * New letters carry it in the fragment (`#token=…`), which never leaves the browser: it is neither
 * in the request line both nginx proxies log nor in the `Referer` of the page's own API calls.
 * Letters sent before 21.12.2026 carry `?token=…`; such a link still works, and the token is moved
 * into the fragment at once, so the page's later requests stop quoting it and a reload still finds
 * it. The request that opened an old link was logged already — that cannot be undone here.
 */
export function useLinkToken(): string {
  const location = useLocation();
  const navigate = useNavigate();
  const [token] = useState(() => readLinkToken(location.search, location.hash));

  const inQuery = new URLSearchParams(location.search).has('token');
  useEffect(() => {
    if (!inQuery) return;
    const search = new URLSearchParams(location.search);
    search.delete('token');
    const rest = search.toString();
    navigate(
      {
        pathname: location.pathname,
        search: rest ? `?${rest}` : '',
        hash: token ? `token=${encodeURIComponent(token)}` : '',
      },
      { replace: true },
    );
  }, [inQuery, location.pathname, location.search, navigate, token]);

  return token;
}

export function readLinkToken(search: string, hash: string): string {
  const fromHash = new URLSearchParams(hash.replace(/^#/u, '')).get('token');
  if (fromHash) return fromHash;
  return new URLSearchParams(search).get('token') ?? '';
}

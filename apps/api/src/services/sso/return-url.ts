/**
 * The longest `returnUrl` the sign-in keeps; a longer one becomes `/`.
 *
 * The standard says 2000, but this portal keeps the value in a cookie (the encrypted state of the
 * sign-in), up to five at once, and the browser sends all of them with EVERY request: five cookies of
 * a 2000-character path are ~17 KB, past the header limits of nginx (8 KB) and Node (16 KB), and a
 * person who opened a few long links would get 400s from every page until the cookies expired.
 * 512 characters keep one cookie near 1 KB. Real pages of the portal are a path and a short query.
 */
const RETURN_URL_MAX = 512;

/**
 * The page to land on after a su10 sign-in, restricted to a path of THIS portal (ADR 0266).
 *
 * The value arrives in a query string anyone can craft, and the callback redirects to it after a
 * successful sign-in: an absolute address would make the portal an open redirect that ends on a
 * page the victim trusts because they just signed in. So only a relative path is accepted — it
 * starts with `/`, not `//` (a scheme-relative address) and not `/\` (browsers read the backslash
 * as a slash) — and everything else, whatever was meant, becomes `/`. Control characters are
 * refused too: a CR or LF would be an injected header on the redirect.
 */
export function safeReturnUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (raw.length === 0 || raw.length > RETURN_URL_MAX) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return '/';
  return raw;
}

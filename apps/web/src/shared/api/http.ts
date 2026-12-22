/**
 * The portal's HTTP client: a request that knows what to do with a refusal of the session, and the
 * three ways to read an answer — JSON, a blob and a file saved to disk.
 *
 * The session itself is not here. The tab holds no credential (ADR 0261): the session is a cookie,
 * the number and the account of it live in `session.ts`, the sequence that asks the server about
 * it in `sessionCheck.ts`, and the single request with no judgement in `transport.ts`. This module
 * only decides what a 401 and a 403 `csrf_failed` mean for the request that met them.
 */
import {
  PORTAL_SESSION_ERROR_CODES,
  SSO_IDLE_ERROR_CODE,
  SSO_NO_ACCESS_ERROR_CODE,
} from './portalSession';
import { checkSession, settleCheck } from './sessionCheck';
import {
  currentGeneration,
  currentUserId,
  endForNoAccess,
  reloadForAccountSwitch,
} from './session';
import {
  isApiError,
  readMe,
  sendRequest,
  SERVER_UNREACHABLE_CODE,
  SERVER_UNREACHABLE_MESSAGE,
  type ApiError,
  type RequestOptions,
} from './transport';

export {
  isApiError,
  mayHaveCommittedWrite,
  SERVER_UNREACHABLE_CODE,
  SERVER_UNREACHABLE_MESSAGE,
  type ApiError,
  type RequestOptions,
} from './transport';

/** A request with the session's recoveries and the reading of its refusal; callers read the body. */
async function request(path: string, options: RequestOptions): Promise<Response> {
  // Taken BEFORE the request: during it the person may sign out and somebody else may sign in, and
  // then «the session could not be confirmed» belongs to the previous one, not to the current.
  const startedAt = currentGeneration();
  const expectedUser = currentUserId();
  try {
    return await sendRequest(path, options);
  } catch (error) {
    // A tab with no account has no session to confirm or to end: the refusal is the answer.
    if (!isApiError(error) || expectedUser === null) throw error;
    // An su10 session refusing a background request for inactivity is not an ended session: nothing
    // was revoked, and the transport has already paused the background requests until the person
    // acts (`readRefusal`). The re-check below would be a background request itself.
    if (error.status === 401 && error.code === SSO_IDLE_ERROR_CODE) throw error;
    if (error.status === 401 && !options.noRecheck) {
      /*
       * Before the session is declared over, the browser's current cookies are asked once, with the
       * same sequence a tab bootstraps with (ADR 0261, decision 9).
       *
       * If it ends in a 200 for the same account while the session number is unchanged, the request
       * left with a cookie that another tab has replaced since (a password changed in another tab,
       * an exchange): it is repeated once. A 401 is decided before the handler runs, so the repeat
       * never writes twice. Only a refusal from the sequence itself ends the session; another
       * account found by it is an account switch, which reloads (`settleCheck`).
       */
      const verdict = settleCheck(await checkSession(), startedAt, expectedUser);
      if (verdict === 'alive') return sendRequest(path, options);
      if (verdict === 'unavailable') {
        /*
         * The server could not say whether the session is alive (a failover, a dropped connection,
         * a maintenance window). The person stays on the screen with the form they were filling,
         * and only this action fails: the next request after recovery gets its 401 again and
         * checks by itself. The 401 at hand would read «Требуется авторизация», which is not what
         * happened.
         */
        throw {
          code: SERVER_UNREACHABLE_CODE,
          message: SERVER_UNREACHABLE_MESSAGE,
          status: 503,
        } as ApiError;
      }
      // The session is over, another account took the browser, or the check could not tell: the
      // refusal stands (`settleCheck` has ended the session or started the reload where that is
      // due).
    } else if (error.status === 403 && error.code === SSO_NO_ACCESS_ERROR_CODE) {
      // The su10 session lost its access role and the server has revoked it: nothing to re-check.
      // Only for the session the request was sent in, like the refusals below.
      endForNoAccess(startedAt);
    } else if (error.status === 403 && error.code === PORTAL_SESSION_ERROR_CODES.accountMismatch) {
      /*
       * The request named the account this tab shows (`X-Expected-User`), and the session of the
       * browser belongs to another — somebody signed in as another account in another tab, and
       * cookies are shared. Nothing was written. The tab starts over under the account that is
       * really there and never repeats the request: repeating it under the other person's cookie is
       * exactly what the claim exists to prevent. Only for the session the request was sent in: a
       * refusal that comes back after this tab itself signed out and in belongs to the previous
       * session, and nothing is left to disagree with.
       */
      if (currentGeneration() === startedAt) reloadForAccountSwitch();
    } else if (error.status === 403 && error.code === PORTAL_SESSION_ERROR_CODES.csrfFailed) {
      /*
       * The CSRF cookie is lost or stale. The recovery is `/auth/me` alone, which re-issues it — not
       * the whole sequence: the session is live, so there is no exchange and nothing to rotate. The
       * request is repeated once, and only for the same account with the session number unchanged.
       * The refusal is decided before the handler runs, so nothing was written; a second refusal is
       * an error. (`origin_mismatch` is never retried: it is a drifted server configuration, and
       * repeating changes nothing.)
       */
      if (settleCheck(await readMe(), startedAt, expectedUser) === 'alive') {
        return sendRequest(path, options);
      }
    }
    throw error;
  }
}

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const res = await request(path, options);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * The answer as a file, not JSON. The waybill print needs it (ADR 0041): the form arrives as a PDF
 * and has to be shown to the frame from the tab's memory (`blob:`), not by the address of the API.
 * In development the API sits on another port, and a frame of a foreign origin cannot be printed —
 * a copy of our own prints the same everywhere and never lands on disk.
 */
export async function apiFetchBlob(path: string, options: RequestOptions = {}): Promise<Blob> {
  const res = await request(path, options);
  return res.blob();
}

/** The file name from `Content-Disposition`: the server knows best what the document is called. */
function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  // `filename*=UTF-8''...` is how the server sends Cyrillic; a plain `filename=` is parsed next.
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      /* a broken encoding is ignored — there is a fallback name below */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? null;
}

/**
 * Download a protected file. The cookie carries the session, so a link would be authenticated too;
 * the file still goes through a request of the API, and not through an `href`, for the error
 * handling: a refusal, the maintenance screen, the version gate and the session check are
 * conversations the portal holds itself, while a navigation would show the raw JSON of a refusal in
 * a new tab instead of a file. The bytes are then handed to the disk from the tab's memory.
 *
 * Request attachments are not downloaded this way: the server gives a presigned S3 link that
 * authorizes itself and lives for minutes. Here there is nothing to give away — the form is built on
 * the fly.
 */
export async function apiDownload(
  path: string,
  fallbackName: string,
  options: RequestOptions = {},
): Promise<void> {
  const res = await request(path, options);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filenameFromDisposition(res.headers.get('content-disposition')) ?? fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Released not at once: Safari starts saving only after control returns to the loop.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

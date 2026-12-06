// Session token handling. The server opens `http://127.0.0.1:PORT/#token=<token>`; the token lives in
// the URL fragment so it never reaches logs or the Referer header. We move it to sessionStorage and
// strip it from the visible URL.

export const TOKEN_STORAGE_KEY = 'rowtrail.token';
const FRAGMENT_PARAM = 'token';

export interface TokenEnv {
  location: Pick<Location, 'hash' | 'pathname' | 'search'>;
  history: Pick<History, 'replaceState' | 'state'>;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
}

/** Splits `#token=abc&x=1` into the token and the remaining fragment (`#x=1`, or `''`). */
export function extractTokenFromHash(hash: string): { token: string | null; rest: string } {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return { token: null, rest: '' };
  const params = new URLSearchParams(raw);
  const token = params.get(FRAGMENT_PARAM);
  if (token === null) return { token: null, rest: hash };
  params.delete(FRAGMENT_PARAM);
  const restParams = params.toString();
  return { token: token === '' ? null : token, rest: restParams ? `#${restParams}` : '' };
}

export function consumeTokenFragment(env: TokenEnv): string | null {
  const { token, rest } = extractTokenFromHash(env.location.hash);
  if (token) env.storage.setItem(TOKEN_STORAGE_KEY, token);
  if (env.location.hash.length > 1 && rest !== env.location.hash) {
    env.history.replaceState(env.history.state, '', `${env.location.pathname}${env.location.search}${rest}`);
  }
  return token;
}

/**
 * Resolves the API token at startup:
 * 1. `#token=` in the URL fragment (stored in sessionStorage, then removed from the visible URL);
 * 2. a token previously stored in sessionStorage (e.g. after a reload);
 * 3. the dev token (only passed in dev builds).
 */
export function initToken(env: TokenEnv, devToken?: string): string | null {
  const token = consumeTokenFragment(env);
  if (token) return token;
  const stored = env.storage.getItem(TOKEN_STORAGE_KEY);
  if (stored) return stored;
  return devToken ? devToken : null;
}

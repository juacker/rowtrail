import { describe, expect, it, vi } from 'vitest';
import { extractTokenFromHash, initToken, TOKEN_STORAGE_KEY, type TokenEnv } from './token';

function makeEnv(hash: string, stored: string | null = null) {
  const store = new Map<string, string>();
  if (stored !== null) store.set(TOKEN_STORAGE_KEY, stored);
  const replaceState = vi.fn();
  const env: TokenEnv = {
    location: { hash, pathname: '/', search: '?x=1' },
    history: { state: null, replaceState },
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
  };
  return { env, store, replaceState };
}

describe('extractTokenFromHash', () => {
  it('extracts the token and keeps other fragment params', () => {
    expect(extractTokenFromHash('#token=abc123')).toEqual({ token: 'abc123', rest: '' });
    expect(extractTokenFromHash('#token=abc&view=graph')).toEqual({ token: 'abc', rest: '#view=graph' });
    expect(extractTokenFromHash('#view=graph')).toEqual({ token: null, rest: '#view=graph' });
    expect(extractTokenFromHash('')).toEqual({ token: null, rest: '' });
  });
});

describe('initToken', () => {
  it('stores the fragment token and removes it from the visible URL', () => {
    const { env, store, replaceState } = makeEnv('#token=deadbeef');
    expect(initToken(env)).toBe('deadbeef');
    expect(store.get(TOKEN_STORAGE_KEY)).toBe('deadbeef');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?x=1');
  });

  it('preserves the fragment when storage rejects the token', () => {
    const { env, replaceState } = makeEnv('#token=new');
    env.storage.setItem = () => { throw new Error('Storage unavailable'); };
    expect(() => initToken(env)).toThrow('Storage unavailable');
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('prefers a fresh fragment token over a stored one', () => {
    const { env, store } = makeEnv('#token=new', 'old');
    expect(initToken(env)).toBe('new');
    expect(store.get(TOKEN_STORAGE_KEY)).toBe('new');
  });

  it('falls back to sessionStorage, then to the dev token', () => {
    expect(initToken(makeEnv('', 'stored').env, 'dev')).toBe('stored');
    expect(initToken(makeEnv('').env, 'dev')).toBe('dev');
    expect(initToken(makeEnv('').env)).toBeNull();
  });

  it('does not touch the URL when there is no token in the fragment', () => {
    const { env, replaceState } = makeEnv('#view=graph');
    initToken(env);
    expect(replaceState).not.toHaveBeenCalled();
  });
});

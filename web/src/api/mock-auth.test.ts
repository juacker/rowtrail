// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { consumeTokenFragment, TOKEN_STORAGE_KEY } from './token';

afterEach(() => {
  vi.unstubAllEnvs();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

it.each(['custom-development-token', ''])('authenticates mock requests before and after replacing a stale token (%s)', async (configured) => {
  vi.stubEnv('VITE_MOCK', '1');
  vi.stubEnv('VITE_DEV_TOKEN', configured);
  vi.resetModules();
  const { createApi } = await import('./index');
  const api = await createApi();
  const initial = await api.listConnections();
  expect(initial.length).toBeGreaterThan(0);
  sessionStorage.setItem(TOKEN_STORAGE_KEY, 'expired');
  await expect(api.listConnections()).rejects.toMatchObject({ status: 401 });
  expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe('expired');
  history.replaceState(null, '', `/#token=${configured || 'rowtrail-browser-mock'}`);
  consumeTokenFragment({ location, history, storage: sessionStorage });
  await expect(api.listConnections()).resolves.toEqual(initial);
});

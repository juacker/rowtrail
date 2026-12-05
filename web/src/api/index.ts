import { createApiClient, type ApiClient } from './client';
import { initToken, TOKEN_STORAGE_KEY } from './token';

export { ApiError } from './errors';
export type { ApiClient } from './client';
export type * from './types';

/** True when the bundle was built with VITE_MOCK=1. */
export const MOCK_MODE = import.meta.env.VITE_MOCK === '1';
// `vite build --mode development` includes the dev values. A production-mode build excludes
// them even with NODE_ENV=development because Vite mode controls this switch.
const developmentMode = import.meta.env.MODE === 'development';

/**
 * Creates the API client for the running app. With VITE_MOCK=1 requests are answered by the
 * in-browser mock; the dynamic import sits behind a build-time constant, so production builds
 * contain no mock code or data.
 */
export async function createApi(): Promise<ApiClient> {
  const devToken = developmentMode ? import.meta.env.VITE_DEV_TOKEN : undefined;
  initToken({ location: window.location, history: window.history, storage: window.sessionStorage }, devToken);
  const getToken = () => window.sessionStorage.getItem(TOKEN_STORAGE_KEY) || devToken || null;

  if (MOCK_MODE) {
    const { mockFetch, MOCK_TOKEN } = await import('../mock/server');
    return createApiClient({ baseUrl: '', getToken: () => getToken() ?? MOCK_TOKEN, fetchFn: mockFetch });
  }

  return createApiClient({
    baseUrl: developmentMode ? (import.meta.env.VITE_API_BASE ?? '') : '',
    getToken,
    fetchFn: (input, init) => window.fetch(input, init),
  });
}

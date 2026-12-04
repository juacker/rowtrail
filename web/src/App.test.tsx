// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { SearchResponse } from './api';
import { TOKEN_STORAGE_KEY } from './api/token';

function results(label: string): SearchResponse {
  const row = { entity: 'people', label, key: { id: 1 }, row: { name: label } };
  return { hits: [{ entity: row.entity, column: 'name', row }], query_kind: 'text', searched: 1, elapsed_ms: 1, errors: [], truncated: false };
}

async function openApp(action: (path: string) => Promise<Response>) {
  vi.stubGlobal('fetch', (path: string) => {
    switch (path) {
      case '/api/health': return Promise.resolve(Response.json({ ok: true, version: 'test' }));
      case '/api/connections': return Promise.resolve(Response.json([]));
      case '/api/schema': return Promise.resolve(Response.json({ entities: [], relations: [] }));
      default: return action(path);
    }
  });
  render(<App />);
  await screen.findByText('vtest');
  return userEvent.setup();
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('keeps the second search result when the first response arrives last', async () => {
  let finishFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => { finishFirst = resolve; });
  const search = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(Response.json(results('New match')));
  const user = await openApp(search);
  const input = screen.getByRole('searchbox');
  await user.type(input, 'first{Enter}');
  await user.clear(input);
  await user.type(input, 'second{Enter}');
  await screen.findByRole('button', { name: /New match/ });
  await act(async () => { finishFirst(Response.json(results('Old match'))); await first; });
  expect(screen.getByRole('button', { name: /New match/ })).toBeDefined();
  expect(screen.queryByText('Old match')).toBeNull();
});

it('replaces the relations loading state with the request error', async () => {
  const user = await openApp((path) => Promise.resolve(path === '/api/search'
    ? Response.json(results('Person'))
    : Response.json({ error: { code: 'internal', message: 'Unavailable' } }, { status: 500 })));
  await user.type(screen.getByRole('searchbox'), 'person{Enter}');
  await user.click(await screen.findByRole('button', { name: /Person/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load relations');
  expect(screen.queryByText('Loading relations…')).toBeNull();
  expect(screen.queryByText('No relations.')).toBeNull();
});

it.each([
  [null, 'No access token'],
  ['stale', 'The server rejected the access token'],
] as const)('explains a 401 for session token %s', async (token, message) => {
  if (token) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  vi.stubGlobal('fetch', (path: string) => Promise.resolve(path === '/api/health'
    ? Response.json({ ok: true, version: 'test' })
    : Response.json({ error: { code: 'unauthorized', message: 'Unauthorized' } }, { status: 401 })));
  render(<App />);
  expect((await screen.findByRole('alert')).textContent).toContain(message);
});

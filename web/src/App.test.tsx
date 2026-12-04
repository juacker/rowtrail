// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { SearchResponse } from './api';
import { TOKEN_STORAGE_KEY } from './api/token';

function results(...labels: string[]): SearchResponse {
  const hits = labels.map((label, index) => {
    const row = { entity: 'people', label, key: { id: index + 1 }, row: { name: label } };
    return { entity: row.entity, column: 'name', row };
  });
  return { hits, query_kind: 'text', searched: 1, elapsed_ms: 1, errors: [], truncated: false };
}

function pendingResponse() {
  let finish!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { finish = resolve; });
  return { promise, finish };
}

function neighbor(target: string) {
  return Response.json({ groups: [{ relation: 'owner', direction: 'outgoing', target_entity: target, count: 1 }] });
}

async function openApp(action: (path: string, init: RequestInit) => Promise<Response>) {
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    switch (path) {
      case '/api/health': return Promise.resolve(Response.json({ ok: true, version: 'test' }));
      case '/api/connections': return Promise.resolve(Response.json([]));
      case '/api/schema': return Promise.resolve(Response.json({ entities: [], relations: [] }));
      default: return action(path, init);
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
  const first = pendingResponse();
  const search = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json(results('New match')));
  const user = await openApp(search);
  const input = screen.getByRole('searchbox');
  await user.type(input, 'first{Enter}');
  await user.clear(input);
  await user.type(input, 'second{Enter}');
  await screen.findByRole('button', { name: /New match/ });
  await act(async () => { first.finish(Response.json(results('Old match'))); });
  expect(screen.getByRole('button', { name: /New match/ })).toBeDefined();
  expect(screen.queryByText('Old match')).toBeNull();
});

it('ignores a stale search failure while the second search is pending', async () => {
  const first = pendingResponse();
  const second = pendingResponse();
  const search = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const user = await openApp(search);
  const input = screen.getByRole('searchbox');
  await user.type(input, 'first{Enter}');
  await user.clear(input);
  await user.type(input, 'second{Enter}');
  await act(async () => { first.finish(new Response(null, { status: 500 })); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Searching…' })).toBeDefined();
  await act(async () => { second.finish(Response.json(results('Second match'))); });
  expect(screen.getByRole('button', { name: /Second match/ })).toBeDefined();
});

it.each([200, 500])('keeps Beta selected after a late Alpha neighbors response (%i)', async (status) => {
  const alpha = pendingResponse();
  const user = await openApp(async (path, init) => {
    if (path === '/api/search') return Response.json(results('Alpha', 'Beta'));
    if (path === '/api/neighbors') {
      return JSON.parse(String(init.body)).key.id === 1 ? alpha.promise : neighbor('Beta target');
    }
    throw new Error(`Unexpected request ${path}`);
  });
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  await user.click(await screen.findByRole('button', { name: /Alpha/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Beta/ }));
  await screen.findByText('Beta target');
  await act(async () => { alpha.finish(status === 200 ? neighbor('Alpha target') : new Response(null, { status })); });
  expect(screen.getByText('Beta target')).toBeDefined();
  expect(screen.queryByText('Alpha target')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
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

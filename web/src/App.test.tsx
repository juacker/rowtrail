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
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  function finish(response: Response) {
    resolve(response);
    return promise;
  }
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
  await act(() => first.finish(Response.json(results('Old match'))));
  expect(screen.getByRole('button', { name: /New match/ })).toBeDefined();
  expect(screen.queryByText('Old match')).toBeNull();
});

it('aborts the first search when a second search starts', async () => {
  const search = vi.fn<(path: string, init: RequestInit) => Promise<Response>>()
    .mockImplementationOnce((_path, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }))
    .mockResolvedValueOnce(Response.json(results('Second match')));
  const user = await openApp(search);
  const input = screen.getByRole('searchbox');
  await user.type(input, 'first{Enter}');
  const signal = search.mock.calls[0]?.[1].signal;
  expect(signal?.aborted).toBe(false);
  await user.clear(input);
  await user.type(input, 'second{Enter}');
  expect(signal?.aborted).toBe(true);
  await screen.findByRole('button', { name: /Second match/ });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('aborts the in-flight search on unmount', async () => {
  const pending = pendingResponse();
  const search = vi.fn<(path: string, init: RequestInit) => Promise<Response>>().mockReturnValue(pending.promise);
  const user = await openApp(search);
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  const signal = search.mock.calls[0]?.[1].signal;
  expect(signal?.aborted).toBe(false);
  cleanup();
  expect(signal?.aborted).toBe(true);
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
  await act(() => first.finish(new Response(null, { status: 500 })));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Searching…' })).toBeDefined();
  await act(() => second.finish(Response.json(results('Second match'))));
  expect(screen.getByRole('button', { name: /Second match/ })).toBeDefined();
});

it.each([200, 500])('keeps Beta selected after a late Alpha neighbors response (%i)', async (status) => {
  const alpha = pendingResponse();
  const user = await openApp(async (path, init) => {
    if (path === '/api/search') return Response.json(results('Alpha', 'Beta'));
    if (path === '/api/neighbors') {
      return init.body === JSON.stringify({ entity: 'people', key: { id: 1 } }) ? alpha.promise : neighbor('Beta target');
    }
    throw new Error(`Unexpected request ${path}`);
  });
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  await user.click(await screen.findByRole('button', { name: /Alpha/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Beta/ }));
  await screen.findByText('Beta target');
  await act(() => alpha.finish(status === 200 ? neighbor('Alpha target') : new Response(null, { status })));
  expect(screen.getByText('Beta target')).toBeDefined();
  expect(screen.queryByText('Alpha target')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shares one relations request when a loading row is reselected', async () => {
  const first = pendingResponse();
  const neighbors = vi.fn<() => Promise<Response>>().mockReturnValueOnce(first.promise);
  const user = await openApp((path) => path === '/api/search' ? Promise.resolve(Response.json(results('Alpha'))) : neighbors());
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  await user.click(await screen.findByRole('button', { name: /Alpha/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Alpha/ }));
  await act(() => first.finish(neighbor('Only target')));
  expect(await screen.findByText('Only target')).toBeDefined();
  expect(neighbors).toHaveBeenCalledOnce();
});

it('keeps the relations of the selected row when an earlier row answers last', async () => {
  const first = pendingResponse();
  const neighbors = vi.fn<() => Promise<Response>>().mockReturnValueOnce(first.promise).mockResolvedValueOnce(neighbor('Beta target'));
  const user = await openApp((path) => path === '/api/search' ? Promise.resolve(Response.json(results('Alpha', 'Beta'))) : neighbors());
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  await user.click(await screen.findByRole('button', { name: /Alpha/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Beta/ }));
  await screen.findByText('Beta target');
  await act(() => first.finish(neighbor('Alpha target')));
  expect(screen.getByText('Beta target')).toBeDefined();
  expect(screen.queryByText('Alpha target')).toBeNull();
});

it('retries a failed relations request when the row is selected again', async () => {
  const neighbors = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: { code: 'internal', message: 'Unavailable' } }, { status: 500 }))
    .mockResolvedValueOnce(neighbor('Current target'));
  const user = await openApp((path) => path === '/api/search' ? Promise.resolve(Response.json(results('Alpha'))) : neighbors());
  await user.type(screen.getByRole('searchbox'), 'people{Enter}');
  await user.click(await screen.findByRole('button', { name: /Alpha/ }));
  await screen.findByRole('alert');
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Alpha/ }));
  expect(await screen.findByText('Current target')).toBeDefined();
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

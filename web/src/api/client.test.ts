import { describe, expect, it } from 'vitest';
import { createApiClient, type FetchFn } from './client';
import { ApiError } from './errors';

function recorder(response: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn: FetchFn = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(response());
  };
  return { calls, fetchFn };
}

const header = (init: RequestInit | undefined, name: string) => (init?.headers as Record<string, string> | undefined)?.[name];

describe('createApiClient', () => {
  it('sends the bearer token on /api calls but not on /api/health', async () => {
    const { calls, fetchFn } = recorder(() => new Response(JSON.stringify([]), { status: 200 }));
    const api = createApiClient({ baseUrl: 'http://127.0.0.1:9000/', getToken: () => 'tok', fetchFn });
    await api.listConnections();
    await api.health();
    expect(calls[0]?.url).toBe('http://127.0.0.1:9000/api/connections');
    expect(header(calls[0]?.init, 'Authorization')).toBe('Bearer tok');
    expect(calls[1]?.url).toBe('http://127.0.0.1:9000/api/health');
    expect(header(calls[1]?.init, 'Authorization')).toBeUndefined();
  });

  it('posts JSON bodies and encodes connection ids', async () => {
    const { calls, fetchFn } = recorder(() => new Response(null, { status: 204 }));
    const api = createApiClient({ baseUrl: '', getToken: () => null, fetchFn });
    await api.deleteConnection('c/1');
    expect(calls[0]?.url).toBe('/api/connections/c%2F1');
    expect(calls[0]?.init.method).toBe('DELETE');
    expect(header(calls[0]?.init, 'Authorization')).toBeUndefined();
  });

  it('turns the error body into a typed ApiError', async () => {
    const { fetchFn } = recorder(
      () => new Response(JSON.stringify({ error: { code: 'unsupported_url', message: 'nope' } }), { status: 400 }),
    );
    const api = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn });
    const err = await api.addConnection({ url: 'ftp://x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, code: 'unsupported_url', message: 'nope' });
  });

  it('reports non-JSON errors and network failures', async () => {
    const bad = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn: recorder(() => new Response('oops', { status: 502 })).fetchFn });
    await expect(bad.schema()).rejects.toMatchObject({ status: 502, code: 'bad_response' });
    const down = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn: () => Promise.reject(new TypeError('Failed to fetch')) });
    await expect(down.schema()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  });
});

it('posts only the optional picker name and treats 204 as cancellation', async () => {
  const { calls, fetchFn } = recorder(() => new Response(null, { status: 204 }));
  const api = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn });
  await expect(api.pickSqlite()).resolves.toBeUndefined();
  await expect(api.pickSqlite('Books')).resolves.toBeUndefined();
  expect(calls.map(({ init }) => init.body)).toEqual(['{}', '{"name":"Books"}']);
  for (const { url, init } of calls) {
    expect(url).toBe('/api/connections/pick-sqlite');
    expect(init.method).toBe('POST');
    expect(header(init, 'Content-Type')).toBe('application/json');
    expect(header(init, 'Authorization')).toBe('Bearer t');
  }
});

// @vitest-environment jsdom
import { act, cleanup, isInaccessible, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { createApi, type ConnectionInfo } from './api';
import { TOKEN_STORAGE_KEY } from './api/token';
import { GraphStore } from './graph/store';

const info: ConnectionInfo = { id: 'c1', name: 'Books', engine: 'sqlite', database: 'books.db', entity_count: 0,
  readonly: { session_enforced: true, user_can_write: false, notes: ['Opened in read-only mode.'] } };
const schema = { entities: [], relations: [] };

function open(handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn((path: string, init: RequestInit) => Promise.resolve(path === '/api/health'
    ? Response.json({ ok: true, version: 'test' }) : handler(path, init)));
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  return { fetch, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

function changeHash(hash: string) {
  act(() => {
    history.replaceState({ view: 1 }, '', `/?tab=1${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

it('reads the current bearer token on each request from the same client', async () => {
  const fetch = vi.fn<(path: string, init: RequestInit) => Promise<Response>>().mockImplementation(() => Promise.resolve(Response.json([])));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(TOKEN_STORAGE_KEY, 'first');
  const api = await createApi();
  await api.listConnections();
  sessionStorage.setItem(TOKEN_STORAGE_KEY, 'second');
  await api.listConnections();
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get('Authorization'))).toEqual(['Bearer first', 'Bearer second']);
});

it('keeps the rejected token until a fresh link reloads the catalog in the same tab', async () => {
  sessionStorage.setItem(TOKEN_STORAGE_KEY, 'old');
  const { fetch } = open((path, init) => new Headers(init.headers).get('Authorization') === 'Bearer new'
    ? Response.json(path === '/api/schema' ? schema : [info])
    : Response.json({ error: { code: 'unauthorized', message: 'Unauthorized' } }, { status: 401 }));
  expect((await screen.findByRole('alert')).textContent).toContain('current link printed by the server');
  expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe('old');
  changeHash('#view=list');
  expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe('old');
  expect(location.hash).toBe('#view=list');
  expect(fetch).toHaveBeenCalledTimes(3);
  changeHash('#token=new&view=list');
  await screen.findByText('Books');
  expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe('new');
  expect(location.pathname + location.search + location.hash).toBe('/?tab=1#view=list');
  expect(history.state).toEqual({ view: 1 });
  for (const endpoint of ['/api/schema', '/api/connections']) {
    expect(fetch.mock.calls.filter(([path]) => path === endpoint).map(([, init]) => new Headers(init.headers).get('Authorization')))
      .toEqual(['Bearer old', 'Bearer new']);
  }
});

it('shows the connection URL as plain text with autofill off', async () => {
  open((path) => Response.json(path === '/api/schema' ? schema : []));
  const input = await screen.findByLabelText<HTMLInputElement>('Connection URL');
  expect(input.type).toBe('text');
  expect(input.autocomplete).toBe('off');
});

it.each([[201, ''], [400, 'Unsupported scheme'], [502, 'Connection refused']] as const)(
  'submits a private connection URL and clears it on HTTP %i', async (status, message) => {
    const url = 'mysql://reader:opaque-secret@db.invalid/books';
    let added = false;
    const { user, fetch } = open((path, init) => {
      if (init.method === 'POST') {
        added = status === 201;
        return Response.json(added ? info : { error: { code: status === 400 ? 'unsupported_url' : 'connect_failed', message } }, { status });
      }
      return Response.json(path === '/api/schema' ? schema : added ? [info] : []);
    });
    await screen.findByRole('heading', { name: 'Connect your first database' });
    expect(screen.getAllByText('Coming soon')).toHaveLength(3);
    const input = screen.getByLabelText<HTMLInputElement>('Connection URL');
    const before = location.href;
    const entries = history.length;
    await user.type(input, url);
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    if (status === 201) {
      await screen.findByText('Books');
      expect(screen.queryByLabelText('Connection URL')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Add connection' }));
      expect(screen.getByLabelText<HTMLInputElement>('Connection URL').value).toBe('');
    } else {
      expect((await screen.findByRole('alert')).textContent).toBe(message);
    }
    expect(fetch.mock.calls.find(([, init]) => init.method === 'POST')).toMatchObject(['/api/connections', { body: JSON.stringify({ url }) }]);
    expect(input.value).toBe('');
    expect(document.body.innerHTML + JSON.stringify(sessionStorage) + JSON.stringify(localStorage) + JSON.stringify(history.state)).not.toContain('opaque-secret');
    expect(location.href).toBe(before);
    expect(history.length).toBe(entries);
  },
);

it('shows each session guarantee, privilege check, and server note per connection', async () => {
  const connections = [info, { ...info, id: 'c2', readonly: { ...info.readonly, user_can_write: true } },
    { ...info, id: 'c3', readonly: { ...info.readonly, session_enforced: false, user_can_write: null } }];
  open((path) => Response.json(path === '/api/schema' ? schema : connections));
  const safe = within(await screen.findByTestId('connection-c1'));
  expect(safe.getByText('Read-only session').className).toContain('flag-ok');
  expect(safe.queryByText(/could write|verify/i)).toBeNull();
  expect(safe.getByText(info.readonly.notes[0]!)).toBeDefined();
  expect(within(screen.getByTestId('connection-c2')).getByText('This user could write').className).toContain('flag-warn');
  const unknown = within(screen.getByTestId('connection-c3'));
  expect(unknown.getByText('Not read-only').className).toContain('flag-error');
  expect(unknown.getByText('Could not verify the user’s write access').className).toContain('flag-warn');
});

it.each([
  [true, false, ['Read-only session']],
  [true, true, ['Read-only session', 'This user could write']],
  [false, null, ['Not read-only', 'Could not verify the user’s write access']],
] as const)('keeps status visible while toggling a connection from the keyboard (%s, %s)', async (session_enforced, user_can_write, labels) => {
  const connections = [{ ...info, readonly: { ...info.readonly, session_enforced, user_can_write } }, { ...info, id: 'c2', name: 'Movies' }];
  const entities = [{ id: 'c1:main.people', connection_id: 'c1', display_name: 'People', row_estimate: null }];
  const { user } = open((path) => Response.json(path === '/api/schema' ? { ...schema, entities } : connections));
  const row = within(await screen.findByTestId('connection-c1'));
  const toggle = row.getByRole('button', { name: 'Books', expanded: true });
  screen.getByRole('button', { name: 'Add connection' }).focus();
  await user.tab();
  expect(document.activeElement).toBe(toggle);
  await user.keyboard('{Enter}');
  expect(row.getByRole('button', { name: 'Books', expanded: false })).toBe(toggle);
  expect(isInaccessible(row.getByText('People'))).toBe(true);
  for (const label of ['sqlite', ...labels]) expect(isInaccessible(row.getByText(label))).toBe(false);
  expect(screen.getByRole('button', { name: 'Movies', expanded: true })).toBeDefined();
  await user.keyboard(' ');
  expect(row.getByRole('button', { name: 'Books', expanded: true })).toBe(toggle);
  expect(isInaccessible(row.getByText('People'))).toBe(false);
});

const hiddenError = 'Could not add the connection. Details were hidden because they may include the URL.';
const privateUrl = 'postgres://reader:p%40ss%2Fword@db.invalid/books';

it.each([
  ['full URL', privateUrl, `Rejected ${privateUrl}`, 'Rejected •••'],
  ['standalone password', privateUrl, 'Rejected p@ss/word', 'Rejected •••'],
  ['normalized URL', privateUrl, 'Rejected POSTGRES://reader:p%40ss%2fword@DB.INVALID/books', hiddenError],
  ['encoded password', privateUrl, 'Rejected p%40ss%2fword', hiddenError],
  ['normalized passwordless URL', 'postgres://reader@db.invalid/books', 'Rejected POSTGRES://reader@DB.INVALID/books', hiddenError],
  ['URL-only message', privateUrl, privateUrl, hiddenError],
  ['query password', 'postgres://db.invalid/books?password=p%40ss%2Fword', 'Rejected p@ss/word', 'Rejected •••'],
])('redacts a %s in a connection error', async (_, url, message, expected) => {
  const { user } = open((path, init) => init.method === 'POST'
    ? Response.json({ error: { code: 'connect_failed', message } }, { status: 502 })
    : Response.json(path === '/api/schema' ? schema : []));
  await user.type(await screen.findByLabelText('Connection URL'), url);
  await user.click(screen.getByRole('button', { name: 'Add connection' }));
  expect((await screen.findByRole('alert')).textContent).toBe(expected);
  expect(document.body.innerHTML).not.toMatch(/db\.invalid|p(?:@|%40)ss(?:\/|%2f)word/i);
});

it('focuses the URL field and shows a safe error when URL.canParse is unavailable', async () => {
  const { user } = open((path, init) => init.method === 'POST'
    ? Response.json({ error: { code: 'connect_failed', message: 'Connection refused' } }, { status: 502 })
    : Response.json(path === '/api/schema' ? schema : []));
  const url = await screen.findByLabelText('Connection URL');
  vi.stubGlobal('URL', Object.defineProperty(class extends URL {}, 'canParse', { value: undefined }));
  await user.type(url, 'sqlite://books.db');
  await user.click(screen.getByRole('button', { name: 'Add connection' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Connection refused');
  expect(document.activeElement).toBe(url);
});

it.each(['add', 'remove'])('retries the catalog refresh after a successful %s without repeating the action', async (action) => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const other = { ...info, id: 'c2', name: 'Movies' };
  let connections = action === 'add' ? [info] : [info, other];
  let writes = 0;
  let failRefresh = true;
  let finishRetry: () => void = () => { throw new Error('Retry did not request the schema'); };
  const { user, fetch } = open((path, init) => {
    if (init.method === 'POST') { writes++; connections = [info, other]; return Response.json(other, { status: 201 }); }
    if (init.method === 'DELETE') { writes++; connections = [info]; return new Response(null, { status: 204 }); }
    if (path === '/api/schema') {
      if (writes && failRefresh) return Response.json({ error: { code: 'unavailable', message: 'Try again later' } }, { status: 503 });
      if (writes) return new Promise<Response>((resolve) => {
        finishRetry = () => resolve(Response.json(schema));
      });
      return Response.json(schema);
    }
    return Response.json(connections);
  });
  await screen.findByText('Books');
  if (action === 'add') {
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Add connection' }));
  } else {
    await user.click(screen.getByRole('button', { name: 'Remove Movies' }));
  }
  const panel = within(screen.getByRole('complementary', { name: 'Connections' }));
  expect((await panel.findByRole('alert')).textContent).toContain('Try again later');
  expect(panel.queryByRole('button', { name: 'Movies' }) !== null).toBe(action === 'add');
  expect(screen.getByRole<HTMLInputElement>('searchbox').disabled).toBe(false);
  failRefresh = false;
  const prior = fetch.mock.calls.length;
  await user.click(panel.getByRole('button', { name: 'Retry refresh' }));
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Add connection' }).disabled).toBe(true);
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Remove Books' }).disabled).toBe(true);
  finishRetry();
  await waitFor(() => expect(panel.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(panel.getByRole('heading', { name: 'Connections' }));
  expect(fetch.mock.calls.slice(prior).map(([path]) => path)).toEqual(['/api/connections', '/api/schema']);
  expect(writes).toBe(1);
});

it('focuses the new connection after submitting the first-run form', async () => {
  let added = false;
  const { user } = open((path, init) => {
    if (init.method === 'POST') {
      added = true;
      return Response.json(info, { status: 201 });
    }
    return Response.json(path === '/api/schema' ? schema : added ? [info] : []);
  });
  await user.type(await screen.findByLabelText('Connection URL'), 'sqlite://books.db{Enter}');
  const toggle = await screen.findByRole('button', { name: 'Books', expanded: true });
  expect(document.activeElement).toBe(toggle);
});

it('moves keyboard focus into the add form and to a neighbour or Add after removal', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  let connections = [info, { ...info, id: 'c2', name: 'Movies' }, { ...info, id: 'c3', name: 'Albums' }];
  const { user } = open((path, init) => {
    if (init.method === 'DELETE') {
      connections = connections.filter((c) => !path.endsWith(`/${c.id}`));
      return new Response(null, { status: 204 });
    }
    return Response.json(path === '/api/schema' ? schema : connections);
  });
  const add = await screen.findByRole('button', { name: 'Add connection' });
  add.focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByLabelText('Connection name (optional)'));
  screen.getByRole('button', { name: 'Cancel' }).focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(add);
  for (const [remove, next] of [['Movies', 'Albums'], ['Albums', 'Add connection']] as const) {
    screen.getByRole('button', { name: `Remove ${remove}` }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: next })));
  }
});

it('labels a missing row estimate and preserves a zero estimate', async () => {
  const entities = [null, 0].map((row_estimate, i) => ({ id: `c1:main.t${i}`, connection_id: 'c1', display_name: `Table ${i}`, row_estimate }));
  open((path) => Response.json(path === '/api/schema' ? { ...schema, entities } : [info]));
  const dash = await screen.findByText('—');
  expect(isInaccessible(dash)).toBe(true);
  const entity = within(dash.closest('li')!);
  expect(isInaccessible(entity.getByText('Row count unknown'))).toBe(false);
  expect(isInaccessible(screen.getByText('0 rows'))).toBe(false);
});

it('confirms removal, drops only matching graph nodes, and refreshes both catalog endpoints', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const addRow = vi.spyOn(GraphStore.prototype, 'addRow');
  const other = { ...info, id: 'c10', name: 'Movies' };
  const rows = [info, other].map((c) => ({ entity: `${c.id}:main.people`, key: { id: 1 }, label: `${c.name} row`, row: {} }));
  let removed = false;
  const { fetch, user } = open((path, init) => {
    if (init.method === 'DELETE') { removed = true; return new Response(null, { status: 204 }); }
    if (path === '/api/schema') return Response.json({ entities: removed ? [] : [{ connection_id: info.id, id: rows[0]!.entity, display_name: 'People', row_estimate: null }], relations: [] });
    if (path === '/api/connections') return Response.json(removed ? [other] : [info, other]);
    if (path === '/api/search') return Response.json({ query_kind: 'text', hits: rows.map((row) => ({ row, entity: row.entity, column: 'title' })), errors: [] });
    return Response.json({ groups: [] });
  });
  await screen.findByText('People');
  await user.type(screen.getByRole('searchbox'), 'row{Enter}');
  for (const row of rows) {
    await user.click(await screen.findByRole('button', { name: new RegExp(row.label) }));
    await user.click(screen.getByRole('button', { name: '← Results' }));
  }
  const store: unknown = addRow.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  const graph = store.graph;
  expect(graph.order).toBe(2);
  const remove = screen.getByRole('button', { name: 'Remove Books' });
  await user.click(remove);
  expect(removed).toBe(false);
  await user.click(remove);
  expect(confirm).toHaveBeenCalledWith('Remove the connection “Books”?');
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toMatchObject([['/api/connections/c1', { method: 'DELETE' }]]);
  expect(graph.mapNodes((_, { row }) => row.entity)).toEqual([rows[1]!.entity]);
  expect(screen.queryByText('People')).toBeNull();
  expect(screen.queryByText('Books')).toBeNull();
  expect(fetch.mock.calls.slice(-2).map(([path]) => path)).toEqual(['/api/connections', '/api/schema']);
});

// @vitest-environment jsdom
import { act, cleanup, isInaccessible, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { createApi, type ConnectionInfo } from './api';
import { TOKEN_STORAGE_KEY } from './api/token';
import { createExplorer } from './graph/explore';
import { GraphStore, nodeEntity, type GroupNode } from './graph/store';

// jsdom has no WebGL canvas to click cards on, so tests drive the explorer the App created.
const explorers = vi.hoisted(() => [] as ReturnType<typeof createExplorer>[]);
vi.mock('./graph/explore', async (original) => {
  const actual = await original<typeof import('./graph/explore')>();
  return { ...actual, createExplorer: (...args: Parameters<typeof actual.createExplorer>) => {
    const explorer = actual.createExplorer(...args);
    explorers.push(explorer);
    return explorer;
  } };
});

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

/** Startup has loaded the connections and schema once search is enabled. */
async function ready() {
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('searchbox').disabled).toBe(false));
}

afterEach(() => {
  explorers.length = 0;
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
  ['repeated URL', privateUrl, `${privateUrl} (${privateUrl})`, hiddenError],
  ['repeated password', privateUrl, 'p@ss/word p@ss/word', hiddenError],
  ['password followed by punctuation', privateUrl, 'p@ss/word.', hiddenError],
  ['empty message', privateUrl, '', hiddenError],
  ['wordless message', privateUrl, '  …  ', hiddenError],
  ['password between symbols', privateUrl, '<p@ss/word>', hiddenError],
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

it('shows why a SQLite file could not be opened read-only', async () => {
  const message = 'Rowtrail could not open the database file read-only. Check that the file and its folder are readable.';
  const { user } = open((path, init) => init.method === 'POST'
    ? Response.json({ error: { code: 'cannot_open_readonly', message } }, { status: 502 })
    : Response.json(path === '/api/schema' ? schema : []));
  await user.type(await screen.findByLabelText('Connection URL'), 'sqlite:///data/books.db');
  await user.click(screen.getByRole('button', { name: 'Add connection' }));
  expect((await screen.findByRole('alert')).textContent).toBe(message);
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

it.each(['add', 'add while collapsed', 'remove'])('retries the catalog refresh after a successful %s without repeating the action', async (action) => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const other = { ...info, id: 'c2', name: 'Movies' };
  let connections = action !== 'remove' ? [info] : [info, other];
  let writes = 0;
  let refreshFailures = 0;
  let finishRetry: () => void = () => { throw new Error('Retry did not request the schema'); };
  const { user, fetch } = open((path, init) => {
    if (init.method === 'POST') { writes++; connections = [info, other]; return Response.json(other, { status: 201 }); }
    if (init.method === 'DELETE') { writes++; connections = [info]; return new Response(null, { status: 204 }); }
    if (path === '/api/schema') {
      if (writes && refreshFailures < 2) {
        refreshFailures++;
        return Response.json({ error: { code: 'unavailable', message: `Refresh failed ${refreshFailures}` } }, { status: 503 });
      }
      if (writes) return new Promise<Response>((resolve) => {
        finishRetry = () => resolve(Response.json(schema));
      });
      return Response.json(schema);
    }
    return Response.json(connections);
  });
  await screen.findByText('Books');
  const collapsed = action === 'add while collapsed';
  const toggle = screen.getByRole('button', { name: 'Connections panel' });
  if (action !== 'remove') {
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    if (collapsed) await user.click(toggle);
    await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Add connection' }));
  } else {
    await user.click(screen.getByRole('button', { name: 'Remove Movies' }));
  }
  const scope = collapsed ? screen : within(screen.getByRole('complementary', { name: 'Connections' }));
  expect((await scope.findByRole('alert')).textContent).toContain('Refresh failed 1');
  expect(scope.queryByRole('button', { name: 'Movies' }) !== null).toBe(action === 'add');
  expect(screen.getByRole<HTMLInputElement>('searchbox').disabled).toBe(false);
  const retry = scope.getByRole<HTMLButtonElement>('button', { name: 'Retry refresh' });
  await user.click(retry);
  await scope.findByText(/Refresh failed 2/);
  expect(document.activeElement).toBe(retry);
  const prior = fetch.mock.calls.length;
  await user.click(retry);
  expect(retry.disabled).toBe(true);
  if (!collapsed) {
    expect(scope.getByRole<HTMLButtonElement>('button', { name: 'Add connection' }).disabled).toBe(true);
    expect(scope.getByRole<HTMLButtonElement>('button', { name: 'Remove Books' }).disabled).toBe(true);
  }
  finishRetry();
  await waitFor(() => expect(scope.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(collapsed ? toggle : scope.getByRole('heading', { name: 'Connections' }));
  if (collapsed) {
    await user.click(toggle);
    expect(screen.getAllByRole('button', { name: 'Movies' })).toHaveLength(1);
  }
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

it.each([201, 502])('preserves search focus when a pending Add completes with HTTP %i', async (status) => {
  let finishAdd!: (response: Response) => void;
  const added = new Promise<Response>(resolve => { finishAdd = resolve; });
  const { user } = open((path, init) => init.method === 'POST' ? added : Response.json(path === '/api/schema' ? schema : [info]));
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  await user.type(search, 'Book');
  await act(async () => {
    finishAdd(Response.json(status === 201 ? { ...info, id: 'c2' } :
      { error: { code: 'connect_failed', message: 'Connection refused' } }, { status }));
    await added;
  });
  if (status === 201) expect(screen.queryByLabelText('Connection URL')).toBeNull();
  else expect(screen.getByRole('alert').textContent).toBe('Connection refused');
  await user.keyboard('s');
  expect(search.value).toBe('Books');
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

it('hides and reopens the connections panel from the keyboard, keeping its state and the canvas', async () => {
  const { user } = open((path) => Response.json(path === '/api/schema' ? schema : [info]));
  await ready();
  const panel = screen.getByRole('complementary', { name: 'Connections' });
  await user.click(within(panel).getByRole('button', { name: 'Books', expanded: true }));
  const canvas = screen.getByTestId('graph-canvas');
  const toggle = screen.getByRole('button', { name: 'Connections panel', expanded: true });
  expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
  toggle.focus();
  await user.keyboard('{Enter}');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('complementary', { name: 'Connections' })).toBeNull();
  expect(document.activeElement).toBe(toggle);
  await user.keyboard(' ');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('complementary', { name: 'Connections' })).toBe(panel);
  expect(within(panel).getByRole('button', { name: 'Books' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('graph-canvas')).toBe(canvas);
  expect(document.activeElement).toBe(toggle);
});

it.each(['cancel', 'add'])('moves focus to the panel toggle when the add form closes (%s) with the panel hidden', async (how) => {
  let connections = [info];
  const { user } = open((path, init) => {
    if (init.method === 'POST') {
      connections = [...connections, { ...info, id: 'c2', name: 'Movies' }];
      return Response.json(connections[1], { status: 201 });
    }
    return Response.json(path === '/api/schema' ? schema : connections);
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  const toggle = screen.getByRole('button', { name: 'Connections panel' });
  await user.click(toggle);
  if (how === 'cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
  else await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  await waitFor(() => expect(screen.queryByLabelText('Connection URL')).toBeNull());
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});

it('clears a cancelled add error before opening the first-run form', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  let connections = [info];
  const { user } = open((path, init) => {
    if (init.method === 'POST') return Response.json({ error: { code: 'connect_failed', message: 'Connection refused' } }, { status: 502 });
    if (init.method === 'DELETE') {
      connections = [];
      return new Response(null, { status: 204 });
    }
    return Response.json(path === '/api/schema' ? schema : connections);
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  expect((await screen.findByRole('alert')).textContent).toBe('Connection refused');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Remove Books' }));
  await screen.findByRole('heading', { name: 'Connect your first database' });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(screen.getByLabelText('Connection name (optional)'));
});

it('keeps typing in Search when removing the last connection opens the first-run form', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  let finishDelete!: () => void;
  const pending = new Promise<void>(resolve => { finishDelete = resolve; });
  let removed = false;
  const { user } = open(async (path, init) => {
    if (init.method === 'DELETE') {
      await pending;
      removed = true;
      return new Response(null, { status: 204 });
    }
    return Response.json(path === '/api/schema' ? schema : removed ? [] : [info]);
  });
  await user.click(await screen.findByRole('button', { name: 'Remove Books' }));
  await user.click(screen.getByRole('button', { name: 'Connections panel' }));
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  await user.type(search, 'Book');
  finishDelete();
  await screen.findByRole('heading', { name: 'Connect your first database' });
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Connection URL').disabled).toBe(false));
  expect(document.activeElement).toBe(search);
  await user.keyboard('s');
  expect(search.value).toBe('Books');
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
  const openHit = vi.spyOn(GraphStore.prototype, 'openHit');
  const other = { ...info, id: 'c10', name: 'Movies' };
  const entities = [
    { connection_id: info.id, id: 'opaque-people', display_name: 'People', row_estimate: null },
    { connection_id: other.id, id: `${info.id}:cast`, display_name: 'Cast', row_estimate: null },
  ];
  const rows = entities.map((e) => ({ entity: e.id, key: { id: 1 }, label: `${e.display_name} row`, row: {} }));
  let removed = false;
  const { fetch, user } = open((path, init) => {
    if (init.method === 'DELETE') { removed = true; return new Response(null, { status: 204 }); }
    if (path === '/api/schema') return Response.json({ entities: entities.filter((e) => !removed || e.connection_id !== info.id), relations: [] });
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
  const store: unknown = openHit.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  const graph = store.graph;
  expect(graph.order).toBe(2);
  const remove = screen.getByRole('button', { name: 'Remove Books' });
  await user.click(remove);
  expect(removed).toBe(false);
  await user.click(remove);
  expect(confirm).toHaveBeenCalledWith('Remove the connection “Books”?');
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toMatchObject([['/api/connections/c1', { method: 'DELETE' }]]);
  expect(graph.mapNodes((_, node) => node.kind === 'row' ? node.row.entity : node.group.entity)).toEqual([rows[1]!.entity]);
  expect(screen.queryByText('People')).toBeNull();
  expect(screen.queryByText('Books')).toBeNull();
  expect(fetch.mock.calls.slice(-2).map(([path]) => path)).toEqual(['/api/connections', '/api/schema']);
});

it('removes a connection from an empty canvas while schema reads keep failing', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const movies = { ...info, id: 'c2', name: 'Movies' };
  let added = false;
  const { user, fetch } = open((path, init) => {
    if (path === '/api/schema') {
      if (!added) return Response.json(schema);
      return Response.json({ error: { code: 'unavailable', message: 'Schema unavailable' } }, { status: 503 });
    }
    if (init.method === 'POST') { added = true; return Response.json(movies, { status: 201 }); }
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json([info]);
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  await screen.findByRole('alert');
  await user.click(screen.getByRole('button', { name: 'Remove Movies' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Movies' })).toBeNull());
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE').map(([path]) => path)).toEqual(['/api/connections/c2']);
  expect(screen.getByRole('button', { name: 'Books' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Retry refresh' })).toBeDefined();
});

it('retries removal with fresh ownership after a failed add refresh, keeping search available', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const openHit = vi.spyOn(GraphStore.prototype, 'openHit');
  const movies = { ...info, id: 'c2', name: 'Movies' };
  const booksEntity = { connection_id: info.id, id: 'c2:books', display_name: 'Books table', row_estimate: null };
  const moviesEntity = { connection_id: movies.id, id: 'opaque-films', display_name: 'Films table', row_estimate: null };
  const rows = [booksEntity, moviesEntity].map(({ id, display_name }) => ({ entity: id, key: { id: 1 }, label: `${display_name} row`, row: {} }));
  let connections = [info];
  let schemaReads = 0;
  let resolvePreflight!: (response: Response) => void;
  const preflight = new Promise<Response>((resolve) => { resolvePreflight = resolve; });
  const unavailable = () => Response.json({ error: { code: 'unavailable', message: 'Schema unavailable' } }, { status: 503 });
  const { user, fetch } = open((path, init) => {
    if (path === '/api/schema') {
      schemaReads++;
      if (schemaReads === 2) return unavailable();
      if (schemaReads === 3) return preflight;
      if (schemaReads === 4) return Response.json({ ...schema, entities: [booksEntity] });
      const entities = connections.includes(movies) ? [booksEntity, moviesEntity] : [booksEntity];
      return Response.json({ ...schema, entities });
    }
    if (path === '/api/connections') {
      if (init.method === 'POST') { connections = [info, movies]; return Response.json(movies, { status: 201 }); }
      return Response.json(connections);
    }
    if (init.method === 'DELETE') { connections = [info]; return new Response(null, { status: 204 }); }
    if (path === '/api/search') return Response.json({ hits: rows.map((row) => ({ row, entity: row.entity, column: 'title' })), errors: [] });
    return Response.json({ groups: [] });
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  await screen.findByRole('alert');
  const search = screen.getByRole('searchbox');
  await user.type(search, 'row{Enter}');
  await user.click(await screen.findByRole('button', { name: /Books table row/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  const store: unknown = openHit.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  const remove = screen.getByRole('button', { name: 'Remove Movies' });
  await user.click(remove);
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(0);
  await user.type(search, '{Enter}');
  await user.click(await screen.findByRole('button', { name: /Films table row/ }));
  resolvePreflight(unavailable());
  const details = within(screen.getByTestId('details-panel'));
  expect((await details.findByRole('alert')).textContent).toContain('Schema unavailable');
  expect(details.getByRole('heading', { name: 'Films table row' })).toBeDefined();
  expect(store.graph.order).toBe(2);
  expect(screen.getByRole('button', { name: 'Movies' })).toBeDefined();
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(0);
  await user.click(remove);
  expect((await details.findByText(/Could not identify the connection/)).textContent).toContain('graph row');
  expect(store.graph.order).toBe(2);
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(0);
  const beforeRetry = fetch.mock.calls.length;
  await user.click(remove);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Movies' })).toBeNull());
  expect(fetch.mock.calls.slice(beforeRetry).map(([path, init]) => [init.method, path])).toEqual([
    ['GET', '/api/schema'], ['DELETE', '/api/connections/c2'], ['GET', '/api/connections'], ['GET', '/api/schema'],
  ]);
  expect(store.graph.mapNodes((_, node) => nodeEntity(node))).toEqual([booksEntity.id]);
  expect(screen.queryByTestId('row-details')).toBeNull();
});

it('keeps the owner of a plotted row after its table disappears from the schema', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const movies = { ...info, id: 'c2', name: 'Movies' };
  const books = { connection_id: info.id, id: 'archived-books', display_name: 'Archive', row_estimate: null };
  const row = { entity: books.id, key: { id: 1 }, label: 'Archived book', row: {} };
  let connections = [info];
  let archived = false;
  const { user, fetch } = open((path, init) => {
    if (path === '/api/schema') return Response.json({ ...schema, entities: archived ? [] : [books] });
    if (init.method === 'DELETE') {
      connections = connections.filter((c) => !path.endsWith(`/${c.id}`));
      return new Response(null, { status: 204 });
    }
    if (path === '/api/connections') {
      if (init.method === 'POST') { archived = true; connections = [info, movies]; return Response.json(movies, { status: 201 }); }
      return Response.json(connections);
    }
    if (path === '/api/search') return Response.json({ hits: [{ row, entity: books.id, column: 'title' }], errors: [] });
    return Response.json({ groups: [] });
  });
  await screen.findByText('Archive');
  await user.type(screen.getByRole('searchbox'), 'book{Enter}');
  await user.click(await screen.findByRole('button', { name: /Archived book/ }));
  await user.click(screen.getByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  await user.click(await screen.findByRole('button', { name: 'Remove Movies' }));
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE').map(([path]) => path)).toEqual(['/api/connections/c2']);
  expect(screen.getByRole('heading', { name: 'Archived book' })).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Remove Books' }));
  expect(screen.queryByTestId('row-details')).toBeNull();
});

it('keeps search usable during DELETE and excludes unowned and late results from the graph', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const openHit = vi.spyOn(GraphStore.prototype, 'openHit');
  const movies = { ...info, id: 'c2', name: 'Movies' };
  const books = { connection_id: info.id, id: 'c2:books', display_name: 'Book', row_estimate: null };
  const film = { connection_id: movies.id, id: 'opaque-film', display_name: 'Film', row_estimate: null };
  const hits = [books, film, { id: 'new-table', display_name: 'New' }].map((e) => ({
    entity: e.id, column: 'title', row: { entity: e.id, key: { id: 1 }, label: `${e.display_name} row`, row: {} },
  }));
  const results = () => Response.json({ hits, errors: [] });
  let finishDelete!: () => void;
  let finishSearch!: () => void;
  const lateSearch = new Promise<Response>((resolve) => { finishSearch = () => resolve(results()); });
  let searchCount = 0;
  let added = false;
  let removed = false;
  let schemaReads = 0;
  const { user } = open((path, init) => {
    if (path === '/api/schema') {
      if (++schemaReads === 2) return Response.json({ error: { code: 'unavailable', message: 'Schema unavailable' } }, { status: 503 });
      return Response.json({ ...schema, entities: added && !removed ? [books, film] : [books] });
    }
    if (path === '/api/connections') {
      if (init.method === 'POST') { added = true; return Response.json(movies, { status: 201 }); }
      return Response.json(added && !removed ? [info, movies] : [info]);
    }
    if (init.method === 'DELETE') return new Promise((resolve) => {
      finishDelete = () => { removed = true; resolve(new Response(null, { status: 204 })); };
    });
    if (path === '/api/search' && ++searchCount === 3) return lateSearch;
    if (path === '/api/search') return results();
    return Response.json({ groups: [] });
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  await user.type(screen.getByLabelText('Connection URL'), 'sqlite://movies.db{Enter}');
  await screen.findByRole('alert');
  const remove = screen.getByRole('button', { name: 'Remove Movies' });
  const search = screen.getByRole('searchbox');
  await user.type(search, 'row{Enter}');
  await user.click(remove);
  await user.click(screen.getByRole('button', { name: /New row/ }));
  expect(within(screen.getByTestId('details-panel')).getByRole('alert').textContent).toContain('Wait for connection removal');
  expect(screen.queryByTestId('row-details')).toBeNull();
  await user.click(screen.getByRole('button', { name: /Book row/ }));
  expect(screen.getByRole('heading', { name: 'Book row' })).toBeDefined();
  await user.type(search, '{Enter}');
  await user.click(await screen.findByRole('button', { name: /New row/ }));
  expect(screen.queryByTestId('row-details')).toBeNull();
  await user.click(screen.getByRole('button', { name: /Film row/ }));
  expect(screen.getByRole('heading', { name: 'Film row' })).toBeDefined();
  await user.type(search, '{Enter}');
  finishDelete();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Movies' })).toBeNull());
  const store: unknown = openHit.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  expect(store.graph.mapNodes((_, node) => nodeEntity(node))).toEqual([books.id]);
  await act(() => { finishSearch(); return lateSearch; });
  expect(screen.queryByTestId('search-results')).toBeNull();
  expect(screen.queryByTestId('row-details')).toBeNull();
});

it('refreshes ownership for a newly plotted table even when the last catalog read succeeded', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const books = { connection_id: info.id, id: 'opaque-new-table', display_name: 'New table', row_estimate: null };
  const row = { entity: books.id, key: { id: 1 }, label: 'New book', row: {} };
  let indexed = false;
  let removed = false;
  const { user, fetch } = open((path, init) => {
    if (path === '/api/connections') return Response.json(removed ? [] : [info]);
    if (init.method === 'DELETE') { removed = true; return new Response(null, { status: 204 }); }
    if (path === '/api/schema') return Response.json({ ...schema, entities: indexed && !removed ? [books] : [] });
    if (path === '/api/search') return Response.json({ hits: [{ row, entity: books.id, column: 'title' }], errors: [] });
    return Response.json({ groups: [] });
  });
  await screen.findByText('Books');
  indexed = true;
  await user.type(screen.getByRole('searchbox'), 'book{Enter}');
  await user.click(await screen.findByRole('button', { name: /New book/ }));
  const before = fetch.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Remove Books' }));
  expect(fetch.mock.calls.slice(before, before + 2).map(([path, init]) => [init.method, path])).toEqual([
    ['GET', '/api/schema'], ['DELETE', '/api/connections/c1'],
  ]);
  expect(screen.queryByTestId('row-details')).toBeNull();
});

it('removes the paged group of a removed connection by schema ownership, ignores its late page and keeps the other group', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const openHit = vi.spyOn(GraphStore.prototype, 'openHit');
  const movies = { ...info, id: 'c2', name: 'Movies' };
  // Opaque IDs: Books owns an entity that only looks like it belongs to Movies (c2).
  const entities = [
    { connection_id: info.id, id: 'opaque-authors', display_name: 'Author', row_estimate: null },
    { connection_id: info.id, id: 'c2:books', display_name: 'Book', row_estimate: null },
    { connection_id: movies.id, id: 'opaque-films', display_name: 'Film', row_estimate: null },
    { connection_id: movies.id, id: 'opaque-cast', display_name: 'Cast', row_estimate: null },
  ];
  const [author, book, film, cast] = entities.map(({ id, display_name }) => ({ entity: id, key: { id: 1 }, label: `${display_name} row`, row: {} }));
  const page = (entity: string, offset: number, total: number) => Response.json({
    rows: Array.from({ length: 25 }, (_, i) => ({ entity, key: { id: offset + i }, label: `${entity} ${offset + i}`, row: {} })), total,
  });
  let removed = false;
  let finishCastPage!: () => void;
  const lateCastPage = new Promise<Response>((resolve) => { finishCastPage = () => resolve(page(cast!.entity, 25, 300)); });
  const { user, fetch } = open((path, init) => {
    if (path === '/api/schema') return Response.json({ ...schema, entities: removed ? entities.slice(0, 2) : entities });
    if (path === '/api/connections') return Response.json(removed ? [info] : [info, movies]);
    if (init.method === 'DELETE') { removed = true; return new Response(null, { status: 204 }); }
    if (path === '/api/search') return Response.json({ hits: [author, film].map((row) => ({ row, entity: row!.entity, column: 'title' })), errors: [] });
    if (path === '/api/related') {
      const { entity, offset = 0 } = JSON.parse(init.body as string) as { entity: string; offset?: number };
      if (entity === film!.entity) return offset === 0 ? page(cast!.entity, 0, 300) : lateCastPage;
      return page(book!.entity, offset, -1);
    }
    return Response.json({ groups: [] });
  });
  await ready();
  await user.type(screen.getByRole('searchbox'), 'row{Enter}');
  await user.click(await screen.findByRole('button', { name: /Author row/ }));
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(screen.getByRole('button', { name: /Film row/ }));
  const store: unknown = openHit.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  const explorer = explorers.at(-1)!;
  const authorId = store.graph.findNode((_, node) => nodeEntity(node) === author!.entity)!;
  const filmId = store.graph.findNode((_, node) => nodeEntity(node) === film!.entity)!;
  await act(() => explorer.openRelation(authorId, { group: { relation: 'wrote', direction: 'incoming', target_entity: book!.entity, count: -1 }, kind: 'fk', entityLabel: 'books' }));
  await act(() => explorer.openRelation(filmId, { group: { relation: 'cast', direction: 'incoming', target_entity: cast!.entity, count: 300 }, kind: 'fk', entityLabel: 'cast' }));
  const groupOf = (entity: string) => store.graph.findNode((_, node) => node.kind === 'group' && node.group.entity === entity);
  const castGroup = groupOf(cast!.entity)!;
  const booksGroup = groupOf(book!.entity)!;
  act(() => explorer.openGroupRow(castGroup, 3));
  expect(store.graph.order).toBe(5);
  const pending = explorer.loadMore(castGroup);
  expect(store.graph.getNodeAttributes(castGroup)).toMatchObject({ group: { status: 'loading' } });
  act(() => store.select(castGroup));

  await user.click(screen.getByRole('button', { name: 'Remove Movies' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Movies' })).toBeNull());
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE').map(([path]) => path)).toEqual(['/api/connections/c2']);
  const kept = [authorId, booksGroup];
  expect(store.graph.nodes()).toEqual(kept);
  expect(store.selected).toBeNull();

  await act(async () => { finishCastPage(); await pending; });
  expect(store.graph.nodes()).toEqual(kept);
  const books = () => (store.graph.getNodeAttributes(booksGroup) as GroupNode).group;
  expect(books()).toMatchObject({ status: 'idle', done: false, total: -1 });
  await act(() => explorer.loadMore(booksGroup));
  expect(books().rows).toHaveLength(50);
});

it('plots no relation rows of a connection unknown to the schema while DELETE is pending, and keeps known ones', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const openHit = vi.spyOn(GraphStore.prototype, 'openHit');
  const movies = { ...info, id: 'c2', name: 'Movies' };
  // Cast is missing from the schema read before DELETE, so removal could not find its rows.
  const author = { connection_id: info.id, id: 'opaque-authors', display_name: 'Author', row_estimate: null };
  const book = { connection_id: info.id, id: 'opaque-books', display_name: 'Book', row_estimate: null };
  const film = { connection_id: movies.id, id: 'opaque-films', display_name: 'Film', row_estimate: null };
  const castEntity = 'opaque-cast';
  const rows = (entity: string, offset: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ entity, key: { id: offset + i }, label: `${entity} ${offset + i}`, row: {} }));
  let removed = false;
  let finishDelete!: () => void;
  let finishCast!: () => void;
  const lateCast = new Promise<Response>((resolve) => { finishCast = () => resolve(Response.json({ rows: rows(castEntity, 0, 3), total: 3 })); });
  let startup = true;
  const { user } = open(async (path, init) => {
    if (path === '/api/schema') {
      // A slow first answer: typing before startup completes would be lost on the disabled searchbox.
      if (startup) await new Promise(resolve => setTimeout(resolve, 50));
      startup = false;
      return Response.json({ ...schema, entities: removed ? [author, book] : [author, book, film] });
    }
    if (path === '/api/connections') return Response.json(removed ? [info] : [info, movies]);
    if (init.method === 'DELETE') return new Promise((resolve) => {
      finishDelete = () => { removed = true; resolve(new Response(null, { status: 204 })); };
    });
    if (path === '/api/search') return Response.json({ hits: [author, film, film].map((e, i) => ({
      entity: e.id, column: 'title', row: { entity: e.id, key: { id: i }, label: `${e.display_name} row ${i}`, row: {} } })), errors: [] });
    if (path === '/api/related') {
      const { entity, offset = 0 } = JSON.parse(init.body as string) as { entity: string; offset?: number };
      if (entity === film.id) return lateCast;
      return Response.json({ rows: rows(book.id, offset, 25), total: -1 });
    }
    return Response.json({ groups: [] });
  });
  await ready();
  await user.type(screen.getByRole('searchbox'), 'row{Enter}');
  for (const label of ['Author row 0', 'Film row 1', 'Film row 2']) {
    await user.click(await screen.findByRole('button', { name: new RegExp(label) }));
    await user.click(screen.getByRole('button', { name: '← Results' }));
  }
  const store: unknown = openHit.mock.contexts[0];
  if (!(store instanceof GraphStore)) throw new Error('Expected a populated graph');
  const explorer = explorers.at(-1)!;
  const authorId = store.graph.findNode((_, node) => nodeEntity(node) === author.id)!;
  const [filmId, sequelId] = store.graph.filterNodes((_, node) => nodeEntity(node) === film.id);
  const cast = (count: number) => ({ group: { relation: `cast-${count}`, direction: 'incoming' as const, target_entity: castEntity, count }, kind: 'fk' as const, entityLabel: 'cast' });
  // Asked for before DELETE, answered while it is pending.
  const direct = explorer.openRelation(filmId!, cast(3));

  await user.click(screen.getByRole('button', { name: 'Remove Movies' }));
  await act(() => explorer.openRelation(sequelId!, cast(300)));
  expect(within(screen.getByTestId('details-panel')).getByRole('alert').textContent).toContain('Wait for connection removal');
  await act(() => explorer.openRelation(authorId, { group: { relation: 'wrote', direction: 'incoming', target_entity: book.id, count: -1 }, kind: 'fk', entityLabel: 'books' }));
  await act(async () => { finishCast(); await direct; });
  expect(store.graph.someNode((_, node) => nodeEntity(node) === castEntity)).toBe(false);
  const booksGroup = store.graph.findNode((_, node) => node.kind === 'group' && node.group.entity === book.id)!;
  expect(booksGroup).toBeDefined();

  finishDelete();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Movies' })).toBeNull());
  expect(store.graph.nodes()).toEqual([authorId, booksGroup]);
  expect(store.graph.order).toBe(2);
  expect(screen.queryByText(/Wait for connection removal/)).toBeNull();
  await act(() => explorer.loadMore(booksGroup));
  expect((store.graph.getNodeAttributes(booksGroup) as GroupNode).group.rows).toHaveLength(50);
});

const pickerLabel = 'Open SQLite file…';
const pickerPath = '/api/connections/pick-sqlite';
const pickerHint = 'If the file chooser doesn’t open, enter a SQLite connection URL below.';

it('opens the first SQLite connection from the keyboard with an empty URL', async () => {
  let added = false;
  const { user, fetch } = open((path) => {
    if (path === pickerPath) {
      added = true;
      return Response.json(info, { status: 201 });
    }
    return Response.json(path === '/api/schema' ? schema : added ? [info] : []);
  });
  const picker = await screen.findByRole('button', { name: pickerLabel });
  await user.tab();
  expect(document.activeElement).toBe(picker);
  await user.keyboard('{Enter}');
  await screen.findByRole('button', { name: 'Books' });
  expect(screen.queryByLabelText('Connection URL')).toBeNull();
  expect(fetch.mock.calls.slice(-3).map(([path]) => path)).toEqual([pickerPath, '/api/connections', '/api/schema']);
});

it('preserves the first form and its manual fallback after native cancellation', async () => {
  const { user, fetch } = open((path) => path === pickerPath ? new Response(null, { status: 204 })
    : Response.json(path === '/api/schema' ? schema : []));
  const picker = await screen.findByRole('button', { name: pickerLabel, description: pickerHint });
  const hint = screen.getByText(pickerHint);
  expect(isInaccessible(hint)).toBe(false);
  const url = screen.getByLabelText<HTMLInputElement>('Connection URL');
  await user.type(url, 'sqlite://draft.db');
  await user.click(picker);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe(pickerPath);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(url.value).toBe('sqlite://draft.db');
  expect(screen.getByText(pickerHint)).toBe(hint);
  expect(document.activeElement).toBe(picker);
});

it('keeps the add form draft, error and keyboard focus after native cancellation', async () => {
  const { user, fetch } = open((path, init) => {
    if (path === pickerPath) return new Response(null, { status: 204 });
    if (init.method === 'POST') return Response.json({ error: { code: 'connect_failed', message: 'Connection refused' } }, { status: 502 });
    return Response.json(path === '/api/schema' ? schema : [info]);
  });
  await user.click(await screen.findByRole('button', { name: 'Add connection' }));
  const name = screen.getByLabelText<HTMLInputElement>('Connection name (optional)');
  const url = screen.getByLabelText<HTMLInputElement>('Connection URL');
  expect(isInaccessible(screen.getByText(pickerHint))).toBe(false);
  await user.type(name, ' Movies ');
  await user.type(url, 'sqlite://old.db{Enter}');
  await screen.findByText('Connection refused');
  await user.type(url, 'sqlite://draft.db');
  const picker = screen.getByRole('button', { name: pickerLabel });
  await user.click(picker);
  expect(fetch.mock.calls.at(-1)).toMatchObject([pickerPath, { body: '{"name":"Movies"}' }]);
  expect(document.activeElement).toBe(picker);
  expect(screen.getByRole('alert').textContent).toBe('Connection refused');
  expect(name.value).toBe(' Movies ');
  expect(url.value).toBe('sqlite://draft.db');
});

it.each([
  [502, 'cannot_open_readonly', /read-only.*file and its folder are readable.*-wal and -shm.*SQLite can create them/],
  [400, 'unsupported_url', /Choose a local SQLite file with a UTF-8 path/],
  [409, 'picker_busy', /already open/],
  [503, 'picker_unavailable', /Enter a SQLite connection URL/],
  [504, 'picker_timeout', /timed out/],
] as const)('shows safe guidance for picker HTTP %s', async (status, code, guidance) => {
  const { user } = open((path) => path === pickerPath
    ? Response.json({ error: { code, message: '/private/location/books.db' } }, { status })
    : Response.json(path === '/api/schema' ? schema : []));
  await user.click(await screen.findByRole('button', { name: pickerLabel }));
  expect((await screen.findByRole('alert')).textContent).toMatch(guidance);
  expect(document.body.textContent).not.toContain('/private/location');
});

it.each(['interrupted', 'null', 'malformed'])('keeps the first draft open through read-only retries after a %s picker response', async (response) => {
  let added = false;
  let schemaReads = 0;
  let finishRetry!: (value: Response) => void;
  const { user, fetch } = open((path) => {
    if (path === pickerPath) {
      added = true;
      if (response === 'null') return Response.json(null, { status: 201 });
      if (response === 'malformed') return Response.json({ ...info, entity_count: 'many' }, { status: 201 });
      return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('Disconnected')); } }), { status: 201 });
    }
    if (path === '/api/schema') {
      if (!added) return Response.json(schema);
      if (++schemaReads < 3) return new Response(null, { status: 503 });
      return new Promise<Response>((resolve) => { finishRetry = resolve; });
    }
    return Response.json(added ? [info] : []);
  });
  await screen.findByRole('heading', { name: 'Connect your first database' });
  const name = screen.getByLabelText<HTMLInputElement>('Connection name (optional)');
  const url = screen.getByLabelText<HTMLInputElement>('Connection URL');
  await user.type(name, 'Books');
  await user.type(url, 'sqlite://draft.db');
  const picker = screen.getByRole('button', { name: pickerLabel });
  await user.click(picker);
  const recovered = await screen.findByRole('button', { name: 'Books' });
  const form = within(screen.getByRole('main'));
  expect(form.getByRole('alert').textContent).toContain('Could not confirm whether the database opened');
  expect(form.getByLabelText('Connection name (optional)')).toBe(name);
  expect(form.getByLabelText('Connection URL')).toBe(url);
  expect(name.value).toBe('Books');
  expect(url.value).toBe('sqlite://draft.db');
  expect(document.activeElement).toBe(picker);
  const panel = within(screen.getByRole('complementary', { name: 'Connections' }));
  const retry = panel.getByRole<HTMLButtonElement>('button', { name: 'Retry refresh' });
  expect(retry.disabled).toBe(false);
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Add connection' }).disabled).toBe(true);
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Remove Books' }).disabled).toBe(true);
  await user.click(retry);
  expect(document.activeElement).toBe(retry);
  await user.click(retry);
  expect(retry.disabled).toBe(true);
  expect(form.getByRole<HTMLButtonElement>('button', { name: pickerLabel }).disabled).toBe(true);
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Add connection' }).disabled).toBe(true);
  finishRetry(Response.json(schema));
  await waitFor(() => expect(panel.queryByRole('alert')).toBeNull());
  expect(document.activeElement).toBe(panel.getByRole('button', { name: 'Refresh connections' }));
  expect(form.getByRole('alert').textContent).toContain('Could not confirm');
  expect(form.getByLabelText<HTMLInputElement>('Connection name (optional)').value).toBe('Books');
  expect(form.getByLabelText<HTMLInputElement>('Connection URL').value).toBe('sqlite://draft.db');
  await user.click(form.getByRole('button', { name: 'Cancel' }));
  expect(form.queryByLabelText('Connection URL')).toBeNull();
  expect(form.queryByRole('alert')).toBeNull();
  expect(document.activeElement).toBe(recovered);
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Refresh connections' }).disabled).toBe(false);
  expect(fetch.mock.calls.slice(3).map(([path]) => path)).toEqual([pickerPath, '/api/connections', '/api/schema',
    '/api/connections', '/api/schema', '/api/connections', '/api/schema']);
  expect(fetch.mock.calls.filter(([, init]) => init.method !== 'GET')).toHaveLength(1);
});

it.each(['list failure', 'stale list'])('refreshes an uncertain picker after an initial %s without registering again', async (initial) => {
  let picking = false;
  let registered = false;
  const { user, fetch } = open((path) => {
    if (path === pickerPath) {
      picking = true;
      return Response.json(null, { status: 201 });
    }
    if (path === '/api/schema') {
      if (registered && initial === 'list failure') return new Response(null, { status: 503 });
      return Response.json(schema);
    }
    if (picking && !registered && initial === 'list failure') return new Response(null, { status: 503 });
    return Response.json(registered ? [info] : []);
  });
  const url = await screen.findByLabelText<HTMLInputElement>('Connection URL');
  await user.type(url, 'sqlite://draft.db');
  await user.click(screen.getByRole('button', { name: pickerLabel }));
  const panel = within(screen.getByRole('complementary', { name: 'Connections' }));
  if (initial === 'stale list') {
    await user.click(panel.getByRole('button', { name: 'Refresh connections' }));
    expect(panel.queryByRole('alert')).toBeNull();
  }
  registered = true;
  await user.click(panel.getByRole('button', { name: initial === 'list failure' ? 'Retry refresh' : 'Refresh connections' }));
  expect(panel.getByRole('button', { name: 'Books' })).toBeTruthy();
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Remove Books' }).disabled).toBe(true);
  expect(document.activeElement).toBe(panel.getByRole('button', { name: initial === 'list failure' ? 'Retry refresh' : 'Refresh connections' }));
  expect(within(screen.getByRole('main')).getByRole('alert').textContent).toContain('Could not confirm');
  expect(url.value).toBe('sqlite://draft.db');
  expect(fetch.mock.calls.filter(([, init]) => init.method !== 'GET')).toHaveLength(1);
});

it('refreshes a late registration after dismissing the add form for the rest of the session', async () => {
  const late = { ...info, id: 'c2', name: 'Movies' };
  let registered = false;
  const { user, fetch } = open((path) => {
    if (path === pickerPath) return Response.json(null, { status: 201 });
    if (path === '/api/schema') return Response.json(schema);
    return Response.json(registered ? [info, late] : [info]);
  });
  const add = await screen.findByRole('button', { name: 'Add connection' });
  const panel = within(screen.getByRole('complementary', { name: 'Connections' }));
  const refresh = { name: 'Refresh connections' };
  expect(panel.queryByRole('button', refresh)).toBeNull();
  await user.click(add);
  await user.click(screen.getByRole('button', { name: pickerLabel }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(add);
  expect(screen.queryByLabelText('Connection URL')).toBeNull();
  expect(panel.queryByRole('button', { name: 'Movies' })).toBeNull();
  registered = true;
  const before = fetch.mock.calls.length;
  await user.click(panel.getByRole('button', refresh));
  expect(panel.getByRole('button', { name: 'Movies' })).toBeTruthy();
  expect(document.activeElement).toBe(panel.getByRole('button', refresh));
  expect(fetch.mock.calls.slice(before).map(([path, init]) => [path, init.method])).toEqual([
    ['/api/connections', 'GET'], ['/api/schema', 'GET'],
  ]);
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  changeHash('#token=new-session');
  await ready();
  expect(screen.queryByRole('button', refresh)).toBeNull();
});

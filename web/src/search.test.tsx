// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { ConnectionInfo, Entity, RowRef, SearchResponse } from './api';
import { DetailsPanel } from './components/DetailsPanel';
import { SearchResults } from './components/SearchResults';
import { TopBar } from './components/TopBar';
import type { Selection } from './graph/selection';
import { GraphStore } from './graph/store';

const shop: ConnectionInfo = { id: 'c1', name: 'shop', engine: 'sqlite', database: 'shop.db', entity_count: 3,
  readonly: { session_enforced: true, user_can_write: false, notes: [] } };
const entity = (table: string, display_name: string): Entity => ({ id: `c1:main.${table}`, connection_id: 'c1', schema: 'main', table,
  display_name, columns: [], primary_key: [], label_column: null, row_estimate: null });
const schema = { entities: [entity('people', 'People'), entity('events', 'Events'), entity('products', 'Products')], relations: [] };

const person = (id: number, name: string): RowRef => ({ entity: 'c1:main.people', key: { id }, label: name, row: { id, name } });
const event: RowRef = { entity: 'c1:main.events', key: null, label: 'login', row: { event: 'login' } };
const response = (): SearchResponse => ({
  query_kind: 'text', searched: 3, truncated: false, elapsed_ms: 4,
  hits: [
    { entity: 'c1:main.people', column: 'name', row: person(1, 'Mira Chen') },
    { entity: 'c1:main.events', column: 'event', row: event },
    { entity: 'c1:main.people', column: 'name', row: person(2, 'Mira Patel') },
    { entity: 'c1:main.events', column: 'event', row: { ...event } },
  ],
  errors: [{ entity: 'c1:main.products', column: 'name', message: 'query timed out' }],
});

async function openApp(connections: ConnectionInfo[] = [shop]) {
  vi.stubGlobal('fetch', (path: string) => Promise.resolve(Response.json(
    path === '/api/health' ? { ok: true, version: 'test' }
      : path === '/api/connections' ? connections
        : path === '/api/schema' ? schema
          : path === '/api/search' ? response()
            : { groups: [] })));
  render(<App />);
  await screen.findByText('vtest');
  return userEvent.setup();
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const hits = () => screen.getAllByRole('button', { name: /^(Mira|login)/ });
const status = (hit: HTMLElement) => hit.lastElementChild?.textContent;

it('groups hits by entity in first-hit order with the matched column and partial failures', async () => {
  const user = await openApp();
  await user.type(screen.getByRole('searchbox'), 'mira{Enter}');
  const results = await screen.findByTestId('search-results');
  const groups = within(results).getAllByRole('region');
  expect(groups.map((group) => within(group).getByRole('heading', { level: 3 }).textContent)).toEqual(['People2 · shop', 'Events2 · shop']);
  expect(within(groups[0]!).getAllByRole('button').map((hit) => hit.firstElementChild?.textContent)).toEqual(['Mira Chen', 'Mira Patel']);
  const first = within(groups[0]!).getAllByRole('button')[0]!;
  expect(first.querySelector('mark')?.textContent).toBe('name');
  expect(first.querySelector('.hit-match')?.textContent).toBe('name Mira Chen');
  expect(within(groups[1]!).getAllByRole('button').map(status)).toEqual(['Open card · No key', 'Open card · No key']);
  const failures = within(results).getByTestId('search-errors');
  expect(within(failures).getByRole('listitem').textContent).toBe('Products.name: query timed out');
  expect(failures.textContent).toContain('Other matches are shown.');
  expect(within(results).getByText('Rows without a key cannot be expanded.')).toBeDefined();
});

async function searchLogin() {
  const user = await openApp();
  await user.type(screen.getByRole('searchbox'), 'login{Enter}');
  await screen.findByTestId('search-results');
  return user;
}

// Display order: Mira Chen, Mira Patel, then the two identical keyless login rows.
it('reselects the same keyless hit and returns focus to it from the details', async () => {
  const user = await searchLogin();
  await user.click(hits()[2]!);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '← Results' }));
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(hits()[2]);
  expect(hits().map(status)).toEqual(['Open card', 'Open card', 'On canvas · Select card · No key', 'Open card · No key']);
  await user.keyboard('{Enter}');
  expect(screen.getByTestId('row-details')).toBeDefined();
  await user.keyboard('{Enter}');
  expect(hits().map(status)).toEqual(['Open card', 'Open card', 'On canvas · Select card · No key', 'Open card · No key']);
});

it('opens fresh cards for keyless hits of a new search and reuses keyed rows', async () => {
  const user = await searchLogin();
  await user.click(hits()[0]!);
  await user.click(screen.getByRole('button', { name: '← Results' }));
  await user.click(hits()[2]!);
  await user.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByTestId('search-results');
  expect(hits().map(status)).toEqual(['On canvas · Select card', 'Open card', 'Open card · No key', 'Open card · No key']);
});

it('focuses the search field with / unless the user is typing in a field', async () => {
  const user = await openApp([]);
  const search = screen.getByRole('searchbox');
  await user.click(document.body);
  await user.keyboard('{Control>}/{/Control}');
  expect(document.activeElement).toBe(document.body);
  await user.keyboard('/');
  expect(document.activeElement).toBe(search);
  expect(search).toHaveProperty('value', '');
  await user.keyboard('a/b');
  expect(search).toHaveProperty('value', 'a/b');
  const url = screen.getByRole('textbox', { name: 'Connection URL' });
  await user.type(url, 'sqlite:///shop.db');
  expect(document.activeElement).toBe(url);
  expect(url).toHaveProperty('value', 'sqlite:///shop.db');
});

it('updates hit status while the list stays open and the canvas changes', () => {
  const store = new GraphStore();
  const results = response();
  render(<SearchResults results={results} store={store} entityNames={new Map()} entityConnections={new Map()} onOpen={() => undefined} />);
  let id = '';
  act(() => { id = store.openHit(results.hits[1]!); });
  expect(hits().map(status)).toEqual(['Open card', 'Open card', 'On canvas · Select card · No key', 'Open card · No key']);
  act(() => store.remove(id));
  expect(hits().map(status)).toEqual(['Open card', 'Open card', 'Open card · No key', 'Open card · No key']);
});

// The panel as App wires it: selecting a node shows its details, and Back clears the selection.
function Panel({ store, results, refuse = false }: { store: GraphStore; results: SearchResponse; refuse?: boolean }) {
  const [selection, setSelection] = useState<Selection | null>(null);
  useEffect(() => store.subscribe((event) => {
    if (event.type !== 'selection') return;
    const node = store.selected === null ? null : store.graph.getNodeAttributes(store.selected);
    setSelection(node?.kind === 'row' ? { row: node.row, status: 'loading' } : null);
  }), [store]);
  return <DetailsPanel results={results} selection={selection} error={null} store={store} entityNames={new Map()}
    entityConnections={new Map()} relationNames={new Map()} onOpen={(hit) => { if (!refuse) store.openHit(hit); }} onBack={() => store.select(null)} />;
}

it('returns focus from the details to the originating hit, or else to the results heading', async () => {
  const store = new GraphStore();
  const first = response();
  const { rerender } = render(<Panel store={store} results={first} />);
  const user = userEvent.setup();
  const back = () => screen.getByRole('button', { name: '← Results' });
  const heading = () => within(screen.getByTestId('search-results')).getByRole('heading', { level: 2 });
  await user.click(hits()[1]!);
  const opened = store.selected!;
  await user.click(back());
  expect(document.activeElement).toBe(hits()[1]);

  // Reselecting that row on the canvas, after Back or after selecting another row, starts a new origin.
  act(() => store.select(opened));
  await user.click(back());
  expect(document.activeElement).toBe(heading());
  await user.click(hits()[1]!);
  act(() => store.select(store.addRow(person(9, 'Zed'))));
  act(() => store.select(opened));
  await user.click(back());
  expect(document.activeElement).toBe(heading());

  // A row selected on the canvas has no originating hit, even when a hit opened another row earlier.
  await user.click(hits()[0]!);
  act(() => store.select(opened));
  await user.click(back());
  expect(document.activeElement).toBe(heading());

  // After a new search, the row opened from the previous results has no hit in the list.
  await user.click(hits()[1]!);
  act(() => store.select(null));
  rerender(<Panel store={store} results={response()} />);
  act(() => store.select(opened));
  await user.click(back());
  expect(document.activeElement).toBe(heading());
  await user.keyboard('{Tab}');
  expect(document.activeElement).toBe(hits()[0]);
});

it('leaves / to the browser while the search field is disabled', () => {
  const { rerender } = render(<TopBar mock={false} version={null} searching={false} disabled onSearch={() => undefined} />);
  expect(fireEvent.keyDown(document.body, { key: '/' })).toBe(true);
  expect(document.activeElement).toBe(document.body);
  rerender(<TopBar mock={false} version={null} searching={false} disabled={false} onSearch={() => undefined} />);
  expect(fireEvent.keyDown(document.body, { key: '/' })).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('searchbox'));
});

it('keeps focus on a hit the app refused to open', async () => {
  const store = new GraphStore();
  const other = store.addRow(person(9, 'Zed'));
  act(() => store.select(null));
  render(<Panel store={store} results={response()} refuse />);
  const user = userEvent.setup();
  await user.click(hits()[1]!);
  expect(store.selected).toBeNull();
  expect(document.activeElement).toBe(hits()[1]);
  // A later selection elsewhere must not pull focus to Back.
  act(() => store.select(other));
  expect(document.activeElement).not.toBe(screen.getByRole('button', { name: '← Results' }));
});

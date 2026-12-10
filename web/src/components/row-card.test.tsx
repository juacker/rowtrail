// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { RowCard, type RowCardActions } from './row-card';
import { FieldList } from './card-fields';
import type { Entity, Relation, Semantic } from '../api';
import type { RowNode } from '../graph/store';

const values = { id: 8, label: 'Example', notes: null, status: 'active', name: 'A', email: 'a@example.test', payload: { size: 2 } };
const entity: Entity = { id: 'one', table: 'people', schema: '', connection_id: '', display_name: 'People', primary_key: ['id'],
  label_column: 'label', row_estimate: null, columns: Object.keys(values).map(name => ({ name, sql_type: 'text', nullable: true,
    is_pk: name === 'id', semantic: name === 'payload' ? 'json' : name as Semantic })) };
const relation = (id: string, kind: Relation['kind'], from: string): Relation => ({
  id, kind, navigable: true, confidence: 1, name: id, from: { entity: from, columns: [`${id}_id`] }, to: { entity: 'one', columns: ['id'] } });
const index = {
  entities: new Map([['one', entity], ['orders', { ...entity, id: 'orders', display_name: 'Orders' }], ['events', { ...entity, id: 'events', display_name: 'Events' }]]),
  relations: new Map([['owner', relation('owner', 'fk', 'orders')], ['actor', relation('actor', 'inferred', 'events')]]),
};

function node(patch: Partial<RowNode> = {}): RowNode {
  return { kind: 'row', row: { entity: 'one', label: 'Example', key: { id: 8 }, row: values }, label: 'Example', instance: 1, x: 0, y: 0,
    target: { x: 0, y: 0 }, color: '#fff', size: 8, ...patch };
}

function renderCard(patch: Partial<RowNode> = {}, selected = false) {
  const actions: RowCardActions = { select: vi.fn(), toggle: vi.fn(), close: vi.fn(), focus: vi.fn(), details: vi.fn(), retryRelations: vi.fn(), open: vi.fn() };
  render(<RowCard node={node(patch)} entity={entity} index={index} full selected={selected} actions={actions} />);
  return actions;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows the label and three ranked fields with the omitted count', () => {
  renderCard();
  expect(screen.getByRole('button', { name: 'Example' })).toBeDefined();
  expect(screen.getAllByRole('term').map(el => el.textContent)).toEqual(['status', 'name', 'email']);
  expect(screen.getByRole('button', { name: '+2 more', expanded: false })).toBeDefined();
  expect(screen.queryByRole('region', { name: 'Relations' })).toBeNull();
});

it('expands to every field, formatted by semantic type, each with a copy control', async () => {
  // user-event installs a clipboard stub on setup.
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText');
  const actions = renderCard({ details: true, relations: { status: 'ready', groups: [] } });
  expect(screen.getAllByRole('term').map(el => el.textContent)).toEqual(Object.keys(values));
  expect(screen.getByRole('link', { name: 'a@example.test' }).getAttribute('href')).toBe('mailto:a@example.test');
  expect(screen.getByText('NULL').className).toBe('value-null');
  expect(screen.getByText(/"size": 2/).tagName).toBe('PRE');
  expect(screen.getAllByRole('button', { name: /^Copy / })).toHaveLength(Object.keys(values).length);
  await user.click(screen.getByRole('button', { name: 'Copy notes' }));
  expect(writeText).toHaveBeenLastCalledWith('NULL');
  expect(await screen.findByText('Copied notes')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Copy payload' }));
  expect(writeText).toHaveBeenLastCalledWith('{"size":2}');
  expect(await screen.findByText('Copied payload')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Show fewer fields', expanded: true }));
  expect(actions.details).toHaveBeenCalledOnce();
});

it('labels a truncated binary copy as a preview', async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText');
  const binary: Entity = { ...entity, columns: [{ name: 'blob', sql_type: 'bytea', nullable: true, is_pk: false, semantic: 'binary' }] };
  const preview = `${'A'.repeat(86)}==`;
  render(<FieldList row={{ entity: 'one', label: 'Blob', key: { id: 1 }, row: { blob: { $bytes: preview, len: 100 } } }} entity={binary} />);
  await user.click(screen.getByRole('button', { name: 'Copy blob preview (first 64 bytes)' }));
  expect(writeText).toHaveBeenCalledWith(preview);
  expect(await screen.findByText('Copied blob preview (first 64 bytes)')).toBeDefined();
});

it('reports a failed copy', async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
  renderCard({ details: true });
  await user.click(screen.getByRole('button', { name: 'Copy email' }));
  expect(await screen.findByText('Could not copy email')).toBeDefined();
});

it('lists relations with direction, kind and count, and opens them as buttons', async () => {
  const user = userEvent.setup();
  const groups = [
    { relation: 'owner', direction: 'incoming' as const, target_entity: 'orders', count: 1243 },
    { relation: 'actor', direction: 'incoming' as const, target_entity: 'events', count: -1 },
    { relation: 'owner', direction: 'outgoing' as const, target_entity: 'orders', count: 0 },
  ];
  const actions = renderCard({ relations: { status: 'ready', groups } }, true);
  const list = within(screen.getByRole('region', { name: 'Relations' }));
  const [orders, events, empty] = list.getAllByRole('button');
  expect(orders!.textContent).toBe('OrdersIncoming · Foreign key · owner_id1,243');
  expect(events!.textContent).toBe('EventsIncoming · Inferred · actor_id?count unavailable');
  expect(events!.dataset.kind).toBe('inferred');
  expect(empty!.textContent).toContain('Outgoing · Foreign key');
  expect((empty as HTMLButtonElement).disabled).toBe(true);
  await user.click(events!);
  expect(actions.open).toHaveBeenLastCalledWith(groups[1], true);
  await user.keyboard('{Enter}');
  expect(actions.open).toHaveBeenLastCalledWith(groups[1], false);
});

it('shows loading, then a retry after a failed relation load, and an open failure', async () => {
  const user = userEvent.setup();
  renderCard({}, true);
  expect(screen.getByRole('status').textContent).toBe('Loading relations…');
  cleanup();
  const actions = renderCard({ relations: { status: 'error', message: 'boom' }, openError: 'gone' });
  expect(screen.getAllByRole('alert').map(el => el.textContent)).toEqual(['Could not load relations. boom', 'Could not open the relation. gone']);
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(actions.retryRelations).toHaveBeenCalledOnce();
});

it('keeps keyboard focus on Retry while it reloads and fails again, then hands it to the title', async () => {
  const user = userEvent.setup();
  const actions: RowCardActions = { select: vi.fn(), toggle: vi.fn(), close: vi.fn(), focus: vi.fn(), details: vi.fn(), retryRelations: vi.fn(), open: vi.fn() };
  const card = (relations: RowNode['relations']) => <RowCard node={node({ relations })} entity={entity} index={index} full selected actions={actions} />;
  const { rerender } = render(card({ status: 'error', message: 'boom' }));
  const retry = screen.getByRole('button', { name: 'Retry' });
  retry.focus();
  await user.keyboard('{Enter}');
  expect(actions.retryRelations).toHaveBeenCalledOnce();
  rerender(card({ status: 'loading', retry: true }));
  expect(document.activeElement).toBe(retry);
  expect(retry.getAttribute('aria-disabled')).toBe('true');
  await user.keyboard('{Enter}');
  expect(actions.retryRelations).toHaveBeenCalledOnce();
  rerender(card({ status: 'error', message: 'again' }));
  expect(document.activeElement).toBe(retry);
  rerender(card({ status: 'loading', retry: true }));
  rerender(card({ status: 'ready', groups: [] }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' }));
});

it('offers no relations for a row without a key', () => {
  render(<RowCard node={node({ row: { entity: 'one', label: 'Example', key: null, row: values } })} entity={entity} index={index} full selected
    actions={{ select: vi.fn(), toggle: vi.fn(), close: vi.fn(), focus: vi.fn(), details: vi.fn(), retryRelations: vi.fn(), open: vi.fn() }} />);
  expect(screen.queryByRole('region', { name: 'Relations' })).toBeNull();
});

it('focuses the neighborhood of a collapsed card, telling a pointer click from a key', async () => {
  const user = userEvent.setup();
  const actions = renderCard({ collapsed: true });
  expect(screen.getByRole('button', { name: 'Expand' })).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Focus neighborhood' }));
  expect(actions.focus).toHaveBeenLastCalledWith(true);
  await user.keyboard('{Enter}');
  expect(actions.focus).toHaveBeenLastCalledWith(false);
});

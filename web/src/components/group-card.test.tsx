// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { Entity } from '../api';
import type { Group, GroupNode } from '../graph/store';
import { strings } from '../i18n/strings';
import { GroupCard, type GroupCardActions } from './group-card';

const rows = Array.from({ length: 25 }, (_, i) => ({ entity: 'events', key: { id: i }, label: `Event ${i + 1}`, row: {} }));
const index = {
  entities: new Map([['events', { id: 'events', display_name: 'Space events' } as Entity]]),
  relations: new Map([['rel', { id: 'rel', kind: 'fk' as const, navigable: true, confidence: 1, name: 'rel', from: { entity: 'events', columns: ['space_id'] }, to: { entity: 'spaces', columns: ['id'] } }]]),
};

function node(patch: Partial<Group>): GroupNode {
  const group: Group = { source: { entity: 'spaces', key: { id: 71 }, label: 'North Pier' }, relation: 'rel', relationKind: 'fk',
    direction: 'incoming', entity: 'events', entityLabel: 'Space events', total: 1243, rows, opened: [], status: 'idle', done: false, ...patch };
  return { kind: 'group', group, label: strings.canvas.groupLabel(group.total, group.entityLabel), instance: 1, x: 0, y: 0,
    target: { x: 0, y: 0 }, color: '#fff', size: 8 };
}

function renderGroup(patch: Partial<Group> = {}, open: boolean[] = []) {
  const actions: GroupCardActions = { select: vi.fn(), toggle: vi.fn(), close: vi.fn(), focus: vi.fn(), more: vi.fn(), open: vi.fn() };
  const view = render(<GroupCard node={node(patch)} index={index} open={open} full selected={false} actions={actions} />);
  return { actions, rerender: (next: Partial<Group>) => view.rerender(<GroupCard node={node(next)} index={index} open={open} full selected={false} actions={actions} />) };
}

afterEach(cleanup);

it('titles the group by count and entity, lists the first page and loads 25 more', async () => {
  const user = userEvent.setup();
  const { actions } = renderGroup({}, [false, true]);
  const card = screen.getByRole('article', { name: '1,243 space events' });
  expect(within(card).getByText('North Pier · space_id')).toBeDefined();
  const items = within(card).getAllByRole('listitem');
  expect(items).toHaveLength(25);
  expect(items[1]!.textContent).toBe('Event 2Opened');
  expect(within(items[1]!).getByRole('button').getAttribute('aria-current')).toBe('true');
  expect(screen.getByRole('status').textContent).toBe('Showing 25 of 1,243');
  await user.click(within(items[4]!).getByRole('button'));
  expect(actions.open).toHaveBeenLastCalledWith(4, true);
  await user.keyboard('{Enter}');
  expect(actions.open).toHaveBeenLastCalledWith(4, false);
  await user.click(screen.getByRole('button', { name: 'Load 25 more' }));
  expect(actions.more).toHaveBeenCalledOnce();
});

it('says the count is unavailable and keeps focus in the list when the last page arrives', async () => {
  const user = userEvent.setup();
  const { rerender } = renderGroup({ total: -1 });
  expect(screen.getByRole('article', { name: 'space events · count unavailable' })).toBeDefined();
  expect(screen.getByRole('status').textContent).toBe('Showing 25');
  const more = screen.getByRole('button', { name: 'Load 25 more' });
  await user.click(more);
  rerender({ total: -1, status: 'loading' });
  expect(more.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(more);
  rerender({ total: -1, done: true, rows: [...rows, { ...rows[0]!, label: 'Event 26' }] });
  expect(screen.queryByRole('button', { name: /Load/ })).toBeNull();
  expect(document.activeElement?.textContent).toMatch(/^Event 2[56]$/);
});

it('shows a page failure and keeps the load control for a retry', () => {
  renderGroup({ status: 'error', error: 'timeout', rows: [] });
  expect(screen.getByRole('alert').textContent).toBe('Could not load rows. timeout');
  expect(screen.getByRole('button', { name: 'Load 25 more' })).toBeDefined();
});

it('focuses the group neighborhood, telling a pointer click from a key', async () => {
  const user = userEvent.setup();
  const { actions } = renderGroup();
  await user.click(screen.getByRole('button', { name: 'Focus neighborhood' }));
  expect(actions.focus).toHaveBeenLastCalledWith(true);
  await user.keyboard('{Enter}');
  expect(actions.focus).toHaveBeenLastCalledWith(false);
});

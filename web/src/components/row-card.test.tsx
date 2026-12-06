// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RowCard } from './row-card';
import type { Entity, Semantic } from '../api';

it('shows the label and three ranked fields with the omitted count', () => {
  const values = { id: 8, label: 'Example', notes: null, status: 'active', name: 'A', email: 'a@example.test', payload: { size: 2 } };
  const entity: Entity = { id: 'one', table: 'people', schema: '', connection_id: '', display_name: 'People', primary_key: ['id'],
    label_column: 'label', row_estimate: null, columns: Object.keys(values).map(name => ({ name, sql_type: 'text', nullable: true,
      is_pk: name === 'id', semantic: name as Semantic })) };
  render(<RowCard row={{ entity: 'one', label: 'Example', key: { id: 8 }, row: values }} entity={entity} full collapsed={false}
    selected onSelect={vi.fn()} onToggle={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Example' })).toBeDefined();
  expect(screen.getAllByRole('term').map(el => el.textContent)).toEqual(['status', 'name', 'email']);
  expect(screen.getByText('+2 more')).toBeDefined();
});

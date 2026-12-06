import type { Entity, RowRef } from '../api';
import { strings } from '../i18n/strings';
import { formatCell } from './format';

const preferred = new Set(['name', 'email', 'status', 'datetime', 'money', 'url']);

function summaryFields(row: RowRef, entity?: Entity) {
  const columns = new Map(entity?.columns.map(column => [column.name, column]));
  const candidates = Object.entries(row.row).filter(([key]) =>
    key !== entity?.label_column && !Object.hasOwn(row.key ?? {}, key));
  function score([name, value]: [string, unknown]) {
    if (value == null) return 0;
    return 1 + Number((typeof value === 'string' && value.length <= 64) || typeof value === 'number' || typeof value === 'boolean') * 2
      + Number(preferred.has(columns.get(name)?.semantic ?? ''));
  }
  const order = new Map(entity?.columns.map((column, i) => [column.name, i]));
  candidates.sort((a, b) => score(b) - score(a) || (order.get(a[0]) ?? Infinity) - (order.get(b[0]) ?? Infinity));
  return { fields: candidates.slice(0, 3), more: Math.max(0, candidates.length - 3) };
}

interface Props {
  row: RowRef; entity?: Entity; full: boolean; collapsed: boolean; selected: boolean;
  onSelect: () => void; onToggle: () => void; onClose: () => void;
}

function focusTitleOnRemoval(actions: HTMLDivElement | null) {
  if (!actions) return;
  return () => {
    if (actions.contains(document.activeElement)) actions.parentElement?.querySelector<HTMLButtonElement>('.row-title')?.focus({ preventScroll: true });
  };
}

export function RowCard({ row, entity, full, collapsed, selected, onSelect, onToggle, onClose }: Props) {
  const expanded = full && !collapsed;
  const summary = expanded ? summaryFields(row, entity) : null;
  const subtitle = [entity?.display_name ?? row.entity, ...Object.entries(row.key ?? {}).map(([name, value]) => `${name} ${formatCell(value)}`)].join(' · ');
  const s = strings.canvas;
  return <article className={expanded ? 'row-card' : 'row-chip'} aria-label={row.label} data-selected={selected}>
    <button className="row-title" type="button" title={row.label} aria-pressed={selected} onClick={onSelect}>{row.label}</button>
    {expanded && <>
      <div className="row-entity" title={subtitle}>{subtitle}</div>
      <dl>{summary?.fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{formatCell(value)}</dd></div>)}</dl>
      {summary && summary.more > 0 && <small>{s.more(summary.more)}</small>}
    </>}
    {full && <div ref={focusTitleOnRemoval} className="row-actions">
      <button type="button" aria-expanded={expanded} onClick={onToggle}>{expanded ? s.collapse : s.expand}</button>
      <button type="button" onClick={onClose}>{s.close}</button>
    </div>}
  </article>;
}

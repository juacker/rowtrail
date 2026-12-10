import type { Entity, NeighborGroup, RowRef } from '../api';
import type { RowNode } from '../graph/store';
import { strings } from '../i18n/strings';
import { RelationList, type SchemaIndex } from './card-relations';
import { FieldList } from './card-fields';
import { focusTitleOnRemoval } from './card-focus';
import { formatCell, formatValue } from './format';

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
  return { fields: candidates.slice(0, 3).map(([name, value]) => [name, formatValue(value, columns.get(name)?.semantic).text] as const),
    more: Math.max(0, candidates.length - 3) };
}

export interface RowCardActions {
  select: () => void; toggle: () => void; close: () => void;
  /** Frames the card with the cards it is connected to. */
  focus: (byPointer: boolean) => void;
  details: () => void; retryRelations: () => void; /** `byPointer`: a pointer click, not a key or assistive technology, activated the relation. */
  open: (group: NeighborGroup, byPointer: boolean) => void;
}

interface Props { node: RowNode; entity?: Entity; index: SchemaIndex; full: boolean; selected: boolean; actions: RowCardActions }

export function RowCard({ node, entity, index, full, selected, actions }: Props) {
  const { row } = node;
  const expanded = full && !node.collapsed;
  const details = expanded && !!node.details;
  const summary = expanded && !details ? summaryFields(row, entity) : null;
  const subtitle = [entity?.display_name ?? row.entity, ...Object.entries(row.key ?? {}).map(([name, value]) => `${name} ${formatCell(value)}`)].join(' · ');
  const s = strings.canvas;
  return <article className={expanded ? 'row-card' : 'row-chip'} aria-label={row.label} data-selected={selected} data-details={details}>
    <button className="row-title" type="button" title={row.label} aria-pressed={selected} onClick={actions.select}>{row.label}</button>
    {expanded && <div ref={focusTitleOnRemoval} className="card-body">
      <div className="row-entity" title={subtitle}>{subtitle}</div>
      {details ? <FieldList row={row} entity={entity} />
        : <dl>{summary?.fields.map(([name, text]) => <div key={name}><dt>{name}</dt><dd title={text}>{text}</dd></div>)}</dl>}
      <button type="button" className="card-link" aria-expanded={details} onClick={actions.details}>
        {details ? s.showFewerFields : summary && summary.more > 0 ? s.more(summary.more) : s.showAllFields(Object.keys(row.row).length)}
      </button>
      {/* Relations stay listed once loaded, so opening one never removes the button that has focus. */}
      {(selected || details || node.relations) && row.key !== null &&
        <RelationList node={node} index={index} onRetry={actions.retryRelations} onOpen={actions.open} />}
    </div>}
    {full && <div ref={focusTitleOnRemoval} className="row-actions">
      <button type="button" aria-expanded={expanded} onClick={actions.toggle}>{expanded ? s.collapse : s.expand}</button>
      <button type="button" aria-label={s.focusNeighborhood} title={s.focusNeighborhood} onClick={(event) => { actions.focus(event.detail > 0); }}>{s.focus}</button>
      <button type="button" aria-keyshortcuts="Delete" onClick={actions.close}>{s.close}</button>
    </div>}
  </article>;
}

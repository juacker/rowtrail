import type { GroupNode } from '../graph/store';
import { pageSize } from '../graph/explore';
import { strings } from '../i18n/strings';
import type { SchemaIndex } from './card-relations';
import { focusTitleOnRemoval } from './card-focus';

export interface GroupCardActions { select: () => void; toggle: () => void; close: () => void; focus: (byPointer: boolean) => void; more: () => void; open: (index: number, byPointer: boolean) => void }

interface Props { node: GroupNode; index: SchemaIndex; open: boolean[]; full: boolean; selected: boolean; actions: GroupCardActions }

// When the last page arrives the load button goes away; keep focus in the list.
function focusLastRowOnRemoval(button: HTMLButtonElement | null) {
  if (!button) return;
  const card = button.closest('article');
  return () => {
    if (button !== document.activeElement) return;
    const list = card?.querySelector<HTMLElement>('.group-rows');
    const target = list?.querySelector<HTMLButtonElement>('li:last-child .group-row') ?? card?.querySelector<HTMLButtonElement>('.row-title');
    target?.focus({ preventScroll: true });
    // Only the list scrolls to the row; the canvas reveals it from where it is then shown.
    if (list) list.scrollTop = list.scrollHeight;
  };
}

/** One relation's rows, 25 per page, any of which can be opened as its own card. */
export function GroupCard({ node, index, open, full, selected, actions }: Props) {
  const { group } = node;
  const expanded = full && !node.collapsed;
  const title = node.label;
  const columns = index.relations.get(group.relation)?.from.columns.join(', ') ?? '';
  const loading = group.status === 'loading';
  const s = strings.canvas;
  return <article className={expanded ? 'row-card group-card' : 'row-chip group-chip'} aria-label={title} data-selected={selected}>
    <button className="row-title" type="button" title={title} aria-pressed={selected} onClick={actions.select}>{title}</button>
    {expanded && <div ref={focusTitleOnRemoval} className="card-body">
      <div className="row-entity">{s.groupSource(group.source.label, columns)}</div>
      {group.rows.length > 0 && <ul className="group-rows" data-scroll>
        {group.rows.map((row, i) => <li key={i}>
          <button type="button" className="group-row" aria-current={open[i] ? 'true' : undefined} onClick={(event) => actions.open(i, event.detail > 0)}>
            <span>{row.label}</span>{open[i] && <small>{s.openedRow}</small>}
          </button>
        </li>)}
      </ul>}
      {group.done && group.rows.length === 0 && <p className="muted">{s.groupEmpty}</p>}
      {group.status === 'error' && <p role="alert">{s.groupFailed(group.error ?? '')}</p>}
      <div className="group-foot">
        <span role="status">{loading && group.rows.length === 0 ? s.loadingMore : s.groupShowing(group.rows.length, group.total)}</span>
        {!group.done && <button ref={focusLastRowOnRemoval} type="button" className="card-link" aria-disabled={loading}
          onClick={actions.more}>{loading ? s.loadingMore : s.loadMore(pageSize)}</button>}
      </div>
    </div>}
    {full && <div ref={focusTitleOnRemoval} className="row-actions">
      <button type="button" aria-expanded={expanded} onClick={actions.toggle}>{expanded ? s.collapse : s.expand}</button>
      <button type="button" aria-label={s.focusNeighborhood} title={s.focusNeighborhood} onClick={(event) => { actions.focus(event.detail > 0); }}>{s.focus}</button>
      <button type="button" aria-keyshortcuts="Delete" onClick={actions.close}>{s.close}</button>
    </div>}
  </article>;
}

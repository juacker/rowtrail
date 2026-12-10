import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ConnectionInfo, Schema } from '../api';
import { strings } from '../i18n/strings';

interface Props {
  id: string;
  collapsed: boolean;
  /** Takes focus in place of a control of the collapsed panel, such as Add connection after its form closes. */
  fallbackFocus: RefObject<HTMLElement | null>;
  connections: ConnectionInfo[];
  schema: Schema;
  busy: boolean;
  editing: boolean;
  pickerUncertain: boolean;
  catalogError: string | null;
  onRetry: () => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
}

export function LeftPanel({ id, collapsed, fallbackFocus, connections, schema, busy, editing, pickerUncertain, catalogError, onRetry, onAdd, onRemove }: Props) {
  const s = strings.connections;
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const description = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (description.current) description.current.scrollTop = 0;
  }, [catalogError]);
  const retryButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<number | 'add' | null>(null);
  const restoreRetryFocus = useRef(false);
  useLayoutEffect(() => {
    if (busy) return;
    if (restoreRetryFocus.current) {
      // Disabling or removing Retry can leave focus on the document. Preserve a new focus chosen during the request.
      if (document.activeElement === document.body || document.activeElement === retryButton.current) {
        (retryButton.current ?? (collapsed ? fallbackFocus.current : heading.current))?.focus();
      }
      restoreRetryFocus.current = false;
    }
    if (editing) return;
    if (connections.length === 0) {
      // The first-run form has no Add button to return to when it closes.
      returnFocus.current = 0;
      return;
    }
    const target = returnFocus.current;
    if (target === null) return;
    const next = target === 'add' ? null : panel.current?.querySelectorAll<HTMLButtonElement>('.conn-toggle')[target];
    if (document.activeElement === document.body) {
      (collapsed ? fallbackFocus.current : next ?? addButton.current)?.focus();
    }
    returnFocus.current = null;
  }, [busy, editing, connections, collapsed, fallbackFocus]);
  return (
    <div ref={panel} id={id} className="panel panel-left" role={collapsed ? undefined : 'complementary'}
      aria-label={collapsed ? undefined : s.title} hidden={collapsed && !catalogError && !pickerUncertain}>
      <div hidden={collapsed}>
        <h2 ref={heading} tabIndex={-1} className="panel-title">{s.title}</h2>
        {connections.length > 0 && <button ref={addButton} className="link" disabled={busy || editing} onClick={() => {
          returnFocus.current = 'add';
          onAdd();
        }}>{s.add}</button>}
        {connections.length === 0 ? <p className="muted">{s.empty}</p> : null}
      </div>
      {(catalogError || pickerUncertain) && (
        <div className={catalogError ? 'catalog-notice banner banner-error' : 'catalog-notice'} role={catalogError ? 'alert' : undefined}>
          {catalogError && <div ref={description} tabIndex={collapsed ? 0 : undefined}><strong>{s.refreshFailed}</strong><p>{catalogError}</p></div>}
          <button ref={retryButton} type="button" disabled={busy} onClick={() => {
            restoreRetryFocus.current = true;
            onRetry();
          }}>{catalogError ? s.retry : s.refresh}</button>
        </div>
      )}
      <ul className="conn-list" hidden={collapsed}>
        {connections.map((connection, index) => (
          <ConnectionRow key={connection.id} connection={connection} schema={schema} busy={busy || editing} onRemove={(id) => {
            returnFocus.current = index;
            onRemove(id);
          }} />
        ))}
      </ul>
    </div>
  );
}

function ConnectionRow({ connection: c, schema, busy, onRemove }: Pick<Props, 'schema' | 'busy' | 'onRemove'> & { connection: ConnectionInfo }) {
  const [expanded, setExpanded] = useState(true);
  const detailsId = useId();
  const s = strings.connections;
  const entities = schema.entities.filter((e) => e.connection_id === c.id);
  return (
    <li className="conn" data-testid={`connection-${c.id}`}>
      <button type="button" className="conn-toggle" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(!expanded)}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        {c.name}
      </button>
      <div className="conn-flags">
        <span className={`engine engine-${c.engine}`}>{c.engine}</span>
        <span className={c.readonly.session_enforced ? 'flag flag-ok' : 'flag flag-error'}>
          {c.readonly.session_enforced ? s.readOnlyEnforced : s.readOnlyNotEnforced}
        </span>
        {c.readonly.user_can_write === null && <span className="flag flag-warn">{s.unknownWriteAccess}</span>}
        {c.readonly.user_can_write === true && <span className="flag flag-warn">{s.userCanWrite}</span>}
      </div>
      <div id={detailsId} hidden={!expanded}>
        <span className="muted conn-db">{c.database}</span>
        {c.readonly.notes.map((note, index) => (
          <p key={`${index}-${note}`} className="conn-note">
            {note}
          </p>
        ))}
        <div className="muted small">{s.tables(c.entity_count)}</div>
        <ul className="entity-list">
          {entities.map((e) => (
            <li key={e.id} className="entity" title={`${e.schema}.${e.table}`}>
              <span>{e.display_name}</span>
              <span className="muted small">
                {e.row_estimate === null && <span className="sr-only">{s.unknownRows}</span>}
                <span aria-hidden={e.row_estimate === null}>{s.rows(e.row_estimate)}</span>
              </span>
            </li>
          ))}
        </ul>
        <button className="link small" disabled={busy} aria-label={s.removeNamed(c.name)} onClick={() => {
          if (window.confirm(s.confirmRemove(c.name))) onRemove(c.id);
        }}>{s.remove}</button>
      </div>
    </li>
  );
}

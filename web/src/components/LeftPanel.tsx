import { useId, useState } from 'react';
import type { ConnectionInfo, Schema } from '../api';
import { strings } from '../i18n/strings';

interface Props {
  connections: ConnectionInfo[];
  schema: Schema;
  busy: boolean;
  onAdd: () => void;
  onRemove: (id: string) => void;
}

export function LeftPanel({ connections, schema, busy, onAdd, onRemove }: Props) {
  const s = strings.connections;
  return (
    <aside className="panel panel-left" aria-label={s.title}>
      <h2 className="panel-title">{s.title}</h2>
      {connections.length > 0 && <button className="link" disabled={busy} onClick={onAdd}>{s.add}</button>}
      {connections.length === 0 ? <p className="muted">{s.empty}</p> : null}
      <ul className="conn-list">
        {connections.map((connection) => (
          <ConnectionRow key={connection.id} connection={connection} schema={schema} busy={busy} onRemove={onRemove} />
        ))}
      </ul>
    </aside>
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
              <span className="muted small">{s.rows(e.row_estimate)}</span>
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

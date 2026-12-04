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
        {connections.map((c) => {
          const entities = schema.entities.filter((e) => e.connection_id === c.id);
          return (
            <li key={c.id} className="conn" data-testid={`connection-${c.id}`}>
              <div className="conn-head">
                <span className={`engine engine-${c.engine}`}>{c.engine}</span>
                <span className="conn-name">{c.name}</span>
                <span className="muted conn-db">{c.database}</span>
              </div>
              <div className="conn-flags">
                <span className={c.readonly.session_enforced ? 'flag flag-ok' : 'flag flag-error'}>
                  {c.readonly.session_enforced ? s.readOnlyEnforced : s.readOnlyNotEnforced}
                </span>
                {c.readonly.user_can_write === null && <span className="flag flag-warn">{s.unknownWriteAccess}</span>}
                {c.readonly.user_can_write === true ? <span className="flag flag-warn">{s.userCanWrite}</span> : null}
              </div>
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
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

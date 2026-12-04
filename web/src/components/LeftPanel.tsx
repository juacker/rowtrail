import type { ConnectionInfo, Schema } from '../api';
import { strings } from '../i18n/strings';

interface Props {
  connections: ConnectionInfo[];
  schema: Schema;
}

export function LeftPanel({ connections, schema }: Props) {
  const s = strings.connections;
  return (
    <aside className="panel panel-left" aria-label={s.title}>
      <h2 className="panel-title">{s.title}</h2>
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
                <span className={c.readonly.session_enforced ? 'flag flag-ok' : 'flag flag-warn'}>
                  {c.readonly.session_enforced ? s.readOnlyEnforced : s.readOnlyNotEnforced}
                </span>
                {c.readonly.user_can_write ? <span className="flag flag-warn">{s.userCanWrite}</span> : null}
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
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

import { useState, type FormEvent } from 'react';
import { strings } from '../i18n/strings';

interface Props {
  mock: boolean;
  version: string | null;
  searching: boolean;
  disabled: boolean;
  onSearch: (q: string) => void;
}

export function TopBar({ mock, version, searching, disabled, onSearch }: Props) {
  const [q, setQ] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSearch(q);
  };
  return (
    <header className="topbar">
      <div className="brand">{strings.appName}</div>
      <form className="search" role="search" onSubmit={submit}>
        <input
          type="search"
          name="q"
          aria-label={strings.search.label}
          placeholder={strings.search.placeholder}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" disabled={disabled || searching || q.trim() === ''}>
          {searching ? strings.search.running : strings.search.submit}
        </button>
      </form>
      <div className="topbar-meta">
        {mock ? <span className="badge badge-mock">{strings.mockBadge}</span> : null}
        {version ? <span className="muted">{strings.version(version)}</span> : null}
      </div>
    </header>
  );
}

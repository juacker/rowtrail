import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { strings } from '../i18n/strings';
import { shortcutKey } from './keyboard';

interface Props {
  mock: boolean;
  version: string | null;
  searching: boolean;
  disabled: boolean;
  onSearch: (q: string) => void;
  /** Shown before the product name. */
  leading?: ReactNode;
}

const shortcut = '/';

export function TopBar({ mock, version, searching, disabled, onSearch, leading }: Props) {
  const [q, setQ] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key !== shortcut || !shortcutKey(event)) return;
      const field = input.current;
      if (!field || field.disabled) return;
      event.preventDefault();
      field.focus();
      field.select();
    }
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSearch(q);
  };
  return (
    <header className="topbar">
      {leading}
      <div className="brand">{strings.appName}</div>
      <form className="search" role="search" onSubmit={submit}>
        <span className="search-field">
          <input
            ref={input}
            type="search"
            name="q"
            aria-label={strings.search.label}
            aria-keyshortcuts={shortcut}
            placeholder={strings.search.placeholder}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
          />
          <kbd aria-hidden="true">{shortcut}</kbd>
        </span>
        <button type="submit" disabled={disabled || q.trim() === ''}>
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

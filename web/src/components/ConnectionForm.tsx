import { useEffect, useId, useRef } from 'react';
import type { AddConnectionRequest } from '../api';
import { strings } from '../i18n/strings';

interface Props {
  first: boolean;
  busy: boolean;
  error: string | null;
  onSubmit: (connection: AddConnectionRequest) => void;
  onPick: (name?: string) => void;
  onCancel: () => void;
}

export function ConnectionForm({ first, busy, error, onSubmit, onPick, onCancel }: Props) {
  const s = strings.connections;
  const heading = useId();
  const pickerHint = useId();
  const urlInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<'name' | 'picker' | 'url' | null>('name');
  useEffect(() => {
    if (busy) return;
    const active = document.activeElement;
    const focusInForm = active === document.body || urlInput.current?.form?.contains(active);
    if (nextFocus.current === 'name' && (!first || focusInForm)) nameInput.current?.focus();
    if (nextFocus.current === 'picker' && focusInForm) picker.current?.focus();
    if (nextFocus.current === 'url' && focusInForm) urlInput.current?.focus();
    nextFocus.current = null;
  }, [busy, error, first]);
  return (
    <section className="connection-editor" aria-labelledby={heading}>
      <h1 id={heading}>{first ? s.first : s.add}</h1>
      {first && <p className="muted">{s.intro}</p>}
      <form method="post" autoComplete="off" onSubmit={(event) => {
        event.preventDefault();
        const input = urlInput.current;
        if (!input || busy) return;
        const field = new FormData(event.currentTarget).get('name');
        const name = typeof field === 'string' ? field.trim() : '';
        const url = input.value;
        nextFocus.current = 'url';
        input.value = '';
        onSubmit(name ? { name, url } : { url });
      }}>
        <label>{s.name}<input ref={nameInput} name="name" disabled={busy} /></label>
        <button ref={picker} type="button" className="pick-sqlite" aria-describedby={pickerHint} disabled={busy} onClick={() => {
          nextFocus.current = 'picker';
          onPick(nameInput.current?.value.trim() || undefined);
        }}>{s.pickSqlite}</button>
        <span className="muted" id={pickerHint}>{s.pickerHint}</span>
        <label>{s.url}<input ref={urlInput} type="text" required disabled={busy} spellCheck={false} autoComplete="off" /></label>
        {error && <div role="alert" className="banner-error banner">{error}</div>}
        <div className="form-actions">
          <button disabled={busy}>{s.add}</button>
          {!first && <button type="button" className="link" disabled={busy} onClick={onCancel}>{s.cancel}</button>}
        </div>
      </form>
      <h2 className="section-title">{s.examplesTitle}</h2>
      <dl className="url-examples">
        {s.examples.map(({ engine, urls }) => <div key={engine}>
          <dt>{engine} {engine !== 'SQLite' && <small className="muted">{s.comingSoon}</small>}</dt>
          {urls.map((url) => <dd key={url}><code>{url}</code></dd>)}
        </div>)}
      </dl>
    </section>
  );
}

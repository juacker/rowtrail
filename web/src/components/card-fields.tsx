import { useEffect, useState } from 'react';
import type { Entity, RowRef } from '../api';
import { strings } from '../i18n/strings';
import { formatValue, type Formatted } from './format';

function CopyButton({ field, value }: { field: string; value: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('failed');
    }
  }
  const s = strings.canvas;
  return <>
    <button type="button" className="copy" aria-label={s.copy(field)} title={s.copy(field)} onClick={() => void handleCopy()}>
      {state === 'copied' ? '✓' : state === 'failed' ? '!' : '⧉'}
    </button>
    <span className="sr-only" role="status">{state === 'copied' ? s.copied(field) : state === 'failed' ? s.copyFailed(field) : ''}</span>
  </>;
}

export function Value({ value }: { value: Formatted }) {
  if (value.href) return <a href={value.href} target="_blank" rel="noopener noreferrer">{value.text}</a>;
  if (value.kind === 'json') return <pre data-scroll>{value.text}</pre>;
  return <span className={`value-${value.kind}`} title={value.raw}>{value.text}</span>;
}

/** Every field of the row, formatted by semantic type, each with a copy control. */
export function FieldList({ row, entity }: { row: RowRef; entity?: Entity }) {
  const semantics = new Map(entity?.columns.map(column => [column.name, column.semantic]));
  return <dl className="field-list" data-scroll>
    {Object.entries(row.row).map(([name, raw]) => {
      const value = formatValue(raw, semantics.get(name));
      return <div key={name}>
        <dt title={name}>{name}</dt>
        <dd>
          <Value value={value} />
          {value.note && <small className="value-note">{value.note}</small>}
        </dd>
        <CopyButton field={value.preview ? strings.canvas.previewOf(name) : name} value={value.copy} />
      </div>;
    })}
  </dl>;
}

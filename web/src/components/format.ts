import { strings } from '../i18n/strings';

function isBinary(v: unknown): v is { $bytes: string; len: number } {
  return typeof v === 'object' && v !== null && '$bytes' in v && typeof v.$bytes === 'string' && 'len' in v && typeof v.len === 'number';
}

/** Renders a JSON-serialized cell value (docs/API.md) as display text. Semantic formatting comes in M1. */
export function formatCell(v: unknown): string {
  if (v === null || v === undefined) return strings.details.nullValue;
  if (isBinary(v)) return strings.details.bytes(v.len);
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}

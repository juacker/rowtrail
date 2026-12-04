import type { QueryKind } from '../api/types';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Classifies a search value the way the server does (docs/API.md `query_kind`). */
export function classifyQuery(raw: string): QueryKind {
  const q = raw.trim();
  if (EMAIL.test(q)) return 'email';
  if (UUID.test(q)) return 'uuid';
  if (INTEGER.test(q)) return 'integer';
  if (NUMBER.test(q)) return 'number';
  if (DATE.test(q) && !Number.isNaN(Date.parse(q.slice(0, 10)))) return 'date';
  return 'text';
}

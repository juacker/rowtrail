import type { BinaryValue, Semantic } from '../api';
import { strings } from '../i18n/strings';

const BINARY_PREVIEW = 64;
// Canonical padded base64 of at most 64 bytes (88 characters): the unused bits before padding are zero.
const base64 = /^(?:[A-Za-z0-9+/]{4}){0,21}(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

// Only the exact shape crates/core/src/row.rs emits: two fields, and the canonical padded base64
// preview of the first min(len, 64) bytes. Any other object, such as a JSON document with more
// fields, is JSON.
function isBinary(v: unknown): v is BinaryValue {
  if (typeof v !== 'object' || v === null || Object.keys(v).length !== 2 || !('$bytes' in v && 'len' in v)) return false;
  const { $bytes, len } = v;
  if (typeof $bytes !== 'string' || typeof len !== 'number' || !Number.isSafeInteger(len) || !base64.test($bytes)) return false;
  const decoded = $bytes.length / 4 * 3 - ($bytes.endsWith('==') ? 2 : $bytes.endsWith('=') ? 1 : 0);
  return decoded === Math.min(len, BINARY_PREVIEW);
}

/** Renders a JSON-serialized cell value (docs/API.md) as plain display text. */
export function formatCell(v: unknown): string {
  if (v === null || v === undefined) return strings.details.nullValue;
  if (isBinary(v)) return strings.details.bytes(v.len);
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}

export interface Formatted {
  text: string;
  /** Exact value for the clipboard; NULL copies its displayed representation. */
  copy: string;
  href?: string;
  /** Raw value when the display text differs from it. */
  raw?: string;
  /** Secondary text, such as a binary preview. */
  note?: string;
  /** The clipboard gets only a preview of the value: the first 64 bytes of a longer binary. */
  preview?: boolean;
  kind: 'null' | 'link' | 'json' | 'mono' | 'text';
}

const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
const dateTimePattern = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// Shows the stored wall-clock time without converting it, so a value with no zone is not
// misread as local or UTC. The zone, if any, is printed as stored.
function formatDateTime(value: string, withTime: boolean): string | null {
  const m = dateTimePattern.exec(value);
  if (!m || (m[4] === undefined) === withTime) return null;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = m.slice(1, 7).map(part => part === undefined ? 0 : Number(part));
  // Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear keeps the stored year.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  // Intl numbers years by era, so ISO year 0 (1 BC) would print as 1; print the stored year instead.
  const dateText = year === 0
    ? dateFormat.formatToParts(date).map(part => part.type === 'year' ? '0' : part.value).join('')
    : dateFormat.format(date);
  if (!withTime) return dateText;
  const zone = m[8] === undefined ? '' : m[8] === 'Z' ? ' UTC' : ` ${m[8]}`;
  return `${dateText}, ${timeFormat.format(date)}${m[7] ?? ''}${zone}`;
}

// Groups the integer digits of an exact decimal string without rounding or assuming a currency.
function groupDigits(value: string): string | null {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(value);
  if (!m) return null;
  return `${m[1]}${m[2]!.replace(/\B(?=(\d{3})+$)/g, ',')}${m[3] ?? ''}`;
}

function coordinate(value: string, positive: string, negative: string): string | null {
  const m = /^(-?)(\d+(?:\.\d+)?)$/.exec(value);
  return m ? `${m[2]}° ${m[1] ? negative : positive}` : null;
}

function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Formats a cell for display by its column's semantic type, keeping the exact value for copying. */
export function formatValue(value: unknown, semantic?: Semantic): Formatted {
  if (value === null || value === undefined) return { text: strings.details.nullValue, copy: strings.details.nullValue, kind: 'null' };
  if (isBinary(value)) {
    const note = value.len > BINARY_PREVIEW ? strings.details.binaryPreview(value.$bytes) : value.$bytes;
    return { text: strings.details.bytes(value.len), copy: value.$bytes, note, kind: 'mono', ...(value.len > BINARY_PREVIEW && { preview: true }) };
  }
  if (typeof value === 'object') return { text: JSON.stringify(value, null, 2), copy: JSON.stringify(value), kind: 'json' };
  const raw = typeof value === 'string' ? value
    : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? String(value) : JSON.stringify(value) ?? '';
  const plain = (text: string | null, kind: Formatted['kind'] = 'text'): Formatted =>
    text === null || text === raw ? { text: raw, copy: raw, kind } : { text, copy: raw, raw, kind };
  switch (semantic) {
    case 'url': {
      const href = typeof value === 'string' ? httpUrl(value) : undefined;
      return href ? { text: raw, copy: raw, href, kind: 'link' } : plain(null);
    }
    case 'email':
      return typeof value === 'string' && /^[^\s@?#&/:]+@[^\s@?#&/:]+$/.test(value)
        ? { text: raw, copy: raw, href: `mailto:${value}`, kind: 'link' } : plain(null);
    case 'money':
      return plain(groupDigits(raw));
    case 'datetime':
    case 'date':
      return plain(typeof value === 'string' ? formatDateTime(value, semantic === 'datetime') : null);
    case 'boolean':
      return plain(value === true || value === 1 || value === '1' ? strings.details.trueValue
        : value === false || value === 0 || value === '0' ? strings.details.falseValue : null);
    case 'latitude':
      return plain(coordinate(raw, 'N', 'S'));
    case 'longitude':
      return plain(coordinate(raw, 'E', 'W'));
    case 'id':
    case 'uuid':
      return plain(null, 'mono');
    default:
      return plain(null);
  }
}

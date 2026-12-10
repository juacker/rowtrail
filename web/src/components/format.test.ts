import { expect, it } from 'vitest';
import type { Semantic } from '../api';
import { formatCell, formatValue } from './format';

it.each<[unknown, Semantic | undefined, string, string]>([
  [null, 'email', 'NULL', 'NULL'],
  ['ana@example.test', 'email', 'ana@example.test', 'ana@example.test'],
  ['1234567.5', 'money', '1,234,567.5', '1234567.5'],
  ['-98765432109876543210.0100', 'money', '-98,765,432,109,876,543,210.0100', '-98765432109876543210.0100'],
  [1999.9, 'money', '1,999.9', '1999.9'],
  ['Infinity', 'money', 'Infinity', 'Infinity'],
  ['2025-06-14T09:05:03', 'datetime', '14 Jun 2025, 09:05:03', '2025-06-14T09:05:03'],
  ['2025-06-14T23:05:03Z', 'datetime', '14 Jun 2025, 23:05:03 UTC', '2025-06-14T23:05:03Z'],
  ['2025-06-14 23:05:03.25+02:00', 'datetime', '14 Jun 2025, 23:05:03.25 +02:00', '2025-06-14 23:05:03.25+02:00'],
  ['2025-02-30T10:00:00', 'datetime', '2025-02-30T10:00:00', '2025-02-30T10:00:00'],
  [1718355903, 'datetime', '1718355903', '1718355903'],
  ['2025-06-14', 'date', '14 Jun 2025', '2025-06-14'],
  ['0042-01-02', 'date', '2 Jan 42', '0042-01-02'],
  ['0000-01-01', 'date', '1 Jan 0', '0000-01-01'],
  ['0000-02-29', 'date', '29 Feb 0', '0000-02-29'],
  ['0000-02-29T10:00:00', 'datetime', '29 Feb 0, 10:00:00', '0000-02-29T10:00:00'],
  ['0100-02-29', 'date', '0100-02-29', '0100-02-29'],
  ['9999-12-31T23:59:59', 'datetime', '31 Dec 9999, 23:59:59', '9999-12-31T23:59:59'],
  [1, 'boolean', 'True', '1'],
  [false, 'boolean', 'False', 'false'],
  [2, 'boolean', '2', '2'],
  [40.4168, 'latitude', '40.4168° N', '40.4168'],
  [-3.7038, 'longitude', '3.7038° W', '-3.7038'],
  ['-33.86', 'latitude', '33.86° S', '-33.86'],
  [{ a: [1, '9007199254740993'] }, 'json', '{\n  "a": [\n    1,\n    "9007199254740993"\n  ]\n}', '{"a":[1,"9007199254740993"]}'],
  ['{not json', 'json', '{not json', '{not json'],
  [1042, 'id', '1042', '1042'],
])('formats %j as %s', (value, semantic, text, copy) => {
  const formatted = formatValue(value, semantic);
  expect(formatted.text).toBe(text);
  expect(formatted.copy).toBe(copy);
});

it('links only http and https URLs and plain email addresses', () => {
  expect(formatValue('https://shop.example/a?b=1', 'url').href).toBe('https://shop.example/a?b=1');
  expect(formatValue('javascript:alert(1)', 'url').href).toBeUndefined();
  expect(formatValue('ftp://files.example/x', 'url').href).toBeUndefined();
  expect(formatValue('a@b.test?cc=x@y.test', 'email').href).toBeUndefined();
  expect(formatValue('a@b.test', 'email').href).toBe('mailto:a@b.test');
});

it('shows binary size and preview, labels a truncated preview and copies the returned preview', () => {
  const short = formatValue({ $bytes: 'AAEC', len: 3 }, 'binary');
  expect([short.text, short.note, short.copy, short.preview]).toEqual(['3 bytes', 'AAEC', 'AAEC', undefined]);
  const preview = `${'A'.repeat(86)}==`;
  const long = formatValue({ $bytes: preview, len: 4096 }, 'binary');
  expect([long.text, long.note, long.copy, long.preview]).toEqual(['4,096 bytes', `${preview} (first 64 bytes)`, preview, true]);
});

it.each([
  [{ $bytes: 'AA==', len: 1, extra: true }],
  [{ $bytes: '!!==', len: 1 }],
  [{ $bytes: 'AR==', len: 1 }],
  [{ $bytes: 'AAF=', len: 2 }],
  [{ $bytes: 'AAE=', len: 3 }],
  [{ $bytes: 'AAAA', len: 4096 }],
  [{ $bytes: `${'A'.repeat(86)}==`, len: 100.5 }],
  [{ $bytes: 'AA==', len: '1' }],
])('formats %j, which the server never emits for binary, as JSON', value => {
  expect(formatValue(value, 'json')).toEqual({ text: JSON.stringify(value, null, 2), copy: JSON.stringify(value), kind: 'json' });
  expect(formatCell(value)).toBe(JSON.stringify(value));
});

it('formats every preview the server can encode as binary', () => {
  const encode = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
  const previews = [
    ...Array.from({ length: 256 }, (_, b) => [b]),
    ...Array.from({ length: 256 }, (_, b) => [255, b]),
    ...Array.from({ length: 65 }, (_, n) => Array.from({ length: n }, (_, i) => (i * 37 + n) % 256)),
  ];
  for (const bytes of previews) expect(formatValue({ $bytes: encode(bytes), len: bytes.length }, 'binary').kind).toBe('mono');
  expect(formatValue({ $bytes: encode(Array.from({ length: 64 }, () => 255)), len: 4096 }, 'binary').preview).toBe(true);
});

it('keeps the raw value for display when formatting changes it', () => {
  expect(formatValue('2025-06-14', 'date').raw).toBe('2025-06-14');
  expect(formatValue('text', 'name').raw).toBeUndefined();
});

import { beforeAll, describe, expect, it } from 'vitest';
import { createApiClient, type ApiClient } from '../api/client';
import type { Schema } from '../api/types';
import { classifyQuery } from './classify';
import { buildDataset, MOCK_FIXTURES } from './dataset';
import { createMockFetch } from './server';

let api: ApiClient;
let schema: Schema;

beforeAll(async () => {
  api = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn: createMockFetch({ latencyMs: 0, token: 't' }) });
  schema = await api.schema();
});

const ACCOUNTS = 'c1:main.accounts';
const USERS = 'c1:main.users';
const ORDERS = 'c1:main.orders';

describe('classifyQuery', () => {
  it.each([
    ['juan.perez@example.com', 'email'],
    ['3f2b9c4e-1d2a-4b7c-9e8f-0a1b2c3d4e5f', 'uuid'],
    ['42', 'integer'],
    ['19.99', 'number'],
    ['2025-03-14', 'date'],
    ['2025-03-14T10:00:00Z', 'date'],
    ['Juan', 'text'],
    ['ORD-000001', 'text'],
  ])('%s → %s', (q, kind) => expect(classifyQuery(q)).toBe(kind));
});

describe('mock dataset', () => {
  it('is deterministic', () => {
    expect(JSON.stringify(buildDataset())).toBe(JSON.stringify(buildDataset()));
  });

  it('has fk and inferred relations with valid confidences', () => {
    const fk = schema.relations.filter((r) => r.kind === 'fk');
    const inferred = schema.relations.filter((r) => r.kind === 'inferred');
    expect(fk.length).toBeGreaterThan(0);
    expect(inferred.length).toBeGreaterThan(0);
    expect(fk.every((r) => r.confidence === 1)).toBe(true);
    expect(inferred.every((r) => r.confidence > 0 && r.confidence < 1)).toBe(true);
    const ids = new Set(schema.entities.map((e) => e.id));
    expect(schema.relations.every((r) => ids.has(r.from.entity) && ids.has(r.to.entity))).toBe(true);
  });
});

describe('mock endpoints', () => {
  it('allows health checks and rejects missing or incorrect tokens for protected routes', async () => {
    const fetchFn = createMockFetch({ latencyMs: 0, token: 'expected' });
    for (const token of [null, 'incorrect']) {
      const client = createApiClient({ baseUrl: '', getToken: () => token, fetchFn });
      expect(await client.health()).toMatchObject({ ok: true });
      await expect(client.schema()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    }
  });

  it('finds the email in accounts and support_tickets', async () => {
    const res = await api.search({ q: MOCK_FIXTURES.searchEmail });
    expect(res.query_kind).toBe('email');
    const tables = new Set(res.hits.map((h) => h.entity));
    expect(tables).toEqual(new Set([ACCOUNTS, 'c1:main.support_tickets']));
    expect(res.hits.find((h) => h.entity === ACCOUNTS)?.row.label).toBe(MOCK_FIXTURES.searchEmail);
  });

  it('does case-insensitive prefix matching for text and honours the limit', async () => {
    const res = await api.search({ q: 'ord-0001', limit: 5 });
    expect(res.query_kind).toBe('text');
    expect(res.hits).toHaveLength(5);
    expect(res.truncated).toBe(true);
    expect(res.hits.every((h) => String(h.row.row[h.column]).toLowerCase().startsWith('ord-0001'))).toBe(true);
    expect(res.errors.length).toBeGreaterThan(0); // simulated timeout on a large table
  });

  it('filters by connection', async () => {
    const res = await api.search({ q: 'a', connections: ['c2'] });
    expect(res.hits.every((h) => h.entity.startsWith('c2:'))).toBe(true);
  });

  it('counts neighbors per relation and direction', async () => {
    const { groups } = await api.neighbors({ entity: USERS, key: { id: MOCK_FIXTURES.heavyUserId } });
    const orders = groups.find((g) => g.target_entity === ORDERS && g.direction === 'incoming');
    expect(orders?.count).toBe(MOCK_FIXTURES.heavyUserOrderCount);
    const account = groups.find((g) => g.target_entity === ACCOUNTS);
    expect(account).toMatchObject({ direction: 'outgoing', count: 1 });
  });

  it('pages related rows with limit, offset and total', async () => {
    const rel = schema.relations.find((r) => r.from.entity === ORDERS && r.to.entity === USERS);
    expect(rel).toBeDefined();
    const key = { id: MOCK_FIXTURES.heavyUserId };
    const page1 = await api.related({ entity: USERS, key, relation: rel?.id ?? '', direction: 'incoming', limit: 100 });
    const page4 = await api.related({ entity: USERS, key, relation: rel?.id ?? '', direction: 'incoming', limit: 100, offset: 290 });
    expect(page1.total).toBe(300);
    expect(page1.rows).toHaveLength(100);
    expect(page4.rows).toHaveLength(10);
    expect(page1.rows[0]?.entity).toBe(ORDERS);
  });

  it('returns typed errors', async () => {
    await expect(api.row({ entity: USERS, key: { id: 999999 } })).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(api.addConnection({ url: 'ftp://example' })).rejects.toMatchObject({ status: 400, code: 'unsupported_url' });
    await expect(api.addConnection({ url: 'postgres://unreachable/db' })).rejects.toMatchObject({ status: 502, code: 'connect_failed' });
  });

  it('adds, refreshes and deletes connections', async () => {
    const local = createApiClient({ baseUrl: '', getToken: () => 't', fetchFn: createMockFetch({ latencyMs: 0, token: 't' }) });
    const hostOnly = await local.addConnection({ url: 'postgres://operator:secret@localhost' });
    expect(JSON.stringify(hostOnly)).not.toContain('secret');
    const info = await local.addConnection({ url: 'sqlite:///tmp/demo.db' });
    expect(info).toMatchObject({ engine: 'sqlite', database: 'demo.db', entity_count: 0 });
    expect(await local.refreshConnection(info.id)).toEqual(info);
    await local.deleteConnection(info.id);
    expect((await local.listConnections()).map((c) => c.id)).not.toContain(info.id);
  });
});

it('provides a manual fallback for the picker in the offline demo', async () => {
  const before = await api.listConnections();
  await expect(api.pickSqlite()).rejects.toMatchObject({ status: 503, code: 'picker_unavailable' });
  await expect(api.listConnections()).resolves.toEqual(before);
});

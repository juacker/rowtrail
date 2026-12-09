// Deterministic e-commerce dataset for the in-browser mock API. Development only: this module is
// never part of a production build (see src/api/index.ts).

import type { Column, ConnectionInfo, Entity, Relation, RelationKind, Semantic } from '../api/types';
import { createRng, type Rng } from './prng';

export type MockRow = Record<string, unknown>;

export interface MockTable {
  entity: Entity;
  rows: MockRow[];
}

export interface MockConnection {
  info: ConnectionInfo;
  tables: MockTable[];
  relations: Relation[];
}

export interface MockDataset {
  connections: MockConnection[];
}

/** Marker used to verify that mock code is absent from production bundles. */
export const MOCK_DATASET_MARKER = 'rowtrail-mock-dataset-v1';
export const DEFAULT_SEED = 20261204;

/** Well-known values the UI, tests and screenshots rely on. */
export const MOCK_FIXTURES = {
  searchEmail: 'juan.perez@example.com',
  heavyUserId: 2,
  heavyUserOrderCount: 300,
} as const;

// ---------------------------------------------------------------------------------------------
// Builders

type ColSpec = [name: string, sqlType: string, semantic: Semantic, opts?: { pk?: boolean; nullable?: boolean }];

function humanize(table: string): string {
  const s = table.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function entity(
  connectionId: string,
  schema: string,
  table: string,
  cols: ColSpec[],
  labelColumn: string | null,
  rows: MockRow[],
  rowEstimate: number | null = rows.length,
): MockTable {
  const columns: Column[] = cols.map(([name, sql_type, semantic, opts]) => ({
    name,
    sql_type,
    nullable: opts?.nullable ?? false,
    is_pk: opts?.pk ?? false,
    semantic,
  }));
  return {
    entity: {
      id: `${connectionId}:${schema}.${table}`,
      connection_id: connectionId,
      schema,
      table,
      display_name: humanize(table),
      columns,
      primary_key: columns.filter((c) => c.is_pk).map((c) => c.name),
      label_column: labelColumn,
      row_estimate: rowEstimate,
    },
    rows,
  };
}

function relation(
  from: MockTable,
  fromCols: string[],
  to: MockTable,
  toCols: string[],
  kind: RelationKind,
  confidence = 1,
): Relation {
  const qual = (t: MockTable) =>
    t.entity.schema === 'main' || t.entity.schema === 'public' ? t.entity.table : `${t.entity.schema}.${t.entity.table}`;
  return {
    id: `${from.entity.connection_id}:${kind}:${qual(from)}.${fromCols.join(',')}->${qual(to)}.${toCols.join(',')}`,
    from: { entity: from.entity.id, columns: fromCols },
    to: { entity: to.entity.id, columns: toCols },
    kind,
    navigable: true,
    confidence: kind === 'fk' ? 1 : confidence,
    name: `${from.entity.table}.${fromCols.join(', ')} → ${to.entity.table}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Value generators

const FIRST_NAMES = [
  'María', 'Carlos', 'Lucía', 'Pedro', 'Ana', 'Javier', 'Laura', 'Diego', 'Sofía', 'Pablo',
  'Emma', 'Liam', 'Olivia', 'Noah', 'Ava', 'Ethan', 'Mia', 'Lucas', 'Chloé', 'Hugo',
  'Elena', 'Marco', 'Giulia', 'Jonas', 'Ingrid', 'Akira', 'Priya', 'Omar', 'Zoe', 'Tomás',
] as const;
const LAST_NAMES = [
  'García', 'Martínez', 'López', 'Sánchez', 'Romero', 'Smith', 'Johnson', 'Brown', 'Williams', 'Dubois',
  'Rossi', 'Müller', 'Nielsen', 'Tanaka', 'Patel', 'Haddad', 'Silva', 'Novak', 'Kowalski', 'Moreno',
] as const;
const CITIES = [
  { city: 'Madrid', country: 'ES', lat: 40.4168, lon: -3.7038 },
  { city: 'Barcelona', country: 'ES', lat: 41.3874, lon: 2.1686 },
  { city: 'Valencia', country: 'ES', lat: 39.4699, lon: -0.3763 },
  { city: 'Lisbon', country: 'PT', lat: 38.7223, lon: -9.1393 },
  { city: 'Paris', country: 'FR', lat: 48.8566, lon: 2.3522 },
  { city: 'Berlin', country: 'DE', lat: 52.52, lon: 13.405 },
  { city: 'London', country: 'GB', lat: 51.5072, lon: -0.1276 },
  { city: 'New York', country: 'US', lat: 40.7128, lon: -74.006 },
  { city: 'Austin', country: 'US', lat: 30.2672, lon: -97.7431 },
] as const;
const STREETS = ['Calle Mayor', 'Gran Vía', 'Main Street', 'Rue de Rivoli', 'Oak Avenue', 'Elm Street', 'Paseo del Prado', 'King Road'] as const;
const CATEGORY_TREE: [string, string[]][] = [
  ['Electronics', ['Phones', 'Laptops', 'Audio']],
  ['Home & Kitchen', ['Cookware', 'Furniture']],
  ['Sports', ['Cycling', 'Running']],
  ['Books', []],
];
const PRODUCT_WORDS = {
  Phones: ['Smartphone', 'Phone case', 'Charger'],
  Laptops: ['Ultrabook', 'Laptop stand', 'USB-C dock'],
  Audio: ['Headphones', 'Bluetooth speaker', 'Earbuds'],
  Cookware: ['Frying pan', 'Chef knife', 'Dutch oven'],
  Furniture: ['Desk chair', 'Bookshelf', 'Standing desk'],
  Cycling: ['Bike helmet', 'Bike light', 'Cycling gloves'],
  Running: ['Running shoes', 'Running vest', 'Sports watch'],
  Books: ['Novel', 'Cookbook', 'Travel guide'],
} as Record<string, string[]>;
const ADJECTIVES = ['Pro', 'Lite', 'Max', 'Classic', 'Eco', 'Plus', 'Mini', 'Ultra'] as const;
const SUPPLIER_NAMES = [
  'Acme Corp', 'Globex', 'Initech', 'Umbrella Supplies', 'Stark Components', 'Wayne Goods', 'Hooli Hardware',
  'Vandelay Imports', 'Soylent Foods', 'Tyrell Trading', 'Cyberdyne Parts', 'Wonka Industries', 'Oceanic Freight',
  'Massive Dynamic', 'Aperture Retail',
] as const;
const TICKET_SUBJECTS = [
  'Where is my order?', 'Refund request', 'Damaged item received', 'Change shipping address', 'Invoice copy needed',
  'Payment failed', 'Wrong size delivered', 'Account locked', 'Cancel my order', 'Discount code not working',
] as const;

const EPOCH = Date.UTC(2023, 0, 1);
const END = Date.UTC(2026, 10, 30);

function ascii(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
function isoBetween(rng: Rng, fromMs: number, toMs: number): string {
  return new Date(fromMs + Math.floor(rng.next() * (toMs - fromMs))).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
function money(rng: Rng, min: number, max: number): number {
  return Math.round((min + rng.next() * (max - min)) * 100) / 100;
}
function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}
function phone(rng: Rng): string {
  return `+34 6${pad(rng.int(0, 99), 2)} ${pad(rng.int(0, 999), 3)} ${pad(rng.int(0, 999), 3)}`;
}
function bytesValue(rng: Rng, len: number): { $bytes: string; len: number } {
  const shown = Math.min(len, 64);
  let bin = '';
  for (let i = 0; i < shown; i++) bin += String.fromCharCode(rng.int(0, 255));
  return { $bytes: btoa(bin), len };
}

// ---------------------------------------------------------------------------------------------
// Connection c1: SQLite "shop"

function buildShop(rng: Rng): MockConnection {
  const C = 'c1';
  const S = 'main';

  // accounts + users (accounts 201..220 have no user profile)
  const accounts: MockRow[] = [];
  const users: MockRow[] = [];
  const usedEmails = new Set<string>();
  for (let id = 1; id <= 220; id++) {
    const first = id === 1 ? 'Juan' : id === MOCK_FIXTURES.heavyUserId ? 'María' : rng.pick(FIRST_NAMES);
    const last = id === 1 ? 'Pérez' : id === MOCK_FIXTURES.heavyUserId ? 'García' : rng.pick(LAST_NAMES);
    let email = id === 1 ? MOCK_FIXTURES.searchEmail : `${ascii(first)}.${ascii(last)}@example.com`;
    if (usedEmails.has(email)) email = `${ascii(first)}.${ascii(last)}${id}@example.com`;
    usedEmails.add(email);
    const created = isoBetween(rng, EPOCH, END - 400 * 86400000);
    accounts.push({
      id,
      email,
      username: `${ascii(first)}${ascii(last).slice(0, 3)}${id}`,
      status: id === 1 ? 'active' : rng.pick(['active', 'active', 'active', 'suspended', 'closed']),
      is_verified: rng.chance(0.8) || id === 1 ? 1 : 0,
      created_at: created,
    });
    if (id <= 200) {
      users.push({
        id,
        account_id: id,
        first_name: first,
        last_name: last,
        full_name: `${first} ${last}`,
        phone: rng.chance(0.85) ? phone(rng) : null,
        birth_date: isoBetween(rng, Date.UTC(1955, 0, 1), Date.UTC(2004, 0, 1)).slice(0, 10),
        created_at: created,
      });
    }
  }

  const addresses: MockRow[] = [];
  for (const u of users) {
    const n = u.id === 1 ? 2 : rng.int(1, 2);
    for (let i = 0; i < n; i++) {
      const c = rng.pick(CITIES);
      addresses.push({
        id: addresses.length + 1,
        user_id: u.id,
        kind: i === 0 ? 'home' : 'work',
        street: `${rng.pick(STREETS)} ${rng.int(1, 220)}`,
        city: c.city,
        postal_code: pad(rng.int(1000, 99999), 5),
        country: c.country,
        latitude: Math.round((c.lat + (rng.next() - 0.5) * 0.1) * 1e6) / 1e6,
        longitude: Math.round((c.lon + (rng.next() - 0.5) * 0.1) * 1e6) / 1e6,
      });
    }
  }
  const addressesByUser = new Map<unknown, MockRow[]>();
  for (const a of addresses) addressesByUser.set(a.user_id, [...(addressesByUser.get(a.user_id) ?? []), a]);

  const categories: MockRow[] = [];
  for (const [root, children] of CATEGORY_TREE) {
    const rootId = categories.length + 1;
    categories.push({ id: rootId, name: root, parent_id: null });
    for (const child of children) categories.push({ id: categories.length + 1, name: child, parent_id: rootId });
  }
  const leafCategories = categories.filter((c) => !categories.some((o) => o.parent_id === c.id));

  const suppliers: MockRow[] = SUPPLIER_NAMES.map((name, i) => {
    const slug = ascii(name).replace(/[^a-z0-9]+/g, '');
    return { id: i + 1, name, email: `sales@${slug}.example`, phone: phone(rng), website: `https://www.${slug}.example` };
  });

  const products: MockRow[] = [];
  for (let id = 1; id <= 120; id++) {
    const cat = rng.pick(leafCategories);
    const word = rng.pick(PRODUCT_WORDS[String(cat.name)] ?? ['Item']);
    products.push({
      id,
      sku: `SKU-${pad(id, 5)}`,
      name: `${word} ${rng.pick(ADJECTIVES)} ${rng.int(1, 9)}`,
      category_id: cat.id,
      supplier_id: rng.int(1, suppliers.length),
      price: money(rng, 4, 1500),
      attributes: { color: rng.pick(['black', 'white', 'red', 'blue', 'green']), weight_g: rng.int(50, 9000) },
      thumbnail: bytesValue(rng, rng.int(2000, 40000)),
      created_at: isoBetween(rng, EPOCH, END),
    });
  }

  const orders: MockRow[] = [];
  const orderItems: MockRow[] = [];
  const payments: MockRow[] = [];
  const addOrder = (userId: number) => {
    const id = orders.length + 1;
    const lines = rng.int(1, 4);
    let total = 0;
    for (let line = 1; line <= lines; line++) {
      const p = rng.pick(products);
      const quantity = rng.int(1, 3);
      const unitPrice = Number(p.price);
      total += quantity * unitPrice;
      orderItems.push({ order_id: id, line_no: line, product_id: p.id, quantity, unit_price: unitPrice });
    }
    const status = rng.pick(['delivered', 'delivered', 'delivered', 'shipped', 'pending', 'cancelled', 'refunded']);
    const placedAt = isoBetween(rng, EPOCH, END);
    const addr = addressesByUser.get(userId);
    orders.push({
      id,
      number: `ORD-${pad(id, 6)}`,
      user_id: userId,
      shipping_address_id: addr && addr.length > 0 ? rng.pick(addr).id : null,
      status,
      total: Math.round(total * 100) / 100,
      placed_at: placedAt,
    });
    if (status !== 'pending') {
      payments.push({
        id: payments.length + 1,
        order_id: id,
        transaction_id: rng.uuid(),
        method: rng.pick(['card', 'card', 'paypal', 'bank_transfer']),
        amount: Math.round(total * 100) / 100,
        paid_at: placedAt,
      });
    }
  };
  for (let i = 0; i < MOCK_FIXTURES.heavyUserOrderCount; i++) addOrder(MOCK_FIXTURES.heavyUserId);
  for (const u of users) {
    if (u.id === MOCK_FIXTURES.heavyUserId) continue;
    const n = rng.int(0, 8);
    for (let i = 0; i < n; i++) addOrder(Number(u.id));
  }

  const tickets: MockRow[] = [];
  for (let id = 1; id <= 60; id++) {
    const isJuan = id === 7 || id === 42;
    const u = isJuan ? users[0] : rng.chance(0.75) ? rng.pick(users) : undefined;
    const contact = u ? accounts[Number(u.account_id) - 1]?.email : `guest${id}@mailinator.example`;
    tickets.push({
      id,
      contact_email: contact,
      user_id: u ? u.id : null,
      subject: rng.pick(TICKET_SUBJECTS),
      status: rng.pick(['open', 'pending', 'closed', 'closed']),
      opened_at: isoBetween(rng, EPOCH, END),
    });
  }

  const events: MockRow[] = [];
  for (let i = 0; i < 400; i++) {
    events.push({
      user_id: i % 9 === 0 ? MOCK_FIXTURES.heavyUserId : rng.pick(users).id,
      event: rng.pick(['login', 'logout', 'password_reset', 'cart_add', 'checkout']),
      created_at: isoBetween(rng, EPOCH, END),
    });
  }

  const pk = { pk: true } as const;
  const opt = { nullable: true } as const;
  const tAccounts = entity(C, S, 'accounts', [
    ['id', 'INTEGER', 'id', pk], ['email', 'TEXT', 'email'], ['username', 'TEXT', 'name'], ['status', 'TEXT', 'status'],
    ['is_verified', 'INTEGER', 'boolean'], ['created_at', 'TEXT', 'datetime'],
  ], 'email', accounts);
  const tUsers = entity(C, S, 'users', [
    ['id', 'INTEGER', 'id', pk], ['account_id', 'INTEGER', 'id'], ['first_name', 'TEXT', 'name'], ['last_name', 'TEXT', 'name'],
    ['full_name', 'TEXT', 'name'], ['phone', 'TEXT', 'phone', opt], ['birth_date', 'TEXT', 'date', opt], ['created_at', 'TEXT', 'datetime'],
  ], 'full_name', users);
  const tAddresses = entity(C, S, 'addresses', [
    ['id', 'INTEGER', 'id', pk], ['user_id', 'INTEGER', 'id'], ['kind', 'TEXT', 'status'], ['street', 'TEXT', 'text'],
    ['city', 'TEXT', 'text'], ['postal_code', 'TEXT', 'other'], ['country', 'TEXT', 'other'],
    ['latitude', 'REAL', 'latitude', opt], ['longitude', 'REAL', 'longitude', opt],
  ], 'street', addresses);
  const tCategories = entity(C, S, 'categories', [
    ['id', 'INTEGER', 'id', pk], ['name', 'TEXT', 'name'], ['parent_id', 'INTEGER', 'id', opt],
  ], 'name', categories);
  const tSuppliers = entity(C, S, 'suppliers', [
    ['id', 'INTEGER', 'id', pk], ['name', 'TEXT', 'name'], ['email', 'TEXT', 'email'], ['phone', 'TEXT', 'phone'], ['website', 'TEXT', 'url'],
  ], 'name', suppliers);
  const tProducts = entity(C, S, 'products', [
    ['id', 'INTEGER', 'id', pk], ['sku', 'TEXT', 'other'], ['name', 'TEXT', 'name'], ['category_id', 'INTEGER', 'id'],
    ['supplier_id', 'INTEGER', 'id'], ['price', 'REAL', 'money'], ['attributes', 'JSON', 'json', opt],
    ['thumbnail', 'BLOB', 'binary', opt], ['created_at', 'TEXT', 'datetime'],
  ], 'name', products);
  const tOrders = entity(C, S, 'orders', [
    ['id', 'INTEGER', 'id', pk], ['number', 'TEXT', 'other'], ['user_id', 'INTEGER', 'id'], ['shipping_address_id', 'INTEGER', 'id', opt],
    ['status', 'TEXT', 'status'], ['total', 'REAL', 'money'], ['placed_at', 'TEXT', 'datetime'],
  ], 'number', orders);
  const tOrderItems = entity(C, S, 'order_items', [
    ['order_id', 'INTEGER', 'id', pk], ['line_no', 'INTEGER', 'number', pk], ['product_id', 'INTEGER', 'id'],
    ['quantity', 'INTEGER', 'number'], ['unit_price', 'REAL', 'money'],
  ], null, orderItems);
  const tPayments = entity(C, S, 'payments', [
    ['id', 'INTEGER', 'id', pk], ['order_id', 'INTEGER', 'id'], ['transaction_id', 'TEXT', 'uuid'], ['method', 'TEXT', 'status'],
    ['amount', 'REAL', 'money'], ['paid_at', 'TEXT', 'datetime'],
  ], 'transaction_id', payments);
  const tTickets = entity(C, S, 'support_tickets', [
    ['id', 'INTEGER', 'id', pk], ['contact_email', 'TEXT', 'email'], ['user_id', 'INTEGER', 'id', opt], ['subject', 'TEXT', 'text'],
    ['status', 'TEXT', 'status'], ['opened_at', 'TEXT', 'datetime'],
  ], 'subject', tickets);
  const tEvents = entity(C, S, 'event_log', [
    ['user_id', 'INTEGER', 'id'], ['event', 'TEXT', 'status'], ['created_at', 'TEXT', 'datetime'],
  ], 'event', events, null);

  const tables = [tAccounts, tUsers, tAddresses, tCategories, tSuppliers, tProducts, tOrders, tOrderItems, tPayments, tTickets, tEvents];
  const relations = [
    relation(tUsers, ['account_id'], tAccounts, ['id'], 'fk'),
    relation(tAddresses, ['user_id'], tUsers, ['id'], 'fk'),
    relation(tCategories, ['parent_id'], tCategories, ['id'], 'fk'),
    relation(tProducts, ['category_id'], tCategories, ['id'], 'fk'),
    relation(tProducts, ['supplier_id'], tSuppliers, ['id'], 'inferred', 0.9),
    relation(tOrders, ['user_id'], tUsers, ['id'], 'fk'),
    relation(tOrders, ['shipping_address_id'], tAddresses, ['id'], 'fk'),
    relation(tOrderItems, ['order_id'], tOrders, ['id'], 'fk'),
    relation(tOrderItems, ['product_id'], tProducts, ['id'], 'inferred', 0.95),
    relation(tPayments, ['order_id'], tOrders, ['id'], 'fk'),
    relation(tTickets, ['user_id'], tUsers, ['id'], 'inferred', 0.8),
    relation(tEvents, ['user_id'], tUsers, ['id'], 'inferred', 0.85),
  ];

  return {
    info: {
      id: C,
      name: 'shop',
      engine: 'sqlite',
      database: 'shop.db',
      readonly: {
        session_enforced: true,
        user_can_write: null,
        notes: ['Opened with mode=ro and PRAGMA query_only = ON.'],
      },
      entity_count: tables.length,
    },
    tables,
    relations,
  };
}

// ---------------------------------------------------------------------------------------------
// Connection c2: PostgreSQL "crm"

function buildCrm(rng: Rng, shop: MockConnection): MockConnection {
  const C = 'c2';
  const shopEmails = (shop.tables.find((t) => t.entity.table === 'accounts')?.rows ?? [])
    .map((r) => String(r.email))
    .filter((e) => e !== MOCK_FIXTURES.searchEmail);

  const customers: MockRow[] = [];
  for (let i = 0; i < 80; i++) {
    const first = rng.pick(FIRST_NAMES);
    const last = rng.pick(LAST_NAMES);
    customers.push({
      id: rng.uuid(),
      // Half of the CRM customers share an email with a shop account (cross-connection search).
      email: i % 2 === 0 && shopEmails[i] ? shopEmails[i] : `${ascii(first)}.${ascii(last)}.crm${i}@example.org`,
      full_name: `${first} ${last}`,
      country: rng.pick(CITIES).country,
      lifetime_value: money(rng, 0, 9000).toFixed(2), // numeric → string
      created_at: isoBetween(rng, EPOCH, END).replace('Z', '+00:00'),
    });
  }

  const campaigns: MockRow[] = [];
  const seasons = ['Spring Sale', 'Summer Deals', 'Back to School', 'Black Friday', 'Holiday Gifts'];
  for (let i = 0; i < 10; i++) {
    campaigns.push({
      id: i + 1,
      name: `${seasons[i % seasons.length] ?? 'Campaign'} ${2025 + Math.floor(i / seasons.length)}`,
      channel: rng.pick(['email', 'sms', 'push']),
      starts_on: isoBetween(rng, Date.UTC(2025, 0, 1), END).slice(0, 10),
      budget: money(rng, 500, 25000).toFixed(2),
    });
  }

  const contacts: MockRow[] = [];
  for (const c of campaigns) {
    for (const cu of customers) {
      if (!rng.chance(0.3)) continue;
      contacts.push({ campaign_id: c.id, customer_id: cu.id, sent_at: isoBetween(rng, EPOCH, END).replace('Z', '+00:00'), opened: rng.chance(0.4) });
    }
  }

  // bigint ids above 2^53 are serialized as strings (docs/API.md).
  const events: MockRow[] = [];
  const base = 9007199254740993n;
  for (let i = 0; i < 300; i++) {
    events.push({
      id: String(base + BigInt(i)),
      customer_id: rng.pick(customers).id,
      url: `https://shop.example/${rng.pick(['products', 'cart', 'checkout', 'account', 'search'])}/${rng.int(1, 120)}`,
      payload: { referrer: rng.pick(['google', 'newsletter', 'direct']), duration_ms: rng.int(100, 90000) },
      occurred_at: isoBetween(rng, EPOCH, END).replace('Z', '+00:00'),
    });
  }

  const pk = { pk: true } as const;
  const tCustomers = entity(C, 'public', 'customers', [
    ['id', 'uuid', 'uuid', pk], ['email', 'text', 'email'], ['full_name', 'text', 'name'], ['country', 'character(2)', 'other'],
    ['lifetime_value', 'numeric(12,2)', 'money'], ['created_at', 'timestamp with time zone', 'datetime'],
  ], 'full_name', customers);
  const tCampaigns = entity(C, 'marketing', 'campaigns', [
    ['id', 'integer', 'id', pk], ['name', 'text', 'name'], ['channel', 'text', 'status'], ['starts_on', 'date', 'date'],
    ['budget', 'numeric(12,2)', 'money'],
  ], 'name', campaigns);
  const tContacts = entity(C, 'marketing', 'campaign_contacts', [
    ['campaign_id', 'integer', 'id', pk], ['customer_id', 'uuid', 'uuid', pk], ['sent_at', 'timestamp with time zone', 'datetime'],
    ['opened', 'boolean', 'boolean'],
  ], null, contacts);
  const tEvents = entity(C, 'public', 'web_events', [
    ['id', 'bigint', 'id', pk], ['customer_id', 'uuid', 'uuid'], ['url', 'text', 'url'], ['payload', 'jsonb', 'json', { nullable: true }],
    ['occurred_at', 'timestamp with time zone', 'datetime'],
  ], 'url', events, 2_400_000);

  const tables = [tCustomers, tCampaigns, tContacts, tEvents];
  const relations = [
    relation(tContacts, ['campaign_id'], tCampaigns, ['id'], 'fk'),
    relation(tContacts, ['customer_id'], tCustomers, ['id'], 'fk'),
    relation(tEvents, ['customer_id'], tCustomers, ['id'], 'inferred', 0.75),
  ];
  return {
    info: {
      id: C,
      name: 'crm',
      engine: 'postgres',
      database: 'crm',
      readonly: {
        session_enforced: true,
        user_can_write: true,
        notes: [
          'This user has INSERT/UPDATE/DELETE privileges on 4 tables. Rowtrail never writes, but we recommend a SELECT-only user.',
        ],
      },
      entity_count: tables.length,
    },
    tables,
    relations,
  };
}

/**
 * Entities whose exact COUNT(*) "times out" in the mock (neighbors count = -1, related total = -1),
 * and columns whose search "times out" for text queries — to exercise the UI's partial-failure paths.
 */
export const SLOW_ENTITIES = new Set(['c2:public.web_events']);

export function buildDataset(seed: number = DEFAULT_SEED): MockDataset {
  const rng = createRng(seed);
  const shop = buildShop(rng);
  const crm = buildCrm(rng, shop);
  return { connections: [shop, crm] };
}

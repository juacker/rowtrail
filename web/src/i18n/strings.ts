// Every user-visible string of the web UI lives here (English). To add a language, provide another
// object with the same shape.

const en = {
  appName: 'Rowtrail',
  mockBadge: 'Mock data',
  version: (v: string) => `v${v}`,

  search: {
    placeholder: 'Search a value: email, id, uuid, name, date…',
    submit: 'Search',
    running: 'Searching…',
    label: 'Search value',
  },

  connections: {
    title: 'Connections',
    empty: 'No connections yet.',
    tables: (n: number) => `${n} ${n === 1 ? 'table' : 'tables'}`,
    readOnlyEnforced: 'Read-only session',
    readOnlyNotEnforced: 'Read-only session NOT enforced',
    userCanWrite: 'This user could write',
    rows: (n: number | null) => (n === null ? '? rows' : `${n.toLocaleString('en-US')} rows`),
  },

  canvas: {
    title: 'Graph',
    placeholder: 'The graph view arrives in the next milestone.',
    hint: 'Search a value and pick a result to explore related records.',
  },

  details: {
    title: 'Details',
    empty: 'Search a value to get started.',
    results: (n: number, truncated: boolean) => `${n}${truncated ? '+' : ''} ${n === 1 ? 'result' : 'results'}`,
    noResults: 'No matches.',
    searchedColumns: (n: number, ms: number) => `${n} columns searched in ${ms} ms`,
    queryKind: (kind: string) => `Interpreted as ${kind}`,
    partialFailures: (n: number) => `${n} ${n === 1 ? 'column' : 'columns'} failed`,
    matchedIn: (column: string) => `matched in ${column}`,
    back: '← Results',
    fields: 'Fields',
    relations: 'Relations',
    noRelations: 'No relations.',
    loading: 'Loading relations…',
    countUnknown: '?',
    outgoing: '→',
    incoming: '←',
    nullValue: 'NULL',
    bytes: (len: number) => `${len.toLocaleString('en-US')} bytes`,
  },

  errors: {
    loadFailed: 'Could not load data from the Rowtrail server.',
    noToken: 'No access token. Open Rowtrail from the link printed by the server.',
    generic: (message: string) => `Error: ${message}`,
  },
} as const;

export type Strings = typeof en;
export const strings: Strings = en;

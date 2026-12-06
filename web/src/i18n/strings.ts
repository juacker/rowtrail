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
    refreshFailed: 'Could not refresh the connections panel.',
    retry: 'Retry refresh',
    hiddenAddError: 'Could not add the connection. Details were hidden because they may include the URL.',
    waitForRemoval: 'Wait for connection removal to finish, then search again to open this row.',
    unknownRowOwner: 'Could not identify the connection for every graph row. Try removing the connection again after refreshing the schema.',
    unknownRows: 'Row count unknown',
    first: 'Connect your first database',
    intro: 'Open a SQLite database to explore its tables and rows.',
    add: 'Add connection',
    cancel: 'Cancel',
    name: 'Connection name (optional)',
    url: 'Connection URL',
    examplesTitle: 'Example URLs',
    comingSoon: 'Coming soon',
    examples: [
      { engine: 'SQLite', urls: ['sqlite:///path/to/database.db', 'sqlite://database.db'] },
      { engine: 'PostgreSQL', urls: ['postgres://user:password@host/database'] },
      { engine: 'MySQL / MariaDB', urls: ['mysql://user:password@host/database', 'mariadb://user:password@host/database'] },
      { engine: 'SQL Server', urls: ['mssql://user:password@host:1433/database'] },
    ],
    remove: 'Remove',
    removeNamed: (name: string) => `Remove ${name}`,
    confirmRemove: (name: string) => `Remove the connection “${name}”?`,
    unknownWriteAccess: 'Could not verify the user’s write access',
    tables: (n: number) => `${n} ${n === 1 ? 'table' : 'tables'}`,
    readOnlyEnforced: 'Read-only session',
    readOnlyNotEnforced: 'Not read-only',
    userCanWrite: 'This user could write',
    rows: (n: number | null) => (n === null ? '—' : `${n.toLocaleString('en-US')} rows`),
  },

  canvas: {
    title: 'Graph',
    collapse: 'Collapse',
    expand: 'Expand',
    close: 'Close',
    more: (count: number) => `+${count} more`,
    unavailable: 'WebGL is unavailable. You can still search and inspect rows.',
    hint: 'Search a value and pick a result to explore related records.',
  },

  details: {
    title: 'Details',
    empty: 'Search a value to get started.',
    results: (n: number, truncated: boolean) => `${n}${truncated ? '+' : ''} ${n === 1 ? 'result' : 'results'}`,
    noResults: 'No matches.',
    searchSummary: (kind: string, n: number, ms: number) => `Interpreted as ${kind} · ${n} columns searched in ${ms} ms`,
    partialFailures: (n: number) => `${n} ${n === 1 ? 'column' : 'columns'} failed`,
    columnFailure: (entity: string, column: string, message: string) => `${entity}.${column}: ${message}`,
    otherMatchesShown: 'Other matches are shown.',
    groupMeta: (n: number, connection?: string) => connection ? `${n} · ${connection}` : String(n),
    hitOpen: 'Open card',
    hitOnCanvas: 'On canvas · Select card',
    noKey: 'No key',
    keylessNote: 'Rows without a key cannot be expanded.',
    back: '← Results',
    fields: 'Fields',
    relations: 'Relations',
    noRelations: 'No relations.',
    loading: 'Loading relations…',
    loadFailed: (reason: string) => `Could not load relations. ${reason}`,
    count: (n: number) => n < 0 ? '?' : n.toLocaleString('en-US'),
    outgoing: '→',
    incoming: '←',
    nullValue: 'NULL',
    bytes: (len: number) => `${len.toLocaleString('en-US')} bytes`,
  },

  errors: {
    loadFailed: 'Could not load data from the Rowtrail server.',
    rejectedToken: 'The server rejected the access token. Open Rowtrail from the current link printed by the server.',
    noToken: 'No access token. Open Rowtrail from the current link printed by the server.',
    generic: (message: string) => `Error: ${message}`,
  },
} as const;

export type Strings = typeof en;
export const strings: Strings = en;

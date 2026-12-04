/// <reference types="vite/client" />

interface ViteTypeOptions {
  strictImportMetaEnv: unknown;
}

interface ImportMetaEnv {
  /** "1" enables the in-browser mock API (never set for release builds). */
  readonly VITE_MOCK?: string;
  /** Base URL of the Rowtrail server; defaults to the page origin. */
  readonly VITE_API_BASE?: string;
  /** Dev-only token matching ROWTRAIL_DEV_TOKEN on `rowtrail --dev-cors`. Ignored in production builds. */
  readonly VITE_DEV_TOKEN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

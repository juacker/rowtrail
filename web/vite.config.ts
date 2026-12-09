import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  envDir: mode === 'test' ? false : undefined,
  plugins: [
    react(),
    {
      name: 'rowtrail-mock-build-policy',
      apply: 'build',
      configResolved(config) {
        // The mock API is for local development only, so it must not ship in a production build.
        if (config.mode !== 'development' && config.env.VITE_MOCK === '1') {
          throw new Error('VITE_MOCK=1 is for development and tests only; production builds must not include the mock API');
        }
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    license: { fileName: 'THIRD-PARTY-WEB.md' },
    sourcemap: false,
  },
  test: {
    env: { VITE_MOCK: '' },
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
}));

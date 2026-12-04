import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The mock API is only bundled when VITE_MOCK=1 (see src/api/index.ts).
export default defineConfig(({ mode }) => ({
  envDir: mode === 'test' ? false : undefined,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
}));

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['aegisfi-source'] },
  ssr: { resolve: { conditions: ['aegisfi-source'] } },
  // The component tests are .tsx and run in jsdom (`// @vitest-environment jsdom` at the top of the file).
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      // The logic that decides what is signed, stored, served and shown; pages and styles are exercised by the e2e scripts.
      include: ['lib/**/*.{ts,tsx}', 'components/**/*.{ts,tsx}', 'app/api/**/*.ts', 'proxy.ts'],
      reporter: ['text-summary', 'json-summary'],
      // `pnpm --filter ./apps/web run test:coverage`. Set a little below the measured level;
      // raise it when coverage rises, never lower it to make a change pass.
      // Measured: statements 45.7, branches 38.8, functions 37.3, lines 45.6 (Dec 2026).
      thresholds: { lines: 43, statements: 43, functions: 34, branches: 36 },
    },
  },
});

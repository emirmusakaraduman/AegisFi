import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['aegisfi-source'] },
  ssr: { resolve: { conditions: ['aegisfi-source'] } },
  test: { include: ['test/**/*.test.ts'] },
});

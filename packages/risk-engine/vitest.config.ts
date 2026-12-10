import { defineConfig } from 'vitest/config';

// Resolve workspace packages to their TypeScript sources (see the
// `aegisfi-source` export condition in packages/analyzer/package.json).
export default defineConfig({
  resolve: { conditions: ['aegisfi-source'] },
  ssr: { resolve: { conditions: ['aegisfi-source'] } },
});

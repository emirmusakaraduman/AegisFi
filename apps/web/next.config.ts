import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dev = process.env['NODE_ENV'] !== 'production';

// The browser talks only to this app (Horizon, RPC and friendbot are called by
// the server; Freighter is reached through window.postMessage). Next's
// hydration scripts are inline; dev mode also needs eval and its HMR socket.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? ' ws://127.0.0.1:* ws://localhost:*' : ''}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const config: NextConfig = {
  // Workspace packages run as plain Node ESM on the server (their built dist/),
  // so their `import.meta.url` file lookups (risk and simulator configs) work.
  serverExternalPackages: ['@aegisfi/analyzer', '@aegisfi/risk-engine', '@aegisfi/simulator', '@aegisfi/testnet-scripts', '@stellar/stellar-sdk'],
  outputFileTracingRoot: root,
  turbopack: { root },
  poweredByHeader: false,
  // Files the server reads at run time by path. Tracing cannot see them, so without this
  // they are missing from the serverless bundle (and repoRoot() finds no workspace marker).
  outputFileTracingIncludes: {
    '/**': [
      '../../pnpm-workspace.yaml',
      '../../packages/analyzer/examples/*.json',
      '../../packages/risk-engine/examples/*.json',
      '../../packages/risk-engine/config/*.json',
      '../../packages/simulator/config/*.json',
      '../../docs/**/*.md',
      '../../GOVERNANCE.md',
      '../../scripts/proof/claims.json',
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Content-Security-Policy', value: csp },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
    ];
  },
};

export default config;

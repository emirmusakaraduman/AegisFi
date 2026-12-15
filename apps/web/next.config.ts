import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Pages get their Content-Security-Policy (with a per-request nonce) from proxy.ts.
// Next's own routes under /api answer JSON only: nothing may load from them.
// Violations are reported to our own endpoint (a bounded, rate-limited log line; see app/api/csp-report).
const apiCsp = "default-src 'none'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp";
const reportingEndpoints = 'csp="/api/csp-report"';
// What the app never asks a browser for. Freighter is reached through window.postMessage, so nothing here blocks it.
const permissionsPolicy = 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()';
// Strict-Transport-Security only means something over https, and a browser ignores it over http, so
// localhost is never affected; still, it is sent only where https is known to be in front: Vercel (which
// also adds its own) or when AEGIS_WEB_HSTS=1 is set for a self-hosted https deployment.
// No includeSubDomains/preload: this app does not own the parent domain's other hosts.
const hsts = process.env['VERCEL'] || process.env['AEGIS_WEB_HSTS'] === '1' ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }] : [];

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
      // The public contract addresses: /guard and the workbench's adapter status read them by path.
      '../../artifacts/deployment.json',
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
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
          { key: 'Permissions-Policy', value: permissionsPolicy },
          { key: 'Reporting-Endpoints', value: reportingEndpoints },
          ...hsts,
        ],
      },
      { source: '/api/(.*)', headers: [{ key: 'Content-Security-Policy', value: apiCsp }] },
    ];
  },
};

export default config;

/**
 * Runs before every page request (not the API, not static files):
 *
 * 1. Content-Security-Policy with a fresh nonce per request: scripts run only if
 *    they carry it (`'strict-dynamic'` lets those load their own chunks), so an
 *    injected inline script does not run. Next.js reads the nonce from this header
 *    and puts it on its own scripts and styles. This makes every page dynamic.
 * 2. The page's path goes to the page in an `x-path` header (canonical URL, app/layout.tsx); it is always
 *    set here, so a client cannot choose it.
 */
import { NextResponse, type NextRequest } from 'next/server';

const dev = process.env['NODE_ENV'] !== 'production';
/** Same-origin endpoint for CSP violation reports (app/api/csp-report). */
export const CSP_REPORT_PATH = '/api/csp-report';

/** The browser talks only to this app: Horizon, RPC and friendbot are the server's, and Freighter is reached through window.postMessage. */
export function contentSecurityPolicy(nonce: string, isDev: boolean = dev): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    // Style elements need the nonce; React `style=` attributes cannot carry one and cannot run script.
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src 'self'${isDev ? ' ws://127.0.0.1:* ws://localhost:*' : ''}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Both: Chromium uses report-to (named in the Reporting-Endpoints header, next.config.ts), others report-uri.
    `report-uri ${CSP_REPORT_PATH}`,
    'report-to csp',
  ].join('; ');
}

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce);

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('x-path', request.nextUrl.pathname);
  headers.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // Pages only: not the API, Next's static files or files with an extension (icons, robots.txt, sitemap.xml).
  matcher: ['/((?!api/|_next/|.*\\..*).*)'],
};

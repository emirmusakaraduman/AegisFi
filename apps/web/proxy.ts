/**
 * Runs before every page request (not the API, not static files):
 *
 * 1. Content-Security-Policy with a fresh nonce per request: scripts run only if
 *    they carry it (`'strict-dynamic'` lets those load their own chunks), so an
 *    injected inline script does not run. Next.js reads the nonce from this header
 *    and puts it on its own scripts and styles. This makes every page dynamic.
 * 2. The language from the URL: `/tr/x` is rewritten to `/x` (the address bar keeps
 *    `/tr/x`) and the page learns the language from the `x-lang` header. The headers
 *    (`x-lang`, and `x-path` for canonical/hreflang) are always set here, so a client cannot choose them.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { splitLang } from './lib/lang-path.ts';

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
  const { lang, path } = splitLang(request.nextUrl.pathname);

  // A rewrite sends the rewritten request through this proxy once more (`/tr/x` → `/x`). That pass
  // must keep the language and the nonce chosen by the first, not start over as English. A client
  // could send these headers itself, but they only shape the page it receives, never anyone else's.
  const again = lang === 'en' && request.headers.get('x-lang') === 'tr' ? request.headers.get('x-nonce') : null;
  if (again && /^[A-Za-z0-9+/=]{16,}$/.test(again)) {
    const csp = contentSecurityPolicy(again);
    const headers = new Headers(request.headers);
    headers.set('Content-Security-Policy', csp);
    const response = NextResponse.next({ request: { headers } });
    response.headers.set('Content-Security-Policy', csp);
    return response;
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce);

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('x-lang', lang);
  // The page's path without the language prefix, for the canonical URL and hreflang links (app/layout.tsx).
  headers.set('x-path', path);
  headers.set('Content-Security-Policy', csp);

  let response: NextResponse;
  if (lang === 'tr') {
    const url = request.nextUrl.clone();
    url.pathname = path;
    response = NextResponse.rewrite(url, { request: { headers } });
  } else {
    response = NextResponse.next({ request: { headers } });
  }
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // Pages only: not the API, Next's static files or files with an extension (icons, robots.txt, sitemap.xml).
  matcher: ['/((?!api/|_next/|.*\\..*).*)'],
};

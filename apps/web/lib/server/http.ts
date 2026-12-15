/** JSON route helpers: one place for error mapping and for what a request body must look like. */
import { BadRequest } from './errors.ts';
import { env } from './env.ts';

export const MAX_BODY_BYTES = 2_000_000;
/**
 * A route that has not answered by then gets 504 (the work itself is not cancelled).
 * Default sits under the 60 s platform limit in vercel.json; a heavy route passes its own
 * `timeoutMs` to `handle`, a few seconds under the `maxDuration` it exports.
 */
export const ROUTE_TIMEOUT_MS = 55_000;
/** Requests per route path per minute; more get 429. The app is local, this only stops runaway loops. */
export const ROUTE_RATE_PER_MINUTE = 120;

const hits = new Map<string, number[]>();
/** Buckets kept at most; stale ones are dropped first, so one caller cannot grow the map without bound. */
const MAX_BUCKETS = 5_000;

/**
 * Who is calling. Behind Vercel the platform sets the forwarding header itself,
 * so its first address is the caller; anywhere else a client could write that
 * header, so every request counts as one caller (`local`): the app listens on
 * 127.0.0.1 only and the limit just stops runaway loops.
 */
export function clientId(req: Request, env: Record<string, string | undefined> = process.env): string {
  if (!env['VERCEL']) return 'local';
  const fwd = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return (fwd || req.headers.get('x-real-ip') || 'unknown').slice(0, 64);
}

/** Sliding one-minute window per key. For tests: `now`. */
export function rateLimited(key: string, now: number = Date.now(), limit: number = ROUTE_RATE_PER_MINUTE): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => t > now - 60_000);
  const over = recent.length >= limit;
  if (!over) recent.push(now);
  hits.set(key, recent);
  if (hits.size > MAX_BUCKETS) {
    for (const [k, v] of hits) if (v.every((t) => t <= now - 60_000)) hits.delete(k);
    // Still full of live buckets: drop the oldest, never the one just used.
    while (hits.size > MAX_BUCKETS) {
      const oldest = hits.keys().next().value as string;
      if (oldest === key) break;
      hits.delete(oldest);
    }
  }
  return over;
}

/** Strip what an error message must not show a caller: secret keys, URLs (RPC keys live in them), file paths. */
export function redact(message: string): string {
  return message
    .replace(/S[A-Z2-7]{55}/g, '<secret>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, '<url>')
    .replace(/\b[A-Za-z]:\\[^\s'"`]+/g, '<path>')
    .replace(/(^|[\s'"(])\/(?:home|Users|usr|var|tmp|opt|root|etc)\/[^\s'"`)]+/g, '$1<path>')
    .slice(0, 500);
}

class Timeout extends Error {}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Hosts Vercel itself serves this deployment on (production alias, per-deploy and per-branch URLs). */
function vercelHosts(): string[] {
  // Not env(): that drops everything but the app's own keys, and these are public host names.
  const e = process.env;
  if (!e['VERCEL']) return [];
  return [e['VERCEL_URL'], e['VERCEL_BRANCH_URL'], e['VERCEL_PROJECT_PRODUCTION_URL']].filter((v): v is string => !!v);
}

/**
 * The Host header must name this server: a loopback name (any port) or a host
 * listed in `AEGIS_WEB_ALLOWED_HOSTS` (comma-separated `name[:port]`), or on Vercel one of the
 * deployment hosts Vercel sets in `VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`. The
 * server listens on 127.0.0.1 only, so another Host means DNS rebinding: a
 * page on evil.example whose name now resolves to 127.0.0.1 would otherwise
 * be "same-origin" with this app and could drive every route.
 */
export function allowedHost(host: string | null): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d+$/, '');
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(h)) return false;
  if (LOOPBACK_NAMES.has(name)) return true;
  const extra = [env()['AEGIS_WEB_ALLOWED_HOSTS'] ?? '', ...vercelHosts()]
    .join(',')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extra.includes(h) || extra.includes(name);
}

/** Run a route: refuse unknown hosts, map errors to JSON. Every API route goes through here. */
export async function handle(
  req: Request,
  fn: () => Promise<unknown> | unknown,
  opts: { timeoutMs?: number; ratePerMinute?: number } = {},
): Promise<Response> {
  const noStore = { 'Cache-Control': 'no-store' };
  if (!allowedHost(req.headers.get('host'))) {
    return Response.json({ error: 'unknown host' }, { status: 421, headers: noStore });
  }
  // POST routes check this in body(); a GET reads no body, so check it here. A page on another
  // site can still fire a GET (an <img>) at localhost, but it must not be able to read the answer
  // or make a route do work for it: Sec-Fetch-Site says cross-site, and the route is not run.
  if (req.method === 'GET' || req.method === 'HEAD') {
    try {
      assertSameOrigin(req);
    } catch {
      return Response.json({ error: 'cross-site requests are refused' }, { status: 403, headers: noStore });
    }
  }
  let path = '';
  try {
    path = new URL(req.url).pathname;
  } catch {
    // keep '' as the key
  }
  if (rateLimited(`${clientId(req)} ${req.method} ${path}`, Date.now(), opts.ratePerMinute ?? ROUTE_RATE_PER_MINUTE)) {
    return Response.json({ error: 'too many requests' }, { status: 429, headers: { ...noStore, 'Retry-After': '60' } });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Timeout()), opts.timeoutMs ?? ROUTE_TIMEOUT_MS);
      }),
    ]);
    return Response.json(body, { headers: noStore });
  } catch (e) {
    if (e instanceof Timeout) return Response.json({ error: 'the request timed out' }, { status: 504, headers: noStore });
    if (e instanceof BadRequest) return Response.json({ error: redact(e.message) }, { status: 400, headers: noStore });
    // The caller gets a generic message and a reference; the detail stays in the server log under the same id.
    const requestId = crypto.randomUUID().slice(0, 8);
    console.error(`[aegisfi-web] ${requestId}`, e);
    return Response.json({ error: `internal error (reference ${requestId})`, requestId }, { status: 500, headers: noStore });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refuse requests another site's page made in the user's browser (CSRF).
 *
 * A page on any origin can POST a "simple" request (text/plain, no preflight)
 * to http://localhost:3000, and the browser sends it with `Host: localhost`, so
 * a host check alone does not stop it. Two independent checks:
 * - the body must be declared `application/json`, which a cross-origin page can
 *   only send after a CORS preflight that this app never answers;
 * - when the browser says where the request came from (`Sec-Fetch-Site`,
 *   `Origin`), it must be this same origin.
 */
export function assertSameOrigin(req: Request): void {
  const site = req.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') throw new BadRequest('cross-site requests are refused');
  const origin = req.headers.get('origin');
  if (origin !== null) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      throw new BadRequest('cross-site requests are refused');
    }
    if (host !== (req.headers.get('host') ?? new URL(req.url).host)) throw new BadRequest('cross-site requests are refused');
  }
}

/** The JSON body of a same-origin POST, at most MAX_BODY_BYTES. */
export async function body(req: Request): Promise<unknown> {
  assertSameOrigin(req);
  const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new BadRequest('content-type must be application/json');
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) throw new BadRequest('request too large');
  // Stream with a cap: a chunked body has no content-length to check first.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new BadRequest('request too large');
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest('body must be JSON');
  }
}

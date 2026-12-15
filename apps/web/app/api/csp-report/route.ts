import { MAX_REPORT_BYTES, summarizeCspReport } from '../../../lib/server/csp-report.ts';
import { allowedHost, clientId, rateLimited } from '../../../lib/server/http.ts';

export const runtime = 'nodejs';

/** Reports a caller may send per minute, and all callers together: a violation storm must not flood the logs. */
const PER_CALLER_PER_MINUTE = 20;
const ALL_PER_MINUTE = 300;

/**
 * Where the browser sends Content-Security-Policy violation reports (`report-uri` and `report-to`).
 * Logs a short summary (page path, directive, blocked origin, script path and line) and nothing
 * that identifies the visitor. Always answers 204: a reporter has nothing to retry.
 */
export async function POST(req: Request) {
  const quiet = { status: 204, headers: { 'Cache-Control': 'no-store' } } as const;
  if (!allowedHost(req.headers.get('host'))) return new Response(null, { status: 421 });
  const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/csp-report' && type !== 'application/reports+json' && type !== 'application/json') return new Response(null, { status: 415 });
  if (Number(req.headers.get('content-length') ?? '0') > MAX_REPORT_BYTES) return new Response(null, { status: 413 });
  const now = Date.now();
  if (rateLimited(`${clientId(req)} csp-report`, now, PER_CALLER_PER_MINUTE) || rateLimited('all csp-report', now, ALL_PER_MINUTE)) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });

  // Read at most MAX_REPORT_BYTES: a chunked body has no length to check first.
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPORT_BYTES) {
        await reader.cancel().catch(() => undefined);
        return new Response(null, { status: 413 });
      }
      chunks.push(value);
    }
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return new Response(null, quiet);
  }
  for (const s of summarizeCspReport(parsed)) console.warn('[aegisfi-csp]', JSON.stringify(s));
  return new Response(null, quiet);
}

/**
 * CSP violation reports (`report-uri` / `report-to`), reduced to a short, bounded summary that is
 * safe to log: no query strings, fragments, user agents, IPs or page content. Only the page path,
 * the directive, the blocked resource's origin/scheme and the script's path and line.
 */
import { z } from 'zod';

export const MAX_REPORT_BYTES = 8_192;
const MAX_ENTRIES = 5;

export interface CspSummary {
  page: string | null;
  directive: string | null;
  blocked: string | null;
  source: string | null;
  line: number | null;
  disposition: string | null;
}

/** `https://host/path?q#h` → `https://host/path`; keywords such as `inline` and `eval` stay; anything else is dropped. */
export function safeUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v === '') return null;
  const text = v.trim().slice(0, 2_000);
  if (/^[a-z-]{1,20}$/i.test(text)) return text.toLowerCase();
  try {
    const u = new URL(text);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.origin}${u.pathname}`.slice(0, 200);
    return u.protocol.slice(0, 20); // data:, blob:, chrome-extension: ...
  } catch {
    return null;
  }
}

const word = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(v) ? v : null);
const lineNo = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 10_000_000 ? v : null);

// `report-uri`: { "csp-report": { "document-uri": ... } }
const legacy = z.object({
  'csp-report': z.object({
    'document-uri': z.unknown().optional(),
    'effective-directive': z.unknown().optional(),
    'violated-directive': z.unknown().optional(),
    'blocked-uri': z.unknown().optional(),
    'source-file': z.unknown().optional(),
    'line-number': z.unknown().optional(),
    disposition: z.unknown().optional(),
  }),
});
// `report-to`: [{ "type": "csp-violation", "body": { "documentURL": ... } }]
const modern = z.array(
  z.object({
    type: z.string(),
    body: z.object({
      documentURL: z.unknown().optional(),
      effectiveDirective: z.unknown().optional(),
      blockedURL: z.unknown().optional(),
      sourceFile: z.unknown().optional(),
      lineNumber: z.unknown().optional(),
      disposition: z.unknown().optional(),
    }),
  }),
);

/** The summaries in a report body; an unknown or malformed body yields none. */
export function summarizeCspReport(raw: unknown): CspSummary[] {
  const old = legacy.safeParse(raw);
  if (old.success) {
    const r = old.data['csp-report'];
    const directive = r['effective-directive'] ?? r['violated-directive'];
    return [{ page: safeUrl(r['document-uri']), directive: word(typeof directive === 'string' ? directive.split(' ')[0] : null), blocked: safeUrl(r['blocked-uri']), source: safeUrl(r['source-file']), line: lineNo(r['line-number']), disposition: word(r.disposition) }];
  }
  const list = modern.safeParse(raw);
  if (!list.success) return [];
  return list.data
    .filter((e) => e.type === 'csp-violation')
    .slice(0, MAX_ENTRIES)
    .map((e) => ({ page: safeUrl(e.body.documentURL), directive: word(e.body.effectiveDirective), blocked: safeUrl(e.body.blockedURL), source: safeUrl(e.body.sourceFile), line: lineNo(e.body.lineNumber), disposition: word(e.body.disposition) }));
}

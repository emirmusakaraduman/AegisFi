/** Response headers (next.config.ts), the CSP (proxy.ts) and the CSP report endpoint. No server. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentSecurityPolicy, CSP_REPORT_PATH } from '../proxy.ts';
import { MAX_REPORT_BYTES, safeUrl, summarizeCspReport } from '../lib/server/csp-report.ts';

async function headersFor(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) v === undefined ? vi.stubEnv(k, undefined as never) : vi.stubEnv(k, v);
  const config = (await import('../next.config.ts')).default;
  const rules = await config.headers!();
  const byKey = (source: string) => Object.fromEntries(rules.filter((r) => r.source === source).flatMap((r) => r.headers).map((h) => [h.key, h.value]));
  return { pages: byKey('/(.*)'), api: byKey('/api/(.*)') };
}

afterEach(() => vi.unstubAllEnvs());

describe('response headers', () => {
  it('every response carries the hardening headers', async () => {
    const { pages } = await headersFor({ VERCEL: undefined, AEGIS_WEB_HSTS: undefined });
    expect(pages['X-Frame-Options']).toBe('DENY');
    expect(pages['X-Content-Type-Options']).toBe('nosniff');
    expect(pages['Referrer-Policy']).toBe('no-referrer');
    expect(pages['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(pages['Cross-Origin-Resource-Policy']).toBe('same-origin');
    expect(pages['Reporting-Endpoints']).toBe('csp="/api/csp-report"');
  });
  it('Permissions-Policy turns off what the app never uses', async () => {
    const { pages } = await headersFor({});
    for (const f of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) expect(pages['Permissions-Policy']).toContain(`${f}=()`);
  });
  it('HSTS is sent only where https is known (Vercel, or opted in), never on a plain localhost run', async () => {
    expect((await headersFor({ VERCEL: undefined, AEGIS_WEB_HSTS: undefined })).pages['Strict-Transport-Security']).toBeUndefined();
    const v = (await headersFor({ VERCEL: '1' })).pages['Strict-Transport-Security'];
    expect(v).toMatch(/^max-age=\d+$/);
    expect(v).not.toMatch(/includeSubDomains|preload/);
    expect((await headersFor({ VERCEL: undefined, AEGIS_WEB_HSTS: '1' })).pages['Strict-Transport-Security']).toBeDefined();
  });
  it('API answers are locked down and report to the same endpoint', async () => {
    const { api } = await headersFor({});
    expect(api['Content-Security-Policy']).toContain("default-src 'none'");
    expect(api['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(api['Content-Security-Policy']).toContain(`report-uri ${CSP_REPORT_PATH}`);
  });
});

describe('page CSP reporting', () => {
  const csp = contentSecurityPolicy('abc', false);
  it('names the report endpoint twice: report-uri and report-to', () => {
    expect(csp).toContain('report-uri /api/csp-report');
    expect(csp).toContain('report-to csp');
  });
  it('does not weaken anything: no unsafe-inline scripts, still a nonce', () => {
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("object-src 'none'");
  });
});

describe('CSP report summaries', () => {
  it('keeps the directive and page path but drops query, fragment and user data', () => {
    const [s] = summarizeCspReport({ 'csp-report': { 'document-uri': 'https://x.example/workbench?asset=SECRET&wallet=GABC#frag', 'violated-directive': 'script-src-elem', 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://evil.example/a.js?token=1', 'source-file': 'https://x.example/_next/a.js?x=1', 'line-number': 12, disposition: 'enforce' } });
    expect(s).toEqual({ page: 'https://x.example/workbench', directive: 'script-src-elem', blocked: 'https://evil.example/a.js', source: 'https://x.example/_next/a.js', line: 12, disposition: 'enforce' });
    expect(JSON.stringify(s)).not.toMatch(/SECRET|GABC|token|frag/);
  });
  it('reads the report-to format and ignores other report types', () => {
    const out = summarizeCspReport([
      { type: 'csp-violation', body: { documentURL: 'https://x.example/', effectiveDirective: 'img-src', blockedURL: 'data', lineNumber: 1, disposition: 'enforce' } },
      { type: 'deprecation', body: { documentURL: 'https://x.example/' } },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ directive: 'img-src', blocked: 'data' });
  });
  it('is bounded: at most five entries, short fields, garbage gives nothing', () => {
    const many = Array.from({ length: 50 }, () => ({ type: 'csp-violation', body: { documentURL: `https://x.example/${'a'.repeat(1000)}` } }));
    const out = summarizeCspReport(many);
    expect(out).toHaveLength(5);
    expect(out[0]!.page!.length).toBeLessThanOrEqual(200);
    for (const junk of [null, 5, 'x', {}, [], [{ type: 1 }], { 'csp-report': 'x' }]) expect(summarizeCspReport(junk)).toEqual([]);
  });
  it('safeUrl keeps keywords and schemes, drops what it cannot read', () => {
    expect(safeUrl('inline')).toBe('inline');
    expect(safeUrl('data:text/html,<script>')).toBe('data:');
    expect(safeUrl('not a url at all !!')).toBeNull();
    expect(safeUrl(5)).toBeNull();
    expect(safeUrl('')).toBeNull();
  });
});

describe('POST /api/csp-report', () => {
  const route = () => import('../app/api/csp-report/route.ts');
  const post = (body: string, headers: Record<string, string> = {}) =>
    new Request('http://localhost:3000/api/csp-report', { method: 'POST', body, headers: { host: 'localhost:3000', 'content-type': 'application/csp-report', ...headers } });
  const report = JSON.stringify({ 'csp-report': { 'document-uri': 'http://localhost:3000/?q=secret', 'effective-directive': 'img-src', 'blocked-uri': 'https://evil.example/x.png' } });

  it('logs a summary without the query and answers 204', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { POST } = await route();
    const res = await POST(post(report));
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![1])).not.toContain('secret');
    warn.mockRestore();
  });
  it('refuses the wrong type, an oversized body and an unknown host; garbage is swallowed quietly', async () => {
    const { POST } = await route();
    expect((await POST(post(report, { 'content-type': 'text/html' }))).status).toBe(415);
    expect((await POST(post(report, { 'content-length': String(MAX_REPORT_BYTES + 1) }))).status).toBe(413);
    expect((await POST(post('x'.repeat(MAX_REPORT_BYTES + 10)))).status).toBe(413);
    expect((await POST(post(report, { host: 'evil.example' }))).status).toBe(421);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await POST(post('{nope'))).status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
  it('is rate limited per caller', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { POST } = await route();
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await POST(post(report))).status;
    expect(last).toBe(429);
    warn.mockRestore();
  });
});

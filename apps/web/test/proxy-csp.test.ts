/** The nonce'd CSP: the pure part of proxy.ts. No server. */
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from '../proxy.ts';

describe('contentSecurityPolicy', () => {
  const csp = contentSecurityPolicy('abc123', false);
  const directive = (name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
  it('lets scripts run only with the nonce, and allows no inline script', () => {
    expect(directive('script-src')).toBe("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(directive('script-src')).not.toContain('unsafe-inline');
    expect(directive('script-src')).not.toContain('unsafe-eval');
  });
  it('puts the nonce on style elements; only style attributes stay inline', () => {
    expect(directive('style-src')).toBe("style-src 'self' 'nonce-abc123'");
    expect(directive('style-src-attr')).toBe("style-src-attr 'unsafe-inline'");
  });
  it('keeps the browser on this app, no objects and no framing', () => {
    expect(directive('connect-src')).toBe("connect-src 'self'");
    expect(directive('object-src')).toBe("object-src 'none'");
    expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
  });
  it('needs eval and a socket only in development', () => {
    expect(contentSecurityPolicy('n', true)).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy('n', true)).toContain('ws://127.0.0.1:*');
  });
});

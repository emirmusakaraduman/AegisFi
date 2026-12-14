/** The language in the URL and the nonce'd CSP: pure parts of proxy.ts. No server. */
import { describe, expect, it } from 'vitest';
import { localize, splitLang, switchLang } from '../lib/lang-path.ts';
import { contentSecurityPolicy } from '../proxy.ts';

describe('splitLang', () => {
  it('reads the language and strips the prefix', () => {
    expect(splitLang('/')).toEqual({ lang: 'en', path: '/' });
    expect(splitLang('/tr')).toEqual({ lang: 'tr', path: '/' });
    expect(splitLang('/tr/workbench')).toEqual({ lang: 'tr', path: '/workbench' });
    expect(splitLang('/tr/decisions/d1')).toEqual({ lang: 'tr', path: '/decisions/d1' });
  });
  it('does not mistake a path that only starts with the letters', () => {
    expect(splitLang('/trust')).toEqual({ lang: 'en', path: '/trust' });
    expect(splitLang('/tracker/x')).toEqual({ lang: 'en', path: '/tracker/x' });
  });
});

describe('localize', () => {
  it('adds the prefix in Turkish and keeps query and hash', () => {
    expect(localize('/', 'tr')).toBe('/tr');
    expect(localize('/pools', 'tr')).toBe('/tr/pools');
    expect(localize('/workbench?tab=scan', 'tr')).toBe('/tr/workbench?tab=scan');
    expect(localize('/#trust-limits', 'tr')).toBe('/tr#trust-limits');
    expect(localize('/proof#nav-confirm', 'tr')).toBe('/tr/proof#nav-confirm');
  });
  it('is the identity in English and never doubles the prefix', () => {
    expect(localize('/pools', 'en')).toBe('/pools');
    expect(localize('/tr/pools', 'tr')).toBe('/tr/pools');
    expect(localize('/tr/pools', 'en')).toBe('/pools');
  });
  it('leaves hashes, absolute URLs and protocol-relative URLs alone', () => {
    for (const h of ['#how', 'https://x.test/a', '//x.test/a', 'mailto:a@b.c']) expect(localize(h, 'tr')).toBe(h);
  });
});

describe('switchLang', () => {
  it('moves the same page, query and hash to the other language', () => {
    expect(switchLang('/workbench', '?tab=scan', '#x', 'tr')).toBe('/tr/workbench?tab=scan#x');
    expect(switchLang('/tr/workbench', '?tab=scan', '', 'en')).toBe('/workbench?tab=scan');
    expect(switchLang('/tr', '', '', 'en')).toBe('/');
  });
});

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

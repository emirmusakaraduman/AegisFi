import { describe, expect, it } from 'vitest';
import { SITE_URL, cleanPath, pageAlternates } from '../lib/site.ts';

describe('canonical and hreflang', () => {
  it('SITE_URL has no trailing slash', () => {
    expect(SITE_URL).toMatch(/^https?:\/\/[^/]+$/);
  });
  it('English and Turkish name each other, and x-default is English', () => {
    const en = pageAlternates('/pools', 'en');
    expect(en.canonical).toBe(`${SITE_URL}/pools`);
    expect(en.languages).toEqual({ en: `${SITE_URL}/pools`, tr: `${SITE_URL}/tr/pools`, 'x-default': `${SITE_URL}/pools` });
    expect(pageAlternates('/pools', 'tr').canonical).toBe(`${SITE_URL}/tr/pools`);
    expect(pageAlternates('/', 'tr').canonical).toBe(`${SITE_URL}/tr`);
    expect(pageAlternates('/', 'en').canonical).toBe(`${SITE_URL}/`);
  });
  it('cleanPath refuses anything that is not a plain path', () => {
    expect(cleanPath('/decisions/d1')).toBe('/decisions/d1');
    expect(cleanPath('/pools/')).toBe('/pools');
    for (const bad of [null, undefined, '', 'pools', '//evil.example', '/a/../b', '/a?x=1', '/a b', 'https://evil.example/']) expect(cleanPath(bad as string | null)).toBe('/');
  });
});

import { describe, expect, it } from 'vitest';
import { SITE_URL, cleanPath, pageAlternates } from '../lib/site.ts';

describe('canonical URL', () => {
  it('SITE_URL has no trailing slash', () => {
    expect(SITE_URL).toMatch(/^https?:\/\/[^/]+$/);
  });
  it('the canonical URL is the site URL plus the clean path', () => {
    expect(pageAlternates('/pools').canonical).toBe(`${SITE_URL}/pools`);
    expect(pageAlternates('/').canonical).toBe(`${SITE_URL}/`);
  });
  it('cleanPath refuses anything that is not a plain path', () => {
    expect(cleanPath('/decisions/d1')).toBe('/decisions/d1');
    expect(cleanPath('/pools/')).toBe('/pools');
    for (const bad of [null, undefined, '', 'pools', '//evil.example', '/a/../b', '/a?x=1', '/a b', 'https://evil.example/']) expect(cleanPath(bad as string | null)).toBe('/');
  });
});

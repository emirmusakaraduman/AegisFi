/**
 * The language is part of the URL: English at `/…`, Turkish at `/tr/…`.
 * Pure, shared by the proxy (which rewrites `/tr/x` to `/x`), the client and the
 * server pages. A rewrite keeps the address bar as it was.
 */
export type Lang = 'en' | 'tr';
export const LANGS: readonly Lang[] = ['en', 'tr'];
export const TR_PREFIX = '/tr';

/** The language a pathname asks for, and the pathname without the language prefix. */
export function splitLang(pathname: string): { lang: Lang; path: string } {
  if (pathname === TR_PREFIX) return { lang: 'tr', path: '/' };
  if (pathname.startsWith(`${TR_PREFIX}/`)) return { lang: 'tr', path: pathname.slice(TR_PREFIX.length) };
  return { lang: 'en', path: pathname };
}

/** A root-relative href in `lang`. Anything else (absolute URLs, `#hash`, `mailto:`) is returned as it is. */
export function localize(href: string, lang: Lang): string {
  if (!href.startsWith('/') || href.startsWith('//')) return href;
  const bare = href.replace(/[?#].*$/, '');
  const rest = href.slice(bare.length);
  const base = splitLang(bare).path;
  if (lang === 'en') return `${base}${rest}`;
  return `${base === '/' ? TR_PREFIX : `${TR_PREFIX}${base}`}${rest}`;
}

/** The same page in another language: `/tr/pools?x=1#a` ↔ `/pools?x=1#a`. */
export function switchLang(pathname: string, search: string, hash: string, to: Lang): string {
  return `${localize(splitLang(pathname).path, to)}${search}${hash}`;
}

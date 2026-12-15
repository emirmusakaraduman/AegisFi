import { localize, type Lang } from './lang-path.ts';

/** The public repository, set at build time. Empty means: show no GitHub links. */
export const REPO_URL: string = (process.env.NEXT_PUBLIC_REPO_URL ?? '').trim().replace(/\/+$/, '');

/** `$1,000,196.70`, `$11,141`: the same on server and client. */
export const usd = (n: number, digits = 2) => `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;

/** The public origin, no trailing slash. One constant for metadata, robots.txt and the sitemap. */
export const SITE_URL: string = (process.env['NEXT_PUBLIC_SITE_URL'] ?? 'https://aegisfi-nu.vercel.app').trim().replace(/\/+$/, '');

export const SITE_NAME = 'AegisFi';
export const SITE_TITLE = 'AegisFi · RWA collateral for Blend';
export const SITE_TAGLINE = 'The price can lie. Your borrowing cap holds.';
export const SITE_DESCRIPTION = 'Risk card, Blend parameters, stress tests and a wallet-approved testnet pool for tokenized RWAs.';

/** A path from the `x-path` header, made safe to put in a canonical URL: root-relative, plain characters only. */
export function cleanPath(p: string | null | undefined): string {
  if (!p || !/^\/[A-Za-z0-9/_.-]*$/.test(p) || p.includes('//') || p.includes('..')) return '/';
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** Canonical URL and hreflang alternates of a page (`path` without the language prefix) as seen in `lang`. */
export function pageAlternates(path: string, lang: Lang): { canonical: string; languages: Record<string, string> } {
  const url = (l: Lang) => `${SITE_URL}${localize(cleanPath(path), l)}`;
  return { canonical: url(lang), languages: { en: url('en'), tr: url('tr'), 'x-default': url('en') } };
}

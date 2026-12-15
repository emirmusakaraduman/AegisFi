import type { MetadataRoute } from 'next';
import { localize } from '../lib/lang-path.ts';
import { SITE_URL } from '../lib/site.ts';
import { decisionIds, decisionHref } from '../lib/markdown.tsx';

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ['', '/workbench', '/pools', '/guard', '/proof', '/methodology', '/decisions', ...decisionIds().map(decisionHref)];
  // Every page exists in English (`/x`) and Turkish (`/tr/x`); each entry names the other.
  return pages.flatMap((p) => {
    const en = `${SITE_URL}${p}`;
    const tr = `${SITE_URL}${localize(p || '/', 'tr')}`;
    const alternates = { languages: { en, tr } };
    return [{ url: en, alternates }, { url: tr, alternates }];
  });
}

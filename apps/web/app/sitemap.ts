import type { MetadataRoute } from 'next';
import { SITE_URL } from '../lib/site.ts';
import { decisionIds, decisionHref } from '../lib/markdown.tsx';

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ['', '/workbench', '/pools', '/guard', '/proof', '/methodology', '/decisions', ...decisionIds().map(decisionHref)];
  return pages.map((p) => ({ url: `${SITE_URL}${p}` }));
}

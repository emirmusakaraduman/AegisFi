import type { MetadataRoute } from 'next';
import { decisionIds, decisionHref } from '../lib/markdown.tsx';

const SITE_URL = process.env['NEXT_PUBLIC_SITE_URL'] ?? 'https://aegisfi-nu.vercel.app';

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ['', '/workbench', '/pools', '/guard', '/proof', '/methodology', '/decisions', ...decisionIds().map(decisionHref)];
  return pages.map((p) => ({ url: `${SITE_URL}${p}` }));
}

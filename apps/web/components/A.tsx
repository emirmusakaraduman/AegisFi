'use client';
import type { ComponentProps } from 'react';
import { useHref } from '../lib/i18n.tsx';

/** `<a>` for this site's own pages: a root-relative href keeps the language (`/pools` → `/tr/pools` in Turkish). Other hrefs are left alone. */
export function A({ href, ...rest }: ComponentProps<'a'>) {
  const localize = useHref();
  return <a href={typeof href === 'string' ? localize(href) : href} {...rest} />;
}

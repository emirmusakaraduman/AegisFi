import type { Lang } from '../lang-path.ts';

/** `x-lang` is set by proxy.ts on every page request; anything else is English. */
export const langOf = (v: string | null | undefined): Lang => (v === 'tr' ? 'tr' : 'en');

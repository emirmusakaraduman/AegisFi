/** The public repository, set at build time. Empty means: show no GitHub links. */
export const REPO_URL: string = (process.env.NEXT_PUBLIC_REPO_URL ?? '').trim().replace(/\/+$/, '');

/** `$1,000,196.70`, `$11,141`: the same on server and client. */
export const usd = (n: number, digits = 2) => `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;

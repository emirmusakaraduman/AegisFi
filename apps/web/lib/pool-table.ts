// The weekly Blend pool safety table (`pnpm pool-table`, risk-engine
// src/table-cli.ts). The page renders this file as it is: the grades are the
// scan's, not typed by hand.
import type { PoolSafetyTable } from '@aegisfi/risk-engine';
import data from '../data/pool-table.json';

export const POOL_TABLE = data as unknown as PoolSafetyTable;

// Mirrors of risk-engine HISTORY_WEEKS and TABLE_STALE_SECS (the package's
// runtime entry loads its config from disk, which the page bundle cannot);
// test/pool-table.test.ts keeps them equal.
export const HISTORY_WEEKS = 12;
export const TABLE_STALE_DAYS = 8;

const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
export const usd = (v: number | null) => (v === null ? '—' : usdFmt.format(v));
export const tableDate = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
export const shortId = (id: string) => `${id.slice(0, 6)}…${id.slice(-4)}`;

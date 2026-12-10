/**
 * The list of known mainnet Blend v2 pools for the workbench's scan tab.
 * Live: a quick scan of every pool (reserves, oracle, status; collateral
 * markets are not costed, which is what makes it fast), cached for 15 minutes.
 * If the network cannot be reached the saved weekly scan (data/pool-table.json)
 * stands in, and says so.
 */
import type { PoolScanReport } from '@aegisfi/risk-engine';
import { POOL_TABLE } from '../pool-table.ts';
import { knownPools, scanFor, type ScanRequest } from './scan.ts';

export const POOL_LIST_TTL_MS = 15 * 60_000;
/** A list made only of saved rows is retried soon: the network may be back. */
export const POOL_LIST_SAVED_TTL_MS = 60_000;

export interface PoolRow {
  name: string;
  pool: string;
  grade: string | null;
  oracle: string | null;
  status: 'active' | 'on ice' | 'frozen' | 'setup' | 'unknown';
  topCollateral: { name: string; suppliedUsd: number | null } | null;
  scannedAt: string | null;
  /** `live` = scanned just now (quick scan); `saved` = from the committed weekly scan. */
  source: 'live' | 'saved';
}

export interface PoolListResult {
  generatedAt: string;
  /** `live`: every row scanned now. `saved`: network unreachable, every row from the saved scan. `mixed`: both. */
  source: 'live' | 'saved' | 'mixed';
  rows: PoolRow[];
  note: string | null;
}

export const statusLabel = (code: number): PoolRow['status'] => (code === 0 || code === 1 ? 'active' : code === 2 || code === 3 ? 'on ice' : code === 4 || code === 5 ? 'frozen' : code === 6 ? 'setup' : 'unknown');

/** The reserve with the most supplied value among the collateral reserves. */
export function topCollateral(r: PoolScanReport): PoolRow['topCollateral'] {
  const top = r.reserves.filter((x) => x.isCollateral).sort((a, b) => (b.suppliedUsd ?? 0) - (a.suppliedUsd ?? 0))[0];
  if (!top) return null;
  return { name: top.name === 'native' ? 'XLM' : top.name?.includes(':') ? top.name.split(':')[0]! : (top.name ?? `${top.asset.slice(0, 6)}…`), suppliedUsd: top.suppliedUsd };
}

export const liveRow = (name: string, r: PoolScanReport): PoolRow => ({ name, pool: r.pool, grade: r.grade, oracle: r.oracle.address, status: statusLabel(r.status.code), topCollateral: topCollateral(r), scannedAt: r.generatedAt, source: 'live' });

/** The committed weekly scan as rows. */
export function savedRows(): PoolRow[] {
  return POOL_TABLE.rows.map((r) => ({
    name: r.label,
    pool: r.pool,
    grade: r.error ? null : r.grade,
    oracle: r.oracle ?? null,
    status: r.status ? statusLabel(r.status.code) : 'unknown',
    topCollateral: r.collateral?.[0] ? { name: r.collateral[0], suppliedUsd: null } : null,
    scannedAt: r.scannedAt ?? null,
    source: 'saved' as const,
  }));
}

export interface PoolListDeps {
  pools: () => { name: string; id: string }[];
  scan: (req: ScanRequest) => Promise<PoolScanReport>;
  saved: () => PoolRow[];
  now: () => number;
}

const realDeps: PoolListDeps = { pools: knownPools, scan: scanFor, saved: savedRows, now: () => Date.now() };

let cache: { at: number; ttl: number; value: PoolListResult } | null = null;
export function resetPoolListCache(): void {
  cache = null;
}

export async function poolList(deps: PoolListDeps = realDeps): Promise<PoolListResult> {
  const now = deps.now();
  if (cache && now - cache.at < cache.ttl) return cache.value;
  const saved = deps.saved();
  const settled = await Promise.all(
    deps.pools().map(async (p): Promise<PoolRow | null> => {
      try {
        return liveRow(p.name, await deps.scan({ network: 'mainnet', pool: p.name, oracleKind: null, markets: false }));
      } catch {
        return saved.find((s) => s.pool === p.id || s.name === p.name) ?? null;
      }
    }),
  );
  const rows = settled.filter((r): r is PoolRow => r !== null);
  const live = rows.filter((r) => r.source === 'live').length;
  const source: PoolListResult['source'] = live === rows.length && rows.length > 0 ? 'live' : live === 0 ? 'saved' : 'mixed';
  const result: PoolListResult = {
    generatedAt: new Date(now).toISOString(),
    source,
    rows,
    note:
      source === 'live'
        ? 'Quick scan: reserves, oracle and status are read now; collateral markets are not costed, so open a pool for the full scan.'
        : source === 'saved'
          ? `The network could not be reached, so this is the saved scan from ${(POOL_TABLE.generatedAt ?? '').slice(0, 10)}.`
          : 'Some pools could not be read now; those rows come from the saved scan and say so.',
  };
  cache = { at: now, ttl: source === 'live' ? POOL_LIST_TTL_MS : POOL_LIST_SAVED_TTL_MS, value: result };
  return result;
}

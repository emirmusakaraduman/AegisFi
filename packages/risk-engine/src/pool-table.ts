/**
 * Public Blend pool safety table: one row per scanned pool, built from pool
 * scan reports (src/pool-scan.ts). Pure; the CLI (src/table-cli.ts) runs the
 * scans and writes the JSON the web page `/pools` renders.
 *
 * The table is a dated snapshot, not a rating: every row says which ledger it
 * was read at, the grade is the worst finding (docs/architecture/METHODOLOGY.md), and a
 * pool that could not be read is listed with the error, never dropped.
 */
import type { PoolScanReport, ScanFinding, ScanGrade, ScanSeverity } from './pool-scan.ts';

export const POOL_TABLE_SCHEMA = 'aegisfi.pool-safety-table';
export const POOL_TABLE_SCHEMA_VERSION = '1.0.0';

/** Weeks of grade history kept in the file. */
export const HISTORY_WEEKS = 12;
/** A table older than this is shown as out of date. */
export const TABLE_STALE_SECS = 8 * 86_400;

export const DISCLAIMER =
  'Automated, read-only estimate from public on-chain data at the ledger shown. ' +
  'Not investment advice, not an audit and not an endorsement or warning by the pools\' operators. ' +
  'A grade says what the scan could see; it can be wrong, and pools can change between scans.';

export interface TablePool {
  label: string;
  id: string;
  /**
   * What the pool's oracle is made from, once verified (dex, aggregated,
   * admin). Absent: unknown, and the scan assumes the oracle may follow the
   * cheapest Stellar venue, the worst case.
   */
  oracleKind?: 'dex' | 'aggregated' | 'admin' | 'unknown';
}

export interface PoolTableConfig {
  network: 'mainnet' | 'testnet';
  /** Wasm hashes accepted as Blend v2 pool code. */
  poolWasmHashes: string[];
  pools: TablePool[];
}

export interface PoolTableRow {
  label: string;
  pool: string;
  /** null when the pool could not be scanned. */
  grade: ScanGrade | null;
  /** Grade in the previous table, if the pool was in it. */
  previousGrade: ScanGrade | null;
  error: string | null;
  scannedAt: string | null;
  ledger: number | null;
  status: { code: number; name: string; borrowingEnabled: boolean } | null;
  oracle: string | null;
  suppliedUsd: number | null;
  borrowedUsd: number | null;
  backstopUsd: number | null;
  backstopCoverage: number | null;
  collateral: string[];
  counts: Record<ScanSeverity, number>;
  /** The most severe findings, at most three. */
  topFindings: Array<Pick<ScanFinding, 'severity' | 'code' | 'message'>>;
}

export interface PoolTableHistoryEntry {
  generatedAt: string;
  grades: Record<string, ScanGrade | null>;
}

export interface PoolSafetyTable {
  schema: typeof POOL_TABLE_SCHEMA;
  schemaVersion: typeof POOL_TABLE_SCHEMA_VERSION;
  generatedAt: string;
  network: string;
  disclaimer: string;
  methodology: string;
  rows: PoolTableRow[];
  /** Newest first, at most HISTORY_WEEKS entries, including this one. */
  history: PoolTableHistoryEntry[];
  limitations: string[];
}

export type ScanOutcome = { pool: TablePool; report: PoolScanReport } | { pool: TablePool; error: string };

const SEVERITY_ORDER: ScanSeverity[] = ['critical', 'high', 'warning', 'info'];
const GRADE_ORDER: ScanGrade[] = ['F', 'D', 'C', 'B', 'A'];

const LIMITATIONS = [
  'Only the pools listed in packages/risk-engine/config/pool-table.json are scanned; Blend has no on-chain list of pools to discover them from.',
  'A pool is listed only if its code hash is a known Blend v2 pool hash.',
  'The scan reads what each pool oracle is made from (an oracle-aggregator over Reflector DEX or Reflector CEX/FX feeds is recognised, or the pool list records it). For any other oracle it assumes the oracle may follow the cheapest Stellar venue (the worst case); a PROFITABLE_PUMP finding then depends on that assumption.',
  'Each row is one snapshot; the scan does not see queued reserve changes or parameter history.',
  'Manipulation costs use Stellar venues only; see the methodology for the full list of assumptions.',
];

export function parsePoolTableConfig(raw: unknown): PoolTableConfig {
  const o = raw as Partial<PoolTableConfig> | null;
  if (!o || (o.network !== 'mainnet' && o.network !== 'testnet')) throw new Error('pool table config: network must be mainnet or testnet');
  if (!Array.isArray(o.poolWasmHashes) || o.poolWasmHashes.some((h) => typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h))) {
    throw new Error('pool table config: poolWasmHashes must be 64-hex strings');
  }
  if (!Array.isArray(o.pools) || o.pools.length === 0) throw new Error('pool table config: pools must be a non-empty list');
  const seen = new Set<string>();
  for (const p of o.pools) {
    if (typeof p?.label !== 'string' || p.label.length === 0 || typeof p.id !== 'string' || !/^C[A-Z2-7]{55}$/.test(p.id)) {
      throw new Error(`pool table config: bad pool entry ${JSON.stringify(p)}`);
    }
    if (p.oracleKind !== undefined && !['dex', 'aggregated', 'admin', 'unknown'].includes(p.oracleKind)) {
      throw new Error(`pool table config: bad oracleKind for ${p.label}`);
    }
    if (seen.has(p.id)) throw new Error(`pool table config: pool ${p.id} listed twice`);
    seen.add(p.id);
  }
  return { network: o.network, poolWasmHashes: o.poolWasmHashes, pools: o.pools };
}

function row(outcome: ScanOutcome, previous: PoolSafetyTable | null): PoolTableRow {
  const previousGrade = previous?.rows.find((r) => r.pool === outcome.pool.id)?.grade ?? null;
  const counts: Record<ScanSeverity, number> = { critical: 0, high: 0, warning: 0, info: 0 };
  if ('error' in outcome) {
    return {
      label: outcome.pool.label,
      pool: outcome.pool.id,
      grade: null,
      previousGrade,
      error: outcome.error.slice(0, 300),
      scannedAt: null,
      ledger: null,
      status: null,
      oracle: null,
      suppliedUsd: null,
      borrowedUsd: null,
      backstopUsd: null,
      backstopCoverage: null,
      collateral: [],
      counts,
      topFindings: [],
    };
  }
  const r = outcome.report;
  for (const f of r.findings) counts[f.severity] += 1;
  const sorted = [...r.findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  return {
    label: outcome.pool.label,
    pool: r.pool,
    grade: r.grade,
    previousGrade,
    error: null,
    scannedAt: r.generatedAt,
    ledger: r.ledger.sequence,
    status: r.status,
    oracle: r.oracle.address,
    suppliedUsd: r.totals.suppliedUsd,
    borrowedUsd: r.totals.borrowedUsd,
    backstopUsd: r.backstop?.valueUsd ?? null,
    backstopCoverage: r.backstop?.coverage ?? null,
    collateral: r.reserves
      .filter((x) => x.isCollateral)
      .map((x) => (x.name === null ? x.asset : x.name === 'native' ? 'XLM' : x.name.split(':')[0]!)),
    counts,
    topFindings: sorted.slice(0, 3).map(({ severity, code, message }) => ({ severity, code, message })),
  };
}

/** Rows sorted worst grade first (unscanned pools last), then by label. */
export function buildPoolTable(
  outcomes: ScanOutcome[],
  opts: { network: string; now: Date; previous?: PoolSafetyTable | null },
): PoolSafetyTable {
  const previous = opts.previous ?? null;
  const rows = outcomes.map((o) => row(o, previous));
  const rank = (g: ScanGrade | null) => (g === null ? GRADE_ORDER.length : GRADE_ORDER.indexOf(g));
  rows.sort((a, b) => rank(a.grade) - rank(b.grade) || a.label.localeCompare(b.label));
  const generatedAt = opts.now.toISOString();
  const entry: PoolTableHistoryEntry = { generatedAt, grades: Object.fromEntries(rows.map((r) => [r.pool, r.grade])) };
  const older = (previous?.history ?? []).filter((h) => h.generatedAt < generatedAt);
  return {
    schema: POOL_TABLE_SCHEMA,
    schemaVersion: POOL_TABLE_SCHEMA_VERSION,
    generatedAt,
    network: opts.network,
    disclaimer: DISCLAIMER,
    methodology: '/methodology',
    rows,
    history: [entry, ...older].slice(0, HISTORY_WEEKS),
    limitations: LIMITATIONS,
  };
}

/** Accepts a previous table only if it has this schema; anything else starts history afresh. */
export function readPreviousTable(raw: unknown): PoolSafetyTable | null {
  const t = raw as Partial<PoolSafetyTable> | null;
  if (!t || t.schema !== POOL_TABLE_SCHEMA || !Array.isArray(t.rows) || !Array.isArray(t.history)) return null;
  return t as PoolSafetyTable;
}

export function isTableStale(table: Pick<PoolSafetyTable, 'generatedAt'>, now: Date): boolean {
  return now.getTime() - Date.parse(table.generatedAt) > TABLE_STALE_SECS * 1000;
}

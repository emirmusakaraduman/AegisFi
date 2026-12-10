import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HISTORY_WEEKS,
  POOL_TABLE_SCHEMA,
  buildPoolTable,
  isTableStale,
  parsePoolTableConfig,
  readPreviousTable,
  type PoolScanReport,
} from '../src/index.ts';

const scans = JSON.parse(readFileSync(new URL('../examples/blend-mainnet-scan.json', import.meta.url), 'utf8')) as PoolScanReport[];
const [ybx, fixed] = scans as [PoolScanReport, PoolScanReport];
const now = new Date('2026-12-07T00:00:00Z');

describe('pool safety table', () => {
  it('has a row per pool, worst grade first, failed scans last with their error', () => {
    const t = buildPoolTable(
      [
        { pool: { label: 'Broken', id: 'C'.padEnd(56, 'A') }, error: 'rpc timeout' },
        { pool: { label: 'FixedV2', id: fixed.pool }, report: fixed },
        { pool: { label: 'YieldBloxV2', id: ybx.pool }, report: ybx },
      ],
      { network: 'mainnet', now },
    );
    expect(t.schema).toBe(POOL_TABLE_SCHEMA);
    expect(t.rows).toHaveLength(3);
    expect(t.rows.at(-1)).toMatchObject({ label: 'Broken', grade: null, error: 'rpc timeout' });
    const ranks = t.rows.slice(0, 2).map((r) => 'FDCBA'.indexOf(r.grade!));
    expect(ranks[0]).toBeLessThanOrEqual(ranks[1]!);
    const y = t.rows.find((r) => r.label === 'YieldBloxV2')!;
    expect(y.counts.high + y.counts.warning + y.counts.critical + y.counts.info).toBe(ybx.findings.length);
    expect(y.topFindings.length).toBeLessThanOrEqual(3);
    expect(y.topFindings[0]!.severity).toBe(ybx.findings.some((f) => f.severity === 'critical') ? 'critical' : 'high');
    expect(y.collateral).toContain('XLM');
    expect(t.disclaimer).toMatch(/Not investment advice/);
  });

  it('carries last week\'s grade and keeps at most HISTORY_WEEKS entries, newest first', () => {
    let prev = null;
    for (let w = 0; w < HISTORY_WEEKS + 3; w++) {
      const at = new Date(now.getTime() + w * 7 * 86_400_000);
      prev = buildPoolTable([{ pool: { label: 'YieldBloxV2', id: ybx.pool }, report: ybx }], { network: 'mainnet', now: at, previous: prev });
    }
    expect(prev!.history).toHaveLength(HISTORY_WEEKS);
    expect(prev!.history[0]!.generatedAt > prev!.history[1]!.generatedAt).toBe(true);
    expect(prev!.rows[0]!.previousGrade).toBe(ybx.grade);
    expect(readPreviousTable({ schema: 'something-else' })).toBeNull();
    expect(isTableStale(prev!, new Date(Date.parse(prev!.generatedAt) + 9 * 86_400_000))).toBe(true);
    expect(isTableStale(prev!, new Date(Date.parse(prev!.generatedAt) + 7 * 86_400_000))).toBe(false);
  });

  it('checks the pool list', () => {
    const config = JSON.parse(readFileSync(new URL('../config/pool-table.json', import.meta.url), 'utf8'));
    expect(parsePoolTableConfig(config).pools.length).toBeGreaterThan(0);
    expect(() => parsePoolTableConfig({ ...config, pools: [...config.pools, config.pools[0]] })).toThrow(/twice/);
    expect(() => parsePoolTableConfig({ ...config, poolWasmHashes: ['abc'] })).toThrow(/64-hex/);
  });
});

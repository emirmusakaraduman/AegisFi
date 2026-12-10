import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HISTORY_WEEKS, POOL_TABLE_SCHEMA, POOL_TABLE_SCHEMA_VERSION, TABLE_STALE_SECS, parsePoolTableConfig } from '@aegisfi/risk-engine';
import * as lib from '../lib/pool-table.ts';

const POOL_TABLE = lib.POOL_TABLE;

const ROOT = join(__dirname, '..', '..', '..');

describe('pool safety table (apps/web/data/pool-table.json)', () => {
  it('is a table of this schema with the disclaimer and the methodology link', () => {
    expect(POOL_TABLE.schema).toBe(POOL_TABLE_SCHEMA);
    expect(POOL_TABLE.schemaVersion).toBe(POOL_TABLE_SCHEMA_VERSION);
    expect(POOL_TABLE.disclaimer).toMatch(/Not investment advice/);
    expect(POOL_TABLE.methodology).toBe('/methodology');
  });

  it('mirrors the risk engine constants', () => {
    expect(lib.HISTORY_WEEKS).toBe(HISTORY_WEEKS);
    expect(lib.TABLE_STALE_DAYS * 86_400).toBe(TABLE_STALE_SECS);
  });

  it('lists every configured pool once: rerun `pnpm pool-table` after editing the list', () => {
    const config = parsePoolTableConfig(JSON.parse(readFileSync(join(ROOT, 'packages', 'risk-engine', 'config', 'pool-table.json'), 'utf8')));
    expect(POOL_TABLE.rows.map((r) => r.pool).sort()).toEqual(config.pools.map((p) => p.id).sort());
  });

  it('a row has either a grade or the reason it was not scanned', () => {
    for (const r of POOL_TABLE.rows) expect((r.grade === null) !== (r.error === null)).toBe(true);
  });
});

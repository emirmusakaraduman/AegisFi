/**
 * Pool scan on the server: a read-only safety score for an existing Blend v2
 * pool (risk-engine `runPoolScan`, docs/INTERFACES.md §21.6). Nothing is
 * signed; inputs from the browser are re-validated here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InputError, ORACLE_KINDS, type OracleKind } from '@aegisfi/analyzer';
import { BLEND_MAINNET, isContractAddress, loadRiskConfig, runPoolScan, type PoolScanReport } from '@aegisfi/risk-engine';
import { BadRequest } from './analysis.ts';
import { env, repoRoot } from './env.ts';

export interface ScanRequest {
  network: 'mainnet' | 'testnet';
  /** Pool address, or a mainnet pool name from `knownPools()`. */
  pool: string;
  oracleKind: OracleKind | null;
  /** Analyze collateral markets (manipulation costs); slower. */
  markets: boolean;
}

export function parseScanRequest(raw: unknown): ScanRequest {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r['network'] !== 'mainnet' && r['network'] !== 'testnet') throw new BadRequest('network must be mainnet or testnet');
  const pool = typeof r['pool'] === 'string' ? r['pool'].trim() : '';
  const named = r['network'] === 'mainnet' && Object.hasOwn(BLEND_MAINNET.pools, pool);
  if (!named && !isContractAddress(pool)) throw new BadRequest('pool must be a contract address (C…) or a known pool name');
  const kind = r['oracleKind'];
  if (kind !== undefined && kind !== null && kind !== '' && !(ORACLE_KINDS as readonly unknown[]).includes(kind)) throw new BadRequest('unknown oracle kind');
  return { network: r['network'], pool, oracleKind: kind ? (kind as OracleKind) : null, markets: r['markets'] !== false };
}

export async function scanFor(req: ScanRequest): Promise<PoolScanReport> {
  try {
    return await runPoolScan({
      network: req.network,
      pool: req.pool,
      config: loadRiskConfig(),
      oracleKind: req.oracleKind ?? undefined,
      markets: req.markets,
      env: env(),
    });
  } catch (e) {
    if (e instanceof InputError) throw new BadRequest(e.message);
    throw e;
  }
}

/** Named mainnet pools (blend-utils), for the pool picker. */
export function knownPools(): { name: string; id: string }[] {
  return Object.entries(BLEND_MAINNET.pools).map(([name, id]) => ({ name, id }));
}

/** The committed mainnet scan (YieldBloxV2 and FixedV2), for an offline demo. */
export function exampleScans(): PoolScanReport[] {
  const raw = JSON.parse(readFileSync(join(repoRoot(), 'packages', 'risk-engine', 'examples', 'blend-mainnet-scan.json'), 'utf8')) as
    PoolScanReport | PoolScanReport[];
  return Array.isArray(raw) ? raw : [raw];
}

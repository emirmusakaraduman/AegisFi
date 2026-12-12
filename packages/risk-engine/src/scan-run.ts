/**
 * Running a pool scan against the network: read the pool (analyzer
 * `readBlendPool`), analyze each collateral reserve's market, score it
 * (`scanPool`). Shared by the CLI (`scan-cli.ts`) and the web app. Read-only.
 */
import {
  HorizonClient,
  InputError,
  RpcSorobanReader,
  analyzeToken,
  detectOracleKind,
  networkConfig,
  readBlendPool,
  type BlendPoolSnapshot,
  type FetchLike,
  type NetworkName,
  type OracleKind,
} from '@aegisfi/analyzer';
import type { RiskConfig } from './config.ts';
import { scanPool, type PoolScanReport, type ReserveMarket } from './pool-scan.ts';

/**
 * Blend v2 on mainnet, from blend-utils `mainnet.contracts.json` (main,
 * read 2026-12-05). The backstop's reward zone was empty that day, so pools
 * are named here rather than discovered.
 */
export const BLEND_MAINNET = {
  pools: {
    YieldBloxV2: 'CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS',
    FixedV2: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
  } as Record<string, string>,
};

export const isContractAddress = (v: string) => /^C[A-Z2-7]{55}$/.test(v);

/** A pool address, or on mainnet one of the named pools. Throws InputError otherwise. */
export function resolvePool(network: NetworkName, value: string): { id: string; label: string | null } {
  if (isContractAddress(value)) {
    const label = network === 'mainnet' ? (Object.entries(BLEND_MAINNET.pools).find(([, id]) => id === value)?.[0] ?? null) : null;
    return { id: value, label };
  }
  const id = network === 'mainnet' ? BLEND_MAINNET.pools[value] : undefined;
  if (!id) throw new InputError(`Unknown pool "${value}": pass a contract address${network === 'mainnet' ? ` or one of ${Object.keys(BLEND_MAINNET.pools).join(', ')}` : ''}`);
  return { id, label: value };
}

/** Collateral reserves whose markets are analyzed; deep markets and failures are recorded as skipped. */
export async function collateralMarkets(
  snapshot: BlendPoolSnapshot,
  config: RiskConfig,
  network: NetworkName,
  analyze: (asset: string) => Promise<ReserveMarket>,
): Promise<Map<string, ReserveMarket>> {
  const deep = new Set(config.poolScan.deepMarketAssets[network]);
  const out = new Map<string, ReserveMarket>();
  for (const r of snapshot.reserves) {
    if (!(r.config.enabled && r.config.cFactor > 0)) continue;
    if (r.name !== null && deep.has(r.name)) {
      out.set(r.asset, { skipped: `deep market (${r.name === 'native' ? 'XLM' : r.name.split(':')[0]}), not costed`, deep: true });
      continue;
    }
    // One at a time: each analysis makes many Horizon calls.
    out.set(r.asset, await analyze(r.asset));
  }
  return out;
}

export interface RunScanOptions {
  network: NetworkName;
  /** Pool address or mainnet name. */
  pool: string;
  config: RiskConfig;
  /** Backstop to value; default: the one stored in the pool. */
  backstop?: string | undefined;
  oracleKind?: OracleKind | undefined;
  /** Analyze collateral markets (manipulation costs). Default true. */
  markets?: boolean | undefined;
  /** Environment for network URLs (RPC, Horizon). */
  env?: Record<string, string | undefined> | undefined;
  log?: ((line: string) => void) | undefined;
  now?: Date | undefined;
}

export async function runPoolScan(o: RunScanOptions): Promise<PoolScanReport> {
  const pool = resolvePool(o.network, o.pool);
  if (o.backstop !== undefined && !isContractAddress(o.backstop)) throw new InputError('backstop must be a contract address (C...)');
  const net = networkConfig(o.network, o.env);
  const soroban = new RpcSorobanReader(net.rpcUrl, net.passphrase, { retries: 4 });
  const horizon = new HorizonClient(net.horizonUrl);
  o.log?.(`Reading ${pool.label ?? pool.id}…`);
  const snapshot = await readBlendPool(soroban, pool.id, o.backstop, net.passphrase);
  // An oracle kind the caller gave wins; otherwise read it from the chain, and keep the worst-case assumption if it is not recognised.
  let oracleKind: OracleKind | undefined = o.oracleKind;
  if (oracleKind === undefined) {
    const detected = await detectOracleKind(soroban, snapshot.config.oracle);
    if (detected) {
      oracleKind = detected.kind;
      o.log?.(`  oracle kind ${detected.kind}, detected: ${detected.basis}`);
    }
  }
  const markets =
    o.markets === false
      ? new Map<string, ReserveMarket>(snapshot.reserves.filter((r) => r.config.enabled && r.config.cFactor > 0).map((r) => [r.asset, { skipped: 'markets not analyzed' }]))
      : await collateralMarkets(snapshot, o.config, o.network, async (asset) => {
          o.log?.(`  analyzing ${snapshot.reserves.find((r) => r.asset === asset)?.name ?? asset}…`);
          try {
            const card = await analyzeToken(
              { kind: 'contract', contractId: asset },
              { network: net, oracle: snapshot.config.oracle, oracleKind, plannedSetup: { usesAegisAdapter: false } },
              { horizon, soroban, fetch: globalThis.fetch as unknown as FetchLike },
            );
            return { card };
          } catch (e) {
            return { skipped: `analysis failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}` };
          }
        });
  return scanPool(snapshot, o.config, { network: o.network, label: pool.label, markets, oracleKind: oracleKind ?? null, now: o.now });
}

import { Networks } from '@stellar/stellar-sdk';
import type { ClassicAsset } from './asset.ts';
import type { OracleKind } from './risk-card.ts';

export type NetworkName = 'mainnet' | 'testnet';

export interface NetworkConfig {
  name: NetworkName;
  passphrase: string;
  horizonUrl: string;
  /** Soroban RPC, used for contract inspection and oracle simulation. */
  rpcUrl: string;
  /** Asset priced at exactly 1 USD (an assumption, listed in every card). */
  usdAsset: ClassicAsset;
  /** Default quote assets the token is measured against on SDEX and classic AMMs. */
  quoteAssets: ClassicAsset[];
  /** SEP-40 oracle probed for a price by default, or null to skip. */
  defaultOracle: string | null;
  /** Oracles whose price source is known (see `OracleKind`). */
  knownOracles: Record<string, OracleKind>;
  /** Soroswap factory (soroswap/core `public/<network>.contracts.json`), or null to skip. */
  soroswapFactory: string | null;
  /** Aquarius AMM router (aquarius-sdk `javascript/src/networks.ts`), or null to skip. */
  aquariusRouter: string | null;
}

/** soroswap/core 6eade008 `public/mainnet.contracts.json` / `testnet.contracts.json`. */
export const SOROSWAP_FACTORY_MAINNET = 'CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2';
export const SOROSWAP_FACTORY_TESTNET = 'CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY';

/**
 * Aquarius AMM routers: AquariusDeFi/aquarius-sdk `c509e8b4`
 * `javascript/src/networks.ts`; both answered `get_pools` live on 2026-12-05.
 */
export const AQUARIUS_ROUTER_MAINNET = 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';
export const AQUARIUS_ROUTER_TESTNET = 'CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD';

/** Circle USDC on mainnet. Its SAC (CCW67TSZ...) is the base asset of Reflector's DEX feed. */
export const MAINNET_USDC: ClassicAsset = {
  kind: 'credit',
  code: 'USDC',
  issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
};

/** Circle USDC on testnet. */
export const TESTNET_USDC: ClassicAsset = {
  kind: 'credit',
  code: 'USDC',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};

/**
 * Reflector Pulse oracle for Stellar DEX assets on mainnet.
 * Verified 2026-12-04: base = Stellar(USDC SAC), decimals 14, resolution 300 s, quotes USTRY.
 */
export const REFLECTOR_DEX_MAINNET = 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M';

export function networkConfig(name: NetworkName, env: Record<string, string | undefined> = process.env): NetworkConfig {
  if (name === 'mainnet') {
    return {
      name,
      passphrase: Networks.PUBLIC,
      horizonUrl: env['HORIZON_URL_MAINNET'] ?? 'https://horizon.stellar.org',
      rpcUrl: env['RPC_URL_MAINNET'] ?? 'https://mainnet.sorobanrpc.com',
      usdAsset: MAINNET_USDC,
      quoteAssets: [MAINNET_USDC, { kind: 'native' }],
      defaultOracle: REFLECTOR_DEX_MAINNET,
      knownOracles: { [REFLECTOR_DEX_MAINNET]: 'dex' },
      soroswapFactory: env['SOROSWAP_FACTORY_MAINNET'] ?? SOROSWAP_FACTORY_MAINNET,
      aquariusRouter: env['AQUARIUS_ROUTER_MAINNET'] ?? AQUARIUS_ROUTER_MAINNET,
    };
  }
  return {
    name,
    passphrase: Networks.TESTNET,
    horizonUrl: env['HORIZON_URL'] ?? 'https://horizon-testnet.stellar.org',
    rpcUrl: env['RPC_URL'] ?? 'https://soroban-testnet.stellar.org',
    usdAsset: TESTNET_USDC,
    quoteAssets: [TESTNET_USDC, { kind: 'native' }],
    // On testnet the price source is our own mock oracle (Phase 2/4); pass it with --oracle.
    defaultOracle: null,
    // The mock oracle's prices are written by our admin key.
    knownOracles: env['MOCK_ORACLE_ID'] ? { [env['MOCK_ORACLE_ID']]: 'admin' } : {},
    soroswapFactory: env['SOROSWAP_FACTORY'] ?? SOROSWAP_FACTORY_TESTNET,
    aquariusRouter: env['AQUARIUS_ROUTER'] ?? AQUARIUS_ROUTER_TESTNET,
  };
}

/**
 * Thresholds for the liquidation-suitability warnings. Starting values only:
 * they are calibrated in Phase 3 (risk engine) against position sizes.
 */
export interface AnalyzerThresholds {
  /** Bands below the reference price used to measure bid depth (what a liquidator can sell into). */
  bidDepthBandsPct: number[];
  /** Bands above the reference price used to measure ask depth (what it costs to push the price up). */
  askDepthBandsPct: number[];
  /** Band used for the liquidation depth check. Must be one of `bidDepthBandsPct`. */
  liquidationBandPct: number;
  /** Minimum USD bid depth within `liquidationBandPct` before a THIN_DEPTH warning. */
  minLiquidationDepthUsd: number;
  maxSpreadPct: number;
  minVolume7dUsd: number;
  /** Oracle price older than this triggers ORACLE_STALE. Blend itself rejects prices older than 24 h. */
  maxOracleAgeSecs: number;
  /** Oracle timestamp more than this ahead of the ledger: ORACLE_TIMESTAMP_IN_FUTURE. */
  maxOracleFutureSecs: number;
  /** Oracle vs SDEX mid deviation above this triggers ORACLE_MARKET_DEVIATION. */
  maxOracleMarketDeviationPct: number;
  /** Fewer hourly returns than this on the USD pair: no volatility estimate (null). */
  minVolatilityReturns: number;
  /** Scan holders only up to this many trustlines (200 per Horizon page). */
  maxHolderScanAccounts: number;
  /** One classic account holding more than this share of the supply: HOLDER_CONCENTRATION. */
  maxTopHolderShare: number;
  /** Contracts holding more than this share: SUPPLY_IN_CONTRACTS (info). */
  contractShareInfo: number;
}

export const DEFAULT_THRESHOLDS: AnalyzerThresholds = {
  bidDepthBandsPct: [1, 2, 5, 10, 25],
  // 100% = 2x, 900% = 10x: the size of the YieldBlox move
  askDepthBandsPct: [1, 2, 5, 10, 100, 900],
  liquidationBandPct: 5,
  minLiquidationDepthUsd: 25_000,
  maxSpreadPct: 2,
  minVolume7dUsd: 50_000,
  maxOracleAgeSecs: 3_600,
  maxOracleFutureSecs: 60,
  maxOracleMarketDeviationPct: 5,
  minVolatilityReturns: 24,
  maxHolderScanAccounts: 2_000,
  maxTopHolderShare: 0.5,
  contractShareInfo: 0.05,
};

/** Asset class is a manual input: nothing on-chain says what backs a token. */
export const ASSET_CLASSES = [
  'tokenized_treasury',
  'money_market_fund',
  'corporate_bond',
  'real_estate',
  'commodity',
  'equity',
  'stablecoin',
  'other',
  'unspecified',
] as const;

export type AssetClass = (typeof ASSET_CLASSES)[number];

export function isAssetClass(value: string): value is AssetClass {
  return (ASSET_CLASSES as readonly string[]).includes(value);
}

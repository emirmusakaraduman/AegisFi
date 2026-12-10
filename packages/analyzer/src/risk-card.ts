import type { AmmPoolView } from './amm.ts';
import type { AssetClass, NetworkName } from './config.ts';
import type { Level, OrderBookSummary } from './orderbook.ts';
import type { Sep1Section } from './sep1.ts';
import type { OracleQuote } from './soroban.ts';
import type { VolatilityEstimate } from './volatility.ts';
import type { HourlyBar, VolumeSummary } from './volume.ts';

/**
 * 1.1.0 (Phase 3): adds `pairs[].levels`, `pairs[].hourly` and
 * `markets.summary.volatility`, which the risk engine needs. Additive only.
 * 1.2.0 (audit fixes): adds `priceSource.kind` / `kindSource`. Additive only.
 * 1.3.0 (audit fixes): adds `issuer.control`, `sep1`, `supply.totalOutstanding`,
 * `supply.contractShare`, `supply.concentration` and `amm.pools[].protocol`
 * (Soroswap pools join the classic ones); `totalShares` / `trustlines` may be null.
 * 1.4.0: `amm.pools[].protocol` may be `aquarius` (Aquarius constant-product
 * pools) and `markets.summary.volatility` gains `sampleQuality` fields. Additive only.
 * 1.5.0: `assetClass.source` may be `stellar_toml` (no class given: suggested
 * from the issuer's SEP-1 anchor asset, with `basis`). Additive only.
 */
export const RISK_CARD_SCHEMA_VERSION = '1.5.0';

/**
 * What the oracle's price is made from (1.2.0):
 * - `dex`: trades on Stellar's own markets (Reflector's DEX feed). Thin RWA
 *   markets make it cheap to move; it cannot be the reference price (YieldBlox).
 * - `aggregated`: several off-chain venues or an FX/CEX feed.
 * - `admin`: written by a known admin key (the testnet mock oracle).
 * - `unknown`: not known and not declared.
 */
export const ORACLE_KINDS = ['dex', 'aggregated', 'admin', 'unknown'] as const;
export type OracleKind = (typeof ORACLE_KINDS)[number];

export function isOracleKind(v: string): v is OracleKind {
  return (ORACLE_KINDS as readonly string[]).includes(v);
}

/**
 * - `classic_sac`: classic asset whose Stellar Asset Contract is deployed (what Blend needs).
 * - `classic_without_sac`: classic asset, SAC not deployed yet (anyone can deploy it).
 * - `soroban_custom`: a custom Soroban token contract (not a SAC).
 */
export type TokenType = 'classic_sac' | 'classic_without_sac' | 'soroban_custom';

export interface SacSection {
  derivedAddress: string;
  deployed: boolean;
  /** For contract input: does the input equal the address derived from code + issuer? */
  matchesInput: boolean | null;
  /** Holder of SAC `mint`, `set_authorized`, `clawback`, `set_admin`. Null if unknown. */
  admin: string | null;
  adminIsIssuer: boolean | null;
  adminIsContract: boolean | null;
  /**
   * When the admin is an account other than the issuer (1.5.0, additive):
   * fewest of its keys that reach its medium threshold (SAC admin calls need
   * medium). Null if unknown, not an account, or the issuer itself.
   */
  adminKeysForMedium?: number | null;
}

export interface TokenSection {
  type: TokenType;
  asset: string | null;
  code: string | null;
  issuer: string | null;
  /** SAC address (deployed or derived) or the custom contract's address. */
  contractId: string | null;
  sac: SacSection | null;
  wasmHash: string | null;
  decimals: number | null;
  name: string | null;
  symbol: string | null;
  /** Other issuers using the same asset code (possible impersonation). */
  sameCodeOtherIssuers: number | null;
  /** True if this issuer has the most authorized holders among assets with this code. */
  largestIssuerForCode: boolean | null;
}

export interface IssuerSection {
  accountId: string;
  homeDomain: string | null;
  flags: {
    authRequired: boolean;
    authRevocable: boolean;
    authClawbackEnabled: boolean;
    authImmutable: boolean;
  };
  /** What the issuer can do to any holder, including a Blend pool contract. */
  powers: {
    requiresAuthorization: boolean;
    canFreeze: boolean;
    canClawback: boolean;
    flagsLocked: boolean;
  };
  masterKeyWeight: number | null;
  signerCount: number;
  thresholds: { low: number; medium: number; high: number };
  /**
   * Fewest signer keys whose weights reach each threshold (1.3.0); null = no
   * set of keys can, so operations at that level are impossible. stellar-core
   * (56c259d2): AllowTrust / SetTrustLineFlags (freeze) are LOW; Payment (mint),
   * Clawback and SetOptions flag changes are MEDIUM; SetOptions on signers,
   * weights or thresholds is HIGH. Soroban `require_auth` (SAC set_authorized /
   * clawback on a contract's balance) checks MEDIUM.
   */
  control: { keysForLow: number | null; keysForMedium: number | null; keysForHigh: number | null };
}

export interface HolderConcentration {
  /** Accounts read from Horizon `/accounts?asset=` (contracts are not listed there). */
  scannedAccounts: number;
  /** Every trustline was read. */
  complete: boolean;
  /** Largest classic holders, share of `totalOutstanding`. */
  topHolders: { account: string; balance: number; share: number }[];
  top1Share: number;
  top10Share: number;
}

export interface SupplySection {
  /** Balances held by accounts with authorized trustlines. */
  circulating: number;
  holders: { authorized: number; authorizedToMaintainLiabilities: number; unauthorized: number };
  inLiquidityPools: number;
  inContracts: number;
  inClaimableBalances: number;
  liquidityPoolCount: number;
  contractCount: number;
  /** Every unit issued: all trustline balances + pools + contracts + claimable balances (1.3.0). */
  totalOutstanding: number;
  /** Share of `totalOutstanding` held by Soroban contracts (Blend pools, vaults, AMMs). */
  contractShare: number | null;
  /** Null when there are too many holders to scan. */
  concentration: HolderConcentration | null;
}

export interface PairMarket {
  /** Counter asset of the pair, token is always the base. */
  quote: string;
  quoteUsd: number | null;
  orderBook: OrderBookSummary;
  /** Raw book (price in quote per token, amount in tokens), best first. Up to 200 levels per side. */
  levels: { bids: Level[]; asks: Level[] };
  volume7d: VolumeSummary;
  /** Hourly trade aggregations over `markets.window`, oldest first. */
  hourly: HourlyBar[];
}

export interface AmmPoolCardView extends AmmPoolView {
  counterUsd: number | null;
  tvlUsd: number | null;
}

export interface UsdBand {
  bandPct: number;
  sdexUsd: number;
  ammUsd: number;
  totalUsd: number;
  /** True if an order book was truncated before this band's edge. */
  lowerBound: boolean;
}

export interface MarketsSection {
  window: { startMs: number; endMs: number; resolutionMs: number };
  pairs: PairMarket[];
  amm: {
    totalPools: number;
    shownPools: number;
    /** Sorted by USD TVL (unknown last). */
    pools: AmmPoolCardView[];
  };
  summary: {
    midPriceUsd: number | null;
    /** Which market the mid came from, e.g. `sdex:USDC:GA5Z...` or `amm:<pool id>`. */
    midPriceSource: string | null;
    bestBidUsd: number | null;
    bestAskUsd: number | null;
    spreadPct: number | null;
    /** What a liquidator could sell, SDEX bids + classic AMMs, per band below the price. */
    bidDepthUsd: UsdBand[];
    /** What it costs to push the price up, SDEX asks + classic AMMs, per band above the price. */
    askDepthUsd: UsdBand[];
    volume7dUsd: number;
    volume7dToken: number;
    /** Realized volatility of the USD pair, or null if it traded too rarely. */
    volatility: VolatilityEstimate | null;
    tradeCount7d: number;
    ammTvlUsd: number;
  };
}

export interface PriceSourceSection {
  oracle: string | null;
  /** What the oracle's price is made from (1.2.0). */
  kind: OracleKind;
  /** `known`: from the network's list of oracles; `declared`: --oracle-kind; `none`: no oracle. */
  kindSource: 'known' | 'declared' | 'none';
  checked: boolean;
  error: string | null;
  quote: OracleQuote | null;
  priceUsd: number | null;
  ageSecs: number | null;
  deviationFromMarketPct: number | null;
  referenceNavUsd: number | null;
}

/** Manual inputs describing the planned Blend setup. `null` = not declared yet. */
export interface PlannedSetup {
  usesAegisAdapter: boolean | null;
  liquidatorAuthorizationPlanned: boolean | null;
  customContractReviewed: boolean | null;
  referenceNavUsd: number | null;
}

export type Severity = 'info' | 'warning' | 'blocking';

export interface Finding {
  code: string;
  severity: Severity;
  message: string;
}

export interface LiquidationAssessment {
  /** `blocked`: liquidations cannot work as things stand. `warning`: they can, with stated risks. */
  level: 'ok' | 'warning' | 'blocked';
  findings: Finding[];
}

export type RedLineId =
  | 'CLAWBACK_WITHOUT_ADAPTER'
  | 'NO_PRICE_SOURCE_OR_NAV'
  | 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH'
  | 'UNREVIEWED_CUSTOM_CONTRACT';

export interface RedLine {
  id: RedLineId;
  status: 'triggered' | 'clear' | 'needs_input';
  rule: string;
  detail: string;
}

export interface Verdict {
  /**
   * - `NOT_ELIGIBLE`: a red line is triggered or liquidations are blocked: this token cannot be collateral.
   * - `NEEDS_INPUT`: no red line triggered, but some depend on undeclared planned-setup inputs.
   * - `ELIGIBLE_WITH_CONDITIONS`: no red line; parameters still come from the risk engine.
   */
  status: 'NOT_ELIGIBLE' | 'NEEDS_INPUT' | 'ELIGIBLE_WITH_CONDITIONS';
  summary: string;
  reasons: string[];
}

export interface RiskCard {
  schemaVersion: typeof RISK_CARD_SCHEMA_VERSION;
  generatedAt: string;
  network: NetworkName;
  input: string;
  token: TokenSection;
  issuer: IssuerSection | null;
  supply: SupplySection | null;
  /** The issuer's stellar.toml (1.3.0); null for custom Soroban tokens. */
  sep1: Sep1Section | null;
  /** `stellar_toml` (1.5.0): suggested from the issuer's SEP-1 entry; the user confirms it. */
  assetClass: { value: AssetClass; source: 'manual' | 'default' | 'stellar_toml'; basis?: string };
  plannedSetup: PlannedSetup;
  markets: MarketsSection;
  priceSource: PriceSourceSection;
  liquidation: LiquidationAssessment;
  redLines: RedLine[];
  /** Findings that are not about liquidation: SAC admin, look-alike codes, oracle deviation. */
  warnings: Finding[];
  verdict: Verdict;
  assumptions: string[];
  limitations: string[];
  sources: { horizon: string; rpc: string | null; oracle: string | null };
}

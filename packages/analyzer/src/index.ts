/**
 * @aegisfi/analyzer — token and issuer analysis for RWA collateral in Blend v2.
 *
 * Reads Horizon (issuer flags, asset stats, SDEX order books, classic AMMs,
 * trade aggregations) and Soroban RPC (SAC vs custom contract, SAC admin,
 * SEP-40 oracle price) and produces a risk card JSON. Read-only.
 */
export { applyPlannedSetup, analyzeToken, type AnalyzeOptions, type AnalyzerDeps } from './analyze.ts';
export {
  InputError,
  assetToString,
  deriveSacAddress,
  parseClassicAsset,
  parseInput,
  type AnalyzerInput,
  type ClassicAsset,
  type CreditAsset,
} from './asset.ts';
export { SOROSWAP_FEE_BP, ammDepth, aquariusPoolView, poolView, soroswapPoolView, type AmmDepth, type AmmPoolView } from './amm.ts';
export { BLEND_MAX_PRICE_AGE_SECS, decideVerdict, evaluateLiquidation, evaluateRedLines, evaluateWarnings } from './checks.ts';
export {
  ASSET_CLASSES,
  DEFAULT_THRESHOLDS,
  MAINNET_USDC,
  REFLECTOR_DEX_MAINNET,
  TESTNET_USDC,
  networkConfig,
  type AnalyzerThresholds,
  type AssetClass,
  type NetworkConfig,
  type NetworkName,
} from './config.ts';
export { HorizonClient, HorizonError, fetchWithRetry, type FetchLike, type HttpOptions } from './horizon.ts';
export { suggestAssetClass, type AssetClassSuggestion } from './asset-class.ts';
export { checkSep1, isNonPublicAddress, systemResolveHost, type ResolveHost, publicHomeDomain, readSep1, type Sep1Currency, type Sep1Section } from './sep1.ts';
export {
  normalizeOrderBook,
  simulateMarketSell,
  summarizeOrderBook,
  type Level,
  type NormalizedBook,
  type OrderBookSummary,
} from './orderbook.ts';
export * from './risk-card.ts';
export { RpcSorobanReader, SimulationError, aquariusPoolAddresses, parseInstanceJson, sortContractIds, type AquariusPool, type ContractInstance, type OracleQuote, type SorobanReader, type SoroswapPair } from './soroban.ts';
export { VOLATILITY_METHOD, estimateVolatility, type VolatilityEstimate } from './volatility.ts';
export { hourlyBars, summarizeVolume, type HourlyBar, type VolumeSummary } from './volume.ts';
export {
  BLEND_RATE_SCALAR,
  BLEND_STATUS_NAMES,
  parseBackstopData,
  parseReserveConfig,
  poolBackstopAddress,
  readBlendPool,
  verifiedSacName,
  reserveTotals,
  type BlendBackstopSnapshot,
  type BlendPoolSnapshot,
  type BlendPrice,
  type BlendReserveConfig,
  type BlendReserveSnapshot,
  type ContractViewer,
} from './blend.ts';
export { detectOracleKind, type DetectedOracle } from './oracle-kind.ts';

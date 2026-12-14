import { ammDepth, aquariusPoolView, poolView, soroswapPoolView, type AmmPoolView } from './amm.ts';
import {
  InputError,
  assetToString,
  deriveSacAddress,
  sameAsset,
  type AnalyzerInput,
  type ClassicAsset,
  type CreditAsset,
} from './asset.ts';
import { decideVerdict, evaluateLiquidation, evaluateRedLines, evaluateWarnings, type CheckFacts } from './checks.ts';
import { DEFAULT_THRESHOLDS, type AnalyzerThresholds, type AssetClass, type NetworkConfig } from './config.ts';
import { HORIZON_MAX_LIMIT, ONE_HOUR_MS, type FetchLike, type HorizonAccount, type HorizonAssetRecord, type HorizonClient } from './horizon.ts';
import { normalizeOrderBook, summarizeOrderBook } from './orderbook.ts';
import {
  RISK_CARD_SCHEMA_VERSION,
  type AmmPoolCardView,
  type Finding,
  type HolderConcentration,
  type IssuerSection,
  type MarketsSection,
  type PairMarket,
  type OracleKind,
  type PlannedSetup,
  type PriceSourceSection,
  type RiskCard,
  type SupplySection,
  type TokenSection,
  type UsdBand,
} from './risk-card.ts';
import { checkSep1, type ResolveHost, type Sep1Section } from './sep1.ts';
import { suggestAssetClass } from './asset-class.ts';
import type { ContractInstance, SorobanReader } from './soroban.ts';
import { estimateVolatility } from './volatility.ts';
import { hourlyBars, summarizeVolume } from './volume.ts';

/** Parallel pairs per analysis; each pair makes two Horizon calls. */
const PAIR_CONCURRENCY = 2;

/** `Promise.all(items.map(fn))` with at most `limit` calls running; results keep the input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

const SEVEN_DAYS_MS = 7 * 24 * ONE_HOUR_MS;

export interface AnalyzeOptions {
  network: NetworkConfig;
  /** Original user input, echoed in the card. */
  rawInput?: string | undefined;
  assetClass?: AssetClass | undefined;
  plannedSetup?: Partial<PlannedSetup> | undefined;
  /** SEP-40 oracle to probe. `undefined` = network default, `null` = skip. */
  oracle?: string | null | undefined;
  /** What the oracle's price is made from, if it is not in the network's known list. */
  oracleKind?: OracleKind | undefined;
  quoteAssets?: ClassicAsset[] | undefined;
  thresholds?: Partial<AnalyzerThresholds> | undefined;
  now?: Date | undefined;
  /** How many AMM pools to list in the card (all are counted). */
  maxAmmPoolsShown?: number | undefined;
}

export interface AnalyzerDeps {
  horizon: HorizonClient;
  /** Needed for contract input, SAC admin, oracle and Soroswap checks. Null = skip those (and say so). */
  soroban: SorobanReader | null;
  /** Used for the issuer's stellar.toml (SEP-1). Absent or null = skip it (and say so). */
  fetch?: FetchLike | null;
  /** DNS check for the stellar.toml host (non-public addresses refused). Absent = no check. */
  resolveHost?: ResolveHost | null;
}

/** SAC balances of classic assets always have 7 decimals. */
const SAC_DECIMALS = 7;

const BASE_ASSUMPTIONS = [
  'USDC is priced at exactly 1 USD; XLM and other quotes are converted at their SDEX mid against USDC.',
  'Depth bands are measured from each pair\'s own mid price (or best price if one side is empty).',
  'AMM depth uses constant-product math without fees, which slightly understates the real cost.',
  'Volatility is realized volatility of the USD pair from hourly VWAP over the 7-day window; bid-ask bounce can inflate it.',
  'Asset class and planned setup are manual inputs, not on-chain facts.',
];

const BASE_LIMITATIONS = [
  'Of the Soroban AMMs, Soroswap pairs and Aquarius constant-product pools are measured; Aquarius stable and concentrated pools, Phoenix and others are not.',
  'Holder concentration sees classic trustlines only; balances inside Soroban contracts (Blend pools, vaults) are counted in total but not attributed.',
  'SDEX order books are read up to 200 price levels per side; bands beyond that are marked lowerBound.',
  '7-day volume covers full UTC hours only (Horizon rounds the window to the 1-hour resolution) and only pairs against the configured quote assets.',
  'Volume, volatility and depth are taken as reported: wash trades (one party on both sides) are not filtered, so a thin market can look deeper and calmer than it is.',
  'Analysis only: nothing is deployed or signed.',
];

function normalizeSetup(p: Partial<PlannedSetup> | undefined): PlannedSetup {
  return {
    usesAegisAdapter: p?.usesAegisAdapter ?? null,
    liquidatorAuthorizationPlanned: p?.liquidatorAuthorizationPlanned ?? null,
    customContractReviewed: p?.customContractReviewed ?? null,
    referenceNavUsd: p?.referenceNavUsd ?? null,
  };
}

/** Manual class first; else a suggestion from the issuer's stellar.toml (1.5.0); else unspecified. */
function assetClassOf(manual: AssetClass | undefined, sep1: Sep1Section | null): RiskCard['assetClass'] {
  if (manual) return { value: manual, source: 'manual' };
  const s = suggestAssetClass(sep1);
  return s ? { value: s.value, source: 'stellar_toml', basis: s.basis } : { value: 'unspecified', source: 'default' };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function analyzeToken(input: AnalyzerInput, opts: AnalyzeOptions, deps: AnalyzerDeps): Promise<RiskCard> {
  const net = opts.network;
  const now = opts.now ?? new Date();
  const thresholds: AnalyzerThresholds = { ...DEFAULT_THRESHOLDS, ...opts.thresholds };
  const setup = normalizeSetup(opts.plannedSetup);
  const assumptions = [...BASE_ASSUMPTIONS];
  const limitations = [...BASE_LIMITATIONS];
  const extraWarnings: Finding[] = [];
  if (!deps.soroban) limitations.push('No Soroban RPC: SAC admin, contract inspection and oracle checks were skipped.');

  // 1. Resolve what the token is ------------------------------------------------
  let classic: CreditAsset | null = null;
  let instance: ContractInstance | null = null;
  let inputContract: string | null = null;
  if (input.kind === 'contract') {
    if (!deps.soroban) throw new InputError('Contract-address input needs a Soroban RPC endpoint');
    inputContract = input.contractId;
    instance = await deps.soroban.getContractInstance(input.contractId);
    if (!instance) throw new InputError(`No contract ${input.contractId} on ${net.name}`);
    if (instance.executable === 'stellar_asset') {
      if (!instance.asset) throw new InputError(`Could not read the asset wrapped by SAC ${input.contractId}`);
      if (instance.asset.kind === 'native') throw new InputError('This is the native XLM SAC; XLM is not an RWA');
      classic = instance.asset;
    }
  } else {
    classic = input.asset;
  }

  const oracleId = opts.oracle === undefined ? net.defaultOracle : opts.oracle;
  const usdSac = deriveSacAddress(net.usdAsset, net.passphrase);

  // 2a. Custom Soroban token ----------------------------------------------------
  if (classic === null) {
    if (instance?.executable !== 'wasm' || inputContract === null || !deps.soroban) {
      throw new InputError('Unexpected contract state');
    }
    let metadata = instance.metadata;
    if (metadata.decimals === null || metadata.name === null || metadata.symbol === null) {
      const sim = await deps.soroban.readTokenMetadata(inputContract);
      metadata = {
        decimals: metadata.decimals ?? sim.decimals,
        name: metadata.name ?? sim.name,
        symbol: metadata.symbol ?? sim.symbol,
      };
    }
    const token: TokenSection = {
      type: 'soroban_custom',
      asset: null,
      code: null,
      issuer: null,
      contractId: inputContract,
      sac: null,
      wasmHash: instance.wasmHash,
      decimals: metadata.decimals,
      name: metadata.name,
      symbol: metadata.symbol,
      sameCodeOtherIssuers: null,
      largestIssuerForCode: null,
    };
    const quotes = opts.quoteAssets ?? net.quoteAssets;
    let markets = emptyMarkets(now, thresholds);
    if (metadata.decimals !== null) {
      const sorobanPools = await sorobanAmmPools(deps.soroban, net, inputContract, metadata.decimals, quotes, extraWarnings, limitations);
      if (sorobanPools.length > 0) {
        const quoteUsd = await resolveQuoteUsd(deps.horizon, quotes, net.usdAsset);
        markets = marketsSection([], priceAmmPools(sorobanPools, quoteUsd), markets.window, thresholds, opts.maxAmmPoolsShown ?? 10, net.usdAsset);
      }
    }
    const priceSource = await probeOracle(deps.soroban, oracleId, inputContract, markets.summary.midPriceUsd, usdSac, now, setup, oracleKindOf(oracleId, net, opts.oracleKind));
    return buildCard({ opts, input, net, now, thresholds, setup, token, issuer: null, supply: null, sep1: null, markets, priceSource, extraWarnings, assumptions, limitations, oracleId, rpcUrl: deps.soroban ? net.rpcUrl : null });
  }

  // 2b. Classic asset (with or without SAC) --------------------------------------
  const credit: CreditAsset = classic;
  const tokenStr = assetToString(credit);
  const derivedSac = deriveSacAddress(credit, net.passphrase);

  const [account, assetRecord, sameCode] = await Promise.all([
    deps.horizon.getAccount(credit.issuer),
    deps.horizon.getAsset(credit.code, credit.issuer),
    deps.horizon.listAssetsByCode(credit.code),
  ]);
  if (!assetRecord) throw new InputError(`Horizon has no asset ${tokenStr} on ${net.name}`);

  const sacDeployed = Boolean(assetRecord.contract_id) || instance?.executable === 'stellar_asset';
  if (!instance && sacDeployed && deps.soroban) {
    try {
      instance = await deps.soroban.getContractInstance(derivedSac);
    } catch (e) {
      extraWarnings.push({ code: 'SAC_READ_FAILED', severity: 'info', message: `Could not read SAC instance: ${errorMessage(e)}` });
    }
  }
  const sacAdmin = instance?.executable === 'stellar_asset' ? instance.admin : null;
  // A separate admin account controls freezes and clawbacks of pool balances: read its keys too.
  let adminKeysForMedium: number | null = null;
  if (sacAdmin !== null && sacAdmin.startsWith('G') && sacAdmin !== credit.issuer) {
    try {
      const admin = await deps.horizon.getAccount(sacAdmin);
      adminKeysForMedium = keysToReach(admin.signers.map((s) => s.weight), admin.thresholds.med_threshold);
    } catch (e) {
      extraWarnings.push({ code: 'SAC_ADMIN_READ_FAILED', severity: 'warning', message: `Could not read the SAC admin account ${sacAdmin}: ${errorMessage(e)}` });
    }
  }
  const sacMeta = instance?.executable === 'stellar_asset' ? instance.metadata : null;

  const others = sameCode.filter((a) => a.asset_issuer !== credit.issuer);
  const maxOtherHolders = Math.max(0, ...others.map((a) => a.accounts.authorized));

  const token: TokenSection = {
    type: sacDeployed ? 'classic_sac' : 'classic_without_sac',
    asset: tokenStr,
    code: credit.code,
    issuer: credit.issuer,
    contractId: derivedSac,
    sac: {
      derivedAddress: derivedSac,
      deployed: sacDeployed,
      matchesInput: inputContract === null ? null : inputContract === derivedSac,
      admin: sacAdmin,
      adminIsIssuer: sacAdmin === null ? null : sacAdmin === credit.issuer,
      adminIsContract: sacAdmin === null ? null : sacAdmin.startsWith('C'),
      adminKeysForMedium,
    },
    wasmHash: null,
    decimals: sacMeta?.decimals ?? 7,
    name: sacMeta?.name ?? tokenStr,
    symbol: sacMeta?.symbol ?? credit.code,
    sameCodeOtherIssuers: others.length,
    largestIssuerForCode: others.length === 0 ? true : assetRecord.accounts.authorized >= maxOtherHolders,
  };

  const issuer = issuerSection(account);
  const [concentration, sep1] = await Promise.all([
    holderConcentration(deps.horizon, credit, assetRecord, thresholds, limitations),
    deps.fetch === undefined || deps.fetch === null
      ? Promise.resolve<Sep1Section>({ ...emptySep1, status: 'skipped', homeDomain: account.home_domain ?? null })
      : checkSep1(deps.fetch, account.home_domain ?? null, credit.code, credit.issuer, undefined, deps.resolveHost ?? null),
  ]);
  if (sep1.status === 'skipped') limitations.push("The issuer's stellar.toml (SEP-1) was not read.");
  const supply = supplySection(assetRecord, concentration);

  // 3. Markets -------------------------------------------------------------------
  const quotes = (opts.quoteAssets ?? net.quoteAssets).filter((q) => !sameAsset(q, credit));
  const quoteUsd = await resolveQuoteUsd(deps.horizon, quotes, net.usdAsset);
  const window = { startMs: now.getTime() - SEVEN_DAYS_MS, endMs: now.getTime(), resolutionMs: ONE_HOUR_MS };

  // Two pairs at a time (four Horizon calls): all of them at once makes Horizon answer 429.
  const pairs: PairMarket[] = await mapLimit(
    quotes,
    PAIR_CONCURRENCY,
    async (q): Promise<PairMarket> => {
      const [book, aggs] = await Promise.all([
        deps.horizon.getOrderBook(credit, q),
        deps.horizon.getTradeAggregations({
          base: credit,
          counter: q,
          startTimeMs: window.startMs,
          endTimeMs: window.endMs,
          resolutionMs: window.resolutionMs,
        }),
      ]);
      const normalized = normalizeOrderBook(book, HORIZON_MAX_LIMIT);
      return {
        quote: assetToString(q),
        quoteUsd: quoteUsd.get(assetToString(q)) ?? null,
        orderBook: summarizeOrderBook(normalized, thresholds.bidDepthBandsPct, thresholds.askDepthBandsPct),
        levels: { bids: normalized.bids, asks: normalized.asks },
        volume7d: summarizeVolume(aggs),
        hourly: hourlyBars(aggs),
      };
    },
  );

  const [rawPools, sorobanPools] = await Promise.all([
    deps.horizon.listLiquidityPools(credit),
    sacDeployed ? sorobanAmmPools(deps.soroban, net, derivedSac, SAC_DECIMALS, quotes, extraWarnings, limitations) : Promise.resolve([]),
  ]);
  const classicPools = rawPools.map((p) => poolView(p, tokenStr)).filter((p): p is AmmPoolView => p !== null);
  const pools = priceAmmPools([...classicPools, ...sorobanPools], quoteUsd);

  const markets = marketsSection(pairs, pools, window, thresholds, opts.maxAmmPoolsShown ?? 10, net.usdAsset);
  if (markets.summary.volatility === null) {
    limitations.push(
      `No volatility estimate: the USD pair has fewer than ${thresholds.minVolatilityReturns} hourly returns in the window.`,
    );
  }

  // 4. Price source --------------------------------------------------------------
  const priceSource = await probeOracle(
    deps.soroban,
    oracleId,
    derivedSac,
    markets.summary.midPriceUsd,
    usdSac,
    now,
    setup,
    oracleKindOf(oracleId, net, opts.oracleKind),
  );

  return buildCard({ opts, input, net, now, thresholds, setup, token, issuer, supply, sep1, markets, priceSource, extraWarnings, assumptions, limitations, oracleId, rpcUrl: deps.soroban ? net.rpcUrl : null });
}

// ---------------------------------------------------------------------------

function issuerSection(a: HorizonAccount): IssuerSection {
  const master = a.signers.find((s) => s.key === a.account_id);
  return {
    accountId: a.account_id,
    homeDomain: a.home_domain ?? null,
    flags: {
      authRequired: a.flags.auth_required,
      authRevocable: a.flags.auth_revocable,
      authClawbackEnabled: a.flags.auth_clawback_enabled,
      authImmutable: a.flags.auth_immutable,
    },
    powers: {
      requiresAuthorization: a.flags.auth_required,
      canFreeze: a.flags.auth_revocable,
      canClawback: a.flags.auth_clawback_enabled,
      flagsLocked: a.flags.auth_immutable,
    },
    masterKeyWeight: master?.weight ?? null,
    signerCount: a.signers.filter((s) => s.weight > 0).length,
    thresholds: {
      low: a.thresholds.low_threshold,
      medium: a.thresholds.med_threshold,
      high: a.thresholds.high_threshold,
    },
    control: {
      keysForLow: keysToReach(a.signers.map((s) => s.weight), a.thresholds.low_threshold),
      keysForMedium: keysToReach(a.signers.map((s) => s.weight), a.thresholds.med_threshold),
      keysForHigh: keysToReach(a.signers.map((s) => s.weight), a.thresholds.high_threshold),
    },
  };
}

/**
 * Fewest keys whose weights sum to `threshold` (at least one signature is
 * always needed), or null if all keys together fall short.
 */
export function keysToReach(weights: number[], threshold: number): number | null {
  const w = weights.filter((x) => x > 0).sort((a, b) => b - a);
  const need = Math.max(1, threshold);
  let sum = 0;
  for (let i = 0; i < w.length; i++) {
    sum += w[i]!;
    if (sum >= need) return i + 1;
  }
  return null;
}

const emptySep1: Sep1Section = {
  status: 'skipped',
  homeDomain: null,
  url: null,
  error: null,
  issuerInAccounts: null,
  orgName: null,
  orgUrl: null,
  currency: null,
};

/** Every unit issued: trustline balances of all kinds, pools, contracts, claimable balances. */
export function totalOutstanding(r: HorizonAssetRecord): number {
  return (
    Number(r.balances.authorized) +
    Number(r.balances.authorized_to_maintain_liabilities) +
    Number(r.balances.unauthorized) +
    Number(r.liquidity_pools_amount) +
    Number(r.contracts_amount) +
    Number(r.claimable_balances_amount)
  );
}

/**
 * Largest classic holders, if there are few enough trustlines to read them
 * all (Horizon lists holders by account id, not balance).
 */
async function holderConcentration(
  horizon: HorizonClient,
  asset: CreditAsset,
  r: HorizonAssetRecord,
  t: AnalyzerThresholds,
  limitations: string[],
): Promise<HolderConcentration | null> {
  const accounts = r.accounts.authorized + r.accounts.authorized_to_maintain_liabilities + r.accounts.unauthorized;
  if (accounts > t.maxHolderScanAccounts) {
    limitations.push(`Holder concentration not measured: ${accounts} trustlines exceed the scan limit of ${t.maxHolderScanAccounts}.`);
    return null;
  }
  const pages = Math.max(1, Math.ceil(t.maxHolderScanAccounts / HORIZON_MAX_LIMIT));
  let records;
  try {
    records = await horizon.listHolders(asset, pages);
  } catch (e) {
    limitations.push(`Holder concentration not measured: ${errorMessage(e)}`);
    return null;
  }
  const total = totalOutstanding(r);
  const holders = records
    .map((rec) => {
      const b = rec.balances.find((x) => x.asset_code === asset.code && x.asset_issuer === asset.issuer);
      return { account: rec.account_id, balance: b ? Number(b.balance) : 0 };
    })
    .filter((h) => h.balance > 0)
    .sort((a, b) => b.balance - a.balance);
  const share = (x: number) => (total > 0 ? x / total : 0);
  const top = holders.slice(0, 10).map((h) => ({ ...h, share: share(h.balance) }));
  return {
    scannedAccounts: records.length,
    // The listing stopped on its own rather than at the page limit.
    complete: records.length < pages * HORIZON_MAX_LIMIT,
    topHolders: top,
    top1Share: top[0]?.share ?? 0,
    top10Share: top.reduce((acc, h) => acc + h.share, 0),
  };
}

/** Soroswap pairs of `token` against each quote, reserves in whole units. Never throws. */
async function soroswapPools(
  soroban: SorobanReader | null,
  net: NetworkConfig,
  token: string,
  tokenDecimals: number,
  quotes: ClassicAsset[],
  extraWarnings: Finding[],
  limitations: string[],
): Promise<AmmPoolView[]> {
  if (!soroban || !net.soroswapFactory) return [];
  const factory = net.soroswapFactory;
  const found = await Promise.all(
    quotes.map(async (q) => {
      const counterSac = deriveSacAddress(q, net.passphrase);
      if (counterSac === token) return null;
      try {
        const pair = await soroban.readSoroswapPair(factory, token, counterSac);
        if (!pair) return null;
        const tokenReserve = Number(pair.reserveA) / 10 ** tokenDecimals;
        const counterReserve = Number(pair.reserveB) / 10 ** SAC_DECIMALS;
        return soroswapPoolView(pair.pair, assetToString(q), tokenReserve, counterReserve);
      } catch (e) {
        extraWarnings.push({ code: 'SOROSWAP_READ_FAILED', severity: 'info', message: `Could not read the Soroswap pair against ${assetToString(q)}: ${errorMessage(e)}` });
        return null;
      }
    }),
  );
  return found.filter((p): p is AmmPoolView => p !== null);
}

/** Aquarius pools of `token` against each quote. Constant-product pools are priced; others are named, not modelled. Never throws. */
async function aquariusPools(
  soroban: SorobanReader | null,
  net: NetworkConfig,
  token: string,
  tokenDecimals: number,
  quotes: ClassicAsset[],
  extraWarnings: Finding[],
  limitations: string[],
): Promise<AmmPoolView[]> {
  if (!soroban || !net.aquariusRouter) return [];
  const router = net.aquariusRouter;
  const found = await Promise.all(
    quotes.map(async (q) => {
      const counterSac = deriveSacAddress(q, net.passphrase);
      if (counterSac === token) return [];
      try {
        const pools = await soroban.readAquariusPools(router, token, counterSac);
        const views: AmmPoolView[] = [];
        for (const p of pools) {
          if (p.poolType !== 'constant_product') {
            limitations.push(`Aquarius ${p.poolType} pool ${p.pool} against ${assetToString(q)} is not modelled (only constant-product pools are); its depth is not counted.`);
            continue;
          }
          views.push(aquariusPoolView(p.pool, assetToString(q), Number(p.reserveA) / 10 ** tokenDecimals, Number(p.reserveB) / 10 ** SAC_DECIMALS, p.feeBp));
        }
        return views;
      } catch (e) {
        extraWarnings.push({ code: 'AQUARIUS_READ_FAILED', severity: 'info', message: `Could not read the Aquarius pools against ${assetToString(q)}: ${errorMessage(e)}` });
        return [];
      }
    }),
  );
  return found.flat();
}

/** Soroban AMM pools (Soroswap, Aquarius) of `token`, reserves in whole units. Never throws. */
async function sorobanAmmPools(
  soroban: SorobanReader | null,
  net: NetworkConfig,
  token: string,
  tokenDecimals: number,
  quotes: ClassicAsset[],
  extraWarnings: Finding[],
  limitations: string[],
): Promise<AmmPoolView[]> {
  const [soroswap, aquarius] = await Promise.all([
    soroswapPools(soroban, net, token, tokenDecimals, quotes, extraWarnings, limitations),
    aquariusPools(soroban, net, token, tokenDecimals, quotes, extraWarnings, limitations),
  ]);
  const pools = [...soroswap, ...aquarius];
  if (pools.length > 0) {
    limitations.push('Soroban AMM pools (Soroswap, Aquarius) are read at their current reserves; they have no order book or trade history on Horizon, so their volume is not in the 7-day totals.');
  }
  return pools;
}

function priceAmmPools(pools: AmmPoolView[], quoteUsd: Map<string, number | null>): AmmPoolCardView[] {
  return pools
    .map((p) => {
      const counterUsd = quoteUsd.get(p.counter) ?? null;
      return { ...p, counterUsd, tvlUsd: counterUsd === null ? null : 2 * p.counterReserve * counterUsd };
    })
    .sort((a, b) => (b.tvlUsd ?? -1) - (a.tvlUsd ?? -1));
}

function supplySection(r: HorizonAssetRecord, concentration: HolderConcentration | null): SupplySection {
  const total = totalOutstanding(r);
  return {
    circulating: Number(r.balances.authorized),
    holders: {
      authorized: r.accounts.authorized,
      authorizedToMaintainLiabilities: r.accounts.authorized_to_maintain_liabilities,
      unauthorized: r.accounts.unauthorized,
    },
    inLiquidityPools: Number(r.liquidity_pools_amount),
    inContracts: Number(r.contracts_amount),
    inClaimableBalances: Number(r.claimable_balances_amount),
    liquidityPoolCount: r.num_liquidity_pools,
    contractCount: r.num_contracts,
    totalOutstanding: total,
    contractShare: total > 0 ? Number(r.contracts_amount) / total : null,
    concentration,
  };
}

/** USD price of each quote: the USD asset is 1, others use their SDEX mid against it. */
async function resolveQuoteUsd(
  horizon: HorizonClient,
  quotes: ClassicAsset[],
  usdAsset: ClassicAsset,
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  out.set(assetToString(usdAsset), 1);
  await Promise.all(
    quotes
      .filter((q) => !sameAsset(q, usdAsset))
      .map(async (q) => {
        const book = await horizon.getOrderBook(q, usdAsset, 20);
        const s = summarizeOrderBook(normalizeOrderBook(book, 20), [], []);
        out.set(assetToString(q), s.mid);
      }),
  );
  return out;
}

function emptyMarkets(now: Date, t: AnalyzerThresholds): MarketsSection {
  const zero = (bandPct: number): UsdBand => ({ bandPct, sdexUsd: 0, ammUsd: 0, totalUsd: 0, lowerBound: false });
  return {
    window: { startMs: now.getTime() - SEVEN_DAYS_MS, endMs: now.getTime(), resolutionMs: ONE_HOUR_MS },
    pairs: [],
    amm: { totalPools: 0, shownPools: 0, pools: [] },
    summary: {
      midPriceUsd: null,
      midPriceSource: null,
      bestBidUsd: null,
      bestAskUsd: null,
      spreadPct: null,
      bidDepthUsd: t.bidDepthBandsPct.map(zero),
      askDepthUsd: t.askDepthBandsPct.map(zero),
      volume7dUsd: 0,
      volume7dToken: 0,
      tradeCount7d: 0,
      ammTvlUsd: 0,
      volatility: null,
    },
  };
}

function marketsSection(
  pairs: PairMarket[],
  pools: AmmPoolCardView[],
  window: MarketsSection['window'],
  t: AnalyzerThresholds,
  maxPoolsShown: number,
  usdAsset: ClassicAsset,
): MarketsSection {
  const priced = pairs.filter((p) => p.quoteUsd !== null);
  const usdPools = pools.filter((p) => p.counterUsd !== null);

  // Mid price: prefer the USD pair, then any priced SDEX pair, then the largest priced AMM pool.
  const usdKey = assetToString(usdAsset);
  const withMid = [...priced].sort((a, b) => Number(b.quote === usdKey) - Number(a.quote === usdKey)).find((p) => p.orderBook.mid !== null);
  let midPriceUsd: number | null = null;
  let midPriceSource: string | null = null;
  let bestBidUsd: number | null = null;
  let bestAskUsd: number | null = null;
  let spreadPct: number | null = null;
  if (withMid) {
    const q = withMid.quoteUsd as number;
    midPriceUsd = (withMid.orderBook.mid as number) * q;
    midPriceSource = `sdex:${withMid.quote}`;
    bestBidUsd = withMid.orderBook.bestBid !== null ? withMid.orderBook.bestBid * q : null;
    bestAskUsd = withMid.orderBook.bestAsk !== null ? withMid.orderBook.bestAsk * q : null;
    spreadPct = withMid.orderBook.spreadPct;
  } else {
    const pool = usdPools.find((p) => p.spotPrice !== null);
    if (pool) {
      midPriceUsd = (pool.spotPrice as number) * (pool.counterUsd as number);
      midPriceSource = `amm:${pool.id}`;
    }
  }

  // Volatility only from the USD pair: other quotes would mix in their own USD volatility.
  const usdPair = pairs.find((p) => p.quote === usdKey);
  const volatility = usdPair ? estimateVolatility(usdPair.quote, usdPair.hourly, t.minVolatilityReturns) : null;

  const band = (bandPct: number, side: 'bid' | 'ask'): UsdBand => {
    let sdexUsd = 0;
    let lowerBound = false;
    for (const p of priced) {
      const depth = (side === 'bid' ? p.orderBook.bidDepth : p.orderBook.askDepth).find((d) => d.bandPct === bandPct);
      if (!depth) continue;
      sdexUsd += depth.quoteAmount * (p.quoteUsd as number);
      lowerBound ||= depth.lowerBound;
    }
    let ammUsd = 0;
    for (const pool of usdPools) {
      ammUsd += ammDepth(pool, bandPct, side === 'bid' ? 'down' : 'up').counterAmount * (pool.counterUsd as number);
    }
    return { bandPct, sdexUsd, ammUsd, totalUsd: sdexUsd + ammUsd, lowerBound };
  };

  return {
    window,
    pairs,
    amm: { totalPools: pools.length, shownPools: Math.min(maxPoolsShown, pools.length), pools: pools.slice(0, maxPoolsShown) },
    summary: {
      midPriceUsd,
      midPriceSource,
      bestBidUsd,
      bestAskUsd,
      spreadPct,
      bidDepthUsd: t.bidDepthBandsPct.map((b) => band(b, 'bid')),
      askDepthUsd: t.askDepthBandsPct.map((b) => band(b, 'ask')),
      volume7dUsd: priced.reduce((acc, p) => acc + p.volume7d.counterVolume * (p.quoteUsd as number), 0),
      volume7dToken: pairs.reduce((acc, p) => acc + p.volume7d.baseVolume, 0),
      tradeCount7d: pairs.reduce((acc, p) => acc + p.volume7d.tradeCount, 0),
      ammTvlUsd: usdPools.reduce((acc, p) => acc + (p.tvlUsd ?? 0), 0),
      volatility,
    },
  };
}

/** Declared kind first, then the network's known list. */
function oracleKindOf(oracle: string | null, net: NetworkConfig, declared: OracleKind | undefined): Pick<PriceSourceSection, 'kind' | 'kindSource'> {
  if (!oracle) return { kind: 'unknown', kindSource: 'none' };
  if (declared) return { kind: declared, kindSource: 'declared' };
  const known = net.knownOracles[oracle];
  return known ? { kind: known, kindSource: 'known' } : { kind: 'unknown', kindSource: 'none' };
}

async function probeOracle(
  soroban: SorobanReader | null,
  oracle: string | null,
  assetContractId: string,
  marketMidUsd: number | null,
  usdSac: string,
  now: Date,
  setup: PlannedSetup,
  kind: Pick<PriceSourceSection, 'kind' | 'kindSource'>,
): Promise<PriceSourceSection> {
  const result: PriceSourceSection = {
    oracle,
    ...kind,
    checked: false,
    error: null,
    quote: null,
    priceUsd: null,
    ageSecs: null,
    deviationFromMarketPct: null,
    referenceNavUsd: setup.referenceNavUsd,
  };
  if (!oracle || !soroban) return result;
  result.checked = true;
  try {
    result.quote = await soroban.readOracleLastPrice(oracle, assetContractId);
  } catch (e) {
    result.error = errorMessage(e);
    return result;
  }
  const q = result.quote;
  if (!q) return result;
  const usdBased = q.base === `Stellar:${usdSac}` || q.base === 'Other:USD';
  result.priceUsd = usdBased ? q.price : null;
  // Negative on purpose: a timestamp ahead of the ledger must reach
  // ORACLE_TIMESTAMP_IN_FUTURE in checks.ts, not be clamped to 0.
  result.ageSecs = Math.round(now.getTime() / 1000 - q.timestamp);
  if (result.priceUsd !== null && marketMidUsd !== null && marketMidUsd > 0) {
    result.deviationFromMarketPct = ((result.priceUsd - marketMidUsd) / marketMidUsd) * 100;
  }
  return result;
}

function buildCard(args: {
  opts: AnalyzeOptions;
  input: AnalyzerInput;
  net: NetworkConfig;
  now: Date;
  thresholds: AnalyzerThresholds;
  setup: PlannedSetup;
  token: TokenSection;
  issuer: IssuerSection | null;
  supply: SupplySection | null;
  sep1: Sep1Section | null;
  markets: MarketsSection;
  priceSource: PriceSourceSection;
  extraWarnings: Finding[];
  assumptions: string[];
  limitations: string[];
  oracleId: string | null;
  rpcUrl: string | null;
}): RiskCard {
  const facts: CheckFacts = {
    token: args.token,
    issuer: args.issuer,
    supply: args.supply,
    sep1: args.sep1,
    markets: args.markets,
    priceSource: args.priceSource,
    plannedSetup: args.setup,
  };
  const redLines = evaluateRedLines(facts);
  const liquidation = evaluateLiquidation(facts, args.thresholds);
  const warnings = [...evaluateWarnings(facts, args.thresholds), ...args.extraWarnings];
  const verdict = decideVerdict(redLines, liquidation, warnings);
  const inputStr =
    args.opts.rawInput ?? (args.input.kind === 'contract' ? args.input.contractId : assetToString(args.input.asset));

  return {
    schemaVersion: RISK_CARD_SCHEMA_VERSION,
    generatedAt: args.now.toISOString(),
    network: args.net.name,
    input: inputStr,
    token: args.token,
    issuer: args.issuer,
    supply: args.supply,
    sep1: args.sep1,
    assetClass: assetClassOf(args.opts.assetClass, args.sep1),
    plannedSetup: args.setup,
    markets: args.markets,
    priceSource: args.priceSource,
    liquidation,
    redLines,
    warnings,
    verdict,
    assumptions: args.assumptions,
    limitations: args.limitations,
    sources: { horizon: args.net.horizonUrl, rpc: args.rpcUrl, oracle: args.oracleId },
  };
}

/**
 * The same card with the planned-setup answers changed: red lines, the
 * setup-dependent warnings and the verdict are decided again from the facts
 * already in the card (nothing is fetched). Warnings that do not depend on the
 * setup (extra findings from the analysis run) are kept as they are.
 * Used for the offline demo and when the user answers a missing input.
 */
export function applyPlannedSetup(card: RiskCard, setup: Partial<PlannedSetup>, thresholds: Partial<AnalyzerThresholds> = {}): RiskCard {
  const t: AnalyzerThresholds = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const next: PlannedSetup = { ...card.plannedSetup, ...setup };
  const factsOf = (plannedSetup: PlannedSetup): CheckFacts => ({ token: card.token, issuer: card.issuer, supply: card.supply, sep1: card.sep1, markets: card.markets, priceSource: card.priceSource, plannedSetup });
  const key = (w: Finding) => JSON.stringify(w);
  const before = new Set(evaluateWarnings(factsOf(card.plannedSetup), t).map(key));
  const facts = factsOf(next);
  const warnings = [...card.warnings.filter((w) => !before.has(key(w))), ...evaluateWarnings(facts, t)];
  const redLines = evaluateRedLines(facts);
  return { ...card, plannedSetup: next, redLines, warnings, verdict: decideVerdict(redLines, card.liquidation, warnings) };
}

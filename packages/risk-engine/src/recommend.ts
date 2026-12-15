/**
 * Risk engine: risk card + user assumptions + config → Blend and adapter
 * parameters, each with its rationale. Recommends only; deploys nothing.
 *
 *   c_factor   = 1 − (h_vol + h_liq + h_iss), never above the manipulation limit
 *   h_vol      = z × σ_daily × √T
 *   h_liq      = average slippage of selling the supply cap into current bids
 *   h_iss      = freeze / clawback add-ons
 *   B_max      = supply_cap × p_cap × c_factor  (USDC fixed at 1, D2)
 *   rule       = cost to push the source to the cap ≥ k × what that extracts
 */
import { supplyBinding } from './binding.ts';
import { ASSET_CLASSES, InputError, evaluateRedLines, type AssetClass, type Finding, type PlannedSetup, type RiskCard } from '@aegisfi/analyzer';
import { ADAPTER_WINDOW_RECORDS, BLEND_MAX_PRICE_AGE_SECS, type RiskConfig } from './config.ts';
import {
  averageSlippage,
  buildVenues,
  costToPushDown,
  costToPushUp,
  liquidationLadder,
  maxSellWithinSlippage,
  sellIntoLadder,
  type PushCost,
} from './market.ts';
import {
  REPORT_SCHEMA_VERSION,
  type AdapterAssetConfigOnChain,
  type Analysis,
  type Recommendations,
  type ReserveConfigOnChain,
  type RiskAssumptions,
  type RiskReport,
  type SupplyCapAnalysis,
} from './report.ts';
import { ceilToStep, clamp, floorSignificant, floorToStep, fmtNum, fmtPct, fmtPrice, fmtUsd, toBlendRatio, toFixedPoint } from './units.ts';
import { fatTailZ } from './tails.ts';
import { downwardLimit, maxProtectedLossPerToken, type DownwardPoint } from './downward.ts';

import { adapterConfigErrors, reserveConfigErrors } from './validate.ts';

export interface RecommendOptions {
  config: RiskConfig;
  /** Where the config came from, echoed in the report. */
  configSource?: string | undefined;
  now?: Date | undefined;
}

type EngineFinding = Finding & { source: 'engine' | 'card' };

const BASE_NOTES = [
  'USDC is priced at a fixed 1 USD by the adapter (D2). B_max assumes l_factor(USDC) = 1, the most it can be, so it is an upper bound.',
  'Manipulation costs are per venue: the oracle may read any single measured venue, so the cheapest one is the lower bound. Venues without a USD price and Soroban AMMs are not measured.',
  'On SDEX, once the asks below a price are bought, trades at that price can be printed between two of the attacker\'s own offers for almost nothing.',
  'h_liq assumes the whole liquidated amount is sold at once into the current SDEX bids and classic AMMs (AMM fees included); tokens the market cannot absorb count as sold for nothing.',
  'A drop passes the adapter at once and unchanged (D14), so a push down can liquidate borrowers without margin (D12, measured below). Above the hard band the adapter falls back to the last good price (window record or the price the keeper last poked), never None (D15); a stored drop stands in only for the confirmation window (D16). Gains from forced liquidations are quantified by the simulator, not here.',
  'B_max holds for a stolen ref-updater key since D16: the debt asset\'s fixed ref changes only through the 7-day queue, and a ref cut cannot take the cap below the fresh source price. Since D18 it holds against the pool admin too when the pool guard is the pool\'s admin: the guard refuses a reserve config above its limits, and a looser limit waits 7 days, cancellable by the guardian.',
  'A freeze or clawback is a jump to zero, not a small haircut: h_iss lowers c_factor, and the supply cap keeps B_max within the backstop.',
  'Order books are a snapshot. The Phase 5 simulator stress-tests a liquidity drop.',
  'Recommendations only: nothing is deployed or configured.',
];

function validateAssumptions(a: RiskAssumptions): void {
  if (!(Number.isFinite(a.liquidationDays) && a.liquidationDays > 0 && a.liquidationDays <= 365)) {
    throw new InputError('liquidationDays must be a number in (0, 365]');
  }
  if (!(Number.isFinite(a.targetPoolSizeUsd) && a.targetPoolSizeUsd > 0)) throw new InputError('targetPoolSizeUsd must be a positive number');
  if (a.dailyVolatility !== undefined && !(Number.isFinite(a.dailyVolatility) && a.dailyVolatility > 0 && a.dailyVolatility <= 1)) {
    throw new InputError('dailyVolatility must be a fraction in (0, 1]');
  }
  const nav = a.plannedSetup?.referenceNavUsd;
  if (nav !== undefined && nav !== null && !(Number.isFinite(nav) && nav > 0)) throw new InputError('referenceNavUsd must be a positive number');
  if (a.backstopUsd !== undefined && !(Number.isFinite(a.backstopUsd) && a.backstopUsd >= 0)) throw new InputError('backstopUsd must be a non-negative number');
}

/**
 * The issuer can freeze the pool's balance now or later: AUTH_REVOCABLE set,
 * or the flags are not locked (AUTH_IMMUTABLE off), so one SetOptions can set
 * it. The SAC checks the issuer's current flag at `set_authorized(.., false)`
 * (soroban-env-host 30.0.1 `stellar_asset_contract/balance.rs:262`).
 */
function freezePossible(card: RiskCard): boolean {
  return card.issuer ? card.issuer.powers.canFreeze || !card.issuer.powers.flagsLocked : true;
}

/** A freeze or clawback can zero the collateral at once (a custom contract may do either). */
function jumpPossible(card: RiskCard): boolean {
  return card.issuer ? freezePossible(card) || card.issuer.powers.canClawback : true;
}

function mergeSetup(card: PlannedSetup, over: Partial<PlannedSetup> | undefined): PlannedSetup {
  const pick = <K extends keyof PlannedSetup>(k: K): PlannedSetup[K] => (over?.[k] !== undefined ? (over[k] as PlannedSetup[K]) : card[k]);
  return {
    usesAegisAdapter: pick('usesAegisAdapter'),
    liquidatorAuthorizationPlanned: pick('liquidatorAuthorizationPlanned'),
    customContractReviewed: pick('customContractReviewed'),
    referenceNavUsd: pick('referenceNavUsd'),
  };
}

function assetClassOf(card: RiskCard): AssetClass {
  const v = card.assetClass.value;
  return (ASSET_CLASSES as readonly string[]).includes(v) ? v : 'unspecified';
}

function venueName(c: PushCost | null): string {
  return c ? c.venue.replace(/:G[A-Z0-9]{55}$/, '') : 'none';
}

export function recommend(card: RiskCard, assumptions: RiskAssumptions, opts: RecommendOptions): RiskReport {
  validateAssumptions(assumptions);
  const cfg = opts.config;
  const setup = mergeSetup(card.plannedSetup, assumptions.plannedSetup);
  const assetClass = assetClassOf(card);

  const redLines = evaluateRedLines({
    token: card.token,
    issuer: card.issuer,
    markets: card.markets,
    priceSource: card.priceSource,
    plannedSetup: setup,
  });

  // Card findings; NO_REFERENCE_NAV is re-decided here with the merged setup.
  const findings: EngineFinding[] = [
    ...card.liquidation.findings.map((f) => ({ ...f, source: 'card' as const })),
    ...card.warnings.filter((w) => w.code !== 'NO_REFERENCE_NAV').map((w) => ({ ...w, source: 'card' as const })),
  ];

  const report: RiskReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    token: {
      asset: card.token.asset,
      contractId: card.token.contractId,
      symbol: card.token.symbol,
      decimals: card.token.decimals,
      assetClass,
    },
    card: { schemaVersion: card.schemaVersion, generatedAt: card.generatedAt, network: card.network, input: card.input },
    assumptions: {
      liquidationDays: assumptions.liquidationDays,
      targetPoolSizeUsd: assumptions.targetPoolSizeUsd,
      plannedSetup: setup,
      dailyVolatilityOverride: assumptions.dailyVolatility ?? null,
      backstopUsd: assumptions.backstopUsd ?? null,
    },
    config: { version: cfg.version, source: opts.configSource ?? 'in-memory' },
    verdict: { status: 'RECOMMENDED', summary: '', reasons: [] },
    redLines,
    findings,
    analysis: null,
    recommendations: null,
    notes: [...BASE_NOTES],
  };

  const stop = (status: 'NOT_ELIGIBLE' | 'NEEDS_INPUT', summary: string, reasons: string[]): RiskReport => {
    report.verdict = { status, summary, reasons };
    return report;
  };

  // 1. Red lines and things that make liquidation impossible: no parameters at all.
  const triggered = redLines.filter((r) => r.status === 'triggered');
  if (triggered.length > 0) {
    return stop(
      'NOT_ELIGIBLE',
      'This token cannot be collateral: a red line is triggered. No parameters are recommended.',
      triggered.map((r) => `${r.id}: ${r.detail}`),
    );
  }
  if (card.liquidation.level === 'blocked') {
    return stop(
      'NOT_ELIGIBLE',
      'This token cannot be collateral: liquidations cannot work. No parameters are recommended.',
      card.liquidation.findings.filter((f) => f.severity === 'blocking').map((f) => `${f.code}: ${f.message}`),
    );
  }
  if (setup.usesAegisAdapter === false) {
    findings.push({
      code: 'ADAPTER_REQUIRED',
      severity: 'blocking',
      source: 'engine',
      message: 'AegisFi parameters assume the pool prices through the AegisFi adapter. Without it, borrowing against this token is bounded by nothing but the source price (the YieldBlox failure).',
    });
    return stop('NOT_ELIGIBLE', 'This token cannot be collateral in a pool that does not use the AegisFi adapter.', [
      'ADAPTER_REQUIRED: the pool is declared not to use the AegisFi adapter.',
    ]);
  }
  const missing = redLines.filter((r) => r.status === 'needs_input').map((r) => `${r.id}: ${r.detail}`);
  if (setup.usesAegisAdapter === null && !missing.some((m) => m.startsWith('CLAWBACK_WITHOUT_ADAPTER'))) {
    missing.push('ADAPTER: declare whether the pool will price through the AegisFi adapter (--uses-adapter).');
  }
  if (missing.length > 0) {
    return stop('NEEDS_INPUT', 'Some red lines depend on planned-setup inputs that were not declared. No parameters yet.', missing);
  }
  // Audit fix: a NAV token's reference is its NAV, never the price the adapter guards.
  if (setup.referenceNavUsd === null && cfg.prices.navRequiredClasses.includes(assetClass)) {
    return stop('NEEDS_INPUT', `A ${assetClass.replace(/_/g, ' ')} token has an issuer NAV, and ref_price must come from it. No parameters yet.`, [
      `REFERENCE_NAV_REQUIRED: give the issuer's NAV (--reference-nav). Taking ref_price from the oracle or the market would let a card made during a manipulation carry the manipulated price into the adapter.`,
    ]);
  }
  // Audit fix: a freeze or clawback turns all debt against the RWA into bad debt at once.
  if (jumpPossible(card) && assumptions.backstopUsd === undefined) {
    return stop('NEEDS_INPUT', 'The issuer can freeze or claw back the token, which would make every USDC borrowed against it bad debt. No parameters yet.', [
      "BACKSTOP: give the pool's backstop size in USD (--backstop-usd) so the supply cap can keep B_max within it.",
    ]);
  }

  // 2. Reference price.
  const mid = card.markets.summary.midPriceUsd;
  const oracle = card.priceSource.priceUsd;
  let refPrice: number;
  let refSource: Analysis['prices']['refSource'];
  if (setup.referenceNavUsd !== null) {
    refPrice = setup.referenceNavUsd;
    refSource = 'reference_nav';
  } else {
    const candidates: [number, 'oracle' | 'market_mid'][] = [];
    if (oracle !== null && oracle > 0) candidates.push([oracle, 'oracle']);
    if (mid !== null && mid > 0) candidates.push([mid, 'market_mid']);
    candidates.sort((a, b) => a[0] - b[0]);
    const lowest = candidates[0];
    if (!lowest) {
      return stop('NEEDS_INPUT', 'No USD price for this token: give a reference NAV (--reference-nav).', [
        'PRICE: the oracle has no USD price and there is no USD market.',
      ]);
    }
    [refPrice, refSource] = lowest;
  }
  if (card.token.decimals === null) {
    findings.push({ code: 'TOKEN_DECIMALS_UNKNOWN', severity: 'blocking', source: 'engine', message: 'The card does not say how many decimals the token has, so supply_cap cannot be expressed on-chain.' });
    return stop('NOT_ELIGIBLE', 'Token decimals are unknown.', ['TOKEN_DECIMALS_UNKNOWN']);
  }

  // A ref_price that rounds to 0 oracle units is no price at all; one with fewer than 5 digits
  // is coarser than a basis point, so every band computed from it would be off.
  const refDecimals = card.priceSource.quote?.decimals ?? cfg.adapter.defaultOracleDecimals;
  const refUnits = BigInt(toFixedPoint(refPrice, refDecimals));
  if (refUnits === 0n) {
    findings.push({
      code: 'REF_PRICE_UNREPRESENTABLE',
      severity: 'blocking',
      source: 'engine',
      message: `The reference price ${refPrice} USD is 0 in the oracle's ${refDecimals} decimals; the adapter would reject ref_price = 0.`,
    });
    return stop('NOT_ELIGIBLE', 'The reference price cannot be expressed in the oracle decimals. No parameters.', ['REF_PRICE_UNREPRESENTABLE']);
  }
  if (refUnits < 10_000n) {
    findings.push({
      code: 'REF_PRICE_COARSE',
      severity: 'warning',
      source: 'engine',
      message: `ref_price is only ${refUnits} oracle units (${refDecimals} decimals): coarser than one basis point, so the bands and caps are rounded noticeably.`,
    });
  }

  return analyzeAndRecommend(card, assumptions, cfg, setup, assetClass, refPrice, refSource, findings, report);
}

interface Core {
  card: RiskCard;
  a: RiskAssumptions;
  cfg: RiskConfig;
  setup: PlannedSetup;
  assetClass: AssetClass;
  ref: number;
  refSource: Analysis['prices']['refSource'];
  findings: EngineFinding[];
  report: RiskReport;
  decimals: number;
  symbol: string;
  mid: number | null;
  oracle: number | null;
  z: number;
  T: number;
  P: number;
  interval: number;
  oracleDecimals: number;
  resolution: number;
  navOracleDeviation: number | null;
}

function analyzeAndRecommend(
  card: RiskCard,
  a: RiskAssumptions,
  cfg: RiskConfig,
  setup: PlannedSetup,
  assetClass: AssetClass,
  ref: number,
  refSource: Analysis['prices']['refSource'],
  findings: EngineFinding[],
  report: RiskReport,
): RiskReport {
  const decimals = card.token.decimals as number;
  const symbol = card.token.symbol ?? card.token.code ?? 'tokens';
  const mid = card.markets.summary.midPriceUsd;
  const oracle = card.priceSource.priceUsd;
  const z = cfg.haircuts.zScore;
  const T = a.liquidationDays;
  const P = a.targetPoolSizeUsd;
  const interval = cfg.adapter.refUpdateIntervalDays;
  const oracleDecimals = card.priceSource.quote?.decimals ?? cfg.adapter.defaultOracleDecimals;
  const resolution = card.priceSource.quote?.resolution ?? cfg.adapter.defaultResolutionSecs;
  if (card.priceSource.quote !== null && card.priceSource.quote.resolution === null) {
    findings.push({
      code: 'SOURCE_RESOLUTION_DEFAULTED',
      severity: 'warning',
      source: 'engine',
      message: `The price source reports no resolution; max_age and the confirmation window assume ${cfg.adapter.defaultResolutionSecs} s. Check the source's real update interval before using them.`,
    });
  }

  if (oracle !== null && mid !== null && mid > 0 && Math.abs(oracle / mid - 1) > cfg.prices.maxOracleMarketDeviation) {
    findings.push({
      code: 'ORACLE_MARKET_DEVIATION',
      severity: 'warning',
      source: 'engine',
      message: `Oracle ${fmtPrice(oracle)} is ${fmtPct(Math.abs(oracle / mid - 1))} away from the SDEX mid ${fmtPrice(mid)}.`,
    });
  }
  const navOracleDeviation = refSource === 'reference_nav' && oracle !== null ? oracle / ref - 1 : null;
  if (navOracleDeviation !== null && Math.abs(navOracleDeviation) > cfg.prices.blockNavOracleDeviation) {
    report.verdict = {
      status: 'NEEDS_INPUT',
      summary: 'The oracle and the reference NAV disagree too much to recommend anything. Check both first.',
      reasons: [
        `NAV_ORACLE_DEVIATION: oracle ${fmtPrice(oracle!)} is ${fmtPct(Math.abs(navOracleDeviation))} ${navOracleDeviation > 0 ? 'above' : 'below'} the reference NAV ${fmtPrice(ref)} (limit ${fmtPct(cfg.prices.blockNavOracleDeviation, 0)}). Either the NAV is out of date or the source is broken or manipulated.`,
      ],
    };
    return report;
  }
  const navMarketDeviation = refSource === 'reference_nav' && mid !== null && mid > 0 ? mid / ref - 1 : null;
  if (navMarketDeviation !== null && Math.abs(navMarketDeviation) > cfg.prices.maxNavOracleDeviation) {
    findings.push({
      code: 'NAV_MARKET_DEVIATION',
      severity: 'warning',
      source: 'engine',
      message: `The SDEX mid ${fmtPrice(mid!)} is ${fmtPct(Math.abs(navMarketDeviation))} ${navMarketDeviation > 0 ? 'above' : 'below'} the reference NAV ${fmtPrice(ref)}. A wrong NAV moves every band; check its date.`,
    });
  }
  if (navOracleDeviation !== null && Math.abs(navOracleDeviation) > cfg.prices.maxNavOracleDeviation) {
    findings.push({
      code: 'NAV_ORACLE_DEVIATION',
      severity: 'warning',
      source: 'engine',
      message: `Oracle ${fmtPrice(oracle!)} is ${fmtPct(Math.abs(navOracleDeviation))} ${navOracleDeviation > 0 ? 'above' : 'below'} the reference NAV ${fmtPrice(ref)}. Check the NAV date and what the oracle reads before deploying.`,
    });
  }
  if (refSource !== 'reference_nav') {
    findings.push({
      code: 'NO_REFERENCE_NAV',
      severity: 'warning',
      source: 'engine',
      message: `ref_price comes from the ${refSource === 'oracle' ? 'oracle' : 'SDEX mid'} (${fmtPrice(ref)}), not from the issuer's NAV. Set it from the NAV before deploying (--reference-nav).`,
    });
  }

  const core: Core = { card, a, cfg, setup, assetClass, ref, refSource, findings, report, decimals, symbol, mid, oracle, z, T, P, interval, oracleDecimals, resolution, navOracleDeviation };
  const s1 = { ...core, ...assessVolatility(core) };
  const s2 = { ...s1, ...sizeAdapter(s1) };
  const s3 = { ...s2, ...sizeSupplyCap(s2) };
  const s4 = { ...s3, ...analyzeManipulation(s3) };
  const { analysis, blocking } = s4;
  report.analysis = analysis;

  if (blocking.length > 0) {
    report.verdict = {
      status: 'NOT_ELIGIBLE',
      summary: 'This token cannot be collateral under these assumptions. No parameters are recommended.',
      reasons: findings.filter((f) => f.severity === 'blocking').map((f) => `${f.code}: ${f.message}`),
    };
    return report;
  }

  return buildRecommendations(s4);
}

/** Volatility, the c_factor haircuts from it, and the issuer-power haircut (h_vol, h_iss). */
function assessVolatility(s: Core) {
  const { T, a, assetClass, card, cfg, findings, z } = s;
  // --- Volatility and haircuts ---------------------------------------------------
  // Two σ: `sigma` protects lenders (h_vol, stress drop) and takes the card's upper
  // confidence bound; `bandSigma` sizes the adapter's cap, low band and ref step from
  // the point estimate, because a wider cap would raise B_max.
  const vol = card.markets.summary.volatility;
  const observed = vol ? vol.dailyStdDevPct / 100 : null;
  const observedUpper = vol && typeof vol.dailyStdDevUpperPct === 'number' ? vol.dailyStdDevUpperPct / 100 : null;
  const kurtosis = vol && typeof vol.excessKurtosis === 'number' ? vol.excessKurtosis : null;
  const useUpper = cfg.volatility.useUpperBound && observedUpper !== null;
  const observedForRisk = useUpper ? observedUpper : observed;
  const floor = cfg.volatility.dailyFloor[assetClass];
  let sigma: number;
  let sigmaSource: Analysis['haircuts']['hVol']['volatilitySource'];
  if (a.dailyVolatility !== undefined) {
    // An override can raise σ, never take it below the asset-class floor.
    sigma = Math.max(a.dailyVolatility, floor);
    sigmaSource = 'override';
    if (a.dailyVolatility < floor) {
      findings.push({
        code: 'VOLATILITY_OVERRIDE_FLOORED',
        severity: 'info',
        source: 'engine',
        message: `The volatility override ${fmtPct(a.dailyVolatility, 3)} is below the ${assetClass} floor; using ${fmtPct(floor)}.`,
      });
    }
  } else if (observedForRisk !== null && observedForRisk >= floor) {
    sigma = observedForRisk;
    sigmaSource = useUpper ? 'observed_upper_bound' : 'observed';
  } else {
    sigma = floor;
    sigmaSource = 'asset_class_floor';
    findings.push({
      code: 'VOLATILITY_FLOOR',
      severity: 'info',
      source: 'engine',
      message:
        observedForRisk === null
          ? `No volatility estimate in the card; using the ${assetClass} floor of ${fmtPct(floor)} per day.`
          : `Observed daily volatility ${fmtPct(observedForRisk, 3)}${useUpper ? ' (upper bound)' : ''} is below the ${assetClass} floor; using ${fmtPct(floor)}.`,
    });
  }
  const bandSigma = Math.max(a.dailyVolatility ?? observed ?? floor, floor);
  // The fat-tail widening stays on with an override: the observed kurtosis is still evidence.
  const tail = cfg.volatility.fatTails ? fatTailZ(z, kurtosis, cfg.volatility.minStudentDf) : { z, df: null };
  const zTail = tail.z;
  if (vol && typeof vol.tradedHourShare === 'number' && vol.tradedHourShare < cfg.volatility.sparseTradedHourShare && a.dailyVolatility === undefined) {
    findings.push({
      code: 'VOLATILITY_SPARSE_DATA',
      severity: 'warning',
      source: 'engine',
      message: `Only ${fmtPct(vol.tradedHourShare, 0)} of the hours in the volatility window had a trade (${vol.returns} returns): the estimate rests on sparse data. ${useUpper ? `h_vol uses its ${fmtPct(vol.upperConfidence ?? 0.95, 0)} upper bound ${fmtPct(observedUpper!, 3)} per day; ` : ''}check it against the issuer's NAV history or pass --daily-volatility.`,
    });
  }
  const hVol = zTail * sigma * Math.sqrt(T);
  const canFreeze = freezePossible(card);
  const canClawback = card.issuer ? card.issuer.powers.canClawback : true;
  if (card.issuer && !card.issuer.powers.canFreeze && !card.issuer.powers.flagsLocked) {
    findings.push({
      code: 'ISSUER_FLAGS_MUTABLE',
      severity: 'warning',
      source: 'engine',
      message: 'AUTH_REVOCABLE is off but the issuer\'s flags are not locked (AUTH_IMMUTABLE off): one SetOptions turns it on, and the SAC then lets the admin freeze the pool\'s balance. Counted as a freeze power (h_iss, backstop).',
    });
  }
  if (card.issuer && !card.issuer.powers.canClawback && !card.issuer.powers.flagsLocked) {
    findings.push({
      code: 'CLAWBACK_MAY_BE_ENABLED',
      severity: 'warning',
      source: 'engine',
      message: 'AUTH_CLAWBACK_ENABLED is off but not locked. A SAC balance takes the issuer\'s clawback flag when it is created, so the pool\'s balance must be created (set_authorized during setup) before any change; check the balance\'s clawback bit after setup (pnpm status).',
    });
  }
  const hIssFreeze = canFreeze ? cfg.haircuts.issuerFreeze : 0;
  const hIssClawback = canClawback ? cfg.haircuts.issuerClawback : 0;
  const hIss = hIssFreeze + hIssClawback;

  return { vol, observed, observedUpper, kurtosis, sigma, sigmaSource, bandSigma, tail, zTail, hVol, canFreeze, canClawback, hIssFreeze, hIssClawback, hIss };
}

type Volatility = ReturnType<typeof assessVolatility>;

/** Adapter band parameters (cap, hard band, low band, max age, window, ref step) and the manipulation limit on c_factor. */
function sizeAdapter(s: Core & Volatility) {
  const { assetClass, bandSigma, card, cfg, findings, interval, mid, oracle, ref, resolution, sigma, z, zTail } = s;
  // --- Adapter band: cap and hard band (independent of the supply cap) -----------------
  if (card.markets.summary.spreadPct === null) {
    findings.push({
      code: 'SPREAD_UNKNOWN',
      severity: 'info',
      source: 'engine',
      message: 'No bid-ask spread was measured; the cap and low band assume none (a narrower cap, so honest prices may be clamped more often).',
    });
  }
  const halfSpread = (card.markets.summary.spreadPct ?? 0) / 200;
  const aboveRef = Math.max(0, (oracle ?? ref) / ref - 1, (mid ?? ref) / ref - 1);
  const drift = cfg.volatility.annualDrift[assetClass];
  const intervalMove = z * bandSigma * Math.sqrt(interval);
  const driftMove = (drift * interval) / 365;
  const capNoise = intervalMove + driftMove + halfSpread + aboveRef;
  const capNeededBps = ceilToStep(capNoise * 10_000, cfg.adapter.capStepBps);
  const capBps = clamp(capNeededBps, cfg.adapter.minCapBps, cfg.adapter.maxCapBps);
  const cap = capBps / 10_000;
  const capPrice = ref * (1 + cap);
  if (capNeededBps > cfg.adapter.maxCapBps) {
    findings.push({
      code: 'CAP_BELOW_NORMAL_MOVES',
      severity: 'warning',
      source: 'engine',
      message: `Normal upward moves over one ref update interval (${fmtPct(capNoise)}) exceed the maximum cap of ${cfg.adapter.maxCapBps} bps: honest prices will sometimes be clamped. Update ref_price more often.`,
    });
  }
  const bandBps = Math.min(
    cfg.adapter.maxHardBandBps,
    Math.max(cfg.adapter.minHardBandBps, ceilToStep(capBps * cfg.adapter.hardBandCapMultiple, cfg.adapter.capStepBps)),
  );
  const bandPrice = ref * (1 + bandBps / 10_000);
  const maxAge = Math.round(clamp(resolution * cfg.adapter.maxAgeResolutionMultiple, cfg.adapter.minMaxAgeSecs, cfg.adapter.maxMaxAgeSecs));
  // D11: the window only sees ADAPTER_WINDOW_RECORDS source records.
  const windowSecs = Math.min(cfg.adapter.windowSecs, ADAPTER_WINDOW_RECORDS * resolution, BLEND_MAX_PRICE_AGE_SECS - 1);
  const lowNeededBps = ceilToStep(cfg.adapter.lowBandMoveMultiple * (intervalMove + halfSpread) * 10_000, cfg.adapter.capStepBps);
  const lowBandBps = clamp(lowNeededBps, cfg.adapter.minLowBandBps, cfg.adapter.maxLowBandBps);
  const lowBand = lowBandBps / 10_000;
  const lowBandPrice = ref * (1 - lowBand);
  // D10/D13: one update interval's honest NAV move, spread over the steps the ref updater may take
  // in it (one per min_ref_interval_secs), so routine updates never need the 7-day queue.
  const refIntervalSecs = cfg.adapter.minRefIntervalSecs;
  const stepsPerInterval = Math.max(1, Math.floor((interval * 86_400) / refIntervalSecs));
  const refStepNeededBps = ceilToStep(((intervalMove + driftMove) / stepsPerInterval) * 10_000, cfg.adapter.capStepBps);
  const refStepBps = clamp(refStepNeededBps, cfg.adapter.minRefStepBps, cfg.adapter.maxRefStepBps);
  // Worst case if the ref updater's key is misused: every allowed step, upward, for a day.
  const refDailyDrift = Math.pow(1 + refStepBps / 10_000, 86_400 / refIntervalSecs) - 1;

  // --- Manipulation limit on c_factor ------------------------------------------------------
  // Borrowing at the capped price must stay below the fair price after a stress drop,
  // so pushing the source to the cap extracts nothing: (1 + cap) × c ≤ 1 − d − margin.
  // The drop a lender must survive before ref_price is updated: tail z and risk σ.
  const stressDrop = zTail * sigma * Math.sqrt(interval);
  const cManip = floorToStep((1 - stressDrop - cfg.manipulation.safetyMargin) / (1 + cap), cfg.cFactor.step);

  return { halfSpread, aboveRef, drift, intervalMove, driftMove, capNoise, capNeededBps, capBps, cap, capPrice, bandBps, bandPrice, maxAge, windowSecs, lowBandBps, lowBandPrice, refIntervalSecs, stepsPerInterval, refStepBps, refDailyDrift, stressDrop, cManip };
}

type AdapterSizing = ReturnType<typeof sizeAdapter>;

/** Market ladder, the supply-cap search (the smallest of the candidate limits, iterated to a fixed point), the bounds and the USDC reserve utilization. */
function sizeSupplyCap(s: Core & Volatility & AdapterSizing) {
  const { P, a, cManip, capPrice, card, cfg, hIss, hVol, ref, stressDrop } = s;
  // --- Market and supply cap ---------------------------------------------------------------
  const venues = buildVenues(card);
  const ladder = liquidationLadder(venues, cfg.numerics);
  const share = cfg.supplyCap.liquidationShare;
  const sLiq = maxSellWithinSlippage(ladder, ref, cfg.haircuts.maxLiquidationSlippage) / share;
  const toCap = costToPushUp(venues, capPrice, ref);
  const cheapestNetToCap = Math.max(0, toCap.cheapest?.netUsd ?? 0);
  const k = cfg.manipulation.k;
  const jump = jumpPossible(card);
  const backstop = a.backstopUsd ?? null;
  // D12 (src/downward.ts): measured, not enforced. Cost of one net push to each depth below ref.
  const downPoints: DownwardPoint[] = [];
  for (let bps = cfg.manipulation.downwardGridBps; bps <= cfg.manipulation.downwardGridMaxBps; bps += cfg.manipulation.downwardGridBps) {
    downPoints.push({ d: bps / 10_000, costUsd: Math.max(0, costToPushDown(venues, ref * (1 - bps / 10_000), ref).cheapest?.netUsd ?? 0) });
  }

  const bestAsk = card.markets.summary.bestAskUsd;
  const buyBasis = Math.min(ref * (1 - stressDrop), bestAsk !== null && bestAsk > 0 ? bestAsk : ref, ref);
  const evaluate = (tokens: number) => {
    const hLiq = averageSlippage(ladder, tokens * share, ref);
    const cHaircut = 1 - (hVol + hLiq + hIss);
    const c = floorToStep(Math.min(cHaircut, cManip, cfg.cFactor.max), cfg.cFactor.step);
    const sPool = c > 0 ? (P * cfg.debtReserve.maxUtilCeiling) / (capPrice * c) : null;
    // What a token costs the attacker: the cheaper of the stressed fair price
    // and the market ask (never above ref). Borrowing at the cap pays when it
    // exceeds that, even with no honest drop.
    const gainPerToken = Math.max(0, capPrice * c - buyBasis);
    const sManip = gainPerToken > 0 ? cheapestNetToCap / (k * gainPerToken) : null;
    // A freeze or clawback loses every USDC borrowed against the RWA: B_max ≤ backstop × multiple.
    const sJump = jump && backstop !== null && c > 0 ? (backstop * cfg.jumpRisk.backstopMultiple) / (capPrice * c) : null;
    return { hLiq, cHaircut, c, sPool, sManip, sJump };
  };
  // Thin market (1.6.0): at most `volumeDays` of average daily traded volume.
  // Fewer than `minTrades7d` trades is no market at all: the volume limit is 0.
  const trades7d = card.markets.summary.tradeCount7d;
  const dailyTokens = Math.max(0, card.markets.summary.volume7dToken) / 7;
  const sVol = cfg.supplyCap.volumeDays > 0 ? (trades7d < cfg.supplyCap.minTrades7d ? 0 : dailyTokens * cfg.supplyCap.volumeDays) : null;
  const limitOf = (st: ReturnType<typeof evaluate>) =>
    Math.min(
      sVol ?? Number.POSITIVE_INFINITY,
      sLiq,
      st.sPool ?? Number.POSITIVE_INFINITY,
      st.sManip ?? Number.POSITIVE_INFINITY,
      st.sJump ?? Number.POSITIVE_INFINITY,
    );

  let S = Number.isFinite(sLiq) ? floorSignificant(sLiq, cfg.supplyCap.significantDigits) : 0;
  let state = evaluate(S);
  for (let i = 0; i < 50; i++) {
    const raw = limitOf(state);
    const next = Number.isFinite(raw) ? floorSignificant(raw, cfg.supplyCap.significantDigits) : 0;
    if (next === S) break;
    S = next;
    state = evaluate(S);
  }
  // The loop may stop without converging; only ever step down from here, so the
  // final S always satisfies its own limits (smaller S never raises a limit's risk).
  for (;;) {
    const raw = limitOf(state);
    const next = Number.isFinite(raw) ? floorSignificant(raw, cfg.supplyCap.significantDigits) : 0;
    if (!(next < S)) break;
    S = next;
    state = evaluate(S);
  }
  const { hLiq, cHaircut, c, sPool, sManip, sJump } = state;
  const binding: SupplyCapAnalysis['binding'] = supplyBinding({ liquidity: sLiq, poolSize: sPool, manipulation: sManip, jumpRisk: sJump, volume: sVol });
  // c_factor sits at the manipulation limit, below the haircut (used by a finding and the rationale).
  const cLimitedByManipulation = c === cManip && cManip < floorToStep(Math.min(cHaircut, cfg.cFactor.max), cfg.cFactor.step);
  const sale = sellIntoLadder(ladder, S * share);

  // --- Bounds and debt reserve ----------------------------------------------------------------
  const maxBorrow = S * capPrice * c;
  const borrowShare = maxBorrow / P;
  const mu = cfg.debtReserve;
  const maxUtil = clamp(ceilToStep(borrowShare, mu.maxUtilStep), mu.maxUtilFloor, mu.maxUtilCeiling);
  // Blend rejects util above 0.9 (docs/INTERFACES.md: `util ≤ 0,9`).
  let util = Math.min(mu.utilCeiling, floorToStep(maxUtil * mu.utilToMaxUtil, mu.maxUtilStep));
  if (util >= maxUtil) util = floorToStep(maxUtil - mu.maxUtilStep, mu.maxUtilStep);
  util = Math.max(0, util);
  const worstCaseLoss = Math.min(maxBorrow, maxUtil * P);
  const jumpRisk = jump && backstop !== null ? { backstopUsd: backstop, coverage: maxBorrow > 0 ? Math.min(1, backstop / maxBorrow) : 1 } : null;

  return { venues, share, sLiq, toCap, cheapestNetToCap, k, jump, backstop, downPoints, buyBasis, trades7d, dailyTokens, sVol, S, binding, cLimitedByManipulation, sale, maxBorrow, borrowShare, mu, maxUtil, util, worstCaseLoss, jumpRisk, hLiq, cHaircut, c, sPool, sManip, sJump };
}

type SupplyCapSizing = ReturnType<typeof sizeSupplyCap>;

/** The manipulation analysis (upward, downward D12, without the adapter), the findings it produces and the `Analysis` object. */
function analyzeManipulation(s: Core & Volatility & AdapterSizing & SupplyCapSizing) {
  const { P, S, T, aboveRef, assetClass, backstop, bandPrice, bandSigma, binding, borrowShare, buyBasis, c, cHaircut, cLimitedByManipulation, cManip, cap, capPrice, card, cfg, cheapestNetToCap, downPoints, drift, findings, hIss, hIssClawback, hIssFreeze, hLiq, hVol, halfSpread, interval, intervalMove, jumpRisk, k, kurtosis, lowBandPrice, maxBorrow, mid, mu, navOracleDeviation, observed, observedUpper, oracle, oracleDecimals, ref, refSource, resolution, sJump, sLiq, sManip, sPool, sVol, sale, share, sigma, sigmaSource, stressDrop, symbol, tail, toCap, trades7d, venues, windowSecs, worstCaseLoss, z, zTail } = s;
  // --- Manipulation analysis ------------------------------------------------------------------
  const gainToCap = S * Math.max(0, capPrice * c - buyBasis);
  const breakEvenDrop = 1 - (1 + cap) * c;
  const ruleHoldsUpToDrop = S > 0 ? breakEvenDrop + cheapestNetToCap / (k * S * ref) : breakEvenDrop;
  const toBand = costToPushUp(venues, bandPrice, ref);
  const cheapVenues = toCap.perVenue.filter((v) => v.grossUsd < cfg.manipulation.cheapVenueCostUsd);
  const withoutAdapter = cfg.manipulation.comparisonMultiples.map((m) => {
    const target = ref * m;
    const costs = costToPushUp(venues, target, ref);
    const borrow = S * target * c;
    const gain = Math.max(0, borrow - S * ref * (1 - stressDrop));
    return {
      multiple: m,
      targetUsd: target,
      cheapest: costs.cheapest,
      allVenuesGrossUsd: costs.allVenues.grossUsd,
      maxBorrowUsd: borrow,
      gainUsd: gain,
      ruleHolds: Math.max(0, costs.cheapest?.netUsd ?? 0) >= k * gain,
    };
  });
  const downward = cfg.manipulation.downwardMovesPct.map((m) => {
    const target = ref * (1 - m / 100);
    const costs = costToPushDown(venues, target, ref);
    return { movePct: m, targetUsd: target, cheapest: costs.cheapest, allVenuesNetUsd: costs.allVenues.netUsd };
  });
  const toLowBand = costToPushDown(venues, lowBandPrice, ref);
  // D12: the downward counterpart of B_max, measured only. Since D14 the adapter passes every
  // drop at once, so no band protects a borrower: one push of depth d for a single source record
  // can liquidate anyone with HF < 1 / (1 − d) at the fair price.
  const incentive = 1 + (1 - c) / 2;
  const protectedBand = 0;
  const safeHealthFactor = 1 / (1 - protectedBand);
  const downCheck = downwardLimit(downPoints.filter((p) => p.d > protectedBand), protectedBand, c, ref, k);
  const reportDepths = [...new Set([...cfg.manipulation.downwardMovesPct.map((m) => m / 100), ...(downCheck.worst ? [downCheck.worst.d] : [])])]
    .filter((d) => d > protectedBand && d < 1)
    .sort((x, y) => x - y);
  const downRulePoints = reportDepths.map((d) => {
    const cost = costToPushDown(venues, ref * (1 - d), ref).cheapest;
    const costUsd = Math.max(0, cost?.netUsd ?? 0);
    const gainUsd = S * maxProtectedLossPerToken(protectedBand, d, c) * ref;
    return { movePct: d * 100, targetUsd: ref * (1 - d), cheapest: cost, costUsd, gainUsd, ruleHolds: costUsd >= k * gainUsd };
  });
  const downwardRule = {
    safeHealthFactor,
    incentive,
    k,
    worst: downCheck.worst ? { movePct: downCheck.worst.d * 100, costUsd: downCheck.worst.costUsd, gainUsd: S * downCheck.worst.lossPerTokenUsd } : null,
    supplyCapWhereRuleHolds: downCheck.limitTokens,
    points: downRulePoints,
    ruleHolds: downCheck.limitTokens === null || downCheck.limitTokens >= S,
  };
  const worstText = downwardRule.worst
    ? ` The tightest depth is −${fmtNum(downwardRule.worst.movePct, 0)}%: one net push costs ${fmtUsd(downwardRule.worst.costUsd)}, the most it takes at this supply cap is ${fmtUsd(downwardRule.worst.gainUsd)}.`
    : '';
  findings.push(
    downwardRule.ruleHolds
      ? {
          code: 'DOWNWARD_BOUND',
          severity: 'info',
          source: 'engine',
          message: `Drops pass the adapter at once (D14), so a push down for one source record can liquidate any borrower below its margin; at every depth one such push costs ≥ ${k} × what it can take (one push, no arbitrage refill, Blend lot sizing; D12).${worstText}`,
        }
      : {
          code: 'DOWNWARD_UNBOUNDED',
          severity: 'warning',
          source: 'engine',
          message: `Downward manipulation is not bounded by cost here: drops pass the adapter at once (D14), so a push down for one source record can liquidate borrowers for less than ${k} × what it takes (one push, no arbitrage refill, Blend lot sizing).${worstText} ` +
            `The rule would hold up to a supply cap of ${fmtNum(downCheck.limitTokens ?? 0)} tokens. The adapter lets real drops through on purpose so liquidations keep running (D1, D14); B_max bounds only the upward side (D12). Below ${fmtPrice(lowBandPrice)} it emits price_below_band and the monitor alerts. Advise borrowers to keep a wide health-factor margin and watch the source against NAV.`,
        },
  );

  // --- Findings from the analysis ---------------------------------------------------------------
  if (cheapVenues.length > 0) {
    const first = cheapVenues[0]!;
    findings.push({
      code: 'CHEAP_VENUE',
      severity: 'warning',
      source: 'engine',
      message: `${cheapVenues.length} venue(s) can be pushed to the cap (${fmtPrice(capPrice)}) for under ${fmtUsd(cfg.manipulation.cheapVenueCostUsd)}, e.g. ${venueName(first)} for ${fmtUsd(first.grossUsd)}${first.free ? ' (no offers in the way)' : ''}. If the oracle reads that market, the source can be moved to the cap almost for free: only c_factor × (1 + cap) < 1 makes it unprofitable. Ask the oracle operator which markets feed this asset.`,
    });
  }
  const tripCheapest = toBand.cheapest;
  if (tripCheapest && tripCheapest.grossUsd < cfg.manipulation.cheapVenueCostUsd) {
    findings.push({
      code: 'BREAKER_CHEAP_TO_TRIP',
      severity: 'warning',
      source: 'engine',
      message: `Above ${fmtPrice(bandPrice)} the adapter answers the last good price: the newest in-band record of the past ${fmtNum(windowSecs / 60, 0)} min (D11) or the price a keeper last stored with poke (under 24 h old, at most the cap), else the cap (D15, D16). It never returns None there, so the push cannot halt liquidations. Pushing ${venueName(tripCheapest)} there costs ${fmtUsd(tripCheapest.grossUsd)}. Only poke stores a price (lastprice writes nothing, D16): without a keeper, a push held past the window gets the cap, which can delay the liquidation of a borrower whose fair price is far below it. A price just under the hard band is not caught at all and is answered as the cap (simulator hold-in-band).`,
    });
  }
  const worstDown = downward[downward.length - 1];
  if (worstDown?.cheapest && worstDown.cheapest.grossUsd < cfg.manipulation.cheapVenueCostUsd) {
    findings.push({
      code: 'DOWNWARD_CHEAP',
      severity: 'warning',
      source: 'engine',
      message: `Pushing ${venueName(worstDown.cheapest)} down ${worstDown.movePct}% costs ${fmtUsd(Math.max(0, worstDown.cheapest.netUsd))} net. Drops pass the adapter at once (D14), so one such push can liquidate positions with a health factor below ${fmtNum(1 / (1 - worstDown.movePct / 100), 2)}; below ${fmtPrice(lowBandPrice)} the adapter emits price_below_band and the monitor alerts.`,
    });
  }
  if (cLimitedByManipulation) {
    findings.push({
      code: 'C_FACTOR_LIMITED_BY_MANIPULATION',
      severity: 'info',
      source: 'engine',
      message: `c_factor is lowered from ${fmtNum(floorToStep(cHaircut, cfg.cFactor.step), 2)} to ${fmtNum(c, 2)} so that borrowing at the capped price stays below the stressed fair price.`,
    });
  }
  if (drift > 0) {
    const headroom = cap - (intervalMove + halfSpread + aboveRef);
    const days = headroom > 0 ? (headroom / drift) * 365 : 0;
    findings.push({
      code: 'REF_UPDATE_CADENCE',
      severity: headroom > 0 && days >= interval ? 'info' : 'warning',
      source: 'engine',
      message: `${assetClass} NAV is assumed to accrue ${fmtPct(drift, 1)} per year. After about ${fmtNum(days, 0)} days without a ref_price update, honest prices start to hit the cap and are clamped. Plan: update ref_price every ${fmtNum(interval, 0)} day(s).`,
    });
  }
  if (borrowShare < mu.maxUtilFloor * mu.smallShareOfFloor) {
    findings.push({
      code: 'POOL_LARGER_THAN_COLLATERAL',
      severity: 'info',
      source: 'engine',
      message: `RWA collateral can back at most ${fmtUsd(maxBorrow)} = ${fmtPct(borrowShare, 1)} of the ${fmtUsd(P)} pool; the rest of the USDC can only be borrowed against other collateral.`,
    });
  }

  if (sVol !== null && (binding === 'volume' || trades7d < cfg.supplyCap.minTrades7d)) {
    findings.push({
      code: 'THIN_MARKET',
      severity: 'warning',
      source: 'engine',
      message: `Thin market: ${fmtNum(card.markets.summary.volume7dToken)} ${symbol} (${fmtUsd(card.markets.summary.volume7dUsd)}) in ${trades7d} trades over 7 days. The supply cap is held to ${cfg.supplyCap.volumeDays} days of that volume (${fmtNum(sVol)} ${symbol}); it rises again only if trading picks up. A thin market is also a cheap one to print oracle prices in.`,
    });
  }

  const blocking: string[] = [];
  if (!(S > 0)) {
    if (binding === 'jump_risk') {
      findings.push({
        code: 'NO_BACKSTOP_FOR_ISSUER_RISK',
        severity: 'blocking',
        source: 'engine',
        message: `The issuer can freeze or claw back the token and the backstop (${fmtUsd(backstop ?? 0)}) covers no borrowing against it, so the supply cap is 0. Fund the backstop first.`,
      });
      blocking.push('NO_BACKSTOP_FOR_ISSUER_RISK');
    } else if (binding === 'manipulation') {
      findings.push({
        code: 'MANIPULATION_TOO_CHEAP',
        severity: 'blocking',
        source: 'engine',
        message: `Pushing the source to the cap costs less than ${k} × what it extracts at any supply cap: tokens can be bought below what borrowing at the cap pays for them.`,
      });
      blocking.push('MANIPULATION_TOO_CHEAP');
    } else if (binding === 'volume') {
      findings.push({
        code: 'NO_TRADED_MARKET',
        severity: 'blocking',
        source: 'engine',
        message: `${trades7d} trades in 7 days (under ${cfg.supplyCap.minTrades7d}) or no traded volume: the token has no market to price it or to liquidate into.`,
      });
      blocking.push('NO_TRADED_MARKET');
    } else if (binding === 'pool_size') {
      findings.push({ code: 'POOL_TOO_SMALL', severity: 'blocking', source: 'engine', message: 'The target pool size leaves no room for RWA-backed borrowing.' });
      blocking.push('POOL_TOO_SMALL');
    } else {
      findings.push({
        code: 'NO_LIQUIDATION_DEPTH',
        severity: 'blocking',
        source: 'engine',
        message: `The measured markets cannot absorb a liquidation within ${fmtPct(cfg.haircuts.maxLiquidationSlippage, 0)} average slippage at ${fmtPrice(ref)}.`,
      });
      blocking.push('NO_LIQUIDATION_DEPTH');
    }
  }
  if (c < cfg.cFactor.min) {
    findings.push({
      code: 'C_FACTOR_TOO_LOW',
      severity: 'blocking',
      source: 'engine',
      message: `Haircuts leave c_factor = ${fmtNum(c, 2)}, below the minimum ${cfg.cFactor.min}: too risky to be worth lending against.`,
    });
    blocking.push('C_FACTOR_TOO_LOW');
  }

  const analysis: Analysis = {
    prices: {
      refPriceUsd: ref,
      refSource,
      marketMidUsd: mid,
      oraclePriceUsd: oracle,
      halfSpread,
      capPriceUsd: capPrice,
      hardBandPriceUsd: bandPrice,
      oracleDecimals,
      sourceResolutionSecs: resolution,
      navOracleDeviation,
    },
    haircuts: {
      hVol: {
        value: hVol,
        dailyVolatility: sigma,
        volatilitySource: sigmaSource,
        observedDailyVolatility: observed,
        observedUpperDailyVolatility: observedUpper,
        bandDailyVolatility: bandSigma,
        excessKurtosis: kurtosis,
        zScoreNormal: z,
        zScore: zTail,
        studentDf: tail.df,
        liquidationDays: T,
      },
      hLiq: { value: hLiq, liquidatedTokens: S * share, proceedsUsd: sale.proceedsUsd, unsoldTokens: sale.unsold, worstPriceUsd: sale.worstPriceUsd },
      hIss: { value: hIss, freeze: hIssFreeze, clawback: hIssClawback },
      total: hVol + hLiq + hIss,
      cFactorFromHaircuts: cHaircut,
      cFactorManipulationLimit: cManip,
    },
    supplyCap: { candidates: { liquidity: sLiq, poolSize: sPool, manipulation: sManip, jumpRisk: sJump, volume: sVol }, binding, tokens: S },
    bounds: { maxBorrowUsd: maxBorrow, targetPoolSizeUsd: P, maxBorrowShareOfPool: borrowShare, worstCaseLossUsd: worstCaseLoss, jumpRisk },
    manipulation: {
      model: 'Cheapest single venue among SDEX pairs and classic AMMs with a USD-priced quote; net cost = USD paid − tokens bought × ref price.',
      stressDrop,
      breakEvenDrop,
      toCap: { ...toCap, gainUsd: gainToCap, k, ruleHolds: cheapestNetToCap >= k * gainToCap, ruleHoldsUpToDrop },
      toHardBand: toBand,
      cheapVenues,
      withoutAdapter,
      downward,
      downwardRule,
      window: { secs: windowSecs, lowBandPriceUsd: lowBandPrice, toLowBand },
    },
    venues: venues.map((v) => ({ id: v.id, kind: v.kind, bestBidUsd: v.bestBidUsd, bestAskUsd: v.bestAskUsd })),
  };
  return { gainToCap, breakEvenDrop, toLowBand, tripCheapest, blocking, analysis };
}

type ManipulationAnalysis = ReturnType<typeof analyzeManipulation>;

/** The on-chain configs and the rationale text of every recommendation, and the RECOMMENDED verdict. */
function buildRecommendations(s: Core & Volatility & AdapterSizing & SupplyCapSizing & ManipulationAnalysis): RiskReport {
  const { findings, P, S, T, aboveRef, analysis, assetClass, bandBps, bandPrice, bandSigma, binding, borrowShare, breakEvenDrop, c, cHaircut, cLimitedByManipulation, cManip, canClawback, canFreeze, cap, capBps, capNeededBps, capNoise, capPrice, card, cfg, cheapestNetToCap, dailyTokens, decimals, driftMove, gainToCap, hIss, hIssClawback, hIssFreeze, hLiq, hVol, halfSpread, interval, intervalMove, jump, jumpRisk, k, kurtosis, lowBandBps, lowBandPrice, maxAge, maxBorrow, maxUtil, mid, mu, observed, oracle, oracleDecimals, ref, refDailyDrift, refIntervalSecs, refSource, refStepBps, report, resolution, sJump, sLiq, sManip, sPool, sVol, setup, share, sigma, sigmaSource, stepsPerInterval, stressDrop, symbol, tail, toCap, toLowBand, tripCheapest, util, vol, windowSecs, worstCaseLoss, z, zTail } = s;
  // --- Recommendations -----------------------------------------------------------------------
  const minCollateralUsd = Math.max(cfg.minCollateral.floorUsd, cfg.minCollateral.liquidationFixedCostUsd / cfg.minCollateral.liquidatorProfitRate);
  const rw = cfg.rwaReserve;
  const reserve: ReserveConfigOnChain = {
    index: 0,
    decimals,
    c_factor: toBlendRatio(c),
    l_factor: 0,
    util: toBlendRatio(rw.util),
    max_util: toBlendRatio(rw.maxUtil),
    r_base: toBlendRatio(rw.rBase),
    r_one: toBlendRatio(rw.rOne),
    r_two: toBlendRatio(rw.rTwo),
    r_three: toBlendRatio(rw.rThree),
    reactivity: toBlendRatio(rw.reactivity),
    supply_cap: toFixedPoint(S, decimals),
    enabled: true,
  };
  const rwaAdapter: AdapterAssetConfigOnChain = {
    mode: 'Guarded',
    ref_price: toFixedPoint(ref, oracleDecimals),
    cap_bps: capBps,
    hard_band_bps: bandBps,
    low_band_bps: lowBandBps,
    window_secs: windowSecs,
    max_age_secs: maxAge,
    max_ref_step_bps: refStepBps,
    min_ref_interval_secs: refIntervalSecs,
  };
  const debtAdapter: AdapterAssetConfigOnChain = {
    mode: 'Fixed',
    ref_price: toFixedPoint(cfg.adapter.debtAssetRefPrice, oracleDecimals),
    cap_bps: 0,
    hard_band_bps: 0,
    low_band_bps: 0,
    window_secs: 0,
    max_age_secs: 0,
    // A USDC ref change is never routine: always through the 7-day queue.
    max_ref_step_bps: 0,
    min_ref_interval_secs: refIntervalSecs,
  };
  const errors = [...reserveConfigErrors(reserve), ...adapterConfigErrors(rwaAdapter), ...adapterConfigErrors(debtAdapter)];
  if (errors.length > 0) throw new Error(`risk engine produced an invalid on-chain config: ${errors.join('; ')}`);

  const cheapest = toCap.cheapest;
  const capExplain =
    capNeededBps < capBps
      ? `rounded up to ${capNeededBps} bps and raised to the ${cfg.adapter.minCapBps} bps minimum`
      : capNeededBps > capBps
        ? `limited to the ${cfg.adapter.maxCapBps} bps maximum`
        : `rounded up to ${capBps} bps`;
  const candidatesText = [
    `liquidity ${fmtNum(sLiq)} ${symbol}`,
    `pool size ${sPool === null ? 'no limit' : `${fmtNum(sPool)} ${symbol}`}`,
    `manipulation ${sManip === null ? 'no limit (nothing to gain at the cap)' : `${fmtNum(sManip)} ${symbol}`}`,
    `jump risk ${sJump === null ? (jump ? 'no limit' : 'no limit (issuer cannot freeze or claw back)') : `${fmtNum(sJump)} ${symbol}`}`,
    ...(sVol === null ? [] : [`traded volume ${fmtNum(sVol)} ${symbol} (${cfg.supplyCap.volumeDays} days of ${fmtNum(dailyTokens)} a day)`]),
  ].join('; ');

  const recommendations: Recommendations = {
    pool: {
      min_collateral: {
        value: minCollateralUsd,
        onChain: toFixedPoint(minCollateralUsd, oracleDecimals),
        unit: `USD of c_factor-weighted collateral, ${oracleDecimals} oracle decimals on-chain`,
        rationale: `Blend rejects a borrow or collateral withdrawal when the user's c_factor-weighted collateral is below min_collateral. A liquidation has a fixed cost of about ${fmtUsd(cfg.minCollateral.liquidationFixedCostUsd)} and a liquidator needs about ${fmtPct(cfg.minCollateral.liquidatorProfitRate, 1)} of the position, so positions below ${fmtUsd(cfg.minCollateral.liquidationFixedCostUsd)} / ${fmtPct(cfg.minCollateral.liquidatorProfitRate, 1)} = ${fmtUsd(cfg.minCollateral.liquidationFixedCostUsd / cfg.minCollateral.liquidatorProfitRate)} may never be liquidated (floor ${fmtUsd(cfg.minCollateral.floorUsd)}). Pool-wide setting (update_pool).`,
      },
    },
    rwaReserve: {
      c_factor: {
        value: c,
        onChain: reserve.c_factor,
        unit: 'ratio, 7 decimals on-chain',
        rationale:
          `c_factor = 1 − (h_vol + h_liq + h_iss) = 1 − (${fmtNum(hVol, 4)} + ${fmtNum(hLiq, 4)} + ${fmtNum(hIss, 2)}) = ${fmtNum(cHaircut, 4)}, rounded down to ${fmtNum(floorToStep(Math.min(cHaircut, cfg.cFactor.max), cfg.cFactor.step), 2)}. ` +
          `h_vol = ${fmtNum(zTail, 3)} × ${fmtPct(sigma, 3)} daily volatility (${volatilityExplain(sigmaSource, vol?.returns ?? 0, observed, assetClass)}) × √${fmtNum(T, T % 1 === 0 ? 0 : 2)} day(s) of liquidation time` +
          (tail.df !== null && zTail > z ? `; z widened from ${z} to ${fmtNum(zTail, 3)} for fat tails (Student-t, ${fmtNum(tail.df, 1)} df, from excess kurtosis ${fmtNum(kurtosis ?? 0, 1)}). ` : '. ') +
          `h_liq = ${fmtPct(hLiq, 2)} average loss selling the whole supply cap (${fmtNum(S * share)} ${symbol}) into today's bids at ${fmtPrice(ref)}. ` +
          `h_iss = ${fmtNum(hIssFreeze, 2)} (${canFreeze ? 'issuer can freeze' : 'no freeze'}) + ${fmtNum(hIssClawback, 2)} (${canClawback ? 'issuer can claw back' : 'no clawback'})${card.issuer ? '' : ', assumed because a custom contract may do both'}. ` +
          `Manipulation limit (1 − ${fmtPct(stressDrop)} stress drop − ${fmtPct(cfg.manipulation.safetyMargin, 0)} margin) / (1 + ${fmtPct(cap)} cap) = ${fmtNum(cManip, 2)}: ${cLimitedByManipulation ? 'binding' : 'not binding'}.`,
      },
      l_factor: {
        value: 0,
        onChain: 0,
        unit: 'ratio, 7 decimals on-chain',
        rationale:
          'The RWA is collateral only. l_factor = 0 makes borrowing it fail (the health check divides by l_factor), so the pool never lends the RWA out. It must be 0 from the start: Blend rejects a change from non-zero to 0 later.',
      },
      max_util: {
        value: rw.maxUtil,
        onChain: reserve.max_util,
        unit: 'ratio, 7 decimals on-chain',
        rationale: `Kept low (${fmtNum(rw.maxUtil, 2)}, util ${fmtNum(rw.util, 2)}). Blend checks max_util only on the reserve being borrowed, and l_factor = 0 already makes the RWA unborrowable, so today this changes nothing. It is the second line if l_factor is ever raised through the 7-day queue: at most ${fmtPct(rw.maxUtil, 0)} of the supplied ${symbol} could then be lent out, so collateral stays in the pool for liquidations and withdrawals.`,
      },
      supply_cap: {
        value: S,
        onChain: reserve.supply_cap,
        unit: `${symbol}, ${decimals} decimals on-chain`,
        rationale:
          `${fmtNum(S)} ${symbol} (${fmtUsd(S * ref)} at ${fmtPrice(ref)}), the smallest of: ${candidatesText}; rounded down to ${cfg.supplyCap.significantDigits} significant digits. Binding: ${binding.replace('_', ' ')}. ` +
          `Liquidity: the most that can be sold at once into today's SDEX bids and classic AMMs with at most ${fmtPct(cfg.haircuts.maxLiquidationSlippage, 0)} average loss${share < 1 ? `, divided by the ${fmtPct(share, 0)} assumed liquidated together` : ''}. ` +
          `Pool size: ${fmtUsd(P)} × ${mu.maxUtilCeiling} max utilization / (cap price ${fmtPrice(capPrice)} × c_factor ${fmtNum(c, 2)}). ` +
          (jumpRisk
            ? `Jump risk: a freeze or clawback makes every USDC borrowed against the RWA bad debt at once, so B_max is kept within the ${fmtUsd(jumpRisk.backstopUsd)} backstop × ${cfg.jumpRisk.backstopMultiple} (it covers ${fmtPct(jumpRisk.coverage, 0)} of B_max). `
            : '') +
          `This cap is what bounds borrowing: B_max = ${fmtNum(S)} × ${fmtPrice(capPrice)} × ${fmtNum(c, 2)} = ${fmtUsd(maxBorrow)}, however far the source price moves.`,
      },
      config: reserve,
    },
    debtReserve: {
      max_util: {
        value: maxUtil,
        onChain: toBlendRatio(maxUtil),
        unit: 'ratio, 7 decimals on-chain (USDC reserve)',
        rationale:
          `Blend checks max_util only on the reserve being borrowed, so this belongs on the USDC reserve. RWA collateral can back at most B_max = ${fmtUsd(maxBorrow)} = ${fmtPct(borrowShare, 1)} of the ${fmtUsd(P)} pool; ${fmtPct(borrowShare, 1)} rounded up to ${fmtNum(ceilToStep(borrowShare, mu.maxUtilStep), 2)}, within [${mu.maxUtilFloor}, ${mu.maxUtilCeiling}] → ${fmtNum(maxUtil, 2)}. ` +
          `Lenders can always withdraw ${fmtPct(1 - maxUtil, 0)} of the pool, and an oracle attack loses at most min(B_max, max_util × pool) = ${fmtUsd(worstCaseLoss)}.`,
      },
      util: {
        value: util,
        onChain: toBlendRatio(util),
        unit: 'ratio, 7 decimals on-chain (USDC reserve)',
        rationale: `Target utilization of the USDC rate curve: ${mu.utilToMaxUtil} × max_util, rounded down; Blend needs util < max_util and util ≤ 0.9. The other USDC rate fields are not sized by this engine.`,
      },
    },
    adapter: {
      rwa: {
        ref_price: {
          value: ref,
          onChain: rwaAdapter.ref_price,
          unit: `USD, ${oracleDecimals} oracle decimals on-chain`,
          rationale:
            refSource === 'reference_nav'
              ? `Issuer reference NAV ${fmtPrice(ref)}. Update it at least every ${fmtNum(interval, 0)} day(s); cap and band are relative to it.`
              : `No reference NAV was given, so the lower of the oracle (${oracle === null ? 'n/a' : fmtPrice(oracle)}) and the SDEX mid (${mid === null ? 'n/a' : fmtPrice(mid)}) is used: ${fmtPrice(ref)}. Replace it with the issuer's NAV before deploying and update it at least every ${fmtNum(interval, 0)} day(s); cap and band are relative to it.`,
        },
        cap_bps: {
          value: capBps,
          onChain: capBps,
          unit: 'bps above ref_price',
          rationale:
            `Cap price ${fmtPrice(capPrice)}: higher source prices are clamped to it. Normal upward deviation over one ref update interval = ${z} × ${fmtPct(bandSigma, 3)} × √${fmtNum(interval, 0)} + ${fmtPct(driftMove, 3)} NAV drift + ${fmtPct(halfSpread, 3)} half spread + ${fmtPct(aboveRef, 3)} market above ref = ${fmtPct(capNoise, 3)}, ${capExplain}. ` +
            `With c_factor ${fmtNum(c, 2)}, borrowing at the cap is worth ${fmtNum((1 + cap) * c, 3)} × ref, below the stressed fair price ${fmtNum(1 - stressDrop, 3)} × ref, so pushing the price to the cap gains nothing unless the fair price falls more than ${fmtPct(breakEvenDrop, 1)} below ref before ref_price is updated.`,
        },
        hard_band_bps: {
          value: bandBps,
          onChain: bandBps,
          unit: 'bps above ref_price',
          rationale:
            `Hard band at ${fmtPrice(bandPrice)}: max(${cfg.adapter.minHardBandBps} bps, ${cfg.adapter.hardBandCapMultiple} × cap)${bandBps === cfg.adapter.maxHardBandBps ? `, limited to ${cfg.adapter.maxHardBandBps} bps` : ''}. Above it the adapter answers the last good price (the window's newest in-band record, D11, or its stored last good price), else the cap (D15); it never returns None, so liquidations keep running. It only catches prices no honest market reaches. ` +
            `Cheapest venue to push above it: ${venueName(tripCheapest)}, ${fmtUsd(tripCheapest?.grossUsd ?? 0)} gross.`,
        },
        low_band_bps: {
          value: lowBandBps,
          onChain: lowBandBps,
          unit: 'bps below ref_price',
          rationale:
            `Lower band at ${fmtPrice(lowBandPrice)}: ${cfg.adapter.lowBandMoveMultiple} × (${fmtPct(intervalMove, 2)} stress move + ${fmtPct(halfSpread, 2)} half spread), within [${cfg.adapter.minLowBandBps}, ${cfg.adapter.maxLowBandBps}] bps. ` +
            `An alert line, not a breaker (D14): a price below it passes unchanged and at once, so liquidations keep running in a real drop, and lastprice emits price_below_band for the monitor. Cheapest venue to push below it: ${venueName(toLowBand.cheapest)}, ${fmtUsd(Math.max(0, toLowBand.cheapest?.netUsd ?? 0))} net.`,
        },
        window_secs: {
          value: windowSecs,
          onChain: windowSecs,
          unit: 'seconds',
          rationale: `Confirmation window (D11): min(${cfg.adapter.windowSecs} s, ${ADAPTER_WINDOW_RECORDS} records × ${resolution} s resolution, which is all the adapter reads). A price above the hard band falls back to the newest in-band source price of this window (capped), so pumping the source above the band no longer halts liquidations. Drops are never held back (D14).`,
        },
        max_age_secs: {
          value: maxAge,
          onChain: maxAge,
          unit: 'seconds',
          rationale: `${cfg.adapter.maxAgeResolutionMultiple} × the source's ${resolution} s resolution, within [${cfg.adapter.minMaxAgeSecs}, ${cfg.adapter.maxMaxAgeSecs}] s. Older prices return None (fail closed). Blend's own limit is 86,400 s; the adapter returns the source timestamp unchanged.`,
        },
        max_ref_step_bps: {
          value: refStepBps,
          onChain: refStepBps,
          unit: 'bps of ref_price, per step',
          rationale: `Largest ref_price change the ref updater can make at once, with no timelock (D13): one ${fmtNum(interval, 0)}-day update interval's stress move ${fmtPct(intervalMove, 2)} + NAV drift ${fmtPct(driftMove, 3)}, spread over the ${stepsPerInterval} steps that min_ref_interval_secs allows in it, within [${cfg.adapter.minRefStepBps}, ${cfg.adapter.maxRefStepBps}] bps. Routine NAV updates fit; anything larger waits 7 days in the queue, where the guardian can cancel it. Worst case with a misused ref updater key: ${fmtPct(refDailyDrift, 1)} per day upward. Downward it can cut the ref at once only as far as the fresh source price allows (D16), and a fixed asset's ref never moves without the queue; the admin or the guardian revokes the key at once.`,
        },
        min_ref_interval_secs: {
          value: refIntervalSecs,
          onChain: refIntervalSecs,
          unit: 'seconds',
          rationale: `Shortest time between two immediate ref_price steps (D13), the adapter's ${fmtNum(refIntervalSecs / 3600, 0)}-hour minimum. A real NAV change can be followed within hours, so the price stays inside the band and Blend does not keep seeing a stale last good price; the step size and this interval are structural settings behind the 7-day queue.`,
        },
        config: rwaAdapter,
      },
      debt: {
        config: debtAdapter,
        rationale: `USDC in Fixed mode at ${fmtPrice(cfg.adapter.debtAssetRefPrice)} (D2): the adapter never asks the source for it, so the debt side cannot be pushed down to inflate borrowing. This makes B_max = supply_cap × cap price × c_factor exact. A USDC de-peg is an accepted risk.`,
      },
    },
  };
  report.recommendations = recommendations;

  const ruleText = analysis.manipulation.toCap.ruleHolds
    ? gainToCap === 0
      ? `pushing the source to the cap gains nothing (cheapest venue ${venueName(cheapest)}: ${fmtUsd(cheapestNetToCap)} net)`
      : `cost ${fmtUsd(cheapestNetToCap)} ≥ ${k} × gain ${fmtUsd(gainToCap)}`
    : `cost ${fmtUsd(cheapestNetToCap)} < ${k} × gain ${fmtUsd(gainToCap)}`;
  report.verdict = {
    status: 'RECOMMENDED',
    summary: `Collateral with c_factor ${fmtNum(c, 2)} and supply cap ${fmtNum(S)} ${symbol}; borrowing against it is bounded by ${fmtUsd(maxBorrow)}.`,
    reasons: [
      `No red line is triggered with the declared setup (adapter: ${setup.usesAegisAdapter}).`,
      `Manipulation rule holds: ${ruleText}.`,
      ...findings.filter((f) => f.severity === 'warning').map((f) => `${f.code}: ${f.message}`),
    ],
  };
  return report;
}

function volatilityExplain(source: Analysis['haircuts']['hVol']['volatilitySource'], returns: number, point: number | null, assetClass: AssetClass): string {
  switch (source) {
    case 'observed':
      return `observed on the USD pair, ${returns} hourly returns`;
    case 'observed_upper_bound':
      return `95% upper bound of the ${fmtPct(point ?? 0, 3)} observed on the USD pair, ${returns} hourly returns`;
    case 'override':
      return 'given';
    default:
      return `${assetClass} floor`;
  }
}

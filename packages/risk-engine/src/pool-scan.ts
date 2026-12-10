/**
 * Pool scan: a safety score for an existing Blend v2 pool (docs/INTERFACES.md
 * §21.6). Pure: it takes a pool snapshot (analyzer `readBlendPool`) and, for
 * each collateral reserve, an optional analyzer risk card, and returns
 * findings and a grade. Read-only and one-shot; nothing is configured.
 *
 * The central question is the YieldBlox one: if the oracle price of a
 * collateral reserve were pushed k×, how much could be borrowed out of the
 * pool, and what would pushing it cost on the cheapest Stellar venue?
 *
 * Attack model (per collateral reserve R, price p, c_factor c):
 * - What can be borrowed: every other enabled reserve with l_factor > 0, up to
 *   max_util (Blend checks it on the borrowed reserve): avail = supply × max_util − liabilities.
 * - Borrowing a USD of reserve B uses 1 / l_B of borrowing power, so the
 *   attacker borrows the highest l_factor first. Power = q × k × p × c.
 * - q (tokens supplied) is limited by the room under R's supply cap.
 * - Cost = q × p (the collateral is abandoned) + the net cost of pushing the
 *   cheapest venue to k × the fair price (overpayment against fair value).
 * - Profit = what is borrowed − cost. Positive at any k: the pool can be drained
 *   for profit, as YieldBlox was.
 */
import { BLEND_MAX_PRICE_AGE_SECS, type BlendPoolSnapshot, type BlendReserveSnapshot, type RiskCard } from '@aegisfi/analyzer';
import type { RiskConfig } from './config.ts';
import { buildVenues, costToPushUp } from './market.ts';

export const POOL_SCAN_SCHEMA = 'aegisfi.pool-scan';
export const POOL_SCAN_SCHEMA_VERSION = '1.0.0';

export type ScanSeverity = 'critical' | 'high' | 'warning' | 'info';
export type ScanGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface ScanFinding {
  severity: ScanSeverity;
  code: string;
  /** Reserve asset (contract id), or null for the pool. */
  asset: string | null;
  message: string;
}

/** Market data for one collateral reserve: an analyzer card, or why there is none. */
export type ReserveMarket = { card: RiskCard } | { skipped: string; deep?: boolean };

export interface PumpStep {
  multiple: number;
  /** Tokens needed to borrow everything that can be borrowed at this price. */
  tokensNeeded: number;
  /** Tokens that can be supplied (limited by the supply cap). */
  tokensUsed: number;
  capBinds: boolean;
  gainUsd: number;
  collateralCostUsd: number;
  /** Net cost of pushing the cheapest venue to k × fair; null when unknown or not relevant. */
  manipulationCostUsd: number | null;
  manipulationLowerBound: boolean;
  cheapestVenue: string | null;
  /** gain − collateral − manipulation; null when the manipulation cost is unknown. */
  profitUsd: number | null;
}

export interface PumpAnalysis {
  /** Sum of what can be borrowed from the other reserves, at oracle prices. */
  drainableUsd: number;
  steps: PumpStep[];
  /** Smallest multiple at which the attack pays, if any. */
  breakEvenMultiple: number | null;
  /** Largest profit over the multiples, if costs are known. */
  maxProfit: { multiple: number; profitUsd: number } | null;
  /**
   * What an adapter capping this price at ref × (1 + cap) would leave
   * borrowable with the current supply cap (cap = adapter.minCapBps).
   */
  withAdapter: { capBps: number; maxBorrowUsd: number; supplyCapBinds: boolean };
}

export interface ReserveScan {
  asset: string;
  name: string | null;
  decimals: number;
  cFactor: number;
  lFactor: number;
  maxUtil: number;
  enabled: boolean;
  priceUsd: number | null;
  priceAgeSecs: number | null;
  suppliedTokens: number;
  suppliedUsd: number | null;
  borrowedUsd: number | null;
  /** What can still be borrowed from this reserve (max_util), USD. */
  availableUsd: number | null;
  supplyCapTokens: number;
  capRoomTokens: number;
  isCollateral: boolean;
  market: {
    analyzed: boolean;
    skippedReason: string | null;
    midPriceUsd: number | null;
    oracleKind: string | null;
    cardVerdict: string | null;
    triggeredRedLines: string[];
  } | null;
  pump: PumpAnalysis | null;
}

export interface PoolScanReport {
  schema: typeof POOL_SCAN_SCHEMA;
  schemaVersion: typeof POOL_SCAN_SCHEMA_VERSION;
  generatedAt: string;
  network: string;
  pool: string;
  label: string | null;
  ledger: { sequence: number; timestamp: number };
  status: { code: number; name: string; borrowingEnabled: boolean };
  oracle: { address: string; decimals: number | null; base: string | null };
  grade: ScanGrade;
  summary: string;
  totals: { suppliedUsd: number; borrowedUsd: number; availableToBorrowUsd: number };
  backstop: { id: string; valueUsd: number; q4wShare: number; coverage: number | null } | null;
  reserves: ReserveScan[];
  findings: ScanFinding[];
  assumptions: string[];
  limitations: string[];
}

const ASSUMPTIONS = [
  'Oracle prices are taken as USD (Blend reads one base for every asset; on mainnet the base is usually USDC).',
  'The attacker can buy the collateral it supplies at the fair price; holder concentration may make that harder.',
  'Pushing the price costs the cheapest single venue\'s overpayment against fair value: the oracle may read any one venue.',
  'Borrowing follows Blend v2: power = collateral × c_factor, a borrow of B uses amount / l_factor_B, and max_util is checked on the borrowed reserve.',
  'The backstop is valued with its own token spot price (5 × USDC per LP token, fees ignored).',
];

const LIMITATIONS = [
  'One snapshot: no history of parameter changes, queued reserve changes or past liquidations.',
  'Health-factor margin (1.0000100), interest during the attack and liquidation auctions are ignored.',
  'Only Stellar venues are costed; an oracle that aggregates off-chain venues is marked as such and its manipulation cost is not estimated.',
  'Downward manipulation (forcing liquidations) is not scored.',
];

const units = (v: bigint, decimals: number) => Number(v) / 10 ** decimals;

interface Borrowable {
  asset: string;
  lFactor: number;
  availableUsd: number;
}

/** USD that `powerUsd` of collateral base can borrow, taking the highest l_factor first. */
export function borrowGain(powerUsd: number, borrowables: Borrowable[]): number {
  let power = powerUsd;
  let gain = 0;
  for (const b of [...borrowables].sort((x, y) => y.lFactor - x.lFactor)) {
    if (!(power > 0)) break;
    const take = Math.min(b.availableUsd, power * b.lFactor);
    gain += take;
    power -= take / b.lFactor;
  }
  return gain;
}

/** Collateral base (USD × c_factor) needed to borrow everything. */
export function powerToDrain(borrowables: Borrowable[]): number {
  return borrowables.reduce((s, b) => s + b.availableUsd / b.lFactor, 0);
}

function grade(findings: ScanFinding[]): ScanGrade {
  const has = (s: ScanSeverity) => findings.some((f) => f.severity === s);
  if (has('critical')) return 'F';
  if (has('high')) return 'D';
  if (has('warning')) return 'C';
  if (has('info')) return 'B';
  return 'A';
}

/** `XLM`, the asset code, or the contract id. */
export function shortLabel(name: string | null, asset: string): string {
  if (name === 'native') return 'XLM';
  if (name && name.includes(':')) return name.split(':')[0]!;
  return name ?? `${asset.slice(0, 6)}…${asset.slice(-4)}`;
}

const usd = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;

export interface ScanOptions {
  network: string;
  label?: string | null;
  /** Analyzer card (or skip reason) per collateral reserve asset. */
  markets?: Map<string, ReserveMarket>;
  /** What the pool's oracle is made from, if known (overrides the cards). */
  oracleKind?: string | null;
  now?: Date | undefined;
}

export function scanPool(snapshot: BlendPoolSnapshot, config: RiskConfig, opts: ScanOptions): PoolScanReport {
  const findings: ScanFinding[] = [];
  const add = (severity: ScanSeverity, code: string, asset: string | null, message: string) => findings.push({ severity, code, asset, message });
  const ps = config.poolScan;
  const now = snapshot.ledger.timestamp;
  const status = snapshot.config.status;
  const borrowingEnabled = status <= 1;
  const oracleDecimals = snapshot.oracle.decimals;

  if (oracleDecimals === null) {
    add('critical', 'ORACLE_DECIMALS_FAILED', null, `The oracle's decimals() failed (${snapshot.oracle.error ?? 'no answer'}): Blend reads it in every action that prices assets.`);
  }
  if (!borrowingEnabled) {
    add(
      status >= 4 ? 'warning' : 'info',
      'POOL_NOT_ACTIVE',
      null,
      `Pool status ${status} (${snapshot.config.statusName}): borrowing is off${status >= 4 ? ' and so is supplying' : ''}. Exposure below returns if the pool is set active again.`,
    );
  }

  // Per-reserve figures.
  const reserves: ReserveScan[] = snapshot.reserves.map((r) => reserveFigures(r, oracleDecimals, now));
  for (const r of reserves) {
    const raw = snapshot.reserves.find((x) => x.asset === r.asset)!;
    const label = shortLabel(r.name, r.asset);
    if (!r.enabled) add('info', 'RESERVE_DISABLED', r.asset, `${label} is disabled: no new supply or borrowing.`);
    if (oracleDecimals !== null && r.priceUsd === null) {
      add(
        'critical',
        'PRICE_MISSING',
        r.asset,
        raw.priceError
          ? `The oracle's lastprice for ${label} failed (${raw.priceError}): every Blend action that prices this asset fails.`
          : `The oracle returns no price for ${label}: Blend unwraps it, so borrowing, withdrawing collateral and liquidations fail for every holder.`,
      );
    } else if (r.priceAgeSecs !== null && r.priceAgeSecs > BLEND_MAX_PRICE_AGE_SECS) {
      add('critical', 'PRICE_STALE', r.asset, `${label}'s price is ${Math.round(r.priceAgeSecs / 3600)} h old: Blend rejects prices older than 24 h (#1210).`);
    } else if (r.priceAgeSecs !== null && r.priceAgeSecs > ps.staleWarnSecs) {
      add('warning', 'PRICE_AGING', r.asset, `${label}'s price is ${Math.round(r.priceAgeSecs / 60)} min old (warning above ${Math.round(ps.staleWarnSecs / 60)} min).`);
    }
  }

  const borrowablesExcept = (asset: string): Borrowable[] =>
    reserves
      .filter((b) => b.asset !== asset && b.enabled && b.lFactor > 0 && b.availableUsd !== null && b.availableUsd > 0)
      .map((b) => ({ asset: b.asset, lFactor: b.lFactor, availableUsd: b.availableUsd! }));

  for (const r of reserves) {
    if (!r.isCollateral || r.priceUsd === null || !(r.priceUsd > 0)) continue;
    const label = shortLabel(r.name, r.asset);
    const market = opts.markets?.get(r.asset) ?? null;
    const card = market && 'card' in market ? market.card : null;
    const oracleKind = opts.oracleKind ?? card?.priceSource.kind ?? null;
    r.market = {
      analyzed: card !== null,
      skippedReason: market && 'skipped' in market ? market.skipped : market ? null : 'not requested',
      midPriceUsd: card?.markets.summary.midPriceUsd ?? null,
      oracleKind,
      cardVerdict: card?.verdict.status ?? null,
      triggeredRedLines: card ? card.redLines.filter((l) => l.status === 'triggered').map((l) => l.id) : [],
    };

    const borrowables = borrowablesExcept(r.asset);
    const pump = pumpAnalysis(r, borrowables, card, oracleKind, config);
    r.pump = pump;
    // On-ice (2-3) can turn active again through update_status alone, so only a
    // frozen pool (4-5) or one still in setup (6) softens the exposure findings.
    const softened = status >= 4;
    const sev = (s: ScanSeverity): ScanSeverity => (!softened ? s : s === 'critical' || s === 'high' ? 'warning' : s);
    const off = borrowingEnabled ? '' : ' (borrowing is off while the pool is not active)';
    const follows = (venue: string | null) =>
      oracleKind === 'dex' ? '' : ` if the oracle follows ${venue ?? 'that venue'} (oracle kind: ${oracleKind ?? 'unknown'}; pass --oracle-kind if known)`;
    const deep = market !== null && 'skipped' in market && market.deep === true;

    if (pump.drainableUsd <= 0) {
      add('info', 'NOTHING_TO_BORROW', r.asset, `Nothing can be borrowed against ${label} right now; the exposure grows with deposits.`);
    } else if (pump.breakEvenMultiple !== null && pump.maxProfit) {
      const best = pump.steps.find((s) => s.multiple === pump.maxProfit!.multiple)!;
      add(
        sev('critical'),
        'PROFITABLE_PUMP',
        r.asset,
        `Pushing ${label}'s price ${pump.breakEvenMultiple}× already pays${follows(best.cheapestVenue)}. At ${best.multiple}×: pushing ${best.cheapestVenue ?? 'the cheapest venue'} costs ${usd(best.manipulationCostUsd ?? 0)}${best.manipulationLowerBound ? ' or more' : ''}, the collateral ${usd(best.collateralCostUsd)}, and ${usd(best.gainUsd)} can be borrowed: profit ${usd(pump.maxProfit.profitUsd)}${off}.`,
      );
    } else {
      const cheap = pump.steps.find((s) => s.manipulationCostUsd !== null && s.manipulationCostUsd + s.collateralCostUsd < config.manipulation.k * s.gainUsd);
      if (cheap) {
        add(
          sev('high'),
          'CHEAP_PUMP',
          r.asset,
          `At ${cheap.multiple}× the attack costs ${usd(cheap.manipulationCostUsd! + cheap.collateralCostUsd)} for ${usd(cheap.gainUsd)} borrowed: below the k = ${config.manipulation.k} margin${off}.`,
        );
      }
      const top = pump.steps[pump.steps.length - 1]!;
      if (deep && !top.capBinds) {
        add(
          'info',
          'DEEP_MARKET_NOT_COSTED',
          r.asset,
          `${label} has a deep market and was not costed; only an oracle failure could move it. At ${top.multiple}× the supply cap would not stop ${usd(top.gainUsd)} being borrowed.`,
        );
      } else if (pump.steps.every((s) => s.manipulationCostUsd === null) && oracleKind !== 'aggregated' && !top.capBinds) {
        add(
          sev('high'),
          'EXPOSURE_UNMEASURED',
          r.asset,
          `${label} has no measured market (${r.market.skippedReason ?? 'no venues'}) and its supply cap does not bind: an oracle failure at ${top.multiple}× could borrow ${usd(top.gainUsd)} of ${usd(pump.drainableUsd)}${off}.`,
        );
      }
    }
    if (pump.drainableUsd > 0) {
      add(
        pump.withAdapter.supplyCapBinds ? 'info' : 'warning',
        pump.withAdapter.supplyCapBinds ? 'ADAPTER_BOUND' : 'SUPPLY_CAP_DOES_NOT_BIND',
        r.asset,
        pump.withAdapter.supplyCapBinds
          ? `With a ${pump.withAdapter.capBps / 100}% price cap (AegisFi adapter) the current supply cap limits borrowing against ${label} to ${usd(pump.withAdapter.maxBorrowUsd)}.`
          : `${label}'s supply cap (${Math.round(r.supplyCapTokens).toLocaleString('en-US')} tokens) is above what draining the pool needs: even a price cap would not bound the loss; size it with the risk engine.`,
      );
    }
    if (oracleKind === 'dex') {
      add('warning', 'DEX_FED_ORACLE', r.asset, `${label} is priced from Stellar DEX trades (the feed YieldBlox was exploited through).`);
    }
    if (card && card.priceSource.deviationFromMarketPct !== null && Math.abs(card.priceSource.deviationFromMarketPct) / 100 > config.prices.maxOracleMarketDeviation) {
      add('warning', 'ORACLE_MARKET_DEVIATION', r.asset, `${label}'s oracle price is ${card.priceSource.deviationFromMarketPct.toFixed(1)}% from the market mid.`);
    }
    if (r.market.triggeredRedLines.length > 0) {
      add('warning', 'TOKEN_RED_LINES', r.asset, `${label} triggers red lines as collateral without an adapter: ${r.market.triggeredRedLines.join(', ')}.`);
    }
  }

  // Backstop.
  const totals = {
    suppliedUsd: reserves.reduce((s, r) => s + (r.suppliedUsd ?? 0), 0),
    borrowedUsd: reserves.reduce((s, r) => s + (r.borrowedUsd ?? 0), 0),
    availableToBorrowUsd: reserves.reduce((s, r) => s + (r.enabled && r.lFactor > 0 ? (r.availableUsd ?? 0) : 0), 0),
  };
  let backstop: PoolScanReport['backstop'] = null;
  if (snapshot.backstop) {
    const b = snapshot.backstop;
    const coverage = totals.borrowedUsd > 0 ? b.valueUsd / totals.borrowedUsd : null;
    backstop = { id: b.id, valueUsd: b.valueUsd, q4wShare: b.q4wShare, coverage };
    if (b.valueUsd < ps.backstopEmptyUsd) {
      add(
        'high',
        'BACKSTOP_EMPTY',
        null,
        `The backstop ${b.id} is worth ${usd(b.valueUsd)}: ${Math.round(Number(b.tokens) / 1e7).toLocaleString('en-US')} LP tokens at the backstop's own spot price of $${b.tokenSpotPrice}. Bad debt falls on lenders.`,
      );
    } else if (coverage !== null && coverage < ps.backstopMinCoverage) {
      add('warning', 'BACKSTOP_THIN', null, `The backstop (${usd(b.valueUsd)}) covers ${(coverage * 100).toFixed(1)}% of borrowing (${usd(totals.borrowedUsd)}).`);
    }
    if (b.q4wShare >= ps.maxQ4wShare) {
      add('warning', 'BACKSTOP_QUEUED', null, `${(b.q4wShare * 100).toFixed(1)}% of the backstop is queued for withdrawal (Blend needs < 50% to set the pool active).`);
    }
  } else {
    add('info', 'BACKSTOP_UNKNOWN', null, snapshot.backstopError ? `Backstop not read: ${snapshot.backstopError}` : 'Backstop not read (no backstop address).');
  }

  const order: Record<ScanSeverity, number> = { critical: 0, high: 1, warning: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  const g = grade(findings);
  const worst = findings[0];
  return {
    schema: POOL_SCAN_SCHEMA,
    schemaVersion: POOL_SCAN_SCHEMA_VERSION,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    network: opts.network,
    pool: snapshot.pool,
    label: opts.label ?? null,
    ledger: snapshot.ledger,
    status: { code: status, name: snapshot.config.statusName, borrowingEnabled },
    oracle: { address: snapshot.config.oracle, decimals: oracleDecimals, base: snapshot.oracle.base },
    grade: g,
    summary: `Grade ${g}: ${findings.filter((f) => f.severity === 'critical').length} critical, ${findings.filter((f) => f.severity === 'high').length} high, ${findings.filter((f) => f.severity === 'warning').length} warnings.${worst && worst.severity !== 'info' ? ` Worst: ${worst.code}.` : ''}`,
    totals,
    backstop,
    reserves,
    findings,
    assumptions: ASSUMPTIONS,
    limitations: LIMITATIONS,
  };
}

function reserveFigures(r: BlendReserveSnapshot, oracleDecimals: number | null, now: number): ReserveScan {
  const d = r.config.decimals;
  const supplied = units(r.totalSupply, d);
  const borrowed = units(r.totalLiabilities, d);
  const price = r.price && oracleDecimals !== null && r.price.raw > 0n ? units(r.price.raw, oracleDecimals) : null;
  const capTokens = units(r.config.supplyCap, d);
  const availTokens = Math.max(0, supplied * r.config.maxUtil - borrowed);
  return {
    asset: r.asset,
    name: r.name,
    decimals: d,
    cFactor: r.config.cFactor,
    lFactor: r.config.lFactor,
    maxUtil: r.config.maxUtil,
    enabled: r.config.enabled,
    priceUsd: price,
    priceAgeSecs: r.price ? now - r.price.timestamp : null,
    suppliedTokens: supplied,
    suppliedUsd: price === null ? null : supplied * price,
    borrowedUsd: price === null ? null : borrowed * price,
    availableUsd: price === null ? null : availTokens * price,
    supplyCapTokens: capTokens,
    capRoomTokens: Math.max(0, capTokens - supplied),
    isCollateral: r.config.enabled && r.config.cFactor > 0,
    market: null,
    pump: null,
  };
}

function pumpAnalysis(r: ReserveScan, borrowables: Borrowable[], card: RiskCard | null, oracleKind: string | null, config: RiskConfig): PumpAnalysis {
  const p = r.priceUsd!;
  const c = r.cFactor;
  const drainableUsd = borrowables.reduce((s, b) => s + b.availableUsd, 0);
  const need = powerToDrain(borrowables);
  // Stellar venues only matter if the oracle reads them.
  const venues = card && oracleKind !== 'aggregated' ? buildVenues(card) : [];
  const fair = card?.markets.summary.midPriceUsd ?? p;
  const steps: PumpStep[] = config.poolScan.pumpMultiples.map((k) => {
    const tokensNeeded = need / (k * p * c);
    const tokensUsed = Math.min(tokensNeeded, r.capRoomTokens);
    const gainUsd = borrowGain(tokensUsed * k * p * c, borrowables);
    // The attacker buys the collateral at the fair (market) price, not at the oracle's.
    const collateralCostUsd = tokensUsed * fair;
    let manipulationCostUsd: number | null = null;
    let lowerBound = false;
    let cheapestVenue: string | null = null;
    if (venues.length > 0) {
      const cheapest = costToPushUp(venues, k * fair, fair).cheapest;
      if (cheapest) {
        manipulationCostUsd = Math.max(0, cheapest.netUsd);
        lowerBound = cheapest.lowerBound;
        cheapestVenue = cheapest.venue;
      }
    }
    return {
      multiple: k,
      tokensNeeded,
      tokensUsed,
      // The cap binds when it keeps a real share of the drainable USDC out of reach.
      capBinds: tokensUsed < tokensNeeded * (1 - config.poolScan.capBindsMinShare),
      gainUsd,
      collateralCostUsd,
      manipulationCostUsd,
      manipulationLowerBound: lowerBound,
      cheapestVenue,
      profitUsd: manipulationCostUsd === null ? null : gainUsd - collateralCostUsd - manipulationCostUsd,
    };
  });
  const paying = steps.filter((s) => s.profitUsd !== null && s.profitUsd > 0);
  const best = paying.reduce<PumpStep | null>((m, s) => (m === null || s.profitUsd! > m.profitUsd! ? s : m), null);
  const capBps = config.adapter.minCapBps;
  const capPower = r.supplyCapTokens * p * (1 + capBps / 10_000) * c;
  return {
    drainableUsd,
    steps,
    breakEvenMultiple: paying[0]?.multiple ?? null,
    maxProfit: best ? { multiple: best.multiple, profitUsd: best.profitUsd! } : null,
    withAdapter: { capBps, maxBorrowUsd: borrowGain(capPower, borrowables), supplyCapBinds: capPower < need },
  };
}

export function scanSummary(r: PoolScanReport): string {
  const lines = [
    `${r.label ? `${r.label} ` : ''}${r.pool} (${r.network}) — grade ${r.grade}`,
    `Status ${r.status.code} (${r.status.name}); oracle ${r.oracle.address} (${r.oracle.decimals ?? '?'} decimals${r.oracle.base ? `, base ${r.oracle.base}` : ''})`,
    `Supplied ${usd(r.totals.suppliedUsd)}, borrowed ${usd(r.totals.borrowedUsd)}, still borrowable ${usd(r.totals.availableToBorrowUsd)}${r.backstop ? `; backstop ${usd(r.backstop.valueUsd)} (${(r.backstop.q4wShare * 100).toFixed(1)}% queued)` : ''}`,
    '',
    'Collateral reserves:',
  ];
  for (const x of r.reserves.filter((x) => x.isCollateral)) {
    const pump = x.pump;
    const top = pump?.steps[pump.steps.length - 1];
    lines.push(
      `  ${shortLabel(x.name, x.asset)}: c ${x.cFactor}, price ${x.priceUsd ?? '—'}, supplied ${x.suppliedUsd === null ? '—' : usd(x.suppliedUsd)}` +
        (pump && top
          ? `; at ${top.multiple}× → ${usd(top.gainUsd)} borrowable${pump.breakEvenMultiple !== null ? `, pays from ${pump.breakEvenMultiple}×` : ''}; with adapter ≤ ${usd(pump.withAdapter.maxBorrowUsd)}`
          : ''),
    );
  }
  lines.push('', 'Findings:');
  for (const f of r.findings) lines.push(`  [${f.severity}] ${f.code}: ${f.message}`);
  return `${lines.join('\n')}\n`;
}

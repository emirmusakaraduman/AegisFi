/**
 * NAV cross-check (D17 groundwork): the pure part.
 *
 * A market feed (the adapter's source, e.g. Reflector's Stellar DEX feed) and
 * a NAV feed (e.g. RedStone's SEP-40 feed, whose USTRY records accrue like a
 * NAV, docs/INTERFACES.md §27) answer the same question from two sides. A push
 * on the market moves only the first; an issuer event moves the market first
 * and the NAV late or never. This module only measures: how far apart the two
 * are, how old each is, and which way they disagree. Nothing here changes a
 * price. status-checks.ts turns one comparison into findings; nav-watch.ts
 * logs comparisons on mainnet so D17's thresholds come from data.
 */

/** A SEP-40 record with the feed's decimals. */
export interface Quote {
  price: bigint;
  timestamp: number;
  decimals: number;
}

export function quoteValue(q: Quote): number {
  return Number(q.price) / 10 ** q.decimals;
}

/** Signed distance of the market from the NAV, in bps: negative = market below NAV. */
export function divergenceBps(market: number, nav: number): number | null {
  if (!(nav > 0) || !(market > 0)) return null;
  return Math.round((market / nav - 1) * 10_000);
}

export interface NavThresholds {
  /** |divergence| at or above this: warning. */
  warnBps: number;
  /** |divergence| at or above this: alert. */
  alertBps: number;
  /** A NAV record older than this (s) is not judged (RedStone USTRY heartbeat 43,200 s + slack). */
  navMaxAgeSecs: number;
}

export const DEFAULT_NAV_THRESHOLDS: NavThresholds = {
  warnBps: 200,
  alertBps: 500,
  navMaxAgeSecs: 2 * 43_200,
};

export type NavVerdict = 'agree' | 'warn' | 'alert' | 'nav_stale' | 'no_data';

export interface NavComparison {
  market: number | null;
  nav: number | null;
  divergenceBps: number | null;
  marketAgeSecs: number | null;
  navAgeSecs: number | null;
  verdict: NavVerdict;
}

/**
 * Compare a market price (already in USD) with a NAV quote at `now`. The
 * market's own staleness is the adapter's business (SOURCE_STALE); only the
 * NAV's age decides whether the comparison means anything.
 */
export function compareToNav(
  market: { value: number; timestamp: number } | null,
  nav: { value: number; timestamp: number } | null,
  now: number,
  t: NavThresholds = DEFAULT_NAV_THRESHOLDS,
): NavComparison {
  const base: NavComparison = {
    market: market?.value ?? null,
    nav: nav?.value ?? null,
    divergenceBps: market && nav ? divergenceBps(market.value, nav.value) : null,
    marketAgeSecs: market ? now - market.timestamp : null,
    navAgeSecs: nav ? now - nav.timestamp : null,
    verdict: 'no_data',
  };
  if (!market || !nav || base.divergenceBps === null) return base;
  if (now - nav.timestamp > t.navMaxAgeSecs) return { ...base, verdict: 'nav_stale' };
  const d = Math.abs(base.divergenceBps);
  return { ...base, verdict: d >= t.alertBps ? 'alert' : d >= t.warnBps ? 'warn' : 'agree' };
}

/** One logged comparison (nav-watch.ts JSONL line). */
export interface NavSample {
  /** Unix seconds of the read (ledger close time). */
  at: number;
  asset: string;
  label: string;
  /** Market price in USD (DEX price × USDC/USD when the market is quoted in USDC). */
  market: number | null;
  marketTs: number | null;
  nav: number | null;
  navTs: number | null;
  divergenceBps: number | null;
}

export interface NavSummary {
  label: string;
  samples: number;
  /** Samples with both prices and a fresh NAV. */
  compared: number;
  minDivergenceBps: number | null;
  maxDivergenceBps: number | null;
  /** 95th percentile of |divergence|. */
  p95AbsDivergenceBps: number | null;
  /** Share of compared samples at or above the warning / alert level. */
  warnShare: number | null;
  alertShare: number | null;
  /** Distinct NAV timestamps seen, and the widest gap between consecutive ones (s). */
  navUpdates: number;
  navMaxGapSecs: number | null;
  /** Oldest NAV age seen at a read (s). */
  navMaxAgeSecs: number | null;
  firstAt: number | null;
  lastAt: number | null;
}

/** Per-asset statistics over logged samples: what D17's thresholds will be set from. */
export function summarize(samples: NavSample[], t: NavThresholds = DEFAULT_NAV_THRESHOLDS): NavSummary[] {
  const byLabel = new Map<string, NavSample[]>();
  for (const s of samples) byLabel.set(s.label, [...(byLabel.get(s.label) ?? []), s]);
  return [...byLabel.entries()].map(([label, list]) => {
    const fresh = list.filter((s) => s.divergenceBps !== null && s.navTs !== null && s.at - s.navTs <= t.navMaxAgeSecs);
    const div = fresh.map((s) => s.divergenceBps!);
    const abs = div.map(Math.abs).sort((a, b) => a - b);
    const navTimes = [...new Set(list.map((s) => s.navTs).filter((x): x is number => x !== null))].sort((a, b) => a - b);
    let gap: number | null = null;
    for (let i = 1; i < navTimes.length; i++) gap = Math.max(gap ?? 0, navTimes[i]! - navTimes[i - 1]!);
    const ages = list.filter((s) => s.navTs !== null).map((s) => s.at - s.navTs!);
    const at = list.map((s) => s.at);
    return {
      label,
      samples: list.length,
      compared: fresh.length,
      minDivergenceBps: div.length ? Math.min(...div) : null,
      maxDivergenceBps: div.length ? Math.max(...div) : null,
      p95AbsDivergenceBps: abs.length ? abs[Math.min(abs.length - 1, Math.ceil(abs.length * 0.95) - 1)]! : null,
      warnShare: abs.length ? abs.filter((x) => x >= t.warnBps).length / abs.length : null,
      alertShare: abs.length ? abs.filter((x) => x >= t.alertBps).length / abs.length : null,
      navUpdates: navTimes.length,
      navMaxGapSecs: gap,
      navMaxAgeSecs: ages.length ? Math.max(...ages) : null,
      firstAt: at.length ? Math.min(...at) : null,
      lastAt: at.length ? Math.max(...at) : null,
    };
  });
}

import type { HourlyBar } from './volume.ts';

export interface VolatilityEstimate {
  /** Quote asset of the pair the estimate comes from. */
  quote: string;
  method: string;
  /** Buckets with trades. */
  buckets: number;
  /** Log returns between consecutive buckets with trades. */
  returns: number;
  /** Hours spanned by those returns (gaps included). */
  hoursCovered: number;
  hourlyStdDevPct: number;
  dailyStdDevPct: number;
  /**
   * One-sided upper confidence bound of the daily volatility (1.4.0): with n
   * returns, σ_up = σ · √(n / χ²_{1−c}(n)). A thin sample widens it.
   */
  dailyStdDevUpperPct: number;
  /** Confidence level of `dailyStdDevUpperPct` (1.4.0). */
  upperConfidence: number;
  /**
   * Sample excess kurtosis of the per-hour returns (1.4.0): 0 for a normal
   * distribution, > 0 for fat tails. Null with fewer than 8 returns.
   */
  excessKurtosis: number | null;
  /** Share of the covered hours that had a trade (1.4.0); low = sparse data. */
  tradedHourShare: number;
}

export const VOLATILITY_METHOD =
  'Log returns of hourly VWAP (Horizon trade aggregations) between consecutive buckets with trades; ' +
  'variance per hour = Σ r² / hours covered (zero mean, gaps spread over their length); daily = hourly × √24. ' +
  'Upper bound: chi-square (Wilson–Hilferty) on the number of returns. Kurtosis: of returns scaled to one hour.';

/** Confidence of the upper bound on σ. */
export const VOLATILITY_UPPER_CONFIDENCE = 0.95;

const HOUR_MS = 3_600_000;

/** Fewer returns than this: no kurtosis (a fourth moment from a handful of points is noise). */
const MIN_KURTOSIS_RETURNS = 8;

/**
 * Standard normal quantile (Acklam's rational approximation, |error| < 1.2e-9).
 * Exported for tests.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError('p must be in (0, 1)');
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pl) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Chi-square quantile with `n` degrees of freedom (Wilson–Hilferty; good to ~1% from n ≈ 10). */
export function chiSquareQuantile(p: number, n: number): number {
  const z = normalQuantile(p);
  const k = 2 / (9 * n);
  return n * Math.max(0, 1 - k + z * Math.sqrt(k)) ** 3;
}

/**
 * Realized volatility from hourly VWAP bars. Returns null if there are fewer
 * than `minReturns` returns. Using VWAP instead of close dampens bid-ask
 * bounce; whatever bounce is left makes the estimate higher (conservative).
 */
export function estimateVolatility(quote: string, bars: HourlyBar[], minReturns: number): VolatilityEstimate | null {
  const sorted = [...bars].filter((b) => b.avg > 0).sort((a, b) => a.t - b.t);
  let sumSq = 0;
  let hours = 0;
  const perHour: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    const dtHours = (cur.t - prev.t) / HOUR_MS;
    if (dtHours <= 0) continue;
    const r = Math.log(cur.avg / prev.avg);
    sumSq += r * r;
    hours += dtHours;
    // A return over a gap of dt hours has dt times the variance of one hour.
    perHour.push(r / Math.sqrt(dtHours));
  }
  const returns = perHour.length;
  if (returns < Math.max(1, minReturns) || hours <= 0) return null;
  const hourly = Math.sqrt(sumSq / hours);
  const daily = hourly * Math.sqrt(24);
  const chi = chiSquareQuantile(1 - VOLATILITY_UPPER_CONFIDENCE, returns);
  const upper = chi > 0 ? daily * Math.sqrt(returns / chi) : Number.POSITIVE_INFINITY;
  return {
    quote,
    method: VOLATILITY_METHOD,
    buckets: sorted.length,
    returns,
    hoursCovered: hours,
    hourlyStdDevPct: hourly * 100,
    dailyStdDevPct: daily * 100,
    dailyStdDevUpperPct: upper * 100,
    upperConfidence: VOLATILITY_UPPER_CONFIDENCE,
    excessKurtosis: excessKurtosis(perHour),
    tradedHourShare: Math.min(1, returns / hours),
  };
}

/** Zero-mean sample excess kurtosis m4 / m2² − 3, or null for small or flat samples. */
export function excessKurtosis(xs: number[]): number | null {
  if (xs.length < MIN_KURTOSIS_RETURNS) return null;
  let m2 = 0;
  let m4 = 0;
  for (const x of xs) {
    const x2 = x * x;
    m2 += x2;
    m4 += x2 * x2;
  }
  m2 /= xs.length;
  m4 /= xs.length;
  return m2 > 0 ? m4 / (m2 * m2) - 3 : null;
}

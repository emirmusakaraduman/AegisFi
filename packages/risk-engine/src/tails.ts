/**
 * Fat-tail z for the volatility haircut. A one-sided normal z (2.326 = 99%)
 * understates rare moves when returns have fat tails. We match a Student-t to
 * the sample's excess kurtosis k (a t with ν > 4 has k = 6 / (ν − 4)), scale it
 * to unit variance and take its quantile at the same tail probability.
 *
 * The kurtosis comes from hourly returns and is applied to a multi-hour
 * horizon without the 1/n shrinkage that aggregation would give: conservative,
 * and bounded because ν never goes below `minDf`.
 */

/** ln Γ(x) for x > 0 (Lanczos, g = 7, n = 9; ~1e-15 relative). */
export function lnGamma(x: number): number {
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lnGamma(1 - x);
  const xm = x - 1;
  let a = c[0]!;
  const t = xm + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i]! / (xm + i);
  return 0.5 * Math.log(2 * Math.PI) + (xm + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the regularized incomplete beta (modified Lentz). */
function betaCf(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
export function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (front * betaCf(a, b, x)) / a : 1 - (front * betaCf(b, a, 1 - x)) / b;
}

/** Student-t CDF with ν degrees of freedom. */
export function studentTCdf(t: number, df: number): number {
  const tail = 0.5 * incompleteBeta(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** Student-t quantile for p in (0.5, 1), by bisection on the CDF (to 1e-12). */
export function studentTQuantile(p: number, df: number): number {
  if (!(p > 0.5 && p < 1)) throw new RangeError('p must be in (0.5, 1)');
  if (!(df > 0)) throw new RangeError('df must be > 0');
  let lo = 0;
  let hi = 1;
  while (studentTCdf(hi, df) < p) hi *= 2;
  for (let i = 0; i < 200 && hi - lo > 1e-12; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Standard normal CDF. */
export function normalCdf(z: number): number {
  // Abramowitz–Stegun 7.1.26 on erf, |error| < 1.5e-7.
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export interface TailZ {
  /** z to multiply σ by: never below the normal z. */
  z: number;
  /** Degrees of freedom of the matched t, or null when no adjustment applies. */
  df: number | null;
}

/**
 * z for a one-sided tail at the normal z's probability, widened for fat tails.
 * No kurtosis, or kurtosis ≤ 0 (thin tails): the normal z.
 */
export function fatTailZ(zNormal: number, excessKurtosis: number | null, minDf: number): TailZ {
  if (!(minDf > 2)) throw new RangeError(`fatTailZ: minDf must be > 2 (the unit-variance scaling needs it), got ${minDf}`);
  if (!(zNormal > 0)) throw new RangeError(`fatTailZ: zNormal must be > 0, got ${zNormal}`);
  if (excessKurtosis === null || !(excessKurtosis > 0)) return { z: zNormal, df: null };
  const df = Math.max(minDf, 4 + 6 / excessKurtosis);
  const p = normalCdf(zNormal);
  const zt = studentTQuantile(p, df) * Math.sqrt((df - 2) / df);
  return { z: Math.max(zNormal, zt), df };
}

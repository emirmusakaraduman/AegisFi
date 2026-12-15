/** Rounding, fixed-point and formatting helpers. */

/** Decimal places needed to print `step` exactly (0.01 → 2, 25 → 0). */
function stepDecimals(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  return s.includes('.') ? s.split('.')[1]!.length : 0;
}

/** Round down to a multiple of `step`, tolerant to float noise (0.83 stays 0.83). */
export function floorToStep(x: number, step: number): number {
  const n = Math.floor(x / step + 1e-9);
  return Number((n * step).toFixed(stepDecimals(step)));
}

/** Round up to a multiple of `step`, tolerant to float noise. */
export function ceilToStep(x: number, step: number): number {
  const n = Math.ceil(x / step - 1e-9);
  return Number((n * step).toFixed(stepDecimals(step)));
}

/** Round a positive number down to `digits` significant digits (256,370 → 250,000 for 2). */
export function floorSignificant(x: number, digits: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return x > 0 ? x : 0;
  const magnitude = Math.floor(Math.log10(x));
  const scale = 10 ** (magnitude - digits + 1);
  return Math.floor(x / scale + 1e-9) * scale;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/**
 * A non-negative decimal as an integer string with `decimals` implied
 * decimals, rounded half up at the last digit: (1.0798, 14) → "107980000000000".
 */
export function toFixedPoint(value: number, decimals: number): string {
  if (!(value >= 0) || !Number.isFinite(value)) throw new RangeError(`toFixedPoint: ${value} is not a finite non-negative number`);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) throw new RangeError(`toFixedPoint: bad decimals ${decimals}`);
  // toFixed switches to exponent notation from 1e21; such doubles are whole numbers, so scale them exactly.
  if (value >= 1e21) return (BigInt(value) * 10n ** BigInt(decimals)).toString();
  const [int, frac = ''] = value.toFixed(decimals).split('.');
  return BigInt(`${int}${frac}`).toString();
}

/**
 * A Blend 7-decimal ratio (c_factor, util, max_util, rates) as the u32 the contract stores.
 * Rounds DOWN (a c_factor or max_util must never round up past what the model allows), with
 * a 1e-6 unit tolerance so float noise does not take 0.83 to 8299999.
 */
export function toBlendRatio(x: number): number {
  return Math.floor(x * 1e7 + 1e-6);
}

export function fmtUsd(n: number): string {
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : 4;
  return `${n < 0 ? '-' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function fmtPrice(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;
}

/** A fraction as a percentage: 0.0123 → "1.23%". */
export function fmtPct(x: number, digits = 2): string {
  return `${(x * 100).toFixed(digits)}%`;
}

export function fmtNum(n: number, digits = 0): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * D12: the downward counterpart of B_max.
 *
 * Since D14 the adapter passes every drop at once and unchanged, so a push down that lasts a
 * single source record reaches Blend. A borrower with health factor h at the fair price is
 * liquidated by a push deeper than 1 − 1 / h. The engine requires one net push to cost at
 * least k × what the liquidator then takes (`lowBand` = 0 in the callers; the parameter
 * keeps the old protected-range form for tests); holding the push longer is assumed free
 * (no arbitrage refill), so the bound is conservative.
 *
 * Liquidation sizing follows Blend's `user_liquidation_auction.rs` as the simulator
 * models it (packages/simulator/src/model.ts `liquidationQuote`): incentive
 * 1 + (1 − c_factor) / 2, USDC l_factor 1, lot = min(collateral, liability × percent ×
 * incentive / price); a partial liquidation must leave HF in [1.03, 1.15], a full one
 * is allowed if 95% would take all collateral or leave HF ≤ 1.15. The liquidator asks
 * for the largest valid percent.
 */

/**
 * Health factors at the fair price sampled per protected range (from 1 / (1 − low_band) up).
 * The loss is piecewise (integer liquidation percents), so a coarse grid skips the peak: 24 points
 * understated it by up to ~2%, 2000 stay within ~0.03% of a 40,000-point grid (see downward.test.ts).
 */
export const HF_SAMPLES = 2000;

/**
 * Loss of a borrower with `hf0` at the fair price (1 per collateral token) when the
 * oracle shows `1 − d`: lot valued at the fair price minus the debt it repays.
 */
export function victimLossPerToken(hf0: number, d: number, cFactor: number): number {
  const price = 1 - d;
  if (!(price > 0) || !(cFactor > 0) || !(hf0 > 0)) return 0;
  const debt = cFactor / hf0;
  if (hf0 * price >= 1) return 0;
  const incentive = 1 + (1 - cFactor) / 2;
  const lotShare = (pct: number) => Math.min(1, (debt * pct * incentive) / price);
  const hfAfter = (pct: number) => {
    const left = debt * (1 - pct);
    return left <= 0 ? Number.POSITIVE_INFINITY : ((1 - lotShare(pct)) * price * cFactor) / left;
  };
  for (let pct = 100; pct >= 1; pct--) {
    const f = pct / 100;
    if (pct > 95) {
      if (lotShare(0.95) >= 1 || hfAfter(0.95) <= 1.15) return Math.max(0, 1 - debt);
      continue;
    }
    const hf = hfAfter(f);
    if (hf >= 1.03 && hf <= 1.15) return Math.max(0, lotShare(f) - debt * f);
  }
  return 0;
}

/**
 * Largest loss per collateral token (fair price 1) over borrowers with HF ≥ 1 / (1 − lowBand)
 * when the oracle shows 1 − d. Zero when d ≤ lowBand.
 */
export function maxProtectedLossPerToken(lowBand: number, d: number, cFactor: number, samples: number = HF_SAMPLES): number {
  if (!(d > lowBand) || !(lowBand < 1)) return 0;
  const lo = 1 / (1 - lowBand);
  const hi = 1 / (1 - d);
  let worst = 0;
  for (let i = 0; i < samples; i++) {
    const hf0 = lo + ((hi - lo) * i) / samples;
    worst = Math.max(worst, victimLossPerToken(hf0, d, cFactor));
  }
  return worst;
}

export interface DownwardPoint {
  /** Push depth below ref, 0..1. */
  d: number;
  /** Cheapest venue's net cost of one push to ref × (1 − d), USD. */
  costUsd: number;
}

export interface DownwardCheck {
  /** Tokens up to which cost ≥ k × gain holds at every depth; null = no depth gains anything. */
  limitTokens: number | null;
  /** The depth that sets the limit. */
  worst: { d: number; costUsd: number; lossPerTokenUsd: number } | null;
}

/** The supply-cap limit from D12 for one lower band and c_factor. */
export function downwardLimit(points: DownwardPoint[], lowBand: number, cFactor: number, refUsd: number, k: number): DownwardCheck {
  let limitTokens: number | null = null;
  let worst: DownwardCheck['worst'] = null;
  for (const p of points) {
    const loss = maxProtectedLossPerToken(lowBand, p.d, cFactor) * refUsd;
    if (!(loss > 0)) continue;
    const limit = Math.max(0, p.costUsd) / (k * loss);
    if (limitTokens === null || limit < limitTokens) {
      limitTokens = limit;
      worst = { d: p.d, costUsd: p.costUsd, lossPerTokenUsd: loss };
    }
  }
  return { limitTokens, worst };
}

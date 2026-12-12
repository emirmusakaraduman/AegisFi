/** Which limit decided the supply cap. */
export type SupplyBinding = 'liquidity' | 'pool_size' | 'manipulation' | 'jump_risk' | 'volume';

export interface SupplyLimits {
  liquidity: number;
  poolSize: number | null;
  manipulation: number | null;
  jumpRisk: number | null;
  volume: number | null;
}

/** Equal limits (within this relative gap) count as a tie; the order below decides it. */
const TIE_TOLERANCE = 1e-9;

/**
 * The limit that decided the cap: the smallest one, found by comparing the
 * limits with each other (not the cap with a limit by `===`). A tie goes to the
 * first of liquidity, pool size, manipulation, jump risk, volume. `volume` is
 * also the answer when no limit is finite.
 */
export function supplyBinding(limits: SupplyLimits): SupplyBinding {
  const ordered: [SupplyBinding, number | null][] = [
    ['liquidity', limits.liquidity],
    ['pool_size', limits.poolSize],
    ['manipulation', limits.manipulation],
    ['jump_risk', limits.jumpRisk],
    ['volume', limits.volume],
  ];
  const finite = ordered.filter((e): e is [SupplyBinding, number] => e[1] !== null && Number.isFinite(e[1]));
  if (finite.length === 0) return 'volume';
  const min = Math.min(...finite.map((e) => e[1]));
  const slack = Math.abs(min) * TIE_TOLERANCE;
  return finite.find((e) => e[1] <= min + slack)![0];
}

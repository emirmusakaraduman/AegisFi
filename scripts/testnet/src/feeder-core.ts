/**
 * Pure planning for the testnet mock feeder (feeder.ts): which price to write
 * to a mock oracle for one asset, and when. No I/O here, so it is unit-tested.
 *
 * The mock oracles have no real feed. Left alone their last record ages past the
 * adapter's `max_age_secs` and the adapter answers `None` (Blend aborts). The
 * feeder rewrites a price close to the reference, stamped with the ledger time.
 */

export interface FeedPrice {
  price: bigint;
  timestamp: number;
}

export interface FeedDecision {
  action: 'write' | 'skip';
  /** Price to write (same decimals as the oracle being written), only for `write`. */
  price: bigint | null;
  reason: string;
}

/** A live price within this many bps of the reference is kept as it is (a demo may have moved it a little). */
export const KEEP_WITHIN_BPS = 200n;

/**
 * @param ref         the adapter's reference price for the asset (adapter decimals)
 * @param last        the mock's latest record (mock decimals), or null
 * @param scale       ref → mock decimals as a divisor (adapter decimals − mock decimals ≥ 0)
 * @param maxAgeSecs  the age at which the adapter (or the NAV check) stops trusting the record
 * @param now         ledger close time, seconds
 */
export function planFeed(ref: bigint, last: FeedPrice | null, scale: bigint, maxAgeSecs: number, now: number): FeedDecision {
  if (ref <= 0n || scale <= 0n) return { action: 'skip', price: null, reason: 'no usable reference price' };
  const refInMock = ref / scale;
  if (refInMock <= 0n) return { action: 'skip', price: null, reason: 'the reference price rounds to zero in the oracle decimals' };
  if (last && last.timestamp <= now && now - last.timestamp < maxAgeSecs / 2) {
    return { action: 'skip', price: null, reason: `the record is ${now - last.timestamp} s old, under half of ${maxAgeSecs} s` };
  }
  // Keep a price that is close to the reference, otherwise (stale demo move, none) write the reference.
  const close = last && last.price > 0n && ((last.price - refInMock) * 10_000n) / refInMock <= KEEP_WITHIN_BPS && ((refInMock - last.price) * 10_000n) / refInMock <= KEEP_WITHIN_BPS;
  const price = close && last ? last.price : refInMock;
  return { action: 'write', price, reason: last ? `the record is ${Math.max(0, now - last.timestamp)} s old` : 'the oracle has no record' };
}

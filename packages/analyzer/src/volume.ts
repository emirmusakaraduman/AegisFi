import type { HorizonTradeAggregation } from './horizon.ts';

/** One trade-aggregation bucket. Prices are in quote per token. */
export interface HourlyBar {
  /** Bucket start, ms since epoch. */
  t: number;
  /** Volume-weighted average price of the bucket (Horizon `avg`). */
  avg: number;
  close: number;
  baseVolume: number;
  tradeCount: number;
}

/** Buckets as numbers, oldest first. Buckets without a positive price are dropped. */
export function hourlyBars(records: HorizonTradeAggregation[]): HourlyBar[] {
  return records
    .map((r) => ({
      t: Number(r.timestamp),
      avg: Number(r.avg),
      close: Number(r.close),
      baseVolume: Number(r.base_volume),
      tradeCount: Number(r.trade_count),
    }))
    .filter((b) => Number.isFinite(b.t) && b.avg > 0 && b.close > 0)
    .sort((a, b) => a.t - b.t);
}

export interface VolumeSummary {
  /** Number of hourly buckets with trades. */
  activeBuckets: number;
  tradeCount: number;
  /** Token units traded. */
  baseVolume: number;
  /** Quote units traded. */
  counterVolume: number;
  /** Bucket start times (ms) actually returned, or null if there were no trades. */
  firstBucketMs: number | null;
  lastBucketMs: number | null;
}

export function summarizeVolume(records: HorizonTradeAggregation[]): VolumeSummary {
  let tradeCount = 0;
  let baseVolume = 0;
  let counterVolume = 0;
  let first: number | null = null;
  let last: number | null = null;
  for (const r of records) {
    const ts = Number(r.timestamp);
    tradeCount += Number(r.trade_count);
    baseVolume += Number(r.base_volume);
    counterVolume += Number(r.counter_volume);
    first = first === null ? ts : Math.min(first, ts);
    last = last === null ? ts : Math.max(last, ts);
  }
  return {
    activeBuckets: records.length,
    tradeCount,
    baseVolume,
    counterVolume,
    firstBucketMs: first,
    lastBucketMs: last,
  };
}

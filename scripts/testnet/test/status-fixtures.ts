import { LEDGERS_PER_DAY, type AdapterConfigView, type AssetStatusInput, type StatusSnapshot } from '../src/status-checks.ts';

/** Shared snapshot builders for the status and monitor tests. */
export const NOW = 1_796_400_000;
export const SEQ = 6_000_000;
export const ADAPTER = 'CBY36UAR6I4ZMNN76KLMLGRQ7LOACDZA2C6TB4EVGQTORJ7KTPPPYOAH';
export const RWA = 'CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO';
export const USDC = 'CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z';
export const E14 = 10n ** 14n;
export const p = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 8n;

export const GUARDED: AdapterConfigView = {
  mode: 'Guarded',
  ref_price: p(1.08),
  cap_bps: 200,
  hard_band_bps: 2000,
  low_band_bps: 1000,
  window_secs: 3600,
  max_age_secs: 900,
  max_ref_step_bps: 150,
  min_ref_interval_secs: 3600,
};
export const FIXED: AdapterConfigView = { mode: 'Fixed', ref_price: E14, cap_bps: 0, hard_band_bps: 0, low_band_bps: 0, window_secs: 0, max_age_secs: 0, max_ref_step_bps: 0, min_ref_interval_secs: 3600 };

export function rwa(o: Partial<AssetStatusInput> = {}): AssetStatusInput {
  return {
    asset: RWA,
    label: 'AEGRWA',
    config: GUARDED,
    queued: null,
    refStepAt: NOW - 86_400,
    adapterPrice: { price: p(1.08), timestamp: NOW - 60 },
    sourcePrice: { price: p(1.08), timestamp: NOW - 60 },
    configLiveUntil: SEQ + 29 * LEDGERS_PER_DAY,
    ...o,
  };
}

export function snapshot(assetOverrides: Partial<AssetStatusInput> = {}, extra: Partial<StatusSnapshot['adapter']> = {}, pool: Partial<NonNullable<StatusSnapshot['pool']>> | null = {}): StatusSnapshot {
  return {
    network: 'testnet',
    ledger: { sequence: SEQ, timestamp: NOW },
    adapter: {
      id: ADAPTER,
      decimals: 14,
      sourceDecimals: 14,
      admin: 'GADMIN',
      pendingAdmin: null,
      guardian: 'GGUARD',
      queuedGuardian: null,
      source: 'CSOURCE',
      queuedSource: null,
      instanceLiveUntil: SEQ + 29 * LEDGERS_PER_DAY,
      codeLiveUntil: SEQ + 29 * LEDGERS_PER_DAY,
      assets: [rwa(assetOverrides), { asset: USDC, label: 'USDC', config: FIXED, queued: null, refStepAt: null, adapterPrice: { price: E14, timestamp: NOW }, sourcePrice: { price: E14, timestamp: NOW - 60 }, configLiveUntil: SEQ + 29 * LEDGERS_PER_DAY }],
      ...extra,
    },
    pool:
      pool === null
        ? null
        : {
            id: 'CPOOL',
            status: 0,
            oracle: ADAPTER,
            reserves: [
              { asset: USDC, label: 'USDC', decimals: 7, cFactor: 9_500_000, lFactor: 10_000_000, supplyCap: 10n ** 15n, enabled: true, totalSupply: 10n ** 12n, totalLiabilities: 5n * 10n ** 10n },
              { asset: RWA, label: 'AEGRWA', decimals: 7, cFactor: 8_300_000, lFactor: 0, supplyCap: 680_000_000_000n, enabled: true, totalSupply: 100_000_000_000n, totalLiabilities: 0n },
            ],
            instanceLiveUntil: SEQ + 25 * LEDGERS_PER_DAY,
            backstop: { blnd: 1n, usdc: 1n, thresholdMet: true },
            ...pool,
          },
  };
}

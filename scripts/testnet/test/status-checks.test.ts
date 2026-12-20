import { describe, expect, it } from 'vitest';
import { LEDGERS_PER_DAY, evaluateStatus, statusSummary, type AssetStatusInput, type StatusSnapshot } from '../src/status-checks.ts';

import { E14, FIXED, GUARDED, NOW, RWA, SEQ, USDC, p, rwa, snapshot } from './status-fixtures.ts';

const codes = (s: StatusSnapshot) => evaluateStatus(s).findings.map((f) => `${f.severity}:${f.code}`);

describe('evaluateStatus', () => {
  it('is ok for a healthy adapter and pool, and computes B_max', () => {
    const r = evaluateStatus(snapshot(), undefined, new Date('2026-12-05T00:00:00Z'));
    expect(r.verdict).toBe('ok');
    expect(r.findings.map((f) => f.code)).toEqual(['B_MAX']);
    expect(r.assets[0]).toMatchObject({ state: 'in_band', refPrice: 1.08, sourcePrice: 1.08, adapterPrice: 1.08, deviationBps: 0, windowFallback: false });
    expect(r.assets[0]!.capPrice).toBeCloseTo(1.1016, 12);
    expect(r.assets[1]).toMatchObject({ state: 'fixed', adapterPrice: 1 });
    const res = r.pool!.reserves.find((x) => x.label === 'AEGRWA')!;
    // 68,000 × 1.1016 × 0.83 = 62,174.304, floored to 7 decimals.
    expect(res.bMax).toBeCloseTo(62_174.304, 6);
    expect(res).toMatchObject({ supplyCap: 68_000, totalSupply: 10_000, cFactor: 0.83, lFactor: 0 });
    expect(r.pool).toMatchObject({ statusName: 'admin active', backstopThresholdMet: true });
    expect(statusSummary(r)).toMatch(/OK\n/);
  });

  it('flags a stale source and the None it causes', () => {
    const s = snapshot({ sourcePrice: { price: p(1.08), timestamp: NOW - 42_000 }, adapterPrice: null });
    expect(codes(s)).toEqual(expect.arrayContaining(['alert:SOURCE_STALE', 'alert:ADAPTER_PRICE_NONE']));
    expect(evaluateStatus(s).verdict).toBe('alert');
    expect(evaluateStatus(s).assets[0]!.state).toBe('no_price');
    expect(codes(snapshot({ sourcePrice: { price: p(1.08), timestamp: NOW - 600 }, adapterPrice: { price: p(1.08), timestamp: NOW - 600 } }))).toContain('warning:SOURCE_AGING');
  });

  it('classifies the source against the cap, the hard band and the lower band', () => {
    const clamped = evaluateStatus(snapshot({ sourcePrice: { price: p(1.15), timestamp: NOW - 60 }, adapterPrice: { price: p(1.1016), timestamp: NOW - 60 } }));
    expect(clamped.assets[0]).toMatchObject({ state: 'clamped', deviationBps: 648, windowFallback: false });
    expect(clamped.findings.map((f) => f.code)).toContain('PRICE_CLAMPED');
    // Above the band: alert plus the fallback to the last good price (D15), never None.
    const pumped = evaluateStatus(snapshot({ sourcePrice: { price: p(2.16), timestamp: NOW - 60 }, adapterPrice: { price: p(1.08), timestamp: NOW - 1_200 } }));
    expect(pumped.assets[0]).toMatchObject({ state: 'above_band', windowFallback: true });
    expect(pumped.findings.map((f) => `${f.severity}:${f.code}`)).toEqual(expect.arrayContaining(['alert:ABOVE_HARD_BAND', 'warning:WINDOW_FALLBACK']));
    expect(pumped.findings.find((f) => f.code === 'ABOVE_HARD_BAND')!.message).toMatch(/last good price.*else the cap \(D15\); it never returns None/);
    // D14: the adapter passes the drop through at once, so it returns the source price.
    const dropped = evaluateStatus(snapshot({ sourcePrice: { price: p(0.9), timestamp: NOW - 60 }, adapterPrice: { price: p(0.9), timestamp: NOW - 60 } }));
    expect(dropped.assets[0]).toMatchObject({ state: 'below_low_band', windowFallback: false });
    expect(dropped.findings.find((f) => f.code === 'BELOW_LOW_BAND')!.message).toMatch(/passes it through at once and emits price_below_band \(D14\)/);
  });

  it('reports governance: queued changes, a pending admin and an old ref', () => {
    const queued = { config: { ...GUARDED, cap_bps: 500 }, eta: NOW - 1 };
    const s = snapshot(
      { queued, refStepAt: NOW - 10 * 86_400 },
      { pendingAdmin: 'GNEW', queuedSource: { address: 'CNEWSRC', eta: NOW + 7 * 86_400 }, queuedGuardian: { address: 'GNEWG', eta: NOW + 86_400 } },
    );
    const r = evaluateStatus(s);
    expect(r.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['PENDING_ADMIN', 'QUEUED_SOURCE_ORACLE', 'QUEUED_GUARDIAN', 'QUEUED_CONFIG', 'REF_NOT_UPDATED']));
    expect(r.findings.find((f) => f.code === 'QUEUED_CONFIG')!.message).toMatch(/cap_bps 200 → 500.*anyone can apply it now/);
    expect(r.verdict).toBe('warning');
    expect(codes(snapshot({ refStepAt: null }))).toContain('info:REF_NEVER_STEPPED');
  });

  it('warns about TTLs and decimals', () => {
    const s = snapshot({ configLiveUntil: SEQ + 3 * LEDGERS_PER_DAY }, { instanceLiveUntil: SEQ + 10 * LEDGERS_PER_DAY, sourceDecimals: 7 });
    expect(codes(s)).toEqual(expect.arrayContaining(['alert:TTL_CRITICAL', 'warning:TTL_LOW', 'alert:DECIMALS_MISMATCH']));
    expect(evaluateStatus(s).assets[0]!.configTtlDays).toBeCloseTo(3, 12);
  });

  it('checks the pool: oracle, status, unconfigured reserves, borrowable RWA, backstop', () => {
    const s = snapshot({}, {}, {
      oracle: 'COTHER',
      status: 3,
      backstop: { blnd: 1n, usdc: 1n, thresholdMet: false },
      reserves: [
        { asset: RWA, label: 'AEGRWA', decimals: 7, cFactor: 8_300_000, lFactor: 5_000_000, supplyCap: 680_000_000_000n, enabled: false, totalSupply: 650_000_000_000n, totalLiabilities: 0n },
        { asset: 'CXLM', label: 'XLM', decimals: 7, cFactor: 7_500_000, lFactor: 7_500_000, supplyCap: 1n, enabled: true, totalSupply: 0n, totalLiabilities: 0n },
      ],
    });
    // The unconfigured reserve also shows up as an adapter asset when read live; here only the pool says so.
    expect(codes(s)).toEqual(
      expect.arrayContaining(['alert:POOL_ORACLE_MISMATCH', 'warning:POOL_NOT_ACTIVE', 'warning:BACKSTOP_BELOW_THRESHOLD', 'alert:RESERVE_NOT_CONFIGURED', 'warning:RWA_BORROWABLE', 'info:SUPPLY_NEAR_CAP', 'info:RESERVE_DISABLED']),
    );
    expect(evaluateStatus(snapshot({}, {}, { status: 5 })).findings.find((f) => f.code === 'POOL_NOT_ACTIVE')!.severity).toBe('alert');
    expect(evaluateStatus(snapshot({}, {}, null)).pool).toBeNull();
  });

  it('watches the market price of a Fixed asset against its peg (D2)', () => {
    const peg = (price: number, extra: Partial<AssetStatusInput> = {}) => {
      const s = snapshot();
      Object.assign(s.adapter.assets[1]!, { sourcePrice: { price: p(price), timestamp: NOW - 60 }, ...extra });
      return evaluateStatus(s);
    };
    for (const ok of [0.99, 1, 1.01]) expect(peg(ok).findings.map((f) => f.code)).not.toContain('FIXED_PEG_BREAK');
    for (const off of [0.985, 1.02]) {
      const r = peg(off);
      expect(r.verdict).toBe('alert');
      const f = r.findings.find((x) => x.code === 'FIXED_PEG_BREAK')!;
      expect(f).toMatchObject({ severity: 'alert', subject: 'USDC' });
      expect(f.message).toMatch(/still answers the fixed 1 \(D2\)/);
      // The adapter itself keeps answering 1.
      expect(r.assets[1]).toMatchObject({ state: 'fixed', adapterPrice: 1 });
    }
    const s = snapshot();
    s.adapter.assets[1]!.sourcePrice = null;
    expect(codes(s)).toContain('info:FIXED_PEG_UNMONITORED');
  });

  it('flags a borrowable reserve that is not priced Fixed: B_max is exact for Fixed debt only', () => {
    const s = snapshot({}, {}, {
      reserves: [
        { asset: RWA, label: 'AEGRWA', decimals: 7, cFactor: 8_300_000, lFactor: 5_000_000, supplyCap: 680_000_000_000n, enabled: true, totalSupply: 0n, totalLiabilities: 0n },
        { asset: USDC, label: 'USDC', decimals: 7, cFactor: 9_500_000, lFactor: 10_000_000, supplyCap: 1n, enabled: true, totalSupply: 0n, totalLiabilities: 0n },
      ],
    });
    const f = evaluateStatus(s).findings.find((x) => x.code === 'BORROWABLE_NOT_FIXED')!;
    expect(f.message).toMatch(/exact bound on USDC debt only/);
    expect(codes(snapshot())).not.toContain('warning:BORROWABLE_NOT_FIXED');
  });

  it('an asset the adapter does not know is an alert', () => {
    const s = snapshot();
    s.adapter.assets.push({ asset: 'CXLM', label: 'XLM', config: null, queued: null, refStepAt: null, adapterPrice: null, configLiveUntil: null });
    const r = evaluateStatus(s);
    expect(r.assets[2]!.state).toBe('unconfigured');
    expect(r.findings.map((f) => f.code)).toContain('ASSET_NOT_CONFIGURED');
  });
  it('does not judge the USDC peg from an old quote', () => {
    const s0 = snapshot();
    const usdc = s0.adapter.assets[1]!;
    const old = { ...s0, adapter: { ...s0.adapter, assets: [s0.adapter.assets[0]!, { ...usdc, sourcePrice: { price: E14 / 2n, timestamp: NOW - 7_200 } }] } };
    const codes = evaluateStatus(old).findings.map((f) => `${f.severity}:${f.code}`);
    expect(codes).toContain('warning:FIXED_PEG_UNMONITORED');
    expect(codes).not.toContain('alert:FIXED_PEG_BREAK');
  });
});

describe('improvement checks: drops, near cap, peg drift, source gaps, pool admin', () => {
  // Five-minute records ending at the current source price.
  const hist = (...prices: number[]) => prices.map((x, i) => ({ price: p(x), timestamp: NOW - 60 - (prices.length - 1 - i) * 300 }));
  const withRes = { sourceResolutionSecs: 300 };

  it('D12: a one-record drop is an alert, judged by volume when the market is watched', () => {
    const drop = { sourcePrice: { price: p(1.0), timestamp: NOW - 60 }, adapterPrice: { price: p(1.0), timestamp: NOW - 60 }, sourceHistory: hist(1.08, 1.08, 1.0) };
    expect(codes(snapshot(drop, withRes))).toContain('alert:SUDDEN_DROP');
    const thin = evaluateStatus(snapshot({ ...drop, market: { volumeUsd: 120, trades: 2, windowSecs: 3600 } }, withRes));
    const f = thin.findings.find((x) => x.code === 'DROP_ON_THIN_VOLUME')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/−7\.4% in one record.*\$120 of trades.*likely a push/);
    expect(codes(snapshot({ ...drop, market: { volumeUsd: 250_000, trades: 400, windowSecs: 3600 } }, withRes))).toContain('warning:SUDDEN_DROP');
    expect(codes(snapshot({ ...drop, market: null }, withRes)).join()).toMatch(/alert:SUDDEN_DROP/);
    // A 3% step is not a sudden drop; neither is a rise.
    expect(codes(snapshot({ sourceHistory: hist(1.08, 1.0476) }, withRes)).join()).not.toMatch(/DROP/);
    expect(codes(snapshot({ sourceHistory: hist(1.0, 1.08) }, withRes)).join()).not.toMatch(/DROP/);
  });

  it('D15: a price past 80% of the cap headroom is near the cap', () => {
    // ref 1.08, cap +200 bps: near from 1.08 × 1.016 = 1.09728.
    const near = codes(snapshot({ sourcePrice: { price: p(1.099), timestamp: NOW - 60 }, adapterPrice: { price: p(1.099), timestamp: NOW - 60 } }));
    expect(near).toContain('warning:NEAR_CAP');
    expect(codes(snapshot({ sourcePrice: { price: p(1.09), timestamp: NOW - 60 }, adapterPrice: { price: p(1.09), timestamp: NOW - 60 } }))).not.toContain('warning:NEAR_CAP');
    // Above the cap it is PRICE_CLAMPED instead.
    const over = codes(snapshot({ sourcePrice: { price: p(1.15), timestamp: NOW - 60 }, adapterPrice: { price: p(1.1016), timestamp: NOW - 60 } }));
    expect(over).toContain('warning:PRICE_CLAMPED');
    expect(over).not.toContain('warning:NEAR_CAP');
  });

  it('D2: a peg drift inside the break band is a warning', () => {
    const usdc = (price: number) => snapshot({}, { assets: [rwa(), { asset: USDC, label: 'USDC', config: FIXED, queued: null, refStepAt: null, adapterPrice: { price: E14, timestamp: NOW }, sourcePrice: { price: p(price), timestamp: NOW - 60 }, configLiveUntil: SEQ + 29 * LEDGERS_PER_DAY }] });
    expect(codes(usdc(0.993))).toContain('warning:FIXED_PEG_DRIFT');
    expect(codes(usdc(1.007))).toContain('warning:FIXED_PEG_DRIFT');
    expect(codes(usdc(0.998)).join()).not.toMatch(/PEG/);
    const broken = evaluateStatus(usdc(0.98));
    expect(broken.findings.map((f) => f.code)).toContain('FIXED_PEG_BREAK');
    expect(broken.findings.map((f) => f.code)).not.toContain('FIXED_PEG_DRIFT');
    expect(broken.findings.find((f) => f.code === 'FIXED_PEG_BREAK')!.message).toMatch(/GOVERNANCE.md §3.7/);
  });

  it('D3: gaps between source records are a warning, and source failures name the recovery runbook', () => {
    const gap = [{ price: p(1.08), timestamp: NOW - 60 - 1500 }, { price: p(1.08), timestamp: NOW - 60 }];
    expect(codes(snapshot({ sourceHistory: gap }, withRes))).toContain('warning:SOURCE_GAPS');
    expect(codes(snapshot({ sourceHistory: hist(1.08, 1.08, 1.08) }, withRes))).not.toContain('warning:SOURCE_GAPS');
    // Without the resolution the gap cannot be judged.
    expect(codes(snapshot({ sourceHistory: gap }))).not.toContain('warning:SOURCE_GAPS');
    const stale = evaluateStatus(snapshot({ sourcePrice: { price: p(1.08), timestamp: NOW - 42_000 }, adapterPrice: null }));
    expect(stale.findings.find((f) => f.code === 'SOURCE_STALE')!.message).toMatch(/GOVERNANCE.md §3.6.*no automatic backup source/);
  });

  it('D18: the pool guard limits bound B_max, and a missing, broken or looser limit is an alert', () => {
    const limit = { maxCFactor: 8_300_000, maxLFactor: 0, maxSupplyCap: 680_000_000_000n };
    const usdcLimit = { maxCFactor: 9_500_000, maxLFactor: 10_000_000, maxSupplyCap: 10n ** 18n };
    const guard = (limits: NonNullable<NonNullable<StatusSnapshot['guard']>['limits']>) => ({ ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: null, limits } });
    const ok = evaluateStatus(guard({ [RWA]: { limit, queued: null }, [USDC]: { limit: usdcLimit, queued: null } }));
    expect(ok.verdict).toBe('ok');
    const res = ok.pool!.reserves.find((x) => x.label === 'AEGRWA')!;
    expect(res.bMaxLimit).toBeCloseTo(res.bMax!, 6);
    expect(statusSummary(ok)).toMatch(/guard limit 62174\.30/);
    // No limit for a listed reserve (listed outside the guard).
    expect(codes(guard({ [USDC]: { limit: usdcLimit, queued: null } }))).toContain('alert:RESERVE_NO_LIMIT');
    // Config above its limit.
    expect(codes(guard({ [RWA]: { limit: { ...limit, maxCFactor: 8_000_000 }, queued: null }, [USDC]: { limit: usdcLimit, queued: null } }))).toContain('alert:RESERVE_OVER_LIMIT');
    // A looser queued limit is an alert, a tighter one a warning.
    const looser = evaluateStatus(guard({ [RWA]: { limit, queued: { limit: { ...limit, maxSupplyCap: 2n * limit.maxSupplyCap }, eta: NOW + 86_400 } }, [USDC]: { limit: usdcLimit, queued: null } }));
    const f = looser.findings.find((x) => x.code === 'RESERVE_LIMIT_QUEUED')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/cancel_reserve_limit/);
    expect(codes(guard({ [RWA]: { limit, queued: { limit: { ...limit, maxCFactor: 1 }, eta: NOW } }, [USDC]: { limit: usdcLimit, queued: null } }))).toContain('warning:RESERVE_LIMIT_QUEUED');
    // A guard from before D18 (limits undefined) adds nothing.
    const old = evaluateStatus({ ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: null } });
    expect(old.findings.map((x) => x.code)).toEqual(['B_MAX']);
    expect(old.pool!.reserves[0]).not.toHaveProperty('bMaxLimit');
  });

  it('g: a thin market is a standing warning (30-min volume or 1-h trade count), even without a drop', () => {
    const thin = evaluateStatus(snapshot({ market: { volumeUsd: 2_000, trades: 9, windowSecs: 3600, recentVolumeUsd: 120, recentSecs: 1800 } }));
    const f = thin.findings.find((x) => x.code === 'THIN_MARKET')!;
    expect(f.severity).toBe('warning');
    expect(f.message).toMatch(/\$120 traded in the last 30 min.*supplyCap\.volumeDays/);
    expect(codes(snapshot({ market: { volumeUsd: 9_000, trades: 2, windowSecs: 3600, recentVolumeUsd: 5_000, recentSecs: 1800 } }))).toContain('warning:THIN_MARKET');
    expect(codes(snapshot({ market: { volumeUsd: 9_000, trades: 40, windowSecs: 3600, recentVolumeUsd: 5_000, recentSecs: 1800 } }))).not.toContain('warning:THIN_MARKET');
    // A reading without the 30-min split (older snapshot) adds nothing.
    expect(codes(snapshot({ market: { volumeUsd: 0, trades: 0, windowSecs: 3600 } }))).not.toContain('warning:THIN_MARKET');
  });

  it('a queued pool-admin move is an alert while it sits in the guard', () => {
    const s = { ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: { address: 'GNEWADMIN', eta: NOW + 6 * 86_400 } } };
    const f = evaluateStatus(s).findings.find((x) => x.code === 'POOL_ADMIN_QUEUED')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/GNEWADMIN.*cancel_pool_admin/);
    expect(codes({ ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: null } })).not.toContain('alert:POOL_ADMIN_QUEUED');
  });

  it('a pending guard admin handover is an alert: it has no delay and no veto', () => {
    const s = { ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: null, pendingAdmin: 'GNEWGUARDADMIN' } };
    const f = evaluateStatus(s).findings.find((x) => x.code === 'GUARD_PENDING_ADMIN')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/GNEWGUARDADMIN.*no delay and no guardian veto/);
    expect(codes({ ...snapshot(), guard: { id: 'CGUARD', queuedPoolAdmin: null, pendingAdmin: null } })).not.toContain('alert:GUARD_PENDING_ADMIN');
  });
});

describe('NAV cross-check (D17 groundwork)', () => {
  const at = (value: number, age = 9 * 3600) => ({ nav: { value, timestamp: NOW - age } });

  it('is silent while the source agrees with the NAV feed, and silent when no NAV feed is watched', () => {
    expect(codes(snapshot(at(1.0828))).join()).not.toMatch(/NAV_/);
    expect(codes(snapshot()).join()).not.toMatch(/NAV_/);
  });

  it('warns at 2% and alerts at 5%, saying which way the source left the NAV', () => {
    expect(codes(snapshot(at(1.105)))).toContain('warning:NAV_DIVERGENCE');
    const r = evaluateStatus(snapshot({ ...at(1.08), sourcePrice: { price: p(1.0), timestamp: NOW - 60 }, adapterPrice: { price: p(1.0), timestamp: NOW - 60 } }));
    const f = r.findings.find((x) => x.code === 'NAV_DIVERGENCE')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/-7\.41%.*below the NAV.*D12/);
    const up = evaluateStatus(snapshot({ ...at(1.0), sourcePrice: { price: p(1.08), timestamp: NOW - 60 } })).findings.find((x) => x.code === 'NAV_DIVERGENCE')!;
    expect(up.message).toMatch(/\+8\.00%.*above the NAV/);
  });

  it('D19: a source outage answered by the standby is SOURCE_STANDBY with the time left, and the recovery says to pause borrowing', () => {
    const sb = { ...GUARDED, nav: { disagree_bps: 300, confirm_secs: 3300, nav_max_age_secs: 46_800, fallback_secs: 21_600 } };
    const out = { config: sb, sourcePrice: { price: p(1.08), timestamp: NOW - 7_200 }, adapterPrice: { price: p(1.08), timestamp: NOW - 7_200 } };
    const r = evaluateStatus(snapshot(out, { navOracle: 'CNAV' }));
    expect(r.assets[0]!.state).toBe('standby');
    const f = r.findings.find((x) => x.code === 'SOURCE_STANDBY')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/7200 s old.*14400 s left.*stop new borrowing/);
    expect(r.findings.find((x) => x.code === 'SOURCE_STALE')!.message).toMatch(/answers from its standby \(D19\)/);
    expect(r.assets[0]!.navCheck).toEqual({ disagreeBps: 300, confirmSecs: 3300, navMaxAgeSecs: 46_800, fallbackSecs: 21_600 });
    // Standby off: the old None and the D3 wording.
    const off = evaluateStatus(snapshot({ ...out, config: { ...sb, nav: { ...sb.nav, fallback_secs: 0 } }, adapterPrice: null }, { navOracle: 'CNAV' }));
    expect(off.findings.map((x) => x.code)).not.toContain('SOURCE_STANDBY');
    expect(off.findings.find((x) => x.code === 'SOURCE_STALE')!.message).toMatch(/returns None.*no automatic backup source/);
  });

  it('does not judge an old NAV, and says when the NAV feed has no price', () => {
    expect(codes(snapshot({ ...at(0.5, 3 * 86_400) }))).toEqual(expect.arrayContaining(['warning:NAV_STALE']));
    expect(codes(snapshot({ ...at(0.5, 3 * 86_400) }))).not.toContain('alert:NAV_DIVERGENCE');
    expect(codes(snapshot({ nav: null }))).toContain('warning:NAV_UNAVAILABLE');
  });
  it('D17: a held fall, the governed ref against the NAV, and a NAV check with no NAV oracle', () => {
    const navCfg = { ...GUARDED, nav: { disagree_bps: 300, confirm_secs: 3300, nav_max_age_secs: 46_800 } };
    const held = { config: navCfg, nav: { value: 1.08, timestamp: NOW - 600 }, sourcePrice: { price: p(0.75), timestamp: NOW - 60 }, adapterPrice: { price: p(1.0476), timestamp: NOW - 60 } };
    expect(codes(snapshot(held, { navOracle: 'CNAV' }))).toContain('alert:PRICE_UNCONFIRMED');
    // Without the NAV check an answer above the source is not a hold.
    expect(codes(snapshot({ ...held, config: GUARDED }, { navOracle: 'CNAV' }))).not.toContain('alert:PRICE_UNCONFIRMED');
    // ref 1.08 vs NAV 1.00: +8 %.
    const gap = evaluateStatus(snapshot({ config: navCfg, nav: { value: 1.0, timestamp: NOW - 600 }, sourcePrice: { price: p(1.0), timestamp: NOW - 60 }, adapterPrice: { price: p(1.0), timestamp: NOW - 60 } }, { navOracle: 'CNAV' })).findings.find((x) => x.code === 'REF_NAV_GAP')!;
    expect(gap.severity).toBe('alert');
    expect(gap.message).toMatch(/\+8\.00%.*above the NAV/);
    expect(codes(snapshot({ config: navCfg, nav: { value: 1.075, timestamp: NOW - 600 } }, { navOracle: 'CNAV' }))).not.toContain('warning:REF_NAV_GAP');
    expect(codes(snapshot({ config: navCfg }, { navOracle: null }))).toContain('warning:NAV_CHECK_WITHOUT_FEED');
    expect(codes(snapshot({ config: navCfg }, { navOracle: 'CNAV' }))).not.toContain('warning:NAV_CHECK_WITHOUT_FEED');
    expect(codes(snapshot({}, { queuedNavOracle: { address: null, eta: NOW + 86_400 } }))).toContain('warning:QUEUED_NAV_ORACLE');
  });

  it('D17: report 1.2.0 shows the NAV oracle, the NAV check and the NAV read, and leaves them out for an older adapter', () => {
    const navCfg = { ...GUARDED, nav: { disagree_bps: 300, confirm_secs: 3300, nav_max_age_secs: 46_800 } };
    const r = evaluateStatus(snapshot({ config: navCfg, nav: { value: 1.08, timestamp: NOW - 600 } }, { navOracle: 'CNAV' }));
    expect(r.schemaVersion).toBe('1.3.0');
    expect(r.adapter.navOracle).toBe('CNAV');
    expect(r.assets[0]!.navCheck).toEqual({ disagreeBps: 300, confirmSecs: 3300, navMaxAgeSecs: 46_800 });
    expect(r.assets[0]!.navPrice).toBe(1.08);
    expect(statusSummary(r)).toMatch(/NAV oracle CNAV[\s\S]*NAV check 300 bps \/ 3300 s, NAV 1\.08/);
    const off = evaluateStatus(snapshot({ config: { ...GUARDED, nav: null } }, { navOracle: null }));
    expect(off.adapter.navOracle).toBeNull();
    expect(off.assets[0]!.navCheck).toBeNull();
    const old = evaluateStatus(snapshot());
    expect('navOracle' in old.adapter).toBe(false);
    expect('navCheck' in old.assets[0]!).toBe(false);
  });

});

describe('the USDC peg against an independent market (D2)', () => {
  const withPeg = (pegMarket: AssetStatusInput['pegMarket'], sourcePrice?: bigint | null) => {
    const s = snapshot();
    Object.assign(s.adapter.assets[1]!, { pegMarket });
    if (sourcePrice !== undefined) s.adapter.assets[1]!.sourcePrice = sourcePrice === null ? null : { price: sourcePrice, timestamp: NOW - 60 };
    return evaluateStatus(s);
  };
  const mkt = (price: number, trades = 20) => ({ price, trades, volumeUsd: 50_000, windowSecs: 3_600 });
  const has = (r: ReturnType<typeof evaluateStatus>, code: string) => r.findings.some((f) => f.code === code);

  it('is silent when nothing is configured or the market agrees', () => {
    for (const r of [withPeg(undefined), withPeg(mkt(1.0), p(1))]) {
      for (const c of ['FIXED_PEG_MARKET_BREAK', 'FIXED_PEG_MARKET_UNREAD', 'FIXED_PEG_SOURCE_DISAGREE']) expect(has(r, c)).toBe(false);
    }
  });

  it('alerts when the market leaves the break band even though the source still says 1', () => {
    for (const off of [0.98, 1.03]) {
      const r = withPeg(mkt(off), p(1));
      const f = r.findings.find((x) => x.code === 'FIXED_PEG_MARKET_BREAK')!;
      expect(f).toMatchObject({ severity: 'alert', subject: 'USDC' });
      expect(f.message).toMatch(/The source oracle says 1\./);
      expect(r.verdict).toBe('alert');
      expect(r.assets[1]).toMatchObject({ state: 'fixed', adapterPrice: 1 });
    }
    expect(has(withPeg(mkt(0.98), null), 'FIXED_PEG_MARKET_BREAK')).toBe(true);
  });

  it('warns when the source and the market disagree inside the band', () => {
    const r = withPeg(mkt(0.99), p(1.0));
    expect(r.findings.find((x) => x.code === 'FIXED_PEG_SOURCE_DISAGREE')).toMatchObject({ severity: 'warning' });
    expect(has(withPeg(mkt(0.9995), p(1.0)), 'FIXED_PEG_SOURCE_DISAGREE')).toBe(false);
    expect(has(withPeg(mkt(0.99), null), 'FIXED_PEG_SOURCE_DISAGREE')).toBe(false);
  });

  it('does not judge a thin or unreadable market', () => {
    const thin = withPeg(mkt(0.5, 2), p(1));
    expect(thin.findings.find((x) => x.code === 'FIXED_PEG_MARKET_UNREAD')).toMatchObject({ severity: 'warning' });
    expect(has(thin, 'FIXED_PEG_MARKET_BREAK')).toBe(false);
    expect(has(withPeg(null, p(1)), 'FIXED_PEG_MARKET_UNREAD')).toBe(true);
  });
});

describe('marketPegPrice and the env option', () => {
  it('weights the price by volume and parses AEGIS_MONITOR_PEG_MARKETS', async () => {
    const { marketPegPrice, snapshotOptionsFromEnv } = await import('../src/status.ts');
    const r = marketPegPrice([{ trade_count: '3', base_volume: '100', counter_volume: '99' }, { trade_count: 2, base_volume: '300', counter_volume: '301' }], 3_600);
    expect(r.price).toBeCloseTo(400 / 400, 12);
    expect(r).toMatchObject({ trades: 5, volumeUsd: 400, windowSecs: 3_600 });
    expect(marketPegPrice([], 3_600)).toMatchObject({ price: 0, trades: 0 });
    const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
    const o = snapshotOptionsFromEnv({ AEGIS_MONITOR_PEG_MARKETS: `USDC=USDC:${ISSUER}/EURC:${ISSUER}`, HORIZON_URL: 'https://horizon-testnet.stellar.org' }, null);
    expect((o.pegMarkets!.get('USDC')!.counter as { code: string }).code).toBe('EURC');
    expect(o.horizon).toBeDefined();
    expect(snapshotOptionsFromEnv({}, null).pegMarkets!.size).toBe(0);
  });
});

describe('the USDC peg priced through USDC/XLM', () => {
  it('names the XLM leg in the alert, and keeps the stablecoin wording otherwise', () => {
    const s = snapshot();
    Object.assign(s.adapter.assets[1]!, { pegMarket: { price: 0.97, trades: 4_000, volumeUsd: 300_000, windowSecs: 3_600, xlmUsd: 0.25 } });
    const f = evaluateStatus(s).findings.find((x) => x.code === 'FIXED_PEG_MARKET_BREAK')!;
    expect(f.severity).toBe('alert');
    expect(f.message).toMatch(/Priced through USDC\/XLM × the source's XLM at 0\.25/);
    expect(f.message).not.toMatch(/another stablecoin/);
    const t = snapshot();
    Object.assign(t.adapter.assets[1]!, { pegMarket: { price: 0.97, trades: 40, volumeUsd: 3_000, windowSecs: 3_600 } });
    expect(evaluateStatus(t).findings.find((x) => x.code === 'FIXED_PEG_MARKET_BREAK')!.message).toMatch(/another stablecoin/);
  });
});

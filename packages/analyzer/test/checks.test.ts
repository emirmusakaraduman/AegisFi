import { describe, expect, it } from 'vitest';
import { decideVerdict, evaluateLiquidation, evaluateRedLines, evaluateWarnings, type CheckFacts } from '../src/checks.ts';
import { DEFAULT_THRESHOLDS } from '../src/config.ts';
import { normalizeOrderBook, summarizeOrderBook } from '../src/orderbook.ts';
import type { IssuerSection, MarketsSection, RedLineId } from '../src/risk-card.ts';
import { summarizeVolume } from '../src/volume.ts';
import { USDC, USTRY, USTRY_ISSUER, USTRY_SAC, USTRY_SAC_ADMIN, WASM_HASH, level, oracleQuote } from './fixtures.ts';

const T = DEFAULT_THRESHOLDS;

function issuer(f: Partial<IssuerSection['flags']> = {}): IssuerSection {
  const flags = { authRequired: false, authRevocable: false, authClawbackEnabled: false, authImmutable: false, ...f };
  return {
    accountId: USTRY_ISSUER,
    homeDomain: null,
    flags,
    powers: {
      requiresAuthorization: flags.authRequired,
      canFreeze: flags.authRevocable,
      canClawback: flags.authClawbackEnabled,
      flagsLocked: flags.authImmutable,
    },
    masterKeyWeight: 1,
    signerCount: 1,
    thresholds: { low: 0, medium: 0, high: 0 },
    control: { keysForLow: 2, keysForMedium: 2, keysForHigh: 2 },
  };
}

function markets(o: { bids?: boolean; depthUsd?: number; volumeUsd?: number; spreadPct?: number | null } = {}): MarketsSection {
  const bids = o.bids ?? true;
  const orderBook = summarizeOrderBook(
    normalizeOrderBook({ bids: bids ? [level('1.0000000', '1000000.0000000')] : [], asks: [level('1.0010000', '1000.0000000')] }, 200),
    T.bidDepthBandsPct,
    T.askDepthBandsPct,
  );
  const depth = o.depthUsd ?? 1_000_000;
  return {
    window: { startMs: 0, endMs: 0, resolutionMs: 3_600_000 },
    pairs: [{ quote: USDC, quoteUsd: 1, orderBook, levels: { bids: [], asks: [] }, volume7d: summarizeVolume([]), hourly: [] }],
    amm: { totalPools: 0, shownPools: 0, pools: [] },
    summary: {
      midPriceUsd: 1,
      midPriceSource: `sdex:${USDC}`,
      bestBidUsd: 1,
      bestAskUsd: 1.001,
      spreadPct: o.spreadPct === undefined ? 0.1 : o.spreadPct,
      bidDepthUsd: T.bidDepthBandsPct.map((bandPct) => ({ bandPct, sdexUsd: depth, ammUsd: 0, totalUsd: depth, lowerBound: false })),
      askDepthUsd: [],
      volume7dUsd: o.volumeUsd ?? 1_000_000,
      volume7dToken: 1_000_000,
      tradeCount7d: 500,
      ammTvlUsd: 0,
      volatility: null,
    },
  };
}

/** A clean, liquid, unrestricted SAC token with a fresh oracle price and a NAV. */
function facts(): CheckFacts {
  return {
    token: {
      type: 'classic_sac',
      asset: USTRY,
      code: 'USTRY',
      issuer: USTRY_ISSUER,
      contractId: USTRY_SAC,
      sac: { derivedAddress: USTRY_SAC, deployed: true, matchesInput: null, admin: USTRY_ISSUER, adminIsIssuer: true, adminIsContract: false },
      wasmHash: null,
      decimals: 7,
      name: USTRY,
      symbol: 'USTRY',
      sameCodeOtherIssuers: 0,
      largestIssuerForCode: true,
    },
    issuer: issuer(),
    markets: markets(),
    priceSource: {
      oracle: 'CORACLE',
      kind: 'aggregated',
      kindSource: 'declared',
      checked: true,
      error: null,
      quote: oracleQuote(1, 60),
      priceUsd: 1,
      ageSecs: 60,
      deviationFromMarketPct: 0,
      referenceNavUsd: 1,
    },
    plannedSetup: { usesAegisAdapter: null, liquidatorAuthorizationPlanned: null, customContractReviewed: null, referenceNavUsd: 1 },
  };
}

function customToken(f: CheckFacts): CheckFacts {
  return {
    ...f,
    token: { ...f.token, type: 'soroban_custom', asset: null, code: null, issuer: null, sac: null, wasmHash: WASM_HASH },
    issuer: null,
  };
}

function line(f: CheckFacts, id: RedLineId): string {
  return evaluateRedLines(f).find((r) => r.id === id)!.status;
}

function verdict(f: CheckFacts): string {
  const redLines = evaluateRedLines(f);
  const liquidation = evaluateLiquidation(f, T);
  return decideVerdict(redLines, liquidation, evaluateWarnings(f, T)).status;
}

function codes(f: CheckFacts): string[] {
  return evaluateLiquidation(f, T).findings.map((x) => x.code);
}

describe('baseline', () => {
  it('a clean, liquid token is eligible with no findings', () => {
    const f = facts();
    expect(evaluateRedLines(f).map((r) => r.status)).toEqual(['clear', 'clear', 'clear', 'clear']);
    expect(evaluateLiquidation(f, T)).toEqual({ level: 'ok', findings: [] });
    expect(evaluateWarnings(f, T)).toEqual([]);
    expect(verdict(f)).toBe('ELIGIBLE_WITH_CONDITIONS');
  });
});

describe('red line: clawback without adapter', () => {
  const clawback = (adapter: boolean | null): CheckFacts => {
    const f = facts();
    return { ...f, issuer: issuer({ authClawbackEnabled: true }), plannedSetup: { ...f.plannedSetup, usesAegisAdapter: adapter } };
  };

  it('needs input until the adapter is declared', () => {
    expect(line(clawback(null), 'CLAWBACK_WITHOUT_ADAPTER')).toBe('needs_input');
    expect(verdict(clawback(null))).toBe('NEEDS_INPUT');
  });

  it('is triggered when the pool will not use the adapter: NOT_ELIGIBLE', () => {
    expect(line(clawback(false), 'CLAWBACK_WITHOUT_ADAPTER')).toBe('triggered');
    expect(verdict(clawback(false))).toBe('NOT_ELIGIBLE');
  });

  it('is clear with the adapter, but the clawback power is still a liquidation warning', () => {
    expect(line(clawback(true), 'CLAWBACK_WITHOUT_ADAPTER')).toBe('clear');
    expect(codes(clawback(true))).toEqual(['ISSUER_CAN_CLAWBACK']);
    expect(verdict(clawback(true))).toBe('ELIGIBLE_WITH_CONDITIONS');
  });
});

describe('red line: permissioned token without liquidator authorization', () => {
  const permissioned = (planned: boolean | null): CheckFacts => {
    const f = facts();
    return {
      ...f,
      issuer: issuer({ authRequired: true, authRevocable: true }),
      plannedSetup: { ...f.plannedSetup, liquidatorAuthorizationPlanned: planned },
    };
  };

  it('needs input, is triggered when not planned, clear when planned', () => {
    expect(line(permissioned(null), 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH')).toBe('needs_input');
    expect(line(permissioned(false), 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH')).toBe('triggered');
    expect(verdict(permissioned(false))).toBe('NOT_ELIGIBLE');
    expect(line(permissioned(true), 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH')).toBe('clear');
    expect(codes(permissioned(true))).toEqual(['AUTHORIZATION_REQUIRED', 'ISSUER_CAN_FREEZE']);
  });
});

describe('red line: unreviewed custom contract', () => {
  it('is triggered for a custom token until declared reviewed', () => {
    const f = customToken(facts());
    expect(line(f, 'UNREVIEWED_CUSTOM_CONTRACT')).toBe('triggered');
    expect(verdict(f)).toBe('NOT_ELIGIBLE');
    // Clawback and transfer restrictions of a custom contract are unknown.
    expect(line(f, 'CLAWBACK_WITHOUT_ADAPTER')).toBe('needs_input');
    expect(line(f, 'PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH')).toBe('needs_input');
    expect(codes(f)).toEqual(['MARKET_NOT_COVERED']);
  });

  it('is clear once reviewed and the other inputs are declared', () => {
    const base = customToken(facts());
    const f: CheckFacts = {
      ...base,
      plannedSetup: { ...base.plannedSetup, customContractReviewed: true, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true },
    };
    expect(evaluateRedLines(f).every((r) => r.status === 'clear')).toBe(true);
    expect(verdict(f)).toBe('ELIGIBLE_WITH_CONDITIONS');
  });

  it('a classic token is never flagged as a custom contract', () => {
    expect(line({ ...facts(), plannedSetup: { ...facts().plannedSetup, customContractReviewed: false } }, 'UNREVIEWED_CUSTOM_CONTRACT')).toBe('clear');
  });
});

describe('red line: no price source and no NAV', () => {
  const noQuote = (checked: boolean, nav: number | null): CheckFacts => {
    const f = facts();
    return {
      ...f,
      priceSource: { ...f.priceSource, checked, quote: null, priceUsd: null, ageSecs: null, deviationFromMarketPct: null, error: checked ? 'boom' : null },
      plannedSetup: { ...f.plannedSetup, referenceNavUsd: nav },
    };
  };

  it('needs input when no oracle was checked and no NAV was given', () => {
    expect(line(noQuote(false, null), 'NO_PRICE_SOURCE_OR_NAV')).toBe('needs_input');
  });

  it('is triggered when the oracle has no price and there is no NAV', () => {
    const f = noQuote(true, null);
    expect(line(f, 'NO_PRICE_SOURCE_OR_NAV')).toBe('triggered');
    expect(evaluateRedLines(f)[1]!.detail).toContain('(boom)');
    expect(codes(f)).toContain('NO_ORACLE_PRICE');
    expect(verdict(f)).toBe('NOT_ELIGIBLE');
  });

  it('is clear with a reference NAV even without an oracle price', () => {
    expect(line(noQuote(true, 1.07), 'NO_PRICE_SOURCE_OR_NAV')).toBe('clear');
  });

  // Audit fix: a quote alone is not a trusted price; its source matters.
  const quoted = (kind: 'dex' | 'aggregated' | 'admin' | 'unknown', nav: number | null): CheckFacts => {
    const f = facts();
    return { ...f, priceSource: { ...f.priceSource, kind }, plannedSetup: { ...f.plannedSetup, referenceNavUsd: nav } };
  };

  it('a DEX-made oracle price needs the issuer NAV: it cannot be its own reference', () => {
    const f = quoted('dex', null);
    expect(line(f, 'NO_PRICE_SOURCE_OR_NAV')).toBe('needs_input');
    expect(evaluateRedLines(f)[1]!.detail).toContain('Stellar DEX trades');
    expect(verdict(f)).toBe('NEEDS_INPUT');
    expect(line(quoted('dex', 1.07), 'NO_PRICE_SOURCE_OR_NAV')).toBe('clear');
  });

  it('an oracle of unknown make needs a declaration or a NAV', () => {
    expect(line(quoted('unknown', null), 'NO_PRICE_SOURCE_OR_NAV')).toBe('needs_input');
    expect(evaluateRedLines(quoted('unknown', null))[1]!.detail).toContain('--oracle-kind');
  });

  it('aggregated and admin-written sources are trusted without a NAV', () => {
    expect(line(quoted('aggregated', null), 'NO_PRICE_SOURCE_OR_NAV')).toBe('clear');
    expect(line(quoted('admin', null), 'NO_PRICE_SOURCE_OR_NAV')).toBe('clear');
  });
});

describe('liquidation suitability', () => {
  it('blocks when there is no market to sell seized collateral into', () => {
    const f = { ...facts(), markets: markets({ bids: false }) };
    const l = evaluateLiquidation(f, T);
    expect(l.level).toBe('blocked');
    expect(l.findings[0]).toMatchObject({ code: 'NO_MARKET', severity: 'blocking' });
    expect(verdict(f)).toBe('NOT_ELIGIBLE');
  });

  it('warns about thin depth, wide spread and low volume at the configured thresholds', () => {
    expect(codes({ ...facts(), markets: markets({ depthUsd: T.minLiquidationDepthUsd - 1 }) })).toEqual(['THIN_DEPTH']);
    expect(codes({ ...facts(), markets: markets({ depthUsd: T.minLiquidationDepthUsd }) })).toEqual([]);
    expect(codes({ ...facts(), markets: markets({ spreadPct: T.maxSpreadPct + 0.01 }) })).toEqual(['WIDE_SPREAD']);
    expect(codes({ ...facts(), markets: markets({ spreadPct: null }) })).toEqual([]);
    expect(codes({ ...facts(), markets: markets({ volumeUsd: T.minVolume7dUsd - 1 }) })).toEqual(['LOW_VOLUME']);
  });

  it('blocks when the oracle price is older than Blend accepts (24 h)', () => {
    const f = facts();
    const old = { ...f, priceSource: { ...f.priceSource, ageSecs: 86_401 } };
    expect(evaluateLiquidation(old, T)).toMatchObject({ level: 'blocked', findings: [{ code: 'ORACLE_TOO_OLD_FOR_BLEND' }] });
    expect(verdict(old)).toBe('NOT_ELIGIBLE');
    // Exactly 24 h is still accepted by Blend (`timestamp + 86400 < now` rejects).
    const edge = { ...f, priceSource: { ...f.priceSource, ageSecs: 86_400 } };
    expect(codes(edge)).toEqual(['ORACLE_STALE']);
  });

  it('warns when the oracle price is older than the staleness threshold', () => {
    const f = facts();
    expect(codes({ ...f, priceSource: { ...f.priceSource, ageSecs: T.maxOracleAgeSecs + 1 } })).toEqual(['ORACLE_STALE']);
    expect(codes({ ...f, priceSource: { ...f.priceSource, ageSecs: T.maxOracleAgeSecs } })).toEqual([]);
  });

  it('warns when the oracle timestamp is ahead of the ledger', () => {
    const f = facts();
    expect(codes({ ...f, priceSource: { ...f.priceSource, ageSecs: -(T.maxOracleFutureSecs + 1) } })).toEqual(['ORACLE_TIMESTAMP_IN_FUTURE']);
    expect(codes({ ...f, priceSource: { ...f.priceSource, ageSecs: -T.maxOracleFutureSecs } })).toEqual([]);
  });
});

describe('other warnings', () => {
  const sac = (over: Partial<NonNullable<CheckFacts['token']['sac']>>): CheckFacts => {
    const f = facts();
    return { ...f, token: { ...f.token, sac: { ...f.token.sac!, ...over } } };
  };
  const warn = (f: CheckFacts) => evaluateWarnings(f, T).map((w) => `${w.code}/${w.severity}`);

  it('SAC not deployed, address mismatch (blocking), admin is a contract', () => {
    expect(warn(sac({ deployed: false }))).toEqual(['SAC_NOT_DEPLOYED/warning']);
    expect(warn(sac({ matchesInput: false }))).toEqual(['SAC_ADDRESS_MISMATCH/blocking']);
    expect(verdict(sac({ matchesInput: false }))).toBe('NOT_ELIGIBLE');
    expect(warn(sac({ admin: USTRY_SAC_ADMIN, adminIsIssuer: false, adminIsContract: true }))).toEqual(['SAC_ADMIN_NOT_ISSUER/warning']);
    expect(evaluateWarnings(sac({ admin: USTRY_SAC_ADMIN, adminIsIssuer: false, adminIsContract: true }), T)[0]!.message).toContain(
      'is a contract',
    );
    expect(warn(sac({ admin: null, adminIsIssuer: null, adminIsContract: null }))).toEqual(['SAC_ADMIN_UNKNOWN/warning']);
  });

  it('does not call a locked issuer harmless when a separate SAC admin can still act', () => {
    const f = facts();
    const locked = { ...f, issuer: { ...f.issuer!, control: { keysForLow: null, keysForMedium: null, keysForHigh: null } } };
    const msg = (x: CheckFacts) => evaluateWarnings(x, T).find((w) => w.code === 'ISSUER_LOCKED')!.message;
    const withAdmin = { ...locked, token: { ...locked.token, sac: { ...locked.token.sac!, admin: 'GADMIN', adminIsIssuer: false, adminIsContract: false, adminKeysForMedium: 1 } } };
    expect(msg(withAdmin)).toMatch(/SAC admin \(GADMIN\) is another party/);
    expect(evaluateWarnings(withAdmin, T).find((w) => w.code === 'SAC_ADMIN_NOT_ISSUER')!.message).toMatch(/One key of that account is enough/);
    const same = { ...locked, token: { ...locked.token, sac: { ...locked.token.sac!, admin: 'GISSUER', adminIsIssuer: true, adminIsContract: false } } };
    expect(msg(same)).toMatch(/no more minting/);
  });

  it('warns when holder concentration could not be measured', () => {
    const f = facts();
    const supply = { contractShare: 0, inContracts: 0, contractCount: 0, concentration: null } as unknown as NonNullable<CheckFacts['supply']>;
    expect(warn({ ...f, supply })).toEqual(['HOLDER_CONCENTRATION_UNKNOWN/warning']);
  });

  it('look-alike codes: info if this issuer is the largest, warning if not', () => {
    const f = facts();
    expect(warn({ ...f, token: { ...f.token, sameCodeOtherIssuers: 10, largestIssuerForCode: true } })).toEqual(['LOOKALIKE_CODES/info']);
    expect(warn({ ...f, token: { ...f.token, sameCodeOtherIssuers: 10, largestIssuerForCode: false } })).toEqual(['LOOKALIKE_CODES/warning']);
  });

  it('oracle deviation, non-USD base, missing NAV, unpriced quote', () => {
    const f = facts();
    expect(warn({ ...f, priceSource: { ...f.priceSource, deviationFromMarketPct: -5.5 } })).toEqual(['ORACLE_MARKET_DEVIATION/warning']);
    expect(warn({ ...f, priceSource: { ...f.priceSource, priceUsd: null } })).toEqual(['ORACLE_BASE_NOT_USD/info']);
    expect(warn({ ...f, plannedSetup: { ...f.plannedSetup, referenceNavUsd: null } })).toEqual(['NO_REFERENCE_NAV/info']);
    const m = markets();
    expect(warn({ ...f, markets: { ...m, pairs: [{ ...m.pairs[0]!, quote: 'native', quoteUsd: null }] } })).toEqual([
      'QUOTE_USD_UNKNOWN/info',
    ]);
  });
});

describe('decideVerdict', () => {
  it('a triggered red line wins over pending inputs, and lists the reasons', () => {
    const f = facts();
    const mixed: CheckFacts = {
      ...f,
      issuer: issuer({ authClawbackEnabled: true, authRequired: true }),
      plannedSetup: { ...f.plannedSetup, usesAegisAdapter: false, liquidatorAuthorizationPlanned: null },
    };
    const v = decideVerdict(evaluateRedLines(mixed), evaluateLiquidation(mixed, T), evaluateWarnings(mixed, T));
    expect(v.status).toBe('NOT_ELIGIBLE');
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0]).toMatch(/^CLAWBACK_WITHOUT_ADAPTER: /);
  });
});

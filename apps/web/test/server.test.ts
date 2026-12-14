import { readFileSync } from 'node:fs';
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ASSET_CLASSES as ANALYZER_CLASSES } from '@aegisfi/analyzer';
import { DEFAULT_SIM_CONFIG_PATH, parseSimConfig } from '@aegisfi/simulator';

// A throwaway testnet key for the dev signer; the real .env is never read here.
const DEV = Keypair.random();
const ENV: Record<string, string> = {
  STELLAR_NETWORK: 'testnet',
  NETWORK_PASSPHRASE: Networks.TESTNET,
  RPC_URL: 'https://soroban-testnet.stellar.org',
  FRIENDBOT_URL: 'https://friendbot.stellar.org',
  AEGIS_WEB_TESTNET_SERVICES: '1',
  AEGIS_WEB_DEV_SIGNER: '1',
  WEB_DEV_SIGNER_SECRET: DEV.secret(),
};
vi.mock('../lib/server/env.ts', async (orig) => {
  const real = await orig<typeof import('../lib/server/env.ts')>();
  return {
    ...real,
    env: () => ENV,
    servicesEnabled: () => ENV['AEGIS_WEB_TESTNET_SERVICES'] === '1',
    devSignerEnabled: () => ENV['AEGIS_WEB_DEV_SIGNER'] === '1',
  };
});

const { applyEdits, parseEdits } = await import('../lib/server/params.ts');
const { BadRequest, fitSimConfig, parseAnalyzeRequest, recommendFor, simulateFor, exampleCard } = await import('../lib/server/analysis.ts');
const { STEPS, devSign, operationFor, parsePlan, rememberPrepared, submit } = await import('../lib/server/setup.ts');
const { isLocalRequest, webOnly } = await import('../lib/server/env.ts');
const { allowedHost, body, clientId, handle, rateLimited, redact, MAX_BODY_BYTES } = await import('../lib/server/http.ts');
const { ASSET_CLASSES, analyzeBody, classConfirmed, shortDate } = await import('../components/TokenScreen.tsx');

const card = exampleCard();
// USTRY needs the issuer's NAV and, since the issuer can freeze, the backstop's size.
const base = { card, liquidationDays: 1, targetPoolSizeUsd: 1_000_000, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08, backstopUsd: 62_500 };
const report = recommendFor(base);

describe('screen 1: analyze request', () => {
  it('validates network, asset and class', () => {
    expect(parseAnalyzeRequest({ network: 'mainnet', asset: ' USTRY:GCRY ' })).toMatchObject({ network: 'mainnet', asset: 'USTRY:GCRY', usesAegisAdapter: true });
    expect(() => parseAnalyzeRequest({ network: 'futurenet', asset: 'X' })).toThrow(BadRequest);
    expect(() => parseAnalyzeRequest({ network: 'mainnet', asset: '' })).toThrow(BadRequest);
    expect(() => parseAnalyzeRequest({ network: 'mainnet', asset: 'x'.repeat(121) })).toThrow(BadRequest);
    expect(() => parseAnalyzeRequest({ network: 'mainnet', asset: 'A:B', assetClass: 'pizza' })).toThrow(BadRequest);
  });

  it('the asset classes in the UI are the analyzer\'s', () => {
    expect(ASSET_CLASSES).toEqual([...ANALYZER_CLASSES]);
  });

  it('never assumes liquidators are authorized: missing or unchecked is "not declared"', () => {
    expect(parseAnalyzeRequest({ network: 'mainnet', asset: 'A:B' }).liquidatorAuthorizationPlanned).toBeNull();
    expect(parseAnalyzeRequest({ network: 'mainnet', asset: 'A:B', liquidatorAuthorizationPlanned: 'yes' }).liquidatorAuthorizationPlanned).toBeNull();
    expect(parseAnalyzeRequest({ network: 'mainnet', asset: 'A:B', liquidatorAuthorizationPlanned: true }).liquidatorAuthorizationPlanned).toBe(true);
    expect(parseAnalyzeRequest({ network: 'mainnet', asset: 'A:B', assetClass: '' }).assetClass).toBeUndefined();
    const form = { network: 'mainnet' as const, asset: 'A:B', assetClass: '', usesAegisAdapter: true, liquidatorAuthorizationPlanned: false };
    expect(analyzeBody(form).liquidatorAuthorizationPlanned).toBeNull();
    expect(analyzeBody({ ...form, liquidatorAuthorizationPlanned: true }).liquidatorAuthorizationPlanned).toBe(true);
  });

  it('an AUTH_REQUIRED token gets no parameters until the box is checked', () => {
    const issuer = card.issuer!;
    const permissioned = { ...card, issuer: { ...issuer, flags: { ...issuer.flags, authRequired: true }, powers: { ...issuer.powers, requiresAuthorization: true } } };
    const { liquidatorAuthorizationPlanned: _unchecked, ...rest } = base;
    const r = recommendFor({ ...rest, card: permissioned });
    expect(r.verdict.status).toBe('NEEDS_INPUT');
    expect(r.verdict.reasons.join(' ')).toMatch(/PERMISSIONED_WITHOUT_LIQUIDATOR_AUTH/);
    expect(recommendFor({ ...base, card: permissioned }).verdict.status).toBe('RECOMMENDED');
  });

  it('a suggested or default asset class must be confirmed before the parameters step', () => {
    expect(classConfirmed(card)).toBe(true); // the saved card's class was set by hand
    expect(classConfirmed({ ...card, assetClass: { value: 'tokenized_treasury', source: 'stellar_toml', basis: 'stellar.toml: bond' } })).toBe(false);
    expect(classConfirmed({ ...card, assetClass: { value: 'unspecified', source: 'default' } })).toBe(false);
    expect(classConfirmed(null)).toBe(false);
  });

  it("labels the offline card with the saved card's date", () => {
    expect(shortDate(card.generatedAt)).toBe('5 Dec');
    expect(shortDate(null)).toBeNull();
    expect(shortDate('nope')).toBeNull();
  });
});

describe('screen 2: recommendation and edits', () => {
  it('recommends USTRY and recomputes from the card (never from a report sent by the browser)', () => {
    expect(report.verdict.status).toBe('RECOMMENDED');
    expect(() => recommendFor({ ...base, card: { nope: 1 } })).toThrow(BadRequest);
    expect(() => recommendFor({ ...base, targetPoolSizeUsd: 1 })).toThrow(BadRequest);
    expect(() => recommendFor({ ...base, liquidationDays: Number.NaN })).toThrow(BadRequest);
  });

  it('asks for the NAV and the backstop instead of guessing them', () => {
    expect(recommendFor({ ...base, referenceNavUsd: null }).verdict.status).toBe('NEEDS_INPUT');
    expect(recommendFor({ ...base, backstopUsd: '' }).verdict.status).toBe('NEEDS_INPUT');
    expect(() => recommendFor({ ...base, backstopUsd: -1 })).toThrow(BadRequest);
    expect(() => recommendFor({ ...base, referenceNavUsd: 'x' })).toThrow(BadRequest);
    expect(report.recommendations!.adapter.rwa.config.ref_price).toBe('108000000000000');
    expect(report.analysis!.bounds.jumpRisk).toMatchObject({ backstopUsd: 62_500 });
  });

  it('no edits: same values, same B_max as the risk engine', () => {
    const a = applyEdits(report, {});
    expect(a.errors).toEqual([]);
    expect(a.changed).toEqual([]);
    expect(a.derived.maxBorrowUsd).toBeCloseTo(report.analysis!.bounds.maxBorrowUsd, 2);
    expect(a.derived.capPriceUsd).toBeCloseTo(report.analysis!.prices.capPriceUsd, 12);
    expect(a.report).not.toBe(report);
  });

  it('applies edits to every on-chain field and recomputes B_max', () => {
    const a = applyEdits(
      report,
      parseEdits({ cFactor: '0.7', supplyCapTokens: '100000', util: '0.3', maxUtil: '0.6', minCollateralUsd: '250', capBps: '300', hardBandBps: '2500', lowBandBps: '1500', windowSecs: '1800', maxAgeSecs: '600', maxRefStepBps: '200' }),
    );
    const rec = a.report.recommendations!;
    expect(a.errors).toEqual([]);
    expect(a.changed.sort()).toEqual(['cFactor', 'capBps', 'hardBandBps', 'lowBandBps', 'maxAgeSecs', 'maxRefStepBps', 'maxUtil', 'minCollateralUsd', 'supplyCapTokens', 'util', 'windowSecs']);
    expect(rec.rwaReserve.config.c_factor).toBe(7_000_000);
    expect(rec.rwaReserve.config.supply_cap).toBe('1000000000000');
    expect(rec.debtReserve.util.onChain).toBe(3_000_000);
    expect(rec.debtReserve.max_util.onChain).toBe(6_000_000);
    expect(rec.pool.min_collateral.onChain).toBe('25000000000000000');
    expect(rec.adapter.rwa.config).toMatchObject({ cap_bps: 300, hard_band_bps: 2500, low_band_bps: 1500, window_secs: 1800, max_age_secs: 600, max_ref_step_bps: 200 });
    expect(a.derived.lowBandPriceUsd).toBeCloseTo(1.08 * 0.85, 12);
    // Shorter window, wider low band and a larger ref step than recommended: each says what it gives up.
    expect(a.warnings.join(' ')).toMatch(/window_secs 1800 is shorter/);
    expect(a.warnings.join(' ')).toMatch(/low_band_bps 1500 is wider/);
    expect(a.warnings.join(' ')).toMatch(/max_ref_step_bps 200/);
    expect(a.usdcReserve.max_util).toBe(6_000_000);
    const cap = Number((BigInt(rec.adapter.rwa.config.ref_price) * 10_300n) / 10_000n) / 1e14;
    expect(a.derived.maxBorrowUsd).toBeCloseTo(100_000 * cap * 0.7, 6);
    expect(a.warnings.some((w) => w.includes('multisig'))).toBe(true);
    // The source report is untouched.
    expect(report.recommendations!.rwaReserve.config.c_factor).toBe(8_300_000);
  });

  it('warns when the confirmation window is turned off and rejects a window the contract would refuse', () => {
    const off = applyEdits(report, parseEdits({ windowSecs: '0' }));
    expect(off.errors).toEqual([]);
    // D14: the lower alert line does not depend on the window.
    expect(off.derived.lowBandPriceUsd).not.toBeNull();
    expect(off.warnings.join(' ')).toMatch(/Confirmation window off/);
    expect(applyEdits(report, parseEdits({ windowSecs: '86400' })).errors.join(' ')).toMatch(/window_secs/);
    expect(applyEdits(report, parseEdits({ lowBandBps: '10001' })).errors.join(' ')).toMatch(/low_band_bps/);
    expect(applyEdits(report, parseEdits({ maxRefStepBps: '1001' })).errors.join(' ')).toMatch(/max_ref_step_bps/);
  });

  it('rejects what the contracts would reject', () => {
    const errs = (e: Record<string, string>) => applyEdits(report, parseEdits(e)).errors.join(' | ');
    expect(errs({ maxUtil: '0.3' })).toContain('max_util must be in (util, 1]');
    expect(errs({ util: '0.95' })).toContain('util > 0.9');
    expect(errs({ cFactor: '1.2' })).toContain('c_factor');
    expect(errs({ cFactor: '0' })).toContain('c_factor');
    expect(errs({ capBps: '3000' })).toContain('cap_bps must be ≤ hard_band_bps');
    expect(errs({ maxAgeSecs: '0' })).toContain('max_age_secs');
    expect(errs({ maxAgeSecs: '90000' })).toContain('max_age_secs');
    expect(errs({ capBps: '1.5' })).toContain('cap_bps');
    expect(errs({ supplyCapTokens: '0' })).toContain('supply cap');
    expect(() => parseEdits({ cFactor: 'abc' })).toThrow(BadRequest);
  });

  it('warns when an edit gives up safety', () => {
    const limit = applyEdits(report, {}).derived.cFactorManipulationLimit;
    const above = applyEdits(report, { cFactor: Math.min(1, Math.ceil((limit + 0.01) * 100) / 100) });
    expect(above.warnings.join(' ')).toMatch(/pushing the price to the cap could pay|above the recommended/);
    expect(applyEdits(report, { supplyCapTokens: 400_000 }).warnings.join(' ')).toContain('Supply cap is above');
    expect(applyEdits(report, { maxAgeSecs: 3_600 }).warnings.join(' ')).toContain('stale prices');
  });

  it('min_collateral needs at least 2 oracle decimals (no negative exponent)', () => {
    const odd = structuredClone(report);
    odd.analysis!.prices.oracleDecimals = 1;
    expect(applyEdits(odd, { minCollateralUsd: 100 }).errors.join(' ')).toContain('oracle decimals');
  });

  it('refuses a report without parameters', () => {
    expect(() => applyEdits({ ...report, verdict: { ...report.verdict, status: 'NOT_ELIGIBLE' } }, {})).toThrow(BadRequest);
  });
});

describe('screen 3: simulation', () => {
  it('runs the Phase 5 scenarios with the edited parameters', () => {
    const sim = simulateFor(card, applyEdits(report, {}).report);
    expect(sim.scenarios.map((s) => s.id)).toEqual([
      'price-drop',
      'stale-oracle',
      'pump',
      'liquidity-cut',
      'issuer-freeze',
      'yieldblox',
      'breaker-attack',
      'hold-above-band',
      'downward-push',
      'nav-move',
      'nav-drift',
      'crash',
      'interest-accrual',
      'auction',
      'cascade',
      'backstop-stress',
      'hold-in-band',
      'dip-then-pin',
      'ref-cut-rwa',
      'ref-cut-usdc',
      'push-down-nav',
      'nav-feed-fail',
      'source-outage',
    ]);
    expect(sim.scenarios.find((s) => s.id === 'yieldblox')!.variants.map((v) => v.extra?.['borrowUsd'])).toEqual([1_000_196.7, 11_140.97, 11_140.97]);
    // The web keeps the portfolio at ≤ 80% of the supply cap: 0.8 × 68,000 / 50 = 1,088 tokens a position.
    expect(sim.portfolioNote).toMatch(/resized to 1,088 tokens each \(from 1,200\)/);
  });

  it('shrinks the synthetic portfolio to fit a smaller pool instead of failing', () => {
    const small = applyEdits(recommendFor({ ...base, targetPoolSizeUsd: 100_000 }), { supplyCapTokens: 20_000 }).report;
    const fitted = fitSimConfig(parseSimConfig(JSON.parse(readFileSync(DEFAULT_SIM_CONFIG_PATH, 'utf8'))), small);
    expect(fitted.config.portfolio.collateralTokensPerPosition).toBeLessThan(4_000);
    expect(fitted.note).toContain('resized');
    const sim = simulateFor(card, small);
    expect(sim.portfolio.positions).toBe(50);
    expect(sim.portfolio.collateralTokens).toBeLessThanOrEqual(16_000);
  });
});

// ---------------------------------------------------------------------------
// Screen 4
// ---------------------------------------------------------------------------

const STACK = {
  adapter: 'CAV4MT5HSEKFS2E2HW7OJUM4TH4CTPE6DGTBEO7ISA3TPPQASBYT7TOH',
  poolFactory: 'CC4U6X26T5NPTJG6DWHOOS5Y4HERI4574CHUCY7EQ5TQUPIULQFLGCME',
  backstop: 'CCJALFWAUFIIT2FAPPVQR6Z426TUYFPCYCBQ3XZV5LIOBZVM4SLWB7ZM',
  comet: 'CDMGDJO6O4I2LI7RRI6NIA4FKS4H3MK3AJRX6DMZ2GUUTGRWERNUBLDT',
  rwa: { code: 'AEGRWA', sac: 'CCGVYV5B3IB7QX73T2FUWVGB2XUA32C2PDIKIE2IHSHG6TQN5TJF33WO', issuer: Keypair.random().publicKey() },
  usdc: 'CB7LSXPDAUPX735OLJ2YBBXRM7Q64NWEZJA6BEZWFBWJC5EGJ6YUUL4Z',
  blnd: 'CACX5OZ4VDLFVTXQUHF6YTJBU2BYDIULUDG45QJFJD4XSPTBP4LFA3XP',
};
const POOL = 'CBY6NMMS6JO3REVNCYFZPA5GSTUW4SV5RGIIMHOWZAQPJPENJNE3KS2L';

function planOf() {
  const a = applyEdits(report, {});
  const rec = a.report.recommendations!;
  return { minCollateral: String(rec.pool.min_collateral.onChain), rwaReserve: rec.rwaReserve.config, usdcReserve: a.usdcReserve, adapter: rec.adapter.rwa.config };
}

function invoked(op: xdr.Operation) {
  const decoded = Operation.fromXDRObject(op) as unknown as { func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: { bytes: Uint8Array }; args: xdr.ScVal[] } } };
  const call = decoded.func.invokeContract;
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: new TextDecoder().decode(call.functionName.bytes),
    args: call.args.map((a) => scValToNative(a) as unknown),
  };
}

describe('screen 4: plan', () => {
  it('accepts the plan from screen 2 and re-validates every field', () => {
    const plan = parsePlan(planOf());
    expect(plan.rwaReserve.l_factor).toBe(0);
    expect(() => parsePlan({ ...planOf(), rwaReserve: { ...planOf().rwaReserve, l_factor: 5_000_000 } })).toThrow('l_factor');
    expect(() => parsePlan({ ...planOf(), rwaReserve: { ...planOf().rwaReserve, decimals: 6 } })).toThrow('decimals');
    expect(() => parsePlan({ ...planOf(), usdcReserve: { ...planOf().usdcReserve, max_util: 1 } })).toThrow('USDC reserve');
    expect(() => parsePlan({ ...planOf(), minCollateral: '-1' })).toThrow('minCollateral');
    expect(() => parsePlan({ ...planOf(), adapter: { ...planOf().adapter, cap_bps: 99_999 } })).toThrow('adapter');
  });
});

describe('screen 4: wallet steps', () => {
  const plan = parsePlan(planOf());
  const user = Keypair.random().publicKey();

  it('lists the ten steps in Phase 4 order, wallet steps signed by the user', () => {
    expect(STEPS.map((s) => s.id)).toEqual(['fund', 'deploy', 'queue-usdc', 'set-usdc', 'queue-rwa', 'set-rwa', 'fund-lp', 'deposit', 'authorize', 'activate']);
    expect(STEPS.filter((s) => s.by === 'service').map((s) => s.id)).toEqual(['fund-lp', 'authorize']);
  });

  it('deploy: factory.deploy with the user as admin and the adapter as oracle', () => {
    const { op } = operationFor('deploy', STACK, user, plan, null);
    const call = invoked(op);
    expect(call.contract).toBe(STACK.poolFactory);
    expect(call.fn).toBe('deploy');
    const [admin, name, salt, oracle, takeRate, maxPos, minCol] = call.args;
    expect(admin).toBe(user);
    expect(name).toBe('AegisFi RWA (web)');
    expect((salt as Uint8Array).length).toBe(32);
    expect(oracle).toBe(STACK.adapter);
    expect(takeRate).toBe(1_000_000);
    expect(maxPos).toBe(4);
    expect(minCol).toBe(BigInt(plan.minCollateral));
  });

  it('reserve, deposit and activate steps need a pool and call the right functions', () => {
    const fns = (['queue-usdc', 'set-usdc', 'queue-rwa', 'set-rwa', 'deposit', 'activate'] as const).map((s) => invoked(operationFor(s, STACK, user, plan, POOL).op).fn);
    expect(fns).toEqual(['queue_set_reserve', 'set_reserve', 'queue_set_reserve', 'set_reserve', 'deposit', 'set_status']);
    expect(() => operationFor('set-usdc', STACK, user, plan, null)).toThrow(BadRequest);
    expect(() => operationFor('activate', STACK, user, plan, 'not-a-contract')).toThrow(BadRequest);
    expect(invoked(operationFor('activate', STACK, user, plan, POOL).op).args).toEqual([0]);
    const dep = invoked(operationFor('deposit', STACK, user, plan, POOL).op);
    expect(dep.contract).toBe(STACK.backstop);
    expect(dep.args.slice(0, 2)).toEqual([user, POOL]);
    const q = invoked(operationFor('queue-rwa', STACK, user, plan, POOL).op);
    expect(q.contract).toBe(POOL);
    expect(q.args[0]).toBe(STACK.rwa.sac);
    expect(q.args[1]).toMatchObject({ l_factor: 0, c_factor: plan.rwaReserve.c_factor, decimals: 7 });
  });
});

function txFrom(source: Keypair, passphrase: string) {
  return new TransactionBuilder(new Account(source.publicKey(), '1'), { fee: '100', networkPassphrase: passphrase })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(60)
    .build();
}

describe('dev signer and relay', () => {
  it('signs only its own testnet transactions', () => {
    const own = txFrom(DEV, Networks.TESTNET);
    expect(() => devSign({ xdr: own.toXDR() })).toThrow('only transactions this app prepared');
    rememberPrepared(own);
    const signed = devSign({ xdr: own.toXDR() });
    const tx = TransactionBuilder.fromXDR(signed.xdr, Networks.TESTNET);
    expect(tx.signatures).toHaveLength(1);
    expect(() => devSign({ xdr: txFrom(Keypair.random(), Networks.TESTNET).toXDR() })).toThrow('only its own');
    expect(() => devSign({ xdr: 'garbage' })).toThrow(BadRequest);
  });

  it('is off unless enabled', () => {
    ENV['AEGIS_WEB_DEV_SIGNER'] = '0';
    try {
      expect(() => devSign({ xdr: txFrom(DEV, Networks.TESTNET).toXDR() })).toThrow('off');
    } finally {
      ENV['AEGIS_WEB_DEV_SIGNER'] = '1';
    }
  });

  it('relays only signed transactions', async () => {
    await expect(submit({ xdr: txFrom(DEV, Networks.TESTNET).toXDR() })).rejects.toThrow('not signed');
    await expect(submit({ xdr: 'AAAA' })).rejects.toThrow(BadRequest);
  });
});

describe('http and locality', () => {
  it('local services answer loopback hosts only', () => {
    const req = (url: string, host: string) => new Request(url, { headers: { host } });
    expect(isLocalRequest(req('http://localhost:3000/api/x', 'localhost:3000'))).toBe(true);
    expect(isLocalRequest(req('http://127.0.0.1:3000/api/x', '127.0.0.1:3000'))).toBe(true);
    expect(isLocalRequest(req('http://192.168.1.10:3000/api/x', '192.168.1.10:3000'))).toBe(false);
    expect(isLocalRequest(req('http://localhost:3000/api/x', 'evil.example'))).toBe(false);
    // The socket address Next puts in x-forwarded-for, or a proxy's hop, must be loopback.
    const fwd = (xff: string, extra: Record<string, string> = {}) =>
      new Request('http://localhost:3000/api/x', { headers: { host: 'localhost:3000', 'x-forwarded-for': xff, ...extra } });
    expect(isLocalRequest(fwd('127.0.0.1'))).toBe(true);
    expect(isLocalRequest(fwd('::1'))).toBe(true);
    expect(isLocalRequest(fwd('::ffff:127.0.0.1'))).toBe(true);
    expect(isLocalRequest(fwd('203.0.113.9'))).toBe(false);
    expect(isLocalRequest(fwd('203.0.113.9, 127.0.0.1'))).toBe(false);
    expect(isLocalRequest(fwd('127.0.0.1', { forwarded: 'for=203.0.113.9' }))).toBe(false);
    expect(isLocalRequest(fwd('127.0.0.1', { 'x-real-ip': '203.0.113.9' }))).toBe(false);
  });

  it('redacts URLs, paths and secrets from error messages', () => {
    const m = redact(`fetch https://rpc.example/key=abc failed at C:\\Users\\me\\repo\\x.ts and /home/me/x.ts with ${DEV.secret()}`);
    expect(m).toBe('fetch <url> failed at <path> and <path> with <secret>');
  });

  it('counts callers apart only where the platform sets the forwarding header', () => {
    const req = (h: Record<string, string>) => new Request('http://x/api', { headers: h });
    expect(clientId(req({ 'x-forwarded-for': '1.2.3.4' }), {})).toBe('local');
    expect(clientId(req({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }), { VERCEL: '1' })).toBe('1.2.3.4');
    expect(clientId(req({ 'x-real-ip': '5.6.7.8' }), { VERCEL: '1' })).toBe('5.6.7.8');
    expect(clientId(req({}), { VERCEL: '1' })).toBe('unknown');
    const t = 5_000_000;
    for (let i = 0; i < 2; i++) rateLimited('a POST /api/c', t + i, 2);
    expect(rateLimited('a POST /api/c', t + 5, 2)).toBe(true);
    expect(rateLimited('b POST /api/c', t + 5, 2)).toBe(false);
  });

  it('limits requests per route and caps a streamed body', async () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(rateLimited('POST /api/t', t + i, 3)).toBe(false);
    expect(rateLimited('POST /api/t', t + 10, 3)).toBe(true);
    expect(rateLimited('POST /api/t', t + 61_000, 3)).toBe(false);
    // No content-length: the body is a stream larger than the limit.
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(512 * 1024).fill(0x20));
      },
    });
    const req = new Request('http://127.0.0.1:3000/api/x', {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
      body: big,
      duplex: 'half',
    } as RequestInit);
    await expect(body(req)).rejects.toThrow('request too large');
    expect(MAX_BODY_BYTES).toBeGreaterThan(0);
  });

  it('loads only the secrets the web server needs', () => {
    const vars = webOnly({
      STELLAR_NETWORK: 'testnet',
      ADMIN_SECRET: 'SA',
      WHALE_SECRET: 'SW',
      RWA_ISSUER_SECRET: 'SR',
      WEB_DEV_SIGNER_SECRET: 'SD',
      MULTISIG_SIGNER_SECRETS: 'S1,S2,S3',
      GUARDIAN_SECRET: 'SG',
      KEEPER_SECRET: 'SK',
      BORROWER_SECRET: 'SB',
      UNSET: undefined,
    });
    expect(Object.keys(vars).sort()).toEqual(['ADMIN_SECRET', 'RWA_ISSUER_SECRET', 'STELLAR_NETWORK', 'WEB_DEV_SIGNER_SECRET', 'WHALE_SECRET']);
  });

  it('maps BadRequest to 400 and never echoes a secret key', async () => {
    const local = new Request('http://127.0.0.1:3000/api/x', { headers: { host: '127.0.0.1:3000' } });
    const bad = await handle(local, () => {
      throw new BadRequest('nope');
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'nope' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const leak = await handle(local, () => {
      throw new Error(`boom ${DEV.secret()}`);
    });
    expect(leak.status).toBe(500);
    expect(JSON.stringify(await leak.json())).not.toContain(DEV.secret());
    vi.restoreAllMocks();
  });

  it('refuses a Host that is not this server (DNS rebinding)', async () => {
    const at = (host: string) => new Request('http://127.0.0.1:3000/api/x', { headers: { host } });
    for (const h of ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000', 'LOCALHOST']) expect(allowedHost(h)).toBe(true);
    for (const h of ['evil.example', 'evil.example:3000', '127.0.0.1.nip.io:3000', '', 'localhost:3000/x', 'a b']) expect(allowedHost(h)).toBe(false);
    const res = await handle(at('rebind.evil.example:3000'), () => ({ secret: 'no' }));
    expect(res.status).toBe(421);
    expect(await res.json()).toEqual({ error: 'unknown host' });
    expect((await handle(at('localhost:3000'), () => ({ ok: true }))).status).toBe(200);
  });

  it('on Vercel accepts the deployment hosts Vercel names, and only then', () => {
    const keys = ['VERCEL', 'VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL'] as const;
    expect(allowedHost('app-abc.vercel.app')).toBe(false);
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_URL', 'app-abc.vercel.app');
    vi.stubEnv('VERCEL_PROJECT_PRODUCTION_URL', 'app.example.com');
    try {
      expect(allowedHost('app-abc.vercel.app')).toBe(true);
      expect(allowedHost('APP.example.com')).toBe(true);
      expect(allowedHost('evil.example')).toBe(false);
    } finally {
      for (const k of keys) vi.stubEnv(k, undefined as unknown as string);
      vi.unstubAllEnvs();
    }
    expect(allowedHost('app-abc.vercel.app')).toBe(false);
  });

  it('a route can set its own timeout and per-caller rate limit', async () => {
    const req = () => new Request('http://127.0.0.1:3000/api/x', { headers: { host: '127.0.0.1:3000' } });
    const slow = await handle(req(), () => new Promise(() => undefined), { timeoutMs: 20 });
    expect(slow.status).toBe(504);
    let last = 200;
    for (let i = 0; i < 3; i++) last = (await handle(new Request('http://127.0.0.1:3000/api/limited', { headers: { host: '127.0.0.1:3000' } }), () => ({ ok: true }), { ratePerMinute: 2 })).status;
    expect(last).toBe(429);
  });

  it('refuses a cross-site GET before the route runs, lets same-origin and address-bar GETs through', async () => {
    const get = (headers: Record<string, string>) => new Request('http://127.0.0.1:3000/api/x', { headers: { host: '127.0.0.1:3000', ...headers } });
    let ran = 0;
    const run = () => {
      ran++;
      return { ok: true };
    };
    expect((await handle(get({ 'sec-fetch-site': 'cross-site' }), run)).status).toBe(403);
    expect((await handle(get({ origin: 'http://evil.example' }), run)).status).toBe(403);
    expect(ran).toBe(0);
    for (const h of [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, {}] as Record<string, string>[]) expect((await handle(get(h), run)).status).toBe(200);
    expect(ran).toBe(3);
  });

  it('the example card is USTRY', () => {
    expect(card.token.code).toBe('USTRY');
  });
});

describe('pool scan', async () => {
  const { exampleScans, knownPools, parseScanRequest } = await import('../lib/server/scan.ts');
  const { GET, POST } = await import('../app/api/scan-pool/route.ts');
  const YB = 'CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS';

  it('accepts a named mainnet pool or a contract address, and nothing else', () => {
    expect(parseScanRequest({ network: 'mainnet', pool: 'YieldBloxV2' })).toEqual({ network: 'mainnet', pool: 'YieldBloxV2', oracleKind: null, markets: true });
    expect(parseScanRequest({ network: 'testnet', pool: ` ${YB} `, oracleKind: 'dex', markets: false })).toEqual({ network: 'testnet', pool: YB, oracleKind: 'dex', markets: false });
    expect(() => parseScanRequest({ network: 'testnet', pool: 'YieldBloxV2' })).toThrow(BadRequest);
    // Names come from an own-property lookup: no prototype keys.
    expect(() => parseScanRequest({ network: 'mainnet', pool: 'toString' })).toThrow(/known pool name/);
    expect(() => parseScanRequest({ network: 'mainnet', pool: YB, oracleKind: 'magic' })).toThrow(/oracle kind/);
    expect(() => parseScanRequest({ network: 'futurenet', pool: YB })).toThrow(/network/);
  });

  it('lists the named pools and serves the committed mainnet scan', async () => {
    expect(knownPools().map((p) => p.name)).toEqual(['YieldBloxV2', 'FixedV2']);
    const scans = exampleScans();
    expect(scans.map((s) => [s.label, s.schema])).toEqual([
      ['YieldBloxV2', 'aegisfi.pool-scan'],
      ['FixedV2', 'aegisfi.pool-scan'],
    ]);
    const res = await GET(new Request('http://127.0.0.1:3000/api/scan-pool?example=1', { headers: { host: '127.0.0.1:3000' } }));
    expect(((await res.json()) as { reports: unknown[] }).reports).toHaveLength(2);
  });

  it('refuses a cross-site POST and a bad pool before any network call', async () => {
    const post = (headers: Record<string, string>, b: unknown) =>
      POST(new Request('http://127.0.0.1:3000/api/scan-pool', { method: 'POST', headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) }));
    expect((await post({ origin: 'https://evil.example' }, { network: 'mainnet', pool: 'YieldBloxV2' })).status).toBe(400);
    const bad = await post({}, { network: 'mainnet', pool: 'nope' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'pool must be a contract address (C…) or a known pool name' });
  });
});

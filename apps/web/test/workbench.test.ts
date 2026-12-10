import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/server/env.ts', async (orig) => ({ ...(await orig<typeof import('../lib/server/env.ts')>()), env: () => ({}) }));

const { applyEdits } = await import('../lib/server/params.ts');
const { exampleCard, recommendFor, simulateFor } = await import('../lib/server/analysis.ts');
const { DEFAULT_STATE, DEMO_STEPS, STORAGE_KEY, clearSaved, deserialize, demoNextStep, fromQuery, hasStateParams, leaksAddress, loadSaved, lockReason, restoreCard, save, toQuery } = await import('../lib/workbench-state.ts');
const { REPORT_DISCLAIMER, buildReport, esc, parameterLines, reportFileName, reportHtml } = await import('../lib/report.ts');
const { POOL_LIST_SAVED_TTL_MS, POOL_LIST_TTL_MS, poolList, resetPoolListCache, savedRows, statusLabel } = await import('../lib/server/pool-list.ts');
const { checkHealth } = await import('../lib/server/health.ts');

const WALLET = 'GAW4WSPR4QGCDNBLMVLIDLGBMDZQP5OMWHKLWWSNBZ5GHNVTHMFATCEX';

describe('shareable state: URL and localStorage', () => {
  const state = { ...DEFAULT_STATE, step: 2, assetClass: 'tokenized_treasury', edits: { cFactor: '0.7', capBps: '300' }, referenceNavUsd: 1.08, backstopUsd: 62500, saved: true };

  it('a link rebuilds the same state', () => {
    expect(fromQuery(toQuery(state))).toEqual(state);
  });

  it('keeps the edited parameters and the active step in the URL', () => {
    const q = toQuery(state);
    expect(q.get('step')).toBe('3');
    expect(q.get('e.cFactor')).toBe('0.7');
    expect(q.get('c')).toBe('tokenized_treasury');
  });

  it('never carries a wallet address or a secret key', () => {
    const q = toQuery({ ...state, asset: 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC' });
    expect(leaksAddress(q, WALLET)).toBe(false);
    expect([...q.keys()].some((k) => /wallet|address|secret|key/i.test(k))).toBe(false);
  });

  it('falls back to defaults on malformed values', () => {
    const s = fromQuery(new URLSearchParams('step=99&ld=abc&n=bogus&e.cFactor=x&nav=-3&c=BAD%20CLASS'));
    expect(s.step).toBe(3);
    expect(s.liquidationDays).toBe(DEFAULT_STATE.liquidationDays);
    expect(s.network).toBe(DEFAULT_STATE.network);
    expect(s.edits).toEqual({});
    expect(s.referenceNavUsd).toBeNull();
    expect(s.assetClass).toBe('');
  });

  it('the scan tab is `?tab=scan`', () => {
    expect(toQuery({ ...DEFAULT_STATE, tab: 'scan', pool: 'YieldBloxV2' }).toString()).toBe('tab=scan&pool=YieldBloxV2');
    expect(fromQuery(new URLSearchParams('tab=scan')).tab).toBe('scan');
    expect(hasStateParams(new URLSearchParams('tab=scan'))).toBe(true);
    expect(hasStateParams(new URLSearchParams(''))).toBe(false);
  });

  it('saves and loads through storage, survives a blocked one, and clears', () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    save(storage, state);
    expect(mem.has(STORAGE_KEY)).toBe(true);
    expect(loadSaved(storage)).toEqual(state);
    clearSaved(storage);
    expect(loadSaved(storage)).toBeNull();
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(() => save(blocked, state)).not.toThrow();
    expect(loadSaved(blocked)).toBeNull();
    expect(deserialize('{not json')).toBeNull();
  });
});

describe('restoring the analysis', () => {
  const card = exampleCard();
  const asset = card.input;

  it('a saved or demo state loads the saved card without the network', async () => {
    const analyze = vi.fn().mockRejectedValue(new Error('offline'));
    const r = await restoreCard({ saved: true, demo: false, asset }, { analyze, saved: async () => card });
    expect(r.source).toBe('saved');
    expect(analyze).not.toHaveBeenCalled();
  });

  it('analyzes again when the state asks for a live card', async () => {
    const r = await restoreCard({ saved: false, demo: false, asset }, { analyze: async () => card, saved: async () => { throw new Error('unused'); } });
    expect(r).toMatchObject({ source: 'live', note: null });
  });

  it('offline: the saved card stands in for the same asset, and says so', async () => {
    const r = await restoreCard({ saved: false, demo: false, asset }, { analyze: async () => { throw new Error('Failed to fetch'); }, saved: async () => card });
    expect(r.source).toBe('saved');
    expect(r.note).toMatch(/saved card/);
  });

  it('offline with another asset: the error is not hidden behind the wrong card', async () => {
    await expect(restoreCard({ saved: false, demo: false, asset: 'OTHER:GABC' }, { analyze: async () => { throw new Error('Failed to fetch'); }, saved: async () => card })).rejects.toThrow('Failed to fetch');
  });
});

describe('the YieldBlox demo', () => {
  it('walks steps 1 to 3 as their data is ready', () => {
    expect(demoNextStep(0, { card: false, params: false, stress: false })).toBe(0);
    expect(demoNextStep(0, { card: true, params: false, stress: false })).toBe(1);
    expect(demoNextStep(1, { card: true, params: false, stress: false })).toBe(1);
    expect(demoNextStep(1, { card: true, params: true, stress: false })).toBe(2);
  });

  it('stops before the deploy step, whatever is ready: only the user opens a step that signs', () => {
    for (const current of [0, 1, 2, 3]) {
      expect(demoNextStep(current, { card: true, params: true, stress: true })).toBeLessThanOrEqual(Math.max(2, current));
    }
    expect(demoNextStep(2, { card: true, params: true, stress: true })).toBe(2);
  });

  it('says the deploy is signed in the wallet', () => {
    expect(DEMO_STEPS[3].text).toMatch(/Deploy is signed in your wallet/);
  });
});

describe('locked steps say why', () => {
  it('names what is missing', () => {
    expect(lockReason(1, { card: false, classConfirmed: false, params: false })).toBe('Analyze a token first');
    expect(lockReason(1, { card: true, classConfirmed: false, params: false })).toBe('Confirm the asset class first');
    expect(lockReason(2, { card: true, classConfirmed: true, params: false })).toBe('Review the parameters first');
    expect(lockReason(3, { card: true, classConfirmed: true, params: true })).toBe('');
    expect(lockReason(0, { card: false, classConfirmed: false, params: false })).toBe('');
  });
});

describe('the downloadable report', () => {
  const card = exampleCard();
  const rec = recommendFor({ card, liquidationDays: 1, targetPoolSizeUsd: 1_000_000, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08, backstopUsd: 62_500 });
  const edits = { cFactor: '0.7' };
  const applied = applyEdits(rec, { cFactor: 0.7 });
  const sim = simulateFor(card, rec);
  const r = buildReport({ card, cardSource: 'saved', recommended: rec, applied, edits, assumptions: { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, referenceNavUsd: 1.08, backstopUsd: 62_500 }, sim, generatedAt: '2026-12-10T10:00:00.000Z' });

  it('holds the card, every parameter with its reason, the edits, B_max, the stress test, the date and the sources', () => {
    expect(r.riskCard).toBe(card);
    expect(r.recommendation.parameters.length).toBeGreaterThan(8);
    for (const p of r.recommendation.parameters) expect(p.rationale.length).toBeGreaterThan(10);
    expect(r.yourValues.edits).toEqual({ cFactor: '0.7' });
    expect(r.yourValues.changedKeys).toContain('cFactor');
    expect(r.bMax.usd).toBe(applied.derived.maxBorrowUsd);
    expect(r.stressTest.scenarios.length).toBe(sim.scenarios.length);
    expect(r.stressTest.yieldblox.withoutAdapterUsd).toBe(1000196.7);
    expect(r.stressTest.yieldblox.withAdapterUsd).toBe(11140.97);
    expect(r.generatedAt).toBe('2026-12-10T10:00:00.000Z');
    expect(r.sources.riskCard.source).toMatch(/saved USTRY card/);
    expect(r.disclaimer).toBe(REPORT_DISCLAIMER);
  });

  it('the JSON is plain data that survives a round trip', () => {
    expect(JSON.parse(JSON.stringify(r)).bMax.usd).toBe(r.bMax.usd);
  });

  it('the printable page has the disclaimer, B_max, the reasons and no scripts', () => {
    const html = reportHtml(r);
    expect(html).toContain('Automated analysis from on-chain data. Not investment advice. Testnet prototype, not audited.');
    expect(html).toContain('B_max');
    expect(html).toContain(esc(parameterLines(rec.recommendations!)[0]!.rationale));
    expect(html).not.toMatch(/<script/i);
    expect(html.startsWith('<!doctype html>')).toBe(true);
  });

  it('escapes what it prints and names the files by token and date', () => {
    expect(esc('<b>"x"&\'</b>')).toBe('&lt;b&gt;&quot;x&quot;&amp;&#39;&lt;/b&gt;');
    expect(reportFileName(r, 'json')).toBe('aegisfi-report-USTRY-2026-12-10.json');
  });
});

describe('the known-pools list', () => {
  const pools = [{ name: 'YieldBloxV2', id: 'CCCC' }, { name: 'FixedV2', id: 'CAJJ' }];
  const reportFor = (name: string) => ({ pool: name === 'FixedV2' ? 'CAJJ' : 'CCCC', grade: 'D', generatedAt: '2026-12-10T10:00:00Z', status: { code: 3, name: 'on ice', borrowingEnabled: false }, oracle: { address: 'CORACLE' }, reserves: [{ asset: 'CX', name: 'native', isCollateral: true, suppliedUsd: 5 }, { asset: 'CY', name: 'USDC:GISSUER', isCollateral: true, suppliedUsd: 90 }] }) as never;

  it('maps pool status codes', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 9].map(statusLabel)).toEqual(['active', 'active', 'on ice', 'on ice', 'frozen', 'frozen', 'setup', 'unknown']);
  });

  it('lists live quick scans with the largest collateral, and caches them for 15 minutes', async () => {
    resetPoolListCache();
    let t = 1_000_000;
    const scan = vi.fn(async (req: { pool: string }) => reportFor(req.pool));
    const deps = { pools: () => pools, scan, saved: () => [], now: () => t };
    const a = await poolList(deps);
    expect(a.source).toBe('live');
    expect(a.rows[0]).toMatchObject({ name: 'YieldBloxV2', grade: 'D', status: 'on ice', source: 'live', topCollateral: { name: 'USDC', suppliedUsd: 90 } });
    expect(scan.mock.calls.every(([req]) => (req as unknown as { markets: boolean }).markets === false)).toBe(true);
    t += POOL_LIST_TTL_MS - 1;
    await poolList(deps);
    expect(scan).toHaveBeenCalledTimes(2);
    t += 2;
    await poolList(deps);
    expect(scan).toHaveBeenCalledTimes(4);
  });

  it('offline: falls back to the saved scan and says so, retrying sooner', async () => {
    resetPoolListCache();
    let t = 5_000_000;
    const scan = vi.fn(async () => { throw new Error('fetch failed'); });
    const deps = { pools: () => pools.map((p) => ({ ...p, id: savedRows().find((s) => s.name === p.name)?.pool ?? p.id })), scan, saved: savedRows, now: () => t };
    const r = await poolList(deps);
    expect(r.source).toBe('saved');
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.source === 'saved')).toBe(true);
    expect(r.note).toMatch(/saved scan from \d{4}-\d{2}-\d{2}/);
    t += POOL_LIST_SAVED_TTL_MS + 1;
    await poolList(deps);
    expect(scan.mock.calls.length).toBe(4);
  });
});

describe('service health', () => {
  it('reports each endpoint and caches for 30 seconds', async () => {
    const ping = vi.fn(async (url: string) => !url.includes('testnet'));
    const h = await checkHealth(10_000_000_000, ping);
    expect(h.endpoints.map((e) => [e.id, e.ok])).toEqual([['horizon-mainnet', true], ['rpc-mainnet', true], ['horizon-testnet', false], ['rpc-testnet', false]]);
    await checkHealth(10_000_000_000 + 29_000, ping);
    expect(ping).toHaveBeenCalledTimes(4);
  });
});

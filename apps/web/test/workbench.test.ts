import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/server/env.ts', async (orig) => ({ ...(await orig<typeof import('../lib/server/env.ts')>()), env: () => ({}) }));

const { applyEdits } = await import('../lib/server/params.ts');
const { exampleCard, recommendFor, simulateFor } = await import('../lib/server/analysis.ts');
const { DEFAULT_STATE, DEMO_STEPS, STORAGE_KEY, clearSaved, deserialize, demoNextStep, fromQuery, hasStateParams, leaksAddress, loadSaved, lockReason, restoreCard, save, toQuery } = await import('../lib/workbench-state.ts');
const { REPORT_DISCLAIMER, buildReport, esc, parameterLines, reportFileName, reportHtml } = await import('../lib/report.ts');
const { POOL_LIST_SAVED_TTL_MS, POOL_LIST_TTL_MS, poolList, resetPoolListCache, savedRows, statusLabel } = await import('../lib/server/pool-list.ts');
const { checkHealth } = await import('../lib/server/health.ts');
const { plainText, plainPieces } = await import('../lib/plain.ts');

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
    expect(html).toContain(esc(plainText(parameterLines(rec.recommendations!)[0]!.rationale)));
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

describe('the demo card (verdict decided from the declared setup)', () => {
  it('the saved card waits for inputs; the demo card has them and no longer says NEEDS_INPUT', async () => {
    const { demoCard } = await import('../lib/server/analysis.ts');
    const saved = exampleCard();
    const demo = demoCard();
    expect(saved.verdict.status).toBe('NEEDS_INPUT');
    expect(demo.verdict.status).not.toBe('NEEDS_INPUT');
    expect(demo.redLines.every((r) => r.status !== 'needs_input')).toBe(true);
    expect(demo.plannedSetup).toMatchObject({ usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08 });
    // The risk engine reaches its verdict from the same inputs.
    const rec = recommendFor({ card: demo, liquidationDays: 1, targetPoolSizeUsd: 1_000_000, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08, backstopUsd: 62_500 });
    expect(rec.verdict.status).toBe('RECOMMENDED');
  });

  it('a missing input names the field that answers it', async () => {
    const { MISSING_INPUT } = await import('../components/TokenScreen.tsx');
    const open = exampleCard().redLines.filter((r) => r.status === 'needs_input');
    expect(open.length).toBeGreaterThan(0);
    for (const r of open) expect(MISSING_INPUT[r.id], r.id).toBeDefined();
    expect(MISSING_INPUT['NO_PRICE_SOURCE_OR_NAV']!.field).toBe('in-nav');
  });
});

describe('one source for the scenario count', () => {
  it('the web app, the landing data and the pilot doc all use the simulator list', async () => {
    const { SCENARIO_COUNT } = await import('../lib/scenarios.ts');
    const { SCENARIO_IDS } = await import('@aegisfi/simulator/scenario-list');
    const { landingData } = await import('../lib/landing-data.ts');
    const { readFileSync } = await import('node:fs');
    expect(SCENARIO_COUNT).toBe(SCENARIO_IDS.length);
    expect(landingData().scenarioCount).toBe(SCENARIO_COUNT);
    const pilot = readFileSync(new URL('../../../docs/project/PILOT.md', import.meta.url), 'utf8');
    const said = [...pilot.matchAll(/(\d+) scenarios/g)].map((m) => Number(m[1]));
    expect(said.length).toBeGreaterThan(0);
    for (const x of said) expect(x).toBe(SCENARIO_COUNT);
  });
});

describe('the stress summary', async () => {
  const { summarize, labelFor, holdCostText, inGroup, GROUPS_ORDER, SAME_BY_DESIGN_SENTENCE } = await import('../lib/stress-summary.ts');
  const { readFileSync } = await import('node:fs');
  const report = JSON.parse(readFileSync(new URL('../../../packages/simulator/examples/simulation-report.json', import.meta.url), 'utf8'));
  const rows = summarize(report.scenarios);
  const label = (id: string) => rows.find((r) => r.id === id)!.label;

  it('has a row for every scenario, in four groups', () => {
    expect(rows).toHaveLength(report.scenarios.length);
    expect(GROUPS_ORDER.map((g) => g.title)).toEqual(['Attacks', 'Market moves', 'Issuer risk', 'Operations']);
    expect(GROUPS_ORDER.reduce((s, g) => s + inGroup(rows, g.id).length, 0)).toBe(rows.length);
  });

  it('the rule: better is Protected, a known limit stays one, equal by design is Same by design', () => {
    const o = (value: number) => ({ value, text: String(value) });
    expect(labelFor(o(1), o(5), undefined)).toBe('Protected');
    expect(labelFor(o(1), o(5), 0)).toBe('Protected');
    expect(labelFor(o(5), o(5), 0)).toBe('Known limit');
    expect(labelFor(o(7), o(5), 4)).toBe('Known limit');
    expect(labelFor(o(5), o(5), undefined)).toBe('Same by design');
    expect(labelFor(o(5), null, undefined)).toBe('Model check');
    expect(labelFor(o(5), null, 5)).toBe('Known limit');
  });

  it('computes the labels from the results', () => {
    expect(label('yieldblox')).toBe('Protected');
    expect(label('pump')).toBe('Protected');
    expect(label('ref-cut-usdc')).toBe('Protected');
    expect(label('price-drop')).toBe('Same by design');
    expect(label('crash')).toBe('Same by design');
    expect(label('downward-push')).toBe('Known limit');
    expect(label('stale-oracle')).toBe('Known limit');
    expect(label('issuer-freeze')).toBe('Known limit');
  });

  it('a result that got worse without a known limit does not slip through as "same"', () => {
    for (const r of rows) {
      if (r.limit === null && r.without !== null) expect(r.with.value, r.id).toBeLessThanOrEqual(r.without.value);
    }
    expect(rows.filter((r) => r.label === 'Model check').map((r) => r.id)).toEqual(['auction']);
  });

  it('the refused ref-cut row says borrowing stays within B_max, not that the attacker borrows it', () => {
    const r = rows.find((x) => x.id === 'ref-cut-usdc')!;
    expect(r.with.text).toMatch(/^Borrowing stays within B_max/);
    expect(r.with.text).not.toMatch(/Attacker borrows/);
  });

  it('every number in the summary comes from the report', () => {
    const yb = rows.find((x) => x.id === 'yieldblox')!;
    expect(yb.without!.text).toBe('Attacker borrows $1,000,197');
    expect(yb.with.text).toBe('Attacker borrows $11,141');
  });

  it('the "same by design" sentence is the one the brief gave', () => {
    expect(SAME_BY_DESIGN_SENTENCE).toBe('Same as without the adapter, on purpose: AegisFi never holds back a real fall, so liquidations keep working.');
  });

  it('a hold cost of zero is not shown as "costs $0 per hour"', () => {
    expect(holdCostText(0)).toBe('');
    expect(holdCostText(null)).toBe('');
    expect(holdCostText(undefined)).toBe('');
    expect(holdCostText(1234)).toBe(' · holding the push costs $1,234 per hour');
  });
});

describe('plain wording', () => {
  const internal = /\bD\d{1,2}\b|\bpoke[ds]?\b|\bstroops?\b|RefBelowSource|FixedRefLocked/i;

  it('removes decision numbers and jargon from the words a reader sees', () => {
    const sample = 'A price above the hard band never returns None (D15); the keeper poked the honest record (D11, D16). RefBelowSource and FixedRefLocked refuse it; one stroop is tiny. AegisFi adapter before D16.';
    const out = plainText(sample);
    expect(out).not.toMatch(internal);
    expect(out).toMatch(/upper limit/);
    expect(out).toMatch(/refreshed/);
    expect(out).toMatch(/before hardening round/);
  });

  it('keeps every technical term in a tooltip', () => {
    const pieces = plainPieces('The keeper poked it (D15). RefBelowSource.');
    const tips = pieces.filter((p) => p.kind === 'term').map((p) => (p.kind === 'term' ? p.tip : ''));
    expect(tips.some((t) => t.startsWith('D15'))).toBe(true);
    expect(tips.some((t) => t.includes('RefBelowSource'))).toBe(true);
    expect(tips.some((t) => t.includes('poke'))).toBe(true);
    const visible = pieces.map((p) => (p.kind === 'text' || p.text ? p.text : '')).join('');
    expect(visible).not.toMatch(internal);
  });

  it('command-line flags become the workbench field names', () => {
    const out = plainText("Give the issuer's NAV (--reference-nav). Size it (--backstop-usd); or pass --reference-nav.");
    expect(out).not.toMatch(/--/);
    expect(out).toContain('(step 2, Issuer NAV field)');
    expect(out).toContain('(step 2, Pool backstop field)');
    expect(out).toContain('the Issuer NAV field');
    const tips = plainPieces('NAV (--reference-nav)').filter((p) => p.kind === 'term');
    expect(tips.some((p) => p.kind === 'term' && p.tip.includes('command-line flag'))).toBe(true);
  });

  it('the scenario texts the stress screen shows have none left', () => {
    const texts: string[] = [];
    for (const s of report0().scenarios) texts.push(s.title, s.description, ...s.assumptions, ...s.variants.map((x: { label: string }) => x.label));
    for (const t of texts) expect(plainText(t), t).not.toMatch(internal);
  });
});

function report0() {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  return JSON.parse(readFileSync(new URL('../../../packages/simulator/examples/simulation-report.json', import.meta.url), 'utf8'));
}

describe('answering a missing input re-decides the verdict', async () => {
  const { recheckFor, exampleCard: saved } = await import('../lib/server/analysis.ts');
  const { BadRequest } = await import('../lib/server/analysis.ts');
  const card = saved();

  it('stays NEEDS_INPUT while an answer is missing, and clears once all are given', () => {
    const none = recheckFor({ card, usesAegisAdapter: true, liquidatorAuthorizationPlanned: null, referenceNavUsd: null });
    expect(none.verdict.status).toBe('NEEDS_INPUT');
    const all = recheckFor({ card, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, referenceNavUsd: 1.08 });
    expect(all.verdict.status).not.toBe('NEEDS_INPUT');
    expect(all.plannedSetup.referenceNavUsd).toBe(1.08);
  });

  it('refuses a card or a NAV it cannot use', () => {
    expect(() => recheckFor({ card: { nope: true } })).toThrow(BadRequest);
    expect(() => recheckFor({ card, referenceNavUsd: -1 })).toThrow(BadRequest);
  });
});

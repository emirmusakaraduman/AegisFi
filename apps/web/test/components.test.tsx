// @vitest-environment jsdom
/** The logic-heavy components, rendered for real: the chart scale, error states, and the deploy screen's storage and signing guards. */
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';

// The whole workspace's tests run at once in CI and locally; the default 1 s wait is too tight then.
configure({ asyncUtilTimeout: 5000 });
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BarChart } from '../components/BarChart.tsx';
import { calmScreen, dustDensity } from '../components/Starfield.tsx';
import { ErrorState, Skeleton } from '../components/states.tsx';
import { LangProvider } from '../lib/i18n.tsx';

afterEach(() => cleanup());

const en = (ui: React.ReactElement) => render(<LangProvider initialLang="en">{ui}</LangProvider>);
const tr = (ui: React.ReactElement) => render(<LangProvider initialLang="tr">{ui}</LangProvider>);

describe('BarChart', () => {
  const fmt = (v: number) => `$${v}`;
  it('labels every value with its series and has no scale note for ordinary data', () => {
    en(<BarChart title="Max borrow" rows={[{ label: 'USTRY', values: { aegis: 10, raw: 12 } }]} format={fmt} />);
    expect(screen.getByRole('group', { name: 'USTRY' })).toBeTruthy();
    expect(screen.getByText('$10')).toBeTruthy();
    expect(screen.queryByText(/Log scale/)).toBeNull();
  });
  it('says when the scale is logarithmic or clipped', () => {
    en(<BarChart title="t" rows={[{ label: 'a', values: { aegis: 1, raw: 5_000_000 } }]} format={fmt} />);
    expect(screen.getByText(/Log scale/)).toBeTruthy();
    cleanup();
    en(<BarChart title="t" rows={[{ label: 'a', values: { aegis: 1, raw: 50 } }]} format={fmt} max={10} />);
    expect(screen.getByText(/clipped/)).toBeTruthy();
  });
  it('shows a note instead of a missing value, in Turkish too', () => {
    tr(<BarChart title="t" rows={[{ label: 'a', values: { aegis: null }, notes: { aegis: 'None: borrowing halted' } }]} format={fmt} />);
    expect(screen.getByText('None: borrowing halted')).toBeTruthy();
    expect(screen.getAllByText(/AegisFi adaptörü/).length).toBeGreaterThan(0);
  });
});

describe('states', () => {
  it('ErrorState explains, offers retry, and keeps the raw text out of the headline', () => {
    const retry = vi.fn();
    en(<ErrorState error="TypeError: Failed to fetch" onRetry={retry} />);
    expect(screen.getByRole('alert').textContent).toContain('The network could not be reached');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
  });
  it('Skeleton is announced as loading, in the page language', () => {
    tr(<Skeleton />);
    expect(screen.getByRole('status').textContent).toContain('Yükleniyor');
  });
});

describe('calmScreen', () => {
  const win = (matches: Record<string, boolean>) => ({ matchMedia: (q: string) => ({ matches: Object.entries(matches).some(([k, v]) => v && q.includes(k)) }) }) as unknown as Window;
  it('is true for reduced motion and for small or touch screens, false on a desktop', () => {
    expect(calmScreen(win({ 'prefers-reduced-motion': true }))).toBe(true);
    expect(calmScreen(win({ 'max-width': true }))).toBe(true);
    expect(calmScreen(win({}))).toBe(false);
  });
});

describe('dustDensity', () => {
  const win = (calm: boolean) => ({ matchMedia: () => ({ matches: calm }) }) as unknown as Window;
  it('draws fewer specks on calm screens and on weak devices, all of them otherwise', () => {
    expect(dustDensity(win(true), { hardwareConcurrency: 16 })).toBe(0.3);
    expect(dustDensity(win(false), { hardwareConcurrency: 4 })).toBe(0.5);
    expect(dustDensity(win(false), { hardwareConcurrency: 8, deviceMemory: 2 })).toBe(0.5);
    expect(dustDensity(win(false), { hardwareConcurrency: 8, deviceMemory: 8 })).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// The deploy screen
// ---------------------------------------------------------------------------------------------

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../components/api.ts', () => ({ get: api.get, post: api.post, errorText: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));

// A fixed wallet and a fixed XDR (a deploy that calls contract 0x63..63, not the pool factory): the SDK cannot
// build transactions inside jsdom (its Uint8Array checks fail across realms), so the XDR is a literal.
const ADDR = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const TAMPERED_XDR = 'AAAAAgAAAACKiOPddAnxlf1S2y08ul1yymcJvx2UEhvzdIgBtA9vXAAAAGQAAAAAAAAAAgAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAGAAAAAAAAAABY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2MAAAAGZGVwbG95AAAAAAADAAAAEgAAAAAAAAAAiojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1wAAAADAAAAAQAAAAoAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA';
const contractOf = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const STACK = { adapter: contractOf(1), poolFactory: contractOf(2), backstop: contractOf(3), comet: contractOf(4), rwa: { code: 'AEGRWA', sac: contractOf(5), issuer: ADDR }, usdc: contractOf(6), blnd: contractOf(7) };
const reserve = { index: 0, decimals: 7, c_factor: 5_000_000, l_factor: 0, util: 0, max_util: 0, r_base: 0, r_one: 0, r_two: 0, r_three: 0, reactivity: 0, supply_cap: '1000000000000', enabled: true };
const adapter = { mode: 'Guarded', ref_price: '10800000', cap_bps: 200, hard_band_bps: 3000, low_band_bps: 1000, window_secs: 3600, max_age_secs: 600, max_ref_step_bps: 100, min_ref_interval_secs: 86_400 };
const INFO = { network: 'testnet', passphrase: Networks.TESTNET, explorer: 'https://stellar.expert/explorer/testnet', stack: STACK, adapterConfig: { rwa: adapter, usdc: null }, servicesEnabled: false, devSigner: null };
const PLAN = {
  plan: { minCollateral: '25000000000000000', rwaReserve: reserve, usdcReserve: { ...reserve, c_factor: 9_500_000, l_factor: 9_500_000 }, adapter },
  planHash: 'f'.repeat(64),
  derived: { maxBorrowUsd: 1000, maxBorrowShareOfPool: 0.01, capPriceUsd: 1.1 },
  warnings: [],
};
const REQUEST = { targetPoolSizeUsd: 1_000_000 } as never;

const storageKey = `aegisfi.setup.${ADDR}.${PLAN.planHash.slice(0, 32)}`;
const makeWallet = () => ({ kind: 'dev' as const, label: 'Test signer', address: ADDR, sign: vi.fn(async (x: string) => x) });

describe('DeployScreen', () => {
  beforeEach(() => {
    localStorage.clear();
    api.get.mockReset();
    api.post.mockReset();
    api.get.mockResolvedValue(INFO);
    api.post.mockImplementation(async (path: string) => {
      if (path === '/api/setup/plan') return PLAN;
      if (path === '/api/setup/status') return { account: { exists: true, xlm: '100', lp: '0' }, pool: null };
      if (path === '/api/setup/fund') return { funded: false };
      if (path === '/api/setup/prepare') return { xdr: TAMPERED_XDR, summary: 'x', networkPassphrase: Networks.TESTNET, preview: {} };
      throw new Error(`unexpected ${path}`);
    });
  });

  const mount = async (w = makeWallet()) => {
    const { DeployScreen } = await import('../components/DeployScreen.tsx');
    en(<DeployScreen request={REQUEST} wallet={w} setWallet={() => undefined} />);
    await screen.findByText(/Start setup|Continue setup/);
    return { w };
  };

  it('starts clean, and clears the key, when the saved progress is corrupt', async () => {
    for (const junk of ['{broken', '{"pool":"not-a-contract","steps":{}}', '[]', '{"pool":null,"steps":{"deploy":{"status":"weird"}}}']) {
      cleanup();
      localStorage.setItem(storageKey, junk);
      await mount();
      expect(screen.getByRole('button', { name: 'Start setup' })).toBeTruthy();
      // The page reads (and clears) the saved progress after the first paint: wait for it.
      await waitFor(() => expect(localStorage.getItem(storageKey), junk).toBeNull());
    }
  });

  it('resumes a valid saved progress', async () => {
    localStorage.setItem(storageKey, JSON.stringify({ v: 1, data: { pool: null, steps: { fund: { status: 'done', detail: 'already funded' } } } }));
    await mount();
    // The saved progress is read after the first paint, so wait for it rather than racing it.
    expect(await screen.findByRole('button', { name: 'Continue setup' })).toBeTruthy();
    expect(await screen.findByText('already funded')).toBeTruthy();
  });

  it('never asks the wallet to sign a transaction that is not the step the page expects', async () => {
    const { w } = await mount();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Start setup' }));
    await waitFor(() => expect(screen.getByText(/Not signed: the prepared transaction does not match this step \(it calls another contract\)/)).toBeTruthy());
    expect(w.sign).not.toHaveBeenCalled();
    // And nothing was relayed.
    expect(api.post.mock.calls.map((c) => c[0])).not.toContain('/api/setup/submit');
    // The refusal is saved as an error on the deploy step, so a reload shows it.
    expect(JSON.parse(localStorage.getItem(storageKey)!).data.steps.deploy.status).toBe('error');
  });
});

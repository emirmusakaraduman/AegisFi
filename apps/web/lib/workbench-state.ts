// What the workbench remembers: in the URL (shareable) and in localStorage (resume).
// Only the user's choices go in: token, network, asset class, step, edited parameters, assumptions.
// Never a wallet address, a key or an analysis result: those are fetched again (or loaded from the saved card).
import type { EDIT_KEYS } from './server/params.ts';
import { loadVersioned, saveVersioned, type StoreSchema } from './storage.ts';

export type EditKey = (typeof EDIT_KEYS)[number];
export const EDIT_KEY_LIST = ['cFactor', 'supplyCapTokens', 'util', 'maxUtil', 'minCollateralUsd', 'capBps', 'hardBandBps', 'lowBandBps', 'windowSecs', 'maxAgeSecs', 'maxRefStepBps'] as const satisfies readonly EditKey[];
export const STEP_COUNT = 4;
export const STORAGE_KEY = 'aegisfi.workbench.v1';

export interface WorkbenchState {
  tab: 'setup' | 'scan';
  network: 'mainnet' | 'testnet';
  asset: string;
  /** '' = not chosen yet. A non-empty class in the state means it was confirmed (the user's call). */
  assetClass: string;
  usesAegisAdapter: boolean;
  liquidatorAuthorizationPlanned: boolean;
  /** 0-based index of the active step. */
  step: number;
  edits: Partial<Record<EditKey, string>>;
  liquidationDays: number;
  targetPoolSizeUsd: number;
  referenceNavUsd: number | null;
  backstopUsd: number | null;
  /** The saved USTRY card was chosen (demo or "use the saved card"): restore from it, never from the network. */
  saved: boolean;
  /** The YieldBlox demo is running. */
  demo: boolean;
  /** Scan tab: the selected pool name or address. */
  pool: string;
}

/** The assumptions of the committed USTRY example report (NAV $1.08, $62,500 backstop), used by the demo. */
export const EXAMPLE_ASSUMPTIONS = { liquidationDays: 1, targetPoolSizeUsd: 1_000_000, referenceNavUsd: 1.08, backstopUsd: 62_500 };

export const DEFAULT_STATE: WorkbenchState = {
  tab: 'setup',
  network: 'mainnet',
  asset: 'USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC',
  assetClass: '',
  usesAegisAdapter: true,
  liquidatorAuthorizationPlanned: false,
  step: 0,
  edits: {},
  liquidationDays: 1,
  targetPoolSizeUsd: 1_000_000,
  referenceNavUsd: null,
  backstopUsd: null,
  saved: false,
  demo: false,
  pool: '',
};

const num = (v: string | null): number | null => {
  if (v === null || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const ADDRESS_LIKE = /\bG[A-Z2-7]{55}\b/;

/** `asset` may be CODE:ISSUER (a public token id) but never a wallet's own key: this is a guard for pasted text. */
export function toQuery(s: WorkbenchState): URLSearchParams {
  const q = new URLSearchParams();
  if (s.tab === 'scan') {
    q.set('tab', 'scan');
    if (s.pool) q.set('pool', s.pool);
    return q;
  }
  q.set('n', s.network);
  if (s.asset) q.set('a', s.asset);
  if (s.assetClass) q.set('c', s.assetClass);
  q.set('adapter', s.usesAegisAdapter ? '1' : '0');
  if (s.liquidatorAuthorizationPlanned) q.set('liq', '1');
  q.set('step', String(s.step + 1));
  q.set('ld', String(s.liquidationDays));
  q.set('ps', String(s.targetPoolSizeUsd));
  if (s.referenceNavUsd !== null) q.set('nav', String(s.referenceNavUsd));
  if (s.backstopUsd !== null) q.set('bs', String(s.backstopUsd));
  for (const k of EDIT_KEY_LIST) {
    const v = s.edits[k];
    if (v !== undefined && v !== '') q.set(`e.${k}`, v);
  }
  if (s.saved) q.set('saved', '1');
  if (s.demo) q.set('demo', '1');
  return q;
}

/** Parse a query into a state; unknown or malformed values fall back to the defaults. */
export function fromQuery(q: URLSearchParams): WorkbenchState {
  const d = DEFAULT_STATE;
  const edits: WorkbenchState['edits'] = {};
  for (const k of EDIT_KEY_LIST) {
    const v = q.get(`e.${k}`);
    if (v !== null && num(v) !== null) edits[k] = v;
  }
  const step = Math.trunc(num(q.get('step')) ?? 1) - 1;
  const asset = q.get('a');
  return {
    tab: q.get('tab') === 'scan' ? 'scan' : 'setup',
    network: q.get('n') === 'testnet' ? 'testnet' : q.get('n') === 'mainnet' ? 'mainnet' : d.network,
    asset: asset && asset.length <= 200 && !asset.includes(' ') ? asset : d.asset,
    assetClass: /^[a-z_]{1,40}$/.test(q.get('c') ?? '') ? q.get('c')! : '',
    usesAegisAdapter: q.get('adapter') !== '0',
    liquidatorAuthorizationPlanned: q.get('liq') === '1',
    step: Math.min(STEP_COUNT - 1, Math.max(0, step)),
    edits,
    liquidationDays: clamp(num(q.get('ld')) ?? d.liquidationDays, 0.05, 30),
    targetPoolSizeUsd: Math.max(1000, num(q.get('ps')) ?? d.targetPoolSizeUsd),
    referenceNavUsd: nonNeg(num(q.get('nav'))),
    backstopUsd: nonNeg(num(q.get('bs'))),
    saved: q.get('saved') === '1',
    demo: q.get('demo') === '1',
    pool: (q.get('pool') ?? '').slice(0, 80),
  };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const nonNeg = (n: number | null) => (n === null || n < 0 ? null : n);

/** True if the query carries a setup choice (so it wins over the saved state). */
export function hasStateParams(q: URLSearchParams): boolean {
  return ['a', 'step', 'n', 'c', 'demo', 'saved', 'tab', 'pool'].some((k) => q.has(k)) || [...q.keys()].some((k) => k.startsWith('e.'));
}

export function serialize(s: WorkbenchState): string {
  return JSON.stringify(s);
}

/** A stored value as a valid state (same validation as the URL: through the query form), or null. */
function sanitize(p: unknown): WorkbenchState | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  return fromQuery(toQuery({ ...DEFAULT_STATE, ...(p as Partial<WorkbenchState>), tab: 'setup' }));
}

/** Version 2 is the enveloped form (lib/storage.ts); the bare state a v1 release wrote still reads. */
export const WORKBENCH_SCHEMA: StoreSchema<WorkbenchState> = { version: 2, parse: sanitize, migrate: sanitize };

export function deserialize(raw: string | null): WorkbenchState | null {
  if (!raw) return null;
  try {
    return sanitize(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** Nothing in the state may look like a wallet address or secret (a guard used by the tests). */
export function leaksAddress(q: URLSearchParams, wallet: string): boolean {
  const text = q.toString();
  return text.includes(wallet) || /\bS[A-Z2-7]{55}\b/.test(text) || (ADDRESS_LIKE.test(text.replace(/a=[^&]*/, '')));
}

/** The saved state, or null; a corrupt or unknown-version value is removed instead of crashing the page. */
export function loadSaved(storage: Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'removeItem'>>): WorkbenchState | null {
  return loadVersioned(storage, STORAGE_KEY, WORKBENCH_SCHEMA);
}

export function save(storage: Pick<Storage, 'setItem'>, s: WorkbenchState): void {
  saveVersioned(storage, STORAGE_KEY, WORKBENCH_SCHEMA, s);
}

export function clearSaved(storage: Pick<Storage, 'removeItem'>): void {
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    /* nothing to clear */
  }
}

/* ---------------------------------------------------------------- Restoring the card */

export interface RestoredCard<C> {
  card: C;
  source: 'live' | 'saved';
  /** Why the saved card stands in for a live read; shown to the user. */
  note: string | null;
}

/**
 * Rebuild the analysis for a restored state. A state that asked for the saved
 * card (demo, "use the saved card") loads it without touching the network; any
 * other is analyzed again, and if that fails and the saved card is for the same
 * asset, the saved card stands in (and says so).
 */
export async function restoreCard<C extends { input: string }>(
  s: Pick<WorkbenchState, 'saved' | 'demo' | 'asset'>,
  io: { analyze: () => Promise<C>; saved: () => Promise<C> },
): Promise<RestoredCard<C>> {
  if (s.saved || s.demo) return { card: await io.saved(), source: 'saved', note: null };
  try {
    return { card: await io.analyze(), source: 'live', note: null };
  } catch (e) {
    let card: C;
    try {
      card = await io.saved();
    } catch {
      throw e;
    }
    if (card.input !== s.asset) throw e;
    return { card, source: 'saved', note: 'The live analysis could not be read, so the saved card is shown.' };
  }
}

/* ---------------------------------------------------------------- Demo */

export const DEMO_STEPS_TR = [
  { title: 'Kayıtlı USTRY kartı yüklendi', text: 'Analyzer\'ın USTRY için mainnet kartı: ihraççı yetkileri, piyasalar ve oracle fiyatı.' },
  { title: 'Parametreler önerildi', text: 'Risk motoru kartı, her biri gerekçeli Blend ve adaptör parametrelerine çevirir.' },
  { title: 'Stres testi çalıştı, önce YieldBlox', text: '22 Şubat 2026 saldırısı adaptörle ve adaptörsüz yeniden oynatılır.' },
  { title: 'Deploy cüzdanını bekliyor', text: 'Deploy cüzdanında imzalanır. Demo burada durur: AegisFi senin yerine asla imzalamaz.' },
] as const;

export const DEMO_STEPS = [
  { title: 'Saved USTRY card loaded', text: 'The analyzer’s mainnet card for USTRY: issuer powers, markets and the oracle price.' },
  { title: 'Parameters proposed', text: 'The risk engine turns the card into Blend and adapter parameters, each with its reason.' },
  { title: 'Stress test run, YieldBlox first', text: 'The 22 Feb 2026 attack is replayed with and without the adapter.' },
  { title: 'Deploy waits for your wallet', text: 'Deploy is signed in your wallet. The demo stops here: AegisFi never signs for you.' },
] as const;

/**
 * Where the demo moves next. It walks the analysis steps (0 → 1 → 2) as each
 * one's data is ready, and never moves into the deploy step by itself: that
 * one asks for a signature, so only the user may open it.
 */
export function demoNextStep(current: number, ready: { card: boolean; params: boolean; stress: boolean }): number {
  if (current === 0 && ready.card) return 1;
  if (current === 1 && ready.params) return 2;
  return current;
}

/** Why a step is locked, for the stepper ("" = open). */
export function lockReason(step: number, ready: { card: boolean; classConfirmed: boolean; params: boolean }, lang: 'en' | 'tr' = 'en'): string {
  const L = (en: string, tr: string) => (lang === 'tr' ? tr : en);
  if (step === 0) return '';
  if (!ready.card) return L('Analyze a token first', 'Önce bir token analiz et');
  if (!ready.classConfirmed) return L('Confirm the asset class first', 'Önce varlık sınıfını onayla');
  if (step >= 2 && !ready.params) return L('Review the parameters first', 'Önce parametreleri gözden geçir');
  return '';
}

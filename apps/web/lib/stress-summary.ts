/**
 * The stress-test summary: one row per scenario with what happens with AegisFi,
 * what happens without it, and a label. Everything here is computed from the
 * simulation results; nothing is typed in by hand except which variant answers
 * "with" and "without" for each scenario (the METRICS table below) and the
 * plain names and groups.
 */
import type { ScenarioResult, VariantResult } from '@aegisfi/simulator';

export type GroupId = 'attacks' | 'market' | 'issuer' | 'operations';
export const GROUPS_ORDER: { id: GroupId; title: string; blurb: string }[] = [
  { id: 'attacks', title: 'Attacks', blurb: 'Someone moves a price or a key on purpose.' },
  { id: 'market', title: 'Market moves', blurb: 'Prices, liquidity and interest move on their own.' },
  { id: 'issuer', title: 'Issuer risk', blurb: 'The token issuer acts, or the backstop is tested.' },
  { id: 'operations', title: 'Operations', blurb: 'A price feed goes quiet, late or wrong.' },
];

export type Label = 'Protected' | 'Same by design' | 'Known limit' | 'Model check';

/** Which "What AegisFi does not protect" card (index in `trust.limit_cards`) a scenario belongs to. */
export type LimitCard = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export const LIMIT_PUSH_DOWN: LimitCard = 0;
export const LIMIT_IN_BAND: LimitCard = 1;
export const LIMIT_NO_PRICE: LimitCard = 4;
export const LIMIT_ISSUER: LimitCard = 5;
export const LIMIT_NAV_LATE: LimitCard = 6;

/** One side of a comparison: a number (lower is better) and how to say it. */
export interface Outcome {
  value: number;
  text: string;
}
/** `baseline`: what the "without" side is. */
export type Baseline = 'no-adapter' | 'before-safeguard' | 'none';

interface Meta {
  group: GroupId;
  name: string;
  limit?: LimitCard;
  baseline: Baseline;
  /** Say what "without" means when it is not "no adapter". */
  baselineNote?: string;
  /** "With" and "without" outcomes from the scenario's own variants. */
  outcomes: (s: ScenarioResult) => { with: Outcome; without: Outcome | null };
}

const usd = (x: number): string => `$${Math.round(x).toLocaleString('en-US')}`;
const n = (x: number): string => Math.round(x).toLocaleString('en-US');
const dur = (secs: number): string => {
  if (secs <= 0) return '0';
  if (secs < 3600) return `${Math.round(secs / 60)} min`;
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
};

function v(s: ScenarioResult, id: string): VariantResult {
  const found = s.variants.find((x) => x.id === id);
  if (!found) throw new Error(`scenario ${s.id} has no variant ${id}: the stress summary needs it`);
  return found;
}
const ex = (x: VariantResult, key: string): number => {
  const val = x.extra?.[key];
  if (typeof val !== 'number') throw new Error(`variant ${x.id} has no numeric ${key}: the stress summary needs it`);
  return val;
};
const pair = (w: Outcome, wo: Outcome | null) => ({ with: w, without: wo });
const badDebt = (x: VariantResult): Outcome => ({ value: x.badDebtUsd, text: `Bad debt ${usd(x.badDebtUsd)}` });
const extra = (x: VariantResult, key: string, say: (val: number) => string): Outcome => ({ value: ex(x, key), text: say(ex(x, key)) });
const late = (secs: number): string => (secs <= 0 ? 'Liquidation starts on time' : `Liquidation starts ${dur(secs)} late`);

const METRICS: Record<string, Meta> = {
  yieldblox: {
    group: 'attacks',
    name: 'YieldBlox replay (22 Feb 2026)',
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'yieldblox-aegis-typical-band'), 'borrowUsd', (x) => `Attacker borrows ${usd(x)}`), extra(v(s, 'yieldblox-raw'), 'borrowUsd', (x) => `Attacker borrows ${usd(x)}`)),
  },
  pump: {
    group: 'attacks',
    name: 'Price pushed 10× and 100× in one trade',
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'pump100-aegis'), 'attackerBorrowUsd', (x) => `Attacker borrows ${usd(x)}`), extra(v(s, 'pump100-raw'), 'attackerBorrowUsd', (x) => `Attacker borrows ${usd(x)}`)),
  },
  'breaker-attack': {
    group: 'attacks',
    name: 'Pumping the price to stop liquidations',
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'breaker-attack-aegis-window'), 'escapedLiquidation', (x) => `${n(x)} borrowers escape liquidation`), extra(v(s, 'breaker-attack-raw'), 'escapedLiquidation', (x) => `${n(x)} borrowers escape liquidation`)),
  },
  'hold-above-band': {
    group: 'attacks',
    name: 'Price held far above the limit for 3 hours',
    baseline: 'no-adapter',
    // The adapter's worst case (nobody refreshed the stored price) against the raw feed.
    outcomes: (s) => pair(extra(v(s, 'hold-aegis-unread'), 'liquidationsStoppedSecs', (x) => `Liquidations stopped for ${dur(x)} (worst case)`), extra(v(s, 'hold-raw'), 'liquidationsStoppedSecs', (x) => `Liquidations stopped for ${dur(x)}`)),
  },
  'downward-push': {
    group: 'attacks',
    name: 'Price pushed 25% down for a moment',
    limit: LIMIT_PUSH_DOWN,
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'down25-held1-aegis-window'), 'victimEquityLostUsd', (x) => `Borrowers lose ${usd(x)}`), extra(v(s, 'down25-held1-raw'), 'victimEquityLostUsd', (x) => `Borrowers lose ${usd(x)}`)),
  },
  'hold-in-band': {
    group: 'attacks',
    name: 'Price held just under the upper limit',
    limit: LIMIT_IN_BAND,
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'in-band-aegis-15'), 'hiddenUnderwater', (x) => `${n(x)} underwater borrowers not liquidated`), extra(v(s, 'in-band-raw-15'), 'hiddenUnderwater', (x) => `${n(x)} underwater borrowers not liquidated`)),
  },
  'dip-then-pin': {
    group: 'attacks',
    name: 'One 50% dip, then the price held up',
    limit: LIMIT_IN_BAND,
    baseline: 'before-safeguard',
    baselineNote: 'before the dip-pinning safeguard',
    outcomes: (s) => pair(extra(v(s, 'pin-d16'), 'secondsAtDipPrice', (x) => `Dip price used for ${dur(x)}`), extra(v(s, 'pin-before'), 'secondsAtDipPrice', (x) => `Dip price used for ${dur(x)}`)),
  },
  'ref-cut-rwa': {
    group: 'attacks',
    name: 'A stolen reference-price key cuts the token’s price',
    baseline: 'before-safeguard',
    baselineNote: 'before the live-price check on cuts',
    outcomes: (s) => pair(extra(v(s, 'ref-cut-rwa-d16'), 'wronglyLiquidatable', (x) => `${n(x)} borrowers wrongly liquidatable`), extra(v(s, 'ref-cut-rwa-before'), 'wronglyLiquidatable', (x) => `${n(x)} borrowers wrongly liquidatable`)),
  },
  'ref-cut-usdc': {
    group: 'attacks',
    name: 'A stolen reference-price key cuts the USDC price',
    baseline: 'before-safeguard',
    baselineNote: 'before the fixed USDC price was locked',
    outcomes: (s) => pair(extra(v(s, 'ref-cut-usdc-d16'), 'attackerBorrowUsd', (x) => `Borrowing stays within B_max (${usd(x)})`), extra(v(s, 'ref-cut-usdc-before'), 'attackerBorrowUsd', (x) => `Attacker borrows ${usd(x)}`)),
  },
  'push-down-nav': {
    group: 'attacks',
    name: 'Price pushed 30% down against the NAV feed',
    baseline: 'before-safeguard',
    baselineNote: 'before the NAV cross-check',
    outcomes: (s) => pair(extra(v(s, 'push-nav-d17'), 'wronglyLiquidatableAtFirstRecord', (x) => `${n(x)} borrowers wrongly liquidatable`), extra(v(s, 'push-nav-d16'), 'wronglyLiquidatableAtFirstRecord', (x) => `${n(x)} borrowers wrongly liquidatable`)),
  },
  'price-drop': {
    group: 'market',
    name: 'Price falls 5%, 15% and 30%',
    baseline: 'no-adapter',
    outcomes: (s) => pair(badDebt(v(s, 'drop30-aegis')), badDebt(v(s, 'drop30-raw'))),
  },
  'liquidity-cut': {
    group: 'market',
    name: 'Market liquidity falls 80%',
    baseline: 'no-adapter',
    outcomes: (s) => pair(badDebt(v(s, 'drop30-cut-aegis')), badDebt(v(s, 'drop30-cut-raw'))),
  },
  'nav-move': {
    group: 'market',
    name: 'NAV moves while the reference price is stale',
    baseline: 'no-adapter',
    outcomes: (s) => pair(badDebt(v(s, 'nav-drop-aegis-window')), badDebt(v(s, 'nav-drop-raw'))),
  },
  'nav-drift': {
    group: 'market',
    name: 'NAV drifts for 30 days, then drops 3%',
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'nav-drift-ref-steps'), 'underwaterAtMarket', (x) => `${n(x)} borrowers underwater`), extra(v(s, 'nav-drift-raw'), 'underwaterAtMarket', (x) => `${n(x)} borrowers underwater`)),
  },
  crash: {
    group: 'market',
    name: 'A real 25% fall in one day',
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'crash25-aegis-window'), 'underwaterLeftAtMarket', (x) => `${n(x)} underwater borrowers left`), extra(v(s, 'crash25-raw'), 'underwaterLeftAtMarket', (x) => `${n(x)} underwater borrowers left`)),
  },
  cascade: {
    group: 'market',
    name: 'Forced sales push the price down further',
    baseline: 'no-adapter',
    outcomes: (s) => pair(badDebt(v(s, 'cascade-aegis-window')), badDebt(v(s, 'cascade-raw'))),
  },
  'interest-accrual': {
    group: 'market',
    name: 'Interest builds up for a year',
    baseline: 'before-safeguard',
    baselineNote: 'if the reference price is never updated',
    // Higher health factor is better, so the value is its negative (lower = better everywhere).
    outcomes: (s) => {
      const hf = (id: string): Outcome => ({ value: -ex(v(s, id), 'minHealthFactor'), text: `Lowest health factor ${ex(v(s, id), 'minHealthFactor').toFixed(3)}` });
      return pair(hf('day365-ref-updated'), hf('day365-ref-frozen'));
    },
  },
  auction: {
    group: 'market',
    name: 'How Blend liquidation auctions fill',
    baseline: 'none',
    outcomes: (s) => pair(badDebt(v(s, 'auction-drop30')), null),
  },
  'issuer-freeze': {
    group: 'issuer',
    name: 'The issuer freezes the token',
    limit: LIMIT_ISSUER,
    baseline: 'no-adapter',
    outcomes: (s) => pair(badDebt(v(s, 'permanent-aegis')), badDebt(v(s, 'permanent-raw'))),
  },
  'backstop-stress': {
    group: 'issuer',
    name: 'The backstop loses value',
    limit: LIMIT_ISSUER,
    baseline: 'none',
    outcomes: (s) => pair(badDebt(v(s, 'blnd80-bmax')), null),
  },
  'stale-oracle': {
    group: 'operations',
    name: 'The price feed goes silent for 6 hours',
    limit: LIMIT_NO_PRICE,
    baseline: 'no-adapter',
    outcomes: (s) => pair(extra(v(s, 'aegis-stale'), 'secondsWithoutPrice', (x) => `No price for ${dur(x)}`), { value: 0, text: 'Old price keeps being used' }),
  },
  'source-outage': {
    group: 'operations',
    name: 'The price feed is silent, a standby price answers',
    baseline: 'before-safeguard',
    baselineNote: 'with the standby price off',
    // Lower is better: the seconds the pool answers count against zero, so we compare the seconds left without a price.
    outcomes: (s) => {
      const off = ex(v(s, 'd17'), 'secondsAnswered');
      const on = ex(v(s, 'd19-honest'), 'secondsAnswered');
      return pair({ value: -on, text: `Price answered for ${dur(on)}` }, { value: -off, text: off === 0 ? 'No price after the feed’s age limit' : `Price answered for ${dur(off)}` });
    },
  },
  'nav-feed-fail': {
    group: 'operations',
    name: 'A real 30% fall, with a wrong NAV feed',
    limit: LIMIT_NAV_LATE,
    baseline: 'before-safeguard',
    baselineNote: 'without the NAV cross-check',
    outcomes: (s) => pair(extra(v(s, 'nav-fail-lagging'), 'liquidationDelaySecs', late), extra(v(s, 'nav-fail-d16'), 'liquidationDelaySecs', late)),
  },
};

/**
 * "Holding the push costs $X per hour" is only said when X is above zero. The simulator clamps the net cost of a push at
 * zero (pushed tokens can be sold back higher), so $0 means "no cost worth showing", not "free": the row is left out.
 */
export function holdCostText(costPerHourUsd: unknown): string {
  return typeof costPerHourUsd === 'number' && costPerHourUsd > 0 ? ` · holding the push costs ${usd(costPerHourUsd)} per hour` : '';
}

export const SAME_BY_DESIGN_SENTENCE = 'Same as without the adapter, on purpose: AegisFi never holds back a real fall, so liquidations keep working.';

/**
 * The label rule, in order:
 *  1. "Protected": there is a baseline and the AegisFi result is better (lower) than it.
 *  2. "Known limit": the scenario belongs to a card in "What AegisFi does not protect"
 *     and it was not better (equal, worse, or nothing to compare with).
 *  3. "Same by design": there is a baseline and both results are equal. This is how
 *     real market moves come out: the adapter lets a real fall pass.
 *  4. "Model check": anything else (no baseline and no known limit): the scenario
 *     shows how something works and does not compare AegisFi with anything.
 * A result is "better" when it is lower than the baseline by more than rounding noise.
 */
export function labelFor(withAegis: Outcome, without: Outcome | null, limit: LimitCard | undefined): Label {
  const tol = without === null ? 0 : Math.max(1e-9, Math.abs(without.value) * 1e-6);
  if (without !== null && withAegis.value < without.value - tol) return 'Protected';
  if (limit !== undefined) return 'Known limit';
  if (without !== null && Math.abs(withAegis.value - without.value) <= tol) return 'Same by design';
  return 'Model check';
}

export interface SummaryRow {
  id: string;
  group: GroupId;
  name: string;
  with: Outcome;
  without: Outcome | null;
  baseline: Baseline;
  baselineNote: string | null;
  label: Label;
  limit: LimitCard | null;
}

export function summarize(scenarios: ScenarioResult[]): SummaryRow[] {
  return scenarios.map((s) => {
    const m = METRICS[s.id];
    if (!m) throw new Error(`no stress summary entry for scenario ${s.id}: add it to METRICS in lib/stress-summary.ts`);
    const o = m.outcomes(s);
    return {
      id: s.id,
      group: m.group,
      name: m.name,
      with: o.with,
      without: o.without,
      baseline: m.baseline,
      baselineNote: m.baselineNote ?? null,
      label: labelFor(o.with, o.without, m.limit),
      limit: m.limit ?? null,
    };
  });
}

/** The scenarios of one group, in report order, with the YieldBlox replay first. */
export const inGroup = (rows: SummaryRow[], g: GroupId): SummaryRow[] => [...rows.filter((r) => r.group === g)].sort((a, b) => Number(b.id === 'yieldblox') - Number(a.id === 'yieldblox'));

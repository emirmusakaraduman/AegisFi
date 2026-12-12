/**
 * Plain wording for internal terms (decision numbers, contract error names,
 * keeper jargon) in text the simulator and the risk engine produce. The
 * technical term is never lost: the screen shows it in a tooltip on hover and
 * focus (components/Plain.tsx), and `plainText` is the string-only form for
 * places that cannot hold a tooltip (chart labels).
 */

/** Short plain names of the design decisions (docs/decisions/D*.md). */
export const DECISION_NAMES: Record<string, string> = {
  D1: 'upper price limit',
  D2: 'fixed USDC price',
  D3: 'no price for unknown assets',
  D6: 'two-step admin handover',
  D10: '7-day wait on changes',
  D11: 'confirmation window',
  D12: 'downward limit',
  D13: 'stepped reference price',
  D14: 'falls pass at once',
  D15: 'last good price',
  D16: 'hardening round',
  D17: 'NAV cross-check',
  D18: 'pool limits',
  D19: 'standby price',
};

export interface TermSpec {
  /** Matches the internal wording. */
  pattern: RegExp;
  /** What the reader sees instead (a function gets the matched text). */
  plain: string | ((m: string) => string);
  /** Shown on hover and focus: the technical term and what it is. */
  tech: string | ((m: string) => string);
}

const cased = (from: string, to: string): string => (from[0] === from[0]!.toUpperCase() ? to[0]!.toUpperCase() + to.slice(1) : to);

/** Order matters: longer and more specific first. */
export const TERMS: TermSpec[] = [
  { pattern: /RefBelowSource/g, plain: 'reference price cut below the live price', tech: 'RefBelowSource: the contract refuses a reference price below what the live source supports' },
  { pattern: /FixedRefLocked/g, plain: 'fixed USDC price is locked', tech: 'FixedRefLocked: a Fixed-price asset can only change through the 7-day queue' },
  { pattern: /\bstroops?\b/gi, plain: 'smallest unit', tech: 'stroop: 1/10,000,000 of a token or lumen' },
  { pattern: /\bpoked\b/gi, plain: (m) => cased(m, 'refreshed'), tech: 'poked: someone called poke(asset), which stores the latest good price' },
  { pattern: /\bpokes\b/gi, plain: (m) => cased(m, 'refreshes'), tech: 'poke(asset): anyone can call it to store the latest good price' },
  { pattern: /\bpoke\b/gi, plain: (m) => cased(m, 'refresh'), tech: 'poke(asset): anyone can call it to store the latest good price' },
  { pattern: /\bkeeper\b/gi, plain: (m) => cased(m, 'refresh bot'), tech: 'keeper: a small bot that calls poke every few minutes' },
  { pattern: /price_below_band/g, plain: 'low-price alert', tech: 'price_below_band: the contract event emitted when a price falls under the lower line' },
  { pattern: /price_capped/g, plain: 'capped-price alert', tech: 'price_capped: the contract event emitted when a price was cut to the ceiling' },
  { pattern: /\bhard band\b/g, plain: 'upper limit', tech: 'hard band (hard_band_bps): the share above the reference price where the adapter stops using the source price' },
  { pattern: /\bref_price\b/g, plain: 'reference price', tech: 'ref_price: the adapter’s reference price for the asset' },
  { pattern: /\(--reference-nav\)/g, plain: '(step 2, Issuer NAV field)', tech: '--reference-nav is the command-line flag; in the workbench the same answer goes in the Issuer NAV field of step 2' },
  { pattern: /--reference-nav/g, plain: 'the Issuer NAV field', tech: '--reference-nav is the command-line flag; in the workbench the same answer goes in the Issuer NAV field of step 2' },
  { pattern: /\(--backstop-usd\)/g, plain: '(step 2, Pool backstop field)', tech: '--backstop-usd is the command-line flag; in the workbench the same answer goes in the Pool backstop field of step 2' },
  { pattern: /--backstop-usd/g, plain: 'the Pool backstop field', tech: '--backstop-usd is the command-line flag; in the workbench the same answer goes in the Pool backstop field of step 2' },
  { pattern: /\bNone\b/g, plain: 'no price', tech: 'None: the adapter returns nothing and Blend reverts every action that needs that price' },
];

const DECISION_ONE = /D(?:1|2|3|6|10|11|12|13|14|15|16|17|18|19)\b/;
/** "(D14)" and "(D11, D16)": a decision reference in brackets. */
export const DECISION_PAREN = /\s*\(\s*(D\d+(?:\s*[,/]\s*D\d+)*)\s*\)/g;
export const DECISION_BARE = /\bD(?:1|2|3|6|10|11|12|13|14|15|16|17|18|19)\b/g;

export const decisionName = (id: string): string => DECISION_NAMES[id] ?? 'design decision';
export const decisionTip = (ids: string): string =>
  ids
    .split(/[,/]/)
    .map((x) => x.trim())
    .filter((x) => DECISION_ONE.test(x))
    .map((x) => `${x}: ${decisionName(x)} (docs/decisions/${x}.md)`)
    .join(' · ');

const textOf = (t: TermSpec, m: string): string => (typeof t.plain === 'function' ? t.plain(m) : t.plain);

/** The string form: bracketed decision numbers go, bare ones and the jargon become plain words. */
export function plainText(text: string): string {
  let out = text.replace(DECISION_PAREN, '');
  out = out.replace(DECISION_BARE, (m) => decisionName(m));
  for (const t of TERMS) out = out.replace(t.pattern, (m) => textOf(t, m));
  return out;
}

export type Piece = { kind: 'text'; text: string } | { kind: 'term'; text: string; tip: string; info?: true };

/** Splits text into plain pieces and tooltip pieces (rendered by components/Plain.tsx). */
export function plainPieces(text: string): Piece[] {
  type Hit = { start: number; end: number; piece: Piece };
  const hits: Hit[] = [];
  const add = (re: RegExp, make: (m: RegExpExecArray) => Piece) => {
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (let m = r.exec(text); m !== null; m = r.exec(text)) hits.push({ start: m.index, end: m.index + m[0].length, piece: make(m) });
  };
  add(DECISION_PAREN, (m) => ({ kind: 'term', text: '', tip: decisionTip(m[1]!), info: true }));
  add(DECISION_BARE, (m) => ({ kind: 'term', text: decisionName(m[0]), tip: decisionTip(m[0]) }));
  for (const t of TERMS) add(t.pattern, (m) => ({ kind: 'term', text: textOf(t, m[0]), tip: typeof t.tech === 'function' ? t.tech(m[0]) : t.tech }));
  // Earlier and longer hits win; overlapping ones are dropped.
  hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const out: Piece[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.start < at) continue;
    if (h.start > at) out.push({ kind: 'text', text: text.slice(at, h.start) });
    out.push(h.piece);
    at = h.end;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}

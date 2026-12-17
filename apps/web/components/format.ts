/** Number formatting for the UI (en-US, like the engine's rationales). */
export const usd = (x: number | null | undefined, digits = 0) =>
  x === null || x === undefined || !Number.isFinite(x) ? '–' : `$${x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const num = (x: number | null | undefined, digits = 0) =>
  x === null || x === undefined || !Number.isFinite(x) ? '–' : x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const pct = (x: number | null | undefined, digits = 1) =>
  x === null || x === undefined || !Number.isFinite(x) ? '–' : `${(x * 100).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
export const price = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `$${x.toFixed(4)}`);
export const short = (a: string | null | undefined) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '–');
/** A 7-decimal on-chain integer (string) as a token amount. */
export const units7 = (v: string | null | undefined) => (v ? Number(BigInt(v)) / 1e7 : null);
/** Seconds as "5 h 5 min", "55 min", "45 s" or "0 min". */
export const duration = (secs: number | null | undefined) => {
  if (secs === null || secs === undefined || !Number.isFinite(secs)) return '–';
  if (secs > 0 && secs < 60) return `${Math.round(secs)} s`;
  const m = Math.round(secs / 60);
  const h = Math.floor(m / 60);
  return h > 0 ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;
};
/** Attack cost per dollar gained: "×3.2", "no gain" when nothing can be taken. */
export const costRatio = (cost: number, gain: number) => {
  if (!(gain > 0)) return 'no gain';
  const r = cost / gain;
  return r < 0.01 ? '< ×0.01' : `×${num(r, r < 10 ? 2 : 0)}`;
};
/** Basis points as a percentage: 200 → "2%", 50 → "0.5%". `sign` adds "+" or "−" (the direction from the reference price). */
export const bpsText = (bps: number | null | undefined, sign: '+' | '−' | '' = '') => {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '–';
  const p = Math.abs(bps) / 100;
  return `${bps < 0 ? '−' : sign}${p.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
};

// Line-art and metal illustrations for the landing sections. Pure SVG, no images,
// so the page stays same-origin under the CSP and sharp at any size.
import type { RiskCard } from '@aegisfi/analyzer';
import type { RiskReport } from '@aegisfi/risk-engine';

/** Split band: a source price pushed 100x while the adapter answers at most the ceiling. */
export function CeilingChart() {
  const market = 'M20 300 L60 296 L100 302 L140 294 L180 299 L220 292 L260 297 L300 290 L340 295 L372 293';
  return (
    <svg className="ceiling-chart" viewBox="0 10 600 330" role="img" aria-label="Schematic: the source price is pushed a hundred times while the adapter price stays at or below the $1.071 cap">
      <g stroke="rgba(243,237,224,0.12)" strokeWidth="1">
        {[60, 120, 180, 240, 300, 360].map((y) => (
          <line key={y} x1="20" x2="580" y1={y} y2={y} />
        ))}
      </g>
      <path d={`${market} L380 34 L470 30 L480 296 L520 291 L580 295`} fill="none" stroke="#ff7a66" strokeWidth="2.5" strokeLinejoin="round" />
      <line x1="20" x2="580" y1="266" y2="266" stroke="#FDDA24" strokeWidth="1.5" strokeDasharray="6 6" />
      <path d={`${market} L380 266 L476 266 L480 296 L520 291 L580 295`} fill="none" stroke="#FDDA24" strokeWidth="4" strokeLinejoin="round" />
      <circle cx="380" cy="34" r="5" fill="#ff7a66" />
      <text x="392" y="26" fill="#ff9d8c" fontSize="15">source price ×100</text>
      <text x="24" y="256" fill="#FDDA24" fontSize="15">cap $1.071 · the most Blend can see</text>
      <text x="24" y="330" fill="#ffffff" fontSize="15">reference ≈ $1.05</text>
    </svg>
  );
}

/** Where an audience panel's numbers come from. */
export type PanelData = 'loading' | 'live' | 'illustrative';

type Tone = 'ok' | 'warn' | 'bad';
const TONE: Record<Tone, string> = { ok: '#7fd49a', warn: '#f2bd5c', bad: '#ff8577' };

/** Top-right tag of a panel: the data source, or "Illustrative" when it could not be read. */
function PanelTag({ status, live }: { status: PanelData; live: string }) {
  const text = status === 'live' ? live : status === 'loading' ? 'loading…' : 'Illustrative';
  const fill = status === 'illustrative' ? '#f2bd5c' : 'rgba(255,255,255,0.7)';
  return (
    <text x="336" y="64" fill={fill} fontSize="12" textAnchor="end" fontWeight={status === 'illustrative' ? 600 : 400}>
      {text}
    </text>
  );
}

const usdShort = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `$${Math.round(x / 1e3)}k` : `$${Math.round(x)}`);

/** Rows of the risk-card panel from an analyzer card (USTRY on mainnet). */
export function riskCardRows(card: RiskCard): [string, Tone, string][] {
  const f = card.issuer?.flags ?? null;
  const sac = card.token.sac;
  const codes = new Set(card.liquidation.findings.map((x) => x.code));
  const band = card.markets.summary.bidDepthUsd.find((b) => b.bandPct === 5);
  // The analyzer's own liquidation check: NO_MARKET blocks, THIN_DEPTH warns (< $25k within 5%).
  const depth: Tone = codes.has('NO_MARKET') ? 'bad' : codes.has('THIN_DEPTH') ? 'warn' : 'ok';
  const sep1 = card.sep1?.status === 'ok';
  return [
    ['Freeze (AUTH_REVOCABLE)', f === null ? 'warn' : f.authRevocable ? 'warn' : 'ok', f === null ? 'unknown' : f.authRevocable ? 'on' : 'off'],
    ['Clawback enabled', f === null ? 'warn' : f.authClawbackEnabled ? 'bad' : 'ok', f === null ? 'unknown' : f.authClawbackEnabled ? 'on' : 'off'],
    ['SAC admin ≠ issuer', sac?.adminIsIssuer === true ? 'ok' : 'warn', sac?.adminIsIssuer === true ? 'issuer' : sac?.adminIsIssuer === false ? (sac.adminIsContract ? 'contract' : 'other') : 'unknown'],
    ['Order book depth', depth, band ? `${usdShort(band.totalUsd)} · 5%` : 'none'],
    ['stellar.toml (SEP-1)', sep1 ? 'ok' : 'warn', sep1 ? 'ok' : card.sep1?.status ?? 'missing'],
  ];
}

const ILLUSTRATIVE_RISK_ROWS: [string, Tone, string][] = [
  ['Freeze (AUTH_REVOCABLE)', 'warn', 'on'],
  ['Clawback enabled', 'bad', 'on'],
  ['SAC admin ≠ issuer', 'warn', 'contract'],
  ['Order book depth', 'ok', '—'],
  ['stellar.toml (SEP-1)', 'ok', 'ok'],
];

/** Audience panel: the issuer's risk card in miniature, from the analyzer's USTRY mainnet card. */
export function RiskCardPanel({ card, status }: { card: RiskCard | null; status: PanelData }) {
  const rows = card ? riskCardRows(card) : ILLUSTRATIVE_RISK_ROWS;
  const date = card ? new Date(card.generatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : '';
  return (
    <svg className="panel-art" viewBox="0 0 400 300" role="img" aria-label={`USTRY risk card${status === 'illustrative' ? ' (illustrative)' : ''}: ${rows.map(([l, , v]) => `${l} ${v}`).join(', ')}`}>
      <rect x="40" y="28" width="320" height="244" rx="6" fill="rgba(12,13,18,0.7)" stroke="rgba(243,237,224,0.25)" />
      <text x="64" y="64" fill="#fbf7ee" fontSize="18" fontWeight="500">USTRY · risk card</text>
      <PanelTag status={status} live={`mainnet · ${date}`} />
      {rows.map(([label, t, value], i) => (
        <g key={label} transform={`translate(64 ${100 + i * 34})`}>
          <circle cx="6" cy="-5" r="6" fill={TONE[t]} />
          <text x="22" y="0" fill="#ffffff" fontSize="14">{label}</text>
          <rect x="190" y="-15" width="82" height="20" rx="10" fill={TONE[t]} fillOpacity="0.2" />
          <text x="231" y="0" fill={TONE[t]} fontSize="12" textAnchor="middle" fontWeight="600">{value}</text>
        </g>
      ))}
    </svg>
  );
}

/** Rows of the parameters panel from a risk-engine report: [label, value, bar 0..1]. */
export function paramsRows(report: RiskReport): [string, string, number][] | null {
  const rec = report.recommendations;
  const a = report.analysis;
  if (!rec || !a) return null;
  const cap = rec.rwaReserve.supply_cap.value;
  const code = report.card.input.split(':')[0] ?? '';
  return [
    ['c_factor', rec.rwaReserve.c_factor.value.toFixed(2), rec.rwaReserve.c_factor.value],
    // The RWA reserve's max_util is inert while l_factor = 0, so the panel shows l_factor instead.
    ['l_factor', rec.rwaReserve.l_factor.value === 0 ? '0 · not borrowable' : rec.rwaReserve.l_factor.value.toFixed(2), rec.rwaReserve.l_factor.value],
    ['supply cap', `${Math.round(cap).toLocaleString('en-US')} ${code}`, Math.min(1, (cap * a.prices.refPriceUsd) / a.bounds.targetPoolSizeUsd)],
    ['price ceiling', `$${a.prices.capPriceUsd.toFixed(4)}`, Math.min(1, a.prices.capPriceUsd / a.prices.hardBandPriceUsd)],
  ];
}

const ILLUSTRATIVE_PARAMS_ROWS: [string, string, number][] = [
  ['c_factor', '0.80', 0.8],
  ['l_factor', '0 · not borrowable', 0],
  ['supply cap', '13,003 USTRY', 0.46],
  ['price ceiling', '$1.071', 0.62],
];

/** Audience panel: the Blend parameters the risk engine proposes for USTRY. */
export function ParamsPanel({ report, status }: { report: RiskReport | null; status: PanelData }) {
  const rows = (report && paramsRows(report)) ?? ILLUSTRATIVE_PARAMS_ROWS;
  return (
    <svg className="panel-art" viewBox="0 0 400 300" role="img" aria-label={`Proposed parameters${status === 'illustrative' ? ' (illustrative)' : ''}: ${rows.map(([k, v]) => `${k} ${v}`).join(', ')}`}>
      <text x="48" y="64" fill="#fbf7ee" fontSize="18" fontWeight="500">USTRY · proposal</text>
      <PanelTag status={status} live="risk engine" />
      {rows.map(([k, v, f], i) => (
        <g key={k} transform={`translate(48 ${108 + i * 46})`}>
          <text x="0" y="0" fill="#ffffff" fontSize="15">{k}</text>
          <text x="304" y="0" fill="#FDDA24" fontSize="15" textAnchor="end" fontWeight="500">{v}</text>
          <rect x="0" y="12" width="304" height="4" rx="2" fill="rgba(255,255,255,0.12)" />
          <rect x="0" y="12" width={304 * f} height="4" rx="2" fill="#FDDA24" />
          <circle cx={304 * f} cy="14" r="7" fill="#fbf7ee" />
        </g>
      ))}
    </svg>
  );
}

/** Audience panel: borrowing bound with and without the adapter in the YieldBlox replay; `notes` sit under the axis labels. */
export function BoundPanel({ notes = [] }: { notes?: readonly string[] }) {
  return (
    <svg className="panel-art" viewBox="0 0 400 300" role="img" aria-label={`USDC borrowed in the YieldBlox replay: 1,000,196.70 with no adapter, 11,140.97 with AegisFi.${notes.map((n) => ` ${n}`).join('')}`}>
      <line x1="40" x2="360" y1="212" y2="212" stroke="rgba(243,237,224,0.3)" />
      <text x="360" y="30" fill="#ffffff" fontSize="13" textAnchor="end">USDC borrowed</text>
      <rect x="80" y="40" width="96" height="172" fill="#ff7a66" fillOpacity="0.7" />
      <rect x="224" y="192" width="96" height="20" fill="#f0c75e" />
      <text x="128" y="30" fill="#ff9d8c" fontSize="16" textAnchor="middle">1,000,196.70</text>
      <text x="272" y="180" fill="#f0c75e" fontSize="16" textAnchor="middle">11,140.97</text>
      <text x="128" y="234" fill="#ffffff" fontSize="14" textAnchor="middle">no adapter</text>
      <text x="272" y="234" fill="#ffffff" fontSize="14" textAnchor="middle">with AegisFi</text>
      {notes.map((n, i) => (
        <text key={n} x="200" y={264 + i * 20} fill="rgba(255,255,255,0.7)" fontSize="13" textAnchor="middle">{n}</text>
      ))}
    </svg>
  );
}

/** The bound the proposal sets today: supply_cap × ceiling × c_factor, from the risk engine. */
export function maxBorrowLine(report: RiskReport): { usd: number; formula: string; code: string } | null {
  const rec = report.recommendations;
  const a = report.analysis;
  if (!rec || !a) return null;
  const code = report.card.input.split(':')[0] ?? '';
  const cap = rec.rwaReserve.supply_cap.value;
  return {
    usd: a.bounds.maxBorrowUsd,
    code,
    formula: `${Math.round(cap).toLocaleString('en-US')} × $${a.prices.capPriceUsd.toFixed(4)} × ${rec.rwaReserve.c_factor.value.toFixed(2)}`,
  };
}

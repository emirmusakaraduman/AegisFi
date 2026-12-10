// The downloadable workbench report: JSON for machines, a printable HTML page for people.
// Pure functions: everything in the report comes from what the workbench already holds.
import type { RiskCard } from '@aegisfi/analyzer';
import type { RiskReport } from '@aegisfi/risk-engine';
import type { SimulationReport } from '@aegisfi/simulator';
import type { Applied } from './server/params.ts';
import { plainText } from './plain.ts';

export const REPORT_DISCLAIMER = 'Automated analysis from on-chain data. Not investment advice. Testnet prototype, not audited.';
export const REPORT_SCHEMA = 'aegisfi.workbench-report';
export const REPORT_VERSION = '1.0.0';

export interface ReportInput {
  card: RiskCard;
  /** Where the card came from: a live read or the saved USTRY card. */
  cardSource: 'live' | 'saved';
  /** The risk engine's report for the recommendation (no edits). */
  recommended: RiskReport;
  /** The server-checked parameters with the user's edits applied. */
  applied: Applied;
  edits: Record<string, string | undefined>;
  assumptions: { liquidationDays: number; targetPoolSizeUsd: number; referenceNavUsd: number | null; backstopUsd: number | null };
  sim: SimulationReport;
  generatedAt: string;
}

export interface ParamLine {
  section: string;
  name: string;
  recommended: number;
  unit: string;
  rationale: string;
}

type Rationaled = { value: number; unit: string; rationale: string };
const isRationaled = (v: unknown): v is Rationaled => !!v && typeof v === 'object' && typeof (v as Rationaled).value === 'number' && typeof (v as Rationaled).rationale === 'string';

/** Every recommended value with its reason, in the report's own order. */
export function parameterLines(rec: NonNullable<RiskReport['recommendations']>): ParamLine[] {
  const out: ParamLine[] = [];
  const walk = (section: string, obj: Record<string, unknown>) => {
    for (const [name, v] of Object.entries(obj)) if (isRationaled(v)) out.push({ section, name, recommended: v.value, unit: v.unit, rationale: v.rationale });
  };
  walk('Pool', rec.pool as Record<string, unknown>);
  walk('RWA reserve', rec.rwaReserve as Record<string, unknown>);
  walk('USDC reserve', rec.debtReserve as Record<string, unknown>);
  walk('Adapter (RWA)', rec.adapter.rwa as unknown as Record<string, unknown>);
  return out;
}

const yieldblox = (sim: SimulationReport) => {
  const s = sim.scenarios.find((x) => x.id === 'yieldblox');
  const pick = (id: string) => s?.variants.find((v) => v.id === id);
  const borrow = (id: string) => {
    const b = pick(id)?.extra?.['borrowUsd'];
    return typeof b === 'number' ? b : null;
  };
  return { withoutAdapterUsd: borrow('yieldblox-raw'), withAdapterUsd: borrow('yieldblox-aegis-typical-band') };
};

export function buildReport(i: ReportInput) {
  const rec = i.recommended.recommendations;
  const changed = new Set<string>(i.applied.changed);
  const lines = rec ? parameterLines(rec) : [];
  return {
    schema: REPORT_SCHEMA,
    schemaVersion: REPORT_VERSION,
    generatedAt: i.generatedAt,
    disclaimer: REPORT_DISCLAIMER,
    token: {
      asset: i.card.token.asset ?? i.card.input,
      code: i.card.token.code ?? null,
      network: i.card.network,
      assetClass: i.card.assetClass,
      verdict: i.card.verdict,
      redLines: i.card.redLines,
    },
    riskCard: i.card,
    assumptions: i.assumptions,
    recommendation: { verdict: i.recommended.verdict, parameters: lines },
    yourValues: {
      edits: Object.fromEntries(Object.entries(i.edits).filter(([, v]) => v !== undefined && v !== '')),
      changedKeys: [...changed],
      errors: i.applied.errors,
      warnings: i.applied.warnings,
    },
    bMax: {
      usd: i.applied.derived.maxBorrowUsd,
      shareOfPool: i.applied.derived.maxBorrowShareOfPool,
      capPriceUsd: i.applied.derived.capPriceUsd,
      formula: 'supply_cap × cap price × c_factor',
      worstCaseLossUsd: i.applied.derived.worstCaseLossUsd,
    },
    stressTest: {
      generatedAt: i.sim.generatedAt,
      portfolio: i.sim.portfolio,
      backstop: i.sim.backstop,
      yieldblox: yieldblox(i.sim),
      scenarios: i.sim.scenarios.map((s) => ({
        id: s.id,
        title: s.title,
        variants: s.variants.map((v) => ({ label: v.label, oraclePriceUsd: v.oraclePriceUsd, liquidated: v.liquidatedPositions, liquidatable: v.liquidatablePositions, blocked: v.blockedPositions, badDebtUsd: v.badDebtUsd, backstopCoverage: v.backstopCoverage })),
      })),
    },
    sources: {
      riskCard: { source: i.cardSource === 'saved' ? 'saved USTRY card (offline)' : 'live read from Stellar Horizon and Soroban RPC', generatedAt: i.card.generatedAt, network: i.card.network },
      riskEngine: { generatedAt: i.recommended.generatedAt, schemaVersion: i.recommended.schemaVersion },
      simulator: { generatedAt: i.sim.generatedAt },
    },
  };
}
export type WorkbenchReport = ReturnType<typeof buildReport>;

export const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (n: number | null | undefined, d = 2) => (n === null || n === undefined ? '–' : `$${n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);

/** A self-contained, printable page (Print → Save as PDF in the browser). No scripts, no external requests. */
export function reportHtml(r: WorkbenchReport): string {
  const params = r.recommendation.parameters
    .map((p) => `<tr><td>${esc(p.section)}</td><td><b>${esc(p.name)}</b> <small>${esc(p.unit)}</small></td><td>${esc(p.recommended)}</td><td>${esc(plainText(p.rationale))}</td></tr>`)
    .join('');
  const edits = Object.entries(r.yourValues.edits).map(([k, v]) => `<li><b>${esc(k)}</b> = ${esc(v)}</li>`).join('') || '<li>None: the recommended values were kept.</li>';
  const scen = r.stressTest.scenarios
    .map((s) => `<h3>${esc(plainText(s.title))}</h3><table><tr><th>Case</th><th>Oracle price</th><th>Liquidated</th><th>Blocked</th><th>Bad debt</th><th>Backstop covers</th></tr>${s.variants.map((v) => `<tr><td>${esc(plainText(v.label))}</td><td>${v.oraclePriceUsd === null ? 'No price (halt)' : money(v.oraclePriceUsd, 4)}</td><td>${v.liquidated} / ${v.liquidatable}</td><td>${v.blocked}</td><td>${money(v.badDebtUsd)}</td><td>${Math.round(v.backstopCoverage * 100)}%</td></tr>`).join('')}</table>`)
    .join('');
  const list = (xs: string[]) => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(plainText(x))}</li>`).join('')}</ul>` : '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AegisFi report · ${esc(r.token.code ?? r.token.asset)}</title>
<style>
body{font:14px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;max-width:900px;margin:32px auto;padding:0 20px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 8px;border-bottom:1px solid #ccc;padding-bottom:4px}h3{font-size:14px;margin:16px 0 6px}
table{border-collapse:collapse;width:100%;margin:8px 0;font-size:12.5px}th,td{border:1px solid #ccc;padding:5px 7px;text-align:left;vertical-align:top}th{background:#f2f2f2}
small,.muted{color:#555}.big{font-size:22px;font-weight:600}.note{margin-top:32px;padding:10px 12px;border:1px solid #999;background:#f7f7f7}
code{font-family:ui-monospace,Consolas,monospace;font-size:12px;word-break:break-all}@media print{body{margin:0}h2{break-after:avoid}table{break-inside:avoid}}
</style></head><body>
<h1>AegisFi report · ${esc(r.token.code ?? r.token.asset)}</h1>
<p class="muted">Generated ${esc(r.generatedAt)} · network ${esc(r.token.network)} · <code>${esc(r.token.asset)}</code></p>
<h2>Verdict</h2>
<p><b>${esc(String(r.token.verdict.status).replaceAll('_', ' '))}</b>: ${esc(r.token.verdict.summary)}</p>
<p>Asset class: ${esc(r.token.assetClass.value)}. Recommendation: <b>${esc(String(r.recommendation.verdict.status).replaceAll('_', ' '))}</b>.</p>
<h2>B_max: the most anyone can borrow against this token</h2>
<p class="big">${money(r.bMax.usd)}</p>
<p class="muted">${esc(r.bMax.formula)} at cap price ${money(r.bMax.capPriceUsd, 4)} · ${(r.bMax.shareOfPool * 100).toFixed(1)}% of a ${money(r.assumptions.targetPoolSizeUsd, 0)} pool.</p>
<h2>Parameters and why</h2>
<table><tr><th>Section</th><th>Parameter</th><th>Recommended</th><th>Reason</th></tr>${params}</table>
<h3>Your changes</h3><ul>${edits}</ul>${list(r.yourValues.errors)}${list(r.yourValues.warnings)}
<h2>YieldBlox replay (22 Feb 2026)</h2>
<p>Borrowed without the adapter: <b>${money(r.stressTest.yieldblox.withoutAdapterUsd)}</b>. With the AegisFi adapter: <b>${money(r.stressTest.yieldblox.withAdapterUsd)}</b>.</p>
<h2>Stress test</h2>
<p class="muted">${r.stressTest.portfolio.positions} synthetic positions, backstop ${money(r.stressTest.backstop.usd, 0)}.</p>${scen}
<h2>Data sources</h2>
<ul><li>Risk card: ${esc(r.sources.riskCard.source)}, read ${esc(r.sources.riskCard.generatedAt)} (${esc(r.sources.riskCard.network)}).</li>
<li>Risk engine: ${esc(r.sources.riskEngine.generatedAt)} (schema ${esc(r.sources.riskEngine.schemaVersion)}).</li>
<li>Stress test: ${esc(r.sources.simulator.generatedAt)}, run through a copy of the adapter contract's logic.</li></ul>
<p class="note">${esc(REPORT_DISCLAIMER)}</p>
</body></html>`;
}

export function reportFileName(r: WorkbenchReport, ext: 'json' | 'html'): string {
  const code = (r.token.code ?? 'token').replace(/[^A-Za-z0-9_-]/g, '');
  return `aegisfi-report-${code}-${r.generatedAt.slice(0, 10)}.${ext}`;
}

'use client';
import { useEffect, useState } from 'react';
import type { ScenarioResult, SimulationReport, VariantResult } from '@aegisfi/simulator';
import { BarChart, Legend, type BarRow, type SeriesKey } from './BarChart.tsx';
import { errorText, post } from './api.ts';
import { duration, num, pct, price, usd } from './format.ts';
import type { Request } from './ParamsScreen.tsx';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';

export type Sim = SimulationReport & { portfolioNote: string | null };

/** "−15% · AegisFi adapter" → "−15%"; labels without a series suffix stay whole. */
function caseOf(v: VariantResult): string {
  const i = v.label.lastIndexOf(' · ');
  return i > 0 ? v.label.slice(0, i) : v.label;
}

/** The adapter without the confirmation window is its own series (variant ids end in `-aegis-d1`). */
function seriesOf(v: VariantResult): SeriesKey {
  return v.oracle === 'aegis' && /-aegis-d1$/.test(v.id) ? 'aegis-d1' : (v.oracle as SeriesKey);
}

/**
 * One row per case with a bar per series. When two variants of a case share a
 * series (e.g. "ref updated" vs "ref frozen", both AegisFi), each variant gets
 * its own row instead, so no value is hidden.
 */
function rowsOf(s: ScenarioResult, pick: (v: VariantResult) => number | null, note?: (v: VariantResult) => string | undefined): BarRow[] {
  const keys = s.variants.map((v) => `${caseOf(v)}|${seriesOf(v)}`);
  const byVariant = new Set(keys).size !== keys.length;
  const rows = new Map<string, BarRow>();
  for (const v of s.variants) {
    const key = byVariant ? v.label : caseOf(v);
    const row = rows.get(key) ?? { label: key, values: {}, notes: {} };
    row.values[seriesOf(v)] = pick(v);
    const n = note?.(v);
    if (n) row.notes![seriesOf(v)] = n;
    rows.set(key, row);
  }
  return [...rows.values()];
}

const cell = (x: unknown): string => (x === null ? 'None (halt)' : typeof x === 'number' ? (Number.isInteger(x) ? num(x) : num(x, 4)) : String(x ?? '–'));

export function StressScreen({
  request,
  onNext,
  focusReplay = false,
  onReplayShown,
  onResult,
  highlightReplay = false,
}: {
  request: Request;
  onNext: () => void;
  /** Scroll to the YieldBlox replay: now (to show it loading) and again once the results are in. */
  focusReplay?: boolean;
  onReplayShown?: () => void;
  /** The finished simulation, for the summary and the report. */
  onResult?: (s: Sim | null) => void;
  /** The demo is running: the YieldBlox comparison comes first and is marked. */
  highlightReplay?: boolean;
}) {
  const [sim, setSim] = useState<Sim | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const announce = useAnnounce();

  useEffect(() => {
    if (!focusReplay) return;
    const el = document.getElementById(sim ? 'yieldblox-replay' : 'stress-top');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (sim || error) onReplayShown?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusReplay, sim, error]);

  useEffect(() => {
    let live = true;
    setSim(null);
    onResult?.(null);
    setError(null);
    announce('Running the stress tests');
    post<Sim>('/api/simulate', request)
      .then((s) => {
        if (!live) return;
        setSim(s);
        onResult?.(s);
        announce(`Stress test finished: ${s.scenarios.length} scenarios`);
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, JSON.stringify(request.edits), request.card, request.liquidationDays, request.targetPoolSizeUsd, request.referenceNavUsd, request.backstopUsd]);

  if (error)
    return (
      <div className="panel" id="stress-top">
        <ErrorState error={error} onRetry={() => setAttempt((n) => n + 1)} />
      </div>
    );
  if (!sim)
    return (
      <div className="panel" id="stress-top">
        <Skeleton label="Running the stress tests through the adapter's logic" lines={4} />
      </div>
    );

  const yb = sim.scenarios.find((s) => s.id === 'yieldblox')!;
  const others = sim.scenarios.filter((s) => s.id !== 'yieldblox');
  const byId = (id: string) => yb.variants.find((v) => v.id === id)!;
  const raw = byId('yieldblox-raw');
  const typical = byId('yieldblox-aegis-typical-band');
  const wide = byId('yieldblox-aegis-wide-band');

  return (
    <section>
      <div className="panel">
        <h2>3 · Stress test</h2>
        <p className="muted">
          {sim.portfolio.positions} synthetic positions (health factor {sim.portfolio.minHealthFactor}–{sim.portfolio.maxHealthFactor}, {usd(sim.portfolio.debtUsd)} borrowed) in a pool with your parameters. Every price goes through a line-for-line copy of the adapter contract, pinned to it by
          vectors the contract itself generates. Backstop: {usd(sim.backstop.usd)}.
        </p>
        {sim.portfolioNote && <p className="muted small">{sim.portfolioNote}</p>}
      </div>

      <div className={`panel ${highlightReplay ? 'demo-focus' : ''}`} id="yieldblox-replay">
        <h2>YieldBlox, replayed</h2>
        <p>{yb.description}</p>
        <div className="tiles">
          <div className="tile bad-edge">
            <div className="tile-label">Without the adapter</div>
            <div className="tile-value">{usd(Number(raw.extra?.['borrowUsd']), 2)}</div>
            <div className="tile-sub">borrowed at a 100× source price · bad debt {usd(raw.badDebtUsd)}</div>
          </div>
          <div className="tile good-edge">
            <div className="tile-label">AegisFi, hard band 50%</div>
            <div className="tile-value">{usd(Number(typical.extra?.['borrowUsd']), 2)}</div>
            <div className="tile-sub">100× is above the band: the adapter answers the last good price, here the cap, never None (D15)</div>
          </div>
          <div className="tile good-edge">
            <div className="tile-label">AegisFi, cap only</div>
            <div className="tile-value">{usd(Number(wide.extra?.['borrowUsd']), 2)}</div>
            <div className="tile-sub">price clamped to the cap {price(wide.oraclePriceUsd)} · bad debt {usd(wide.badDebtUsd)}</div>
          </div>
        </div>
        <Legend series={['aegis', 'raw']} />
        <BarChart title="USDC borrowed by the attacker" rows={yb.variants.map((v) => ({ label: v.label, values: { [v.oracle]: Number(v.extra?.['borrowUsd'] ?? 0) } }))} format={(x) => usd(x, 2)} />
      </div>

      {others.map((s) => (
        <Scenario key={s.id} s={s} />
      ))}

      <div className="panel row actions">
        <button className="primary" onClick={onNext}>
          Next: deploy on testnet →
        </button>
      </div>
    </section>
  );
}

function Scenario({ s }: { s: ScenarioResult }) {
  const [table, setTable] = useState(false);
  const series = (['aegis', 'aegis-d1', 'raw'] as const).filter((k) => s.variants.some((v) => seriesOf(v) === k));
  const halted = (v: VariantResult) => (v.oraclePriceUsd === null ? 'None: Blend halts' : undefined);
  const hasBorrow = s.variants.some((v) => v.extra?.['attackerBorrowUsd'] !== undefined);
  const hasHalt = s.variants.some((v) => v.extra?.['liquidationsStoppedSecs'] !== undefined);
  const holdSecs = Number(s.variants.find((v) => v.extra?.['holdSecs'] !== undefined)?.extra?.['holdSecs'] ?? 0);
  return (
    <div className="panel">
      <div className="card-head">
        <h2>{s.title}</h2>
        <button className="link" onClick={() => setTable(!table)} aria-pressed={table}>
          {table ? 'Show charts' : 'Show table'}
        </button>
      </div>
      <p>{s.description}</p>
      {!table ? (
        <>
          <Legend series={series} />
          <div className="chart-grid">
            {hasBorrow && <BarChart title="Attacker borrows (USDC)" rows={rowsOf(s, (v) => (v.oraclePriceUsd === null ? null : Number(v.extra?.['attackerBorrowUsd'] ?? 0)), halted)} format={(x) => usd(x)} />}
            <BarChart title="Positions liquidated" rows={rowsOf(s, (v) => v.liquidatedPositions)} format={(x) => num(x)} />
            <BarChart title="Bad debt (USD)" rows={rowsOf(s, (v) => v.badDebtUsd)} format={(x) => usd(x)} />
            <BarChart title="Backstop covers" rows={rowsOf(s, (v) => v.backstopCoverage)} format={(x) => pct(x, 0)} max={1} />
            {hasHalt && (
              <BarChart
                title={`Liquidations stopped while the push is held ${duration(holdSecs)}`}
                rows={rowsOf(s, (v) => (v.extra?.['liquidationsStoppedSecs'] === undefined ? null : Number(v.extra['liquidationsStoppedSecs'])))}
                format={(x) => duration(x)}
              />
            )}
          </div>
          {hasHalt && (
            <ul className="small muted">
              {s.variants
                .filter((v) => v.extra?.['liquidationsStoppedSecs'] !== undefined)
                .map((v) => {
                  const stopped = Number(v.extra!['liquidationsStoppedSecs']);
                  const after = v.extra!['liquidationsStoppedAfterSecs'];
                  return (
                    <li key={v.id}>
                      {v.label}:{' '}
                      {after === null || after === undefined
                        ? 'liquidations never stop'
                        : Number(after) > 0
                          ? `liquidations go on for ${duration(Number(after))}, then stop for ${duration(stopped)}`
                          : `liquidations stop at once, for ${duration(stopped)}`}
                      {v.extra?.['holdCostPerHourUsd'] !== null && v.extra?.['holdCostPerHourUsd'] !== undefined ? ` · holding the push costs ${usd(Number(v.extra['holdCostPerHourUsd']))} per hour` : ''}
                    </li>
                  );
                })}
            </ul>
          )}
        </>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Case</th>
              <th>Oracle price</th>
              <th>Liquidated</th>
              <th>Blocked</th>
              <th>Bad debt</th>
              <th>Backstop covers</th>
            </tr>
          </thead>
          <tbody>
            {s.variants.map((v) => (
              <tr key={v.id}>
                <td>{v.label}</td>
                <td>{v.oraclePriceUsd === null ? 'None (halt)' : price(v.oraclePriceUsd)}</td>
                <td>
                  {v.liquidatedPositions} / {v.liquidatablePositions}
                </td>
                <td>{v.blockedPositions}</td>
                <td>{usd(v.badDebtUsd)}</td>
                <td>{pct(v.backstopCoverage, 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s.series && s.series.length > 0 && (
        <details>
          <summary>{s.id === 'stale-oracle' ? 'Hour by hour' : 'Step by step'}</summary>
          <table className="table">
            <thead>
              <tr>
                {Object.keys(s.series[0]!).map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {s.series.map((row, i) => (
                <tr key={i}>
                  {Object.keys(s.series![0]!).map((k) => (
                    <td key={k}>{cell((row as Record<string, unknown>)[k])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      <details>
        <summary>Assumptions</summary>
        <ul className="small">
          {s.assumptions.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

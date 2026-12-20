'use client';
import { useEffect, useState } from 'react';
import type { ScenarioResult, SimulationReport, VariantResult } from '@aegisfi/simulator';
import { BarChart, Legend, type BarRow, type SeriesKey } from './BarChart.tsx';
import { errorText, post } from './api.ts';
import { SCENARIO_COUNT } from '../lib/scenarios.ts';
import { duration, num, pct, price, usd } from './format.ts';
import type { Request } from './ParamsScreen.tsx';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { Plain } from './Plain.tsx';
import { plainText } from '../lib/plain.ts';
import { DICTS, useI18n, useL } from '../lib/i18n.tsx';
import { LABEL_TR, rowInTurkish, tr as trText } from '../lib/stress-summary-tr.ts';
import { GROUPS_ORDER, holdCostText, SAME_BY_DESIGN_SENTENCE, inGroup, summarize, type GroupId, type Label, type SummaryRow } from '../lib/stress-summary.ts';
import { A } from './A.tsx';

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
    const row = rows.get(key) ?? { label: plainText(key), values: {}, notes: {} };
    row.values[seriesOf(v)] = pick(v);
    const n = note?.(v);
    if (n) row.notes![seriesOf(v)] = n;
    rows.set(key, row);
  }
  return [...rows.values()];
}

const cell = (x: unknown, none = 'None (halt)'): string => (x === null ? none : typeof x === 'number' ? (Number.isInteger(x) ? num(x) : num(x, 4)) : String(x ?? '–'));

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
  // Everything starts closed except the YieldBlox replay (and the Attacks group that holds it).
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({ attacks: true });
  const [openScenarios, setOpenScenarios] = useState<Record<string, boolean>>({ yieldblox: true });
  const announce = useAnnounce();
  const L = useL();
  const { lang } = useI18n();
  const turkish = lang === 'tr';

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
    announce(L('Running the stress tests', 'Stres testleri çalışıyor'));
    post<Sim>('/api/simulate', request)
      .then((s) => {
        if (!live) return;
        setSim(s);
        onResult?.(s);
        announce(L(`Stress test finished: ${SCENARIO_COUNT} scenarios`, `Stres testi bitti: ${SCENARIO_COUNT} senaryo`));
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
        <Skeleton label={L("Running the stress tests through the adapter's logic", 'Stres testleri adaptörün mantığından geçirilerek çalışıyor')} lines={4} />
      </div>
    );

  const yb = sim.scenarios.find((s) => s.id === 'yieldblox')!;
  const byId = (id: string) => yb.variants.find((v) => v.id === id)!;
  const raw = byId('yieldblox-raw');
  const typical = byId('yieldblox-aegis-typical-band');
  const wide = byId('yieldblox-aegis-wide-band');
  const rows = summarize(sim.scenarios).map((r) => (turkish ? rowInTurkish(r) : r));
  const rowOf = (id: string) => rows.find((r) => r.id === id)!;

  const toggleGroup = (g: GroupId) => setOpenGroups((o) => ({ ...o, [g]: !o[g] }));
  const toggleScenario = (id: string) => setOpenScenarios((o) => ({ ...o, [id]: !o[id] }));
  /** A click in the summary: open the group and the scenario, then scroll to it. */
  const show = (r: SummaryRow) => {
    setOpenGroups((o) => ({ ...o, [r.group]: true }));
    setOpenScenarios((o) => ({ ...o, [r.id]: true }));
    announce(L(`Opened ${r.name}`, `${r.name} açıldı`));
    setTimeout(() => {
      const el = document.getElementById(r.id === 'yieldblox' ? 'yieldblox-replay' : `scenario-${r.id}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      el?.focus({ preventScroll: true });
    }, 60);
  };

  return (
    <section>
      <div className="panel" id="stress-top">
        <h2>{L('3 · Stress test', '3 · Stres testi')}</h2>
        <p className="muted">
          {L(`${sim.portfolio.positions} synthetic positions (health factor ${sim.portfolio.minHealthFactor}–${sim.portfolio.maxHealthFactor}, ${usd(sim.portfolio.debtUsd)} borrowed) in a pool with your parameters. Every price goes through a line-for-line copy of the adapter contract, pinned to it by vectors the contract itself generates. Backstop: ${usd(sim.backstop.usd)}.`, `Senin parametrelerinle bir havuzda ${sim.portfolio.positions} sentetik pozisyon (sağlık faktörü ${sim.portfolio.minHealthFactor}–${sim.portfolio.maxHealthFactor}, ${usd(sim.portfolio.debtUsd)} borçlanılmış). Her fiyat, adaptör kontratının satır satır kopyasından geçer; kopya, kontratın kendi ürettiği vektörlerle ona bağlanmıştır. Backstop: ${usd(sim.backstop.usd)}.`)}
        </p>
        <p className="note-line">
          {L(
            `This run is for ${request.card.token.code ?? request.card.token.symbol ?? 'your token'} on ${request.card.network}, with the parameters from step 2. The ${SCENARIO_COUNT} scenarios are the same fixed set of price attacks for every token (YieldBlox is the real mainnet incident, replayed); the numbers come from your token and parameters.`,
            `Bu çalıştırma ${request.card.network} üzerindeki ${request.card.token.code ?? request.card.token.symbol ?? 'tokenin'} için, 2. adımdaki parametrelerle yapıldı. ${SCENARIO_COUNT} senaryo her token için aynı sabit fiyat saldırısı kümesidir (YieldBlox gerçek mainnet olayıdır, yeniden oynatılır); sayılar senin tokenından ve parametrelerinden gelir.`,
          )}
        </p>
        {sim.portfolioNote && <p className="muted small">{sim.portfolioNote}</p>}
        <SummaryTable rows={rows} onShow={show} />
      </div>

      {GROUPS_ORDER.map((g) => {
        const list = inGroup(rows, g.id);
        const open = openGroups[g.id] === true;
        return (
          <div className="stress-group" key={g.id}>
            <h3 className="group-head">
              <button type="button" className="group-toggle" aria-expanded={open} aria-controls={`group-${g.id}`} onClick={() => toggleGroup(g.id)}>
                <span aria-hidden="true">{open ? '▾' : '▸'}</span> {turkish ? trText(g.title) : g.title} <span className="muted small">{L(`${list.length} scenarios`, `${list.length} senaryo`)} · {turkish ? trText(g.blurb) : g.blurb}</span>
              </button>
            </h3>
            <div id={`group-${g.id}`} hidden={!open}>
              {list.map((r) => {
                const s = sim.scenarios.find((x) => x.id === r.id)!;
                if (r.id === 'yieldblox')
                  return (
                    <div className={`panel scenario ${highlightReplay ? 'demo-focus' : ''}`} id="yieldblox-replay" key={r.id} tabIndex={-1}>
                      <ScenarioHead row={r} open={openScenarios[r.id] === true} onToggle={() => toggleScenario(r.id)} title={L('YieldBlox, replayed', 'YieldBlox, yeniden oynatıldı')} />
                      <div hidden={openScenarios[r.id] !== true}>
                        <p><Plain text={yb.description} /></p>
                        <div className="tiles">
                          <div className="tile bad-edge">
                            <div className="tile-label">{L('Without the adapter', 'Adaptörsüz')}</div>
                            <div className="tile-value">{usd(Number(raw.extra?.['borrowUsd']), 2)}</div>
                            <div className="tile-sub">{L(`borrowed at a 100× source price · bad debt ${usd(raw.badDebtUsd)}`, `100× kaynak fiyatla borçlanıldı · kötü borç ${usd(raw.badDebtUsd)}`)}</div>
                          </div>
                          <div className="tile good-edge">
                            <div className="tile-label">{L('AegisFi, upper limit 50%', 'AegisFi, üst limit %50')}</div>
                            <div className="tile-value">{usd(Number(typical.extra?.['borrowUsd']), 2)}</div>
                            <div className="tile-sub"><Plain text={L('100× is above the limit: the adapter answers the last good price, here the cap, never None (D15)', '100× limitin üstünde: adaptör son iyi fiyatı, burada tavanı, yanıtlar; asla None değil (D15)')} /></div>
                          </div>
                          <div className="tile good-edge">
                            <div className="tile-label">{L('AegisFi, cap only', 'AegisFi, yalnızca tavan')}</div>
                            <div className="tile-value">{usd(Number(wide.extra?.['borrowUsd']), 2)}</div>
                            <div className="tile-sub">{L(`price clamped to the cap ${price(wide.oraclePriceUsd)} · bad debt ${usd(wide.badDebtUsd)}`, `fiyat tavana kırpıldı ${price(wide.oraclePriceUsd)} · kötü borç ${usd(wide.badDebtUsd)}`)}</div>
                          </div>
                        </div>
                        <Legend series={['aegis', 'raw']} />
                        <BarChart title={L('USDC borrowed by the attacker', 'Saldırganın borçlandığı USDC')} rows={yb.variants.map((v) => ({ label: plainText(v.label), values: { [v.oracle]: Number(v.extra?.['borrowUsd'] ?? 0) } }))} format={(x) => usd(x, 2)} />
                      </div>
                    </div>
                  );
                return <Scenario key={r.id} s={s} row={r} open={openScenarios[r.id] === true} onToggle={() => toggleScenario(r.id)} />;
              })}
            </div>
          </div>
        );
      })}

      <div className="panel row actions">
        <button type="button" className="primary" onClick={onNext}>
          {L('Next: deploy on testnet →', 'Sonraki: testnet\'e kur →')}
        </button>
      </div>
    </section>
  );
}

const LABEL_CLASS: Record<Label, string> = { Protected: 'good', 'Same by design': 'neutral', 'Known limit': 'warn', 'Model check': 'neutral' };

function LabelBadge({ row }: { row: SummaryRow }) {
  const L = useL();
  const { lang } = useI18n();
  const limit = row.limit !== null ? DICTS[lang].trust.limit_cards[row.limit] : null;
  return (
    <span className="label-cell">
      <span className={`badge ${LABEL_CLASS[row.label]}`}>{lang === 'tr' ? LABEL_TR[row.label] : row.label}</span>
      {row.label === 'Known limit' && limit && (
        <A className="limit-link" href="/#trust-limits" target="_blank" rel="noopener" title={limit.text}>
          {limit.title} <span className="sr-only">{L('(opens What AegisFi does not protect)', '(AegisFi\'nin korumadıkları bölümünü açar)')}</span>
        </A>
      )}
    </span>
  );
}

/** "Without AegisFi" is the pool with no adapter. A row compared with an earlier AegisFi version has its own column. */
function WithoutCell({ row }: { row: SummaryRow }) {
  const L = useL();
  if (row.baseline === 'before-safeguard') return <span className="muted">–</span>;
  if (row.without === null) return <span className="muted">{L('Not compared', 'Karşılaştırılmadı')}</span>;
  return <>{row.without.text}</>;
}

function EarlierCell({ row }: { row: SummaryRow }) {
  if (row.baseline !== 'before-safeguard' || row.without === null) return <span className="muted">–</span>;
  return (
    <>
      {row.without.text}
      {row.baselineNote && <span className="muted small block">{row.baselineNote}</span>}
    </>
  );
}

function SummaryTable({ rows, onShow }: { rows: SummaryRow[]; onShow: (r: SummaryRow) => void }) {
  const L = useL();
  const { lang } = useI18n();
  const turkish = lang === 'tr';
  const counts = (['Protected', 'Same by design', 'Known limit', 'Model check'] as Label[]).map((l) => [l, rows.filter((r) => r.label === l).length] as const).filter(([, c]) => c > 0);
  return (
    <div className="stress-summary">
      <p className="small muted" role="note">
        {counts.map(([l, c]) => `${c} ${(turkish ? LABEL_TR[l] : l).toLowerCase()}`).join(' · ')}. {turkish ? (<>Etiketler aşağıdaki sonuçlardan hesaplanır: AegisFi, onsuzdan iyiyse <b>Korunuyor</b>; senaryo AegisFi’nin korumadıklarına aitse <b>Bilinen sınır</b>; iki sonuç bilerek eşitse <b>Tasarım gereği aynı</b>. Senaryoyu açmak için bir satır seç.</>) : (<>Labels are computed from the results below: <b>Protected</b> when AegisFi does better than without it; <b>Known limit</b> when the scenario belongs to what AegisFi does not protect; <b>Same by design</b> when both
        results are equal on purpose. Select a row to open the scenario.</>)}
      </p>
      <div className="table-scroll">
        <table className="table summary-table">
          <thead>
            <tr>
              <th scope="col">{L('Scenario', 'Senaryo')}</th>
              <th scope="col">{L('With AegisFi', 'AegisFi ile')}</th>
              <th scope="col">{L('Without AegisFi', 'AegisFi olmadan')}</th>
              <th scope="col">{L('Earlier AegisFi version', 'AegisFi\'nin önceki sürümü')}</th>
              <th scope="col">{L('Result', 'Sonuç')}</th>
            </tr>
          </thead>
          <tbody>
            {GROUPS_ORDER.flatMap((g) => [
              <tr key={g.id} className="group-row">
                <th colSpan={5} scope="colgroup">
                  {turkish ? trText(g.title) : g.title}
                </th>
              </tr>,
              ...inGroup(rows, g.id).map((r) => (
                <tr key={r.id}>
                  <th scope="row">
                    <button type="button" className="link row-link" onClick={() => onShow(r)}>
                      {r.name}
                    </button>
                  </th>
                  <td data-label={L('With AegisFi', 'AegisFi ile')}>{r.with.text}</td>
                  <td data-label={L('Without AegisFi', 'AegisFi olmadan')}>
                    <WithoutCell row={r} />
                  </td>
                  <td data-label={L('Earlier AegisFi version', 'AegisFi\'nin önceki sürümü')} className={r.baseline === 'before-safeguard' ? undefined : 'earlier-empty'}>
                    <EarlierCell row={r} />
                  </td>
                  <td data-label={L('Result', 'Sonuç')}>
                    <LabelBadge row={r} />
                  </td>
                </tr>
              )),
            ])}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ScenarioHead({ row, open, onToggle, title }: { row: SummaryRow; open: boolean; onToggle: () => void; title: string }) {
  return (
    <div className="scenario-head">
      <button type="button" className="scenario-toggle" aria-expanded={open} onClick={onToggle}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> <span className="scenario-title"><Plain text={title} /></span>
      </button>
      <LabelBadge row={row} />
    </div>
  );
}

function Scenario({ s, row, open, onToggle }: { s: ScenarioResult; row: SummaryRow; open: boolean; onToggle: () => void }) {
  const L = useL();
  const [table, setTable] = useState(false);
  const series = (['aegis', 'aegis-d1', 'raw'] as const).filter((k) => s.variants.some((v) => seriesOf(v) === k));
  const halted = (v: VariantResult) => (v.oraclePriceUsd === null ? L('None: Blend halts', 'None: Blend durur') : undefined);
  const hasBorrow = s.variants.some((v) => v.extra?.['attackerBorrowUsd'] !== undefined);
  const hasHalt = s.variants.some((v) => v.extra?.['liquidationsStoppedSecs'] !== undefined);
  const holdSecs = Number(s.variants.find((v) => v.extra?.['holdSecs'] !== undefined)?.extra?.['holdSecs'] ?? 0);
  // Where the adapter refused the attack, the borrowing shown is the pool's own bound B_max, not an attacker's gain.
  const refused = s.variants.some((v) => typeof v.extra?.['bMaxUsd'] === 'number' && v.extra['refMove'] !== 'ok');
  const borrowTitle = refused ? L('Borrowing (USDC); where the key is refused it stays within B_max', 'Borçlanma (USDC); anahtarın reddedildiği yerde B_max içinde kalır') : L('Attacker borrows (USDC)', 'Saldırgan borçlanır (USDC)');
  const refusedNote = (v: VariantResult): string | undefined => (typeof v.extra?.['bMaxUsd'] === 'number' && v.extra['refMove'] !== 'ok' ? L(`Borrowing stays within B_max (${usd(Number(v.extra['bMaxUsd']))})`, `Borçlanma B_max içinde kalır (${usd(Number(v.extra['bMaxUsd']))})`) : undefined);
  return (
    <div className="panel scenario" id={`scenario-${s.id}`} tabIndex={-1}>
      <ScenarioHead row={row} open={open} onToggle={onToggle} title={s.title} />
      <div hidden={!open}>
        {row.label === 'Same by design' && <p className="same-by-design">{L(SAME_BY_DESIGN_SENTENCE, trText(SAME_BY_DESIGN_SENTENCE))}</p>}
        <p><Plain text={s.description} /></p>
        <div className="card-head">
          <span />
          <button type="button" className="link" onClick={() => setTable(!table)} aria-pressed={table}>
            {table ? L('Show charts', 'Grafikleri göster') : L('Show table', 'Tabloyu göster')}
          </button>
        </div>
        {!table ? (
          <>
            <Legend series={series} />
            <div className="chart-grid">
              {hasBorrow && <BarChart title={borrowTitle} rows={rowsOf(s, (v) => (v.oraclePriceUsd === null || refusedNote(v) !== undefined ? null : Number(v.extra?.['attackerBorrowUsd'] ?? 0)), (v) => refusedNote(v) ?? halted(v))} format={(x) => usd(x)} />}
              <BarChart title={L('Positions liquidated', 'Likide edilen pozisyonlar')} rows={rowsOf(s, (v) => v.liquidatedPositions)} format={(x) => num(x)} />
              <BarChart title={L('Bad debt (USD)', 'Kötü borç (USD)')} rows={rowsOf(s, (v) => v.badDebtUsd)} format={(x) => usd(x)} />
              <BarChart title={L('Backstop covers', 'Backstop karşılar')} rows={rowsOf(s, (v) => v.backstopCoverage)} format={(x) => pct(x, 0)} max={1} />
              {hasHalt && (
                <BarChart
                  title={L(`Liquidations stopped while the push is held ${duration(holdSecs)}`, `İtiş ${duration(holdSecs)} tutulurken durdurulan likidasyonlar`)}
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
                    // A cost of $0 means the model found no cost worth showing (the net push cost is clamped at zero when
                    // the pushed tokens can be sold back higher): the row is left out rather than shown as "free".
                    const cost = v.extra?.['holdCostPerHourUsd'];
                    const costText = L(holdCostText(cost), trText(holdCostText(cost)));
                    return (
                      <li key={v.id}>
                        <Plain text={v.label} />:{' '}
                        {after === null || after === undefined
                          ? L('liquidations never stop', 'likidasyonlar hiç durmaz')
                          : Number(after) > 0
                            ? L(`liquidations go on for ${duration(Number(after))}, then stop for ${duration(stopped)}`, `likidasyonlar ${duration(Number(after))} sürer, sonra ${duration(stopped)} durur`)
                            : L(`liquidations stop at once, for ${duration(stopped)}`, `likidasyonlar hemen durur, ${duration(stopped)} boyunca`)}
                        {costText}
                      </li>
                    );
                  })}
              </ul>
            )}
          </>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>{L('Case', 'Durum')}</th>
                  <th>{L('Oracle price', 'Oracle fiyatı')}</th>
                  <th>{L('Liquidated', 'Likide edilen')}</th>
                  <th>{L('Blocked', 'Engellenen')}</th>
                  <th>{L('Bad debt', 'Kötü borç')}</th>
                  <th>{L('Backstop covers', 'Backstop karşılar')}</th>
                </tr>
              </thead>
              <tbody>
                {s.variants.map((v) => (
                  <tr key={v.id}>
                    <td><Plain text={v.label} /></td>
                    <td>{v.oraclePriceUsd === null ? L('No price (halt)', 'Fiyat yok (durma)') : price(v.oraclePriceUsd)}</td>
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
          </div>
        )}
        {s.series && s.series.length > 0 && (
          <details>
            <summary>{s.id === 'stale-oracle' ? L('Hour by hour', 'Saat saat') : L('Step by step', 'Adım adım')}</summary>
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    {Object.keys(s.series[0]!).map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {s.series.map((r, i) => (
                    <tr key={i}>
                      {Object.keys(s.series![0]!).map((k) => (
                        <td key={k}>{cell((r as Record<string, unknown>)[k], L('None (halt)', 'None (durma)'))}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
        <details>
          <summary>{L('Assumptions', 'Varsayımlar')}</summary>
          <ul className="small">
            {s.assumptions.map((a) => (
              <li key={a}>
                <Plain text={a} />
              </li>
            ))}
          </ul>
        </details>
      </div>
    </div>
  );
}

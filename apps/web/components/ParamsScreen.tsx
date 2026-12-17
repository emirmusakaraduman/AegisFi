'use client';
import { useEffect, useRef, useState } from 'react';
import type { RiskCard } from '@aegisfi/analyzer';
import type { RiskReport } from '@aegisfi/risk-engine';
import type { Applied, EDIT_KEYS } from '../lib/server/params.ts';
import { useL } from '../lib/i18n.tsx';
import { errorText, post } from './api.ts';
import { bpsText, costRatio, duration, num, pct, price, usd } from './format.ts';
import { Gl, Plain } from './Plain.tsx';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';

export type EditKey = (typeof EDIT_KEYS)[number];
export type EditStrings = Partial<Record<EditKey, string>>;
export interface Assumptions {
  liquidationDays: number;
  targetPoolSizeUsd: number;
  /** Issuer NAV in USD (the adapter's ref_price); null = not given. */
  referenceNavUsd: number | null;
  /** USD value of the pool's backstop; null = not given. */
  backstopUsd: number | null;
}
export interface Request {
  card: RiskCard;
  liquidationDays: number;
  targetPoolSizeUsd: number;
  referenceNavUsd: number | null;
  backstopUsd: number | null;
  usesAegisAdapter: boolean;
  /** null = not declared (the box was left unchecked). */
  liquidatorAuthorizationPlanned: boolean | null;
  edits: EditStrings;
}

export interface Row {
  key: EditKey;
  label: string;
  unit: string;
  recommended: (r: NonNullable<RiskReport['recommendations']>, report: RiskReport) => number;
  rationale: (r: NonNullable<RiskReport['recommendations']>) => string;
  step: string;
}

export const GROUPS: { title: string; note: string; rows: Row[] }[] = [
  {
    title: 'RWA reserve (Blend)',
    note: 'The collateral. l_factor stays 0: the RWA cannot be borrowed, and Blend never lets it go back to 0 later.',
    rows: [
      { key: 'cFactor', label: 'c_factor', unit: 'ratio', step: '0.01', recommended: (r) => r.rwaReserve.c_factor.value, rationale: (r) => r.rwaReserve.c_factor.rationale },
      { key: 'supplyCapTokens', label: 'supply_cap', unit: 'tokens', step: '1000', recommended: (r) => r.rwaReserve.supply_cap.value, rationale: (r) => r.rwaReserve.supply_cap.rationale },
    ],
  },
  {
    title: 'USDC reserve (Blend)',
    note: 'The borrowed asset. max_util caps how much of the pool can be lent out, so it also caps an oracle attack.',
    rows: [
      { key: 'util', label: 'util (target)', unit: 'ratio', step: '0.05', recommended: (r) => r.debtReserve.util.value, rationale: (r) => r.debtReserve.util.rationale },
      { key: 'maxUtil', label: 'max_util', unit: 'ratio', step: '0.05', recommended: (r) => r.debtReserve.max_util.value, rationale: (r) => r.debtReserve.max_util.rationale },
    ],
  },
  {
    title: 'Pool',
    note: '',
    rows: [{ key: 'minCollateralUsd', label: 'min_collateral', unit: 'USD', step: '10', recommended: (r) => r.pool.min_collateral.value, rationale: (r) => r.pool.min_collateral.rationale }],
  },
  {
    title: 'AegisFi adapter',
    note: 'Set on chain by the adapter admin (a 2-of-3 multisig), not by the pool deployment; changes to a configured asset wait out a 7-day timelock. The stress test uses what you enter here.',
    rows: [
      { key: 'capBps', label: 'cap', unit: 'bps', step: '50', recommended: (r) => r.adapter.rwa.cap_bps.value, rationale: (r) => r.adapter.rwa.cap_bps.rationale },
      { key: 'hardBandBps', label: 'hard band (last good price above it)', unit: 'bps', step: '100', recommended: (r) => r.adapter.rwa.hard_band_bps.value, rationale: (r) => r.adapter.rwa.hard_band_bps.rationale },
      { key: 'lowBandBps', label: 'low band (alert line; drops pass at once)', unit: 'bps', step: '100', recommended: (r) => r.adapter.rwa.low_band_bps.value, rationale: (r) => r.adapter.rwa.low_band_bps.rationale },
      { key: 'windowSecs', label: 'confirmation window', unit: 's', step: '300', recommended: (r) => r.adapter.rwa.window_secs.value, rationale: (r) => r.adapter.rwa.window_secs.rationale },
      { key: 'maxAgeSecs', label: 'max price age', unit: 's', step: '60', recommended: (r) => r.adapter.rwa.max_age_secs.value, rationale: (r) => r.adapter.rwa.max_age_secs.rationale },
      { key: 'maxRefStepBps', label: 'max upward ref_price step (per interval)', unit: 'bps', step: '25', recommended: (r) => r.adapter.rwa.max_ref_step_bps.value, rationale: (r) => r.adapter.rwa.max_ref_step_bps.rationale },
    ],
  },
];

/** Turkish group titles and notes, by the English title. */
export const GROUP_TR: Record<string, { title: string; note: string }> = {
  'RWA reserve (Blend)': { title: 'RWA rezervi (Blend)', note: 'Teminat. l_factor 0 kalır: RWA borç alınamaz ve Blend sonradan 0\'a dönmesine izin vermez.' },
  'USDC reserve (Blend)': { title: 'USDC rezervi (Blend)', note: 'Borç alınan varlık. max_util havuzun ne kadarının borç verilebileceğini sınırlar, böylece bir oracle saldırısını da sınırlar.' },
  Pool: { title: 'Havuz', note: '' },
  'AegisFi adapter': { title: 'AegisFi adaptörü', note: 'Zincirde adaptör admini (2/3 multisig) tarafından ayarlanır, havuz kurulumuyla değil; ayarlı bir varlıktaki değişiklikler 7 günlük zaman kilidini bekler. Stres testi burada girdiğin değerleri kullanır.' },
};

/** Turkish row labels where the English one is a phrase (parameter names like c_factor stay as they are). */
const ROW_LABEL_TR: Partial<Record<EditKey, string>> = {
  util: 'util (hedef)',
  hardBandBps: 'sert bant (üstünde son iyi fiyat)',
  lowBandBps: 'alt bant (uyarı çizgisi; düşüşler hemen geçer)',
  windowSecs: 'onay penceresi',
  maxAgeSecs: 'en yüksek fiyat yaşı',
  maxRefStepBps: 'ref_price için en yüksek yukarı adım (aralık başına)',
};
const UNIT_TR: Record<string, string> = { ratio: 'oran', tokens: 'token' };

/**
 * A parameter value with its unit: bps as a percentage (cap +2%, low band −10%), seconds as a duration
 * (3600 → 1 h). Other units keep the number. The raw value stays in the tooltip (`rawText`).
 */
export function rowValue(row: Row, value: number): string {
  if (!Number.isFinite(value)) return '–';
  if (row.unit === 'bps') return bpsText(value, row.key === 'lowBandBps' ? '−' : row.key === 'maxRefStepBps' ? '' : '+');
  if (row.unit === 's') return duration(value);
  return num(value, row.unit === 'ratio' ? 2 : 0);
}
export const rawText = (row: Row, value: number): string => `${num(value, row.unit === 'ratio' ? 2 : 0)} ${row.unit}`;

/** A row's label in the chosen language. */
export const rowLabel = (row: Row, tr: boolean): string => (tr ? (ROW_LABEL_TR[row.key] ?? row.label) : row.label);

function hoursAgo(secs: number, tr: boolean): string {
  return secs < 3600 ? `${Math.max(1, Math.round(secs / 60))} ${tr ? 'dk' : 'min'}` : `${(secs / 3600).toFixed(1)} ${tr ? 'sa' : 'h'}`;
}

export function ParamsScreen(props: {
  request: Request;
  assumptions: Assumptions;
  setAssumptions: (a: Assumptions) => void;
  report: RiskReport | null;
  setReport: (r: RiskReport | null) => void;
  edits: EditStrings;
  setEdits: (e: EditStrings) => void;
  setValid: (ok: boolean) => void;
  onNext: () => void;
  /** The server-checked parameters (with the user's edits), for the summary and the report. */
  onApplied?: (a: Applied | null) => void;
}) {
  const { request, assumptions, setAssumptions, report, setReport, edits, setEdits, setValid, onNext, onApplied } = props;
  const announce = useAnnounce();
  const L = useL();
  const tr = L('en', 'tr') === 'tr';
  const [applied, setApplied] = useState<Applied | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(assumptions);
  const seq = useRef(0);
  // An independent NAV (RedStone, mainnet) offered for the NAV field. It only fills the draft; nothing is applied until Recompute.
  const [navHint, setNavHint] = useState<{ source: string; valueUsd: number; ageSecs: number; old: boolean } | null>(null);
  const contractId = request.card.token.contractId;
  useEffect(() => {
    if (!contractId) return;
    let live = true;
    post<{ suggestion: { source: string; valueUsd: number; ageSecs: number; old: boolean } | null }>('/api/nav-suggest', { contractId })
      .then((r) => {
        if (!live || !r.suggestion) return;
        setNavHint(r.suggestion);
        setDraft((d) => (d.referenceNavUsd === null && !r.suggestion!.old ? { ...d, referenceNavUsd: Number(r.suggestion!.valueUsd.toFixed(6)) } : d));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [contractId]);

  // The recommendation (no edits) for the "recommended" column.
  useEffect(() => {
    let live = true;
    setBusy(true);
    post<RiskReport>('/api/recommend', { ...request, edits: {} })
      .then((r) => live && setReport(r))
      .catch((e) => live && setError(errorText(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.card, request.liquidationDays, request.targetPoolSizeUsd, request.referenceNavUsd, request.backstopUsd]);

  // Edits applied and validated on the server (same checks as the contracts), debounced.
  useEffect(() => {
    // Anything shown or allowed so far belongs to the old verdict or the old edits.
    const n = ++seq.current;
    setApplied(null);
    onApplied?.(null);
    setValid(false);
    if (!report || report.verdict.status !== 'RECOMMENDED') return;
    const t = setTimeout(() => {
      post<Applied>('/api/params', request)
        .then((a) => {
          if (n !== seq.current) return;
          setApplied(a);
          onApplied?.(a);
          announce(a.errors.length ? L('The parameters have errors', 'Parametrelerde hata var') : L(`Parameters checked: B_max ${usd(a.derived.maxBorrowUsd)}`, `Parametreler kontrol edildi: B_max ${usd(a.derived.maxBorrowUsd)}`));
          setError(null);
          setValid(a.errors.length === 0);
        })
        .catch((e) => {
          if (n !== seq.current) return;
          setError(errorText(e));
          setValid(false);
        });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, JSON.stringify(request.edits)]);

  const rec = report?.recommendations ?? null;
  // Which answers the engine is waiting for (its reason codes), so the screen can point at the field.
  const waiting = report?.verdict.status === 'NEEDS_INPUT' ? report.verdict.reasons : [];
  const needs = {
    nav: waiting.some((r) => /^(REFERENCE_NAV_REQUIRED|NO_PRICE_SOURCE_OR_NAV)\b|--reference-nav/.test(r)),
    backstop: waiting.some((r) => /^BACKSTOP\b/.test(r)),
  };
  // Next needs a recommendation and edits the server accepted for it.
  const paramsOk = report?.verdict.status === 'RECOMMENDED' && applied !== null && applied.errors.length === 0;
  const ok = paramsOk;

  return (
    <section>
      <div className="panel">
        <h2>{L('2 · Parameters', '2 · Parametreler')}</h2>
        <p className="muted">{L('The risk engine turns the card into Blend and adapter parameters, each with its reason. Change any value; it is re-checked with the same rules the contracts enforce.', 'Risk motoru kartı, her biri gerekçeli Blend ve adaptör parametrelerine çevirir. Herhangi bir değeri değiştir; kontratların uyguladığı kurallarla yeniden denetlenir.')}</p>
        <form
          className="form-grid"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && JSON.stringify(draft) !== JSON.stringify(assumptions)) setAssumptions(draft);
          }}
        >
          <label>
            {L('Liquidation time (days)', 'Likidasyon süresi (gün)')}
            <input type="number" min="0.05" max="30" step="0.5" value={draft.liquidationDays} onChange={(e) => setDraft({ ...draft, liquidationDays: Number(e.target.value) })} />
          </label>
          <label>
            {L('Pool size (USDC lenders supply)', 'Havuz büyüklüğü (borç verenlerin arz ettiği USDC)')}
            <input type="number" min="1000" step="100000" value={draft.targetPoolSizeUsd} onChange={(e) => setDraft({ ...draft, targetPoolSizeUsd: Number(e.target.value) })} />
          </label>
          <label>
            {L('Issuer NAV (USD), becomes ref_price', 'İhraççı NAV\'ı (USD), ref_price olur')}
            <input
              id="in-nav"
              aria-invalid={needs.nav && draft.referenceNavUsd === null ? true : undefined}
              type="number"
              min="0"
              step="0.01"
              placeholder={L('from the issuer', 'ihraççıdan')}
              value={draft.referenceNavUsd ?? ''}
              onChange={(e) => setDraft({ ...draft, referenceNavUsd: e.target.value === '' ? null : Number(e.target.value) })}
            />
            {navHint && (
              <span className="small muted">
                {L(`Suggested by ${navHint.source}: ${navHint.valueUsd.toFixed(4)} USD, ${hoursAgo(navHint.ageSecs, false)} old.${navHint.old ? ' Older than 24 h: check it with the issuer.' : ''} Check it, then press Recompute.`, `${navHint.source} önerisi: ${navHint.valueUsd.toFixed(4)} USD, ${hoursAgo(navHint.ageSecs, true)} önce.${navHint.old ? ' 24 saatten eski: ihraççıdan doğrula.' : ''} Kontrol et, sonra Recompute'a bas.`)}{' '}
                {draft.referenceNavUsd !== navHint.valueUsd && (
                  <button type="button" className="link" onClick={() => setDraft({ ...draft, referenceNavUsd: Number(navHint.valueUsd.toFixed(6)) })}>
                    {L('Use it', 'Kullan')}
                  </button>
                )}
              </span>
            )}
          </label>
          <label>
            {L('Pool backstop (USD)', 'Havuz backstop\'u (USD)')}
            <input
              id="in-backstop"
              aria-invalid={needs.backstop && draft.backstopUsd === null ? true : undefined}
              type="number"
              min="0"
              step="10000"
              placeholder={L('covers a freeze or clawback', 'dondurma ya da geri almayı karşılar')}
              value={draft.backstopUsd ?? ''}
              onChange={(e) => setDraft({ ...draft, backstopUsd: e.target.value === '' ? null : Number(e.target.value) })}
            />
          </label>
          <div className="align-end">
            <button type="submit" disabled={busy || JSON.stringify(draft) === JSON.stringify(assumptions)}>
              {L('Recompute', 'Yeniden hesapla')}
            </button>
          </div>
        </form>
        {(needs.nav || needs.backstop) && (
          <div className="missing-inputs" role="status">
            <b>{L('The recommendation is waiting for you', 'Öneri senden bir şey bekliyor')}</b>
            <ul>
              {needs.nav && (
                <li>
                  {L(`Enter the issuer's NAV${request.card.sep1?.homeDomain ? ` (published by ${request.card.sep1.homeDomain})` : ''}. It becomes the reference price, so it is never taken from the market.`, `İhraççının NAV'ını gir${request.card.sep1?.homeDomain ? ` (${request.card.sep1.homeDomain} yayımlar)` : ''}. Referans fiyat olur, bu yüzden asla piyasadan alınmaz.`)}{' '}
                  <button type="button" className="link" onClick={() => document.getElementById('in-nav')?.focus()}>
                    {L('Go to the NAV field', 'NAV alanına git')}
                  </button>
                </li>
              )}
              {needs.backstop && (
                <li>
                  {L('Enter the pool backstop in USD. The issuer can freeze or claw back, so the supply cap is sized to it. Use 0 if there is none.', 'Havuz backstop\'unu USD olarak gir. İhraççı dondurabilir ya da geri alabilir, bu yüzden supply cap ona göre ayarlanır. Yoksa 0 gir.')}{' '}
                  <button type="button" className="link" onClick={() => document.getElementById('in-backstop')?.focus()}>
                    {L('Go to the backstop field', 'Backstop alanına git')}
                  </button>
                </li>
              )}
            </ul>
            <p className="muted small">{L('Then press Recompute (or Enter in the field).', 'Sonra Yeniden hesapla\'ya bas (ya da alanda Enter).')}</p>
          </div>
        )}
        {error && <ErrorState error={error} onRetry={() => setAssumptions({ ...assumptions })} retryLabel={L('Recompute', 'Yeniden hesapla')} />}
        {busy && !report && <Skeleton label={L('Computing the recommendation', 'Öneri hesaplanıyor')} lines={3} />}
        {busy && report && <p className="muted" role="status">{L('Computing the recommendation…', 'Öneri hesaplanıyor…')}</p>}
        {report && (
          <div className={`verdict ${report.verdict.status === 'RECOMMENDED' ? 'good' : 'bad'}`}>
            <b>{report.verdict.status.replaceAll('_', ' ')}</b> · <Plain text={report.verdict.summary} />
            {report.verdict.status !== 'RECOMMENDED' && (
              <ul>
                {report.verdict.reasons.map((r) => (
                  <li key={r}>
                    <Plain text={r} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {report?.verdict.status === 'RECOMMENDED' && report.findings.some((f) => f.source === 'engine' && f.severity === 'warning') && (
          <>
            <h3>{L('Risk engine warnings', 'Risk motoru uyarıları')}</h3>
            <ul className="findings">
              {report.findings
                .filter((f) => f.source === 'engine' && f.severity === 'warning')
                .map((f, i) => (
                  <li key={`${f.code}-${i}`} className="warning">
                    <b>{f.code.replaceAll('_', ' ').toLowerCase()}</b> · <Plain text={f.message} />
                  </li>
                ))}
            </ul>
          </>
        )}
      </div>

      {rec && report && (
        <div className="panel">
          {GROUPS.map((g) => (
            <div key={g.title} className="param-group">
              <h3>{tr ? (GROUP_TR[g.title]?.title ?? g.title) : g.title}</h3>
              {g.note && <p className="muted small">{tr ? (GROUP_TR[g.title]?.note ?? g.note) : g.note}</p>}
              <table className="table params">
                <thead>
                  <tr>
                    <th>{L('Parameter', 'Parametre')}</th>
                    <th>{L('Recommended', 'Önerilen')}</th>
                    <th>{L('Your value', 'Senin değerin')}</th>
                    <th>{L('Why', 'Neden')}</th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((row) => {
                    const r = row.recommended(rec, report);
                    const v = edits[row.key];
                    const changed = applied?.changed.includes(row.key) ?? false;
                    return (
                      <tr key={row.key} className={changed ? 'changed' : ''}>
                        <td>
                          <b><Gl k={row.label}>{rowLabel(row, tr)}</Gl></b>
                          <div className="muted small">{tr ? (UNIT_TR[row.unit] ?? row.unit) : row.unit}</div>
                        </td>
                        <td className="mono" title={rawText(row, r)}>{rowValue(row, r)}</td>
                        <td>
                          <input
                            aria-label={rowLabel(row, tr)}
                            type="number"
                            step={row.step}
                            placeholder={String(r)}
                            value={v ?? ''}
                            onChange={(e) => setEdits({ ...edits, [row.key]: e.target.value })}
                          />
                          {v !== undefined && v !== '' && Number.isFinite(Number(v)) && (row.unit === 'bps' || row.unit === 's') && (
                            <div className="muted small mono" title={rawText(row, Number(v))}>= {rowValue(row, Number(v))}</div>
                          )}
                        </td>
                        <td>
                          <details>
                            <summary>{L('Reason', 'Gerekçe')}</summary>
                            <p className="small">
                              <Plain text={row.rationale(rec)} />
                            </p>
                          </details>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ))}
          <div className="row">
            <button type="button" onClick={() => setEdits({})} disabled={Object.values(edits).every((v) => !v)}>
              {L('Reset to recommended', 'Önerilene sıfırla')}
            </button>
          </div>
        </div>
      )}

      {applied && (
        <div className="panel">
          <h3>{L('What these parameters guarantee', 'Bu parametrelerin garanti ettiği')}</h3>
          <div className="tiles">
            <div className="tile">
              <div className="tile-label">{L('Reference price', 'Referans fiyat')}</div>
              <div className="tile-value">{price(applied.derived.refPriceUsd)}</div>
            </div>
            <div className="tile">
              <div className="tile-label">{L('Cap price (prices above are clamped)', 'Tavan fiyat (üstündeki fiyatlar kırpılır)')}</div>
              <div className="tile-value">{price(applied.derived.capPriceUsd)}</div>
            </div>
            <div className="tile">
              <div className="tile-label">{L('Upper band (above: last good price, else the cap; never halts)', 'Üst bant (üstünde: son iyi fiyat, yoksa tavan; asla durmaz)')}</div>
              <div className="tile-value">{price(applied.derived.hardBandPriceUsd)}</div>
            </div>
            <div className="tile">
              <div className="tile-label">{L('Lower alert line (below: passes at once, monitor alerted)', 'Alt uyarı çizgisi (altında: hemen geçer, monitör uyarılır)')}</div>
              <div className="tile-value">{applied.derived.lowBandPriceUsd === null ? L('off', 'kapalı') : price(applied.derived.lowBandPriceUsd)}</div>
            </div>
            <div className="tile tile-feature">
              <div className="tile-label"><Gl k="B_max" />: {L('the most anyone can borrow against this token', 'bu token karşılığında herkesin alabileceği en yüksek borç')}</div>
              <div className="tile-value">{usd(applied.derived.maxBorrowUsd)}</div>
              <div className="tile-sub">supply_cap × {L('cap price', 'tavan fiyat')} × c_factor · {L(`${pct(applied.derived.maxBorrowShareOfPool)} of the pool`, `havuzun ${pct(applied.derived.maxBorrowShareOfPool)}'i`)}</div>
            </div>
          </div>
          {report?.analysis && <AttackEconomics m={report.analysis.manipulation} />}
          {applied.errors.length > 0 && (
            <ul className="findings" role="alert">
              {applied.errors.map((e) => (
                <li key={e} className="critical">
                  {e}
                </li>
              ))}
            </ul>
          )}
          {applied.warnings.length > 0 && (
            <ul className="findings">
              {applied.warnings.map((w) => (
                <li key={w} className="warning">
                  <Plain text={w} />
                </li>
              ))}
            </ul>
          )}
          <div className="row actions">
            <button type="button" className="primary" disabled={!ok} onClick={onNext}>
              {L('Next: stress test →', 'Sonraki: stres testi →')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * What a price attack costs against what it can take, at the recommended
 * parameters (the risk report; edits on this screen are not re-costed).
 */
function AttackEconomics({ m }: { m: NonNullable<RiskReport['analysis']>['manipulation'] }) {
  const L = useL();
  const capCost = Math.max(0, m.toCap.cheapest?.netUsd ?? 0);
  const worstRaw = m.withoutAdapter[m.withoutAdapter.length - 1];
  const rawCost = Math.max(0, worstRaw?.cheapest?.netUsd ?? 0);
  const down = m.downwardRule.worst;
  return (
    <>
      <h3>{L('Attack cost vs. what it can take', 'Saldırı maliyeti ve alabileceği')}</h3>
      <p className="muted small">
        {L(`At the recommended parameters, through the cheapest measured venue. The rule asks the cost to be at least ${m.toCap.k} × the gain. A ratio below ×${m.toCap.k} means the attack pays.`, `Önerilen parametrelerde, ölçülen en ucuz mekân üzerinden. Kural, maliyetin kazancın en az ${m.toCap.k} katı olmasını ister. ×${m.toCap.k} altındaki oran saldırının kâr ettiği anlamına gelir.`)}
      </p>
      <div className="tiles">
        <div className={`tile ${m.toCap.ruleHolds ? 'good-edge' : 'bad-edge'}`}>
          <div className="tile-label">{L('Push the price to the cap (with AegisFi)', 'Fiyatı tavana it (AegisFi ile)')}</div>
          <div className="tile-value">{costRatio(capCost, m.toCap.gainUsd)}</div>
          <div className="tile-sub">
            {L(`costs ${usd(capCost)}, gains ${usd(m.toCap.gainUsd)}`, `maliyet ${usd(capCost)}, kazanç ${usd(m.toCap.gainUsd)}`)}
            {m.toCap.gainUsd === 0 ? L(': borrowing at the cap is worth less than the collateral', ': tavandan borçlanmak teminattan daha az değerli') : ''}
          </div>
        </div>
        {worstRaw && (
          <div className={`tile ${worstRaw.ruleHolds ? 'good-edge' : 'bad-edge'}`}>
            <div className="tile-label">{L(`Push the price ${worstRaw.multiple}× (no adapter)`, `Fiyatı ${worstRaw.multiple}× it (adaptörsüz)`)}</div>
            <div className="tile-value">{costRatio(rawCost, worstRaw.gainUsd)}</div>
            <div className="tile-sub">
              {L(`costs ${usd(rawCost)}, gains ${usd(worstRaw.gainUsd)} of ${usd(worstRaw.maxBorrowUsd)} borrowed`, `maliyet ${usd(rawCost)}, ${usd(worstRaw.maxBorrowUsd)} borçtan kazanç ${usd(worstRaw.gainUsd)}`)}
            </div>
          </div>
        )}
        {down && (
          <div className={`tile ${m.downwardRule.ruleHolds ? 'good-edge' : 'bad-edge'}`}>
            <div className="tile-label">{L(`Push the price down ${num(down.movePct)}% for one record`, `Fiyatı bir kayıt boyunca %${num(down.movePct)} aşağı it`)} <Plain text="(D12)" /></div>
            <div className="tile-value">{costRatio(down.costUsd, down.gainUsd)}</div>
            <div className="tile-sub">
              {L(`costs ${usd(down.costUsd)}, takes up to ${usd(down.gainUsd)} from borrowers it pushes under · drops pass at once`, `maliyet ${usd(down.costUsd)}, altına ittiği borçlulardan en çok ${usd(down.gainUsd)} alır · düşüşler hemen geçer`)} <Plain text="(D14)" />
            </div>
          </div>
        )}
      </div>
    </>
  );
}


'use client';
import { useEffect, useState } from 'react';
import type { PoolScanReport, ReserveScan } from '@aegisfi/risk-engine';
import { useL } from '../lib/i18n.tsx';
import { errorText, get, post } from './api.ts';
import { num, price, short, usd } from './format.ts';
import { PoolList } from './PoolList.tsx';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { A } from './A.tsx';

interface ScanForm {
  network: 'mainnet' | 'testnet';
  pool: string;
  oracleKind: string;
  markets: boolean;
}

const GRADE_CLASS: Record<string, string> = { A: 'good', B: 'good', C: 'warn', D: 'bad', F: 'bad' };
const GRADE_TEXT: Record<string, string> = {
  A: 'nothing found',
  B: 'notes only',
  C: 'warnings',
  D: 'high risk',
  F: 'critical',
};
const GRADE_TEXT_TR: Record<string, string> = {
  A: 'bulgu yok',
  B: 'yalnızca notlar',
  C: 'uyarılar',
  D: 'yüksek risk',
  F: 'kritik',
};

/** Shown next to every A–F grade: what the letter is, and where it comes from. */
export function GradeNote() {
  const L = useL();
  return (
    <p className="grade-note">
      {L('Automated estimate from on-chain data. Not investment advice.', 'Zincir üstü verilerden otomatik tahmin. Yatırım tavsiyesi değildir.')}{' '}
      <A href="/methodology" target="_blank" rel="noopener">{L('How the grade is computed', 'Not nasıl hesaplanır')}</A>
    </p>
  );
}

/** The same note as a compact ⓘ with a tooltip, for tight spots such as the service cards. */
export function GradeInfo() {
  const L = useL();
  return (
    <span className="grade-info">
      <button type="button" className="grade-info-btn" aria-label={L('About the grade', 'Not hakkında')} aria-describedby="grade-info-tip">
        i
      </button>
      <span role="tooltip" id="grade-info-tip" className="grade-info-tip">
        {L('Automated estimate from on-chain data. Not investment advice.', 'Zincir üstü verilerden otomatik tahmin. Yatırım tavsiyesi değildir.')}{' '}
        <A href="/methodology" target="_blank" rel="noopener">{L('How the grade is computed', 'Not nasıl hesaplanır')}</A>
      </span>
    </span>
  );
}

/** `XLM`, the asset code, or a short contract id (mirrors risk-engine `shortLabel`). */
const label = (r: ReserveScan) => (r.name === 'native' ? 'XLM' : r.name?.includes(':') ? r.name.split(':')[0] : short(r.asset));

/**
 * Pool scan: a read-only safety score for an existing Blend v2 pool. It asks
 * the YieldBlox question for every collateral reserve: if its oracle price
 * were pushed k×, how much could be borrowed, and what would the push cost?
 */
export interface ScanPrefill {
  network: 'mainnet' | 'testnet';
  pool: string;
  /** Changes each time the setup asks for a scan, so asking twice for the same pool still fills the form. */
  nonce: number;
}

export function ScanScreen({ pool: selected = '', onPool, onProtect, prefill = null }: { pool?: string; onPool?: (pool: string) => void; onProtect?: (asset: string, network: 'mainnet' | 'testnet') => void; prefill?: ScanPrefill | null } = {}) {
  const announce = useAnnounce();
  const L = useL();
  const [form, setForm] = useState<ScanForm>({ network: 'mainnet', pool: 'YieldBloxV2', oracleKind: '', markets: true });
  const [pools, setPools] = useState<{ name: string; id: string }[]>([]);
  const [reports, setReports] = useState<PoolScanReport[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<{ pools: { name: string; id: string }[] }>('/api/scan-pool')
      .then((r) => setPools(r.pools))
      .catch(() => setPools([]));
  }, []);

  const run = async (fn: () => Promise<PoolScanReport[]>) => {
    setBusy(true);
    setError(null);
    announce(L('Scanning the pool', 'Havuz taranıyor'));
    try {
      const r = await fn();
      setReports(r);
      announce(L(`Scan finished: ${r.map((x) => `${x.label ?? 'pool'} grade ${x.grade}`).join(', ')}`, `Tarama bitti: ${r.map((x) => `${x.label ?? 'havuz'} notu ${x.grade}`).join(', ')}`));
    } catch (e) {
      setError(errorText(e));
      announce(L('The scan failed', 'Tarama başarısız oldu'));
    } finally {
      setBusy(false);
    }
  };

  // The setup finished a pool and asks for its scan: fill the form, the person presses Scan.
  useEffect(() => {
    if (!prefill) return;
    setForm((f) => ({ ...f, network: prefill.network, pool: prefill.pool, markets: false }));
    setReports([]);
    setError(null);
    announce(L('The new pool is filled in: press Scan pool', 'Yeni havuz dolduruldu: Havuzu tara\'ya bas'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.nonce]);

  // A pool picked in the list: show its saved scan at once (the full scan takes minutes), fresh scan on request.
  useEffect(() => {
    if (!selected) return;
    setForm((f) => ({ ...f, network: 'mainnet', pool: selected }));
    let live = true;
    setBusy(true);
    setError(null);
    get<{ reports: PoolScanReport[] }>('/api/scan-pool?example=1')
      .then((r) => {
        if (!live) return;
        const hit = r.reports.filter((x) => x.label === selected || x.pool === selected);
        setReports(hit);
        if (hit.length === 0) setError(L(`No saved scan for ${selected}: press Scan pool for a fresh one.`, `${selected} için kayıtlı tarama yok: yeni bir tarama için Havuzu tara'ya bas.`));
        else announce(L(`Saved scan of ${selected} opened: grade ${hit[0]!.grade}`, `${selected} kayıtlı taraması açıldı: not ${hit[0]!.grade}`));
      })
      .catch((e) => live && setError(errorText(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  return (
    <section>
      <PoolList selected={selected} onOpen={(p) => onPool?.(p)} />
      <div className="panel">
        <h2>{L('Scan one pool', 'Bir havuzu tara')}</h2>
        <p className="muted">
          {L("Reads a Blend v2 pool already on chain, its oracle prices and its backstop, and asks for every collateral asset: if its oracle price were pushed k×, how much could be borrowed, and what would the push cost on the cheapest Stellar market? It only reads; nothing is signed.", "Zincirde var olan bir Blend v2 havuzunu, oracle fiyatlarını ve backstop'unu okur ve her teminat varlığı için sorar: oracle fiyatı k× itilseydi ne kadar borçlanılabilirdi ve itişin en ucuz Stellar piyasasındaki maliyeti ne olurdu? Yalnızca okur; hiçbir şey imzalanmaz.")}
        </p>
        <p className="muted">
          {L('Weekly results for the known mainnet pools', 'Bilinen mainnet havuzlarının haftalık sonuçları')}: <A href="/pools">{L('Blend pool safety table', 'Blend havuz güvenlik tablosu')}</A>.
        </p>
        <div className="form-grid">
          <label>
            {L('Network', 'Ağ')}
            <select
              value={form.network}
              onChange={(e) => setForm({ ...form, network: e.target.value as ScanForm['network'], pool: e.target.value === 'mainnet' ? 'YieldBloxV2' : '' })}
            >
              <option value="mainnet">{L('Mainnet (read only)', 'Mainnet (salt okunur)')}</option>
              <option value="testnet">Testnet</option>
            </select>
          </label>
          <label className="wide">
            {L('Pool (contract C… or a name)', 'Havuz (kontrat C… ya da bir ad)')}
            <input value={form.pool} onChange={(e) => setForm({ ...form, pool: e.target.value })} spellCheck={false} />
          </label>
          <label>
            {L('Oracle is made from', 'Oracle şundan üretilir')}
            <select value={form.oracleKind} onChange={(e) => setForm({ ...form, oracleKind: e.target.value })}>
              <option value="">{L('read it from the chain (recommended)', 'zincirden oku (önerilir)')}</option>
              <option value="dex">{L('Stellar DEX trades', 'Stellar DEX işlemleri')}</option>
              <option value="aggregated">{L('off-chain venues (aggregated)', 'zincir dışı mekânlar (toplulaştırılmış)')}</option>
              <option value="admin">{L('an admin key', 'bir admin anahtarı')}</option>
            </select>
          </label>
        </div>
        <div className="checks">
          <label className="check">
            <input type="checkbox" checked={form.markets} onChange={(e) => setForm({ ...form, markets: e.target.checked })} />
            {L('Analyze collateral markets for manipulation costs (slower: about a minute per asset)', 'Teminat piyasalarını manipülasyon maliyeti için analiz et (daha yavaş: varlık başına yaklaşık bir dakika)')}
          </label>
        </div>
        {form.network === 'mainnet' && pools.length > 0 && (
          <div className="row">
            {pools.map((p) => (
              <button type="button" key={p.name} className="chip" onClick={() => setForm({ ...form, pool: p.name })} title={p.id}>
                {p.name}
              </button>
            ))}
          </div>
        )}
        <div className="row actions">
          <button type="button"
            className="primary"
            disabled={busy || form.pool.trim() === ''}
            onClick={() => run(async () => [await post<PoolScanReport>('/api/scan-pool', { ...form, oracleKind: form.oracleKind || null })])}
          >
            {busy ? L('Scanning…', 'Taranıyor…') : L('Scan pool', 'Havuzu tara')}
          </button>
          <button type="button"
            disabled={busy}
            onClick={() => run(async () => (await get<{ reports: PoolScanReport[] }>('/api/scan-pool?example=1')).reports)}
            title="packages/risk-engine/examples/blend-mainnet-scan.json"
          >
            {L('Use the saved mainnet scan (offline)', 'Kayıtlı mainnet taramasını kullan (çevrimdışı)')}
          </button>
        </div>
        {busy && form.markets && <p className="muted small">{L('Each collateral market is analyzed in turn; this can take a few minutes.', 'Her teminat piyasası sırayla analiz edilir; bu birkaç dakika sürebilir.')}</p>}
        {error && <ErrorState error={error} />}
      </div>
      {busy && reports.length === 0 && <div className="panel"><Skeleton label={L('Scanning the pool', 'Havuz taranıyor')} lines={4} /></div>}
      {reports.map((r) => (
        <ScanReportView key={`${r.pool}-${r.generatedAt}`} report={r} {...(onProtect ? { onProtect } : {})} />
      ))}
    </section>
  );
}

function ScanReportView({ report: r, onProtect }: { report: PoolScanReport; onProtect?: (asset: string, network: 'mainnet' | 'testnet') => void }) {
  const L = useL();
  const collateral = r.reserves.filter((x) => x.isCollateral);
  // The token the setup tab can analyze: `CODE:ISSUER` when the scan knows it, else the contract id.
  // XLM and USD-pegged stablecoins are not what the guarded pool is for, so they are not offered.
  const protectable = collateral.filter((x) => x.name !== 'native' && (x.priceUsd === null || Math.abs(x.priceUsd - 1) > 0.005)).slice(0, 3);
  const network = r.network === 'testnet' ? 'testnet' : 'mainnet';
  return (
    <div className="panel">
      <div className="card-head">
        <div>
          <h2>
            {r.label ?? L('Blend pool', 'Blend havuzu')} <span className="muted small">{r.network}</span>
          </h2>
          <p className="muted small mono">{r.pool}</p>
        </div>
        <span className={`badge ${GRADE_CLASS[r.grade] ?? 'warn'}`} role="img" aria-label={L(`Grade ${r.grade}`, `Not ${r.grade}`)}>
          {L('Grade', 'Not')} {r.grade} · {L(GRADE_TEXT[r.grade] ?? '', GRADE_TEXT_TR[r.grade] ?? '')}
        </span>
      </div>
      <GradeNote />
      <p>{r.summary}</p>

      <div className="tiles">
        <Tile label={L('Status', 'Durum')} value={`${r.status.code} · ${r.status.name}`} sub={r.status.borrowingEnabled ? L('borrowing on', 'borçlanma açık') : L('borrowing off', 'borçlanma kapalı')} />
        <Tile label={L('Supplied', 'Arz edilen')} value={usd(r.totals.suppliedUsd)} />
        <Tile label={L('Borrowed', 'Borçlanılan')} value={usd(r.totals.borrowedUsd)} />
        <Tile label={L('Still borrowable', 'Hâlâ borçlanılabilir')} value={usd(r.totals.availableToBorrowUsd)} />
        <Tile
          label="Backstop"
          value={r.backstop ? usd(r.backstop.valueUsd) : '–'}
          sub={r.backstop ? L(`${num(r.backstop.q4wShare * 100, 1)}% queued to withdraw`, `%${num(r.backstop.q4wShare * 100, 1)} çekilmek üzere kuyrukta`) : L('not read', 'okunmadı')}
        />
      </div>
      <p className="muted small">
        Oracle <span className="mono">{r.oracle.address}</span> · {r.oracle.decimals ?? '?'} {L('decimals', 'ondalık')}{r.oracle.base ? ` · ${L('base', 'baz')} ${r.oracle.base}` : ''}
      </p>

      {collateral.length > 0 && (
        <>
          <h3>{L('Collateral: what a price pump could borrow', 'Teminat: bir fiyat şişirmesiyle ne kadar borçlanılabilir')}</h3>
          <table className="table">
            <thead>
              <tr>
                <th>{L('Asset', 'Varlık')}</th>
                <th>c_factor</th>
                <th>{L('Oracle price', 'Oracle fiyatı')}</th>
                <th>{L('Supplied', 'Arz edilen')}</th>
                <th>{L(`Borrowable at ${topMultiple(collateral)}×`, `${topMultiple(collateral)}× iken borçlanılabilir`)}</th>
                <th>{L('Attack pays from', 'Saldırı şuradan itibaren kâr eder')}</th>
                <th>{L('With a price cap', 'Fiyat tavanıyla')}</th>
              </tr>
            </thead>
            <tbody>
              {collateral.map((x) => {
                const top = x.pump?.steps[x.pump.steps.length - 1];
                return (
                  <tr key={x.asset}>
                    <td>
                      <b>{label(x)}</b>
                      <div className="muted small">
                        {x.market?.analyzed ? L(`market analyzed · oracle ${x.market.oracleKind ?? 'unknown'}`, `piyasa analiz edildi · oracle ${x.market.oracleKind ?? 'bilinmiyor'}`) : (x.market?.skippedReason ?? '')}
                      </div>
                    </td>
                    <td>{num(x.cFactor, 2)}</td>
                    <td>{price(x.priceUsd)}</td>
                    <td>{usd(x.suppliedUsd)}</td>
                    <td>{top ? usd(top.gainUsd) : '–'}</td>
                    <td>
                      {x.pump?.breakEvenMultiple
                        ? `${x.pump.breakEvenMultiple}× (${x.pump.maxProfit ? L(`up to ${usd(x.pump.maxProfit.profitUsd)} profit`, `en çok ${usd(x.pump.maxProfit.profitUsd)} kâr`) : ''})`
                        : x.pump?.steps.every((s) => s.profitUsd === null)
                          ? L('not costed', 'maliyetlenmedi')
                          : L('never', 'asla')}
                    </td>
                    <td>
                      {x.pump ? `≤ ${usd(x.pump.withAdapter.maxBorrowUsd)}` : '–'}
                      {x.pump && !x.pump.withAdapter.supplyCapBinds && <div className="muted small">{L('supply cap does not bind', 'supply cap bağlayıcı değil')}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted small">
            {L('"With a price cap": what the current supply cap allows if the price were capped like the AegisFi adapter does. It only bounds the loss when the supply cap binds.', '"Fiyat tavanıyla": fiyat AegisFi adaptörünün yaptığı gibi tavana kırpılsaydı mevcut supply cap\'in izin verdiği tutar. Zararı yalnızca supply cap bağlayıcıysa sınırlar.')}
          </p>
        </>
      )}

      {r.findings.length > 0 && (
        <>
          <h3>{L('Findings', 'Bulgular')}</h3>
          <ul className="findings">
            {r.findings.map((f, i) => (
              <li key={`${f.code}-${f.asset ?? ''}-${i}`} className={f.severity}>
                <b>
                  {f.severity} · {f.code.replaceAll('_', ' ').toLowerCase()}
                </b>{' '}
                · {f.message}
              </li>
            ))}
          </ul>
        </>
      )}
      {onProtect && (
        <div className="next-step" role="region" aria-label={L('Next step', 'Sonraki adım')}>
          <p>
            <b>{L('Next step', 'Sonraki adım')}</b> · {L('Analyze a collateral asset and get a guarded pool proposal on testnet (nothing is deployed without your signature).', 'Bir teminat varlığını analiz et ve testnet\'te korumalı havuz önerisi al (imzan olmadan hiçbir şey kurulmaz).')}
          </p>
          <div className="row">
            {protectable.map((x) => (
              <button type="button" key={x.asset} className="chip" onClick={() => onProtect(x.name?.includes(':') ? x.name : x.asset, network)}>
                {L(`Set up a guarded pool for ${label(x)} →`, `${label(x)} için korumalı havuz kur →`)}
              </button>
            ))}
            <button type="button" className="chip" onClick={() => onProtect('', network)}>
              {L('Analyze a token of your own →', 'Kendi tokenini analiz et →')}
            </button>
          </div>
        </div>
      )}
      <details>
        <summary className="muted small">{L('Assumptions and limits', 'Varsayımlar ve sınırlar')}</summary>
        <ul className="small">
          {[...r.assumptions, ...r.limitations].map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function topMultiple(rs: ReserveScan[]): number {
  return rs.find((x) => x.pump)?.pump?.steps.at(-1)?.multiple ?? 100;
}

function Tile({ label: l, value, sub }: { label: string; value: string; sub?: string | undefined }) {
  return (
    <div className="tile">
      <div className="tile-label">{l}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

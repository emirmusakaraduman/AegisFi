'use client';
import { useEffect, useState } from 'react';
import type { PoolScanReport, ReserveScan } from '@aegisfi/risk-engine';
import { errorText, get, post } from './api.ts';
import { num, price, short, usd } from './format.ts';
import { PoolList } from './PoolList.tsx';
import { ErrorState, Skeleton, useAnnounce } from './states.tsx';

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
/** Shown next to every A–F grade: what the letter is, and where it comes from. */
export function GradeNote() {
  return (
    <p className="grade-note">
      Automated estimate from on-chain data. Not investment advice.{' '}
      <a href="/methodology" target="_blank" rel="noopener">How the grade is computed</a>
    </p>
  );
}

/** The same note as a compact ⓘ with a tooltip, for tight spots such as the service cards. */
export function GradeInfo() {
  return (
    <span className="grade-info">
      <button type="button" className="grade-info-btn" aria-label={'About the grade'} aria-describedby="grade-info-tip">
        i
      </button>
      <span role="tooltip" id="grade-info-tip" className="grade-info-tip">
        Automated estimate from on-chain data. Not investment advice.{' '}
        <a href="/methodology" target="_blank" rel="noopener">How the grade is computed</a>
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
    announce('Scanning the pool');
    try {
      const r = await fn();
      setReports(r);
      announce(`Scan finished: ${r.map((x) => `${x.label ?? 'pool'} grade ${x.grade}`).join(', ')}`);
    } catch (e) {
      setError(errorText(e));
      announce('The scan failed');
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
    announce('The new pool is filled in: press Scan pool');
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
        if (hit.length === 0) setError(`No saved scan for ${selected}: press Scan pool for a fresh one.`);
        else announce(`Saved scan of ${selected} opened: grade ${hit[0]!.grade}`);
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
        <h2>Scan one pool</h2>
        <p className="muted">
          Reads a Blend v2 pool already on chain, its oracle prices and its backstop, and asks for every collateral asset: if its oracle price were pushed k×, how much could be borrowed, and what would the push cost on the cheapest Stellar market? It only reads; nothing is signed.
        </p>
        <p className="muted">
          Weekly results for the known mainnet pools: <a href="/pools">Blend pool safety table</a>.
        </p>
        <div className="form-grid">
          <label>
            Network
            <select
              value={form.network}
              onChange={(e) => setForm({ ...form, network: e.target.value as ScanForm['network'], pool: e.target.value === 'mainnet' ? 'YieldBloxV2' : '' })}
            >
              <option value="mainnet">Mainnet (read only)</option>
              <option value="testnet">Testnet</option>
            </select>
          </label>
          <label className="wide">
            Pool (contract C… or a name)
            <input value={form.pool} onChange={(e) => setForm({ ...form, pool: e.target.value })} spellCheck={false} />
          </label>
          <label>
            Oracle is made from
            <select value={form.oracleKind} onChange={(e) => setForm({ ...form, oracleKind: e.target.value })}>
              <option value="">read it from the chain (recommended)</option>
              <option value="dex">Stellar DEX trades</option>
              <option value="aggregated">off-chain venues (aggregated)</option>
              <option value="admin">an admin key</option>
            </select>
          </label>
        </div>
        <div className="checks">
          <label className="check">
            <input type="checkbox" checked={form.markets} onChange={(e) => setForm({ ...form, markets: e.target.checked })} />
            Analyze collateral markets for manipulation costs (slower: about a minute per asset)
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
            {busy ? 'Scanning…' : 'Scan pool'}
          </button>
          <button type="button"
            disabled={busy}
            onClick={() => run(async () => (await get<{ reports: PoolScanReport[] }>('/api/scan-pool?example=1')).reports)}
            title="packages/risk-engine/examples/blend-mainnet-scan.json"
          >
            Use the saved mainnet scan (offline)
          </button>
        </div>
        {busy && form.markets && <p className="muted small">Each collateral market is analyzed in turn; this can take a few minutes.</p>}
        {error && <ErrorState error={error} />}
      </div>
      {busy && reports.length === 0 && <div className="panel"><Skeleton label={'Scanning the pool'} lines={4} /></div>}
      {reports.map((r) => (
        <ScanReportView key={`${r.pool}-${r.generatedAt}`} report={r} {...(onProtect ? { onProtect } : {})} />
      ))}
    </section>
  );
}

function ScanReportView({ report: r, onProtect }: { report: PoolScanReport; onProtect?: (asset: string, network: 'mainnet' | 'testnet') => void }) {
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
            {r.label ?? 'Blend pool'} <span className="muted small">{r.network}</span>
          </h2>
          <p className="muted small mono">{r.pool}</p>
        </div>
        <span className={`badge ${GRADE_CLASS[r.grade] ?? 'warn'}`} role="img" aria-label={`Grade ${r.grade}`}>
          Grade {r.grade} · {GRADE_TEXT[r.grade] ?? ''}
        </span>
      </div>
      <GradeNote />
      <p>{r.summary}</p>

      <div className="tiles">
        <Tile label={'Status'} value={`${r.status.code} · ${r.status.name}`} sub={r.status.borrowingEnabled ? 'borrowing on' : 'borrowing off'} />
        <Tile label={'Supplied'} value={usd(r.totals.suppliedUsd)} />
        <Tile label={'Borrowed'} value={usd(r.totals.borrowedUsd)} />
        <Tile label={'Still borrowable'} value={usd(r.totals.availableToBorrowUsd)} />
        <Tile
          label="Backstop"
          value={r.backstop ? usd(r.backstop.valueUsd) : '–'}
          sub={r.backstop ? `${num(r.backstop.q4wShare * 100, 1)}% queued to withdraw` : 'not read'}
        />
      </div>
      <p className="muted small">
        Oracle <span className="mono">{r.oracle.address}</span> · {r.oracle.decimals ?? '?'} decimals{r.oracle.base ? ` · ${'base'} ${r.oracle.base}` : ''}
      </p>

      {collateral.length > 0 && (
        <>
          <h3>Collateral: what a price pump could borrow</h3>
          <table className="table">
            <thead>
              <tr>
                <th>Asset</th>
                <th>c_factor</th>
                <th>Oracle price</th>
                <th>Supplied</th>
                <th>{`Borrowable at ${topMultiple(collateral)}×`}</th>
                <th>Attack pays from</th>
                <th>With a price cap</th>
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
                        {x.market?.analyzed ? `market analyzed · oracle ${x.market.oracleKind ?? 'unknown'}` : (x.market?.skippedReason ?? '')}
                      </div>
                    </td>
                    <td>{num(x.cFactor, 2)}</td>
                    <td>{price(x.priceUsd)}</td>
                    <td>{usd(x.suppliedUsd)}</td>
                    <td>{top ? usd(top.gainUsd) : '–'}</td>
                    <td>
                      {x.pump?.breakEvenMultiple
                        ? `${x.pump.breakEvenMultiple}× (${x.pump.maxProfit ? `up to ${usd(x.pump.maxProfit.profitUsd)} profit` : ''})`
                        : x.pump?.steps.every((s) => s.profitUsd === null)
                          ? 'not costed'
                          : 'never'}
                    </td>
                    <td>
                      {x.pump ? `≤ ${usd(x.pump.withAdapter.maxBorrowUsd)}` : '–'}
                      {x.pump && !x.pump.withAdapter.supplyCapBinds && <div className="muted small">supply cap does not bind</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted small">
            "With a price cap": what the current supply cap allows if the price were capped like the AegisFi adapter does. It only bounds the loss when the supply cap binds.
          </p>
        </>
      )}

      {r.findings.length > 0 && (
        <>
          <h3>Findings</h3>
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
        <div className="next-step" role="region" aria-label={'Next step'}>
          <p>
            <b>Next step</b> · Analyze a collateral asset and get a guarded pool proposal on testnet (nothing is deployed without your signature).
          </p>
          <div className="row">
            {protectable.map((x) => (
              <button type="button" key={x.asset} className="chip" onClick={() => onProtect(x.name?.includes(':') ? x.name : x.asset, network)}>
                {`Set up a guarded pool for ${label(x)} →`}
              </button>
            ))}
            <button type="button" className="chip" onClick={() => onProtect('', network)}>
              Analyze a token of your own →
            </button>
          </div>
        </div>
      )}
      <details>
        <summary className="muted small">Assumptions and limits</summary>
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

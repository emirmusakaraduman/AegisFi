'use client';
import { useEffect, useState } from 'react';
import type { PoolListResult, PoolRow } from '../lib/server/pool-list.ts';
import { useL } from '../lib/i18n.tsx';
import { errorText, get } from './api.ts';
import { short, usd } from './format.ts';
import { EmptyState, ErrorState, Skeleton, useAnnounce } from './states.tsx';
import { A } from './A.tsx';

const GRADE_CLASS: Record<string, string> = { A: 'good', B: 'good', C: 'warn', D: 'bad', F: 'bad' };
const STATUS_CLASS: Record<PoolRow['status'], string> = { active: 'good', 'on ice': 'warn', frozen: 'bad', setup: 'warn', unknown: 'warn' };

const STATUS_TR: Record<PoolRow['status'], string> = { active: 'etkin', 'on ice': 'dondurulmuş (on-ice)', frozen: 'donmuş', setup: 'kurulum', unknown: 'bilinmiyor' };

const when = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '–');

/** Known mainnet Blend v2 pools: grade, oracle, status, largest collateral, last scan. A row opens its scan. */
export function PoolList({ onOpen, selected }: { onOpen: (pool: string) => void; selected: string }) {
  const [list, setList] = useState<PoolListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const announce = useAnnounce();
  const L = useL();

  useEffect(() => {
    let live = true;
    setList(null);
    setError(null);
    get<PoolListResult>('/api/scan-pool?list=1')
      .then((r) => {
        if (!live) return;
        setList(r);
        announce(r.source === 'live' ? L(`${r.rows.length} pools listed`, `${r.rows.length} havuz listelendi`) : L(`${r.rows.length} pools listed from the saved scan`, `${r.rows.length} havuz kayıtlı taramadan listelendi`));
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  return (
    <div className="panel">
      <h2>{L('Known Blend v2 pools (mainnet)', 'Bilinen Blend v2 havuzları (mainnet)')}</h2>
      {error && <ErrorState error={error} onRetry={() => setAttempt((n) => n + 1)} />}
      {!list && !error && <Skeleton label={L('Listing the known pools', 'Bilinen havuzlar listeleniyor')} lines={2} />}
      {list && list.rows.length === 0 && <EmptyState title={L('No pools to list', 'Listelenecek havuz yok')}>{L('The list is empty. Enter a pool address below to scan it.', 'Liste boş. Taramak için aşağıya bir havuz adresi gir.')}</EmptyState>}
      {list && list.rows.length > 0 && (
        <>
          {list.source !== 'live' && (
            <p className="warning-box" role="status">
              {list.note}
            </p>
          )}
          <table className="table pools-list">
            <caption className="sr-only">{L('Known Blend v2 mainnet pools', 'Bilinen Blend v2 mainnet havuzları')}</caption>
            <thead>
              <tr>
                <th scope="col">{L('Pool', 'Havuz')}</th>
                <th scope="col">{L('Grade', 'Not')}</th>
                <th scope="col">Oracle</th>
                <th scope="col">{L('Status', 'Durum')}</th>
                <th scope="col">{L('Largest collateral', 'En büyük teminat')}</th>
                <th scope="col">{L('Last scan', 'Son tarama')}</th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map((r) => (
                <tr key={r.pool} className={selected === r.name ? 'changed' : ''}>
                  <th scope="row">
                    <button type="button" className="link" onClick={() => onOpen(r.name)} aria-label={L(`Open the scan of ${r.name}`, `${r.name} taramasını aç`)}>
                      {r.name}
                    </button>
                    <div className="muted small mono">{short(r.pool)}</div>
                  </th>
                  <td>{r.grade ? <span className={`badge ${GRADE_CLASS[r.grade] ?? 'warn'}`} role="img" aria-label={L(`Grade ${r.grade}`, `Not ${r.grade}`)}>{r.grade}</span> : '–'}</td>
                  <td className="mono small">{r.oracle ? short(r.oracle) : '–'}</td>
                  <td>
                    <span className={`badge ${STATUS_CLASS[r.status]}`}>{L(r.status, STATUS_TR[r.status])}</span>
                  </td>
                  <td>{r.topCollateral ? `${r.topCollateral.name}${r.topCollateral.suppliedUsd !== null ? ` · ${usd(r.topCollateral.suppliedUsd)}` : ''}` : '–'}</td>
                  <td>
                    {when(r.scannedAt)}
                    <div className="muted small">{r.source === 'live' ? L('quick scan, just now', 'hızlı tarama, az önce') : L('saved scan', 'kayıtlı tarama')}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="grade-note">
            {list.source === 'live' ? list.note : null} {L('Automated estimate from on-chain data. Not investment advice.', 'Zincir üstü verilerden otomatik tahmin. Yatırım tavsiyesi değildir.')}{' '}
            <A href="/methodology" target="_blank" rel="noopener">
              {L('How the grade is computed', 'Not nasıl hesaplanır')}
            </A>
          </p>
        </>
      )}
    </div>
  );
}

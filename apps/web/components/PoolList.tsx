'use client';
import { useEffect, useState } from 'react';
import type { PoolListResult, PoolRow } from '../lib/server/pool-list.ts';
import { errorText, get } from './api.ts';
import { short, usd } from './format.ts';
import { EmptyState, ErrorState, Skeleton, useAnnounce } from './states.tsx';

const GRADE_CLASS: Record<string, string> = { A: 'good', B: 'good', C: 'warn', D: 'bad', F: 'bad' };
const STATUS_CLASS: Record<PoolRow['status'], string> = { active: 'good', 'on ice': 'warn', frozen: 'bad', setup: 'warn', unknown: 'warn' };

const when = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '–');

/** Known mainnet Blend v2 pools: grade, oracle, status, largest collateral, last scan. A row opens its scan. */
export function PoolList({ onOpen, selected }: { onOpen: (pool: string) => void; selected: string }) {
  const [list, setList] = useState<PoolListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const announce = useAnnounce();

  useEffect(() => {
    let live = true;
    setList(null);
    setError(null);
    get<PoolListResult>('/api/scan-pool?list=1')
      .then((r) => {
        if (!live) return;
        setList(r);
        announce(r.source === 'live' ? `${r.rows.length} pools listed` : `${r.rows.length} pools listed from the saved scan`);
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  return (
    <div className="panel">
      <h2>Known Blend v2 pools (mainnet)</h2>
      {error && <ErrorState error={error} onRetry={() => setAttempt((n) => n + 1)} />}
      {!list && !error && <Skeleton label={'Listing the known pools'} lines={2} />}
      {list && list.rows.length === 0 && <EmptyState title={'No pools to list'}>The list is empty. Enter a pool address below to scan it.</EmptyState>}
      {list && list.rows.length > 0 && (
        <>
          {list.source !== 'live' && (
            <p className="warning-box" role="status">
              {list.note}
            </p>
          )}
          <table className="table pools-list">
            <caption className="sr-only">Known Blend v2 mainnet pools</caption>
            <thead>
              <tr>
                <th scope="col">Pool</th>
                <th scope="col">Grade</th>
                <th scope="col">Oracle</th>
                <th scope="col">Status</th>
                <th scope="col">Largest collateral</th>
                <th scope="col">Last scan</th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map((r) => (
                <tr key={r.pool} className={selected === r.name ? 'changed' : ''}>
                  <th scope="row">
                    <button type="button" className="link" onClick={() => onOpen(r.name)} aria-label={`Open the scan of ${r.name}`}>
                      {r.name}
                    </button>
                    <div className="muted small mono">{short(r.pool)}</div>
                  </th>
                  <td>{r.grade ? <span className={`badge ${GRADE_CLASS[r.grade] ?? 'warn'}`} role="img" aria-label={`Grade ${r.grade}`}>{r.grade}</span> : '–'}</td>
                  <td className="mono small">{r.oracle ? short(r.oracle) : '–'}</td>
                  <td>
                    <span className={`badge ${STATUS_CLASS[r.status]}`}>{r.status}</span>
                  </td>
                  <td>{r.topCollateral ? `${r.topCollateral.name}${r.topCollateral.suppliedUsd !== null ? ` · ${usd(r.topCollateral.suppliedUsd)}` : ''}` : '–'}</td>
                  <td>
                    {when(r.scannedAt)}
                    <div className="muted small">{r.source === 'live' ? 'quick scan, just now' : 'saved scan'}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="grade-note">
            {list.source === 'live' ? list.note : null} Automated estimate from on-chain data. Not investment advice.{' '}
            <a href="/methodology" target="_blank" rel="noopener">
              How the grade is computed
            </a>
          </p>
        </>
      )}
    </div>
  );
}

import type { Metadata } from 'next';
import { HISTORY_WEEKS, POOL_TABLE, TABLE_STALE_DAYS, shortId, tableDate, usd } from '../../lib/pool-table';
import { A } from '../../components/A.tsx';

export const metadata: Metadata = { title: 'Blend pool safety table · AegisFi' };

// apps/web/data/pool-table.json, written weekly by `pnpm pool-table`.
export default function PoolsPage() {
  const t = POOL_TABLE;
  const staleDays = TABLE_STALE_DAYS;
  return (
    <main id="main" tabIndex={-1} className="method pools-page">
      <A className="method-back" href="/">← AegisFi</A>
      <h1>Blend pool safety table</h1>
      <blockquote className="pools-disclaimer">
        <strong>Disclaimer.</strong> {t.disclaimer}
      </blockquote>
      <p>
        Every listed Blend v2 pool on {t.network} is scanned once a week, read-only, with the same scan as the &ldquo;Scan an existing Blend pool&rdquo;
        tab. The grade is the most severe finding, not a weighted score: <a href={t.methodology}>how the grade is computed</a>.
      </p>
      <p className="proof-run">
        Scanned <strong>{tableDate(t.generatedAt)}</strong>. A table older than {staleDays} days is out of date; reproduce it with{' '}
        <code>pnpm pool-table</code>.
      </p>
      <div className="method-table" tabIndex={0} role="region" aria-label="Table (scrolls sideways on a narrow screen)">
        <table className="pools-table">
          <thead>
            <tr>
              <th>Pool</th>
              <th>Grade</th>
              <th>Status</th>
              <th>Supplied</th>
              <th>Borrowed</th>
              <th>Backstop</th>
              <th>Collateral</th>
            </tr>
          </thead>
          <tbody>
            {t.rows.map((r) => (
              <tr key={r.pool}>
                <td>
                  <a href={`#${r.pool}`}>{r.label}</a>
                  <br />
                  <code>{shortId(r.pool)}</code>
                </td>
                <td>
                  <span className={`pools-grade g-${r.grade ?? 'none'}`}>{r.grade ?? '—'}</span>
                  {r.previousGrade && r.previousGrade !== r.grade ? <span className="muted"> was {r.previousGrade}</span> : null}
                </td>
                <td>{r.status ? `${r.status.name}${r.status.borrowingEnabled ? '' : ' (no new borrowing)'}` : '—'}</td>
                <td>{usd(r.suppliedUsd)}</td>
                <td>{usd(r.borrowedUsd)}</td>
                <td>{usd(r.backstopUsd)}</td>
                <td>{r.collateral.join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {t.rows.map((r) => (
        <section key={r.pool} id={r.pool} className="proof-claim">
          <h2>
            <span className={`pools-grade g-${r.grade ?? 'none'}`}>{r.grade ?? '—'}</span> {r.label}
          </h2>
          <p>
            <code>{r.pool}</code>
            {r.ledger !== null ? <> · ledger {r.ledger}</> : null}
            {r.oracle ? <> · oracle <code>{shortId(r.oracle)}</code></> : null}
          </p>
          {r.error ? (
            <p>Not scanned: {r.error}</p>
          ) : (
            <>
              <p>
                {r.counts.critical} critical, {r.counts.high} high, {r.counts.warning} warnings, {r.counts.info} notes. Most severe:
              </p>
              <ul>
                {r.topFindings.map((f) => (
                  <li key={f.code}>
                    <span className={`proof-status sev-${f.severity}`}>[{f.severity}]</span> <code>{f.code}</code>: {f.message}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      ))}
      <h2>History</h2>
      <p>Grades of the last {HISTORY_WEEKS} scans, newest first.</p>
      <div className="method-table" tabIndex={0} role="region" aria-label="Table (scrolls sideways on a narrow screen)">
        <table>
          <thead>
            <tr>
              <th>Scan</th>
              {t.rows.map((r) => (
                <th key={r.pool}>{r.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.history.map((h) => (
              <tr key={h.generatedAt}>
                <td>{tableDate(h.generatedAt)}</td>
                {t.rows.map((r) => (
                  <td key={r.pool}>{h.grades[r.pool] ?? '—'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2>Limits</h2>
      <ul>
        {t.limitations.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </main>
  );
}

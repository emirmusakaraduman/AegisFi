import type { Metadata } from 'next';
import { PROOF, STATUS_LABEL, proofDate, testHref } from '../../lib/proof';
import { A } from '../../components/A.tsx';

export const metadata: Metadata = { title: 'What the tests show · AegisFi' };

// Every claim of the home page's "What the tests show" section, with the tests
// behind it and the outcome of the last `pnpm proof` run (apps/web/data/proof.json).
export default function ProofPage() {
  const r = PROOF;
  return (
    <main id="main" tabIndex={-1} className="method proof-page">
      <A className="method-back" href="/#proof-title">← AegisFi</A>
      <h1>What the tests show</h1>
      <p>
        Each statement on the home page is asserted by the tests listed under it. The badges come from the last run of{' '}
        <code>pnpm proof</code> (<code>scripts/proof/run.ts</code>), which runs exactly these tests and records the outcome; they are not typed by hand.
      </p>
      <p className="proof-run">
        Last run <strong>{proofDate(r)}</strong> ({r.environment === 'ci' ? 'GitHub Actions' : 'local machine'}){r.commit ? <> · commit <code>{r.commit.slice(0, 7)}</code></> : null}
        {r.runUrl ? <> · <a href={r.runUrl}>CI run</a></> : null}. Reproduce: <code>stellar contract build</code>, then <code>pnpm proof</code>.
      </p>
      {r.claims.map((c) => (
        <section key={c.id} id={c.id} className="proof-claim">
          <h2>
            <span className={`proof-status ${c.status}`}>{c.status === 'passed' ? '✓' : '✗'} {STATUS_LABEL[c.status]}</span> {c.source}
          </h2>
          <p>{c.statement}</p>
          <ul>
            {c.tests.map((t) => {
              const href = testHref(r, t);
              const where = `${t.file}${t.line ? `:${t.line}` : ''}`;
              return (
                <li key={`${t.file}:${t.name}`}>
                  <span className={`proof-status ${t.status}`}>{t.status === 'passed' ? '✓' : '✗'}</span> <code>{t.name}</code>
                  <br />
                  {href ? <a href={href}>{where}</a> : <code>{where}</code>} · <span className="muted">{t.command}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </main>
  );
}

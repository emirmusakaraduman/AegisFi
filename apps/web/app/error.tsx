'use client';
import { useEffect } from 'react';
import { useL } from '../lib/i18n.tsx';
import { A } from '../components/A.tsx';

/** Last-resort boundary for a render error in any page: say what to do, keep the raw text under Details. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const L = useL();
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main id="main" tabIndex={-1} className="method">
      <div className="error-state" role="alert">
        <h1 className="boundary-title">{L('This page could not be shown', 'Bu sayfa gösterilemedi')}</h1>
        <p>{L('Something broke while drawing the page. Nothing was signed or sent. Try again, or go back to the start.', 'Sayfa çizilirken bir şey bozuldu. Hiçbir şey imzalanmadı ya da gönderilmedi. Tekrar dene ya da başa dön.')}</p>
        <div className="row">
          <button type="button" onClick={reset}>
            {L('Try again', 'Tekrar dene')}
          </button>
          <A href="/">{L('Home', 'Ana sayfa')}</A>
        </div>
        <details>
          <summary>{L('Details', 'Ayrıntılar')}</summary>
          <p className="mono small">{error.message}</p>
        </details>
      </div>
    </main>
  );
}

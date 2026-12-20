'use client';
import { useEffect } from 'react';

/** Last-resort boundary for a render error in any page: say what to do, keep the raw text under Details. */
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main id="main" tabIndex={-1} className="method">
      <div className="error-state" role="alert">
        <h1 className="boundary-title">This page could not be shown</h1>
        <p>Something broke while drawing the page. Nothing was signed or sent. Try again, or go back to the start.</p>
        <div className="row">
          <button type="button" onClick={reset}>
            Try again
          </button>
          <a href="/">Home</a>
        </div>
        <details>
          <summary>Details</summary>
          <p className="mono small">{error.message}</p>
        </details>
      </div>
    </main>
  );
}

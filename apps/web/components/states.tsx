'use client';
// The three states every workbench screen has besides "data": nothing yet, loading, failed.
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

/** Placeholder blocks in the shape of the content that is coming (not a spinner). */
export function Skeleton({ lines = 3, label = 'Loading' }: { lines?: number; label?: string }) {
  return (
    <div className="skeleton" role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label}…</span>
      <div className="sk-line sk-title" aria-hidden="true" />
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="sk-line" style={{ width: `${92 - ((i * 13) % 38)}%` }} aria-hidden="true" />
      ))}
      <div className="sk-tiles" aria-hidden="true">
        <div className="sk-tile" />
        <div className="sk-tile" />
        <div className="sk-tile" />
      </div>
    </div>
  );
}

/** No data yet: say what to do. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <h3>{title}</h3>
      {children && <p className="muted">{children}</p>}
      {action && <div className="row">{action}</div>}
    </div>
  );
}

/** A raw error message turned into what happened and what to do; the raw text stays under Details. */
export function explain(raw: string): { title: string; hint: string } {
  const m = raw.toLowerCase();
  if (/429|rate limit|too many/.test(m)) return { title: 'The data service is rate-limiting requests', hint: 'Wait a minute and try again, or use the saved card (offline).' };
  if (/failed to fetch|network|fetch failed|econn|enotfound|timeout|timed out|504|502|503|unreachable|abort/.test(m)) return { title: 'The network could not be reached', hint: 'Check your connection and try again. The saved USTRY card works offline.' };
  if (/not installed|freighter/.test(m)) return { title: 'Freighter is not available', hint: 'Install or enable the Freighter extension, allow it on this site, then reload.' };
  if (/testnet/.test(m) && /switch|network/.test(m)) return { title: 'Freighter is on the wrong network', hint: 'Switch Freighter to Testnet and connect again.' };
  if (/unknown host|421/.test(m)) return { title: 'This address is not allowed', hint: 'Open the app from 127.0.0.1 or localhost.' };
  if (/400|invalid|must be|not a valid|unknown (asset|token)|not found/.test(m)) return { title: 'That input was not accepted', hint: 'Check the asset (CODE:ISSUER or a contract address) and the network, then try again.' };
  return { title: 'Something went wrong', hint: 'Try again. If it keeps happening, the details below say what the server answered.' };
}

export function ErrorState({ error, onRetry, retryLabel = 'Try again', extra }: { error: string; onRetry?: () => void; retryLabel?: string; extra?: ReactNode }) {
  const e = explain(error);
  return (
    <div className="error-state" role="alert">
      <h3>{e.title}</h3>
      <p>{e.hint}</p>
      <div className="row">
        {onRetry && (
          <button type="button" onClick={onRetry}>
            {retryLabel}
          </button>
        )}
        {extra}
      </div>
      <details>
        <summary>Details</summary>
        <p className="mono small">{error}</p>
      </details>
    </div>
  );
}

/* ---------------------------------------------------------------- Screen-reader announcements */

type Announce = (message: string) => void;
const AnnounceContext = createContext<Announce>(() => {});

/** A polite live region: `announce("Step 2 of 4: Parameters")` is read out by screen readers. */
export function AnnouncerProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState('');
  // The same text twice would not be re-read: alternate a trailing space.
  const announce = useCallback((m: string) => setMsg((prev) => (prev === m ? `${m} ` : m)), []);
  return (
    <AnnounceContext.Provider value={announce}>
      {children}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {msg}
      </div>
    </AnnounceContext.Provider>
  );
}
export const useAnnounce = () => useContext(AnnounceContext);

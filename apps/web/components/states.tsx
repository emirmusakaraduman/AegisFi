'use client';
// The three states every workbench screen has besides "data": nothing yet, loading, failed.
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { DICTS, useI18n } from '../lib/i18n.tsx';

/** Placeholder blocks in the shape of the content that is coming (not a spinner). */
export function Skeleton({ lines = 3, label }: { lines?: number; label?: string }) {
  const s = useI18n().s.states;
  return (
    <div className="skeleton" role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label ?? s.loading}…</span>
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
export function explain(raw: string, lang: 'en' | 'tr' = 'en'): { title: string; hint: string } {
  const m = raw.toLowerCase();
  const e = DICTS[lang].states.errors;
  if (/429|rate limit|too many/.test(m)) return e.rate;
  if (/freighter is on|switch (it|freighter) to testnet/.test(m)) return e.wrongNetwork;
  if (/failed to fetch|network|fetch failed|econn|enotfound|timeout|timed out|504|502|503|unreachable|abort/.test(m)) return e.unreachable;
  if (/not installed|freighter/.test(m)) return e.freighter;
  if (/unknown host|421/.test(m)) return e.host;
  if (/400|invalid|must be|not a valid|unknown (asset|token)|not found/.test(m)) return e.input;
  return e.other;
}

export function ErrorState({ error, onRetry, retryLabel, extra }: { error: string; onRetry?: () => void; retryLabel?: string; extra?: ReactNode }) {
  const { lang, s: dict } = useI18n();
  const s = dict.states;
  const e = explain(error, lang);
  return (
    <div className="error-state" role="alert">
      <h3>{e.title}</h3>
      <p>{e.hint}</p>
      <div className="row">
        {onRetry && (
          <button type="button" onClick={onRetry}>
            {retryLabel ?? s.retry}
          </button>
        )}
        {extra}
      </div>
      <details>
        <summary>{s.details}</summary>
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

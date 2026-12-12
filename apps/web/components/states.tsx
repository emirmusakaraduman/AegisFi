'use client';
// The three states every workbench screen has besides "data": nothing yet, loading, failed.
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { useI18n } from '../lib/i18n.tsx';

/** Placeholder blocks in the shape of the content that is coming (not a spinner). */
export function Skeleton({ lines = 3, label }: { lines?: number; label?: string }) {
  const { lang } = useI18n();
  return (
    <div className="skeleton" role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label ?? (lang === 'tr' ? 'Yükleniyor' : 'Loading')}…</span>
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
  const L = (en: string, tr: string) => (lang === 'tr' ? tr : en);
  if (/429|rate limit|too many/.test(m)) return { title: L('The data service is rate-limiting requests', 'Veri servisi istekleri sınırlıyor'), hint: L('Wait a minute and try again, or use the saved card (offline).', 'Bir dakika bekleyip tekrar dene ya da kayıtlı kartı (çevrimdışı) kullan.') };
  if (/failed to fetch|network|fetch failed|econn|enotfound|timeout|timed out|504|502|503|unreachable|abort/.test(m)) return { title: L('The network could not be reached', 'Ağa ulaşılamadı'), hint: L('Check your connection and try again. The saved USTRY card works offline.', 'Bağlantını kontrol edip tekrar dene. Kayıtlı USTRY kartı çevrimdışı çalışır.') };
  if (/not installed|freighter/.test(m)) return { title: L('Freighter is not available', 'Freighter kullanılamıyor'), hint: L('Install or enable the Freighter extension, allow it on this site, then reload.', 'Freighter eklentisini kur ya da etkinleştir, bu siteye izin ver, sonra sayfayı yenile.') };
  if (/testnet/.test(m) && /switch|network/.test(m)) return { title: L('Freighter is on the wrong network', 'Freighter yanlış ağda'), hint: L('Switch Freighter to Testnet and connect again.', 'Freighter\'ı Testnet\'e al ve yeniden bağlan.') };
  if (/unknown host|421/.test(m)) return { title: L('This address is not allowed', 'Bu adrese izin verilmiyor'), hint: L('Open the app from 127.0.0.1 or localhost.', 'Uygulamayı 127.0.0.1 ya da localhost üzerinden aç.') };
  if (/400|invalid|must be|not a valid|unknown (asset|token)|not found/.test(m)) return { title: L('That input was not accepted', 'Bu girdi kabul edilmedi'), hint: L('Check the asset (CODE:ISSUER or a contract address) and the network, then try again.', 'Varlığı (KOD:İHRAÇÇI ya da kontrat adresi) ve ağı kontrol edip tekrar dene.') };
  return { title: L('Something went wrong', 'Bir şeyler ters gitti'), hint: L('Try again. If it keeps happening, the details below say what the server answered.', 'Tekrar dene. Sürerse aşağıdaki ayrıntılar sunucunun ne yanıt verdiğini gösterir.') };
}

export function ErrorState({ error, onRetry, retryLabel, extra }: { error: string; onRetry?: () => void; retryLabel?: string; extra?: ReactNode }) {
  const { lang } = useI18n();
  const e = explain(error, lang);
  return (
    <div className="error-state" role="alert">
      <h3>{e.title}</h3>
      <p>{e.hint}</p>
      <div className="row">
        {onRetry && (
          <button type="button" onClick={onRetry}>
            {retryLabel ?? (lang === 'tr' ? 'Tekrar dene' : 'Try again')}
          </button>
        )}
        {extra}
      </div>
      <details>
        <summary>{lang === 'tr' ? 'Ayrıntılar' : 'Details'}</summary>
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

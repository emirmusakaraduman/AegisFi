'use client';
import { useL } from '../lib/i18n.tsx';

export default function NotFound() {
  const L = useL();
  return (
    <main id="main" tabIndex={-1} className="method">
      <div className="empty-state">
        <h1 className="boundary-title">{L('Page not found', 'Sayfa bulunamadı')}</h1>
        <p className="muted">{L('This address does not exist. The workbench is where the work happens.', 'Bu adres yok. İş atölyede yapılır.')}</p>
        <div className="row">
          <a href="/workbench">{L('Open the workbench', 'Atölyeyi aç')}</a>
          <a href="/">{L('Home', 'Ana sayfa')}</a>
        </div>
      </div>
    </main>
  );
}

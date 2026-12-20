'use client';
import { usePathname } from 'next/navigation';
import { useT } from '../lib/i18n.tsx';
import { BrandReplay, BrandVideo } from './BrandVideo.tsx';

/** The top bar on every page: brand, section links (on the home page) and the Open workbench button. */
export function SiteNav() {
  const s = useT();
  const path = usePathname();
  const home = path === '/';
  const onWorkbench = path.startsWith('/workbench');
  // Section links point into the home page from every other page.
  const h = (hash: string) => `${home ? '' : '/'}${hash}`;
  return (
    <nav className="site-nav" aria-label={s.nav.site}>
      <div className="brand-lock">
        <a className="brand" href={home ? '#top' : '/'}>
          <BrandVideo />
        </a>
        <BrandReplay label={s.nav.replayLogo} />
      </div>
      <div className="site-links">
        {!onWorkbench && (
          <>
            <a href={h('#how')}>{s.nav.how}</a>
            <a href={h('#numbers')}>{s.nav.yieldblox}</a>
            <a href={h('#for')}>{s.nav.forWho}</a>
            <a href={h('#trust')}>{s.nav.trust}</a>
          </>
        )}
        <span className="net-pill">{s.nav.testnet}</span>
        <a className="nav-cta" href="/workbench" aria-current={onWorkbench ? 'page' : undefined}>
          {s.nav.openWorkbench}
        </a>
      </div>
      {/* Below 760 px the section links are hidden; this menu stands in for them. */}
      {!onWorkbench && (
        <details className="nav-menu">
          <summary aria-label={s.nav.menuLabel}>{s.nav.menu}</summary>
          <div className="nav-menu-list">
            <a href={h('#how')}>{s.nav.how}</a>
            <a href={h('#numbers')}>{s.nav.yieldblox}</a>
            <a href={h('#for')}>{s.nav.forWho}</a>
            <a href={h('#services')}>{s.nav.inside}</a>
            <a href={h('#trust')}>{s.nav.trust}</a>
            <a href={h('#trust-limits')}>{s.nav.limits}</a>
          </div>
        </details>
      )}
    </nav>
  );
}

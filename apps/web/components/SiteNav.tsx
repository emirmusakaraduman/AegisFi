'use client';
import { usePathname } from 'next/navigation';
import { LangSwitch } from './Landing.tsx';
import { useT } from '../lib/i18n.tsx';
import { splitLang } from '../lib/lang-path.ts';
import { A } from './A.tsx';
import { BrandReplay, BrandVideo } from './BrandVideo.tsx';

/** The top bar on every page: brand, section links (on the home page) and the Open workbench button. */
export function SiteNav() {
  const s = useT();
  // The address bar may say /tr/…; the page's own path is what is compared.
  const path = splitLang(usePathname()).path;
  const home = path === '/';
  const onWorkbench = path.startsWith('/workbench');
  // Section links point into the home page from every other page.
  const h = (hash: string) => `${home ? '' : '/'}${hash}`;
  return (
    <nav className="site-nav" aria-label={s.nav.site}>
      <div className="brand-lock">
        <A className="brand" href={home ? '#top' : '/'}>
          <BrandVideo />
        </A>
        <BrandReplay label={s.nav.replayLogo} />
      </div>
      <div className="site-links">
        {!onWorkbench && (
          <>
            <A href={h('#how')}>{s.nav.how}</A>
            <A href={h('#numbers')}>{s.nav.yieldblox}</A>
            <A href={h('#for')}>{s.nav.forWho}</A>
            <A href={h('#trust')}>{s.nav.trust}</A>
          </>
        )}
        <span className="net-pill">{s.nav.testnet}</span>
        <LangSwitch />
        <A className="nav-cta" href="/workbench" aria-current={onWorkbench ? 'page' : undefined}>
          {s.nav.openWorkbench}
        </A>
      </div>
      {/* Below 760 px the section links are hidden; this menu stands in for them. */}
      {!onWorkbench && (
        <details className="nav-menu">
          <summary aria-label={s.nav.menuLabel}>{s.nav.menu}</summary>
          <div className="nav-menu-list">
            <A href={h('#how')}>{s.nav.how}</A>
            <A href={h('#numbers')}>{s.nav.yieldblox}</A>
            <A href={h('#for')}>{s.nav.forWho}</A>
            <A href={h('#services')}>{s.nav.inside}</A>
            <A href={h('#trust')}>{s.nav.trust}</A>
            <A href={h('#trust-limits')}>{s.nav.limits}</A>
          </div>
        </details>
      )}
    </nav>
  );
}

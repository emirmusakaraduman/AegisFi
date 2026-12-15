import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { IBM_Plex_Mono, Inter, Lora } from 'next/font/google';
import { Backdrop } from '../components/Backdrop.tsx';
import { SkipLink } from '../components/SkipLink.tsx';
import { SiteNav } from '../components/SiteNav.tsx';
import { LangProvider } from '../lib/i18n.tsx';
import { langOf } from '../lib/server/lang.ts';
import { SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, SITE_URL, cleanPath, pageAlternates } from '../lib/site.ts';
import './globals.css';

// The same families stellar.org uses: Lora for headings, Inter for text, IBM Plex Mono for code.
const display = Lora({ subsets: ['latin'], weight: ['400', '500'], style: ['normal', 'italic'], variable: '--nf-display' });
const sans = Inter({ subsets: ['latin'], weight: ['400', '500', '600', '700', '800'], variable: '--nf-sans' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--nf-mono' });

// Optional background clip (see Starfield); used only if the file is present.
const skyVideo = existsSync(join(process.cwd(), 'public', 'sky.mp4')) || existsSync(join(process.cwd(), 'apps', 'web', 'public', 'sky.mp4')) ? '/sky.mp4' : null;


// The canonical URL and the hreflang alternates depend on the page and its language, which the proxy
// passes as `x-path` / `x-lang`. The share image comes from app/opengraph-image.tsx (and twitter-image.tsx).
export async function generateMetadata(): Promise<Metadata> {
  const h = await headers();
  const lang = langOf(h.get('x-lang'));
  const alternates = pageAlternates(cleanPath(h.get('x-path')), lang);
  return {
    metadataBase: new URL(SITE_URL),
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    applicationName: SITE_NAME,
    alternates,
    openGraph: { type: 'website', siteName: SITE_NAME, title: SITE_TITLE, description: SITE_DESCRIPTION, url: alternates.canonical, locale: lang === 'tr' ? 'tr_TR' : 'en_US' },
    twitter: { card: 'summary_large_image', title: SITE_TITLE, description: SITE_DESCRIPTION },
  };
}

// Reading the request's headers (language, CSP nonce) makes every page render per request.
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const lang = langOf((await headers()).get('x-lang'));
  return (
    <html lang={lang} className={`${display.variable} ${sans.variable} ${mono.variable}`}>
      <body>
        <LangProvider initialLang={lang}>
          <SkipLink />
          <Backdrop video={skyVideo} />
          <SiteNav />
          {children}
        </LangProvider>
      </body>
    </html>
  );
}

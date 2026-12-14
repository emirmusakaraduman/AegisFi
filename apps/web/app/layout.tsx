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
import './globals.css';

// The same families stellar.org uses: Lora for headings, Inter for text, IBM Plex Mono for code.
const display = Lora({ subsets: ['latin'], weight: ['400', '500'], style: ['normal', 'italic'], variable: '--nf-display' });
const sans = Inter({ subsets: ['latin'], weight: ['400', '500', '600', '700', '800'], variable: '--nf-sans' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--nf-mono' });

// Optional background clip (see Starfield); used only if the file is present.
const skyVideo = existsSync(join(process.cwd(), 'public', 'sky.mp4')) || existsSync(join(process.cwd(), 'apps', 'web', 'public', 'sky.mp4')) ? '/sky.mp4' : null;

const SITE_URL = process.env['NEXT_PUBLIC_SITE_URL'] ?? 'https://aegisfi-nu.vercel.app';
const DESCRIPTION = 'Risk card, Blend parameters, stress tests and a wallet-approved testnet pool for tokenized RWAs.';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'AegisFi · RWA collateral for Blend',
  description: DESCRIPTION,
  applicationName: 'AegisFi',
  openGraph: { type: 'website', siteName: 'AegisFi', title: 'AegisFi · RWA collateral for Blend', description: DESCRIPTION, images: [{ url: '/logo.png' }] },
  twitter: { card: 'summary', title: 'AegisFi · RWA collateral for Blend', description: DESCRIPTION, images: ['/logo.png'] },
};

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

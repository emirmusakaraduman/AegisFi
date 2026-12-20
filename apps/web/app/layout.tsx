import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { IBM_Plex_Mono, Inter, Lora } from 'next/font/google';
import { Backdrop } from '../components/Backdrop.tsx';
import { SkipLink } from '../components/SkipLink.tsx';
import { SiteNav } from '../components/SiteNav.tsx';
import { SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, SITE_URL, cleanPath, pageAlternates } from '../lib/site.ts';
import './globals.css';

// The same families stellar.org uses: Lora for headings, Inter for text, IBM Plex Mono for code.
const display = Lora({ subsets: ['latin'], weight: ['400', '500'], style: ['normal', 'italic'], variable: '--nf-display' });
const sans = Inter({ subsets: ['latin'], weight: ['400', '500', '600', '700', '800'], variable: '--nf-sans' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--nf-mono' });

// Optional background clip (see Starfield); used only if the file is present.
const skyVideo = existsSync(join(process.cwd(), 'public', 'sky.mp4')) || existsSync(join(process.cwd(), 'apps', 'web', 'public', 'sky.mp4')) ? '/sky.mp4' : null;


// The canonical URL depends on the page, which the proxy passes as `x-path`. The share image comes from app/opengraph-image.tsx (and twitter-image.tsx).
export async function generateMetadata(): Promise<Metadata> {
  const h = await headers();
  const alternates = pageAlternates(cleanPath(h.get('x-path')));
  return {
    metadataBase: new URL(SITE_URL),
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    applicationName: SITE_NAME,
    alternates,
    openGraph: { type: 'website', siteName: SITE_NAME, title: SITE_TITLE, description: SITE_DESCRIPTION, url: alternates.canonical, locale: 'en_US' },
    twitter: { card: 'summary_large_image', title: SITE_TITLE, description: SITE_DESCRIPTION },
  };
}

// Reading the request's headers (the CSP nonce) makes every page render per request.
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await headers();
  return (
    <html lang="en" className={`${display.variable} ${sans.variable} ${mono.variable}`}>
      <body>
        <SkipLink />
        <Backdrop video={skyVideo} />
        <SiteNav />
        {children}
      </body>
    </html>
  );
}

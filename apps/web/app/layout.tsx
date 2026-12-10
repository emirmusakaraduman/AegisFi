import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Metadata } from 'next';
import { IBM_Plex_Mono, Inter, Lora } from 'next/font/google';
import { Backdrop } from '../components/Backdrop.tsx';
import { SiteNav } from '../components/SiteNav.tsx';
import { LangProvider } from '../lib/i18n.tsx';
import './globals.css';

// The same families stellar.org uses: Lora for headings, Inter for text, IBM Plex Mono for code.
const display = Lora({ subsets: ['latin'], weight: ['400', '500'], style: ['normal', 'italic'], variable: '--nf-display' });
const sans = Inter({ subsets: ['latin'], weight: ['400', '500', '600', '700', '800'], variable: '--nf-sans' });
const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--nf-mono' });

// Optional background clip (see Starfield); used only if the file is present.
const skyVideo = existsSync(join(process.cwd(), 'public', 'sky.mp4')) || existsSync(join(process.cwd(), 'apps', 'web', 'public', 'sky.mp4')) ? '/sky.mp4' : null;

export const metadata: Metadata = {
  title: 'AegisFi · RWA collateral for Blend',
  description: 'Risk card, Blend parameters, stress tests and a wallet-approved testnet pool for tokenized RWAs.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${sans.variable} ${mono.variable}`}>
      <body>
        <LangProvider>
          <Backdrop video={skyVideo} />
          <SiteNav />
          {children}
        </LangProvider>
      </body>
    </html>
  );
}

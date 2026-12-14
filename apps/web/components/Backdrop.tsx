'use client';
import { usePathname } from 'next/navigation';
import dynamic from 'next/dynamic';
import { splitLang } from '../lib/lang-path.ts';

// Decorative canvas: loaded after the page is interactive, never on the server.
const Starfield = dynamic(() => import('./Starfield.tsx').then((m) => m.Starfield), { ssr: false });

/** The animated sky belongs to the pages that present AegisFi; the workbench is a plain dark app. */
export function Backdrop({ video }: { video: string | null }) {
  // The server sees the rewritten path (`/workbench`), the browser the address bar (`/tr/workbench`): compare the same thing.
  const path = splitLang(usePathname()).path;
  if (path.startsWith('/workbench')) return null;
  return <Starfield video={video} />;
}

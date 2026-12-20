'use client';
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import dynamic from 'next/dynamic';
import { splitLang } from '../lib/lang-path.ts';

// Decorative canvas: loaded after the page is interactive, never on the server.
const Starfield = dynamic(() => import('./Starfield.tsx').then((m) => m.Starfield), { ssr: false });

/** The animated sky belongs to the pages that present AegisFi; the workbench is a plain dark app. */
export function Backdrop({ video }: { video: string | null }) {
  // The server sees the rewritten path (`/workbench`), the browser the address bar (`/tr/workbench`): compare the same thing.
  const path = splitLang(usePathname()).path;
  // The sky is decoration: it starts only once the browser is idle, so text and buttons are usable first.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => setReady(true), { timeout: 1500 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(() => setReady(true), 300);
    return () => clearTimeout(t);
  }, []);
  if (path.startsWith('/workbench') || !ready) return null;
  return <Starfield video={video} />;
}

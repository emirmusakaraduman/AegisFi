'use client';
import { usePathname } from 'next/navigation';
import dynamic from 'next/dynamic';

// Decorative canvas: loaded after the page is interactive, never on the server.
const Starfield = dynamic(() => import('./Starfield.tsx').then((m) => m.Starfield), { ssr: false });

/** The animated sky belongs to the pages that present AegisFi; the workbench is a plain dark app. */
export function Backdrop({ video }: { video: string | null }) {
  const path = usePathname();
  if (path.startsWith('/workbench')) return null;
  return <Starfield video={video} />;
}

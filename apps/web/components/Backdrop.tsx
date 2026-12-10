'use client';
import { usePathname } from 'next/navigation';
import { Starfield } from './Starfield.tsx';

/** The animated sky belongs to the pages that present AegisFi; the workbench is a plain dark app. */
export function Backdrop({ video }: { video: string | null }) {
  const path = usePathname();
  if (path.startsWith('/workbench')) return null;
  return <Starfield video={video} />;
}

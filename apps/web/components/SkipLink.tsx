'use client';
import { useL } from '../lib/i18n.tsx';

/** First tab stop on every page: jumps past the top bar to the main content. */
export function SkipLink() {
  const L = useL();
  return (
    <a className="skip-link" href="#main">
      {L('Skip to content', 'İçeriğe geç')}
    </a>
  );
}

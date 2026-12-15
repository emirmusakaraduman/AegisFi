'use client';
import { useState } from 'react';
import { useL } from '../lib/i18n.tsx';

/** A value in monospace with a copy button: the explorer link stays, the full address is one click away. */
export function CopyValue({ value, href, label }: { value: string; href?: string; label?: string }) {
  const L = useL();
  const [done, setDone] = useState(false);
  const short = value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-6)}` : value;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch {
      /* clipboard blocked: the link still shows the address */
    }
  };
  return (
    <span className="copy-value">
      {href ? (
        <a className="mono" href={href} target="_blank" rel="noreferrer" title={value}>{label ?? short}</a>
      ) : (
        <span className="mono" title={value}>{label ?? short}</span>
      )}
      <button type="button" className="copy-btn" onClick={copy} aria-label={L('Copy the full value', 'Tam değeri kopyala')}>
        {done ? L('Copied', 'Kopyalandı') : L('Copy', 'Kopyala')}
      </button>
    </span>
  );
}

'use client';
import { useState } from 'react';

/** A value in monospace with a copy button: the explorer link stays, the full address is one click away. */
export function CopyValue({ value, href, label }: { value: string; href?: string; label?: string }) {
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
      <button type="button" className="copy-btn" onClick={copy} aria-label={'Copy the full value'}>
        {done ? 'Copied' : 'Copy'}
      </button>
    </span>
  );
}

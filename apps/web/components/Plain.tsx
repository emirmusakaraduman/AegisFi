'use client';
import { useId, type ReactNode } from 'react';
import { plainPieces } from '../lib/plain.ts';

/** A plain word with its technical term in a tooltip that opens on hover and on keyboard focus. */
export function Term({ children, tip, info = false }: { children?: ReactNode; tip: string; info?: boolean }) {
  const id = useId();
  return (
    <span className={`term ${info ? 'term-info' : ''}`} tabIndex={0} aria-describedby={id}>
      {info ? <span aria-label={`Technical note: ${tip}`}>ⓘ</span> : children}
      <span className="term-tip" role="tooltip" id={id}>
        {tip}
      </span>
    </span>
  );
}

/** Text with internal terms (decision numbers, contract error names, jargon) said plainly. */
export function Plain({ text }: { text: string }) {
  return (
    <>
      {plainPieces(text).map((p, i) =>
        p.kind === 'text' ? (
          <span key={i}>{p.text}</span>
        ) : (
          <Term key={i} tip={p.tip} info={p.info === true}>
            {p.text}
          </Term>
        ),
      )}
    </>
  );
}

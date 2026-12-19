'use client';
import { useId, type ReactNode } from 'react';
import { explain } from '../lib/glossary.ts';
import { useI18n } from '../lib/i18n.tsx';
import { plainPieces } from '../lib/plain.ts';

/** A plain word with its technical term in a tooltip that opens on hover and on keyboard focus. */
export function Term({ children, tip, info = false }: { children?: ReactNode; tip: string; info?: boolean }) {
  const id = useId();
  return (
    <span className={`term ${info ? 'term-info' : ''}`} tabIndex={0} aria-describedby={id}>
      {info ? <span role="img" aria-label={`Technical note: ${tip}`}>ⓘ</span> : children}
      <span className="term-tip" role="tooltip" id={id}>
        {tip}
      </span>
    </span>
  );
}

/** A parameter name that stays visible, with its plain meaning in a tooltip (lib/glossary.ts). Unknown names render as plain text. */
export function Gl({ k, children }: { k: string; children?: ReactNode }) {
  const { lang } = useI18n();
  const tip = explain(k, lang);
  if (tip === null) return <>{children ?? k}</>;
  return <Term tip={tip}>{children ?? k}</Term>;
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

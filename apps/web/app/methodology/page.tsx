import type { Metadata } from 'next';
import { readDoc, render } from '../../lib/markdown';

export const metadata: Metadata = { title: 'How the pool grade is computed · AegisFi' };

// docs/architecture/METHODOLOGY.md is the single source; the page renders it at build time.
export default function MethodologyPage() {
  return (
    <main id="main" tabIndex={-1} className="method">
      <a className="method-back" href="/">← AegisFi</a>
      {render(readDoc('architecture', 'METHODOLOGY.md'))}
    </main>
  );
}

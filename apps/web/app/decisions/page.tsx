import type { Metadata } from 'next';
import { readDoc, render } from '../../lib/markdown';
import { A } from '../../components/A.tsx';

export const metadata: Metadata = { title: 'Design decisions · AegisFi' };

// docs/decisions/README.md is the index; each decision has its own page.
export default function DecisionsPage() {
  return (
    <main id="main" tabIndex={-1} className="method">
      <A className="method-back" href="/">← AegisFi</A>
      {render(readDoc('decisions', 'README.md'))}
    </main>
  );
}

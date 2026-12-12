import type { Metadata } from 'next';
import { readDoc, render } from '../../lib/markdown';

export const dynamic = 'force-static';
export const metadata: Metadata = { title: 'Design decisions · AegisFi' };

// docs/decisions/README.md is the index; each decision has its own page.
export default function DecisionsPage() {
  return (
    <main id="main" tabIndex={-1} className="method">
      <a className="method-back" href="/">← AegisFi</a>
      {render(readDoc('decisions', 'README.md'))}
    </main>
  );
}

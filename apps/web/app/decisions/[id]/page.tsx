import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { decisionIds, readDoc, render } from '../../../lib/markdown';
import { A } from '../../../components/A.tsx';

export const dynamicParams = false;

/** One static page per docs/decisions/D*.md: /decisions/d1, /decisions/d15, … */
export function generateStaticParams(): { id: string }[] {
  return decisionIds().map((id) => ({ id: id.toLowerCase() }));
}

type Props = { params: Promise<{ id: string }> };

const known = (id: string) => decisionIds().find((d) => d.toLowerCase() === id.toLowerCase());

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = known((await params).id);
  return { title: `${id ?? 'Decision'} · AegisFi design decisions` };
}

export default async function DecisionPage({ params }: Props) {
  const id = known((await params).id);
  if (!id) notFound();
  return (
    <main id="main" tabIndex={-1} className="method">
      <A className="method-back" href="/decisions">← All decisions</A>
      {render(readDoc('decisions', `${id}.md`))}
    </main>
  );
}

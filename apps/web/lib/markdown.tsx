import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { A } from '../components/A.tsx';

/** A file under the repository's docs/ folder (the dev server runs in apps/web, a standalone build may copy docs/ next to it). */
export function readDoc(...parts: string[]): string {
  for (const base of [join(process.cwd(), '..', '..', 'docs'), join(process.cwd(), 'docs')]) {
    const p = join(base, ...parts);
    if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  throw new Error(`docs/${parts.join('/')} not found`);
}

/** The design decisions in docs/decisions (`D1`, `D2`, …), in numeric order. */
export function decisionIds(): string[] {
  for (const base of [join(process.cwd(), '..', '..', 'docs', 'decisions'), join(process.cwd(), 'docs', 'decisions')]) {
    if (existsSync(base)) {
      return readdirSync(base)
        .map((f) => /^(D\d+)\.md$/.exec(f)?.[1])
        .filter((x): x is string => !!x)
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    }
  }
  return [];
}

/** Link to a decision page: `/decisions/d15`. */
export const decisionHref = (id: string) => `/decisions/${id.toLowerCase()}`;

/** Plain text with every known decision id (`D15`) turned into a link. */
function withDecisionLinks(text: string, key: number): ReactNode {
  const known = new Set(decisionIds());
  const parts = text.split(/\b(D\d{1,2})\b/g);
  if (parts.length === 1) return text;
  return parts.map((p, j) => (j % 2 === 1 && known.has(p) ? <A key={`${key}-${j}`} href={decisionHref(p)}>{p}</A> : p));
}

/** Inline markdown: `code`, **bold**, *italic*; decision ids become links. */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, i) => {
    if (part.startsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.length > 2) return <em key={i}>{part.slice(1, -1)}</em>;
    return <span key={i}>{withDecisionLinks(part, i)}</span>;
  });
}

const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** The small markdown subset METHODOLOGY.md uses: headings, paragraphs, bullet and numbered lists, quotes, tables. */
export function render(md: string): ReactNode[] {
  const out: ReactNode[] = [];
  const lines = md.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const take = (test: (l: string) => boolean) => {
      const block: string[] = [];
      while (i < lines.length && test(lines[i]!)) block.push(lines[i++]!);
      return block;
    };
    if (!line.trim()) { i++; continue; }
    const h = /^(#{1,3}) (.*)$/.exec(line);
    if (h) {
      const Tag = (['h1', 'h2', 'h3'] as const)[h[1]!.length - 1]!;
      out.push(<Tag key={i}>{inline(h[2]!)}</Tag>);
      i++;
    } else if (line.startsWith('|')) {
      const rows = take((l) => l.startsWith('|')).filter((r) => !/^\|[\s|:-]+\|$/.test(r.trim()));
      const [head, ...body] = rows.map(cells);
      out.push(
        <div className="method-table" key={i} tabIndex={0} role="region" aria-label="Table (scrolls sideways on a narrow screen)">
          <table>
            <thead><tr>{head!.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{body.map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (line.startsWith('>')) {
      const q = take((l) => l.startsWith('>')).map((l) => l.replace(/^>\s?/, '')).join(' ');
      out.push(<blockquote key={i}>{inline(q)}</blockquote>);
    } else if (/^- /.test(line)) {
      const items: string[] = [];
      for (const l of take((l) => /^- /.test(l) || /^ {2}\S/.test(l))) {
        if (l.startsWith('- ')) items.push(l.slice(2));
        else items[items.length - 1] += ` ${l.trim()}`;
      }
      out.push(<ul key={i}>{items.map((t, k) => <li key={k}>{inline(t)}</li>)}</ul>);
    } else if (/^\d+\. /.test(line)) {
      const items: string[] = [];
      for (const l of take((l) => /^\d+\. /.test(l) || /^ {2,}\S/.test(l))) {
        const m = /^\d+\. (.*)$/.exec(l);
        if (m) items.push(m[1]!);
        else items[items.length - 1] += ` ${l.trim()}`;
      }
      out.push(<ol key={i}>{items.map((t, k) => <li key={k}>{inline(t)}</li>)}</ol>);
    } else {
      const p = take((l) => !!l.trim() && !/^(#|\||>|- |\d+\. )/.test(l)).join(' ');
      out.push(<p key={i}>{inline(p)}</p>);
    }
  }
  return out;
}


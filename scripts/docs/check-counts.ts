#!/usr/bin/env node
/**
 * The number of stress scenarios is written in several documents. The list in
 * `packages/simulator/src/scenario-list.ts` is the one source; this fails when
 * a document names a different count ("23 scenarios", "23 stress scenarios").
 *
 *   node scripts/docs/check-counts.ts
 */
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIO_IDS } from '../../packages/simulator/src/scenario-list.ts';
import { runCli } from '../build/flags.ts';

export const PATTERN = /\b(\d+)(?: stress)? scenarios\b/g;

export function wrongCounts(text: string, expected: number): number[] {
  return [...text.matchAll(PATTERN)].map((m) => Number(m[1])).filter((n) => n !== expected);
}

function main(): number {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  // INTERFACES.md (a change log of earlier counts) and VALIDATION.md (a 9-scenario back-test) name other numbers on purpose.
  const history = new Set(['INTERFACES.md', 'VALIDATION.md']);
  const files = ['README.md', ...(readdirSync(join(root, 'docs'), { recursive: true }) as string[]).filter((f) => f.endsWith('.md') && !history.has(basename(f))).map((f) => join('docs', f))];
  let bad = 0;
  for (const f of files) {
    const wrong = wrongCounts(readFileSync(join(root, f), 'utf8'), SCENARIO_IDS.length);
    if (wrong.length) {
      bad++;
      process.stderr.write(`${f}: says ${wrong.join(', ')} scenarios, the list has ${SCENARIO_IDS.length}\n`);
    }
  }
  if (!bad) process.stdout.write(`scenario count ${SCENARIO_IDS.length} matches the docs\n`);
  return bad ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(runCli(main));

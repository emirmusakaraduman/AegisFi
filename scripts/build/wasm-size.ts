#!/usr/bin/env node
/**
 * Size budget of the release wasm.
 *
 *   node scripts/build/wasm-size.ts [--check]
 *
 * Prints the size of each release wasm next to its baseline in
 * scripts/build/wasm-size-budget.json. With --check, exits 1 when a wasm is
 * missing or larger than its baseline by more than `maxGrowthPercent`.
 * (The hash manifest says WHAT the bytes are; this says they did not balloon:
 * a new dependency or a build without `strip`/`panic = "abort"` shows up here
 * as a size jump.)
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFlags, runCli } from './flags.ts';
import { CONTRACTS } from './wasm-hashes.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_DIR = join(ROOT, 'target', 'wasm32v1-none', 'release');
const BUDGET = join(dirname(fileURLToPath(import.meta.url)), 'wasm-size-budget.json');

export interface SizeBudget {
  maxGrowthPercent: number;
  baselineBytes: Record<string, number>;
}

/** One message per wasm that is missing, has no baseline, or is over its budget. */
export function sizeProblems(sizes: Record<string, number | null>, budget: SizeBudget): string[] {
  const out: string[] = [];
  for (const c of CONTRACTS) {
    const size = sizes[c.wasm];
    const base = budget.baselineBytes[c.wasm];
    if (size === null || size === undefined) out.push(`${c.wasm}.wasm is missing: run \`stellar contract build\` first`);
    else if (base === undefined || !(base > 0)) out.push(`${c.wasm}: no baseline in wasm-size-budget.json`);
    else {
      const max = Math.floor((base * (100 + budget.maxGrowthPercent)) / 100);
      if (size > max) out.push(`${c.wasm}.wasm is ${size} bytes: ${(((size - base) / base) * 100).toFixed(1)}% over its baseline ${base} (limit ${budget.maxGrowthPercent}% = ${max} bytes). A new dependency or a non-release build? If the growth is intended, raise the baseline in scripts/build/wasm-size-budget.json.`);
    }
  }
  return out;
}

function main(): number {
  const flags = parseFlags(process.argv.slice(2), ['check']);
  const budget = JSON.parse(readFileSync(BUDGET, 'utf8')) as SizeBudget;
  const sizes: Record<string, number | null> = {};
  for (const c of CONTRACTS) {
    const f = join(WASM_DIR, `${c.wasm}.wasm`);
    sizes[c.wasm] = existsSync(f) ? statSync(f).size : null;
    process.stdout.write(`${String(sizes[c.wasm] ?? 'missing').padStart(8)} bytes  ${c.wasm}.wasm  (baseline ${budget.baselineBytes[c.wasm] ?? '-'})\n`);
  }
  if (!flags.has('check')) return 0;
  const problems = sizeProblems(sizes, budget);
  if (problems.length > 0) {
    process.stderr.write(`wasm size budget:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
    return 1;
  }
  process.stdout.write(`all wasm within ${budget.maxGrowthPercent}% of their baseline\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(runCli(main));

#!/usr/bin/env node
/**
 * Runs the tests behind the site's "What the tests show" section and writes
 * the result the site renders (badge, date, links to each test).
 *
 *   node scripts/proof/run.ts [--out apps/web/data/proof.json] [--check]
 *   pnpm proof
 *
 * Reads scripts/proof/claims.json, runs exactly the listed tests (cargo test
 * with `--exact` filters per package; vitest with its JSON reporter per test
 * file), and records per test: passed, failed or missing (not found, e.g. after
 * a rename). A claim is "passed" only when every one of its tests passed. In
 * GitHub Actions the commit, the repository and the run URL are recorded too,
 * so the site can link to the test file and the CI run.
 *
 * Needs the release wasm (`stellar contract build`): the contract tests import it.
 * --check: exit 1 unless every claim passed (CI).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PROOF_SCHEMA = 'aegisfi.proof';
export const PROOF_VERSION = '1.0.0';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type Runner = 'cargo' | 'vitest';
interface TestRef {
  runner: Runner;
  package: string;
  file: string;
  /** cargo: the function name in `mod test` (`module::name` for one in a submodule); vitest: "describe > it". */
  name: string;
}
interface Claim {
  id: string;
  statement: string;
  source: string;
  suite: string;
  tests: TestRef[];
}
type Status = 'passed' | 'failed' | 'missing';

/** 1-based line of the test's definition in its file, or null. */
export function testLine(source: string, t: Pick<TestRef, 'runner' | 'name'>): number | null {
  const lines = source.split(/\r?\n/);
  const needle = t.runner === 'cargo' ? `fn ${t.name.split('::').pop()!}(` : `it('${t.name.split(' > ').pop()!.replace(/'/g, "\\'")}'`;
  const i = lines.findIndex((l) => l.includes(needle));
  return i < 0 ? null : i + 1;
}

/**
 * Refuse a claims file that could pass for the wrong reason: an empty `tests` list
 * (`[].every` is true), a repeated id, a test file that is not there, or a vitest file
 * outside its package. Returns one message per problem.
 */
export function validateClaims(claims: Claim[], root: string = ROOT): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const c of claims) {
    if (!c.id) problems.push('a claim has no id');
    if (ids.has(c.id)) problems.push(`${c.id}: id is used twice`);
    ids.add(c.id);
    if (!Array.isArray(c.tests) || c.tests.length === 0) problems.push(`${c.id}: no tests (an empty claim would count as passed)`);
    for (const t of c.tests ?? []) {
      // A vitest package is a directory the file must sit in; a cargo package is a crate name.
      if (t.runner === 'vitest' && !t.file?.startsWith(`${t.package}/`)) problems.push(`${c.id}: ${t.file} is not inside package ${t.package}`);
      else if (!existsSync(join(root, t.file))) problems.push(`${c.id}: test file ${t.file} does not exist`);
      if (!t.name) problems.push(`${c.id}: a test in ${t.file} has no name`);
    }
  }
  return problems;
}

/** `test test::name ... ok` lines of libtest output. An `ignored` test did not run, so it is missing, not failed. */
export function parseCargo(output: string): Map<string, Status> {
  const out = new Map<string, Status>();
  for (const m of output.matchAll(/^test test::([\w:]+) \.\.\. (ok|FAILED|ignored)/gm)) out.set(m[1]!, m[2] === 'ok' ? 'passed' : m[2] === 'FAILED' ? 'failed' : 'missing');
  return out;
}

/** When a runner gave no results at all, show why (a build error, a crash) instead of a silent wall of "missing". */
function explainEmpty(what: string, code: number, output: string): void {
  const tail = output.trim().split(/\r?\n/).slice(-30).join('\n');
  process.stderr.write(`\n${what} produced no test results (exit code ${code}). Last output:\n${tail}\n\n`);
}

/** vitest JSON reporter: "describe > it" → status. */
export function parseVitest(json: unknown): Map<string, Status> {
  const out = new Map<string, Status>();
  const files = (json as { testResults?: { assertionResults?: { ancestorTitles: string[]; title: string; status: string }[] }[] }).testResults ?? [];
  for (const f of files) {
    for (const a of f.assertionResults ?? []) out.set([...a.ancestorTitles, a.title].join(' > '), a.status === 'passed' ? 'passed' : 'failed');
  }
  return out;
}

/** The command that runs this one test. */
export function reproduce(t: Pick<TestRef, 'runner' | 'package' | 'file' | 'name'>): string {
  if (t.runner === 'cargo') return `cargo test -p ${t.package} --lib -- --exact test::${t.name}`;
  const it = t.name.split(' > ').pop()!;
  return `cd ${t.package} && npx vitest run ${t.file.slice(t.package.length + 1)} -t "${it.replace(/"/g, '\\"')}"`;
}

function run(cmd: string, args: string[], cwd: string): { code: number; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function cargoResults(pkg: string, names: string[]): { results: Map<string, Status>; command: string } {
  const args = ['test', '-p', pkg, '--lib', '--', '--exact', ...names.map((n) => `test::${n}`)];
  const { code, out } = run('cargo', args, ROOT);
  const results = parseCargo(out);
  if (results.size === 0) explainEmpty(`cargo test -p ${pkg}`, code, out);
  return { results, command: `cargo ${args.join(' ')}` };
}

function vitestResults(pkg: string, files: string[]): { results: Map<string, Status>; command: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-proof-'));
  const outFile = join(dir, 'vitest.json');
  const rel = files.map((f) => f.slice(pkg.length + 1));
  const args = ['vitest', 'run', ...rel, '--reporter=json', `--outputFile=${outFile}`];
  const { code, out } = run('npx', args, join(ROOT, pkg));
  let json: unknown = {};
  try {
    json = JSON.parse(readFileSync(outFile, 'utf8'));
  } catch {
    json = {};
  }
  const results = parseVitest(json);
  if (results.size === 0) explainEmpty(`vitest in ${pkg}`, code, out);
  return { results, command: `cd ${pkg} && npx vitest run ${rel.join(' ')}` };
}

function main(): number {
  const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' } } });
  const out = values.out ?? join(ROOT, 'apps', 'web', 'data', 'proof.json');
  const claims = (JSON.parse(readFileSync(join(ROOT, 'scripts', 'proof', 'claims.json'), 'utf8')) as { claims: Claim[] }).claims;
  const problems = validateClaims(claims);
  if (problems.length) {
    process.stderr.write(`claims.json is not valid:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
    return 1;
  }
  const all = claims.flatMap((c) => c.tests);

  // One run per cargo package and per vitest package.
  const byKey = new Map<string, { results: Map<string, Status>; command: string }>();
  for (const pkg of new Set(all.filter((t) => t.runner === 'cargo').map((t) => t.package))) {
    const names = [...new Set(all.filter((t) => t.runner === 'cargo' && t.package === pkg).map((t) => t.name))];
    byKey.set(`cargo:${pkg}`, cargoResults(pkg, names));
  }
  for (const pkg of new Set(all.filter((t) => t.runner === 'vitest').map((t) => t.package))) {
    const files = [...new Set(all.filter((t) => t.runner === 'vitest' && t.package === pkg).map((t) => t.file))];
    byKey.set(`vitest:${pkg}`, vitestResults(pkg, files));
  }

  const e = process.env;
  const repoUrl = e['GITHUB_SERVER_URL'] && e['GITHUB_REPOSITORY'] ? `${e['GITHUB_SERVER_URL']}/${e['GITHUB_REPOSITORY']}` : (e['AEGIS_REPO_URL'] ?? null);
  const report = {
    schema: PROOF_SCHEMA,
    schemaVersion: PROOF_VERSION,
    generatedAt: new Date().toISOString(),
    environment: e['GITHUB_ACTIONS'] === 'true' ? 'ci' : 'local',
    commit: e['GITHUB_SHA'] ?? null,
    repoUrl,
    runUrl: repoUrl && e['GITHUB_RUN_ID'] ? `${repoUrl}/actions/runs/${e['GITHUB_RUN_ID']}` : null,
    claims: claims.map((c) => {
      const tests = c.tests.map((t) => {
        const r = byKey.get(`${t.runner}:${t.package}`)!;
        const status: Status = r.results.get(t.name) ?? 'missing';
        const line = testLine(readFileSync(join(ROOT, t.file), 'utf8'), t);
        return { runner: t.runner, name: t.name, file: t.file, line, status, command: reproduce(t) };
      });
      const status: Status = tests.every((t) => t.status === 'passed') ? 'passed' : tests.some((t) => t.status === 'failed') ? 'failed' : 'missing';
      return { id: c.id, statement: c.statement, source: c.source, suite: c.suite, status, tests };
    }),
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  for (const c of report.claims) {
    process.stdout.write(`${c.status.toUpperCase().padEnd(8)} ${c.id}\n`);
    for (const t of c.tests) process.stdout.write(`  ${t.status.padEnd(8)} ${t.file}:${t.line ?? '?'}  ${t.name}\n`);
  }
  process.stdout.write(`Written to ${out}\n`);
  return values.check && report.claims.some((c) => c.status !== 'passed') ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());

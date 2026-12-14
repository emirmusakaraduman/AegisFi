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
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

/** `test test::name ... ok` lines of libtest output. */
export function parseCargo(output: string): Map<string, Status> {
  const out = new Map<string, Status>();
  for (const m of output.matchAll(/^test test::([\w:]+) \.\.\. (ok|FAILED|ignored)/gm)) out.set(m[1]!, m[2] === 'ok' ? 'passed' : 'failed');
  return out;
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
  const { out } = run('cargo', args, ROOT);
  return { results: parseCargo(out), command: `cargo ${args.join(' ')}` };
}

function vitestResults(pkg: string, files: string[]): { results: Map<string, Status>; command: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-proof-'));
  const outFile = join(dir, 'vitest.json');
  const rel = files.map((f) => f.slice(pkg.length + 1));
  const args = ['vitest', 'run', ...rel, '--reporter=json', `--outputFile=${outFile}`];
  run('npx', args, join(ROOT, pkg));
  let json: unknown = {};
  try {
    json = JSON.parse(readFileSync(outFile, 'utf8'));
  } catch {
    json = {};
  }
  return { results: parseVitest(json), command: `cd ${pkg} && npx vitest run ${rel.join(' ')}` };
}

function main(): number {
  const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' } } });
  const out = values.out ?? join(ROOT, 'apps', 'web', 'data', 'proof.json');
  const claims = (JSON.parse(readFileSync(join(ROOT, 'scripts', 'proof', 'claims.json'), 'utf8')) as { claims: Claim[] }).claims;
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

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
 * --verify: (without --out it writes nothing) also exit 1 unless the committed apps/web/data/proof.json equals this run in
 *   everything but the run fields (generatedAt, environment, commit, repoUrl, runUrl):
 *   the same claims, the same statuses, the same test lines. Combine with --out to keep
 *   the committed file untouched. Fix a failure by running `pnpm proof` and committing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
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

/** Regex source for a test title as it can be written in a string literal with quote `q`. */
function literalFor(title: string, q: string): string {
  const escaped = title.replace(/\\/g, '\\\\').replaceAll(q, `\\${q}`);
  return escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 1-based line of the test's definition in its file, or null. cargo: `fn name(`.
 * vitest: `it(`/`test(` (also `.only`, `.skip`, `.concurrent`, ...) with the title in a
 * '...', "..." or `...` literal, which may start on the next line. A title built at
 * run time (`it.each` with %s, a template with ${...}) cannot be found: null, and the
 * caller fails loudly rather than link to the wrong line.
 */
export function testLine(source: string, t: Pick<TestRef, 'runner' | 'name'>): number | null {
  let re: RegExp;
  if (t.runner === 'cargo') {
    re = new RegExp(`(?<![\\w])fn\\s+${t.name.split('::').pop()!.replace(/[^\w]/g, '')}\\s*[(<]`);
  } else {
    const title = t.name.split(' > ').pop()!;
    const alternatives = ["'", '"', '`'].map((q) => `${q}${literalFor(title, q)}${q}`).join('|');
    re = new RegExp(`(?<![\\w.$])(?:it|test)(?:\\.(?:only|skip|concurrent|sequential|todo|fails))*\\s*\\(\\s*(?:${alternatives})`);
  }
  const m = re.exec(source);
  return m ? source.slice(0, m.index).split('\n').length : null;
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

/** Key of a vitest result: the file (relative to the package, forward slashes) plus "describe > it". */
export function vitestKey(fileInPackage: string, name: string): string {
  return fileInPackage ? `${fileInPackage.replace(/\\/g, '/')}::${name}` : name;
}

/** vitest JSON reporter: "file::describe > it" → status. `baseDir` is the package directory the reporter's absolute file names are made relative to. */
export function parseVitest(json: unknown, baseDir: string = ''): Map<string, Status> {
  const out = new Map<string, Status>();
  const files =
    (json as { testResults?: { name?: string; assertionResults?: { ancestorTitles: string[]; title: string; status: string }[] }[] }).testResults ?? [];
  for (const f of files) {
    const file = baseDir && f.name ? relative(baseDir, f.name) : (f.name ?? '');
    for (const a of f.assertionResults ?? []) out.set(vitestKey(file, [...a.ancestorTitles, a.title].join(' > ')), a.status === 'passed' ? 'passed' : 'failed');
  }
  return out;
}

/** Where a test's result is looked up in its runner's map. */
export function resultKey(t: Pick<TestRef, 'runner' | 'package' | 'file' | 'name'>): string {
  return t.runner === 'cargo' ? t.name : vitestKey(t.file.slice(t.package.length + 1), t.name);
}

/** Run fields: they differ between any two runs and are not part of the "is the committed proof current" comparison. */
const RUN_FIELDS = ['generatedAt', 'environment', 'commit', 'repoUrl', 'runUrl'] as const;

/** The proof report without its run fields. */
export function withoutRunFields<T extends object>(report: T): Omit<T, (typeof RUN_FIELDS)[number]> {
  const copy = { ...report } as Record<string, unknown>;
  for (const k of RUN_FIELDS) delete copy[k];
  return copy as Omit<T, (typeof RUN_FIELDS)[number]>;
}

/** One line per difference between the committed and the fresh report (run fields ignored); empty if they match. */
export function diffReports(committed: unknown, fresh: unknown): string[] {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      const key = (x: unknown): string => (typeof x === 'object' && x !== null && 'id' in x ? String((x as { id: unknown }).id) : '');
      if (a.every((x) => key(x)) && b.every((x) => key(x))) {
        const ids = new Set([...a.map(key), ...b.map(key)]);
        for (const id of ids) {
          const x = a.find((v) => key(v) === id);
          const y = b.find((v) => key(v) === id);
          if (x === undefined || y === undefined) out.push(`${path}[${id}]: ${x === undefined ? 'not in the committed file' : 'not in this run'}`);
          else walk(x, y, `${path}[${id}]`);
        }
      } else {
        for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`);
      }
      return;
    }
    if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k);
      return;
    }
    out.push(`${path || 'report'}: committed ${JSON.stringify(a)}, this run ${JSON.stringify(b)}`);
  };
  walk(withoutRunFields(committed as object), withoutRunFields(fresh as object), '');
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
  const results = parseVitest(json, join(ROOT, pkg));
  if (results.size === 0) explainEmpty(`vitest in ${pkg}`, code, out);
  return { results, command: `cd ${pkg} && npx vitest run ${rel.join(' ')}` };
}

function main(): number {
  const { values } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' }, verify: { type: 'boolean' } }, strict: true });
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
  const lineProblems: string[] = [];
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
        const status: Status = r.results.get(resultKey(t)) ?? 'missing';
        const line = testLine(readFileSync(join(ROOT, t.file), 'utf8'), t);
        if (line === null) lineProblems.push(`${c.id}: cannot find the definition of "${t.name}" in ${t.file} (a computed title, it.each or a rename?); the site link would point nowhere`);
        return { runner: t.runner, name: t.name, file: t.file, line, status, command: reproduce(t) };
      });
      const status: Status = tests.every((t) => t.status === 'passed') ? 'passed' : tests.some((t) => t.status === 'failed') ? 'failed' : 'missing';
      return { id: c.id, statement: c.statement, source: c.source, suite: c.suite, status, tests };
    }),
  };
  if (lineProblems.length) {
    process.stderr.write(`test definitions not found:\n${lineProblems.map((p) => `  - ${p}`).join('\n')}\n`);
    return 1;
  }
  // Read the committed file before --out can overwrite it (the default --out is that file).
  const committedPath = join(ROOT, 'apps', 'web', 'data', 'proof.json');
  let committed: unknown = null;
  if (values.verify) {
    try {
      committed = JSON.parse(readFileSync(committedPath, 'utf8'));
    } catch (e) {
      process.stderr.write(`cannot read ${committedPath}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }
  // --verify alone only compares; it never rewrites the committed file.
  const writeOut = !values.verify || values.out !== undefined;
  if (writeOut) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const c of report.claims) {
    process.stdout.write(`${c.status.toUpperCase().padEnd(8)} ${c.id}\n`);
    for (const t of c.tests) process.stdout.write(`  ${t.status.padEnd(8)} ${t.file}:${t.line ?? '?'}  ${t.name}\n`);
  }
  if (writeOut) process.stdout.write(`Written to ${out}\n`);
  if (values.verify) {
    const diffs = diffReports(committed, report);
    if (diffs.length) {
      process.stderr.write(`${committedPath} is not current (run \`pnpm proof\` and commit it):\n${diffs.slice(0, 20).map((d) => `  - ${d}`).join('\n')}${diffs.length > 20 ? `\n  ... ${diffs.length - 20} more` : ''}\n`);
      return 1;
    }
    process.stdout.write('The committed proof.json is current.\n');
  }
  return values.check && report.claims.some((c) => c.status !== 'passed') ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());

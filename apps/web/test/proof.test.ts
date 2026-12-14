import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCargo, parseVitest, testLine, validateClaims } from '../../../scripts/proof/run.ts';
import { PROOF, testHref } from '../lib/proof.ts';

const ROOT = join(__dirname, '..', '..', '..');
const claims = (JSON.parse(readFileSync(join(ROOT, 'scripts', 'proof', 'claims.json'), 'utf8')) as { claims: { id: string; statement: string; tests: { name: string }[] }[] }).claims;

describe('proof data (apps/web/data/proof.json)', () => {
  it('matches scripts/proof/claims.json: rerun `pnpm proof` after editing a claim', () => {
    expect(PROOF.claims.map((c) => [c.id, c.statement, c.tests.map((t) => t.name)])).toEqual(claims.map((c) => [c.id, c.statement, c.tests.map((t) => t.name)]));
  });

  it('a claim is passed only when every test behind it passed', () => {
    for (const c of PROOF.claims) expect(c.status === 'passed').toBe(c.tests.every((t) => t.status === 'passed'));
  });

  it('every test still exists at the recorded line', () => {
    for (const c of PROOF.claims) {
      for (const t of c.tests) expect(testLine(readFileSync(join(ROOT, t.file), 'utf8'), t), `${t.file} ${t.name}`).toBe(t.line);
    }
  });

  it('links to the test on the repository host only when the run knew the repository', () => {
    const t = PROOF.claims[0]!.tests[0]!;
    expect(testHref({ ...PROOF, repoUrl: null }, t)).toBeNull();
    expect(testHref({ ...PROOF, repoUrl: 'https://github.com/o/r', commit: 'abc' }, t)).toBe(`https://github.com/o/r/blob/abc/${t.file}#L${t.line}`);
  });
});

describe('proof runner parsers', () => {
  it('reads libtest lines; a test that did not run is absent (reported as missing)', () => {
    const r = parseCargo('running 2 tests\ntest test::a_ok ... ok\ntest test::b_bad ... FAILED\n\ntest result: FAILED. 1 passed; 1 failed');
    expect([...r]).toEqual([
      ['a_ok', 'passed'],
      ['b_bad', 'failed'],
    ]);
    expect(r.get('renamed')).toBeUndefined();
  });

  it('reads the vitest JSON reporter as "describe > it"', () => {
    const r = parseVitest({ testResults: [{ assertionResults: [{ ancestorTitles: ['hold'], title: 'stays liquidatable', status: 'passed' }, { ancestorTitles: ['x', 'y'], title: 'z', status: 'failed' }] }] });
    expect(r.get('hold > stays liquidatable')).toBe('passed');
    expect(r.get('x > y > z')).toBe('failed');
    expect(parseVitest({}).size).toBe(0);
  });

  it('finds the line of a Rust fn and of a vitest it()', () => {
    const rs = '#[test]\nfn other() {}\n#[test]\nfn the_one() {\n}';
    expect(testLine(rs, { runner: 'cargo', name: 'the_one' })).toBe(4);
    expect(testLine("describe('d', () => {\n  it('it\\'s here', () => {});\n});", { runner: 'vitest', name: "d > it's here" })).toBe(2);
    expect(testLine(rs, { runner: 'cargo', name: 'gone' })).toBeNull();
  });
});

describe('proof runner: claims file validation', () => {
  const root = join(import.meta.dirname, '..', '..', '..');
  const test = { runner: 'vitest' as const, package: 'apps/web', file: 'apps/web/test/proof.test.ts', name: 'x > y' };
  const claim = (over: Record<string, unknown> = {}) => ({ id: 'a', statement: 's', source: 's', suite: 's', tests: [test], ...over });

  it('accepts the committed claims', () => {
    const claims = (JSON.parse(readFileSync(join(root, 'scripts', 'proof', 'claims.json'), 'utf8')) as { claims: Parameters<typeof validateClaims>[0] }).claims;
    expect(validateClaims(claims, root)).toEqual([]);
  });

  it('refuses an empty claim, a repeated id, a missing file and a file outside its package', () => {
    expect(validateClaims([claim({ tests: [] })], root).join()).toContain('no tests');
    expect(validateClaims([claim(), claim()], root).join()).toContain('used twice');
    expect(validateClaims([claim({ tests: [{ ...test, file: 'apps/web/test/nope.test.ts' }] })], root).join()).toContain('does not exist');
    expect(validateClaims([claim({ tests: [{ ...test, file: 'packages/analyzer/x.ts' }] })], root).join()).toContain('not inside package');
  });

  it('an ignored cargo test is missing, not failed', () => {
    expect(parseCargo('test test::a ... ignored\n').get('a')).toBe('missing');
  });
});

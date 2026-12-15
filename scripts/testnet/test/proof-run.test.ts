import { describe, expect, it } from 'vitest';
import { diffReports, parseVitest, resultKey, testLine, withoutRunFields } from '../../proof/run.ts';

describe('proof runner', () => {
  it('keys vitest results by file as well as title: the same title in two files does not collide', () => {
    const json = {
      testResults: [
        { name: '/pkg/test/a.test.ts', assertionResults: [{ ancestorTitles: ['d'], title: 'same', status: 'passed' }] },
        { name: '/pkg/test/b.test.ts', assertionResults: [{ ancestorTitles: ['d'], title: 'same', status: 'failed' }] },
      ],
    };
    const r = parseVitest(json, '/pkg');
    const t = (file: string) => ({ runner: 'vitest' as const, package: 'pkg', file: `pkg/${file}`, name: 'd > same' });
    expect(r.get(resultKey(t('test/a.test.ts')))).toBe('passed');
    expect(r.get(resultKey(t('test/b.test.ts')))).toBe('failed');
  });

  it('finds it(), test(), modifiers, all quote styles, and a title on the next line', () => {
    const src = [
      "describe('d', () => {",
      "  it('single', () => {});",
      '  test("double", () => {});',
      '  it.only(`template`, () => {});',
      '  it.skip(',
      "    'next line',",
      '    () => {},',
      '  );',
      "  it('it\\'s escaped', () => {});",
      "  expect(/x/.test('not a test')).toBe(true);",
      '});',
    ].join('\n');
    const at = (name: string) => testLine(src, { runner: 'vitest', name });
    expect(at('d > single')).toBe(2);
    expect(at('d > double')).toBe(3);
    expect(at('d > template')).toBe(4);
    expect(at('d > next line')).toBe(5);
    expect(at("d > it's escaped")).toBe(9);
    expect(at('d > not a test')).toBeNull();
  });

  it('cannot find a computed title (it.each, a template with an expression): null, so the runner fails loudly', () => {
    const src = `it.each([1, 2])('case %s', () => {});\nit(\`n $` + '{1}`, () => {});';
    expect(testLine(src, { runner: 'vitest', name: 'case 1' })).toBeNull();
    expect(testLine(src, { runner: 'vitest', name: 'n 1' })).toBeNull();
  });

  it('finds a Rust fn only as a whole word', () => {
    const rs = 'fn not_the_one() {}\nfn the_one() {}\n';
    expect(testLine(rs, { runner: 'cargo', name: 'the_one' })).toBe(2);
    expect(testLine('fn the_one_two() {}', { runner: 'cargo', name: 'the_one' })).toBeNull();
  });

  it('compares everything but the run fields', () => {
    const base = { generatedAt: 'a', environment: 'local', commit: null, repoUrl: null, runUrl: null, claims: [{ id: 'x', status: 'passed', tests: [{ line: 10, status: 'passed' }] }] };
    const run = { ...base, generatedAt: 'b', environment: 'ci', commit: 'abc', runUrl: 'u' };
    expect(withoutRunFields(run)).toEqual({ claims: base.claims });
    expect(diffReports(base, run)).toEqual([]);
    const moved = { ...run, claims: [{ id: 'x', status: 'passed', tests: [{ line: 12, status: 'passed' }] }] };
    expect(diffReports(base, moved)).toEqual(['claims[x].tests[0].line: committed 10, this run 12']);
    const extra = { ...run, claims: [...run.claims, { id: 'y' }] };
    expect(diffReports(base, extra)).toEqual(['claims[y]: not in the committed file']);
  });
});

import { describe, expect, it } from 'vitest';
import { DICTS, fmt } from '../lib/i18n.tsx';

/** The shape of a value: keys of objects, lengths of arrays, `{placeholders}` of strings. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(shape);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]));
  return typeof v === 'string' ? (v.match(/\{\w+\}/g) ?? []).sort() : typeof v;
}

describe('landing dictionary', () => {
  it('Turkish has the same keys, list lengths and placeholders as English', () => {
    expect(shape(DICTS.tr)).toEqual(shape(DICTS.en));
  });

  it('technical terms are not translated', () => {
    for (const term of ['c_factor', 'supply cap', 'SEP-40']) expect(JSON.stringify(DICTS.tr)).toContain(term);
  });

  it('fills placeholders', () => {
    expect(fmt('{n} scenarios', { n: 23 })).toBe('23 scenarios');
  });
});

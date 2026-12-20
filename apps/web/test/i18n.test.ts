import { describe, expect, it } from 'vitest';
import { fmt } from '../lib/i18n.tsx';

describe('landing dictionary', () => {
  it('fills placeholders', () => {
    expect(fmt('{n} scenarios', { n: 23 })).toBe('23 scenarios');
  });
});

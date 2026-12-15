import { describe, expect, it } from 'vitest';
import { UsageError, parseFlags } from '../../build/flags.ts';

describe('strict flags', () => {
  it('accepts the allowed flags and none', () => {
    expect([...parseFlags(['--check'], ['check', 'write'])]).toEqual(['check']);
    expect(parseFlags([], ['check']).size).toBe(0);
  });
  it('rejects a typo such as --chek, an unknown flag and a positional', () => {
    expect(() => parseFlags(['--chek'], ['check'])).toThrow(UsageError);
    expect(() => parseFlags(['--chek'], ['check'])).toThrow(/allowed: --check/);
    expect(() => parseFlags(['check'], ['check'])).toThrow(UsageError);
    expect(() => parseFlags(['--check=yes'], ['check'])).toThrow(UsageError);
  });
});

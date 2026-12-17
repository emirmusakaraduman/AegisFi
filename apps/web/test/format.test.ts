import { describe, expect, it } from 'vitest';
import { bpsText, duration } from '../components/format.ts';

describe('parameter units', () => {
  it('shows basis points as percentages with the direction', () => {
    expect(bpsText(200, '+')).toBe('+2%');
    expect(bpsText(2000, '+')).toBe('+20%');
    expect(bpsText(1000, '−')).toBe('−10%');
    expect(bpsText(50)).toBe('0.5%');
    expect(bpsText(null)).toBe('–');
  });
  it('shows seconds as a readable duration', () => {
    expect(duration(3600)).toBe('1 h');
    expect(duration(900)).toBe('15 min');
    expect(duration(45)).toBe('45 s');
    expect(duration(5400)).toBe('1 h 30 min');
  });
});

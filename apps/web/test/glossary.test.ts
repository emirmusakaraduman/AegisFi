import { describe, expect, it } from 'vitest';
import { GLOSSARY, explain } from '../lib/glossary.ts';
import { signingSummary, type SigningStep } from '../lib/signing.ts';

const STEPS: SigningStep[] = [
  { id: 'fund', title: 'Fund the account', by: 'friendbot' },
  { id: 'deploy', title: 'Deploy the pool', by: 'wallet' },
  { id: 'set', title: 'Set a reserve', by: 'wallet' },
  { id: 'lp', title: 'Receive LP tokens', by: 'service' },
];

describe('glossary', () => {
  it('explains the parameter names the screens show', () => {
    for (const k of ['c_factor', 'l_factor', 'supply_cap', 'max_util', 'min_collateral', 'B_max', 'NAV', 'on-ice', 'backstop']) {
      expect(explain(k), k).toMatch(/\S{3}/);
    }
  });

  it('keeps each entry short enough for a tooltip and ends it with a full stop', () => {
    for (const [k, v] of Object.entries(GLOSSARY) as [string, string][]) {
      expect(v.length, k).toBeLessThan(260);
      expect(v.endsWith('.'), k).toBe(true);
    }
  });

  it('knows nothing about an unknown name', () => {
    expect(explain('nope')).toBeNull();
  });
});

describe('signingSummary', () => {
  it('counts only the steps the wallet signs', () => {
    const s = signingSummary(STEPS);
    expect(s.wallet).toEqual(['Deploy the pool', 'Set a reserve']);
    expect(s.service).toEqual(['Receive LP tokens']);
    expect(s.friendbot).toEqual(['Fund the account']);
    expect(s.headline).toBe('Your wallet will be asked to sign 2 transactions, one at a time.');
  });

  it('drops finished steps and says so when nothing is left', () => {
    expect(signingSummary(STEPS, new Set(['deploy'])).headline).toBe('Your wallet will be asked to sign 1 transaction, one at a time.');
    const none = signingSummary(STEPS, new Set(['deploy', 'set']));
    expect(none.wallet).toEqual([]);
    expect(none.headline).toBe('Nothing is left for your wallet to sign.');
  });
});

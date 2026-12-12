import { describe, expect, it } from 'vitest';
import { GLOSSARY, GLOSSARY_TR, explain } from '../lib/glossary.ts';
import { STEP_TITLES_TR, signingSummary, type SigningStep } from '../lib/signing.ts';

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
    for (const [k, v] of Object.entries(GLOSSARY)) {
      expect(v.length, k).toBeLessThan(260);
      expect(v.endsWith('.'), k).toBe(true);
    }
  });

  it('knows nothing about an unknown name', () => {
    expect(explain('nope')).toBeNull();
  });
});

describe('Turkish glossary and signing text', () => {
  it('has an entry for every English one, with the same technical names left alone', () => {
    expect(Object.keys(GLOSSARY_TR).sort()).toEqual(Object.keys(GLOSSARY).sort());
    for (const [k, v] of Object.entries(GLOSSARY_TR)) {
      expect(v.length, k).toBeLessThan(300);
      expect(v.endsWith('.'), k).toBe(true);
    }
    expect(GLOSSARY_TR['B_max']).toContain('supply_cap × fiyat tavanı × c_factor');
    expect(explain('c_factor', 'tr')).toBe(GLOSSARY_TR['c_factor']);
    expect(explain('c_factor')).toBe(GLOSSARY['c_factor']);
    expect(explain('nope', 'tr')).toBeNull();
  });

  it('translates the step titles by id and the headline, and falls back to English for an unknown step', () => {
    const steps: SigningStep[] = [...Object.keys(STEP_TITLES_TR).map((id) => ({ id, title: id, by: 'wallet' as const })), { id: 'other', title: 'Other', by: 'wallet' }];
    const s = signingSummary(steps, new Set(), 'tr');
    expect(s.wallet[0]).toBe(STEP_TITLES_TR['fund']);
    expect(s.wallet.at(-1)).toBe('Other');
    expect(s.headline).toBe('Cüzdanından 11 işlemi tek tek imzalaması istenecek.');
    expect(signingSummary([], new Set(), 'tr').headline).toBe('Cüzdanının imzalayacağı bir şey kalmadı.');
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

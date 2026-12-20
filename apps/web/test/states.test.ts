import { describe, expect, it } from 'vitest';
import { explain } from '../components/states.tsx';

describe('explain: raw errors become what happened and what to do', () => {
  const cases: [string, string][] = [
    ['HTTP 429 Too Many Requests', 'rate'],
    ['TypeError: Failed to fetch', 'reach'],
    ['Freighter is not installed', 'Freighter'],
    ['Freighter is on PUBLIC. Switch it to testnet', 'wrong network'],
    ['421 unknown host', 'not allowed'],
    ['400 asset not found', 'input'],
    ['kaboom', 'wrong'],
  ];
  for (const [raw, word] of cases) {
    it(`"${raw}" gets a plain title and a hint`, () => {
      const e = explain(raw);
      expect(e.title.toLowerCase()).toContain(word.toLowerCase());
      expect(e.hint.length).toBeGreaterThan(10);
    });
  }

  it('never echoes the raw message into the title or hint', () => {
    const raw = 'secret-looking-token-SABCDEF';
    const r = explain(raw);
    expect(r.title + r.hint).not.toContain(raw);
  });
});

describe('wrong-network detection', () => {
  it('only a real Freighter network message counts, not any error that mentions testnet or network', () => {
    expect(explain('Freighter is on PUBLIC. Switch it to Testnet: AegisFi deploys on testnet only.').title).toMatch(/wrong network/i);
    expect(explain('Stellar testnet transaction failed: tx_bad_seq').title).not.toMatch(/wrong network/i);
    expect(explain('testnet account not funded').title).not.toMatch(/wrong network/i);
  });
});

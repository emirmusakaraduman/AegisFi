import { describe, expect, it } from 'vitest';
import { explain } from '../components/states.tsx';

describe('explain: raw errors become what happened and what to do', () => {
  const cases: [string, string][] = [
    ['HTTP 429 Too Many Requests', 'sınırlıyor'],
    ['TypeError: Failed to fetch', 'Ağa ulaşılamadı'],
    ['Freighter is not installed', 'Freighter kullanılamıyor'],
    ['Switch Freighter to testnet network', 'yanlış ağda'],
    ['421 unknown host', 'izin verilmiyor'],
    ['400 asset not found', 'kabul edilmedi'],
    ['kaboom', 'ters gitti'],
  ];
  for (const [raw, tr] of cases) {
    it(`"${raw}" has Turkish and English wording`, () => {
      const t = explain(raw, 'tr');
      const e = explain(raw, 'en');
      expect(t.title).toContain(tr);
      expect(t.hint.length).toBeGreaterThan(10);
      expect(e.title).not.toBe(t.title);
    });
  }

  it('never echoes the raw message into the title or hint', () => {
    const raw = 'secret-looking-token-SABCDEF';
    const r = explain(raw, 'tr');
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

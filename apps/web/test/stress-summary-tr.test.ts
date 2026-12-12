import { describe, expect, it } from 'vitest';
import { exampleCard, recommendFor, simulateFor } from '../lib/server/analysis.ts';
import { summarize } from '../lib/stress-summary.ts';
import { GROUPS_ORDER } from '../lib/stress-summary.ts';
import { LABEL_TR, knows, rowInTurkish, tr } from '../lib/stress-summary-tr.ts';

describe('Turkish stress summary', () => {
  const card = exampleCard();
  const report = recommendFor({ card, liquidationDays: 1, targetPoolSizeUsd: 1_000_000, referenceNavUsd: 1.08, backstopUsd: 50_000, usesAegisAdapter: true, liquidatorAuthorizationPlanned: true, edits: {} });
  const rows = summarize(simulateFor(card, report).scenarios);

  it('has a Turkish sentence for every name, note and outcome of every scenario', () => {
    const missing: string[] = [];
    for (const r of rows) {
      for (const s of [r.name, r.with.text, r.without?.text, r.baselineNote]) if (s && !knows(s)) missing.push(`${r.id}: ${s}`);
    }
    expect(missing).toEqual([]);
  });

  it('translates every group title and blurb and every label', () => {
    for (const g of GROUPS_ORDER) for (const s of [g.title, g.blurb]) expect(knows(s), s).toBe(true);
    for (const l of Object.values(LABEL_TR)) expect(l).toMatch(/\S/);
  });

  it('keeps the numbers when it rewrites a sentence', () => {
    expect(tr('Attacker borrows $1,000,197')).toBe('Saldırgan $1,000,197 borçlanır');
    expect(tr('Liquidations stopped for 2 h 5 min (worst case)')).toBe('Likidasyonlar 2 sa 5 dk durdu (en kötü durum)');
    expect(tr('A sentence nobody wrote')).toBe('A sentence nobody wrote');
  });

  it('rewrites a whole row', () => {
    const t = rowInTurkish(rows[0]!);
    expect(t.name).not.toBe(rows[0]!.name);
    expect(t.with.value).toBe(rows[0]!.with.value);
  });
});

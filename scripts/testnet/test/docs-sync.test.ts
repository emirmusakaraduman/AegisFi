import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { END as DEP_END, START as DEP_START, applyTable, renderTable, type Deployment } from '../../docs/sync-addresses.ts';
import { END as IDX_END, START as IDX_START, anchorOf, applyIndex, headingsOf, renderIndex } from '../../docs/sync-interfaces-index.ts';

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');

const DEPLOYMENT: Deployment = {
  network: 'testnet',
  design: 'D19',
  wasmHashesReadFromChain: '2026-12-12',
  contracts: { guardedPool: { id: 'CPOOL' }, aegisAdapter: { id: 'CADAPTER' } },
  accounts: { guardian: { id: 'GGUARD' } },
};

describe('README address table', () => {
  it('lists each recorded address with an explorer link, in label order', () => {
    const t = renderTable(DEPLOYMENT);
    expect(t).toContain('Current deployment (testnet, wasm hashes read 2026-12-12): D19.');
    expect(t).toContain('| Guarded Blend v2 pool | [`CPOOL`](https://stellar.expert/explorer/testnet/contract/CPOOL) |');
    expect(t).toContain('| Guardian | [`GGUARD`](https://stellar.expert/explorer/testnet/account/GGUARD) |');
    expect(t.indexOf('CPOOL')).toBeLessThan(t.indexOf('CADAPTER'));
  });

  it('refuses an address that has no label', () => {
    expect(() => renderTable({ ...DEPLOYMENT, contracts: { ...DEPLOYMENT.contracts, newThing: { id: 'CNEW' } } })).toThrow(/newThing/);
  });

  it('replaces only the marked block and keeps CRLF line endings', () => {
    const readme = `intro\r\n${DEP_START}\r\nold\r\n${DEP_END}\r\noutro\r\n`;
    const out = applyTable(readme, 'NEW');
    expect(out).toBe(`intro\r\n${DEP_START}\r\nNEW\r\n${DEP_END}\r\noutro\r\n`);
    expect(() => applyTable('no markers', 'x')).toThrow(/markers/);
  });

  it('matches the committed README (run scripts/docs/sync-addresses.ts after a redeploy)', () => {
    const d = JSON.parse(read('artifacts/deployment.json')) as Deployment;
    const readme = read('README.md');
    expect(applyTable(readme, renderTable(d))).toBe(readme);
  });
});

describe('INTERFACES index', () => {
  it('builds GitHub anchors', () => {
    expect(anchorOf('2. Blend v2 pool → oracle calls')).toBe('2-blend-v2-pool--oracle-calls');
    expect(anchorOf('7. SEP-40')).toBe('7-sep-40');
  });

  it('reads numbered second-level headings only', () => {
    const hs = headingsOf('# T\r\n## 0. Sources\r\n### 0.1 x\r\n## 1. Next one\r\ntext');
    expect(hs.map((h) => [h.n, h.title])).toEqual([[0, 'Sources'], [1, 'Next one']]);
  });

  it('fails when a topic names a section that is not there', () => {
    expect(() => renderIndex('## 0. Sources')).toThrow(/§2/);
  });

  it('replaces the marked block', () => {
    expect(applyIndex(`a\n${IDX_START}\nold\n${IDX_END}\nb\n`, 'NEW')).toBe(`a\n${IDX_START}\nNEW\n${IDX_END}\nb\n`);
  });

  it('matches the committed docs/INTERFACES.md (run scripts/docs/sync-interfaces-index.ts after editing headings)', () => {
    const md = read('docs/INTERFACES.md');
    expect(applyIndex(md, renderIndex(md))).toBe(md);
  });
});

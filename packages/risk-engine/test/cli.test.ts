import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputError } from '@aegisfi/analyzer';
import { describe, expect, it, vi } from 'vitest';
import { main, parseCliArgs, runRequest, summary } from '../src/cli.ts';
import { makeCard } from './fixtures.ts';

describe('risk engine CLI', () => {
  it('parses arguments into assumptions', () => {
    const req = parseCliArgs(['--card', 'c.json', '--liquidation-days', '2', '--pool-size-usd', '500000', '--uses-adapter', 'true', '--reference-nav', '1.08', '--daily-volatility', '0.01', '--backstop-usd', '0'])!;
    expect(req.assumptions).toEqual({
      liquidationDays: 2,
      targetPoolSizeUsd: 500_000,
      plannedSetup: { usesAegisAdapter: true, referenceNavUsd: 1.08 },
      dailyVolatility: 0.01,
      backstopUsd: 0,
    });
    expect(parseCliArgs(['--help'])).toBeNull();
  });

  it('rejects bad input as InputError', () => {
    expect(() => parseCliArgs([])).toThrow(InputError);
    expect(() => parseCliArgs(['--card', 'c.json', '--pool-size-usd', '1'])).toThrow(/--liquidation-days is required/);
    expect(() => parseCliArgs(['--card', 'c.json', '--liquidation-days', 'x', '--pool-size-usd', '1'])).toThrow(/positive number/);
    expect(() => parseCliArgs(['--card', 'c.json', '--liquidation-days', '1', '--pool-size-usd', '1', '--uses-adapter', 'yes'])).toThrow(/true or false/);
    expect(() => parseCliArgs(['--nope'])).toThrow(InputError);
    expect(() => parseCliArgs(['--card', 'c.json', '--liquidation-days', '1', '--pool-size-usd', '1', '--backstop-usd=-5'])).toThrow(/non-negative/);
  });

  it('writes the report and exits 0; bad cards exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-risk-'));
    const cardPath = join(dir, 'card.json');
    writeFileSync(cardPath, JSON.stringify(makeCard()));
    const out = join(dir, 'report.json');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(main(['--card', cardPath, '--liquidation-days', '1', '--pool-size-usd', '1000000', '--out', out])).toBe(0);
      const report = JSON.parse(readFileSync(out, 'utf8'));
      expect(report.verdict.status).toBe('RECOMMENDED');
      expect(String(stderr.mock.calls.map((c) => c[0]).join(''))).toContain('c_factor');
      expect(String(stderr.mock.calls.map((c) => c[0]).join(''))).toContain('window_secs 3600');

      writeFileSync(cardPath, JSON.stringify({ ...makeCard(), schemaVersion: '1.0.0' }));
      expect(main(['--card', cardPath, '--liquidation-days', '1', '--pool-size-usd', '1'])).toBe(2);
      expect(main(['--card', join(dir, 'missing.json'), '--liquidation-days', '1', '--pool-size-usd', '1'])).toBe(2);
    } finally {
      stderr.mockRestore();
    }
  });

  it('summarizes a refusal without parameters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aegis-risk-'));
    const cardPath = join(dir, 'card.json');
    writeFileSync(cardPath, JSON.stringify(makeCard({ clawback: true, usesAdapter: false })));
    const report = runRequest(parseCliArgs(['--card', cardPath, '--liquidation-days', '1', '--pool-size-usd', '1000'])!);
    expect(summary(report)).toMatch(/^Verdict {3}NOT_ELIGIBLE: This token cannot be collateral/);
  });
});

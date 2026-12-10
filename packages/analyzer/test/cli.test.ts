/** CLI argument handling. Every case here fails before any network call. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { USTRY, USTRY_SAC } from './fixtures.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60_000 });
}

describe('analyzer CLI', () => {
  it('prints usage with --help', () => {
    const r = cli('--help');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: analyze');
    expect(r.stdout).toContain('--asset-class');
  });

  it.each([
    [[], /exactly one of --asset or --contract/],
    [['--asset', USTRY, '--contract', USTRY_SAC], /exactly one of --asset or --contract/],
    [['--asset', 'USTRY'], /Expected CODE:ISSUER/],
    [['--asset', USTRY, '--network', 'futurenet'], /--network must be mainnet or testnet/],
    [['--asset', USTRY, '--asset-class', 'bond'], /--asset-class must be one of/],
    [['--asset', USTRY, '--uses-adapter', 'yes'], /--uses-adapter must be true or false/],
    [['--asset', USTRY, '--reference-nav', '0'], /--reference-nav must be a positive number/],
    [['--asset', USTRY, '--bogus'], /Unknown option '--bogus'/],
  ])('exits with code 2 on bad input %j', (args, message) => {
    const r = cli(...args);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(message);
    expect(r.stdout).toBe('');
  });
});

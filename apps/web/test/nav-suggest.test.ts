import { describe, expect, it } from 'vitest';
import { BadRequest } from '../lib/server/analysis.ts';
import { NAV_OLD_AFTER_SECS, parseNavRequest, toSuggestion } from '../lib/server/nav-suggest.ts';

const USTRY = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';

describe('nav suggestion', () => {
  it('turns a feed record into a USD value with its age', () => {
    const s = toSuggestion({ price: 1_093_000_000n, timestamp: 1_000n }, 8, 1_000 + 3600);
    expect(s).toMatchObject({ source: 'RedStone', valueUsd: 10.93, ageSecs: 3600, old: false });
  });
  it('flags a record older than 24 h', () => {
    expect(toSuggestion({ price: 100_000_000n, timestamp: 0n }, 8, NAV_OLD_AFTER_SECS + 1)?.old).toBe(true);
  });
  it('gives nothing for a missing, zero or malformed record', () => {
    expect(toSuggestion(null, 8, 10)).toBeNull();
    expect(toSuggestion({ price: 0n, timestamp: 5n }, 8, 10)).toBeNull();
    expect(toSuggestion({ price: 1n }, 8, 10)).toBeNull();
  });
  it('accepts only a contract address', () => {
    expect(parseNavRequest({ contractId: USTRY })).toBe(USTRY);
    expect(() => parseNavRequest({ contractId: 'nope' })).toThrow(BadRequest);
    expect(() => parseNavRequest(null)).toThrow(BadRequest);
  });
});

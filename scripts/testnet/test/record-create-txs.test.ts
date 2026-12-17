import { describe, expect, it } from 'vitest';
import { pickCreateTx } from '../src/record-create-txs.ts';

const op = (t: string, hash: string, type = 'invoke_host_function') => ({ type, created_at: t, transaction_hash: hash });

describe('pickCreateTx', () => {
  it('takes the single host-function op closed in the creation second', () => {
    const ops = [op('2026-12-15T09:45:18Z', 'a'), op('2026-12-15T09:45:13Z', 'b')];
    expect(pickCreateTx(ops, Date.parse('2026-12-15T09:45:18Z') / 1000)).toBe('a');
  });
  it('gives null for none or several', () => {
    const t = Date.parse('2026-12-15T09:45:18Z') / 1000;
    expect(pickCreateTx([op('2026-12-15T09:45:13Z', 'b')], t)).toBeNull();
    expect(pickCreateTx([op('2026-12-15T09:45:18Z', 'a'), op('2026-12-15T09:45:18Z', 'c')], t)).toBeNull();
    expect(pickCreateTx([op('2026-12-15T09:45:18Z', 'a', 'payment')], t)).toBeNull();
  });
});

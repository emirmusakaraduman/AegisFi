import { Account, BASE_FEE, Contract, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { describeTransaction } from '../lib/server/preview.ts';

const GUARD = 'CDAQJI3UBTF5QET3P6J2DFSK5ZJ7U77SZIIPXMFCHDRT65GOYJ2H5FIO';
const build = (ops: ReturnType<Contract['call']>[], passphrase = Networks.TESTNET) => {
  const b = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), { fee: BASE_FEE, networkPassphrase: passphrase }).setTimeout(60);
  for (const o of ops) b.addOperation(o);
  return b.build();
};

describe('describeTransaction', () => {
  it('reads the contract, function and arguments back from the transaction', () => {
    const who = Keypair.random().publicKey();
    const tx = build([new Contract(GUARD).call('cancel_pool_admin', nativeToScVal(who, { type: 'address' }), nativeToScVal(7n, { type: 'i128' }))]);
    const p = describeTransaction(tx, { [GUARD]: 'pool-guard' });
    expect(p.network).toBe('testnet');
    expect(p.source).toBe(tx.source);
    expect(p.calls).toEqual([{ contract: GUARD, label: 'pool-guard', fn: 'cancel_pool_admin', args: [who, '7'] }]);
    expect(p.otherOperations).toBe(0);
  });
  it('leaves the label empty for a contract it does not know', () => {
    expect(describeTransaction(build([new Contract(GUARD).call('apply_pool_admin')])).calls[0]!.label).toBeNull();
  });
  it('marks another network', () => {
    expect(describeTransaction(build([new Contract(GUARD).call('x')], Networks.PUBLIC)).network).toBe('other');
  });
  it('counts operations that are not contract calls', () => {
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.bumpSequence({ bumpTo: '10' }))
      .addOperation(new Contract(GUARD).call('apply_pool_admin'))
      .setTimeout(60)
      .build();
    const p = describeTransaction(tx);
    expect(p.otherOperations).toBe(1);
    expect(p.calls).toHaveLength(1);
  });
});

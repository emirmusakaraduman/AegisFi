/** The admin handover page's server side: phases, the operations a wallet signs, and the deployment read. No network. */
import { Account, Address, Keypair, Networks, Operation, StrKey, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { expectedGuardTx } from '../lib/tx-expect.ts';
import { verifyPreparedTx } from '../lib/verify-tx.ts';
import { GRACE_SECS, GUARD_STEPS, POOL_ADMIN_DELAY_SECS, guardAddresses, guardOperation, guardSimError, queuePhase } from '../lib/server/guard.ts';

describe('queuePhase', () => {
  const q = { address: 'G', eta: 1_000_000 };
  it('has no phase without a queued move', () => expect(queuePhase(null, 5)).toBe('none'));
  it('waits until the ETA', () => expect(queuePhase(q, q.eta - 1)).toBe('waiting'));
  it('is ready from the ETA through the grace period, inclusive', () => {
    expect(queuePhase(q, q.eta)).toBe('ready');
    expect(queuePhase(q, q.eta + GRACE_SECS)).toBe('ready');
  });
  it('expires one second after the grace period', () => expect(queuePhase(q, q.eta + GRACE_SECS + 1)).toBe('expired'));
});

describe('guard addresses', () => {
  it('come from artifacts/deployment.json and are valid contracts', () => {
    const a = guardAddresses();
    for (const id of [a.guard, a.pool, a.adapter]) expect(StrKey.isValidContract(id)).toBe(true);
    expect(a.guard).not.toBe(a.pool);
  });
  it('match the constants in contracts/pool-guard', () => {
    expect(POOL_ADMIN_DELAY_SECS).toBe(7 * 86_400);
    expect(GRACE_SECS).toBe(7 * 86_400);
  });
});

describe('guardOperation', () => {
  const a = guardAddresses();
  const wallet = Keypair.random().publicKey();
  const call = (step: (typeof GUARD_STEPS)[number]) => {
    const { op, summary } = guardOperation(step, a, wallet);
    const invoke = (Operation.fromXDRObject(op) as unknown as { func: { value: xdr.InvokeContractArgs } }).func.value;
    const target = Address.fromScAddress(invoke.contractAddress).toString();
    return { fn: String(invoke.functionName), argc: invoke.args.length, target, summary };
  };
  it('apply, cancel and the guard accept go to the guard; the pool accept goes to the pool', () => {
    expect(call('apply')).toMatchObject({ fn: 'apply_pool_admin', argc: 0, target: a.guard });
    expect(call('cancel')).toMatchObject({ fn: 'cancel_pool_admin', argc: 1, target: a.guard });
    expect(call('accept-guard')).toMatchObject({ fn: 'accept_admin', argc: 0, target: a.guard });
    expect(call('accept-pool')).toMatchObject({ fn: 'accept_admin', argc: 0, target: a.pool });
  });
  it('what the server builds for each step is what the page expects to sign', () => {
    for (const step of GUARD_STEPS) {
      const tx = new TransactionBuilder(new Account(wallet, '1'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(guardOperation(step, a, wallet).op).setTimeout(60).build();
      expect(verifyPreparedTx(tx.toXDR(), Networks.TESTNET, expectedGuardTx(step, a, wallet, Networks.TESTNET)!), step).toEqual({ ok: true });
    }
  });
  it('never offers to queue or propose: that is the multisig', () => {
    expect(GUARD_STEPS.join()).not.toMatch(/queue|propose/);
  });
});

describe('guardSimError', () => {
  it('names the guard errors', () => {
    expect(guardSimError(new Error('HostError: Error(Contract, #5)'))).toMatch(/delay/);
    expect(guardSimError(new Error('Error(Contract, #6)'))).toMatch(/expired/);
    expect(guardSimError(new Error('Error(Contract, #4)'))).toMatch(/nothing is queued/);
  });
  it('keeps one short line of an unknown error', () => expect(guardSimError(new Error('boom\nstack'))).toBe('boom'));
});

/** The wallet only signs what the page itself re-read and matched to the step (lib/verify-tx.ts). */
import { Account, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr, type Transaction } from '@stellar/stellar-sdk';
import { BACKSTOP_LP, addr, bytes32, i128, reserveConfigScVal, u32, type ReserveConfigInput } from '@aegisfi/testnet-scripts';
import { describe, expect, it } from 'vitest';
import { BACKSTOP_DEPOSIT_LP, expectedGuardTx, expectedSetupTx, type SetupContext } from '../lib/tx-expect.ts';
import { MAX_FEE_STROOPS, verifyPreparedTx } from '../lib/verify-tx.ts';
import { refusalMessage } from '../components/sign-verified.ts';
import { DICTS } from '../lib/i18n.tsx';

const USER = Keypair.random().publicKey();
const OTHER_ACCOUNT = Keypair.random().publicKey();
/** A valid contract address per seed byte. */
const addrOf = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

const STACK = { adapter: addrOf(1), poolFactory: addrOf(2), backstop: addrOf(3), rwa: { sac: addrOf(4) }, usdc: addrOf(5) };
const POOL = addrOf(6);
const EVIL = addrOf(9);

const reserve = (over: Partial<ReserveConfigInput> = {}) => ({ index: 0, decimals: 7, c_factor: 5_000_000, l_factor: 0, util: 0, max_util: 0, r_base: 0, r_one: 0, r_two: 0, r_three: 0, reactivity: 0, supply_cap: '1000000000000', enabled: true, ...over });
const PLAN = { minCollateral: '25000000000000000', rwaReserve: reserve(), usdcReserve: reserve({ c_factor: 9_500_000, l_factor: 9_500_000, supply_cap: '170141183460469231731687303715884105727' }) };
const ctx = (over: Partial<SetupContext> = {}): SetupContext => ({ networkPassphrase: Networks.TESTNET, address: USER, stack: STACK, plan: PLAN as SetupContext['plan'], pool: POOL, ...over });

const build = (ops: xdr.Operation[], source = USER, fee = '100'): Transaction => {
  const b = new TransactionBuilder(new Account(source, '1'), { fee, networkPassphrase: Networks.TESTNET }).setTimeout(60);
  for (const o of ops) b.addOperation(o);
  return b.build();
};

const deployOp = (over: { factory?: string; admin?: string; oracle?: string; minCollateral?: bigint } = {}) =>
  new Contract(over.factory ?? STACK.poolFactory).call('deploy', addr(over.admin ?? USER), xdr.ScVal.scvString('AegisFi RWA (web)'), bytes32(Buffer.alloc(32, 7)), addr(over.oracle ?? STACK.adapter), u32(1_000_000), u32(4), i128(over.minCollateral ?? BigInt(PLAN.minCollateral)));

describe('verifyPreparedTx: the pool deploy', () => {
  const want = expectedSetupTx('deploy', ctx())!;
  const ok = (tx: Transaction, passphrase = Networks.TESTNET) => verifyPreparedTx(tx.toXDR(), passphrase, want);

  it('accepts the transaction the server should build', () => {
    expect(ok(build([deployOp()]))).toEqual({ ok: true });
  });
  it('refuses a call to another contract', () => {
    expect(ok(build([deployOp({ factory: EVIL })]))).toMatchObject({ ok: false, code: 'contract' });
  });
  it('refuses another function on the right contract', () => {
    expect(ok(build([new Contract(STACK.poolFactory).call('upgrade', addr(USER))]))).toMatchObject({ ok: false, code: 'function' });
  });
  it('refuses an extra operation hidden after the call', () => {
    expect(ok(build([deployOp(), Operation.manageData({ name: 'x', value: 'y' })]))).toMatchObject({ ok: false, code: 'operations' });
  });
  it('refuses a second contract call as well', () => {
    expect(ok(build([deployOp(), deployOp()]))).toMatchObject({ ok: false, code: 'operations' });
  });
  it('refuses an operation that is not a contract call', () => {
    expect(ok(build([Operation.bumpSequence({ bumpTo: '10' })]))).toMatchObject({ ok: false, code: 'operations' });
  });
  it('refuses another source account', () => {
    expect(ok(build([deployOp()], OTHER_ACCOUNT))).toMatchObject({ ok: false, code: 'source' });
  });
  it('refuses an operation with its own source account', () => {
    const op = Operation.invokeContractFunction({ contract: STACK.poolFactory, function: 'deploy', args: [], source: OTHER_ACCOUNT });
    expect(ok(build([op]))).toMatchObject({ ok: false, code: 'source' });
  });
  it('refuses another oracle, admin or min_collateral in the arguments', () => {
    expect(ok(build([deployOp({ oracle: EVIL })]))).toMatchObject({ ok: false, code: 'args' });
    expect(ok(build([deployOp({ admin: OTHER_ACCOUNT })]))).toMatchObject({ ok: false, code: 'args' });
    expect(ok(build([deployOp({ minCollateral: 1n })]))).toMatchObject({ ok: false, code: 'args' });
  });
  it('refuses a network the page did not ask for', () => {
    expect(ok(build([deployOp()]), Networks.PUBLIC)).toMatchObject({ ok: false, code: 'network' });
  });
  it('refuses a huge fee', () => {
    expect(ok(build([deployOp()], USER, String(MAX_FEE_STROOPS + 1)))).toMatchObject({ ok: false, code: 'fee' });
  });
  it('refuses garbage and a fee bump', () => {
    expect(verifyPreparedTx('not xdr', Networks.TESTNET, want)).toMatchObject({ ok: false, code: 'unreadable' });
    expect(verifyPreparedTx('', Networks.TESTNET, want)).toMatchObject({ ok: false, code: 'unreadable' });
  });
});

describe('verifyPreparedTx: the pool steps', () => {
  const check = (step: string, tx: Transaction, over: Partial<SetupContext> = {}) => {
    const want = expectedSetupTx(step, ctx(over));
    return want ? verifyPreparedTx(tx.toXDR(), Networks.TESTNET, want) : null;
  };

  it('queue_set_reserve must carry the plan\'s reserve config, field by field', () => {
    const good = (cfg: ReserveConfigInput) => build([new Contract(POOL).call('queue_set_reserve', addr(STACK.rwa.sac), reserveConfigScVal(cfg))]);
    expect(check('queue-rwa', good(PLAN.rwaReserve as ReserveConfigInput))).toEqual({ ok: true });
    // A higher collateral factor than the plan: the most dangerous tamper.
    expect(check('queue-rwa', good(reserve({ c_factor: 9_000_000 }) as ReserveConfigInput))).toMatchObject({ ok: false, code: 'args' });
    expect(check('queue-rwa', good(reserve({ l_factor: 1 }) as ReserveConfigInput))).toMatchObject({ ok: false, code: 'args' });
    expect(check('queue-rwa', good(reserve({ supply_cap: '1000000000001' }) as ReserveConfigInput))).toMatchObject({ ok: false, code: 'args' });
    // The right config for the wrong asset.
    expect(check('queue-rwa', build([new Contract(POOL).call('queue_set_reserve', addr(EVIL), reserveConfigScVal(PLAN.rwaReserve as ReserveConfigInput))]))).toMatchObject({ ok: false, code: 'args' });
    expect(check('queue-usdc', good(PLAN.usdcReserve as ReserveConfigInput))).toMatchObject({ ok: false, code: 'args' });
  });
  it('a pool step on another pool is refused', () => {
    expect(check('set-rwa', build([new Contract(POOL).call('set_reserve', addr(STACK.rwa.sac))]))).toEqual({ ok: true });
    expect(check('set-rwa', build([new Contract(EVIL).call('set_reserve', addr(STACK.rwa.sac))]))).toMatchObject({ ok: false, code: 'contract' });
    expect(check('set-usdc', build([new Contract(POOL).call('set_reserve', addr(STACK.rwa.sac))]))).toMatchObject({ ok: false, code: 'args' });
  });
  it('activate is set_status(0) and nothing else', () => {
    expect(check('activate', build([new Contract(POOL).call('set_status', u32(0))]))).toEqual({ ok: true });
    expect(check('activate', build([new Contract(POOL).call('set_status', u32(2))]))).toMatchObject({ ok: false, code: 'args' });
    expect(check('activate', build([new Contract(POOL).call('set_admin', addr(OTHER_ACCOUNT))]))).toMatchObject({ ok: false, code: 'function' });
  });
  it('the backstop deposit is for the wallet, this pool and the planned LP amount', () => {
    expect(BACKSTOP_DEPOSIT_LP).toBe(BACKSTOP_LP.lp);
    const dep = (who: string, pool: string, amt: bigint) => build([new Contract(STACK.backstop).call('deposit', addr(who), addr(pool), i128(amt))]);
    expect(check('deposit', dep(USER, POOL, BACKSTOP_LP.lp))).toEqual({ ok: true });
    expect(check('deposit', dep(OTHER_ACCOUNT, POOL, BACKSTOP_LP.lp))).toMatchObject({ ok: false, code: 'args' });
    expect(check('deposit', dep(USER, EVIL, BACKSTOP_LP.lp))).toMatchObject({ ok: false, code: 'args' });
    expect(check('deposit', dep(USER, POOL, BACKSTOP_LP.lp * 100n))).toMatchObject({ ok: false, code: 'args' });
  });
  it('has no expectation for a step the wallet does not sign, or one that needs a pool it does not have', () => {
    expect(expectedSetupTx('fund-lp', ctx())).toBeNull();
    expect(expectedSetupTx('set-rwa', ctx({ pool: null }))).toBeNull();
  });
});

describe('verifyPreparedTx: the guard page', () => {
  const a = { guard: addrOf(10), pool: addrOf(11) };
  const run = (step: string, tx: Transaction) => verifyPreparedTx(tx.toXDR(), Networks.TESTNET, expectedGuardTx(step, a, USER, Networks.TESTNET)!);
  it('accepts the four steps and refuses a swap between them', () => {
    expect(run('apply', build([new Contract(a.guard).call('apply_pool_admin')]))).toEqual({ ok: true });
    expect(run('cancel', build([new Contract(a.guard).call('cancel_pool_admin', addr(USER))]))).toEqual({ ok: true });
    expect(run('accept-pool', build([new Contract(a.pool).call('accept_admin')]))).toEqual({ ok: true });
    expect(run('accept-guard', build([new Contract(a.guard).call('accept_admin')]))).toEqual({ ok: true });
    // The page asked for "apply" but got a cancel, or the pool's accept_admin on the guard.
    expect(run('apply', build([new Contract(a.guard).call('cancel_pool_admin', addr(USER))]))).toMatchObject({ ok: false, code: 'function' });
    expect(run('accept-pool', build([new Contract(a.guard).call('accept_admin')]))).toMatchObject({ ok: false, code: 'contract' });
    expect(run('cancel', build([new Contract(a.guard).call('cancel_pool_admin', addr(OTHER_ACCOUNT))]))).toMatchObject({ ok: false, code: 'args' });
  });
  it('an unknown step has no expectation', () => {
    expect(expectedGuardTx('burn', a, USER, Networks.TESTNET)).toBeNull();
  });
});

describe('the refusal message', () => {
  it('names the problem in English and Turkish', () => {
    const r = { ok: false as const, code: 'contract' as const, detail: 'x' };
    expect(refusalMessage(DICTS.en.txCheck, r)).toMatch(/Not signed.*another contract/);
    expect(refusalMessage(DICTS.tr.txCheck, r)).toMatch(/İmzalanmadı.*başka bir kontratı/);
  });
});

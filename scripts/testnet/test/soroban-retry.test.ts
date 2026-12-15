import { Account, Asset, Keypair, Networks, Operation, rpc } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { Soroban } from '../src/soroban.ts';

const kp = Keypair.random();
const settings = { rpcUrl: 'http://fake', passphrase: Networks.TESTNET, friendbotUrl: 'http://fake' };
const op = () => Operation.changeTrust({ asset: new Asset('ABC', Keypair.random().publicKey()) });
const transient = () => Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
const { SUCCESS, FAILED, NOT_FOUND } = rpc.Api.GetTransactionStatus;

interface Fake {
  getAccount: () => Promise<Account>;
  sendTransaction: (tx: { hash(): Uint8Array }) => Promise<unknown>;
  getTransaction: (hash: string) => Promise<unknown>;
}

function make(fake: Partial<Fake>) {
  const calls = { getAccount: 0, send: 0, get: 0, sentHashes: [] as string[] };
  const server = {
    getAccount: async () => {
      calls.getAccount++;
      return fake.getAccount ? fake.getAccount() : new Account(kp.publicKey(), '1');
    },
    sendTransaction: async (tx: { hash(): Uint8Array }) => {
      calls.send++;
      calls.sentHashes.push(Buffer.from(tx.hash()).toString('hex'));
      return fake.sendTransaction!(tx);
    },
    getTransaction: async (h: string) => {
      calls.get++;
      return fake.getTransaction!(h);
    },
  } as unknown as rpc.Server;
  const waits: number[] = [];
  const soroban = new Soroban(settings, { server, sleepFn: async (ms) => void waits.push(ms), pollMs: 1 });
  return { soroban, calls, waits };
}

describe('Soroban retries', () => {
  it('retries a flaky getAccount', async () => {
    let n = 0;
    const { soroban, calls } = make({
      getAccount: async () => {
        if (++n < 3) throw transient();
        return new Account(kp.publicKey(), '1');
      },
      sendTransaction: async () => ({ status: 'PENDING' }),
      getTransaction: async () => ({ status: SUCCESS }),
    });
    await soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x');
    expect(calls.getAccount).toBe(3);
  });

  it('a lost sendTransaction answer for a landed tx is not resent: the hash is looked up first', async () => {
    let sent = 0;
    const { soroban, calls } = make({
      sendTransaction: async () => {
        sent++;
        throw transient(); // the network got it, the answer was lost
      },
      getTransaction: async () => ({ status: SUCCESS }), // the hash is known
    });
    const res = await soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x');
    expect(res.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sent).toBe(1);
    expect(calls.send).toBe(1);
  });

  it('resends the SAME signed transaction (same hash) when the first never reached the network', async () => {
    let n = 0;
    const { soroban, calls } = make({
      sendTransaction: async () => {
        if (++n < 3) throw transient();
        return { status: 'PENDING' };
      },
      getTransaction: async (): Promise<unknown> => (n < 3 ? { status: NOT_FOUND } : { status: SUCCESS }),
    });
    await soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x');
    expect(calls.send).toBe(3);
    expect(new Set(calls.sentHashes).size).toBe(1);
    expect(calls.getAccount).toBe(1); // no fresh sequence number
  });

  it('retries TRY_AGAIN_LATER, then gives up with a clear error and does not rebuild', async () => {
    const { soroban, calls } = make({
      sendTransaction: async () => ({ status: 'TRY_AGAIN_LATER' }),
      getTransaction: async () => ({ status: NOT_FOUND }),
    });
    await expect(soroban.submitClassic(kp.publicKey(), [kp], [op()], 'lbl')).rejects.toThrow(/lbl: transaction [0-9a-f]{64} was not accepted/);
    expect(calls.send).toBe(5);
    expect(new Set(calls.sentHashes).size).toBe(1);
  });

  it('a txBadSeq answer for a hash the network already knows is the landed transaction, not an error', async () => {
    const { soroban } = make({
      sendTransaction: async () => ({ status: 'ERROR', errorResult: 'txBadSeq' }),
      getTransaction: async () => ({ status: SUCCESS }),
    });
    await expect(soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x')).resolves.toBeTruthy();
  });

  it('a real rejection (ERROR, hash unknown) is thrown at once', async () => {
    const { soroban, calls } = make({
      sendTransaction: async () => ({ status: 'ERROR', errorResult: 'txFailed' }),
      getTransaction: async () => ({ status: NOT_FOUND }),
    });
    await expect(soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x')).rejects.toThrow(/returned ERROR/);
    expect(calls.send).toBe(1);
  });

  it('a flaky poll does not fail the transaction; a FAILED status does', async () => {
    let polls = 0;
    const ok = make({
      sendTransaction: async () => ({ status: 'PENDING' }),
      getTransaction: async () => {
        if (++polls < 3) throw transient();
        return { status: SUCCESS };
      },
    });
    await expect(ok.soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x')).resolves.toBeTruthy();
    const bad = make({ sendTransaction: async () => ({ status: 'PENDING' }), getTransaction: async () => ({ status: FAILED }) });
    await expect(bad.soroban.submitClassic(kp.publicKey(), [kp], [op()], 'x')).rejects.toThrow(/failed/);
  });
});

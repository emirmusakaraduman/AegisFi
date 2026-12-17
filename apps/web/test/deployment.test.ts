import { describe, expect, it } from 'vitest';
import { deploymentItems } from '../lib/server/deployment.ts';

const C = 'CBBKQF7BAW2PY62QL7TBLZWHHSVFHDHZ5TXCGGF3IJCWM65WYH67G4VB';
const G = 'GBXB5ODYGC5Y25UAJASI6HP7DBFQMVTGAUAPSKVUXDQSNSOTRXTRBE6Y';

describe('deploymentItems', () => {
  it('lists contracts in a fixed order, then accounts, with explorer links', () => {
    const items = deploymentItems({
      contracts: { poolGuard: { id: C, source: 'guard (D18; more)' }, guardedPool: { id: C, source: 'Blend v2 pool, unmodified (x)' } },
      accounts: { guardian: { id: G, role: 'cancels' } },
    });
    expect(items.map((i) => i.key)).toEqual(['guardedPool', 'poolGuard', 'guardian']);
    expect(items[0]).toMatchObject({ role: 'Blend v2 pool, unmodified', url: `https://stellar.expert/explorer/testnet/contract/${C}` });
    expect(items[2]?.url).toBe(`https://stellar.expert/explorer/testnet/account/${G}`);
  });

  it('drops malformed ids', () => {
    expect(deploymentItems({ contracts: { x: { id: 'nope' } }, accounts: { y: { id: C } } })).toEqual([]);
  });

  it('gives readable names and links the creation transaction when the file has it', () => {
    const tx = 'a'.repeat(64);
    const items = deploymentItems({
      contracts: { mockSourceOracle: { id: C, createTx: tx }, aegisAdapter: { id: C, createTx: 'not-a-hash' } },
      accounts: { adapterAdminMultisig: { id: G }, guardian: { id: G } },
    });
    expect(items.map((i) => i.name)).toEqual(['AegisFi adapter', 'Mock price oracle', 'Admin multisig', 'Guardian']);
    expect(items[1]?.createTx).toEqual({ hash: tx, url: `https://stellar.expert/explorer/testnet/tx/${tx}` });
    expect(items[0]?.createTx).toBeNull();
  });
});

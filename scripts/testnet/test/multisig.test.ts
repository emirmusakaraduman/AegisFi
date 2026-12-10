import { Keypair, Operation } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { multisigProblems, multisigSetOptionsOps, parseSignerSecrets, validateMultisigPlan, type HorizonAccount } from '../src/multisig.ts';

const keys = [Keypair.random(), Keypair.random(), Keypair.random()].map((k) => k.publicKey());

describe('multisig plan', () => {
  it('needs at least two signers and a threshold of at least two', () => {
    expect(validateMultisigPlan({ signers: 3, threshold: 2 })).toEqual({ signers: 3, threshold: 2 });
    expect(validateMultisigPlan({ signers: 20, threshold: 20 })).toEqual({ signers: 20, threshold: 20 });
    expect(() => validateMultisigPlan({ signers: 1, threshold: 1 })).toThrow(/--signers/);
    expect(() => validateMultisigPlan({ signers: 21, threshold: 2 })).toThrow(/--signers/);
    expect(() => validateMultisigPlan({ signers: 3, threshold: 1 })).toThrow(/--threshold/);
    expect(() => validateMultisigPlan({ signers: 3, threshold: 4 })).toThrow(/--threshold/);
    expect(() => validateMultisigPlan({ signers: Number.NaN, threshold: 2 })).toThrow(/--signers/);
  });

  it('adds every signer with weight 1, then disables the master key and sets all thresholds', () => {
    const ops = multisigSetOptionsOps(keys, 2).map((op) => Operation.fromXDRObject(op));
    expect(ops).toEqual([
      ...keys.map((ed25519PublicKey) => ({ type: 'setOptions', signer: { ed25519PublicKey, weight: 1 } })),
      { type: 'setOptions', masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 },
    ]);
  });

  it('rejects duplicate or invalid signers', () => {
    expect(() => multisigSetOptionsOps([keys[0]!, keys[0]!], 2)).toThrow(/Duplicate/);
    expect(() => multisigSetOptionsOps([keys[0]!, 'GBAD'], 2)).toThrow(/Invalid signer/);
  });
});

describe('multisig account check', () => {
  const id = Keypair.random().publicKey();
  const good: HorizonAccount = {
    id,
    thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 },
    signers: [...keys.map((key) => ({ key, weight: 1, type: 'ed25519_public_key' })), { key: id, weight: 0, type: 'ed25519_public_key' }],
  };

  it('accepts the account the script builds', () => {
    expect(multisigProblems(good, keys, 2)).toEqual([]);
  });

  it('reports a live master key, wrong thresholds, wrong weights and extra signers', () => {
    const extra = Keypair.random().publicKey();
    const bad: HorizonAccount = {
      id,
      thresholds: { low_threshold: 0, med_threshold: 2, high_threshold: 2 },
      signers: [
        { key: keys[0]!, weight: 1, type: 'ed25519_public_key' },
        { key: keys[1]!, weight: 2, type: 'ed25519_public_key' },
        { key: extra, weight: 1, type: 'ed25519_public_key' },
        { key: id, weight: 1, type: 'ed25519_public_key' },
      ],
    };
    const problems = multisigProblems(bad, keys, 2);
    expect(problems).toContain('low threshold is 0, expected 2');
    expect(problems).toContain('master key still has weight');
    expect(problems).toContain(`signer ${keys[1]} has weight 2, expected 1`);
    expect(problems).toContain(`signer ${keys[2]} has weight 0, expected 1`);
    expect(problems).toContain(`unexpected signer ${extra} (weight 1)`);
  });
});

describe('signer secrets in .env', () => {
  it('parses a comma-separated list and rejects anything that is not a secret key', () => {
    const secrets = [Keypair.random().secret(), Keypair.random().secret()];
    expect(parseSignerSecrets(` ${secrets[0]} ,${secrets[1]},`)).toEqual(secrets);
    expect(parseSignerSecrets(undefined)).toEqual([]);
    expect(() => parseSignerSecrets('GABC')).toThrow(/invalid/);
  });
});

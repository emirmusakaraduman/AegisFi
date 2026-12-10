/**
 * Multisig admin account (D6): a classic testnet account whose master key is
 * disabled and whose N signer keys each weigh 1, with all three thresholds at M.
 *
 * Soroban checks a classic account's `require_auth` against its signers and its
 * MEDIUM threshold (soroban-env-host 30.0.1 src/auth.rs:106-109,
 * builtin_contracts/account_contract.rs:185-258, at most 20 signatures). With
 * low = medium = high = M, every action of the account, Soroban or classic,
 * needs M of the N keys; with master weight 0 the account's own key is useless.
 */
import { Operation, StrKey, type xdr } from '@stellar/stellar-sdk';

/** Soroban accepts at most this many signatures for one account. */
export const MAX_ACCOUNT_SIGNATURES = 20;

export interface MultisigPlan {
  signers: number;
  threshold: number;
}

/** M of N with 2 <= M <= N <= 20: one key alone can never act. */
export function validateMultisigPlan(plan: MultisigPlan): MultisigPlan {
  const { signers: n, threshold: m } = plan;
  if (!Number.isInteger(n) || n < 2 || n > MAX_ACCOUNT_SIGNATURES) {
    throw new Error(`--signers must be an integer in [2, ${MAX_ACCOUNT_SIGNATURES}], got ${n}`);
  }
  if (!Number.isInteger(m) || m < 2 || m > n) {
    throw new Error(`--threshold must be an integer in [2, signers = ${n}], got ${m}`);
  }
  return plan;
}

/**
 * The SetOptions operations that turn an account into an M-of-N multisig.
 * Signers first, then thresholds and master weight 0 in the last operation:
 * the transaction is signed by the master key, which is checked against the
 * account as it was before the transaction, so the order inside it is safe.
 */
export function multisigSetOptionsOps(signerKeys: string[], threshold: number): xdr.Operation[] {
  validateMultisigPlan({ signers: signerKeys.length, threshold });
  if (new Set(signerKeys).size !== signerKeys.length) throw new Error('Duplicate multisig signer');
  for (const key of signerKeys) {
    if (!StrKey.isValidEd25519PublicKey(key)) throw new Error(`Invalid signer public key ${key}`);
  }
  return [
    ...signerKeys.map((ed25519PublicKey) => Operation.setOptions({ signer: { ed25519PublicKey, weight: 1 } })),
    Operation.setOptions({ masterWeight: 0, lowThreshold: threshold, medThreshold: threshold, highThreshold: threshold }),
  ];
}

/** Horizon `/accounts/{id}` fields this check reads. */
export interface HorizonAccount {
  id: string;
  thresholds: { low_threshold: number; med_threshold: number; high_threshold: number };
  signers: { key: string; weight: number; type: string }[];
}

/** Problems with an account that should be the M-of-N multisig; empty when it is. */
export function multisigProblems(account: HorizonAccount, signerKeys: string[], threshold: number): string[] {
  const problems: string[] = [];
  const t = account.thresholds;
  for (const [name, value] of [['low', t.low_threshold], ['med', t.med_threshold], ['high', t.high_threshold]] as const) {
    if (value !== threshold) problems.push(`${name} threshold is ${value}, expected ${threshold}`);
  }
  const weights = new Map(account.signers.map((s) => [s.key, s.weight]));
  if ((weights.get(account.id) ?? 0) !== 0) problems.push('master key still has weight');
  for (const key of signerKeys) {
    if (weights.get(key) !== 1) problems.push(`signer ${key} has weight ${weights.get(key) ?? 0}, expected 1`);
  }
  const extra = account.signers.filter((s) => s.key !== account.id && !signerKeys.includes(s.key) && s.weight > 0);
  for (const s of extra) problems.push(`unexpected signer ${s.key} (weight ${s.weight})`);
  return problems;
}

/** Comma-separated secrets in `.env` → keypair secrets, validated. */
export function parseSignerSecrets(value: string | undefined): string[] {
  const secrets = (value ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  for (const s of secrets) {
    if (!StrKey.isValidEd25519SecretSeed(s)) throw new Error('MULTISIG_SIGNER_SECRETS holds an invalid S... secret key');
  }
  return secrets;
}

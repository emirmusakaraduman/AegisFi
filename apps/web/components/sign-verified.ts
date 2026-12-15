/**
 * Sign a prepared transaction only after the page has checked it against the step
 * (lib/verify-tx.ts). The verifier, and with it the Stellar SDK, is loaded here on demand.
 */
import { fmt, type Dict } from '../lib/i18n.tsx';
import type { ExpectedTx } from '../lib/tx-expect.ts';
import type { TxCheck } from '../lib/verify-tx.ts';
import type { Wallet } from './wallet.ts';

/** The sentence for a refused transaction, from the `txCheck` dictionary entry. */
export function refusalMessage(t: Dict['txCheck'], check: Extract<TxCheck, { ok: false }>): string {
  return fmt(t.refused, { detail: t[check.code] });
}

/** Verify, then ask the wallet to sign. Throws (and signs nothing) when the transaction is not the one the step expects. */
export async function signVerified(wallet: Wallet, prepared: { xdr: string; networkPassphrase: string }, want: ExpectedTx | null, t: Dict['txCheck']): Promise<string> {
  const { verifyPreparedTx } = await import('../lib/verify-tx.ts');
  const check: TxCheck = want ? verifyPreparedTx(prepared.xdr, prepared.networkPassphrase, want) : { ok: false, code: 'unreadable', detail: 'no expectation for this step' };
  if (!check.ok) throw new Error(refusalMessage(t, check));
  return wallet.sign(prepared.xdr);
}

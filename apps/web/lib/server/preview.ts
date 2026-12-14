/**
 * What a prepared transaction will do, read back from the transaction itself
 * (not from what the server meant to build): source, fee, network and, for each
 * contract call, the contract, the function and its arguments. The page shows
 * it before the wallet is asked to sign, so the person can compare it with the
 * wallet's own prompt.
 */
import { Address, Networks, Operation, scValToNative, type Transaction, type xdr } from '@stellar/stellar-sdk';

export interface PreviewCall {
  contract: string;
  /** What the app knows this contract as ("pool-guard", "pool", ...), if anything. */
  label: string | null;
  fn: string;
  args: string[];
}

export interface TxPreview {
  network: 'testnet' | 'other';
  source: string;
  /** Fee in stroops, as built; the wallet may raise it. */
  fee: string;
  calls: PreviewCall[];
  /** Operations that are not a contract call: a transaction the app never builds. */
  otherOperations: number;
}

function show(v: unknown): string {
  const text = (x: unknown): string => {
    if (typeof x === 'bigint') return x.toString();
    if (x instanceof Uint8Array) return `0x${Buffer.from(x).toString('hex')}`;
    if (Array.isArray(x)) return `[${x.map(text).join(', ')}]`;
    if (x && typeof x === 'object') return `{${Object.entries(x).map(([k, y]) => `${k}: ${text(y)}`).join(', ')}}`;
    return String(x);
  };
  return text(v);
}

/** `labels`: contract address → name. */
export function describeTransaction(tx: Transaction, labels: Record<string, string> = {}): TxPreview {
  const calls: PreviewCall[] = [];
  let other = 0;
  for (const op of tx.operations) {
    const o = op as Operation.InvokeHostFunction;
    if (o.type !== 'invokeHostFunction') {
      other++;
      continue;
    }
    const fn = (o.func as unknown as { value: unknown }).value as xdr.InvokeContractArgs;
    // Only a contract call has these; deploying or uploading code does not.
    if (!fn || typeof fn !== 'object' || !('contractAddress' in fn) || !('functionName' in fn)) {
      other++;
      continue;
    }
    const contract = Address.fromScAddress(fn.contractAddress).toString();
    calls.push({ contract, label: labels[contract] ?? null, fn: String(fn.functionName), args: fn.args.map((a) => show(scValToNative(a))) });
  }
  return { network: tx.networkPassphrase === Networks.TESTNET ? 'testnet' : 'other', source: tx.source, fee: tx.fee, calls, otherOperations: other };
}

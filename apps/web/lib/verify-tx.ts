/**
 * Client-side check of a transaction the server prepared, run BEFORE the wallet is asked to sign.
 *
 * The server builds the XDR, but the browser must not trust it: a compromised or confused server
 * could hand back a transaction for another contract, another source account, or with an extra
 * operation. The page knows what each step should do (the plan, the wallet address and the stack
 * addresses it read earlier), so it re-reads the XDR itself and compares. Anything that differs is
 * refused with a code the UI turns into a sentence (`txCheck` in i18n.tsx).
 *
 * Pure: no network, no DOM. Loaded lazily (it pulls in the Stellar SDK) only when a signature is due.
 */
import { Address, TransactionBuilder, Transaction, scValToNative } from '@stellar/stellar-sdk';
import type { ArgSpec, ExpectedTx } from './tx-expect.ts';

export type TxMismatchCode = 'unreadable' | 'network' | 'source' | 'fee' | 'operations' | 'contract' | 'function' | 'args' | 'auth';

export type TxCheck = { ok: true } | { ok: false; code: TxMismatchCode; detail: string };

/** Ceiling on the declared fee (stroops): a swapped-in huge fee would otherwise be paid by the signer. */
export const MAX_FEE_STROOPS = 50_000_000;

const fail = (code: TxMismatchCode, detail: string): TxCheck => ({ ok: false, code, detail });

const short = (s: string) => (s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);

function matches(spec: ArgSpec, v: unknown): string | null {
  switch (spec.kind) {
    case 'any':
      return null;
    case 'eq':
      return String(v) === String(spec.value) ? null : `expected ${short(String(spec.value))}, found ${short(String(v))}`;
    case 'string':
      return typeof v === 'string' ? null : 'expected a string';
    case 'bytes':
      return v instanceof Uint8Array && v.length === spec.length ? null : `expected ${spec.length} bytes`;
    case 'struct': {
      if (!v || typeof v !== 'object' || Array.isArray(v) || v instanceof Uint8Array) return 'expected a struct';
      const got = v as Record<string, unknown>;
      const want = Object.keys(spec.fields).sort();
      const have = Object.keys(got).sort();
      if (want.join(',') !== have.join(',')) return `fields differ (${have.join(',')})`;
      for (const k of want) if (String(got[k]) !== String(spec.fields[k])) return `field ${k}: expected ${String(spec.fields[k])}, found ${String(got[k])}`;
      return null;
    }
  }
}

/** Check `xdrBase64` against what the step should be. `declaredPassphrase` is what the server says it built for. */
export function verifyPreparedTx(xdrBase64: string, declaredPassphrase: string, want: ExpectedTx): TxCheck {
  if (declaredPassphrase !== want.networkPassphrase) return fail('network', short(declaredPassphrase));
  let tx: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(xdrBase64, want.networkPassphrase);
    if (!(parsed instanceof Transaction)) return fail('unreadable', 'fee bump');
    tx = parsed;
  } catch (e) {
    return fail('unreadable', e instanceof Error ? e.message.slice(0, 80) : 'parse error');
  }
  if (tx.source !== want.source) return fail('source', `${short(tx.source)} is not the connected wallet ${short(want.source)}`);
  let fee: bigint;
  try {
    fee = BigInt(tx.fee);
  } catch {
    return fail('fee', tx.fee);
  }
  if (fee > BigInt(MAX_FEE_STROOPS)) return fail('fee', `${tx.fee} stroops`);
  if (tx.operations.length !== 1) return fail('operations', `${tx.operations.length} operations, expected 1`);

  const op = tx.operations[0]!;
  if (op.type !== 'invokeHostFunction') return fail('operations', `${op.type}, expected a contract call`);
  if (op.source !== undefined && op.source !== want.source) return fail('source', `operation source ${short(op.source)}`);

  const func = op.func;
  if (func.type !== 'hostFunctionTypeInvokeContract') return fail('operations', `${func.type}, expected a contract call`);
  const call = func.invokeContract;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (contract !== want.contract) return fail('contract', `${contract} is not ${want.contract}`);
  const fn = call.functionName.toString();
  if (fn !== want.fn) return fail('function', `${fn}, expected ${want.fn}`);

  const args = call.args;
  if (args.length !== want.args.length) return fail('args', `${args.length} arguments, expected ${want.args.length}`);
  for (let i = 0; i < args.length; i++) {
    let native: unknown;
    try {
      native = scValToNative(args[i]!);
    } catch {
      return fail('args', `argument ${i + 1} cannot be read`);
    }
    const why = matches(want.args[i]!, native);
    if (why) return fail('args', `argument ${i + 1}: ${why}`);
  }

  // Authorization: with the wallet as the source account, a call needs no separate signature
  // from anyone. An entry that wants another address's signature is not something this app builds.
  for (const entry of op.auth ?? []) {
    if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') return fail('auth', 'it asks for another account to authorize');
    const root = entry.rootInvocation.function;
    if (root.type !== 'sorobanAuthorizedFunctionTypeContractFn') return fail('auth', 'it authorizes something other than a contract call');
    const rc = root.contractFn;
    if (Address.fromScAddress(rc.contractAddress).toString() !== want.contract || rc.functionName.toString() !== want.fn) return fail('auth', 'it authorizes a different call');
  }
  return { ok: true };
}

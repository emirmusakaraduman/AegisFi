/**
 * Minimal Soroban helpers for the testnet scripts (stellar-sdk 17.5.0):
 * upload wasm, deploy with constructor args, submit, read-only calls.
 */
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorText, isTransient, withRetry } from './retry.ts';
import { signWith, type Signer } from './signer.ts';
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

/** SEP-40 `Asset`: `Stellar(Address)` or `Other(Symbol)`. */
/** Time bound of every transaction this script sends (s). */
export const TX_TIMEOUT_SECS = 120;
/** How often `send` repeats a transaction the node answered TRY_AGAIN_LATER. */
const SEND_RETRIES = 4;
/** Per-request limit of the RPC client: a hung connection becomes a (retried) error. */
export const RPC_TIMEOUT_MS = 30_000;

export type Sep40Asset = { kind: 'stellar'; address: string } | { kind: 'other'; symbol: string };

export function sep40AssetScVal(asset: Sep40Asset): xdr.ScVal {
  return asset.kind === 'stellar'
    ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(asset.address).toScVal()])
    : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(asset.symbol)]);
}

export function u32ScVal(n: number): xdr.ScVal {
  return nativeToScVal(n, { type: 'u32' });
}

export function addressScVal(address: string): xdr.ScVal {
  return new Address(address).toScVal();
}

/** SHA-256 of a wasm file, hex: the hash Soroban stores the code under. */
export function wasmHash(wasm: Uint8Array): string {
  return createHash('sha256').update(wasm).digest('hex');
}

export interface TestnetSettings {
  rpcUrl: string;
  passphrase: string;
  friendbotUrl: string;
}

/** Refuse anything but testnet (project rule: testnet only). */
export function testnetSettings(env: Record<string, string | undefined>): TestnetSettings {
  if (env['STELLAR_NETWORK'] !== 'testnet') {
    throw new Error(`STELLAR_NETWORK must be "testnet", got "${env['STELLAR_NETWORK'] ?? ''}" (copy .env.example to .env if it is missing; testnet only)`);
  }
  if (env['NETWORK_PASSPHRASE'] !== Networks.TESTNET) {
    throw new Error(`NETWORK_PASSPHRASE must be the testnet passphrase "${Networks.TESTNET}"`);
  }
  const rpcUrl = env['RPC_URL'];
  const friendbotUrl = env['FRIENDBOT_URL'];
  if (!rpcUrl || !friendbotUrl) throw new Error('RPC_URL and FRIENDBOT_URL must be set');
  return { rpcUrl, passphrase: Networks.TESTNET, friendbotUrl };
}

/** Wasm hash of a contract instance entry in stellar-sdk 17's SEP-51 JSON form, or null for a SAC. */
export function instanceWasmHash(entryJson: unknown): string | null {
  const instance = (entryJson as { contract_data?: { val?: { contract_instance?: { executable?: unknown } } } })
    ?.contract_data?.val?.contract_instance;
  if (!instance) throw new Error('Ledger entry is not a contract instance');
  const executable = instance.executable as { wasm?: unknown } | string | undefined;
  return typeof executable === 'object' && typeof executable?.wasm === 'string' ? executable.wasm : null;
}

export class Soroban {
  readonly server: rpc.Server;
  readonly passphrase: string;
  /** Simulation needs a source account but never checks that it exists. */
  private readonly simSource = new Account(Keypair.random().publicKey(), '0');

  private readonly sleepFn: (ms: number) => Promise<unknown>;
  private readonly pollMs: number;

  /** `deps` are for tests: a fake RPC server, no real waiting. */
  constructor(settings: TestnetSettings, deps: { server?: rpc.Server; sleepFn?: (ms: number) => Promise<unknown>; pollMs?: number } = {}) {
    this.server = deps.server ?? new rpc.Server(settings.rpcUrl, { allowHttp: settings.rpcUrl.startsWith('http://'), timeout: RPC_TIMEOUT_MS });
    this.passphrase = settings.passphrase;
    this.sleepFn = deps.sleepFn ?? sleep;
    this.pollMs = deps.pollMs ?? 1_000;
  }

  /** A read (account, simulation, status): a flaky RPC is retried with backoff. */
  private read<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, { sleepFn: this.sleepFn });
  }

  /** Sign and submit one Soroban operation; returns the call's return value. */
  async submit(signer: Signer, op: xdr.Operation, label: string): Promise<{ hash: string; returnValue: xdr.ScVal | undefined }> {
    return this.submitAs(signer.publicKey(), [signer], op, label);
  }

  /**
   * Submit one Soroban operation from `source`, signed by `signers`. When the
   * contract asks `source` for auth, the transaction signatures are that auth
   * (source-account credentials), so a multisig source signs with enough keys
   * to meet its thresholds.
   */
  async submitAs(source: string, signers: Signer[], op: xdr.Operation, label: string): Promise<{ hash: string; returnValue: xdr.ScVal | undefined }> {
    const account = await this.read(() => this.server.getAccount(source));
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(op)
      .setTimeout(TX_TIMEOUT_SECS)
      .build();
    // Simulation only: nothing is sent, so a retry cannot spend.
    const prepared = await this.read(() => this.server.prepareTransaction(tx));
    await signWith(prepared, signers);
    return this.send(prepared, label);
  }

  /** Submit classic operations (no simulation), signed by `signers`. */
  async submitClassic(source: string, signers: Signer[], ops: xdr.Operation[], label: string): Promise<{ hash: string }> {
    const account = await this.read(() => this.server.getAccount(source));
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase }).setTimeout(TX_TIMEOUT_SECS);
    for (const op of ops) builder.addOperation(op);
    const tx = builder.build();
    await signWith(tx, signers);
    const { hash } = await this.send(tx, label);
    return { hash };
  }

  /**
   * Send one signed transaction and wait for it. It is always THE SAME signed
   * transaction (same hash) that is sent again, never a rebuilt one with a new
   * sequence number: the network accepts a hash once, so a resend after a
   * transaction that did land cannot double-submit. Before every resend after an
   * error the hash is looked up first; if the network knows it, we only wait.
   */
  private async send(
    tx: ReturnType<TransactionBuilder['build']>,
    label: string,
  ): Promise<{ hash: string; returnValue: xdr.ScVal | undefined }> {
    const hash = Buffer.from(tx.hash()).toString('hex');
    let known = false;
    let lastError: unknown;
    for (let attempt = 0; attempt <= SEND_RETRIES && !known; attempt++) {
      if (attempt > 0) {
        await this.sleepFn(attempt * 2_000);
        // The previous try may have landed even though its answer was lost.
        known = await this.hashKnown(hash);
        if (known) break;
      }
      try {
        const sent = await this.server.sendTransaction(tx);
        if (sent.status === 'PENDING' || sent.status === 'DUPLICATE') known = true;
        else if (sent.status === 'TRY_AGAIN_LATER') lastError = new Error(`${label}: sendTransaction returned TRY_AGAIN_LATER`);
        else if (await this.hashKnown(hash)) known = true; // e.g. txBadSeq because the first send landed
        else throw new Error(`${label}: sendTransaction returned ${sent.status} ${JSON.stringify(sent.errorResult ?? '')}`);
      } catch (e) {
        if (!isTransient(e)) throw e;
        lastError = e;
      }
    }
    // The last try's answer may have been lost after the transaction landed.
    if (!known) known = await this.hashKnown(hash);
    if (!known) throw new Error(`${label}: transaction ${hash} was not accepted after ${SEND_RETRIES + 1} tries: ${errorText(lastError)}`);
    // Poll past the transaction's own 120 s time bound: until then it can still
    // land, and giving up earlier makes a resumed run send it a second time.
    const deadline = Date.now() + (TX_TIMEOUT_SECS + 15) * 1_000;
    while (Date.now() < deadline) {
      let res: rpc.Api.GetTransactionResponse | null = null;
      try {
        res = await this.server.getTransaction(hash);
      } catch (e) {
        if (!isTransient(e)) throw e; // a flaky poll is not a failed transaction: poll again
      }
      if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash, returnValue: res.returnValue };
      if (res?.status === rpc.Api.GetTransactionStatus.FAILED) {
        const detail = res.resultXdr ? ` result ${res.resultXdr.toXDR('base64')}` : '';
        throw new Error(`${label}: transaction ${hash} failed${detail}`);
      }
      await this.sleepFn(this.pollMs);
    }
    throw new Error(`${label}: transaction ${hash} not confirmed after ${TX_TIMEOUT_SECS + 15} s (past its time bound: it can no longer land)`);
  }

  /** True if the network has seen this transaction hash (any status but NOT_FOUND). A failed lookup counts as unknown. */
  private async hashKnown(hash: string): Promise<boolean> {
    try {
      const res = await this.server.getTransaction(hash);
      return res.status !== rpc.Api.GetTransactionStatus.NOT_FOUND;
    } catch {
      return false;
    }
  }

  async isWasmInstalled(hashHex: string): Promise<boolean> {
    try {
      await this.server.getContractWasmByHash(hashHex, 'hex');
      return true;
    } catch {
      return false;
    }
  }

  /** Upload wasm unless the same code is already on the network. Returns its hash. */
  async uploadWasm(signer: Signer, wasm: Uint8Array, label: string): Promise<{ hash: string; uploaded: boolean }> {
    const hash = wasmHash(wasm);
    if (await this.isWasmInstalled(hash)) return { hash, uploaded: false };
    const { returnValue } = await this.submit(signer, Operation.uploadContractWasm({ wasm }), `upload ${label}`);
    const onChain = returnValue ? Buffer.from(scValToNative(returnValue) as Uint8Array).toString('hex') : null;
    if (onChain !== hash) throw new Error(`upload ${label}: network returned hash ${onChain}, expected ${hash}`);
    return { hash, uploaded: true };
  }

  /**
   * Deploy with a fixed salt, or return the contract already at that address
   * (a resumed run after a deploy whose confirmation was missed).
   */
  async deployOnce(signer: Signer, hashHex: string, constructorArgs: xdr.ScVal[], label: string, salt: Uint8Array): Promise<{ id: string; existed: boolean }> {
    const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: createHash('sha256').update(this.passphrase).digest(),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({ address: new Address(signer.publicKey()).toScAddress(), salt: Buffer.from(salt) }),
        ),
      }),
    );
    const id = StrKey.encodeContract(createHash('sha256').update(preimage.toXDR()).digest());
    if (await this.contractExists(id)) return { id, existed: true };
    const deployed = await this.deploy(signer, hashHex, constructorArgs, label, salt);
    if (deployed !== id) throw new Error(`deploy ${label}: at ${deployed}, derived ${id}`);
    return { id, existed: false };
  }

  /** Deploy a contract from uploaded wasm, calling its constructor. Returns the contract address. */
  async deploy(signer: Signer, hashHex: string, constructorArgs: xdr.ScVal[], label: string, salt: Uint8Array = randomBytes(32)): Promise<string> {
    const op = Operation.createCustomContract({
      address: new Address(signer.publicKey()),
      wasmHash: Buffer.from(hashHex, 'hex'),
      salt: Buffer.from(salt),
      constructorArgs,
    });
    const { returnValue } = await this.submit(signer, op, `deploy ${label}`);
    const id = returnValue ? scValToNative(returnValue) : null;
    if (typeof id !== 'string' || !StrKey.isValidContract(id)) throw new Error(`deploy ${label}: no contract address returned`);
    return id;
  }

  /** Deploy the Stellar Asset Contract of a classic asset (anyone may). Returns its address. */
  async deploySac(signer: Signer, asset: Asset, label: string): Promise<string> {
    const id = asset.contractId(this.passphrase);
    if (await this.contractExists(id)) return id;
    await this.submit(signer, Operation.createStellarAssetContract({ asset }), `deploy SAC ${label}`);
    return id;
  }

  /** True if a contract instance (wasm or SAC) lives at `contractId`. */
  async contractExists(contractId: string): Promise<boolean> {
    if (!StrKey.isValidContract(contractId)) return false;
    const res = await this.read(() => this.server.getLedgerEntries(new Contract(contractId).getFootprint()));
    return res.entries.length > 0;
  }

  /** Call `fn` on `contractId` as `signer` and decode the return value. */
  async invoke(signer: Signer, contractId: string, fn: string, args: xdr.ScVal[], label = `${fn}`): Promise<{ hash: string; value: unknown }> {
    const { hash, returnValue } = await this.submit(signer, new Contract(contractId).call(fn, ...args), label);
    return { hash, value: returnValue ? scValToNative(returnValue) : undefined };
  }

  /** The deployed contract's wasm hash, or null if no contract lives at `contractId`. */
  async contractWasmHash(contractId: string): Promise<string | null> {
    if (!StrKey.isValidContract(contractId)) return null;
    const res = await this.read(() => this.server.getLedgerEntries(new Contract(contractId).getFootprint()));
    const entry = res.entries[0];
    return entry ? instanceWasmHash(JSON.parse(JSON.stringify(entry.val))) : null;
  }

  /** Read-only call through simulation; returns the decoded value. */
  async view(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(this.simSource, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(fn, ...args))
      .setTimeout(30)
      .build();
    // A read: a flaky RPC is retried, a contract error is not.
    const sim = await this.read(() => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${contractId}.${fn}: ${String(sim.error).slice(0, 300)}`);
    const retval = sim.result?.retval;
    // Option::None arrives as ScVal void.
    return retval ? ((scValToNative(retval) as unknown) ?? null) : null;
  }
}

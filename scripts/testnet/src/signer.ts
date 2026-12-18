/**
 * Where a transaction signature comes from.
 *
 * Every script used to hold a `Keypair` (a secret in `.env`). A `Signer` is the
 * part the scripts actually need: a public key and a way to sign a 32-byte
 * transaction hash. A `Keypair` already is one. `commandSigner` is the same
 * interface for a key that never enters this process: an HSM, a KMS, a hardware
 * wallet or an air-gapped machine behind a command you provide.
 *
 * The command contract (one call per signature):
 *   - run as `argv[0] argv[1] ...`, no shell, a time limit;
 *   - stdin: the transaction hash as 64 hex characters and a newline;
 *   - stdout: the Ed25519 signature as 128 hex characters or base64;
 *   - anything else, a non-zero exit or a signature that does not verify
 *     against the public key is an error: nothing is submitted.
 *
 * This is the testnet scripts' seam for a mainnet key (docs/operations/MAINNET.md): the
 * keeper and the deploy scripts do not change when the key moves out of `.env`.
 */
import { execFile } from 'node:child_process';
import { Keypair, StrKey, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';

export interface Signer {
  publicKey(): string;
  sign(hash: Buffer): Uint8Array | Promise<Uint8Array>;
}

/** Parse a signature printed as hex (128 chars) or base64 (88 chars with padding). */
export function parseSignature(out: string): Uint8Array {
  const s = out.trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
  if (/^[A-Za-z0-9+/]{86}==$/.test(s)) return Buffer.from(s, 'base64');
  throw new Error('the signer command printed neither 128 hex characters nor a base64 Ed25519 signature');
}

export interface CommandSignerOptions {
  timeoutMs?: number;
  /** For tests: replaces the process spawn. */
  run?: (argv: string[], stdin: string, timeoutMs: number) => Promise<string>;
}

function spawnText(argv: string[], stdin: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(argv[0]!, argv.slice(1), { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) reject(new Error(`the signer command failed: ${err.message.slice(0, 200)}`));
      else resolve(stdout);
    });
    child.stdin?.end(stdin);
  });
}

export function commandSigner(publicKey: string, argv: string[], o: CommandSignerOptions = {}): Signer {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) throw new Error('the signer public key is not a valid G... address');
  if (argv.length === 0 || argv.some((a) => a === '')) throw new Error('the signer command is empty');
  const verifier = Keypair.fromPublicKey(publicKey);
  const run = o.run ?? spawnText;
  return {
    publicKey: () => publicKey,
    async sign(hash: Buffer): Promise<Uint8Array> {
      const sig = parseSignature(await run(argv, `${hash.toString('hex')}\n`, o.timeoutMs ?? 30_000));
      if (!verifier.verify(hash, Buffer.from(sig))) throw new Error('the signer command returned a signature that does not verify against the public key');
      return sig;
    },
  };
}

/**
 * Split a command line into arguments: whitespace separates, double or single
 * quotes group, a backslash is literal. There is no shell, no expansion.
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur !== '') out.push(cur);
      cur = '';
      started = false;
    } else cur += ch;
  }
  if (quote) throw new Error('the signer command has an unclosed quote');
  if (started || cur !== '') out.push(cur);
  return out;
}

/**
 * The signer for `<PREFIX>_SIGNER_COMMAND` + `<PREFIX>_PUBLIC_KEY` if both are
 * set (the key stays outside this process), else `<PREFIX>_SECRET`, else null.
 * Setting only one of the two command variables is an error, not a fallback:
 * a half-configured external key must not silently become a hot key.
 */
export function signerFromEnv(env: Record<string, string | undefined>, prefix: string): Signer | null {
  const command = env[`${prefix}_SIGNER_COMMAND`] ?? '';
  const pub = env[`${prefix}_PUBLIC_KEY`] ?? '';
  if (command !== '' || pub !== '') {
    if (command === '' || pub === '') throw new Error(`${prefix}_SIGNER_COMMAND and ${prefix}_PUBLIC_KEY must be set together`);
    return commandSigner(pub, splitCommand(command));
  }
  const secret = env[`${prefix}_SECRET`] ?? '';
  if (secret === '') return null;
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new Error(`${prefix}_SECRET is not a valid S... secret key`);
  return Keypair.fromSecret(secret);
}

/** Add each signer's signature over the transaction hash. */
export async function signWith(tx: Transaction | FeeBumpTransaction, signers: Signer[]): Promise<void> {
  const hash = Buffer.from(tx.hash());
  for (const s of signers) {
    const sig = await s.sign(hash);
    tx.addSignature(s.publicKey(), Buffer.from(sig).toString('base64'));
  }
}

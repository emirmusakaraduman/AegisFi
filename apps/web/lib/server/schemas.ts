/**
 * Request shapes for the API routes, as zod schemas. A route parses the body once, here, and gets
 * typed values (or a 400 naming the first problem) instead of casting `unknown` to a record.
 * The domain rules (reserve limits, adapter limits) stay where they were; this is the shape and the
 * address formats. Messages are the ones the routes always gave.
 */
import { StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { BadRequest } from './errors.ts';

/** Parse `raw` with `schema`; a failure is a BadRequest carrying the first issue's message. */
export function parseWith<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  throw new BadRequest(r.error.issues[0]?.message ?? 'invalid request');
}

const jsonObject = z.record(z.string(), z.unknown(), { error: 'body must be a JSON object' });

/** A JSON object body; a missing body (null/undefined) counts as an empty one, anything else that is not an object is refused. */
export function asRecord(raw: unknown): Record<string, unknown> {
  return parseWith(jsonObject, raw ?? {});
}

export const stellarAccount = z.string({ error: 'address must be a Stellar account (G...)' }).refine((a) => StrKey.isValidEd25519PublicKey(a), { error: 'address must be a Stellar account (G...)' });

/** `what` names the field in the message: "pool must be a contract address (C...)". */
export const contractAddress = (what: string) => z.string({ error: `${what} must be a contract address (C...)` }).refine((a) => StrKey.isValidContract(a), { error: `${what} must be a contract address (C...)` });

/** Optional: missing, null and '' all mean "not given". */
export const optionalOf = <T extends z.ZodType>(schema: T) => z.union([z.literal(''), z.null(), z.undefined()]).or(schema).transform((v) => (v === '' || v === null ? undefined : (v as z.output<T> | undefined)));

export const addressBody = z.object({ address: stellarAccount });
export const xdrBody = z.object({ xdr: z.string({ error: 'xdr must be a testnet transaction' }) });

export const prepareBody = (walletSteps: ReadonlySet<string>) =>
  z.object({
    step: z.unknown().refine((s) => typeof s === 'string' && walletSteps.has(s), { error: (iss) => `unknown wallet step ${String(iss.input)}` }) as z.ZodType<string>,
    address: stellarAccount,
    plan: z.unknown().optional(),
    pool: z.string({ error: 'pool must be a contract address (C...)' }).nullish(),
  });

export const statusBody = z.object({
  address: z.string({ error: 'address must be a Stellar account (G...)' }).nullish(),
  pool: z.string({ error: 'pool must be a contract address (C...)' }).nullish(),
  plan: z.unknown().optional(),
});

export const recoverBody = z.object({ address: stellarAccount, plan: z.unknown().optional() });

/** The testnet helper services: which one, and what it needs. */
export const serviceBody = z.discriminatedUnion('action', [z.object({ action: z.literal('fund-lp'), address: stellarAccount }), z.object({ action: z.literal('authorize'), pool: contractAddress('pool') })], { error: 'unknown action' });

export const guardPrepareBody = (steps: readonly string[]) =>
  z.object({
    step: z.unknown().refine((s) => typeof s === 'string' && steps.includes(s), { error: (iss) => `unknown guard step ${String(iss.input)}` }) as z.ZodType<string>,
    address: stellarAccount,
  });

export const navBody = z.object({ contractId: z.string({ error: 'contractId must be a contract address (C…)' }).trim().refine((a) => StrKey.isValidContract(a), { error: 'contractId must be a contract address (C…)' }) });

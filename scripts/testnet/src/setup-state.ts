/**
 * Saved progress of `setup-pool.ts` (`deployments/testnet.local.json`,
 * git-ignored). Addresses and finished-step flags only, never secrets.
 *
 * A state file belongs to the Phase 2 deployment it was made with: if the
 * mock oracle, adapter or adapter admin in `.env` changed since, its finished
 * steps describe other contracts and must not be trusted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type State = Record<string, string | boolean>;

/** What a state file was built on. */
export interface Binding {
  mockOracle: string;
  adapter: string;
  adapterAdmin: string;
}

const BINDING_KEYS: Record<keyof Binding, string> = {
  mockOracle: 'boundMockOracle',
  adapter: 'boundAdapter',
  adapterAdmin: 'boundAdapterAdmin',
};

export function readState(path: string, fresh: boolean): State {
  if (fresh || !existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON (a write was cut short?). Delete it or run with --fresh to start over.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string' && typeof v !== 'boolean') throw new Error(`${path}: ${k} is not a string or boolean`);
  }
  return parsed as State;
}

export function writeState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * Bind an empty state to `binding`, or check that a saved one was made with
 * the same contracts. Throws, naming the difference, when it was not.
 */
export function bindState(state: State, binding: Binding): void {
  const saved = Object.keys(state).length > 0;
  const diffs: string[] = [];
  for (const [field, key] of Object.entries(BINDING_KEYS) as [keyof Binding, string][]) {
    if (saved && state[key] !== binding[field]) diffs.push(`${field}: state ${String(state[key] ?? '(none)')}, .env ${binding[field]}`);
  }
  if (diffs.length > 0) {
    throw new Error(`The saved setup state was made with other Phase 2 contracts (${diffs.join('; ')}). Re-run with --fresh.`);
  }
  for (const [field, key] of Object.entries(BINDING_KEYS) as [keyof Binding, string][]) state[key] = binding[field];
}

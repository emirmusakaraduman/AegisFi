/** The deploy screen's saved progress (per wallet and plan), validated on read (lib/storage.ts). */
import type { StoreSchema } from './storage.ts';

export const STEP_IDS = ['fund', 'deploy', 'queue-usdc', 'set-usdc', 'queue-rwa', 'set-rwa', 'fund-lp', 'deposit', 'authorize', 'activate'] as const;
export type StepId = (typeof STEP_IDS)[number];

export interface StepState {
  status: 'pending' | 'running' | 'done' | 'error';
  hash?: string | null;
  detail?: string;
}
export interface Progress {
  pool: string | null;
  steps: Partial<Record<StepId, StepState>>;
}

const STATUSES = new Set(['pending', 'running', 'done', 'error']);
const MAX_TEXT = 2_000;

function stepState(v: unknown): StepState | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o['status'] !== 'string' || !STATUSES.has(o['status'])) return null;
  const out: StepState = { status: o['status'] as StepState['status'] };
  if ('hash' in o && o['hash'] !== undefined) {
    if (o['hash'] !== null && (typeof o['hash'] !== 'string' || !/^[0-9a-fA-F]{64}$/.test(o['hash']))) return null;
    out.hash = o['hash'] as string | null;
  }
  if ('detail' in o && o['detail'] !== undefined) {
    if (typeof o['detail'] !== 'string') return null;
    out.detail = o['detail'].slice(0, MAX_TEXT);
  }
  return out;
}

/** A well-formed Progress, or null. Unknown steps are dropped; a bad step makes the whole value invalid. */
export function parseProgress(v: unknown): Progress | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const pool = o['pool'];
  if (pool !== null && (typeof pool !== 'string' || !/^C[A-Z2-7]{55}$/.test(pool))) return null;
  const rawSteps = o['steps'];
  if (!rawSteps || typeof rawSteps !== 'object' || Array.isArray(rawSteps)) return null;
  const steps: Progress['steps'] = {};
  for (const id of STEP_IDS) {
    const s = (rawSteps as Record<string, unknown>)[id];
    if (s === undefined) continue;
    const parsed = stepState(s);
    if (!parsed) return null;
    steps[id] = parsed;
  }
  return { pool, steps };
}

/** Version 1 is the first enveloped form; the bare object an earlier release wrote still reads. */
export const PROGRESS_SCHEMA: StoreSchema<Progress> = { version: 1, parse: parseProgress, migrate: parseProgress };

export const EMPTY_PROGRESS = (): Progress => ({ pool: null, steps: {} });

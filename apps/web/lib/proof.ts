// The result of `pnpm proof` (scripts/proof/run.ts): the claims of the
// "What the tests show" section and the outcome of the tests behind each one.
// The page renders this file, so a badge says only what the last run found.
import data from '../data/proof.json';

export type ProofStatus = 'passed' | 'failed' | 'missing';

export interface ProofTest {
  runner: 'cargo' | 'vitest';
  name: string;
  file: string;
  line: number | null;
  status: ProofStatus;
  command: string;
}

export interface ProofClaim {
  id: string;
  statement: string;
  source: string;
  suite: string;
  status: ProofStatus;
  tests: ProofTest[];
}

export interface ProofReport {
  schema: string;
  schemaVersion: string;
  generatedAt: string;
  environment: 'ci' | 'local';
  commit: string | null;
  repoUrl: string | null;
  runUrl: string | null;
  claims: ProofClaim[];
}

export const PROOF = data as ProofReport;

/** `2026-12-06`, the same on server and client (no locale, no time zone). */
export const proofDate = (r: ProofReport) => r.generatedAt.slice(0, 10);

/** The test's source on the repository host, when the run knew the repository. */
export function testHref(r: ProofReport, t: ProofTest): string | null {
  if (!r.repoUrl) return null;
  return `${r.repoUrl}/blob/${r.commit ?? 'main'}/${t.file}${t.line ? `#L${t.line}` : ''}`;
}

export const STATUS_LABEL: Record<ProofStatus, string> = { passed: 'Passed', failed: 'Failing', missing: 'Test missing' };

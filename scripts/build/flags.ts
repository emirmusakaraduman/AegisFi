/**
 * Strict flag parsing for the docs and build scripts. A typo such as `--chek`
 * used to be ignored, and the script then rewrote a file it was only meant to
 * check. Unknown flags and positional arguments are errors here (exit code 2).
 */
import { parseArgs } from 'node:util';

export class UsageError extends Error {}

/** The flags given, each one of `allowed` (names without dashes). Throws UsageError otherwise. */
export function parseFlags(argv: string[], allowed: readonly string[]): Set<string> {
  const options = Object.fromEntries(allowed.map((n) => [n, { type: 'boolean' as const }]));
  try {
    const { values } = parseArgs({ args: argv, options, strict: true, allowPositionals: false });
    return new Set(Object.keys(values));
  } catch (e) {
    throw new UsageError(`${e instanceof Error ? e.message.split('\n')[0] : String(e)} (allowed: ${allowed.map((n) => `--${n}`).join(', ')})`);
  }
}

/** Run `main`, turning a UsageError into a message and exit code 2. */
export function runCli(main: () => number): number {
  try {
    return main();
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

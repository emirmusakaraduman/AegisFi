/**
 * Reading and updating the repo's `.env` without losing comments or order.
 * `.env` is git-ignored: it holds the testnet secret keys.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export function missingEnvMessage(path: string): string {
  return `${path} not found. Run \`cp .env.example .env\` in the repository root (testnet only; secret keys are generated for you where a script can), then run this command again.`;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Set `updates` in `.env` text. An existing `KEY=` line (not commented out) is
 * replaced in place; missing keys are appended. Line endings are preserved.
 */
export function updateEnvContent(content: string, updates: Record<string, string>): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));
  for (const [key, value] of pending) {
    if (!KEY.test(key)) throw new Error(`Invalid env key "${key}"`);
    if (/[\r\n]/.test(value)) throw new Error(`Env value for ${key} contains a line break`);
  }
  const out = lines.map((line) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    const key = m?.[1];
    if (key !== undefined && pending.has(key)) {
      const value = pending.get(key) as string;
      pending.delete(key);
      return `${key}=${value}`;
    }
    return line;
  });
  if (pending.size > 0) {
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    for (const [key, value] of pending) out.push(`${key}=${value}`);
    out.push('');
  }
  return out.join(eol);
}

export class EnvFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Create `.env` from `.env.example` if it does not exist yet. Returns true if created. */
  ensureFrom(examplePath: string): boolean {
    if (existsSync(this.path)) return false;
    copyFileSync(examplePath, this.path);
    return true;
  }

  exists(): boolean {
    return existsSync(this.path);
  }

  private text(): string {
    try {
      return readFileSync(this.path, 'utf8');
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') throw new Error(missingEnvMessage(this.path));
      throw e;
    }
  }

  read(): Record<string, string> {
    return parseEnv(this.text()) as Record<string, string>;
  }

  /** Write `updates` immediately, so a later failure cannot lose a new key or address. */
  set(updates: Record<string, string>): void {
    // Write a sibling file and rename it over .env: a crash mid-write cannot
    // leave a truncated .env (and lose the testnet secrets in it).
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, updateEnvContent(this.text(), updates), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/**
 * A lock file so two keepers cannot run at once (two keepers would race on the
 * same key's sequence numbers and double the fees). The lock holds the owner's
 * pid and host. A lock whose process is gone (a crash, a power cut) is stale and
 * is taken over; a lock of a live process on this host refuses the second start.
 * A lock from another host cannot be checked: it is refused, and the message says
 * which file to delete if the other keeper is really gone.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

export interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
}

export interface LockDeps {
  pid?: number;
  host?: string;
  now?: () => Date;
  /** Replaces the process liveness check (tests). */
  isAlive?: (pid: number) => boolean;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but is not ours.
    return (e as { code?: string }).code === 'EPERM';
  }
}

function readLock(file: string): LockInfo | null {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8')) as Partial<LockInfo>;
    return typeof o.pid === 'number' && typeof o.host === 'string' ? { pid: o.pid, host: o.host, startedAt: String(o.startedAt ?? '') } : null;
  } catch {
    return null;
  }
}

/** Take the lock or throw. Returns the release function (idempotent). */
export function acquireLock(file: string, deps: LockDeps = {}): () => void {
  const pid = deps.pid ?? process.pid;
  const host = deps.host ?? hostname();
  const alive = deps.isAlive ?? processAlive;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ pid, host, startedAt: (deps.now?.() ?? new Date()).toISOString() } satisfies LockInfo)}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        // Only remove our own lock.
        if (readLock(file)?.pid === pid) {
          try {
            unlinkSync(file);
          } catch {
            /* already gone */
          }
        }
      };
    } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e;
      const held = readLock(file);
      if (held && held.host !== host) {
        throw new Error(`${file} is held by pid ${held.pid} on host ${held.host} (since ${held.startedAt}); another keeper may be running. If it is gone, delete the file.`);
      }
      if (held && held.pid !== pid && alive(held.pid)) {
        throw new Error(`another keeper is running (pid ${held.pid}, since ${held.startedAt}); lock file ${file}`);
      }
      // Stale (dead owner, torn or unreadable file): remove it and try once more.
      try {
        unlinkSync(file);
      } catch {
        /* a racing keeper removed it first */
      }
    }
  }
  throw new Error(`could not take the keeper lock ${file}: another keeper started at the same time`);
}

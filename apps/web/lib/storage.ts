/**
 * Versioned, validated localStorage. Whatever a key holds is untrusted: it may be hand-edited,
 * cut off, written by an older release or by another tab. Every read goes through a schema; a value
 * that fails it is removed and the caller gets `null` (so it falls back to its defaults) instead of
 * a crash. Values are stored as `{ v: <version>, data: ... }`.
 */
export interface StoreSchema<T> {
  /** Bumped when the stored shape changes. */
  version: number;
  /** Validate (and normalise) the data of the current version; null = not valid. */
  parse(data: unknown): T | null;
  /** Read what an older release stored (a bare value, or `{ v: <older> }`); null = drop it. */
  migrate?(old: unknown): T | null;
}

type Reader = Pick<Storage, 'getItem'>;
type Writer = Pick<Storage, 'setItem'>;
type Remover = Pick<Storage, 'removeItem'>;

const isEnvelope = (x: unknown): x is { v: unknown; data: unknown } => !!x && typeof x === 'object' && !Array.isArray(x) && 'v' in x && 'data' in x;

/** The value under `key`, or null (and the key removed when it was there but unusable). Never throws. */
export function loadVersioned<T>(storage: Reader & Partial<Remover>, key: string, schema: StoreSchema<T>): T | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null; // storage blocked: nothing to clear either
  }
  if (raw === null) return null;
  let value: T | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isEnvelope(parsed) && parsed.v === schema.version) value = schema.parse(parsed.data);
    else value = schema.migrate ? schema.migrate(parsed) : null;
  } catch {
    value = null;
  }
  if (value === null) {
    try {
      storage.removeItem?.(key);
    } catch {
      /* cannot clear: the next read fails the same way and falls back again */
    }
  }
  return value;
}

/** Store `value`; a blocked or full storage is ignored (the page works without it). */
export function saveVersioned<T>(storage: Writer, key: string, schema: StoreSchema<T>, value: T): void {
  try {
    storage.setItem(key, JSON.stringify({ v: schema.version, data: value }));
  } catch {
    /* storage blocked or full */
  }
}

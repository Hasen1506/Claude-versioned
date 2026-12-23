/**
 * Content-addressed LRU cache for the engines. The key is the hash of the whole dataset, so no engine can answer
 * from before an edit it happens to read. Every answer is a fresh copy: a caller that changes it changes only its own.
 * A "shared" answer (the plan with its thousands of requirements, read by every other engine) is one frozen object:
 * a caller that tries to change it gets an error.
 */
import crypto from "node:crypto";
import type { Dataset } from "../types.ts";

const MAX_ENTRIES = 64;

function freeze<T>(v: T): T {
  if (typeof v !== "object" || v === null || Object.isFrozen(v)) return v;
  if (v instanceof Map) {
    for (const x of v.values()) freeze(x);
    v.set = v.delete = v.clear = () => { throw new TypeError("This cached answer is shared: copy it before changing it"); };
  } else for (const x of Object.values(v)) freeze(x);
  return Object.freeze(v);
}

const stores = new Map<string, Map<string, unknown>>();
const stats = {
  hits: 0,
  misses: 0,
  byNamespace: {} as Record<string, { hits: number; misses: number }>,
};

export function memoizeEngine<T>(
  namespace: string,
  ds: Dataset,
  extraKey: string,
  compute: () => T,
  shared = false,
): T {
  let bucket = stores.get(namespace);
  if (!bucket) {
    bucket = new Map<string, unknown>();
    stores.set(namespace, bucket);
  }
  const nsStat = (stats.byNamespace[namespace] ??= { hits: 0, misses: 0 });
  // Hashed on every call, not remembered per object: callers may edit a dataset in place. About 4 ms for 1,000 products.
  const fp = crypto.createHash("sha256").update(JSON.stringify(ds)).digest("hex");
  const key = extraKey ? `${fp}|${extraKey}` : fp;
  if (bucket.has(key)) {
    const val = bucket.get(key) as T;
    bucket.delete(key);
    bucket.set(key, val);
    stats.hits += 1;
    nsStat.hits += 1;
    return shared ? val : structuredClone(val);
  }
  stats.misses += 1;
  nsStat.misses += 1;
  const val = shared ? freeze(compute()) : compute();
  if (bucket.size >= MAX_ENTRIES) {
    const oldest = bucket.keys().next().value;
    if (oldest !== undefined) bucket.delete(oldest);
  }
  bucket.set(key, val);
  return shared ? val : structuredClone(val);
}

export function clearEngineCache(): void {
  stores.clear();
  stats.hits = 0;
  stats.misses = 0;
  stats.byNamespace = {};
}

export function getEngineCacheStats(): {
  hits: number;
  misses: number;
  hit_rate: number;
  namespaces: Record<string, { hits: number; misses: number; size: number }>;
} {
  const total = stats.hits + stats.misses;
  const namespaces: Record<string, { hits: number; misses: number; size: number }> = {};
  for (const [k, v] of Object.entries(stats.byNamespace)) {
    namespaces[k] = { ...v, size: stores.get(k)?.size ?? 0 };
  }
  return {
    hits: stats.hits,
    misses: stats.misses,
    hit_rate: total > 0 ? Math.round((stats.hits / total) * 1000) / 1000 : 0,
    namespaces,
  };
}

/**
 * Content-addressed LRU cache for the engines. The key is the hash of the whole dataset, so no engine can answer
 * from before an edit it happens to read. Every answer is a fresh copy: a caller that changes it changes only its own.
 * A "shared" answer (the plan with its thousands of requirements, read by every other engine) is one frozen object:
 * a caller that tries to change it gets an error.
 */
import crypto from "node:crypto";
import type { Dataset } from "../types.ts";

const MAX_ENTRIES = 64;

const SHARED_ERR = () => { throw new TypeError("This cached answer is shared: copy it before changing it"); };

function freeze<T>(v: T, seen = new WeakSet<object>()): T {
  if (typeof v !== "object" || v === null || Object.isFrozen(v) || seen.has(v)) return v;
  seen.add(v);
  if (v instanceof Map) {
    for (const [k, x] of v.entries()) { freeze(k, seen); freeze(x, seen); }
    Object.defineProperties(v, {
      set: { value: SHARED_ERR, configurable: false, writable: false },
      delete: { value: SHARED_ERR, configurable: false, writable: false },
      clear: { value: SHARED_ERR, configurable: false, writable: false },
    });
  } else if (v instanceof Set) {
    for (const x of v.values()) freeze(x, seen);
    Object.defineProperties(v, {
      add: { value: SHARED_ERR, configurable: false, writable: false },
      delete: { value: SHARED_ERR, configurable: false, writable: false },
      clear: { value: SHARED_ERR, configurable: false, writable: false },
    });
  } else for (const x of Object.values(v)) freeze(x, seen);
  return Object.freeze(v);
}

/** Feeds a canonical, collision-free representation of `v` into `hash`, distinguishing NaN, ±Infinity, -0, null, and undefined. */
function hashValue(hash: crypto.Hash, v: unknown): void {
  const stack = new Map<object, number>();
  let nextId = 0;
  let buf = "";
  const write = (s: string) => {
    buf += s;
    if (buf.length >= 65536) { hash.update(buf); buf = ""; }
  };
  const visit = (x: unknown): void => {
    if (x === null) { write("N;"); return; }
    const t = typeof x;
    if (t === "undefined") { write("U;"); return; }
    if (t === "boolean") { write(x ? "T;" : "F;"); return; }
    if (t === "number") {
      const n = x as number;
      if (Number.isNaN(n)) write("D:NaN;");
      else if (n === Infinity) write("D:Inf;");
      else if (n === -Infinity) write("D:-Inf;");
      else if (Object.is(n, -0)) write("D:-0;");
      else write(`D:${n};`);
      return;
    }
    if (t === "bigint") { write(`B:${x};`); return; }
    if (t === "string") { write(`S:${JSON.stringify(x)};`); return; }
    if (t !== "object") { write(`X:${t};`); return; }
    const obj = x as object;
    const seen = stack.get(obj);
    if (seen !== undefined) { write(`C:${seen};`); return; }
    const id = nextId++;
    stack.set(obj, id);
    if (Array.isArray(obj)) {
      write("[");
      for (let i = 0; i < obj.length; i++) visit(obj[i]);
      write("];");
    } else if (obj instanceof Date) {
      write(`DT:${Number.isNaN(obj.getTime()) ? "Invalid" : obj.toISOString()};`);
    } else if (obj instanceof RegExp) {
      write(`RE:${JSON.stringify(obj.source)}/${obj.flags};`);
    } else if (obj instanceof Map) {
      write("M{");
      for (const [k, val] of obj.entries()) { visit(k); visit(val); }
      write("};");
    } else if (obj instanceof Set) {
      write("ST[");
      for (const val of obj.values()) visit(val);
      write("];");
    } else {
      const rec = obj as Record<string, unknown>;
      const keys = Object.keys(rec).sort();
      write("{");
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        write(`K:${JSON.stringify(k)}:`);
        visit(rec[k]);
      }
      write("};");
    }
    stack.delete(obj);
  };
  visit(v);
  if (buf) hash.update(buf);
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
  // Hashed on every call, not remembered per object: callers may edit a dataset in place.
  const hash = crypto.createHash("sha256");
  hashValue(hash, ds);
  const fp = hash.digest("hex");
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

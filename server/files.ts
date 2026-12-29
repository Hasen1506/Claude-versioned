/**
 * Where everything is kept: named files under one directory (`SCP_DATA_DIR`), in a Firestore database where the host
 * wipes its disk (`firestore.ts`), or in memory for tests (`SCP_DISABLE_PERSIST=1`). A write is on the disk when it
 * returns, or it throws; one to Firestore is there before the answer goes out. Nothing is ever reported as saved that
 * is not. One server process owns the data.
 */
import fs from "node:fs";
import path from "node:path";
import { closedStore, openFirestore, type FirebaseConfig, type Store } from "./firestore.ts";

export interface Files {
  read(key: string): Buffer | null;
  write(key: string, data: string | Buffer): void;
  append(key: string, text: string): void;
  remove(key: string): void;
  /** Keys that start with `prefix` (a directory name ending in "/"), without going into directories below it. */
  list(prefix: string): string[];
}

const ensureNdjsonNewline = (prev: Buffer | null, next: string) =>
  prev && prev.length > 0 && prev[prev.length - 1] !== 0x0a && next.length > 0 && !next.startsWith("\n") ? `\n${next}` : next;

export function memoryFiles(): Files {
  const kept = new Map<string, Buffer>();
  return {
    read: (key) => kept.get(key) ?? null,
    write: (key, data) => { kept.set(key, Buffer.from(data)); },
    append: (key, text) => {
      const prev = kept.get(key) ?? null;
      const chunk = key.endsWith(".ndjson") ? ensureNdjsonNewline(prev, text) : text;
      kept.set(key, Buffer.concat([prev ?? Buffer.alloc(0), Buffer.from(chunk)]));
    },
    remove: (key) => { kept.delete(key); },
    list: (prefix) => [...kept.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")),
  };
}

const LOCK_NAME = ".scp.lock";
const LOCK_HEARTBEAT_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const heldLocks = new Map<string, () => void>();
const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
function acquireDiskLock(root: string): void {
  const dir = path.resolve(root), lockFile = path.join(dir, LOCK_NAME);
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const payload = () => JSON.stringify({ pid: process.pid, stamp, heartbeatAt: Date.now() });
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return; }
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return;   // read-only or non-directory root: storageTrouble() reports 503
      let existing: { pid?: number; heartbeatAt?: number } | null = null;
      try { existing = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: number; heartbeatAt?: number }; } catch { existing = null; }
      const alive = typeof existing?.pid === "number" && isPidAlive(existing.pid);
      const fresh = typeof existing?.heartbeatAt === "number" && Date.now() - existing.heartbeatAt < LOCK_STALE_MS;
      if (alive && fresh) throw new Error(`Another server process (PID ${existing!.pid}) is already using ${dir}.`);
      try { fs.rmSync(lockFile, { force: true }); } catch { /* retry or report */ }
      continue;
    }
    try {
      fs.writeFileSync(fd, payload());
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const timer = setInterval(() => {
      try {
        const cur = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { stamp?: string };
        if (cur.stamp === stamp) fs.writeFileSync(lockFile, payload());
      } catch { /* ignore if removed externally */ }
    }, LOCK_HEARTBEAT_MS);
    timer.unref();
    const release = () => {
      clearInterval(timer);
      heldLocks.delete(dir);
      try {
        const cur = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { stamp?: string };
        if (cur.stamp === stamp) fs.rmSync(lockFile, { force: true });
      } catch { /* already gone */ }
    };
    heldLocks.set(dir, release);
    process.once("exit", release);
    return;
  }
}
export function releaseDiskLock(root: string): void { heldLocks.get(path.resolve(root))?.(); }

export function diskFiles(root: string): Files {
  acquireDiskLock(root);
  const at = (key: string) => {
    const file = path.resolve(root, key);
    if (!file.startsWith(path.resolve(root) + path.sep)) throw new Error(`outside the data directory: ${key}`);
    return file;
  };
  const sync = (file: string, flags: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, flags, 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  return {
    read(key) {
      try {
        return fs.readFileSync(at(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    write(key, data) {
      const file = at(key), tmp = `${file}.tmp`;
      try {
        sync(tmp, "w", data);
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      const dir = fs.openSync(path.dirname(file), "r");   // the new name itself survives a power cut
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    },
    append(key, text) {
      const file = at(key);
      let chunk = text;
      if (key.endsWith(".ndjson") && text.length > 0 && !text.startsWith("\n")) {
        try {
          const stat = fs.statSync(file);
          if (stat.size > 0) {
            const fd = fs.openSync(file, "r");
            try {
              const tail = Buffer.alloc(1);
              fs.readSync(fd, tail, 0, 1, stat.size - 1);
              if (tail[0] !== 0x0a) chunk = `\n${text}`;
            } finally {
              fs.closeSync(fd);
            }
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
      sync(file, "a", chunk);
    },
    remove: (key) => fs.rmSync(at(key), { force: true }),
    list(prefix) {
      const dir = at(`${prefix}x`).slice(0, -1);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && !f.name.endsWith(".tmp") && f.name !== LOCK_NAME).map((f) => prefix + f.name);
    },
  };
}

export const dataDir = () => path.resolve(process.env.SCP_DATA_DIR || ".scp-data");

export type Kind = "memory" | "file" | "firestore";
/** Google Cloud Run (where AI Studio publishes) wipes its disk, so there the data goes to Firestore. `npm run dev`, which
 *  AI Studio's preview runs, keeps files: it must not take the data over from the published app. */
export function kindOf(env: NodeJS.ProcessEnv = process.env, args = process.argv): Kind {
  if (env.SCP_DISABLE_PERSIST === "1") return "memory";
  if (env.SCP_STORE === "firestore" || env.SCP_STORE === "file") return env.SCP_STORE;
  return env.K_SERVICE && !args.includes("--dev") ? "firestore" : "file";
}
export const kind = kindOf();
/** Kept only until the host puts this server to sleep. */
export const passingOnly = kind === "file" && !!process.env.K_SERVICE;

let store: Store | null = null, stopped: (why: string) => void = () => {};
/** Told when the database stopped taking what this server holds: it must start again from what is kept. */
export const onBroken = (f: typeof stopped) => { stopped = f; };
if (kind === "firestore") {
  const file = process.env.SCP_FIREBASE_CONFIG || path.join(import.meta.dirname, "..", "firebase-applet-config.json"), password = process.env.SCP_STORE_PASSWORD?.trim();
  if (!fs.existsSync(file)) store = closedStore("This app has no firebase-applet-config.json, so it does not know its database.");
  else if (password && password.length < 20) store = closedStore("SCP_STORE_PASSWORD is too short: use 20 characters or more.");
  else store = await openFirestore(JSON.parse(fs.readFileSync(file, "utf-8")) as FirebaseConfig, password || undefined, (why) => stopped(why));
}
export const files: Files = store ?? (kind === "memory" ? memoryFiles() : diskFiles(dataDir()));
export const storesElsewhere = store !== null;
/** Everything written so far is kept for good, or this throws. */
export const saved = async (): Promise<void> => { await store?.saved(); };
/** This server started without its database, and could have it now. */
export const reachableAgain = async () => (store?.trouble() ? store.reachable() : false);
/** Fetch these folders before a request reads them, and check that this server still owns the data. */
export async function openFolders(folders: string[]): Promise<void> {
  if (!store) return;
  await store.confirm();
  await Promise.all(folders.map((f) => store!.open(f)));
}

/** Why nothing could be saved just now, or null when it can. */
export function storageTrouble(): string | null {
  if (store) return store.trouble();
  if (kind === "memory") return null;
  try {
    fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    fs.accessSync(dataDir(), fs.constants.W_OK);
    const { bavail, bsize } = fs.statfsSync(dataDir());
    return bavail * bsize < 64 * 1024 * 1024 ? "The disk is full." : null;
  } catch {
    return "The data folder can't be written to.";
  }
}

/** A JSON file, or null when there is none. One that cannot be read stops the server: starting empty would overwrite
 *  the only copy with nothing. */
export function readJson<T>(key: string, from: Files = files): T | null {
  const raw = from.read(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw.toString("utf-8")) as T;
  } catch {
    throw new Error(`${key} in ${store ? "Firestore" : dataDir()} is damaged. The server did not start, so nothing is overwritten: put back a backup of that file, or move it away.`);
  }
}

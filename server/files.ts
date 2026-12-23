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

export function memoryFiles(): Files {
  const kept = new Map<string, Buffer>();
  return {
    read: (key) => kept.get(key) ?? null,
    write: (key, data) => { kept.set(key, Buffer.from(data)); },
    append: (key, text) => { kept.set(key, Buffer.concat([kept.get(key) ?? Buffer.alloc(0), Buffer.from(text)])); },
    remove: (key) => { for (const k of kept.keys()) if (k === key || k.startsWith(`${key}/`)) kept.delete(k); },
    list: (prefix) => [...kept.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/")),
  };
}

export function diskFiles(root: string): Files {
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
    append: (key, text) => sync(at(key), "a", text),
    remove: (key) => fs.rmSync(at(key), { recursive: true, force: true }),
    list(prefix) {
      const dir = at(`${prefix}x`).slice(0, -1);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && !f.name.endsWith(".tmp")).map((f) => prefix + f.name);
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

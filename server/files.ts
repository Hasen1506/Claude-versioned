/**
 * Where everything is kept: named files under one directory (`SCP_DATA_DIR`), or in memory for tests
 * (`SCP_DISABLE_PERSIST=1`). A write is on the disk when it returns, or it throws: nothing is ever reported as saved
 * that is not. One server process owns the directory.
 */
import fs from "node:fs";
import path from "node:path";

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
export const files: Files = process.env.SCP_DISABLE_PERSIST === "1" ? memoryFiles() : diskFiles(dataDir());

/** Why nothing could be saved just now, or null when it can. */
export function storageTrouble(): string | null {
  if (process.env.SCP_DISABLE_PERSIST === "1") return null;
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
    throw new Error(`${key} in ${dataDir()} is damaged. The server did not start, so nothing is overwritten: put back a backup of that file, or move it away.`);
  }
}

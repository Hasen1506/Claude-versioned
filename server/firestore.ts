/**
 * The files of `files.ts` kept in a Firestore database, for a host whose disk is wiped (Google AI Studio, Cloud Run).
 *
 * A copy in memory answers every read. A write changes that copy and joins a queue; an answer leaves the server only
 * once the queue is in the database (`saved()`, see `holdAnswers`), so nothing is reported as saved that is not. When
 * the database stops taking writes, the copy is ahead of it: the server says so, takes nothing more and starts again
 * from what the database has.
 *
 * One server owns the data. Every commit carries the owner's record with the time it was last written, so a server
 * that has been replaced (two run for a moment while a new version goes live) cannot overwrite its successor.
 */
import crypto from "node:crypto";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { Files } from "./files.ts";
import { Refused } from "./refused.ts";

export interface FirebaseConfig { projectId: string; firestoreDatabaseId: string; apiKey: string }
export interface Store extends Files {
  /** Everything written so far is in the database, or this throws why not. */
  saved(): Promise<void>;
  /** Load a folder (`companies/ID`, `browsers/HASH`) before anything in it is read. */
  open(folder: string): Promise<void>;
  /** This server still owns the data (asked at most every half minute), or this throws. */
  confirm(): Promise<void>;
  /** For a store that could not be opened: could it be now? */
  reachable(): Promise<boolean>;
  /** Why nothing can be saved, or null. */
  trouble(): string | null;
}

const gzip = promisify<Buffer, Buffer>(zlib.gzip);
const PART = 900_000;             // a document holds 1 MiB
const COMMIT = 9_000_000;         // a request holds 10 MiB
const MOST = 6_500_000;           // so one file, written out as text, still fits in a request
const TAIL = 128 * 1024;          // a log's last part grows to this, then a new one starts
const PATIENCE = 10_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The account this server signs in with. Its address is under the project's own domain, so nobody else can have it. */
export const serverAccount = (c: FirebaseConfig) => `server@${c.projectId}.firebaseapp.com`;

// ---- talking to Google ----------------------------------------------------------------------------------------------
class Answered extends Error {
  code: number; reason: string;
  constructor(code: number, reason: string, message: string) { super(message); this.code = code; this.reason = reason; }
}
async function ask(url: string, init: RequestInit): Promise<any> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  let out: any = null;
  try { out = JSON.parse(text); } catch { /* not JSON */ }
  if (r.ok) return out;
  const e = (Array.isArray(out) ? out[0] : out)?.error ?? {};
  throw new Answered(r.status, String(e.status ?? ""), String(e.message ?? text).slice(0, 300));
}
const asJson = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

type Token = () => Promise<string>;
function kept(get: () => Promise<{ token: string; seconds: number }>): Token {
  let now: { token: string; until: number } | null = null;
  return async () => {
    if (!now || now.until < Date.now()) {
      const { token, seconds } = await get();
      now = { token, until: Date.now() + (seconds - 300) * 1000 };
    }
    return now.token;
  };
}
/** As a Firebase user, so the database's Security Rules decide: works where the host gives no service permissions. */
function byPassword(c: FirebaseConfig, password: string): Token {
  const local = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const at = local ? `http://${local}/identitytoolkit.googleapis.com` : "https://identitytoolkit.googleapis.com";
  return kept(async () => {
    const r = await ask(`${at}/v1/accounts:signInWithPassword?key=${c.apiKey}`, asJson({ email: serverAccount(c), password, returnSecureToken: true }));
    return { token: r.idToken, seconds: Number(r.expiresIn) };
  });
}
/** As the service account Google runs this server under. */
const byService = (): Token => kept(async () => {
  const r = await ask("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "Metadata-Flavor": "Google" } });
  return { token: r.access_token, seconds: Number(r.expires_in) };
});

/** What went wrong, for the person who runs the server. */
function explain(e: unknown, c: FirebaseConfig, password: boolean): string {
  if (!(e instanceof Answered)) return "The Firestore database could not be reached.";
  if (/INVALID_LOGIN_CREDENTIALS|EMAIL_NOT_FOUND|INVALID_PASSWORD|USER_DISABLED/.test(e.message)) return `Firebase did not accept the server's own sign-in: there is no user ${serverAccount(c)} in Firebase Authentication, or SCP_STORE_PASSWORD is not its password.`;
  if (/OPERATION_NOT_ALLOWED|PASSWORD_LOGIN_DISABLED|CONFIGURATION_NOT_FOUND/.test(e.message)) return "Sign-in with e-mail and password is turned off in Firebase Authentication, so the server cannot sign in to its database.";
  if (e.code === 429 || e.reason === "RESOURCE_EXHAUSTED") return "The database's free amount for today is used up. It starts again at midnight Pacific time.";
  if (e.code === 401 || e.code === 403) {
    return password ? `Firestore refused the user ${serverAccount(c)}: default firestore.rules block client-token access to /server/*. Follow docs/AI_STUDIO.md to pin the exact verified UID for ${c.firestoreDatabaseId}, or use IAM auth.`
      : "Firestore refused this server. Set SCP_STORE_PASSWORD, or give the server's service account the role Cloud Datastore User.";
  }
  if (e.code === 404) return `There is no Firestore database ${c.firestoreDatabaseId} in the project ${c.projectId}.`;
  return "The Firestore database could not be reached.";
}
const passing = (e: unknown) => !(e instanceof Answered) || e.code >= 500 || e.code === 409 || (e.code === 429 && !/quota/i.test(e.message));

// ---- files as documents -----------------------------------------------------------------------------------------------
/** What the server reads when it starts; the rest of a company or browser is read when somebody first opens it. */
const START = "start";
const folderOf = (key: string) => {
  if (!key.includes("/") || /^companies\/[^/]+(\.json|\/company\.json)$/.test(key)) return START;
  const [kind, id] = key.split("/");
  return id.endsWith(".json") ? kind : `${kind}/${id}`;
};
const docId = (key: string, part: string) => `${key.replaceAll("/", ":")}~${part}`;
const numbered = (i: number) => String(i).padStart(4, "0");
const packedAlready = (key: string) => key.endsWith(".gz");

interface Part { id: string; key: string; of: number; raw: Buffer }
/** `parts` of one file, written together; `gone`: documents to delete; `forget`: a file whose documents are not known here. */
interface Op { parts: Part[]; gone: string[]; forget?: string }
interface Doc { name: string; updateTime: string; fields: Record<string, any> }

export const APPEND_PART = /~a([0-9a-z]{10})$/;

export function split(key: string, data: Buffer): Part[] {
  const packed = packedAlready(key);
  if (packed) {
    if (data.length > MOST) throw new Refused("That is more than this server can keep in one piece.", 413);
    const cut: Buffer[] = [];
    for (let at = 0; at < data.length || !cut.length; at += PART) cut.push(data.subarray(at, at + PART));
    return cut.map((raw, i) => ({ id: docId(key, numbered(i)), key, of: cut.length, raw }));
  }
  const wholeGz = zlib.gzipSync(data, { level: 1 }).length;
  if (wholeGz > MOST) throw new Refused("That is more than this server can keep in one piece.", 413);
  if (data.length === 0 || (data.length <= PART && wholeGz <= PART)) {
    return [{ id: docId(key, numbered(0)), key, of: 1, raw: data }];
  }
  const ratio = wholeGz / data.length;
  const guess = Math.max(PART, Math.min(4 * PART, Math.floor((PART * 0.9) / Math.max(ratio, 0.05))));
  const cut: Buffer[] = [];
  for (let at = 0; at < data.length;) {
    let take = Math.min(guess, data.length - at);
    while (take > 1) {
      const gzLen = zlib.gzipSync(data.subarray(at, at + take), { level: 1 }).length;
      if (gzLen <= PART) break;
      take = Math.max(1, Math.min(take - 1, Math.floor((take * PART * 0.9) / gzLen)));
    }
    cut.push(data.subarray(at, at + take));
    at += take;
  }
  return cut.map((raw, i) => ({ id: docId(key, numbered(i)), key, of: cut.length, raw }));
}

export async function openFirestore(c: FirebaseConfig, password: string | undefined, broke: (why: string) => void = () => {}): Promise<Store> {
  const local = process.env.FIRESTORE_EMULATOR_HOST;
  const root = `projects/${c.projectId}/databases/${c.firestoreDatabaseId}/documents`;
  const at = `${local ? `http://${local}` : "https://firestore.googleapis.com"}/v1/${root}`;
  const nameOf = (id: string) => `${root}/server/${id}`;
  const token = password ? byPassword(c, password) : byService();
  const post = async (what: string, body: unknown) => ask(`${at}:${what}`, { ...asJson(body), headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` } });

  const me = crypto.randomUUID();
  let owned = "", turn = 0, confirmed = 0;                     // the owner record: when last written, how many commits
  const ownerDoc = (seq: number, updateTime?: string) => ({
    update: { name: nameOf("owner"), fields: { id: { stringValue: me }, seq: { integerValue: String(seq) }, at: { stringValue: new Date().toISOString() } } },
    ...(updateTime ? { currentDocument: { updateTime } } : {}),
  });
  const owner = async (): Promise<Doc | null> => (await post("batchGet", { documents: [nameOf("owner")] }))[0]?.found ?? null;

  const kept = new Map<string, Buffer>();
  const known = new Map<string, string[]>();                   // a file's documents
  const tails = new Map<string, { id: string; raw: Buffer }>();
  const opened = new Set<string>();
  const opening = new Map<string, Promise<void>>();
  const touched = new Map<string, number>();
  let queue: Op[] = [], queued = 0, done = 0, running: Promise<void> | null = null, broken: string | null = null;
  const refuse = () => new Refused(`${broken} Nothing was saved. Try again in a minute.`, 503);
  const giveUp = (why: string): never => {
    if (!broken) { broken = why; broke(why); }
    throw refuse();
  };

  // ---- loading
  async function* documents(field: "f" | "k", value: string, names = false): AsyncGenerator<Doc> {
    for (let after: string | null = null; ;) {
      const rows: { document?: Doc }[] = await post("runQuery", { structuredQuery: {
        from: [{ collectionId: "server" }], where: { fieldFilter: { field: { fieldPath: field }, op: "EQUAL", value: { stringValue: value } } },
        ...(names ? { select: { fields: [{ fieldPath: "__name__" }] } } : {}),
        orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }], limit: 40, ...(after ? { startAt: { values: [{ referenceValue: after }], before: false } } : {}) } });
      const docs = rows.flatMap((r) => (r.document ? [r.document] : []));
      yield* docs;
      if (docs.length < 40) return;
      after = docs.at(-1)!.name;
    }
  }
  async function load(folder: string) {
    const found = new Map<string, { id: string; of: number; raw: Buffer }[]>();
    for await (const d of documents("f", folder)) {
      const raw = Buffer.from(d.fields.b?.bytesValue ?? "", "base64"), key = d.fields.k.stringValue as string;
      found.set(key, [...(found.get(key) ?? []), { id: d.name.split("/").pop()!, of: Number(d.fields.n.integerValue), raw: d.fields.z?.booleanValue ? zlib.gunzipSync(raw) : raw }]);
    }
    return () => {
      for (const [key, all] of found) {
        const added = all.filter((p) => APPEND_PART.test(p.id)), whole = all.filter((p) => !APPEND_PART.test(p.id));
        const real = whole.filter((_, i) => i < whole[0].of);     // a shorter version may have left parts behind
        if (real.length && real.length !== real[0].of) throw new Error(`${key} is incomplete in the database. The server did not start, so nothing is overwritten.`);
        kept.set(key, Buffer.concat([...real, ...added].map((p) => p.raw)));
        known.set(key, all.map((p) => p.id));
        if (added.length) tails.set(key, { id: added.at(-1)!.id, raw: added.at(-1)!.raw });
      }
      opened.add(folder);
    };
  }

  // ---- saving
  function join(key: string, op: Op) {
    if (broken) throw refuse();
    queue.push(op);
    queued++;
    const f = folderOf(key);
    touched.set(f, (touched.get(f) ?? 0) + 1);
  }
  /** Send what waits, in the order it was written, as few commits as fit; a file is never split between two. */
  async function send() {
    const mine = queue;
    queue = [];
    for (let i = 0; i < mine.length;) {
      const docs = new Map<string, object>();
      let size = 0, from = i;
      for (; i < mine.length; i++) {
        const op = mine[i], writes: [string, object][] = [], gone = [...op.gone];
        let bytes = 0;
        for (const p of op.parts) {
          const z = !packedAlready(p.key), b = (z ? await gzip(p.raw) : p.raw).toString("base64");
          bytes += b.length;
          writes.push([p.id, { update: { name: nameOf(p.id), fields: { f: { stringValue: folderOf(p.key) }, k: { stringValue: p.key }, n: { integerValue: String(p.of) }, z: { booleanValue: z }, b: { bytesValue: b } } } }]);
        }
        if (op.forget) for await (const d of documents("k", op.forget, true)) gone.push(d.name.split("/").pop()!);
        if (i > from && (size + bytes > COMMIT || docs.size + writes.length + gone.length > 400)) break;
        size += bytes;
        for (const id of gone) docs.set(id, { delete: nameOf(id) });
        for (const [id, w] of writes) docs.set(id, w);
      }
      await commit([...docs.values()]);
      done += i - from;
    }
  }
  async function commit(writes: object[]) {
    const seq = turn + 1, until = Date.now() + PATIENCE;
    for (let tries = 0; ; tries++) {
      try {
        const r = await post("commit", { writes: [ownerDoc(seq, owned), ...writes] });
        owned = r.writeResults[0].updateTime;
        break;
      } catch (e) {
        if (e instanceof Answered && e.reason === "FAILED_PRECONDITION") {
          // either somebody else took over, or an earlier try arrived although its answer did not
          const now = await owner().catch(() => null);
          if (now?.fields.id.stringValue === me && Number(now.fields.seq.integerValue) === seq) { owned = now.updateTime; break; }
          giveUp("Another copy of this app has taken over.");
        }
        if (!passing(e) || Date.now() > until) throw e;
        await wait(Math.min(200 * 2 ** tries, 3_000));
      }
    }
    turn = seq;
    confirmed = Date.now();
  }
  async function saved() {
    const upTo = queued;
    while (done < upTo) {
      if (broken) throw refuse();
      running ??= send().catch((e: unknown) => {
        if (e instanceof Refused) throw e;
        console.error(`Saving to Firestore failed: ${String(e)}`);
        giveUp(explain(e, c, !!password));
      }).finally(() => { running = null; });
      await running;
    }
    if (broken) throw refuse();
  }

  // ---- taking over: from here no other server's commit is accepted
  for (let tries = 0; ; tries++) {
    try {
      owned = (await post("commit", { writes: [ownerDoc(0)] })).writeResults[0].updateTime;
      confirmed = Date.now();
      (await load(START))();
      break;
    } catch (e) {
      if (tries < 5 && passing(e) && !/incomplete/.test(String(e))) { await wait(300 * 2 ** tries); continue; }
      if (!(e instanceof Answered) && e instanceof Error && /incomplete/.test(e.message)) throw e;
      console.error(`Firestore could not be opened: ${String(e)}`);
      return closedStore(explain(e, c, !!password), () => owner().then(() => true, () => false));
    }
  }

  const need = (key: string) => {
    const f = folderOf(key);
    if (!opened.has(f)) throw new Error(`${f} was read before it was opened`);
  };
  return {
    read(key) { if (broken) throw refuse(); need(key); return kept.get(key) ?? null; },
    write(key, data) {
      const whole = Buffer.from(data), parts = split(key, whole), ids = parts.map((p) => p.id);
      join(key, { parts, gone: (known.get(key) ?? []).filter((id) => !ids.includes(id)) });
      kept.set(key, whole);
      known.set(key, ids);
      tails.delete(key);
    },
    append(key, text) {
      if (!text) return;
      let last = tails.get(key);
      const prev = last?.raw ?? (opened.has(folderOf(key)) ? kept.get(key) : undefined);
      const chunk = key.endsWith(".ndjson") && prev && prev.length > 0 && prev[prev.length - 1] !== 0x0a && !text.startsWith("\n") ? `\n${text}` : text;
      const more = Buffer.from(chunk), parts: Part[] = [];
      for (let at = 0; at < more.length; at += PART) {
        const piece = more.subarray(at, at + PART);
        if (last && last.raw.length + piece.length <= TAIL) last = { id: last.id, raw: Buffer.concat([last.raw, piece]) };
        else {
          // later than every part before it, even when this server's clock is behind the last one's
          const before = parseInt(APPEND_PART.exec(last?.id ?? "")?.[1] ?? "0", 36), next = Math.max(Date.now(), before + 1);
          last = { id: docId(key, `a${next.toString(36).padStart(10, "0")}`), raw: piece };
        }
        parts.push({ id: last.id, key, of: 1, raw: last.raw });
      }
      join(key, { parts, gone: [] });
      tails.set(key, last!);
      const ids = known.get(key);
      for (const p of parts) if (ids && !ids.includes(p.id)) ids.push(p.id);
      if (opened.has(folderOf(key))) kept.set(key, Buffer.concat([kept.get(key) ?? Buffer.alloc(0), more]));
    },
    remove(key) {
      const here = known.get(key), sure = opened.has(folderOf(key));
      if (sure && !here) return;
      join(key, { parts: [], gone: here ?? [], ...(sure ? {} : { forget: key }) });   // what is not here may still be there
      kept.delete(key); known.delete(key); tails.delete(key);
    },
    list(prefix) {
      if (broken) throw refuse();
      return [...kept.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"));
    },
    saved,
    open(folder) {
      if (opened.has(folder)) return Promise.resolve();
      let p = opening.get(folder);
      if (!p) {
        p = (async () => {
          for (;;) {
            await saved();
            const was = touched.get(folder), keep = await load(folder);
            if (touched.get(folder) === was) return keep();     // nothing in it was written meanwhile
          }
        })().catch((e: unknown) => {
          if (e instanceof Refused) throw e;
          console.error(`Reading ${folder.split("/")[0]} from Firestore failed: ${String(e)}`);
          throw new Refused(`${explain(e, c, !!password)} Try again in a minute.`, 503);
        }).finally(() => opening.delete(folder));
        opening.set(folder, p);
      }
      return p;
    },
    async confirm() {
      if (broken) throw refuse();
      if (Date.now() - confirmed < 30_000 || running) return;
      confirmed = Date.now();
      const now = await owner().catch(() => undefined);         // not reachable just now: a save will find out
      if (now && now.fields.id.stringValue !== me) giveUp("Another copy of this app has taken over.");
    },
    reachable: async () => false,
    trouble: () => broken,
  };
}

/** Nowhere to keep anything: calculations still work, and everything that would be kept is refused with the reason. */
export function closedStore(why: string, reachable: Store["reachable"] = async () => false): Store {
  const no = (): never => { throw new Refused(`${why} Nothing was saved.`, 503); };
  return { read: () => null, write: no, append: no, remove: no, list: () => [], saved: async () => {}, open: async () => {}, confirm: async () => {}, reachable, trouble: () => why };
}

/**
 * Google's side of `server/firestore.ts` for tests: the few calls it makes, kept in memory, with faults on demand. With
 * `FIRESTORE_EMULATOR_HOST` and `FIREBASE_AUTH_EMULATOR_HOST` set the calls go to Google's own emulators instead (as in
 * CI), and only the faults are made here; so what this fake answers is held against the real thing.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const real = { store: process.env.FIRESTORE_EMULATOR_HOST, auth: process.env.FIREBASE_AUTH_EMULATOR_HOST };
export const emulated = !!real.store;
export const CONFIG = { projectId: "demo-scp", firestoreDatabaseId: "(default)", apiKey: "demo-key" };
export const PASSWORD = "a password only for tests";
/** `down`: nothing arrives. `deaf`: it arrives, and the answer is lost. `quota`: today's amount is used up. `denied`: the rules say no. */
export type Fault = "down" | "deaf" | "quota" | "denied";

/** The app's own rules, for the emulator's project. When `verifiedServerUid` is given (emulator backend tests only),
 *  applies the Starter Tier UID-pinned + email_verified rule documented in docs/AI_STUDIO.md. */
export async function loadRules(verifiedServerUid?: string) {
  const file = path.join(import.meta.dirname, "../../firestore.rules"), own = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../../firebase-applet-config.json"), "utf8")).projectId as string;
  let content = fs.readFileSync(file, "utf8").replaceAll(own, CONFIG.projectId);
  if (verifiedServerUid) {
    const deny = "match /server/{part=**} {\n      allow read, write: if false;\n    }";
    if (!content.includes(deny)) throw new Error("expected closed /server/{part=**} rule in firestore.rules");
    content = content.replace(deny, `match /server/{part} {\n      allow read, write: if isVerified() && request.auth.uid == '${verifiedServerUid}' && request.auth.token.firebase.sign_in_provider == 'password';\n    }`);
  }
  const r = await fetch(`http://${real.store}/emulator/v1/projects/${CONFIG.projectId}:securityRules`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content }] } }) });
  if (!r.ok) throw new Error(`the rules do not load: ${await r.text()}`);
}

interface Doc { name: string; fields: any; updateTime: string }
export class Google {
  docs = new Map<string, Doc>();
  fault: Fault | null = null;
  /** How often to fail; then all is well again. */
  times = Infinity;
  commits = 0; writes = 0; reads = 0;
  private clock = Date.now();
  private server = http.createServer((q, s) => { void this.handle(q, s); });
  host = "";

  async start() {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.host = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    if (emulated) {
      await fetch(`http://${real.store}/emulator/v1/projects/${CONFIG.projectId}/databases/${CONFIG.firestoreDatabaseId}/documents`, { method: "DELETE" });
      const email = `server@${CONFIG.projectId}.firebaseapp.com`;
      let res = await fetch(`http://${real.auth}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
      if (!res.ok) res = await fetch(`http://${real.auth}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }) });
      if (!res.ok) throw new Error(`emulator server user unavailable: ${await res.text()}`);
      const { localId } = (await res.json()) as { localId: string };
      const verify = await fetch(`http://${real.auth}/identitytoolkit.googleapis.com/v1/accounts:update?key=k`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer owner" }, body: JSON.stringify({ localId, emailVerified: true }) });
      if (!verify.ok) throw new Error(`emulator server verify failed: ${await verify.text()}`);
      await loadRules(localId);
    }
    return this;
  }
  stop() { this.server.closeAllConnections(); this.server.close(); }
  env(more: Record<string, string> = {}) {
    return { SCP_STORE: "firestore", SCP_STORE_PASSWORD: PASSWORD, SCP_FIREBASE_CONFIG: path.join(import.meta.dirname, "demo-config.json"), FIRESTORE_EMULATOR_HOST: this.host, FIREBASE_AUTH_EMULATOR_HOST: this.host, SCP_DISABLE_PERSIST: "", ...more };
  }
  fail(fault: Fault | null, times = Infinity) { this.fault = fault; this.times = times; }

  private async handle(q: http.IncomingMessage, s: http.ServerResponse) {
    const parts: Buffer[] = [];
    for await (const p of q) parts.push(p as Buffer);
    const body = Buffer.concat(parts), say = (code: number, out: unknown) => { s.writeHead(code, { "content-type": "application/json" }); s.end(JSON.stringify(out)); };
    const no = (code: number, status: string, message: string) => say(code, { error: { code, status, message } });
    const what = q.url!.split(":").pop()!.split("?")[0], fault = what === "commit" || (this.fault && this.times === Infinity) ? this.fault : null;
    if (fault && --this.times <= 0) this.fault = null;
    if (fault === "down") return q.socket.destroy();
    if (fault === "quota") return no(429, "RESOURCE_EXHAUSTED", "Quota exceeded.");
    if (fault === "denied" && what !== "signInWithPassword") return no(403, "PERMISSION_DENIED", "Missing or insufficient permissions.");
    if (what === "commit") { this.commits++; this.writes += JSON.parse(body.toString()).writes.length; }
    if (emulated) {
      const r = await fetch(`http://${what === "signInWithPassword" ? real.auth : real.store}${q.url}`, { method: q.method, headers: { "content-type": "application/json", ...(q.headers.authorization ? { authorization: q.headers.authorization } : {}) }, body });
      const text = await r.text();
      if (what === "runQuery" && r.ok) this.reads += (JSON.parse(text) as unknown[]).length;
      if (fault === "deaf") return q.socket.destroy();
      s.writeHead(r.status, { "content-type": "application/json" });
      return s.end(text);
    }
    const b = JSON.parse(body.toString());
    if (what === "signInWithPassword") return b.password === PASSWORD ? say(200, { idToken: "token", expiresIn: "3600" }) : no(400, "", "INVALID_LOGIN_CREDENTIALS");
    if (q.headers.authorization !== "Bearer token") return no(403, "PERMISSION_DENIED", "Missing or insufficient permissions.");
    if (what === "batchGet") return say(200, b.documents.map((name: string) => (this.docs.has(name) ? { found: this.docs.get(name) } : { missing: name })));
    if (what === "runQuery") {
      const { where: { fieldFilter: f }, startAt, limit } = b.structuredQuery;
      const hits = [...this.docs.values()].filter((d) => d.fields[f.field.fieldPath]?.stringValue === f.value.stringValue && (!startAt || d.name > startAt.values[0].referenceValue)).sort((x, y) => (x.name < y.name ? -1 : 1)).slice(0, limit);
      this.reads += Math.max(1, hits.length);
      return say(200, hits.length ? hits.map((document) => ({ document })) : [{ readTime: "" }]);
    }
    if (what !== "commit") return no(404, "NOT_FOUND", what);
    for (const w of b.writes) if (w.currentDocument && this.docs.get(w.update.name)?.updateTime !== w.currentDocument.updateTime) return no(400, "FAILED_PRECONDITION", "the stored version does not match the required base version");
    const updateTime = new Date(++this.clock).toISOString();
    for (const w of b.writes) {
      if (w.delete) this.docs.delete(w.delete);
      else if (Object.values(w.update.fields as Record<string, { bytesValue?: string }>).some((f) => (f.bytesValue?.length ?? 0) * 0.75 > 1_048_000)) return no(400, "INVALID_ARGUMENT", "too large");
      else this.docs.set(w.update.name, { ...w.update, updateTime });
    }
    if (fault === "deaf") return q.socket.destroy();
    return say(200, { writeResults: b.writes.map(() => ({ updateTime })), commitTime: updateTime });
  }
}

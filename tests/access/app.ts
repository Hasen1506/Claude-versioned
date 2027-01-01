/** The real server on a free port, and people using it over HTTP the way a browser does. */
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createHttpServer } from "../../server.ts";
import type { Dataset } from "../../server/types.ts";

export type Json = Record<string, unknown> & { [k: string]: any };
export interface Answer { status: number; body: any; headers: Headers }
export const PASSWORD = "correct horse battery";
let server: http.Server;
export let origin = "";

export async function start() {
  server = createHttpServer();
  server.keepAliveTimeout = 0;   // a long calculation in a test must not let the next request go out on a connection that was just given up
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
export const stop = () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });

export async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const r = await fetch(origin + path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const raw = await r.text();
  let out: unknown = raw;
  try { out = JSON.parse(raw); } catch { /* not JSON */ }
  return { status: r.status, body: out, headers: r.headers };
}

let count = 0;
/** Someone with an account of their own. */
export class Person {
  name: string; email: string; token = "";
  constructor(name: string) { this.name = name; this.email = `${name.toLowerCase()}.${++count}@example.com`; }
  static async new(name: string) {
    const p = new Person(name), r = await call("POST", "/api/auth/signup", { email: p.email, name, password: PASSWORD });
    if (r.status !== 200) throw new Error(`sign-up: ${r.status} ${JSON.stringify(r.body)}`);
    p.token = r.body.token;
    return p;
  }
  do(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) { return call(method, path, body, { authorization: `Bearer ${this.token}`, ...headers }); }
  /** A company of theirs, with these members already in it. */
  async company(dataset: Dataset, members: [Person, "owner" | "planner" | "viewer"][] = []): Promise<string> {
    const id = (await this.do("POST", "/api/companies", { dataset, note: "" })).body.id as string;
    for (const [p, role] of members) await this.invite(id, p, role);
    return id;
  }
  async invite(id: string, p: Person, role: string, limits: Json = {}) {
    const r = await this.do("POST", `/api/companies/${id}/members`, { email: p.email, role, ...limits });
    const link = (r.body as Json[]).find((m) => m.email === p.email)!.invite_link as string;
    return p.do("POST", "/api/auth/invites/accept", { token: link.split("/").pop() });
  }
  async open(id: string): Promise<{ meta: Json; dataset: Dataset }> { return (await this.do("GET", `/api/companies/${id}`)).body; }
  /** Change the company the way the client does: read it, edit it, save over the revision read. */
  async save(id: string, edit: (ds: Dataset) => void, headers: Record<string, string> = {}) {
    const { meta, dataset } = await this.open(id);
    edit(dataset);
    return this.do("PUT", `/api/companies/${id}`, { dataset, base_revision: meta.revision, note: "" }, headers);
  }
}

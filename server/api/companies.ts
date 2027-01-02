/** Routes under `/api/companies` and the supplier's own page. Every one names the role it needs. */
import { Router, type Request, type Response } from "express";
import { memberReset } from "../accounts.ts";
import * as co from "../company/records.ts";
import * as commands from "../company/commands.ts";
import * as links from "../company/supplier.ts";
import * as msg from "../company/messages.ts";
import { ordersOut, RECORD_LISTS, takeRecords, type OutKind, type Row } from "../company/incoming.ts";
import { timezoneOf } from "../company/messages.ts";
import { Refused } from "../refused.ts";
import { bodyOf, companyOf, datasetIn, ipOf, isObject, text, userOf, who } from "./request.ts";
import { readFrom } from "../engine/stocklots.ts";
import type { AskedFor } from "../company/mergePostings.ts";
import type { Doc } from "../company/rights.ts";
import { sha256Of } from "../company/workspace.ts";
import { workedOut } from "./answer.ts";
import { connect } from "./connector.ts";
import { takeTally } from "../company/tally.ts";

const rowsOf = (x: unknown): Row[] => (Array.isArray(x) ? x.filter(isObject) : []);
const before = (req: Request) => Number(req.query.before) || undefined;
const id = (req: Request, name: string) => text(req.params[name]);
const ifMatch = (req: Request) => req.get("if-match")?.replace(/^(W\/)?"|"$/g, "") || null;
const NO_MAIL = "This server doesn't send e-mail. Download the document and send it yourself.";

/** Merging sometimes needs the plan both people started from. It is worked out on a thread, then the merge starts again
 *  from what is saved by then, so nothing is decided on a company that has moved on and nobody else waits for the plan. */
class NeedsPlan extends Error { readonly base: Doc; constructor(base: Doc) { super("a plan is needed first"); this.base = base; } }
async function withPlans(req: Request, merge: (asked: AskedFor) => void): Promise<void> {
  const plans = new Map<string, Map<string, number>>(), key = (base: Doc) => sha256Of(JSON.stringify(base));
  for (;;) {
    try {
      return merge((base) => plans.get(key(base)) ?? (() => { throw new NeedsPlan(base); })());
    } catch (e) {
      if (!(e instanceof NeedsPlan)) throw e;
      if (plans.size >= 5) throw new Refused("Others keep saving this company while yours is merged. Try again in a moment.", 503);
      plans.set(key(e.base), new Map(await workedOut<[string, number][]>(req, "inside:asked-for", { dataset: e.base })));
    }
  }
}

export function companyRoutes(): Router {
  const r = Router();
  const saved = (c: co.Company, user: Parameters<typeof co.companyMeta>[1], out: co.CommitResult) =>
    ({ meta: co.companyMeta(c, user), saved: out.saved, summary: out.summary, own: out.own, held: out.held ? co.heldView(out.held, user) : null, dataset: out.dataset });

  r.get("/companies", (req, res) => { res.json(co.listCompanies(userOf(req))); });
  r.post("/companies", (req, res) => {
    const user = userOf(req), b = bodyOf(req);
    res.json(co.companyMeta(co.createCompany(user, datasetIn(b.dataset, "keep"), text(b.note)), user));
  });

  // ---- the company and its saves
  /** The numbers a browser gave this save and the ones before it that it had no answer to, this one last. */
  const sentAs = (b: Record<string, unknown>) => (Array.isArray(b.sent) ? b.sent.map((x) => text(x).slice(0, 64)).filter(Boolean).slice(-200) : undefined);
  r.get("/companies/:id", (req, res) => { const { c, user } = companyOf(req); res.json({ meta: co.companyMeta(c, user), dataset: c.dataset }); });
  r.put("/companies/:id", (req, res) => {
    const { c, actor, user } = companyOf(req, "planner"), b = bodyOf(req), base = Number(b.base_revision);
    const ds = co.workingCopy(c, isObject(b.patch) ? { patch: b.patch } : { dataset: b.dataset }, base);
    res.json(saved(c, user, co.commitCompanyDataset(c, actor, ds, base, { action: "saved", note: text(b.note), sentAs: sentAs(b)?.at(-1) })));
  });
  r.post("/companies/:id/merge", (req, res) => withPlans(req, (asked) => {
    const b = bodyOf(req), preview = b.preview === true, { c, actor, user } = companyOf(req, preview ? "viewer" : "planner"), rev = Number(b.base_revision);
    const base = co.datasetAt(c, rev);
    const mine = isObject(b.patch) ? co.workingCopy(c, { patch: b.patch }, rev) : datasetIn(b.dataset, "keep");
    const choose = (isObject(b.choose) ? b.choose : {}) as Record<string, "mine" | "theirs">;
    const out = co.mergeInto(c, actor, mine, base, rev, { cleanOnly: b.clean_only === true, choose, preview, sent: sentAs(b), asked });
    res.json({ ...out, held: out.held ? co.heldView(out.held, user) : null, meta: co.companyMeta(c, user) });
  }));
  r.delete("/companies/:id", (req, res) => { const { c, actor } = companyOf(req, "owner"); co.deleteCompany(c, actor); res.json({ ok: true }); });
  r.get("/companies/:id/history", (req, res) => { res.json(co.history(companyOf(req).c, before(req))); });
  r.get("/companies/:id/revisions/:rev", (req, res) => { res.json(co.datasetAt(companyOf(req).c, Number(id(req, "rev")))); });
  r.post("/companies/:id/restore", (req, res) => {
    const { c, actor, user } = companyOf(req, "planner"), b = bodyOf(req), rev = Number(b.revision);
    const baseRev = Number(b.base_revision);
    if (b.base_revision == null || !Number.isInteger(baseRev) || baseRev < 1) {
      throw new Refused("Send base_revision (the revision you have open) to restore an earlier version.", 422);
    }
    const old = co.datasetAt(c, rev);
    res.json(saved(c, user, co.commitCompanyDataset(c, actor, old, baseRev, { action: "restored", note: `back to revision ${rev}` })));
  });
  r.get("/companies/:id/changes", (req, res) => { res.json(co.changes(companyOf(req).c, text(req.query.q), text(req.query.list), before(req))); });

  // ---- people, and what needs a second person
  r.get("/companies/:id/members", (req, res) => { const { c, actor } = companyOf(req); res.json(co.memberList(c, actor)); });
  r.post("/companies/:id/members", (req, res) => { const { c, actor } = companyOf(req, "owner"); res.json(co.setMember(c, actor, bodyOf(req))); });
  r.delete("/companies/:id/members/:email", (req, res) => { const { c, actor } = companyOf(req, "owner"); res.json(co.removeMember(c, actor, id(req, "email"))); });
  r.post("/companies/:id/members/:email/reset", (req, res) => { const { c, actor } = companyOf(req, "owner"); res.json(memberReset(c, actor, id(req, "email"))); });
  r.put("/companies/:id/approval", (req, res) => {
    const { c, actor, user } = companyOf(req, "owner");
    co.setApproval(c, actor, bodyOf(req).approval === true);
    res.json(co.companyMeta(c, user));
  });
  r.put("/companies/:id/two-step", (req, res) => {
    const { c, actor, user } = companyOf(req, "owner");
    co.setTwoStep(c, actor, user, bodyOf(req).required === true);
    res.json(co.companyMeta(c, user));
  });
  r.get("/companies/:id/held", (req, res) => {
    const { c, user } = companyOf(req), status = text(req.query.status) || "pending";
    res.json(c.held.filter((h) => status === "all" || h.status === status).slice(0, 200).map((h) => co.heldView(h, user)));
  });
  r.post("/companies/:id/held/:rid", (req, res) => {
    const b = bodyOf(req), { c, actor, user } = companyOf(req, b.decision === "withdraw" ? "planner" : "owner");
    res.json(saved(c, user, co.decide(c, actor, Number(id(req, "rid")), text(b.decision), text(b.note))));
  });

  // ---- posting, and a scenario released
  const apart = (req: Request): commands.Apart => (what, b) => workedOut(req, `inside:${what}`, b);
  r.post("/companies/:id/commands", async (req, res) => {
    res.json(await readFrom(text(req.get("x-time-zone")).slice(0, 64), () => commands.run(() => companyOf(req, "planner"), bodyOf(req), apart(req))));
  });
  r.get("/companies/:id/commands", (req, res) => { res.json(commands.commandRecord(companyOf(req).c, text(req.query.id))); });
  r.get("/companies/:id/scenarios/:vid/publication-preview", async (req, res) => { res.json(await commands.previewPublication(() => companyOf(req, "owner"), id(req, "vid"), ifMatch(req), apart(req))); });
  r.post("/companies/:id/scenarios/:vid/publish", async (req, res) => { res.json(await commands.publish(() => companyOf(req, "owner"), id(req, "vid"), ifMatch(req), bodyOf(req), apart(req))); });

  // ---- keys for other systems, supplier links
  r.get("/companies/:id/keys", (req, res) => { res.json(msg.listKeys(companyOf(req, "owner").c)); });
  r.post("/companies/:id/keys", (req, res) => { const { c, actor } = companyOf(req, "owner"), b = bodyOf(req); res.json(msg.makeKey(c, actor, text(b.name), b.role)); });
  r.delete("/companies/:id/keys/:kid", (req, res) => { const { c, actor } = companyOf(req, "owner"); res.json(msg.revokeKey(c, actor, id(req, "kid"))); });
  r.get("/companies/:id/portal-links", (req, res) => { res.json(links.listLinks(companyOf(req, "planner").c)); });
  r.post("/companies/:id/portal-links", (req, res) => { const { c, actor } = companyOf(req, "planner"), b = bodyOf(req); res.json(links.makeLink(c, actor, text(b.supplier), b.days == null ? 90 : Number(b.days))); });
  r.delete("/companies/:id/portal-links/:lid", (req, res) => { const { c, actor } = companyOf(req, "planner"); res.json(links.revokeLink(c, actor, id(req, "lid"))); });

  // ---- the ERP, by a key of the company or a member's sign-in
  const erp = (req: Request, sends: boolean) => {
    const key = req.get("x-api-key") || (!who(req).user && /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1]) || "";
    return key ? msg.byKey(id(req, "id"), key, sends) : companyOf(req, sends ? "planner" : "viewer");
  };
  const take = (kind: "orders" | "stock" | "postings" | "acknowledge", list: string) => (req: Request) => {
    const { c, actor } = erp(req, true), b = bodyOf(req), rows = b[list] ?? b.items ?? b[kind];
    if (!Array.isArray(rows)) throw new Refused(`The message has no list “${list}”.`, 422);
    return msg.receive(c, actor, kind, rowsOf(rows), { messageId: text(b.message_id), on: text(b.as_of) || null, sample: JSON.stringify(b).slice(0, 2000) });
  };
  for (const [path, kind, list] of [["orders", "orders", "orders"], ["stock", "stock", "stock"], ["postings", "postings", "postings"], ["acknowledge", "acknowledge", "acks"]] as const) {
    const run = take(kind, list);
    r.post(`/companies/:id/erp/${path}`, (req, res) => { res.json(run(req)); });
  }
  r.get("/companies/:id/erp/records", (req, res) => { erp(req, false); res.json(RECORD_LISTS); });
  r.post("/companies/:id/erp/records/:name", (req, res) => {
    const { c, actor } = erp(req, true), b = bodyOf(req), name = id(req, "name");
    if (!RECORD_LISTS.includes(name)) throw new Refused(`“${name}” is not a list this server takes. It takes ${RECORD_LISTS.join(", ")}.`, 404);
    res.json(msg.receive(c, actor, `records:${name}`, rowsOf(b.records ?? b.items ?? b[name]), { messageId: text(b.message_id), sample: JSON.stringify(b).slice(0, 2000) }));
  });
  r.post("/companies/:id/erp/records", (req, res) => {
    const { c, actor } = erp(req, true), { message_id, ...b } = bodyOf(req);
    const lists = Object.fromEntries(Object.entries(b).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, rowsOf(v)]));
    res.json(msg.receive(c, actor, "records", (ds) => takeRecords(ds, lists), { messageId: text(message_id), sample: JSON.stringify(b).slice(0, 2000) }));
  });
  r.get("/companies/:id/erp/records/:name", (req, res) => {
    const { c } = erp(req, false), name = id(req, "name");
    if (!RECORD_LISTS.includes(name)) throw new Refused(`“${name}” is not a list this server gives. It gives ${RECORD_LISTS.join(", ")}.`, 404);
    res.json((c.dataset as unknown as Record<string, unknown>)[name] ?? []);
  });
  for (const kind of ["purchase", "production", "transfer"] as const) {
    r.get(`/companies/:id/erp/${kind}-orders`, (req, res) => { res.json(ordersOut(erp(req, false).c.dataset, `${kind}_order` as OutKind, ["1", "true"].includes(text(req.query.all)))); });
  }

  const erpHits = new Map<string, number[]>();
  const checkErpLimit = (bucket: string, limit: number, res: Response, windowMs = 60_000) => {
    const now = Date.now(), prev = (erpHits.get(bucket) ?? []).filter((t) => now - t < windowMs);
    if (prev.length >= limit) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((windowMs - (now - prev[0])) / 1000))));
      throw new Refused("Too many requests. Wait a moment and try again.", 429);
    }
    prev.push(now);
    erpHits.set(bucket, prev);
    if (erpHits.size > 5000) for (const [k, ts] of erpHits) if (!ts.some((t) => now - t < windowMs)) erpHits.delete(k);
  };

  r.post("/companies/:id/erp/tally", (req, res) => {
    const { c, actor } = erp(req, true), b = bodyOf(req), at = (k: string) => text(b[k]).trim();
    checkErpLimit(`tally:${actor.id}`, 30, res);
    const sent = { stock: at("stock"), sales: at("sales"), place: at("place"), others: at("others"), from: at("from"), to: at("to") };
    res.json(msg.receive(c, actor, "tally", (ds) => takeTally(ds, sent), { messageId: at("message_id"), dryRun: b.dry_run === true, source: "Tally" }));
  });

  // ---- Claude, by a key of the company: it asks, and changes nothing (`connector.ts`)
  r.post("/companies/:id/erp/mcp", async (req, res) => {
    const key = req.get("x-api-key") || /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1] || "";
    const { c, actor } = msg.byKey(id(req, "id"), key, false);
    checkErpLimit(`mcp:${actor.id}`, 60, res);
    checkErpLimit(`mcp-ip:${ipOf(req)}`, 120, res);
    const out = await connect(req.body, (name) => req.get(name), (name, args) => workedOut(req, "inside:question", { dataset: c.dataset, name, args }, { who: actor.id, about: c.id }));
    // HTTP stays uncached so proxies/browsers never share company answers; MCP 2026-07-28 carries per-client ttlMs on metadata only.
    res.set("Cache-Control", "no-store").status(out.status);
    if (out.body) res.json(out.body); else res.end();
  });
  r.all("/companies/:id/erp/mcp", (_req, res) => { res.status(405).set("Allow", "POST").json({ detail: "This address is for Claude. Add it there as a custom connector, with a key of this company." }); });

  // ---- scheduled imports and the message log
  r.get("/companies/:id/imports", (req, res) => { res.json(msg.listImports(companyOf(req, "planner").c)); });
  r.post("/companies/:id/imports/try", async (req, res) => {
    const { c, actor } = companyOf(req, "planner"), b = bodyOf(req);
    res.json(await msg.tryImport(c, actor, isObject(b.job) ? b.job : {}, typeof b.content === "string" ? b.content : null, text(b.id) || undefined));
  });
  r.post("/companies/:id/imports", (req, res) => {
    const { c, actor } = companyOf(req, "planner"), b = bodyOf(req);
    if (b.enabled !== false && actor.role !== "owner") throw new Refused("Only an owner can enable scheduled imports.", 403);
    res.json(msg.saveImport(c, actor, b));
  });
  r.put("/companies/:id/imports/:jid", (req, res) => {
    const { c, actor } = companyOf(req, "planner"), b = bodyOf(req);
    if (b.enabled !== false && actor.role !== "owner") throw new Refused("Only an owner can enable scheduled imports.", 403);
    res.json(msg.saveImport(c, actor, b, id(req, "jid")));
  });
  r.delete("/companies/:id/imports/:jid", (req, res) => { const { c, actor } = companyOf(req, "planner"); res.json(msg.removeImport(c, actor, id(req, "jid"))); });
  r.post("/companies/:id/imports/:jid/dry-run", async (req, res) => { const { c, actor } = companyOf(req, "planner"); res.json(await msg.dryRunImport(c, actor, id(req, "jid"))); });
  r.post("/companies/:id/imports/:jid/run", async (req, res) => { const { c, actor } = companyOf(req, "planner"); res.json(await msg.runImport(c, actor, id(req, "jid"))); });
  r.get("/companies/:id/messages", (req, res) => { res.json(msg.listMessages(companyOf(req).c, { kind: text(req.query.kind), status: text(req.query.status), before: before(req) })); });

  // ---- not done by this server, and it says so
  r.get("/companies/:id/mail", (req, res) => {
    const { c } = companyOf(req);
    res.json({ mail: false, sender: "", timezone: timezoneOf(c), reminders: { on: false, at: "08:00", weekdays: [0, 1, 2, 3, 4] }, next_reminder: null, last_reminder: null });
  });
  r.get("/companies/:id/mail/sent", (req, res) => { companyOf(req); res.json([]); });
  r.post(["/companies/:id/mail", "/companies/:id/mail/reminders/send", "/companies/:id/mail/:seq/retry"], (req) => { companyOf(req, "planner"); throw new Refused(NO_MAIL, 501); });
  r.put("/companies/:id/mail/reminders", (req) => { companyOf(req, "planner"); throw new Refused(NO_MAIL, 501); });
  r.post("/companies/:id/supplier-payment-instructions/:iid/export", (req) => { companyOf(req, "owner"); throw new Refused("This server doesn't make bank payment files.", 501); });

  // ---- the page a supplier opens from their link
  const token = (req: Request) => { tooMany(ipOf(req)); return req.get("x-portal-token") ?? ""; };
  r.get("/portal", (req, res) => { res.json(links.supplierView(token(req))); });
  r.get("/portal/order", (req, res) => { res.type("application/xml").send(links.supplierOrder(token(req), text(req.query.po))); });
  for (const action of ["respond", "dispatch", "message"] as const) {
    r.post(`/portal/${action}`, (req, res) => { res.json(links.supplierAct(token(req), action, bodyOf(req) as Parameters<typeof links.supplierAct>[2])); });
  }
  return r;
}

/** Suppliers' links are unguessable; this only keeps one address from trying all day. */
const ASKED_MAX = 10_000;
const asked = new Map<string, { n: number; since: number }>();
function tooMany(ip: string) {
  const now = Date.now(), a = asked.get(ip);
  if (a) {
    asked.delete(ip);
    if (now - a.since <= 60_000) {
      asked.set(ip, a);
      if (++a.n > 240) throw new Refused("Too many requests. Wait a minute.", 429);
      return;
    }
  }
  if (asked.size >= ASKED_MAX) {
    for (const [k, v] of asked) if (now - v.since > 60_000) asked.delete(k);
    while (asked.size >= ASKED_MAX) {
      const oldest = asked.keys().next().value;
      if (oldest === undefined) break;
      asked.delete(oldest);
    }
  }
  asked.set(ip, { n: 1, since: now });
}

/**
 * Companies: the records, who belongs to them, and the one way their data changes, `commitCompanyDataset`.
 *
 * On disk, per company: `companies/<id>/company.json` (the current data, members, settings), `rev/<n>.json.gz` (each
 * save), and two logs that only grow, `history.ndjson` (every save and every change of members or settings) and
 * `changes.ndjson` (every field changed, with its old and new value).
 */
import "../oldState.ts";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { files, readJson } from "../files.ts";
import { Refused } from "../refused.ts";
import type { CompanyMeta, Dataset, User } from "../types.ts";
import { applyPatch, type Patch } from "../../scp/web/src/lib/patch.ts";
import type { ItemResult } from "./incoming.ts";
import { leftWords, type LeftOrder } from "./leftOut.ts";
import { asJoined, inTurn, merge, type MergeReport, type NewNumbers } from "./merge.ts";
import type { AskedFor } from "./mergePostings.ts";
import type { Mapping } from "./reading.ts";
import { paymentProblem } from "../engine/buying.ts";
import { keepPast } from "../engine/keepPast.ts";
import { keepGiven, postedProblem, pastMoves, withStamps } from "../engine/posted.ts";
import { appLink } from "../address.ts";
import { releaseProblem } from "../engine/purchases.ts";
import { refusal, stampCounts, stampEntrants, stampReleases } from "./controls.ts";
import { applyHeld, changedRecords, fieldChanges, labelOf, outOfScope, same, splitMaster, summarise, type Doc, type FieldChange, type Held, type ListChange } from "./rights.ts";

export type Role = "owner" | "planner" | "viewer";
export const ROLE_RANK: Record<Role, number> = { viewer: 1, planner: 2, owner: 3 };

export interface Member { user_id: string; email: string; name: string; role: Role; since: string; places: string[]; families: string[] }
export interface Invite { email: string; role: Role; places: string[]; families: string[]; at: string; by: string; token_hash: string; expires_at: string }
export interface HeldRow {
  id: number; at: string; by: string; by_id: string; summary: string; status: "pending" | "approved" | "rejected" | "withdrawn";
  decided_by: string; decided_at: string; note: string; change: Held;
}
export interface HistoryRow { seq: number; revision: number | null; at: string; user: string; user_id: string; action: string; summary: string; changes: ListChange[] }
export interface PortalLink {
  id: string; supplier: string; supplier_name: string; prefix: string; token_hash: string; created_by: string; created_at: string;
  expires_at: string; last_used: string | null; uses: number; revoked_at: string | null;
}
export interface ApiKey {
  id: string; name: string; role: "planner" | "viewer"; prefix: string; token_hash: string; created_by: string; created_at: string;
  last_used: string | null; revoked_at: string | null;
}
export interface MessageRow {
  seq: number; at: string; by: string; direction: "in" | "out"; kind: string; message_id: string;
  status: "applied" | "held" | "partly" | "refused" | "unchanged" | "duplicate" | "failed" | "sent";
  summary: string; revision: number | null; source: string; sample: string; dry_run: boolean; items: ItemResult[];
}
export interface ImportJob {
  id: string; name: string; kind: string; source_type: "url" | "api"; source: string; headers: Record<string, string>; format: "csv" | "json";
  day_first: boolean; every: "hour" | "day" | "week"; at: string; weekday: number; enabled: boolean; mapping: Mapping | null;
  /** The owner whose rights the import runs with. */
  run_as: string; since: string | null; last_run: string | null; last_status: string; last_summary: string; next_run: string | null;
}
export interface CommandRow {
  id: string; kind: string; action: string; posting_date: string; at: string; by: string; revision: number;
  engine_commit: string; request_hash: string; parameters: Record<string, unknown>; result: Record<string, unknown>;
}
/** `sent_as`: the number the browser gave this save, by which it is known again when its answer got lost. */
interface Saved { at: string; by: string; by_id: string; client: string; note: string; sent_as?: string }

export interface Company {
  id: string;
  dataset: Dataset;
  revision: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
  approval: boolean;
  two_step: boolean;
  members: Member[];
  invites: Invite[];
  /** The saves kept, by revision: who made each, and from which browser window. */
  saves: Record<number, Saved>;
  seq: { history: number; change: number };
  held: HeldRow[];
  portalLinks: PortalLink[];
  apiKeys: ApiKey[];
  importJobs: ImportJob[];
  messages: MessageRow[];
  commands: CommandRow[];
}

/** Who is changing a company: a member, one of its keys, or a supplier through their link. */
export interface Actor { id: string; email: string; name: string; role: Role; via: "member" | "key" | "supplier"; places: string[]; families: string[]; client: string }

const companies = new Map<string, Company>();
const dir = (id: string) => `companies/${id}`;
const nowIso = () => new Date().toISOString();
const copy = <T>(x: T): T => structuredClone(x);
export const hashSecret = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export function sameHash(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8"), bb = Buffer.from(b, "utf8");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
export const newId = (prefix: string) => `${prefix}-${crypto.randomBytes(8).toString("hex")}`;

interface UsageStats {
  links?: Record<string, { last_used: string; uses: number }>;
  keys?: Record<string, { last_used: string }>;
}
const usageFile = (c: Company) => `${dir(c.id)}/usage.json`;
const readUsage = (c: Company): UsageStats => readJson<UsageStats>(usageFile(c)) ?? {};
const newerIso = (a: string | null, b: string | undefined) => (!b ? a : !a || b > a ? b : a);
export function applyLinkUsage(c: Company, links: PortalLink[]): PortalLink[] {
  const stats = readUsage(c).links;
  if (!stats) return links;
  return links.map((l) => {
    const u = Object.hasOwn(stats, l.id) ? stats[l.id] : undefined;
    return u ? { ...l, last_used: newerIso(l.last_used, u.last_used), uses: Math.max(l.uses, u.uses) } : l;
  });
}
export function touchLinkUsage(c: Company, link: PortalLink): void {
  const u = readUsage(c), prev = u.links && Object.hasOwn(u.links, link.id) ? u.links[link.id] : undefined;
  const lastUsed = newerIso(link.last_used, prev?.last_used), uses = Math.max(link.uses, prev?.uses ?? 0), now = Date.now();
  if (lastUsed && now - Date.parse(lastUsed) <= 60_000) return;
  files.write(usageFile(c), JSON.stringify({ ...u, links: { ...u.links, [link.id]: { last_used: new Date(now).toISOString(), uses: uses + 1 } } }));
}
export function applyKeyUsage(c: Company, keys: ApiKey[]): ApiKey[] {
  const stats = readUsage(c).keys;
  if (!stats) return keys;
  return keys.map((k) => {
    const u = Object.hasOwn(stats, k.id) ? stats[k.id] : undefined;
    return u ? { ...k, last_used: newerIso(k.last_used, u.last_used) } : k;
  });
}
export function touchKeyUsage(c: Company, key: ApiKey): void {
  const u = readUsage(c), prev = u.keys && Object.hasOwn(u.keys, key.id) ? u.keys[key.id] : undefined;
  const lastUsed = newerIso(key.last_used, prev?.last_used), now = Date.now();
  if (lastUsed && now - Date.parse(lastUsed) <= 3_600_000) return;
  files.write(usageFile(c), JSON.stringify({ ...u, keys: { ...u.keys, [key.id]: { last_used: new Date(now).toISOString() } } }));
}

for (const key of files.list("companies/")) {
  const { id } = readJson<{ id: string }>(key)!;
  const c = readJson<Company>(`${dir(id)}/company.json`);
  if (!c) throw new Error(`${dir(id)}/company.json is missing although the company is listed. Put it back from a backup.`);
  companies.set(id, c);
}

const write = (c: Company) => files.write(`${dir(c.id)}/company.json`, JSON.stringify(c));

/** Change something about a company other than its data, keep it, and say so in the history. When it cannot be kept,
 *  nothing changed. */
export function change(c: Company, how: () => void, log?: { user: string; user_id: string; action: string; summary: string }): void {
  const before = copy({ ...c, dataset: null }) as unknown as Company;
  try {
    how();
    if (log) logHistory(c, { ...log, revision: null, changes: [] });
    write(c);
  } catch (e) {
    Object.assign(c, { ...before, dataset: c.dataset });
    throw e;
  }
}

function logHistory(c: Company, row: Omit<HistoryRow, "seq" | "at">) {
  files.append(`${dir(c.id)}/history.ndjson`, `${JSON.stringify({ seq: ++c.seq.history, at: nowIso(), ...row })}\n`);
}

/** A log's rows, newest first. A row half-written when the server died is left out; so is one whose save never
 *  completed (its number was used again). */
function readLog<T extends { seq: number; user: string; user_id: string }>(key: string, by?: string): Omit<T, "user_id">[] {
  const bySeq = new Map<number, T>();
  for (const line of (files.read(key)?.toString("utf-8") ?? "").split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as T;
      if (!by || row.user_id === by) bySeq.set(row.seq, row);
    } catch { /* cut short */ }
  }
  return [...bySeq.values()].sort((a, b) => b.seq - a.seq)
    .map(({ user_id, ...row }) => {
      if (!forgotten.has(user_id)) return row;
      const oldName = row.user;
      const out = { ...row, user: "Deleted account" } as Omit<T, "user_id"> & { summary?: string };
      if (oldName && oldName !== "Deleted account" && typeof out.summary === "string" && out.summary.includes(oldName)) {
        out.summary = out.summary.replaceAll(oldName, "Deleted account");
      }
      return out;
    });
}

/** Accounts that were deleted: what they did stays in the histories, without their name. */
const forgotten = new Set(readJson<string[]>("forgotten.json") ?? []);
export function scrubDeletedUser(userId: string, knownName?: string): void {
  const DELETED = "Deleted account";
  for (const c of companies.values()) {
    const names = new Set<string>();
    if (knownName?.trim()) names.add(knownName.trim());
    for (const s of Object.values(c.saves)) if (s.by_id === userId && s.by && s.by !== DELETED) names.add(s.by);
    for (const h of c.held) if (h.by_id === userId && h.by && h.by !== DELETED) names.add(h.by);
    for (const line of (files.read(`${dir(c.id)}/history.ndjson`)?.toString("utf-8") ?? "").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as Partial<HistoryRow>;
        if (row.user_id === userId && row.user && row.user !== DELETED) names.add(row.user);
      } catch { /* ignore truncated line */ }
    }
    const activeNames = new Set(c.members.filter((m) => m.user_id !== userId).map((m) => m.name));
    const safeNames = new Set([...names].filter((n) => !activeNames.has(n)));
    let dirty = false;
    const scrubName = (v: string) => (safeNames.has(v) ? (dirty = true, DELETED) : v);
    const saves = { ...c.saves };
    for (const [rev, s] of Object.entries(saves)) if (s.by_id === userId && s.by !== DELETED) { saves[Number(rev)] = { ...s, by: DELETED }; dirty = true; }
    const held = c.held.map((h) => {
      let next = h;
      if (h.by_id === userId && h.by !== DELETED) { next = { ...next, by: DELETED }; dirty = true; }
      if (safeNames.has(next.decided_by)) { next = { ...next, decided_by: DELETED }; dirty = true; }
      return next;
    });
    const latest = c.saves[c.revision];
    const updated_by = latest?.by_id === userId && c.updated_by !== DELETED ? (dirty = true, DELETED) : scrubName(c.updated_by);
    const commands = c.commands.map((cmd) => (safeNames.has(cmd.by) ? (dirty = true, { ...cmd, by: DELETED }) : cmd));
    const messages = c.messages.map((m) => (safeNames.has(m.by) ? (dirty = true, { ...m, by: DELETED }) : m));
    const portalLinks = c.portalLinks.map((l) => (safeNames.has(l.created_by) ? (dirty = true, { ...l, created_by: DELETED }) : l));
    const apiKeys = c.apiKeys.map((k) => (safeNames.has(k.created_by) ? (dirty = true, { ...k, created_by: DELETED }) : k));
    const invites = c.invites.map((i) => (safeNames.has(i.by) ? (dirty = true, { ...i, by: DELETED }) : i));
    if (dirty) change(c, () => { Object.assign(c, { saves, held, updated_by, commands, messages, portalLinks, apiKeys, invites }); });
  }
}
export function forget(userId: string): void {
  forgotten.add(userId);
  files.write("forgotten.json", JSON.stringify([...forgotten]));
  scrubDeletedUser(userId);
}

// ---- reading --------------------------------------------------------------------------------------------------------
export const getCompany = (id: string): Company | null => companies.get(id) ?? null;
export const allCompanies = () => [...companies.values()];
export const memberOf = (c: Company, user: Pick<User, "id">) => c.members.find((m) => m.user_id === user.id) ?? null;
export const companyName = (c: Company) => c.dataset.settings?.company_name || "Untitled company";

/** The company as a member may see it: someone outside it is told the same as for one that does not exist. */
export function companyFor(id: string, user: User, atLeast: Role = "viewer", evenWithoutTwoStep = false): { c: Company; actor: Actor } {
  const c = companies.get(id);
  const m = c && memberOf(c, user);
  if (!c || !m) throw new Refused("There is no such company, or you are not a member of it.", 404);
  if (c.two_step && !user.two_step && !evenWithoutTwoStep) {
    throw new Refused(`${companyName(c)} asks its members to sign in with a second step. Turn it on under Account.`, 403, { needs_two_step: true });
  }
  if (ROLE_RANK[m.role] < ROLE_RANK[atLeast]) {
    throw new Refused(atLeast === "owner" ? "Only an owner of the company can do this." : "You can look at this company but not change it. Ask an owner to make you a planner.", 403);
  }
  return { c, actor: { id: user.id, email: user.email, name: m.name, role: m.role, via: "member", places: m.places, families: m.families, client: "" } };
}

export function companyMeta(c: Company, user: User): CompanyMeta {
  const m = memberOf(c, user);
  return {
    id: c.id, name: companyName(c), role: m?.role ?? "viewer", revision: c.revision, created_at: c.created_at, updated_at: c.updated_at,
    updated_by: c.updated_by, size: Buffer.byteLength(JSON.stringify(c.dataset)), approval: c.approval,
    pending: c.held.filter((h) => h.status === "pending").length, places: m?.places ?? [], families: m?.families ?? [],
    two_step: c.two_step, needs_two_step: c.two_step && !user.two_step,
  };
}

export const listCompanies = (user: User) => allCompanies().filter((c) => memberOf(c, user)).map((c) => companyMeta(c, user));

/** The company's data as saved at a revision. */
export function datasetAt(c: Company, revision: number): Dataset {
  if (revision === c.revision) return copy(c.dataset);
  const raw = c.saves[revision] ? files.read(`${dir(c.id)}/rev/${revision}.json.gz`) : null;
  if (!raw) throw new Refused(`Revision ${revision} is not kept.`, 409, { base: "missing", revision: c.revision });
  return JSON.parse(zlib.gunzipSync(raw).toString("utf-8")) as Dataset;
}

/** What a browser sent as its working copy: the whole company, or what it changed since a save. */
export function workingCopy(c: Company, sent: { dataset?: unknown; patch?: unknown }, baseRevision: number): Dataset {
  if (sent.patch) {
    const base = datasetAt(c, baseRevision);
    try {
      const doc = applyPatch(base, sent.patch as Patch);
      for (const [name, n] of Object.entries((sent.patch as Patch).sizes ?? {})) {
        const rows = (doc as unknown as Doc)[name];
        if (!Array.isArray(rows) || rows.length !== n) throw new Error(`${name} does not add up`);
      }
      if (!isCompany(doc)) throw new Error("the result is not a company");
      return doc;
    } catch (e) {
      throw new Refused(`These changes do not fit revision ${baseRevision}: ${(e as Error).message}. Send the whole company.`, 409, { patch: "unfit" });
    }
  }
  if (!isCompany(sent.dataset)) throw new Refused("That is not a company's data, so nothing was saved.", 422);
  return copy(sent.dataset);
}

function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s;
}

/** Unfinished records may be saved; something that is not a company's data at all may not. */
function isCompany(x: unknown): x is Dataset {
  if (x === null || typeof x !== "object" || "$ref" in x) return false;
  const d = x as Doc, start = (d.settings as Doc | null | undefined)?.planning_start;
  return typeof start === "string" && isIsoDate(start) && Array.isArray(d.locations) && Array.isArray(d.products);
}

export function history(c: Company, before?: number) {
  return readLog<HistoryRow>(`${dir(c.id)}/history.ndjson`).filter((h) => h.seq <= c.seq.history && (!before || h.seq < before))
    .slice(0, 200).map((h) => ({ ...h, kept: h.revision !== null && !!c.saves[h.revision] }));
}

/** What a person may take with them from a company they belong to: its data, and what they did in it. */
export function exportFor(c: Company, user: User) {
  const mine = readLog<HistoryRow>(`${dir(c.id)}/history.ndjson`, user.id);
  return { company: companyMeta(c, user), dataset: c.dataset, my_changes: mine };
}

export function changes(c: Company, q = "", list = "", before?: number) {
  const find = q.trim().toLowerCase();
  return readLog<FieldChange & { seq: number; revision: number; at: string; user: string; user_id: string }>(`${dir(c.id)}/changes.ndjson`)
    .filter((f) => f.seq <= c.seq.change && (!before || f.seq < before) && (!list || f.list === list || f.list === labelOf(list))
      && (!find || `${f.record} ${f.field} ${f.list} ${f.user}`.toLowerCase().includes(find))).slice(0, 200);
}

// ---- the one way a company's data changes ---------------------------------------------------------------------------
export interface CommitResult { saved: boolean; summary: string; held: HeldRow | null; own: boolean; dataset: Dataset | null }

/** Policies only an owner sets, whatever else a planner may change. */
const OWNER_ONLY: [block: string, field: string, what: string][] = [
  ["finance", "closed_through", "close or reopen an accounting period"],
  ["finance", "control_roles", "change who may post what"],
  ["finance", "separate_payments", "change who may post what"],
  ["finance", "inventory_count_limits", "change the limits on stock counts"],
  ["purchasing", "approval_limit", "change the purchase approval limit"],
  ["purchasing", "release_levels", "change the purchase approval levels"],
];
/** What a supplier's answer may touch. */
const SUPPLIER_LISTS = new Set(["receipts", "purchase_orders", "shipping_notices"]);

/**
 * Save `dataset` over revision `base` of the company. Refused (nothing changes) when the company has moved on, the
 * person may not change it, or the change is outside their places and product groups. With approval on, the
 * master-data part waits for a second person and the rest is saved: `held` says so, and `dataset` is what was saved.
 */
export function commitCompanyDataset(c: Company, actor: Actor, dataset: Dataset, base: number,
  o: { action: string; note?: string; approved?: boolean; summary?: string; sentAs?: string; sentData?: Buffer }): CommitResult {
  if (ROLE_RANK[actor.role] < ROLE_RANK.planner) throw new Refused("You can look at this company but not change it. Ask an owner to make you a planner.", 403);
  const own = base !== c.revision && sameWindow(c, actor, base);
  if (base !== c.revision && !own) {
    throw new Refused(`${c.updated_by} saved this company after you opened it.`, 409, {
      revision: c.revision, updated_by: c.updated_by, updated_at: c.updated_at, self: c.saves[c.revision]?.by_id === actor.id });
  }
  const ownerRestore = o.action === "restored" && actor.role === "owner" && actor.via === "member";
  const before = c.dataset as unknown as Doc;
  let after = actor.via === "member" ? stampEntrants(before, dataset as unknown as Doc, actor.email) : dataset as unknown as Doc;
  if (!ownerRestore) after = keepGiven(before as unknown as Dataset, after as unknown as Dataset) as unknown as Doc;
  if (actor.via !== "supplier") after = stampReleases(before, after, actor.via === "key" ? `${actor.name} (key)` : actor.email);
  if (actor.via !== "supplier") after = stampCounts(before, after, actor.id);
  let changed = changedRecords(before, after);
  if (!changed.length) return { saved: false, summary: "nothing changed", held: null, own, dataset: null };

  if (actor.via === "supplier" && changed.some((x) => !SUPPLIER_LISTS.has(x.list))) throw new Refused("A supplier can answer their own orders only.", 403);
  if (actor.role !== "owner") {
    for (const [block, field, what] of OWNER_ONLY) {
      const was = (before[block] as Doc | undefined)?.[field] ?? null, is = (after[block] as Doc | undefined)?.[field] ?? null;
      if (!same(was, is) && !(isEmpty(was) && isEmpty(is))) throw new Refused(`Only an owner can ${what}.`, 403);
    }
    const outside = outOfScope(before, after, changed, actor.places, actor.families);
    if (outside.length) {
      const limits = [actor.places.length && `the places ${actor.places.join(", ")}`, actor.families.length && `the product groups ${actor.families.join(", ")}`].filter(Boolean).join(" and ");
      throw new Refused(`You may change ${limits}. This also changes ${outside.slice(0, 6).join(", ")}${outside.length > 6 ? ` and ${outside.length - 6} more` : ""}. Ask an owner.`, 403, { out_of_scope: outside.slice(0, 50) });
    }
  }

  const no = actor.via === "supplier" ? null : refusal(before, changed, actor.email, actor.via === "key", actor.id);
  if (no) throw new Refused(no, 403);
  const unreleased = releaseProblem(before as unknown as Dataset, after as unknown as Dataset, actor.role === "owner" && actor.via === "member");
  if (unreleased) throw new Refused(unreleased, 403);
  const unpayable = paymentProblem(before as unknown as Dataset, after as unknown as Dataset, actor.role === "owner" && actor.via === "member");
  if (unpayable) throw new Refused(unpayable, 422);
  // an owner putting an earlier revision back is the one way posted documents go, and the history says so
  const rewritten = ownerRestore ? null : postedProblem(before as unknown as Dataset, after as unknown as Dataset);
  if (rewritten) throw new Refused(o.action === "restored" ? `Only an owner can restore over posted documents. ${rewritten}` : rewritten, o.action === "restored" ? 403 : 422);

  let held: Held = [];
  if (c.approval && !o.approved && actor.via !== "supplier") {
    ({ applied: after, held } = splitMaster(before, after, changed));
    if (held.length) changed = changedRecords(before, after);
  }
  // a new rate or cost: what was saved without its own keeps the one it had (after the checks: nobody's entry, only what it stood at)
  const stamps = !ownerRestore && changed.length && pastMoves(before as unknown as Dataset, after as unknown as Dataset) ? keepPast(before as unknown as Dataset) : [];
  if (stamps.length) {
    after = withStamps(after as unknown as Dataset, stamps) as unknown as Doc;
    changed = changedRecords(before, after);
  }
  const { summary, lists } = summarise(changed);
  const at = nowIso();
  const next: Company = { ...c, seq: { ...c.seq }, held: [...c.held], saves: { ...c.saves } };
  const request: HeldRow | null = held.length ? {
    id: next.held.reduce((m, h) => Math.max(m, h.id), 0) + 1, at, by: actor.name, by_id: actor.id, summary: summarise(held).summary,
    status: "pending", decided_by: "", decided_at: "", note: "", change: held } : null;
  if (request) {
    // the same person's earlier request for the same records is replaced, not queued behind
    next.held = next.held.map((h) => (h.status === "pending" && h.by_id === actor.id && h.change.every((x) => held.some((y) => y.list === x.list && y.key === x.key))
      ? { ...h, status: "withdrawn" as const, decided_by: actor.name, decided_at: at, note: `replaced by #${request.id}` } : h));
    next.held.unshift(request);
    logHistory(next, { revision: null, user: actor.name, user_id: actor.id, action: "held", summary: `waiting for approval (#${request.id}): ${request.summary}`, changes: [] });
  }
  let dropped: number[] = [];
  const wroteFiles: string[] = [];
  try {
    if (changed.length) {
      const revision = c.revision + 1;
      Object.assign(next, { dataset: after, revision, updated_at: at, updated_by: actor.name });
      next.saves[revision] = { at, by: actor.name, by_id: actor.id, client: actor.client, note: o.note ?? "", ...(o.sentAs ? { sent_as: o.sentAs } : {}) };
      const revPath = `${dir(c.id)}/rev/${revision}.json.gz`;
      files.write(revPath, zlib.gzipSync(JSON.stringify(after), { level: 3 }));
      wroteFiles.push(revPath);
      if (o.sentData) {
        const sentPath = sentFile(c, revision);
        files.write(sentPath, o.sentData);
        wroteFiles.push(sentPath);
      }
      files.append(`${dir(c.id)}/changes.ndjson`, fieldChanges(changed).map((f) => `${JSON.stringify({ seq: ++next.seq.change, revision, at, user: actor.name, user_id: actor.id, ...f })}\n`).join(""));
      logHistory(next, { revision, user: actor.name, user_id: actor.id, action: o.action, summary: [o.note, summary].filter(Boolean).join(": "), changes: lists });
      dropped = thinned(Object.entries(next.saves).map(([rev, s]) => ({ revision: Number(rev), at: s.at })), Date.now());
      for (const rev of dropped) delete next.saves[rev];
    }
    write(next);              // the save counts from here
  } catch (e) {
    for (const f of wroteFiles) { try { files.remove(f); } catch { /* best-effort cleanup */ } }
    throw e;
  }
  Object.assign(c, next);
  for (const rev of dropped) for (const f of [`${dir(c.id)}/rev/${rev}.json.gz`, sentFile(c, rev)]) files.remove(f);
  for (const l of listeners) l(c, actor, changed.length ? summary : `waiting for approval: ${request!.summary}`);
  return {
    saved: changed.length > 0, own, held: request, dataset: request || stamps.length ? c.dataset : null,
    summary: [changed.length && summary, request && `waiting for approval: ${request.summary}`].filter(Boolean).join("; "),
  };
}

const isEmpty = (v: unknown) => v === null || v === false || v === "" || (typeof v === "object" && Object.keys(v).length === 0);

/** Every save since `base` came from the same browser window: its own earlier autosaves, not somebody else's work. */
function sameWindow(c: Company, actor: Actor, base: number): boolean {
  if (!actor.client || base < 1 || base > c.revision) return false;
  for (let r = base + 1; r <= c.revision; r++) if (c.saves[r]?.by_id !== actor.id || c.saves[r]?.client !== actor.client) return false;
  return true;
}

/** Saves to let go: the first and the latest 50 stay, and all of the last two days (up to 400), so somebody who was away can
 *  still merge what they did before; then the last of each hour for two days, then the last of each day. */
export function thinned(saves: { revision: number; at: string }[], now: number): number[] {
  const sorted = [...saves].sort((a, b) => b.revision - a.revision);
  const seen = new Set<string>();
  return sorted.filter((s, i) => {
    const recent = now - Date.parse(s.at) < 2 * 86_400_000;
    if (i < 50 || i === sorted.length - 1 || (recent && i < 400)) return false;
    const bucket = recent ? s.at.slice(0, 13) : s.at.slice(0, 10);
    if (seen.has(bucket)) return true;
    seen.add(bucket);
    return false;
  }).map((s) => s.revision);
}

type Listener = (c: Company, actor: Actor, summary: string) => void;
const listeners: Listener[] = [];
/** Told of every change once it is kept (the live channel tells the other people with the company open). */
export const onCommit = (l: Listener) => { listeners.push(l); };

// ---- merging, restoring, approving ------------------------------------------------------------------------------------
const sentFile = (c: Company, revision: number) => `${dir(c.id)}/rev/${revision}.sent.json.gz`;
/** The lists a posting or a document goes into: what is there twice was done twice. */
const POSTED = ["movements", "invoices", "supplier_invoices", "payments", "deliveries", "returns", "supplier_returns", "challans"];
const cannotTell = (c: Company) => new Refused("A part of this was saved before.", 409, { revision: c.revision, updated_by: c.updated_by, updated_at: c.updated_at,
  cannot: "Some of this was saved before, together with other changes, so they can't be joined a second time. Open the saved company, see what it holds, and enter what is missing." });
/** The last save that holds work of `mine` already, from a page of before the update: it numbered no saves and marked no
 *  postings, and closed or loaded again it is another window. What such a save added is then in `mine` as well, and
 *  reads the same. All of it: that save is where `mine` goes on from. A part of it: nobody can tell, and it is refused. */
function savedByOldPage(c: Company, actor: Actor, mine: Doc, base: Doc, later: number[]): number | undefined {
  const rows = (doc: Doc, name: string) => (Array.isArray(doc[name]) ? doc[name] : []) as Doc[];
  const added = (from: Doc, to: Doc, name: string) => { const had = new Set(rows(from, name).map((r) => r.id)); return rows(to, name).filter((r) => r.id && !had.has(r.id)); };
  const reads = (own: Doc, there: Doc) => !own.mark && !there.mark && Object.entries(own).every(([k, v]) => k === "id" || same(v ?? null, there[k] ?? null) || (isEmpty(v ?? null) && isEmpty(there[k] ?? null)));
  const lists = [...new Set([...POSTED, ...Object.keys(mine).filter((k) => Array.isArray(mine[k]) && k !== "history")])], own = new Map(lists.map((k) => [k, added(base, mine, k)]));
  let found: number | undefined;
  for (const n of later) {
    if (c.saves[n].by_id !== actor.id || c.saves[n].sent_as) continue;
    const kept = files.read(sentFile(c, n)), before = later.filter((x) => x < n).at(-1);
    const [from, to] = kept ? [base, (JSON.parse(zlib.gunzipSync(kept).toString("utf-8")) as { sent: Doc }).sent] : [before === undefined ? base : datasetAt(c, before) as unknown as Doc, datasetAt(c, n) as unknown as Doc];
    const did = lists.map((k) => ({ k, there: added(from, to, k) })).filter((x) => x.there.length), posted = did.filter((x) => POSTED.includes(x.k));
    let all = 0, here = 0;
    for (const { k, there } of posted.length ? posted : did) {
      const left = [...own.get(k)!];
      for (const r of there) { all++; const at = left.findIndex((x) => reads(x, r)); if (at >= 0) { left.splice(at, 1); here++; } }
    }
    if (here && here === all) found = n;
    else if (here && posted.length) throw cannotTell(c);
  }
  return found;
}

/** The save `mine` was really made from. When the answer to a save is lost, the browser sends the same work again on the
 *  save before it, with the numbers it gave the saves it heard nothing of (`sent`): the last of them that is here has all
 *  that was done until then, and only what was done since is new. A page from before that sends no numbers: what its own
 *  window saved after the save it knows is its own work too. Else postings are known by their marks. What was sent for
 *  a merge is kept beside it, as the save holds a colleague's work too. */
function savedAlready(c: Company, actor: Actor, mine: Dataset, base: Dataset, baseRevision: number, sent?: string[]): { mine: Dataset; base: Dataset; baseRevision: number; before: NewNumbers; left: LeftOrder[] } {
  const marks = (ds: Dataset) => new Set((ds.movements ?? []).map((m) => m.mark).filter(Boolean)), had = marks(base), own = [...marks(mine)].filter((k) => !had.has(k));
  const there = (ds: Dataset) => { const all = marks(ds); return own.filter((k) => all.has(k)).length; }, now = own.length ? there(c.dataset) : 0;
  const later = Object.keys(c.saves).map(Number).filter((n) => n > baseRevision).sort((a, b) => a - b);
  const known = later.filter((n) => { const s = c.saves[n]; return s.by_id === actor.id && (sent ? !!s.sent_as && sent.includes(s.sent_as) : !!actor.client && s.client === actor.client); }).at(-1) ?? (now ? undefined : savedByOldPage(c, actor, mine as unknown as Doc, base as unknown as Doc, later));
  if (!now && !known) return { mine, base, baseRevision, before: new Map(), left: [] };
  const r = known ?? later.find((n) => there(datasetAt(c, n)) >= now)!;
  const kept = files.read(sentFile(c, r));
  if (kept) {
    const { sent, moved, left = [] } = JSON.parse(zlib.gunzipSync(kept).toString("utf-8")) as { sent: Doc; moved: [string, string][]; left?: LeftOrder[] };
    const j = asJoined(base as unknown as Doc, sent, mine as unknown as Doc, new Map(moved));
    return { mine: j.mine as unknown as Dataset, base: j.base as unknown as Dataset, baseRevision: r, before: j.moved, left };
  }
  for (let n = baseRevision + 1; n <= r; n++) if (c.saves[n]?.by_id !== c.saves[r].by_id) {
    throw cannotTell(c);
  }
  return { mine, base: datasetAt(c, r), baseRevision: r, before: new Map(), left: [] };
}

export function mergeInto(c: Company, actor: Actor, asMine: Dataset, _asBase: Dataset, asBaseRevision: number,
  o: { cleanOnly?: boolean; choose?: Record<string, "mine" | "theirs">; preview?: boolean; sent?: string[]; asked?: AskedFor }) {
  if (!Number.isInteger(asBaseRevision) || asBaseRevision < 1) throw new Refused("Merging requires a valid base revision.", 422);
  // Always load the common ancestor from the server revision; never trust a client-supplied base.
  const serverBase = datasetAt(c, asBaseRevision);
  const { mine, base, baseRevision, before, left } = savedAlready(c, actor, asMine, serverBase, asBaseRevision, o.sent);
  const since = Object.entries(c.saves).filter(([r]) => Number(r) > baseRevision).map(([, s]) => s);
  const onlyMine = since.length === c.revision - baseRevision && since.every((s) => s.by_id === actor.id);
  const who = onlyMine ? "you" : c.updated_by;
  const { merged, report, moved } = merge(base as unknown as Doc, mine as unknown as Doc, c.dataset as unknown as Doc, o.choose, onlyMine, onlyMine ? "You, in another window," : who, since.every((s) => s.by_id !== actor.id), o.asked);
  const news = report.left_out.map(leftWords);
  report.left_out = [...left, ...report.left_out];   // the answer that said what an earlier one left out never came
  if (report.cannot) throw new Refused(report.cannot, 409, { revision: c.revision, updated_by: who, updated_at: c.updated_at, cannot: report.cannot });
  if (o.cleanOnly && report.clashes.length && !onlyMine) {
    throw new Refused(`${who} saved this company after you opened it and changed ${report.clashes.length} of the same records.`, 409,
      { revision: c.revision, updated_by: who, updated_at: c.updated_at, conflicts: report.conflicts });
  }
  const dataset = merged as unknown as Dataset;
  if (o.preview) return { dataset, report, merged_with: who, saved: false, held: null as HeldRow | null };
  const sentData = zlib.gzipSync(JSON.stringify({ sent: asMine, moved: [...inTurn(before, moved)], left: report.left_out }), { level: 3 });
  const r = commitCompanyDataset(c, actor, dataset, c.revision, { action: "merged", note: `merged with ${onlyMine ? "your own earlier save" : `${who}'s save`}${news.length ? `; ordered already, so left out: ${news.join("; ")}` : ""}`, sentAs: o.sent?.at(-1), sentData });
  return { dataset: r.dataset ?? dataset, report, merged_with: who, saved: r.saved, held: r.held };
}
export type { MergeReport };

const DECISIONS = new Map<string, "approved" | "rejected" | "withdrawn">([["approve", "approved"], ["reject", "rejected"], ["withdraw", "withdrawn"]]);

export function decide(c: Company, actor: Actor, id: number, decision: string, note = ""): CommitResult {
  const h = c.held.find((x) => x.id === id);
  if (!h) throw new Refused(`There is no change #${id} in this company.`, 404);
  if (h.status !== "pending") throw new Refused(`Change #${id} is already ${h.status}.`, 409);
  const mine = h.by_id === actor.id;
  if (decision === "withdraw" && !mine) throw new Refused(`Only ${h.by} can withdraw their change. Reject it instead.`, 403);
  if (decision !== "withdraw" && mine) throw new Refused("Someone else has to approve or reject your change. You can withdraw it.", 403);
  const status = DECISIONS.get(decision);
  if (!status) throw new Refused("Approve, reject or withdraw.", 422);
  let result: CommitResult = { saved: false, summary: `change #${id} ${status}`, held: null, own: false, dataset: null };
  if (decision === "approve") {
    const { doc, stale } = applyHeld(c.dataset as unknown as Doc, h.change);
    if (stale.length) throw new Refused(`Changed since ${h.by} asked: ${stale.slice(0, 8).join("; ")}. Reject it and ask ${h.by} to make the change again.`, 409);
    result = commitCompanyDataset(c, actor, doc as unknown as Dataset, c.revision, { action: "approved", note: `approved ${h.by}'s change #${id}`, approved: true });
    result.dataset = c.dataset;
  }
  change(c, () => { Object.assign(c.held.find((x) => x.id === id)!, { status, decided_by: actor.name, decided_at: nowIso(), note: note.trim().slice(0, 500) }); },
    decision === "approve" ? undefined : { user: actor.name, user_id: actor.id, action: "held", summary: `change #${id} by ${h.by} ${status}${note.trim() ? `: ${note.trim()}` : ""}` });
  return result;
}

export const heldView = (h: HeldRow, user: Pick<User, "id">) => {
  const { change: rows, by_id, ...rest } = h;
  return { ...rest, by_me: by_id === user.id, changes: fieldChanges(rows).slice(0, 200) };
};

// ---- making, closing, members -----------------------------------------------------------------------------------------
const MAX_COMPANIES_PER_OWNER = 100;
export function createCompany(user: User, dataset: Dataset, note = ""): Company {
  if (!isCompany(dataset)) throw new Refused("That is not a company's data, so nothing was saved.", 422);
  const owned = allCompanies().filter((x) => x.members.some((m) => m.user_id === user.id && m.role === "owner")).length;
  if (owned >= MAX_COMPANIES_PER_OWNER) {
    throw new Refused(`You already own the maximum of ${MAX_COMPANIES_PER_OWNER} companies. Delete one you no longer need before creating another.`, 429);
  }
  const at = nowIso();
  const c: Company = {
    id: newId("co"), dataset: copy(dataset), revision: 1, created_at: at, updated_at: at, updated_by: user.name, approval: false, two_step: false,
    members: [{ user_id: user.id, email: user.email, name: user.name, role: "owner", since: at, places: [], families: [] }], invites: [],
    saves: { 1: { at, by: user.name, by_id: user.id, client: "", note } }, seq: { history: 0, change: 0 }, held: [], portalLinks: [], apiKeys: [],
    importJobs: [], messages: [], commands: [],
  };
  const createdFiles: string[] = [];
  try {
    const revPath = `${dir(c.id)}/rev/1.json.gz`;
    files.write(revPath, zlib.gzipSync(JSON.stringify(dataset)));
    createdFiles.push(revPath);
    logHistory(c, { revision: 1, user: user.name, user_id: user.id, action: "created", summary: note || "company created", changes: [] });
    createdFiles.push(`${dir(c.id)}/history.ndjson`);
    write(c);
    createdFiles.push(`${dir(c.id)}/company.json`);
    files.write(`companies/${c.id}.json`, JSON.stringify({ id: c.id }));   // it exists from here
    createdFiles.push(`companies/${c.id}.json`);
  } catch (e) {
    for (const f of createdFiles) { try { files.remove(f); } catch { /* best-effort cleanup */ } }
    throw e;
  }
  companies.set(c.id, c);
  return c;
}

/** Closes the company for everyone. Its files move to `deleted/`, so an operator can bring it back. */
export function deleteCompany(c: Company, by: Pick<Actor, "id" | "name">): void {
  logHistory(c, { revision: null, user: by.name, user_id: by.id, action: "deleted", summary: "company deleted", changes: [] });
  files.write(`deleted/${c.id}.json`, JSON.stringify({ id: c.id, name: companyName(c), by: by.id, at: nowIso() }));
  files.remove(`companies/${c.id}.json`);
  companies.delete(c.id);
}

const owners = (c: Company) => c.members.filter((m) => m.role === "owner").length;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const tidy = (xs: unknown) => (Array.isArray(xs) ? [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))].sort() : null);
const limitsOf = (m: { places: string[]; families: string[] }) => [m.places.length && `places ${m.places.join(", ")}`, m.families.length && `product groups ${m.families.join(", ")}`].filter(Boolean).join(" and ");

/** Members, and to an owner the people invited. An invitation's link is only in the answer that made it. */
export function memberList(c: Company, viewer: Actor, made?: { email: string; link: string }) {
  const people = c.members.map((m) => ({ ...m, invite_link: null as string | null }));
  const invited = viewer.role !== "owner" ? [] : c.invites.map((i) => ({ user_id: null, email: i.email, name: i.email, role: i.role, since: i.at,
    places: i.places, families: i.families, invite_link: made?.email === i.email ? made.link : null }));
  return [...people, ...invited];
}

export function setMember(c: Company, actor: Actor, input: { email?: unknown; role?: unknown; places?: unknown; families?: unknown }) {
  const role = input.role as Role;
  if (typeof role !== "string" || !Object.hasOwn(ROLE_RANK, role)) throw new Refused("A role is owner, planner or viewer.", 422);
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(email)) throw new Refused("That does not look like an e-mail address.", 422);
  const places = role === "owner" ? [] : tidy(input.places), families = role === "owner" ? [] : tidy(input.families);
  const m = c.members.find((x) => x.email === email);
  if (m) {
    if (m.role === "owner" && role !== "owner" && owners(c) === 1) throw new Refused("A company needs an owner. Make someone else an owner first.", 409);
    const was = `${m.role} ${limitsOf(m)}`;
    const next = { role, places: places ?? m.places, families: families ?? m.families };
    if (`${next.role} ${limitsOf(next)}` === was) return memberList(c, actor);
    change(c, () => { Object.assign(c.members.find((x) => x.email === email)!, next); },
      { user: actor.name, user_id: actor.id, action: "member", summary: `${m.name}: ${m.role} → ${role}${limitsOf(next) ? `, limited to ${limitsOf(next)}` : ""}` });
    return memberList(c, actor);
  }
  const token = crypto.randomBytes(24).toString("base64url");
  const invite: Invite = { email, role, places: places ?? [], families: families ?? [], at: nowIso(), by: actor.name, token_hash: hashSecret(token),
    expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString() };
  change(c, () => { c.invites = [...c.invites.filter((i) => i.email !== email), invite]; },
    { user: actor.name, user_id: actor.id, action: "member", summary: `${email} invited as ${role}${limitsOf(invite) ? `, limited to ${limitsOf(invite)}` : ""}` });
  return memberList(c, actor, { email, link: appLink(`#/account/invite/${token}`) });
}

export function removeMember(c: Company, actor: Actor, emailSent: string) {
  const email = emailSent.trim().toLowerCase();
  const m = c.members.find((x) => x.email === email);
  if (m) {
    if (m.role === "owner" && owners(c) === 1) throw new Refused("A company needs an owner. Make someone else an owner first.", 409);
    change(c, () => { c.members = c.members.filter((x) => x.email !== email); }, { user: actor.name, user_id: actor.id, action: "member", summary: `${m.name} removed` });
  } else if (c.invites.some((i) => i.email === email)) {
    change(c, () => { c.invites = c.invites.filter((i) => i.email !== email); }, { user: actor.name, user_id: actor.id, action: "member", summary: `invitation for ${email} withdrawn` });
  } else throw new Refused(`${email} is not a member of this company.`, 404);
  return memberList(c, actor);
}

/** A live invitation by its link. */
export function inviteByToken(token: string): { c: Company; invite: Invite } | null {
  const hash = token ? hashSecret(token) : "";
  for (const c of companies.values()) {
    const invite = c.invites.find((i) => sameHash(i.token_hash, hash) && Date.parse(i.expires_at) > Date.now());
    if (invite) return { c, invite };
  }
  return null;
}

export function acceptInvite(user: User, token: string): Company {
  const found = inviteByToken(token);
  if (!found) throw new Refused("This invitation has expired or was withdrawn. Ask for a new one.", 404);
  const { c, invite } = found;
  if (invite.email !== user.email) throw new Refused(`This invitation is for ${invite.email}. Sign in with that address.`, 403);
  change(c, () => {
    c.invites = c.invites.filter((i) => i !== invite);
    c.members.push({ user_id: user.id, email: user.email, name: user.name, role: invite.role, since: nowIso(), places: invite.places, families: invite.families });
  }, { user: user.name, user_id: user.id, action: "member", summary: `${user.name} joined as ${invite.role}` });
  return c;
}

/** A person's new name or address, in every company they belong to. */
export function renameMember(user: User): void {
  for (const c of companies.values()) if (memberOf(c, user)) change(c, () => { Object.assign(memberOf(c, user)!, { email: user.email, name: user.name }); });
}

/** Leave a company when an account is deleted. */
export function leave(c: Company, user: User): void {
  const m = memberOf(c, user);
  if (m?.role === "owner" && owners(c) === 1) throw new Refused(`You are the only owner of ${companyName(c)}. Make someone else an owner, or delete the company.`, 409);
  change(c, () => { c.members = c.members.filter((x) => x.user_id !== user.id); }, { user: user.name, user_id: user.id, action: "member", summary: `${user.name} left (account deleted)` });
}

export function setApproval(c: Company, actor: Actor, on: boolean) {
  if (on && c.members.filter((m) => m.role !== "viewer").length < 2) throw new Refused("Approval needs a second person who can change the data. Add a planner or an owner first.", 409);
  change(c, () => { c.approval = on; }, { user: actor.name, user_id: actor.id, action: "member", summary: on ? "master data changes now need a second person's approval" : "master data changes no longer need approval" });
}

export function setTwoStep(c: Company, actor: Actor, user: User, on: boolean) {
  if (on && !user.two_step) throw new Refused("Turn on two-step sign-in for yourself first, or you would lock yourself out.", 409);
  change(c, () => { c.two_step = on; }, { user: actor.name, user_id: actor.id, action: "member", summary: on ? "members now need two-step sign-in" : "members no longer need two-step sign-in" });
}


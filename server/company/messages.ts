/** Other systems at work in a company: their keys, the messages they send (taken once, logged), and the files read from a
 *  web address on a schedule. */
import crypto from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { files } from "../files.ts";
import { Refused } from "../refused.ts";
import { sealAll, unsealAll } from "../sealed.ts";
import type { Dataset } from "../types.ts";
import { takeAcknowledgements, takeOrders, takePostings, takeRecords, takeStock, type ItemResult, type Row, type Taken } from "./incoming.ts";
import { columnsOf, FIELDS, KINDS, recordsIn, rowsFor, type Mapping } from "./reading.ts";
import { allCompanies, applyKeyUsage, change, commitCompanyDataset, getCompany, hashSecret, newId, sameHash, touchKeyUsage, type Actor, type ApiKey, type Company, type ImportJob, type MessageRow } from "./records.ts";

// ---------------------------------------------------------------- keys
const publicKey = ({ token_hash: _hash, ...k }: ApiKey, token: string | null = null) => ({ ...k, token });
export const listKeys = (c: Company) => applyKeyUsage(c, c.apiKeys).map((k) => publicKey(k));

export function makeKey(c: Company, actor: Actor, name: string, role: unknown) {
  if (role !== "planner" && role !== "viewer") throw new Refused("A key is a planner's (reads and sends) or a viewer's (reads only).");
  const token = `scp_ak_${crypto.randomBytes(24).toString("hex")}`;
  const key: ApiKey = { id: newId("key"), name: name.trim().slice(0, 60) || "Integration", role, prefix: token.slice(0, 12), token_hash: hashSecret(token),
    created_by: actor.name, created_at: new Date().toISOString(), last_used: null, revoked_at: null };
  change(c, () => { c.apiKeys = [key, ...c.apiKeys]; }, { user: actor.name, user_id: actor.id, action: "member", summary: `key “${key.name}” made (${role})` });
  return publicKey(key, token);
}

export function revokeKey(c: Company, actor: Actor, id: string) {
  const key = c.apiKeys.find((k) => k.id === id);
  if (!key) throw new Refused("There is no such key.", 404);
  if (!key.revoked_at) change(c, () => { c.apiKeys = c.apiKeys.map((k) => (k === key ? { ...k, revoked_at: new Date().toISOString() } : k)); },
    { user: actor.name, user_id: actor.id, action: "member", summary: `key “${key.name}” revoked` });
  return listKeys(c);
}

/** The company and rights a key gives, or a refusal that does not say whether the company exists. */
export function byKey(companyId: string, token: string, sends: boolean): { c: Company; actor: Actor } {
  const c = getCompany(companyId), hash = token ? hashSecret(token.trim()) : "";
  const key = c?.apiKeys.find((k) => sameHash(k.token_hash, hash) && !k.revoked_at);
  if (!c || !key) throw new Refused("This key does not open this company.", 401);
  if (sends && key.role !== "planner") throw new Refused("This key only reads. Make one with the planner's role to send data.", 403);
  touchKeyUsage(c, key);
  return { c, actor: { id: `key:${key.id}`, email: "", name: key.name, role: key.role, via: "key", places: [], families: [], client: "" } };
}

// ---------------------------------------------------------------- messages
const NOUN: Record<string, string> = { orders: "customer orders", stock: "stock", postings: "goods movements", records: "master data", acknowledge: "order numbers", tally: "stock and sales" };
const MESSAGE_WINDOW = 500;
interface EvictedMessage { kind: string; message_id: string; status: MessageRow["status"]; revision: number | null; summary: string; at: string }
const evictedMsgCache = new Map<string, Map<string, EvictedMessage>>();
const evictedMsgFile = (c: Company) => `companies/${c.id}/message_ids.ndjson`;
const msgKey = (kind: string, messageId: string) => `${kind}\0${messageId}`;
function evictedMessages(c: Company): Map<string, EvictedMessage> {
  let map = evictedMsgCache.get(c.id);
  if (map) return map;
  map = new Map<string, EvictedMessage>();
  for (const line of (files.read(evictedMsgFile(c))?.toString("utf-8") ?? "").split("\n")) {
    if (!line) continue;
    try { const row = JSON.parse(line) as EvictedMessage; if (row?.kind && row?.message_id) map.set(msgKey(row.kind, row.message_id), row); } catch { /* cut short */ }
  }
  evictedMsgCache.set(c.id, map);
  return map;
}
type Logged = Omit<MessageRow, "seq" | "at">;
const rowOf = (c: Company, m: Logged): MessageRow => ({ seq: c.messages.reduce((t, x) => Math.max(t, x.seq), 0) + 1, at: new Date().toISOString(), ...m });
export function logMessage(c: Company, m: Logged): MessageRow {
  const row = rowOf(c, { ...m, sample: m.sample.slice(0, 2000), items: m.items.slice(0, 1000) });
  const combined = [row, ...c.messages];
  const evicted = combined.slice(MESSAGE_WINDOW).filter((e) => e.direction === "in" && e.message_id && !["refused", "failed"].includes(e.status));
  if (evicted.length) {
    const compact: EvictedMessage[] = evicted.map((e) => ({ kind: e.kind, message_id: e.message_id, status: e.status, revision: e.revision, summary: e.summary, at: e.at }));
    files.append(evictedMsgFile(c), compact.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const cache = evictedMessages(c);
    for (const e of compact) cache.set(msgKey(e.kind, e.message_id), e);
  }
  change(c, () => { c.messages = combined.slice(0, MESSAGE_WINDOW); });
  return row;
}
export const listMessages = (c: Company, o: { kind?: string; status?: string; before?: number }) => c.messages
  .filter((m) => (!o.kind || m.kind === o.kind) && (!o.status || m.status === o.status) && (!o.before || m.seq < o.before)).slice(0, 100);

const taking = (kind: string, rows: Row[], on: string | null) => (ds: Dataset): Taken => kind === "orders" ? takeOrders(ds, rows) : kind === "stock" ? takeStock(ds, rows, on)
  : kind === "postings" ? takePostings(ds, rows) : kind === "acknowledge" ? takeAcknowledgements(ds, rows) : takeRecords(ds, { [kind.slice("records:".length)]: rows });

export interface Answer { message: MessageRow; revision: number; held: string | null }

/** Take a message: every item applied or refused, the result saved once and logged. The same message again changes
 *  nothing and gives the first answer. */
export function receive(c: Company, actor: Actor, kind: string, take: Row[] | ((ds: Dataset) => Taken), o: { messageId?: string; on?: string | null; source?: string; sample?: string; dryRun?: boolean } = {}): Answer {
  const message_id = (o.messageId ?? "").trim().slice(0, 100), dry_run = !!o.dryRun;
  const seen = message_id && c.messages.find((m) => m.direction === "in" && m.kind === kind && m.message_id === message_id && !["refused", "failed"].includes(m.status));
  if (seen) return { message: { ...seen, status: "duplicate", dry_run, summary: `sent before (message ${message_id}): ${seen.summary}` }, revision: c.revision, held: null };
  const evictedSeen = message_id ? evictedMessages(c).get(msgKey(kind, message_id)) : undefined;
  if (evictedSeen) {
    return {
      message: rowOf(c, { by: actor.name, direction: "in", kind, message_id, status: "duplicate", summary: `sent before (message ${message_id}): ${evictedSeen.summary}`, revision: evictedSeen.revision, source: o.source ?? "", sample: "", dry_run, items: [] }),
      revision: c.revision,
      held: null,
    };
  }
  const { dataset, items } = typeof take === "function" ? take(c.dataset) : taking(kind, take, o.on ?? null)(c.dataset);
  const count = (s: ItemResult["status"]) => items.filter((x) => x.status === s).length;
  const applied = count("applied"), refused = count("refused");
  let status: MessageRow["status"] = applied ? (refused ? "partly" : "applied") : refused ? "refused" : items.length && count("duplicate") === items.length ? "duplicate" : "unchanged";
  let summary = items.length ? [applied && `${applied} taken`, refused && `${refused} refused`, count("unchanged") && `${count("unchanged")} as here already`, count("duplicate") && `${count("duplicate")} sent before`].filter(Boolean).join(", ") : "nothing in it";
  let revision: number | null = null, held: string | null = null;
  if (applied && !dry_run) {
    const nounKey = kind.split(":")[0];
    const done = commitCompanyDataset(c, actor, dataset, c.revision, { action: "received", note: `${Object.hasOwn(NOUN, nounKey) ? NOUN[nounKey] : kind} from ${actor.name}${message_id ? ` (message ${message_id})` : ""}` });
    if (done.saved) revision = c.revision;
    held = done.held?.summary ?? null;
    if (held) { summary += `; waiting for approval: ${held}`; if (!done.saved) status = "held"; }
  }
  const row: Logged = { by: actor.name, direction: "in", kind, message_id, status, summary: dry_run ? `Dry run, nothing saved: ${summary}` : summary, revision, source: o.source ?? "", sample: o.sample ?? "", dry_run, items };
  return { message: dry_run ? rowOf(c, row) : logMessage(c, row), revision: c.revision, held };
}

// ---------------------------------------------------------------- reading a web address
const PRIVATE = new net.BlockList();
for (const [a, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(a, bits, "ipv4");
const PUBLIC6 = new net.BlockList(), TUNNEL6 = new net.BlockList();
PUBLIC6.addSubnet("2000::", 3, "ipv6");
for (const [a, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) TUNNEL6.addSubnet(a, bits, "ipv6");   // addresses that carry an IPv4 one inside, and examples
export const isPublicAddress = (ip: string) => net.isIPv4(ip) ? !PRIVATE.check(ip, "ipv4") : net.isIPv6(ip) && PUBLIC6.check(ip, "ipv6") && !TUNNEL6.check(ip, "ipv6");

/**
 * Comma/whitespace-separated host allowlist for scheduled imports.
 * Operator note: when `SCP_IMPORT_HOSTS` is set, allowlisted hostnames intentionally bypass the
 * `isPublicAddress` private-IP block so self-hosted internal ERPs can be read. Only list trusted
 * hosts without open redirects.
 */
const allowedHosts = () => (process.env.SCP_IMPORT_HOSTS ?? "").toLowerCase().split(/[,\s]+/).filter(Boolean);
/** The address, if this server may read it: http(s), no sign-in in it, on the hosts allowed (bypassing private-IP check when explicitly allowlisted), else anywhere public. */
export function readable(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Refused("A web address starts with https:// (or http://).", 422); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Refused("A web address starts with https:// (or http://).", 422);
  if (url.username || url.password) throw new Refused("Put the sign-in in the header, not in the address.", 422);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""), hosts = allowedHosts();
  if (hosts.length && !hosts.includes(host)) throw new Refused(`This server reads files only from ${hosts.join(", ")}.`, 422);
  if (!hosts.length && (net.isIP(host) ? !isPublicAddress(host) : /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host))) throw new Refused("This address is inside the server's own network, which imports may not read.", 422);
  return url;
}

const MAX_BYTES = 20 * 1024 * 1024;
/** Read an address. Where its name leads is checked as the connection is made, so it can't lead inside afterwards. */
export function fetchText(raw: string, headers: Record<string, string> = {}, hops = 3): Promise<string> {
  const url = readable(raw);
  const lookup: net.LookupFunction = (host, options, cb) => dns.lookup(host, { ...options, all: true }, (err, found) => {
    if (err) return cb(err, "", 0);
    const list = found as dns.LookupAddress[];
    if (!allowedHosts().length && !list.every((a) => isPublicAddress(a.address))) return cb(new Refused("This address is inside the server's own network, which imports may not read.", 422), "", 0);
    if (options.all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    return cb(null, list[0].address, list[0].family);
  });
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).get(url, { lookup, headers: { accept: "application/json, text/csv, */*", ...headers }, signal: AbortSignal.timeout(20_000) }, (res) => {
      const to = res.headers.location;
      if (res.statusCode! >= 300 && res.statusCode! < 400 && to) {
        res.resume();
        if (!hops) return reject(new Refused("The address redirects too many times.", 422));
        let next: URL;
        try { next = new URL(to, url); } catch { return reject(new Refused("The address redirected to an invalid web address.", 422)); }
        return void Promise.resolve().then(() => fetchText(next.href, next.origin === url.origin ? headers : {}, hops - 1)).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Refused(`The address answered ${res.statusCode}.`, 422)); }
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => { size += b.length; if (size > MAX_BYTES) req.destroy(new Refused("The file is larger than 20 MB.", 422)); else parts.push(b); });
      res.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
      res.on("error", reject);
    });
    req.on("error", (e) => reject(e instanceof Refused ? e : new Refused(`The address can't be read: ${e.name === "TimeoutError" ? "no answer in 20 seconds" : e.message}.`, 422)));
  });
}

// ---------------------------------------------------------------- imports
export const timezoneOf = (c: Company) => {
  const zone = c.dataset.settings?.timezone || process.env.SCP_TIMEZONE || "UTC";
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return zone; } catch { return "UTC"; }
};
const publicJob = ({ headers, run_as, ...j }: ImportJob, c: Company) => ({ ...j, header_names: Object.keys(headers).sort(), run_as: c.members.find((m) => m.user_id === run_as)?.name ?? "", paging: null, app: null });
export const listImports = (c: Company) => ({ jobs: c.importJobs.map((j) => publicJob(j, c)), folder: null, timezone: timezoneOf(c), kinds: KINDS,
  fields: Object.fromEntries(KINDS.map((k) => [k, Object.hasOwn(FIELDS, k) ? FIELDS[k] : []])), apps: {}, secrets: {} });

/** The next time the schedule falls on, its time of day read in the company's time zone. */
export function nextRun(j: Pick<ImportJob, "every" | "at" | "weekday">, after: Date, zone: string): Date {
  const [h, m] = j.at.split(":").map(Number);
  const local = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(t).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  const start = Math.floor(after.getTime() / 60_000) * 60_000;
  if (j.every === "hour") return new Date(start + ((m - new Date(local(start)).getUTCMinutes() + 60) % 60 || 60) * 60_000);
  for (let d = 0; ; d++) {
    const want = new Date(local(start));
    want.setUTCDate(want.getUTCDate() + d);
    want.setUTCHours(h, m);
    if (j.every === "week" && (want.getUTCDay() + 6) % 7 !== j.weekday) continue;
    let t = want.getTime();
    for (let i = 0; i < 2; i++) t -= local(t) - want.getTime();   // from the clock there to the instant, over a change of clocks too
    if (t > after.getTime()) return new Date(t);
  }
}

const isRow = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
const safeUrl = (s: string) => { try { return new URL(s.replace("{since}", "2026-01-01T00:00:00Z")); } catch { return null; } };
function jobFrom(input: Row, was: ImportJob | null, runAs: string): ImportJob {
  const kind = String(input.kind ?? ""), type = input.source_type, source = String(input.source ?? "").trim();
  if (type !== "url" && type !== "api") throw new Refused("This server reads imports from a web address. Folders on the server and direct links to Tally, Zoho, Shopify or Odoo are not available: paste an export into Try, or give the address of one.", 501);
  if (isRow(input.paging)) throw new Refused("Reading an answer page by page is not available on this server yet.", 501);
  if (!KINDS.includes(kind)) throw new Refused(`An import is one of ${KINDS.join(", ")}.`, 422);
  const every = input.every, at = String(input.at ?? "06:00"), weekday = Number(input.weekday ?? 0);
  if (every !== "hour" && every !== "day" && every !== "week") throw new Refused("An import runs every hour, day or week.", 422);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Refused("The time of day is written 06:00.", 422);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Refused("The weekday is 0 (Monday) to 6 (Sunday).", 422);
  const url = source ? readable(source.replace("{since}", "2026-01-01T00:00:00Z")) : null;
  const wasUrl = was ? safeUrl(was.source) : null;
  // Saved headers are kept only when the exact web address (origin, path, query, and fragment) is unchanged.
  const sameSource = !!(was && url && wasUrl && source === was.source && wasUrl.href === url.href);
  if (was && Object.keys(was.headers).length > 0 && source && !sameSource && !isRow(input.headers)) {
    throw new Refused("Because the web address changed, enter the request headers again (or an empty object for none).", 422);
  }
  const headers = isRow(input.headers) ? Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k, String(v)])) : {};
  for (const [k, v] of Object.entries(headers)) if (!/^[A-Za-z0-9-]{1,60}$/.test(k) || !/^[\x20-\x7e]{0,4000}$/.test(v) || /^(host|content-length|connection|transfer-encoding)$/i.test(k)) throw new Refused(`The header ${k} can't be sent.`, 422);
  const mapping = isRow(input.mapping) && (isRow(input.mapping.fields) && Object.keys(input.mapping.fields).length || input.mapping.items) ? input.mapping as Mapping : null;
  rowsFor(kind, [], mapping, true);
  return { id: was?.id ?? newId("imp"), name: String(input.name ?? "").trim().slice(0, 60) || "Import", kind, source_type: type, source, headers: isRow(input.headers) ? sealAll(headers) : sameSource ? was.headers : {}, format: type === "api" || input.format === "json" ? "json" : "csv",
    day_first: input.day_first !== false, every, at, weekday, enabled: input.enabled !== false, mapping, run_as: runAs, since: sameSource && was.kind === kind ? was.since : null,
    last_run: was?.last_run ?? null, last_status: was?.last_status ?? "", last_summary: was?.last_summary ?? "", next_run: null };
}
const jobOf = (c: Company, id: string) => c.importJobs.find((j) => j.id === id) ?? (() => { throw new Refused("There is no such import.", 404); })();

export function saveImport(c: Company, actor: Actor, input: Row, id?: string) {
  const was = id ? jobOf(c, id) : null;
  if (was && was.run_as && was.run_as !== actor.id && actor.role !== "owner") {
    throw new Refused("Only an owner can edit another member's scheduled import.", 403);
  }
  const job = jobFrom(input, was, actor.id);
  if (job.enabled && actor.role !== "owner") {
    throw new Refused("Only an owner can enable a scheduled import.", 403);
  }
  if (!job.source) throw new Refused("The web address is missing.", 422);
  if (job.enabled) job.next_run = nextRun(job, new Date(), timezoneOf(c)).toISOString();
  change(c, () => { c.importJobs = was ? c.importJobs.map((j) => (j.id === job.id ? job : j)) : [...c.importJobs, job]; },
    { user: actor.name, user_id: actor.id, action: "member", summary: `import “${job.name}” ${was ? "changed" : "made"}: ${job.kind} every ${job.every}${job.enabled ? "" : " (off)"}` });
  return listImports(c);
}
export function removeImport(c: Company, actor: Actor, id: string) {
  const job = jobOf(c, id);
  change(c, () => { c.importJobs = c.importJobs.filter((j) => j !== job); }, { user: actor.name, user_id: actor.id, action: "member", summary: `import “${job.name}” removed` });
  return listImports(c);
}

const failure = (actor: Actor, j: ImportJob, message: string, dry_run: boolean): Logged => ({ by: actor.name, direction: "in", kind: j.kind, message_id: "", status: "failed", summary: message, revision: null, source: j.source, sample: "", dry_run, items: [] });
const addressOf = (j: ImportJob) => j.source.replace("{since}", encodeURIComponent(j.since ?? "1970-01-01T00:00:00Z"));

/** What an import would do with a pasted file, or with what its address holds now. Nothing is saved. */
export async function tryImport(c: Company, actor: Actor, input: Row, content: string | null, id?: string) {
  const job = jobFrom(input, id ? jobOf(c, id) : null, actor.id);
  try {
    const text = content?.trim() ? content : await fetchText(addressOf(job), unsealAll(job.headers));
    const found = recordsIn(text, job.format, job.kind, job.mapping), rows = rowsFor(job.kind, found, job.mapping, job.day_first);
    const { message } = receive(c, actor, job.kind, rows, { source: content?.trim() ? "pasted" : job.source, sample: text, dryRun: true });
    return { messages: [message], columns: columnsOf(found, job.mapping?.each), rows: rows.slice(0, 20) };
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { messages: [rowOf(c, failure(actor, job, e.message, true))], columns: [], rows: [] };
  }
}
export const dryRunImport = (c: Company, actor: Actor, id: string) => { const j = jobOf(c, id); return tryImport(c, actor, { ...j, headers: undefined }, null, id); };

const running = new Set<string>();
export async function runImport(c: Company, actor: Actor, id: string): Promise<MessageRow[]> {
  const job = jobOf(c, id), started = new Date();
  if (running.has(id)) throw new Refused(`“${job.name}” is running already.`, 409);
  running.add(id);
  let row: MessageRow;
  try {
    try {
      const text = await fetchText(addressOf(job), unsealAll(job.headers));
      const messageId = `${job.kind} ${crypto.createHash("sha256").update(text).digest("hex").slice(0, 24)}`;   // the same file is not taken twice
      row = receive(c, actor, job.kind, rowsFor(job.kind, recordsIn(text, job.format, job.kind, job.mapping), job.mapping, job.day_first), { messageId, source: job.source, sample: text }).message;
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      row = logMessage(c, failure(actor, job, e.message, false));
    }
    change(c, () => {
      c.importJobs = c.importJobs.map((j) => (j.id !== id ? j : { ...j, headers: sealAll(j.headers), last_run: started.toISOString(), last_status: row.status, last_summary: row.summary,
        since: row.status === "failed" ? j.since : started.toISOString(), next_run: j.enabled ? nextRun(j, new Date(), timezoneOf(c)).toISOString() : null }));
    });
    return [row];
  } finally { running.delete(id); }
}

/** Run the imports that are due, each with the rights of the owner who set it up: no longer an owner, no longer run. */
export async function runDue(now = new Date()): Promise<void> {
  for (const c of allCompanies()) for (const j of c.importJobs) {
    if (!j.enabled || !j.next_run || Date.parse(j.next_run) > now.getTime() || running.has(j.id)) continue;
    const m = c.members.find((x) => x.user_id === j.run_as && x.role === "owner");
    if (!m) {
      change(c, () => { c.importJobs = c.importJobs.map((x) => (x === j ? { ...x, enabled: false, next_run: null, last_status: "failed", last_summary: "The person who set it up is no longer an owner. An owner can save it again to run it." } : x)); });
      continue;
    }
    await runImport(c, { id: m.user_id, email: m.email, name: m.name, role: "owner", via: "member", places: [], families: [], client: "" }, j.id).catch((e) => console.error(`import ${j.id}:`, e));
  }
}

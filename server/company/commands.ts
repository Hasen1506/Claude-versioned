/** Actions posted straight to a company: each carries its own id, so a repeat (a double click, an answer lost on the way)
 *  gives the first answer instead of paying or receiving twice. */
import { confirmLines, purchasingAction } from "../engine/buying.ts";
import { salesAction } from "../engine/selling.ts";
import { postActual } from "../engine/execution.ts";
import { executeTransportAction } from "../engine/transport.ts";
import { commitPromise } from "../engine/orders.ts";
import { Refused } from "../refused.ts";
import type { Dataset, S, User } from "../types.ts";
import { files } from "../files.ts";
import { change, commitCompanyDataset, companyMeta, type Actor, type Company, type CommandRow } from "./records.ts";
import { baseOf, canonical, companySpace, getVersion, promote, sha256Of } from "./workspace.ts";

type Row = Record<string, unknown>;
type Outcome = { dataset: Dataset; result: Row };
interface Command { id: string; base_revision: number; posting_date: string; kind: string; action: string; parameters: Row }
interface EvictedCommand { id: string; request_hash: string; revision: number; at: string }
export const ENGINE_COMMIT = (process.env.SCP_COMMIT || process.env.RENDER_GIT_COMMIT || "").slice(0, 40);
const COMMAND_WINDOW = 2000;
const evictedCache = new Map<string, Map<string, EvictedCommand>>();
const evictedFile = (c: Company) => `companies/${c.id}/command_ids.ndjson`;
function evictedCommands(c: Company): Map<string, EvictedCommand> {
  let map = evictedCache.get(c.id);
  if (map) return map;
  map = new Map<string, EvictedCommand>();
  for (const line of (files.read(evictedFile(c))?.toString("utf-8") ?? "").split("\n")) {
    if (!line) continue;
    try { const row = JSON.parse(line) as EvictedCommand; if (row?.id) map.set(row.id, row); } catch { /* cut short */ }
  }
  evictedCache.set(c.id, map);
  return map;
}
function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s;
}

const HERE: Record<string, string[]> = {
  sales: ["pay"], purchasing: ["pay_invoice", "enter_invoice", "cancel_invoice", "release_invoice", "reverse_invoice_payment"], stock: ["count", "reverse", "count_book", "count_enter", "count_post"], transport: ["settle"],
};
function perform(ds: Dataset, k: Command, by: string): Outcome {
  if (!Object.hasOwn(HERE, k.kind) || !HERE[k.kind].includes(k.action)) throw new Refused(`This server can't post '${k.action}' (${k.kind.replace(/_/g, " ")}) yet. Nothing was changed.`, 501);
  const req = { ...k.parameters, action: k.action, date: k.posting_date };
  const out = (k.kind === "sales" ? salesAction(ds, req as Parameters<typeof salesAction>[1]) : k.kind === "purchasing" ? purchasingAction(ds, req as Parameters<typeof purchasingAction>[1])
    : k.kind === "stock" ? postActual(ds, { ...req, counted_by: by } as Parameters<typeof postActual>[1]) : executeTransportAction(ds, k.action, req)) as { dataset: Dataset | null; report?: { ok?: boolean; message?: string } };
  if (!out.dataset || out.report?.ok === false) throw new Refused(out.report?.message || "The action was refused. Nothing was changed.", 422);
  return { dataset: out.dataset, result: { report: out.report } };
}

const publicRow = ({ ...r }: CommandRow) => r;
export function commandRecord(c: Company, id: string) {
  const r = c.commands.find((x) => x.id === id);
  if (!r) throw new Refused("There is no such command.", 404);
  return publicRow(r);
}

function read(body: Row): Command {
  const k = { id: String(body.id ?? ""), base_revision: Number(body.base_revision), posting_date: String(body.posting_date ?? ""), kind: String(body.kind ?? ""), action: String(body.action ?? ""),
    parameters: body.parameters !== null && typeof body.parameters === "object" && !Array.isArray(body.parameters) ? body.parameters as Row : {} };
  if (!/^[\w:.-]{8,120}$/.test(k.id)) throw new Refused("A command needs an id of its own (8 to 120 letters, digits or - _ : .).", 422);
  if (!Number.isInteger(k.base_revision)) throw new Refused("A command says which revision it was made on.", 422);
  if (!isIsoDate(k.posting_date)) throw new Refused("A command needs its posting date.", 422);
  return k;
}

export const run = (c: Company, actor: Actor, user: User, body: Row) => {
  const k = read(body);
  if (k.kind === "scenario_publication") throw new Refused("Publish a scenario from its own page.", 422);
  return execute(c, actor, user, k, (ds) => perform(ds, k, actor.id));
};

function execute(c: Company, actor: Actor, user: User, k: Command, operation: (ds: Dataset) => Outcome) {
  const request_hash = sha256Of({ kind: k.kind, action: k.action, posting_date: k.posting_date, parameters: k.parameters });
  const answer = (row: CommandRow, duplicate: boolean) => ({ id: row.id, revision: row.revision, duplicate, engine_commit: row.engine_commit, result: row.result, company: { meta: companyMeta(c, user), dataset: c.dataset } });
  const before = c.commands.find((x) => x.id === k.id);
  if (before) {
    if (before.request_hash !== request_hash) throw new Refused("This command's id was used for something else.", 409);
    return answer(before, true);
  }
  const older = evictedCommands(c).get(k.id);
  if (older) {
    if (older.request_hash !== request_hash) throw new Refused("This command's id was used for something else.", 409);
    throw new Refused(`This command id was already posted earlier (revision ${older.revision}).`, 409);
  }
  if (k.base_revision !== c.revision) throw new Refused("The company was changed since you opened it. Look at it again, then post.", 409, { revision: c.revision });
  const { dataset, result } = operation(c.dataset);
  const done = commitCompanyDataset(c, actor, dataset, c.revision, { action: "posted", note: `${k.kind.replace(/_/g, " ")}: ${k.action.replace(/_/g, " ")}` });
  if (!done.saved) throw new Refused(done.held ? "The change waits for a second person's approval, so it was not posted." : "The action changed nothing.", 409);
  const row: CommandRow = { id: k.id, kind: k.kind, action: k.action, posting_date: k.posting_date, at: new Date().toISOString(), by: actor.name, revision: c.revision, engine_commit: ENGINE_COMMIT, request_hash, parameters: k.parameters, result };
  const combined = [row, ...c.commands];
  const evicted = combined.slice(COMMAND_WINDOW);
  if (evicted.length) {
    const compact: EvictedCommand[] = evicted.map((e) => ({ id: e.id, request_hash: e.request_hash, revision: e.revision, at: e.at }));
    files.append(evictedFile(c), compact.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const cache = evictedCommands(c);
    for (const e of compact) cache.set(e.id, e);
  }
  change(c, () => { c.commands = combined.slice(0, COMMAND_WINDOW); });
  return answer(row, false);
}

// ---------------------------------------------------------------- a scenario released into the company
type Receipt = NonNullable<Dataset["receipts"]>[number];
const plain = (r: Receipt) => canonical({ ...r, confirmed_date: undefined, confirmed_qty: undefined, confirmations: undefined });
const said = (r: Receipt) => ({ date: r.confirmed_date ?? r.due_date, qty: r.confirmed_qty ?? r.ordered_qty ?? r.qty, parts: r.confirmations ?? [] });

/** What a company says: a list with nothing in it is the same as no list, which is how the page writes an older company. */
const facts = (ds: Dataset) => canonical(Object.fromEntries(Object.entries({ ...ds, schema_version: undefined }).filter(([, v]) => !(Array.isArray(v) && !v.length))));

function prepare(c: Company, actor: Actor, id: string, reviewed: string | null): { released: Dataset; preview: S["PublicationPreview"] } {
  const space = companySpace(c, actor), scenario = getVersion(space, id), base = baseOf(space, id);
  if (!reviewed) throw new Refused("Open the scenario and review it before publishing.", 428);
  if (scenario.meta.sha256 !== reviewed) throw new Refused("The scenario has changed. Open it and review it again.", 412);
  if (scenario.meta.kind !== "scenario" || scenario.meta.status !== "active" || base.meta.status !== "active") throw new Refused("The scenario and the base plan it started from must both be active. Start a new scenario from the company's plan.", 409);
  const live = c.dataset, wanted = scenario.dataset;
  if (facts(live) !== facts(base.dataset)) throw new Refused("The company has changed since this scenario started. Start a new one from the company's plan as it is now.", 409);
  if (facts({ ...wanted, receipts: [], confirmations: [] }) !== facts({ ...live, receipts: [], confirmations: [] })) throw new Refused("Only suppliers' confirmations of purchase orders can be published. This scenario changes other data too.", 409);
  const was = live.receipts ?? [], now = wanted.receipts ?? [];
  if (was.length !== now.length || was.some((r, i) => r.id !== now[i].id)) throw new Refused("Publishing can't add or remove open orders.", 409);
  let changed = live;
  const receipts: S["PublicationPreview"]["receipts"] = [];
  was.forEach((old, i) => {
    const next = now[i];
    if (canonical(old) === canonical(next)) return;
    if (old.kind !== "purchase" || !old.po || !next.confirmed_date || plain(old) !== plain(next)) throw new Refused(`${old.id}: only the supplier's confirmation of a purchase order can be published.`, 409);
    changed = confirmLines(changed, old.po, [{ id: old.id, date: next.confirmed_date, qty: next.confirmed_qty, parts: next.confirmations?.length ? next.confirmations : null }]).dataset;
    const a = said(old), b = said(changed.receipts!.find((r) => r.id === old.id)!);
    receipts.push({ id: old.id, before: a.date, after: b.date, before_quantity: a.qty, quantity: b.qty, previous_schedule: a.parts, schedule: b.parts });
  });
  const { dataset: released, result } = commitPromise(changed, "bop");
  if (!released) throw new Refused("The scenario can't be planned: put its data problems right first.", 422);
  return { released, preview: { base_revision: c.revision, plan_sha256: sha256Of(released), receipts,
    orders: result.orders.filter((o) => o.change === "lost" || o.change === "gained" || o.change === "changed"),
    exceptions: result.issues.filter((i) => i.severity === "error").map((i) => `${i.object_id}: ${i.message}`) } };
}
export const previewPublication = (c: Company, actor: Actor, id: string, reviewed: string | null) => prepare(c, actor, id, reviewed).preview;

export function publish(c: Company, actor: Actor, user: User, id: string, reviewed: string | null, body: Row) {
  const sha = String(body.plan_sha256 ?? "");
  const k: Command = { id: `scenario-publication:${id}`, base_revision: Number(body.base_revision), posting_date: c.dataset.settings.planning_start, kind: "scenario_publication", action: "publish", parameters: { scenario: id, scenario_sha256: reviewed, plan_sha256: sha } };
  const out = execute(c, actor, user, k, () => {
    const { released, preview } = prepare(c, actor, id, reviewed);
    if (preview.plan_sha256 !== sha) throw new Refused("The calculated plan has changed. Review it again.", 412);
    return { dataset: released, result: { plan_sha256: sha, exceptions: preview.exceptions } };
  });
  if (!out.duplicate) promote(companySpace(c, actor), id, reviewed);
  return out;
}

/** Actions posted straight to a company: each carries its own id, so a repeat (a double click, an answer lost on the way)
 *  gives the first answer instead of paying or receiving twice. */
import { confirmLines } from "../engine/buying.ts";
import type { commitPromise } from "../engine/orders.ts";
import { Refused } from "../refused.ts";
import type { Dataset, S, User } from "../types.ts";
import { files } from "../files.ts";
import { known, perform, quick, type performApart } from "./actions.ts";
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

/** Work out something long on a thread (`api/calls.ts` INSIDE), so nobody else waits for it. */
export type Apart = <T>(what: "command" | "backorders", b: Row) => Promise<T>;
/** Who asks, looked up anew each time: while a thread calculates, a company can be deleted and a role taken away. */
export type Asking = () => { c: Company; actor: Actor; user: User };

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

const hashOf = (k: Command) => sha256Of({ kind: k.kind, action: k.action, posting_date: k.posting_date, parameters: k.parameters });
const answer = (c: Company, user: User, row: CommandRow, duplicate: boolean) => ({ id: row.id, revision: row.revision, duplicate, engine_commit: row.engine_commit, result: row.result, company: { meta: companyMeta(c, user), dataset: c.dataset } });

/** The answer a command already had; null when it is new and was made on the company as it is now. */
function before({ c, user }: ReturnType<Asking>, k: Command) {
  const row = c.commands.find((x) => x.id === k.id), older = row ? undefined : evictedCommands(c).get(k.id);
  if ((row ?? older) && (row ?? older)!.request_hash !== hashOf(k)) throw new Refused("This command's id was used for something else.", 409);
  if (row) return answer(c, user, row, true);
  if (older) throw new Refused(`This command id was already posted earlier (revision ${older.revision}).`, 409);
  if (k.base_revision !== c.revision) throw new Refused("The company was changed since you opened it. Look at it again, then post.", 409, { revision: c.revision });
  return null;
}

/** Post one command. What takes long is worked out on a thread, on the revision it names; then it is looked at again
 *  whether that is still the company's revision, and whether the same command came twice, before anything is kept. */
export async function run(asking: Asking, body: Row, apart: Apart) {
  const asked = asking(), k = read(body);   // who asks comes first: a stranger is not told what is wrong with the command
  if (k.kind === "scenario_publication") throw new Refused("Publish a scenario from its own page.", 422);
  const had = before(asked, k);
  if (had) return had;
  const by = { id: asked.actor.id, email: asked.actor.email };
  if (quick(k) || !known(k)) return execute(asked, k, perform(asked.c.dataset, k, by));
  const { changed, result } = await apart<ReturnType<typeof performApart>>("command", { dataset: asked.c.dataset, command: k, by }), now = asking();
  return before(now, k) ?? execute(now, k, { dataset: { ...now.c.dataset, ...changed }, result });
}

function execute({ c, actor, user }: ReturnType<Asking>, k: Command, { dataset, result }: Outcome) {
  const done = commitCompanyDataset(c, actor, dataset, c.revision, { action: "posted", note: `${k.kind.replace(/_/g, " ")}: ${k.action.replace(/_/g, " ")}` });
  if (!done.saved) throw new Refused(done.held ? "The change waits for a second person's approval, so it was not posted." : "The action changed nothing.", 409);
  const row: CommandRow = { id: k.id, kind: k.kind, action: k.action, posting_date: k.posting_date, at: new Date().toISOString(), by: actor.name, revision: c.revision, engine_commit: ENGINE_COMMIT, request_hash: hashOf(k), parameters: k.parameters, result };
  const combined = [row, ...c.commands];
  const evicted = combined.slice(COMMAND_WINDOW);
  if (evicted.length) {
    const compact: EvictedCommand[] = evicted.map((e) => ({ id: e.id, request_hash: e.request_hash, revision: e.revision, at: e.at }));
    files.append(evictedFile(c), compact.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const cache = evictedCommands(c);
    for (const e of compact) cache.set(e.id, e);
  }
  change(c, () => { c.commands = combined.slice(0, COMMAND_WINDOW); });
  return answer(c, user, row, false);
}

// ---------------------------------------------------------------- a scenario released into the company
type Receipt = NonNullable<Dataset["receipts"]>[number];
const plain = (r: Receipt) => canonical({ ...r, confirmed_date: undefined, confirmed_qty: undefined, confirmations: undefined });
const said = (r: Receipt) => ({ date: r.confirmed_date ?? r.due_date, qty: r.confirmed_qty ?? r.ordered_qty ?? r.qty, parts: r.confirmations ?? [] });

/** What a company says: a list with nothing in it is the same as no list, which is how the page writes an older company. */
const facts = (ds: Dataset) => canonical(Object.fromEntries(Object.entries({ ...ds, schema_version: undefined }).filter(([, v]) => !(Array.isArray(v) && !v.length))));

/** The company with the scenario's confirmations in it, not planned yet. */
function confirmed(c: Company, actor: Actor, id: string, reviewed: string | null): { changed: Dataset; receipts: S["PublicationPreview"]["receipts"] } {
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
  return { changed, receipts };
}
/** The promises are worked out on a thread; what is published is what this very revision and this very scenario give. */
async function prepare(asking: Asking, id: string, reviewed: string | null, apart: Apart): Promise<{ released: Dataset; preview: S["PublicationPreview"] }> {
  const { c, actor } = asking(), { changed, receipts } = confirmed(c, actor, id, reviewed), base_revision = c.revision;
  const { dataset: released, result } = await apart<ReturnType<typeof commitPromise>>("backorders", { dataset: changed });
  if (!released) throw new Refused("The scenario can't be planned: put its data problems right first.", 422);
  return { released, preview: { base_revision, plan_sha256: sha256Of(released), receipts,
    orders: result.orders.filter((o) => o.change === "lost" || o.change === "gained" || o.change === "changed"),
    exceptions: result.issues.filter((i) => i.severity === "error").map((i) => `${i.object_id}: ${i.message}`) } };
}
export const previewPublication = async (asking: Asking, id: string, reviewed: string | null, apart: Apart) => (await prepare(asking, id, reviewed, apart)).preview;

export async function publish(asking: Asking, id: string, reviewed: string | null, body: Row, apart: Apart) {
  const sha = String(body.plan_sha256 ?? ""), asked = asking();
  const k: Command = { id: `scenario-publication:${id}`, base_revision: Number(body.base_revision), posting_date: asked.c.dataset.settings.planning_start, kind: "scenario_publication", action: "publish", parameters: { scenario: id, scenario_sha256: reviewed, plan_sha256: sha } };
  const had = before(asked, k);
  if (had) return had;
  const { released, preview } = await prepare(asking, id, reviewed, apart), now = asking(), since = before(now, k);
  if (since) return since;
  confirmed(now.c, now.actor, id, reviewed);   // the scenario, too, may have been changed or closed meanwhile
  if (preview.plan_sha256 !== sha) throw new Refused("The calculated plan has changed. Review it again.", 412);
  const out = execute(now, k, { dataset: released, result: { plan_sha256: sha, exceptions: preview.exceptions } });
  promote(companySpace(now.c, now.actor), id, reviewed);
  return out;
}

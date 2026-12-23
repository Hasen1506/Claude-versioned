/**
 * What is kept beside the live data: saved versions and scenarios, the monthly S&OP cycles, and the control tower's
 * problem list. Each belongs to one company, or, when nobody is signed in, to one browser.
 */
import crypto from "node:crypto";
import zlib from "node:zlib";
import { files, readJson } from "../files.ts";
import { guestIsFull, guestKept, guestMayKeep } from "./guests.ts";
import { Refused } from "../refused.ts";
import type { ItemRecords, ItemRecord } from "../engine/tower.ts";
import type { Cycle, CycleFigures, CycleSummary, Dataset, VersionDoc, VersionMeta } from "../types.ts";
import type { Actor, Company } from "./records.ts";

type Log = VersionDoc["log"];
interface Kept { seq: number; versions: { meta: VersionMeta; log: Log }[]; cycles: Cycle[] }
/** One company's workspace, or one browser's. */
/** `guest`: the address of somebody without an account, who may keep only so much. */
export interface Space { dir: string; canWrite: boolean; owner: boolean; who: string; guest?: string }

const MOST_VERSIONS = 200;
export const companySpace = (c: Pick<Company, "id">, actor: Pick<Actor, "role" | "name">): Space =>
  ({ dir: `companies/${c.id}`, canWrite: actor.role !== "viewer", owner: actor.role === "owner", who: actor.name });
/** `key` is the random one this browser made for itself; only its hash is kept. */
export function browserSpace(key: string, address: string): Space | null {
  return key.length >= 16 ? { dir: `browsers/${crypto.createHash("sha256").update(key).digest("hex")}`, canWrite: true, owner: true, who: "Not signed in", guest: address } : null;
}

const read = (s: Space): Kept => readJson<Kept>(`${s.dir}/workspace.json`) ?? { seq: 0, versions: [], cycles: [] };
function write(s: Space, key: string, data: string | Buffer) {
  files.write(key, data);
  if (s.guest !== undefined) guestKept(s.guest, Buffer.byteLength(data));
}
const keep = (s: Space, k: Kept) => write(s, `${s.dir}/workspace.json`, JSON.stringify(k));
const now = () => new Date().toISOString();
function mayWrite(s: Space) {
  if (!s.canWrite) throw new Refused("You can look at this company but not change it. Ask an owner to make you a planner.", 403);
  if (s.guest !== undefined) guestMayKeep(s.guest);
}
/** Whether a calculation may keep what it found along the way: it answers either way. */
export const keepsMore = (s: Space): boolean => s.canWrite && !(s.guest !== undefined && guestIsFull(s.guest));

/** The same data gives the same text whatever order its fields are in. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}
export const sha256Of = (x: unknown) => crypto.createHash("sha256").update(canonical(x)).digest("hex");

// ---- versions -------------------------------------------------------------------------------------------------------
export const listVersions = (s: Space): VersionMeta[] => read(s).versions.map((v) => v.meta).reverse();

const find = (k: Kept, id: string) => {
  const v = k.versions.find((x) => x.meta.id === id);
  if (!v) throw new Refused(`There is no version ${id} here.`, 404);
  return v;
};
const dataKey = (s: Space, id: string) => `${s.dir}/versions/${id}.json.gz`;
export function datasetOf(s: Space, id: string): Dataset {
  find(read(s), id);
  const raw = files.read(dataKey(s, id));
  if (!raw) throw new Refused(`The data of version ${id} is missing on the server.`, 409);
  return JSON.parse(zlib.gunzipSync(raw).toString("utf-8")) as Dataset;
}
export const getVersion = (s: Space, id: string): VersionDoc => ({ ...find(read(s), id), dataset: datasetOf(s, id) });

function add(s: Space, k: Kept, dataset: Dataset, o: { name: string; note: string; kind: "base" | "scenario"; parent: string | null; action: string; detail?: string }): VersionMeta {
  if (k.versions.length >= MOST_VERSIONS) throw new Refused(`No more than ${MOST_VERSIONS} versions are kept. Discard scenarios you no longer need to make room.`, 409);
  const at = now(), id = `V${String(k.seq + 1).padStart(4, "0")}`;
  const meta: VersionMeta = {
    id, name: o.name.trim().slice(0, 120) || (o.kind === "base" ? "Base plan" : "Scenario"), kind: o.kind, parent_id: o.parent, status: "active",
    note: o.note.trim().slice(0, 1000), created_at: at, updated_at: at, planning_start: dataset.settings.planning_start,
    company: dataset.settings.company_name ?? "", ...measured(dataset),
  };
  write(s, dataKey(s, id), zlib.gzipSync(JSON.stringify(dataset)));
  k.seq += 1;
  k.versions.push({ meta, log: [{ at, action: o.action, detail: o.detail ?? `by ${s.who}` }] });
  return meta;
}
const measured = (ds: Dataset) => ({ sha256: sha256Of(ds), size: Buffer.byteLength(JSON.stringify(ds)) });

/** Room for new ones: the oldest discarded scenarios without children go first. */
function makeRoom(s: Space, k: Kept, wanted = 1) {
  while (k.versions.length + wanted > MOST_VERSIONS) {
    const used = new Set([...k.versions.map((v) => v.meta.parent_id), ...k.cycles.flatMap((c) => c.steps.map((x) => x.version_id))]);
    const i = k.versions.findIndex((v) => v.meta.status === "discarded" && !used.has(v.meta.id));
    if (i < 0) return;
    files.remove(dataKey(s, k.versions[i].meta.id));
    k.versions.splice(i, 1);
  }
}

export function saveBase(s: Space, dataset: Dataset, name: string, note = ""): VersionMeta {
  mayWrite(s);
  const k = read(s);
  makeRoom(s, k);
  const meta = add(s, k, dataset, { name, note, kind: "base", parent: null, action: "created" });
  keep(s, k);
  return meta;
}

export function branch(s: Space, parent: string, name: string, note = "", dataset?: Dataset): VersionMeta {
  mayWrite(s);
  const k = read(s), from = find(k, parent);
  if (from.meta.status === "discarded") throw new Refused(`${from.meta.name} was discarded, so nothing can start from it.`, 409);
  makeRoom(s, k);
  const meta = add(s, k, dataset ?? datasetOf(s, parent), { name, note, kind: "scenario", parent, action: "branched", detail: `from ${parent} by ${s.who}` });
  keep(s, k);
  return meta;
}

/** The version as the person saw it (`sha` is what they opened): one somebody changed since is not overwritten. */
function seen(k: Kept, id: string, sha: string | null) {
  const v = find(k, id);
  if (!sha) throw new Refused("Say which state of the scenario this is about.", 428);
  if (v.meta.sha256 !== sha) throw new Refused("The scenario changed since you opened it. Open it again and review it.", 412);
  return v;
}
const openScenario = (v: Kept["versions"][number]) => {
  if (v.meta.kind !== "scenario") throw new Refused(`${v.meta.name} is a base plan, which never changes. Start a scenario from it.`, 409);
  if (v.meta.status !== "active") throw new Refused(`${v.meta.name} is already ${v.meta.status}.`, 409);
};

export function updateScenario(s: Space, id: string, dataset: Dataset, sha: string | null): VersionMeta {
  mayWrite(s);
  const k = read(s), v = seen(k, id, sha);
  openScenario(v);
  write(s, dataKey(s, id), zlib.gzipSync(JSON.stringify(dataset)));
  Object.assign(v.meta, measured(dataset), { updated_at: now(), planning_start: dataset.settings.planning_start, company: dataset.settings.company_name ?? "" });
  v.log.unshift({ at: v.meta.updated_at, action: "saved", detail: `by ${s.who}` });
  keep(s, k);
  return v.meta;
}

export function discard(s: Space, id: string, sha: string | null): VersionMeta {
  mayWrite(s);
  const k = read(s), v = seen(k, id, sha);
  openScenario(v);
  mark(v, "discarded", `by ${s.who}`);
  keep(s, k);
  return v.meta;
}
function mark(v: Kept["versions"][number], status: string, detail: string) {
  const at = now();
  Object.assign(v.meta, { status, updated_at: at });
  v.log.unshift({ at, action: status, detail });
}

/** The scenario becomes the base plan: a new version, and the base it started from is superseded. */
export function promote(s: Space, id: string, sha: string | null): VersionMeta {
  mayWrite(s);
  const k = read(s), v = seen(k, id, sha);
  openScenario(v);
  const root = rootOf(k, id);
  if (root.meta.status !== "active") throw new Refused(`The base plan this scenario started from is ${root.meta.status}. Start a scenario from the current base plan.`, 409);
  makeRoom(s, k);
  const meta = add(s, k, datasetOf(s, id), { name: v.meta.name, note: `Promoted from ${v.meta.id}`, kind: "base", parent: id, action: "promoted", detail: `from ${id} by ${s.who}` });
  mark(v, "promoted", `became ${meta.id}`);
  mark(root, "superseded", `by ${meta.id}`);
  keep(s, k);
  return meta;
}
function rootOf(k: Kept, id: string) {
  let v = find(k, id);
  while (v.meta.kind === "scenario" && v.meta.parent_id) v = find(k, v.meta.parent_id);
  return v;
}
/** The base plan a scenario started from. */
export const baseOf = (s: Space, id: string): VersionDoc => getVersion(s, rootOf(read(s), id).meta.id);

/** The latest base plan saved, to say how much the plan has moved since. */
export function previousBase(s: Space): { label: string; dataset: Dataset } | undefined {
  const v = read(s).versions.filter((x) => x.meta.kind === "base").at(-1);
  return v && { label: v.meta.name, dataset: datasetOf(s, v.meta.id) };
}

// ---- the monthly S&OP cycle -----------------------------------------------------------------------------------------
const STEPS = [["data", "Data gathering"], ["demand", "Demand review"], ["supply", "Supply review"], ["pre", "Pre-S&OP"], ["exec", "Executive S&OP"]] as const;
const summaryOf = (c: Cycle): CycleSummary => ({ id: c.id, month: c.month, status: c.status, next: c.next, signed: c.steps.filter((x) => x.status === "signed").length });
export const listCycles = (s: Space): CycleSummary[] => read(s).cycles.sort((a, b) => b.month.localeCompare(a.month)).map(summaryOf);

function cycleIn(k: Kept, id: string): Cycle {
  const c = k.cycles.find((x) => x.id === id);
  if (!c) throw new Refused("There is no such S&OP cycle here.", 404);
  return c;
}
function stepIn(c: Cycle, step: string) {
  const at = c.steps.findIndex((x) => x.step === step);
  if (at < 0) throw new Refused(`There is no step "${step}" in an S&OP cycle.`, 404);
  return { at, st: c.steps[at] };
}
export const getCycle = (s: Space, id: string): Cycle => cycleIn(read(s), id);
function settle(c: Cycle) {
  c.next = c.steps.find((x) => x.status !== "signed")?.step ?? null;
  c.status = c.next ? "open" : "closed";
}
const note = (c: Cycle, actor: string, action: string, detail: string) => { c.log.unshift({ at: now(), actor, action, detail }); };

export function newCycle(s: Space, month: string): Cycle {
  mayWrite(s);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Refused("Choose the month as year and month, like 2026-11.", 422);
  const k = read(s);
  if (k.cycles.some((c) => c.month === month)) throw new Refused(`There is already a cycle for ${month}.`, 409);
  const at = now();
  const c: Cycle = {
    id: `C${crypto.randomBytes(5).toString("hex")}`, month, status: "open", created_at: at, created_by: s.who, next: "data", log: [],
    steps: STEPS.map(([step, label]) => ({ step, label, owner: "", status: "open", signed_at: null, signed_by: "", note: "", version_id: null, figures: null })),
  };
  note(c, s.who, "started", `Opened the ${month} S&OP cycle`);
  k.cycles.push(c);
  keep(s, k);
  return c;
}

export function dropCycle(s: Space, id: string): CycleSummary[] {
  mayWrite(s);
  const k = read(s), c = cycleIn(k, id);
  if (!s.owner && c.steps.some((x) => x.status === "signed")) throw new Refused("Steps of this cycle are signed off, so only an owner can delete it.", 403);
  k.cycles = k.cycles.filter((x) => x !== c);
  keep(s, k);
  return listCycles(s);
}

export function setStepOwner(s: Space, id: string, step: string, owner: string): Cycle {
  mayWrite(s);
  const k = read(s), c = cycleIn(k, id), { st } = stepIn(c, step);
  st.owner = owner.trim().slice(0, 120);
  note(c, s.who, "owner", st.owner ? `${st.label} assigned to ${st.owner}` : `${st.label} unassigned`);
  keep(s, k);
  return c;
}

/** Sign a step off: in order, by the person asking, with the company's data at that moment kept as a version. */
export function signStep(s: Space, id: string, step: string, dataset: Dataset, figures: CycleFigures, said: string): Cycle {
  mayWrite(s);
  const k = read(s), c = cycleIn(k, id), { st } = stepIn(c, step);
  if (st.status === "signed") throw new Refused(`${st.label} is already signed off.`, 409);
  if (c.next !== step) throw new Refused(`${c.steps.find((x) => x.step === c.next)!.label} must be signed off before ${st.label}.`, 409);
  if (step === "data" && (figures.blocking ?? 0) > 0) throw new Refused(`Fix ${figures.blocking} blocking data ${figures.blocking === 1 ? "problem" : "problems"} before signing off ${st.label}.`, 409);
  const text = said.trim().slice(0, 2000);
  if ((step === "pre" || step === "exec") && !text) throw new Refused(`Write down what was decided before signing off ${st.label}.`, 422);
  makeRoom(s, k);
  const v = add(s, k, dataset, { name: `S&OP ${c.month} · ${st.label}`, note: text, kind: "base", parent: null, action: "created" });
  Object.assign(st, { status: "signed", signed_at: now(), signed_by: s.who, note: text, version_id: v.id, figures });
  settle(c);
  note(c, s.who, "signed", `${st.label} (version ${v.id})${text ? `: ${text}` : ""}`);
  keep(s, k);
  return c;
}

/** Open a signed step again, and every later one that was signed on top of it. */
export function reopenStep(s: Space, id: string, step: string, why: string): Cycle {
  mayWrite(s);
  const k = read(s), c = cycleIn(k, id), { at, st } = stepIn(c, step);
  if (st.status !== "signed") throw new Refused(`${st.label} is not signed off.`, 409);
  if (!why.trim()) throw new Refused("Say why this step is opened again.", 422);
  const again = c.steps.slice(at).filter((x) => x.status === "signed");
  for (const x of again) Object.assign(x, { status: "open", signed_at: null, signed_by: "" });
  settle(c);
  note(c, s.who, "reopened", `${again.map((x) => x.label).join(", ")}: ${why.trim().slice(0, 500)}`);
  keep(s, k);
  return c;
}

// ---- the control tower's problem list -------------------------------------------------------------------------------
export function towerRecords(s: Space): ItemRecords {
  return new Map((readJson<ItemRecord[]>(`${s.dir}/tower.json`) ?? []).map((r) => [r.id, r]));
}
/** Keep what a run found. Somebody may have changed a problem while it was being worked out: their change stays. */
export function mergeTowerRecords(s: Space, sent: ItemRecords, found: ItemRecords): void {
  const now = towerRecords(s), was = (r: ItemRecord | undefined) => JSON.stringify(r);
  for (const [id, r] of found) if (was(now.get(id)) === was(sent.get(id))) now.set(id, r);
  saveTowerRecords(s, now);
}
/** A person changes a problem on the list: refused before it is changed. */
export const mayChangeItems = (s: Space): void => mayWrite(s);
export function saveTowerRecords(s: Space, records: ItemRecords): void {
  const next = JSON.stringify([...records.values()]);
  if (files.read(`${s.dir}/tower.json`)?.toString("utf-8") !== next) write(s, `${s.dir}/tower.json`, next);
}

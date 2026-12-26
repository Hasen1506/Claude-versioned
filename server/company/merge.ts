/**
 * Merge two people's changes to a company: the working copy (mine) and the latest save (theirs), both made from the
 * same earlier save (base). What one side changed is taken from that side. What both changed differently keeps the
 * latest save's version and is reported with both versions, so the person can choose per record and merge again.
 *
 * Two people taking an order at the same time give it the same next number. A record mine added under a number theirs
 * also added moves to the next free number, and the records mine added that point at it follow.
 */
import { KEYS, SINGLE } from "../../scp/web/src/lib/patch.ts";
import { addPostings, cantBoth, deliveredHistory, orderedOnce, twoOrders, weekOf } from "./mergePostings.ts";
import { flat, labelOf, same, type Doc } from "./rights.ts";
import { runPlan } from "../engine/core.ts";
import { rollForward } from "../engine/execution.ts";
import type { Dataset, PlanResult } from "../types.ts";

type Rec = Record<string, unknown>;
type Side = "mine" | "theirs";
export interface FieldClash { path: string; base: unknown; mine: unknown; theirs: unknown }
export interface Clash {
  id: string; list: string; record: string; mine_removed: boolean; theirs_removed: boolean;
  fields: FieldClash[]; kept: Side; group: string;
}
export interface MergeReport { mine: number; theirs: number; conflicts: string[]; renumbered: string[]; summary: string; clashes: Clash[]; left_out: string[]; also: string[]; cannot: string | null }

const isRec = (x: unknown): x is Rec => x !== null && typeof x === "object" && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

function index(rows: unknown[], fields: string[]): Map<string, unknown> {
  const out = new Map<string, unknown>();
  rows.forEach((r, i) => {
    const parts = isRec(r) ? fields.map((f) => r[f]).filter((v) => v !== null && v !== undefined && v !== "") : [];
    const key = parts.length ? parts.join(" | ") : `#${i + 1}`;
    let k = key;
    for (let n = 2; out.has(k); n++) k = `${key} | ${n}`;
    out.set(k, r);
  });
  return out;
}

function nextFree(old: string, taken: Set<string>): string {
  const m = /^(.*?)(\d+)$/.exec(old);
  if (!m) {
    let n = 2;
    while (taken.has(`${old}-${n}`)) n++;
    return `${old}-${n}`;
  }
  let top = Number(m[2]);
  for (const t of taken) {
    const x = /^(.*?)(\d+)$/.exec(t);
    if (x && x[1] === m[1]) top = Math.max(top, Number(x[2]));
  }
  return m[1] + String(top + 1).padStart(m[2].length, "0");
}

/** Which lists a field may point into, by the field's name. */
const POINTS_AT: Record<string, string[]> = {
  product: ["products"], substitute: ["products"], component: ["products"], location: ["locations"], origin: ["locations"],
  destination: ["locations"], ship_from: ["locations"], ship_to: ["locations"], supplier: ["locations"], customer: ["locations"],
  resource: ["resources"], calendar: ["calendars"], order: ["demand", "sales_orders", "receipts"], source_order: ["receipts", "demand"],
  reference: ["receipts", "demand", "inventory_docs", "returns", "supplier_returns", "challans"], order_ref: ["receipts", "demand"], sales_order: ["demand"], po: ["purchase_orders"], purchase_order: ["purchase_orders"], delivery: ["deliveries"],
  invoice: ["invoices", "supplier_invoices"], movement: ["movements"], movements: ["movements"], booked_after: ["movements"],
};
const REVERSAL = /^(Reversal of )(.+)$/;

/** The new numbers given in a merge: "list\nold" → new; a batch number is its product's own: "batches\nproduct\nold". */
export type NewNumbers = Map<string, string>;
function renumber(base: Doc, mine: Doc, theirs: Doc, report: Pick<MergeReport, "renumbered">, moved: NewNumbers = new Map(), others = false): Doc {
  // orders before their lines, which are numbered after them
  const heads = ["purchase_orders", "sales_orders"].filter((n) => n in mine);
  for (const name of [...heads, ...Object.keys(mine).filter((n) => !heads.includes(n))]) {
    const fields = KEYS[name] ?? ["id"];
    if (SINGLE.includes(name) || !fields.includes("id")) continue;
    // numbers are given within the record's product or place where the list is kept that way
    const within = (r: Rec) => (name === "batches" ? `${String(r.product)}\n` : "");
    const key = (r: Rec) => (name === "batches" ? `${within(r)}${String(r.id)}` : r.id);
    const before = new Set(list(base[name]).filter(isRec).map(key));
    const their = new Map(list(theirs[name]).filter(isRec).map((r) => [key(r), r]));
    const taken = new Set([...list(theirs[name]), ...list(mine[name])].filter(isRec).map((r) => String(r.id)));
    for (const r of list(mine[name]).filter(isRec)) {
      const id = r.id;
      if (typeof id !== "string" || before.has(key(r)) || moved.has(`${name}\n${within(r)}${id}`)) continue;
      // a document's lines are numbered after it: SO-2/10 moves with SO-2, and PO-2-10 with PO-2
      const [root, ...rest] = typeof r.po === "string" && id.startsWith(`${r.po}-`) ? [r.po, id.slice(r.po.length)] : id.split("/");
      const rootMoved = rest.length ? (r.po === root ? moved.get(`purchase_orders\n${root}`) : [...moved].find(([k]) => k.split("\n")[1] === root)?.[1]) : undefined;
      // two postings that read the same are still two postings
      const to = rootMoved ? `${rootMoved}${r.po === root ? "" : "/"}${rest.join("/")}`
        : their.has(key(r)) && (name === "movements" || !same(their.get(key(r)), r) || twoOrders(mine, theirs, name, id, others)) ? nextFree(id, taken) : null;
      if (!to) continue;
      moved.set(`${name}\n${within(r)}${id}`, to);
      taken.add(to);
      if (name !== "movements") report.renumbered.push(`${id} → ${to}`);
    }
  }
  return withNumbers(base, mine, moved);
}

/** What `sent` was merged as, and `mine`, which was made from `sent`, with the same new numbers. */
export function asJoined(base: Doc, sent: Doc, mine: Doc, before: NewNumbers): { base: Doc; mine: Doc; moved: NewNumbers } {
  const joined = withNumbers(base, sent, before), moved: NewNumbers = new Map(), own = renumber(sent, mine, joined, { renumbered: [] }, moved);
  for (const [k, id] of before) moved.set(k, id);
  return { base: joined, mine: withNumbers(base, own, before), moved };
}
/** Numbers that were given one after the other, as one step. */
export function inTurn(first: NewNumbers, second: NewNumbers): NewNumbers {
  return new Map([...second, ...[...first].map(([k, id]): [string, string] => [k, second.get(`${k.slice(0, k.lastIndexOf("\n"))}\n${id}`) ?? id])]);
}

/** `mine` with the new numbers, wherever what was added since `base` names them. */
function withNumbers(base: Doc, mine: Doc, moved: NewNumbers): Doc {
  if (!moved.size) return mine;
  const at = (lists: string[], id: string) => lists.map((t) => moved.get(`${t}\n${id}`)).find(Boolean) ?? id;
  /** `was`: the record as it was before; what it pointed at then, it still points at. */
  const follow = (v: unknown, owner: string, was: unknown, product: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => follow(x, owner, Array.isArray(was) ? was[i] : undefined, product));
    if (!isRec(v)) return v;
    const out: Rec = {}, old = isRec(was) ? was : {}, of = v.product ?? product;
    for (const [k, x] of Object.entries(v)) {
      if (same(x, old[k])) out[k] = x;
      else if (k === "movements" && Array.isArray(x)) { const had = new Set(list(old[k])); out[k] = x.map((id) => (typeof id !== "string" ? follow(id, "", undefined, of) : had.has(id) ? id : at(["movements"], id))); }
      else if (typeof x !== "string") out[k] = follow(x, "", old[k], of);
      else if (k === "id") out[k] = owner === "batches" ? moved.get(`batches\n${String(v.product)}\n${x}`) ?? x : at([owner], x);
      else if (k === "batch") out[k] = moved.get(`batches\n${String(of)}\n${x}`) ?? x;
      else if (k === "note" && owner === "movements" && REVERSAL.test(x)) out[k] = x.replace(REVERSAL, (_, words: string, id: string) => words + at(["movements"], id));
      else out[k] = at(POINTS_AT[k] ?? [], x);
    }
    return out;
  };
  return Object.fromEntries(Object.entries(mine).map(([name, rows]) => {
    if (SINGLE.includes(name) || !Array.isArray(rows)) return [name, rows];
    const fields = KEYS[name] ?? ["id"], before = index(list(base[name]), fields), was = new Map([...index(rows, fields)].map(([k, r]) => [r, before.get(k)]));
    return [name, rows.map((r) => (was.get(r) !== undefined && same(was.get(r), r) ? r : follow(r, name, was.get(r), undefined)))];
  }));
}

/** The three as they stand on one planning day. A new week cuts a forecast to the days left and gives it another date, so
 *  a record one person changed in the old week would not be found again in the new one, and the week counted twice.
 *  Whoever moved the first day is followed, week by week as they closed them; of two who did, the one who went further. */
function onOneDay(docs: { base: Doc; mine: Doc; theirs: Doc }): { base: Doc; mine: Doc; theirs: Doc } {
  const start = (d: Doc) => String((d.settings as Rec | undefined)?.planning_start ?? ""), was = start(docs.base), day = /^\d{4}-\d{2}-\d{2}$/;
  const lead = start(docs.mine) === was ? docs.theirs : start(docs.theirs) === was ? docs.mine : start(docs.mine) > start(docs.theirs) ? docs.mine : docs.theirs, to = start(lead);
  if (![was, to].every((d) => day.test(d)) || Object.values(docs).every((d) => start(d) === was)) return docs;
  const ends = (d: Doc) => list(d.rolled_weeks).filter(isRec).map((w) => String(w.end)).filter((e) => e > was).sort();
  const steps = [...new Set([...ends(lead).filter((e) => e < to), to])], known = new Set(ends(docs.base));
  const taken = (d: Doc) => same([...new Set([...ends(d).filter((e) => e < start(d) && !known.has(e)), start(d)])], steps);
  const move = (d: Doc, on: string) => (start(d) === on ? d : rollForward(d as unknown as Dataset, on).dataset as unknown as Doc);
  const along = (d: Doc) => (d === lead || taken(d) ? d : (to > was ? steps : [to]).reduce(move, to > was ? move(d, was) : d));
  return { base: along(docs.base), mine: along(docs.mine), theirs: along(docs.theirs) };
}
/** Read from the sales each time it is shown (`engine/accuracy.ts`), so there is nothing here to ask a person about. */
const READ_ANEW: Record<string, string[]> = { accuracy: ["actual"], rolled_weeks: ["waiting"] };

/** `who` saved first; the reasons name them. `others`: nothing that was saved since the base is by the person merging. */
export function merge(asBase: Doc, asMine: Doc, asTheirs: Doc, choose: Record<string, Side> = {}, preferMine = false, who = "Somebody else", others = false): Merged {
  const join = (again?: Set<unknown>) => joinDocs(asBase, asMine, asTheirs, choose, preferMine, who, others, again), all = join();
  if (!all.apart.length || all.report.cannot) return all;
  // both ordered the same goods, for days that differ: is the second order wanted beside the first?
  const without = join(new Set(all.apart.map((r) => r.id)));
  let plan: PlanResult;
  try { plan = runPlan(without.merged as unknown as Dataset); } catch { return all; }
  if (!plan.ok) return all;
  const week = weekOf(asTheirs);
  const extra = all.apart.filter((r) => plan.orders.filter((o) => o.kind === ({ purchase: "buy", production: "make", transfer: "transfer" } as Rec)[String(r.kind)] && o.product === r.product && o.location === r.location && week(o.due_date) <= week(r.planned_due ?? r.due_date))
    .reduce((t, o) => t + o.qty, 0) <= Number(r.ordered_qty ?? r.qty) / 2);
  return extra.length === all.apart.length ? without : extra.length ? join(new Set(extra.map((r) => r.id))) : all;
}

interface Merged { merged: Doc; report: MergeReport; moved: NewNumbers }
function joinDocs(asBase: Doc, asMine: Doc, asTheirs: Doc, choose: Record<string, Side>, preferMine: boolean, who: string, others: boolean, again?: Set<unknown>): Merged & { apart: Rec[] } {
  const moved: NewNumbers = new Map();
  const report: MergeReport = { mine: 0, theirs: 0, conflicts: [], renumbered: [], summary: "", clashes: [], left_out: [], also: [], cannot: null };
  const { base, mine: mineAsMade, theirs } = onOneDay({ base: asBase, mine: asMine, theirs: asTheirs });
  const once = orderedOnce(base, mineAsMade, theirs, others, again);
  report.left_out = once.left;
  report.also = once.also;
  const mine = renumber(base, once.mine, theirs, report, moved, others);
  report.cannot = cantBoth(base, mine, theirs, who);
  const stock = addPostings(base, mine, theirs);

  const clash = (id: string, name: string, record: string, b: unknown, m: unknown, t: unknown, byDefault: Side = "theirs") => {
    const kept = preferMine ? "mine" : choose[id] ?? byDefault;
    const side = (v: unknown) => (isRec(v) ? flat(v) : v === undefined ? {} : { "": v });
    const fb = side(b), fm = side(m), ft = side(t);
    const rec = [m, t, b].find(isRec) ?? {};
    const paths = [...new Set([...Object.keys(fm), ...Object.keys(ft)])].filter((p) => !same(fm[p], ft[p])).sort();
    report.clashes.push({
      id, list: labelOf(name), record, mine_removed: m === undefined, theirs_removed: t === undefined, kept,
      group: rec.order ? String(rec.order) : name === "demand" && rec.id ? String(rec.id) : id,
      fields: paths.slice(0, 40).map((p) => ({ path: p, base: fb[p] ?? null, mine: fm[p] ?? null, theirs: ft[p] ?? null })),
    });
    report.conflicts.push(id);
    return kept === "mine" ? m : t;
  };
  const pick = (id: string, name: string, record: string, b: unknown, m: unknown, t: unknown): unknown => {
    if (same(m, t)) return t;
    if (same(m, b)) { report.theirs++; return t; }
    if (same(t, b)) { report.mine++; return m; }
    // both changed the record: fields only one side changed are taken from that side, the rest is a clash
    if (isRec(b) && isRec(m) && isRec(t)) {
      const joined: Rec = {};
      const both: string[] = [];
      for (const k of new Set([...Object.keys(t), ...Object.keys(m), ...Object.keys(b)])) {
        const v = same(m[k], b[k]) || READ_ANEW[name]?.includes(k) ? t[k] : m[k];
        if (!same(m[k], b[k]) && !same(t[k], b[k]) && !same(m[k], t[k]) && !READ_ANEW[name]?.includes(k)) both.push(k);
        if (v !== undefined) joined[k] = v;
      }
      if (!both.length) { report.mine++; report.theirs++; return joined; }
      const kept = clash(id, name, record, b, m, t) as Rec;
      for (const k of both) { if (kept[k] === undefined) delete joined[k]; else joined[k] = kept[k]; }
      return joined;
    }
    return clash(id, name, record, b, m, t, m === undefined ? "theirs" : t === undefined ? "mine" : "theirs");
  };

  const merged: Doc = {};
  for (const name of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const [b, m, t] = [base[name], mine[name], theirs[name]];
    const present = [b, m, t].filter((x) => x !== undefined && x !== null);
    if (present.every(Array.isArray) && !SINGLE.includes(name)) {
      const fields = KEYS[name] ?? ["id"];
      const typed = (x: unknown) => (name === "history" ? list(x).filter((r) => !(isRec(r) && r.from_journal)) : list(x));
      const ib = index(typed(b), fields), im = index(typed(m), fields), it = index(typed(t), fields);
      merged[name] = [...new Set([...it.keys(), ...im.keys()])].map((k) => {
        const bb = ib.get(k);
        let mm = im.get(k), tt = it.get(k);
        if (name === "location_products" && isRec(mm) && isRec(tt)) [mm, tt] = stock.together(isRec(bb) ? bb : undefined, mm, tt);
        return pick(`${name} ${k}`, name, k, bb, mm, tt);
      }).filter((r) => r !== undefined);
      if (name === "history") (merged[name] as unknown[]).push(...deliveredHistory(base, mine, theirs));
      continue;
    }
    if (present.every(isRec)) {
      const [bb, mm, tt] = [b, m, t].map((x) => (x ?? {}) as Rec);
      const out: Rec = {};
      for (const k of new Set([...Object.keys(tt), ...Object.keys(mm)])) {
        const v = pick(`${name}.${k}`, name, k, bb[k], mm[k], tt[k]);
        if (v !== undefined) out[k] = v;
      }
      merged[name] = out;
      continue;
    }
    const v = pick(name, name, "", b, m, t);
    if (v !== undefined) merged[name] = v;
  }

  report.cannot ??= stock.short(merged, who);

  const yours = report.clashes.filter((c) => c.kept === "mine").length, n = report.clashes.length;
  const kept = [report.mine && `${report.mine} of your changes`, report.theirs && `${report.theirs} of theirs`].filter(Boolean);
  report.summary = [
    kept.length ? `kept ${kept.join(" and ")}` : "nothing to merge",
    n && `${n} changed on both sides (${!yours ? "theirs kept" : yours === n ? "yours kept" : `yours kept for ${yours}, theirs for ${n - yours}`})`,
    report.left_out.length && `ordered already and left out of yours: ${report.left_out.join("; ")}`,
    report.also.length && `both ordered, so check that you need both: ${report.also.join("; ")}`,
    report.renumbered.length && `renumbered ${report.renumbered.join(", ")}`,
  ].filter(Boolean).join("; ");
  return { merged, report, moved, apart: once.moved };
}

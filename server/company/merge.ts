/**
 * Merge two people's changes to a company: the working copy (mine) and the latest save (theirs), both made from the
 * same earlier save (base). What one side changed is taken from that side. What both changed differently keeps the
 * latest save's version and is reported with both versions, so the person can choose per record and merge again.
 *
 * Two people taking an order at the same time give it the same next number. A record mine added under a number theirs
 * also added moves to the next free number, and the records mine added that point at it follow.
 */
import { KEYS, SINGLE } from "../../scp/web/src/lib/patch.ts";
import { flat, labelOf, same, type Doc } from "./rights.ts";

type Rec = Record<string, unknown>;
type Side = "mine" | "theirs";
export interface FieldClash { path: string; base: unknown; mine: unknown; theirs: unknown }
export interface Clash {
  id: string; list: string; record: string; mine_removed: boolean; theirs_removed: boolean;
  fields: FieldClash[]; kept: Side; group: string;
}
export interface MergeReport { mine: number; theirs: number; conflicts: string[]; renumbered: string[]; summary: string; clashes: Clash[] }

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
  reference: ["receipts", "demand"], po: ["purchase_orders"], purchase_order: ["purchase_orders"], delivery: ["deliveries"],
  invoice: ["invoices", "supplier_invoices"],
};

function renumber(base: Doc, mine: Doc, theirs: Doc, report: MergeReport): Doc {
  const moved = new Map<string, string>();   // "list\nold" → new
  for (const name of Object.keys(mine)) {
    if (SINGLE.includes(name) || !(KEYS[name] ?? ["id"]).includes("id")) continue;
    const before = new Set(list(base[name]).filter(isRec).map((r) => r.id));
    const their = new Map(list(theirs[name]).filter(isRec).map((r) => [r.id, r]));
    const taken = new Set([...their.keys(), ...list(mine[name]).filter(isRec).map((r) => r.id)].map(String));
    for (const r of list(mine[name]).filter(isRec)) {
      const id = r.id;
      if (typeof id !== "string" || before.has(id) || moved.has(`${name}\n${id}`)) continue;
      // a document's lines are numbered after it: SO-2/10 moves with SO-2
      const [root, ...rest] = id.split("/");
      const rootMoved = rest.length ? [...moved].find(([k]) => k.split("\n")[1] === root)?.[1] : undefined;
      const to = rootMoved ? `${rootMoved}/${rest.join("/")}`
        : their.has(id) && !same(their.get(id), r) ? nextFree(id, taken) : null;
      if (!to) continue;
      moved.set(`${name}\n${id}`, to);
      taken.add(to);
      report.renumbered.push(`${id} → ${to}`);
    }
  }
  if (!moved.size) return mine;
  const follow = (v: unknown, owner: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => follow(x, owner));
    if (!isRec(v)) return v;
    const out: Rec = {};
    for (const [k, x] of Object.entries(v)) {
      const targets = k === "id" ? [owner] : POINTS_AT[k] ?? [];
      out[k] = typeof x === "string" ? targets.map((t) => moved.get(`${t}\n${x}`)).find(Boolean) ?? x : follow(x, "");
    }
    return out;
  };
  const added = (name: string) => {
    const before = index(list(base[name]), KEYS[name] ?? ["id"]);
    return new Set([...index(list(mine[name]), KEYS[name] ?? ["id"])].filter(([k]) => !before.has(k)).map(([, r]) => r));
  };
  return Object.fromEntries(Object.entries(mine).map(([name, rows]) => {
    if (SINGLE.includes(name) || !Array.isArray(rows)) return [name, rows];
    const fresh = added(name);   // a record both already had points at what it always did
    return [name, rows.map((r) => (fresh.has(r) ? follow(r, name) : r))];
  }));
}

export function merge(base: Doc, mineAsMade: Doc, theirs: Doc, choose: Record<string, Side> = {}, preferMine = false): { merged: Doc; report: MergeReport } {
  const report: MergeReport = { mine: 0, theirs: 0, conflicts: [], renumbered: [], summary: "", clashes: [] };
  const mine = renumber(base, mineAsMade, theirs, report);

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
        const v = same(m[k], b[k]) ? t[k] : m[k];
        if (!same(m[k], b[k]) && !same(t[k], b[k]) && !same(m[k], t[k])) both.push(k);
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
      const ib = index(list(b), fields), im = index(list(m), fields), it = index(list(t), fields);
      merged[name] = [...new Set([...it.keys(), ...im.keys()])]
        .map((k) => pick(`${name} ${k}`, name, k, ib.get(k), im.get(k), it.get(k))).filter((r) => r !== undefined);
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

  const yours = report.clashes.filter((c) => c.kept === "mine").length, n = report.clashes.length;
  const kept = [report.mine && `${report.mine} of your changes`, report.theirs && `${report.theirs} of theirs`].filter(Boolean);
  report.summary = [
    kept.length ? `kept ${kept.join(" and ")}` : "nothing to merge",
    n && `${n} changed on both sides (${!yours ? "theirs kept" : yours === n ? "yours kept" : `yours kept for ${yours}, theirs for ${n - yours}`})`,
    report.renumbered.length && `renumbered ${report.renumbered.join(", ")}`,
  ].filter(Boolean).join("; ");
  return { merged, report };
}

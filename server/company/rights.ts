/**
 * Who may change what. A planner may be limited to places and product groups; master data may need a second person's
 * approval; and every field a save changed is written down with its old and new value.
 */
import { KEYS, SINGLE } from "../../scp/web/src/lib/patch.ts";

export type Doc = Record<string, unknown>;
type Rec = Record<string, unknown>;

/** What approval covers. Orders, movements and forecasts are saved straight away. */
export const MASTER = new Set(["calendars", "locations", "products", "customer_prices", "variant_options", "location_products", "resources",
  "production_sources", "purchasing_sources", "lanes", "vendors", "customers", "payment_terms", "contracts", "changeovers",
  "entities", "transfer_prices", ...SINGLE]);
/** Working state kept beside master data: moving the plan on a week changes it, and stock changes with every movement. */
const WORKING: Record<string, string[]> = { settings: ["planning_start"], forecasting: ["released_inputs"], location_products: ["on_hand"] };
const PLACE_FIELDS = ["location", "origin", "destination", "ship_from", "ship_to", "supplier", "customer", "withdraw_from", "like_location"];
/** Derived from the movements, which are written down themselves. */
const NOT_WRITTEN_DOWN = new Set(["history", "accuracy", "rolled_weeks"]);

const isRec = (x: unknown): x is Rec => x !== null && typeof x === "object" && !Array.isArray(x);
const text = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(text).join(",")}]`;
  const o = v as Rec;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${text(o[k])}`).join(",")}}`;
};
/** Equal but for the order of their fields; a missing field and an undefined one are the same. */
export const same = (a: unknown, b: unknown) => a === b || text(a) === text(b);

/** A list's records by key; records that cannot be told apart are keyed by position. */
export function byKey(rows: unknown, name: string): Map<string, Rec> {
  const out = new Map<string, Rec>();
  if (!Array.isArray(rows)) return out;
  const fields = KEYS[name] ?? ["id"];
  rows.forEach((r, i) => {
    if (!isRec(r)) return;
    const parts = fields.map((f) => r[f] ?? null);
    const key = parts.every((p) => p === null) ? "" : parts.filter((p) => p !== null).join(" ");
    out.set(!key || out.has(key) ? `#${i + 1}` : key, r);
  });
  return out;
}

export interface RecordChange { list: string; key: string; before: unknown; after: unknown }

/** Every record added, removed or changed. A settings block counts as one record with no key. */
export function changedRecords(before: Doc, after: Doc): RecordChange[] {
  const out: RecordChange[] = [];
  for (const list of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[list], b = after[list];
    if (a === b) continue;
    if (SINGLE.includes(list) || !(Array.isArray(a) || Array.isArray(b))) {
      if (!same(a, b)) out.push({ list, key: "", before: a, after: b });
      continue;
    }
    const ra = byKey(a, list), rb = byKey(b, list);
    for (const key of new Set([...ra.keys(), ...rb.keys()])) {
      if (!same(ra.get(key), rb.get(key))) out.push({ list, key, before: ra.get(key), after: rb.get(key) });
    }
  }
  return out;
}

const LABELS: Record<string, string> = {
  location_products: "products at places", production_sources: "ways to make", purchasing_sources: "ways to buy", lanes: "routes",
  resources: "machines", demand: "demand", receipts: "open orders", purchase_orders: "purchase orders", settings: "company settings",
};
export const labelOf = (list: string) => LABELS[list] ?? list.replace(/_/g, " ");
const naming = (c: { list: string; key: string }) => labelOf(c.list) + (c.key ? ` ${c.key}` : "");

export interface ListChange { list: string; added: number; removed: number; changed: number; names: string[] }

/** What a save changed, in plain words and per list. */
export function summarise(changes: RecordChange[]): { summary: string; lists: ListChange[] } {
  const lists = new Map<string, ListChange>();
  for (const c of changes) {
    const row = lists.get(c.list) ?? { list: labelOf(c.list), added: 0, removed: 0, changed: 0, names: [] };
    const kind = c.before === undefined ? "added" : c.after === undefined ? "removed" : "changed";
    row[kind]++;
    if (c.key && row.names.length < 8) row.names.push(`${{ added: "+", removed: "−", changed: "~" }[kind]} ${c.key}`);
    lists.set(c.list, row);
  }
  const summary = [...lists.entries()].map(([name, r]) => SINGLE.includes(name) ? `${r.list} changed`
    : `${r.list}: ${(["added", "removed", "changed"] as const).filter((k) => r[k]).map((k) => `${r[k]} ${k}`).join(", ")}`).join("; ");
  return { summary, lists: [...lists.values()] };
}

function flat(v: unknown, path = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (isRec(v)) for (const [k, x] of Object.entries(v)) flat(x, path ? `${path}.${k}` : k, out);
  else if (Array.isArray(v) && v.some(isRec)) v.forEach((x, i) => flat(x, `${path}[${i}]`, out));
  else out[path] = v;
  return out;
}
export { flat };

export interface FieldChange { list: string; record: string; field: string; old: unknown; new: unknown }
const MOST_FIELDS = 5000;   // a week's roll can change thousands of derived rows; the revision itself has them all

export function fieldChanges(changes: RecordChange[]): FieldChange[] {
  const out: FieldChange[] = [];
  for (const c of changes) {
    if (NOT_WRITTEN_DOWN.has(c.list)) continue;
    const list = labelOf(c.list), record = c.key;
    if (c.before === undefined || c.after === undefined) {
      out.push({ list, record, field: "", old: c.before ?? null, new: c.after ?? null });
      continue;
    }
    const a = flat(c.before), b = flat(c.after);
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!same(a[field], b[field])) out.push({ list, record, field, old: a[field] ?? null, new: b[field] ?? null });
    }
    if (out.length >= MOST_FIELDS) {
      return [...out.slice(0, MOST_FIELDS), { list: "", record: "", field: "", old: null, new: `more than ${MOST_FIELDS} fields changed: open the revision to see them all` }];
    }
  }
  return out;
}

const rows = (doc: Doc, name: string) => (Array.isArray(doc[name]) ? doc[name] : []).filter(isRec) as Rec[];

/** The places themselves, and the customers and suppliers they ship to or buy from. Read from the company as saved,
 *  never from the copy being saved, so a save cannot widen its own limits. */
function placesReached(doc: Doc, places: string[], kind: Map<unknown, unknown>): Set<unknown> {
  const out = new Set<unknown>(places);
  const outside = (id: unknown) => kind.get(id) === "customer" || kind.get(id) === "supplier";
  for (const l of rows(doc, "lanes")) {
    if (places.includes(l.origin as string) && outside(l.destination)) out.add(l.destination);
    if (places.includes(l.destination as string) && outside(l.origin)) out.add(l.origin);
  }
  for (const s of rows(doc, "purchasing_sources")) {
    if (places.includes(s.location as string) && kind.get(s.supplier) === "supplier") out.add(s.supplier);
  }
  return out;
}

function productsOf(r: Rec): unknown[] {
  const out: unknown[] = [];
  for (const k of ["product", "substitute", "follow_up"]) {
    if (typeof r[k] === "string" && r[k]) out.push(r[k]);
  }
  if (Array.isArray(r.products)) out.push(...r.products);
  for (const k of ["lines", "items", "components", "co_products"]) {
    if (Array.isArray(r[k])) for (const x of r[k]) if (isRec(x) && x.product) out.push(x.product);
  }
  return out;
}

/** Only fields kept as working state differ. */
export function onlyWorking(c: RecordChange): boolean {
  const free = WORKING[c.list];
  if (!free || !isRec(c.before) || !isRec(c.after)) return false;
  const strip = (r: Rec) => Object.fromEntries(Object.entries(r).filter(([k]) => !free.includes(k)));
  return same(strip(c.before), strip(c.after));
}

/** The changes a planner limited to these places and product groups may not make, named. */
export function outOfScope(before: Doc, after: Doc, changes: RecordChange[], places: string[], families: string[]): string[] {
  if (!places.length && !families.length) return [];
  const kind = new Map<unknown, unknown>(rows(before, "locations").map((l) => [l.id, l.type]));
  const allowed = placesReached(before, places, kind);
  // a customer or supplier this save adds may be linked to an allowed place in the same save
  const added = new Map(rows(after, "locations").filter((l) => !kind.has(l.id)).map((l) => [l.id, l.type]));
  for (const id of placesReached(after, places, added)) if (added.has(id)) allowed.add(id);
  const familyOf = (doc: Doc) => new Map(rows(doc, "products").map((p) => [p.id, p.family || ""]));
  const families_ = { before: familyOf(before), after: familyOf(after) };
  const fits = (c: RecordChange, side: "before" | "after") => {
    const r = c[side];
    if (r === undefined) return true;
    if (!isRec(r) || SINGLE.includes(c.list)) return false;
    if (places.length) {
      const at: unknown[] = c.list === "locations" ? [r.id]
        : c.list === "inventory_docs" ? rows(r, "items").map((x) => x.location)
        : PLACE_FIELDS.map((f) => r[f]).filter((x) => typeof x === "string" && x.length > 0);
      if (c.list !== "locations" && c.list !== "inventory_docs") {
        for (const f of ["locations", "customers"]) {
          if (Array.isArray(r[f])) for (const x of r[f]) if (typeof x === "string" && x.length > 0) at.push(x);
        }
      }
      const ok = at.length > 0 && at.every((x) => allowed.has(x));
      if (!ok) return false;
      // a decoy "way to buy" from a plant outside the limits
      if (side === "after" && typeof r.supplier === "string" && !allowed.has(r.supplier) && kind.get(r.supplier) !== "supplier") return false;
    }
    if (families.length) {
      const products = c.list === "products"
        ? [r.id, ...(typeof r.follow_up === "string" && r.follow_up ? [r.follow_up] : [])]
        : productsOf(r);
      if (!products.length || products.some((p) => !families.includes((families_[side].get(p) ?? "") as string))) return false;
    }
    return true;
  };
  return changes.filter((c) => !(SINGLE.includes(c.list) && onlyWorking(c)) && !(fits(c, "before") && fits(c, "after"))).map(naming);
}

/** A master-data change waiting for approval: only the records it touches, before and after. */
export type Held = RecordChange[];

/** `after` with its master-data changes taken out, and those changes on their own. */
export function splitMaster(before: Doc, after: Doc, changes: RecordChange[]): { applied: Doc; held: Held } {
  const held = changes.filter((c) => MASTER.has(c.list) && !onlyWorking(c));
  // what is held is undone in `after`, record by record, keeping the working fields the save set
  const undo = held.map((c) => ({ ...c, before: c.after, after: keepWorking(c) }));
  return { applied: applyChanges(after, undo), held };
}

function keepWorking(c: RecordChange): unknown {
  const free = WORKING[c.list];
  if (!free || !isRec(c.before) || !isRec(c.after)) return c.before;
  const now = c.after;
  return { ...c.before, ...Object.fromEntries(free.filter((k) => now[k] !== undefined).map((k) => [k, now[k]])) };
}

/** `doc` with these record changes made. Assumes each record is as the change found it (see `staleIn`). */
function applyChanges(doc: Doc, changes: RecordChange[]): Doc {
  const out: Doc = { ...doc };
  for (const list of new Set(changes.map((c) => c.list))) {
    const mine = changes.filter((c) => c.list === list);
    if (mine.some((c) => c.key === "")) {
      if (mine[0].after === undefined) delete out[list];
      else out[list] = mine[0].after;
      continue;
    }
    const found = byKey(out[list], list);
    const next = new Map<unknown, unknown>(mine.filter((c) => c.before !== undefined).map((c) => [found.get(c.key), c.after]));
    const kept = (Array.isArray(out[list]) ? out[list] as unknown[] : [])
      .map((r) => (next.has(r) ? next.get(r) : r)).filter((r) => r !== undefined);
    out[list] = [...kept, ...mine.filter((c) => c.before === undefined).map((c) => c.after)];
  }
  return out;
}

/** The current company with a held change made, field by field for settings and for fields kept as working state;
 *  `stale` names what somebody changed since it was asked for. */
export function applyHeld(current: Doc, held: Held): { doc: Doc; stale: string[] } {
  const stale: string[] = [];
  const fitted = held.map((c): RecordChange => {
    const now = c.key === "" ? current[c.list] : byKey(current[c.list], c.list).get(c.key);
    if (!isRec(c.before) || !isRec(c.after) || !isRec(now)) {
      if (!same(now, c.before)) stale.push(naming(c));
      return { ...c, before: now };
    }
    const merged: Rec = { ...now };
    for (const k of new Set([...Object.keys(c.before), ...Object.keys(c.after)])) {
      if (same(c.before[k], c.after[k]) || WORKING[c.list]?.includes(k)) continue;
      if (!same(now[k], c.before[k]) && !same(now[k], c.after[k])) stale.push(`${naming(c)} (${k})`);
      if (c.after[k] === undefined) delete merged[k];
      else merged[k] = c.after[k];
    }
    return { ...c, before: now, after: merged };
  });
  return { doc: applyChanges(current, fitted), stale };
}

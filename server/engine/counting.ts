/** Counting stock: a quick count of a few products, count sheets that hold postings until they are posted, and the
 *  cycle-count schedule, which says what is due by how much value a product moves. */
import type { Dataset, S } from "../types.ts";
import { addDays, computePlanBundle, diffDays } from "./core.ts";
import { reversedMoves } from "./execution.ts";
import { attachQmLotInPlace } from "./quality.ts";
import { count as n_, nameOf, numbered } from "./say.ts";
import { notAhead, lotsAt, notCounted, pieceFields, PostingRefused, putIn, r3, record, receivedBatch, takeOut, type Kind, type Piece } from "./stocklots.ts";
import { unitValues } from "./unitvalue.ts";

type Sheet = S["InventoryDoc"];
type Item = S["CountItem"];
type Entry = { location: string; product: string; qty: number | null; batch?: string | null; stock_type?: Kind | null };
interface Done { message: string; doc: string | null; movements: string[] }
const EPS = 1e-6;
const KINDS: Kind[] = ["unrestricted", "blocked", "quality"];
const sum = (xs: { qty: number }[]) => r3(xs.reduce((t, x) => t + x.qty, 0));
const sheetsOf = (ds: Dataset) => (ds.inventory_docs ??= []);
const nextSheet = (ds: Dataset) => numbered(sheetsOf(ds).map((d) => d.id), "PI");
const isOpen = (d: Sheet) => (d.status ?? "open") === "open";
const same = (i: Item, e: Entry) => i.location === e.location && i.product === e.product && (i.batch ?? null) === (e.batch || null) && (i.stock_type ?? "unrestricted") === (e.stock_type ?? "unrestricted");
const amount = (e: Entry): number => {
  const q = Number(e.qty);
  if (e.qty === null || !Number.isFinite(q) || q < 0) throw new PostingRefused(`A count of ${e.product} is 0 or more. Nothing was posted.`);
  return r3(q);
};

/** Brings the books to what was counted: a movement for each batch that differs. */
function adjust(ds: Dataset, at: { location: string; product: string; date: string; note: string; doc: string | null }, diff: number, kinds: Kind[], batch?: string | null): string[] {
  const line = { type: "adjustment" as const, date: at.date, location: at.location, product: at.product, note: at.note, doc: at.doc }, put = (p: Piece) => record(ds, { ...line, qty: p.qty, ...pieceFields(p) });
  if (diff < 0) return takeOut(ds, at.location, at.product, -diff, { from: kinds, batch, strictBatch: batch === null, expired: true, counting: true, on: at.date }).map((p) => put({ ...p, qty: -p.qty }));
  const p: Piece = { batch: batch ? receivedBatch(ds, at.product, at.date, { batch }) : null, stock_type: kinds[0], qty: diff };
  putIn(ds, at.location, at.product, diff, p.stock_type, true);
  if (p.stock_type === "quality") attachQmLotInPlace(ds, { location: at.location, product: at.product, qty: diff, batch: p.batch ?? undefined, origin: "stock_audit", date: at.date, note: at.note });
  return [put(p)];
}

/** A few products counted and posted at once. The count is kept too when it found what the books said: that is a count. */
export function countStock(ds: Dataset, entries: Entry[], o: { date: string; by: string | null; sheet: boolean; note: string }): Done {
  const counted = entries.filter((e) => e.qty !== null && e.qty !== undefined);
  if (!counted.length) throw new PostingRefused("Enter what was counted: a place, a product and how many are there.");
  notAhead(ds, o.date);
  const doc = o.sheet ? nextSheet(ds) : null, movements: string[] = [], items: Item[] = [];
  let off = 0;
  for (const e of counted) {
    if (!(ds.location_products ?? []).some((x) => x.location === e.location && x.product === e.product) && !((ds.locations ?? []).some((l) => l.id === e.location) && (ds.products ?? []).some((p) => p.id === e.product))) throw new PostingRefused(`There is no ${e.product || "product"} at ${e.location || "that place"}. Nothing was posted.`);
    notCounted(ds, e.location, e.product);
    const qty = amount(e), exact = !!e.batch || !!e.stock_type, kinds: Kind[] = exact ? [e.stock_type ?? "unrestricted"] : KINDS;
    const book = sum(lotsAt(ds, e.location, e.product, o.date).filter((l) => kinds.includes(l.stock_type) && (!e.batch || l.batch === e.batch))), diff = r3(qty - book);
    items.push({ location: e.location, product: e.product, batch: e.batch || null, stock_type: kinds[0], book_qty: book, counted: qty, counted_by: o.by });
    if (Math.abs(diff) <= EPS) continue;
    off += 1;
    movements.push(...adjust(ds, { location: e.location, product: e.product, date: o.date, note: o.note || `Counted ${qty}, the books said ${book}`, doc }, diff, kinds, e.batch || undefined));
  }
  if (doc) sheetsOf(ds).push({ id: doc, date: o.date, status: "posted", block: false, items, note: "Counted and posted at once", posted_doc: movements[0] ?? null, book_basis: "at_count", counted_on: o.date });
  const same = counted.length - off;
  return { movements, doc, message: off ? `${n_(off, "difference")} posted${same ? `, ${same} as booked` : ""}.` : `${counted.length === 1 ? "The count agrees" : `All ${counted.length} counts agree`} with the books: nothing to post.` };
}

interface Request { doc?: string | null; nodes?: { location: string; product: string }[] | null; date?: string | null; block?: boolean; book_basis?: "frozen" | "at_count"; counts?: S["CountInput"][] | null; counted_by?: string | null;
  uncounted_zero?: boolean; review_reason?: string; classes?: string[] | null; location?: string | null; note?: string }

const booked = (ds: Dataset, location: string, product: string, on: string): Item[] => {
  const lots = lotsAt(ds, location, product, on);
  return (lots.length ? lots : [{ batch: null, stock_type: "unrestricted" as Kind, qty: 0 }]).map((l) => ({ location, product, batch: l.batch, stock_type: l.stock_type, book_qty: l.qty, counted: null, counted_by: null }));
};

function openSheet(ds: Dataset, nodes: { location: string; product: string }[], o: { date: string; block: boolean; basis: "frozen" | "at_count"; note: string }): Sheet {
  if (!nodes.length) throw new PostingRefused("Choose what is to be counted.");
  const busy = new Map(sheetsOf(ds).filter(isOpen).flatMap((d) => (d.items ?? []).map((i) => [`${i.location}|${i.product}`, d.id] as const)));
  for (const x of nodes) {
    if (!(ds.location_products ?? []).some((lp) => lp.location === x.location && lp.product === x.product)) throw new PostingRefused(`${x.product} is not kept at ${x.location}.`);
    const on = busy.get(`${x.location}|${x.product}`);
    if (on) throw new PostingRefused(`${x.product} at ${x.location} is on ${on} already. Finish or cancel that count first.`);
  }
  const d: Sheet = { id: nextSheet(ds), date: o.date, status: "open", block: o.block, items: nodes.flatMap((x) => booked(ds, x.location, x.product, o.date)), note: o.note, posted_doc: null, book_basis: o.basis, counted_on: null };
  sheetsOf(ds).push(d);
  return d;
}

/** The steps of a count sheet: open it, take the book stock, enter what was counted, post the differences, cancel it. */
export function countDocument(ds: Dataset, action: string, q: Request, day: string): Done {
  if (action === "count_doc") {
    const d = openSheet(ds, q.nodes ?? [], { date: day, block: q.block !== false, basis: q.book_basis ?? "frozen", note: q.note ?? "" });
    return { doc: d.id, movements: [], message: `${d.id} opened: ${n_(d.items!.length, "line")} to count.${d.block ? " Postings for these products wait until it is posted or cancelled." : ""}` };
  }
  if (action === "cycle_count") {
    const plan = cycleCounts(ds, q.location ?? undefined), due = plan.rows.filter((r) => r.due && (!q.classes?.length || q.classes.includes(r.cls)));
    if (!due.length) throw new PostingRefused(`Nothing is due for a count${q.location ? ` at ${nameOf(ds, q.location)}` : ""}${q.classes?.length ? ` in class ${q.classes.join(", ")}` : ""}.`);
    const by = (["A", "B", "C"] as const).map((c) => [c, due.filter((r) => r.cls === c).length] as const).filter(([, n]) => n).map(([c, n]) => `${n} ${c}`).join(", ");
    const sheets = [...new Set(due.map((r) => r.location))].map((l) => openSheet(ds, due.filter((r) => r.location === l), { date: day, block: cadence(ds).block, basis: "frozen", note: `Cycle count: ${by}` }));
    return { doc: sheets[0].id, movements: [], message: `${sheets.map((d) => d.id).join(", ")} opened for ${n_(due.length, "product")} due (${by}). Enter what is counted on the sheet, then post it.` };
  }
  const d = sheetsOf(ds).find((x) => x.id === q.doc);
  if (!d) throw new PostingRefused(`There is no count ${q.doc ?? ""}.`);
  if (!isOpen(d)) throw new PostingRefused(`${d.id} is ${d.status} already.`);
  const items = (d.items ??= []);
  if (action === "count_cancel") {
    d.status = "cancelled";
    return { doc: d.id, movements: [], message: `${d.id} is cancelled. Nothing was posted${d.block ? ", and postings for its products go on" : ""}.` };
  }
  if (action === "count_book") {
    if (d.book_basis !== "at_count") throw new PostingRefused(`${d.id} counts against the stock of the day it was opened.`);
    const nodes = [...new Map(items.map((i) => [`${i.location}|${i.product}`, i])).values()], was = [...items];
    d.items = nodes.flatMap((x) => booked(ds, x.location, x.product, q.date ?? day)).map((i) => { const old = was.find((o) => same(o, { ...i, qty: 0 })); return old ? { ...i, counted: old.counted ?? null, counted_by: old.counted_by ?? null } : i; });
    d.counted_on = q.date ?? day;
    return { doc: d.id, movements: [], message: `${d.id}: the book stock of ${d.counted_on} is recorded. Enter what was counted.` };
  }
  if (d.book_basis === "at_count" && !d.counted_on) throw new PostingRefused(`Record the book stock of ${d.id} first, on the day of the count.`);
  if (action === "count_enter") {
    const lines = q.counts ?? [];
    if (!lines.length) throw new PostingRefused("Enter what was counted.");
    for (const c of lines) {
      const qty = c.qty === null ? null : amount(c as Entry), hit = items.find((i) => same(i, c as Entry));
      if (hit) { hit.counted = qty; hit.counted_by = qty === null ? null : q.counted_by ?? null; continue; }
      if (!items.some((i) => i.location === c.location && i.product === c.product)) throw new PostingRefused(`${c.product} at ${c.location} is not on ${d.id}.`);
      items.push({ location: c.location, product: c.product, batch: c.batch || null, stock_type: c.stock_type ?? "unrestricted", book_qty: 0, counted: qty, counted_by: qty === null ? null : q.counted_by ?? null });   // a batch the books did not know
    }
    const open = items.filter((i) => i.counted === null || i.counted === undefined).length;
    return { doc: d.id, movements: [], message: `${d.id}: ${n_(lines.length, "count")} saved, ${open ? `${n_(open, "line")} still to count` : "every line is counted"}.` };
  }
  const missing = items.filter((i) => i.counted === null || i.counted === undefined);
  if (missing.length && !q.uncounted_zero) throw new PostingRefused(`${d.id}: ${n_(missing.length, "line")} not counted yet. Enter 0 where nothing was found.`);
  notAhead(ds, q.date ?? d.counted_on ?? d.date);
  const date = q.date ?? d.counted_on ?? d.date, movements: string[] = [], reason = (q.review_reason ?? "").trim();
  let off = 0;
  // what is missing is posted before what was found, so goods booked under another batch or kind settle each other
  for (const i of [...items].sort((a, b) => ((a.counted ?? 0) - a.book_qty) - ((b.counted ?? 0) - b.book_qty))) {
    const counted = r3(i.counted ?? 0), diff = r3(counted - i.book_qty), kind = i.stock_type ?? "unrestricted";
    i.counted = counted;
    if (Math.abs(diff) <= EPS) continue;
    off += 1;
    movements.push(...adjust(ds, { location: i.location, product: i.product, date, note: `Count ${d.id}: ${counted} counted, ${i.book_qty} in the books`, doc: d.id }, diff, [kind], i.batch ?? null));
  }
  Object.assign(d, { status: "posted", posted_doc: movements[0] ?? null, counted_on: date, note: [d.note, reason && `Reviewed: ${reason}`].filter(Boolean).join(". ") });
  return { doc: d.id, movements, message: off ? `${d.id} posted: ${n_(off, "difference")} on ${n_(items.length, "line")}.` : `${d.id} posted: every line was as booked.` };
}

// ------------------------------------------------------------------------------------------------ what is due
const cadence = (ds: Dataset) => {
  const c = (ds.execution?.cycle_counting ?? {}) as Partial<S["CycleCounting"]>;
  return { a: c.a_share ?? 0.8, b: c.b_share ?? 0.95, per: { A: c.counts_a ?? 12, B: c.counts_b ?? 4, C: c.counts_c ?? 1, none: 0 } as Record<string, number>, days: c.lookback_days ?? 365, block: c.block ?? true };
};
const STOCKING = new Set(["plant", "dc", "warehouse", "store"]);

/** Each place's products by the value they used up over the look-back: the first 80 % of it are A, up to 95 % B, the rest
 *  C. A class is counted so many times a year, so a product is due that long after its last posted count, or now when it
 *  never was counted. A class set by hand at the place goes first. */
export function cycleCounts(ds: Dataset, location?: string): S["CyclePlan"] {
  const day = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10), c = cadence(ds), since = addDays(day, -c.days), worth = unitValues(ds), notes: string[] = [];
  const places = new Set((ds.locations ?? []).filter((l) => STOCKING.has(l.type) && (!location || l.id === location)).map((l) => l.id));
  const key = (l: string, p: string) => `${l}\u0001${p}`, used = new Map<string, number>(), add = (k: string, q: number) => used.set(k, (used.get(k) ?? 0) + q);
  const rowsAt = (ds.location_products ?? []).filter((x) => places.has(x.location)), back = reversedMoves(ds), moved = new Set<string>();
  for (const m of ds.movements ?? []) {
    if (!places.has(m.location) || m.date <= since || back.has(m.id) || (m.type !== "issue" && m.type !== "sale" && m.type !== "transfer_out")) continue;
    add(key(m.location, m.product), Math.abs(m.qty));
    moved.add(m.location);
  }
  // nothing has left a place yet by its journal: classed by what the plan will take from it
  const silent = new Set(rowsAt.map((x) => x.location).filter((l) => !moved.has(l))), told = new Set<string>();
  if (silent.size) for (const node of computePlanBundle(ds).plan.nodes) {
    const q = silent.has(node.location) ? node.buckets.reduce((t, b) => t + b.gross_independent + b.gross_dependent, 0) : 0;
    if (q <= EPS) continue;
    add(key(node.location, node.product), q);
    told.add(node.location);
  }
  const named = (ls: Iterable<string>) => [...ls].map((l) => nameOf(ds, l)).sort().join(", "), none = [...silent].filter((l) => !told.has(l));
  if (told.size) notes.push(`${named(told)}: classed by what the plan needs from there, because nothing has left it in the journal yet.`);
  if (none.length) notes.push(`${named(none)}: nothing has left it and the plan needs nothing from it, so every product is in class C.`);

  const last = new Map<string, string>(), on = new Map<string, string>(), posted = new Map<string, [number, number][]>();
  for (const d of ds.inventory_docs ?? []) for (const i of d.items ?? []) {
    const k = key(i.location, i.product), at = d.counted_on ?? d.date;
    if (isOpen(d)) on.set(k, d.id);
    if (d.status !== "posted") continue;
    if (at > (last.get(k) ?? "")) last.set(k, at);
    if (at > since && i.counted !== null && i.counted !== undefined) posted.set(k, [...(posted.get(k) ?? []), [i.book_qty, i.counted]]);
  }
  const rows: S["CycleRow"][] = [];
  for (const place of places) {
    const mine = rowsAt.filter((x) => x.location === place).map((lp) => ({ lp, value: (used.get(key(place, lp.product)) ?? 0) * worth(place, lp.product).value })).sort((a, b) => b.value - a.value || a.lp.product.localeCompare(b.lp.product));
    const total = mine.reduce((t, x) => t + x.value, 0);
    let before = 0;
    for (const { lp, value } of mine) {
      const share = total > 0 ? before / total : 1, hand = (lp as { cycle_count?: string | null }).cycle_count || null, k = key(place, lp.product);
      before += value;
      const cls = hand ?? (value <= 0 ? "C" : share < c.a - 1e-9 ? "A" : share < c.b - 1e-9 ? "B" : "C"), per = c.per[cls] ?? 0, prev = last.get(k) ?? null;
      const next = per <= 0 ? null : prev ? addDays(prev, Math.ceil(365 / per)) : day, due = next !== null && next <= day && !on.has(k);
      rows.push({ location: place, product: lp.product, cls, by_hand: !!hand, used_value: Math.round(value * 100) / 100, share: total > 0 ? Math.round((value / total) * 1e4) / 1e4 : 0, per_year: per, last_counted: prev, next_due: next, due,
        overdue_days: due && next ? Math.max(0, diffDays(next, day)) : 0, on_doc: on.get(k) ?? null });
    }
  }
  const classes = ["A", "B", "C", "none"].flatMap((cls) => {
    const mine = rows.filter((r) => r.cls === cls);
    if (!mine.length) return [];
    const lines = mine.flatMap((r) => (posted.get(key(r.location, r.product)) ?? []).map(([book, got]) => ({ diff: got - book, value: worth(r.location, r.product).value }))), exact = lines.filter((l) => Math.abs(l.diff) <= EPS).length;
    return [{ cls, items: mine.length, per_year: c.per[cls] ?? 0, due: mine.filter((r) => r.due).length, counted: lines.length, exact, accuracy: lines.length ? Math.round((exact / lines.length) * 1e4) / 1e4 : null, difference_value: Math.round(lines.reduce((t, l) => t + l.diff * l.value, 0) * 100) / 100 }];
  });
  return { as_of: day, location: location ?? null, rows, classes, due: rows.filter((r) => r.due).length, currency: ds.settings?.currency ?? "INR", notes };
}

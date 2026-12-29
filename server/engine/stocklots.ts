/** Stock by batch and by what it may be used for (free, in inspection, blocked).
 *
 *  `on_hand` at a place is everything there now; `blocked_qty` and the open inspection lots say which part of it is held.
 *  Batches come from the goods movements. What no movement gives a batch (stock typed in at setup) is "no batch".
 *  Every posting that takes stock out or puts it in goes through `takeOut`, `putIn` or `changeKind`, so the three agree. */
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { addDays } from "./core.ts";
import { openingStandards, signedQty } from "./stockbooks.ts";
import { unitValueOf, unitValues } from "./unitvalue.ts";

export class PostingRefused extends Refused {}

export type Kind = "unrestricted" | "quality" | "blocked";
export interface StockLot { batch: string | null; stock_type: Kind; qty: number; made_on: string | null; expires_on: string | null; expired: boolean }
export interface Piece { batch: string | null; stock_type: Kind; qty: number }
type Product = NonNullable<Dataset["products"]>[number];
type Batch = NonNullable<Dataset["batches"]>[number];
type Place = NonNullable<Dataset["location_products"]>[number] & { blocked_qty?: number };
type Movement = NonNullable<Dataset["movements"]>[number];
type Inspection = { id: string; location: string; product: string; batch?: string | null; order_ref?: string | null; remaining_qty: number; status: string };

const EPS = 1e-6;
export const r3 = (x: number) => {
  if (!Number.isFinite(x)) return x;
  const scaled = Math.abs(x) * 1000;
  const rounded = (Math.sign(x) * Math.round(scaled + Math.max(Number.EPSILON, scaled * 8 * Number.EPSILON))) / 1000;
  return rounded === 0 ? 0 : rounded;
};
const KINDS: Kind[] = ["unrestricted", "quality", "blocked"];
const IS: Record<Kind, string> = { unrestricted: "free to use", quality: "in inspection", blocked: "blocked" };
const isAre = (n: number) => (n === 1 ? "is" : "are");
const today = (ds: Dataset) => ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);

export const batchManaged = (p: Product | undefined): boolean => !!p && ((p as { batches?: boolean | null }).batches ?? !!p.shelf_life_days);
const productOf = (ds: Dataset, id: string) => (ds.products ?? []).find((p) => p.id === id);
const inspections = (ds: Dataset): Inspection[] => (ds as unknown as { quality_lots?: Inspection[] }).quality_lots ?? [];
const openAt = (ds: Dataset, location: string, product: string) => inspections(ds).filter((l) => l.location === location && l.product === product && l.status !== "closed" && l.remaining_qty > EPS);

/** What one movement does to its batch: a change of kind is written as two movements, one out and one in. */
export const batchQty = (m: { type: string; qty: number }): number => (m.type === "status" ? m.qty : signedQty(m));

/** Net quantity per batch and kind by the movements, for every place that ever moved a batch. */
export type Balances = Map<string, Map<string, Piece>>;
const nodeOf = (location: string, product: string) => `${location}\u0001${product}`;
export function batchBalances(ds: Dataset): Balances {
  const out: Balances = new Map();
  for (const m of ds.movements ?? []) {
    if (!m.batch) continue;
    const node = nodeOf(m.location, m.product), kind = (m.stock_type ?? "unrestricted") as Kind, k = `${kind}\u0001${m.batch}`;
    const at = out.get(node) ?? out.set(node, new Map()).get(node)!;
    const p = at.get(k) ?? at.set(k, { batch: m.batch, stock_type: kind, qty: 0 }).get(k)!;
    p.qty = r3(p.qty + batchQty(m));
  }
  return out;
}

/** Everything at a place, how much of it is held back, and how it splits into batches, first expiring first. */
export function lotsAt(ds: Dataset, location: string, product: string, on: string = today(ds), balances: Balances = batchBalances(ds)): StockLot[] {
  const lp = (ds.location_products ?? []).find((x) => x.location === location && x.product === product) as Place | undefined;
  const stock = Math.max(0, lp?.on_hand ?? 0), blocked = Math.min(stock, Math.max(0, Number(lp?.blocked_qty) || 0));
  const quality = Math.min(stock - blocked, openAt(ds, location, product).reduce((s, l) => s + l.remaining_qty, 0));
  const total: Record<Kind, number> = { unrestricted: r3(stock - blocked - quality), quality: r3(quality), blocked: r3(blocked) };
  const found = [...(balances.get(nodeOf(location, product))?.values() ?? [])].filter((p) => p.qty > EPS);
  const records = found.length ? new Map((ds.batches ?? []).filter((b) => b.product === product).map((b) => [b.id, b])) : new Map<string, Batch>();
  const lots: StockLot[] = [];
  for (const kind of KINDS) {
    let left = total[kind];
    // when less is there than the batches add up to (the stock was typed over), the first to expire are the ones gone
    const last = found.filter((p) => p.stock_type === kind).map((p) => ({ ...p, rec: records.get(p.batch!) }))
      .sort((a, b) => (b.rec?.expires_on ?? "9999").localeCompare(a.rec?.expires_on ?? "9999") || b.batch!.localeCompare(a.batch!));
    for (const p of last) {
      const qty = r3(Math.min(p.qty, left));
      if (qty <= EPS) break;
      left = r3(left - qty);
      const expires_on = p.rec?.expires_on ?? null;
      lots.push({ batch: p.batch, stock_type: kind, qty, made_on: p.rec?.made_on ?? null, expires_on, expired: !!expires_on && expires_on < on });
    }
    if (left > EPS) lots.push({ batch: null, stock_type: kind, qty: left, made_on: null, expires_on: null, expired: false });
  }
  return lots.sort(firstOut);
}

/** The order stock is used in, the same as the plan counts on: the first to expire first, then what has no date, and last what has no batch. */
const firstOut = (a: StockLot, b: StockLot) => (a.expires_on ?? "9999").localeCompare(b.expires_on ?? "9999") || +!a.batch - +!b.batch || (a.batch ?? "").localeCompare(b.batch ?? "") || KINDS.indexOf(a.stock_type) - KINDS.indexOf(b.stock_type);

/** What stands at a place: all of it, what waits for inspection, is blocked or has expired, and what is ready to use or sell. */
export function readyStock(ds: Dataset, location: string, product: string, balances?: Balances, on: string = today(ds)) {
  const lp = (ds.location_products ?? []).find((x) => x.location === location && x.product === product) as Place | undefined;
  const stock = Math.max(0, lp?.on_hand ?? 0), blocked = r3(Math.min(stock, Math.max(0, Number(lp?.blocked_qty) || 0)));
  const inspection = r3(Math.min(stock - blocked, openAt(ds, location, product).reduce((s, l) => s + l.remaining_qty, 0)));
  const expired = ds.batches?.length ? r3(lotsAt(ds, location, product, on, balances).filter((l) => l.expired && l.stock_type === "unrestricted").reduce((s, l) => s + l.qty, 0)) : 0;
  return { stock, inspection, blocked, expired, ready: r3(stock - blocked - inspection - expired) };
}

/** Stock being counted stands still until the count is posted, where the count was opened that way. */
export function notCounted(ds: Dataset, location: string, product: string): void {
  const doc = (ds.inventory_docs ?? []).find((d) => (d.status ?? "open") === "open" && d.block !== false && (d.items ?? []).some((i) => i.location === location && i.product === product));
  if (doc) throw new PostingRefused(`${product} at ${location} is being counted (${doc.id}). Post that count or cancel it first. Nothing was posted.`);
}

function placeOf(ds: Dataset, location: string, product: string): Place {
  const rows = (ds.location_products ??= []) as Place[];
  let lp = rows.find((x) => x.location === location && x.product === product);
  if (!lp) rows.push(lp = { location, product, on_hand: 0 } as unknown as Place);
  return lp;
}

/** Takes a quantity off the open inspection lots: of this batch, those of this order first. */
function drainInspection(ds: Dataset, location: string, product: string, qty: number, batch: string | null, first: { order?: string | null; lot?: string }): void {
  let left = qty;
  const open = openAt(ds, location, product), rank = (l: Inspection) => +(l.id !== first.lot) * 4 + +(l.order_ref !== first.order) * 2 + +((l.batch ?? null) !== batch);
  for (const l of [...open].reverse().sort((a, b) => rank(a) - rank(b))) {
    const off = Math.min(left, l.remaining_qty);
    l.remaining_qty = r3(l.remaining_qty - off);
    if (l.remaining_qty <= EPS) l.status = "closed";
    if ((left = r3(left - off)) <= EPS) return;
  }
}

export interface TakeOptions {
  /** Which stock: one kind, or several in the order they are tried. */
  from?: Kind[];
  batch?: string | null;
  /** When true and `batch === null`, match only unbatched stock (`l.batch === null`) rather than any batch. */
  strictBatch?: boolean;
  on?: string;
  /** The day they are there: a batch still good then goes before one that isn't. */
  until?: string;
  /** Goods past their last day of use may leave too (scrapped, counted away, sent back), never sold or used. */
  expired?: boolean;
  /** Goods in inspection: which order's, or which inspection lot, they are taken off first. */
  order?: string | null;
  lot?: string;
  counting?: boolean;
}

/** Takes stock out of a place, or refuses. Says which batches it came from. */
export function takeOut(ds: Dataset, location: string, product: string, qty: number, o: TakeOptions = {}): Piece[] {
  if (!o.counting) notCounted(ds, location, product);
  const lp = placeOf(ds, location, product), need = r3(qty), from = o.from ?? ["unrestricted"], before = lp.on_hand ?? 0;
  const matchBatch = o.batch !== undefined && (o.batch !== null || !!o.strictBatch);
  const all = lotsAt(ds, location, product, o.on), mine = all.filter((l) => from.includes(l.stock_type) && (o.expired || !l.expired) && (!matchBatch || l.batch === o.batch));
  const have = r3(mine.reduce((s, l) => s + l.qty, 0));
  if (have + EPS < need) {
    if (before + EPS < need) throw new PostingRefused(`Only ${before} of ${product} ${isAre(before)} in stock at ${location}, and this needs ${need}. Nothing was posted: receive or count the stock first, or enter less.`);
    if (matchBatch) throw new PostingRefused(`${o.batch === null ? "Unbatched stock" : `Batch ${o.batch}`} of ${product} at ${location} has ${have} ${from.length === 1 ? IS[from[0]] : "in stock"}, and this needs ${need}. Nothing was posted.`);
    const held = r3(all.filter((l) => l.stock_type !== "unrestricted").reduce((s, l) => s + l.qty, 0)), old = r3(all.filter((l) => l.expired && l.stock_type === "unrestricted").reduce((s, l) => s + l.qty, 0));
    if (from.length === 1 && from[0] !== "unrestricted") throw new PostingRefused(`Only ${have} of ${product} at ${location} ${isAre(have)} ${IS[from[0]]}, and this needs ${need}. Nothing was posted.`);
    const why = [held > 0 ? `${held} ${isAre(held)} in inspection or blocked` : "", old > 0 ? `${old} ${isAre(old)} past the expiry date` : ""].filter(Boolean).join(" and ");
    throw new PostingRefused(`Only ${have} of ${product} at ${location} ${isAre(have)} ready to use, and this needs ${need}: ${why}. ${held > 0 ? "Release them first. " : ""}Nothing was posted.`);
  }
  const out: Piece[] = [];
  let left = need;
  const gone = (l: StockLot) => +!!(o.until && l.expires_on && l.expires_on < o.until);
  for (const l of [...mine].sort((a, b) => from.indexOf(a.stock_type) - from.indexOf(b.stock_type) || gone(a) - gone(b) || firstOut(a, b))) {
    const n = r3(Math.min(left, l.qty));
    if (n <= EPS) continue;
    out.push({ batch: l.batch, stock_type: l.stock_type, qty: n });
    if (l.stock_type === "blocked") lp.blocked_qty = Math.max(0, r3((lp.blocked_qty ?? 0) - n));
    if (l.stock_type === "quality") drainInspection(ds, location, product, n, l.batch, o);
    if ((left = r3(left - n)) <= EPS) break;
  }
  lp.on_hand = Math.max(0, r3(before - need));
  return out;
}

export interface NewBatch { batch?: string | null; expires_on?: string | null; supplier_batch?: string | null }
const plusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** The batch goods come in as: the one named, or the next number of the day (`261005-1`). Null when the product has none. */
export function receivedBatch(ds: Dataset, product: string, on: string, given: NewBatch = {}): string | null {
  const p = productOf(ds, product), named = given.batch?.trim() || null;
  if (!named && !batchManaged(p)) return null;
  const known = (ds.batches ??= []).find((b) => b.product === product && b.id === named);
  if (known) {
    if (given.expires_on && known.expires_on && known.expires_on !== given.expires_on) throw new PostingRefused(`Batch ${named} of ${product} is recorded as expiring on ${known.expires_on}, not ${given.expires_on}. Give the new goods another batch number, or correct the batch. Nothing was posted.`);
    if (given.expires_on) known.expires_on = given.expires_on;
    return named;
  }
  const stem = on.slice(2).replace(/-/g, ""), last = Math.max(0, ...ds.batches.filter((b) => b.product === product).map((b) => Number(new RegExp(`^${stem}-(\\d+)$`).exec(b.id)?.[1] ?? 0)));
  const id = named ?? `${stem}-${last + 1}`;
  ds.batches.push({ product, id, made_on: on, expires_on: given.expires_on || (p?.shelf_life_days ? plusDays(on, p.shelf_life_days) : null), supplier_batch: given.supplier_batch?.trim() ?? "", note: "" });
  return id;
}

/** Puts stock into a place. Goods in inspection get their inspection lot from the caller. */
export function putIn(ds: Dataset, location: string, product: string, qty: number, kind: Kind = "unrestricted", counting = false): void {
  if (!counting) notCounted(ds, location, product);
  const lp = placeOf(ds, location, product);
  lp.on_hand = r3((lp.on_hand ?? 0) + qty);
  if (kind === "blocked") lp.blocked_qty = r3((lp.blocked_qty ?? 0) + qty);
}

/** Stock that may be used for something else from now on: it stays where it is. The caller opens or settles inspection lots. */
export function changeKind(ds: Dataset, location: string, product: string, qty: number, from: Kind, to: Kind, o: TakeOptions = {}): Piece[] {
  const pieces = takeOut(ds, location, product, qty, { ...o, from: [from], expired: true });
  putIn(ds, location, product, qty, to);
  return pieces;
}

/** The fields a movement carries for one piece. Stock free to use without a batch needs none. */
export const pieceFields = (p: Piece): { batch?: string; stock_type?: Kind } => ({ ...(p.batch ? { batch: p.batch } : {}), ...(p.batch || p.stock_type !== "unrestricted" ? { stock_type: p.stock_type } : {}) });

/** The day it is in a time zone; null when there is no such zone. */
export function dayIn(zone: string | null | undefined): string | null {
  try { return zone ? new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now()) : null; } catch { return null; }
}
/** Where the person is whose request is being worked out: their device says so with each one. */
type ZoneStore = { run<T>(store: string, work: () => T): T; getStore(): string | undefined };
const nodeProc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown; env?: Record<string, string | undefined> } }).process;
const asyncHooks = typeof nodeProc?.getBuiltinModule === "function"
  ? nodeProc.getBuiltinModule("node:async_hooks") as { AsyncLocalStorage?: new () => ZoneStore } | undefined
  : undefined;
const zoneStore: ZoneStore | null = asyncHooks?.AsyncLocalStorage ? new asyncHooks.AsyncLocalStorage() : null;
let browserZone = "";
export function readFrom<T>(zone: string, work: () => T): T {
  if (zoneStore) return zoneStore.run(zone, work);
  const prev = browserZone;
  browserZone = zone;
  try {
    const out = work();
    if (out instanceof Promise) return out.finally(() => { browserZone = prev; }) as T;
    browserZone = prev;
    return out;
  } catch (e) {
    browserZone = prev;
    throw e;
  }
}

/** The day it is where the company works. Without a time zone in its settings, the day it is for whoever asks; and where
 *  that isn't known either, the latest day it is anywhere, so nobody's today is refused. */
export function dayNow(ds: Dataset): string {
  const z = zoneStore ? (zoneStore.getStore() ?? "") : browserZone;
  return dayIn(ds.settings?.timezone) ?? dayIn(z) ?? dayIn(nodeProc?.env?.SCP_TIMEZONE) ?? new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);
}

/** A posting says what happened, so its day can't be still to come: not after today, nor after the week the plan starts
 *  with, for a company whose plan runs ahead of the calendar. */
export function notAhead(ds: Dataset, date: string): void {
  const now = dayNow(ds), start = ds.settings?.planning_start, week = start ? addDays(start, 6) : now, last = week > now ? week : now;
  if (date > last) throw new PostingRefused(`${date} is still to come: stock can be posted up to ${last}. Nothing was posted.`);
}

/** Writes one goods movement into the journal and gives its number. */
export function record(ds: Dataset, m: { type: Movement["type"]; date: string; location: string; product: string; qty: number; reference?: string | null; note?: string } & Partial<Omit<Movement, "id" | "type" | "date" | "location" | "product" | "qty" | "reference" | "note">> & { unit_cost?: number }): string {
  notAhead(ds, m.date);
  const all = (ds.movements ??= []), taken = new Set(all.map((x) => x.id));
  let seq = all.length + 1;
  while (taken.has(`MOV-${String(seq).padStart(5, "0")}`)) seq += 1;
  const id = `MOV-${String(seq).padStart(5, "0")}`;
  const opening = openingNow(ds, m);
  all.push({ id, ...m, qty: r3(m.qty), standard_price: unitValueOf(ds, m.location, m.product).value, ...(opening ? { opening_standards: opening } : {}), reference: m.reference ?? null, note: m.note ?? "" } as unknown as Movement);
  return id;
}

/** Values for the stock whose opening value no posting has kept yet, as they are before this one: kept with it, so that a
 *  price changed later leaves the opening stock alone. */
function openingNow(ds: Dataset, m: { location: string; product: string }): Record<string, Record<string, number>> | null {
  const known = openingStandards(ds), value = unitValues(ds), out: Record<string, Record<string, number>> = {};
  for (const x of ds.location_products ?? []) {
    if (known.has(`${x.location}\u0001${x.product}`) || !((x.on_hand ?? 0) > 0 || (x.location === m.location && x.product === m.product))) continue;
    const v = value(x.location, x.product).value;
    if (v > 0) (out[x.location] ??= {})[x.product] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** A change of what stock may be used for: out of one kind, into the other, batch by batch. */
export function recordKind(ds: Dataset, pieces: Piece[], to: Kind, m: { date: string; location: string; product: string; reference?: string | null; note?: string }): string[] {
  return pieces.flatMap((p) => [
    record(ds, { ...m, type: "status", qty: -p.qty, batch: p.batch, stock_type: p.stock_type }),
    record(ds, { ...m, type: "status", qty: p.qty, batch: p.batch, stock_type: to }),
  ]);
}

// ------------------------------------------------------------------------------------------------ serial numbers
const serialised = (ds: Dataset, product: string) => !!(productOf(ds, product) as { serial_numbers?: boolean } | undefined)?.serial_numbers;
/** Serial numbers in stock at a place, in the order they came. */
export function serialsAt(ds: Dataset, location: string, product: string): string[] {
  const here = new Set<string>();
  for (const m of ds.movements ?? []) if (m.location === location && m.product === product) for (const s of m.type === "status" ? [] : m.serials ?? []) if (signedQty(m) > 0) here.add(s); else here.delete(s);
  return [...here];
}
/** One number per unit received: those given, or the product's next ones. None for a product without serial numbers. */
export function serialsIn(ds: Dataset, product: string, qty: number, given?: string[] | null): string[] {
  const named = (given ?? []).map((x) => String(x).trim()).filter(Boolean);
  if (!serialised(ds, product)) { if (named.length) throw new PostingRefused(`${product} has no serial numbers. Turn them on for the product first. Nothing was posted.`); return []; }
  if (Math.abs(qty - Math.round(qty)) > EPS) throw new PostingRefused(`${product} has a serial number per unit, so ${qty} can't be received: enter whole units. Nothing was posted.`);
  const known = new Set((ds.movements ?? []).filter((m) => m.product === product).flatMap((m) => m.serials ?? []));
  if (!named.length) {
    let n = known.size;
    return Array.from({ length: Math.round(qty) }, () => { do n += 1; while (known.has(`${product}-${String(n).padStart(5, "0")}`)); return `${product}-${String(n).padStart(5, "0")}`; });
  }
  if (named.length !== Math.round(qty)) throw new PostingRefused(`${named.length} serial numbers for ${qty} units of ${product}: give one per unit. Nothing was posted.`);
  const twice = named.find((x, i) => known.has(x) || named.indexOf(x) !== i);
  if (twice) throw new PostingRefused(`Serial number ${twice} of ${product} is used already. Nothing was posted.`);
  return named;
}
/** The numbers of units that leave: those given, or the first that came. Units from before numbers were kept have none and go first. */
export function serialsOut(ds: Dataset, location: string, product: string, qty: number, before: number, given?: string[] | null): string[] {
  if (!serialised(ds, product)) return [];
  if (Math.abs(qty - Math.round(qty)) > EPS) throw new PostingRefused(`${product} has a serial number per unit, so ${qty} can't leave: enter whole units. Nothing was posted.`);
  const here = serialsAt(ds, location, product), named = (given ?? []).map((x) => String(x).trim()).filter(Boolean), stranger = named.find((x) => !here.includes(x));
  if (stranger) throw new PostingRefused(`Serial number ${stranger} of ${product} is not in stock at ${location}. Nothing was posted.`);
  if (named.length > qty + EPS || (named.length && named.length < qty - EPS)) throw new PostingRefused(`${named.length} serial numbers for ${qty} units of ${product}: give one per unit. Nothing was posted.`);
  return named.length ? named : here.slice(0, Math.max(0, Math.round(qty - Math.max(0, before - here.length))));
}

/**
 * The rules an owner sets on who may post what, checked on every save whichever way it arrives: grants per kind of
 * work, a closed accounting period, a second person for payments, and the size of stock corrections. Nothing is
 * enforced until an owner sets it. An owner sets the rules and is bound by them like everyone else.
 */
import type { Dataset } from "../types.ts";
import { orderValue, type PurchaseOrder } from "../engine/purchases.ts";
import { unitValueOf } from "../engine/unitvalue.ts";
import { MASTER, onlyWorking, same, type Doc, type RecordChange } from "./rights.ts";

type Rec = Record<string, unknown>;
const WORK: Record<string, string> = {
  sales_orders: "sales", quotations: "sales", demand: "sales", deliveries: "sales", returns: "sales", third_party_orders: "sales",
  purchase_orders: "purchasing", cancelled_purchase_orders: "purchasing", supplier_returns: "purchasing", shipping_notices: "purchasing",
  receipts: "purchasing", challans: "manufacturing", movements: "warehouse", batches: "warehouse", inventory_docs: "warehouse",
  warehouse_tasks: "warehouse", waves: "warehouse", freight_orders: "transport", history: "planning", accuracy: "planning",
  rolled_weeks: "planning", closed_orders: "planning", confirmations: "planning", allocations: "planning", forecast_snapshots: "planning",
  events: "planning", overrides: "planning", family_overrides: "planning", stock_targets: "planning",
};
const INVOICES = ["supplier_invoices", "invoices", "intercompany_invoices"];
const LATER = new Set(["payments", "blocks", "released_by", "released_on", "note", "sent_on", "reminded_on", "reminder_level"]);
const rec = (x: unknown) => (x ?? {}) as Rec;
const list = (x: unknown) => (Array.isArray(x) ? x as Rec[] : []);
const without = (r: Rec, drop: Set<string>) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.has(k)));
const low = (x: unknown) => String(x ?? "").trim().toLowerCase();

function parseNonNegNumber(raw: unknown): number | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : "invalid";
}

function authoritativeUnitCost(before: Doc, location: unknown, product: unknown): number | null | "invalid" {
  const lp = list(before.location_products).find((x) => x.location === location && x.product === product);
  if (lp) {
    const lpCost = parseNonNegNumber(lp.unit_value) ?? parseNonNegNumber(lp.unit_cost);
    if (lpCost !== null) return lpCost;
  }
  const p = list(before.products).find((x) => x.id === product);
  if (p) {
    const pCost = parseNonNegNumber(p.standard_cost) ?? parseNonNegNumber(p.unit_value);
    if (pCost !== null) return pCost;
  }
  try {
    const uv = unitValueOf(before as unknown as Dataset, String(location ?? ""), String(product ?? ""));
    if (uv.basis !== "none" && Number.isFinite(uv.value) && uv.value >= 0) return uv.value;
  } catch {
    // Partial/unfinished dataset without settings; caller handles missing cost explicitly.
  }
  return null;
}

function movementValue(before: Doc, m: Rec, hasLimits: boolean): { value: number } | { error: string } {
  const rawQty = m.qty;
  const qty = rawQty === undefined || rawQty === null || rawQty === "" ? NaN : Number(rawQty);
  if (!Number.isFinite(qty)) {
    return { error: `Stock adjustment for ${String(m.product ?? "unknown")} has an invalid quantity.` };
  }
  if (m.standard_price !== undefined && m.standard_price !== null && m.standard_price !== "") {
    const sp = Number(m.standard_price);
    if (!Number.isFinite(sp) || sp < 0) {
      return { error: `Stock adjustment for ${String(m.product ?? "unknown")} has an invalid standard price.` };
    }
  }
  const cost = authoritativeUnitCost(before, m.location, m.product);
  if (cost === "invalid") {
    return { error: `Cannot verify stock adjustment for ${String(m.product ?? "unknown")}: its cost on record is invalid.` };
  }
  if (cost === null) {
    if (hasLimits) {
      return { error: `Cannot verify stock adjustment for ${String(m.product ?? "unknown")} against the owner's count limits: no valid cost is on record.` };
    }
    return { value: 0 };
  }
  const value = Math.abs(qty * cost);
  if (!Number.isFinite(value)) {
    return { error: `Stock adjustment value for ${String(m.product ?? "unknown")} is not finite.` };
  }
  return { value };
}

/** Why this save is not allowed, or null. */
export function refusal(before: Doc, changes: RecordChange[], email: string, isKey: boolean, id = ""): string | null {
  const finance = rec(before.finance);
  const grants = rec(finance.control_roles) as Record<string, string[]>;
  const closed = String(finance.closed_through ?? "");
  const limits = finance.inventory_count_limits as { item_minor: number; document_minor: number; reviewers?: string[] } | null | undefined;
  const hasLimits = !!limits;
  const me = low(email);
  const needed = new Set<string>();
  let correction = 0, largest = 0;
  const sheets: { before: Rec; after: Rec }[] = [];

  for (const c of changes) {
    const a = rec(c.before), b = rec(c.after);
    if (INVOICES.includes(c.list)) {
      const paidMore = list(b.payments).length > list(a.payments).length;
      const content = c.before === undefined || c.after === undefined || !same(without(a, LATER), without(b, LATER));
      if (content) needed.add("billing");
      if (!same(a.payments ?? [], b.payments ?? [])) needed.add("payments");
      if ((a.released_by ?? "") !== (b.released_by ?? "")) needed.add("invoice_release");
      if (closed && content && [a.date, b.date].some((d) => d && String(d) <= closed)) return `The books are closed up to ${closed}: ${c.key} cannot be entered or changed.`;
      const old = new Set(list(a.payments).map((p) => JSON.stringify(p)));
      if (closed && [...list(b.payments).filter((p) => !old.has(JSON.stringify(p)))].some((p) => String(p.date) <= closed)) return `The books are closed up to ${closed}: date the payment after that.`;
      if (paidMore && finance.separate_payments) {
        if (isKey) return "A payment while payments need a second person has to be made by a signed-in person, not an API key.";
        const entrant = low(c.before === undefined ? email : a.entered_by);
        if (!entrant) return `Nobody is recorded as having entered ${c.key}, so it cannot be paid while payments need a second person.`;
        if (me === entrant || (me !== "" && me === low(b.released_by))) return "Someone other than the person who entered or released this invoice has to pay it.";
      }
      continue;
    }
    if (c.list === "movements" && closed && [a.date, b.date].some((d) => d && String(d) <= closed)) return `The books are closed up to ${closed}: date the posting after that.`;
    if (c.list === "movements" && (a.type === "adjustment" || b.type === "adjustment")) {
      needed.add("inventory_adjustment");
      const qtyOrTargetChanged = c.before === undefined || c.after === undefined
        || a.type !== b.type || a.qty !== b.qty || a.product !== b.product || a.location !== b.location
        || a.standard_price !== b.standard_price;
      if (qtyOrTargetChanged) {
        let value = 0;
        if (c.after !== undefined && b.type === "adjustment") {
          const v = movementValue(before, b, hasLimits);
          if ("error" in v) return v.error;
          value = Math.max(value, v.value);
        }
        if (c.before !== undefined && a.type === "adjustment") {
          const v = movementValue(before, a, hasLimits);
          if ("error" in v) return v.error;
          value = Math.max(value, v.value);
        }
        correction += value;
        largest = Math.max(largest, value);
      }
    }
    if (c.list === "inventory_docs") {
      if (a.status === "posted" && b.status === "posted" && (String(a.note ?? "") !== String(b.note ?? "") || !same(a.items ?? [], b.items ?? []))) {
        return "A posted count sheet's review note and counts cannot be altered.";
      }
      if (a.status === "posted" && c.after === undefined) {
        return "A posted count sheet cannot be deleted.";
      }
      if (b.status === "posted" && a.status !== "posted") sheets.push({ before: a, after: b });
    }
    if (c.list === "movements" && (a.type === "scrap" || b.type === "scrap")) needed.add("inventory_adjustment");
    if (onlyWorking(c)) needed.add("planning");
    else if (c.list === "sales_orders" && a.credit_block && !b.credit_block) needed.add("credit_release");
    else if (c.list === "receipts" && (b.kind ?? a.kind) === "production") needed.add("manufacturing");
    else if (c.list === "finance") { if (rec(c.before).closed_through !== rec(c.after).closed_through) needed.add("period_close"); }
    else if (!(c.list === "location_products" && onlyWorking(c))) needed.add(WORK[c.list] ?? (MASTER.has(c.list) ? "master_data" : "planning"));
  }

  const over = !!limits && (largest * 100 > limits.item_minor || correction * 100 > limits.document_minor);
  if (over && id && sheets.some((d) => [...list(d.before.items), ...list(d.after.items)].some((i) => i.counted_by === id))) {
    return `This stock correction is worth ${correction.toFixed(2)}, above the limit an owner set, and you counted it yourself. Another reviewer has to post it from the count sheet.`;
  }
  if (over && sheets.some((d) => !/Reviewed: \S/.test(String(d.after.note ?? "")))) {
    return `This stock correction is worth ${correction.toFixed(2)}, above the limit an owner set. A reviewer posts it from the count sheet, with the reason.`;
  }
  if (over) {
    const reviewers = limits!.reviewers ?? [];
    const keyId = low(id);
    const isReviewer = isKey
      ? Boolean(keyId) && reviewers.some((r) => { const g = low(r); return g === keyId || g === "key:*"; })
      : me !== "" && reviewers.some((r) => low(r) === me);
    if (!isReviewer) {
      return `This stock correction is worth ${correction.toFixed(2)}, above the limit an owner set. One of the reviewers has to post it: ${reviewers.join(", ") || "none is named"}.`;
    }
    if (!sheets.length) {
      return `This stock correction is worth ${correction.toFixed(2)}, above the limit an owner set. Post it from a count sheet with the reason.`;
    }
  }
  if (Object.keys(grants).length) {
    const keyId = low(id);
    const missing = [...needed].filter((op) => {
      const allowed = grants[op] ?? [];
      if (isKey) return !(Boolean(keyId) && allowed.some((e) => { const g = low(e); return g === keyId || g === "key:*"; }));
      return me === "" || !allowed.some((e) => low(e) === me);
    });
    if (missing.length) {
      return isKey
        ? `This API key has not been given this kind of work: ${missing.map((m) => m.replace(/_/g, " ")).join(", ")}. Ask an owner.`
        : `You have not been given this kind of work: ${missing.map((m) => m.replace(/_/g, " ")).join(", ")}. Ask an owner.`;
    }
  }
  return null;
}

/** New invoices carry who entered them, as signed in, whatever the browser said. */
export function stampEntrants(before: Doc, after: Doc, email: string): Doc {
  let out = after;
  for (const name of INVOICES) {
    const known = new Map(list(before[name]).map((r) => [r.id, r]));
    const rows = list(after[name]);
    const next = rows.map((r) => {
      const entered_by = known.has(r.id) ? known.get(r.id)!.entered_by : email;
      return r.entered_by === entered_by || (known.has(r.id) && entered_by === undefined) ? r : { ...r, entered_by };
    });
    if (next.some((r, i) => r !== rows[i])) out = { ...out, [name]: next };
  }
  return out;
}

/** A counted quantity carries who counted it, as signed in, whatever the browser said. */
export function stampCounts(before: Doc, after: Doc, id: string): Doc {
  const known = new Map(list(before.inventory_docs).map((d) => [d.id, d])), rows = list(after.inventory_docs), key = (i: Rec) => JSON.stringify([i.location, i.product, i.batch ?? null, i.stock_type ?? "unrestricted"]);
  const next = rows.map((d) => {
    const was = known.get(d.id), old = new Map(list(was?.items).map((i) => [key(i), i]));
    if (was && same(was, d)) return d;
    return { ...d, items: list(d.items).map((i) => {
      const o = old.get(key(i)), counted = i.counted ?? null, same_ = !!o && (o.counted ?? null) === counted;
      const by = counted === null ? null : same_ && (o!.counted_by ?? null) === (i.counted_by ?? null) ? o!.counted_by ?? null : id;
      return (i.counted_by ?? null) === by ? i : { ...i, counted_by: by };
    }) };
  });
  return next.some((r, i) => !same(r, rows[i])) ? { ...after, inventory_docs: next } : after;
}

/** Whoever releases an order or a blocked invoice is the person (or the key) that saves it, for what the order is worth
 *  in that save, whatever the browser said. */
export function stampReleases(before: Doc, after: Doc, who: string): Doc {
  const change = (doc: Doc, name: string, stamp: (r: Rec, was: Rec) => Rec): Doc => {
    const known = new Map(list(before[name]).map((r) => [r.id, r])), rows = list(after[name]), next = rows.map((r) => stamp(r, rec(known.get(r.id))));
    return next.some((r, i) => r !== rows[i]) ? { ...doc, [name]: next } : doc;
  };
  return change(change(after, "supplier_invoices", (r, was) => ((r.released_by || r.released_on) && r.released_by !== who && !(was.released_by === r.released_by && was.released_on === r.released_on) ? { ...r, released_by: who } : r)), "purchase_orders", (r, was) => {
    const had = new Set(list(was.approvals).map((a) => JSON.stringify(a)));
    const fresh = list(r.approvals).filter((a) => !had.has(JSON.stringify(a)));
    if (!fresh.length) return r;
    const value = orderValue(after as unknown as Dataset, r as unknown as PurchaseOrder);
    return fresh.some((a) => a.by !== who || a.value !== value) ? { ...r, approvals: list(r.approvals).map((a) => (fresh.includes(a) ? { ...a, by: who, value } : a)) } : r;
  });
}

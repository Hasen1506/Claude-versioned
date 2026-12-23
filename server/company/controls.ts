/**
 * The rules an owner sets on who may post what, checked on every save whichever way it arrives: grants per kind of
 * work, a closed accounting period, a second person for payments, and the size of stock corrections. Nothing is
 * enforced until an owner sets it. An owner sets the rules and is bound by them like everyone else.
 */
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

/** Why this save is not allowed, or null. */
export function refusal(before: Doc, changes: RecordChange[], email: string, isKey: boolean): string | null {
  const finance = rec(before.finance);
  const grants = rec(finance.control_roles) as Record<string, string[]>;
  const closed = String(finance.closed_through ?? "");
  const me = low(email);
  const needed = new Set<string>();
  let correction = 0, largest = 0;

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
        const entrant = low(c.before === undefined ? email : a.entered_by);
        if (!entrant) return `Nobody is recorded as having entered ${c.key}, so it cannot be paid while payments need a second person.`;
        if (me === entrant || me === low(b.released_by)) return "Someone other than the person who entered or released this invoice has to pay it.";
      }
      continue;
    }
    if (c.list === "movements" && closed && [a.date, b.date].some((d) => d && String(d) <= closed)) return `The books are closed up to ${closed}: date the posting after that.`;
    if (c.list === "movements" && c.before === undefined && b.type === "adjustment") {
      const value = Math.abs(Number(b.qty) * Number(b.standard_price ?? 0));
      correction += value;
      largest = Math.max(largest, value);
      needed.add("inventory_adjustment");
    }
    if (c.list === "movements" && b.type === "scrap") needed.add("inventory_adjustment");
    if (onlyWorking(c)) needed.add("planning");
    else if (c.list === "sales_orders" && a.credit_block && !b.credit_block) needed.add("credit_release");
    else if (c.list === "receipts" && (b.kind ?? a.kind) === "production") needed.add("manufacturing");
    else if (c.list === "finance") { if (rec(c.before).closed_through !== rec(c.after).closed_through) needed.add("period_close"); }
    else if (!(c.list === "location_products" && onlyWorking(c))) needed.add(WORK[c.list] ?? (MASTER.has(c.list) ? "master_data" : "planning"));
  }

  const limits = finance.inventory_count_limits as { item_minor: number; document_minor: number; reviewers?: string[] } | null | undefined;
  if (limits && (largest * 100 > limits.item_minor || correction * 100 > limits.document_minor) && !(limits.reviewers ?? []).some((r) => low(r) === me)) {
    return `This stock correction is worth ${correction.toFixed(2)}, above the limit an owner set. One of the reviewers has to post it: ${(limits.reviewers ?? []).join(", ") || "none is named"}.`;
  }
  if (!isKey && Object.keys(grants).length) {
    const missing = [...needed].filter((op) => !(grants[op] ?? []).some((e) => low(e) === me));
    if (missing.length) return `You have not been given this kind of work: ${missing.map((m) => m.replace(/_/g, " ")).join(", ")}. Ask an owner.`;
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

/** Whoever releases an order or a blocked invoice is the person (or the key) that saves it, whatever the browser said. */
export function stampReleases(before: Doc, after: Doc, who: string): Doc {
  const change = (doc: Doc, name: string, stamp: (r: Rec, was: Rec) => Rec): Doc => {
    const known = new Map(list(before[name]).map((r) => [r.id, r])), rows = list(after[name]), next = rows.map((r) => stamp(r, rec(known.get(r.id))));
    return next.some((r, i) => r !== rows[i]) ? { ...doc, [name]: next } : doc;
  };
  return change(change(after, "supplier_invoices", (r, was) => ((r.released_by || r.released_on) && r.released_by !== who && !(was.released_by === r.released_by && was.released_on === r.released_on) ? { ...r, released_by: who } : r)), "purchase_orders", (r, was) => {
    const had = new Set(list(was.approvals).map((a) => JSON.stringify(a)));
    return list(r.approvals).some((a) => !had.has(JSON.stringify(a)) && a.by !== who) ? { ...r, approvals: list(r.approvals).map((a) => (had.has(JSON.stringify(a)) ? a : { ...a, by: who })) } : r;
  });
}

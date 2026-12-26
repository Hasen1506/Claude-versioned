/** What is posted stays: an invoice or a goods movement is put right by cancelling or reversing it, never by deleting or
 *  rewriting it. Checked in the browser on every edit by hand, and on the server on every save. */
import type { Dataset } from "../types.ts";

type Rec = Record<string, unknown>;
interface Kind { name: string; id: (r: Rec) => string; how: string; to: [string, string]; book: string[]; once: string[] }

/** `book`: what the books are made from. `once`: may be filled in later, then stays. */
export const POSTED: Record<string, Kind> = {
  invoices: { name: "invoice", id: (r) => String(r.id ?? ""), how: "Cancel it under Selling, or credit it.", to: ["selling", "bill"],
    book: ["kind", "customer", "date", "entity", "lines", "tax_rate"], once: ["tax_split"] },
  supplier_invoices: { name: "supplier invoice", id: (r) => String(r.id ?? ""), how: "Cancel it under Buying.", to: ["buying", "invoices"],
    book: ["kind", "supplier", "date", "entity", "currency", "lines", "delivery_costs", "tax"], once: ["fx_rate"] },
  intercompany_invoices: { name: "inter-company invoice", id: (r) => String(r.id ?? ""), how: "Cancel it under Group companies.", to: ["group", "invoices"],
    book: ["kind", "seller", "buyer", "ship_from", "ship_to", "date", "lines", "split"], once: [] },
  movements: { name: "goods movement", id: (r) => String(r.id ?? ""), how: "Reverse it in the movement journal.", to: ["execution", "journal"],
    book: ["type", "date", "location", "product", "qty", "reference", "reversal_of"], once: ["unit_cost", "standard_price", "opening_standards"] },
};

const empty = (v: unknown) => v === null || v === undefined || v === "" || v === 0 || v === false;
const flat = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(flat).join(",")}]`;
  const o = v as Rec;
  return `{${Object.keys(o).filter((k) => !empty(o[k])).sort().map((k) => `${k}:${flat(o[k])}`).join(",")}}`;
};
const equal = (a: unknown, b: unknown) => a === b || (empty(a) && empty(b)) || flat(a) === flat(b);

/** It counts in the books: a record being filled in by hand does not, until it is of somebody and for something. */
function counts(list: string, r: Rec): boolean {
  if (!r.date) return false;
  if (list === "movements") return !!r.location && !!r.product && !!r.qty;
  const lines = Array.isArray(r.lines) ? (r.lines as Rec[]) : [];
  return !!(r.customer || r.supplier || r.seller) && lines.some((l) => !!l.qty);
}

/** Why `after` may not take the place of `before`, or null. */
export function postedProblem(before: Dataset, after: Dataset): string | null {
  for (const [list, kind] of Object.entries(POSTED)) {
    const was = (before as unknown as Rec)[list], is = (after as unknown as Rec)[list];
    if (was === is || !Array.isArray(was)) continue;
    const now = new Map<string, Rec>((Array.isArray(is) ? (is as Rec[]) : []).map((r) => [kind.id(r), r]));
    for (const old of was as Rec[]) {
      const id = kind.id(old), rec = now.get(id);
      if (!id || rec === old || !counts(list, old)) continue;
      const name = `${kind.name[0].toUpperCase()}${kind.name.slice(1)} ${id}`;
      if (!rec) return `${name} is posted and can't be deleted. ${kind.how}`;
      const changed = [...kind.book.filter((f) => !equal(old[f], rec[f])), ...kind.once.filter((f) => !empty(old[f]) && !equal(old[f], rec[f]))];
      if (changed.length) return `${name} is posted: its ${changed[0].replace(/_/g, " ")} can't be changed. ${kind.how}`;
      if (old.cancelled && !rec.cancelled) return `${name} is cancelled and stays so. Make a new one.`;
      const paid = (Array.isArray(old.payments) ? old.payments : []) as Rec[], pays = (Array.isArray(rec.payments) ? rec.payments : []) as Rec[];
      if (paid.some((p, i) => !["date", "amount", "discount"].every((f) => equal(p[f], pays[i]?.[f])))) return `A payment of ${name.replace(/^./, (c) => c.toLowerCase())} is posted and stays as it is. Take it back where it was recorded.`;
    }
  }
  return null;
}

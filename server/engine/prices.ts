/** What a line is sold for and the tax on it: the same rules for the server's invoices and for what the screens show
 *  before anything is saved. Nothing here needs the planning engine. */
import type { Dataset, S } from "../types.ts";
import { splitBetween } from "./gst.ts";

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** A price kept on a product or for a customer. 0 is what an unfilled row holds: it is no price, never "for nothing". */
export const kept = (price: number | null | undefined): number | null => price || null;

/** The price of one line: the customer's own price at the quantity bought (its scale), else the product's, less the
 *  customer's discounts. `own` is a price agreed for this line, where 0 means free. */
export function priceLine(ds: Dataset, customer: string, product: string, qty: number, own?: number | null): { net: number | null; list: number | null; discount: number } {
  const agreed = (ds.customer_prices ?? []).find((c) => c.customer === customer && c.product === product);
  const scale = [...(agreed?.scales ?? [])].filter((s) => qty >= s.from_qty - 1e-6).sort((a, b) => b.from_qty - a.from_qty)[0];
  const list = scale?.price ?? kept(agreed?.price) ?? kept((ds.products ?? []).find((p) => p.id === product)?.price);
  const all = (ds.customers ?? []).find((c) => c.customer === customer)?.discount ?? 0;
  const less = 1 - (1 - (agreed?.discount ?? 0)) * (1 - all);
  if (own != null) return { net: own, list, discount: list !== null && list > 0 ? Math.max(0, r6(1 - own / list)) : 0 };
  return list !== null ? { net: r6(list * (1 - less)), list, discount: r6(less) } : { net: null, list: null, discount: 0 };
}

/** The rate an invoice to this customer carries unless a line has its own. */
export const customerRate = (ds: Dataset, customer: string): number =>
  (ds.customers ?? []).find((c) => c.customer === customer)?.tax_rate ?? ds.sales?.tax_rate ?? 0;
/** The tax on a line: the customer's own rate (an exemption, an export) first, then the product's, then the company's. */
export const lineRate = (ds: Dataset, customer: string, product: string): number =>
  (ds.customers ?? []).find((c) => c.customer === customer)?.tax_rate ?? (ds.products ?? []).find((p) => p.id === product)?.tax_rate ?? ds.sales?.tax_rate ?? 0;

/** The tax on goods where the buyer has no rate of its own (a group company, a job worker). */
export const productRate = (ds: Dataset, product: string): number =>
  (ds.products ?? []).find((p) => p.id === product)?.tax_rate ?? ds.sales?.tax_rate ?? 0;

/** The tax on what a supplier bills: the supplier's own rate (one who charges none has 0) first, then the product's, then
 *  the purchasing settings'. `product` null: the bill's delivery costs. The page and the server's entry both go by it. */
export const buyingRate = (ds: Dataset, supplier: string | null, product: string | null): number =>
  (ds.vendors ?? []).find((v) => v.supplier === supplier)?.tax_rate
  ?? (product === null ? null : (ds.products ?? []).find((p) => p.id === product)?.tax_rate) ?? ds.purchasing?.tax_rate ?? 0;
/** What amounts at their rates come to in tax, each rate rounded on its own as a bill shows it. */
export function taxOf(lines: { amount: number; rate: number }[], round: (n: number) => number): number {
  const at = new Map<number, number>();
  for (const l of lines) at.set(l.rate, (at.get(l.rate) ?? 0) + l.amount);
  return round([...at].reduce((t, [rate, base]) => t + round(base * rate), 0));
}

/** How tax to this customer is shown with the GST split: CGST and SGST within the company's state, else IGST. */
export function taxSplit(ds: Dataset, customer: string): "" | "cgst_sgst" | "igst" {
  if (ds.sales?.tax_split !== "gst") return "";
  return splitBetween({ tax_id: ds.settings?.company_tax_id, region: ds.settings?.company_region }, (ds.locations ?? []).find((l) => l.id === customer));
}

/** Tax per rate on amounts at their rates, in the parts the invoice shows. */
export function taxParts(lines: { amount: number; rate: number }[], split: string | null | undefined, round: (n: number) => number): S["TaxPart"][] {
  const at = new Map<number, number>(), parts: S["TaxPart"][] = [];
  for (const l of lines) at.set(l.rate, (at.get(l.rate) ?? 0) + l.amount);
  for (const [rate, base] of [...at].sort((a, b) => a[0] - b[0])) {
    if (rate <= 0) continue;
    const tax = round(base * rate), row = (name: string, share: number, amount: number) => parts.push({ name, rate: r6(rate * share), base: round(base), amount });
    if (split === "cgst_sgst") {
      // Invariant: CGST + SGST === tax (matching inter-state IGST total and golden tests TAX-01/TAX-03); CGST takes the odd minor unit via round(tax / 2).
      const half = round(tax / 2);
      row("CGST", 0.5, half);
      row("SGST", 0.5, round(tax - half));
    } else row(split === "igst" ? "IGST" : "Tax", 1, tax);
  }
  return parts;
}

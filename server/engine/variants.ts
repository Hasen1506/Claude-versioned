/** Made-to-order variants: a made product, the options the company offers on it, and what one combination costs,
 *  sells for and when it can be there. The options are entered by the company (`variant_options`). Cost comes from the
 *  parts and the routing, the date from the same check that promises every other order. Nothing is assumed. */
import { Refused } from "../refused.ts";
import type { Dataset, S } from "../types.ts";
import { sellingPriceOf } from "./core.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { needs } from "./plan/structure.ts";
import { salesOrder } from "./orders.ts";
import { runPromise } from "./planning.ts";
import { unitValues } from "./unitvalue.ts";

export type VariantsView = S["VariantsView"];
export type VariantConfig = S["VariantConfig"];
type Option = S["VariantOption"];
type Source = NonNullable<Dataset["production_sources"]>[number];
export interface VariantRequest { product?: string; selections?: Record<string, string>; qty?: number; customer?: string; due_date?: string | null; note?: string }

const MARK = "-CFG-";
const r2 = (n: number) => Math.round(n * 100) / 100, r4 = (n: number) => Math.round(n * 1e4) / 1e4;
const no = (message: string): never => { throw new Refused(message, 422); };
const optionsOf = (ds: Dataset, product: string): Option[] => (ds.variant_options ?? []).filter((o) => o.product === product);
/** The recipe a variant is made from: the base product's first one. */
const recipeOf = (ds: Dataset, product: string): Source | undefined =>
  (ds.production_sources ?? []).filter((p) => p.product === product).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0];

export function buildVariantsView(ds: Dataset): VariantsView {
  const name = new Map([...(ds.products ?? []), ...(ds.locations ?? [])].map((x) => [x.id, x.name || x.id]));
  const products = (ds.products ?? []).filter((p) => !p.id.includes(MARK) && p.type !== "RM" && p.type !== "PKG").flatMap((p) => {
    const recipe = recipeOf(ds, p.id);
    if (!recipe) return [];
    const groups = new Map<string, Option[]>();
    for (const o of optionsOf(ds, p.id)) groups.set(o.group, [...(groups.get(o.group) ?? []), o]);
    return [{ product: p.id, name: p.name || p.id, plant: recipe.location, plant_name: name.get(recipe.location) ?? recipe.location,
      groups: [...groups].map(([group, options]) => ({ group, options })) }];
  });
  return {
    currency: ds.settings.currency ?? "INR",
    products: products.sort((a, b) => Number(b.groups.length > 0) - Number(a.groups.length > 0) || a.name.localeCompare(b.name)),
    customers: (ds.locations ?? []).filter((l) => l.type === "customer").map((l) => ({ id: l.id, name: l.name || l.id })),
    orders: (ds.demand ?? []).filter((d) => d.kind === "sales_order" && d.product.includes(MARK)).map((d) => ({
      order: d.id ?? "", product: d.product, name: name.get(d.product) ?? d.product, customer: name.get(d.location) ?? d.location, qty: d.qty, due_date: d.date,
      price: sellingPriceOf(ds, d.location, d.product, d.price ?? null) })),
  };
}

/** The dataset with the chosen variant in it: its product, recipe and routes. All standard = the base product itself. */
function withVariant(ds: Dataset, req: VariantRequest): { dataset: Dataset; product: string; chosen: Option[]; recipe: Source } {
  const base = (ds.products ?? []).find((p) => p.id === req.product) ?? no("Choose the product to configure.");
  const recipe = recipeOf(ds, base.id) ?? no(`${base.name || base.id} has no recipe, so a variant of it can't be made.`);
  const all = optionsOf(ds, base.id), chosen: Option[] = [];
  for (const [group, code] of Object.entries(req.selections ?? {})) {
    if (!code) continue;
    chosen.push(all.find((o) => o.group === group && o.code === code) ?? no(`${base.name || base.id} has no option ${code} in ${group}.`));
  }
  if (!chosen.length) return { dataset: ds, product: base.id, chosen, recipe };
  chosen.sort((a, b) => all.indexOf(a) - all.indexOf(b));
  const id = `${base.id}${MARK}${chosen.map((o) => o.code).join("-")}`;
  const out = recipe.output_qty ?? 1, factor = chosen.reduce((f, o) => f * (o.material_factor ?? 1), 1);
  const components = (recipe.components ?? []).map((c) => ({ ...c, qty: r4(c.qty * factor) }));
  for (const o of chosen) {
    if (!o.add_product || !(Number(o.add_qty) > 0)) continue;
    const there = components.find((c) => c.product === o.add_product && !c.fixed_qty);
    if (there) there.qty = r4(there.qty + o.add_qty! * out);
    else components.push({ product: o.add_product, qty: r4(o.add_qty! * out), scrap: 0 } as (typeof components)[number]);
  }
  const own = recipe as Source & { unit_cost?: number }, extra = chosen.reduce((s, o) => s + (o.cost_delta ?? 0), 0);
  const priceDelta = chosen.reduce((s, o) => s + (o.price_delta ?? 0), 0);
  const mine: Source & { unit_cost?: number } = { ...structuredClone(own), id: `PS-${id}`, product: id, components, bom_alternatives: [], co_products: [], unit_cost: undefined,
    conversion_cost_per_unit: r2((own.conversion_cost_per_unit ?? 0) + extra) };
  const product = { ...base, id, name: `${base.name || base.id}, ${chosen.map((o) => o.name).join(", ")}`, standard_cost: null,
    price: base.price == null ? null : r2(base.price + priceDelta) };
  const existingCustomerPrices = ds.customer_prices ?? [];
  const overridden = new Set(existingCustomerPrices.filter((cp) => cp.product === id).map((cp) => cp.customer));
  const inheritedCustomerPrices = existingCustomerPrices
    .filter((cp) => cp.product === base.id && !overridden.has(cp.customer))
    .map((cp) => ({
      ...cp,
      product: id,
      ...(cp.price == null ? {} : { price: r2(cp.price + priceDelta) }),
      ...(cp.scales?.length ? { scales: cp.scales.map((sc) => ({ ...sc, price: r2(sc.price + priceDelta) })) } : {}),
    }));
  const same = (x: { id: string }) => x.id !== id && x.id !== mine.id;
  const place = { location: recipe.location, product: id, on_hand: 0, strategy: "MTO", procurement: "make" } as NonNullable<Dataset["location_products"]>[number];
  return { product: id, chosen, recipe, dataset: { ...ds,
    products: [...(ds.products ?? []).filter(same), product as NonNullable<Dataset["products"]>[number]],
    production_sources: [...(ds.production_sources ?? []).filter(same), mine],
    location_products: (ds.location_products ?? []).some((x) => x.location === recipe.location && x.product === id) ? ds.location_products : [...(ds.location_products ?? []), place],
    ...(inheritedCustomerPrices.length ? { customer_prices: [...existingCustomerPrices, ...inheritedCustomerPrices] } : {}),
    // every route that carries the product carries its variant
    lanes: (ds.lanes ?? []).map((l) => (l.products?.includes(base.id) && !l.products.includes(id) ? { ...l, products: [...l.products, id] } : l)) } };
}

export function configureVariant(ds: Dataset, req: VariantRequest): VariantConfig {
  const qty = Number(req.qty);
  if (!(qty > 0)) no("Enter how many the customer wants.");
  const { dataset, product, chosen, recipe } = withVariant(ds, req), worth = unitValues(dataset);
  const source = (dataset.production_sources ?? []).find((p) => p.product === product && p.location === recipe.location)!;
  const names = new Map((dataset.products ?? []).map((p) => [p.id, p.name || p.id])), data = canonicalPlanInput(dataset);
  const parts = needs(data, data.productionSourceById.get(source.id)!, data.settings.planning_start).map((n) => {
    const place = n.location || source.location, required = r4(n.per_unit * qty + n.per_order), v = worth(place, n.product);
    return { product: n.product, name: names.get(n.product) ?? n.product, added: chosen.some((o) => o.add_product === n.product), per_unit: r4(required / qty), required,
      on_hand: (dataset.location_products ?? []).find((x) => x.location === place && x.product === n.product)?.on_hand ?? 0, unit_cost: v.basis === "none" ? null : v.value };
  });
  const missing = parts.filter((p) => p.unit_cost === null).map((p) => p.name), unit = worth(source.location, product);
  const cost = missing.length || unit.basis === "none" ? null : unit.value, price = sellingPriceOf(dataset, req.customer ?? "", product);
  const asked = req.due_date || dataset.settings.planning_start;
  const check = req.customer ? runPromise(dataset, "check", [{ id: "", location: req.customer, product, qty, date: asked, priority: 3, kind: "sales_order" }] as never) : null;
  const p = check?.checked, whole = p && p.unconfirmed < 1e-6 && p.lines.length;
  return { product, name: names.get(product) ?? product, plant: source.location, qty, unit_cost: cost, unit_price: price,
    margin: cost === null || !price ? null : r4((price - cost) / price), missing_costs: missing, parts,
    date: whole ? p.lines.map((l) => l.date).sort().at(-1)! : null,
    date_note: !req.customer ? "Choose the customer to see the date." : whole ? "" : check?.issues.find((i) => i.severity === "error")?.message ?? p?.reason ?? "The plan can't promise all of it." };
}

export function commitVariantOrder(ds: Dataset, req: VariantRequest) {
  const cfg = configureVariant(ds, req);
  if (!req.customer) no("Choose the customer.");
  const { dataset, product, chosen } = withVariant(ds, req);
  const note = [chosen.map((o) => `${o.group}: ${o.name}`).join("; "), req.note?.trim()].filter(Boolean).join(". ");
  const r = salesOrder(dataset, { action: "accept", order: { location: req.customer, product, qty: cfg.qty, date: req.due_date || cfg.date || no(`There is no date to promise: ${cfg.date_note} Enter the date the customer wants.`), note } as never });
  return { ok: true, message: r.report.message, order: r.report.order, dataset: r.dataset!, view: buildVariantsView(r.dataset!) };
}

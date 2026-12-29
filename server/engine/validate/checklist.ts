// What is still missing before the first plan.
import type { SetupItem } from "../../types.ts";
import { type Rec, type SetAside, at, plus, STOCKING, counts, key, unkey, list, num } from "./lookup.ts";
import { runRules } from "./rules.ts";
import { needs, supplyOptions } from "./network.ts";
import { LEFT_OUT } from "./unfinished.ts";

// ---------------- what is still missing -------------------------------------------------------------------------------
// The rules answer "is anything wrong?". This answers "what haven't I done yet?", which they cannot: an empty company
// has nothing wrong with it and nothing to plan. One plain sentence each, with the screen that fixes it.

const TYPE_WORD: Record<string, [string, string]> = {
  plant: ["plant", "plants"], dc: ["distribution centre", "distribution centres"], warehouse: ["warehouse", "warehouses"],
  store: ["store", "stores"], supplier: ["supplier", "suppliers"], customer: ["customer", "customers"],
  subcontractor: ["subcontractor", "subcontractors"],
};
const plural = (n: number) => (n !== 1 ? "s" : "");

export function checklist(_ds: Rec, found: ReturnType<typeof runRules>, aside: SetAside[]): SetupItem[] {
  const out: SetupItem[] = [];
  const add = (step: string, status: SetupItem["status"], text: string, label?: string, route?: string[]) =>
    out.push({ step, status, text, action: label && route ? { label, route } : null });
  const { ix, graph } = found;
  const locations = ix.l("locations"), products = ix.l("products"), demand = ix.l("demand"), history = ix.l("history");
  const sources = ix.l("production_sources"), resources = ix.l("resources"), npi = ix.l("npi");
  const locName = (id: string) => ix.locations.get(id)?.name || id;
  const prodName = (id: string) => ix.products.get(id)?.name || id;

  const s = ix.settings;
  const start: string = s.planning_start;
  const lastDay = plus(start, s.horizon_days - 1);
  const live = (r: Rec) => (!r.valid_to || r.valid_to >= start) && (!r.valid_from || r.valid_from <= lastDay);
  const n = s.default_lot_periods, unit = s.bucket;
  const cover = s.default_lot_policy === "L4L" ? "exactly what's needed" : n === 1 ? `a ${unit}'s need` : `${n} ${unit}s' need`;
  const name = String(s.company_name).trim();
  if (name === "" || name.toLowerCase() === "my company") {
    add("company", "check", "Name your company, and check its currency, planning start and working week.", "Open your company", ["setup", "company"]);
  } else {
    const d = new Date(at(start));
    const date = `${d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" })} ${start.slice(8, 10)} ${d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
    add("company", "done", `${s.company_name}: ${s.currency}, planning from ${date}, each order covers ${cover}.`, "Open your company", ["setup", "company"]);
  }

  if (!locations.some((l) => STOCKING.includes(l.type))) {
    add("places", "todo", "Add the places where you make or keep stock: plants, warehouses, distribution centres or stores. Suppliers and customers come next.", "Add places", ["setup", "network"]);
  } else {
    const byType = [...counts(locations.map((l) => l.type as string))].map(([t, k]) => `${k} ${(TYPE_WORD[t] ?? [t, t])[k !== 1 ? 1 : 0]}`);
    add("places", "done", `${locations.length} place${plural(locations.length)}: ${byType.join(", ")}.`, "Open the network", ["setup", "network"]);
  }

  const sold = products.filter((p) => p.type === "FG");
  if (!products.length) add("products", "todo", "Add the products you sell, and the parts and materials they are made from.", "Add products", ["setup", "products"]);
  else if (!sold.length) add("products", "todo", "No product is marked as a finished good, so nothing is sold. Set the type of what you sell to “finished good”.", "Open products", ["setup", "products"]);
  else add("products", "done", `${products.length} product${plural(products.length)}, ${sold.length} of them sold.`, "Open products", ["setup", "products"]);

  const usedHistory = history.filter((h) => h.date < start && h.qty > 0);
  const demanded = new Set<string>([...demand.filter((d) => d.qty > 0), ...usedHistory, ...npi].map((d) => d.product));
  const idle = sold.filter((p) => !demanded.has(p.id));
  if (sold.length && idle.length === sold.length) {
    add("demand", "todo", "Nothing to plan yet: no product has any demand. Enter the quantities you expect to sell (a demand plan), or upload sales history to forecast from.", "Add demand", ["demand"]);
  } else {
    for (const p of idle) add("demand", "check", `${prodName(p.id)} has no demand and no sales history, so the plan makes none of it.`, "Add demand", ["demand"]);
    if (sold.length && !idle.length) {
      const rows = demand.filter((d) => d.qty > 0).length;
      const parts = [
        `${rows} demand row${plural(rows)}`,
        ...(usedHistory.length ? [`${usedHistory.length} rows of sales history`] : []),
        ...(npi.length ? [`${npi.length} new-product rule${plural(npi.length)}`] : []),
      ];
      add("demand", "done", `Every sold product has demand (${parts.join(", ")}).`, "Open demand", ["demand"]);
    }
  }

  // supply: every place that needs a product must be able to get it
  const needed = new Map<string, string>();   // node → why it is needed
  for (const k of graph.nodes.keys()) needed.set(k, "");
  for (const ps of sources) {
    if (!ix.locations.has(ps.location)) continue;
    for (const need of needs(ix, ps)) {
      const k = key(need.location || ps.location, need.product);
      if (ix.products.has(need.product) && !needed.get(k)) needed.set(k, `a component of ${prodName(ps.product)}`);
    }
  }
  const liveSources = sources.filter(live);
  const liveBuys = ix.l("purchasing_sources").filter((pu) => live(pu) && !ix.blocked(pu));
  const coMade = new Set(liveSources.flatMap((ps) => list(ps.co_products).map((c) => key(ps.location, c.product))));
  let missing = 0;
  const unsupplied = new Set<string>();
  for (const [k, why] of needed) {
    const [loc, prod] = unkey(k);
    const t = ix.type(loc);
    if (!t || t === "supplier" || t === "customer" || coMade.has(k)) continue;
    const opts = graph.options.get(k) ?? supplyOptions(ix, loc, prod);
    if (opts.some((o) => o.kind === "transfer" || live(o.source))) continue;
    missing++;
    unsupplied.add(prod);
    const stock: number = ix.lps.get(k)?.on_hand ?? 0;
    add("supply", "todo", `${prodName(prod)} at ${locName(loc)}${why ? ` (${why})` : ""} has no way to be supplied: it is not made there, bought for there, or shipped there${stock ? `, so only the ${num(stock)} on hand can be used.` : "."}`,
      "Set up how it is supplied", ["setup", "product", prod, loc]);
  }
  for (const p of sold) {
    // said already for the place that needs it
    if (demanded.has(p.id) && !unsupplied.has(p.id) && !liveSources.some((ps) => ps.product === p.id || list(ps.co_products).some((c) => c.product === p.id))
      && !liveBuys.some((pu) => pu.product === p.id)) {
      missing++;
      add("supply", "todo", `${prodName(p.id)} is neither made nor bought anywhere.`, "Set up how it is supplied", ["setup", "product", p.id]);
    }
  }
  // a loop stops planning, so this step must not say done
  for (const cyc of graph.cycles) {
    missing++;
    const path = cyc.map((c) => `${prodName(c.prod)} at ${locName(c.loc)}`).join(" → ");
    add("supply", "todo", `Supply goes round in a circle (${path}), so nothing can be planned there. Remove the reverse route or limit the products the route carries.`,
      "Fix the route", ["setup", "product", cyc[0].prod, cyc[0].loc]);
  }
  if (!missing && needed.size) add("supply", "done", "Every product can reach every place that needs it.", "Open the network", ["setup", "network"]);

  for (const ps of sources) {
    if (!ix.locations.has(ps.location) || !ix.products.has(ps.product)) continue;
    const what = `${prodName(ps.product)} at ${locName(ps.location)}`;
    const route = ["setup", "product", ps.product, ps.location];
    if (!list(ps.components).length) add("making", "info", `${what} is made from nothing: it has no bill of material, so no parts are planned for it.`, "Open how it is made", route);
    if (!list(ps.operations).length) {
      const days: number | undefined = ps.fixed_lead_time_workdays ?? ps.lead_time_days;
      add("making", days == null ? "check" : "info", `${what} has no routing: no machine time is planned for it${days == null ? ", and it takes no time to make." : `, and it takes ${num(days)} working days.`}`, "Add a routing", route);
    }
  }
  if (sources.length && !resources.length && locations.some((l) => l.type === "plant")) {
    add("making", "check", "No machines, lines or crews are defined, so capacity is not checked.", "Add a resource", ["data", "resources"]);
  }
  if (sources.length && !out.some((i) => i.step === "making" && (i.status === "check" || i.status === "todo"))) {
    add("making", "done", `${sources.length} way${plural(sources.length)} of making products, on ${resources.length} resource${plural(resources.length)}.`, "Open production sources", ["data", "production_sources"]);
  }

  if (locations.length && !ix.l("location_products").some((lp) => lp.on_hand > 0) && !ix.l("movements").length) {
    add("stock", "info", "No stock on hand is entered anywhere, so the plan assumes every place starts empty.", "Count stock on hand", ["execution", "count"]);
  }

  const cpProducts = new Set(ix.l("customer_prices").filter((cp) => cp.price > 0 || list(cp.scales).length).map((cp) => cp.product));
  const unpriced = sold.filter((p) => {
    if (!demanded.has(p.id) || p.price > 0 || cpProducts.has(p.id)) return false;
    const posDem = demand.filter((d) => d.product === p.id && d.qty > 0);
    return !(posDem.length > 0 && posDem.every((d) => d.price != null));
  });
  if (unpriced.length) {
    const names = unpriced.slice(0, 4).map((p) => prodName(p.id)).join(", ") + (unpriced.length > 4 ? ` and ${unpriced.length - 4} more` : "");
    const one = unpriced.length === 1;
    add("prices", "info", `${names} ${one ? "has" : "have"} no selling price, so revenue and margin leave ${one ? "it" : "them"} out.`, "Enter prices", ["setup", "products"]);
  }

  for (const a of aside) {
    add("unfinished", "check", `${a.rule ? `A rule of ${a.label}` : `${LEFT_OUT[a.collection][1]} ${a.label}`} is left out until it is finished: ${a.reason}.`, "Finish it", ["data", a.collection, a.object_id.replaceAll("/", "|")]);
  }
  return out;
}

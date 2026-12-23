// Who supplies whom, circles in that, and lead times for the shelf-life check.
import { type Rec, type Index, list, key } from "./lookup.ts";

// ---------------- the supply network --------------------------------------------------------------------------------
type Node = { loc: string; prod: string };
type Option = { kind: "make" | "buy" | "transfer"; source: Rec; ups: string[]; priority: number; quota?: number | null };

/** The parts a production source draws, phantoms passed through (every alternative's lines). */
export function needs(ix: Index, ps: Rec, seen: string[] = []): { product: string; location?: string }[] {
  const lines = [...list(ps.components), ...list(ps.bom_alternatives).flatMap((a) => list(a.components))];
  return lines.flatMap((c) => {
    const lp = ix.lps.get(key(ps.location, c.product));
    const phantom = lp?.phantom && !seen.includes(c.product)
      ? [...(ix.makesAt.get(key(ps.location, c.product)) ?? [])].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0]
      : undefined;
    return phantom ? needs(ix, phantom, [...seen, c.product]) : [{ product: String(c.product), location: lp?.withdraw_from || undefined }];
  });
}

const KIND_RANK = { make: 0, transfer: 1, buy: 2 };
export const carries = (ln: Rec, prod: string) => !ln.products?.length || ln.products.includes(prod);

export function supplyOptions(ix: Index, loc: string, prod: string): Option[] {
  const proc = ix.lps.get(key(loc, prod))?.procurement ?? "any";
  const out: Option[] = [];
  const option = (kind: Option["kind"], source: Rec, ups: string[], quota: number | null | undefined) =>
    out.push({ kind, source, ups, priority: source.priority ?? 1, quota });
  if (proc !== "external") {
    for (const ps of ix.makesAt.get(key(loc, prod)) ?? []) {
      option("make", ps, needs(ix, ps).map((n) => key(n.location || loc, n.product)), ps.quota);
    }
  }
  if (proc !== "make") {
    for (const pu of ix.buysAt.get(key(loc, prod)) ?? []) {
      // a share of 1 is the form's "all of it", not a quota
      if (!ix.blocked(pu)) option("buy", pu, [], pu.quota ?? (pu.share < 1 ? pu.share : null));
    }
    for (const ln of ix.lanesInto.get(loc) ?? []) {
      const from = ix.type(ln.origin);
      if (carries(ln, prod) && from !== "supplier" && from !== "customer") option("transfer", ln, [key(ln.origin, prod)], ln.quota);
    }
  }
  return out.sort((a, b) => a.priority - b.priority || KIND_RANK[a.kind] - KIND_RANK[b.kind] || String(a.source.id).localeCompare(String(b.source.id)));
}

export function buildGraph(ix: Index) {
  const nodes = new Map<string, Node>();
  const queue: string[] = [];
  const add = (loc: string, prod: string) => {
    const k = key(loc, prod);
    if (!nodes.has(k)) { nodes.set(k, { loc, prod }); queue.push(k); }
    return k;
  };
  const seed = (r: Rec, supplierOk = false) => {
    const t = ix.type(r.location);
    if (t && ix.products.has(String(r.product)) && (t !== "supplier" || supplierOk)) add(r.location, r.product);
  };
  ix.l("demand").forEach((d) => seed(d));
  ix.l("location_products").forEach((lp) => seed(lp));
  ix.l("receipts").forEach((r) => seed(r, true));

  const options = new Map<string, Option[]>();
  const consumers = new Set<string>();
  const needsFirst = new Map<string, Set<string>>();   // node → the nodes that must be planned after it
  const edge = (from: string, to: string) => (needsFirst.get(from) ?? needsFirst.set(from, new Set()).get(from)!).add(to);
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i];
    const { loc, prod } = nodes.get(k)!;
    const opts = supplyOptions(ix, loc, prod);
    options.set(k, opts);
    const lp = ix.lps.get(k);
    if (lp?.follow_up && lp.discontinued_on && ix.products.has(lp.follow_up)) edge(add(loc, lp.follow_up), k);
    for (const o of opts) {
      if (o.kind === "buy") continue;
      if (o.kind === "make") {
        for (const co of list(o.source.co_products)) if (ix.products.has(co.product)) edge(add(loc, co.product), k);
      }
      for (const up of o.ups) {
        const [l, p] = up.split("\u0000");
        add(l, p);
        consumers.add(up);
        edge(k, up);
      }
    }
  }
  return { nodes, options, consumers, cycles: cycles(nodes, needsFirst) };
}

/** Loops in the network: strongly connected groups of more than one node, or a node that needs itself (Tarjan). */
function cycles(nodes: Map<string, Node>, next: Map<string, Set<string>>): Node[][] {
  const seen = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), stack: string[] = [];
  const out: Node[][] = [];
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const start of [...nodes.keys()].sort(order)) {
    if (seen.has(start)) continue;
    const work: { v: string; ups: string[]; i: number }[] = [];
    const visit = (v: string) => {
      seen.set(v, seen.size);
      low.set(v, seen.get(v)!);
      stack.push(v);
      on.add(v);
      work.push({ v, ups: [...(next.get(v) ?? [])].sort(order), i: 0 });
    };
    visit(start);
    while (work.length) {
      const top = work[work.length - 1];
      if (top.i < top.ups.length) {
        const w = top.ups[top.i++];
        if (!seen.has(w)) visit(w);
        else if (on.has(w)) low.set(top.v, Math.min(low.get(top.v)!, seen.get(w)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v)!, low.get(top.v)!));
      if (low.get(top.v) === seen.get(top.v)) {
        const group = stack.splice(stack.indexOf(top.v));
        group.forEach((w) => on.delete(w));
        if (group.length > 1 || next.get(top.v)?.has(top.v)) out.push(group.sort(order).map((k) => nodes.get(k)!));
      }
    }
  }
  return out;
}

// ---------------- calendars and lead times (for the shelf-life check) -------------------------------------------------
function workdaysPerWeek(ix: Index, loc: string): number {
  const id = ix.locations.get(loc)?.calendar || ix.settings.default_calendar;
  const cal = ix.l("calendars").find((c) => c.id === id);
  return Math.max(1, cal?.workdays?.length ?? 7);
}

export function leadTimeDays(ix: Index, loc: string, prod: string, o: Option): number {
  const gr = ix.lps.get(key(loc, prod))?.gr_processing_days ?? 0;
  const mode = (ln: Rec | undefined) => list(ln?.modes).find((m) => m.default) ?? list(ln?.modes)[0];
  const perWeek = (l: string, days: number) => (days * 7) / workdaysPerWeek(ix, l);
  if (o.kind === "buy") {
    const lane = ix.l("lanes").find((ln) => ln.origin === o.source.supplier && ln.destination === loc && carries(ln, prod));
    return perWeek(loc, ix.ds.purchasing?.processing_workdays ?? 0) + (o.source.lead_time_days ?? 0) + (mode(lane)?.transit_days ?? 0) + gr;
  }
  if (o.kind === "transfer") {
    const from = ix.locations.get(o.source.origin);
    const handling = (from?.loading_workdays ?? 0) + Math.max(from?.pick_pack_workdays ?? 0, o.source.transport_planning_workdays ?? 0);
    return perWeek(o.source.origin, handling) + (mode(o.source)?.transit_days ?? 0) + gr;
  }
  let days = o.source.fixed_lead_time_workdays ?? o.source.lead_time_days;
  if (days == null) {
    days = list(o.source.operations).reduce((sum, op) => {
      const r = ix.resources.get(String(op.resource));
      const perDay = (r?.hours_per_shift ?? 8) * (r?.shifts_per_day ?? 1);
      return sum + Math.ceil(((op.setup_hours ?? 0) + (op.run_hours_per_unit ?? 0)) / perDay - 1e-9) + (op.queue_workdays ?? 0);
    }, 0);
  }
  return perWeek(loc, days) + gr;
}

// The supply network as a graph (port of scp/network): planning nodes, how each can be supplied, low-level codes.
import { cmp, nodeKey, nodeLoc, nodeProd, type Data, type Node } from "./model.ts";
import { needs } from "./structure.ts";

export type OptionKind = "make" | "buy" | "transfer";

export interface SupplyOption {
  kind: OptionKind;
  source_id: string;
  node: Node;
  upstream: Node[]; // component nodes (make), origin node (transfer), supplier node (buy)
  priority: number;
  quota: number | null;
}

export interface NetworkGraph {
  nodes: Node[];
  options: Map<Node, SupplyOption[]>;
  consumers: Map<Node, Set<Node>>;
  suppliersOf: Map<Node, Set<Node>>;
  llc: Map<Node, number>;
  cycles: Node[][];
  order: Node[]; // planning order: ascending low-level code
  after: Map<Node, Set<Node>>; // what has to be planned before a node: everything that may ask it for something
}

const KIND_RANK: Record<OptionKind, number> = { make: 0, transfer: 1, buy: 2 };
const byRank = (a: SupplyOption, b: SupplyOption) =>
  a.priority - b.priority || KIND_RANK[a.kind] - KIND_RANK[b.kind] || cmp(a.source_id, b.source_id);

/** Every way a node can be replenished, ranked by priority then make < transfer < buy. */
export function supplyOptions(ds: Data, node: Node): SupplyOption[] {
  const loc = nodeLoc(node);
  const prod = nodeProd(node);
  const proc = ds.locationProductByKey.get(node)?.procurement ?? "any";
  const out: SupplyOption[] = [];
  if (proc !== "external") {
    for (const ps of ds.makesAt.get(node) ?? []) {
      const upstream = needs(ds, ps).map((n) => nodeKey(n.location || loc, n.product));
      out.push({ kind: "make", source_id: ps.id, node, upstream, priority: ps.priority, quota: ps.quota });
    }
  }
  if (proc === "make") return out.sort(byRank);
  for (const pu of ds.buysAt.get(node) ?? []) {
    if (!ds.sourceBlocked(pu)) {
      out.push({ kind: "buy", source_id: pu.id, node, upstream: [nodeKey(pu.supplier, prod)], priority: pu.priority, quota: pu.quota });
    }
  }
  for (const ln of ds.lanesInto.get(loc) ?? []) {
    if (ln.products && !ln.products.includes(prod)) continue;
    const otype = ds.locationType(ln.origin);
    if (otype === null || otype === "supplier" || otype === "customer") continue; // supplier lanes carry purchases
    out.push({ kind: "transfer", source_id: ln.id, node, upstream: [nodeKey(ln.origin, prod)], priority: ln.priority, quota: ln.quota });
  }
  return out.sort(byRank);
}

/** Nodes that exist regardless of sourcing: demand points, maintained records and nodes with receipts. */
export function seedNodes(ds: Data): Node[] {
  const seen = new Set<Node>();
  const add = (loc: string, prod: string, supplierOk = false) => {
    const t = ds.locationType(loc);
    if (t === null || !ds.productById.has(prod) || (t === "supplier" && !supplierOk)) return;
    seen.add(nodeKey(loc, prod));
  };
  for (const d of ds.demand) add(d.location, d.product);
  for (const lp of ds.location_products) add(lp.location, lp.product);
  for (const r of ds.receipts) add(r.location, r.product, true);
  return [...seen];
}

const memo = new WeakMap<Data, NetworkGraph>();

/** Expand upstream from the seed nodes through every supply option (once per dataset). */
export function buildGraph(ds: Data): NetworkGraph {
  let g = memo.get(ds);
  if (!g) memo.set(ds, (g = build(ds)));
  return g;
}

const into = (m: Map<Node, Set<Node>>, k: Node, v: Node) => {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
};

function build(ds: Data): NetworkGraph {
  const options = new Map<Node, SupplyOption[]>();
  const consumers = new Map<Node, Set<Node>>();
  const suppliersOf = new Map<Node, Set<Node>>();
  const queue = seedNodes(ds);
  const known = new Set(queue);
  const push = (n: Node) => {
    if (!known.has(n)) {
      known.add(n);
      queue.push(n);
    }
  };
  const after: [Node, Node][] = []; // co-product after its main product, follow-up after the discontinued one
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    const opts = supplyOptions(ds, node);
    options.set(node, opts);
    const lp = ds.locationProductByKey.get(node);
    if (lp?.follow_up && lp.discontinued_on !== null && ds.productById.has(lp.follow_up)) {
      const fn = nodeKey(nodeLoc(node), lp.follow_up);
      after.push([node, fn]);
      push(fn);
    }
    for (const o of opts) {
      if (o.kind === "buy") continue; // supplier nodes are leaves, not planned
      if (o.kind === "make") {
        for (const co of ds.productionSourceById.get(o.source_id)!.co_products) {
          if (!ds.productById.has(co.product)) continue;
          const cn = nodeKey(nodeLoc(node), co.product);
          after.push([node, cn]);
          push(cn);
        }
      }
      for (const up of o.upstream) {
        into(consumers, up, node);
        into(suppliersOf, node, up);
        push(up);
      }
    }
  }
  const nodes = queue;
  // the ordering edges count only for the planning order, not as supply
  const orderCons = new Map([...consumers].map(([k, v]) => [k, new Set(v)]));
  const orderSups = new Map([...suppliersOf].map(([k, v]) => [k, new Set(v)]));
  for (const [main, co] of after) {
    into(orderCons, co, main);
    into(orderSups, main, co);
  }
  const { llc, cycles } = lowLevelCodes(nodes, orderCons, orderSups);
  const order = nodes.filter((n) => llc.has(n)).sort((a, b) => llc.get(a)! - llc.get(b)! || cmp(a, b));
  return { nodes, options, consumers, suppliersOf, llc, cycles, order, after: orderCons };
}

/** Products put in an order that comes from what they are (their orders, stock, routings, parts and what they go into) and
 *  never from their codes: it settles who goes first when everything that counts is equal. */
export function rankOfProducts(ds: Data): Map<string, number> {
  const said = new Map<string, string[]>(ds.products.map((p) => [p.id, []]));
  const say = (product: string, what: unknown) => said.get(product)?.push(JSON.stringify(what));
  const makes: [string, string, unknown][] = [];
  for (const p of ds.products) say(p.id, ["p", p.base_uom, p.shelf_life_days, p.standard_cost]);
  for (const { product, mrp_group, ...x } of ds.location_products) say(product, ["l", x.location, x.on_hand, x.lot_sizing, x.safety_stock, x.strategy, x.planning_time_fence_days, mrp_group]);
  for (const d of ds.demand) say(d.product, ["d", d.kind, d.location, d.date, d.qty, d.priority, d.kind === "sales_order" ? d.id : ""]);
  for (const r of ds.receipts) say(r.product, ["r", r.kind, r.location, r.due_date, r.qty, r.id]);
  for (const s of ds.purchasing_sources) say(s.product, ["b", s.location, s.supplier, s.lead_time_days, s.price, s.priority]);
  for (const s of ds.production_sources) {
    say(s.product, ["m", s.location, s.priority, s.output_qty, s.assembly_scrap, s.fixed_lead_time_workdays, s.operations]);
    for (const c of s.components) makes.push([s.product, c.product, [c.qty, c.scrap]]);
  }
  let sign = new Map([...said].map(([p, what]) => [p, what.sort().join()]));
  for (let round = 0; round < 3 && makes.length; round++) { // what it is made of and goes into says more about it, three levels far
    const no = new Map([...new Set(sign.values())].sort(cmp).map((s, i) => [s, i]));
    const seen = new Map([...sign.keys()].map((p) => [p, [] as string[]]));
    for (const [made, part, how] of makes) {
      seen.get(made)?.push(JSON.stringify(["of", no.get(sign.get(part) ?? ""), how]));
      seen.get(part)?.push(JSON.stringify(["in", no.get(sign.get(made) ?? ""), how]));
    }
    sign = new Map([...sign].map(([p, s]) => [p, `${String(no.get(s)).padStart(7, "0")}${seen.get(p)!.sort().join()}`]));
  }
  return new Map([...sign].sort((a, b) => cmp(a[1], b[1]) || cmp(a[0], b[0])).map(([p], i) => [p, i + 1]));
}

function lowLevelCodes(nodes: Node[], consumers: Map<Node, Set<Node>>, suppliersOf: Map<Node, Set<Node>>) {
  const remaining = new Map(nodes.map((n) => [n, consumers.get(n)?.size ?? 0]));
  const llc = new Map<Node, number>();
  const q = nodes.filter((n) => remaining.get(n) === 0);
  for (const n of q) llc.set(n, 0);
  for (let i = 0; i < q.length; i++) {
    const v = q[i];
    for (const u of suppliersOf.get(v) ?? []) {
      llc.set(u, Math.max(llc.get(u) ?? 0, llc.get(v)! + 1));
      remaining.set(u, remaining.get(u)! - 1);
      if (remaining.get(u) === 0) q.push(u);
    }
  }
  const unresolved = nodes.filter((n) => remaining.get(n)! > 0);
  const cycles = unresolved.length ? stronglyConnected(unresolved, suppliersOf) : [];
  for (const n of unresolved) llc.delete(n);
  return { llc, cycles };
}

/** Strongly connected components with more than one node or a self-loop (iterative Tarjan). */
function stronglyConnected(nodes: Node[], suppliersOf: Map<Node, Set<Node>>): Node[][] {
  const idx = new Map<Node, number>();
  const low = new Map<Node, number>();
  const on = new Set<Node>();
  const stack: Node[] = [];
  const out: Node[][] = [];
  const scope = new Set(nodes);
  let counter = 0;
  const next = (v: Node) => [...(suppliersOf.get(v) ?? [])].filter((x) => scope.has(x)).sort(cmp);
  const open = (v: Node) => {
    idx.set(v, counter);
    low.set(v, counter++);
    stack.push(v);
    on.add(v);
    return { node: v, it: next(v), i: 0 };
  };
  for (const n of [...nodes].sort(cmp)) {
    if (idx.has(n)) continue;
    const work = [open(n)];
    while (work.length) {
      const f = work[work.length - 1];
      if (f.i < f.it.length) {
        const w = f.it[f.i++];
        if (!idx.has(w)) work.push(open(w));
        else if (on.has(w)) low.set(f.node, Math.min(low.get(f.node)!, idx.get(w)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(f.node)!));
      if (low.get(f.node) === idx.get(f.node)) {
        const comp: Node[] = [];
        for (;;) {
          const w = stack.pop()!;
          on.delete(w);
          comp.push(w);
          if (w === f.node) break;
        }
        if (comp.length > 1 || suppliersOf.get(f.node)?.has(f.node)) out.push(comp.sort(cmp));
      }
    }
  }
  return out;
}

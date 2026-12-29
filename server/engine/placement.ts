// Where in a supply network to hold safety stock: the guaranteed-service model (Graves & Willems, 2000).
//   Stage j takes T_j days, is served by its suppliers within SI_j days and quotes its own customers S_j days, so it
//   covers demand over τ_j = SI_j + T_j − S_j days from stock. The cheapest whole-day S is found as a MILP.
import { LinearProgram } from "./lp.ts";

export interface Stage {
  id: string;
  leadTime: number; // T_j, whole days
  upstream: string[];
  maxService: number | null; // the longest S_j it may quote (null: no limit)
  noStock: boolean; // made or passed on to order: τ_j = 0
  holding: (tau: number) => number; // yearly cost of the stock that covers τ days
}
export interface Placement {
  status: "optimal" | "time_limit" | "infeasible" | "empty";
  objective: number;
  service: Map<string, number>;
  inbound: Map<string, number>;
  net: Map<string, number>;
  variables: number;
  constraints: number;
  seconds: number;
  message: string;
}

/** Suppliers before the stages they supply. */
function order(stages: Stage[]): Stage[] {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const done = new Set<string>();
  const open = new Set<string>();
  const out: Stage[] = [];
  const visit = (s: Stage) => {
    if (done.has(s.id)) return;
    if (open.has(s.id)) throw new Error(`cycle through stage ${s.id}`);
    open.add(s.id);
    for (const u of s.upstream) if (byId.has(u)) visit(byId.get(u)!);
    open.delete(s.id);
    done.add(s.id);
    out.push(s);
  };
  stages.forEach(visit);
  return out;
}

/** Stages in groups that do not supply each other: each is a problem of its own. */
function groups(stages: Stage[]): Stage[][] {
  const parent = new Map(stages.map((s) => [s.id, s.id]));
  const root = (x: string): string => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)!)!);
      x = parent.get(x)!;
    }
    return x;
  };
  for (const s of stages) for (const u of s.upstream) if (parent.has(u)) parent.set(root(s.id), root(u));
  const out = new Map<string, Stage[]>();
  for (const s of stages) {
    const r = root(s.id);
    if (out.has(r)) out.get(r)!.push(s);
    else out.set(r, [s]);
  }
  return [...out.values()];
}

const BUNDLE = 150; // small groups share a solver call up to this many stages

export function placeStock(stages: Stage[], secondsLimit = 15): Placement {
  const t0 = performance.now();
  const out: Placement = { status: stages.length ? "optimal" : "empty", objective: 0, service: new Map(), inbound: new Map(),
    net: new Map(), variables: 0, constraints: 0, seconds: 0, message: "" };
  const parts = groups(stages).sort((a, b) => b.length - a.length);
  let bundle: Stage[] = [];
  const flush = () => {
    if (bundle.length) solveGroup(order(bundle), out, Math.max(1, secondsLimit - (performance.now() - t0) / 1000));
    bundle = [];
  };
  for (const part of parts) {
    if (bundle.length + part.length > BUNDLE) flush();
    bundle.push(...part);
    if (out.status === "infeasible") return out;
  }
  flush();
  out.objective = stages.reduce((s, x) => s + x.holding(out.net.get(x.id) ?? 0), 0);
  out.seconds = Math.round(performance.now() - t0) / 1000;
  if (out.status === "optimal") {
    out.message = `${parts.length} independent group${parts.length === 1 ? "" : "s"} of stages, each solved to the cheapest placement`;
  }
  return out;
}

/** The net times worth trying. When no stage's cost curve bends upwards, some cheapest placement has every time tied
 *  through lead times to zero or to a limit; the others need not be tried. Null: a curve bends upwards, so try all. */
function tied(stages: Stage[], longest: Map<string, number>, limitOf: (s: Stage) => number): Map<string, Set<number>> | null {
  for (const s of stages) {
    if (s.noStock) continue;
    for (let t = 1; t < longest.get(s.id)!; t++) {
      if (s.holding(t + 1) - s.holding(t) > s.holding(t) - s.holding(t - 1) + 1e-9 * (1 + s.holding(t))) return null;
    }
  }
  const byId = new Map(stages.map((s) => [s.id, s]));
  const buyers = new Map(stages.map((s) => [s.id, stages.filter((x) => x.upstream.includes(s.id))]));
  const quoted = new Map(stages.map((s) => [s.id, new Set<number>()]));
  const served = new Map(stages.map((s) => [s.id, new Set<number>()]));
  const next: [Stage, boolean, number][] = stages.flatMap((s): [Stage, boolean, number][] => [[s, true, 0], [s, true, limitOf(s)], [s, false, 0]]);
  while (next.length) {
    const [s, isQuote, v] = next.pop()!;
    const seen = (isQuote ? quoted : served).get(s.id)!;
    if (seen.has(v) || v < 0 || v > (isQuote ? limitOf(s) : longest.get(s.id)! - s.leadTime)) continue;
    seen.add(v);
    if (isQuote) {
      next.push([s, false, v - s.leadTime]);
      for (const b of buyers.get(s.id)!) next.push([b, false, v]);
    } else {
      next.push([s, true, v + s.leadTime]);
      for (const u of s.upstream) if (byId.has(u)) next.push([byId.get(u)!, true, v]);
    }
  }
  return new Map(stages.map((s) => [s.id, new Set([...served.get(s.id)!].flatMap((si) => [...quoted.get(s.id)!].map((q) => si + s.leadTime - q)).filter((t) => t >= 0))]));
}

function solveGroup(stages: Stage[], out: Placement, seconds: number): void {
  const longest = new Map<string, number>(); // M_j: the longest lead-time path ending at j, the most τ_j can be
  for (const s of stages) {
    longest.set(s.id, s.leadTime + Math.max(0, ...s.upstream.map((u) => longest.get(u) ?? 0)));
  }
  const limitOf = (s: Stage) => (s.noStock || s.maxService === null ? longest.get(s.id)! : Math.min(longest.get(s.id)!, Math.max(0, s.maxService)));
  const worth = tied(stages, longest, limitOf);
  const m = new LinearProgram();
  m.mipGap = 1e-6;
  m.timeLimit = seconds;
  m.wantDuals = false;
  const service = new Map<string, number>();
  const inbound = new Map<string, number>();
  const taus = new Map<string, [number, number][]>(); // [net time, its switch]
  for (const s of stages) {
    const most = longest.get(s.id)!;
    const fed = s.upstream.some((u) => longest.has(u));
    service.set(s.id, m.var(`S ${s.id}`, 0, 0, limitOf(s)));
    inbound.set(s.id, m.var(`SI ${s.id}`, 0, 0, fed ? most - s.leadTime : 0));
    // one switch per possible τ; the tiny extra cost picks the shorter time between equal costs
    const times = s.noStock ? [0] : Array.from({ length: most + 1 }, (_, t) => t).filter((t) => !worth || worth.get(s.id)!.has(t));
    taus.set(s.id, times.map((t) => [t, m.binary(`τ ${s.id} ${t}`, s.holding(t) + 1e-9 * t)]));
  }
  for (const s of stages) {
    for (const u of s.upstream) {
      if (service.has(u)) m.row(`after ${u}`, { [inbound.get(s.id)!]: 1, [service.get(u)!]: -1 }, 0, Infinity);
    }
    const net = new Map([[inbound.get(s.id)!, 1], [service.get(s.id)!, -1]]);
    for (const [t, j] of taus.get(s.id)!) if (t) net.set(j, -t);
    m.row(`net ${s.id}`, net, -s.leadTime, -s.leadTime);
    m.row(`one ${s.id}`, new Map(taus.get(s.id)!.map(([, j]) => [j, 1])), 1, 1);
  }
  const sol = m.solve();
  out.variables += m.colName.length;
  out.constraints += m.rows.length;
  const chosen = stages.map((s) => taus.get(s.id)!.find(([, j]) => sol.x[j] === 1)?.[0]);
  if (chosen.includes(undefined)) {
    out.status = sol.status === "time limit reached" ? "time_limit" : "infeasible";
    out.message = sol.status === "time limit reached"
      ? "The solver ran out of time before finding a feasible placement"
      : sol.status;
    return;
  }
  if (sol.status !== "optimal") {
    out.status = "time_limit";
    out.message = "The solver ran out of time: this is the best placement it found, not proven to be the cheapest";
  }
  stages.forEach((s, i) => {
    out.net.set(s.id, chosen[i]!);
    out.service.set(s.id, Math.round(sol.x[service.get(s.id)!]));
    out.inbound.set(s.id, Math.round(sol.x[inbound.get(s.id)!]));
  });
}

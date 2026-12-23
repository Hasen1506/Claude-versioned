import crypto from "node:crypto";
import { memoizeEngine } from "./cache.ts";
import type {
  BucketOut,
  Dataset,
  Issue,
  LevelMove,
  LevelPreview,
  NetEdge,
  NetLocation,
  NetNode,
  NetOption,
  NetworkView,
  NodeBucket,
  NodePlan,
  Peg,
  PlanException,
  PlanResult,
  PlanTrace,
  PlannedOrder,
  Requirement,
  ResourcePlan,
  SetupItem,
  ValidationResult,
} from "../types.ts";

const EPS = 1e-9;

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + Math.round(days));
  return d.toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  const da = new Date(`${a}T00:00:00Z`).getTime();
  const db = new Date(`${b}T00:00:00Z`).getTime();
  if (Number.isNaN(da) || Number.isNaN(db)) return 0;
  return Math.round((db - da) / 86_400_000);
}

export function weekdayMon0(iso: string): number {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return 0;
  return (d.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
}

export function isWorkday(ds: Dataset, calId: string | null | undefined, iso: string): boolean {
  const cid = calId || ds.settings?.default_calendar;
  const cal = (ds.calendars ?? []).find((c) => c.id === cid);
  if (!cal) {
    const wd = weekdayMon0(iso);
    return wd < 5;
  }
  if ((cal.holidays ?? []).includes(iso)) return false;
  const wds = cal.workdays && cal.workdays.length > 0 ? cal.workdays : [0, 1, 2, 3, 4];
  return wds.includes(weekdayMon0(iso));
}

export function addWorkdays(ds: Dataset, calId: string | null | undefined, iso: string, workdays: number): string {
  const steps = Math.max(0, Math.round(workdays));
  let cur = iso;
  let done = 0;
  let guard = 0;
  while (done < steps && guard < steps * 7 + 365) {
    cur = addDays(cur, 1);
    guard += 1;
    if (isWorkday(ds, calId, cur)) done += 1;
  }
  return cur;
}

export function subWorkdays(ds: Dataset, calId: string | null | undefined, iso: string, workdays: number): string {
  const steps = Math.max(0, Math.round(workdays));
  let cur = iso;
  let done = 0;
  let guard = 0;
  while (done < steps && guard < steps * 7 + 365) {
    cur = addDays(cur, -1);
    guard += 1;
    if (isWorkday(ds, calId, cur)) done += 1;
  }
  return cur;
}

export function fxRateOf(ds: Dataset, currency: string | null | undefined): number {
  const base = (ds.settings?.currency ?? "INR").toUpperCase();
  const c = (currency || base).toUpperCase();
  if (c === base) return 1;
  const rates = ds.settings?.fx_rates ?? {};
  const direct = rates[c] ?? rates[c.toLowerCase()];
  if (direct && direct > 0) return direct;
  return 1;
}

export function toCompanyCurrency(ds: Dataset, amount: number, currency: string | null | undefined): number {
  return amount * fxRateOf(ds, currency);
}

export function sellingPriceOf(ds: Dataset, locId: string, prodId: string, orderPrice?: number | null): number | null {
  if (orderPrice != null && orderPrice > 0) return orderPrice;
  const cp = (ds.customer_prices ?? []).find((x) => x.customer === locId && x.product === prodId);
  if (cp && cp.price > 0) return cp.price;
  const prod = (ds.products ?? []).find((p) => p.id === prodId);
  if (prod?.price != null && prod.price > 0) return prod.price;
  return null;
}

export function buildBuckets(start: string, horizonDays: number, size: "day" | "week" | "month" = "week"): BucketOut[] {
  const step = size === "day" ? 1 : size === "month" ? 30 : 7;
  const count = Math.max(1, Math.ceil(Math.max(1, horizonDays) / step));
  const out: BucketOut[] = [];
  for (let i = 0; i < count; i++) {
    const s = addDays(start, i * step);
    const e = addDays(start, Math.min(horizonDays, (i + 1) * step) - 1);
    const label = size === "day" ? s : size === "month" ? s.slice(0, 7) : `W${i + 1} (${s.slice(5)})`;
    out.push({ index: i, start: s, end: e, label });
  }
  return out;
}

export function bucketIndexFor(date: string, start: string, buckets: BucketOut[]): number {
  const diff = diffDays(start, date);
  if (diff <= 0) return 0;
  for (let i = 0; i < buckets.length; i++) {
    if (date >= buckets[i].start && date <= buckets[i].end) return i;
  }
  return buckets.length - 1;
}

export function carryingRate(ds: Dataset): number {
  return (ds.settings?.wacc ?? 0.12) + (ds.settings?.holding_spread ?? 0.06);
}

export function resourceHoursPerDay(r: NonNullable<Dataset["resources"]>[number]): number {
  if (r.shifts && r.shifts.length > 0) {
    let total = 0;
    for (const s of r.shifts) {
      const [sh, sm] = s.start.split(":").map(Number);
      const [eh, em] = s.end.split(":").map(Number);
      let mins = (eh * 60 + em) - (sh * 60 + sm);
      if (mins <= 0) mins += 24 * 60;
      total += Math.max(0, (mins - (s.break_minutes ?? 0)) / 60);
    }
    return total * (r.units ?? 1) * (r.efficiency ?? 1);
  }
  return (r.shifts_per_day ?? 1) * (r.hours_per_shift ?? 8) * (r.units ?? 1) * (r.efficiency ?? 1);
}

export function resourceDayCapacity(
  ds: Dataset,
  r: NonNullable<Dataset["resources"]>[number],
  iso: string,
): { regular: number; overtime: number } {
  const loc = (ds.locations ?? []).find((l) => l.id === r.location);
  const calId = r.calendar || loc?.calendar || ds.settings?.default_calendar;
  if (!isWorkday(ds, calId, iso)) return { regular: 0, overtime: 0 };

  let units = r.units ?? 1;
  let shiftsPerDay = r.shifts_per_day ?? 1;
  let hoursPerShift = r.hours_per_shift ?? 8;
  let eff = r.efficiency ?? 1;
  let otPerDay = r.overtime_hours_per_day ?? 0;

  for (const ch of r.capacity_changes ?? []) {
    if (iso >= ch.valid_from && (!ch.valid_to || iso <= ch.valid_to)) {
      if (ch.units != null) units = ch.units;
      if (ch.shifts_per_day != null) shiftsPerDay = ch.shifts_per_day;
      if (ch.efficiency != null) eff = ch.efficiency;
    }
  }
  if (units <= 0) return { regular: 0, overtime: 0 };

  let baseHours = shiftsPerDay * hoursPerShift;
  if (r.shifts && r.shifts.length > 0 && shiftsPerDay === (r.shifts_per_day ?? 1)) {
    const wd = weekdayMon0(iso);
    let shiftSum = 0;
    for (const s of r.shifts) {
      if (s.weekdays && s.weekdays.length > 0 && !s.weekdays.includes(wd)) continue;
      const [sh, sm] = s.start.split(":").map(Number);
      const [eh, em] = s.end.split(":").map(Number);
      let mins = (eh * 60 + em) - (sh * 60 + sm);
      if (mins <= 0) mins += 24 * 60;
      shiftSum += Math.max(0, (mins - (s.break_minutes ?? 0)) / 60);
    }
    baseHours = shiftSum;
  }

  return {
    regular: Math.round(baseHours * units * eff * 100) / 100,
    overtime: Math.round(Math.max(0, otPerDay) * units * eff * 100) / 100,
  };
}

export function unitValueOf(ds: Dataset, locId: string, prodId: string): { value: number; basis: string } {
  const lp = (ds.location_products ?? []).find((x) => x.location === locId && x.product === prodId);
  if (lp?.unit_cost && lp.unit_cost > 0) return { value: lp.unit_cost, basis: "location_cost" };
  const prod = (ds.products ?? []).find((p) => p.id === prodId);
  const pur = (ds.purchasing_sources ?? []).find((s) => s.product === prodId && (!s.location || s.location === locId) && !s.blocked)
    ?? (ds.purchasing_sources ?? []).find((s) => s.product === prodId && (!s.location || s.location === locId));
  if (pur?.price && pur.price > 0) {
    return {
      value: Math.round(toCompanyCurrency(ds, pur.price * (1 + (pur.duty_rate ?? 0)), pur.currency) * 100) / 100,
      basis: "purchase_price",
    };
  }
  const ps = (ds.production_sources ?? []).find((s) => s.product === prodId && s.location === locId)
    ?? (ds.production_sources ?? []).find((s) => s.product === prodId);
  if (ps) {
    let bomCost = 0;
    const outQty = Math.max(1e-9, ps.output_qty ?? 1);
    for (const line of ps.components ?? []) {
      const compPur = (ds.purchasing_sources ?? []).find((x) => x.product === line.product && !x.blocked)
        ?? (ds.purchasing_sources ?? []).find((x) => x.product === line.product);
      const compProd = (ds.products ?? []).find((p) => p.id === line.product);
      const compUnit = compPur?.price
        ? toCompanyCurrency(ds, compPur.price * (1 + (compPur.duty_rate ?? 0)), compPur.currency)
        : compProd?.price
          ? compProd.price * 0.5
          : 10;
      bomCost += (compUnit * (line.qty ?? 1)) / Math.max(0.01, 1 - (line.scrap ?? 0)) / outQty;
    }
    const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
    const runCost =
      (ps.operations ?? []).reduce((sum, r) => {
        const resObj = r.resource ? resById.get(r.resource) : undefined;
        return sum + (r.run_hours_per_unit ?? 0) * (resObj?.cost_per_hour ?? 350);
      }, 0) + (ps.conversion_cost_per_unit ?? 0);
    if (bomCost + runCost > 0) return { value: Math.round((bomCost + runCost) * 100) / 100, basis: "bom_rollup" };
  }
  if (prod?.price && prod.price > 0) return { value: Math.round(prod.price * 0.6 * 100) / 100, basis: "price_margin" };
  return { value: 10, basis: "default" };
}

export function validateDataset(ds: Dataset): ValidationResult {
  const issues: Issue[] = [];
  const locs = ds.locations ?? [];
  const prods = ds.products ?? [];
  const locIds = new Set(locs.map((l) => l.id));
  const prodIds = new Set(prods.map((p) => p.id));

  if (locs.length === 0) {
    issues.push({
      code: "NO_LOCATIONS",
      severity: "error",
      object_type: "location",
      object_id: "",
      message: "Add at least one location (plant, warehouse, store, or customer) before planning.",
      hint: "Open Set up -> Places and add a location.",
      field: "locations",
    });
  }
  if (prods.length === 0) {
    issues.push({
      code: "NO_PRODUCTS",
      severity: "error",
      object_type: "product",
      object_id: "",
      message: "Add at least one product before planning.",
      hint: "Open Set up -> Products and add a product.",
      field: "products",
    });
  }

  for (const d of ds.demand ?? []) {
    if (!locIds.has(d.location)) {
      issues.push({
        code: "UNKNOWN_LOCATION",
        severity: "error",
        object_type: "demand",
        object_id: d.id ?? `${d.location}:${d.product}`,
        message: `Demand references unknown location ${d.location}.`,
        hint: "Choose an existing location or add it under Places.",
        field: "location",
      });
    }
    if (!prodIds.has(d.product)) {
      issues.push({
        code: "UNKNOWN_PRODUCT",
        severity: "error",
        object_type: "demand",
        object_id: d.id ?? `${d.location}:${d.product}`,
        message: `Demand references unknown product ${d.product}.`,
        hint: "Choose an existing product or add it under Products.",
        field: "product",
      });
    }
  }

  for (const l of ds.lanes ?? []) {
    if (!locIds.has(l.origin) || !locIds.has(l.destination)) {
      issues.push({
        code: "UNKNOWN_LOCATION",
        severity: "error",
        object_type: "lane",
        object_id: l.id,
        message: `Lane ${l.id} connects an unknown location.`,
        hint: "Update origin and destination to existing locations.",
        field: "origin",
      });
    }
  }

  const hasDemand = (ds.demand?.length ?? 0) > 0 || (ds.history?.length ?? 0) > 0;
  if (locs.length > 0 && prods.length > 0 && !hasDemand) {
    issues.push({
      code: "NO_DEMAND",
      severity: "warning",
      object_type: "demand",
      object_id: "",
      message: "No demand or sales history has been entered yet.",
      hint: "Enter demand on Demand -> Demand plan or upload sales history.",
      field: "demand",
    });
  }

  const hasSources =
    (ds.production_sources?.length ?? 0) > 0 ||
    (ds.purchasing_sources?.length ?? 0) > 0 ||
    (ds.lanes?.length ?? 0) > 0;

  const setup: SetupItem[] = [
    {
      step: "locations",
      status: locs.length > 0 ? "done" : "todo",
      text: locs.length > 0 ? `${locs.length} locations set up` : "Add your plants, warehouses, suppliers and customers",
      action: { label: "Add places", route: ["setup", "places"] },
    },
    {
      step: "products",
      status: prods.length > 0 ? "done" : "todo",
      text: prods.length > 0 ? `${prods.length} products set up` : "Add your finished products and raw materials",
      action: { label: "Add products", route: ["setup", "products"] },
    },
    {
      step: "sources",
      status: hasSources ? "done" : locs.length > 0 && prods.length > 0 ? "todo" : "info",
      text: hasSources ? "Supply sources configured" : "Say how each product is made, bought or shipped",
      action: { label: "Set up supply", route: ["setup", "supply"] },
    },
    {
      step: "demand",
      status: hasDemand ? "done" : locs.length > 0 && prods.length > 0 ? "todo" : "info",
      text: hasDemand
        ? `${ds.demand?.length ?? 0} demand lines${ds.history?.length ? ` and ${ds.history.length} history rows` : ""}`
        : "Add customer demand or past sales",
      action: { label: "Enter demand", route: ["demand", "plan"] },
    },
  ];

  return {
    issues,
    blocking: issues.some((i) => i.severity === "error"),
    set_aside: [],
    setup,
  };
}

export function buildNetworkView(ds: Dataset): NetworkView {
  const layerMap: Record<string, number> = {
    supplier: 0,
    plant: 1,
    dc: 2,
    warehouse: 2,
    store: 3,
    customer: 4,
  };

  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodsByLoc = new Map<string, Set<string>>();
  const addLocProd = (loc: string, prod: string) => {
    if (!prodsByLoc.has(loc)) prodsByLoc.set(loc, new Set());
    prodsByLoc.get(loc)!.add(prod);
  };

  for (const lp of ds.location_products ?? []) addLocProd(lp.location, lp.product);
  for (const ps of ds.production_sources ?? []) {
    addLocProd(ps.location, ps.product);
    for (const b of ps.components ?? []) addLocProd(ps.location, b.product);
  }
  for (const pu of ds.purchasing_sources ?? []) {
    addLocProd(pu.location, pu.product);
    addLocProd(pu.supplier, pu.product);
  }
  for (const d of ds.demand ?? []) addLocProd(d.location, d.product);

  const locations: NetLocation[] = (ds.locations ?? []).map((l) => ({
    id: l.id,
    name: l.name || l.id,
    type: l.type,
    region: l.region ?? "",
    lat: l.lat ?? null,
    lon: l.lon ?? null,
    layer: layerMap[l.type] ?? 2,
    products: [...(prodsByLoc.get(l.id) ?? [])].sort(),
    resources: (ds.resources ?? []).filter((r) => r.location === l.id).map((r) => r.id),
    production_sources: (ds.production_sources ?? []).filter((p) => p.location === l.id).map((p) => p.id),
  }));

  const edges: NetEdge[] = [];
  const laneGroups = new Map<string, { origin: string; destination: string; ids: string[]; products: Set<string>; allProducts: boolean; modes: Set<string>; transit: number | null }>();

  for (const ln of ds.lanes ?? []) {
    const k = `${ln.origin}->${ln.destination}`;
    let g = laneGroups.get(k);
    if (!g) {
      g = { origin: ln.origin, destination: ln.destination, ids: [], products: new Set(), allProducts: false, modes: new Set(), transit: null };
      laneGroups.set(k, g);
    }
    g.ids.push(ln.id);
    if (!ln.products || ln.products.length === 0) g.allProducts = true;
    else ln.products.forEach((p) => g!.products.add(p));
    for (const m of ln.modes ?? []) {
      g.modes.add(m.mode);
      if (g.transit === null || m.transit_days < g.transit) g.transit = m.transit_days;
    }
  }

  for (const g of laneGroups.values()) {
    edges.push({
      origin: g.origin,
      destination: g.destination,
      kind: "lane",
      ids: g.ids,
      products: g.allProducts ? null : [...g.products].sort(),
      modes: [...g.modes].sort(),
      transit_days: g.transit,
    });
  }

  const supGroups = new Map<string, { origin: string; destination: string; ids: string[]; products: Set<string>; transit: number | null }>();
  for (const pu of ds.purchasing_sources ?? []) {
    const k = `${pu.supplier}->${pu.location}`;
    let g = supGroups.get(k);
    if (!g) {
      g = { origin: pu.supplier, destination: pu.location, ids: [], products: new Set(), transit: null };
      supGroups.set(k, g);
    }
    g.ids.push(pu.id);
    g.products.add(pu.product);
    if (g.transit === null || pu.lead_time_days < g.transit) g.transit = pu.lead_time_days;
  }
  for (const g of supGroups.values()) {
    edges.push({
      origin: g.origin,
      destination: g.destination,
      kind: "purchase",
      ids: g.ids,
      products: [...g.products].sort(),
      modes: [],
      transit_days: g.transit,
    });
  }

  const nodeKeys = new Set<string>();
  for (const [loc, set] of prodsByLoc) {
    for (const prod of set) nodeKeys.add(`${loc}|${prod}`);
  }

  const nodes: NetNode[] = [];
  for (const nk of [...nodeKeys].sort()) {
    const [loc, prod] = nk.split("|");
    const options: NetOption[] = [];
    for (const ps of (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod)) {
      options.push({
        kind: "make",
        source_id: ps.id,
        upstream: (ps.components ?? []).map((b) => [loc, b.product] as [string, string]),
      });
    }
    for (const pu of (ds.purchasing_sources ?? []).filter((p) => p.location === loc && p.product === prod && !p.blocked)) {
      options.push({
        kind: "buy",
        source_id: pu.id,
        upstream: [],
      });
    }
    for (const ln of (ds.lanes ?? []).filter(
      (l) =>
        l.destination === loc &&
        locById.get(l.origin)?.type !== "supplier" &&
        (!l.products || l.products.length === 0 || l.products.includes(prod)),
    )) {
      options.push({
        kind: "transfer",
        source_id: ln.id,
        upstream: [[ln.origin, prod]],
      });
    }
    const locObj = locById.get(loc);
    const prodObj = (ds.products ?? []).find((p) => p.id === prod);
    const baseLlc = prodObj?.type === "RM" ? 2 : prodObj?.type === "SFG" ? 1 : 0;
    const locOffset = locObj?.type === "plant" ? 1 : 0;
    nodes.push({
      location: loc,
      product: prod,
      llc: baseLlc + locOffset,
      options,
    });
  }

  return { locations, edges, nodes, cycles: [] };
}

/**
 * SAP Forecast Consumption (Strategies 10/20/40/50):
 * - MTS: forecast only (sales orders ignored for planning)
 * - MTO: sales orders only (forecast ignored)
 * - MTS_CONSUME / ATO: sales orders consume forecast backward first (within backward_consumption_days),
 *   then forward (within forward_consumption_days), so total demand is never double-counted.
 */
export function applyForecastConsumption(
  records: NonNullable<Dataset["demand"]>,
  strategy: string,
  backDays: number,
  fwdDays: number,
  mode: string | number = "backward_first",
): {
  id: string;
  kind: "forecast" | "sales_order";
  location: string;
  product: string;
  date: string;
  qty: number;
  priority: number;
  consumed_forecast: number;
}[] {
  const usedIds = new Set<string>();
  const uniqId = (base: string) => {
    let cand = base;
    let n = 2;
    while (usedIds.has(cand)) cand = `${base}#${n++}`;
    usedIds.add(cand);
    return cand;
  };
  const fcs = records
    .filter((r) => r.kind === "forecast" && (r.qty ?? 0) > EPS)
    .map((r, i) => ({
      id: uniqId(r.id || `FC:${r.location}:${r.product}:${r.date}:${i + 1}`),
      location: r.location,
      product: r.product,
      date: r.date,
      span: Math.max(1, r.period_days ?? 7),
      qty: r.qty,
      remaining: r.qty,
      consumed: 0,
      priority: r.priority ?? 5,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  const sos = records
    .filter((r) => r.kind === "sales_order" && (r.qty ?? 0) > EPS)
    .map((r, i) => ({
      id: uniqId(r.id || `SO:${r.location}:${r.product}:${r.date}:${i + 1}`),
      location: r.location,
      product: r.product,
      date: r.date,
      qty: r.qty,
      priority: r.priority ?? 1,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.priority - b.priority || a.id.localeCompare(b.id));

  if (strategy === "MTO") {
    return sos.map((s) => ({
      id: s.id,
      kind: "sales_order" as const,
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    }));
  }

  if (strategy === "MTS") {
    // Pure MTS (SAP Strategy 10): forecast drives supply; however if there is NO forecast at all for this node,
    // keep sales orders so order-only nodes aren't dropped silently.
    if (fcs.length > 0) {
      return fcs.map((f) => ({
        id: f.id,
        kind: "forecast" as const,
        location: f.location,
        product: f.product,
        date: f.date,
        qty: f.qty,
        priority: f.priority,
        consumed_forecast: 0,
      }));
    }
    return sos.map((s) => ({
      id: s.id,
      kind: "sales_order" as const,
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    }));
  }

  // MTS_CONSUME (SAP 40) or ATO (SAP 50): sales orders consume forecasts per SAP VRMOD (1=back, 2=back/fwd, 3=fwd, 4=fwd/back)
  const normMode = String(mode ?? "backward_first").toLowerCase();
  const isBackOnly = normMode === "1" || normMode === "backward_only" || normMode === "backward";
  const isFwdOnly = normMode === "3" || normMode === "forward_only" || normMode === "forward";
  const isFwdFirst = normMode === "4" || normMode === "forward_first" || normMode === "forward_backward";

  for (const so of sos) {
    let need = so.qty;
    const lo = addDays(so.date, -Math.max(0, backDays));
    const hi = addDays(so.date, Math.max(0, fwdDays));

    let orderedCandidates: typeof fcs;
    if (isBackOnly) {
      orderedCandidates = [...fcs]
        .reverse()
        .filter((f) => f.date <= so.date && addDays(f.date, f.span - 1) >= lo);
    } else if (isFwdOnly) {
      orderedCandidates = fcs.filter((f) => f.date >= so.date && f.date <= hi);
    } else if (isFwdFirst) {
      const fwd = fcs.filter((f) => f.date >= so.date && f.date <= hi);
      const bwd = [...fcs]
        .reverse()
        .filter((f) => f.date < so.date && addDays(f.date, f.span - 1) >= lo);
      orderedCandidates = [...fwd, ...bwd];
    } else {
      const backward = [...fcs]
        .reverse()
        .filter((f) => f.date <= so.date && addDays(f.date, f.span - 1) >= lo);
      const forward = fcs.filter((f) => f.date > so.date && f.date <= hi);
      orderedCandidates = [...backward, ...forward];
    }

    for (const f of orderedCandidates) {
      if (need <= EPS) break;
      const take = Math.min(need, f.remaining);
      if (take > EPS) {
        f.remaining -= take;
        f.consumed += take;
        need -= take;
      }
    }
  }

  const out: {
    id: string;
    kind: "forecast" | "sales_order";
    location: string;
    product: string;
    date: string;
    qty: number;
    priority: number;
    consumed_forecast: number;
  }[] = [];

  for (const f of fcs) {
    if (f.remaining > EPS) {
      out.push({
        id: f.id,
        kind: "forecast",
        location: f.location,
        product: f.product,
        date: f.date,
        qty: Math.round(f.remaining * 1000) / 1000,
        priority: f.priority,
        consumed_forecast: Math.round(f.consumed * 1000) / 1000,
      });
    }
  }
  for (const s of sos) {
    out.push({
      id: s.id,
      kind: "sales_order",
      location: s.location,
      product: s.product,
      date: s.date,
      qty: s.qty,
      priority: s.priority,
      consumed_forecast: 0,
    });
  }

  return out.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === "sales_order" ? 0 : 1) - (b.kind === "sales_order" ? 0 : 1));
}

interface InternalSupply {
  kind: "on_hand" | "receipt" | "order";
  id: string;
  date: string;
  avail_date: string;
  qty: number;
  rem: number;
}

export interface ReqCoverage {
  onTimeQty: number;
  lateQty: number;
  availDate: string;
  delayDays: number;
  limitedBy: string | null;
  limitedAt: string | null;
  limitedUntil: string | null;
  firstLateOrder: string | null;
}

export interface PlanBundle {
  plan: PlanResult;
  requirements: Requirement[];
  pegs: Peg[];
  reqCoverage: Map<string, ReqCoverage>;
}

export function computePlanBundle(ds: Dataset): PlanBundle {
  return memoizeEngine("planBundle", ds, "", () => computePlanBundleUncached(ds));
}

function computePlanBundleUncached(ds: Dataset): PlanBundle {
  const val = validateDataset(ds);
  const currency = ds.settings?.currency ?? "INR";
  const rate = carryingRate(ds);
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const horizonDays = ds.settings?.horizon_days ?? 84;
  const bucketSize = ds.settings?.bucket ?? "week";
  const buckets = buildBuckets(start, horizonDays, bucketSize);
  const endHorizon = addDays(start, horizonDays);

  if (val.blocking) {
    return {
      plan: {
        ok: false,
        currency,
        carrying_rate: rate,
        buckets,
        nodes: [],
        orders: [],
        requirements: [],
        receipts: [],
        pegs: [],
        resources: [],
        exceptions: [],
        kpis: {
          purchase_cost: 0,
          production_cost: 0,
          setup_cost: 0,
          ordering_cost: 0,
          transport_cost: 0,
          handling_cost: 0,
          holding_cost: 0,
          total_cost: 0,
          inventory_value_start: 0,
          inventory_value_end: 0,
          inventory_value_avg: 0,
          orders_make: 0,
          orders_buy: 0,
          orders_transfer: 0,
          independent_demand: 0,
          on_time_qty: 0,
          on_time_fill_rate: 1,
          max_utilization: 0,
        },
        issues: val.issues,
        planned_again: null,
        firming_sha256: null,
      },
      requirements: [],
      pegs: [],
      reqCoverage: new Map(),
    };
  }

  const net = buildNetworkView(ds);
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  const prodSourceByKey = new Map<string, NonNullable<Dataset["production_sources"]>[number][]>();
  for (const ps of ds.production_sources ?? []) {
    const k = `${ps.location}|${ps.product}`;
    if (!prodSourceByKey.has(k)) prodSourceByKey.set(k, []);
    prodSourceByKey.get(k)!.push(ps);
  }
  const purSourceByKey = new Map<string, NonNullable<Dataset["purchasing_sources"]>[number][]>();
  for (const pu of ds.purchasing_sources ?? []) {
    const k = `${pu.location}|${pu.product}`;
    if (!purSourceByKey.has(k)) purSourceByKey.set(k, []);
    purSourceByKey.get(k)!.push(pu);
  }
  const lanesByDest = new Map<string, NonNullable<Dataset["lanes"]>[number][]>();
  for (const ln of ds.lanes ?? []) {
    if (!lanesByDest.has(ln.destination)) lanesByDest.set(ln.destination, []);
    lanesByDest.get(ln.destination)!.push(ln);
  }

  // Group raw demand by (location|product) and apply SAP Forecast Consumption
  const rawDemByNode = new Map<string, NonNullable<Dataset["demand"]>>();
  for (const d of ds.demand ?? []) {
    if ((d.qty ?? 0) <= EPS) continue;
    if (d.date < start || d.date > endHorizon) continue;
    const k = `${d.location}|${d.product}`;
    if (!rawDemByNode.has(k)) rawDemByNode.set(k, []);
    rawDemByNode.get(k)!.push(d);
  }

  const indDemand = new Map<string, number[]>();
  const depDemand = new Map<string, number[]>();
  const reqsByNode = new Map<string, Requirement[]>();
  const reqs: Requirement[] = [];
  const pegs: Peg[] = [];
  const ensureArr = (m: Map<string, number[]>, k: string) => {
    let arr = m.get(k);
    if (!arr) {
      arr = new Array(buckets.length).fill(0);
      m.set(k, arr);
    }
    return arr;
  };
  const addNodeReq = (nk: string, r: Requirement) => {
    reqs.push(r);
    if (!reqsByNode.has(nk)) reqsByNode.set(nk, []);
    reqsByNode.get(nk)!.push(r);
  };

  let totalIndependent = 0;
  let reqSeq = 1;
  for (const [nk, list] of rawDemByNode) {
    const lp = lpByKey.get(nk);
    const hasSo = list.some((x) => x.kind === "sales_order");
    const hasFc = list.some((x) => x.kind === "forecast");
    // Respect explicit strategy (e.g. SAP Strategy 10 pure MTS); default to Strategy 40 (MTS_CONSUME) when unspecified and both SO + forecast exist
    const effectiveStrat = lp?.strategy ?? (hasSo && hasFc ? "MTS_CONSUME" : "MTS");
    const lpCons = (lp as { consumption?: { mode?: string | number; backward_days?: number; forward_days?: number } } | undefined)?.consumption;
    const backDays = lp?.consumption_backward_days ?? lpCons?.backward_days ?? 14;
    const fwdDays = lp?.consumption_forward_days ?? lpCons?.forward_days ?? 14;
    const consMode = lpCons?.mode ?? (lp as { consumption_mode?: string | number } | undefined)?.consumption_mode ?? "backward_first";
    const eff = applyForecastConsumption(list, effectiveStrat, backDays, fwdDays, consMode);
    for (const r of eff) {
      const bi = bucketIndexFor(r.date, start, buckets);
      ensureArr(indDemand, nk)[bi] += r.qty;
      totalIndependent += r.qty;
      addNodeReq(nk, {
        id: r.id || `REQ-${String(reqSeq++).padStart(4, "0")}`,
        kind: r.kind,
        location: r.location,
        product: r.product,
        date: r.date,
        qty: r.qty,
        parent_order: null,
        priority: r.priority,
        consumed_forecast: r.consumed_forecast,
        past_due: r.date < start,
      });
    }
  }

  // Scheduled receipts by (loc|prod) -> bucket -> qty
  const schedRec = new Map<string, number[]>();
  const schedRecByNode = new Map<string, { id: string; due_date: string; qty: number }[]>();
  const receiptsOut: PlanResult["receipts"] = [];
  for (const r of ds.receipts ?? []) {
    const qtyRem = Math.max(0, r.qty ?? 0);
    if (qtyRem <= EPS) continue;
    const k = `${r.location}|${r.product}`;
    const effDate = r.confirmed_date || r.due_date;
    const bi = bucketIndexFor(effDate, start, buckets);
    ensureArr(schedRec, k)[bi] += qtyRem;
    if (!schedRecByNode.has(k)) schedRecByNode.set(k, []);
    schedRecByNode.get(k)!.push({ id: r.id, due_date: effDate, qty: qtyRem });
    receiptsOut.push({
      id: r.id,
      kind: r.kind,
      location: r.location,
      product: r.product,
      qty: qtyRem,
      date: effDate,
    });
  }

  // True Low-Level Code (LLC) topological ordering via Kahn's algorithm:
  // Every BOM parent and lane destination is planned strictly BEFORE its components and supplying origins.
  const typeOf = new Map((ds.products ?? []).map((p) => [p.id, p.type]));
  const ranks = new Map<string, number>();
  const rankNode = (key: string): number => {
    const known = ranks.get(key);
    if (known !== undefined) return known;
    const [locId, prodId] = key.split("|");
    const l = locById.get(locId);
    const type = typeOf.get(prodId);
    const locRank = l?.type === "customer" ? 0 : l?.type === "store" ? 1 : l?.type === "dc" || l?.type === "warehouse" ? 2 : l?.type === "plant" ? 3 : 4;
    const prodRank = type === "FG" ? 0 : type === "SFG" ? 1 : 2;
    ranks.set(key, prodRank * 10 + locRank);
    return prodRank * 10 + locRank;
  };
  const cmpNodeKey = (a: string, b: string) => rankNode(a) - rankNode(b) || a.localeCompare(b);

  const allNodeKeys = new Set<string>([
    ...net.nodes.map((n) => `${n.location}|${n.product}`),
    ...indDemand.keys(),
    ...lpByKey.keys(),
  ]);
  for (const ps of ds.production_sources ?? []) {
    allNodeKeys.add(`${ps.location}|${ps.product}`);
    for (const c of ps.components ?? []) {
      allNodeKeys.add(`${ps.location}|${c.product}`);
    }
  }
  const activeKeys = [...allNodeKeys].filter((k) => {
    const [locId] = k.split("|");
    return locById.get(locId)?.type !== "supplier";
  });
  const activeSet = new Set(activeKeys);
  const adj = new Map<string, Set<string>>();
  const inDeg = new Map<string, number>();
  for (const k of activeKeys) {
    adj.set(k, new Set());
    inDeg.set(k, 0);
  }
  const addTopoEdge = (from: string, to: string) => {
    if (from === to || !activeSet.has(from) || !activeSet.has(to)) return;
    const s = adj.get(from)!;
    if (!s.has(to)) {
      s.add(to);
      inDeg.set(to, (inDeg.get(to) ?? 0) + 1);
    }
  };
  // BOM parent -> component child (same plant)
  for (const ps of ds.production_sources ?? []) {
    const parentKey = `${ps.location}|${ps.product}`;
    for (const c of ps.components ?? []) {
      addTopoEdge(parentKey, `${ps.location}|${c.product}`);
    }
  }
  // Distribution lane destination -> supplying origin (for every product carried)
  const allProducts = [...new Set([...(ds.products ?? []).map((p) => p.id), ...activeKeys.map((k) => k.split("|")[1])])];
  for (const ln of ds.lanes ?? []) {
    if (locById.get(ln.origin)?.type === "supplier" || locById.get(ln.destination)?.type === "supplier") continue;
    const prods = ln.products && ln.products.length > 0 ? ln.products : allProducts;
    for (const pid of prods) {
      addTopoEdge(`${ln.destination}|${pid}`, `${ln.origin}|${pid}`);
    }
  }
  const ready = activeKeys.filter((k) => (inDeg.get(k) ?? 0) === 0).sort(cmpNodeKey);
  const orderedKeys: string[] = [];
  const visited = new Set<string>();
  while (ready.length > 0) {
    const cur = ready.shift()!;
    orderedKeys.push(cur);
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      const deg = (inDeg.get(nxt) ?? 1) - 1;
      inDeg.set(nxt, deg);
      if (deg === 0) {
        let lo = 0, hi = ready.length;   // the list is in order: put the new one in its place
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (cmpNodeKey(ready[mid], nxt) <= 0) lo = mid + 1; else hi = mid;
        }
        ready.splice(lo, 0, nxt);
      }
    }
  }
  if (orderedKeys.length < activeKeys.length) {
    const rem = activeKeys.filter((k) => !visited.has(k)).sort(cmpNodeKey);
    orderedKeys.push(...rem);
  }

  const orders: PlannedOrder[] = [];
  const orderById = new Map<string, PlannedOrder>();
  const nodePlans: NodePlan[] = [];
  const exceptions: PlanException[] = [];
  const resDailyLoad = new Map<string, Map<string, number>>();
  const resOrders = new Map<string, ResourcePlan["orders"]>();
  const nodeSupplies = new Map<string, InternalSupply[]>();
  const capConstrained = Boolean(ds.settings?.capacity_constrained);
  const capDirection = ds.settings?.capacity_direction ?? "earlier";
  const capMaxEarly = ds.settings?.capacity_max_early_days ?? 21;
  const capAllowOvertime = Boolean(ds.settings?.capacity_overtime);

  // Helper to allocate a make operation across working days with optional finite capacity leveling
  const allocateMakeCapacity = (
    ps: NonNullable<Dataset["production_sources"]>[number],
    qty: number,
    orderId: string,
    prodId: string,
    baseStart: string,
    leadDays: number,
  ): {
    startDate: string;
    dueDate: string;
    shiftDays: number;
    stepResources: Record<string, string>;
    overtimeHours: Record<string, number>;
    runCost: number;
    setupCost: number;
  } => {
    const ops = ps.operations ?? [];
    const stepResources: Record<string, string> = {};
    const overtimeHours: Record<string, number> = {};
    let setupC = 0;
    let runC = 0;
    let chosenStart = baseStart;
    let shiftDays = 0;

    // Collect step workloads
    const stepWork = ops.map((op, idx) => {
      const sHrs = op.setup_hours ?? 0;
      const rHrs = (op.run_hours_per_unit ?? 0.002) * qty;
      const totalHrs = sHrs + rHrs;
      const seqKey = String(op.seq ?? (idx + 1) * 10);
      return { op, seqKey, sHrs, rHrs, totalHrs };
    });

    const spreadDaysOf = (startIso: string, spanDays: number, calId?: string | null): string[] => {
      const days: string[] = [];
      let cur = startIso;
      for (let k = 0; k < Math.max(1, spanDays) + 7 && days.length < Math.max(1, spanDays); k++) {
        if (isWorkday(ds, calId, cur)) days.push(cur);
        cur = addDays(cur, 1);
      }
      return days.length > 0 ? days : [startIso];
    };

    const fitsOn = (resId: string, candStart: string): { fits: boolean; otNeed: number; days: string[] } => {
      const resObj = resById.get(resId);
      if (!resObj || resObj.finite === false) {
        return { fits: true, otNeed: 0, days: spreadDaysOf(candStart, leadDays, resObj?.calendar) };
      }
      const days = spreadDaysOf(candStart, leadDays, resObj.calendar);
      const dm = resDailyLoad.get(resId);
      let otNeed = 0;
      const stepHrs = stepWork.filter((s) => s.op.resource === resId).reduce((a, b) => a + b.totalHrs, 0);
      const perDay = stepHrs / Math.max(1, days.length);
      for (const d of days) {
        const cap = resourceDayCapacity(ds, resObj, d);
        const used = dm?.get(d) ?? 0;
        const maxCap = capAllowOvertime ? cap.regular + cap.overtime : cap.regular;
        if (used + perDay > maxCap + 1e-6) return { fits: false, otNeed: 0, days };
        if (used + perDay > cap.regular + 1e-6) otNeed += used + perDay - cap.regular;
      }
      return { fits: true, otNeed, days };
    };

    if (capConstrained && stepWork.length > 0) {
      // Check if primary resources fit at baseStart; if not, check alternative resources, else shift earlier/later
      const primaryResIds = [...new Set(stepWork.map((s) => s.op.resource).filter(Boolean))] as string[];
      const allFitAt = (candStart: string) => primaryResIds.every((rid) => fitsOn(rid, candStart).fits);

      if (!allFitAt(baseStart)) {
        // First try alternative resources per step if declared
        let resolvedByAlt = true;
        const altPick = new Map<string, string>();
        for (const sw of stepWork) {
          if (!sw.op.resource) continue;
          if (fitsOn(sw.op.resource, baseStart).fits) continue;
          const alts = sw.op.alternatives ?? [];
          const goodAlt = alts.find((altResId) => {
            const altRes = resById.get(altResId);
            if (!altRes) return false;
            const days = spreadDaysOf(baseStart, leadDays, altRes.calendar);
            const dm = resDailyLoad.get(altResId);
            const hrs = (sw.sHrs + (sw.op.run_hours_per_unit ?? 0.002) * qty) / Math.max(1, days.length);
            return days.every((d) => {
              const cap = resourceDayCapacity(ds, altRes, d);
              const maxCap = capAllowOvertime ? cap.regular + cap.overtime : cap.regular;
              return (dm?.get(d) ?? 0) + hrs <= maxCap + 1e-6;
            });
          });
          if (goodAlt) {
            altPick.set(sw.seqKey, goodAlt);
          } else {
            resolvedByAlt = false;
            break;
          }
        }

        if (resolvedByAlt && altPick.size > 0) {
          for (const [seqKey, altRes] of altPick) stepResources[seqKey] = altRes;
        } else {
          // Search day-by-day in preferred direction, then opposite direction
          const earlierDeltas: number[] = [];
          const maxBack = Math.min(capMaxEarly, Math.max(0, diffDays(start, baseStart)));
          for (let d = 1; d <= maxBack; d++) earlierDeltas.push(-d);
          const laterDeltas: number[] = [];
          for (let d = 1; d <= 42; d++) laterDeltas.push(d);
          const searchOrder = capDirection === "later" ? [...laterDeltas, ...earlierDeltas] : [...earlierDeltas, ...laterDeltas];
          const plantCalSearch = locById.get(ps.location)?.calendar ?? null;
          for (const delta of searchOrder) {
            const cand = addDays(baseStart, delta);
            if (cand < start) continue;
            if (!isWorkday(ds, plantCalSearch, cand)) continue;
            if (allFitAt(cand)) {
              chosenStart = cand;
              shiftDays = delta;
              break;
            }
          }
        }
      }
    }

    // Book hours on resources and compute cost
    for (const sw of stepWork) {
      const rId = stepResources[sw.seqKey] ?? sw.op.resource;
      const resObj = rId ? resById.get(rId) : undefined;
      const rateHr = resObj?.cost_per_hour ?? 350;
      const otRateHr = resObj?.overtime_cost_per_hour ?? rateHr * 1.5;
      setupC += sw.sHrs * rateHr;
      runC += sw.rHrs * rateHr;
      if (rId) {
        const days = spreadDaysOf(chosenStart, leadDays, resObj?.calendar);
        const perDay = sw.totalHrs / Math.max(1, days.length);
        if (!resDailyLoad.has(rId)) resDailyLoad.set(rId, new Map());
        const dm = resDailyLoad.get(rId)!;
        const hrsMap: Record<string, number> = {};
        let otUsed = 0;
        for (const d of days) {
          const prev = dm.get(d) ?? 0;
          const next = prev + perDay;
          dm.set(d, next);
          hrsMap[d] = Math.round(perDay * 100) / 100;
          if (resObj && capAllowOvertime) {
            const cap = resourceDayCapacity(ds, resObj, d);
            const otBefore = Math.max(0, prev - cap.regular);
            const otAfter = Math.max(0, next - cap.regular);
            otUsed += Math.max(0, otAfter - otBefore);
          }
        }
        if (otUsed > EPS) {
          overtimeHours[rId] = Math.round(((overtimeHours[rId] ?? 0) + otUsed) * 100) / 100;
          runC += otUsed * Math.max(0, otRateHr - rateHr);
        }
        if (!resOrders.has(rId)) resOrders.set(rId, []);
        resOrders.get(rId)!.push({
          order: orderId,
          product: prodId,
          firm: false,
          hours: hrsMap,
        });
      }
    }

    const convC = (ps.conversion_cost_per_unit ?? 0) * qty;
    const plantCal = locById.get(ps.location)?.calendar ?? null;
    const dueDate = addWorkdays(ds, plantCal, chosenStart, leadDays);
    return {
      startDate: chosenStart,
      dueDate,
      shiftDays,
      stepResources,
      overtimeHours,
      runCost: Math.round((runC + convC) * 100) / 100,
      setupCost: Math.round(setupC * 100) / 100,
    };
  };

  let makeSeq = 1;
  let buySeq = 1;
  let trSeq = 1;
  let purchaseCost = 0;
  let productionCost = 0;
  let setupCost = 0;
  let orderingCost = 0;
  let transportCost = 0;
  let handlingCost = 0;
  let holdingCost = 0;
  let invValStart = 0;
  let invValEnd = 0;
  let invValSum = 0;

  for (const nk of orderedKeys) {
    const [locId, prodId] = nk.split("|");
    const loc = locById.get(locId);
    const lp = lpByKey.get(nk);
    const ind = indDemand.get(nk) ?? new Array(buckets.length).fill(0);
    const dep = depDemand.get(nk) ?? new Array(buckets.length).fill(0);
    const rec = schedRec.get(nk) ?? new Array(buckets.length).fill(0);

    const totalNodeDemand = ind.reduce((s, x) => s + x, 0) + dep.reduce((s, x) => s + x, 0);
    const avgDaily = totalNodeDemand / Math.max(1, horizonDays);

    const { value: unitVal, basis: valBasis } = unitValueOf(ds, locId, prodId);
    let onHand = lp?.on_hand ?? 0;
    const startOnHand = onHand;
    invValStart += startOnHand * unitVal;

    // Select supply sources: prioritize fixed source if marked, then priority/lead time/price
    const makeSrcs = [...(prodSourceByKey.get(nk) ?? [])].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));
    const buySrcs = [...(purSourceByKey.get(nk) ?? [])]
      .filter((p) => !p.blocked)
      .sort((a, b) => {
        if (Boolean(a.fixed) !== Boolean(b.fixed)) return a.fixed ? -1 : 1;
        if ((a.priority ?? 1) !== (b.priority ?? 1)) return (a.priority ?? 1) - (b.priority ?? 1);
        return toCompanyCurrency(ds, a.price ?? 0, a.currency) - toCompanyCurrency(ds, b.price ?? 0, b.currency);
      });
    const laneSrcs = (lanesByDest.get(locId) ?? []).filter(
      (l) => locById.get(l.origin)?.type !== "supplier" && (!l.products || l.products.length === 0 || l.products.includes(prodId)),
    );
    const primaryKind: "make" | "buy" | "transfer" | null =
      makeSrcs.length > 0 ? "make" : buySrcs.length > 0 ? "buy" : laneSrcs.length > 0 ? "transfer" : null;

    const grDays = Math.max(0, Math.round(lp?.gr_processing_days ?? 0));
    const makeProdDays =
      makeSrcs.length > 0
        ? Math.max(1, Math.round(makeSrcs[0].fixed_lead_time_workdays ?? (makeSrcs[0] as { lead_time_days?: number }).lead_time_days ?? 2))
        : 2;
    const leadTimeDays =
      primaryKind === "make"
        ? makeProdDays + grDays
        : primaryKind === "buy"
          ? Math.max(1, Math.round((buySrcs[0].lead_time_days ?? 7) + grDays))
          : primaryKind === "transfer"
            ? Math.max(1, Math.round((laneSrcs[0].modes?.[0]?.transit_days ?? 3) + grDays))
            : null;

    const lotPolicy = lp?.lot_sizing?.policy ?? ds.settings?.default_lot_policy ?? "L4L";
    const fixedLot = lp?.lot_sizing?.fixed_qty ?? 0;
    const minQty = lp?.lot_sizing?.min_qty ?? 0;
    const lsExt = lp?.lot_sizing as { round_qty?: number; rounding?: number; multiple?: number } | undefined;
    const rounding = lp?.lot_sizing?.rounding_qty ?? lsExt?.round_qty ?? lsExt?.rounding ?? lsExt?.multiple ?? 0;
    const maxStock = lp?.max_stock ?? (lotPolicy === "MIN_MAX" ? lp?.lot_sizing?.max_qty : undefined) ?? 0;
    const maxQty = lotPolicy === "MIN_MAX" && lp?.max_stock == null ? 0 : (lp?.lot_sizing?.max_qty ?? 0);
    const poqPeriods = Math.max(1, lp?.lot_sizing?.periods ?? 2);

    // Safety stock: all 5 methods (none, fixed, days_of_supply, service_level, fill_rate)
    let ssQty = 0;
    const ssMethod = lp?.safety_stock?.method ?? "none";
    if (ssMethod === "fixed") {
      ssQty = Math.max(0, Math.round(lp?.safety_stock?.qty ?? 0));
    } else if (ssMethod === "days_of_supply") {
      ssQty = Math.max(0, Math.round(avgDaily * Math.max(0, lp?.safety_stock?.days ?? 0)));
    } else if ((ssMethod === "service_level" || ssMethod === "fill_rate") && avgDaily > EPS) {
      const sl = Math.min(0.999, Math.max(0.5, lp?.safety_stock?.service_level ?? ds.settings?.default_service_level ?? 0.95));
      const cv = Math.max(0, lp?.safety_stock?.demand_cv ?? 0.25);
      const ltDays = Math.max(1, leadTimeDays ?? 7);
      const reviewDays = Math.max(0, lp?.safety_stock?.review_period_days ?? 7);
      const ssExt = lp?.safety_stock as { lead_time_std_days?: number; lead_time_cv?: number } | undefined;
      const ltStd = Math.max(0, ssExt?.lead_time_std_days != null ? ssExt.lead_time_std_days : ltDays * (ssExt?.lead_time_cv ?? 0.1));
      const sdDaily = avgDaily * cv * Math.sqrt(7);
      const sigmaLT = Math.sqrt(sdDaily * sdDaily * (ltDays + reviewDays) + avgDaily * avgDaily * ltStd * ltStd);
      const erfApprox = (x: number) => {
        const sign = x < 0 ? -1 : 1;
        const ax = Math.abs(x);
        const t = 1 / (1 + 0.3275911 * ax);
        const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
        return sign * y;
      };
      const normCdf = (z: number) => 0.5 * (1 + erfApprox(z / Math.SQRT2));
      const normPdf = (z: number) => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
      let z = 1.645;
      if (ssMethod === "service_level") {
        // Exact bisection for Phi(z) = sl
        let lo = 0, hi = 3.5;
        for (let iter = 0; iter < 28; iter++) {
          const mid = 0.5 * (lo + hi);
          if (normCdf(mid) < sl) lo = mid; else hi = mid;
        }
        z = 0.5 * (lo + hi);
      } else {
        // Unit fill rate (beta): solve unit-normal loss L(z) = (1 - beta) * Q_cycle / sigmaLT
        const cycleDays = Math.max(7, reviewDays || (lotPolicy === "POQ" ? poqPeriods * 7 : 7));
        const qCycle = Math.max(1, fixedLot > 0 ? fixedLot : avgDaily * cycleDays);
        const targetLoss = ((1 - sl) * qCycle) / Math.max(EPS, sigmaLT);
        let lo = -0.5, hi = 4.0;
        for (let iter = 0; iter < 30; iter++) {
          const mid = 0.5 * (lo + hi);
          const loss = normPdf(mid) - mid * (1 - normCdf(mid));
          if (loss > targetLoss) lo = mid; else hi = mid;
        }
        z = Math.max(0, 0.5 * (lo + hi));
      }
      ssQty = Math.max(0, Math.round(z * sigmaLT));
    }

    const isMto = lp?.strategy === "MTO";
    const isAto = lp?.strategy === "ATO";
    const isRop = lp?.mrp_type === "reorder_point";
    const ropLevel = Math.max(0, (lp as { reorder_point?: number } | undefined)?.reorder_point ?? ssQty);
    const ptfDays = Math.max(0, Math.round((lp as { planning_time_fence_days?: number } | undefined)?.planning_time_fence_days ?? 0));
    const fenceEnd = ptfDays > 0 ? addWorkdays(ds, loc?.calendar ?? null, start, ptfDays) : null;
    // SAP Strategy 20 (Pure MTO / Special Stock E): MTO segment never holds MTS safety stock; tracks dedicated order_stock
    if (isMto) ssQty = 0;
    let orderStock = isMto ? Math.max(0, (lp as { order_stock?: number } | undefined)?.order_stock ?? 0) : 0;

    // Build supply pool for FIFO pegging at this node (Pure MTO uses only Special Stock E order_stock, never unrestricted on_hand)
    const supplies: InternalSupply[] = [];
    if (!isMto && startOnHand > EPS) {
      supplies.push({ kind: "on_hand", id: `OH:${nk}`, date: start, avail_date: start, qty: startOnHand, rem: startOnHand });
    } else if (isMto && orderStock > EPS) {
      supplies.push({ kind: "on_hand", id: `OS:${nk}`, date: start, avail_date: start, qty: orderStock, rem: orderStock });
    }
    for (const sr of schedRecByNode.get(nk) ?? []) {
      supplies.push({ kind: "receipt", id: sr.id, date: sr.due_date, avail_date: sr.due_date, qty: sr.qty, rem: sr.qty });
    }

    const nodeBuckets: NodeBucket[] = [];
    const orderIds: string[] = [];
    const nodeReqsList = reqsByNode.get(nk) ?? [];

    for (let bi = 0; bi < buckets.length; bi++) {
      const grossInd = ind[bi];
      const grossDep = dep[bi];
      const sched = rec[bi];
      const needBeforeOrder = grossInd + grossDep;
      // Pure MTO uses dedicated Special Stock E (order_stock), ignoring unrestricted on-hand stock
      const effectiveOnHand = isMto ? orderStock : onHand;
      const projectedBefore = effectiveOnHand + sched - needBeforeOrder;
      let plannedQty = 0;
      let shortage = 0;

      const bucketSos = nodeReqsList.filter(
        (r) => r.kind === "sales_order" && bucketIndexFor(r.date, start, buckets) === bi && r.qty > EPS,
      );
      const bucketFcs = nodeReqsList.filter(
        (r) => r.kind === "forecast" && bucketIndexFor(r.date, start, buckets) === bi && r.qty > EPS,
      );
      const primarySoId = bucketSos.length > 0 ? bucketSos[0].id : null;
      const hasFirmSoInBucket = bucketSos.length > 0;
      const bucketSoQty = bucketSos.reduce((s, r) => s + r.qty, 0);
      const bucketFcQty = bucketFcs.reduce((s, r) => s + r.qty, 0);

      const skipMrp = lp?.mrp_type === "none";
      const ropTriggered =
        isRop &&
        ropLevel > EPS &&
        (projectedBefore < ropLevel - EPS || (projectedBefore <= ropLevel + EPS && (bi === 0 || needBeforeOrder > EPS)));
      const mrpTriggered = isRop
        ? ropTriggered
        : projectedBefore < ssQty - EPS && (needBeforeOrder > EPS || (loc?.type !== "customer" && ssQty > EPS));

      if (!skipMrp && mrpTriggered) {
        const netReq = isRop
          ? Math.max(0, (maxStock > ropLevel ? maxStock : ropLevel) - projectedBefore)
          : Math.max(0, ssQty - projectedBefore);
        if (primaryKind && (netReq > EPS || (isRop && (fixedLot > 0 || maxStock > projectedBefore)))) {
          const baseNet = Math.max(netReq, isRop ? Math.max(1, ropLevel - projectedBefore) : netReq);
          // Build order specs: Strategy 50 (ATO) splits same-bucket firm SO (convertible) vs unconsumed PIR (non-convertible VP)
          const rawSpecs: { net: number; convertible: boolean; salesOrder: string | null }[] = [];
          if (isAto && hasFirmSoInBucket && bucketFcQty > EPS && bucketSoQty > EPS && baseNet > EPS) {
            const soNet = Math.min(baseNet, bucketSoQty);
            const fcNet = Math.max(0, baseNet - soNet);
            if (soNet > EPS) rawSpecs.push({ net: soNet, convertible: true, salesOrder: primarySoId });
            if (fcNet > EPS) rawSpecs.push({ net: fcNet, convertible: false, salesOrder: null });
          } else {
            rawSpecs.push({
              net: baseNet,
              convertible: isAto ? hasFirmSoInBucket : true,
              salesOrder: isMto || (isAto && hasFirmSoInBucket) ? primarySoId : null,
            });
          }

          const sizeLotList = (specNet: number): number[] => {
            let qty = specNet;
            // Pure MTO (Strategy 20) always uses exact lot-for-lot (EX) per customer order
            if (!isMto) {
              if (lotPolicy === "FIXED" && fixedLot > 0) {
                qty = Math.ceil(specNet / fixedLot) * fixedLot;
              } else if (lotPolicy === "MIN_MAX" && maxStock > projectedBefore) {
                qty = Math.max(specNet, maxStock - projectedBefore);
              } else if (lotPolicy === "POQ") {
                let look = specNet;
                for (let k = 1; k < poqPeriods && bi + k < buckets.length; k++) {
                  look += Math.max(0, ind[bi + k] + dep[bi + k] - rec[bi + k]);
                }
                qty = Math.max(specNet, look);
              } else if (lotPolicy === "EOQ") {
                const annualDem = Math.max(1, avgDaily * 365);
                const orderSetup =
                  primaryKind === "buy"
                    ? Math.max(250, buySrcs[0].ordering_cost ?? 500)
                    : primaryKind === "make"
                      ? Math.max(500, (makeSrcs[0].operations ?? []).reduce((s, o) => s + (o.setup_hours ?? 0.5) * 350, 0))
                      : 500;
                const holdPerUnitYr = Math.max(0.5, unitVal * rate);
                const eoq = Math.sqrt((2 * annualDem * orderSetup) / holdPerUnitYr);
                qty = Math.max(specNet, Math.round(eoq));
              }
            }
            // Modifier 1: Assembly scrap uplift (production_sources.scrap_rate)
            if (primaryKind === "make") {
              const scrapRate = Math.max(0, (makeSrcs[0] as { scrap_rate?: number }).scrap_rate ?? 0);
              if (scrapRate > EPS && scrapRate < 0.99) {
                qty = Math.ceil(qty / (1 - scrapRate));
              }
            }
            // Modifiers 2-4: Min lot size, Max lot size splitting (BSTMA — never truncate!), Rounding
            let rem = Math.ceil(qty);
            if (rem <= 0) return [];
            if (maxQty > 0 && rem > maxQty) {
              const chunks: number[] = [];
              const cap = rounding > 0 ? Math.max(rounding, Math.floor(maxQty / rounding) * rounding) : Math.floor(maxQty);
              const safeCap = Math.max(1, cap);
              while (rem > 0) {
                let chunk = Math.min(rem, safeCap);
                if (minQty > 0 && chunk < minQty && minQty <= maxQty) chunk = minQty;
                if (rounding > 0) chunk = Math.ceil(chunk / rounding) * rounding;
                chunk = Math.ceil(chunk);
                chunks.push(chunk);
                rem -= chunk;
              }
              return chunks;
            }
            if (minQty > 0 && rem < minQty) rem = minQty;
            if (rounding > 0) rem = Math.ceil(rem / rounding) * rounding;
            return [Math.ceil(rem)];
          };

          const needDate = buckets[bi].start;
          const calId = loc?.calendar ?? null;

          for (const spec of rawSpecs) {
            const qtys = sizeLotList(spec.net);
            for (const qty of qtys) {
              // Calendar-aware SAP backward scheduling:
              // - Make: GR processing (working days) + in-house production time (working days)
              // - Buy: GR processing (working days) + planned delivery time PLIFZ (calendar days)
              // - Transfer: GR processing (working days) + transit days (calendar days)
              let wantedStart: string;
              if (primaryKind === "make") {
                const finishBeforeGr = grDays > 0 ? subWorkdays(ds, calId, needDate, grDays) : needDate;
                wantedStart = subWorkdays(ds, calId, finishBeforeGr, makeProdDays);
              } else if (primaryKind === "buy") {
                const afterGr = grDays > 0 ? subWorkdays(ds, calId, needDate, grDays) : needDate;
                const buyLt = Math.max(1, Math.round(buySrcs[0].lead_time_days ?? 7));
                wantedStart = addDays(afterGr, -buyLt);
              } else {
                const afterGr = grDays > 0 ? subWorkdays(ds, calId, needDate, grDays) : needDate;
                const trLt = Math.max(1, Math.round(laneSrcs[0].modes?.[0]?.transit_days ?? 3));
                wantedStart = addDays(afterGr, -trLt);
              }

              const startInPast = wantedStart < start;
              let startDate = startInPast
                ? primaryKind === "make" && !isWorkday(ds, calId, start)
                  ? addWorkdays(ds, calId, start, 1)
                  : start
                : wantedStart;
              let dueDate: string;
              if (startInPast) {
                if (primaryKind === "make") {
                  dueDate = addWorkdays(ds, calId, startDate, makeProdDays + grDays);
                } else if (primaryKind === "buy") {
                  const buyLt = Math.max(1, Math.round(buySrcs[0].lead_time_days ?? 7));
                  const arrival = addDays(startDate, buyLt);
                  dueDate = grDays > 0 ? addWorkdays(ds, calId, arrival, grDays) : arrival;
                } else {
                  const trLt = Math.max(1, Math.round(laneSrcs[0].modes?.[0]?.transit_days ?? 3));
                  const arrival = addDays(startDate, trLt);
                  dueDate = grDays > 0 ? addWorkdays(ds, calId, arrival, grDays) : arrival;
                }
              } else {
                dueDate = needDate;
              }

              let fenceShifted = false;
              if (fenceEnd && dueDate < fenceEnd) {
                fenceShifted = true;
                dueDate = fenceEnd;
                if (primaryKind === "make") {
                  const fFinish = grDays > 0 ? subWorkdays(ds, calId, fenceEnd, grDays) : fenceEnd;
                  const fStart = subWorkdays(ds, calId, fFinish, makeProdDays);
                  startDate = fStart < start ? start : fStart;
                } else if (primaryKind === "buy") {
                  const fAfterGr = grDays > 0 ? subWorkdays(ds, calId, fenceEnd, grDays) : fenceEnd;
                  const fStart = addDays(fAfterGr, -Math.max(1, Math.round(buySrcs[0].lead_time_days ?? 7)));
                  startDate = fStart < start ? start : fStart;
                } else {
                  const fAfterGr = grDays > 0 ? subWorkdays(ds, calId, fenceEnd, grDays) : fenceEnd;
                  const fStart = addDays(fAfterGr, -Math.max(1, Math.round(laneSrcs[0].modes?.[0]?.transit_days ?? 3)));
                  startDate = fStart < start ? start : fStart;
                }
              }

              let capShift = 0;
              let stepRes: Record<string, string> = {};
              let otHrs: Record<string, number> = {};

              let orderId = "";
              let sourceId = "";
              let origin: string | null = null;
              let orderUnitCost = unitVal;
              let orderTotalCost = 0;
              const costs: Record<string, number> = {};

              if (primaryKind === "make") {
                const ps = makeSrcs[0];
                orderId = `MO-${String(makeSeq++).padStart(4, "0")}`;
                sourceId = ps.id;
                const alloc = allocateMakeCapacity(ps, qty, orderId, prodId, startDate, makeProdDays);
                startDate = alloc.startDate;
                if (alloc.shiftDays !== 0) {
                  dueDate = addWorkdays(ds, calId, alloc.startDate, makeProdDays + grDays);
                  if (fenceEnd && dueDate < fenceEnd) {
                    dueDate = fenceEnd;
                    fenceShifted = true;
                  }
                }
                capShift = alloc.shiftDays;
                stepRes = alloc.stepResources;
                otHrs = alloc.overtimeHours;
                costs.production = alloc.runCost;
                costs.setup = alloc.setupCost;
                orderTotalCost = alloc.runCost + alloc.setupCost;
                orderUnitCost = qty > 0 ? orderTotalCost / qty : 0;
                productionCost += alloc.runCost;
                setupCost += alloc.setupCost;

                // Explode BOM dependent demand at this plant
                const depBucket = bucketIndexFor(startDate, start, buckets);
                const outQty = Math.max(1e-9, ps.output_qty ?? 1);
                for (const line of ps.components ?? []) {
                  const scrap = line.scrap ?? 0;
                  const lineQty = line.qty ?? (line as { qty_per?: number }).qty_per ?? 1;
                  const rawNeed = line.fixed_qty ? lineQty : (qty * lineQty) / outQty;
                  const compQty = Math.ceil(rawNeed / Math.max(0.01, 1 - scrap));
                  const compKey = `${locId}|${line.product}`;
                  ensureArr(depDemand, compKey)[depBucket] += compQty;
                  addNodeReq(compKey, {
                    id: `REQ-${String(reqSeq++).padStart(4, "0")}`,
                    kind: "dependent",
                    location: locId,
                    product: line.product,
                    date: startDate,
                    qty: compQty,
                    parent_order: orderId,
                    priority: 100,
                    consumed_forecast: 0,
                    past_due: startDate < start,
                  });
                }
              } else if (primaryKind === "buy") {
                const pu = buySrcs[0];
                orderId = `PO-P-${String(buySeq++).padStart(4, "0")}`;
                sourceId = pu.id;
                origin = pu.supplier;
                const rawUnitPrice = pu.price ?? unitVal;
                const unitPrice = toCompanyCurrency(ds, rawUnitPrice, pu.currency);
                const purC = Math.round(unitPrice * qty * (1 + (pu.duty_rate ?? 0)) * 100) / 100;
                const ordC = Math.round(toCompanyCurrency(ds, pu.ordering_cost ?? 0, pu.currency) * 100) / 100;
                costs.purchase = purC;
                costs.ordering = ordC;
                orderTotalCost = purC + ordC;
                orderUnitCost = unitPrice;
                purchaseCost += purC;
                orderingCost += ordC;
              } else {
                const ln = laneSrcs[0];
                orderId = `TR-${String(trSeq++).padStart(4, "0")}`;
                sourceId = ln.id;
                origin = ln.origin;
                const mode = ln.modes?.[0];
                const freightPerUnit = mode?.cost_per_unit ?? 1.5;
                const trC = Math.round((freightPerUnit * qty + (mode?.cost_per_shipment ?? 0)) * 100) / 100;
                const handC = Math.round((loc?.handling_cost_per_unit ?? 0) * qty * 100) / 100;
                costs.transport = trC;
                if (handC > 0) costs.handling = handC;
                orderTotalCost = trC + handC;
                orderUnitCost = freightPerUnit;
                transportCost += trC;
                handlingCost += handC;

                const depBucket = bucketIndexFor(startDate, start, buckets);
                const origKey = `${ln.origin}|${prodId}`;
                ensureArr(depDemand, origKey)[depBucket] += qty;
                addNodeReq(origKey, {
                  id: `REQ-${String(reqSeq++).padStart(4, "0")}`,
                  kind: "transfer",
                  location: ln.origin,
                  product: prodId,
                  date: startDate,
                  qty,
                  parent_order: orderId,
                  priority: 100,
                  consumed_forecast: 0,
                  past_due: startDate < start,
                });
              }

              const delayDays = Math.max(0, diffDays(needDate, dueDate));
              const orderObj: PlannedOrder = {
                id: orderId,
                kind: primaryKind,
                location: locId,
                product: prodId,
                qty,
                source_id: sourceId,
                origin,
                need_date: needDate,
                start_date: startDate,
                due_date: dueDate,
                available_date: dueDate,
                start_in_past: startInPast,
                wanted_start: startInPast ? wantedStart : null,
                fence_shifted: fenceShifted,
                convertible: spec.convertible,
                sales_order: spec.salesOrder,
                unit_cost: Math.round(orderUnitCost * 100) / 100,
                total_cost: Math.round(orderTotalCost * 100) / 100,
                costs,
                shipments: primaryKind === "transfer" ? 1 : null,
                delay_days: delayDays,
                projected_available_date: dueDate,
                projected_on_time_qty: delayDays > 0 ? 0 : qty,
                limited_by: fenceShifted
                  ? "fence"
                  : delayDays > 0 && capShift > 0
                    ? "capacity"
                    : delayDays > 0
                      ? "lead_time"
                      : null,
                limited_at: delayDays > 0 ? locId : null,
                limited_until: delayDays > 0 ? dueDate : null,
                lot_excess: Math.max(0, qty - spec.net),
                for_buffer: Math.min(qty, Math.max(0, ssQty - Math.max(0, projectedBefore))),
                for_lot_size: Math.max(0, qty - spec.net),
                capacity_shift_days: capShift,
                step_resources: stepRes,
                overtime_hours: otHrs,
                open_later: [],
              };
              orders.push(orderObj);
              orderById.set(orderId, orderObj);
              orderIds.push(orderId);
              supplies.push({ kind: "order", id: orderId, date: needDate, avail_date: dueDate, qty, rem: qty });
              plannedQty += qty;

              if (startInPast) {
                exceptions.push({
                  code: "START_IN_PAST",
                  severity: "warning",
                  location: locId,
                  product: prodId,
                  resource: null,
                  order_id: orderId,
                  message: `${orderId} for ${prodId} at ${locId} needs to start on ${wantedStart}, before planning start.`,
                  date: needDate,
                  qty,
                });
              }
              if (fenceShifted) {
                exceptions.push({
                  code: "FENCE_SHIFTED",
                  severity: "warning",
                  location: locId,
                  product: prodId,
                  resource: null,
                  order_id: orderId,
                  message: `${orderId} for ${prodId} at ${locId} shifted to planning time fence end ${fenceEnd}.`,
                  date: needDate,
                  qty,
                });
              }
            }
          }
        } else if (projectedBefore < -EPS) {
          shortage = Math.abs(projectedBefore);
          exceptions.push({
            code: "SHORTAGE",
            severity: "error",
            location: locId,
            product: prodId,
            resource: null,
            order_id: null,
            message: `Shortage of ${Math.round(shortage)} units for ${prodId} at ${locId} in ${buckets[bi].label} (no supply source).`,
            date: buckets[bi].start,
            qty: shortage,
          });
        }
      }

      if (isMto) {
        orderStock = Math.max(0, projectedBefore + plannedQty);
      } else {
        onHand = Math.max(0, projectedBefore + plannedQty);
      }
      const belowSafety = Math.max(0, ssQty - (isMto ? orderStock : onHand));
      const bucketDays = Math.max(1, diffDays(buckets[bi].start, buckets[bi].end) + 1);
      const bHold = Math.round(onHand * unitVal * rate * (bucketDays / 365) * 100) / 100;
      holdingCost += bHold;
      invValSum += onHand * unitVal;

      nodeBuckets.push({
        bucket: bi,
        gross_independent: grossInd,
        gross_dependent: grossDep,
        expiring: 0,
        scheduled_receipts: sched,
        planned_receipts: plannedQty,
        projected_on_hand: onHand,
        safety_stock: ssQty,
        target_stock: ssQty,
        below_safety: belowSafety,
        shortage,
        holding_cost: bHold,
        at_risk: 0, // populated accurately after pegging + upstream delay propagation
      });
    }

    invValEnd += onHand * unitVal;
    nodeSupplies.set(nk, supplies);

    nodePlans.push({
      location: locId,
      product: prodId,
      llc: rankNode(`${locId}|${prodId}`),
      strategy: lp?.strategy ?? "MTS",
      mrp_type: lp?.mrp_type ?? "deterministic",
      lot_policy: lotPolicy,
      unit_value: unitVal,
      value_basis: valBasis,
      on_hand: startOnHand,
      safety_stock_method: ssMethod,
      safety_stock_note: "",
      lead_time_days: leadTimeDays,
      sources: [
        ...makeSrcs.map((s) => s.id),
        ...buySrcs.map((s) => s.id),
        ...laneSrcs.map((s) => s.id),
      ],
      buckets: nodeBuckets,
      order_ids: orderIds,
    });
  }

  // ---- Pass 2: Full Multi-Echelon FIFO Pegging ----
  const pegsByReq = new Map<string, Peg[]>();
  const reqsByParent = new Map<string, Requirement[]>();
  for (const r of reqs) {
    if (r.parent_order) {
      if (!reqsByParent.has(r.parent_order)) reqsByParent.set(r.parent_order, []);
      reqsByParent.get(r.parent_order)!.push(r);
    }
  }

  for (const nk of orderedKeys) {
    const nodeReqs = [...(reqsByNode.get(nk) ?? [])].sort(
      (a, b) => a.date.localeCompare(b.date) || a.priority - b.priority || a.id.localeCompare(b.id),
    );
    const supList = [...(nodeSupplies.get(nk) ?? [])].sort((a, b) => a.avail_date.localeCompare(b.avail_date));
    for (const r of nodeReqs) {
      let need = r.qty;
      for (const s of supList) {
        if (need <= EPS) break;
        if (s.rem <= EPS) continue;
        const take = Math.min(need, s.rem);
        s.rem -= take;
        need -= take;
        const p: Peg = {
          requirement_id: r.id,
          supply_kind: s.kind,
          supply_id: s.id,
          qty: Math.round(take * 1000) / 1000,
        };
        pegs.push(p);
        if (!pegsByReq.has(r.id)) pegsByReq.set(r.id, []);
        pegsByReq.get(r.id)!.push(p);
      }
    }
  }

  // ---- Pass 3: Bottom-Up Upstream Delay Propagation (Suppliers -> Plants -> DCs -> Customers) ----
  // Process orders from highest LLC (RM/buy) up to lowest LLC (FG/customer transfer)
  const sortedOrdersBottomUp = [...orders].sort(
    (a, b) => rankNode(`${b.location}|${b.product}`) - rankNode(`${a.location}|${a.product}`),
  );
  const receiptAvail = new Map((ds.receipts ?? []).map((r) => [r.id, r.confirmed_date || r.due_date]));

  for (const o of sortedOrdersBottomUp) {
    const childReqs = reqsByParent.get(o.id) ?? [];
    if (childReqs.length === 0) continue;
    let worstInputDelay = 0;
    let worstLimitedBy: string | null = o.limited_by ?? null;
    let worstLimitedAt: string | null = o.limited_at ?? null;
    let worstLimitedUntil: string | null = o.limited_until ?? null;
    let minOnTimeFrac = 1;

    for (const cr of childReqs) {
      const cPegs = pegsByReq.get(cr.id) ?? [];
      let onTimeInput = 0;
      let latestInputDate = cr.date;
      for (const p of cPegs) {
        let supDate = start;
        let limBy: string | null = null;
        let limAt: string | null = null;
        if (p.supply_kind === "order") {
          const so = orderById.get(p.supply_id);
          if (so) {
            supDate = so.projected_available_date || so.available_date;
            limBy = so.limited_by || (so.delay_days > 0 ? `${so.product} (${so.origin || so.location})` : null);
            limAt = so.limited_at || so.location;
          }
        } else if (p.supply_kind === "receipt") {
          supDate = receiptAvail.get(p.supply_id) ?? start;
        }
        if (supDate <= cr.date) {
          onTimeInput += p.qty;
        } else {
          if (supDate > latestInputDate) {
            latestInputDate = supDate;
            worstLimitedBy = limBy || `${cr.product}`;
            worstLimitedAt = limAt || cr.location;
            worstLimitedUntil = supDate;
          }
        }
      }
      const covered = cPegs.reduce((s, p) => s + p.qty, 0);
      if (covered < cr.qty - EPS) {
        worstInputDelay = Math.max(worstInputDelay, horizonDays);
        worstLimitedBy = `${cr.product} shortage`;
        worstLimitedAt = cr.location;
      } else {
        const d = Math.max(0, diffDays(cr.date, latestInputDate));
        if (d > worstInputDelay) worstInputDelay = d;
      }
      const frac = cr.qty > EPS ? Math.min(1, onTimeInput / cr.qty) : 1;
      if (frac < minOnTimeFrac) minOnTimeFrac = frac;
    }

    if (worstInputDelay > 0) {
      const projAvail = addDays(o.available_date, worstInputDelay);
      const totalDelay = Math.max(o.delay_days ?? 0, diffDays(o.need_date, projAvail));
      o.projected_available_date = projAvail;
      o.delay_days = totalDelay;
      o.projected_on_time_qty = o.start_in_past ? 0 : Math.round(o.qty * minOnTimeFrac * 100) / 100;
      o.limited_by = worstLimitedBy;
      o.limited_at = worstLimitedAt;
      o.limited_until = worstLimitedUntil || projAvail;
    }
  }

  // ---- Pass 4: Compute Exact Demand-at-Risk & On-Time Fill Rate from Pegs ----
  const nodePlanByKey = new Map(nodePlans.map((np) => [`${np.location}|${np.product}`, np]));
  const reqCoverage = new Map<string, ReqCoverage>();
  let lateDemandQty = 0;

  for (const r of reqs) {
    if (r.kind !== "forecast" && r.kind !== "sales_order") continue;
    const rPegs = pegsByReq.get(r.id) ?? [];
    let onTime = 0;
    let latestDate = r.date;
    let firstLateOrder: string | null = null;
    let limBy: string | null = null;
    let limAt: string | null = null;
    let limUntil: string | null = null;
    for (const p of rPegs) {
      let supDate = start;
      let onTimeShare = p.qty;
      if (p.supply_kind === "order") {
        const so = orderById.get(p.supply_id);
        if (so) {
          supDate = so.projected_available_date || so.available_date;
          if (supDate > r.date) {
            const frac = so.qty > EPS ? Math.min(1, (so.projected_on_time_qty ?? 0) / so.qty) : 0;
            onTimeShare = p.qty * frac;
            if (!firstLateOrder) firstLateOrder = so.id;
            if (!limBy && so.limited_by) {
              limBy = so.limited_by;
              limAt = so.limited_at;
              limUntil = so.limited_until;
            }
          }
        }
      } else if (p.supply_kind === "receipt") {
        supDate = receiptAvail.get(p.supply_id) ?? start;
        if (supDate > r.date) onTimeShare = 0;
      }
      onTime += onTimeShare;
      if (supDate > latestDate) latestDate = supDate;
    }
    const atRisk = Math.max(0, Math.round((r.qty - onTime) * 1000) / 1000);
    reqCoverage.set(r.id, {
      onTimeQty: Math.min(r.qty, Math.round(onTime * 1000) / 1000),
      lateQty: atRisk,
      availDate: latestDate,
      delayDays: Math.max(0, diffDays(r.date, latestDate)),
      limitedBy: limBy,
      limitedAt: limAt,
      limitedUntil: limUntil,
      firstLateOrder,
    });
    if (atRisk > EPS) {
      lateDemandQty += atRisk;
      const np = nodePlanByKey.get(`${r.location}|${r.product}`);
      if (np) {
        const bi = bucketIndexFor(r.date, start, buckets);
        np.buckets[bi].at_risk = Math.round(((np.buckets[bi].at_risk ?? 0) + atRisk) * 100) / 100;
      }
      exceptions.push({
        code: "DEMAND_AT_RISK",
        severity: "error",
        location: r.location,
        product: r.product,
        resource: null,
        order_id: firstLateOrder,
        message: `${Math.round(atRisk)} units of ${r.product} at ${r.location} due ${r.date} arrive late (${latestDate}).`,
        date: r.date,
        qty: Math.round(atRisk * 100) / 100,
      });
    }
  }

  // ---- Pass 5: Resource capacity plans honoring calendars & capacity_changes ----
  let maxUtil = 0;
  const resources: ResourcePlan[] = (ds.resources ?? []).map((r) => {
    const dailyObj: Record<string, number> = {};
    const dm = resDailyLoad.get(r.id);
    if (dm) {
      for (const [d, h] of dm) dailyObj[d] = Math.round(h * 100) / 100;
    }
    const rBuckets = buckets.map((b) => {
      let avail = 0;
      let otAvail = 0;
      const span = Math.max(1, diffDays(b.start, b.end) + 1);
      for (let k = 0; k < span; k++) {
        const d = addDays(b.start, k);
        const cap = resourceDayCapacity(ds, r, d);
        avail += cap.regular;
        otAvail += cap.overtime;
      }
      avail = Math.round(avail * 100) / 100;
      otAvail = Math.round(otAvail * 100) / 100;
      let req = 0;
      for (const [d, h] of Object.entries(dailyObj)) {
        if (d >= b.start && d <= b.end) req += h;
      }
      const util = avail > 0 ? req / avail : req > EPS ? 2.0 : 0;
      if (r.finite !== false && util > maxUtil) maxUtil = util;
      if (r.finite !== false && req > avail + otAvail + 1e-6) {
        exceptions.push({
          code: "CAPACITY_OVERLOAD",
          severity: "warning",
          location: r.location,
          product: null,
          resource: r.id,
          order_id: null,
          message: `Resource ${r.name || r.id} is at ${Math.round(util * 100)}% load in ${b.label}.`,
          date: b.start,
          qty: Math.round((req - avail) * 10) / 10,
        });
      }
      return {
        bucket: b.index,
        load_hours: Math.round(req * 100) / 100,
        capacity_hours: avail,
        overtime_hours: otAvail,
        utilization: Math.round(util * 1000) / 1000,
      };
    });
    return {
      resource: r.id,
      location: r.location,
      kind: r.kind ?? "machine",
      finite: r.finite ?? true,
      buckets: rBuckets,
      daily_load: dailyObj,
      orders: resOrders.get(r.id) ?? [],
    };
  });

  const totalCost = Math.round((purchaseCost + productionCost + setupCost + orderingCost + transportCost + handlingCost + holdingCost) * 100) / 100;
  const invValAvg = buckets.length > 0 ? Math.round((invValSum / buckets.length) * 100) / 100 : invValStart;
  const onTimeQty = Math.max(0, Math.round((totalIndependent - lateDemandQty) * 100) / 100);
  const fillRate = totalIndependent > EPS ? onTimeQty / totalIndependent : 1;

  const firmingSha = crypto
    .createHash("sha256")
    .update(JSON.stringify(orders.map((o) => [o.id, o.qty, o.start_date, o.due_date])))
    .digest("hex")
    .slice(0, 16);

  const plan: PlanResult = {
    ok: true,
    currency,
    carrying_rate: rate,
    buckets,
    nodes: nodePlans,
    orders,
    requirements: [],
    receipts: receiptsOut,
    pegs: [],
    resources,
    exceptions,
    kpis: {
      purchase_cost: Math.round(purchaseCost * 100) / 100,
      production_cost: Math.round(productionCost * 100) / 100,
      setup_cost: Math.round(setupCost * 100) / 100,
      ordering_cost: Math.round(orderingCost * 100) / 100,
      transport_cost: Math.round(transportCost * 100) / 100,
      handling_cost: Math.round(handlingCost * 100) / 100,
      holding_cost: Math.round(holdingCost * 100) / 100,
      total_cost: totalCost,
      inventory_value_start: Math.round(invValStart * 100) / 100,
      inventory_value_end: Math.round(invValEnd * 100) / 100,
      inventory_value_avg: invValAvg,
      orders_make: orders.filter((o) => o.kind === "make").length,
      orders_buy: orders.filter((o) => o.kind === "buy").length,
      orders_transfer: orders.filter((o) => o.kind === "transfer").length,
      independent_demand: Math.round(totalIndependent * 100) / 100,
      on_time_qty: onTimeQty,
      on_time_fill_rate: Math.round(fillRate * 10000) / 10000,
      max_utilization: Math.round(maxUtil * 1000) / 1000,
    },
    issues: val.issues,
    planned_again: null,
    firming_sha256: firmingSha,
  };

  return { plan, requirements: reqs, pegs, reqCoverage };
}

export function runPlan(ds: Dataset, includePegging = false): PlanResult {
  const b = computePlanBundle(ds);
  if (includePegging) {
    return { ...b.plan, requirements: b.requirements, pegs: b.pegs };
  }
  return b.plan;
}

/**
 * Bi-directional 6-level multi-echelon pegging trace (matches scp/engine/scp/plan/trace.py):
 * - serves(): walks upstream from an order to the customer demand it covers
 * - needs(): walks downstream from an order through BOM/transfers to the supplier POs and stock it depends on
 */
export function runPlanTrace(ds: Dataset, what: { order?: string; location?: string; product?: string }): PlanTrace {
  const b = computePlanBundle(ds);
  const reqById = new Map(b.requirements.map((r) => [r.id, r]));
  const bySupply = new Map<string, Peg[]>();
  const byReq = new Map<string, Peg[]>();
  const byParent = new Map<string, Requirement[]>();
  const byNode = new Map<string, Requirement[]>();

  for (const r of b.requirements) {
    const nk = `${r.location}|${r.product}`;
    if (!byNode.has(nk)) byNode.set(nk, []);
    byNode.get(nk)!.push(r);
    if (r.parent_order) {
      if (!byParent.has(r.parent_order)) byParent.set(r.parent_order, []);
      byParent.get(r.parent_order)!.push(r);
    }
  }
  for (const p of b.pegs) {
    if (!bySupply.has(p.supply_id)) bySupply.set(p.supply_id, []);
    bySupply.get(p.supply_id)!.push(p);
    if (!byReq.has(p.requirement_id)) byReq.set(p.requirement_id, []);
    byReq.get(p.requirement_id)!.push(p);
  }

  const outReqs = new Map<string, Requirement>();
  const outPegs = new Map<string, Peg>();
  const addPeg = (p: Peg) => outPegs.set(`${p.requirement_id}|${p.supply_kind}|${p.supply_id}`, p);

  const DEPTH = 6;
  const serves = (supplyId: string, depth: number, seen: Set<string>) => {
    for (const p of bySupply.get(supplyId) ?? []) {
      addPeg(p);
      const r = reqById.get(p.requirement_id);
      if (!r) continue;
      outReqs.set(r.id, r);
      if (r.parent_order && depth < DEPTH && !seen.has(r.parent_order)) {
        const next = new Set(seen);
        next.add(r.parent_order);
        serves(r.parent_order, depth + 1, next);
      }
    }
  };

  const needs = (orderId: string, depth: number, seen: Set<string>) => {
    for (const r of byParent.get(orderId) ?? []) {
      outReqs.set(r.id, r);
      for (const p of byReq.get(r.id) ?? []) {
        addPeg(p);
        if (p.supply_kind === "order" && depth < DEPTH && !seen.has(p.supply_id)) {
          const next = new Set(seen);
          next.add(p.supply_id);
          needs(p.supply_id, depth + 1, next);
        }
      }
    }
  };

  if (what.order) {
    serves(what.order, 0, new Set([what.order]));
    needs(what.order, 0, new Set([what.order]));
  } else if (what.location && what.product) {
    for (const r of byNode.get(`${what.location}|${what.product}`) ?? []) {
      outReqs.set(r.id, r);
      for (const p of byReq.get(r.id) ?? []) addPeg(p);
    }
  }

  return { requirements: [...outReqs.values()], pegs: [...outPegs.values()] };
}

/**
 * True Capacity Levelling preview (matches scp/engine/scp/plan/level.py):
 * Runs the plan unconstrained vs capacity_constrained and diffs make orders and daily peaks.
 */
export function runLevelPreview(ds: Dataset): LevelPreview {
  const cloneWith = (on: boolean): Dataset => ({
    ...ds,
    settings: { ...ds.settings, capacity_constrained: on },
  });
  const off = runPlan(cloneWith(false));
  if (!off.ok) {
    return {
      ok: false,
      active: Boolean(ds.settings?.capacity_constrained),
      moves: [],
      resources: [],
      late_before: 0,
      late_after: 0,
      fill_before: 1,
      fill_after: 1,
      issues: off.issues,
    };
  }
  const on = runPlan(cloneWith(true));

  const keyOf = (o: PlannedOrder) => `${o.location}|${o.product}|${o.need_date}|${o.source_id}`;
  const wasMap = new Map<string, PlannedOrder[]>();
  for (const o of off.orders) {
    if (o.kind !== "make") continue;
    const k = keyOf(o);
    if (!wasMap.has(k)) wasMap.set(k, []);
    wasMap.get(k)!.push(o);
  }

  const moves: LevelMove[] = [];
  for (const o of on.orders) {
    if (o.kind !== "make") continue;
    const cands = wasMap.get(keyOf(o));
    if (!cands || cands.length === 0) continue;
    cands.sort((a, b) => Math.abs(a.qty - o.qty) - Math.abs(b.qty - o.qty));
    const b = cands.shift()!;
    const hasAlt = Object.keys(o.step_resources ?? {}).length > 0;
    if (b.available_date === o.available_date && b.start_date === o.start_date && !hasAlt) continue;
    moves.push({
      order: o.id,
      location: o.location,
      product: o.product,
      qty: o.qty,
      need_date: o.need_date,
      was_start: b.start_date,
      was_available: b.available_date,
      start: o.start_date,
      available: o.available_date,
      shift_days: diffDays(b.available_date, o.available_date),
      late_days: Math.max(0, diffDays(o.need_date, o.available_date)),
      step_resources: o.step_resources ?? {},
    });
  }
  moves.sort((a, b) => b.late_days - a.late_days || a.shift_days - b.shift_days || a.need_date.localeCompare(b.need_date));

  const dayStats = (p: PlanResult) => {
    const map = new Map<string, { peak: number; over: number; hours: number }>();
    for (const rp of p.resources) {
      const r = (ds.resources ?? []).find((x) => x.id === rp.resource);
      let peak = 0;
      let over = 0;
      let hours = 0;
      for (const [d, h] of Object.entries(rp.daily_load ?? {})) {
        hours += h;
        const cap = r ? resourceDayCapacity(ds, r, d).regular : 8;
        const u = cap > 0 ? h / cap : h > EPS ? 9.99 : 0;
        if (u > peak) peak = u;
        if (rp.finite && u > 1 + 1e-6) over += 1;
      }
      map.set(rp.resource, { peak: Math.round(peak * 1000) / 1000, over, hours: Math.round(hours * 100) / 100 });
    }
    return map;
  };

  const beforeDays = dayStats(off);
  const afterDays = dayStats(on);

  return {
    ok: true,
    active: Boolean(ds.settings?.capacity_constrained),
    moves,
    resources: off.resources.map((rp) => {
      const a = beforeDays.get(rp.resource) ?? { peak: 0, over: 0, hours: 0 };
      const b = afterDays.get(rp.resource) ?? { peak: 0, over: 0, hours: 0 };
      return {
        resource: rp.resource,
        finite: rp.finite,
        peak_before: a.peak,
        peak_after: b.peak,
        overloaded_days_before: a.over,
        overloaded_days_after: b.over,
        hours: a.hours,
      };
    }),
    late_before: off.orders.filter((o) => o.kind === "make" && o.available_date > o.need_date).length,
    late_after: on.orders.filter((o) => o.kind === "make" && o.available_date > o.need_date).length,
    fill_before: off.kpis.on_time_fill_rate,
    fill_after: on.kpis.on_time_fill_rate,
    issues: off.issues,
  };
}

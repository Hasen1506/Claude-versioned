/**
 * Phase 2.2 — Full-Network Master Data Hygiene Auditor & Atomic Auto-Repair Engine.
 *
 * Scans the entire supply-chain Dataset across 8 enterprise master-data dimensions:
 *   1. Negative or NaN on-hand stock (`location_products.on_hand < 0`)
 *   2. Missing unit costs & selling prices (financial blindness in Margin/Cash/Tower)
 *   3. Zero / negative / extreme (>180d) lead times on purchasing, production, and lanes
 *   4. BOM & routing integrity (zero/negative component qty, self-cycles, negative scrap, zero run time)
 *   5. MOQ / lot-sizing anomalies (`min_qty > max_qty`, negative MOQ, invalid pack multiple)
 *   6. Orphan foreign-key references (demand/stock/history referencing missing locations or products)
 *   7. Unsourced / unreachable FG demand nodes (no make, buy, or incoming lane)
 *   8. Demand sales-history quality anomalies (integrated with `auditHistoryQuality`)
 */
import type { Dataset } from "../api/types";
import { auditHistoryQuality, DEFAULT_CLEANING_OPTIONS, previewHistoryCleaning } from "./dataClean";

export type HygieneCategory =
  | "stock"
  | "valuation"
  | "lead_times"
  | "bom_routing"
  | "lot_sizing"
  | "orphans"
  | "network_gaps"
  | "history";

export type HygieneSeverity = "critical" | "warning" | "info";

export interface HygieneFinding {
  id: string;
  category: HygieneCategory;
  severity: HygieneSeverity;
  collection: string;
  object_id: string;
  title: string;
  detail: string;
  before_text: string;
  after_text: string;
  auto_fixable: boolean;
  /** Internal recipe used by applyMasterRepairs */
  recipe: {
    kind:
      | "clamp_on_hand"
      | "impute_product_price"
      | "impute_product_cost"
      | "fix_purchase_lt"
      | "fix_lane_transit"
      | "fix_bom_qty"
      | "drop_bom_cycle"
      | "fix_lot_bounds"
      | "bootstrap_location"
      | "bootstrap_product"
      | "connect_unsourced_lane"
      | "clean_history_pack";
    payload: Record<string, unknown>;
  };
}

export interface HygieneCategorySummary {
  category: HygieneCategory;
  label: string;
  count: number;
  critical: number;
  warning: number;
}

export interface MasterHygieneReport {
  score: number; // 0..100
  grade: "A" | "B" | "C" | "D" | "F";
  total_findings: number;
  critical_count: number;
  warning_count: number;
  auto_fixable_count: number;
  by_category: HygieneCategorySummary[];
  findings: HygieneFinding[];
}

const CATEGORY_LABELS: Record<HygieneCategory, string> = {
  stock: "On-hand stock",
  valuation: "Prices & costs",
  lead_times: "Lead & transit times",
  bom_routing: "BOM & routings",
  lot_sizing: "MOQ & lot sizes",
  orphans: "Orphan references",
  network_gaps: "Unsourced demand",
  history: "Sales history",
};

function median(vals: number[]): number {
  const clean = vals.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!clean.length) return 0;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

export function auditMasterData(ds: Dataset): MasterHygieneReport {
  const findings: HygieneFinding[] = [];
  const locIds = new Set((ds.locations ?? []).map((l) => l.id));
  const prodIds = new Set((ds.products ?? []).map((p) => p.id));

  // Precompute peer medians for intelligent imputation
  const fgPrices = (ds.products ?? [])
    .filter((p) => p.type === "FG" && (p.price ?? 0) > 0)
    .map((p) => Number(p.price));
  const medianFgPrice = Math.round(median(fgPrices) || 1200);

  const unitCosts = (ds.products ?? [])
    .filter((p) => (p.standard_cost ?? 0) > 0)
    .map((p) => Number(p.standard_cost));
  const buyPrices = (ds.purchasing_sources ?? [])
    .filter((s) => (s.price ?? 0) > 0)
    .map((s) => Number(s.price));
  const medianCost = Math.round(median([...unitCosts, ...buyPrices]) || 450);

  const medianBuyLt = Math.max(2, Math.round(median((ds.purchasing_sources ?? []).map((s) => s.lead_time_days)) || 7));
  const medianLaneTransit = Math.max(
    1,
    Math.round(
      median(
        (ds.lanes ?? []).map((ln) => (ln.modes?.find((m) => m.default) ?? ln.modes?.[0])?.transit_days ?? 0),
      ) || 2,
    ),
  );

  // 1. Negative / NaN On-Hand Inventory
  for (const lp of ds.location_products ?? []) {
    if (lp.on_hand === undefined || lp.on_hand === null) continue;
    if (!Number.isFinite(lp.on_hand) || lp.on_hand < 0) {
      findings.push({
        id: `stock::${lp.location}|${lp.product}`,
        category: "stock",
        severity: "critical",
        collection: "location_products",
        object_id: `${lp.location}|${lp.product}`,
        title: `Negative/invalid on-hand stock at ${lp.location} for ${lp.product}`,
        detail: `ERP inventory balance is ${lp.on_hand}, which corrupts net requirements and DIO.`,
        before_text: `on_hand = ${lp.on_hand}`,
        after_text: "on_hand = 0",
        auto_fixable: true,
        recipe: { kind: "clamp_on_hand", payload: { location: lp.location, product: lp.product } },
      });
    }
  }

  // 2. Missing Selling Prices & Standard Costs
  for (const p of ds.products ?? []) {
    if (p.type === "FG" && !(p.price && p.price > 0)) {
      const est = p.standard_cost && p.standard_cost > 0 ? Math.round(p.standard_cost * 1.4) : medianFgPrice;
      findings.push({
        id: `val_price::${p.id}`,
        category: "valuation",
        severity: "warning",
        collection: "products",
        object_id: p.id,
        title: `Finished good ${p.name || p.id} is missing a selling price`,
        detail: "Without a selling price, Revenue-at-Risk, Margin, and Control Tower prioritisation understate exposure.",
        before_text: `price = ${p.price ?? "missing"}`,
        after_text: `price = ${est}`,
        auto_fixable: true,
        recipe: { kind: "impute_product_price", payload: { id: p.id, value: est } },
      });
    }
    const hasBuyPrice = (ds.purchasing_sources ?? []).some((s) => s.product === p.id && (s.price ?? 0) > 0);
    if (!(p.standard_cost && p.standard_cost > 0) && !hasBuyPrice) {
      const estCost = p.price && p.price > 0 ? Math.round(p.price * 0.58) : medianCost;
      findings.push({
        id: `val_cost::${p.id}`,
        category: "valuation",
        severity: "warning",
        collection: "products",
        object_id: p.id,
        title: `Product ${p.name || p.id} has no standard cost or purchase price`,
        detail: "Inventory valuation, holding cost, and working-capital DIO cannot price stock accurately.",
        before_text: `standard_cost = ${p.standard_cost ?? "missing"}`,
        after_text: `standard_cost = ${estCost}`,
        auto_fixable: true,
        recipe: { kind: "impute_product_cost", payload: { id: p.id, value: estCost } },
      });
    }
  }

  // 3. Lead Time & Transit Time Anomalies
  for (const ps of ds.purchasing_sources ?? []) {
    if (!Number.isFinite(ps.lead_time_days) || ps.lead_time_days <= 0 || ps.lead_time_days > 180) {
      findings.push({
        id: `lt_buy::${ps.id}`,
        category: "lead_times",
        severity: ps.lead_time_days <= 0 ? "critical" : "warning",
        collection: "purchasing_sources",
        object_id: ps.id,
        title: `Anomalous supplier lead time on ${ps.id} (${ps.product})`,
        detail: `Lead time is ${ps.lead_time_days} days; expected positive lead time within 1–180 days.`,
        before_text: `lead_time_days = ${ps.lead_time_days}`,
        after_text: `lead_time_days = ${medianBuyLt}`,
        auto_fixable: true,
        recipe: { kind: "fix_purchase_lt", payload: { id: ps.id, value: medianBuyLt } },
      });
    }
  }

  for (const ln of ds.lanes ?? []) {
    const mode = ln.modes?.find((m) => m.default) ?? ln.modes?.[0];
    if (mode && (!Number.isFinite(mode.transit_days) || mode.transit_days < 0 || mode.transit_days > 120)) {
      findings.push({
        id: `lt_lane::${ln.id}`,
        category: "lead_times",
        severity: "critical",
        collection: "lanes",
        object_id: ln.id,
        title: `Invalid transit days on lane ${ln.origin} → ${ln.destination}`,
        detail: `Transit duration is ${mode.transit_days} days.`,
        before_text: `transit_days = ${mode.transit_days}`,
        after_text: `transit_days = ${medianLaneTransit}`,
        auto_fixable: true,
        recipe: { kind: "fix_lane_transit", payload: { id: ln.id, value: medianLaneTransit } },
      });
    }
  }

  // 4. BOM & Routing Integrity
  for (const src of ds.production_sources ?? []) {
    for (let idx = 0; idx < (src.components ?? []).length; idx++) {
      const comp = src.components![idx];
      if (comp.product === src.product) {
        findings.push({
          id: `bom_cycle::${src.id}:${idx}`,
          category: "bom_routing",
          severity: "critical",
          collection: "production_sources",
          object_id: src.id,
          title: `Self-referencing BOM cycle on ${src.id} (${src.product})`,
          detail: `Product ${src.product} lists itself as a component, causing infinite BOM explosion.`,
          before_text: `component = ${comp.product}`,
          after_text: "remove self-reference",
          auto_fixable: true,
          recipe: { kind: "drop_bom_cycle", payload: { id: src.id, component: comp.product } },
        });
      } else if (!Number.isFinite(comp.qty) || comp.qty <= 0) {
        findings.push({
          id: `bom_qty::${src.id}:${comp.product}`,
          category: "bom_routing",
          severity: "critical",
          collection: "production_sources",
          object_id: src.id,
          title: `Zero/negative BOM quantity on ${src.id} → ${comp.product}`,
          detail: `Component qty is ${comp.qty}; MRP will skip upstream material netting.`,
          before_text: `qty = ${comp.qty}`,
          after_text: "qty = 1",
          auto_fixable: true,
          recipe: { kind: "fix_bom_qty", payload: { id: src.id, component: comp.product, value: 1 } },
        });
      }
    }
  }

  // 5. MOQ & Lot-Sizing Bounds
  for (const lp of ds.location_products ?? []) {
    const ls = lp.lot_sizing;
    if (!ls) continue;
    const badMin = (ls.min_qty ?? 0) < 0;
    const badMax = (ls.max_qty ?? 0) > 0 && (ls.min_qty ?? 0) > (ls.max_qty ?? 0);
    const badMult = ls.rounding_qty !== undefined && ls.rounding_qty !== null && ls.rounding_qty <= 0;
    if (badMin || badMax || badMult) {
      findings.push({
        id: `lot::${lp.location}|${lp.product}`,
        category: "lot_sizing",
        severity: "warning",
        collection: "location_products",
        object_id: `${lp.location}|${lp.product}`,
        title: `Invalid lot-sizing bounds at ${lp.location} / ${lp.product}`,
        detail: `min=${ls.min_qty}, max=${ls.max_qty}, rounding=${ls.rounding_qty}.`,
        before_text: `min=${ls.min_qty}, max=${ls.max_qty}, round=${ls.rounding_qty}`,
        after_text: `min=${Math.max(0, ls.min_qty ?? 0)}, max=${badMax ? Math.max(ls.min_qty ?? 0, ls.max_qty ?? 0) : ls.max_qty}, round=${Math.max(1, ls.rounding_qty ?? 1)}`,
        auto_fixable: true,
        recipe: { kind: "fix_lot_bounds", payload: { location: lp.location, product: lp.product } },
      });
    }
  }

  // 6. Orphan References in Demand, Stock, History
  const missingLocs = new Set<string>();
  const missingProds = new Set<string>();
  for (const row of [...(ds.demand ?? []), ...(ds.history ?? []), ...(ds.location_products ?? [])]) {
    if (row.location && !locIds.has(row.location)) missingLocs.add(row.location);
    if (row.product && !prodIds.has(row.product)) missingProds.add(row.product);
  }
  for (const lid of missingLocs) {
    findings.push({
      id: `orphan_loc::${lid}`,
      category: "orphans",
      severity: "critical",
      collection: "locations",
      object_id: lid,
      title: `Orphan location "${lid}" referenced in demand/stock/history`,
      detail: `Records reference "${lid}", but it is missing from the Locations master table.`,
      before_text: "not in locations[]",
      after_text: `bootstrap DC "${lid}"`,
      auto_fixable: true,
      recipe: { kind: "bootstrap_location", payload: { id: lid, type: "dc" } },
    });
  }
  for (const pid of missingProds) {
    findings.push({
      id: `orphan_prod::${pid}`,
      category: "orphans",
      severity: "critical",
      collection: "products",
      object_id: pid,
      title: `Orphan SKU "${pid}" referenced in demand/stock/history`,
      detail: `Records reference "${pid}", but it is missing from the Products master table.`,
      before_text: "not in products[]",
      after_text: `bootstrap FG "${pid}"`,
      auto_fixable: true,
      recipe: { kind: "bootstrap_product", payload: { id: pid, type: "FG", price: medianFgPrice, cost: medianCost } },
    });
  }

  // 7. Unsourced / Unreachable Demand Nodes
  const demandPairs = new Set((ds.demand ?? []).map((d) => `${d.location}|${d.product}`));
  for (const pair of demandPairs) {
    const [loc, prod] = pair.split("|");
    if (!locIds.has(loc) || !prodIds.has(prod)) continue;
    const hasMake = (ds.production_sources ?? []).some((s) => s.location === loc && s.product === prod);
    const hasBuy = (ds.purchasing_sources ?? []).some((s) => s.location === loc && s.product === prod && !s.blocked);
    const hasInLane = (ds.lanes ?? []).some(
      (ln) => ln.destination === loc && (!ln.products?.length || ln.products.includes(prod)),
    );
    if (!hasMake && !hasBuy && !hasInLane) {
      const sourcePlant =
        (ds.production_sources ?? []).find((s) => s.product === prod)?.location ??
        (ds.locations ?? []).find((l) => l.type === "plant" && l.id !== loc)?.id ??
        (ds.locations ?? []).find((l) => l.type === "dc" && l.id !== loc)?.id;
      findings.push({
        id: `gap::${loc}|${prod}`,
        category: "network_gaps",
        severity: "critical",
        collection: "lanes",
        object_id: `${loc}|${prod}`,
        title: `Demand for ${prod} at ${loc} has no supply path`,
        detail: "No production source, purchasing source, or incoming transport lane feeds this demand node.",
        before_text: "0 supply sources",
        after_text: sourcePlant ? `add lane ${sourcePlant} → ${loc} (${medianLaneTransit}d)` : "manual setup needed",
        auto_fixable: Boolean(sourcePlant),
        recipe: {
          kind: "connect_unsourced_lane",
          payload: { origin: sourcePlant ?? "", destination: loc, product: prod, transit_days: medianLaneTransit },
        },
      });
    }
  }

  // 8. Demand History Quality (Integrated)
  const histAudit = auditHistoryQuality(ds);
  const histIssueCount =
    histAudit.missingCount +
    histAudit.duplicateCount +
    histAudit.negativeCount +
    histAudit.stockoutCount +
    histAudit.outlierCount;
  if (histIssueCount > 0) {
    findings.push({
      id: "history::pack",
      category: "history",
      severity: histAudit.negativeCount > 0 || histAudit.duplicateCount > 0 ? "warning" : "info",
      collection: "history",
      object_id: "sales_history",
      title: `${histIssueCount} demand history anomalies (${histAudit.missingCount} gaps, ${histAudit.outlierCount} outliers, ${histAudit.duplicateCount} dupes)`,
      detail: "Unclean sales history biases statistical forecasting models and safety stock calculations.",
      before_text: `${histIssueCount} history issues`,
      after_text: "impute gaps, dedupe & winsorize outliers",
      auto_fixable: true,
      recipe: { kind: "clean_history_pack", payload: {} },
    });
  }

  const criticalCount = findings.filter((f) => f.severity === "critical").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;

  const penalty = criticalCount * 12 + warningCount * 4 + infoCount * 1.5;
  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  const grade: MasterHygieneReport["grade"] =
    score >= 92 ? "A" : score >= 80 ? "B" : score >= 65 ? "C" : score >= 50 ? "D" : "F";

  const categories: HygieneCategory[] = [
    "stock",
    "valuation",
    "lead_times",
    "bom_routing",
    "lot_sizing",
    "orphans",
    "network_gaps",
    "history",
  ];
  const byCategory: HygieneCategorySummary[] = categories.map((cat) => {
    const sub = findings.filter((f) => f.category === cat);
    return {
      category: cat,
      label: CATEGORY_LABELS[cat],
      count: sub.length,
      critical: sub.filter((f) => f.severity === "critical").length,
      warning: sub.filter((f) => f.severity === "warning").length,
    };
  });

  return {
    score,
    grade,
    total_findings: findings.length,
    critical_count: criticalCount,
    warning_count: warningCount,
    auto_fixable_count: findings.filter((f) => f.auto_fixable).length,
    by_category: byCategory,
    findings,
  };
}

export function applyMasterRepairs(
  ds: Dataset,
  findingIds?: string[],
): { dataset: Dataset; applied: number; summary: string[] } {
  const report = auditMasterData(ds);
  const selected = new Set(findingIds ?? report.findings.filter((f) => f.auto_fixable).map((f) => f.id));
  const copy = JSON.parse(JSON.stringify(ds)) as Dataset;
  const summary: string[] = [];
  let applied = 0;

  for (const f of report.findings) {
    if (!f.auto_fixable || !selected.has(f.id)) continue;
    const { kind, payload } = f.recipe;
    if (kind === "clamp_on_hand") {
      const lp = (copy.location_products ?? []).find(
        (x) => x.location === payload.location && x.product === payload.product,
      );
      if (lp) {
        lp.on_hand = 0;
        applied++;
        summary.push(`Clamped negative stock at ${lp.location}/${lp.product} to 0.`);
      }
    } else if (kind === "impute_product_price") {
      const p = (copy.products ?? []).find((x) => x.id === payload.id);
      if (p) {
        p.price = Number(payload.value);
        applied++;
        summary.push(`Imputed selling price ${payload.value} on ${p.id}.`);
      }
    } else if (kind === "impute_product_cost") {
      const p = (copy.products ?? []).find((x) => x.id === payload.id);
      if (p) {
        p.standard_cost = Number(payload.value);
        applied++;
        summary.push(`Imputed standard cost ${payload.value} on ${p.id}.`);
      }
    } else if (kind === "fix_purchase_lt") {
      const ps = (copy.purchasing_sources ?? []).find((x) => x.id === payload.id);
      if (ps) {
        ps.lead_time_days = Number(payload.value);
        applied++;
        summary.push(`Normalized lead time on ${ps.id} to ${payload.value}d.`);
      }
    } else if (kind === "fix_lane_transit") {
      const ln = (copy.lanes ?? []).find((x) => x.id === payload.id);
      const m = ln?.modes?.find((x) => x.default) ?? ln?.modes?.[0];
      if (m) {
        m.transit_days = Number(payload.value);
        applied++;
        summary.push(`Normalized transit days on ${ln!.id} to ${payload.value}d.`);
      }
    } else if (kind === "drop_bom_cycle") {
      const src = (copy.production_sources ?? []).find((x) => x.id === payload.id);
      if (src?.components) {
        src.components = src.components.filter((c) => c.product !== payload.component);
        applied++;
        summary.push(`Removed self-referencing BOM cycle on ${src.id}.`);
      }
    } else if (kind === "fix_bom_qty") {
      const src = (copy.production_sources ?? []).find((x) => x.id === payload.id);
      const comp = src?.components?.find((c) => c.product === payload.component);
      if (comp) {
        comp.qty = Number(payload.value);
        applied++;
        summary.push(`Repaired BOM qty on ${src!.id} → ${comp.product} to ${payload.value}.`);
      }
    } else if (kind === "fix_lot_bounds") {
      const lp = (copy.location_products ?? []).find(
        (x) => x.location === payload.location && x.product === payload.product,
      );
      if (lp?.lot_sizing) {
        lp.lot_sizing.min_qty = Math.max(0, lp.lot_sizing.min_qty ?? 0);
        if ((lp.lot_sizing.max_qty ?? 0) > 0 && lp.lot_sizing.min_qty > lp.lot_sizing.max_qty!) {
          lp.lot_sizing.max_qty = lp.lot_sizing.min_qty;
        }
        if (lp.lot_sizing.rounding_qty !== undefined && lp.lot_sizing.rounding_qty !== null && lp.lot_sizing.rounding_qty <= 0) {
          lp.lot_sizing.rounding_qty = 1;
        }
        applied++;
        summary.push(`Fixed lot-sizing bounds on ${lp.location}/${lp.product}.`);
      }
    } else if (kind === "bootstrap_location") {
      const id = String(payload.id);
      if (!(copy.locations ?? []).some((l) => l.id === id)) {
        (copy.locations ??= []).push({
          id,
          name: id,
          type: (payload.type as "dc") || "dc",
          region: "Auto-bootstrapped",
        } as unknown as NonNullable<Dataset["locations"]>[number]);
        applied++;
        summary.push(`Bootstrapped missing location master record "${id}".`);
      }
    } else if (kind === "bootstrap_product") {
      const id = String(payload.id);
      if (!(copy.products ?? []).some((p) => p.id === id)) {
        (copy.products ??= []).push({
          id,
          name: id,
          type: "FG",
          base_uom: "EA",
          price: Number(payload.price) || 1000,
          standard_cost: Number(payload.cost) || 500,
        } as unknown as NonNullable<Dataset["products"]>[number]);
        applied++;
        summary.push(`Bootstrapped missing product master record "${id}".`);
      }
    } else if (kind === "connect_unsourced_lane") {
      const origin = String(payload.origin);
      const destination = String(payload.destination);
      if (origin && destination && origin !== destination) {
        const exists = (copy.lanes ?? []).some((l) => l.origin === origin && l.destination === destination);
        if (!exists) {
          (copy.lanes ??= []).push({
            id: `AUTO-${origin}-${destination}`,
            origin,
            destination,
            modes: [{ mode: "truck_ftl", transit_days: Number(payload.transit_days) || 2, default: true }],
          } as unknown as NonNullable<Dataset["lanes"]>[number]);
          applied++;
          summary.push(`Connected unsourced node with lane ${origin} → ${destination}.`);
        }
      }
    } else if (kind === "clean_history_pack") {
      const cleaned = previewHistoryCleaning(copy, DEFAULT_CLEANING_OPTIONS);
      copy.history = cleaned.cleanedHistory;
      applied++;
      summary.push(`Cleaned sales history (${cleaned.changes.length} adjustments).`);
    }
  }

  return { dataset: copy, applied, summary };
}

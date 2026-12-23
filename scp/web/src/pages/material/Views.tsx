// The tabs with a product's own data: basic, purchasing, work scheduling, costing.
import { useState } from "react";
import type { Dataset, LocationProduct, Product, PurchasingSource } from "../../api/types";
import { Edits, Empty, Panel } from "../../components/ui";
import { money, plural, qty, TYPE_LABEL } from "../../lib/format";
import { useNames } from "../../lib/names";
import { href } from "../../lib/router";
import { SchemaForm } from "../../schema/SchemaForm";
import { store } from "../../state/store";
import { validity } from "./Structure";

const BASIC_FIELDS = ["name", "type", "division", "family", "material_group", "base_uom", "setup_group", "purchasing_group", "hsn_code", "storage_condition", "shelf_life_days", "weight_kg", "volume_m3"];
const COSTING_PRODUCT_FIELDS = ["standard_cost", "price"];
const COSTING_LP_FIELDS = ["unit_value", "holding_rate"];

/** SAP MM01/MM02 Basic Data 1–2 View: edits the core Product master record directly from the Material screen. */
export function BasicDataView({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const product = (ds.products ?? []).find((x) => x.id === prod) as Product | undefined;
  const setProd = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.products ??= []);
      const idx = list.findIndex((x) => x.id === prod);
      if (idx >= 0) list[idx] = next as unknown as Product;
    });

  if (!product) {
    return (
      <Panel title="Basics">
        <p className="muted">{prod} is not in the list of products.</p>
      </Panel>
    );
  }

  const sitesUsing = (ds.location_products ?? []).filter((x) => x.product === prod);
  const bomsUsing = (ds.production_sources ?? []).filter((p) => (p.components ?? []).some((c) => c.product === prod));

  return (
    <div className="stack" data-testid="material-basic-data-view">
      <div className="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Code</span>
          <span className="md04-kpi-val mono">{product.id}</span>
          <span className="md04-kpi-sub">{TYPE_LABEL[product.type] ?? product.type}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Family</span>
          <span className="md04-kpi-val" style={{ fontSize: 16 }}>{product.family || "No family"}</span>
          <span className="md04-kpi-sub">{[product.division, product.material_group].filter(Boolean).join(" · ") || "no division entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Unit and storage</span>
          <span className="md04-kpi-val">{product.base_uom || "EA"}</span>
          <span className="md04-kpi-sub">{product.storage_condition || "ambient"}{product.shelf_life_days ? ` · ${product.shelf_life_days}d shelf life` : ""}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Kept at</span>
          <span className="md04-kpi-val num">{sitesUsing.length} sites</span>
          <span className="md04-kpi-sub">goes into {plural(bomsUsing.length, "recipe")}</span>
        </div>
      </div>

      <Panel
        title="Basics"
        actions={<a className="btn sm ghost" href={href("data", "products", prod)}>Open in the table →</a>}
      >
        <div className="banner info small" style={{ marginBottom: 12 }}>
          <span>A change here holds for <b>{nm.prod(prod)}</b> at every place, not only {nm.loc(loc)}.</span>
        </div>
        <SchemaForm
          defName="Product"
          value={product as unknown as Record<string, unknown>}
          onChange={setProd}
          only={BASIC_FIELDS}
        />
      </Panel>
    </div>
  );
}

/** SAP Purchasing View (ME11 Info Records + ME01 Source List + MEQ1 Quotas + ME31K Contracts) for this SKU-Site. */
export function PurchasingView({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const [editingId, setEditingId] = useState<string | null>(null);
  const pirs = (ds.purchasing_sources ?? []).filter((r) => r.product === prod && r.location === loc) as PurchasingSource[];
  const contracts = (ds.contracts ?? []).filter(
    (c) => (!c.location || c.location === loc) && (c.lines ?? []).some((ln) => ln.product === prod),
  );
  const defaultCur = ds.settings?.currency ?? "INR";

  const totalQuotaPct = pirs
    .filter((r) => !r.blocked && (r.quota != null || r.share != null))
    .reduce((sum, r) => sum + Number(r.quota ?? r.share ?? 0) * 100, 0);

  const addInfoRecord = () => {
    // supplier, price and lead time are the planner's to enter
    const suppliers = (ds.locations ?? []).filter((l) => l.type === "supplier");
    const existing = ds.purchasing_sources ?? [];
    let n = existing.length + 1;
    while (existing.some((x) => x.id === `PIR-${n}`)) n++;
    const newId = `PIR-${n}`;
    store.update((d) => {
      const list = (d.purchasing_sources ??= []);
      list.push({
        id: newId,
        supplier: suppliers.length === 1 ? suppliers[0].id : "",
        location: loc,
        product: prod,
        priority: list.filter((x) => x.product === prod && x.location === loc).length + 1,
      } as unknown as PurchasingSource);
    });
    setEditingId(newId);
  };

  const activePir = pirs.find((r) => r.id === editingId) ?? null;

  return (
    <div className="stack" data-testid="material-purchasing-view">
      <Panel
        title={`Suppliers of ${nm.prod(prod)} at ${nm.loc(loc)}`}
        actions={
          <div className="row" style={{ gap: 6 }}>
            <a className="btn sm ghost" href={href("data", "purchasing_sources")}>All purchase prices →</a>
            <Edits>
              <button type="button" className="btn sm primary" onClick={addInfoRecord} data-testid="material-add-pir-btn">
                + Add supplier
              </button>
            </Edits>
          </div>
        }
      >
        {pirs.length > 1 && Math.abs(totalQuotaPct - 100) > 0.5 && (
          <div className="banner warning small" style={{ marginBottom: 10 }}>
            The shares of the {pirs.length} suppliers add up to <b>{Math.round(totalQuotaPct)} %</b>, not 100 %.
          </div>
        )}
        {pirs.length === 0 ? (
          <Empty title="No supplier here">
            <p>No supplier sells this to {nm.loc(loc)}. If it is made here or comes from another place, see Lead times and stock.</p>
            <Edits>
              <button type="button" className="btn sm primary" onClick={addInfoRecord}>+ Add a supplier</button>
            </Edits>
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Price record</th>
                  <th>Supplier</th>
                  <th className="num">Price</th>
                  <th className="num">Lead time</th>
                  <th className="num">Smallest order / pack</th>
                  <th>Rules and share</th>
                  <th>Valid</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {pirs.map((r) => {
                  const qPct = r.quota ?? r.share;
                  return (
                    <tr key={r.id} className={editingId === r.id ? "selected" : ""}>
                      <td className="mono small"><b>{r.id}</b></td>
                      <td>
                        <b>{nm.loc(r.supplier)}</b>
                                              </td>
                      <td className="num mono">{qty(r.price)} {r.currency || defaultCur}</td>
                      <td className="num mono">{qty(r.lead_time_days)} d</td>
                      <td className="num mono small">{qty(r.min_order_qty ?? r.moq ?? 0)} / {qty(r.order_multiple ?? r.rounding_qty ?? 1)}</td>
                      <td className="small">
                        P{r.priority ?? 1}
                        {qPct != null ? ` · ${Math.round(Number(qPct) * 100)}%` : ""}
                        {r.fixed_vendor ? " · Fixed" : ""}
                        {r.blocked ? <span className="neg"> · Blocked</span> : ""}
                      </td>
                      <td className="small">{validity(r.valid_from, r.valid_to)}</td>
                      <td className="nowrap">
                        <button
                          type="button"
                          className={`btn sm ${editingId === r.id ? "primary" : "ghost"}`}
                          onClick={() => setEditingId(editingId === r.id ? null : r.id)}
                        >
                          {editingId === r.id ? "Done" : "Edit"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {activePir && (
        <Panel
          title={`Purchase price ${activePir.id}`}
          actions={<button type="button" className="btn sm ghost" onClick={() => setEditingId(null)}>Close</button>}
        >
          <SchemaForm
            defName="PurchasingSource"
            value={activePir as unknown as Record<string, unknown>}
            onChange={(next) =>
              store.update((d) => {
                const list = d.purchasing_sources ?? [];
                const idx = list.findIndex((x) => x.id === activePir.id);
                if (idx >= 0) list[idx] = next as unknown as PurchasingSource;
              })
            }
          />
        </Panel>
      )}

      <Panel title={`Contracts (${contracts.length})`}>
        {contracts.length === 0 ? (
          <p className="muted small">No contract covers {nm.prod(prod)} at {nm.loc(loc)}.</p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Contract</th><th>Supplier</th><th>Valid</th><th className="num">Price</th><th className="num">Agreed quantity</th></tr></thead>
              <tbody>
                {contracts.map((c) => {
                  const line = (c.lines ?? []).find((ln) => ln.product === prod);
                  return (
                    <tr key={c.id}>
                      <td className="mono"><a href={href("data", "contracts", c.id)}>{c.id}</a></td>
                      <td>{nm.loc(c.supplier)}</td>
                      <td className="small">{validity(c.valid_from, c.valid_to)}</td>
                      <td className="num mono">{line ? `${qty(line.price)} ${c.currency || defaultCur}` : "—"}</td>
                      <td className="num mono">{line?.target_qty != null ? qty(line.target_qty) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** SAP Work Scheduling / PP/DS Routing & Setup Matrix View. */
export function WorkSchedulingView({ ds, prod, loc, lp }: { ds: Dataset; prod: string; loc: string; lp: LocationProduct | null }) {
  const nm = useNames();
  const product = (ds.products ?? []).find((x) => x.id === prod);
  const setupGroup = product?.setup_group || "";
  const versions = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod);
  const changeovers = (ds.changeovers ?? []).filter(
    (c) => setupGroup && (c.from_group === setupGroup || c.to_group === setupGroup),
  );
  const isPpds = Boolean(lp?.advanced_planning);

  return (
    <div className="stack" data-testid="material-work-scheduling-view">
      <div className="md04-kpi-bar">
        <div className={`md04-kpi ${isPpds ? "ok" : ""}`}>
          <span className="md04-kpi-lbl">Scheduling Mode</span>
          <span className="md04-kpi-val" style={{ fontSize: 16 }}>{isPpds ? "In detail" : "In the plan only"}</span>
          <span className="md04-kpi-sub">{isPpds ? "On the shop-floor schedule" : "Turn on under Ordering"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Setup Group</span>
          <span className="md04-kpi-val mono" style={{ fontSize: 16 }}>{setupGroup || "None"}</span>
          <span className="md04-kpi-sub">{changeovers.length} changeover rule{changeovers.length === 1 ? "" : "s"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Pre / Post Float</span>
          <span className="md04-kpi-val num">{lp?.float_before_workdays ?? 0}d / {lp?.float_after_workdays ?? 0}d</span>
          <span className="md04-kpi-sub">Opening &amp; post-prod workdays</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Production Versions (PDS)</span>
          <span className="md04-kpi-val num">{versions.length}</span>
          <span className="md04-kpi-sub">Active routings at {nm.loc(loc)}</span>
        </div>
      </div>

      <Panel
        title="Routing steps"
        actions={<a className="btn sm primary" href={href("schedule", "board")}>Open schedule →</a>}
      >
        {versions.length === 0 ? (
          <p className="muted">No in-house routing steps at {nm.loc(loc)} — this material is purchased or transferred.</p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Version</th>
                  <th className="num">Seq</th>
                  <th>Machine</th>
                  <th className="num">Setup (h)</th>
                  <th className="num">Run (h/unit)</th>
                  <th>Overlap / Outside</th>
                </tr>
              </thead>
              <tbody>
                {versions.flatMap((v) =>
                  (v.operations ?? []).map((op, i) => (
                    <tr key={`${v.id}-${op.seq}-${i}`}>
                      <td className="mono small"><a href={href("data", "production_sources", v.id)}>{v.id}</a></td>
                      <td className="num mono">{op.seq}</td>
                      <td>
                        {op.resource ? <a href={href("machines", op.resource)}><b>{nm.res(op.resource)}</b></a> : <span className="faint">Outside / none</span>}
                        {op.labor_resource && <span className="faint small"> + {nm.res(op.labor_resource)}</span>}
                      </td>
                      <td className="num mono">{qty(op.setup_hours ?? 0)}</td>
                      <td className="num mono">{op.run_hours_per_unit ?? 0}</td>
                      <td className="small">
                        {op.subcontract ? "Subcontracted" : op.send_ahead_qty ? `Send-ahead ${qty(op.send_ahead_qty)}` : "Sequential"}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={`Sequence-Dependent Setup Matrix Transitions (${changeovers.length})`}
        actions={<a className="btn sm ghost" href={href("data", "changeovers")}>Edit Setup Matrix →</a>}
      >
        {changeovers.length === 0 ? (
          <p className="muted small">
            {setupGroup
              ? `No changeover matrix rows mention setup group "${setupGroup}".`
              : "Give it a setup group under Basics to plan changeovers in the schedule."}
          </p>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Machine</th><th>From Setup Group</th><th>To Setup Group</th><th className="num">Changeover (h)</th></tr></thead>
              <tbody>
                {changeovers.map((c, idx) => (
                  <tr key={idx}>
                    <td>{c.resource ? nm.res(c.resource) : "All resources"}</td>
                    <td className="mono small">{c.from_group}</td>
                    <td className="mono small">{c.to_group}</td>
                    <td className="num mono"><b>{qty(c.hours)} h</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** SAP Accounting 1 & Costing 1 View: standard cost, valuation class, margin, inventory value, and safety buffer capital. */
export function CostingView({
  ds,
  prod,
  loc,
  lp,
  plannedSs,
}: {
  ds: Dataset;
  prod: string;
  loc: string;
  lp: LocationProduct | null;
  plannedSs: number | null;
}) {
  const product = (ds.products ?? []).find((x) => x.id === prod) as Product | undefined;
  const cur = ds.settings?.currency ?? "INR";
  const stdCost = Number(lp?.unit_value ?? lp?.unit_cost ?? product?.standard_cost ?? 0);
  const sellPrice = Number(product?.price ?? 0);
  const marginPct = sellPrice > 0 ? Math.round(((sellPrice - stdCost) / sellPrice) * 1000) / 10 : null;
  const onHandVal = Math.round((lp?.on_hand ?? 0) * stdCost);
  const carryingRate = Number(lp?.holding_rate ?? ((ds.settings?.wacc ?? 0.12) + (ds.settings?.holding_spread ?? 0.08)));

  const setProd = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.products ??= []);
      const idx = list.findIndex((x) => x.id === prod);
      if (idx >= 0) list[idx] = next as unknown as Product;
    });

  const setLp = (next: Record<string, unknown>) =>
    store.update((d) => {
      const list = (d.location_products ??= []);
      const idx = list.findIndex((x) => x.location === loc && x.product === prod);
      if (idx >= 0) list[idx] = next as unknown as LocationProduct;
      else list.push(next as unknown as LocationProduct);
    });

  return (
    <div className="stack" data-testid="material-costing-view">
      <div className="md04-kpi-bar">
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Cost of one</span>
          <span className="md04-kpi-val num">{qty(stdCost)} {cur}</span>
          <span className="md04-kpi-sub">{lp?.unit_value || lp?.unit_cost ? "entered for this place" : product?.standard_cost ? "the product's standard cost" : "no cost entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Selling price</span>
          <span className="md04-kpi-val num">{sellPrice > 0 ? `${qty(sellPrice)} ${cur}` : "—"}</span>
          <span className="md04-kpi-sub">{marginPct != null ? `${marginPct}% gross margin` : "no selling price entered"}</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Stock value</span>
          <span className="md04-kpi-val num">{qty(onHandVal)} {cur}</span>
          <span className="md04-kpi-sub">{qty(lp?.on_hand ?? 0)} units on hand</span>
        </div>
        <div className="md04-kpi">
          <span className="md04-kpi-lbl">Safety stock value</span>
          <span className="md04-kpi-val num">{plannedSs === null ? "—" : money(plannedSs * stdCost, cur)}</span>
          <span className="md04-kpi-sub">{plannedSs === null ? "plan to see it" : `${qty(plannedSs)} units; holding costs ${(carryingRate * 100).toFixed(1)}% a year`}</span>
        </div>
      </div>

      {product && (
        <Panel title="Costing">
          <SchemaForm
            defName="Product"
            value={product as unknown as Record<string, unknown>}
            onChange={setProd}
            only={COSTING_PRODUCT_FIELDS}
          />
        </Panel>
      )}

      <Panel title="Plant-Specific Valuation & Carrying Rate">
        <SchemaForm
          defName="LocationProduct"
          value={(lp ?? { location: loc, product: prod }) as unknown as Record<string, unknown>}
          onChange={setLp}
          only={COSTING_LP_FIELDS}
        />
      </Panel>
    </div>
  );
}

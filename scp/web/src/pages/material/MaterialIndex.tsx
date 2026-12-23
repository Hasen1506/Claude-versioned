// Every product at every place, to pick one.
import { useMemo, useState } from "react";
import type { Dataset, LocationProduct } from "../../api/types";
import { StockGrid } from "../../components/StockGrid";
import { Badge, CardTable, Edits, Empty, Panel, StageHeader } from "../../components/ui";
import { closestFromTarget } from "../../lib/domGuards";
import { qty, TYPE_LABEL } from "../../lib/format";
import { useNames } from "../../lib/names";
import { go, href } from "../../lib/router";
import { freshness, store, useStore } from "../../state/store";
import type { SafetyMethod } from "../../lib/safetyMath";
import { upsertLocationProduct, supplyWays, STRATEGY_SHORT, orderingLabel } from "./shared";
import { withMethod, SAFETY_METHODS, formatSafetyStock } from "./SafetyStock";

export function MaterialIndex({ ds }: { ds: Dataset }) {
  const plan = useStore((s) => s.runs.plan.data);
  const nm = useNames();
  const [q, setQ] = useState("");
  const [ctl, setCtl] = useState("");
  const [place, setPlace] = useState("");
  const [ppdsOnly, setPpdsOnly] = useState(false);
  const [grid, setGrid] = useState(false);
  const [inlineEdit, setInlineEdit] = useState(false);
  const kept = useMemo(() => new Set((ds.locations ?? []).filter((l) => l.type !== "supplier" && l.type !== "customer").map((l) => l.id)), [ds]);
  const rows = useMemo(() => {
    const m = new Map<string, { loc: string; prod: string; lp?: LocationProduct }>();
    const put = (loc: string, prod: string, lp?: LocationProduct) => {
      if (!kept.has(loc)) return;
      const k = `${loc}|${prod}`;
      if (!m.has(k) || lp) m.set(k, { loc, prod, lp: lp ?? m.get(k)?.lp });
    };
    for (const lp of ds.location_products ?? []) put(lp.location, lp.product, lp);
    for (const n of plan?.nodes ?? []) put(n.location, n.product);
    for (const d of ds.demand ?? []) put(d.location, d.product);
    for (const ps of ds.production_sources ?? []) {
      put(ps.location, ps.product);
      for (const c of ps.components ?? []) put(ps.location, c.product);
    }
    for (const pu of ds.purchasing_sources ?? []) if (pu.location) put(pu.location, pu.product);
    for (const ln of ds.lanes ?? []) for (const pr of ln.products ?? []) { put(ln.origin, pr); put(ln.destination, pr); }
    return [...m.values()].sort((a, b) => nm.prod(a.prod).localeCompare(nm.prod(b.prod)) || nm.loc(a.loc).localeCompare(nm.loc(b.loc)));
  }, [ds, plan, kept, nm]);
  const problems = useMemo(() => {
    const m = new Map<string, { n: number; error: boolean }>();
    for (const e of plan?.exceptions ?? []) {
      if (!e.location || !e.product || e.severity === "info") continue;
      const k = `${e.location}|${e.product}`;
      const c = m.get(k) ?? { n: 0, error: false };
      m.set(k, { n: c.n + 1, error: c.error || e.severity === "error" });
    }
    return m;
  }, [plan]);
  const controllers = [...new Set((ds.location_products ?? []).map((x) => x.mrp_controller).filter(Boolean))].sort() as string[];
  const explicitPpdsCount = useMemo(() => rows.filter((r) => Boolean(r.lp?.advanced_planning)).length, [rows]);
  const shown = rows.filter((r) => (!ctl || (ctl === "-" ? !r.lp?.mrp_controller : r.lp?.mrp_controller === ctl))
    && (!place || r.loc === place)
    && (!ppdsOnly || Boolean(r.lp?.advanced_planning))
    && (!q || `${nm.prod(r.prod)} ${r.prod} ${nm.loc(r.loc)}`.toLowerCase().includes(q.toLowerCase())));
  const ptype = (id: string) => (ds.products ?? []).find((p) => p.id === id)?.type ?? "";

  const updateMethodInline = (loc: string, prod: string, method: SafetyMethod) => {
    const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
    upsertLocationProduct(loc, prod, (obj) => {
      obj.safety_stock = withMethod(ds, obj.safety_stock as Record<string, unknown> | undefined, method,
        node ? Math.round(node.buckets[0]?.safety_stock ?? 0) : null);
    });
  };

  const updateSafetyValueInline = (loc: string, prod: string, method: SafetyMethod, raw: number) => {
    if (!Number.isFinite(raw) || raw < 0) return;
    upsertLocationProduct(loc, prod, (obj) => {
      const cur = (obj.safety_stock as Record<string, unknown> | undefined) ?? { method, review_period_days: 7, distribution: "normal" };
      const next: Record<string, unknown> = { ...cur, method };
      if (method === "fixed") next.qty = raw;
      else if (method === "days_of_supply") next.days = raw;
      else if (method === "service_level" || method === "fill_rate") {
        next.service_level = Math.min(0.999, Math.max(0.5, raw / 100));
      }
      obj.safety_stock = next;
    });
  };

  const planFresh = useStore((s) => freshness(s, "plan"));
  const planRunning = useStore((s) => s.runs.plan.running);

  return (
    <div>
      <StageHeader title="Products at places" kicker={<>Every product at every place it is kept, and how it is planned there:
        ordering, lead times, strategy, safety stock and bill of materials. Open one for everything about it, or choose <b>Edit in the table</b> to change several here.</>}
        how={<>This is each product's planning record at one place, with its stock and needs day by day on the
          same page. <b>Safety stock</b> supports five rules: No buffer, Fixed units, Days of cover, Service level and Fill rate.</>} />
      <div className="content stack">
        {plan && planFresh === "stale" && (
          <div className="impact-preview-bar has-changes" role="status" data-testid="material-index-stale-bar">
            <div className="impact-preview-top">
              <div>
                <b>Settings changed since the last plan.</b>{" "}
                <span className="muted small">Plan again to see the new orders and stock.</span>
              </div>
              <button type="button" className="btn sm primary" disabled={planRunning} onClick={() => store.run("plan")}>
                {planRunning ? "Recalculating…" : "Plan again"}
              </button>
            </div>
          </div>
        )}
        <div className="row wrap">
          <input className="input" style={{ maxWidth: 240 }} placeholder="Find a product or place…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find" />
          <select className="select" style={{ width: "auto" }} value={ctl} onChange={(e) => setCtl(e.target.value)} aria-label="Planned by">
            <option value="">Planned by: anyone</option>
            {controllers.map((c) => <option key={c} value={c}>{c}</option>)}
            <option value="-">Planned by: nobody yet</option>
          </select>
          <select className="select" style={{ width: "auto" }} value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Place">
            <option value="">Every place</option>
            {[...kept].map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}
          </select>
          <button
            type="button"
            className={`btn sm ${ppdsOnly ? "primary" : ""}`}
            onClick={() => setPpdsOnly((v) => !v)}
            aria-pressed={ppdsOnly}
            data-testid="material-ppds-filter-btn"
            title="Only products marked for detailed scheduling"
          >
            Scheduled only ({explicitPpdsCount})
          </button>
          <span className="small muted">{shown.length} of {rows.length}</span>
          <span className="spacer" />
          <Edits>
            <button
              type="button"
              className={`btn sm ${inlineEdit ? "primary" : ""}`}
              onClick={() => setInlineEdit((v) => !v)}
              aria-pressed={inlineEdit}
              data-testid="material-inline-edit-btn"
            >
              {inlineEdit ? "Done editing" : "Edit in the table"}
            </button>
            <button className="btn sm" onClick={() => setGrid(!grid)} aria-expanded={grid}>Enter stock on hand as a grid</button>
          </Edits>
        </div>
        {inlineEdit && (
          <div className="banner info" role="status">
            <span>Change made to stock or to order, scheduling, ordering, safety stock and stock on hand here. Open a row for everything else.</span>
          </div>
        )}
        {grid && <StockGrid ds={ds} onClose={() => setGrid(false)} />}
        {rows.length === 0 ? <Panel><Empty title="No products at places yet">
          <p>Say where each product is kept, and how it gets there, in <a href={href("setup", "products")}>Set up → Products</a>.</p></Empty></Panel> : (
          <Panel flush>
            <div className="table-wrap">
              <CardTable label="Products at places">
                <thead><tr><th>Product</th><th>Place</th><th>Made</th><th>Scheduling</th><th>Ordering</th><th>Safety stock</th><th className="num">On hand</th><th>Plan</th></tr></thead>
                <tbody>{shown.map((r) => {
                  const w = supplyWays(ds, r.loc, r.prod);
                  const isMade = w.makes.length > 0;
                  const x = problems.get(`${r.loc}|${r.prod}`);
                  const ssMethod = (r.lp?.safety_stock?.method ?? "none") as SafetyMethod;
                  const ssVal =
                    ssMethod === "fixed"
                      ? (r.lp?.safety_stock?.qty ?? 0)
                      : ssMethod === "days_of_supply"
                      ? (r.lp?.safety_stock?.days ?? 0)
                      : ssMethod === "service_level" || ssMethod === "fill_rate"
                      ? Math.round((r.lp?.safety_stock?.service_level ?? (ssMethod === "fill_rate" ? 0.98 : 0.95)) * 1000) / 10
                      : 0;
                  const ssUnit = ssMethod === "fixed" ? "u" : ssMethod === "days_of_supply" ? "d" : "%";
                  const prodType = ptype(r.prod);
                  const isComponent = prodType === "RM" || prodType === "SFG";
                  const strat = r.lp?.strategy ?? (isComponent ? "" : "MTS_CONSUME");
                  const isPpds = Boolean(r.lp?.advanced_planning);
                  return (
                    <tr
                      key={`${r.loc}|${r.prod}`}
                      className="clickable"
                      onClick={(e) => {
                        if (closestFromTarget(e.target, "input, select, button, a")) return;
                        go("material", r.prod, r.loc);
                      }}
                    >
                      <td><a href={href("material", r.prod, r.loc)} onClick={(e) => e.stopPropagation()}><b>{nm.prod(r.prod)}</b></a> <span className="faint small">{TYPE_LABEL[prodType] ?? prodType}</span>
                        {r.lp?.phantom && <Badge sev="info">phantom</Badge>}</td>
                      <td>{nm.loc(r.loc)}{r.lp?.mrp_controller && <div className="faint small">{r.lp.mrp_controller}</div>}</td>
                      <td className="small">
                        {inlineEdit ? (
                          <select
                            className="md-inline-input"
                            aria-label={`Planning strategy for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            value={strat || "MTS_CONSUME"}
                            onChange={(e) => {
                              const nextStrat = e.target.value;
                              upsertLocationProduct(r.loc, r.prod, (obj) => { obj.strategy = nextStrat; });
                            }}
                          >
                            <option value="MTS">To stock, from the forecast alone</option>
                            <option value="MTS_CONSUME">To stock, orders use up the forecast</option>
                            <option value="MTO">To order</option>
                            <option value="ATO">Assembled to order</option>
                            <option value="ASSEMBLY">Forecast on the assembly</option>
                          </select>
                        ) : strat ? (
                          <span>{STRATEGY_SHORT[strat] ?? strat}</span>
                        ) : (
                          <span className="faint" title="Planned from what the products it goes into need">
                            As parts need it
                          </span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <label className="row" style={{ gap: 5, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              checked={isPpds}
                              aria-label={`Detailed scheduling for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                upsertLocationProduct(r.loc, r.prod, (obj) => { obj.advanced_planning = checked; });
                              }}
                            />
                            <span>{isPpds ? "Detailed" : "Plan only"}</span>
                          </label>
                        ) : isPpds ? (
                          <div className="row nowrap" style={{ gap: 6 }}>
                            <Badge sev="ok">Detailed</Badge>
                            <a
                              className="small nowrap"
                              href={href("schedule", "board")}
                              onClick={(e) => e.stopPropagation()}
                              title="Open the shop-floor schedule"
                            >
                              Schedule →
                            </a>
                          </div>
                        ) : (
                          <span className="faint">{isMade ? "Plan only" : "—"}</span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <select
                            className="md-inline-input"
                            aria-label={`Ordering rule for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            value={r.lp?.lot_sizing?.policy ?? "L4L"}
                            onChange={(e) => {
                              const pol = e.target.value;
                              upsertLocationProduct(r.loc, r.prod, (obj) => {
                                const ls = (obj.lot_sizing as Record<string, unknown> | undefined) ?? { min_qty: 0, ordering_cost: 0 };
                                obj.lot_sizing = { ...ls, policy: pol, periods: pol === "POQ" ? (ls.periods ?? 2) : ls.periods };
                              });
                            }}
                          >
                            <option value="L4L">Exactly what is needed</option>
                            <option value="POQ">So many weeks at once</option>
                            <option value="FIXED">Fixed batches</option>
                            <option value="EOQ">Economic batch size</option>
                            <option value="MIN_MAX">Top up to a maximum</option>
                          </select>
                        ) : (
                          r.lp ? (r.lp.mrp_type === "none" ? "not replenished" : r.lp.mrp_type === "reorder_point" ? `reorder at ${qty(r.lp.reorder_point)}` : r.lp.mrp_type === "ddmrp" ? "DDMRP buffer" : orderingLabel(r.lp.lot_sizing?.policy, r.lp.lot_sizing?.periods)) : <span className="faint">company defaults</span>
                        )}
                      </td>
                      <td className="small">
                        {inlineEdit ? (
                          <div className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                            <select
                              className="md-inline-input"
                              style={{ width: 120 }}
                              aria-label={`Safety stock method for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                              value={ssMethod}
                              onChange={(e) => updateMethodInline(r.loc, r.prod, e.target.value as SafetyMethod)}
                            >
                              {SAFETY_METHODS.map((m) => (
                                <option key={m.id} value={m.id}>{m.short}</option>
                              ))}
                            </select>
                            {ssMethod !== "none" && (
                              <span className="row" style={{ gap: 3 }}>
                                <input
                                  type="number"
                                  className="md-inline-input num"
                                  style={{ width: 60 }}
                                  defaultValue={ssVal}
                                  key={`${r.loc}|${r.prod}|${ssMethod}|${ssVal}`}
                                  aria-label={`Safety stock target for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                                  onBlur={(e) => updateSafetyValueInline(r.loc, r.prod, ssMethod, Number(e.target.value))}
                                  onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                                />
                                <span className="faint">{ssUnit}</span>
                              </span>
                            )}
                          </div>
                        ) : (
                          formatSafetyStock(r.lp)
                        )}
                      </td>
                      <td className="num">
                        {inlineEdit ? (
                          <input
                            type="number"
                            className="md-inline-input num"
                            style={{ width: 74 }}
                            defaultValue={r.lp?.on_hand ?? 0}
                            key={`${r.loc}|${r.prod}|oh|${r.lp?.on_hand ?? 0}`}
                            aria-label={`On hand for ${nm.prod(r.prod)} at ${nm.loc(r.loc)}`}
                            onBlur={(e) => {
                              const n = Number(e.target.value);
                              if (Number.isFinite(n) && n >= 0 && n !== (r.lp?.on_hand ?? 0)) {
                                upsertLocationProduct(r.loc, r.prod, (obj) => { obj.on_hand = n; });
                              }
                            }}
                            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                          />
                        ) : (
                          qty(r.lp?.on_hand ?? 0)
                        )}
                      </td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          {!plan ? <span className="faint small">not planned</span> : x ? <Badge sev={x.error ? "error" : "warning"}>{x.n}</Badge> : <Badge sev="ok">OK</Badge>}
                          <a className="btn sm ghost" href={href("material", r.prod, r.loc, "mrp3")} onClick={(e) => e.stopPropagation()} title="Open all planning settings">
                            Settings
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}</tbody>
              </CardTable>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}

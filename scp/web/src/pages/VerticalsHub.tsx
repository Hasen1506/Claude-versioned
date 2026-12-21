/**
 * 100x Unified Multi-Vertical Intelligence Hub
 * Six deterministic, dataset-reconciled industry lenses in one spacious executive workspace:
 *   1. Omnichannel & D2C (channel revenue, margin, stockout risk, RTO, promo velocity)
 *   2. Wholesale & Working Capital (Cash-to-Cash CCC = DIO + DSO - DPO, aging, excess cash release)
 *   3. Cold-Chain FEFO & Reverse Logistics RMA (expiry buckets, markdown/FEFO actions, recovery rate)
 *   4. MRO & Critical Spares (Syntetos-Boylan ADI/CV² intermittency matrix, outage buffers)
 *   5. Batch Process Recall & Scope-3 Carbon (live forward/backward lot trace, modal shift CO₂e)
 *   6. Supplier Quality, OTIF & ESG Scorecard (composite tiers, single-source risk, CAPAs)
 */
import { useEffect, useState } from "react";
import { api, type VerticalIdClient, type VerticalsHubClient } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, Empty, Panel, PropBar, StageHeader, StatTile } from "../components/ui";
import { day, money, pct, qty } from "../lib/format";
import { go } from "../lib/router";

const LENSES: { id: VerticalIdClient; label: string; blurb: string }[] = [
  { id: "omnichannel", label: "Omnichannel & D2C", blurb: "Channel revenue mix, contribution margin, 14-day stockout risk, promo lift & RTO returns." },
  { id: "working_capital", label: "Working Capital & CCC", blurb: "Cash-to-Cash cycle (DIO + DSO − DPO), receivables aging, inventory turns & slow-stock cash release." },
  { id: "expiry_rma", label: "FEFO Expiry & RMA", blurb: "Shelf-life expiry exposure across lots and reverse-logistics RMA recovery dispositions." },
  { id: "spares_mro", label: "MRO & Spares", blurb: "Syntetos-Boylan demand intermittency (ADI / CV²), critical AOG buffers & downtime risk." },
  { id: "batch_carbon", label: "Recall & Scope-3 Carbon", blurb: "Forward/backward lot recall genealogy across 4 stages plus freight & plant CO₂e abatement." },
  { id: "supplier_scorecard", label: "Supplier Quality & ESG", blurb: "Composite vendor tiers combining OTIF, defect PPM, ESG score, single-source risk & CAPAs." },
];

export function VerticalsHub({ ds }: { ds: Dataset }) {
  const [hub, setHub] = useState<VerticalsHubClient | null>(null);
  const [lens, setLens] = useState<VerticalIdClient | null>(null);
  const [recallInput, setRecallInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [tracing, setTracing] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const scopeKey = `${ds.settings?.company_name ?? ""}|${(ds.settings as unknown as { industry?: string })?.industry ?? ""}`;

  useEffect(() => {
    setLens(null);
  }, [scopeKey]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .verticalsHub(ds)
      .then((res) => {
        if (!alive) return;
        setHub(res);
        setLens((prev) => prev ?? res.recommended_vertical);
        setRecallInput(res.batch_carbon.recall.query || "");
      })
      .catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [ds]);

  const activeLens: VerticalIdClient = lens ?? hub?.recommended_vertical ?? "omnichannel";
  const activeMeta = LENSES.find((l) => l.id === activeLens) ?? LENSES[0];
  const cur = hub?.currency || ds.settings?.currency || "USD";

  const runRecallTrace = async (query: string) => {
    setTracing(true);
    setErr(null);
    try {
      const res = await api.verticalsHub(ds, query);
      setHub(res);
      setRecallInput(query);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setTracing(false);
    }
  };

  return (
    <div data-testid="verticals-hub">
      <StageHeader
        title="Verticals Intelligence Hub"
        kicker={
          hub
            ? `${activeMeta.blurb} Recommended for ${ds.settings?.company_name || "this workspace"}: ${LENSES.find((l) => l.id === hub.recommended_vertical)?.label}.`
            : "Live multi-industry analytics computed deterministically from your company dataset."
        }
        right={
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn sm" onClick={() => go("tower")}>
              Control Tower
            </button>
            <button type="button" className="btn sm primary" onClick={() => go("plan")}>
              Open Supply Plan
            </button>
          </div>
        }
      />

      <div className="content stack" style={{ gap: 18 }}>
        {err && (
          <div className="banner error" role="alert">
            <span>Could not compute vertical intelligence: {err}</span>
          </div>
        )}

        {/* 6-Lens Switcher Bar */}
        <div className="vert-lens-bar" role="tablist" aria-label="Industry vertical lenses">
          {LENSES.map((l) => {
            const on = activeLens === l.id;
            const isRec = hub?.recommended_vertical === l.id;
            return (
              <button
                key={l.id}
                type="button"
                role="tab"
                aria-selected={on}
                className={`vert-lens-btn ${on ? "active" : ""}`}
                onClick={() => setLens(l.id)}
                data-testid={`vert-lens-${l.id}`}
                title={isRec ? `Recommended: ${hub?.recommended_reason}` : l.blurb}
              >
                {isRec && <span className="vert-rec-dot" aria-hidden />}
                <span>{l.label}</span>
              </button>
            );
          })}
        </div>

        {loading && !hub ? (
          <Panel>
            <p className="muted">Computing live vertical intelligence across all 6 industry engines…</p>
          </Panel>
        ) : hub ? (
          <>
            {/* =============================================================== */}
            {/* LENS 1: OMNICHANNEL & D2C                                       */}
            {/* =============================================================== */}
            {activeLens === "omnichannel" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-omnichannel">
                <div className="grid-auto">
                  <StatTile
                    label="Horizon Channel Revenue"
                    value={money(hub.omnichannel.summary.total_revenue, cur)}
                    meter={{ pct: 78, tone: "coral" }}
                    delta={`${hub.omnichannel.summary.active_channels} active channels`}
                    deltaTone="good"
                  />
                  <StatTile
                    label="Blended Gross Margin"
                    value={`${hub.omnichannel.summary.blended_margin_pct.toFixed(1)}%`}
                    meter={{ pct: Math.min(100, hub.omnichannel.summary.blended_margin_pct * 1.4), tone: "emerald" }}
                    delta={`${hub.omnichannel.summary.promo_event_count} promo spikes modeled`}
                    deltaTone="good"
                  />
                  <StatTile
                    label="14-Day Stockout Risk"
                    value={money(hub.omnichannel.summary.stockout_risk_value, cur)}
                    meter={{
                      pct: hub.omnichannel.summary.total_revenue > 0
                        ? Math.min(100, (hub.omnichannel.summary.stockout_risk_value / hub.omnichannel.summary.total_revenue) * 300 + 8)
                        : 10,
                      tone: hub.omnichannel.summary.stockout_risk_value > 0 ? "amber" : "emerald",
                    }}
                    delta={hub.omnichannel.summary.stockout_risk_value > 0 ? "SKUs under 14 days cover" : "All SKUs covered > 14d"}
                    deltaTone={hub.omnichannel.summary.stockout_risk_value > 0 ? "warn" : "good"}
                  />
                  <StatTile
                    label="Weighted Return / RTO"
                    value={`${hub.omnichannel.summary.avg_rto_pct.toFixed(1)}%`}
                    meter={{ pct: Math.min(100, hub.omnichannel.summary.avg_rto_pct * 8), tone: hub.omnichannel.summary.avg_rto_pct > 6 ? "coral" : "blue" }}
                    delta="Blended across D2C, Q-Com & B2B"
                  />
                </div>

                <div className="vert-split">
                  <Panel flush title="SKU Velocity, Cover & Stockout Exposure" actions={<span className="faint small">{hub.omnichannel.skus.length} SKUs</span>}>
                    {hub.omnichannel.skus.length === 0 ? (
                      <div className="pad"><Empty title="No channel demand lines yet" /></div>
                    ) : (
                      <div className="table-wrap">
                        <table className="t">
                          <thead>
                            <tr>
                              <th>SKU</th>
                              <th className="num">On Hand</th>
                              <th className="num">Wkly Dem</th>
                              <th className="num">Cover</th>
                              <th className="num">Rev at Risk</th>
                              <th>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {hub.omnichannel.skus.slice(0, 12).map((s) => (
                              <tr key={s.product}>
                                <td>
                                  <strong>{s.product_name}</strong>
                                  <div className="faint small mono">{s.product}{s.promo_weeks > 0 ? ` · ${s.promo_weeks} promo wks` : ""}</div>
                                </td>
                                <td className="num mono">{qty(s.on_hand)}</td>
                                <td className="num mono">{qty(s.weekly_demand)}</td>
                                <td className="num mono">{s.days_cover}d</td>
                                <td className="num mono">{money(s.revenue_at_risk, cur)}</td>
                                <td>
                                  <Badge sev={s.status === "Stockout Risk" ? "error" : s.status === "Overstocked" ? "warning" : "ok"}>
                                    {s.status}
                                  </Badge>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Panel>

                  <Panel title="Channel Revenue & Margin Mix" actions={<span className="faint small mono">{money(hub.omnichannel.summary.total_revenue, cur)}</span>}>
                    <div className="stack" style={{ gap: 14 }}>
                      {hub.omnichannel.channels.map((ch, idx) => (
                        <PropBar
                          key={ch.channel}
                          label={ch.channel}
                          meta={`${qty(ch.units)} units · ${ch.contribution_margin_pct.toFixed(1)}% GM · ${ch.rto_return_pct}% RTO`}
                          value={money(ch.revenue, cur)}
                          pct={ch.share_pct}
                          tone={(["coral", "pink", "blue", "emerald", "violet"] as const)[idx % 5]}
                        />
                      ))}
                    </div>
                  </Panel>
                </div>
              </div>
            )}

            {/* =============================================================== */}
            {/* LENS 2: WHOLESALE & WORKING CAPITAL (CCC)                       */}
            {/* =============================================================== */}
            {activeLens === "working_capital" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-working_capital">
                <div className="grid-auto">
                  <StatTile
                    label="Cash Conversion Cycle"
                    value={`${hub.working_capital.summary.ccc_days} days`}
                    meter={{ pct: Math.min(100, Math.max(12, hub.working_capital.summary.ccc_days)), tone: hub.working_capital.summary.ccc_days <= 45 ? "emerald" : "amber" }}
                    delta={`DIO ${hub.working_capital.summary.dio_days}d + DSO ${hub.working_capital.summary.dso_days}d − DPO ${hub.working_capital.summary.dpo_days}d`}
                    deltaTone={hub.working_capital.summary.ccc_days <= 45 ? "good" : "warn"}
                  />
                  <StatTile
                    label="Inventory Value & Turns"
                    value={money(hub.working_capital.summary.total_inventory_value, cur)}
                    meter={{ pct: Math.min(100, hub.working_capital.summary.inventory_turns * 10), tone: "blue" }}
                    delta={`${hub.working_capital.summary.inventory_turns.toFixed(1)}× annualized turns`}
                    deltaTone="good"
                  />
                  <StatTile
                    label="Open Receivables (AR)"
                    value={money(hub.working_capital.summary.open_receivables, cur)}
                    meter={{ pct: Math.min(100, (hub.working_capital.summary.dso_days / 90) * 100), tone: "violet" }}
                    delta={`DSO ${hub.working_capital.summary.dso_days} days · AP ${money(hub.working_capital.summary.open_payables, cur)}`}
                  />
                  <StatTile
                    label="Cash Release Opportunity"
                    value={money(hub.working_capital.summary.excess_cash_release, cur)}
                    meter={{
                      pct: hub.working_capital.summary.total_inventory_value > 0
                        ? Math.min(100, (hub.working_capital.summary.excess_cash_release / hub.working_capital.summary.total_inventory_value) * 100 + 8)
                        : 8,
                      tone: hub.working_capital.summary.excess_cash_release > 0 ? "coral" : "emerald",
                    }}
                    delta={`${hub.working_capital.slow_stock.length} items above 75 days cover`}
                    deltaTone={hub.working_capital.summary.excess_cash_release > 0 ? "warn" : "good"}
                  />
                </div>

                <div className="vert-split">
                  <Panel flush title="Slow & Excess Stock Cash Release (>75 Days Cover)">
                    {hub.working_capital.slow_stock.length === 0 ? (
                      <div className="pad"><Empty title="Lean working capital"><p className="muted">No stocked items exceed 75 days of cover.</p></Empty></div>
                    ) : (
                      <div className="table-wrap">
                        <table className="t">
                          <thead>
                            <tr>
                              <th>SKU & Location</th>
                              <th className="num">On Hand</th>
                              <th className="num">Cover</th>
                              <th className="num">Cash to Free</th>
                              <th>Recommended Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {hub.working_capital.slow_stock.slice(0, 12).map((row) => (
                              <tr key={`${row.location}-${row.product}`}>
                                <td>
                                  <strong>{row.product_name}</strong>
                                  <div className="faint small">{row.location_name}</div>
                                </td>
                                <td className="num mono">{qty(row.on_hand)}</td>
                                <td className="num mono">{row.days_cover}d</td>
                                <td className="num mono"><strong>{money(row.excess_value, cur)}</strong></td>
                                <td className="small">{row.recommended_action}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Panel>

                  <Panel title="Receivables Aging Profile" actions={<span className="faint small mono">{money(hub.working_capital.summary.open_receivables, cur)}</span>}>
                    <div className="stack" style={{ gap: 14 }}>
                      {hub.working_capital.aging.map((ag, idx) => (
                        <PropBar
                          key={ag.bucket}
                          label={ag.bucket}
                          meta={`${ag.count} docs · ${ag.share_pct.toFixed(1)}%`}
                          value={money(ag.amount, cur)}
                          pct={ag.share_pct}
                          tone={(["emerald", "blue", "amber", "coral"] as const)[idx % 4]}
                        />
                      ))}
                    </div>
                  </Panel>
                </div>
              </div>
            )}

            {/* =============================================================== */}
            {/* LENS 3: COLD-CHAIN FEFO EXPIRY & RMA                            */}
            {/* =============================================================== */}
            {activeLens === "expiry_rma" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-expiry_rma">
                <div className="grid-auto">
                  <StatTile
                    label="Tracked FEFO Lots"
                    value={qty(hub.expiry_rma.expiry_summary.tracked_batches)}
                    meter={{ pct: Math.min(100, hub.expiry_rma.expiry_summary.tracked_batches * 15 + 15), tone: "blue" }}
                    delta="Active shelf-life monitored stock"
                  />
                  <StatTile
                    label="Expiry Value at Risk (≤45d)"
                    value={money(hub.expiry_rma.expiry_summary.total_at_risk_value, cur)}
                    meter={{
                      pct: hub.expiry_rma.expiry_summary.total_at_risk_value > 0 ? 64 : 6,
                      tone: hub.expiry_rma.expiry_summary.total_at_risk_value > 0 ? "coral" : "emerald",
                    }}
                    delta={`${qty(hub.expiry_rma.expiry_summary.expired_qty + hub.expiry_rma.expiry_summary.critical_14d_qty)} urgent units`}
                    deltaTone={hub.expiry_rma.expiry_summary.total_at_risk_value > 0 ? "bad" : "good"}
                  />
                  <StatTile
                    label="Healthy Shelf-Life Stock"
                    value={money(hub.expiry_rma.expiry_summary.healthy_value, cur)}
                    meter={{ pct: 82, tone: "emerald" }}
                    delta={`${qty(hub.expiry_rma.expiry_summary.healthy_qty)} units > 45 days left`}
                    deltaTone="good"
                  />
                  <StatTile
                    label="RMA Recovery Rate"
                    value={pct(hub.expiry_rma.rma_summary.recovery_rate, 0)}
                    meter={{ pct: hub.expiry_rma.rma_summary.recovery_rate * 100, tone: "violet" }}
                    delta={`${hub.expiry_rma.rma_summary.total_rma_lines} return lines · ${money(hub.expiry_rma.rma_summary.recoverable_value, cur)}`}
                  />
                </div>

                <div className="vert-split">
                  <Panel flush title="FEFO Shelf-Life Action Queue">
                    {hub.expiry_rma.batches.length === 0 ? (
                      <div className="pad"><Empty title="No perishable lots configured"><p className="muted">Set shelf_life_days on products or add batches to monitor FEFO expiry.</p></Empty></div>
                    ) : (
                      <div className="table-wrap">
                        <table className="t">
                          <thead>
                            <tr>
                              <th>Batch & SKU</th>
                              <th>Expires</th>
                              <th className="num">Qty</th>
                              <th className="num">Value</th>
                              <th>Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {hub.expiry_rma.batches.slice(0, 12).map((b) => (
                              <tr key={`${b.batch_id}-${b.location}`}>
                                <td>
                                  <strong>{b.batch_id}</strong>
                                  <div className="faint small">{b.product_name} · {b.location_name}</div>
                                </td>
                                <td className="mono nowrap">
                                  {day(b.expires_on)}
                                  <div className="faint small">{b.days_remaining}d left</div>
                                </td>
                                <td className="num mono">{qty(b.qty)}</td>
                                <td className="num mono">{money(b.value_at_risk, cur)}</td>
                                <td>
                                  <Badge sev={b.bucket === "expired" || b.bucket === "critical_14d" ? "error" : b.bucket === "watch_45d" ? "warning" : "ok"}>
                                    {b.bucket === "expired" ? "Expired" : b.bucket === "critical_14d" ? "≤14d Critical" : b.bucket === "watch_45d" ? "≤45d Watch" : "Healthy"}
                                  </Badge>
                                  <div className="faint small" style={{ marginTop: 2 }}>{b.recommended_action}</div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Panel>

                  <Panel title="Shelf-Life Exposure Buckets">
                    <div className="stack" style={{ gap: 14 }}>
                      {(() => {
                        const s = hub.expiry_rma.expiry_summary;
                        const tot = Math.max(1, s.expired_value + s.critical_14d_value + s.watch_45d_value + s.healthy_value);
                        return (
                          <>
                            <PropBar label="Expired (Quarantine)" meta={`${qty(s.expired_qty)} units`} value={money(s.expired_value, cur)} pct={(s.expired_value / tot) * 100} tone="coral" />
                            <PropBar label="Critical ≤ 14 Days" meta={`${qty(s.critical_14d_qty)} units`} value={money(s.critical_14d_value, cur)} pct={(s.critical_14d_value / tot) * 100} tone="amber" />
                            <PropBar label="Watch 15–45 Days" meta={`${qty(s.watch_45d_qty)} units`} value={money(s.watch_45d_value, cur)} pct={(s.watch_45d_value / tot) * 100} tone="blue" />
                            <PropBar label="Healthy > 45 Days" meta={`${qty(s.healthy_qty)} units`} value={money(s.healthy_value, cur)} pct={(s.healthy_value / tot) * 100} tone="emerald" />
                          </>
                        );
                      })()}
                    </div>
                  </Panel>
                </div>
              </div>
            )}

            {/* =============================================================== */}
            {/* LENS 4: MRO & CRITICAL SPARES (SYNTETOS-BOYLAN)                 */}
            {/* =============================================================== */}
            {activeLens === "spares_mro" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-spares_mro">
                <div className="grid-auto">
                  <StatTile
                    label="Spares Fill Readiness"
                    value={`${hub.spares_mro.summary.fill_readiness_pct.toFixed(1)}%`}
                    meter={{ pct: hub.spares_mro.summary.fill_readiness_pct, tone: hub.spares_mro.summary.fill_readiness_pct >= 85 ? "emerald" : "amber" }}
                    delta={`${hub.spares_mro.summary.tracked_skus} SKUs classified`}
                    deltaTone={hub.spares_mro.summary.fill_readiness_pct >= 85 ? "good" : "warn"}
                  />
                  <StatTile
                    label="Lumpy / Intermittent SKUs"
                    value={qty(hub.spares_mro.summary.lumpy_or_intermittent)}
                    meter={{
                      pct: hub.spares_mro.summary.tracked_skus > 0
                        ? (hub.spares_mro.summary.lumpy_or_intermittent / hub.spares_mro.summary.tracked_skus) * 100
                        : 0,
                      tone: "violet",
                    }}
                    delta="Requires Croston / SBA Poisson policy"
                  />
                  <StatTile
                    label="A-Critical Shortfalls"
                    value={qty(hub.spares_mro.summary.critical_shortfalls)}
                    meter={{ pct: Math.min(100, hub.spares_mro.summary.critical_shortfalls * 25 + 6), tone: hub.spares_mro.summary.critical_shortfalls > 0 ? "coral" : "emerald" }}
                    delta={hub.spares_mro.summary.critical_shortfalls > 0 ? "Below recommended AOG buffer" : "All A-Critical buffers met"}
                    deltaTone={hub.spares_mro.summary.critical_shortfalls > 0 ? "bad" : "good"}
                  />
                  <StatTile
                    label="Downtime Risk Exposure"
                    value={money(hub.spares_mro.summary.total_downtime_exposure, cur)}
                    meter={{ pct: hub.spares_mro.summary.total_downtime_exposure > 0 ? 58 : 8, tone: hub.spares_mro.summary.total_downtime_exposure > 0 ? "amber" : "emerald" }}
                    delta="Projected outage cost if buffer unreplenished"
                  />
                </div>

                <div className="vert-split">
                  <Panel flush title="Syntetos-Boylan Spares Matrix (ADI & CV²)">
                    <div className="table-wrap">
                      <table className="t">
                        <thead>
                          <tr>
                            <th>Part</th>
                            <th>Pattern</th>
                            <th className="num">ADI / CV²</th>
                            <th className="num">On Hand / Target</th>
                            <th className="num">Outage Risk</th>
                          </tr>
                        </thead>
                        <tbody>
                          {hub.spares_mro.skus.slice(0, 12).map((s) => (
                            <tr key={s.product}>
                              <td>
                                <strong>{s.product_name}</strong>
                                <div className="faint small">{s.criticality} · {s.recommended_policy}</div>
                              </td>
                              <td>
                                <Badge sev={s.pattern === "Lumpy" ? "error" : s.pattern === "Intermittent" ? "warning" : "info"}>
                                  {s.pattern}
                                </Badge>
                              </td>
                              <td className="num mono">{s.adi.toFixed(2)} / {s.cv2.toFixed(2)}</td>
                              <td className="num mono">
                                {qty(s.on_hand)} / <strong>{qty(s.recommended_buffer)}</strong>
                                {s.buffer_gap > 0 && <div className="err-text small">−{qty(s.buffer_gap)} gap</div>}
                              </td>
                              <td className="num mono">{money(s.downtime_risk_cost, cur)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </Panel>

                  <Panel title="Demand Intermittency Breakdown">
                    <div className="stack" style={{ gap: 14 }}>
                      {(["Lumpy", "Intermittent", "Erratic", "Smooth"] as const).map((pat, idx) => {
                        const c = hub.spares_mro.summary.pattern_counts[pat] ?? 0;
                        const tot = Math.max(1, hub.spares_mro.summary.tracked_skus);
                        return (
                          <PropBar
                            key={pat}
                            label={pat}
                            meta={pat === "Lumpy" ? "ADI ≥ 1.32, CV² ≥ 0.49" : pat === "Intermittent" ? "ADI ≥ 1.32, CV² < 0.49" : pat === "Erratic" ? "ADI < 1.32, CV² ≥ 0.49" : "ADI < 1.32, CV² < 0.49"}
                            value={`${c} SKUs`}
                            pct={(c / tot) * 100}
                            tone={(["coral", "amber", "violet", "emerald"] as const)[idx]}
                          />
                        );
                      })}
                    </div>
                  </Panel>
                </div>
              </div>
            )}

            {/* =============================================================== */}
            {/* LENS 5: BATCH RECALL TRACEABILITY & SCOPE-3 CARBON              */}
            {/* =============================================================== */}
            {activeLens === "batch_carbon" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-batch_carbon">
                <div className="grid-auto">
                  <StatTile
                    label="Total Footprint (Scope 1–3)"
                    value={`${qty(hub.batch_carbon.carbon.total_co2_kg)} kg`}
                    meter={{ pct: 74, tone: "blue" }}
                    delta={`Transport ${qty(hub.batch_carbon.carbon.scope3_transport_kg)} kg · Plant ${qty(hub.batch_carbon.carbon.scope12_plant_kg)} kg`}
                  />
                  <StatTile
                    label="Modal-Shift CO₂ Abatement"
                    value={`${qty(hub.batch_carbon.carbon.modal_shift_saving_kg)} kg`}
                    meter={{
                      pct: hub.batch_carbon.carbon.scope3_transport_kg > 0
                        ? Math.min(100, (hub.batch_carbon.carbon.modal_shift_saving_kg / hub.batch_carbon.carbon.scope3_transport_kg) * 100)
                        : 15,
                      tone: "emerald",
                    }}
                    delta="Shift eligible air/truck lanes to sea/rail"
                    deltaTone="good"
                  />
                  <StatTile
                    label="Recall Containment Scope"
                    value={`${qty(hub.batch_carbon.recall.total_affected_units)} units`}
                    meter={{ pct: 52, tone: "coral" }}
                    delta={`Est. recall exposure ${money(hub.batch_carbon.recall.containment_value, cur)}`}
                    deltaTone="warn"
                  />
                  <StatTile
                    label="Traceability Chain"
                    value={`${hub.batch_carbon.recall.upstream_suppliers.length} → ${hub.batch_carbon.recall.downstream_customers.length}`}
                    meter={{ pct: 90, tone: "violet" }}
                    delta={`Suppliers to downstream orders for ${hub.batch_carbon.recall.matched_batch || hub.batch_carbon.recall.matched_product}`}
                  />
                </div>

                {/* Interactive Forward & Backward Lot Recall Tracer */}
                <Panel
                  title="Forward & Backward Lot Recall Tracer"
                  actions={
                    <form
                      className="row"
                      style={{ gap: 8 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void runRecallTrace(recallInput);
                      }}
                    >
                      <select
                        className="input sm"
                        aria-label="Pick batch or SKU to trace"
                        value={hub.batch_carbon.available_targets.some((t) => t.id === recallInput) ? recallInput : ""}
                        onChange={(e) => {
                          if (e.target.value) void runRecallTrace(e.target.value);
                        }}
                        data-testid="recall-target-select"
                      >
                        <option value="">Quick pick lot / SKU…</option>
                        {hub.batch_carbon.available_targets.map((t) => (
                          <option key={t.id} value={t.id}>{t.label}</option>
                        ))}
                      </select>
                      <input
                        className="input sm"
                        style={{ width: 170 }}
                        placeholder="Batch ID or SKU…"
                        value={recallInput}
                        onChange={(e) => setRecallInput(e.target.value)}
                        data-testid="recall-query-input"
                      />
                      <button type="submit" className="btn sm primary" disabled={tracing} data-testid="recall-trace-btn">
                        {tracing ? "Tracing…" : "Trace Lot"}
                      </button>
                    </form>
                  }
                >
                  <div className="recall-chain" data-testid="recall-chain">
                    <div className="recall-stage">
                      <span className="recall-stage-title">1. Upstream Suppliers</span>
                      <span className="recall-stage-val">{hub.batch_carbon.recall.upstream_suppliers.length}</span>
                      <ul className="recall-stage-list">
                        {hub.batch_carbon.recall.upstream_suppliers.slice(0, 4).map((u, i) => (
                          <li key={i}><b>{u.supplier_name}</b> · {u.component}</li>
                        ))}
                        {hub.batch_carbon.recall.upstream_suppliers.length === 0 && <li>Direct / internal feedstock</li>}
                      </ul>
                    </div>
                    <div className="recall-stage">
                      <span className="recall-stage-title">2. Production / Receipts</span>
                      <span className="recall-stage-val">{hub.batch_carbon.recall.production_orders.length}</span>
                      <ul className="recall-stage-list">
                        {hub.batch_carbon.recall.production_orders.slice(0, 4).map((o, i) => (
                          <li key={i}><span className="mono">{o.order_id}</span> · {qty(o.qty)} @ {o.plant}</li>
                        ))}
                        {hub.batch_carbon.recall.production_orders.length === 0 && <li>Purchased finished lot</li>}
                      </ul>
                    </div>
                    <div className="recall-stage">
                      <span className="recall-stage-title">3. Warehouse Quarantine</span>
                      <span className="recall-stage-val">{hub.batch_carbon.recall.warehouse_stock.length} sites</span>
                      <ul className="recall-stage-list">
                        {hub.batch_carbon.recall.warehouse_stock.slice(0, 4).map((w, i) => (
                          <li key={i}><b>{w.location_name}</b> · {qty(w.qty)} units</li>
                        ))}
                        {hub.batch_carbon.recall.warehouse_stock.length === 0 && <li>No remaining warehouse balance</li>}
                      </ul>
                    </div>
                    <div className="recall-stage">
                      <span className="recall-stage-title">4. Downstream Customers</span>
                      <span className="recall-stage-val">{hub.batch_carbon.recall.downstream_customers.length} orders</span>
                      <ul className="recall-stage-list">
                        {hub.batch_carbon.recall.downstream_customers.slice(0, 4).map((c, i) => (
                          <li key={i}><b>{c.customer_name}</b> · {qty(c.qty)} ({day(c.date)})</li>
                        ))}
                        {hub.batch_carbon.recall.downstream_customers.length === 0 && <li>No downstream shipments yet</li>}
                      </ul>
                    </div>
                  </div>
                </Panel>

                <div className="vert-split">
                  <Panel flush title="Scope-3 Emissions by Transport Lane">
                    <div className="table-wrap">
                      <table className="t">
                        <thead>
                          <tr>
                            <th>Lane</th>
                            <th>Mode</th>
                            <th className="num">kg CO₂/u</th>
                            <th className="num">Total CO₂e</th>
                            <th className="num">Shift Saving</th>
                          </tr>
                        </thead>
                        <tbody>
                          {hub.batch_carbon.carbon.lanes.slice(0, 10).map((ln) => (
                            <tr key={ln.lane_id}>
                              <td>
                                <strong>{ln.origin} → {ln.destination}</strong>
                                <div className="faint small mono">{ln.lane_id} · {qty(ln.estimated_units)} units</div>
                              </td>
                              <td className="mono">{ln.mode}</td>
                              <td className="num mono">{ln.co2_kg_per_unit.toFixed(2)}</td>
                              <td className="num mono"><strong>{qty(ln.total_co2_kg)} kg</strong></td>
                              <td className="num mono">{ln.abatement_opportunity_kg > 0 ? `−${qty(ln.abatement_opportunity_kg)} kg` : "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </Panel>

                  <Panel title="Carbon Split by Freight Mode">
                    <div className="stack" style={{ gap: 14 }}>
                      {hub.batch_carbon.carbon.by_mode.map((m, idx) => (
                        <PropBar
                          key={m.mode}
                          label={m.mode}
                          meta={`${m.share_pct.toFixed(1)}% of Scope-3 transport`}
                          value={`${qty(m.co2_kg)} kg`}
                          pct={m.share_pct}
                          tone={(["coral", "amber", "blue", "emerald", "violet"] as const)[idx % 5]}
                        />
                      ))}
                    </div>
                  </Panel>
                </div>
              </div>
            )}

            {/* =============================================================== */}
            {/* LENS 6: SUPPLIER QUALITY, OTIF & ESG SCORECARD                  */}
            {/* =============================================================== */}
            {activeLens === "supplier_scorecard" && (
              <div className="stack" style={{ gap: 18 }} data-testid="vert-panel-supplier_scorecard">
                <div className="grid-auto">
                  <StatTile
                    label="Avg Composite Score"
                    value={`${hub.supplier_scorecard.summary.avg_composite_score} / 100`}
                    meter={{ pct: hub.supplier_scorecard.summary.avg_composite_score, tone: hub.supplier_scorecard.summary.avg_composite_score >= 80 ? "emerald" : "amber" }}
                    delta={`${hub.supplier_scorecard.summary.supplier_count} active suppliers evaluated`}
                    deltaTone={hub.supplier_scorecard.summary.avg_composite_score >= 80 ? "good" : "warn"}
                  />
                  <StatTile
                    label="Supplier OTIF Rate"
                    value={pct(hub.supplier_scorecard.summary.avg_otif, 1)}
                    meter={{ pct: hub.supplier_scorecard.summary.avg_otif * 100, tone: "blue" }}
                    delta={`Annualized spend ${money(hub.supplier_scorecard.summary.total_annualized_spend, cur)}`}
                    deltaTone="good"
                  />
                  <StatTile
                    label="Single-Sourced SKUs"
                    value={qty(hub.supplier_scorecard.summary.single_sourced_skus)}
                    meter={{ pct: Math.min(100, hub.supplier_scorecard.summary.single_sourced_skus * 16 + 10), tone: hub.supplier_scorecard.summary.single_sourced_skus > 0 ? "amber" : "emerald" }}
                    delta="Qualify secondary sources to de-risk"
                    deltaTone={hub.supplier_scorecard.summary.single_sourced_skus > 0 ? "warn" : "good"}
                  />
                  <StatTile
                    label="Open CAPA Actions"
                    value={qty(hub.supplier_scorecard.summary.open_capa_count)}
                    meter={{ pct: Math.min(100, hub.supplier_scorecard.summary.open_capa_count * 14 + 8), tone: hub.supplier_scorecard.summary.watchlist_or_critical > 0 ? "coral" : "emerald" }}
                    delta={`${hub.supplier_scorecard.summary.watchlist_or_critical} supplier(s) on Watchlist / Critical`}
                    deltaTone={hub.supplier_scorecard.summary.watchlist_or_critical > 0 ? "bad" : "good"}
                  />
                </div>

                <div className="vert-split">
                  <Panel flush title="Supplier Composite Scorecard & Open CAPAs">
                    <div className="table-wrap">
                      <table className="t">
                        <thead>
                          <tr>
                            <th>Supplier</th>
                            <th className="num">OTIF</th>
                            <th className="num">Quality</th>
                            <th className="num">ESG</th>
                            <th className="num">Score</th>
                            <th>Tier</th>
                          </tr>
                        </thead>
                        <tbody>
                          {hub.supplier_scorecard.suppliers.map((sup) => (
                            <tr key={sup.supplier_id}>
                              <td>
                                <strong>{sup.supplier_name}</strong>
                                <div className="faint small">
                                  {sup.region} · {sup.active_skus} SKUs · {sup.avg_lead_time_days}d LT
                                  {sup.open_capas[0] ? ` · ${sup.open_capas[0]}` : ""}
                                </div>
                              </td>
                              <td className="num mono">{pct(sup.otif_rate, 0)}</td>
                              <td className="num mono">{sup.quality_score}</td>
                              <td className="num mono">{sup.esg_score}</td>
                              <td className="num mono"><strong>{sup.composite_score}</strong></td>
                              <td>
                                <Badge sev={sup.tier === "Strategic A" ? "ok" : sup.tier === "Preferred B" ? "info" : sup.tier === "Watchlist C" ? "warning" : "error"}>
                                  {sup.tier}
                                </Badge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </Panel>

                  <Panel title="Supplier Spend Concentration">
                    <div className="stack" style={{ gap: 14 }}>
                      {(() => {
                        const tot = Math.max(1, hub.supplier_scorecard.summary.total_annualized_spend);
                        return hub.supplier_scorecard.suppliers.slice(0, 5).map((sup, idx) => (
                          <PropBar
                            key={sup.supplier_id}
                            label={sup.supplier_name}
                            meta={`${sup.tier} · ESG ${sup.esg_score}/100`}
                            value={money(sup.total_spend, cur)}
                            pct={(sup.total_spend / tot) * 100}
                            tone={(["blue", "emerald", "violet", "amber", "coral"] as const)[idx % 5]}
                          />
                        ));
                      })()}
                    </div>
                  </Panel>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Section 1 — MSME Simple Mode ("Today's Actions" Business OS)
 * Plain-English daily operating workspace for factory owners, distributors, and SMB teams.
 * Zero SAP jargon: answers What to Buy, What to Make, Who to Bill/Ship, and Where Cash is Trapped.
 */
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset } from "../api/types";
import { Panel, StageHeader, StatTile } from "../components/ui";
import { day, money, qty } from "../lib/format";
import { buildMsmeDigest } from "../lib/msmeModel";
import { go, href } from "../lib/router";
import { download } from "../lib/tabular";
import { setWorkspaceMode } from "../lib/workspaceMode";
import { planFreshness, store, useFreshResult, useStore } from "../state/store";

export function MsmeHome({ ds }: { ds: Dataset }) {
  useFreshResult("plan");
  useFreshResult("sales");
  useFreshResult("purchasing");
  useFreshResult("finance");

  const plan = useStore((s) => s.runs.plan.data);
  const sales = useStore((s) => s.runs.sales.data);
  const buying = useStore((s) => s.runs.purchasing.data);
  const finance = useStore((s) => s.runs.finance.data);
  const planning = useStore((s) => s.planning);
  const fresh = useStore(planFreshness);

  const [exporting, setExporting] = useState<"tally" | "gstr1" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!plan && !planning) {
      void store.planAll();
    }
  }, [plan, planning]);

  const digest = useMemo(
    () => buildMsmeDigest(ds, plan, sales, buying, finance),
    [ds, plan, sales, buying, finance],
  );

  const cur = digest.currency;

  const quickExport = async (format: "tally" | "gstr1") => {
    setExporting(format);
    setNotice(null);
    try {
      const out = await api.accountingExport(ds, format);
      download(out.name, out.text, format === "tally" ? "application/xml" : "text/csv");
      setNotice(
        format === "tally"
          ? `Downloaded ${out.name} — ready for Tally Prime (Gateway of Tally → Import → Vouchers).`
          : `Downloaded ${out.name} — ready for GSTR-1 sales filing.`,
      );
    } catch (e) {
      setNotice(`Export could not run: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExporting(null);
    }
  };

  return (
    <div data-testid="msme-home">
      <StageHeader
        title={`Today's Actions · ${digest.companyName}`}
        kicker="Everything your business needs to buy, make, ship, and collect this week — in plain English."
        right={
          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn sm primary"
              onClick={() => go("msme", "billing")}
              data-testid="msme-new-invoice-btn"
            >
              {cur === "INR" ? "+ New GST Invoice" : "+ New Tax Invoice"}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={exporting !== null}
              onClick={() => void quickExport("tally")}
              data-testid="msme-tally-btn"
            >
              {exporting === "tally" ? "Preparing…" : cur === "INR" ? "Tally XML" : "Accounting XML"}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={exporting !== null}
              onClick={() => void quickExport("gstr1")}
              data-testid="msme-gstr1-btn"
            >
              {exporting === "gstr1" ? "Preparing…" : cur === "INR" ? "GSTR-1 CSV" : "Tax Return CSV"}
            </button>
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => go("msme", "onboarding")}
              data-testid="msme-setup-btn"
            >
              10-Min Setup
            </button>
          </div>
        }
      />

      <div className="content stack" style={{ gap: 16 }}>
        {notice && (
          <div className="banner info" role="status">
            <span>{notice}</span>
            <span className="spacer" />
            <button type="button" className="btn sm ghost" onClick={() => setNotice(null)} aria-label="Dismiss notice">
              ✕
            </button>
          </div>
        )}

        {fresh !== "fresh" && !planning && (
          <div className="banner info">
            <span>Your numbers changed since the last calculation.</span>
            <span className="spacer" />
            <button type="button" className="btn sm primary" onClick={() => void store.planAll()}>
              Recalculate now
            </button>
          </div>
        )}

        {/* 4 Plain-English Top KPI Cards with signature micro-tick meters */}
        <section className="msme-kpi-grid" aria-label="Key business health numbers">
          <StatTile
            label="Orders on time"
            value={digest.ordersOnTimePct != null ? `${digest.ordersOnTimePct.toFixed(1)}%` : "—"}
            meter={{
              pct: digest.ordersOnTimePct ?? 0,
              tone: (digest.ordersOnTimePct ?? 100) >= 92 ? "emerald" : (digest.ordersOnTimePct ?? 0) >= 80 ? "amber" : "coral",
            }}
            delta={
              digest.lateOrdersCount > 0
                ? `${digest.lateOrdersCount} delivery ${digest.lateOrdersCount === 1 ? "risk" : "risks"} to fix`
                : `${digest.openOrdersCount} open orders on track`
            }
            deltaTone={digest.lateOrdersCount > 0 ? "warn" : "good"}
          />
          <StatTile
            label="Cash to collect"
            value={money(digest.cashReceivable, cur)}
            meter={{
              pct: digest.cashReceivable > 0 ? Math.max(12, 100 - (digest.cashOverdue / digest.cashReceivable) * 100) : 100,
              tone: digest.cashOverdue > 0 ? "coral" : "blue",
            }}
            delta={
              digest.cashOverdue > 0
                ? `${money(digest.cashOverdue, cur)} overdue`
                : "No overdue invoices"
            }
            deltaTone={digest.cashOverdue > 0 ? "bad" : "good"}
          />
          <StatTile
            label="Buy this week"
            value={`${digest.urgentBuysCount} ${digest.urgentBuysCount === 1 ? "order" : "orders"}`}
            meter={{
              pct: Math.min(100, digest.urgentBuysCount * 16 + 20),
              tone: "blue",
            }}
            delta={`Est. ${money(digest.urgentBuysValue, cur)} spend`}
            deltaTone="neutral"
          />
          <StatTile
            label="Slow stock cash"
            value={money(digest.cashTrappedInExcess, cur)}
            meter={{
              pct: Math.min(100, digest.excessStock.length * 18 + (digest.cashTrappedInExcess > 0 ? 22 : 8)),
              tone: digest.cashTrappedInExcess > 0 ? "amber" : "emerald",
            }}
            delta={
              digest.bottleneckMachine && digest.peakMachineLoadPct != null
                ? `${digest.bottleneckMachine} at ${digest.peakMachineLoadPct}%`
                : `${digest.excessStock.length} items > 8 wks cover`
            }
            deltaTone={digest.cashTrappedInExcess > 0 ? "warn" : "good"}
          />
        </section>

        {/* Primary 2-Column Action Board */}
        <div className="msme-two-col">
          {/* 1. What to Buy This Week */}
          <Panel
            flush
            title="1. What to buy this week"
            actions={
              <a className="btn sm ghost" href={href("buying")}>
                Open Buying →
              </a>
            }
          >
            {digest.buysThisWeek.length === 0 ? (
              <div className="pad muted small">
                Nothing urgent to buy right now — your raw material stock covers upcoming production.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="t" aria-label="What to buy this week">
                  <thead>
                    <tr>
                      <th>Material</th>
                      <th>Supplier</th>
                      <th className="num">Qty</th>
                      <th>Need by</th>
                      <th className="num">Est. cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {digest.buysThisWeek.slice(0, 6).map((b) => (
                      <tr key={b.id}>
                        <td>
                          <b>{b.productName}</b>
                          <div className="faint small">{b.locationName}</div>
                        </td>
                        <td>{b.supplierName}</td>
                        <td className="num mono">
                          {qty(b.qty)} {b.uom}
                        </td>
                        <td className={b.urgent ? "msme-urgent-date" : ""}>{day(b.dueDate)}</td>
                        <td className="num mono">{money(b.estValue, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {/* 2. Customer Orders & Billing Queue */}
          <Panel
            flush
            title="2. Orders, invoicing & collections"
            actions={
              <button type="button" className="btn sm primary" onClick={() => go("msme", "billing")}>
                Open Billing Studio →
              </button>
            }
          >
            {digest.billingQueue.length === 0 ? (
              <div className="pad muted small">
                All customer orders are billed and paid. Create a new GST invoice anytime in Billing Studio.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="t" aria-label="Orders, invoicing and collections">
                  <thead>
                    <tr>
                      <th>Customer &amp; action</th>
                      <th>Due</th>
                      <th className="num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {digest.billingQueue.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <b>{item.customerName}</b>
                          <div className={`small ${item.urgent ? "msme-urgent-date" : "muted"}`}>
                            {item.summary}
                          </div>
                        </td>
                        <td className="nowrap">{day(item.dueDate)}</td>
                        <td className="num mono">{money(item.amount, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        {/* Secondary 2-Column Action Board */}
        <div className="msme-two-col">
          {/* 3. What to Make This Week */}
          <Panel
            flush
            title="3. What to make on the shop floor"
            actions={
              <a className="btn sm ghost" href={href("execution")}>
                Post output &amp; stock →
              </a>
            }
          >
            {digest.makesThisWeek.length === 0 ? (
              <div className="pad muted small">
                No production batches scheduled in the next 2 weeks.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="t" aria-label="What to make on the shop floor">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Factory</th>
                      <th className="num">Batch qty</th>
                      <th>Start → Finish</th>
                    </tr>
                  </thead>
                  <tbody>
                    {digest.makesThisWeek.slice(0, 6).map((m) => (
                      <tr key={m.id}>
                        <td>
                          <b>{m.productName}</b>
                          <div className="faint small mono">{m.productId}</div>
                        </td>
                        <td>{m.plantName}</td>
                        <td className="num mono">
                          {qty(m.qty)} {m.uom}
                        </td>
                        <td className={m.late ? "msme-urgent-date nowrap" : "nowrap"}>
                          {day(m.startDate)} → {day(m.dueDate)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {/* 4. Excess / Slow-Moving Stock Warnings */}
          <Panel
            flush
            title="4. Slow stock tying up working capital"
            actions={
              <a className="btn sm ghost" href={href("demand")}>
                Check sales forecast →
              </a>
            }
          >
            {digest.excessStock.length === 0 ? (
              <div className="pad muted small">
                Healthy stock turns — no item is sitting past 8 weeks of sales cover.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="t" aria-label="Slow stock tying up cash">
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th className="num">On hand</th>
                      <th className="num">Cover</th>
                      <th className="num">Cash tied up</th>
                    </tr>
                  </thead>
                  <tbody>
                    {digest.excessStock.map((ex) => (
                      <tr key={`${ex.productId}-${ex.locationName}`}>
                        <td>
                          <b>{ex.productName}</b>
                          <div className="faint small">{ex.locationName}</div>
                        </td>
                        <td className="num mono">{qty(ex.onHand)}</td>
                        <td className="num mono">{ex.weeksOfCover} wks</td>
                        <td className="num mono">{money(ex.tiedUpCash, cur)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        {/* Clean Footer Switcher to Full Power */}
        <div className="msme-mode-footer">
          <div>
            <b>Need deep planning tools?</b> Your exact same company data works live in{" "}
            <b>Expert Planner</b> mode (multi-echelon MRP, MILP S&amp;OP, PP/DS Gantt, WMS bins, and 19-model forecasting).
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setWorkspaceMode("expert");
                go("home");
              }}
            >
              Switch to Expert Planner
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

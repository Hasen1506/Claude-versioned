// Enterprise 6.3: transport (S/4 guide §14, a small TM). What is waiting to be loaded, in vehicles by weight and
// volume with the cheapest carrier; freight orders tendered, accepted or rejected, shipped and settled with the
// carrier's bill shared over what they carried. Engine: scp/transport.
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Dataset, FreightRow, LoadGroup, TransportAction, TransportActionResponse, TransportView } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader, StatTile, Tabs } from "../components/ui";
import { SchemaForm } from "../schema/SchemaForm";
import { day, exactMoney, money, pct, plural, qty } from "../lib/format";
import { Msg, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { useSettlement } from "../state/settlement";
import { store, useStore } from "../state/store";

type View = "load" | "orders" | "carriers";
type Obj = Record<string, unknown>;

const STATUS: Record<string, "info" | "warning" | "ok" | "error"> = {
  planned: "info", tendered: "warning", accepted: "ok", shipped: "ok", settled: "ok", cancelled: "error",
};

function useTransport(ds: Dataset) {
  const [v, setV] = useState<TransportView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.transport(ds).then((x) => { if (live) { setV(x); setErr(null); } }, (e) => live && setErr(String(e)));
    return () => { live = false; };
  }, [ds]);
  return { v, err };
}

function useStep() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const apply = async (operation: () => Promise<string>) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      setMsg(await operation());
    } catch (e) {
      setErr(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };
  const run = (action: TransportAction, extra: Parameters<typeof api.transportAct>[2] = {}) => apply(async () => {
    const before = store.get().dataset!;
    const out = await api.transportAct(before, action, extra);
    store.replace(out.dataset, before);
    return out.report.message;
  });
  const banners = <>
    {msg && <div className="banner info" role="status"><Badge sev="ok">Done</Badge><span><Msg text={msg} /></span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
    {err && <div className="banner error" role="alert"><span>{err}</span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setErr(null)}>✕</button></div>}
  </>;
  return { busy, run, apply, banners };
}

const kg = (v: number) => `${qty(v)} kg`;
const MODE: Record<string, string> = {
  truck_ftl: "full truck", truck_ltl: "part load", reefer: "refrigerated truck", rail: "rail", sea: "sea", air: "air",
  courier: "courier", pipeline: "pipeline",
};

export function Transport({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset)!;
  const view = (route[1] as View) || "load";
  const { v, err } = useTransport(ds);
  const step = useStep();
  const cur = ds.settings.currency;
  const vehicles = v?.groups.flatMap((g) => g.vehicles) ?? [];
  const open = (ds.freight_orders ?? []).filter((f) => ["planned", "tendered", "accepted"].includes(f.status ?? "planned"));
  const head = <StageHeader title="Transport" kicker="Which vehicle carries what, with which carrier, and what it costs."
    how={<>What is waiting to load is every open delivery, every stock transfer with something left to ship and every
      sent purchase order line from a supplier whose terms leave the carriage to us (EXW, FCA, FAS, FOB: a collection),
      loading in the next {ds.transport?.horizon_days ?? 7} days: a delivery on its planned goods issue, a transfer or a
      collection its lane's transit time before it is due. On each lane, what loads within the window shares a vehicle. Vehicles are filled
      first fit, heaviest first, up to their kilograms and cubic metres. Every carrier with a rate for the lane is
      costed on its own vehicles (a shipment, a kilogram and a cubic metre, never under its minimum) and the cheapest
      is proposed; where no carrier has a rate, the lane's own cost. A settled bill is shared over what the vehicle
      carried by weight.</>}
    answer={v ? <>{vehicles.length ? `${plural(vehicles.length, "vehicle")} to load for ${money(v.groups.reduce((a, g) => a + g.cost, 0), cur)}; ` : "Nothing waits to be loaded; "}
      {plural(open.length, "freight order")} open{v.billed ? `; ${money(v.billed, cur)} billed, ${v.difference >= 0 ? "+" : "−"}${money(Math.abs(v.difference), cur)} against plan` : ""}.</> : undefined} />;
  if (!(ds.lanes ?? []).length) {
    return <div>{head}<div className="content"><Panel><Empty title="No lanes yet">
      <p>Transport plans the vehicles on the company's <a href={href("data", "lanes")}>lanes</a>: give each route from a
        place to a customer or another place its mode, and the carriers that run it their <a href={href("data", "carriers")}>rates</a>.</p>
    </Empty></Panel></div></div>;
  }
  return (
    <div>{head}<div className="content stack">
      <Tabs<View> value={view} onChange={(x) => go("transport", x)} tabs={[
        { id: "load", label: "To load", count: vehicles.length || undefined },
        { id: "orders", label: "Freight orders", count: (ds.freight_orders ?? []).length || undefined },
        { id: "carriers", label: "Carriers", count: (ds.carriers ?? []).length || undefined },
      ]} />
      {err && <div className="banner error" role="alert"><Badge sev="error">Could not plan the transport</Badge>{err}</div>}
      {step.banners}
      {!v && !err && <p className="faint">Building the loads…</p>}
      {v && view === "load" && <ToLoad ds={ds} v={v} step={step} />}
      {v && view === "orders" && <Orders v={v} step={step} planningStart={ds.settings.planning_start} />}
      {v && view === "carriers" && <Carriers ds={ds} v={v} />}
    </div></div>
  );
}

type Step = ReturnType<typeof useStep>;

function ToLoad({ ds, v, step }: { ds: Dataset; v: TransportView; step: Step }) {
  const nm = useNames();
  const cur = v.currency;
  const vehicles = v.groups.flatMap((g) => g.vehicles);
  const cost = v.groups.reduce((a, g) => a + g.cost, 0);
  return <>
    {v.notes.map((n) => <div key={n} className="banner warning"><Badge sev="warning">Check</Badge><span><Msg text={n} /></span></div>)}
    {v.unplanned.map((u) => <div key={u.id} className="banner warning"><Badge sev="warning">Not planned</Badge>
      <span>{u.id}: {u.why}. Give the route a <a href={href("data", "lanes")}>lane</a>.</span></div>)}
    {vehicles.length === 0 ? <Panel><Empty title="Nothing waits to be loaded">Every open delivery and stock transfer in the
      next days is on a freight order. Deliveries are made on <a href={href("selling", "deliver")}>Selling</a>.</Empty></Panel> : <>
      <div className="grid-auto">
        <StatTile label="Vehicles to load" value={qty(vehicles.length)} sub={plural(v.groups.length, "lane and day", "lanes and days")} tone="ink" />
        <StatTile label="Freight" value={money(cost, cur)} sub="with the cheapest carrier on each" />
        <StatTile label="Weight" value={kg(vehicles.reduce((a, x) => a + x.weight_kg, 0))} sub={`${qty(vehicles.reduce((a, x) => a + x.volume_m3, 0))} m³`} />
      </div>
      <Panel flush title="Vehicles to load" actions={<Edits><button className="btn accent" disabled={step.busy} onClick={() => step.run("plan")}>
        {`Make the ${plural(vehicles.length, "freight order")} (${exactMoney(cost, cur)})`}</button></Edits>}>
        <div className="table-wrap"><table className="t" aria-label="Vehicles to load">
          <thead><tr><th>From</th><th>To</th><th>Loads</th><th>Carrier</th><th>Carries</th><th className="num">Weight</th>
            <th className="num">Volume</th><th>Cube / Weight Fill</th><th className="num">Cost</th><th>Others would cost</th></tr></thead>
          <tbody>{v.groups.flatMap((g: LoadGroup) => g.vehicles.map((x, i) => (
            <tr key={`${g.lane}|${g.planned_on}|${i}`}>
              <td>{nm.loc(x.ship_from)}</td><td>{nm.loc(x.ship_to)}</td><td>{day(x.planned_on)}</td>
              <td>{x.carrier ? g.choices.find((c) => c.carrier === x.carrier)?.name ?? x.carrier : <span className="faint">no carrier: the lane's cost</span>}
                <div className="faint small">{MODE[x.mode] ?? x.mode}</div></td>
              <td>{[...x.deliveries, ...x.transfers].join(", ")}
                {x.purchases.length > 0 && <div>collect from the supplier: {x.purchases.join(", ")}</div>}
                {x.late.length > 0 && <div><Badge sev="warning">late: {x.late.join(", ")}</Badge></div>}
                {x.early.length > 0 && <div className="faint small">sent early to share it: {x.early.join(", ")}</div>}
                {x.over && <div><Badge sev="error">bigger than one vehicle: split it</Badge></div>}</td>
              <td className="num">{kg(x.weight_kg)}</td><td className="num">{qty(x.volume_m3)} m³</td>
              <td>{x.fill != null ? <span className="fill" title="the fuller of weight and volume"><span style={{ width: `${Math.min(100, x.fill * 100)}%` }} /><b>{pct(x.fill, 0)}</b></span> : <span className="faint">—</span>}</td>
              <td className="num">{exactMoney(x.cost, cur)}</td>
              <td className="small">{i === 0 ? g.choices.slice(1).map((c) => `${c.name} ${exactMoney(c.cost, cur)}${c.vehicles > 1 ? ` (${c.vehicles} vehicles)` : ""}${c.too_small ? ", vehicle too small" : ""}`).join("; ") || "—" : ""}</td>
            </tr>)))}</tbody>
        </table></div>
      </Panel>
    </>}
    <LaneCarrierMatrix ds={ds} cur={cur} />
  </>;
}

function Orders({ v, step, planningStart }: { v: TransportView; step: Step; planningStart: string }) {
  const nm = useNames();
  const cur = v.currency;
  if (!v.orders.length) return <Panel><Empty title="No freight orders yet">Make them from what is waiting to load.</Empty></Panel>;
  return <>
    <div className="grid-auto">
      <StatTile label="Open freight" value={money(v.planned_cost, cur)} sub="planned, not settled yet" tone="ink" />
      <StatTile label="Billed" value={money(v.billed, cur)} sub="settled freight orders" />
      <StatTile label="Billed against plan" value={`${v.difference >= 0 ? "+" : "−"}${money(Math.abs(v.difference), cur)}`} tone={Math.abs(v.difference) > 0.005 ? "hl" : undefined} />
    </div>
    <Panel flush title="Freight orders, latest first">
      <div className="table-wrap"><table className="t" aria-label="Freight orders">
        <thead><tr><th>Freight order</th><th>From → to</th><th>Loads</th><th>Carrier</th><th>Carries, cost shared by weight</th>
          <th className="num">Weight</th><th className="num">Planned</th><th className="num">Billed</th><th>Status</th><th>Next</th></tr></thead>
        <tbody>{v.orders.map((r: FreightRow) => {
          const f = r.order;
          const id = f.id;
          const k = f.carrier ? v.carriers.find((c) => c.carrier === f.carrier)?.name ?? f.carrier : null;
          return <tr key={id}>
            <td><b>{id}</b>{f.note && <div className="faint small">{f.note}</div>}</td>
            <td>{nm.loc(f.ship_from)} → {nm.loc(f.ship_to)}</td><td>{day(f.planned_on)}</td>
            <td>{k ?? <span className="faint">the lane's cost</span>}{(f.rejected_by ?? []).length > 0 && <div className="faint small">turned down by {(f.rejected_by ?? []).map((c) => v.carriers.find((x) => x.carrier === c)?.name ?? c).join(", ")}</div>}</td>
            <td className="small">{r.lines.map((ln) => <div key={ln.id}>{ln.id} · {kg(ln.weight_kg)} · {exactMoney(ln.cost, cur)}</div>)}</td>
            <td className="num">{kg(f.weight_kg ?? 0)}</td><td className="num">{exactMoney(f.planned_cost ?? 0, cur)}</td>
            <td className="num">{f.billed != null ? <>{exactMoney(f.billed, cur)}{r.difference ? <div className="small">{r.difference > 0 ? "+" : "−"}{exactMoney(Math.abs(r.difference), cur)}</div> : null}</> : "—"}
              {(f.bill_credits ?? []).map((credit, index) => <div key={index} className="small faint">
                Credit {credit.reference} · {day(credit.date)} · {exactMoney(credit.billed, cur)}
              </div>)}
            </td>
            <td><Badge sev={STATUS[f.status ?? "planned"]}>{f.status}</Badge>{r.pay_by && <div className="faint small">pay by {day(r.pay_by)}</div>}</td>
            <td><Edits><div className="row wrap" style={{ gap: 4 }}>
              {f.status === "planned" && f.carrier && <button className="btn sm accent" disabled={step.busy} aria-label={`Tender ${id}`} onClick={() => step.run("tender", { order: id })}>Tender</button>}
              {f.status === "tendered" && <>
                <button className="btn sm accent" disabled={step.busy} aria-label={`Carrier accepted ${id}`} onClick={() => step.run("accept", { order: id })}>Accepted</button>
                <button className="btn sm" disabled={step.busy} aria-label={`Carrier rejected ${id}`} onClick={() => step.run("reject", { order: id })}>Rejected</button></>}
              {(f.status === "accepted" || (f.status === "planned" && !f.carrier)) &&
                <button className="btn sm accent" disabled={step.busy} aria-label={`Ship ${id}`} onClick={() => step.run("ship", { order: id })}>Ship</button>}
              {(f.status === "shipped" || f.status === "settled") && <FreightSettlement order={f} voucher={r.active_voucher} step={step} planningStart={planningStart} />}
              {["planned", "tendered", "accepted"].includes(f.status ?? "") &&
                <button className="btn sm ghost" disabled={step.busy} aria-label={`Cancel ${id}`} onClick={() => step.run("cancel", { order: id })}>Cancel</button>}
            </div></Edits></td>
          </tr>;
        })}</tbody>
      </table></div>
    </Panel>
  </>;
}

function FreightSettlement({ order, voucher, step, planningStart }: {
  order: FreightRow["order"]; voucher?: string | null; step: Step; planningStart: string;
}) {
  const { id, shipped_on: shipped } = order;
  const [amount, setAmount] = useState("");
  const [bill, setBill] = useState("");
  const [day, setDay] = useState("");
  const settlement = useSettlement("transport", id);
  const credit = useSettlement("transportCredit", id);
  const earliest = order.bill_credits?.at(-1)?.date ?? shipped;
  const date = day || (earliest && earliest > planningStart ? earliest : planningStart);
  const billed = amount === "" ? order.planned_cost ?? 0 : Number(amount);
  const report = async (operation: ReturnType<typeof settlement.retry>) =>
    ((await operation).result as Pick<TransportActionResponse, "report">).report.message;
  const post = () => settlement.live ? step.apply(() => report(settlement.post(date, billed, bill)))
    : step.run("settle", { order: id, billed, bill, date });
  const resetBill = () => { setAmount(""); setBill(""); setDay(""); };
  if (settlement.pending) return <button className="btn sm accent" disabled={step.busy} aria-label={`Retry bill ${id}`}
    onClick={() => step.apply(() => report(settlement.retry()))}>Retry bill</button>;
  const retryCredit = credit.pending && <button className="btn sm accent" disabled={step.busy} aria-label={`Retry credit ${id}`}
    onClick={() => { resetBill(); void step.apply(() => report(credit.retry())); }}>Retry credit</button>;
  if (order.status === "settled" && voucher && order.settled_on) {
    if (order.bill_payments?.length || order.bill_events?.length) return <>{retryCredit}<a href={href("buying", "owed")} className="btn sm">Carrier bill in AP</a></>;
    return <>{retryCredit}<FreightCreditForm key={voucher} id={id} voucher={voucher} earliest={order.settled_on}
        planningStart={planningStart} busy={step.busy || credit.pending} post={(date, bill, reason) => {
          resetBill();
          return credit.live ? step.apply(() => report(credit.post(date, null, bill, { credit_of: voucher, reason })))
            : step.run("credit", { order: id, credit_of: voucher, date, bill, reason });
        }} /></>;
  }
  if (retryCredit) return retryCredit;
  if (order.status !== "shipped") return null;
  return <>
    <input className="input num" style={{ width: 100 }} type="number" min={0} step="any" aria-label={`Billed ${id}`}
      placeholder={String(order.planned_cost ?? 0)} value={amount} onChange={(e) => setAmount(e.target.value)} />
    <input className="input" style={{ width: 90 }} aria-label={`Bill number ${id}`} placeholder="their no." value={bill}
      onChange={(e) => setBill(e.target.value)} />
    {(settlement.live || !!order.bill_credits?.length) && <input className="input" type="date" aria-label={`Posting date ${id}`} min={earliest ?? undefined}
      value={date} onChange={(e) => setDay(e.target.value)} />}
    <button className="btn sm accent" disabled={step.busy || !Number.isFinite(billed) || billed < 0} aria-label={`Settle ${id}`}
      onClick={post}>Settle</button>
  </>;
}

function FreightCreditForm({ id, voucher, earliest, planningStart, busy, post }: {
  id: string; voucher: string; earliest: string; planningStart: string; busy: boolean;
  post: (date: string, reference: string, reason: string) => Promise<void>;
}) {
  const [date, setDate] = useState(earliest > planningStart ? earliest : planningStart);
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  return <details>
    <summary>Record carrier credit</summary>
    <div className="row wrap" style={{ gap: 4 }}>
      <input className="input" type="date" aria-label={`Credit posting date ${id}`} min={earliest}
        value={date} onChange={(e) => setDate(e.target.value)} />
      <input className="input" aria-label={`Credit number ${id}`} placeholder="Carrier credit number" maxLength={64}
        value={reference} onChange={(e) => setReference(e.target.value)} />
      <input className="input" aria-label={`Credit reason ${id}`} placeholder="Reason for full credit" maxLength={200}
        value={reason} onChange={(e) => setReason(e.target.value)} />
      <button className="btn sm accent" disabled={busy || !date || date < earliest || !reference.trim() || !reason.trim()}
        onClick={() => post(date, reference.trim(), reason.trim())}>Credit {voucher}</button>
    </div>
  </details>;
}

function LaneCarrierMatrix({ ds, cur }: { ds: Dataset; cur: string }) {
  const nm = useNames();
  const rows = (ds.lanes ?? []).flatMap((lane) =>
    (lane.modes ?? []).map((m, idx) => {
      const modeKey = (m as unknown as { mode?: string }).mode ?? "truck_ftl";
      const transit = (m as unknown as { transit_days?: number }).transit_days ?? 0;
      const unitCost = (m as unknown as { unit_cost?: number }).unit_cost ?? 0;
      const fixedCost = (m as unknown as { fixed_cost?: number }).fixed_cost ?? 0;
      const co2 = (m as unknown as { co2_kg_per_unit?: number }).co2_kg_per_unit ?? 0;
      const matchingCarriers = (ds.carriers ?? []).filter((c) =>
        (c.rates ?? []).some((r) => (!r.lane || r.lane === lane.id) && (!r.mode || r.mode === modeKey)),
      );
      return {
        key: `${lane.id}-${modeKey}-${idx}`,
        laneId: lane.id,
        origin: lane.origin,
        destination: lane.destination,
        mode: modeKey,
        transit,
        unitCost,
        fixedCost,
        co2,
        carriers: matchingCarriers.map((c) => c.name || c.id),
      };
    }),
  );
  if (!rows.length) return null;
  const maxCost = Math.max(1e-6, ...rows.map((r) => r.unitCost));
  const maxCo2 = Math.max(1e-6, ...rows.map((r) => r.co2));
  const totalCarriers = (ds.carriers ?? []).length;

  return (
    <Panel
      flush
      title="Lane & Carrier Economics · Scope-3 CO₂ Matrix"
      actions={
        <div className="row" style={{ gap: 8 }}>
          <span className="faint small">{rows.length} lane mode{rows.length === 1 ? "" : "s"} · {totalCarriers} configured carrier{totalCarriers === 1 ? "" : "s"}</span>
          <a className="btn sm" href={href("data", "lanes")}>Edit lanes</a>
        </div>
      }
    >
      <div className="table-wrap" data-testid="tms-carrier-matrix">
        <table className="t nowrap" aria-label="Lane and carrier economics matrix">
          <thead>
            <tr>
              <th>Lane</th>
              <th>Corridor</th>
              <th>Mode</th>
              <th className="num">Transit</th>
              <th className="num">Unit Cost</th>
              <th>Cost Intensity</th>
              <th className="num">CO₂ / Unit</th>
              <th>Carbon Intensity</th>
              <th>Contracted Carriers</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const costPct = Math.min(100, (r.unitCost / maxCost) * 100);
              const co2Pct = r.co2 > 0 ? Math.min(100, (r.co2 / maxCo2) * 100) : 0;
              const isHighCarbon = r.co2 > 0 && co2Pct >= 70;
              return (
                <tr key={r.key}>
                  <td><code>{r.laneId}</code></td>
                  <td>{nm.loc(r.origin)} → {nm.loc(r.destination)}</td>
                  <td><Badge sev={r.mode === "air" ? "warning" : r.mode === "reefer" ? "info" : undefined}>{MODE[r.mode] ?? r.mode}</Badge></td>
                  <td className="num">{r.transit} d</td>
                  <td className="num">
                    {exactMoney(r.unitCost, cur)}
                    {r.fixedCost > 0 && <div className="faint small">+{money(r.fixedCost, cur)} fixed</div>}
                  </td>
                  <td>
                    <div className="tms-bar-track">
                      <div className="tms-bar-fill cost" style={{ width: `${costPct}%` }} />
                    </div>
                  </td>
                  <td className="num">{r.co2 > 0 ? `${r.co2.toFixed(2)} kg` : <span className="faint">—</span>}</td>
                  <td>
                    {r.co2 > 0 ? (
                      <div className="tms-bar-track">
                        <div className={`tms-bar-fill ${isHighCarbon ? "co2-high" : "co2"}`} style={{ width: `${co2Pct}%` }} />
                      </div>
                    ) : <span className="faint small">not set</span>}
                  </td>
                  <td className="small">
                    {r.carriers.length > 0 ? r.carriers.join(", ") : <span className="faint">Lane default tariff</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Carriers({ ds, v }: { ds: Dataset; v: TransportView }) {
  const cur = v.currency;
  return <>
    <LaneCarrierMatrix ds={ds} cur={cur} />
    <Panel flush title="Carriers" actions={<a className="btn sm" href={href("data", "carriers")}>Carriers and their rates</a>}>
      {v.carriers.length ? <div className="table-wrap"><table className="t" aria-label="Carriers">
        <thead><tr><th>Carrier</th><th className="num">Freight orders</th><th className="num">Planned</th><th className="num">Billed</th>
          <th className="num">To pay</th><th className="num">Turned down</th></tr></thead>
        <tbody>{v.carriers.map((c) => <tr key={c.carrier}><td>{c.name}</td><td className="num">{c.orders}</td>
          <td className="num">{exactMoney(c.planned, cur)}</td><td className="num">{exactMoney(c.billed, cur)}</td>
          <td className="num">{exactMoney(c.to_pay, cur)}</td><td className="num">{c.rejected || ""}</td></tr>)}</tbody>
      </table></div> : <Empty title="No freight orders with a carrier yet">{(ds.carriers ?? []).length ? "Tender the freight orders to see what each carries." : "Add the carriers and their rates in master data."}</Empty>}
    </Panel>
    <Panel title="Transport settings">
      <SchemaForm defName="TransportSettings" value={(ds.transport ?? {}) as unknown as Obj}
        onChange={(next) => store.update((d) => { d.transport = next as unknown as Dataset["transport"]; })} />
    </Panel>
  </>;
}

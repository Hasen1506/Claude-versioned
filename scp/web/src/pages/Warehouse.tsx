// Enterprise 6.1: the warehouse inside a place (S/4 guide §12.2–12.3, a small EWM). Stock by bin, put-away by the
// place's rules, waves of deliveries picked together with one pick list in walk order, and the open warehouse
// tasks. The phone page (Scan.tsx) confirms the same tasks with a scanner. Engine: scp/warehouse.
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Dataset, PickList, PutawayProposal, RefillProposal, WarehouseAction, WarehouseTask, WarehouseView } from "../api/types";
import { Badge, Edits, Empty, Panel, Reading, StageHeader, StatTile, Tabs } from "../components/ui";
import { day, money, pct, plural, qty } from "../lib/format";
import { Loc, Msg, Prod, useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { store, useStore } from "../state/store";

type View = "bins" | "putaway" | "refill" | "picking" | "tasks" | "expiry";

/** Places that have bins, first the one asked for. */
export function binPlaces(ds: Dataset): string[] {
  return [...new Set((ds.bins ?? []).map((b) => b.location))];
}

/** A warehouse step on the company: the changed company is kept, the report's message returned. */
export async function whAct(action: WarehouseAction, extra: Parameters<typeof api.warehouseAct>[2] = {}) {
  const before = store.get().dataset!;
  const out = await api.warehouseAct(before, action, extra);
  store.replace(out.dataset, before);
  return out;
}

/** The place's bins read again whenever the company changes. */
export function useWarehouse(ds: Dataset, loc: string) {
  const [v, setV] = useState<WarehouseView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!loc) return;
    api.warehouse(ds, loc).then((x) => { if (live) { setV(x); setErr(null); } }, (e) => live && setErr(String(e)));
    return () => { live = false; };
  }, [ds, loc]);
  return { v, err };
}

function useStep() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (action: WarehouseAction, extra: Parameters<typeof api.warehouseAct>[2] = {}) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const out = await whAct(action, extra);
      setMsg(out.report.message);
      return out;
    } catch (e) {
      setErr(String(e).replace(/^Error:\s*/, ""));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const banners = <>
    {msg && <div className="banner info" role="status"><Badge sev="ok">Done</Badge><span><Msg text={msg} /></span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
    {err && <div className="banner error" role="alert"><Badge sev="error">Not done</Badge><span>{err}</span><span className="spacer" />
      <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setErr(null)}>✕</button></div>}
  </>;
  return { busy, run, banners };
}

export function Warehouse({ route }: { route: string[] }) {
  const ds = useStore((s) => s.dataset)!;
  const nm = useNames();
  const places = useMemo(() => binPlaces(ds), [ds]);
  const view = (route[1] as View) || "bins";
  const loc = route[2] && places.includes(route[2]) ? route[2] : places[0] ?? "";
  const { v, err } = useWarehouse(ds, loc);
  const tasks = (ds.warehouse_tasks ?? []).filter((t) => t.location === loc);
  const open = tasks.filter((t) => t.status === "open");
  const loose = v?.loose.filter((r) => r.to_put_away > 1e-6) ?? [];
  const head = <StageHeader title="Warehouse" kicker="Where the stock is inside a place: in which bin, what to put away, what to pick for the deliveries."
    how={<>Stock by bin is read from the goods-movement journal: a movement names the bin its quantity comes from or goes
      to. Put-away follows the place's rules: the storage types named for the product, in order, and in each its
      strategy (fixed bins, a bin already holding the product, or the next empty bin along the walk), within each bin's
      quantity and weight. A wave picks its deliveries' lines from the bins first expiring, then first in, then nearest on
      the walk. A confirmed task posts the move between bins; it never changes the place's stock or the plan.</>}
    answer={v && loc ? <>{plural(new Set(v.bins.filter((b) => b.product).map((b) => b.bin)).size, "bin")} hold stock at {nm.loc(loc)}, {plural(v.bins.filter((b) => !b.product).length, "bin")} empty;
      {loose.length ? ` ${plural(loose.length, "product")} ${loose.length === 1 ? "waits" : "wait"} in goods in to be put away;` : " nothing waits to be put away;"} {plural(open.length, "open task")}.</> : undefined}
    right={loc ? <a className="btn" href={href("scan", loc)}>Scan on a phone</a> : undefined} />;
  const stockablePlaces = useMemo(
    () => (ds.locations ?? []).filter((l) => l.type === "dc" || l.type === "warehouse" || l.type === "plant"),
    [ds],
  );
  const autoGenerateBins = (targetLoc: string) => {
    const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
    const lps = (ds.location_products ?? []).filter((lp) => lp.location === targetLoc);
    store.update((d) => {
      d.storage_types = d.storage_types ?? [];
      d.bins = d.bins ?? [];
      d.movements = d.movements ?? [];
      if (!d.storage_types.some((st) => st.location === targetLoc && st.id === "PICK-A")) {
        d.storage_types.push(
          { id: "PICK-A", location: targetLoc, name: "Fast-Pick Racks (Aisle A)", strategy: "next_empty", pick: true } as never,
          { id: "RES-B", location: targetLoc, name: "Reserve Pallet Racks (Aisle B)", strategy: "next_empty", pick: false } as never,
        );
      }
      const generated: { id: string; st: string; walk: number; cap: number; fixed?: string }[] = [];
      for (let bay = 1; bay <= 6; bay++) {
        const lp = lps[bay - 1];
        const cap = Math.max(1000, Math.ceil(((lp?.on_hand ?? 500) * 1.35) / 100) * 100);
        generated.push({ id: `A1-0${bay}`, st: "PICK-A", walk: bay * 10, cap, fixed: lp?.product });
      }
      for (let bay = 1; bay <= 6; bay++) {
        generated.push({ id: `B1-0${bay}`, st: "RES-B", walk: 100 + bay * 10, cap: 5000 });
      }
      for (const b of generated) {
        if (!d.bins.some((x) => x.location === targetLoc && x.id === b.id)) {
          d.bins.push({
            id: b.id,
            location: targetLoc,
            storage_type: b.st,
            walk: b.walk,
            max_qty: b.cap,
            fixed_for: b.fixed ?? null,
          } as never);
        }
      }
      const movs = (d.movements = d.movements ?? []);
      // Slot existing on-hand stock into bins so heatmap populates immediately
      lps.slice(0, 6).forEach((lp, idx) => {
        if ((lp.on_hand ?? 0) > 0) {
          movs.push({
            id: `MOV-INIT-${targetLoc}-${idx + 1}`,
            date: start,
            kind: "receipt",
            location: targetLoc,
            product: lp.product,
            qty: lp.on_hand,
            to_bin: `A1-0${idx + 1}`,
          } as never);
        }
      });
    });
    go("warehouse", "bins", targetLoc);
  };

  if (!places.length) {
    return <div>{head}<div className="content stack">
      <Tabs<View> value={view === "expiry" ? "expiry" : "bins"} onChange={(x) => go("warehouse", x)} tabs={[
        { id: "bins", label: "Rack setup" },
        { id: "expiry", label: "FEFO Expiry & RMA" },
      ]} />
      {view === "expiry" ? <ExpiryRmaView ds={ds} /> : (
        <Panel><Empty title="No warehouse racks configured yet">
          <p>Generate a structured 12-bin Fast-Pick + Reserve rack layout in one click and automatically slot current on-hand inventory, or configure <a href={href("data", "bins")}>bins manually</a>.</p>
          {stockablePlaces.length > 0 && (
            <Edits>
              <div className="row wrap" style={{ gap: 8, justifyContent: "center", marginTop: 12 }}>
                {stockablePlaces.slice(0, 4).map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    className="btn primary"
                    data-testid={`wms-autogen-${l.id}`}
                    onClick={() => autoGenerateBins(l.id)}
                  >
                    Auto-generate racks for {l.name || l.id}
                  </button>
                ))}
              </div>
            </Edits>
          )}
        </Empty></Panel>
      )}
    </div></div>;
  }
  return (
    <div>{head}<div className="content stack">
      <div className="row" style={{ gap: 8 }}>
        <label className="faint" htmlFor="wh-place">Place</label>
        <select id="wh-place" className="select" value={loc} onChange={(e) => go("warehouse", view, e.target.value)} aria-label="Warehouse place">
          {places.map((p) => <option key={p} value={p}>{nm.loc(p)}</option>)}
        </select>
      </div>
      <Tabs<View> value={view} onChange={(x) => go("warehouse", x, loc)} tabs={[
        { id: "bins", label: "Stock by bin", count: v?.bins.filter((b) => b.product).length },
        { id: "putaway", label: "Put away", count: loose.length || undefined },
        { id: "refill", label: "Refill picking bins" },
        { id: "picking", label: "Waves & picking", count: (ds.waves ?? []).filter((w) => w.location === loc).length || undefined },
        { id: "tasks", label: "Open tasks", count: open.length },
        { id: "expiry", label: "FEFO Expiry & RMA" },
      ]} />
      {err && <div className="banner error" role="alert"><Badge sev="error">Could not read the bins</Badge>{err}</div>}
      {v && v.notes.map((n) => <div key={n} className="banner warning"><Badge sev="warning">Check</Badge><span><Msg text={n} /></span></div>)}
      {v && view === "bins" && <Bins v={v} />}
      {view === "putaway" && <Putaway ds={ds} loc={loc} v={v} />}
      {view === "refill" && <Refill ds={ds} loc={loc} />}
      {view === "picking" && <Picking ds={ds} loc={loc} />}
      {view === "tasks" && <Tasks ds={ds} tasks={open} />}
      {view === "expiry" && <ExpiryRmaView ds={ds} />}
    </div></div>
  );
}

function Fill({ f }: { f?: number | null }) {
  if (f === null || f === undefined) return <span className="faint">—</span>;
  return <span className="fill" title={`${pct(f, 0)} of the bin's limit`}><span style={{ width: `${Math.min(100, f * 100)}%` }} /><b>{pct(f, 0)}</b></span>;
}

function Bins({ v }: { v: WarehouseView }) {
  const held = v.bins.filter((b) => b.product);
  const empty = v.bins.filter((b) => !b.product);
  const inNone = v.loose.reduce((a, r) => a + Math.max(0, r.qty), 0);
  const [selectedBin, setSelectedBin] = useState<string | null>(held[0]?.bin ?? v.bins[0]?.bin ?? null);

  // Deduplicate physical bin slots for the 2D spatial heatmap
  const physicalBins = useMemo(() => {
    const byId = new Map<string, {
      bin: string;
      area: string;
      walk: number;
      blocked: boolean;
      fixedFor: string | null;
      fill: number;
      items: typeof v.bins;
    }>();
    for (const row of v.bins) {
      let slot = byId.get(row.bin);
      if (!slot) {
        slot = {
          bin: row.bin,
          area: row.storage_type,
          walk: row.walk,
          blocked: Boolean(row.blocked),
          fixedFor: row.fixed_for ?? null,
          fill: 0,
          items: [],
        };
        byId.set(row.bin, slot);
      }
      if (row.product) {
        slot.items.push(row);
        slot.fill = Math.max(slot.fill, row.fill ?? (row.qty > 0 ? 0.55 : 0));
      }
    }
    const groups = new Map<string, typeof byId extends Map<string, infer T> ? T[] : never>();
    for (const slot of [...byId.values()].sort((a, b) => a.walk - b.walk || a.bin.localeCompare(b.bin))) {
      if (!groups.has(slot.area)) groups.set(slot.area, []);
      groups.get(slot.area)!.push(slot);
    }
    return { byId, groups: [...groups.entries()] };
  }, [v.bins]);

  const activeSlot = selectedBin ? physicalBins.byId.get(selectedBin) : null;

  return (<>
    <div className="grid-auto">
      <StatTile label="Bins in use" value={qty(new Set(held.map((b) => b.bin)).size)} sub={`of ${qty(new Set(v.bins.map((b) => b.bin)).size)}`} />
      <StatTile label="Empty bins" value={qty(empty.length)} sub={empty.filter((b) => b.blocked).length ? `${empty.filter((b) => b.blocked).length} blocked` : "ready for put-away"} />
      <StatTile label="In no bin" value={qty(inNone)} sub="goods in, or picked and staged to ship" tone={inNone ? "hl" : undefined} />
    </div>

    <Panel
      title={<h3>2D Rack &amp; Bin Occupancy Map · <Loc id={v.location} /></h3>}
      actions={
        <div className="row" style={{ gap: 10, fontSize: 11.5 }}>
          <span><span className="wms-swatch sw-empty" /> Empty</span>
          <span><span className="wms-swatch sw-ok" /> 1–65%</span>
          <span><span className="wms-swatch sw-warn" /> 66–89%</span>
          <span><span className="wms-swatch sw-full" /> &ge;90% Full</span>
        </div>
      }
    >
      <div className="wms-floor" data-testid="wms-rack-heatmap">
        <div className="stack" style={{ gap: 14 }}>
          {physicalBins.groups.map(([area, slots]) => (
            <div key={area}>
              <div className="small muted" style={{ fontWeight: 600, marginBottom: 6 }}>
                Zone: <code>{area}</code> ({slots.filter((s) => s.items.length > 0).length}/{slots.length} occupied)
              </div>
              <div className="wms-rack-grid">
                {slots.map((slot) => {
                  const pctNum = Math.round(slot.fill * 100);
                  const tone = slot.blocked
                    ? "blocked"
                    : slot.items.length === 0
                      ? "empty"
                      : pctNum >= 90
                        ? "full"
                        : pctNum >= 66
                          ? "warn"
                          : "ok";
                  return (
                    <button
                      key={slot.bin}
                      type="button"
                      className={`wms-bin-cell tone-${tone} ${selectedBin === slot.bin ? "sel" : ""}`}
                      onClick={() => setSelectedBin(slot.bin)}
                      data-testid={`wms-bin-${slot.bin}`}
                    >
                      <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                        <code style={{ fontWeight: 700, fontSize: 11.5 }}>{slot.bin}</code>
                        <span className="num" style={{ fontSize: 11 }}>{slot.items.length ? `${pctNum}%` : "0%"}</span>
                      </div>
                      <div className="wms-bin-sku">
                        {slot.items.length > 0 ? slot.items[0].product : slot.fixedFor ? `fixed: ${slot.fixedFor}` : "empty"}
                      </div>
                      <div className="wms-bin-bar">
                        <div style={{ width: `${Math.min(100, pctNum)}%` }} />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {activeSlot && (
          <div className="wms-bin-inspector">
            <div className="faint small">Selected Bin</div>
            <div style={{ fontSize: 18, fontWeight: 700, fontFamily: "var(--mono)", marginTop: 2 }}>{activeSlot.bin}</div>
            <div className="small muted" style={{ marginBottom: 10 }}>
              Zone <code>{activeSlot.area}</code> · Walk #{activeSlot.walk}
              {activeSlot.fixedFor && <> · Fixed for <b>{activeSlot.fixedFor}</b></>}
            </div>
            {activeSlot.items.length === 0 ? (
              <div className="faint small">Bin is currently empty and ready for put-away.</div>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {activeSlot.items.map((it, idx) => (
                  <div key={idx} className="wms-insp-row">
                    <div><b><Prod id={it.product!} /></b>{it.batch && <div className="faint small">Batch {it.batch}</div>}</div>
                    <div className="num"><b>{qty(it.qty)}</b>{it.expires_on && <div className="faint small">Exp {day(it.expires_on)}</div>}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Panel>

    <Panel flush title={<h3>Bin inventory ledger · <Loc id={v.location} /> on {day(v.on)}</h3>}>
      <div className="table-wrap" style={{ maxHeight: 560 }}>
        <table className="t" aria-label="Stock by bin">
          <thead><tr><th>Bin</th><th>Area</th><th className="num">Walk</th><th>Product</th><th>Batch</th><th>Stock</th>
            <th className="num">Quantity</th><th>In since</th><th>Expires</th><th>Fill</th></tr></thead>
          <tbody>{v.bins.map((b, i) => (
            <tr key={`${b.bin}|${b.product}|${b.batch}|${b.stock_type}|${i}`} className={b.product ? "" : "faint"}>
              <td><code>{b.bin}</code>{b.blocked && <> <Badge sev="warning">blocked</Badge></>}{b.fixed_for && <span className="faint"> fixed: {b.fixed_for}</span>}</td>
              <td>{b.storage_type}</td><td className="num">{b.walk}</td>
              <td>{b.product ? <Prod id={b.product} /> : "empty"}</td><td>{b.batch ?? ""}</td>
              <td>{b.product && b.stock_type !== "unrestricted" ? b.stock_type : ""}</td>
              <td className="num">{b.product ? qty(b.qty) : ""}</td><td>{b.since ? day(b.since) : ""}</td>
              <td>{b.expires_on ? day(b.expires_on) : ""}</td><td><Fill f={b.fill} /></td>
            </tr>))}</tbody>
        </table>
      </div>
    </Panel>
    {v.loose.length > 0 && <Panel flush title="In no bin">
      <table className="t" aria-label="Stock in no bin">
        <thead><tr><th>Product</th><th>Batch</th><th>Stock</th><th className="num">Quantity</th><th className="num">To put away</th></tr></thead>
        <tbody>{v.loose.map((r) => <tr key={`${r.product}|${r.batch}|${r.stock_type}`}>
          <td><Prod id={r.product} /></td><td>{r.batch ?? ""}</td><td>{r.stock_type}</td>
          <td className="num">{qty(r.qty)}</td><td className="num">{qty(r.to_put_away)}</td></tr>)}</tbody>
      </table>
    </Panel>}
  </>);
}

function Putaway({ ds, loc, v }: { ds: Dataset; loc: string; v: WarehouseView | null }) {
  const [p, setP] = useState<PutawayProposal | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const step = useStep();
  useEffect(() => {
    let live = true;
    api.putawayProposal(ds, loc).then((x) => { if (live) { setP(x); setErr(null); } }, (e) => live && setErr(String(e)));
    return () => { live = false; };
  }, [ds, loc]);
  return (<>
    {step.banners}
    {err && <div className="banner error" role="alert"><Badge sev="error">No proposal</Badge>{err}</div>}
    <Panel flush title="Where the stock in no bin goes" actions={<Edits>
      <button className="btn primary" disabled={step.busy || !p?.tasks.length} onClick={() => step.run("putaway", { location: loc })}>
        Make the put-away tasks</button></Edits>}>
      {p && !p.tasks.length ? <Empty title="Nothing to put away">{v?.loose.length ? "What is in no bin has tasks already." : "Every unit at this place is in a bin."}</Empty> : null}
      {p && p.tasks.length > 0 && <table className="t" aria-label="Put-away proposal">
        <thead><tr><th>Product</th><th>Batch</th><th className="num">Quantity</th><th>To bin</th><th>Area</th></tr></thead>
        <tbody>{p.tasks.map((t, i) => <tr key={i}><td><Prod id={t.product} /></td><td>{t.batch ?? ""}</td>
          <td className="num">{qty(t.qty)}</td><td><code>{t.to_bin}</code></td><td>{t.storage_type}</td></tr>)}</tbody>
      </table>}
      {p?.notes.map((n) => <p key={n} className="banner warning"><Msg text={n} /></p>)}
    </Panel>
  </>);
}

function Refill({ ds, loc }: { ds: Dataset; loc: string }) {
  const [p, setP] = useState<RefillProposal | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const step = useStep();
  useEffect(() => {
    let live = true;
    api.refillProposal(ds, loc).then((x) => { if (live) { setP(x); setErr(null); } }, (e) => live && setErr(String(e)));
    return () => { live = false; };
  }, [ds, loc]);
  const kept = (ds.bins ?? []).filter((b) => b.location === loc && b.min_qty != null).length;
  return (<>
    {step.banners}
    {err && <div className="banner error" role="alert"><Badge sev="error">No proposal</Badge>{err}</div>}
    <Panel flush title="Picking bins at their refill point" actions={<Edits>
      <button className="btn primary" disabled={step.busy || !p?.moves.length} onClick={() => step.run("refill", { location: loc })}>
        Make the refill tasks</button></Edits>}>
      {p && !p.bins.length && <Empty title="No bin needs refilling">{kept
        ? `Every one of the ${plural(kept, "picking bin")} with a refill point holds more than it, counting the open tasks into and out of it.`
        : <>No bin here has a refill point: give a picking bin kept for one product its refill point under <a href={href("data", "bins")}>Storage bins</a>.</>}</Empty>}
      {p && p.bins.length > 0 && <table className="t" aria-label="Bins to refill">
        <thead><tr><th>Bin</th><th>Product</th><th className="num">Holds</th><th className="num">Refill at</th><th className="num">Most</th><th className="num">Refill</th></tr></thead>
        <tbody>{p.bins.map((b) => <tr key={b.bin}><td><code>{b.bin}</code></td><td><Prod id={b.product} /></td>
          <td className="num">{qty(b.level)}</td><td className="num">{qty(b.min_qty)}</td><td className="num">{qty(b.max_qty)}</td>
          <td className="num"><b>{qty(b.refill)}</b></td></tr>)}</tbody>
      </table>}
      {p && p.moves.length > 0 && <table className="t" aria-label="Refill moves">
        <thead><tr><th>From</th><th>Product</th><th>Batch</th><th className="num">Quantity</th><th>To</th></tr></thead>
        <tbody>{p.moves.map((m, i) => <tr key={i}><td><code>{m.from_bin}</code></td><td><Prod id={m.product} /></td><td>{m.batch ?? ""}</td>
          <td className="num">{qty(m.qty)}</td><td><code>{m.to_bin}</code></td></tr>)}</tbody>
      </table>}
      {p?.notes.map((n) => <p key={n} className="banner warning"><Msg text={n} /></p>)}
      <p className="small muted" style={{ padding: "0 14px 12px", margin: 0 }}>The reserve is every storage type not picked from; its stock goes first expiring first, then first in, then nearest on the walk. Confirming a refill moves stock between bins: the place's stock and the plan stay as they are.</p>
    </Panel>
  </>);
}

function Picking({ ds, loc }: { ds: Dataset; loc: string }) {
  const step = useStep();
  const waves = (ds.waves ?? []).filter((w) => w.location === loc);
  const inWave = new Set((ds.warehouse_tasks ?? []).filter((t) => t.delivery && t.status !== "cancelled").map((t) => t.delivery!));
  const due = (ds.deliveries ?? []).filter((d) => d.ship_from === loc && !d.issued_on && !inWave.has(d.id) && d.lines.every((x) => x.picked == null));
  const [chosen, setChosen] = useState<string[] | null>(null);
  const picked = chosen ?? due.map((d) => d.id);
  const [wave, setWave] = useState<string>(waves[waves.length - 1]?.id ?? "");
  const [pl, setPl] = useState<PickList | null>(null);
  useEffect(() => {
    let live = true;
    if (!wave) { setPl(null); return; }
    api.pickList(ds, wave).then((x) => live && setPl(x), () => live && setPl(null));
    return () => { live = false; };
  }, [ds, wave]);
  const make = async () => {
    const out = await step.run("wave", { location: loc, deliveries: picked });
    if (out?.report.wave) { setWave(out.report.wave); setChosen(null); }
  };
  const confirmRow = async (ids: string[]) => {
    for (const id of ids) {
      if (!(await step.run("confirm", { task: id }))) break;
    }
  };
  return (<>
    {step.banners}
    <Panel flush title="Deliveries to pick" actions={due.length ? <Edits>
      <button className="btn primary" disabled={step.busy || !picked.length} onClick={make}>
        Make a wave of {plural(picked.length, "delivery", "deliveries")}</button></Edits> : undefined}>
      {!due.length ? <Empty title="Nothing to pick">Every open delivery from <Loc id={loc} /> is in a wave or picked. Create deliveries on <a href={href("selling", "deliver")}>Selling</a>.</Empty>
        : <table className="t" aria-label="Deliveries to pick">
          <thead><tr><th /><th>Delivery</th><th>To</th><th>Goods issue</th><th>Lines</th></tr></thead>
          <tbody>{due.map((d) => <tr key={d.id}>
            <td><input type="checkbox" aria-label={`Pick ${d.id}`} checked={picked.includes(d.id)}
              onChange={(e) => setChosen(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} /></td>
            <td>{d.id}</td><td><Loc id={d.customer} /></td><td>{day(d.planned_on)}</td>
            <td>{d.lines.map((x) => <div key={x.order}>{qty(x.qty)} <Prod id={x.product} /> <span className="faint">{x.order}</span></div>)}</td></tr>)}</tbody>
        </table>}
    </Panel>
    {waves.length > 0 && <Panel flush title={<div className="row" style={{ gap: 8 }}><h3 style={{ whiteSpace: "nowrap" }}>Pick list</h3>
      <select className="select" aria-label="Wave" value={wave} onChange={(e) => setWave(e.target.value)}>
        {waves.map((w) => <option key={w.id} value={w.id}>{w.id} · {plural(w.deliveries.length, "delivery", "deliveries")} · {day(w.created_on)}</option>)}
      </select>{pl?.done && <Badge sev="ok">picked</Badge>}</div>}
      actions={wave ? <a className="btn" href={href("scan", loc, wave)}>Pick it on a phone</a> : undefined}>
      {pl && <table className="t" aria-label={`Pick list ${pl.wave}`}>
        <thead><tr><th>Bin</th><th>Product</th><th>Batch</th><th className="num">To pick</th><th className="num">Picked</th><th>For</th><th /></tr></thead>
        <tbody>{pl.rows.map((r) => {
          const openIds = r.deliveries.filter((f) => f.status === "open").map((f) => f.task);
          return <tr key={`${r.bin}|${r.product}|${r.batch}`}>
            <td><code>{r.bin ?? "goods in"}</code></td><td>{r.name}</td><td>{r.batch ?? ""}</td>
            <td className="num">{qty(r.qty)}</td><td className="num">{qty(r.picked)}</td>
            <td>{r.deliveries.map((f) => <div key={f.task}>{qty(f.qty)} for {f.delivery} <span className="faint">{f.order}</span>{f.status !== "open" && <> <Badge sev={f.status === "done" ? "ok" : "warning"}>{f.status}</Badge></>}</div>)}</td>
            <td>{openIds.length > 0 && <Edits><button className="btn sm" disabled={step.busy} onClick={() => confirmRow(openIds)}
              aria-label={`Picked ${r.bin ?? "goods in"} ${r.product} in full`}>Picked in full</button></Edits>}</td>
          </tr>;
        })}</tbody>
      </table>}
    </Panel>}
  </>);
}

function Tasks({ ds, tasks }: { ds: Dataset; tasks: WarehouseTask[] }) {
  const step = useStep();
  const bins = new Map((ds.bins ?? []).map((b) => [`${b.location}|${b.id}`, b.walk ?? 0]));
  const walk = (t: WarehouseTask) => bins.get(`${t.location}|${t.kind === "pick" ? t.from_bin : t.to_bin}`) ?? 1e9;
  const sorted = [...tasks].sort((a, b) => walk(a) - walk(b) || a.id.localeCompare(b.id));
  if (!tasks.length) return <Panel><Empty title="No open tasks">Make put-away tasks or a wave of picks first.</Empty></Panel>;
  return (<>{step.banners}
    <Panel flush title="Open warehouse tasks, in walk order">
      <table className="t" aria-label="Open warehouse tasks">
        <thead><tr><th>Task</th><th>What</th><th>Product</th><th>Batch</th><th className="num">Quantity</th><th>From</th><th>To</th><th>For</th><th /></tr></thead>
        <tbody>{sorted.map((t) => <tr key={t.id}>
          <td>{t.id}</td><td>{t.kind === "putaway" ? "put away" : t.kind}</td><td><Prod id={t.product} /></td><td>{t.batch ?? ""}</td>
          <td className="num">{qty(t.qty)}</td><td><code>{t.from_bin ?? "goods in"}</code></td><td><code>{t.to_bin ?? "to ship"}</code></td>
          <td>{t.delivery ?? ""}</td>
          <td><Edits><div className="row" style={{ gap: 4 }}>
            <button className="btn sm" disabled={step.busy} onClick={() => step.run("confirm", { task: t.id })} aria-label={`Confirm ${t.id}`}>Done</button>
            <button className="btn sm ghost" disabled={step.busy} onClick={() => step.run("cancel", { task: t.id })} aria-label={`Cancel ${t.id}`}>Cancel</button>
          </div></Edits></td></tr>)}</tbody>
      </table>
    </Panel></>);
}


/** Phase 9.4: FEFO Shelf-Life Expiry Risk & Reverse Logistics RMA Control */
function ExpiryRmaView({ ds }: { ds: Dataset }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.warehouseExpiryRma>> | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.warehouseExpiryRma(ds).then(
      (res) => { if (live) { setData(res); setErr(null); } },
      (e) => { if (live) setErr(String(e)); },
    );
    return () => { live = false; };
  }, [ds]);

  if (err) return <div className="banner error" role="alert"><Badge sev="error">Expiry &amp; RMA error</Badge>{err}</div>;
  if (!data) return <Panel><p className="muted small">Scanning shelf-life lots and reverse logistics returns…</p></Panel>;

  const ex = data.expiry_summary;
  const rma = data.rma_summary;
  const bucketBadge = (b: string) =>
    b === "expired" ? <Badge sev="error">Expired</Badge>
      : b === "critical_14d" ? <Badge sev="error">≤ 14 days</Badge>
      : b === "watch_45d" ? <Badge sev="warning">15–45 days</Badge>
      : <Badge sev="ok">Healthy</Badge>;

  return (
    <div className="stack" data-testid="warehouse-expiry-rma">
      <div className="grid-auto">
        <StatTile label="Shelf-life capital at risk" value={money(ex.total_at_risk_value, data.currency)} sub={`${ex.tracked_batches} tracked lots (≤ 45d)`} tone={ex.total_at_risk_value > 0 ? "hl" : undefined} />
        <StatTile label="Critical (≤ 14 days)" value={money(ex.critical_14d_value + ex.expired_value, data.currency)} sub={`${qty(ex.critical_14d_qty + ex.expired_qty)} units priority FEFO`} />
        <StatTile label="Watch window (15–45d)" value={money(ex.watch_45d_value, data.currency)} sub={`${qty(ex.watch_45d_qty)} units to pull forward`} />
        <StatTile label="Reverse logistics (RMA)" value={qty(rma.total_rma_units)} sub={`${rma.total_rma_lines} return/quarantine lines`} />
        <StatTile label="RMA recovery rate" value={pct(rma.recovery_rate, 0)} sub={`${money(rma.recoverable_value, data.currency)} recoverable`} />
      </div>

      <Panel flush title={`FEFO Shelf-Life Risk Register (${data.batches.length} lots)`}>
        {data.batches.length === 0 ? (
          <Empty title="No shelf-life constrained stock">
            Set <code>shelf_life_days</code> on perishable or pharma products (or add batches in <a href={href("data", "batches")}>Master Data</a>) to track FEFO expiry risk.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Batch / Lot</th>
                  <th>Product</th>
                  <th>Location</th>
                  <th>Status</th>
                  <th className="num">Days left</th>
                  <th>Expires on</th>
                  <th className="num">Qty</th>
                  <th className="num">Capital at risk</th>
                  <th>Recommended FEFO action</th>
                </tr>
              </thead>
              <tbody>
                {data.batches.map((b) => (
                  <tr key={`${b.batch_id}-${b.location}`}>
                    <td className="mono"><b>{b.batch_id}</b></td>
                    <td>{b.product_name} <span className="faint small">{b.product}</span></td>
                    <td>{b.location_name}</td>
                    <td>{bucketBadge(b.bucket)}</td>
                    <td className="num"><b>{b.days_remaining} d</b></td>
                    <td>{day(b.expires_on)}</td>
                    <td className="num">{qty(b.qty)}</td>
                    <td className="num">{money(b.value_at_risk, data.currency)}</td>
                    <td className="small">{b.recommended_action}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel flush title={`Reverse Logistics & RMA Disposition (${data.rmas.length})`}>
        {data.rmas.length === 0 ? (
          <Empty title="No active returns or quality holds">Customer returns, supplier returns, and quality-inspection movements automatically appear here with disposition recovery estimates.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Date</th>
                  <th>Product</th>
                  <th>Location</th>
                  <th className="num">Qty</th>
                  <th>Disposition</th>
                  <th className="num">Gross value</th>
                  <th className="num">Recoverable</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {data.rmas.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">{r.id}</td>
                    <td>{day(r.date)}</td>
                    <td>{r.product_name}</td>
                    <td>{r.location_name}</td>
                    <td className="num">{qty(r.qty)}</td>
                    <td><Badge sev={r.disposition === "Restock" || r.disposition === "Vendor Claim" ? "ok" : "warning"}>{r.disposition}</Badge></td>
                    <td className="num">{money(r.value, data.currency)}</td>
                    <td className="num"><b>{money(r.recovery_value, data.currency)}</b></td>
                    <td className="small">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Reading
        formula="FEFO (First-Expired, First-Out) ranks all dated batches and shelf-life governed stock by remaining days until expiry against planning start."
        soWhat="Liquidate or prioritize ≤ 14-day lots in wave picking before write-off, and route RMAs to highest-recovery disposition."
      />
    </div>
  );
}


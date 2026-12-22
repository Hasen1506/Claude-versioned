// What-if Side-by-Side Scenario Lab: compare up to four scenarios against today's baseline with dynamic company-aware
// shock presets, visual bar comparison strip, winner callout, grouped lever builder, sweeps, and Monte Carlo Risk Twin.
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { CaseInfo, VersionMeta, WhatIfChip, WhatIfResult, WhatIfScenarioOut } from "../api/types";
import { Badge, Empty, Panel, Reading, StageHeader, Tabs } from "../components/ui";
import { money, pct, qty } from "../lib/format";
import { href } from "../lib/router";
import { cleanCompanyDisplayName } from "../lib/safeMath";
import { store, useReadOnly, useStore } from "../state/store";
import { RiskOverTime, Sweep } from "./WhatIfSweep";
import { RiskTwin } from "./RiskTwin";

interface Scenario { label: string; chips: WhatIfChip[]; version?: string | null }

interface PresetPack {
  id: string;
  title: string;
  summary: string;
  scenarios: Scenario[];
}

const MAX = 4;

/** What a chip says on its button and in the table (the engine labels the levers the same way). */
export function chipLabel(c: WhatIfChip): string {
  switch (c.kind) {
    case "demand": return `Demand ${c.pct > 0 ? "+" : ""}${c.pct}%${c.products?.length ? ` (${c.products.join(", ")})` : ""}`;
    case "supplier_out": return `${c.supplier} out`;
    case "lead_time": return `Lead time ${c.days > 0 ? "+" : ""}${c.days} d${c.supplier ? ` at ${c.supplier}` : ""}`;
    case "add_shift": return `Add shift on ${c.resource}`;
    case "lane_delay": return `Routes ${c.location ? `via ${c.location} ` : ""}+${c.days} d`;
    case "machine_down": return `${c.resource} down ${c.days} d${c.start ? ` from ${c.start}` : ""}`;
    case "customer_price": return `Prices ${c.pct > 0 ? "+" : ""}${c.pct}% for ${c.customer}`;
    case "safety_days": return `Safety stock ${c.days} d${c.products?.length ? ` (${c.products.join(", ")})` : ""}`;
    case "fx": return `${c.currency.toUpperCase()} ${c.pct > 0 ? "+" : ""}${c.pct}%`;
    case "supplier_price": return `Purchase prices ${c.pct > 0 ? "+" : ""}${c.pct}%${c.supplier ? ` at ${c.supplier}` : ""}${c.products?.length ? ` (${c.products.join(", ")})` : ""}`;
  }
}

const sign = (v: number, f: (x: number) => string) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${f(Math.abs(v))}`;

export function WhatIf() {
  const ds = useStore((s) => s.dataset)!;
  const cur = ds.settings.currency;
  const suppliers = useMemo(() => [...new Set((ds.purchasing_sources ?? []).map((s) => s.supplier))].sort(), [ds]);
  const resources = useMemo(() => (ds.resources ?? []).map((r) => r.id), [ds]);
  const places = useMemo(() => [...new Set((ds.lanes ?? []).flatMap((l) => [l.origin, l.destination]))].sort(), [ds]);
  const [scen, setScen] = useState<Scenario[]>([{ label: "Baseline", chips: [] }, { label: "Scenario 1", chips: [] }]);
  const [active, setActive] = useState(1);
  const [res, setRes] = useState<WhatIfResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<"side" | "sweep" | "risk">("side");
  // stored versions of this company, each can be a column (read on the server, chips go on top)
  const [versions, setVersions] = useState<VersionMeta[]>([]);
  const [verId, setVerId] = useState("");
  useEffect(() => { api.versions().then((v) => setVersions(v.filter((x) => x.status !== "discarded"))).catch(() => setVersions([])); }, []);
  // the chip being configured: which supplier / machine / place, how many days
  const [sup, setSup] = useState("");
  const [lt, setLt] = useState("7");
  const [buyPct, setBuyPct] = useState("10");
  const [resId, setResId] = useState("");
  const [place, setPlace] = useState("");
  const [delay, setDelay] = useState("7");
  const [down, setDown] = useState("7");
  const [cust, setCust] = useState("");
  const [custPct, setCustPct] = useState("5");
  const [ssDays, setSsDays] = useState("10");
  const [fxCur, setFxCur] = useState("");
  const [fxPct, setFxPct] = useState("10");
  const customers = useMemo(() => (ds.locations ?? []).filter((l) => l.type === "customer").map((l) => l.id).sort(), [ds]);
  const currencies = useMemo(() => Object.keys(ds.settings.fx_rates ?? {}).sort(), [ds]);
  const num = (s: string) => Number.isFinite(Number(s)) && s.trim() !== "";

  // Dynamic 1-click Executive Shock Preset Packs derived strictly from the open company's real master data.
  const presets = useMemo<PresetPack[]>(() => {
    const topRes = resources[0];
    const topSup = suppliers[0];
    const topPlace = places[0];
    const packs: PresetPack[] = [
      {
        id: "demand-surge",
        title: "Demand Surge +20% vs Extra Shift",
        summary: topRes
          ? `Test a 20% volume spike and check whether adding a shift on ${topRes} protects OTIF.`
          : "Test +15% and +30% demand surges against today's baseline.",
        scenarios: topRes
          ? [
              { label: "Baseline", chips: [] },
              { label: "Demand +20%", chips: [{ kind: "demand", pct: 20, products: [] }] },
              {
                label: `+20% + Shift (${topRes})`,
                chips: [
                  { kind: "demand", pct: 20, products: [] },
                  { kind: "add_shift", resource: topRes },
                ],
              },
            ]
          : [
              { label: "Baseline", chips: [] },
              { label: "Demand +15%", chips: [{ kind: "demand", pct: 15, products: [] }] },
              { label: "Demand +30%", chips: [{ kind: "demand", pct: 30, products: [] }] },
            ],
      },
      {
        id: "supply-shock",
        title: topSup ? `Supplier Outage (${topSup}) vs Buffer` : "Lead-Time & Safety Buffer Stress",
        summary: topSup
          ? `Measure impact if ${topSup} goes offline or lead times slip +7d, versus holding 14d safety stock.`
          : "Compare +7d supplier lead-time slippage against holding 14 days of safety stock.",
        scenarios: topSup
          ? [
              { label: "Baseline", chips: [] },
              { label: `${topSup} out`, chips: [{ kind: "supplier_out", supplier: topSup }] },
              {
                label: "LT +7d + 14d Buffer",
                chips: [
                  { kind: "lead_time", days: 7, supplier: topSup },
                  { kind: "safety_days", days: 14, products: [] },
                ],
              },
            ]
          : [
              { label: "Baseline", chips: [] },
              { label: "Lead Time +7d", chips: [{ kind: "lead_time", days: 7, supplier: null }] },
              {
                label: "LT +7d + 14d Buffer",
                chips: [
                  { kind: "lead_time", days: 7, supplier: null },
                  { kind: "safety_days", days: 14, products: [] },
                ],
              },
            ],
      },
      {
        id: "cost-transit",
        title: "Logistics Delay & Input Inflation",
        summary: topPlace
          ? `Compare +7d transit disruption via ${topPlace} against +10% vendor price inflation.`
          : "Compare +7d transit delay against +10% vendor price inflation.",
        scenarios: [
          { label: "Baseline", chips: [] },
          { label: topPlace ? `Routes via ${topPlace} +7d` : "All routes +7d", chips: [{ kind: "lane_delay", days: 7, location: topPlace || null }] },
          { label: "Vendor Prices +10%", chips: [{ kind: "supplier_price", pct: 10, supplier: null, products: [] }] },
        ],
      },
    ];
    return packs;
  }, [resources, suppliers, places]);

  // a scenario kept as a stored version (its chips written into a branch of the working copy's version)
  const ro = useReadOnly();
  const [kept, setKept] = useState<Record<string, VersionMeta>>({});
  const [keepErr, setKeepErr] = useState<string | null>(null);
  const keep = async (label: string) => {
    const s = scen.find((x) => x.label.trim() === label);
    if (!s) return;
    setKeepErr(null);
    try {
      const before = store.captureWorking();
      const out = await api.keepWhatIf(before.dataset, label, s.chips, before.version?.id ?? null);
      if (out.base) store.saved(out.base, before);       // the working copy is that base now
      setKept((k) => ({ ...k, [label]: out.version }));
    } catch (e) {
      setKeepErr(e instanceof Error ? e.message : String(e));
    }
  };

  // an example case (roadmap H) brings its own scenarios: offered when its data is the one open
  const [cases, setCases] = useState<CaseInfo[]>([]);
  useEffect(() => { api.cases().then(setCases).catch(() => setCases([])); }, []);
  const kase = cases.find((c) => c.company_name === ds.settings.company_name);
  const loadCase = (c: CaseInfo) => {
    setScen(c.scenarios.map((x) => ({ label: x.label, chips: [...(x.chips ?? [])] })));
    setActive(Math.min(1, c.scenarios.length - 1));
    setRes(null);
  };

  const applyPreset = (pack: PresetPack) => {
    setScen(pack.scenarios.map((s) => ({ label: s.label, chips: [...s.chips] })));
    setActive(1);
    setRes(null);
  };

  const edit = (i: number, f: (s: Scenario) => Scenario) => { setScen(scen.map((s, j) => (j === i ? f(s) : s))); setRes(null); setKept({}); };
  const addChip = (c: WhatIfChip) => edit(active, (s) => ({ ...s, chips: [...s.chips, c] }));
  const addScenario = () => {
    if (scen.length >= MAX) return;
    const n = scen.length;
    setScen([...scen, { label: `Scenario ${n}`, chips: [] }]);
    setActive(n);
    setRes(null);
  };
  const addVersion = () => {
    const v = versions.find((x) => x.id === verId);
    if (!v || scen.length >= MAX) return;
    const taken = new Set(scen.map((s) => s.label.trim()));
    let label = v.name.slice(0, 60) || v.id;
    if (taken.has(label)) label = `${v.name.slice(0, 50)} (${v.id})`;
    setScen([...scen, { label, chips: [], version: v.id }]);
    setActive(scen.length);
    setVerId("");
    setRes(null);
  };
  const remove = (i: number) => {
    setScen(scen.filter((_, j) => j !== i));
    setActive(Math.max(1, Math.min(active, scen.length - 2)));
    setRes(null);
  };
  const names = scen.map((s) => s.label.trim());
  const dup = new Set(names).size !== names.length || names.some((n) => !n);

  const run = async (overrideScen?: Scenario[]) => {
    const target = overrideScen ?? scen;
    setBusy(true);
    setErr(null);
    try {
      setRes(await api.whatif(ds, target.map((s) => ({ label: s.label.trim(), chips: s.chips, version: s.version ?? null }))));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setRes(null);
    } finally {
      setBusy(false);
    }
  };

  const a = scen[active];
  return (
    <div>
      <StageHeader title="What if… side by side" kicker={<>Stress-test up to three scenarios against today's live plan simultaneously — compare total cost, OTIF service, sales at risk, inventory, and bottleneck load without altering your live data.</>}
        how={<>Every scenario clones the working copy, applies your levers, and runs the full MRP/DRP supply engine. Column 1 is always your Baseline. When a scenario wins, click <b>Keep as a version</b> to branch it into <a href={href("versions")}>Versions &amp; branches</a>.</>} />
      <div className="content">
        <Tabs
          tabs={[
            { id: "side", label: "Side by side" },
            { id: "sweep", label: "Sweep one change" },
            { id: "risk", label: "Risk Twin (Monte Carlo)" },
          ]}
          value={view}
          onChange={setView}
        />
        {view === "sweep" ? <Sweep ds={ds} /> : view === "risk" ? <RiskTwin ds={ds} /> : <>
        {kase && <Panel title={kase.title} actions={<Badge sev="info">Example case</Badge>}>
          <p className="small muted" style={{ marginTop: 0 }}>{kase.label}</p>
          <p style={{ marginTop: 0 }}>{kase.brief}</p>
          {kase.questions.length > 0 && <ol className="small">{kase.questions.map((q) => <li key={q}>{q}</li>)}</ol>}
          <button className="btn" onClick={() => loadCase(kase)}>Load the case's scenarios</button>
        </Panel>}

        <Panel title="1-Click Executive Shock Presets" actions={<span className="faint small">Auto-built from live machines, suppliers &amp; routes for {cleanCompanyDisplayName(ds.settings.company_name)}</span>}>
          <div className="whatif-presets" data-testid="whatif-presets">
            {presets.map((p) => (
              <div key={p.id} className="whatif-preset-card">
                <div className="whatif-preset-title">{p.title}</div>
                <p className="small muted" style={{ margin: "4px 0 10px" }}>{p.summary}</p>
                <div className="row wrap" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy}
                    data-testid={`preset-run-${p.id}`}
                    onClick={() => {
                      applyPreset(p);
                      void run(p.scenarios);
                    }}
                  >
                    Load &amp; Compare
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={busy}
                    onClick={() => applyPreset(p)}
                  >
                    Load levers
                  </button>
                </div>
              </div>
            ))}
          </div>
        </Panel>

        <Panel title="Scenario Builder" actions={scen.length < MAX && <div className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
          <button className="btn sm nowrap" onClick={addScenario}>+ Add scenario</button>
          {versions.length > 0 && <>
            <select className="input select-inline" aria-label="Stored version" value={verId} onChange={(e) => setVerId(e.target.value)}>
              <option value="">Stored version…</option>
              {versions.map((v) => <option key={v.id} value={v.id}>{v.id} · {v.name}</option>)}</select>
            <button className="btn sm nowrap" disabled={!verId} onClick={addVersion}>+ Add version</button></>}
        </div>}>
          <div className="whatif-cards" aria-label="Scenarios">
            {scen.map((s, i) => (
              <div key={i} className={`panel tile whatif-card ${i === active ? "hl" : ""}`}
                role="group" aria-label={`Scenario ${s.label}`} aria-current={i === active ? "true" : undefined} onClick={() => i > 0 && setActive(i)}>
                <div className="row" style={{ gap: 6, justifyContent: "space-between" }}>
                  <input className="input" value={s.label} aria-label={`Name of scenario ${i + 1}`} style={{ flex: 1, minWidth: 120 }}
                    onChange={(e) => edit(i, (x) => ({ ...x, label: e.target.value }))} />
                  {i === 0 ? <Badge sev="info">baseline</Badge>
                    : scen.length > 2 && <button className="btn sm ghost" aria-label={`Remove ${s.label}`} onClick={(e) => { e.stopPropagation(); remove(i); }}>×</button>}
                </div>
                <div className="row" style={{ gap: 4, flexWrap: "wrap", marginTop: 8 }} aria-label={`Chips of ${s.label}`}>
                  {s.version && <span className="chip" title="read from the stored version on the server">stored version {s.version}</span>}
                  {i === 0 && !s.version && <span className="faint small">Live working data (reference)</span>}
                  {i > 0 && !s.version && s.chips.length === 0 && <span className="faint small">Click a lever below to add shocks</span>}
                  {s.chips.map((c, k) => (
                    <span key={k} className="chip on">{chipLabel(c)}
                      <button aria-label={`Remove ${chipLabel(c)} from ${s.label}`}
                        onClick={(e) => { e.stopPropagation(); edit(i, (x) => ({ ...x, chips: x.chips.filter((_, j) => j !== k) })); }}>×</button></span>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {a && active > 0 && <div className="whatif-levers">
            <div className="whatif-lever-head">
              <span>Editing levers for <b>{a.label || "this scenario"}</b></span>
              {a.chips.length > 0 && (
                <button type="button" className="btn sm ghost" onClick={() => edit(active, (x) => ({ ...x, chips: [] }))}>Clear levers</button>
              )}
            </div>
            <div className="whatif-lever-groups">
              <div className="whatif-lever-box">
                <div className="whatif-lever-title">Demand &amp; Commercial</div>
                <div className="row wrap" style={{ gap: 6 }} aria-label="Quick changes">
                  {[10, 20, -10, -20].map((p) => <button key={p} className="btn sm" onClick={() => addChip({ kind: "demand", pct: p, products: [] })}>
                    {chipLabel({ kind: "demand", pct: p, products: [] })}</button>)}
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <select className="input select-inline" aria-label="Customer" value={cust} onChange={(e) => setCust(e.target.value)}>
                    <option value="">Customer…</option>{customers.map((c) => <option key={c} value={c}>{c}</option>)}</select>
                  <input className="input" type="number" aria-label="Price change in per cent" value={custPct} style={{ width: 68 }} onChange={(e) => setCustPct(e.target.value)} />
                  <button className="btn sm" disabled={!cust || !num(custPct) || Number(custPct) === 0} onClick={() => addChip({ kind: "customer_price", customer: cust, pct: Number(custPct) })}>Price %</button>
                </div>
                {currencies.length > 0 && <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <select className="input select-inline" aria-label="Currency" value={fxCur} onChange={(e) => setFxCur(e.target.value)}>
                    <option value="">FX Currency…</option>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</select>
                  <input className="input" type="number" aria-label="Exchange rate change in per cent" value={fxPct} style={{ width: 68 }} onChange={(e) => setFxPct(e.target.value)} />
                  <button className="btn sm" disabled={!fxCur || !num(fxPct) || Number(fxPct) === 0} onClick={() => addChip({ kind: "fx", currency: fxCur, pct: Number(fxPct) })}>FX move %</button>
                </div>}
              </div>

              <div className="whatif-lever-box">
                <div className="whatif-lever-title">Suppliers &amp; Buffers</div>
                <div className="row wrap" style={{ gap: 6 }}>
                  <select className="input select-inline" aria-label="Supplier" value={sup} onChange={(e) => setSup(e.target.value)}>
                    <option value="">All / pick supplier…</option>{suppliers.map((s) => <option key={s} value={s}>{s}</option>)}</select>
                  <button className="btn sm" disabled={!sup} onClick={() => addChip({ kind: "supplier_out", supplier: sup })}>Supplier out</button>
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <input className="input" type="number" aria-label="Lead time change in days" value={lt} style={{ width: 64 }} onChange={(e) => setLt(e.target.value)} />
                  <button className="btn sm" disabled={!(Number(lt) !== 0 && Number.isFinite(Number(lt)))}
                    onClick={() => addChip({ kind: "lead_time", days: Number(lt), supplier: sup || null })}>Lead time d</button>
                  <input className="input" type="number" aria-label="Change of purchase prices in per cent" value={buyPct} style={{ width: 64 }} onChange={(e) => setBuyPct(e.target.value)} />
                  <button className="btn sm" disabled={!num(buyPct) || Number(buyPct) === 0}
                    onClick={() => addChip({ kind: "supplier_price", pct: Number(buyPct), supplier: sup || null, products: [] })}>Buy price %</button>
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <input className="input" type="number" min={0} aria-label="Safety stock in days" value={ssDays} style={{ width: 64 }} onChange={(e) => setSsDays(e.target.value)} />
                  <button className="btn sm" disabled={!(Number(ssDays) >= 0) || !num(ssDays)} onClick={() => addChip({ kind: "safety_days", days: Number(ssDays), products: [] })}>Set safety stock (days)</button>
                </div>
              </div>

              <div className="whatif-lever-box">
                <div className="whatif-lever-title">Capacity &amp; Logistics</div>
                <div className="row wrap" style={{ gap: 6 }}>
                  <select className="input select-inline" aria-label="Machine or line" value={resId} onChange={(e) => setResId(e.target.value)}>
                    <option value="">Machine / line…</option>{resources.map((r) => <option key={r} value={r}>{r}</option>)}</select>
                  <button className="btn sm" disabled={!resId} onClick={() => addChip({ kind: "add_shift", resource: resId })}>+ Add shift</button>
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <input className="input" type="number" min={1} aria-label="Days the machine is down" value={down} style={{ width: 64 }} onChange={(e) => setDown(e.target.value)} />
                  <button className="btn sm" disabled={!resId || !(Number(down) >= 1)}
                    onClick={() => addChip({ kind: "machine_down", resource: resId, days: Math.round(Number(down)), start: null })}>{resId ? `${resId} down d` : "Machine down"}</button>
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>
                  <select className="input select-inline" aria-label="Place on the routes" value={place} onChange={(e) => setPlace(e.target.value)}>
                    <option value="">Every route</option>{places.map((p) => <option key={p} value={p}>Via {p}</option>)}</select>
                  <input className="input" type="number" min={0} aria-label="Route delay in days" value={delay} style={{ width: 64 }} onChange={(e) => setDelay(e.target.value)} />
                  <button className="btn sm" disabled={!(Number(delay) > 0)} onClick={() => addChip({ kind: "lane_delay", days: Number(delay), location: place || null })}>Delay d</button>
                </div>
              </div>
            </div>
          </div>}
          <div className="row" style={{ gap: 10, marginTop: 14 }}>
            <button className="btn accent" data-testid="whatif-compare-btn" disabled={busy || dup} onClick={() => void run()}>
              {busy ? "Planning every scenario…" : "Compare side by side"}
            </button>
            {dup && <span className="small"><Badge sev="warning">Names</Badge> give every scenario its own name</span>}
          </div>
        </Panel>
        {err && <div className="banner warning" role="alert">{err}</div>}
        {keepErr && <div className="banner warning" role="alert">{keepErr}</div>}
        {res ? <SideBySide r={res} currency={cur} kept={kept} onKeep={ro ? undefined : keep}
          stored={new Set(scen.filter((s) => s.version).map((s) => s.label.trim()))} /> : !err && <Empty title="Nothing compared yet">Click a 1-Click Executive Shock Preset above, or configure custom levers and click <b>Compare side by side</b>.</Empty>}
        {res && <RiskOverTime title="Money at risk over time" periods={res.periods} cur={cur}
          rows={res.scenarios.filter((s) => s.ok).map((s) => ({ label: s.label, at_risk: s.at_risk }))} />}
        <Reading formula="Cost per service point = (scenario cost − baseline cost) ÷ (scenario on-time fill rate − baseline) × 100, shown only when both move the same way (a trade-off)."
          soWhat="Decide with the exact price of service in front of you: compare adding a shift versus holding safety stock or expediting freight." />
        </>}
      </div>
    </div>
  );
}

const VERDICT: Record<string, "ok" | "warning" | "info"> = { "better on both": "ok", "worse on both": "warning", "trade-off": "info", "same service": "info" };

function SideBySide({ r, currency, kept, onKeep, stored }: { r: WhatIfResult; currency: string; kept: Record<string, VersionMeta>; onKeep?: (label: string) => Promise<void> | void; stored: Set<string> }) {
  const [keeping, setKeeping] = useState<string | null>(null);
  const m = (v: number) => money(v, currency);
  const valid = r.scenarios.filter((s) => s.ok);
  const b = r.scenarios[0];

  type Row = [string, (s: WhatIfScenarioOut) => number, (v: number) => string, boolean];
  const rows: Row[] = [
    ["Total plan cost", (s) => s.total_cost, m, false],
    ["On-time service (OTIF)", (s) => s.service, (v) => pct(v, 1), true],
    ["Late units", (s) => s.late_units, qty, false],
    ["Sales at risk (late units × price)", (s) => s.late_revenue, m, false],
    ["Sales value (demand × price)", (s) => s.sales_value, m, true],
    ["Average inventory value", (s) => s.inventory_value_avg, m, false],
    ["Busiest machine load", (s) => s.capacity_peak, (v) => pct(v, 0), false],
    ["Planned orders", (s) => s.orders, qty, false],
    ["Exceptions (errors)", (s) => s.errors, qty, false],
  ];

  // Visual bar strip metrics
  const barMetrics: { id: string; title: string; get: (s: WhatIfScenarioOut) => number; fmt: (v: number) => string; higherBetter: boolean }[] = [
    { id: "service", title: "On-time Service", get: (s) => s.service * 100, fmt: (v) => `${v.toFixed(1)}%`, higherBetter: true },
    { id: "cost", title: "Total Plan Cost", get: (s) => s.total_cost, fmt: m, higherBetter: false },
    { id: "risk", title: "Sales at Risk", get: (s) => s.late_revenue, fmt: m, higherBetter: false },
    { id: "inv", title: "Avg Inventory", get: (s) => s.inventory_value_avg, fmt: m, higherBetter: false },
  ];

  const betterBoth = valid.slice(1).find((s) => s.verdict === "better on both");

  return (
    <div className="stack" style={{ gap: 16 }} data-testid="whatif-results">
      {valid.length > 1 && (
        <div className={`whatif-winner ${betterBoth ? "win" : ""}`}>
          <div className="whatif-winner-kicker">Comparison Summary</div>
          <div className="whatif-winner-body">
            {betterBoth ? (
              <><b>{betterBoth.label}</b> beats Baseline on both service ({pct(betterBoth.service, 1)}) and cost ({m(betterBoth.total_cost)}).</>
            ) : (
              <>
                Highest service: <b>{r.best_service || valid[0].label}</b> · Lowest cost: <b>{r.lowest_cost || valid[0].label}</b>. Inspect the visual bars and service-point trade-off below.
              </>
            )}
          </div>
        </div>
      )}

      {valid.length > 0 && (
        <div className="whatif-bars" data-testid="whatif-visual-bars">
          {barMetrics.map((metric) => {
            const vals = valid.map((s) => Math.max(0, metric.get(s)));
            const maxVal = Math.max(1e-6, ...vals, metric.id === "service" ? 100 : 0);
            const bestVal = metric.higherBetter ? Math.max(...vals) : Math.min(...vals);
            return (
              <div key={metric.id} className="whatif-bar-card">
                <div className="whatif-bar-title">{metric.title}</div>
                <div className="stack" style={{ gap: 8 }}>
                  {valid.map((s, idx) => {
                    const v = Math.max(0, metric.get(s));
                    const w = Math.max(4, Math.min(100, (v / maxVal) * 100));
                    const isBest = Math.abs(v - bestVal) < 1e-6 && valid.length > 1;
                    return (
                      <div key={s.label} className="whatif-bar-row">
                        <div className="whatif-bar-meta">
                          <span className="whatif-bar-name" title={s.label}>{s.label}{idx === 0 ? " (Base)" : ""}</span>
                          <span className={`whatif-bar-val ${isBest ? "best" : ""}`}>{metric.fmt(v)}</span>
                        </div>
                        <div className="whatif-bar-track">
                          <div
                            className={`whatif-bar-fill ${idx === 0 ? "base" : isBest ? "best" : ""}`}
                            style={{ width: `${w}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Panel flush title="Detailed Metric Matrix">
        <div className="table-wrap">
          <table className="t" aria-label="What-if comparison">
            <thead><tr><th />{r.scenarios.map((s, i) => <th key={s.label} className="num">{s.label}
              {i === 0 && <div className="faint small">baseline</div>}
              {s.label === r.best_service && <div><Badge sev="ok">best service</Badge></div>}
              {s.label === r.lowest_cost && <div><Badge sev="info">lowest cost</Badge></div>}</th>)}</tr></thead>
            <tbody>
              <tr><td>Changes</td>{r.scenarios.map((s, i) => <td key={s.label} className="num small">
                {i === 0 ? <span className="faint">as today</span> : s.levers.map((l) => l.what).join(" · ") || <span className="faint">none</span>}</td>)}</tr>
              {rows.map(([label, get, fmt, higherBetter]) => (
                <tr key={label}><td>{label}</td>{r.scenarios.map((s, i) => {
                  if (!s.ok) return <td key={s.label} className="num faint">—</td>;
                  const v = get(s), d = v - get(b);
                  const tone = i === 0 || !b.ok || Math.abs(d) < 1e-9 ? undefined : (d > 0) === higherBetter ? "ok" : "warning";
                  return <td key={s.label} className="num">{fmt(v)}
                    {tone && <div><Badge sev={tone}>{label.startsWith("On-time") ? `${sign(d * 100, (x) => x.toFixed(1))} pts` : sign(d, fmt)}</Badge></div>}</td>;
                })}</tr>
              ))}
              <tr><td>Cost per point of service</td>{r.scenarios.map((s, i) => <td key={s.label} className="num">
                {i === 0 ? <span className="faint">—</span> : s.cost_per_service_point != null
                  ? (s.cost_delta ?? 0) < 0 ? `saves ${m(Math.abs(s.cost_per_service_point))} per pt given up` : `${m(s.cost_per_service_point)} per pt gained`
                  : <span className="faint">{s.ok ? "no trade-off" : "—"}</span>}</td>)}</tr>
              <tr><td>Verdict</td>{r.scenarios.map((s, i) => <td key={s.label} className="num">
                {i === 0 ? <span className="faint">—</span> : s.verdict ? <Badge sev={VERDICT[s.verdict]}>{s.verdict}</Badge> : <Badge sev="error">not planned</Badge>}
                {s.note && <div className="small faint" style={{ whiteSpace: "normal", maxWidth: 260, marginLeft: "auto" }}>{s.note}</div>}</td>)}</tr>
              {onKeep && <tr><td>Keep as version</td>{r.scenarios.map((s, i) => <td key={s.label} className="num">
                {i === 0 || !s.ok ? <span className="faint">—</span>
                  : stored.has(s.label) ? <span className="small faint">stored version: open in <a href={href("versions")}>Versions</a></span>
                  : kept[s.label] ? <span className="small">Kept as <b>{kept[s.label].id}</b> · <a href={href("versions")}>open in Versions</a></span>
                  : <button className="btn sm" disabled={keeping !== null} aria-label={`Keep ${s.label} as a version`}
                      onClick={async () => { setKeeping(s.label); try { await onKeep(s.label); } finally { setKeeping(null); } }}>
                      {keeping === s.label ? "Keeping…" : "Keep as version"}</button>}</td>)}</tr>}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

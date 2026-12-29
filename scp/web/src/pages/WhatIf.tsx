// What-if: up to three changes next to today's plan. Every scenario is planned again on a copy; the company's data stay.
import { useEffect, useMemo, useRef, useState } from "react";
import { useDraft } from "../lib/draft";
import { chipLabel } from "../../../../server/engine/changeLabel";
import { api } from "../api/client";
import type { CaseInfo, Dataset, VersionMeta, WhatIfChip, WhatIfResult, WhatIfScenarioOut } from "../api/types";
import { Badge, CardTable, Empty, Panel, Reading, StageHeader, TabPanel, Tabs } from "../components/ui";
import { money, pct, qty } from "../lib/format";
import { namesOf, useNames } from "../lib/names";
import { go, href, useRoute } from "../lib/router";
import { useEngineQuery } from "../lib/useEngineQuery";
import { store, useReadOnly, useStore } from "../state/store";
import { RiskOverTime, Sweep } from "./WhatIfSweep";
import { RiskTwin } from "./RiskTwin";

interface Scenario { label: string; chips: WhatIfChip[]; version?: string | null }
interface Start { id: string; title: string; summary: string; scenarios: Scenario[] }

const MAX = 4, TODAY = "Today's plan";

/** Questions worth asking of this company first: its busiest machine, the supplier most of its money goes to. */
function starts(ds: Dataset, load: (resource: string) => number): Start[] {
  const names = namesOf(ds), today = { label: TODAY, chips: [] };
  const machine = [...(ds.resources ?? [])].sort((a, b) => load(b.id) - load(a.id))[0]?.id;
  const spend = new Map<string, number>();
  for (const s of ds.purchasing_sources ?? []) {
    const each = (s.price ?? 0) * (ds.settings.fx_rates?.[s.currency ?? ""] ?? 1);
    spend.set(s.supplier, (spend.get(s.supplier) ?? 0) + each * Math.max(1, (ds.demand ?? []).filter((d) => d.product === s.product).reduce((a, d) => a + d.qty, 0)));
  }
  const supplier = [...spend].sort((a, b) => b[1] - a[1])[0]?.[0];
  const more = (n: number): Scenario => ({ label: `${n}% more demand`, chips: [{ kind: "demand", pct: n, products: [] }] });
  const out: Start[] = [{
    id: "demand-surge", title: "What if we sell 20% more?",
    summary: machine ? `And would another shift on ${names.res(machine)}, the busiest machine, help?` : "And 40% more?",
    scenarios: machine ? [today, more(20), { label: "20% more and a shift", chips: [...more(20).chips, { kind: "add_shift", resource: machine }] }] : [today, more(20), more(40)],
  }];
  if (supplier) out.push({
    id: "supply-shock", title: `What if ${names.loc(supplier)} lets us down?`, summary: "Two weeks slower, or nothing at all.",
    scenarios: [today, { label: "Two weeks slower", chips: [{ kind: "lead_time", days: 14, supplier }] }, { label: "No deliveries", chips: [{ kind: "supplier_out", supplier }] }],
  });
  out.push({
    id: "cost-transit", title: "What if moving or buying gets harder?", summary: "Transport a week slower, or purchase prices 10% higher.",
    scenarios: [today, ...(ds.lanes?.length ? [{ label: "Transport a week slower", chips: [{ kind: "lane_delay", days: 7, location: null }] as WhatIfChip[] }] : []),
      { label: "Buying 10% dearer", chips: [{ kind: "supplier_price", pct: 10, supplier: null, products: [] }] }],
  });
  return out;
}

const sign = (v: number, f: (x: number) => string) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${f(Math.abs(v))}`;

export function WhatIf() {
  const ds = useStore((s) => s.dataset)!;
  const cur = ds.settings.currency;
  const names = useNames();
  const plan = useStore((s) => s.runs.plan.data);
  const presets = useMemo(() => starts(ds, (id) => Math.max(0, ...(plan?.resources.find((r) => r.resource === id)?.buckets.map((b) => b.utilization) ?? []))), [ds, plan]);
  const [scen, setScen] = useDraft<Scenario[]>("whatif.scenarios", [{ label: TODAY, chips: [] }, { label: "Scenario 1", chips: [] }]);
  const [active, setActive] = useDraft("whatif.active", 1);
  const pendingScenRef = useRef<Scenario[] | null>(null);
  const compareQuery = useEngineQuery(
    () => {
      const target = pendingScenRef.current ?? scen;
      return api.whatif(ds, target.map((s) => ({ label: s.label.trim(), chips: s.chips, version: s.version ?? null })));
    },
    [ds],
  );
  const res = compareQuery.data;
  const err = compareQuery.error;
  const busy = compareQuery.loading;
  const sub = useRoute()[1];
  const view = sub === "sweep" || sub === "risk" ? sub : "side";
  // stored versions of this company, each can be a column (read on the server, chips go on top)
  const [versions, setVersions] = useState<VersionMeta[]>([]);
  useEffect(() => {
    let live = true;
    api.versions().then(
      (v) => { if (live) setVersions(v.filter((x) => x.status !== "discarded")); },
      () => { if (live) setVersions([]); },
    );
    return () => { live = false; };
  }, []);
  // a scenario kept as a stored version (its chips written into a branch of the working copy's version)
  const ro = useReadOnly();
  const [kept, setKept] = useState<Record<string, VersionMeta>>({});
  const [keepErr, setKeepErr] = useState<string | null>(null);
  const keepBusyRef = useRef(false);
  const keep = async (label: string) => {
    if (keepBusyRef.current) return;
    const s = scen.find((x) => x.label.trim() === label);
    if (!s) return;
    keepBusyRef.current = true;
    setKeepErr(null);
    let before: ReturnType<typeof store.captureWorking> | null = null;
    try {
      before = store.captureWorking();
      const out = await api.keepWhatIf(before.dataset, label, s.chips, before.version?.id ?? null);
      if (!store.currentContext(before)) return;
      if (out.base) store.saved(out.base, before);       // the working copy is that base now
      setKept((k) => ({ ...k, [label]: out.version }));
    } catch (e) {
      if (!before || store.currentContext(before)) setKeepErr(e instanceof Error ? e.message : String(e));
    } finally {
      keepBusyRef.current = false;
    }
  };

  // an example case (roadmap H) brings its own scenarios: offered when its data is the one open
  const [cases, setCases] = useState<CaseInfo[]>([]);
  useEffect(() => {
    let live = true;
    api.cases().then(
      (c) => { if (live) setCases(c); },
      () => { if (live) setCases([]); },
    );
    return () => { live = false; };
  }, []);
  const kase = cases.find((c) => c.company_name === ds.settings.company_name);
  const loadCase = (c: CaseInfo) => {
    setScen(c.scenarios.map((x) => ({ label: x.label, chips: [...(x.chips ?? [])] })));
    setActive(Math.min(1, c.scenarios.length - 1));
    compareQuery.clear();
  };

  const applyPreset = (pack: Start) => {
    setScen(pack.scenarios.map((s) => ({ label: s.label, chips: [...s.chips] })));
    setActive(1);
    compareQuery.clear();
  };

  const edit = (i: number, f: (s: Scenario) => Scenario) => { setScen(scen.map((s, j) => (j === i ? f(s) : s))); compareQuery.clear(); setKept({}); };
  const addScenario = () => {
    if (scen.length >= MAX) return;
    const n = scen.length;
    setScen([...scen, { label: `Scenario ${n}`, chips: [] }]);
    setActive(n);
    compareQuery.clear();
  };
  const addVersion = (id: string) => {
    const v = versions.find((x) => x.id === id);
    if (!v || scen.length >= MAX) return;
    const taken = new Set(scen.map((s) => s.label.trim()));
    let label = v.name.slice(0, 60) || v.id;
    if (taken.has(label)) label = `${v.name.slice(0, 50)} (${v.id})`;
    setScen([...scen, { label, chips: [], version: v.id }]);
    setActive(scen.length);
    compareQuery.clear();
  };
  const remove = (i: number) => {
    setScen(scen.filter((_, j) => j !== i));
    setActive(Math.max(1, Math.min(active, scen.length - 2)));
    compareQuery.clear();
  };
  const labels = scen.map((s) => s.label.trim());
  const dup = new Set(labels).size !== labels.length || labels.some((n) => !n);

  const run = (overrideScen?: Scenario[]) => {
    pendingScenRef.current = overrideScen ?? scen;
    void compareQuery.run();
  };

  return (
    <div>
      <StageHeader title="What-if scenarios" kicker={<>Compare up to three changes with today's plan. Your data stays as it is.</>}
        how={<>Every scenario is a copy of your data with the changes made, planned again in full. To go on with one, keep it as a version and open it under <a href={href("versions")}>Versions</a>.</>} />
      <div className="content">
        <Tabs
          idPrefix="whatif"
          label="What-if views"
          tabs={[
            { id: "side", label: "Side by side" },
            { id: "sweep", label: "Sweep one change" },
            { id: "risk", label: "Risk test" },
          ]}
          value={view}
          onChange={(v) => go("whatif", v === "side" ? null : v)}
        />
        <TabPanel idPrefix="whatif" tab={view}>
        {view === "sweep" ? <Sweep ds={ds} /> : view === "risk" ? <RiskTwin ds={ds} /> : <>
        {kase && <Panel title={kase.title} actions={<Badge sev="info">Example case</Badge>}>
          <p className="small muted" style={{ marginTop: 0 }}>{kase.label}</p>
          <p style={{ marginTop: 0 }}>{kase.brief}</p>
          {kase.questions.length > 0 && <ol className="small">{kase.questions.map((q) => <li key={q}>{q}</li>)}</ol>}
          <button className="btn" onClick={() => loadCase(kase)}>Fill in these scenarios</button>
        </Panel>}

        <Panel title="Start with a question">
          <div className="whatif-presets" data-testid="whatif-presets">
            {presets.map((p) => (
              <div key={p.id} className="whatif-preset-card">
                <div><div className="whatif-preset-title">{p.title}</div><p className="small muted" style={{ margin: "4px 0 10px" }}>{p.summary}</p></div>
                <button type="button" className="btn sm" style={{ alignSelf: "flex-start" }} disabled={busy} data-testid={`preset-run-${p.id}`} aria-label={`Compare: ${p.title}`}
                  onClick={() => { applyPreset(p); void run(p.scenarios); }}>Compare</button>
              </div>))}
          </div>
        </Panel>

        <Panel title="Or make your own" actions={scen.length < MAX && <div className="row wrap" style={{ gap: 6 }}>
          <button className="btn sm nowrap" onClick={addScenario}>Add a scenario</button>
          {versions.length > 0 && <select className="input select-inline" aria-label="Add a kept version" value="" onChange={(e) => addVersion(e.target.value)}>
            <option value="">Add a kept version…</option>{versions.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>}
        </div>}>
          <div className="whatif-cards" role="group" aria-label="Scenarios">
            {scen.map((s, i) => (
              <div key={i} className={`panel tile whatif-card ${i === active ? "hl" : ""}`} role="group" aria-label={s.label} aria-current={i === active ? "true" : undefined}
                onClick={() => i > 0 && setActive(i)}>
                <div className="row" style={{ gap: 6 }}>
                  <input className="input" value={s.label} aria-label={`Name of scenario ${i + 1}`} style={{ flex: 1, minWidth: 0 }} onFocus={() => i > 0 && setActive(i)}
                    onChange={(e) => edit(i, (x) => ({ ...x, label: e.target.value }))} />
                  {i > 0 && scen.length > 2 && <button className="btn sm ghost" aria-label={`Remove ${s.label}`} onClick={(e) => { e.stopPropagation(); remove(i); }}>×</button>}
                </div>
                <div className="row wrap" style={{ gap: 4, marginTop: 8 }}>
                  {s.version && <span className="chip">A kept version</span>}
                  {i === 0 && !s.version && <span className="faint small">The company as it is now</span>}
                  {i > 0 && !s.version && !s.chips.length && <span className="faint small">No change yet</span>}
                  {s.chips.map((c, k) => { const what = chipLabel(c, names.any); return <span key={k} className="chip on">{what}
                    <button aria-label={`Remove ${what} from ${s.label}`} onClick={(e) => { e.stopPropagation(); edit(i, (x) => ({ ...x, chips: x.chips.filter((_, j) => j !== k) })); }}>×</button></span>; })}
                </div>
              </div>))}
          </div>
          {scen[active] && active > 0 && <AddChange ds={ds} to={scen[active].label} onAdd={(c) => edit(active, (s) => ({ ...s, chips: [...s.chips, c] }))} />}
          <div className="row wrap" style={{ gap: 10, marginTop: 14 }}>
            <button className="btn accent" data-testid="whatif-compare-btn" disabled={busy || dup} onClick={() => void run()}>{busy ? "Planning every scenario…" : "Compare"}</button>
            {dup && <span className="small"><Badge sev="warning">Names</Badge> Give every scenario its own name.</span>}
          </div>
        </Panel>
        {err && <div className="banner warning" role="alert">{names.text(err)}</div>}
        {keepErr && <div className="banner warning" role="alert">{keepErr}</div>}
        {res ? <SideBySide r={res} currency={cur} kept={kept} onKeep={ro ? undefined : keep}
          stored={new Set(scen.filter((s) => s.version).map((s) => s.label.trim()))} /> : !err && <Empty title="Nothing compared yet">Pick a question above, or add a change and press Compare.</Empty>}
        {res && <RiskOverTime title="Sales at risk, week by week" periods={res.periods} cur={cur}
          rows={res.scenarios.filter((s) => s.ok).map((s) => ({ label: s.label, at_risk: s.at_risk }))} />}
        {res && <Reading formula="Cost of one more point of service = extra plan cost ÷ points of on-time service gained. Shown only when a scenario costs more and delivers more, or saves money and delivers less."
          soWhat="Compare that price with what a late order costs you." />}
        </>}
        </TabPanel>
      </div>
    </div>
  );
}

type Kind = WhatIfChip["kind"];
const CHANGES: { kind: Kind; label: string; unit?: "%" | "days"; start?: string; who?: "supplier" | "resource" | "customer" | "place" | "currency"; any?: string; product?: boolean }[] = [
  { kind: "demand", label: "Demand goes up or down", unit: "%", start: "10", product: true },
  { kind: "customer_price", label: "Another price for a customer", unit: "%", start: "5", who: "customer" },
  { kind: "supplier_out", label: "A supplier can't deliver", who: "supplier" },
  { kind: "lead_time", label: "Suppliers slower or faster", unit: "days", start: "7", who: "supplier", any: "Every supplier" },
  { kind: "supplier_price", label: "Purchase prices change", unit: "%", start: "10", who: "supplier", any: "Every supplier", product: true },
  { kind: "safety_days", label: "Safety stock for a number of days", unit: "days", start: "10", product: true },
  { kind: "add_shift", label: "One more shift", who: "resource" },
  { kind: "machine_down", label: "A machine stops from today", unit: "days", start: "7", who: "resource" },
  { kind: "lane_delay", label: "Transport slower", unit: "days", start: "7", who: "place", any: "Every route" },
  { kind: "fx", label: "A currency gets dearer or cheaper", unit: "%", start: "10", who: "currency" },
];
const WHO = { supplier: "Supplier", resource: "Machine", customer: "Customer", place: "Routes through", currency: "Currency" };

/** One change at a time: what, for whom, how much. */
function AddChange({ ds, to, onAdd }: { ds: Dataset; to: string; onAdd: (c: WhatIfChip) => void }) {
  const names = useNames();
  const [kind, setKind] = useState<Kind>("demand"), [who, setWho] = useState(""), [n, setN] = useState("10"), [product, setProduct] = useState("");
  const targets = useMemo(() => {
    const own = new Set((ds.locations ?? []).map((l) => l.id)), by = (ids: string[], name: (id: string) => string) => [...new Set(ids)].map((id) => ({ id, name: name(id) })).sort((a, b) => a.name.localeCompare(b.name));
    return {
      supplier: by((ds.purchasing_sources ?? []).map((s) => s.supplier), names.loc), resource: by((ds.resources ?? []).map((r) => r.id), names.res),
      customer: by((ds.locations ?? []).filter((l) => l.type === "customer").map((l) => l.id), names.loc),
      place: by((ds.lanes ?? []).flatMap((l) => [l.origin, l.destination]).filter((id) => own.has(id)), names.loc), currency: by(Object.keys(ds.settings.fx_rates ?? {}), (x) => x),
    };
  }, [ds, names]);
  const products = useMemo(() => (ds.products ?? []).map((p) => ({ id: p.id, name: p.name || p.id })).sort((a, b) => a.name.localeCompare(b.name)), [ds]);
  const shown = CHANGES.filter((c) => !c.who || targets[c.who].length > 0), c = shown.find((x) => x.kind === kind) ?? shown[0]!;
  const v = Number(n), number = !c.unit || (n.trim() !== "" && Number.isFinite(v) && (c.kind === "safety_days" ? v >= 0 : c.kind === "machine_down" || c.kind === "lane_delay" ? v > 0 : v !== 0));
  const ready = number && (!c.who || !!c.any || !!who);
  const add = () => {
    const ids = product ? [product] : [], days = c.kind === "machine_down" ? Math.round(v) : v;
    const chip: Record<Kind, WhatIfChip> = {
      demand: { kind: "demand", pct: v, products: ids }, customer_price: { kind: "customer_price", customer: who, pct: v }, supplier_out: { kind: "supplier_out", supplier: who },
      lead_time: { kind: "lead_time", days, supplier: who || null }, supplier_price: { kind: "supplier_price", pct: v, supplier: who || null, products: ids },
      safety_days: { kind: "safety_days", days, products: ids }, add_shift: { kind: "add_shift", resource: who }, machine_down: { kind: "machine_down", resource: who, days, start: null },
      lane_delay: { kind: "lane_delay", days, location: who || null }, fx: { kind: "fx", currency: who, pct: v },
    };
    onAdd(chip[c.kind]);
  };
  return (
    <form className="whatif-levers row wrap" style={{ gap: 10, alignItems: "flex-end" }} aria-label={`Add a change to ${to}`} onSubmit={(e) => { e.preventDefault(); if (ready) add(); }}>
      <label className="field"><span className="label">Change “{to}”</span>
        <select className="input" aria-label="What changes" value={c.kind} onChange={(e) => { const k = CHANGES.find((x) => x.kind === e.target.value)!; setKind(k.kind); setWho(""); setProduct(""); setN(k.start ?? ""); }}>
          {shown.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}</select></label>
      {c.who && <label className="field"><span className="label">{WHO[c.who]}</span>
        <select className="input" aria-label={WHO[c.who]} value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">{c.any ?? "Choose…"}</option>{targets[c.who].map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
      {c.product && <label className="field"><span className="label">Product</span>
        <select className="input" aria-label="Product" style={{ maxWidth: 240 }} value={product} onChange={(e) => setProduct(e.target.value)}>
          <option value="">Every product</option>{products.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
      {c.unit && <label className="field"><span className="label">{c.unit === "%" ? "Per cent" : "Days"}</span>
        <input className="input num" type="number" step="any" aria-label={c.unit === "%" ? "Per cent" : "Days"} value={n} style={{ width: 90 }} onChange={(e) => setN(e.target.value)} /></label>}
      <button className="btn" type="submit" disabled={!ready}>Add change</button>
    </form>
  );
}

const VERDICT: Record<string, ["ok" | "warning" | "info", string]> = {
  "better on both": ["ok", "Cheaper and more on time"], "worse on both": ["warning", "Dearer and more late"], "trade-off": ["info", "One for the other"], "same service": ["info", "Costs more, just as on time"],
  "cheaper, same service": ["ok", "Cheaper, just as on time"], same: ["info", "No difference"],
};

function SideBySide({ r, currency, kept, onKeep, stored }: { r: WhatIfResult; currency: string; kept: Record<string, VersionMeta>; onKeep?: (label: string) => Promise<void> | void; stored: Set<string> }) {
  const [keeping, setKeeping] = useState<string | null>(null);
  const m = (v: number) => money(v, currency), points = (v: number) => `${v.toFixed(1)} points`;
  const today = r.scenarios[0]!, others = r.scenarios.slice(1), valid = r.scenarios.filter((s) => s.ok);
  const measures: { label: string; get: (s: WhatIfScenarioOut) => number; show: (v: number) => string; more?: boolean; change?: (d: number) => string }[] = [
    { label: "On-time service", get: (s) => s.service, show: (v) => pct(v, 1), more: true, change: (d) => points(d * 100) },
    { label: "Plan cost", get: (s) => s.total_cost, show: m },
    { label: "Sales at risk", get: (s) => s.late_revenue, show: m },
    { label: "Average stock", get: (s) => s.inventory_value_avg, show: m },
    { label: "Late units", get: (s) => s.late_units, show: qty },
    { label: "Sales delivered on time", get: (s) => s.sales_value, show: m, more: true },
    { label: "Busiest machine, busiest week", get: (s) => s.capacity_peak, show: (v) => pct(v, 0), change: (d) => points(d * 100) },
  ];
  return (
    <div className="stack" style={{ gap: 16 }} data-testid="whatif-results">
      <div className="whatif-bars" data-testid="whatif-visual-bars">
        {measures.slice(0, 4).map((x) => {
          const max = Math.max(1e-9, ...valid.map(x.get));
          return <div key={x.label} className="whatif-bar-card"><div className="whatif-bar-title">{x.label}</div>
            <div className="stack" style={{ gap: 8 }}>{valid.map((s, i) => <div key={s.label} className="whatif-bar-row">
              <div className="whatif-bar-meta"><span className="whatif-bar-name" title={s.label}>{s.label}</span><span className="whatif-bar-val">{x.show(x.get(s))}</span></div>
              <div className="whatif-bar-track"><div className={`whatif-bar-fill ${i === 0 ? "base" : ""}`} style={{ width: `${(Math.max(0, x.get(s)) / max) * 100}%` }} /></div></div>)}</div></div>;
        })}
      </div>
      <div className="whatif-outcomes">{others.map((s) => {
        const [sev, says] = VERDICT[s.verdict ?? ""] ?? ["error", "Could not be planned"], each = s.cost_per_service_point;
        return (
          <Panel key={s.label} title={s.label} actions={<Badge sev={s.ok ? sev : "error"}>{s.ok ? says : "Could not be planned"}</Badge>}>
            <p className="small muted" style={{ marginTop: 0 }}>{s.levers.map((l) => l.what).join(" · ") || "No change"}</p>
            {s.ok && <CardTable label={`${s.label} against today`}>
              <thead><tr><th /><th className="num">Today</th><th className="num">Then</th><th className="num">Change</th></tr></thead>
              <tbody>{measures.map((x) => { const d = x.get(s) - x.get(today), same = !today.ok || Math.abs(d) < 1e-9; return <tr key={x.label}><td>{x.label}</td>
                <td className="num">{today.ok ? x.show(x.get(today)) : "—"}</td><td className="num">{x.show(x.get(s))}</td>
                <td className={`num ${same ? "faint" : (d > 0) === !!x.more ? "pos" : "neg"}`}>{same ? "—" : sign(d, x.change ?? x.show)}</td></tr>; })}</tbody>
            </CardTable>}
            {each != null && <p className="small">{(s.service_delta ?? 0) < 0 ? <>Saves {m(Math.abs(each))} for each point of service given up.</> : <>Each point of service gained costs {m(each)}.</>}</p>}
            {s.note && <p className="small muted">{s.note}</p>}
            {onKeep && s.ok && (stored.has(s.label) ? <p className="small faint" style={{ margin: 0 }}>Already kept: <a href={href("versions")}>open Versions</a></p>
              : kept[s.label] ? <p className="small" style={{ margin: 0 }}>Kept. <a href={href("versions")}>Open Versions</a></p>
              : <button className="btn sm" disabled={keeping !== null} aria-label={`Keep as a version: ${s.label}`}
                  onClick={async () => { setKeeping(s.label); try { await onKeep(s.label); } finally { setKeeping(null); } }}>{keeping === s.label ? "Keeping…" : "Keep as a version"}</button>)}
          </Panel>);
      })}</div>
    </div>
  );
}

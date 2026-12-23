import { useMemo, useState } from "react";
import type { Dataset, NetEdge, NetLocation, NetworkView, PlanResult } from "../api/types";
import { Badge, Empty, Panel, StageHeader, cols, useTooltip } from "../components/ui";
import { TYPE_LABEL, plural, qty } from "../lib/format";
import { useNames } from "../lib/names";
import { go, href } from "../lib/router";
import { useStore, NO_ISSUES } from "../state/store";

const TYPE_COLOR: Record<string, string> = {
  supplier: "var(--series-2)", plant: "var(--series-1)", dc: "var(--series-3)", warehouse: "var(--series-3)",
  store: "var(--series-7)", customer: "var(--series-4)",
};
const TYPE_GLYPH: Record<string, string> = { supplier: "S", plant: "P", dc: "D", warehouse: "W", store: "R", customer: "C" };
const NODE_W = 220;
const NODE_H = 52;
const ROW = 68;

interface Placed { loc: NetLocation; x: number; y: number; colIdx: number }

/** Column layout with compacted non-empty echelons and two barycenter sweeps to reduce edge crossings. */
function layout(net: NetworkView): { placed: Map<string, Placed>; width: number; height: number; colLabels: { x: number; label: string }[] } {
  const rawCols = Math.max(0, ...net.locations.map((l) => l.layer)) + 1;
  const rawByCol: NetLocation[][] = Array.from({ length: rawCols }, () => []);
  const order = ["supplier", "plant", "warehouse", "dc", "store", "customer"];
  net.locations.forEach((l) => rawByCol[l.layer].push(l));

  // Compact out empty echelon columns so there is never an awkward blank column gap
  const byCol = rawByCol.filter((c) => c.length > 0);
  const cols = byCol.length;

  byCol.forEach((c) => c.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.region.localeCompare(b.region) || a.id.localeCompare(b.id)));
  const pos = new Map<string, number>();
  const assign = () => byCol.forEach((c) => c.forEach((l, i) => pos.set(l.id, i)));
  assign();
  const nbrs = new Map<string, string[]>();
  for (const e of net.edges) {
    nbrs.set(e.origin, [...(nbrs.get(e.origin) ?? []), e.destination]);
    nbrs.set(e.destination, [...(nbrs.get(e.destination) ?? []), e.origin]);
  }
  for (let sweep = 0; sweep < 4; sweep++) {
    const cs = sweep % 2 === 0 ? byCol.map((_, i) => i) : byCol.map((_, i) => cols - 1 - i);
    for (const ci of cs) {
      const bc = (l: NetLocation) => {
        const ns = (nbrs.get(l.id) ?? []).filter((n) => pos.has(n));
        return ns.length ? ns.reduce((s, n) => s + pos.get(n)!, 0) / ns.length : pos.get(l.id)!;
      };
      byCol[ci].sort((a, b) => bc(a) - bc(b));
      assign();
    }
  }
  const maxRows = Math.max(1, ...byCol.map((c) => c.length));
  const colGap = cols > 1 ? Math.max(280, (1160 - NODE_W) / (cols - 1)) : 280;
  const width = Math.max(400, (cols - 1) * colGap + NODE_W + 48);
  const height = maxRows * ROW + 64;
  const placed = new Map<string, Placed>();
  const colLabels: { x: number; label: string }[] = [];
  byCol.forEach((c, ci) => {
    const x = 24 + ci * colGap;
    colLabels.push({ x, label: colName(c.map((l) => l.type)) });
    const offset = ((maxRows - c.length) * ROW) / 2;
    c.forEach((loc, i) => placed.set(loc.id, { loc, x, y: 44 + offset + i * ROW, colIdx: ci }));
  });
  return { placed, width, height, colLabels };
}

function bomClosure(ds: Dataset, roots: string[]): Set<string> {
  const out = new Set(roots);
  const stack = [...roots];
  while (stack.length) {
    const p = stack.pop()!;
    for (const ps of ds.production_sources ?? [])
      if (ps.product === p)
        for (const c of ps.components ?? []) if (!out.has(c.product)) { out.add(c.product); stack.push(c.product); }
  }
  return out;
}

function health(ds: Dataset, issues: { object_type: string; object_id: string; severity: string }[],
  plan: PlanResult | null): Map<string, { errors: number; warnings: number }> {
  const out = new Map<string, { errors: number; warnings: number }>();
  const bump = (loc: string, sev: string) => {
    const h = out.get(loc) ?? { errors: 0, warnings: 0 };
    if (sev === "error") h.errors++;
    else if (sev === "warning") h.warnings++;
    out.set(loc, h);
  };
  const locOfObject = (t: string, id: string): string | null => {
    if (t === "location") return id;
    if (t === "location_product") return id.split("/")[0];
    if (t === "resource") return ds.resources?.find((r) => r.id === id)?.location ?? null;
    if (t === "production_source") return ds.production_sources?.find((r) => r.id === id)?.location ?? null;
    if (t === "purchasing_source") return ds.purchasing_sources?.find((r) => r.id === id)?.location ?? null;
    if (t === "lane") return ds.lanes?.find((r) => r.id === id)?.destination ?? null;
    if (t === "network") return id;
    return null;
  };
  for (const i of issues) {
    const l = locOfObject(i.object_type, i.object_id);
    if (l) bump(l, i.severity);
  }
  for (const e of plan?.exceptions ?? []) {
    const l = e.location ?? (e.resource ? ds.resources?.find((r) => r.id === e.resource)?.location : null);
    if (l) bump(l, e.severity);
  }
  return out;
}

function computeBlastRadius(edges: NetEdge[], root: string): { upstream: Set<string>; downstream: Set<string> } {
  const upstream = new Set<string>([root]);
  const downstream = new Set<string>([root]);
  const upStack = [root];
  while (upStack.length) {
    const cur = upStack.pop()!;
    for (const e of edges) {
      if (e.destination === cur && !upstream.has(e.origin)) {
        upstream.add(e.origin);
        upStack.push(e.origin);
      }
    }
  }
  const downStack = [root];
  while (downStack.length) {
    const cur = downStack.pop()!;
    for (const e of edges) {
      if (e.origin === cur && !downstream.has(e.destination)) {
        downstream.add(e.destination);
        downStack.push(e.destination);
      }
    }
  }
  return { upstream, downstream };
}

export function Network({ route }: { route: string[] }) {
  const nm = useNames();
  const ds = useStore((s) => s.dataset);
  const net = useStore((s) => s.network);
  const issues = useStore((s) => s.validation?.issues ?? NO_ISSUES);
  const plan = useStore((s) => s.runs.plan.data);
  const [product, setProduct] = useState("");
  const [withBom, setWithBom] = useState(true);
  const [geo, setGeo] = useState(false);
  const [animateFlows, setAnimateFlows] = useState(true);
  const [blastMode, setBlastMode] = useState(true);
  const [zoom, setZoom] = useState(1);
  const tip = useTooltip();
  const selected = route[1];

  const lay = useMemo(() => (net ? layout(net) : null), [net]);
  const focus = useMemo(() => (ds && product ? (withBom ? bomClosure(ds, [product]) : new Set([product])) : null),
    [ds, product, withBom]);
  const hp = useMemo(() => (net && ds ? health(ds, issues, plan) : new Map()), [net, ds, issues, plan]);

  // Planned flow volume per edge (origin -> destination)
  const edgeVolume = useMemo(() => {
    const m = new Map<string, number>();
    if (!plan?.ok) return m;
    for (const o of plan.orders ?? []) {
      const from = o.origin;
      const to = o.location;
      if (from && to && from !== to) {
        const k = `${from}|${to}`;
        m.set(k, (m.get(k) ?? 0) + (o.qty ?? 0));
      }
    }
    return m;
  }, [plan]);
  const maxEdgeVol = useMemo(() => Math.max(1, ...edgeVolume.values()), [edgeVolume]);

  // Peak machine utilization per plant location
  const peakUtilByLoc = useMemo(() => {
    const m = new Map<string, number>();
    if (!plan?.ok) return m;
    for (const r of plan.resources ?? []) {
      const pk = Math.max(0, ...(r.buckets ?? []).map((b) => b.utilization ?? 0));
      m.set(r.location, Math.max(m.get(r.location) ?? 0, pk));
    }
    return m;
  }, [plan]);

  // Upstream + downstream blast radius when a node is selected
  const blast = useMemo(
    () => (net && selected && blastMode ? computeBlastRadius(net.edges, selected) : null),
    [net, selected, blastMode],
  );

  if (!ds) return null;
  if (!net || !lay) return <Empty title="Building the network…" />;
  if (!net.locations.length) {
    return <Empty title="No places yet"><p>Start by adding your plants, warehouses, suppliers and customers.</p>
      <a className="btn primary" href={href("setup", "network")}>Set up places and routes</a></Empty>;
  }

  const active = (l: NetLocation) => {
    const prodOk = !focus || l.products.some((p) => focus.has(p));
    if (!prodOk) return false;
    if (blast) return blast.upstream.has(l.id) || blast.downstream.has(l.id);
    return true;
  };
  const edgeActive = (e: NetEdge) => {
    const a = lay.placed.get(e.origin)?.loc;
    const b = lay.placed.get(e.destination)?.loc;
    if (!a || !b) return false;
    if (focus) {
      const prodA = a.products.some((p) => focus.has(p));
      const prodB = b.products.some((p) => focus.has(p));
      if (!prodA || !prodB) return false;
      if (e.products && !e.products.some((p) => focus.has(p))) return false;
    }
    if (blast) {
      const upLink = blast.upstream.has(e.origin) && blast.upstream.has(e.destination);
      const downLink = blast.downstream.has(e.origin) && blast.downstream.has(e.destination);
      return upLink || downLink;
    }
    return true;
  };
  const geoOk = net.locations.filter((l) => l.lat !== null && l.lon !== null).length >= 2;
  const products = (ds.products ?? []).map((p) => p.id);

  return (
    <div data-testid="network-topology-page">
      <StageHeader title="Map" kicker="Every place and the lanes between them. Choose a place to see who supplies it and who depends on it." right={<>
          <select className="select" value={product} onChange={(e) => setProduct(e.target.value)} style={{ width: 200 }} aria-label="Show one product">
            <option value="">All products</option>
            {products.map((p) => <option key={p} value={p}>{nm.prod(p)}</option>)}
          </select>
          <label className="row small"><input type="checkbox" checked={withBom} onChange={(e) => setWithBom(e.target.checked)} /> With its parts</label>
          <label className="row small"><input type="checkbox" checked={animateFlows} onChange={(e) => setAnimateFlows(e.target.checked)} /> Moving lines</label>
          {selected && (
            <label className="row small"><input type="checkbox" checked={blastMode} onChange={(e) => setBlastMode(e.target.checked)} /> Only what it touches</label>
          )}
          {!geo && (
            <div className="row" role="group" aria-label="Zoom">
              <button type="button" className="btn sm" onClick={() => setZoom((z) => Math.max(0.65, Math.round((z - 0.15) * 100) / 100))} aria-label="Zoom out">−</button>
              <button type="button" className="btn sm" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
              <button type="button" className="btn sm" onClick={() => setZoom((z) => Math.min(1.6, Math.round((z + 0.15) * 100) / 100))} aria-label="Zoom in">+</button>
            </div>
          )}
          <div className="row" role="group" aria-label="View">
            <button className={`btn sm ${!geo ? "primary" : ""}`} onClick={() => setGeo(false)}>Flow</button>
            <button className={`btn sm ${geo ? "primary" : ""}`} onClick={() => setGeo(true)} disabled={!geoOk}
              title={geoOk ? "" : "Add latitude/longitude to locations"}>Geography</button>
          </div>
      </>} />
      <div className="content">
      {net.cycles.length > 0 && <div className="banner error"><Badge sev="error">Circular sourcing</Badge>{plural(net.cycles.length, "loop")} of places that supply each other. <a href={href("readiness")}>See the data check</a>.</div>}
      {blast && selected && (
        <div className="banner info" style={{ marginBottom: 10 }}>
          <span><b>{nm.loc(selected)}</b> is supplied by {plural(blast.upstream.size - 1, "place")}, and {plural(blast.downstream.size - 1, "place")} {blast.downstream.size === 2 ? "depends" : "depend"} on it.</span>
          <span className="spacer" />
          <a className="btn sm" href={href("network")}>Clear selection</a>
        </div>
      )}
      <div className="split" style={cols(selected ? "minmax(0,1fr) 380px" : "minmax(0,1fr)")}>
        <Panel flush>
          <div className="legend" style={{ padding: "10px 14px 0" }}>
            {Object.entries(TYPE_LABEL).filter(([t]) => net.locations.some((l) => l.type === t)).map(([t, label]) => (
              <span key={t}><span className="key box" style={{ background: TYPE_COLOR[t] }} />{label}</span>
            ))}
            <span><span className="key" style={{ background: "var(--text-3)" }} />Transport lane</span>
            <span><span className="key" style={{ background: "var(--series-2)" }} />Purchasing</span>
            <span><span className="key box" style={{ background: "var(--critical)" }} />Bottleneck (&ge;90% load)</span>
          </div>
          <div className="net" style={{ overflowX: "auto" }}>
            {geo ? (
              <GeoMap
                net={net}
                selected={selected}
                active={active}
                edgeActive={edgeActive}
                edgeVolume={edgeVolume}
                peakUtilByLoc={peakUtilByLoc}
                tip={tip}
              />
            ) : (
              <svg
                viewBox={`0 0 ${lay.width} ${lay.height}`}
                style={{ width: `${Math.round(zoom * 100)}%`, minWidth: selected ? undefined : lay.width * 0.78 * zoom }}
                role="img"
                aria-label="Network flow map"
                data-testid="network-flow-svg"
              >
                {lay.colLabels.map((c, ci) => (
                  <text key={ci} className="col-label" x={c.x} y={24}>{c.label}</text>
                ))}
                {net.edges.map((e) => {
                  const a = lay.placed.get(e.origin);
                  const b = lay.placed.get(e.destination);
                  if (!a || !b) return null;
                  const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2, x2 = b.x, y2 = b.y + NODE_H / 2;
                  const back = x2 <= x1;
                  const d = back
                    ? `M${a.x + NODE_W / 2},${a.y + NODE_H} C${a.x + NODE_W / 2},${a.y + NODE_H + 40} ${b.x + NODE_W / 2},${b.y + NODE_H + 40} ${b.x + NODE_W / 2},${b.y + NODE_H}`
                    : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
                  const on = edgeActive(e);
                  const hot = selected && (e.origin === selected || e.destination === selected);
                  const vol = edgeVolume.get(`${e.origin}|${e.destination}`) ?? 0;
                  const strokeW = vol > 0 ? 1.8 + 2.8 * Math.sqrt(vol / maxEdgeVol) : 1.5;
                  return (
                    <g key={`${e.kind}-${e.origin}-${e.destination}`}>
                      <path
                        className={`edge ${e.kind} ${on ? "" : "dim"} ${hot ? "hot" : ""}`}
                        d={d}
                        style={{ strokeWidth: strokeW }}
                      />
                      {animateFlows && on && (vol > 0 || !plan?.ok) && (
                        <path
                          className={`edge-flow-pulse ${e.kind}`}
                          d={d}
                          style={{ strokeWidth: Math.max(1.5, strokeW * 0.65) }}
                        />
                      )}
                      <path className="edge-hit" d={d} onMouseMove={(ev) => tip.show(ev, <EdgeTip e={e} vol={vol} />)} onMouseLeave={tip.hide} />
                    </g>
                  );
                })}
                {[...lay.placed.values()].map(({ loc, x, y }) => {
                  const h = hp.get(loc.id);
                  const pk = peakUtilByLoc.get(loc.id) ?? 0;
                  const isHotPlant = pk >= 0.9;
                  const hasAlert = Boolean(h && (h.errors > 0 || h.warnings > 0));
                  const isUpstream = blast && loc.id !== selected && blast.upstream.has(loc.id);
                  const isDownstream = blast && loc.id !== selected && blast.downstream.has(loc.id);
                  const titleChars = hasAlert ? 17 : 21;
                  const subChars = isHotPlant ? 15 : 21;
                  return (
                    <g key={loc.id} className={`node ${selected === loc.id ? "sel" : ""} ${active(loc) ? "" : "dim"} ${isHotPlant ? "bottleneck" : ""}`}
                      transform={`translate(${x},${y})`} style={{ cursor: "pointer" }}
                      onClick={() => go("network", loc.id)} onMouseMove={(ev) => tip.show(ev, <NodeTip loc={loc} peakUtil={pk} />)}
                      onMouseLeave={tip.hide}>
                      <rect width={NODE_W} height={NODE_H} rx={4} />
                      <circle cx={21} cy={NODE_H / 2} r={11.5} fill={TYPE_COLOR[loc.type]} />
                      <text x={21} y={NODE_H / 2 + 4} textAnchor="middle" style={{ fill: "#fff", fontSize: 12, fontWeight: 700 }}>{TYPE_GLYPH[loc.type]}</text>
                      <text x={40} y={21}>{trunc(loc.name || loc.id, titleChars)}</text>
                      <text className="sub" x={40} y={37}>
                        {isUpstream ? "↑ " : isDownstream ? "↓ " : ""}
                        {trunc(loc.name && loc.name !== loc.id ? loc.id : TYPE_LABEL[loc.type], subChars)}
                      </text>
                      {hasAlert && h && (
                        <g transform={`translate(${NODE_W - 34}, 6)`}>
                          <rect x={0} y={0} width={28} height={16} rx={3} style={{ fill: h.errors ? "var(--critical)" : "var(--warning)", stroke: "none" }} />
                          <text x={14} y={11.5} textAnchor="middle" style={{ fill: h.errors ? "#fff" : "#111", fontSize: 12, fontWeight: 700 }}>
                            {h.errors ? `!${h.errors}` : `▲${h.warnings}`}
                          </text>
                        </g>
                      )}
                      {isHotPlant && (
                        <g transform={`translate(${NODE_W - 46}, ${NODE_H - 20})`}>
                          <rect x={0} y={0} width={40} height={15} rx={3} style={{ fill: "var(--critical)", stroke: "none" }} />
                          <text x={20} y={11} textAnchor="middle" style={{ fill: "#fff", fontSize: 12, fontWeight: 700 }}>
                            {Math.round(pk * 100)}%
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>
            )}
          </div>
        </Panel>
        {selected && <LocationPanel id={selected} ds={ds} net={net} plan={plan} />}
      </div>
      {tip.node}
      </div>
    </div>
  );
}

function colName(types: string[]): string {
  const t = [...new Set(types)];
  if (t.length === 1) return `${TYPE_LABEL[t[0]]}s`;
  return t.map((x) => TYPE_LABEL[x]).join(" / ");
}

const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function EdgeTip({ e, vol = 0 }: { e: NetEdge; vol?: number }) {
  return (
    <div>
      <div style={{ fontWeight: 600 }}>{e.origin} → {e.destination}</div>
      <div className="muted">{e.kind === "lane" ? `Lane ${e.ids.join(", ")}` : `Purchasing ${e.ids.join(", ")}`}</div>
      {e.modes.length > 0 && <div>Modes: {e.modes.join(", ")}{e.transit_days !== null && ` · ${e.transit_days} d transit`}</div>}
      {vol > 0 && <div><b>Planned to move:</b> {qty(Math.round(vol))} units</div>}
      <div>Products: {e.products ? e.products.join(", ") : "all"}</div>
    </div>
  );
}

function NodeTip({ loc, peakUtil = 0 }: { loc: NetLocation; peakUtil?: number }) {
  return (
    <div>
      <div style={{ fontWeight: 600 }}>{loc.name}</div>
      <div className="muted">{TYPE_LABEL[loc.type]}{loc.region && ` · ${loc.region}`}</div>
      <div>{loc.products.length} product(s){loc.resources.length > 0 && ` · ${loc.resources.length} resource(s)`}</div>
      {peakUtil > 0 && <div><b>Busiest machine at its fullest:</b> {Math.round(peakUtil * 100)}%</div>}
    </div>
  );
}

// Simplified regional landmass silhouettes ([lon, lat] degrees) for crisp geographic context without external tile dependencies
const LANDMASS_POLYGONS: [number, number][][] = [
  // Indian Subcontinent + Pakistan / Bangladesh
  [[68.2, 23.6], [70.2, 20.8], [72.8, 21.6], [72.8, 19.0], [74.0, 15.4], [75.8, 11.2], [77.5, 8.1], [79.8, 10.3], [80.3, 13.1], [80.1, 15.9], [83.3, 17.7], [86.9, 20.8], [89.0, 22.0], [92.3, 21.1], [93.0, 24.5], [97.0, 28.0], [88.5, 27.6], [80.5, 30.2], [75.0, 34.5], [70.5, 31.0], [66.8, 25.0]],
  // Sri Lanka
  [[79.9, 9.7], [81.2, 8.6], [81.8, 7.2], [80.6, 5.9], [79.7, 7.0]],
  // Arabian Peninsula + Persian Gulf + Iran
  [[35.0, 29.5], [39.0, 21.5], [43.3, 12.6], [53.0, 16.5], [59.8, 22.5], [56.3, 26.2], [54.4, 24.4], [51.6, 25.3], [48.5, 29.8], [50.8, 28.9], [56.5, 27.1], [61.5, 25.2], [62.0, 35.0], [45.0, 37.0], [36.0, 36.0]],
  // Horn of Africa / East Africa edge
  [[32.0, 31.0], [43.0, 12.0], [51.2, 11.8], [41.0, -1.5], [35.0, -15.0], [28.0, 0.0], [31.0, 22.0]],
  // SE Asia mainland + Malay Peninsula
  [[92.5, 21.0], [96.5, 16.5], [98.5, 10.0], [100.3, 5.4], [103.8, 1.3], [104.2, 2.3], [102.2, 6.2], [100.5, 13.5], [104.8, 8.8], [109.2, 12.8], [107.0, 20.8], [114.2, 22.3], [121.8, 31.2], [119.5, 39.5], [108.0, 38.0], [97.5, 28.0]],
  // Sumatra & Java
  [[95.3, 5.5], [99.8, 3.0], [104.5, -1.5], [105.8, -5.8], [102.0, -4.0], [97.5, 1.2]],
  [[105.5, -6.2], [111.5, -6.9], [114.4, -8.2], [111.0, -8.3], [106.5, -7.2]],
  // Borneo
  [[109.0, 1.8], [116.5, 6.8], [118.8, 4.5], [116.2, -3.5], [111.2, -3.2]],
  // Europe (simplified)
  [[-9.2, 38.7], [-8.8, 43.0], [-1.5, 43.5], [-4.5, 48.4], [2.0, 51.0], [8.5, 54.0], [10.5, 57.5], [19.0, 54.5], [28.0, 60.0], [32.0, 47.0], [24.0, 38.0], [16.0, 38.0], [12.5, 41.9], [7.5, 43.8], [3.0, 42.5], [-5.5, 36.0]],
  // Great Britain
  [[-5.5, 50.1], [-3.2, 53.5], [-5.2, 58.4], [-2.0, 57.6], [1.6, 52.6], [1.3, 51.1]],
  // North America (simplified US/Canada/Mexico)
  [[-124.5, 48.5], [-124.0, 40.0], [-117.1, 32.5], [-105.0, 20.0], [-97.0, 18.0], [-97.2, 26.0], [-89.5, 29.2], [-81.0, 25.2], [-75.5, 35.5], [-70.0, 41.8], [-60.0, 46.5], [-78.0, 52.0], [-95.0, 58.0], [-125.0, 56.0]],
];

/** Detect whether a subset of >=3 sites clusters tightly inside <20% of the global span (e.g. South India hubs vs export ports). */
function detectDenseHub(pts: NetLocation[]): NetLocation[] | null {
  if (pts.length < 4) return null;
  const lons = pts.map((p) => p.lon!);
  const lats = pts.map((p) => p.lat!);
  const spanLon = Math.max(0.5, Math.max(...lons) - Math.min(...lons));
  const spanLat = Math.max(0.5, Math.max(...lats) - Math.min(...lats));
  const radLon = Math.max(3.5, spanLon * 0.16);
  const radLat = Math.max(3.0, spanLat * 0.24);

  let best: NetLocation[] = [];
  for (const seed of pts) {
    const members = pts.filter(
      (p) => Math.abs(p.lon! - seed.lon!) <= radLon && Math.abs(p.lat! - seed.lat!) <= radLat,
    );
    if (members.length > best.length) best = members;
  }
  // Only offer "Focus hub" when a real cluster exists and excludes at least 1 distant outlier
  if (best.length >= 3 && best.length < pts.length) {
    const bLons = best.map((p) => p.lon!);
    const bSpan = Math.max(...bLons) - Math.min(...bLons);
    if (bSpan < spanLon * 0.45) return best;
  }
  return null;
}

function GeoMap({ net, selected, active, edgeActive, edgeVolume, peakUtilByLoc, tip }: {
  net: NetworkView;
  selected?: string;
  active: (l: NetLocation) => boolean;
  edgeActive: (e: NetEdge) => boolean;
  edgeVolume: Map<string, number>;
  peakUtilByLoc: Map<string, number>;
  tip: ReturnType<typeof useTooltip>;
}) {
  const pts = useMemo(() => net.locations.filter((l) => l.lat !== null && l.lon !== null), [net.locations]);
  const denseHub = useMemo(() => detectDenseHub(pts), [pts]);
  const [focusHub, setFocusHub] = useState(false);
  const [geoZoom, setGeoZoom] = useState(1);

  const W = 1000, H = 600;
  const padL = 74, padR = 96, padT = 56, padB = 52;

  const framedPts = focusHub && denseHub ? denseHub : pts;
  const lons = framedPts.map((p) => p.lon!);
  const lats = framedPts.map((p) => p.lat!);
  const rawMinLon = Math.min(...lons), rawMaxLon = Math.max(...lons);
  const rawMinLat = Math.min(...lats), rawMaxLat = Math.max(...lats);
  const padLon = Math.max(0.6, (rawMaxLon - rawMinLon) * 0.14);
  const padLat = Math.max(0.5, (rawMaxLat - rawMinLat) * 0.22);
  const centerLon = (rawMinLon + rawMaxLon) / 2;
  const centerLat = (rawMinLat + rawMaxLat) / 2;
  const baseSpanLon = Math.max(1.2, (rawMaxLon - rawMinLon) + padLon * 2);
  const baseSpanLat = Math.max(1.0, (rawMaxLat - rawMinLat) + padLat * 2);
  const spanLon = baseSpanLon / geoZoom;
  const spanLat = baseSpanLat / geoZoom;
  const minLon = centerLon - spanLon / 2;
  const minLat = centerLat - spanLat / 2;

  const usableW = W - padL - padR;
  const usableH = H - padT - padB;
  const scale = Math.min(usableW / spanLon, usableH / spanLat);
  const offsetX = padL + (usableW - spanLon * scale) / 2;
  const offsetY = padT + (usableH - spanLat * scale) / 2;

  const projLon = (lon: number) => offsetX + (lon - minLon) * scale;
  const projLat = (lat: number) => H - offsetY - (lat - minLat) * scale;

  // Step 1: Project true geographic coordinates, then radially spiderfy co-located / overlapping dots
  interface GeoNode {
    loc: NetLocation;
    trueX: number;
    trueY: number;
    vx: number;
    vy: number;
    spiderfied: boolean;
    inFrame: boolean;
  }

  const rawNodes: GeoNode[] = pts.map((l) => {
    const trueX = projLon(l.lon!);
    const trueY = projLat(l.lat!);
    const inFrame = trueX >= -20 && trueX <= W + 20 && trueY >= -20 && trueY <= H + 20;
    return { loc: l, trueX, trueY, vx: trueX, vy: trueY, spiderfied: false, inFrame };
  });

  // Group nodes within 26px of each other into clusters and place on a clean radial ring around centroid
  const visited = new Set<number>();
  const clusterRings: { cx: number; cy: number; r: number; count: number }[] = [];
  const CLUSTER_DIST = 26;
  for (let i = 0; i < rawNodes.length; i++) {
    if (visited.has(i) || !rawNodes[i].inFrame) continue;
    const members: number[] = [i];
    visited.add(i);
    for (let k = 0; k < members.length; k++) {
      const cur = rawNodes[members[k]];
      for (let j = 0; j < rawNodes.length; j++) {
        if (visited.has(j) || !rawNodes[j].inFrame) continue;
        if (Math.hypot(rawNodes[j].trueX - cur.trueX, rawNodes[j].trueY - cur.trueY) <= CLUSTER_DIST) {
          visited.add(j);
          members.push(j);
        }
      }
    }
    if (members.length > 1) {
      const cx = members.reduce((s, idx) => s + rawNodes[idx].trueX, 0) / members.length;
      const cy = members.reduce((s, idx) => s + rawNodes[idx].trueY, 0) / members.length;
      const ringR = Math.max(28, members.length * 8.5);
      // Sort deterministically by type then id so layout never jitters
      members.sort((a, b) => rawNodes[a].loc.type.localeCompare(rawNodes[b].loc.type) || rawNodes[a].loc.id.localeCompare(rawNodes[b].loc.id));
      members.forEach((idx, mIdx) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * mIdx) / members.length;
        rawNodes[idx].vx = Math.max(36, Math.min(W - 36, cx + Math.cos(angle) * ringR));
        rawNodes[idx].vy = Math.max(36, Math.min(H - 36, cy + Math.sin(angle) * ringR));
        rawNodes[idx].spiderfied = true;
      });
      clusterRings.push({ cx, cy, r: ringR, count: members.length });
    }
  }

  // Final light circle-circle separation pass so even adjacent clusters never touch dots
  const visibleNodes = rawNodes.filter((n) => n.inFrame);
  for (let pass = 0; pass < 10; pass++) {
    for (let i = 0; i < visibleNodes.length; i++) {
      for (let j = i + 1; j < visibleNodes.length; j++) {
        const A = visibleNodes[i], B = visibleNodes[j];
        const dx = B.vx - A.vx, dy = B.vy - A.vy;
        const d = Math.hypot(dx, dy);
        const minD = 24;
        if (d < minD) {
          const nx = d > 0.1 ? dx / d : 1;
          const ny = d > 0.1 ? dy / d : 0;
          const push = (minD - d) / 2 + 0.5;
          A.vx = Math.max(30, Math.min(W - 30, A.vx - nx * push));
          A.vy = Math.max(30, Math.min(H - 30, A.vy - ny * push));
          B.vx = Math.max(30, Math.min(W - 30, B.vx + nx * push));
          B.vy = Math.max(30, Math.min(H - 30, B.vy + ny * push));
        }
      }
    }
  }

  const nodeById = new Map(rawNodes.map((n) => [n.loc.id, n]));

  // Step 2: Label placement with BOTH label-vs-label AND label-vs-dot collision repulsion
  interface LabelBox {
    node: GeoNode;
    lx: number;
    ly: number;
    w: number;
    h: number;
    anchor: "start" | "end";
  }

  const boxes: LabelBox[] = visibleNodes.map((node) => {
    const w = Math.max(70, node.loc.id.length * 6.9 + 16);
    const h = 19;
    // Place labels radially outward when spiderfied so spokes & labels fan away from the cluster center
    const goLeft = node.spiderfied
      ? node.vx < node.trueX - 2
      : node.vx + 16 + w > W - 18;
    const anchor: "start" | "end" = goLeft ? "end" : "start";
    const lx = goLeft ? node.vx - 15 : node.vx + 15;
    const ly = Math.max(24, Math.min(H - 22, node.vy + 4));
    return { node, lx, ly, w, h, anchor };
  });

  const rectOf = (b: LabelBox) => ({
    x1: b.anchor === "start" ? b.lx - 5 : b.lx - b.w - 5,
    x2: b.anchor === "start" ? b.lx + b.w + 5 : b.lx + 5,
    y1: b.ly - 13,
    y2: b.ly + 7,
  });

  boxes.sort((a, b) => a.node.vy - b.node.vy || a.node.vx - b.node.vx);
  for (let pass = 0; pass < 26; pass++) {
    let moved = false;
    // 1. Repel label vs label
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const A = boxes[i], B = boxes[j];
        const rA = rectOf(A), rB = rectOf(B);
        const ox = Math.min(rA.x2, rB.x2) - Math.max(rA.x1, rB.x1);
        const oy = Math.min(rA.y2, rB.y2) - Math.max(rA.y1, rB.y1);
        if (ox > 0 && oy > 0) {
          const push = oy / 2 + 4;
          A.ly = Math.max(24, A.ly - push);
          B.ly = Math.min(H - 20, B.ly + push);
          moved = true;
        }
      }
    }
    // 2. Repel label vs every visible marker circle
    for (const b of boxes) {
      const r = rectOf(b);
      for (const n of visibleNodes) {
        if (n.loc.id === b.node.loc.id) continue;
        if (n.vx >= r.x1 - 11 && n.vx <= r.x2 + 11 && n.vy >= r.y1 - 11 && n.vy <= r.y2 + 11) {
          const pushY = b.ly < n.vy ? -12 : 12;
          b.ly = Math.max(24, Math.min(H - 20, b.ly + pushY));
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  for (const b of boxes) {
    if (b.anchor === "start" && b.lx + b.w > W - 14) {
      b.anchor = "end";
      b.lx = Math.min(W - 14, b.node.vx - 15);
    }
    if (b.anchor === "end" && b.lx - b.w < 14) {
      b.anchor = "start";
      b.lx = Math.max(14, b.node.vx + 15);
    }
    b.ly = Math.max(24, Math.min(H - 18, b.ly));
  }

  const gridCols = [0.14, 0.38, 0.62, 0.86];
  const gridRows = [0.18, 0.5, 0.82];
  const hiddenOutsideCount = rawNodes.length - visibleNodes.length;

  return (
    <div style={{ position: "relative" }}>
      {/* Clean Geography View Controls (Regional Hub Focus + Zoom) */}
      <div
        className="row wrap"
        style={{
          padding: "8px 14px",
          borderBottom: "1px solid var(--border)",
          background: "var(--surface-2)",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <div className="row wrap" style={{ gap: 8 }}>
          {denseHub && (
            <div className="seg" role="group" aria-label="Map framing">
              <button
                type="button"
                className={!focusHub ? "on" : ""}
                onClick={() => { setFocusHub(false); setGeoZoom(1); }}
                data-testid="geo-frame-all"
              >
                All sites ({pts.length})
              </button>
              <button
                type="button"
                className={focusHub ? "on" : ""}
                onClick={() => { setFocusHub(true); setGeoZoom(1); }}
                data-testid="geo-frame-hub"
              >
                Focus dense hub ({denseHub.length})
              </button>
            </div>
          )}
          {clusterRings.length > 0 && !focusHub && (
            <span className="small muted">
              Co-located sites fanned cleanly around their geographic pin{denseHub ? " — click Focus dense hub to zoom in." : "."}
            </span>
          )}
          {focusHub && hiddenOutsideCount > 0 && (
            <span className="small muted">
              Zoomed into regional cluster ({hiddenOutsideCount} distant export/import site{hiddenOutsideCount > 1 ? "s" : ""} outside frame).
            </span>
          )}
        </div>
        <div className="row" role="group" aria-label="Map zoom" style={{ gap: 4 }}>
          <button type="button" className="btn sm" onClick={() => setGeoZoom((z) => Math.max(0.75, Math.round((z - 0.25) * 100) / 100))} aria-label="Zoom out map">−</button>
          <button type="button" className="btn sm" onClick={() => setGeoZoom(1)}>{Math.round(geoZoom * 100)}%</button>
          <button type="button" className="btn sm" onClick={() => setGeoZoom((z) => Math.min(3.5, Math.round((z + 0.25) * 100) / 100))} aria-label="Zoom in map">+</button>
        </div>
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Network geography" data-testid="network-geo-map">
        <defs>
          <clipPath id="geo-clip">
            <rect x={0} y={0} width={W} height={H} rx={8} />
          </clipPath>
          <linearGradient id="geo-ocean-bg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--surface-2)" />
            <stop offset="100%" stopColor="var(--surface)" />
          </linearGradient>
        </defs>

        <g clipPath="url(#geo-clip)">
          {/* Ocean backdrop */}
          <rect x={0} y={0} width={W} height={H} fill="url(#geo-ocean-bg)" />

          {/* Stylized vector landmass silhouettes projected to exact lat/lon */}
          {LANDMASS_POLYGONS.map((poly, idx) => {
            const ptsStr = poly.map(([lon, lat]) => `${projLon(lon).toFixed(1)},${projLat(lat).toFixed(1)}`).join(" ");
            return (
              <polygon
                key={`land-${idx}`}
                points={ptsStr}
                fill="var(--surface-3)"
                fillOpacity={0.78}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeOpacity={0.55}
              />
            );
          })}

          {/* Lat/Lon Graticule */}
          {gridCols.map((f, idx) => {
            const gx = padL + f * usableW;
            const lonVal = minLon + ((gx - offsetX) / scale);
            return (
              <g key={`lon-${idx}`}>
                <line x1={gx} y1={14} x2={gx} y2={H - 22} stroke="var(--border)" strokeDasharray="3 5" strokeWidth={1} opacity={0.7} />
                <text x={gx + 4} y={H - 8} fill="var(--text-3)" style={{ font: "500 10px var(--mono)" }}>
                  {Math.abs(lonVal).toFixed(1)}°{lonVal >= 0 ? "E" : "W"}
                </text>
              </g>
            );
          })}
          {gridRows.map((f, idx) => {
            const gy = padT + f * usableH;
            const latVal = minLat + ((H - offsetY - gy) / scale);
            return (
              <g key={`lat-${idx}`}>
                <line x1={14} y1={gy} x2={W - 14} y2={gy} stroke="var(--border)" strokeDasharray="3 5" strokeWidth={1} opacity={0.7} />
                <text x={14} y={gy - 4} fill="var(--text-3)" style={{ font: "500 10px var(--mono)" }}>
                  {Math.abs(latVal).toFixed(1)}°{latVal >= 0 ? "N" : "S"}
                </text>
              </g>
            );
          })}

          {/* Compass badge */}
          <g transform={`translate(${W - 38}, 32)`} opacity={0.7}>
            <circle cx={0} cy={0} r={14} fill="var(--surface)" stroke="var(--border)" strokeWidth={1} />
            <path d="M0 -9 L3 0 L0 -2 L-3 0 Z" fill="var(--ink)" />
            <text x={0} y={9} textAnchor="middle" fill="var(--text-3)" style={{ font: "700 8px var(--mono)" }}>N</text>
          </g>

          {/* Curved Supply & Distribution Corridors (connect placed marker positions cleanly) */}
          {net.edges.map((e) => {
            const a = nodeById.get(e.origin), b = nodeById.get(e.destination);
            if (!a || !b) return null;
            if (!a.inFrame && !b.inFrame) return null;
            const x1 = a.vx, y1 = a.vy, x2 = b.vx, y2 = b.vy;
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            const dx = x2 - x1, dy = y2 - y1;
            const dist = Math.hypot(dx, dy);
            const curve = Math.min(36, dist * 0.12);
            const cx = mx - (dy / Math.max(1, dist)) * curve;
            const cy = my + (dx / Math.max(1, dist)) * curve;
            const d = dist > 45 ? `M${x1},${y1} Q${cx},${cy} ${x2},${y2}` : `M${x1},${y1} L${x2},${y2}`;
            const vol = edgeVolume.get(`${e.origin}|${e.destination}`) ?? 0;
            return (
              <g key={`${e.kind}-${e.origin}-${e.destination}`}>
                <path className={`edge ${e.kind} ${edgeActive(e) ? "" : "dim"}`} d={d} fill="none" />
                <path className="edge-hit" d={d} fill="none" onMouseMove={(ev) => tip.show(ev, <EdgeTip e={e} vol={vol} />)} onMouseLeave={tip.hide} />
              </g>
            );
          })}

          {/* Spiderfy cluster anchor rings & spokes showing exact geographic origin */}
          {clusterRings.map((c, idx) => (
            <g key={`ring-${idx}`}>
              <circle cx={c.cx} cy={c.cy} r={c.r} fill="var(--surface)" fillOpacity={0.22} stroke="var(--border-strong)" strokeDasharray="3 3" strokeWidth={1} />
              <circle cx={c.cx} cy={c.cy} r={3} fill="var(--text-3)" />
            </g>
          ))}
          {visibleNodes.filter((n) => n.spiderfied).map((n) => (
            <line
              key={`spoke-${n.loc.id}`}
              x1={n.trueX}
              y1={n.trueY}
              x2={n.vx}
              y2={n.vy}
              stroke="var(--border-strong)"
              strokeWidth={1.1}
              opacity={0.75}
            />
          ))}

          {/* Leader lines for offset labels */}
          {boxes.map((b) => {
            const dist = Math.hypot(b.lx - b.node.vx, b.ly - 4 - b.node.vy);
            if (dist < 22) return null;
            return (
              <line
                key={`lead-${b.node.loc.id}`}
                x1={b.node.vx}
                y1={b.node.vy}
                x2={b.anchor === "start" ? b.lx - 4 : b.lx + 4}
                y2={b.ly - 3}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeDasharray="2 2"
                opacity={active(b.node.loc) ? 0.7 : 0.2}
              />
            );
          })}

          {/* Site Markers & Collision-Free Label Pills */}
          {boxes.map((b) => {
            const l = b.node.loc;
            const isSel = selected === l.id;
            const pk = peakUtilByLoc.get(l.id) ?? 0;
            const isHot = pk >= 0.9;
            const pillX = b.anchor === "start" ? b.lx - 5 : b.lx - b.w + 5;
            return (
              <g
                key={l.id}
                className={`node ${active(l) ? "" : "dim"}`}
                style={{ cursor: "pointer" }}
                onClick={() => go("network", l.id)}
                onMouseMove={(ev) => tip.show(ev, <NodeTip loc={l} peakUtil={pk} />)}
                onMouseLeave={tip.hide}
              >
                {isSel && <circle cx={b.node.vx} cy={b.node.vy} r={16} fill={TYPE_COLOR[l.type]} opacity={0.2} />}
                {isHot && <circle cx={b.node.vx} cy={b.node.vy} r={12.5} fill="none" stroke="var(--critical)" strokeWidth={2} />}
                <circle cx={b.node.vx} cy={b.node.vy} r={isSel ? 10 : 8.5} fill={TYPE_COLOR[l.type]} stroke="var(--surface)" strokeWidth={2.2} />
                <text x={b.node.vx} y={b.node.vy + 3.5} textAnchor="middle" fill="#fff" style={{ font: "700 9px var(--font)", pointerEvents: "none" }}>
                  {TYPE_GLYPH[l.type]}
                </text>
                <rect
                  x={pillX}
                  y={b.ly - 12}
                  width={b.w}
                  height={17}
                  rx={4}
                  fill="var(--surface)"
                  fillOpacity={0.94}
                  stroke={isSel ? "var(--ink)" : "var(--border)"}
                  strokeWidth={isSel ? 1.4 : 0.9}
                />
                <text
                  x={b.lx}
                  y={b.ly}
                  textAnchor={b.anchor}
                  fill="var(--text)"
                  style={{ font: "600 10.5px var(--mono)" }}
                >
                  {l.id}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}

function LocationPanel({ id, ds, net, plan }: { id: string; ds: Dataset; net: NetworkView; plan: PlanResult | null }) {
  const loc = net.locations.find((l) => l.id === id);
  const raw = ds.locations?.find((l) => l.id === id);
  if (!loc || !raw) return <Panel><div className="faint">Location {id} not found.</div></Panel>;
  const nodes = net.nodes.filter((n) => n.location === id);
  const inbound = net.edges.filter((e) => e.destination === id);
  const outbound = net.edges.filter((e) => e.origin === id);
  const planned = new Set((plan?.nodes ?? []).filter((n) => n.location === id).map((n) => n.product));
  return (
    <Panel title={<div className="context-bar"><span>{TYPE_LABEL[loc.type]}</span><span>›</span><b>{loc.id}</b></div>}
      actions={<><a className="btn sm" href={href("data", "locations", id)}>Edit</a><a className="btn ghost sm" href={href("network")}>Close</a></>}>
      <div className="stack">
        <div>
          <div style={{ fontWeight: 600 }}>{loc.name}</div>
          <div className="muted small">{loc.region || "—"}{raw.calendar && ` · calendar ${raw.calendar}`}
            {raw.storage_capacity_m3 != null && ` · ${raw.storage_capacity_m3} m³ storage`}</div>
        </div>
        {loc.resources.length > 0 && (
          <div>
            <h3 style={{ marginBottom: 4 }}>Resources</h3>
            <div className="chips">{loc.resources.map((r) => <a key={r} className="chip" href={href("data", "resources", r)}>{r}</a>)}</div>
          </div>
        )}
        <div>
          <h3 style={{ marginBottom: 4 }}>{loc.type === "supplier" ? "Sells" : "Products planned here"}</h3>
          {loc.type === "supplier" ? (
            <div className="chips">{loc.products.map((p) => <span key={p} className="chip">{p}</span>)}</div>
          ) : nodes.length ? (
            <table className="t">
              <thead><tr><th>Product</th><th>Supplied by</th><th className="num">LLC</th></tr></thead>
              <tbody>
                {nodes.sort((a, b) => (a.llc ?? 99) - (b.llc ?? 99) || a.product.localeCompare(b.product)).map((n) => (
                  <tr key={n.product}>
                    <td>{planned.has(n.product) ? <a href={href("plan", "node", id, n.product)}>{n.product}</a> : n.product}</td>
                    <td className="small">{n.options.length ? n.options.map((o) => `${o.kind} ${o.source_id}`).join(", ") : <Badge sev="error">no source</Badge>}</td>
                    <td className="num">{n.llc ?? "∞"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="faint small">Nothing is planned at this location yet.</div>}
        </div>
        <EdgeList title="Inbound" edges={inbound} other={(e) => e.origin} />
        <EdgeList title="Outbound" edges={outbound} other={(e) => e.destination} />
      </div>
    </Panel>
  );
}

function EdgeList({ title, edges, other }: { title: string; edges: NetEdge[]; other: (e: NetEdge) => string }) {
  if (!edges.length) return null;
  return (
    <div>
      <h3 style={{ marginBottom: 4 }}>{title}</h3>
      <table className="t">
        <tbody>
          {edges.map((e) => (
            <tr key={`${e.kind}-${e.origin}-${e.destination}`}>
              <td><a href={href("network", other(e))}>{other(e)}</a></td>
              <td className="small muted">{e.kind === "lane" ? `${e.modes.join("/")} · ${e.transit_days ?? "?"} d` : "purchase"}</td>
              <td className="small">{e.products ? e.products.join(", ") : "all products"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

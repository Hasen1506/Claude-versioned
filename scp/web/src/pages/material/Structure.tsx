// Where a product comes from and what it is made of.
import { useMemo, useState } from "react";
import type { Dataset, PlanResult, ProductionSource } from "../../api/types";
import { Badge, Panel, PickRow } from "../../components/ui";
import { day, qty } from "../../lib/format";
import { useNames } from "../../lib/names";
import { href } from "../../lib/router";
import { supplyWays } from "./shared";

export function Sources({ ds, prod, loc, plan }: { ds: Dataset; prod: string; loc: string; plan: PlanResult | null }) {
  const nm = useNames();
  const w = supplyWays(ds, loc, prod);
  const node = plan?.nodes.find((n) => n.location === loc && n.product === prod);
  const none = !w.makes.length && !w.buys.length && !w.ships.length && !w.co.length;
  return (
    <Panel title="How it is got here" actions={<a className="btn sm" href={href("setup", "product", prod, loc)}>Change in the setup wizard</a>}>
      {none ? <p className="muted">It is not made, bought or shipped here yet.</p> : (
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th>Way</th><th>Details</th><th>Lead time</th><th>Priority · share</th><th>Valid</th></tr></thead>
            <tbody>
              {w.makes.map((ps) => <tr key={ps.id}><td><a href={href("data", "production_sources", ps.id)}>Made here</a> <span className="faint small">{ps.id}</span></td>
                <td className="small">{ps.components?.length ?? 0} parts, {ps.operations?.length ?? 0} steps{ps.co_products?.length ? `, yields ${ps.co_products.map((c) => nm.prod(c.product)).join(", ")}` : ""}</td>
                <td className="small">{ps.fixed_lead_time_workdays != null ? `${qty(ps.fixed_lead_time_workdays)} working days` : "from the steps"}</td>
                <td className="small">{ps.priority ?? 1}{ps.quota != null ? ` · ${qty(ps.quota * 100)}%` : ""}</td>
                <td className="small">{validity(ps.valid_from, ps.valid_to)}</td></tr>)}
              {w.co.map((ps) => <tr key={`co-${ps.id}`}><td>Comes out of making {nm.prod(ps.product)}</td>
                <td className="small">{qty(ps.co_products!.find((c) => c.product === prod)!.qty)} per {qty(ps.output_qty ?? 1)} made ({ps.id})</td>
                <td className="small">with the run</td><td /><td /></tr>)}
              {w.buys.map((pu) => <tr key={pu.id}><td><a href={href("data", "purchasing_sources", pu.id)}>Bought from {nm.loc(pu.supplier)}</a></td>
                <td className="small">{qty(pu.price)} {pu.currency ?? ds.settings.currency} each{pu.moq ? `, at least ${qty(pu.moq)}` : ""}{pu.rounding_qty ? `, in multiples of ${qty(pu.rounding_qty)}` : ""}</td>
                <td className="small">{qty(pu.lead_time_days)} days + transit</td>
                <td className="small">{pu.priority ?? 1}{pu.quota != null ? ` · ${qty(pu.quota * 100)}%` : ""}</td>
                <td className="small">{validity(pu.valid_from, pu.valid_to)}</td></tr>)}
              {w.ships.map((ln) => <tr key={ln.id}><td><a href={href("data", "lanes", ln.id)}>Shipped from {nm.loc(ln.origin)}</a></td>
                <td className="small">{ln.products?.length ? `carries ${ln.products.length} product${ln.products.length === 1 ? "" : "s"}` : "carries every product"}</td>
                <td className="small">{qty(ln.modes?.[0]?.transit_days ?? 0)} days in transit</td>
                <td className="small">{ln.priority ?? 1}{ln.quota != null ? ` · ${qty(ln.quota * 100)}%` : ""}</td><td /></tr>)}
            </tbody>
          </table>
        </div>
      )}
      {node?.lead_time_days != null && <p className="small muted">The plan uses about {qty(Math.round(node.lead_time_days * 10) / 10)} days to get more (first way, including goods-receipt time).</p>}
    </Panel>
  );
}

export const validity = (a?: string | null, b?: string | null) => !a && !b ? "always" : `${a ? `from ${day(a)}` : ""}${a && b ? " " : ""}${b ? `to ${day(b)}` : ""}`;

interface TreeRow {
  key: string; depth: number; product: string; perUnit: number; perOrder: number; scrap: number; step?: number | null;
  how: string; tone?: "error" | "info"; valid: boolean; change?: string; phantom: boolean;
}

function explode(ds: Dataset, ps: ProductionSource, on: string, levels: number): TreeRow[] {
  const out: TreeRow[] = [];
  const lpOf = (l: string, p: string) => (ds.location_products ?? []).find((x) => x.location === l && x.product === p);
  const walk = (src: ProductionSource, depth: number, mult: number, path: string[], keyp: string) => {
    for (const [i, c] of (src.components ?? []).entries()) {
      const valid = (!c.valid_from || c.valid_from <= on) && (!c.valid_to || on <= c.valid_to);
      const loss = 1 - (c.scrap ?? 0);
      const perUnit = c.fixed_qty ? 0 : (mult * c.qty) / (src.output_qty ?? 1) / loss;
      const perOrder = c.fixed_qty ? c.qty / loss : 0;
      const w = supplyWays(ds, src.location, c.product);
      const phantom = !!lpOf(src.location, c.product)?.phantom && w.makes.length > 0;
      const how = phantom ? "phantom: its parts go straight in"
        : w.makes.length ? "made here" : w.co.length ? "comes out of another run"
        : w.buys.length ? `bought from ${w.buys.map((b) => ds.locations?.find((l) => l.id === b.supplier)?.name || b.supplier).join(", ")}`
        : w.ships.length ? `shipped from ${w.ships.map((s) => ds.locations?.find((l) => l.id === s.origin)?.name || s.origin).join(", ")}`
        : "no way to get it here";
      const key = `${keyp}/${i}`;
      out.push({ key, depth, product: c.product, perUnit, perOrder, scrap: c.scrap ?? 0, step: c.operation, how, valid,
        tone: how === "no way to get it here" ? "error" : phantom ? "info" : undefined, change: c.change || undefined, phantom });
      const sub = [...w.makes].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0];
      if (valid && sub && depth + 1 < levels && !path.includes(c.product)) walk(sub, depth + 1, c.fixed_qty ? 1 : perUnit, [...path, c.product], key);
    }
  };
  walk(ps, 0, 1, [ps.product], ps.id);
  return out;
}

export function Structure({ ds, prod, loc }: { ds: Dataset; prod: string; loc: string }) {
  const nm = useNames();
  const versions = (ds.production_sources ?? []).filter((p) => p.location === loc && p.product === prod)
    .sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || a.id.localeCompare(b.id));
  const [vid, setVid] = useState<string>(versions[0]?.id ?? "");
  const [on, setOn] = useState<string>(ds.settings.planning_start);
  const [levels, setLevels] = useState(9);
  const ps = versions.find((v) => v.id === vid) ?? versions[0];
  const rows = useMemo(() => (ps ? explode(ds, ps, on, levels) : []), [ds, ps, on, levels]);
  const used = (ds.production_sources ?? []).flatMap((p) => (p.components ?? []).filter((c) => c.product === prod).map((c) => ({ p, c })));
  return (
    <div className="stack">
      <Panel title="How it is made" actions={<a className="btn sm" href={href("setup", "product", prod, loc)}>Add or change</a>}>
        {!versions.length ? <p className="muted">It is not made here (no Production Version defined).</p> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Recipe</th><th>Makes per run</th><th>Parts and steps</th><th>Also yields</th><th>Priority · share</th><th>Batch size</th><th>Valid</th></tr></thead>
              <tbody>{versions.map((v) => (
                <PickRow key={v.id} selected={ps?.id === v.id} onPick={() => setVid(v.id)}>
                  <td>{v.id} <a className="small" href={href("data", "production_sources", v.id)} onClick={(e) => e.stopPropagation()}>edit</a></td>
                  <td className="num">{qty(v.output_qty ?? 1)}</td>
                  <td className="small">{v.components?.length ?? 0} · {v.operations?.length ?? 0}
                    {v.operations?.some((o) => o.subcontract) && <div className="faint">a step done outside</div>}
                    {v.operations?.some((o) => o.send_ahead_qty) && <div className="faint">overlapped steps</div>}</td>
                  <td className="small">{v.co_products?.length ? v.co_products.map((c) => `${nm.prod(c.product)} (${c.cost_share ? `${qty(c.cost_share * 100)}% of cost` : "by-product"})`).join(", ") : "—"}</td>
                  <td className="small">{v.priority ?? 1}{v.quota != null ? ` · ${qty(v.quota * 100)}%` : ""}</td>
                  <td className="small">{v.min_lot ? `min ${qty(v.min_lot)}` : ""}{v.max_lot ? ` max ${qty(v.max_lot)}` : ""}{!v.min_lot && !v.max_lot ? "any size" : ""}</td>
                  <td className="small">{validity(v.valid_from, v.valid_to)}</td>
                </PickRow>))}</tbody>
            </table>
          </div>
        )}
      </Panel>
      {ps && <Panel flush title={<h3>What one {nm.prod(prod)} is made from</h3>} actions={<div className="row wrap">
        <label className="small muted">On <input className="input" type="date" value={on} onChange={(e) => setOn(e.target.value || ds.settings.planning_start)} style={{ width: 150 }} aria-label="Parts on this day" /></label>
        <select className="select" style={{ width: "auto" }} value={levels} onChange={(e) => setLevels(Number(e.target.value))} aria-label="Levels">
          <option value={1}>1 level</option><option value={2}>2 levels</option><option value={3}>3 levels</option><option value={9}>All levels</option></select></div>}>
        {!rows.length ? <p className="muted" style={{ padding: "0 14px" }}>No parts: it is made from nothing.</p> : (
          <div className="table-wrap">
            <table className="t bom">
              <thead><tr><th>Part</th><th className="num">Per {nm.prod(prod)}</th><th className="num">Per run</th><th className="num">Scrap</th><th>Step</th><th>How it is got</th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={r.key} className={r.valid ? "" : "struck"} title={r.valid ? undefined : "Not used on this date (engineering change)"}>
                  <td style={{ paddingLeft: 12 + r.depth * 18 }}>{r.depth > 0 && <span className="faint">└ </span>}
                    <a href={href("material", r.product, loc)}>{nm.prod(r.product)}</a>
                    {r.change && <span className="chip small" title="Engineering change">{r.change}</span>}
                    {!r.valid && <span className="faint small"> not used on this date</span>}</td>
                  <td className="num">{r.perUnit ? qty(r.perUnit) : ""}</td>
                  <td className="num">{r.perOrder ? qty(r.perOrder) : ""}</td>
                  <td className="num">{r.scrap ? `${qty(r.scrap * 100)}%` : ""}</td>
                  <td>{r.step ?? ""}</td>
                  <td className="small">{r.tone ? <Badge sev={r.tone}>{r.how}</Badge> : r.how}</td>
                </tr>))}</tbody>
            </table>
          </div>
        )}
        <p className="faint small" style={{ padding: "0 14px" }}>Per {nm.prod(prod)}: including each part's scrap. Per run: a fixed quantity used once per production run, whatever its size.</p>
      </Panel>}
      <Panel title="Where it is used">
        {!used.length ? <p className="muted">No product uses it as a part.</p> : (
          <ul style={{ margin: 0, paddingLeft: 18 }}>{used.map(({ p, c }, i) => <li key={i}>
            <a href={href("material", p.product, p.location, "mrp4")}>{nm.prod(p.product)}</a> at {nm.loc(p.location)}: {qty(c.qty)}{c.fixed_qty ? " per run" : ` per ${qty(p.output_qty ?? 1)}`}
            {(c.valid_from || c.valid_to) && <span className="faint small"> ({validity(c.valid_from, c.valid_to)})</span>}</li>)}</ul>
        )}
      </Panel>
    </div>
  );
}

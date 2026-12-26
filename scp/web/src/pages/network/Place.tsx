import type { Dataset, NetEdge, NetLocation, NetworkView, PlanResult } from "../../api/types";
import { Badge, Panel } from "../../components/ui";
import { TYPE_LABEL, modeWord, plural } from "../../lib/format";
import { useNames } from "../../lib/names";
import { href } from "../../lib/router";

/** The place chosen on the map: what is wrong there, what it keeps or makes, and who it deals with. */
export function Place({ id, ds, net, plan, problems }: { id: string; ds: Dataset; net: NetworkView; plan: PlanResult | null; problems: string[] }) {
  const nm = useNames();
  const loc = net.locations.find((l) => l.id === id), raw = ds.locations?.find((l) => l.id === id);
  if (!loc || !raw) return <Panel><p className="faint">There is no place “{id}”.</p></Panel>;
  const nodes = net.nodes.filter((n) => n.location === id).sort((a, b) => (a.llc ?? 99) - (b.llc ?? 99) || nm.prod(a.product).localeCompare(nm.prod(b.product)));
  const planned = new Set((plan?.nodes ?? []).filter((n) => n.location === id).map((n) => n.product));
  const how = (o: { kind: string; upstream: [string, string][] }) => {
    const from = [...new Set(o.upstream.map(([l]) => nm.loc(l)).filter((l) => l !== loc.name))].join(", ");
    return o.kind === "make" ? "Made here" : `${o.kind === "buy" ? "Bought" : "Moved"}${from && ` from ${from}`}`;
  };
  const about = [TYPE_LABEL[loc.type], loc.region, raw.calendar && `calendar ${raw.calendar}`, raw.storage_capacity_m3 != null && `${raw.storage_capacity_m3} m³ of storage`].filter(Boolean);
  return (
    <Panel title={<><h2>{loc.name || id}</h2> <span className="muted small">{about.join(" · ")}</span></>}
      actions={<><a className="btn sm" href={href("data", "locations", id)}>Edit</a><a className="btn ghost sm" href={href("network")}>Close</a></>}>
      <div className="place" data-testid="place">
        {problems.length > 0 && <div className="place-wide">
          <h3>What is wrong here</h3>
          <ul className="plain">{problems.slice(0, 5).map((m) => <li key={m}>{nm.text(m)}</li>)}</ul>
          {problems.length > 5 && <a href={href("plan", "exceptions")}>See all {problems.length}</a>}
        </div>}
        <div>
          <h3>{loc.type === "supplier" ? "Sells" : "Products"}</h3>
          {loc.type === "supplier" ? (loc.products.length ? <ul className="plain">{loc.products.map((p) => <li key={p}>{nm.prod(p)}</li>)}</ul> : <p className="muted">Nothing yet.</p>)
            : nodes.length ? <table className="t"><tbody>{nodes.map((n) => (
              <tr key={n.product}>
                <td>{planned.has(n.product) ? <a href={href("plan", "node", id, n.product)}>{nm.prod(n.product)}</a> : nm.prod(n.product)}</td>
                <td className="muted">{n.options.length ? [...new Set(n.options.map(how))].join(", or ") : <Badge sev="error">No way to get it</Badge>}</td>
              </tr>))}</tbody></table>
            : <p className="muted">Nothing is planned here yet.</p>}
        </div>
        <div>
          <Neighbours title="Comes from" edges={net.edges.filter((e) => e.destination === id)} other="origin" />
          <Neighbours title="Goes to" edges={net.edges.filter((e) => e.origin === id)} other="destination" />
          {loc.resources.length > 0 && <><h3>Machines</h3>
            <div className="chips">{loc.resources.map((r) => <a key={r} className="chip" href={href("data", "resources", r)}>{nm.res(r)}</a>)}</div></>}
        </div>
      </div>
    </Panel>
  );
}

function Neighbours({ title, edges, other }: { title: string; edges: NetEdge[]; other: "origin" | "destination" }) {
  const nm = useNames();
  if (!edges.length) return null;
  return <>
    <h3>{title}</h3>
    <table className="t"><tbody>{edges.map((e) => (
      <tr key={e[other]}>
        <td><a href={href("network", e[other])}>{nm.loc(e[other])}</a></td>
        <td className="muted">{[e.products ? (e.products.length > 2 ? plural(e.products.length, "product") : e.products.map(nm.prod).join(", ")) : "all products",
          e.modes.map(modeWord).join(", "), e.transit_days !== null && plural(e.transit_days, "day")].filter(Boolean).join(" · ")}</td>
      </tr>))}</tbody></table>
  </>;
}

export function PlaceTip({ loc, load }: { loc: NetLocation; load: number }) {
  return (
    <div>
      <div style={{ fontWeight: 600 }}>{loc.name}</div>
      <div className="muted">{TYPE_LABEL[loc.type]}{loc.region && ` · ${loc.region}`}</div>
      <div>{plural(loc.products.length, "product")}{loc.resources.length > 0 && ` · ${plural(loc.resources.length, "machine")}`}</div>
      {load > 0 && <div>Fullest machine: {Math.round(load * 100)}% in its busiest week</div>}
    </div>
  );
}

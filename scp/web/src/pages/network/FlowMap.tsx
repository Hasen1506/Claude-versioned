// The network drawn from supplier to customer. A line is as wide as the value the plan moves along it; each place says
// the one thing to know about it. In the Water look the lines are channels and a plant fills to its fullest machine's load.
import type { ReactNode } from "react";
import type { NetEdge, NetLocation, NetworkView } from "../../api/types";
import { useTheme, type useTooltip } from "../../components/ui";
import { TYPE_LABEL, money, plural } from "../../lib/format";
import { flowKey, stackLines, type Flow, type PlaceWord } from "../../lib/flows";
import { href } from "../../lib/router";

export const TYPE_COLOR: Record<string, string> = {
  supplier: "var(--series-2)", plant: "var(--series-1)", dc: "var(--series-3)", warehouse: "var(--series-3)",
  store: "var(--series-7)", customer: "var(--series-4)",
};
const ICON: Record<string, string> = {
  supplier: "M1 5h9v7H1zM10 7h3l2 2.5V12h-5zM4 13.6a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8zM12 13.6a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8z",
  plant: "M1.5 14V6l4 2.6V6l4 2.6V2h3.5v12z",
  warehouse: "M1.5 14V6L8 2.2 14.5 6v8M4.5 14V8.5h7V14M4.5 11.2h7",
  store: "M2.5 7v7h11V7M1.5 6l1.3-3.5h10.4L14.5 6a2 2 0 0 1-4.3 0 2.2 2.2 0 0 1-4.4 0 2 2 0 0 1-4.3 0zM6.5 14v-4h3v4",
  customer: "M8 7.6a2.9 2.9 0 1 0 0-5.8 2.9 2.9 0 0 0 0 5.8zM2.5 14.2a5.5 5.5 0 0 1 11 0",
};
ICON.dc = ICON.warehouse;

const NODE_W = 206, NODE_H = 66, ROW = 82, TOP = 46;

interface Placed { loc: NetLocation; x: number; y: number; col: number }
export interface Layout { placed: Map<string, Placed>; width: number; height: number; labels: { x: number; label: string }[]; under: number }

const colName = (types: string[]) => {
  const t = [...new Set(types)];
  const labelOf = (x: string) => TYPE_LABEL[x] ?? x;
  return t.length === 1 ? `${labelOf(t[0])}s` : t.map(labelOf).join(" / ");
};

/** Columns from supplier to customer, empty ones left out, sorted so that few lines cross. */
export function layout(net: NetworkView): Layout {
  const rawByCol: NetLocation[][] = Array.from({ length: Math.max(0, ...net.locations.map((l) => l.layer)) + 1 }, () => []);
  const order = ["supplier", "plant", "warehouse", "dc", "store", "customer"];
  net.locations.forEach((l) => rawByCol[l.layer].push(l));
  const byCol = rawByCol.filter((c) => c.length > 0), n = byCol.length;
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
    const cs = sweep % 2 === 0 ? byCol.map((_, i) => i) : byCol.map((_, i) => n - 1 - i);
    for (const ci of cs) {
      const middle = (l: NetLocation) => {
        const ns = (nbrs.get(l.id) ?? []).filter((x) => pos.has(x));
        return ns.length ? ns.reduce((s, x) => s + pos.get(x)!, 0) / ns.length : pos.get(l.id)!;
      };
      byCol[ci].sort((a, b) => middle(a) - middle(b));
      assign();
    }
  }
  const rows = Math.max(1, ...byCol.map((c) => c.length));
  const gap = n > 1 ? Math.max(290, (1140 - NODE_W) / (n - 1)) : 290;
  const placed = new Map<string, Placed>(), labels: Layout["labels"] = [];
  byCol.forEach((c, ci) => {
    const x = 20 + ci * gap;
    labels.push({ x, label: colName(c.map((l) => l.type)) });
    c.forEach((loc, i) => placed.set(loc.id, { loc, x, y: TOP + ((rows - c.length) * ROW) / 2 + i * ROW, col: ci }));
  });
  // a line that passes a whole column by runs in its own lane under it
  const passing = net.edges.some((e) => (placed.get(e.destination)?.col ?? 0) - (placed.get(e.origin)?.col ?? 0) > 1);
  const bottom = TOP + rows * ROW;
  return { placed, width: Math.max(400, (n - 1) * gap + NODE_W + 40), height: bottom + (passing ? 26 : 0), labels, under: bottom + 4 };
}

/** A name on one or two lines, cut only when two are not enough. */
export function twoLines(name: string, most: number): string[] {
  if (name.length <= most) return [name];
  let cut = name.lastIndexOf(" ", most);
  if (cut < most / 3) cut = most;
  const rest = name.slice(cut).trim();
  return [name.slice(0, cut).trim(), rest.length > most ? `${rest.slice(0, most - 1).trimEnd()}…` : rest];
}

/** Water standing in a vessel `w` × `h` up to `level` of its height, with one swell on top. */
const fill = (w: number, h: number, level: number) => {
  const top = Math.min(h, Math.max(0, h * (1 - level)));
  const s = level >= 1 ? 0 : 3;
  return `M0 ${top}q${w / 4} ${-s * 2} ${w / 2} 0t${w / 2} 0V${h}H0Z`;
};

export function FlowMap({ net, lay, selected, active, edgeActive, flows, words, problems, currency, moving, zoom, tip, edgeTip, nodeTip }: {
  net: NetworkView; lay: Layout; selected?: string;
  active: (l: NetLocation) => boolean; edgeActive: (e: NetEdge) => boolean;
  flows: Map<string, Flow>; words: Map<string, PlaceWord>; problems: Map<string, string[]>;
  currency: string; moving: boolean; zoom: number;
  tip: ReturnType<typeof useTooltip>; edgeTip: (e: NetEdge) => ReactNode; nodeTip: (l: NetLocation) => ReactNode;
}) {
  const water = useTheme() === "water";
  const id = (e: NetEdge) => flowKey(e.origin, e.destination);
  const edges = net.edges.filter((e) => lay.placed.has(e.origin) && lay.placed.has(e.destination));
  const middle = (place: string) => lay.placed.get(place)!.y + NODE_H / 2;
  const ports = stackLines(edges.map((e) => ({ id: id(e), from: e.origin, to: e.destination, value: flows.get(flowKey(e.origin, e.destination))?.value ?? 0 })), middle, NODE_H - 16);
  const many = (key: "origin" | "destination", place: string) => edges.filter((e) => e[key] === place).length;
  const spreads = (e: NetEdge) => many("destination", e.destination) > many("origin", e.origin);
  const drawn = edges.map((e) => {
    const a = lay.placed.get(e.origin)!, b = lay.placed.get(e.destination)!, p = ports.get(id(e))!;
    const x1 = a.x + NODE_W, y1 = p.out.y, x2 = b.x, y2 = p.in.y, mid = (x1 + x2) / 2;
    if (b.col <= a.col) {   // back, or to a place in the same column
      const ax = a.x + NODE_W / 2, bx = b.x + NODE_W / 2, y = a.y + NODE_H, to = b.y + NODE_H;
      return { e, w: p.width, d: `M${ax} ${y}C${ax} ${y + 40} ${bx} ${to + 40} ${bx} ${to}`, label: null };
    }
    let from = y1, to = y2;
    let d = `M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
    if (b.col - a.col > 1) {
      const cols = [...lay.placed.values()].filter((q) => q.col > a.col && q.col < b.col);
      const l = Math.min(...cols.map((q) => q.x)), r = Math.max(...cols.map((q) => q.x)) + NODE_W;
      const y = Math.max(...cols.map((q) => q.y)) + NODE_H + 14 + p.width / 2;
      from = to = y;
      d = `M${x1} ${y1}C${(x1 + l) / 2} ${y1} ${(x1 + l) / 2} ${y} ${l} ${y}H${r}C${(r + x2) / 2} ${y} ${(r + x2) / 2} ${y2} ${x2} ${y2}`;
    }
    // the figure stands where the line is on its own: by the many, not by the one place they meet at
    const spread = spreads(e);
    if (spread && many("origin", e.origin) === 1 && lay.placed.get(e.origin)!.loc.type === "supplier") return { e, w: p.width, d, label: null };   // its card already says it
    // on the side the line does not bend to, unless a neighbour runs there
    const crowded = !spread && edges.some((o) => o.origin === e.origin && ports.get(id(o))!.out.y > y1);
    const under = spread ? to < y1 : from < y2 && !crowded, lift = !under && from < y2 && !spread ? 9 : 0;
    return { e, w: p.width, d, label: { x: spread ? x1 + 7 : x2 - 7, y: (spread ? y1 : y2) + (under ? p.width / 2 + 14 : -p.width / 2 - 5 - lift), end: !spread } };
  });
  return (
    <svg viewBox={`0 0 ${lay.width} ${lay.height}`} style={{ width: `${Math.round(zoom * 100)}%`, minWidth: lay.width * 0.78 * zoom }}
      role="group" aria-label="Places and what moves between them" data-testid="network-flow-svg">
      <defs><clipPath id="place-shape"><rect width={NODE_W} height={NODE_H} rx={water ? 16 : 8} /></clipPath></defs>
      {lay.labels.map((c) => <text key={c.x} className="col-label" x={c.x} y={26}>{c.label}</text>)}
      {drawn.map(({ e, w, d }) => {
        const on = edgeActive(e), flow = flows.get(flowKey(e.origin, e.destination));
        return (
          <g key={id(e)}>
            <path className={`edge ${e.kind} ${on ? "" : "dim"}`} d={d} style={{ strokeWidth: w }} />
            {moving && on && flow && (water && w > 8 ? [-0.26, 0.04, 0.3] : [0]).map((at, i) => (
              <path key={i} className={`edge-flow s${i}`} d={d} transform={`translate(0,${at * w})`} />
            ))}
            <path
              className="edge-hit"
              d={d}
              style={{ strokeWidth: Math.max(14, w) }}
              tabIndex={0}
              role="img"
              aria-label={`Lane from ${lay.placed.get(e.origin)?.loc.name || e.origin} to ${lay.placed.get(e.destination)?.loc.name || e.destination}`}
              onMouseMove={(ev) => tip.show(ev, edgeTip(e))}
              onMouseLeave={tip.hide}
              onFocus={(ev) => {
                const r = ev.currentTarget.getBoundingClientRect();
                tip.show({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }, edgeTip(e));
              }}
              onBlur={tip.hide}
            />
          </g>
        );
      })}
      {edges.length <= 16 && drawn.map(({ e, label }) => {
        const flow = flows.get(flowKey(e.origin, e.destination));
        return label && flow && flow.value > 0 && !flow.unpriced && edgeActive(e) && (
          <text key={id(e)} className="edge-word" x={label.x} y={label.y} textAnchor={label.end ? "end" : "start"}>{money(flow.value, currency)}</text>
        );
      })}
      {[...lay.placed.values()].map(({ loc, x, y }) => {
        const h = problems.get(loc.id), word = words.get(loc.id), name = twoLines(loc.name || loc.id, 23), sel = selected === loc.id;
        const more = !word?.bad && !!h?.length;
        const text = more ? plural(h!.length, "problem") : word?.text ?? plural(loc.products.length, "product");
        const bad = more || !!word?.bad, one = name.length === 1;
        return (
          <g key={loc.id} transform={`translate(${x},${y})`}><a href={sel ? href("network") : href("network", loc.id)} className={`node ${sel ? "sel" : ""} ${active(loc) ? "" : "dim"}`}
            aria-label={`${name.join(" ")} ${text}, ${(TYPE_LABEL[loc.type] ?? loc.type).toLowerCase()}`} aria-current={sel ? "true" : undefined}
            onMouseMove={(ev) => tip.show(ev, nodeTip(loc))} onMouseLeave={tip.hide}
            onFocus={(ev) => {
              const r = ev.currentTarget.getBoundingClientRect();
              tip.show({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }, nodeTip(loc));
            }}
            onBlur={tip.hide}>
            <rect className="shape" width={NODE_W} height={NODE_H} rx={water ? 16 : 8} />
            {word?.load !== undefined && <g clipPath="url(#place-shape)" aria-hidden>
              {water ? <path className="node-water" d={fill(NODE_W, NODE_H, Math.min(1, word.load))} />
                : <rect className={`node-load ${word.bad ? "bad" : ""}`} y={NODE_H - 3} width={NODE_W * Math.min(1, word.load)} height={3} />}
            </g>}
            <path className="node-icon" d={ICON[loc.type]} transform={`translate(12,${one ? 13 : 9})`} style={{ stroke: TYPE_COLOR[loc.type] }} />
            {name.map((t, i) => <text key={i} x={36} y={(one ? 27 : 20) + i * 15}>{`${t} `}</text>)}
            <text className={`sub ${bad ? "bad" : ""}`} x={36} y={one ? 45 : 53}>{text}</text>
          </a></g>
        );
      })}
    </svg>
  );
}

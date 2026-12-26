import { useEffect, useMemo, useRef, useState } from "react";
import type { Dataset, PlanResult } from "../api/types";
import { bucketWords, dayShort, qty } from "../lib/format";
import { riverOf, riverShapes } from "../lib/river";
import { useTheme } from "./ui";

/** What customers want, week by week, as one river; what the plan brings late runs red. Only the Water look draws it. */
export function River({ plan, ds }: { plan: PlanResult | null; ds: Dataset }) {
  const water = useTheme() === "water";
  const river = useMemo(() => (water && plan ? riverOf(plan, ds) : null), [water, plan, ds]);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    if (!box.current) return;
    const seen = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [water, !!river]);
  if (!water || (plan && !river)) return null;
  if (!river) return <div className="river" aria-hidden><div className="river-water" /><div className="river-words" /></div>;

  const H = 150, n = river.weeks.length, last = n - 1;
  const week = at === null ? null : Math.min(at, last);
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(w / 110))));
  const pick = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    setAt(Math.max(0, Math.min(last, Math.round(((clientX - r.left) / r.width) * last))));
  };
  const inWeek = (key: "asked" | "late", i: number) => river.bands.reduce((a, b) => a + b[key][i], 0);
  const said = week === null
    ? `${qty(river.total)} units wanted, ${river.lateTotal >= 0.5 ? `${qty(river.lateTotal)} of them late` : "all on time"}`
    : `${bucketWords(river.weeks[week])}: ${qty(inWeek("asked", week))} wanted, ${inWeek("late", week) >= 0.5 ? `${qty(inWeek("late", week))} late` : "none late"}`;
  return (
    <section className="river" aria-label="What customers want, by week" data-testid="river">
      <div className="river-water" ref={box} tabIndex={0} role="slider" aria-label="Week" aria-valuemin={1} aria-valuemax={n} aria-valuenow={(week ?? 0) + 1} aria-valuetext={said}
        onPointerMove={(e) => pick(e.clientX)} onPointerDown={(e) => pick(e.clientX)} onPointerLeave={(e) => e.pointerType === "mouse" && setAt(null)} onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          const to = { ArrowRight: (week ?? -1) + 1, ArrowUp: (week ?? -1) + 1, ArrowLeft: (week ?? 1) - 1, ArrowDown: (week ?? 1) - 1, Home: 0, End: last }[e.key];
          if (e.key === "Escape") setAt(null);
          if (to === undefined) return;
          e.preventDefault();
          setAt(Math.max(0, Math.min(last, to)));
        }}>
        {w > 0 && <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} aria-hidden>
          {riverShapes(river, w, H).map((s) => <path key={`${s.band}${s.late}`} d={s.d} className={s.late ? "late" : `b${s.band}`} />)}
          {week !== null && <line x1={(w * week) / last} x2={(w * week) / last} y1={0} y2={H} />}
        </svg>}
        <div className="river-axis" aria-hidden>{river.weeks.map((b, i) => i % every === 0 && i < n - every / 2 && <span key={b.start} style={{ left: `${(100 * i) / last}%` }}>{dayShort(b.start)}</span>)}</div>
      </div>
      <div className="river-words">
        <b role="status">{said}</b>
        <ul>{river.bands.map((b, j) => {
          const asked = week === null ? b.total : b.asked[week], late = week === null ? b.lateTotal : b.late[week];
          return <li key={b.name}><i className={`b${j}`} aria-hidden />{b.name} {qty(asked)}{late >= 0.5 && " "}{late >= 0.5 && <em>{qty(late)} late</em>}</li>;
        })}</ul>
      </div>
    </section>
  );
}

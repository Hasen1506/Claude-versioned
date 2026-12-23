import type { Dataset, PromiseResult } from "../api/types";
import { day, qty } from "../lib/format";
import { namesOf } from "../lib/names";
import { Badge } from "./ui";

/** Saved promises the plan could no longer keep once the order is taken. */
export function Breaks({ ds, of }: { ds: Dataset; of: PromiseResult["breaks"] | undefined }) {
  if (!of?.length) return null;
  const nm = namesOf(ds);
  return <div className="banner error" role="alert"><Badge sev="error">Breaks {of.length === 1 ? "a promise" : `${of.length} promises`}</Badge>
    <div>{of.map((b) => <div key={b.order}><b>{b.order}</b>: {qty(b.qty)} {nm.prod(b.product)} promised to {nm.loc(b.location)} for {day(b.date)} would come late. <span className="small">{nm.text(b.reason)}</span></div>)}</div></div>;
}

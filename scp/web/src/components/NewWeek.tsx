import type { Dataset } from "../api/types";
import { plural } from "../lib/format";
import { daysOld } from "../lib/newWeek";
import { href } from "../lib/router";
import { localToday } from "../lib/today";
import { useReadOnly } from "../state/store";

/** A plan goes stale with the stock it started from. Said wherever the plan is read: people open the page they work on. */
export function NewWeek({ ds }: { ds: Dataset }) {
  const start = ds.settings.planning_start, days = daysOld(start, localToday()), viewer = useReadOnly();
  if (!days || !(ds.locations ?? []).length) return null;
  const posts = (ds.movements ?? []).some((m) => m.date >= start);   // what happened since is already posted here
  return <div className="banner info" role="status" data-testid="plan-age">
    <span><b>A new week should start: this plan is from {plural(days, "day")} ago.</b>{" "}
      {viewer ? "Ask a planner to start it." : posts ? "The goods posted since then count once it does." : "Bring in today's stock, sales and open orders to plan from now."}</span>
    {!viewer && <a className="btn sm" href={posts ? href("execution", "roll") : href("start")}>{posts ? "Start a new week" : "Update it"}</a>}
  </div>;
}

import { api } from "../api/client";
import type { Dataset, RollReport } from "../api/types";
import { confirmAction } from "./confirmController";
import { day, plural } from "./format";
import { store } from "../state/store";

/** `next` is `was` with changes made to it. When its plan starts later than `was` did, the days in between are over: the
 *  server closes them as "Start a new week" does, so their forecast is not planned again. When it starts earlier, the
 *  weeks closed since are open again, with their forecast. */
export async function withDaysOver(was: Dataset, next: Dataset): Promise<{ dataset: Dataset; says: string }> {
  const from = was.settings.planning_start, to = next.settings.planning_start;
  if (to === from) return { dataset: next, says: "" };
  const r = await api.roll({ ...next, settings: { ...next.settings, planning_start: from } }, to);
  return { dataset: r.dataset, says: startSays(r.report) };
}

/** What another first day does to the forecast. */
function startSays(r: RollReport): string {
  if (r.to_date < r.from_date) {
    const kept = r.warnings.find((w) => w.includes("is not kept any more"));
    return [r.forecast_back ? `${plural(r.forecast_back, "forecast period")} from before ${day(r.from_date)} ${r.forecast_back === 1 ? "comes" : "come"} back into the plan.` : "",
      r.forecast_regrown ? `${plural(r.forecast_regrown, "forecast period")} under way ${r.forecast_regrown === 1 ? "is" : "are"} counted from the earlier day again, with what belongs to those days.` : "", kept ?? ""].filter(Boolean).join(" ") || "No forecast changes.";
  }
  const over = r.forecast_dropped, cut = r.forecast_prorated;
  if (!over && !cut) return `The days before ${day(r.to_date)} are over. No forecast is dropped.`;
  return `The days before ${day(r.to_date)} are over: ${[over && `the forecast of ${plural(over, "period")} is dropped`, cut && `${plural(cut, "period")} under way ${cut === 1 ? "keeps" : "keep"} what is left of ${cut === 1 ? "it" : "them"}`].filter(Boolean).join(", and ")}, as when you start a new week. Going back to ${day(r.from_date)} brings it back.`;
}

/** An edit of the settings, the plan's first day with them. Another first day is asked first, and says what goes or comes
 *  back. True when it was taken; else the store says why, or the person kept the old one. */
export async function saveSettings(edit: (d: Dataset) => void): Promise<boolean> {
  const was = store.get().dataset!, next = structuredClone(was);
  edit(next);
  const from = was.settings.planning_start, to = next.settings.planning_start;
  if (from === to) return store.update(edit);
  const { dataset, says } = await withDaysOver(was, next);
  if (!(await confirmAction({ title: `Start the plan on ${day(to)}?`, message: `It starts on ${day(from)} now. ${says}`, confirmLabel: "Start on this day", cancelLabel: `Keep ${day(from)}` }))) return false;
  store.replace(dataset, was);
  return true;
}

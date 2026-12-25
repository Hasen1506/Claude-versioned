// Times, colours and names the parts of the shop-floor schedule share.
import type { ScheduleResult } from "../../api/types";

/** The schedule on the page as the engine takes it back: every machine's sequence (realised order and machine), what waits for a
 *  time set by hand, and what the planner let start early, so that it comes out with the same dates. */
export const shown = (res: ScheduleResult) => ({ sequence: Object.fromEntries(res.resources.map((r) => [r.id, r.sequence])), hold: res.holds, as_run: res.as_run });

export const RULE_NAME: Record<string, string> = {
  plan: "As planned", edd: "Earliest due date", spt: "Shortest job first", slack: "Least slack", cr: "Critical ratio", campaign: "Campaigns",
  backward: "Backward (just in time)", improve: "Improve",
};

// ---- time helpers: engine times are clock hours from the origin (planning start, 00:00). They are the factory's own
// clock, wherever the page is read, so they are kept and printed as UTC, never in the reader's time zone.
export const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function clock(origin: string, h: number): Date {
  return new Date(Date.parse(`${origin.slice(0, 10)}T00:00:00Z`) + h * 3600_000);
}
export const clockDay = (d: Date) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
export function when(origin: string, h: number): string {
  const d = clock(origin, h);
  return `${WD[d.getUTCDay()]} ${clockDay(d)} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}
export function hours(h: number): string {
  const a = Math.abs(h);
  const s = a >= 48 ? `${(a / 24).toFixed(1)} d` : `${a.toFixed(a < 10 ? 1 : 0)} h`;
  return h < 0 && parseFloat(s) > 0 ? `−${s}` : s;   // nothing is not less than nothing
}

/** Setup groups get categorical hues in a fixed (alphabetical) order, so colour follows the group. */
export function groupColors(res: ScheduleResult): Record<string, string> {
  const groups = [...new Set(res.ops.map((o) => o.group))].sort();
  return Object.fromEntries(groups.map((g, i) => [g, i < 7 ? `var(--gantt-${i + 1})` : "var(--surface-3)"]));
}

/** What became of a step that was put before or after others on a machine: whether it is there, and whether it starts at another time. */
export function outcome(was: ScheduleResult, now: ScheduleResult, key: string, machine: string, wanted: string[]): string {
  const got = now.resources.find((r) => r.id === machine)?.sequence ?? [], at = wanted.indexOf(key), i = got.indexOf(key), run = (k: string) => k.slice(0, k.lastIndexOf(":"));
  const first = wanted.slice(at + 1).filter((k) => got.includes(k) && got.indexOf(k) < i), later = wanted.slice(0, at).filter((k) => got.indexOf(k) > i);
  const starts = (res: ScheduleResult) => res.ops.find((o) => o.key === key)?.setup_start ?? 0, on = when(now.origin ?? "", starts(now)), same = Math.abs(starts(now) - starts(was)) < 0.01;
  if (first.length) return `It could not go there: ${run(first[first.length - 1])} still runs before it. It ${same ? "still starts" : "starts"} on ${on}.`;
  if (later.length) return `It could not go there: ${run(later[0])} still runs after it. It ${same ? "still starts" : "starts"} on ${on}.`;
  return same ? `It still starts on ${on}: it was not the order on this machine that held it.` : `It starts on ${on}.`;
}

export type Move = (key: string, to: string, before: string | null, holdHour?: number | null) => void;

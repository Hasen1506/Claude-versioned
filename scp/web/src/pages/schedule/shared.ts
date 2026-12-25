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

export type Move = (key: string, to: string, before: string | null, holdHour?: number | null) => void;

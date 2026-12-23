// Times, colours and names the parts of the shop-floor schedule share.
import type { ScheduleResult } from "../../api/types";

type Seqs = Record<string, string[]>;

/** The schedule on the page as the engine takes it back: every machine's sequence (realised order and machine). */
export const sequences = (res: ScheduleResult): Seqs => Object.fromEntries(res.resources.map((r) => [r.id, r.sequence]));

export const RULE_NAME: Record<string, string> = {
  edd: "Earliest due date", spt: "Shortest job first", slack: "Least slack", cr: "Critical ratio", campaign: "Campaigns",
  backward: "Backward (just in time)", optimize: "Improved by search",
};

// ---- time helpers: engine times are clock hours from the origin (planning start, 00:00) -----------
export const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function clock(origin: string, h: number): Date {
  return new Date(new Date(origin).getTime() + h * 3600_000);
}
export function when(origin: string, h: number): string {
  const d = clock(origin, h);
  return `${WD[d.getDay()]} ${d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" })} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function hours(h: number): string {
  const a = Math.abs(h);
  const s = a >= 48 ? `${(a / 24).toFixed(1)} d` : `${a.toFixed(a < 10 ? 1 : 0)} h`;
  return h < 0 ? `−${s}` : s;
}

/** Setup groups get categorical hues in a fixed (alphabetical) order, so colour follows the group. */
export function groupColors(res: ScheduleResult): Record<string, string> {
  const groups = [...new Set(res.ops.map((o) => o.group))].sort();
  return Object.fromEntries(groups.map((g, i) => [g, i < 7 ? `var(--gantt-${i + 1})` : "var(--surface-3)"]));
}

export type Move = (key: string, to: string, before: string | null, holdHour?: number | null) => void;

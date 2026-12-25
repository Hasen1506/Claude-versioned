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

/** What became of a step that was put before or after others on a machine: whether it is there, or which run keeps it from
 *  there and why, and whether it starts at another time. */
export function outcome(was: ScheduleResult, now: ScheduleResult, key: string, machine: string, wanted: string[]): string {
  const got = now.resources.find((r) => r.id === machine)?.sequence ?? [], at = wanted.indexOf(key), i = got.indexOf(key), run = (k: string) => k.slice(0, k.lastIndexOf(":"));
  const first = wanted.slice(at + 1).filter((k) => got.includes(k) && got.indexOf(k) < i), later = wanted.slice(0, at).filter((k) => got.indexOf(k) > i);
  const starts = (res: ScheduleResult) => res.ops.find((o) => o.key === key)?.setup_start ?? 0, on = when(now.origin ?? "", starts(now)), same = Math.abs(starts(now) - starts(was)) < 0.01;
  // a run can't start before the runs that make its parts, nor what goes into those
  const makers = new Map(now.orders.map((o) => [o.id, o.made_from ?? []])), into = (id: string, seen = new Set<string>()): Set<string> => {
    for (const m of makers.get(id) ?? []) if (!seen.has(m)) into(m, seen.add(m));
    return seen;
  };
  const me = run(key), mine = into(me), maker = first.map(run).reverse().find((id) => mine.has(id)), user = later.map(run).find((id) => into(id).has(me)), starting = `It ${same ? "still starts" : "starts"} on ${on}.`;
  const how = (from: string, of: string) => (makers.get(of)?.includes(from) ? "makes parts of" : "makes what goes into the parts of");
  if (maker) return `It could not go there: ${maker} ${how(maker, me)} ${me} and has to run before it. ${starting}`;
  if (user) return `It could not go there: ${me} ${how(me, user)} ${user} and has to run before it. ${starting}`;
  if (first.length) return `It could not go there: ${run(first[first.length - 1])} still runs before it. ${starting}`;
  if (later.length) return `It could not go there: ${run(later[0])} still runs after it. ${starting}`;
  if (!same) return starting;
  // in its place, at the same hour: what holds it is the last thing it waits for, unless the machine is still taken after that
  const op = now.ops.find((o) => o.key === key), order = now.orders.find((o) => o.id === me);
  if (!op || !order) return starting;
  const before = now.ops.filter((o) => o.order === me && o.seq < op.seq).sort((a, b) => b.end - a.end)[0], waits: [number, string][] = [[order.parts_ready, `its parts are not all there before ${when(now.origin ?? "", order.parts_ready)}`],
    [order.release, `it is not released before ${when(now.origin ?? "", order.release)}`], ...(before ? [[before.end, `its step ${before.seq} ends on ${when(now.origin ?? "", before.end)}`] as [number, string]] : []),
    ...(order.hold ? [[order.hold, "it waits for the time set by hand"] as [number, string]] : [])];
  const [at0, why] = waits.filter(([hr]) => hr <= op.setup_start + 0.01).sort((a, b) => a[0] - b[0]).at(-1) ?? [0, ""];
  const taken = now.ops.filter((o) => o.resource === op.resource && o.unit === op.unit && o.key !== key && o.end > at0 + 0.01 && o.end <= op.setup_start + 0.01).sort((a, b) => b.end - a.end)[0];
  return taken ? `It still starts on ${on}, after ${taken.order} on the same machine.` : at0 > 0 && op.setup_start - at0 < 96 ? `It still starts on ${on}: ${why}.` : starting;
}

export type Move = (key: string, to: string, before: string | null, holdHour?: number | null) => void;

/** Outside work: goods a supplier ships for us (dropship.ts) and work a supplier does on our parts (jobwork.ts). */
import type { Dataset, S } from "../types.ts";
import { DROPSHIP, dropShipView } from "./dropship.ts";
import { JOBWORK, jobWorkView, type Done } from "./jobwork.ts";
import { isDay, no, today } from "./say.ts";
export { getOutsideParts } from "./jobwork.ts";

export const outsideView = (ds: Dataset, asOf?: string | null): S["OutsideView"] => ({ drop_ship: dropShipView(ds, asOf || undefined), job_work: jobWorkView(ds, asOf || undefined) });

const ACTIONS: Record<string, (ds: Dataset, q: Record<string, never>, on: string) => Done> = { ...DROPSHIP, ...JOBWORK };

export function outsideAction(ds: Dataset, action: string, q: object): Done {
  const act = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : no(`Outside work has no step "${action}".`), day = (q as { date?: string | null }).date;
  if (day && !isDay(day)) no(`${day} is not a date.`);
  return act(ds, q as Record<string, never>, day || today(ds));
}

// Overtime is one switch, shown in the planning settings, on the Schedule and above the weekly load: older companies can have it
// on in either of two places, and turning it off has to turn it off in both.
import type { Dataset } from "../api/types";

export const overtimeOn = (ds: Dataset): boolean => !!(ds.settings.capacity_overtime || ds.scheduling?.overtime);

export function setOvertime(d: Dataset, on: boolean): void {
  d.settings.capacity_overtime = on;
  if (d.scheduling) d.scheduling.overtime = on;
}

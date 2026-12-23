import { api } from "../api/client";
import type { Dataset } from "../api/types";
import { store } from "../state/store";

/** `next` is `was` with changes made to it. When its plan starts later than `was` did, the days in between are over: the
 *  server closes them as "Start a new week" does, so their forecast is not planned again. */
export async function withDaysOver(was: Dataset, next: Dataset): Promise<Dataset> {
  const from = was.settings.planning_start, to = next.settings.planning_start;
  if (!(to > from)) return next;
  return (await api.roll({ ...next, settings: { ...next.settings, planning_start: from } }, to)).dataset;
}

/** An edit of the settings, the plan's first day with them. True when it was taken; else the store says why. */
export async function saveSettings(edit: (d: Dataset) => void): Promise<boolean> {
  const was = store.get().dataset!, next = structuredClone(was);
  edit(next);
  if (!(next.settings.planning_start > was.settings.planning_start)) return store.update(edit);
  store.replace(await withDaysOver(was, next), was);
  return true;
}

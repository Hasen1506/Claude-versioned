import type { Dataset } from "../api/types";
import { api } from "../api/client";
import { store } from "../state/store";
import { mayLeave } from "./leaving";

/** Opens a new company: kept on the server for someone signed in, in this browser otherwise. False when the planner moved
 *  on to something else meanwhile. Throws when the server would not keep it; nothing is opened then. */
export async function openNewCompany(ds: Dataset, signedIn: boolean): Promise<boolean> {
  if (!(await mayLeave(ds.settings.company_name || "the new company"))) return false;
  const context = store.captureContext();
  if (!signedIn) { store.load(ds); return true; }
  const meta = await api.createCompany(ds, "created");
  if (!store.currentContext(context, true)) return false;
  const doc = await api.company(meta.id);
  if (!store.currentContext(context, true)) return false;
  store.openCompany(doc, context);
  return true;
}

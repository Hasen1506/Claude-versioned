import { confirmAction } from "../components/ConfirmDialog";
import { isModified, store, unsaved } from "../state/store";

/** The open company has changes the server (or the open plan version) did not get. */
export const lost = () => { const s = store.get(); return unsaved(s) || (!!s.company && !s.company.live && isModified(s)); };

/** Asked before something else takes the place of the open company (`to`: what opens; without it the company is
 *  closed). True when everything is saved, or the planner goes on; what was not saved is then kept in this browser. */
export async function mayLeave(to?: string): Promise<boolean> {
  for (let i = 0; i < 2 && unsaved(store.get()); i++) await store.saveNow();
  if (!lost()) return true;
  const name = store.get().company!.name;
  return confirmAction({
    title: to ? "Open another company?" : `Close ${name}?`,
    message: `${name} has changes that are not saved. ${to ? `If you open ${to}` : "If you close it"} now, a copy with your changes stays in this browser, in the company menu, and ${name} on the server does not get them.`,
    confirmLabel: to ? "Open anyway" : "Close anyway",
    tone: "danger",
  });
}

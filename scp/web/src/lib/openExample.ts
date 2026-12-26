// Open an example company from a page outside the app: ask about unsaved work, load it, plan it, go to its Home.
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { store } from "../state/store";
import { mayLeave } from "./leaving";
import { go } from "./router";

export const FLAGSHIP = "chennai_port_pumps";

export function useOpenExample(locked: boolean) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const asked = useRef(0);
  useEffect(() => () => { asked.current++; }, []);
  const open = async (id: string) => {
    if (locked) { go("account"); return; }
    if (!(await mayLeave("the example"))) return;
    const context = store.captureContext(), mine = ++asked.current;
    setBusy(id);
    setFailed(null);
    try {
      const ds = await api.example(id);
      if (mine !== asked.current || !store.currentContext(context, true)) return;
      store.load(ds, null, true);
      go("home");
      void store.planAll();
    } catch (e) {
      if (mine === asked.current) setFailed(`The example did not open: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (mine === asked.current) setBusy(null);
    }
  };
  return { open, busy, failed };
}

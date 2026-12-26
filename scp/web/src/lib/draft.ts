// What someone has typed into a form that is not saved yet. A link and the browser's Back button take the page away;
// coming back finds the form as it was left. Kept in memory only, per company: gone with the tab, never on the disk.
// Never use it for a password.
import { useCallback, useState } from "react";
import { store } from "../state/store";

const kept = new Map<string, unknown>();

// Signed out, or somebody else signed in on this computer: what was half typed was not theirs.
let who = store.get().session?.user.id;
store.subscribe(() => {
  const now = store.get().session?.user.id;
  if (who && now !== who) kept.clear();
  who = now;
});

const keyOf = (name: string) => { const s = store.get(); return `${s.company?.id ?? s.dataset?.settings.company_name ?? ""}|${name}`; };

/** useState for a form field that outlives its page. `fits` refuses a draft the company's data has left behind. */
export function useDraft<T>(name: string, initial: T | (() => T), fits?: (v: T) => boolean): [T, (v: T | ((prev: T) => T)) => void] {
  const key = keyOf(name);
  const [value, setValue] = useState<T>(() => {
    if (kept.has(key) && (!fits || fits(kept.get(key) as T))) return kept.get(key) as T;
    return typeof initial === "function" ? (initial as () => T)() : initial;
  });
  const set = useCallback((v: T | ((prev: T) => T)) => setValue((prev) => {
    const next = typeof v === "function" ? (v as (prev: T) => T)(prev) : v;
    kept.set(key, next);
    return next;
  }), [key]);
  return [value, set];
}

/** The form was sent or thrown away: every field whose name starts with this begins afresh the next time. */
export function forgetDrafts(prefix: string) {
  const start = keyOf(prefix);
  for (const k of [...kept.keys()]) if (k.startsWith(start)) kept.delete(k);
}

import { useSyncExternalStore } from "react";

let list: HTMLElement | null = null;
const subs = new Set<() => void>();
const setList = (el: HTMLElement | null) => { list = el; subs.forEach((f) => f()); };

/** After a row is picked: if its detail is below the fold, go to it and remember the row to come back to. */
export function showDetail(row: HTMLElement) {
  setTimeout(() => {
    const split = row.closest<HTMLElement>(".split");
    const detail = split ? [...split.children].find((c) => !c.contains(row)) as HTMLElement | undefined
      : document.querySelector<HTMLElement>("main [data-detail]");
    if (!detail || !detail.isConnected || detail.contains(row)) return;
    const top = detail.getBoundingClientRect().top;
    if (top >= 0 && top < innerHeight * 0.6) return;
    detail.tabIndex = -1;
    detail.focus({ preventScroll: true });
    detail.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setList(row);
  }, 60);
}
export const forgetList = () => { if (list) setList(null); };

export function BackToList() {
  const row = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => list);
  if (!row) return null;
  return <button type="button" className="btn back-to-list" onClick={() => {
    if (row.isConnected) { row.scrollIntoView({ block: "center" }); row.querySelector<HTMLElement>(".row-pick")?.focus({ preventScroll: true }); }
    setList(null);
  }}>↑ Back to the list</button>;
}

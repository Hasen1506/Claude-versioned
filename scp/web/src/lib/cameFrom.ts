// The page someone was on before a link inside a page took them to another one. The bar above the page offers the way
// back; the menu, the tabs and the browser's own Back are the reader's own choice and offer nothing.
import { useSyncExternalStore } from "react";

export interface Origin { hash: string; page: string }
let last: Origin | null = null;     // the page before this one, however it was left
let offer: Origin | null = null;    // the same, when a link or button inside a page did it
const subs = new Set<() => void>();
const tell = () => subs.forEach((f) => f());
const pageOf = (hash: string) => hash.replace(/^#?\/?/, "").split("/")[0] || "home";
const hashOf = (url: string) => (url.includes("#") ? `#${url.split("#")[1]}` : "#/");

if (typeof window !== "undefined") {
  let inside = false;
  const pressed = (e: Event) => { inside = !!(e.target as Element | null)?.closest?.("main") && !(e.target as Element).closest(".section-tabs, .cameback"); };
  window.addEventListener("pointerdown", pressed, true);
  window.addEventListener("keydown", pressed, true);
  window.addEventListener("hashchange", (e) => {
    const from = hashOf(e.oldURL), to = hashOf(e.newURL);
    if (pageOf(from) === pageOf(to)) return;
    last = { hash: from, page: pageOf(from) };
    const start = from === "#/" || from === "#";     // the landing page is not a task to go back to
    offer = inside && !start && offer?.hash !== to ? last : null;
    inside = false;
    tell();
  });
}

export const cameFrom = () => last;
export const useBackOffer = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => offer);

// The planner's keyboard: one key or two, off while typing or while a dialog is open, and off altogether for someone
// whose speech or switch software types letters (WCAG 2.1.4).
import { closestFromTarget, isEditableTarget } from "./domGuards";
import { go } from "./router";

export const PLACES: [key: string, label: string, ...route: string[]][] = [
  ["h", "Home", "home"], ["w", "This week's orders", "plan", "week"], ["p", "Supply plan", "plan"], ["d", "Demand forecast", "demand"],
  ["l", "Machine load", "capacity"], ["s", "Shop-floor schedule", "schedule"], ["c", "Customer orders", "selling"], ["b", "Buying", "buying"],
  ["k", "Stock and actuals", "execution"], ["m", "Map", "network"], ["u", "Set up", "setup"],
];
const OFF = "scp.keys.off", ROWS = "scp.rows";
const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* for this visit only */ } };

export const keysOn = () => read(OFF) !== "1";
export const setKeysOn = (on: boolean) => write(OFF, on ? null : "1");
export const compactRows = () => document.documentElement.dataset.rows === "compact";
export function setCompactRows(on: boolean) {
  if (on) document.documentElement.dataset.rows = "compact"; else delete document.documentElement.dataset.rows;
  write(ROWS, on ? "compact" : null);
}
export const restoreRows = () => { if (read(ROWS) === "compact") document.documentElement.dataset.rows = "compact"; };

const seen = (e: Element) => e.getClientRects().length > 0;
/** What a row opens: its own button or link, else its tick box, else the first thing in it that takes the focus. */
const handle = (tr: Element) => [".row-pick", "a[href]", 'input[type="checkbox"]', "button, input, select"].map((q) => [...tr.querySelectorAll<HTMLElement>(q)].find((e) => seen(e) && !(e as HTMLButtonElement).disabled)).find(Boolean) ?? null;

/** Focus the next or previous row of the list in use: the one with the focus in it, else the first on the page. */
export function moveRow(by: 1 | -1): boolean {
  const at = document.activeElement?.closest("table.t tbody tr");
  const table = at?.closest("table.t") ?? [...document.querySelectorAll("main table.t")].find((t) => seen(t) && [...t.querySelectorAll("tbody tr")].some(handle));
  const rows = table ? [...table.querySelectorAll("tbody tr")].filter((r) => seen(r) && handle(r)) : [];
  if (!rows.length) return false;
  const to = at ? rows[rows.indexOf(at) + by] : rows[0];
  if (!to) return true;
  handle(to)!.focus();
  to.scrollIntoView({ block: "nearest" });
  return true;
}
function tickRow(): boolean {
  const box = document.activeElement?.closest("table.t tbody tr")?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)');
  box?.click();
  return !!box;
}

export function installKeys(does: { help: () => void; search: () => void; plan: () => void }): () => void {
  let first = -Infinity;   // when "g" was pressed: the letter after it says where to
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !keysOn()) return;
    // a tick box is no place to type in, and the row keys land on it
    const typing = isEditableTarget(e.target) && !closestFromTarget(e.target, 'input[type="checkbox"], input[type="radio"]');
    if (typing || document.querySelector('[aria-modal="true"]')) return;
    const waiting = performance.now() - first < 1500;
    first = -Infinity;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const place = waiting && PLACES.find(([k]) => k === key);
    let did = true;
    if (place) go(...place.slice(2));
    else if (key === "g") first = performance.now();
    else if (key === "?") does.help();
    else if (key === "/") does.search();
    else if (key === "r") does.plan();
    else if (key === "j") did = moveRow(1);
    else if (key === "k") did = moveRow(-1);
    else if (key === "x") did = tickRow();
    else did = false;
    if (did) e.preventDefault();
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

// Which copy in a Google account belongs to the open company, and when this browser last saw it. Without this an older
// device would write its old copy over a newer one.
const KEY = "scp.google_copies";
type Seen = Record<string, string>;

const all = (): Seen => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Seen; } catch { return {}; }
};
export const seenCopy = (id: string): string | null => all()[id] ?? null;
export function noteCopy(id: string, updatedAt: string): void {
  try { localStorage.setItem(KEY, JSON.stringify({ ...all(), [id]: updatedAt })); } catch { /* storage full: the next save asks */ }
}

/** True when the stored copy may hold work this browser never saw. */
export function newerThanSeen(storedAt: string, seenAt: string | null | undefined): boolean {
  return !seenAt || Date.parse(storedAt) > Date.parse(seenAt);
}

/** The first of these that says something, as long as a Google account takes it: the rules there refuse a name of spaces only. */
export const filled = (most: number, ...texts: (string | null | undefined)[]): string => (texts.map((t) => t?.trim()).find(Boolean) ?? "").slice(0, most);

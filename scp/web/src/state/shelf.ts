import type { Dataset } from "../api/types";
import { readKept, writeKept } from "./undoStore";

// One company is open at a time. For someone not signed in it lives only in this browser, so opening another one used
// to destroy it. What is replaced goes on this shelf instead, and can be opened again from the company menu.

const INDEX = "shelf";
const KEEP = 8;

/** `of`: the person (user id) whose copy of a company on the server this is, with changes the server did not get. Only
 *  they are shown it. */
export interface Shelved { id: string; name: string; at: string; products: number; of?: string }

let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
};

export const shelved = (user?: string) => inTurn(async () => ((await readKept<Shelved[]>(INDEX)) ?? []).filter((x) => !x.of || x.of === user));

/** Puts a company on the shelf; the oldest leaves when there are more than KEEP. */
export function shelve(ds: Dataset, of?: string, at = new Date().toISOString()): Promise<void> {
  return inTurn(async () => {
    const now = (await readKept<Shelved[]>(INDEX)) ?? [];
    const it: Shelved = { id: `shelf:${at}:${now.length}`, name: ds.settings.company_name, at, products: ds.products?.length ?? 0, ...(of ? { of } : {}) };
    const list = [it, ...now];
    await writeKept([[it.id, ds], [INDEX, list.slice(0, KEEP)], ...list.slice(KEEP).map((x) => [x.id, undefined] as [string, undefined])]);
  });
}

/** Takes a company off the shelf. */
export function unshelve(id: string): Promise<Dataset | null> {
  return inTurn(async () => {
    const ds = (await readKept<Dataset>(id)) ?? null;
    const now = (await readKept<Shelved[]>(INDEX)) ?? [];
    await writeKept([[id, undefined], [INDEX, now.filter((x) => x.id !== id)]]);
    return ds;
  });
}

/** Signing out: a person's copies of companies on the server leave this browser with them. */
export function dropCopiesOf(user: string): Promise<void> {
  return inTurn(async () => {
    const now = (await readKept<Shelved[]>(INDEX)) ?? [], gone = now.filter((x) => x.of === user);
    if (gone.length) await writeKept([...gone.map((x) => [x.id, undefined] as [string, undefined]), [INDEX, now.filter((x) => x.of !== user)]]);
  });
}

import type { GoodsMovement } from "../api/types";

/** A movement that puts another one right carries the number of the one it takes back, in its note. */
export const takesBack = (m: GoodsMovement): string | null => m.reversal_of ?? /^Reversal of (.+)$/.exec(m.note ?? "")?.[1] ?? null;
/** Every movement that was taken back. */
export const takenBack = (all: GoodsMovement[] | undefined): Set<string> => new Set((all ?? []).map(takesBack).filter((x): x is string => !!x));

export const TYPE_TEXT: Record<string, string> = { transfer_out: "transfer out", adjustment: "count difference", status: "stock change", return: "back to supplier" };
/** The journal as it is read: what each line was, with a reversal called one and filed under what it takes back. */
export function journalLines(all: GoodsMovement[] | undefined): { m: GoodsMovement; type: string; what: string; reverses: string | null; reversed: boolean; canReverse: boolean }[] {
  const gone = takenBack(all), byId = new Map((all ?? []).map((m) => [m.id, m]));
  return (all ?? []).map((m) => {
    const reverses = takesBack(m), type = (reverses && byId.get(reverses)?.type) || m.type, name = TYPE_TEXT[type] ?? type, reversed = gone.has(m.id);
    // a stock change is put right by changing the stock again, never by a reversal
    return { m, type, what: reverses ? `${name} taken back` : name, reverses, reversed, canReverse: !reverses && !reversed && m.type !== "status" };
  });
}

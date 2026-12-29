/** Whether a typed exchange rate can be right. No imports: the page asks with it before it sends, the server after. */

/** A quarter up or down: more than a currency moves between an order and its payment, less than a slipped decimal point. */
const FAR = 1.25;
/** The nearest rate known when `given` is far from every one of them, else null. With none known there is nothing to compare. */
export function farFrom(given: number, known: (number | null | undefined)[]): number | null {
  if (!Number.isFinite(given) || given <= 0) return null;
  const off = (r: number) => Math.max(given / r, r / given);
  const rates = known.filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > 0).sort((a, b) => off(a) - off(b));
  return rates.length && off(rates[0]) > FAR ? rates[0] : null;
}
export const rateDoubt = (given: number, known: number, currency: string, home: string) => `${given} ${home} for 1 ${currency} is far from the ${known} known here.`;

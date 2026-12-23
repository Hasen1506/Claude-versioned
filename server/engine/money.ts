/** Rounds money to the smallest unit of its currency: 2 decimals for the rupee, 3 for the Kuwaiti dinar, none for the yen. */
export function moneyRounder(currency: string): (n: number) => number {
  let digits = 2;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { /* not an ISO code: two decimals */ }
  const f = 10 ** digits;
  return (n) => Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
}

/** The days in payment terms that are only written out: "Net 45" is 45, "2/10 net 30" is 30, "Cash on delivery" is 0,
 *  and without a number 30. */
export function readDays(terms: string): number {
  const net = /net\D*(\d+)/i.exec(terms)?.[1] ?? terms.match(/\d+/g)?.at(-1);
  return net ? Number(net) : /\bcod\b|cash on|immediate|prepa|advance|at once/i.test(terms) ? 0 : 30;
}

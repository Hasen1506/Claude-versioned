/** Minor-unit decimal digits for an ISO currency code (2 for INR, 3 for KWD, 0 for JPY; defaults to 2 on unknown codes). */
export function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch { /* not an ISO code: two decimals */
    return 2;
  }
}

/** Rounds money to the smallest unit of its currency: 2 decimals for the rupee, 3 for the Kuwaiti dinar, none for the yen. */
export function moneyRounder(currency: string): (n: number) => number {
  const digits = currencyDigits(currency);
  const f = 10 ** digits;
  return (n) => {
    if (!Number.isFinite(n)) return n;
    const scaled = Math.abs(n) * f;
    // Scale the epsilon guard with magnitude so binary float drift (e.g. 35.855 * 100 === 3585.4999999999995) rounds half away from zero.
    const rounded = (Math.sign(n) * Math.round(scaled + Math.max(Number.EPSILON, scaled * 8 * Number.EPSILON))) / f;
    return rounded === 0 ? 0 : rounded;
  };
}

/** The days in payment terms that are only written out: "Net 45" is 45, "2/10 net 30" is 30, "Cash on delivery" is 0,
 *  and without a number 30. */
export function readDays(terms: string): number {
  const net = /net\D*(\d+)/i.exec(terms)?.[1] ?? terms.match(/\d+/g)?.at(-1);
  return net ? Number(net) : /\bcod\b|cash on|immediate|prepa|advance|at once/i.test(terms) ? 0 : 30;
}

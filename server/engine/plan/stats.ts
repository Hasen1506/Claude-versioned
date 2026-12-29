// The distribution functions safety stock needs (Python: statistics.NormalDist and scipy.stats).

export function lgamma(x: number): number {
  // Lanczos, g = 7
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  const z = x - 1;
  let s = c[0];
  for (let i = 1; i < 9; i++) s += c[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(s);
}

/** Regularised incomplete gamma: [P(a, x), Q(a, x)], the smaller one computed directly. */
function incGamma(a: number, x: number): [number, number] {
  if (x <= 0) return [0, 1];
  const front = Math.exp(a * Math.log(x) - x - lgamma(a));
  if (x < a + 1) {
    let term = 1 / a;
    let sum = term;
    for (let n = 1; n < 10_000; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-17) break;
    }
    return [sum * front, 1 - sum * front];
  }
  let b = x + 1 - a;
  let c = 1e300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 10_000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-17) break;
  }
  return [1 - front * h, front * h];
}

export const normalPdf = (x: number): number => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
export function normalCdf(x: number): number {
  const q = incGamma(0.5, (x * x) / 2)[1] / 2;
  return x < 0 ? q : 1 - q;
}

/** Wichura's AS241, as CPython's NormalDist.inv_cdf. */
export function normalInv(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    throw new RangeError(`normalInv probability must be strictly between 0 and 1, got ${p}`);
  }
  const q = p - 0.5;
  if (Math.abs(q) <= 0.425) {
    const r = 0.180625 - q * q;
    const num = (((((((2.5090809287301226727e3 * r + 3.3430575583588128105e4) * r + 6.7265770927008700853e4) * r +
      4.5921953931549871457e4) * r + 1.3731693765509461125e4) * r + 1.9715909503065514427e3) * r + 1.3314166789178437745e2) * r +
      3.387132872796366608e0) * q;
    const den = (((((((5.226495278852545925e3 * r + 2.8729085735721942674e4) * r + 3.9307895800092710610e4) * r +
      2.1213794301586595867e4) * r + 5.3941960214247511077e3) * r + 6.8718700749205790830e2) * r + 4.2313330701600911252e1) * r + 1);
    return num / den;
  }
  let r = Math.sqrt(-Math.log(q <= 0 ? p : 1 - p));
  let num: number, den: number;
  if (r <= 5) {
    r -= 1.6;
    num = (((((((7.7454501427834140764e-4 * r + 2.27238449892691845833e-2) * r + 2.4178072517745061177e-1) * r +
      1.27045825245236838258e0) * r + 3.64784832476320460504e0) * r + 5.7694972214606914055e0) * r + 4.6303378461565452959e0) * r +
      1.42343711074968357734e0);
    den = (((((((1.05075007164441684324e-9 * r + 5.475938084995344946e-4) * r + 1.51986665636164571966e-2) * r +
      1.4810397642748007459e-1) * r + 6.8976733498510000455e-1) * r + 1.6763848301838038494e0) * r + 2.05319162663775882187e0) * r + 1);
  } else {
    r -= 5;
    num = (((((((2.01033439929228813265e-7 * r + 2.71155556874348757815e-5) * r + 1.24266094738807843860e-3) * r +
      2.65321895265761230930e-2) * r + 2.96560571828504891230e-1) * r + 1.7848265399172913358e0) * r + 5.4637849111641143699e0) * r +
      6.6579046435011037772e0);
    den = (((((((2.04426310338993978564e-15 * r + 1.42151175831644588870e-7) * r + 1.8463183175100546818e-5) * r +
      7.8686913114561325880e-4) * r + 1.48753612908506148525e-2) * r + 1.3692988092273580531e-1) * r + 5.9983220655588793769e-1) * r + 1);
  }
  const x = num / den;
  return q < 0 ? -x : x;
}

export const gammaSf = (x: number, k: number, theta: number): number => incGamma(k, x / theta)[1];
export function gammaPpf(p: number, k: number, theta: number): number {
  let lo = 0;
  let hi = k + 10 * Math.sqrt(k) + 10;
  while (incGamma(k, hi)[0] < p && hi < 1e12) hi *= 2;
  for (let i = 0; i < 200 && hi - lo > 1e-14 * hi; i++) {
    const mid = (lo + hi) / 2;
    if (incGamma(k, mid)[0] < p) lo = mid;
    else hi = mid;
  }
  return hi * theta;
}

export const poissonPmf = (r: number, mu: number): number => Math.exp(r * Math.log(mu) - mu - lgamma(r + 1));
export function poissonPpf(p: number, mu: number): number {
  let r = 0;
  let cdf = poissonPmf(0, mu);
  while (cdf < p - 1e-12 && r < mu + 50 * Math.sqrt(mu) + 50) cdf += poissonPmf(++r, mu);
  return r;
}

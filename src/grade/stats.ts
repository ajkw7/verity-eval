/**
 * Standard normal CDF approximation (Abramowitz & Stegun 7.1.26).
 */
export function normalCdf(x: number): number {
  const t = 1.0 / (1.0 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2.0);
  const p =
    d *
    t *
    (0.319381530 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0.0 ? 1.0 - p : p;
}

/**
 * Wilson score confidence interval for a binomial proportion `(successes / n)`.
 * Use `z = 1.96` for a 95% confidence interval.
 */
export function wilsonInterval(successes: number, n: number, z = 1.96): [number, number] {
  if (n === 0) {
    return [0.0, 0.0];
  }
  const nf = n;
  const p = successes / nf;
  const z2 = z * z;
  const denom = 1.0 + z2 / nf;
  const center = (p + z2 / (2.0 * nf)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1.0 - p)) / nf + z2 / (4.0 * nf * nf));
  return [Math.max(0.0, center - margin), Math.min(1.0, center + margin)];
}

/**
 * Two-sided two-proportion z-test p-value comparing `(s1/n1)` vs `(s2/n2)`.
 */
export function twoProportionZTest(s1: number, n1: number, s2: number, n2: number): number {
  if (n1 === 0 || n2 === 0) {
    return 1.0;
  }
  const p1 = s1 / n1;
  const p2 = s2 / n2;
  const pooled = (s1 + s2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1.0 - pooled) * (1.0 / n1 + 1.0 / n2));
  if (se <= 1e-12) {
    return Math.abs(p1 - p2) <= 1e-12 ? 1.0 : 0.0;
  }
  const z = Math.abs((p2 - p1) / se);
  return Math.min(1.0, Math.max(0.0, 2.0 * (1.0 - normalCdf(z))));
}

/**
 * Two-sided Welch's t-test p-value approximation (normal tail for large df).
 */
export function welchTTest(a: readonly number[], b: readonly number[]): number {
  if (a.length < 2 || b.length < 2) {
    return 1.0;
  }
  const meanA = a.reduce((acc, x) => acc + x, 0.0) / a.length;
  const meanB = b.reduce((acc, x) => acc + x, 0.0) / b.length;
  const varA = a.reduce((acc, x) => acc + (x - meanA) ** 2, 0.0) / (a.length - 1);
  const varB = b.reduce((acc, x) => acc + (x - meanB) ** 2, 0.0) / (b.length - 1);
  const se = Math.sqrt(varA / a.length + varB / b.length);
  if (se <= 1e-12) {
    return Math.abs(meanA - meanB) <= 1e-12 ? 1.0 : 0.0;
  }
  const t = Math.abs((meanB - meanA) / se);
  return Math.min(1.0, Math.max(0.0, 2.0 * (1.0 - normalCdf(t))));
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0.0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.min(1.0, Math.max(0.0, p));
  const idx = Math.round((sorted.length - 1) * clampedP);
  return sorted[Math.min(idx, sorted.length - 1)] ?? 0.0;
}

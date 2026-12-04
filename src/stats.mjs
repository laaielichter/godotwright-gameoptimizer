// Statistics for repeated benchmark runs: is the difference between two groups of runs real, how large is it, and
// how small an effect could these runs have shown at all. Everything here is exact or closed-form and uses no
// random numbers, so the same samples always give the same answer.
//
// The sample is the run, never the frame: the frames of one run share its machine state, so they are not
// independent. The tests are rank tests (Mann-Whitney, Hodges-Lehmann): frame times have long tails and a handful
// of runs says nothing about normality.

const sorted = (list) => [...list].sort((a, b) => a - b);

export function median(list) {
  const s = sorted(list);
  if (!s.length) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Median absolute deviation from the median. */
export function mad(list) {
  const m = median(list);
  return m === null ? null : median(list.map((v) => Math.abs(v - m)));
}

/** The spread as a standard deviation that outliers do not move: 1.4826 x MAD. */
export const robustSd = (list) => (list.length ? 1.4826 * mad(list) : null);

/** n over k, as a number (exact while it fits 2^53; Infinity beyond). */
export function choose(n, k) {
  if (k < 0 || k > n) return 0;
  k = Math.min(k, n - k);
  let c = 1;
  for (let i = 1; i <= k; i++) {
    c = (c * (n - k + i)) / i;
    if (!Number.isFinite(c)) return Infinity;
  }
  return Math.round(c);
}

/** Standard normal: the cumulative distribution (Abramowitz and Stegun 26.2.17, error below 7.5e-8). */
export function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

/** Standard normal: the quantile (Acklam's rational approximation, relative error below 1.2e-9). */
export function normalQuantile(p) {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Ranks of the pooled values, ties sharing the mean of their ranks; also the tie term of the variance. */
function midranks(values) {
  const order = values.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
  const ranks = new Array(values.length);
  let ties = 0;
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k][1]] = rank;
    const t = j - i + 1;
    ties += t * t * t - t;
    i = j + 1;
  }
  return { ranks, ties };
}

// Above this many ways to split the runs in two groups the exact test gives way to the normal approximation.
const EXACT_SPLITS = 200_000;

/**
 * Mann-Whitney test of two groups of runs, two-sided. `p` is exact (every way to split the pooled runs into groups
 * of these sizes is counted, so ties are handled) while there are at most 200 000 splits, else the normal
 * approximation with tie and continuity correction. `p_min` is the smallest p these group sizes can give at all:
 * above alpha, no result can be significant however large the difference.
 */
export function mannWhitney(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m || !n) return null;
  const { ranks, ties } = midranks([...a, ...b]);
  const N = m + n;
  const rankA = ranks.slice(0, m).reduce((x, y) => x + y, 0);
  const centre = (m * (N + 1)) / 2;
  const dev = Math.abs(rankA - centre);
  const splits = choose(N, m);
  const pMin = Math.min(1, 2 / splits);
  // U of group b: the number of pairs where the b run is the larger one (half for a tie).
  const u = m * n - (rankA - (m * (m + 1)) / 2);
  if (splits <= EXACT_SPLITS) {
    // Every subset of m ranks: how many are at least as far from the centre as the one seen.
    const all = sorted(ranks);
    let extreme = 0;
    const walk = (start, left, sum) => {
      if (left === 0) {
        if (Math.abs(sum - centre) >= dev - 1e-9) extreme++;
        return;
      }
      for (let i = start; i <= N - left; i++) walk(i + 1, left - 1, sum + all[i]);
    };
    walk(0, m, 0);
    return { u, p: extreme / splits, p_min: pMin, exact: true };
  }
  const variance = ((m * n) / 12) * (N + 1 - ties / (N * (N - 1)));
  if (!(variance > 0)) return { u, p: 1, p_min: pMin, exact: false };
  const z = Math.max(0, dev - 0.5) / Math.sqrt(variance);
  return { u, p: Math.min(1, 2 * (1 - normalCdf(z))), p_min: pMin, exact: false };
}

/** How many of the m x n pairwise differences to drop at each end for a two-sided interval at this alpha; 0: none can be dropped (the interval is unbounded). */
function dropCount(m, n, alpha) {
  const total = m * n;
  if (m > 40 || n > 40) {
    const z = normalQuantile(1 - alpha / 2);
    return Math.max(0, Math.floor(total / 2 - z * Math.sqrt((m * n * (m + n + 1)) / 12)));
  }
  // The null distribution of U without ties: count[i][j][u] by the recurrence on which group holds the largest run.
  let prev = Array.from({ length: n + 1 }, () => [1]);
  for (let i = 1; i <= m; i++) {
    const row = [[1]];
    for (let j = 1; j <= n; j++) {
      const size = i * j + 1;
      const f = new Array(size).fill(0);
      const left = row[j - 1];
      const up = prev[j];
      for (let u = 0; u < size; u++) f[u] = (u < left.length ? left[u] : 0) + (u - j >= 0 && u - j < up.length ? up[u - j] : 0);
      row.push(f);
    }
    prev = row;
  }
  const f = prev[n];
  const all = f.reduce((x, y) => x + y, 0);
  let k = 0;
  let cum = 0;
  // The largest k with P(U < k) <= alpha / 2.
  while (k < f.length && (cum + f[k]) / all <= alpha / 2 + 1e-12) cum += f[k++];
  return k;
}

/**
 * The Hodges-Lehmann estimate of the shift from group a to group b (the median of every pairwise difference b - a)
 * with its distribution-free confidence interval. `low` and `high` are null when these group sizes cannot bound
 * the shift at this confidence.
 */
export function shift(a, b, confidence = 0.95) {
  if (!a.length || !b.length) return null;
  const d = [];
  for (const x of a) for (const y of b) d.push(y - x);
  d.sort((x, y) => x - y);
  const k = dropCount(a.length, b.length, 1 - confidence);
  return { estimate: median(d), low: k > 0 ? d[k - 1] : null, high: k > 0 ? d[d.length - k] : null };
}

/** The fewest runs per group with which a two-sided test at this confidence can be significant at all. */
export function runsNeeded(confidence = 0.95) {
  for (let n = 2; n <= 60; n++) if (2 / choose(2 * n, n) <= 1 - confidence + 1e-12) return n;
  return 60;
}

const round = (v, d = 2) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const rel = (v, base) => (typeof v === "number" && base > 0 ? (v / base) * 100 : null);

/**
 * One metric, before against after, lower is better. Returns the medians, the change in percent of the median
 * before, the shift with its confidence interval (in the metric's unit and in percent), p, the noise floor (the
 * larger run-to-run spread of the two groups, in percent), the smallest effect these runs could have shown with
 * 80% power (`detectable_percent`, an approximation from the spread), and the verdict:
 *   better / worse  the difference is significant at the confidence and larger than `minEffect` percent;
 *   same            both groups hold one and the same value (a count that does not vary needs no test);
 *   unclear         anything else: not shown to differ, which is not the same as shown to be equal.
 * A deterministic metric that does not vary at all inside either group (a node count, the size of the build) is
 * judged on its values alone: `exact: true`. A metric that varies by chance (`deterministic: false`: frame times,
 * hitches) always goes through the test, also when a few runs happen to agree inside each group; only when every
 * run of both groups holds one and the same value is it `exact` and `same`.
 */
export function judgeMetric(before, after, { confidence = 0.95, minEffect = 2, deterministic = true } = {}) {
  const a = before.filter((v) => typeof v === "number" && Number.isFinite(v));
  const b = after.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!a.length || !b.length) return null;
  const alpha = 1 - confidence;
  const [ma, mb] = [median(a), median(b)];
  const change = rel(mb - ma, ma);
  const noise = Math.max(rel(robustSd(a), ma) ?? 0, rel(robustSd(b), mb) ?? 0);
  const constant = (list) => list.every((v) => v === list[0]);
  const out = { runs: [a.length, b.length], before: round(ma, 3), after: round(mb, 3), change_percent: round(change, 1) };
  // Large enough to matter: beyond minEffect percent, or any move at all from a median of 0.
  const matters = change === null ? mb !== ma : Math.abs(change) > minEffect;
  if (constant(a) && constant(b) && (deterministic || ma === mb)) {
    return { ...out, exact: true, noise_percent: 0, verdict: ma === mb ? "same" : !matters ? "unclear" : mb < ma ? "better" : "worse" };
  }
  const test = mannWhitney(a, b);
  const s = shift(a, b, confidence);
  const ci = s.low === null ? null : [round(s.low, 3), round(s.high, 3)];
  const ciPct = s.low === null || !(ma > 0) ? null : [round(rel(s.low, ma), 1), round(rel(s.high, ma), 1)];
  const significant = test.p <= alpha + 1e-12 && s.low !== null && (s.low > 0 || s.high < 0);
  // The smallest change two groups of these sizes with this spread show in four out of five experiments.
  const sdPct = Math.sqrt(((rel(robustSd(a), ma) ?? 0) ** 2 + (rel(robustSd(b), ma) ?? 0) ** 2) / 2);
  const detectable = ma > 0 ? (normalQuantile(1 - alpha / 2) + normalQuantile(0.8)) * sdPct * Math.sqrt(1 / a.length + 1 / b.length) : null;
  return {
    ...out,
    shift: round(s.estimate, 3),
    ci,
    ci_percent: ciPct,
    p: round(test.p, 4),
    noise_percent: round(noise, 1),
    detectable_percent: round(detectable, 1),
    ...(test.p_min > alpha + 1e-12 ? { underpowered: true } : {}),
    verdict: significant && matters ? (s.estimate < 0 ? "better" : "worse") : "unclear",
  };
}

// Runs over time: the git commit a run was measured at, the trend of every metric over the last runs, and the
// regression of a run against the median of the comparable runs before it. Pure functions over the list of runs
// that tools/history.mjs reads (benchRuns), so nothing here touches the bench folder itself.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

// ---- git, without running git -----------------------------------------------------------------------------------

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The commit a folder is at: {commit, branch, detached}, read from .git/HEAD, the ref files and packed-refs. Works
 * in a worktree or a submodule (.git is a file that names the git folder; `commondir` names the shared one), with a
 * detached HEAD (branch null) and with packed refs. Null without a repository or when HEAD cannot be read; commit
 * null on a branch without commits. Whether the working tree has uncommitted changes is not read: that needs git.
 */
export function gitCommit(dir) {
  let root = null;
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      root = d;
      break;
    }
    if (dirname(d) === d) return null;
  }
  let gitDir = join(root, ".git");
  try {
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(read(gitDir) ?? "");
      if (!m) return null;
      gitDir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
    }
  } catch {
    return null;
  }
  const common = read(join(gitDir, "commondir"))?.trim();
  const shared = common ? (isAbsolute(common) ? common : resolve(gitDir, common)) : gitDir;
  const head = read(join(gitDir, "HEAD"))?.trim();
  if (!head) return null;
  const resolveRef = (ref) => {
    for (let i = 0; i < 5; i++) {
      // A ref name is a path below the git folder: never follow one that leaves it.
      if (!/^refs\/[\w./@-]+$/.test(ref) || ref.includes("..")) return null;
      const loose = (read(join(gitDir, ref)) ?? read(join(shared, ref)))?.trim();
      if (loose && SHA.test(loose)) return loose;
      const sym = /^ref:\s*(.+)$/.exec(loose ?? "");
      if (sym) {
        ref = sym[1].trim();
        continue;
      }
      for (const line of (read(join(shared, "packed-refs")) ?? "").split(/\r?\n/)) {
        const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line);
        if (m && m[2] === ref) return m[1];
      }
      return null;
    }
    return null;
  };
  if (SHA.test(head)) return { commit: head, branch: null, detached: true };
  const m = /^ref:\s*(.+)$/.exec(head);
  if (!m) return null;
  const ref = m[1].trim();
  return { commit: resolveRef(ref), branch: ref.replace(/^refs\/heads\//, ""), detached: false };
}

// ---- which runs can be compared ---------------------------------------------------------------------------------

/** What must be equal for two runs to be compared: GPU, renderer, resolution, window, mode, headless and scene. */
export function setupKey(r) {
  return JSON.stringify([r?.adapter ?? null, r?.renderer ?? null, r?.resolution ?? null, r?.window ?? null, r?.mode ?? null, r?.display?.headless === true, r?.launched_scene ?? r?.scene ?? null, r?.version >= 3 ? "light" : "walks"]);
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// The dummy renderer of a headless run reports 0 draw calls and 0 video memory: no measurement.
const gpu = (v) => (v === 0 ? null : num(v));

/** The metrics a trend follows: [name, reader, unit]. Lower is better for every one of them. */
export const TREND_METRICS = [
  ["frame_ms p50", (r) => num(r.frame_ms?.p50)],
  ["frame_ms p99", (r) => num(r.frame_ms?.p99)],
  ["hitches", (r) => num(r.hitch_count)],
  ["draw calls (avg)", (r) => gpu(r.monitors?.draw_calls?.avg)],
  ["video memory MB (max)", (r) => gpu(r.monitors?.video_mem_mb?.max)],
  ["nodes (max)", (r) => num(r.monitors?.nodes?.max)],
];
/** The metrics the regression budget judges: the ones a slower build moves. */
const REGRESSION_METRICS = ["frame_ms p50", "frame_ms p99", "draw calls (avg)", "video memory MB (max)"];

/** The custom monitors of a report: {name: {avg, max}}, numbers only. */
export function customMonitors(report) {
  const out = {};
  const src = report?.custom_monitors;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    const avg = num(v?.avg);
    const max = num(v?.max);
    if (avg !== null || max !== null) out[k] = { avg, max };
  }
  return out;
}

const round = (v, d = 2) => (typeof v === "number" ? Math.round(v * 10 ** d) / 10 ** d : v);
const pct = (a, b) => (a > 0 ? round(((b - a) / a) * 100, 1) : null);
export const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

/** The slope of a least-squares line through the values, per run. */
function slope(values) {
  const n = values.length;
  if (n < 2) return null;
  const mx = (n - 1) / 2;
  const my = values.reduce((a, v) => a + v, 0) / n;
  let top = 0;
  let bottom = 0;
  values.forEach((v, i) => {
    top += (i - mx) * (v - my);
    bottom += (i - mx) ** 2;
  });
  return top / bottom;
}

const short = (run) => (typeof run.report?.git?.commit === "string" ? run.report.git.commit.slice(0, 10) : null);

/**
 * The trend of every metric over the last `last` runs that were measured like the newest one (setupKey). Per
 * metric: the values oldest first, the slope per run (also in percent of the mean), the best and the worst run, and
 * the jumps: runs where the metric moved by more than `noise` percent against the run before, largest first.
 * `runs` is benchRuns(project): [{label, time, report}], oldest first.
 */
export function trend(runs, { last = 10, noise = 5 } = {}) {
  const readable = runs.filter((r) => r.report);
  const newest = readable[readable.length - 1];
  if (!newest) return { runs: 0, metrics: [], note: "No readable benchmark runs yet." };
  const key = setupKey(newest.report);
  const alike = readable.filter((r) => setupKey(r.report) === key);
  const used = alike.slice(-last);
  const names = new Set();
  for (const r of used) for (const k of Object.keys(customMonitors(r.report))) names.add(k);
  const metrics = [...TREND_METRICS, ...[...names].sort().map((k) => [`custom ${k} (avg)`, (r) => customMonitors(r)[k]?.avg ?? null])];
  const out = [];
  for (const [name, get] of metrics) {
    const points = used.map((r) => ({ label: r.label, time: r.time, value: get(r.report), commit: short(r) })).filter((p) => p.value !== null);
    if (!points.length) continue;
    const values = points.map((p) => p.value);
    const mean = values.reduce((a, v) => a + v, 0) / values.length;
    const s = slope(values);
    const best = points.reduce((a, p) => (p.value < a.value ? p : a));
    const worst = points.reduce((a, p) => (p.value > a.value ? p : a));
    const jumps = [];
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      const change = pct(a.value, b.value);
      // From 0 there is no percentage: any move from 0 counts.
      if (change === null ? b.value !== a.value : Math.abs(change) > noise) {
        jumps.push({ run: b.label, after: a.label, from: round(a.value), to: round(b.value), change_percent: change, direction: b.value > a.value ? "worse" : "better", ...(b.commit ? { commit: b.commit } : {}), ...(a.commit ? { previous_commit: a.commit } : {}) });
      }
    }
    jumps.sort((x, y) => Math.abs(y.to - y.from) - Math.abs(x.to - x.from));
    out.push({
      metric: name,
      runs: points.map((p) => ({ label: p.label, value: round(p.value), ...(p.commit ? { commit: p.commit } : {}) })),
      slope_per_run: s === null ? null : round(s, 3),
      slope_percent_per_run: s === null || !(mean > 0) ? null : round((s / mean) * 100, 1),
      direction: s === null || !(mean > 0) || Math.abs((s / mean) * 100) <= noise / Math.max(1, values.length - 1) ? "flat" : s > 0 ? "worse" : "better",
      best: { label: best.label, value: round(best.value) },
      worst: { label: worst.label, value: round(worst.value) },
      jump: jumps[0] ?? null,
      jumps,
    });
  }
  const left = readable.length - alike.length;
  return {
    runs: used.length,
    labels: used.map((r) => r.label),
    noise_percent: noise,
    metrics: out,
    ...(left ? { left_out: left, note: `${left} runs were measured on another GPU, renderer, resolution, mode or scene than ${newest.label}: they are left out.` } : {}),
  };
}

/**
 * How much worse a run is than the median of the `count` comparable runs before it, in percent: the largest
 * increase among frame time p50 and p99, draw calls and video memory. `run` is a label (default: the newest
 * readable run). Returns {value, metric, run, against: [labels], rows} or {skip: reason}.
 */
export function regression(runs, { run, count = 5 } = {}) {
  const readable = runs.filter((r) => r.report);
  // `run` is a label or a .json file, as everywhere else: the file of one of the project's runs is that run.
  const real = (f) => {
    try {
      return realpathSync(f);
    } catch {
      return resolve(f);
    }
  };
  const byFile = run && /\.json$/i.test(run) ? real(run) : null;
  const target = run ? readable.find((r) => r.label === run) ?? (byFile ? readable.find((r) => real(r.file) === byFile || `${r.label}.json` === run) : undefined) : readable[readable.length - 1];
  if (!target) return { skip: run ? `no readable benchmark run "${run}"${byFile ? " among the project's runs (.gameoptimizer/bench): a report from elsewhere has no runs before it to compare with" : ""}` : "no benchmark report: run optimizer_bench first" };
  if (!(target.report.frames > 0)) return { skip: `the run ${target.label} measured no frames` };
  const key = setupKey(target.report);
  const before = readable.slice(0, readable.indexOf(target)).filter((r) => setupKey(r.report) === key && r.report.frames > 0).slice(-count);
  if (!before.length) return { skip: `no earlier run was measured like ${target.label} (same GPU, renderer, resolution, mode and scene): nothing to compare it with` };
  const rows = [];
  for (const [name, get] of TREND_METRICS) {
    if (!REGRESSION_METRICS.includes(name)) continue;
    const now = get(target.report);
    const med = median(before.map((r) => get(r.report)).filter((v) => v !== null));
    if (now === null || med === null || !(med > 0)) continue;
    rows.push({ metric: name, median: round(med), value: round(now), change_percent: pct(med, now) });
  }
  if (!rows.length) return { skip: `the run ${target.label} and the runs before it share no metric with a value` };
  const worst = rows.reduce((a, r) => (r.change_percent > a.change_percent ? r : a));
  return { value: worst.change_percent, metric: worst.metric, run: target.label, against: before.map((r) => r.label), rows };
}

/** One line per metric for the terminal. */
export function trendText(t) {
  if (!t.metrics.length) return t.note ?? "No trend: no run has a metric with a value.";
  const L = [`Trend over ${t.runs} run${t.runs === 1 ? "" : "s"} measured alike (${t.labels.join(", ")}):`];
  for (const m of t.metrics) {
    const s = m.slope_percent_per_run === null ? "" : `, ${m.slope_percent_per_run > 0 ? "+" : ""}${m.slope_percent_per_run}% per run (${m.direction})`;
    L.push(`  ${m.metric.padEnd(24)} ${m.runs.map((r) => r.value).join(" -> ")}${s}; best ${m.best.value} (${m.best.label}), worst ${m.worst.value} (${m.worst.label})`);
    if (m.jump) L.push(`    jumped at ${m.jump.run}: ${m.jump.from} -> ${m.jump.to}${m.jump.change_percent === null ? "" : ` (${m.jump.change_percent > 0 ? "+" : ""}${m.jump.change_percent}%)`}${m.jump.commit ? `, commit ${m.jump.commit}${m.jump.previous_commit ? ` (before: ${m.jump.previous_commit})` : ""}` : ""}`);
  }
  if (t.note) L.push(`note: ${t.note}`);
  return L.join("\n");
}

// Budgets of optimizer_check beyond the audit's and the benchmark's own numbers: the size of the build (size.mjs),
// the regression of the newest run against the median of the runs before it (trend.mjs), and the game's own
// monitors (the `custom` key of gameoptimizer.json). tools/check.mjs calls in here; the names live in config.mjs.
import { basename } from "node:path";
import { sizeReport, mb } from "./size.mjs";
import { regression, customMonitors } from "./trend.mjs";

const cache = new WeakMap();
const sizeOf = (project) => {
  if (!cache.has(project)) cache.set(project, sizeReport(project, { limit: 5 }));
  return cache.get(project);
};

/** The value of each size budget, in MB, and the files to name when it fails. */
const SIZE = {
  size_mb_max: { value: (r) => r.total_bytes, top: (r) => r.items },
  size_textures_mb_max: { value: (r) => r.by_type.textures.bytes, top: (r) => r.items.filter((x) => x.type === "textures") },
  size_audio_mb_max: { value: (r) => r.by_type.audio.bytes, top: (r) => r.items.filter((x) => x.type === "audio") },
  largest_file_mb_max: { value: (r) => r.items[0]?.bytes ?? 0, top: (r) => r.items },
};
export const SIZE_BUDGETS = Object.keys(SIZE);
/** Budgets that extraRows judges; check's own tables do not hold them. */
export const EXTRA_BUDGETS = new Set(["regression_percent_max"]);

/** The value of a size budget in MB (two decimals, as the limit is written). */
export function sizeBudget(project, name) {
  return mb(SIZE[name].value(sizeOf(project)));
}

/** What to say when a size budget fails: the largest files that count for it. */
export function sizeOffenders(project, name) {
  if (!SIZE[name]) return {};
  const r = sizeOf(project);
  const top = SIZE[name].top(r).slice(0, 3).map((x) => `${x.file} ${mb(x.bytes)} MB${x.estimated ? " (estimated)" : ""}`);
  return top.length ? { reason: `largest: ${top.join(", ")}. optimizer_size lists them all, each with the call that shrinks it` } : {};
}

const CUSTOM_STAT = { max: "max", avg_max: "avg" };

/**
 * The rows of the budgets check.mjs does not judge itself. `pick()` gives the benchmark report for the custom
 * monitors ({file, report} or null), `runs` the project's runs oldest first.
 */
export function extraRows({ budgets, custom, runs, pick, run, count, requireMeasured }) {
  const rows = [];
  const unjudged = (budget, limit, reason) => (requireMeasured ? { budget, value: null, limit, passed: false, reason: `${reason} (require_measured)` } : { budget, value: null, limit, skipped: true, reason });
  if (typeof budgets.regression_percent_max === "number") {
    const limit = budgets.regression_percent_max;
    const r = regression(runs(), { run, count });
    if (r.skip) rows.push(unjudged("regression_percent_max", limit, r.skip));
    else {
      const passed = r.value <= limit;
      const worse = r.rows.filter((x) => x.change_percent > limit).sort((a, b) => b.change_percent - a.change_percent);
      rows.push({ budget: "regression_percent_max", value: r.value, limit, passed, run: r.run, against: r.against, ...(passed ? {} : { reason: `${r.run} against the median of ${r.against.length} run${r.against.length === 1 ? "" : "s"} (${r.against.join(", ")}): ${worse.map((x) => `${x.metric} ${x.median} -> ${x.value} (+${x.change_percent}%)`).join(", ")}` }) });
    }
  }
  const names = Object.keys(custom ?? {});
  if (names.length) {
    const picked = pick();
    const have = picked ? customMonitors(picked.report) : {};
    for (const name of names) {
      for (const [key, limit] of Object.entries(custom[name])) {
        const budget = `custom ${name} ${key}`;
        if (!picked) rows.push(unjudged(budget, limit, "no benchmark report: run optimizer_bench first, or pass run"));
        else if (!have[name]) rows.push(unjudged(budget, limit, `the report ${basename(picked.file)} has no custom monitor "${name}"${Object.keys(have).length ? ` (it has: ${Object.keys(have).join(", ")})` : ": the game registered none with Performance.add_custom_monitor during the run, or the run was made with an older probe"}`));
        else {
          const value = have[name][CUSTOM_STAT[key]];
          if (typeof value !== "number") rows.push(unjudged(budget, limit, `the report ${basename(picked.file)} has no ${CUSTOM_STAT[key]} for "${name}"`));
          else rows.push({ budget, value, limit, passed: value <= limit });
        }
      }
    }
  }
  return rows;
}

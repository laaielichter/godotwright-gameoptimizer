// optimizer_experiment: the closed loop. Tries fixes one at a time on a copy of the project, judges each on
// repeated runs with rank statistics, keeps what is a proven win and undoes the rest. `samples` replays recorded
// runs, so the loop also works (and is tested) where there is no Godot.
import { OptimizerError } from "../project.mjs";
import { TARGETS } from "../audit.mjs";
import { refuseUnknown, enumInput, intInput } from "../inputs.mjs";
import { runExperiment, judgeGroups, measureAction, experimentStatus, experimentText, experimentMarkdown, judgeText, METRIC_KEYS } from "../experiment.mjs";

const ACTIONS = ["run", "judge", "measure", "status"];
const FORMATS = ["json", "markdown"];
const names = { type: "array", items: { type: "string" } };

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    action: { type: "string", enum: ACTIONS, description: "run (default): try fixes one at a time on a copy and keep the proven wins. judge: compare two groups of runs (before, after) for any change, such as code you edited. measure: measure the project as it is into a named set (needs Godot). status: the experiments of the project and what they decided." },
    name: { type: "string", description: 'Name of the experiment (default "experiment"): its folder is .gameoptimizer/experiments/<name>/. Letters, digits, "_", "-", ".", not a Windows device name (con, nul, ...).' },
    fixes: { ...names, description: "run: the fixes to try, in this order. Default: the steps of the audit's plan that are neither optional nor structural (instancing, partition and origin are tried only when named here)." },
    samples: { type: "string", description: "run: replay this folder of recorded sample sets instead of measuring (no Godot needed): one folder per measured state (baseline, 01-settings, ...), each with the benchmark reports of its runs and a set.json naming the fixes applied. A live run writes one under .gameoptimizer/experiments/<name>/samples." },
    runs: { type: "integer", minimum: 2, maximum: 50, description: "run, measure: benchmark runs per measured state, a whole number from 2 to 50 (default 5; at 95% confidence fewer than 4 can never be significant)." },
    before: { ...names, description: 'judge: the runs before the change: each entry a folder of benchmark reports, a report file, a set of this experiment, or the label of an optimizer_bench run (default: the set "before").' },
    after: { ...names, description: 'judge: the runs after the change, named like before (default: the set "after").' },
    set: { type: "string", description: 'measure: name of the sample set to write, e.g. "before" or "after" (not "baseline" or "01-<fix>": those are the sets of a run).' },
    confidence: { type: "number", minimum: 0.5, maximum: 0.999, description: "How sure a difference must be before it counts, from 0.5 to 0.999 (default 0.95)." },
    min_effect: { type: "number", minimum: 0, maximum: 100, description: "A significant difference of at most this many percent is too small to act on, from 0 to 100 (default 2)." },
    max_regression: { type: "number", minimum: 0, maximum: 100, description: "Strict mode: keep a change only when every metric rules out a regression above this many percent (its confidence interval ends below it, or its exact change is at most this). Default: off, a change is undone only when a metric is significantly worse." },
    objective: { type: "array", items: { type: "string", enum: METRIC_KEYS }, description: `Only an improvement of one of these metrics is a win (default: any): ${METRIC_KEYS.join(", ")}. Every metric still guards against regressions.` },
    visual_limit: { type: "number", minimum: 0, maximum: 100, description: "A picture counts as changed when more than this percent of its pixels differ, from 0 to 100 (default 2)." },
    candidate: { type: "string", description: "run: folder for the copy of the project (default: .gameoptimizer/experiments/<name>/candidate). A folder outside the project, new, empty or made by an earlier experiment; it is replaced." },
    target: { type: "string", enum: TARGETS, description: "run: hardware the plan is made for (default: gameoptimizer.json, else desktop)." },
    format: { type: "string", enum: FORMATS, description: "run, status: markdown adds the evidence report as Markdown (it is also written to report.md)." },
    scene: { type: "string", description: "run, measure: scene to measure, as a res:// or project-relative path (default: the main scene)." },
    frames: { type: "integer", minimum: 1, maximum: 1000000, description: "run, measure: frames per run, a whole number of at least 1 (default 300)." },
    warmup: { type: "integer", minimum: 0, maximum: 1000000, description: "run, measure: frames before measuring, a whole number of at least 0 (default 30)." },
    bench_mode: { type: "string", enum: ["stations", "fly"], description: "run, measure: stations (default) or fly, as optimizer_bench's mode." },
    renderer: { type: "string", enum: ["forward_plus", "mobile", "gl_compatibility"], description: "run, measure: rendering method (default: the project's)." },
    resolution: { type: "string", description: 'run, measure: window size, e.g. "1920x1080".' },
    headless: { type: "boolean", description: "run, measure: no rendering: script, physics and scene cost only." },
    reimport: { type: "boolean", description: "measure: import the project before the first run (after a change to import settings)." },
    godot: { type: "string", description: "run, measure: path of the Godot 4 binary (default: $GODOT, then PATH)." },
  },
  additionalProperties: false,
};

// What belongs to which action: an input of another action is a mistake worth naming, not something to ignore.
const MEASURED = ["run", "measure"];
const JUDGED = ["run", "judge"];
const ONLY = {
  fixes: ["run"], samples: ["run"], candidate: ["run"], target: ["run"], before: ["judge"], after: ["judge"], set: ["measure"], reimport: ["measure"], runs: MEASURED, format: ["run", "status"],
  scene: MEASURED, frames: MEASURED, warmup: MEASURED, bench_mode: MEASURED, renderer: MEASURED, resolution: MEASURED, headless: MEASURED, godot: MEASURED,
  confidence: JUDGED, min_effect: JUDGED, max_regression: JUDGED, objective: JUDGED, visual_limit: JUDGED,
};

function checked(a) {
  refuseUnknown(inputSchema, a, "optimizer_experiment");
  const action = enumInput(a.action, "action", ACTIONS, "run");
  for (const [key, actions] of Object.entries(ONLY)) {
    if (a[key] !== undefined && !actions.includes(action)) throw new OptimizerError(`--${key.replace(/_/g, "-")} belongs to action ${actions.join(" or ")}, not ${action}.`, `Leave it out, or pass action ${actions[0]}.`);
  }
  enumInput(a.format, "format", FORMATS, "json");
  if (a.runs !== undefined) intInput(a.runs, "runs", { min: 2, max: 50 });
  for (const key of ["fixes", "before", "after", "objective"]) {
    if (a[key] !== undefined && (!Array.isArray(a[key]) || !a[key].every((v) => typeof v === "string" && v.trim()))) throw new OptimizerError(`--${key} must be a list of names, got ${JSON.stringify(a[key])}.`, `On the command line: --${key} a,b,c.`);
  }
  for (const k of a.objective ?? []) if (!METRIC_KEYS.includes(k)) throw new OptimizerError(`objective: unknown metric "${k}".`, `Metrics: ${METRIC_KEYS.join(", ")}.`);
  if (a.samples !== undefined && (typeof a.samples !== "string" || !a.samples.trim())) throw new OptimizerError(`--samples must be a folder, got ${JSON.stringify(a.samples)}.`);
  if (a.candidate !== undefined && (typeof a.candidate !== "string" || !a.candidate.trim())) throw new OptimizerError(`--candidate must be a folder, got ${JSON.stringify(a.candidate)}.`);
  return action;
}

async function handler(a = {}) {
  const action = checked(a);
  if (action === "judge") return { action, ...judgeGroups(a) };
  if (action === "measure") return { action, ...(await measureAction(a)) };
  if (action === "status") {
    // experimentStatus returns only the keys a run writes; action and markdown are this call's own, always.
    const { action: _a, markdown: _m, ...r } = experimentStatus(a);
    return { action, ...r, ...(a.format === "markdown" && r.steps ? { markdown: experimentMarkdown(r) } : {}) };
  }
  // The fixes run through optimizer_fix itself (the journal, the refusals, the scene it picks): one path to write.
  const { toolByName, FIXES } = await import("../tools.mjs");
  const fix = toolByName.get("optimizer_fix");
  const r = await runExperiment(a, { applyFix: (args) => fix.handler(args), knownFixes: Object.keys(FIXES) });
  return { action, ...r, ...(a.format === "markdown" ? { markdown: experimentMarkdown(r) } : {}) };
}

function text(r) {
  if (r.markdown) return r.markdown.replace(/\n$/, "");
  if (r.action === "judge") return judgeText(r);
  if (r.steps) return experimentText(r);
  if (r.action === "measure") return `Measured set ${r.set} of experiment ${r.experiment}: ${r.runs} runs${r.frame_p50 ? `, frame time p50 ${r.frame_p50.median} ms (${r.frame_p50.min} to ${r.frame_p50.max})` : ""}\n${r.dir}\n\n${r.next}`;
  const L = r.experiments.map((e) => `${e.experiment}: ${e.counts ? `${e.counts.kept} kept, ${e.counts.reverted} reverted, ${e.counts.skipped} skipped (${e.source})` : "no result yet"}${e.sets?.length ? `; sets ${e.sets.map((s) => `${s.set} (${s.runs})`).join(", ")}` : ""}`);
  return [...L, ...(L.length ? [""] : []), r.next].join("\n");
}

// A regression gate for CI: judge exits 1 when the change must not be kept as it is.
const FAILS = new Set(["regression", "regression not ruled out", "picture changed", "not comparable"]);

export const TOOLS = [
  {
    name: "optimizer_experiment",
    title: "Prove each fix, keep only the wins",
    description:
      "The closed loop, with proof. run: copies the project (the original is never changed), applies the plan's fixes one at a time, measures each state several times and judges it against the state before with rank statistics on the runs (median, Hodges-Lehmann shift with a confidence interval, exact Mann-Whitney p, run-to-run noise, the smallest detectable effect). A fix is kept only when a metric is significantly better and none is significantly worse (frame time p50, p95, p99, hitches, draw calls, primitives, memory, nodes, build size) and the picture is unchanged; otherwise it is undone. Returns per fix the decision with its evidence, the total against the baseline, and the patch: the files changed and the optimizer_fix calls that apply the kept fixes. samples replays recorded runs without Godot. judge: the same verdict for any two groups of runs (your own code change). measure: runs into a named set. status: earlier experiments.",
    inputSchema,
    // Writes the copy and the experiment's own folder under .gameoptimizer/; the game's files stay as they are.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    cli: { command: "experiment", positional: ["project"], summary: "try fixes one at a time on a copy, keep only the proven wins (--samples replays)" },
    handler,
    text,
    exitCode: (r) => (r.action === "judge" && FAILS.has(r.verdict) ? 1 : 0),
  },
];

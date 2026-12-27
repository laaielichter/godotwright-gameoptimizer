// The experiment loop: one fix at a time on a copy of the project, each judged on repeated runs, kept only when the
// runs show a win and no regression, otherwise undone. The original project is never written (apart from the
// experiment's own folder under .gameoptimizer/).
//
// A "sample set" is a folder of benchmark reports that measure one state of the game: `run-1.json`, `run-2.json`,
// ... as optimizer_bench writes them, plus `set.json` with the fixes that were applied when they were measured
// (`stack`). A live experiment writes its sets under .gameoptimizer/experiments/<name>/samples/; `samples` replays
// such a folder without Godot, so the same decisions can be made, checked and tested from recorded runs.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Project, OptimizerError, realOf } from "./project.mjs";
import { audit } from "./audit.mjs";
import { bench, compare, findGodot, loadReport, pacedFloor, pacing } from "./bench.mjs";
import { journalEntries, undo } from "./journal.mjs";
import { setupKey } from "./trend.mjs";
import { sizeReport } from "./size.mjs";
import { choose, judgeMetric, runsNeeded } from "./stats.mjs";

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// The dummy renderer of a headless run reports 0 draw calls and 0 video memory: no measurement.
const gpu = (v) => (v === 0 ? null : num(v));

/**
 * The metrics an experiment judges: [key, name, reader, random]. Lower is better for every one of them. `random`:
 * the value varies by chance from run to run (frame times, hitches), so a few runs that happen to agree are no
 * exact measurement; the counts and the memory follow from the content.
 */
export const METRICS = [
  ["frame_p50", "frame_ms p50", (r) => num(r.frame_ms?.p50), true],
  ["frame_p95", "frame_ms p95", (r) => num(r.frame_ms?.p95), true],
  ["frame_p99", "frame_ms p99", (r) => num(r.frame_ms?.p99), true],
  ["hitches", "hitches", (r) => num(r.hitch_count), true],
  ["gpu_ms", "GPU ms (p50)", (r) => gpu(r.timing?.gpu_ms?.p50), true],
  ["render_cpu_ms", "CPU render ms (p50)", (r) => gpu(r.timing?.render_cpu_ms?.p50), true],
  ["script_ms", "script ms (p50)", (r) => num(r.timing?.script_ms?.p50), true],
  ["physics_ms", "physics ms (p50)", (r) => num(r.timing?.physics_ms?.p50), true],
  ["draw_calls", "draw calls (avg)", (r) => gpu(r.monitors?.draw_calls?.avg)],
  ["primitives", "primitives (avg)", (r) => gpu(r.monitors?.primitives?.avg)],
  ["video_mem", "video memory MB (max)", (r) => gpu(r.monitors?.video_mem_mb?.max)],
  ["texture_mem", "texture memory MB (max)", (r) => gpu(r.monitors?.texture_mem_mb?.max)],
  ["static_mem", "static memory MB (max)", (r) => num(r.monitors?.static_mem_mb?.max)],
  ["nodes", "nodes (max)", (r) => num(r.monitors?.nodes?.max)],
];
// While the game sets the pace, the frame times judge and the parts of the frame are shown beside them; while the frame
// waits for the display in every run, the frame times cannot move and the parts judge. Never both: each metric that
// varies is one more chance of a difference that is not there.
const FRAME_TIMES = new Set(["frame_p50", "frame_p95", "frame_p99"]);
const PARTS = new Set(["gpu_ms", "render_cpu_ms", "script_ms", "physics_ms"]);
const PART_MIN_MS = 0.05; // a smaller move of a part is not worth acting on, however sure it is
/** `size` is the build size of the copy, read from its files: one exact value per state, no runs. */
export const METRIC_KEYS = [...METRICS.map((m) => m[0]), "size"];

export const STRUCTURAL = new Set(["instancing", "partition", "hlod", "origin"]);
// Fixes whose effect needs Godot's import before it can be measured (undoing one needs it again).
// Fixes that only work with the runtime kit: the install fix is applied with them, and undone with them.
const NEEDS_INSTALL = new Set(["partition", "origin"]);
const REIMPORT = new Set(["install", "textures", "audio", "lods", "animation"]);
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
// Device names on Windows, with or without an extension: a folder of that name cannot be made there.
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
// The sets a run writes (baseline, 01-<fix>, ...): a live run replaces these and only these.
const RUN_SET = /^(baseline|\d+-.+)$/;
const MAX_RUNS = 200;

export function experimentName(value, what = "name") {
  const name = value === undefined ? "experiment" : value;
  if (typeof name !== "string" || !NAME.test(name) || name.endsWith(".") || RESERVED.test(name)) throw new OptimizerError(`${what} must be 1 to 64 letters, digits, "_", "-" or "." and start with a letter, digit or "_", and not be a Windows device name (con, prn, aux, nul, com0-9, lpt0-9), got ${JSON.stringify(value)}.`);
  return name;
}

export const experimentDir = (project, name) => join(project.root, ".gameoptimizer", "experiments", name);

/**
 * `p` (under the project's .gameoptimizer folder) as it is, when no symbolic link on the way takes it out of the
 * project: the experiment deletes and writes there, and a link in a cloned project must not send that elsewhere.
 */
export function ownState(project, p) {
  const want = join(realOf(project.root), relative(project.root, p));
  const real = realOf(p);
  if (real !== want) throw new OptimizerError(`${p} leads through a symbolic link to ${real}: nothing was deleted or written.`, "An experiment only writes its own folder under .gameoptimizer/experiments/ in the project. Remove the link, or run the experiment on the project it belongs to.");
  return p;
}

export function ensureState(project, dir) {
  ownState(project, dir);
  mkdirSync(dir, { recursive: true });
  const ignore = join(project.root, ".gameoptimizer", ".gdignore");
  try {
    writeFileSync(ignore, "", { flag: "wx" }); // create only: an existing file (or link) is left as it is
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
}

// ---- sample sets ------------------------------------------------------------------------------------------------

const byNumber = (a, b) => a.localeCompare(b, "en", { numeric: true });

/** Reads a folder of benchmark reports as one sample set: {name, dir, stack, runs: [{file, report}], unreadable}. */
export function readSet(dir, name = basename(dir)) {
  const set = { name, dir, stack: null, origin: null, runs: [], unreadable: [] };
  const meta = join(dir, "set.json");
  if (existsSync(meta)) {
    try {
      const data = JSON.parse(readFileSync(meta, "utf8").replace(/^﻿/, ""));
      if (Array.isArray(data?.stack) && data.stack.every((s) => typeof s === "string")) set.stack = data.stack;
      if (typeof data?.origin === "string") set.origin = data.origin;
    } catch {
      set.unreadable.push({ file: "set.json", reason: "not valid JSON" });
    }
  }
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "set.json").sort(byNumber);
  for (const f of files.slice(0, MAX_RUNS)) {
    const file = join(dir, f);
    if (!statSync(file).isFile()) continue;
    try {
      const report = loadReport({ root: dir }, file).report;
      if (!(num(report.frame_ms?.p50) > 0)) set.unreadable.push({ file: f, reason: "no frame data" });
      else set.runs.push({ file, report });
    } catch (e) {
      set.unreadable.push({ file: f, reason: e.message });
    }
  }
  if (files.length > MAX_RUNS) set.unreadable.push({ file: `${files.length - MAX_RUNS} more`, reason: `only the first ${MAX_RUNS} runs of a set are read` });
  return set;
}

/** Every sample set of a recording folder, by folder name. */
export function readSamples(dir) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new OptimizerError(`samples: ${root} is not a folder.`, "Pass the folder that holds the recorded sample sets: one folder per measured state (baseline, 01-settings, ...), each with the benchmark reports of its runs. A live experiment writes one under .gameoptimizer/experiments/<name>/samples.");
  const sets = [];
  for (const entry of readdirSync(root).sort(byNumber)) {
    const p = join(root, entry);
    if (statSync(p).isDirectory() && readdirSync(p).some((f) => f.endsWith(".json") && f !== "set.json")) sets.push(readSet(p, entry));
  }
  return sets;
}

const stackKey = (stack) => JSON.stringify(stack);
export const setName = (index, fix) => (index === 0 ? "baseline" : `${String(index).padStart(2, "0")}-${fix}`);

/**
 * The recorded set that measured `stack` (the fixes applied, in order). A set that recorded its stack must match
 * it. A set without one (reports collected by hand) is found by its folder name, `baseline` or `NN-fix` or `fix`,
 * and marked `unverified`. `mismatch`: a set of that name exists but measured another stack. A set of action
 * measure records no stack (it measured whatever the code was then), so it never stands in for a state of the loop.
 */
function findSet(sets, stack, index) {
  const want = stackKey(stack);
  const last = stack[stack.length - 1];
  sets = sets.filter((s) => s.origin !== "measure");
  const exacts = sets.filter((s) => s.stack && stackKey(s.stack) === want);
  // Two sets of one stack (a recording put together from two runs): the one of the name the loop gives it.
  const exact = exacts.find((s) => s.name === setName(index, last)) ?? exacts[0];
  if (exact) return { set: exact };
  // By name: the number in front says when it was measured, not what; any `NN-fix` or `fix` folder is that fix.
  const names = stack.length === 0 ? ["baseline"] : [setName(index, last)];
  const named = sets.find((s) => (stack.length === 0 ? s.name === "baseline" : s.name === last || (s.name.endsWith(`-${last}`) && /^\d+$/.test(s.name.slice(0, -last.length - 1)))));
  if (!named) return { set: null, wanted: names[0] };
  if (named.stack) return { set: null, wanted: names[0], mismatch: named };
  return { set: named, unverified: true };
}

// ---- measuring (needs Godot) --------------------------------------------------------------------------------------

/**
 * Measures `runs` runs of a project as it is and stores them as a sample set in `dir`. Each run is an
 * optimizer_bench run; its report (and screenshots) are moved out of the project's benchmark folder, so the
 * history and the regression budget of the project do not fill up with samples. `stack` null: the set measured the
 * project as it was (action measure), not a state of the loop; set.json then says `origin: "measure"`.
 */
export async function measureSet(project, dir, { runs, stack, options = {}, reimport = false, benchFn = bench }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const errors = [];
  for (let i = 1; i <= runs; i++) {
    const label = `experiment-sample-${i}`;
    const r = await benchFn(project.root, { ...options, label, reimport: reimport && i === 1 });
    moveFile(r.file, join(dir, `run-${i}.json`));
    if (r.shots && existsSync(r.shots)) {
      cpSync(r.shots, join(dir, `run-${i}`), { recursive: true });
      rmSync(r.shots, { recursive: true, force: true });
    }
    for (const e of r.errors ?? []) if (!errors.includes(e)) errors.push(e);
  }
  writeFileSync(join(dir, "set.json"), JSON.stringify({ ...(stack ? { stack } : { origin: "measure" }), runs, measured: new Date().toISOString() }, null, 1));
  return { ...readSet(dir), errors: errors.slice(0, 10) };
}

/** Moves a file, also to another drive or file system (where a rename fails with EXDEV): copied, then removed. */
export function moveFile(from, to, rename = renameSync) {
  try {
    rename(from, to);
  } catch (e) {
    if (e?.code !== "EXDEV") throw e;
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

// ---- judging two sets -------------------------------------------------------------------------------------------

/** The interval every run of both sets waited for, {ms, what}, or null when the game set the pace in any of them. */
export function pacedBy(...sets) {
  const all = sets.flatMap((s) => s.runs.map((r) => pacing(r.report)));
  return all.length && all.every(Boolean) ? all[0] : null;
}

const setups = (set) => new Set(set.runs.map((r) => setupKey(r.report)));
const software = (set) => set.runs.some((r) => /llvmpipe|lavapipe|swiftshader/i.test(String(r.report.adapter)));

function describe(row) {
  const pct = (v) => `${v > 0 ? "+" : ""}${v}%`;
  const change = row.change_percent === null ? `${row.before} -> ${row.after}` : pct(row.change_percent);
  if (row.exact) return `${row.metric} ${change} (${row.before} -> ${row.after}, the same in every run)`;
  const ci = row.ci_percent ? `, ${Math.round((row.confidence ?? 0.95) * 100)}% interval ${pct(row.ci_percent[0])} to ${pct(row.ci_percent[1])}` : "";
  return `${row.metric} ${change} (${row.before} -> ${row.after}${ci}, p ${row.p})`;
}

/**
 * Judges the runs `after` against the runs `before`: a row per metric and the decision.
 *   keep     at least one objective metric is significantly better and no metric is significantly worse;
 *   revert   a metric is significantly worse, the picture changed, a regression of `maxRegression` percent cannot
 *            be ruled out (when given), or nothing is significantly better.
 * `verdict` says which: improvement, regression, picture changed, no significant change, not comparable.
 * A row with `judged: false` is shown and decides nothing: a part of the frame while the game sets the pace (unless it
 * is an objective), a frame time while every run waited for the display.
 */
export function judgeSets(before, after, { confidence = 0.95, minEffect = 2, objective = null, maxRegression = null, visualLimit = 2, size = null } = {}) {
  const notes = [];
  const result = (verdict, reason, extra = {}) => ({ decision: verdict === "improvement" ? "keep" : "revert", verdict, reason, runs: [before.runs.length, after.runs.length], metrics: [], ...extra, ...(notes.length ? { notes } : {}) });
  if (before.runs.length < 2 || after.runs.length < 2) {
    return result("not comparable", `A set needs at least 2 readable runs to show its spread: ${before.name} has ${before.runs.length}, ${after.name} has ${after.runs.length}.`);
  }
  const keys = new Set([...setups(before), ...setups(after)]);
  if (keys.size > 1) {
    return result("not comparable", `The runs differ in GPU, renderer, resolution, window, mode, headless or scene (${keys.size} different setups in ${before.name} and ${after.name}): measure every run on the same machine in the same way.`);
  }
  // The smallest p two groups of these sizes can give at all is 2 / (m + n over m); above alpha nothing can be shown.
  const [m, n] = [before.runs.length, after.runs.length];
  if (2 / choose(m + n, m) > 1 - confidence + 1e-12) notes.push(`With ${m} and ${n} runs no difference in a metric that varies can be significant at ${Math.round(confidence * 100)}%: measure at least ${runsNeeded(confidence)} runs per set.`);
  if (software(before) || software(after)) notes.push("Software renderer: frame times show CPU-side and relative cost, not what a GPU will do. Draw calls, primitives, nodes and memory are exact.");
  const rows = [];
  for (const [key, name, get, random] of METRICS) {
    const j = judgeMetric(before.runs.map((r) => get(r.report)), after.runs.map((r) => get(r.report)), { confidence, minEffect, deterministic: !random });
    if (j && j.runs[0] === before.runs.length && j.runs[1] === after.runs.length) rows.push({ key, metric: name, ...j, confidence });
  }
  if (size && num(size.before) !== null && num(size.after) !== null) {
    rows.push({ key: "size", metric: "build size MB", ...judgeMetric([size.before], [size.after], { confidence, minEffect }), confidence });
  }
  for (const r of rows) delete r.runs;
  const pace = pacedBy(before, after);
  for (const r of rows) {
    const moved = Math.abs(r.after - r.before);
    if (PARTS.has(r.key)) {
      if (moved < PART_MIN_MS && r.verdict !== "same") r.verdict = "unclear";
      if (!pace && !objective?.includes(r.key)) r.judged = false;
    } else if (pace && FRAME_TIMES.has(r.key) && moved < pacedFloor(pace)) {
      if (r.verdict !== "same") r.verdict = "unclear";
      r.judged = false;
    }
  }
  if (pace) notes.push(`Every run waited for ${pace.what}: the frame times cannot show what a change does, so the time of the GPU and of the CPU decide instead. A GPU that waits may run at a lower clock, so read its milliseconds as a comparison, not as the frame rate it could reach.`);
  // The picture, from the screenshots of the first run of each set, when both have them.
  let picture = { visual: "not compared" };
  try {
    const c = compare({ root: dirname(before.runs[0].file) }, before.runs[0].file, after.runs[0].file, { visualLimit });
    picture = { visual: c.visual, ...(c.worst_picture_change_percent !== null ? { worst_change_percent: c.worst_picture_change_percent } : {}), ...(c.worst_spot ? { worst_spot: c.worst_spot } : {}) };
  } catch {
    /* no frame data or unreadable screenshots: not compared */
  }
  // The build size trades against speed by design (a visibility range is a line in a scene file, a stand-in is a
  // new file): it is always shown, counts as a win, and guards only when it is named as an objective.
  const judged = rows.filter((r) => r.judged !== false);
  const guards = judged.filter((r) => r.key !== "size" || objective?.includes("size"));
  for (const r of judged) if (!guards.includes(r) && r.verdict === "worse") r.guard = false;
  const goals = objective?.length ? judged.filter((r) => objective.includes(r.key)) : judged;
  const worse = guards.filter((r) => r.verdict === "worse");
  const better = goals.filter((r) => r.verdict === "better");
  const done = (verdict, reason) => result(verdict, reason, { metrics: rows, picture, better: better.map((r) => r.key), worse: worse.map((r) => r.key) });
  if (objective?.length && !goals.length) {
    const shown = rows.some((r) => objective.includes(r.key));
    notes.push(shown ? `The objective (${objective.join(", ")}) cannot move while the frame waits: name gpu_ms or render_cpu_ms instead, or turn the frame limit off in the graphics driver.` : `None of the objective metrics (${objective.join(", ")}) has a value in these runs.`);
  }
  if (worse.length) return done("regression", `Significantly worse: ${worse.map(describe).join("; ")}.`);
  if (picture.visual === "changed") return done("picture changed", `The screenshots differ in ${picture.worst_change_percent}% of the pixels at the worst station (limit ${visualLimit}%)${picture.worst_spot && picture.worst_change_percent <= visualLimit ? `, but one place of ${picture.worst_spot.percent}% of the picture changed as a whole at station ${picture.worst_spot.station}` : ""}: look at them before keeping this.`);
  if (maxRegression !== null) {
    // Not shown to be worse is not shown to be safe: every metric must exclude a regression of this size. An exact
    // metric does so by its values; a varying one by the upper end of its interval, in percent of the median
    // before, or (from a median of 0, where any rise is unbounded in percent) by an interval that ends at 0.
    const over = (r) => {
      if (PARTS.has(r.key) && r.ci && r.ci[1] < PART_MIN_MS) return false; // hundredths of a ms are large in percent only
      if (r.exact) return r.change_percent === null ? r.after > r.before : r.change_percent > maxRegression;
      if (r.ci_percent) return r.ci_percent[1] > maxRegression;
      return !(r.ci && r.ci[1] <= 0);
    };
    const why = (r) => (r.exact ? `exactly ${r.change_percent === null ? `${r.before} -> ${r.after}` : `+${r.change_percent}%`}` : r.ci_percent ? `interval up to +${r.ci_percent[1]}%` : r.ci ? `interval up to +${r.ci[1]} from a median of 0` : "no interval with these runs");
    const open = guards.filter((r) => r.verdict !== "better" && over(r));
    if (open.length) {
      const fix = open.every((r) => r.exact) ? "the runs show it exactly, so more runs will not change it: take the change back, or raise max_regression" : "measure more runs, or drop max_regression";
      return done("regression not ruled out", `A regression of more than ${maxRegression}% cannot be ruled out for ${open.map((r) => `${r.metric} (${why(r)})`).join(", ")}: ${fix}.`);
    }
  }
  if (better.length) return done("improvement", `Significantly better: ${better.map(describe).join("; ")}. Nothing is significantly worse.`);
  const sized = goals.filter((r) => !PARTS.has(r.key) || Math.abs(r.after - r.before) >= PART_MIN_MS);
  const frame = rows.find((r) => r.key === (pace ? "gpu_ms" : "frame_p50"));
  const floor = frame && frame.detectable_percent !== null && frame.detectable_percent !== undefined ? ` These runs could show a change of the median ${pace ? "GPU" : "frame"} time from about ${Math.max(frame.detectable_percent, minEffect)}% (run-to-run noise ${frame.noise_percent}%).` : "";
  return done("no significant change", `No ${objective?.length ? "objective " : ""}metric is significantly better${sized.length ? ` (largest move: ${describe([...sized].sort((x, y) => Math.abs(y.change_percent ?? 0) - Math.abs(x.change_percent ?? 0))[0])})` : ""}.${floor}`);
}

// ---- the copy -----------------------------------------------------------------------------------------------------

const MARKER = "experiment-candidate.json";
const inside = (child, parent) => child === parent || child.startsWith(parent + sep);

/** Copies the project to `target` (never over a folder this tool did not make) and returns it as a Project. */
function makeCandidate(project, target, { name, importCache }) {
  const root = project.root;
  const state = join(root, ".gameoptimizer");
  const real = realOf(target);
  if (inside(real, realOf(root)) && !inside(real, realOf(state))) throw new OptimizerError(`candidate ${target} is inside the game's own files.`, "The copy would become part of the game. Leave candidate out (the copy is made under .gameoptimizer/experiments/), or name a folder outside the project.");
  if (inside(realOf(root), real)) throw new OptimizerError(`candidate ${target} holds the project itself.`, "Name a new folder next to the project, or leave candidate out.");
  const marker = join(target, ".gameoptimizer", MARKER);
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new OptimizerError(`candidate ${target} is a file.`, "Name a folder.");
    if (readdirSync(target).length && !existsSync(marker)) throw new OptimizerError(`candidate ${target} exists and is not a copy an experiment made: nothing was written.`, "Name a new or empty folder, or leave candidate out.");
    rmSync(target, { recursive: true, force: true });
  }
  mkdirSync(target, { recursive: true });
  const skip = new Set([".gameoptimizer", ".git", ...(importCache ? [] : [".godot"])]);
  // Entry by entry: the default copy lives inside the project (under .gameoptimizer, which is left out).
  for (const entry of readdirSync(root)) if (!skip.has(entry)) cpSync(join(root, entry), join(target, entry), { recursive: true, verbatimSymlinks: true });
  mkdirSync(join(target, ".gameoptimizer"), { recursive: true });
  writeFileSync(join(target, ".gameoptimizer", ".gdignore"), "");
  writeFileSync(marker, JSON.stringify({ experiment: name, source: root }, null, 1));
  return new Project(target);
}

const sizeOf = (project) => {
  try {
    const r = sizeReport(project, { limit: 1 });
    return { mb: r.total_mb };
  } catch {
    return null;
  }
};

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** What the kept fixes changed, from the copy's journal, each file checked against the original. */
function patchOf(project, candidate, kept) {
  const all = kept.flatMap((k) => [...(k.with ?? []), k]);
  const ids = new Set(all.map((k) => k.journal));
  const touched = new Map();
  for (const e of journalEntries(candidate)) {
    if (e.undone || !ids.has(e.id)) continue;
    for (const f of e.changed) if (!touched.has(f)) touched.set(f, "changed");
    for (const f of e.created) touched.set(f, "created");
    for (const f of e.deleted) touched.set(f, "deleted");
  }
  const files = { changed: [], created: [], deleted: [] };
  for (const f of [...touched.keys()].sort()) {
    const [orig, cand] = [join(project.root, f), join(candidate.root, f)];
    const [had, has] = [existsSync(orig) && statSync(orig).isFile(), existsSync(cand) && statSync(cand).isFile()];
    if (had && !has) files.deleted.push(f);
    else if (!had && has) files.created.push(f);
    else if (had && has && sha(orig) !== sha(cand)) files.changed.push(f);
  }
  const cut = (list) => (list.length > 40 ? [...list.slice(0, 40), `... ${list.length - 40} more`] : list);
  return {
    candidate: candidate.root,
    files_changed: cut(files.changed),
    files_created: cut(files.created),
    files_deleted: cut(files.deleted),
    counts: { changed: files.changed.length, created: files.created.length, deleted: files.deleted.length },
    // The same fixes on the original, in the order they were kept: each is deterministic, so this is the patch.
    apply: all.map((k) => ({ tool: "optimizer_fix", args: { ...k.args, project: project.root } })),
  };
}

// ---- the loop -----------------------------------------------------------------------------------------------------

/** The fixes to try: the given ones, or the audit's plan without its optional and structural steps. */
function hypotheses(candidate, fixes, target) {
  const plan = audit(candidate, { target }).plan.steps;
  const byFix = new Map(plan.map((s) => [s.args.fix, s]));
  const strip = (args) => Object.fromEntries(Object.entries(args).filter(([k]) => k !== "project"));
  if (fixes?.length) {
    return fixes.map((fix) => {
      const step = byFix.get(fix);
      return { fix, args: step ? strip(step.args) : { fix }, title: step?.title ?? fix, in_plan: !!step };
    });
  }
  // install changes no number on its own: it is applied together with the fix that needs it (NEEDS_INSTALL).
  const out = (s) => s.optional || STRUCTURAL.has(s.args.fix) || s.args.fix === "install";
  const left = plan.filter(out).map((s) => s.args.fix);
  return { list: plan.filter((s) => !out(s)).map((s) => ({ fix: s.args.fix, args: strip(s.args), title: s.title, in_plan: true })), left };
}

/** The named fixes are known and each named once: checked before anything is copied or deleted. */
function checkFixes(fixes, known) {
  const seen = new Set();
  for (const fix of fixes ?? []) {
    if (!known.includes(fix)) throw new OptimizerError(`Unknown fix "${fix}".`, `Fixes: ${known.join(", ")}.`);
    if (seen.has(fix)) throw new OptimizerError(`fixes names "${fix}" twice.`, "An experiment tries each fix once.");
    seen.add(fix);
  }
}

const noBaseline = (base, replay, samplesDir, recorded) =>
  new OptimizerError(`The baseline has ${base.set ? base.set.runs.length : "no"} readable runs: an experiment needs at least 2 runs of the game before any fix.`, replay ? `Put the benchmark reports of the unchanged game in ${join(samplesDir, "baseline")}. Sets found: ${recorded.map((s) => `${s.name} (${s.runs.length} runs${s.origin === "measure" ? ", of action measure: never a state of the loop" : ""})`).join(", ") || "none"}.` : "Look at the errors of optimizer_bench on this project.");

/**
 * Runs the experiment. `samples`: replay the recorded sets of that folder (no Godot). Without it every state is
 * measured `runs` times with optimizer_bench (`measure` and `benchFn` exist for the tests).
 */
export async function runExperiment(opts, { applyFix, knownFixes, benchFn = bench } = {}) {
  const project = new Project(opts.project ?? ".");
  const name = experimentName(opts.name);
  const dir = experimentDir(project, name);
  const replay = typeof opts.samples === "string" && opts.samples.trim() !== "";
  const judge = { confidence: opts.confidence ?? 0.95, minEffect: opts.min_effect ?? 2, objective: opts.objective ?? null, maxRegression: opts.max_regression ?? null, visualLimit: opts.visual_limit ?? 2 };
  const runs = opts.runs ?? 5;
  let recorded = null;
  if (replay) recorded = readSamples(opts.samples.trim());
  else {
    try {
      if (benchFn === bench) findGodot(opts.godot);
    } catch (e) {
      if (!(e instanceof OptimizerError)) throw e;
      throw new OptimizerError(`${e.message} A live experiment measures every step in Godot.`, `${e.hint ?? ""}\nWithout Godot: pass samples, a folder of recorded sample sets (one folder per measured state), to replay an experiment that was measured elsewhere.`.trim());
    }
  }
  checkFixes(opts.fixes, knownFixes);
  const samplesDir = replay ? resolve(opts.samples.trim()) : join(dir, "samples");
  // Every input is checked before the earlier copy or any set is touched: a mistake leaves the last result as it was.
  if (replay) {
    const b = findSet(recorded, [], 0);
    if (!b.set || b.set.runs.length < 2) throw noBaseline(b, replay, samplesDir, recorded);
  }
  ensureState(project, dir);
  if (!replay) ownState(project, samplesDir);
  const candidate = makeCandidate(project, resolve(opts.candidate ?? ownState(project, join(dir, "candidate"))), { name, importCache: !replay });
  const picked = hypotheses(candidate, opts.fixes, opts.target);
  const list = Array.isArray(picked) ? picked : picked.list;
  // A live run replaces the sets it writes itself (baseline, 01-<fix>, ...); the sets of action measure stay.
  if (!replay && existsSync(samplesDir)) for (const n of readdirSync(samplesDir)) if (RUN_SET.test(n)) rmSync(join(samplesDir, n), { recursive: true, force: true });
  const options = { scene: opts.scene, frames: opts.frames, warmup: opts.warmup, mode: opts.bench_mode, renderer: opts.renderer, resolution: opts.resolution, headless: opts.headless, godot: opts.godot };
  let pendingImport = false;
  const obtain = async (stack, index) => {
    if (replay) return findSet(recorded, stack, index);
    const set = await measureSet(candidate, ownState(project, join(samplesDir, setName(index, stack[stack.length - 1]))), { runs, stack, options, reimport: pendingImport, benchFn });
    pendingImport = false;
    return { set };
  };
  const warnings = [];
  const steps = [];
  const kept = [];
  const base = await obtain([], 0);
  if (!base.set || base.set.runs.length < 2) throw noBaseline(base, replay, samplesDir, recorded);
  if (base.unverified) warnings.push("The baseline set records no stack (no set.json): it is taken as the unchanged game.");
  let reference = base.set;
  let size = sizeOf(candidate);
  for (const [i, h] of list.entries()) {
    const index = i + 1;
    const step = { n: index, fix: h.fix, title: h.title, args: h.args, ...(h.in_plan ? {} : { in_plan: false }) };
    steps.push(step);
    // Every journal entry of this step, the kit first when the fix needs it: undone together, newest first.
    const entries = [];
    const takeBack = () => {
      for (const e of [...entries].reverse()) {
        const u = undo(candidate, e.journal, { force: true });
        if (u.undone === null) throw new OptimizerError(`The fix ${e.fix} could not be undone on the copy: ${u.message}`, `The copy ${candidate.root} is left as it is; the original project was not touched.`);
        if (REIMPORT.has(e.fix)) pendingImport = true;
      }
    };
    let applied;
    try {
      if (NEEDS_INSTALL.has(h.fix) && !kept.some((k) => k.fix === "install" || k.with?.some((w) => w.fix === "install"))) {
        const kit = await applyFix({ fix: "install", project: candidate.root });
        if (kit.journal) entries.push({ fix: "install", args: { fix: "install" }, journal: kit.journal });
      }
      applied = await applyFix({ ...h.args, project: candidate.root });
    } catch (e) {
      if (!(e instanceof OptimizerError)) throw e;
      takeBack();
      Object.assign(step, { decision: "skipped", reason: `The fix could not be applied: ${e.message}` });
      continue;
    }
    if (!applied.journal) {
      takeBack();
      Object.assign(step, { decision: "skipped", reason: "Nothing to change: the project already has this fix." });
      continue;
    }
    const before = entries.slice();
    entries.push({ fix: h.fix, args: h.args, journal: applied.journal });
    step.journal = applied.journal;
    if (before.length) step.with = before.map((e) => e.fix);
    const entry = journalEntries(candidate).find((e) => e.id === applied.journal);
    if (entry) step.files = { changed: entry.changed.length, created: entry.created.length, deleted: entry.deleted.length };
    for (const e of entries) if (REIMPORT.has(e.fix)) pendingImport = true;
    const stack = [...kept.map((k) => k.fix), h.fix];
    const revert = (reason, extra = {}) => {
      takeBack();
      Object.assign(step, { decision: "reverted", reason, undone: true, ...extra });
    };
    let got;
    try {
      got = await obtain(stack, index);
    } catch (e) {
      if (!(e instanceof OptimizerError)) throw e;
      revert(`The game could not be measured with this fix: ${e.message}`);
      continue;
    }
    if (!got.set) {
      revert(got.mismatch ? `Not measured: the recorded set ${got.mismatch.name} was measured with ${got.mismatch.stack.length ? got.mismatch.stack.join(" + ") : "no fix"}, not with ${stack.join(" + ")} (an earlier step was decided differently when it was recorded). Measure this state again.` : `Not measured: the recording has no set "${got.wanted}" for ${stack.join(" + ")}.`, { verdict: "not measured" });
      continue;
    }
    if (got.unverified) warnings.push(`The set ${got.set.name} records no stack (no set.json): it is taken as measured with ${stack.join(" + ")}.`);
    const after = sizeOf(candidate);
    const j = judgeSets(reference, got.set, { ...judge, size: size && after ? { before: size.mb, after: after.mb } : null });
    Object.assign(step, { set: got.set.name, against: reference.name, runs: j.runs, verdict: j.verdict, metrics: j.metrics, picture: j.picture, ...(j.notes ? { notes: j.notes } : {}), ...(got.set.unreadable.length ? { unreadable: got.set.unreadable.slice(0, 5) } : {}) });
    if (j.decision === "keep") {
      Object.assign(step, { decision: "kept", reason: j.reason });
      kept.push({ fix: h.fix, args: h.args, journal: applied.journal, with: before });
      reference = got.set;
      size = after;
    } else revert(j.reason);
  }
  // The whole road: the last kept state against the untouched game.
  const total = kept.length && reference !== base.set ? judgeSets(base.set, reference, { ...judge, objective: null, maxRegression: null }) : null;
  const count = (d) => steps.filter((s) => s.decision === d).length;
  const patch = patchOf(project, candidate, kept);
  if (!Array.isArray(picked) && picked.left.length) warnings.push(`Not tried: ${picked.left.join(", ")} (optional or structural steps of the plan, and install, which changes no number on its own and is applied with partition or origin). Name them in fixes to try them.`);
  if (!list.length) warnings.push("The audit's plan has no fix to try. Name fixes, or change code and judge it with action judge.");
  const result = {
    experiment: name,
    project: project.root,
    source: replay ? "replay" : "live",
    samples: samplesDir,
    settings: { confidence: judge.confidence, min_effect_percent: judge.minEffect, ...(judge.maxRegression !== null ? { max_regression_percent: judge.maxRegression } : {}), ...(judge.objective ? { objective: judge.objective } : {}), ...(replay ? {} : { runs }) },
    baseline: { set: base.set.name, runs: base.set.runs.length, ...Object.fromEntries(METRICS.slice(0, 3).map(([key, , get]) => [key, summary(base.set, get)])) },
    steps,
    kept: kept.map((k) => k.fix),
    counts: { tried: steps.length, kept: count("kept"), reverted: count("reverted"), skipped: count("skipped") },
    ...(total ? { total: { against: base.set.name, set: reference.name, verdict: total.verdict, metrics: total.metrics.filter((m) => m.verdict !== "same") } } : {}),
    patch,
    ...(warnings.length ? { warnings } : {}),
    next: kept.length
      ? `Kept ${kept.map((k) => k.fix).join(", ")}. Apply them to the project with the calls in patch.apply (in that order), or review the copy at ${relative(project.root, candidate.root) || candidate.root}.`
      : "No fix was kept: the project is as it was. Findings without a fix are code or content changes: make one, measure it with action measure and judge it with action judge.",
  };
  writeFileSync(join(dir, "experiment.json"), JSON.stringify(result, null, 1));
  writeFileSync(join(dir, "report.md"), experimentMarkdown(result));
  return { ...result, files: { result: join(dir, "experiment.json"), report: join(dir, "report.md") } };
}

function summary(set, get) {
  const values = set.runs.map((r) => get(r.report)).filter((v) => v !== null).sort((a, b) => a - b);
  if (!values.length) return null;
  const mid = values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return { median: r3(mid), min: r3(values[0]), max: r3(values[values.length - 1]) };
}

// ---- judging any two groups of runs -------------------------------------------------------------------------------

/**
 * A group of runs from its names: each a set of the experiment, a folder of reports, a report file, or a run label,
 * looked up in that order (a set of the experiment comes before a folder of that name in the current folder). A
 * report without frame data counts as unreadable, wherever it comes from.
 */
export function resolveGroup(project, name, entries, what) {
  const set = { name: what, dir: null, stack: null, origin: null, runs: [], unreadable: [] };
  const seen = new Set();
  const add = (s) => {
    for (const r of s.runs) if (!seen.has(r.file)) seen.add(r.file), set.runs.push(r);
    set.unreadable.push(...s.unreadable);
  };
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) throw new OptimizerError(`${what} holds ${JSON.stringify(entry)}, not a name.`);
    const e = entry.trim();
    const own = NAME.test(e) ? join(experimentDir(project, name), "samples", e) : null;
    if (own && existsSync(own) && statSync(own).isDirectory()) add(readSet(own));
    else if (existsSync(e) && statSync(e).isDirectory()) add(readSet(resolve(e)));
    else {
      const r = loadReport(project, e);
      if (seen.has(r.file)) continue;
      seen.add(r.file);
      if (!(num(r.report.frame_ms?.p50) > 0)) set.unreadable.push({ file: e, reason: "no frame data" });
      else set.runs.push(r);
    }
  }
  if (entries.length === 1) set.name = entries[0].trim();
  return set;
}

export function judgeGroups(opts) {
  const project = new Project(opts.project ?? ".");
  const name = experimentName(opts.name);
  const before = resolveGroup(project, name, opts.before?.length ? opts.before : ["before"], "before");
  const after = resolveGroup(project, name, opts.after?.length ? opts.after : ["after"], "after");
  const j = judgeSets(before, after, { confidence: opts.confidence ?? 0.95, minEffect: opts.min_effect ?? 2, objective: opts.objective ?? null, maxRegression: opts.max_regression ?? null, visualLimit: opts.visual_limit ?? 2 });
  const unreadable = [...before.unreadable, ...after.unreadable];
  return {
    before: before.name,
    after: after.name,
    runs: j.runs,
    decision: j.decision,
    verdict: j.verdict,
    reason: j.reason,
    settings: { confidence: opts.confidence ?? 0.95, min_effect_percent: opts.min_effect ?? 2, ...(opts.max_regression !== undefined ? { max_regression_percent: opts.max_regression } : {}), ...(opts.objective ? { objective: opts.objective } : {}) },
    metrics: j.metrics,
    ...(j.picture ? { picture: j.picture } : {}),
    ...(j.notes ? { notes: j.notes } : {}),
    ...(unreadable.length ? { unreadable: unreadable.slice(0, 10) } : {}),
    next: j.decision === "keep" ? "Keep the change." : j.verdict === "no significant change" ? "The runs do not show a win: take the change back, or measure more runs if the effect you expect is smaller than what these runs can show." : j.verdict === "not comparable" ? "Measure both sets again, on one machine, in one way." : "Take the change back (optimizer_undo for a fix, git for code), or tune it and measure again.",
  };
}

/** Measures the project as it is into a named set of the experiment. Needs Godot. */
export async function measureAction(opts, { benchFn = bench } = {}) {
  const project = new Project(opts.project ?? ".");
  const name = experimentName(opts.name);
  if (opts.set === undefined) throw new OptimizerError("action measure needs set: the name of the sample set to measure.", 'For example set "before", then make your change and measure set "after"; action judge compares the two.');
  const set = experimentName(opts.set, "set");
  if (RUN_SET.test(set)) throw new OptimizerError(`set "${set}" is a name the sets of a run have (baseline, 01-<fix>, ...): a live run of the experiment would replace it.`, 'Name it for the state it measures, e.g. "before" or "after".');
  if (benchFn === bench) findGodot(opts.godot);
  const dir = experimentDir(project, name);
  ensureState(project, dir);
  const target = ownState(project, join(dir, "samples", set));
  const options = { scene: opts.scene, frames: opts.frames, warmup: opts.warmup, mode: opts.bench_mode, renderer: opts.renderer, resolution: opts.resolution, headless: opts.headless, godot: opts.godot };
  const s = await measureSet(project, target, { runs: opts.runs ?? 5, stack: null, options, reimport: opts.reimport === true, benchFn });
  // The judge call that compares this set with the one measured before it, for this experiment.
  const named = name === "experiment" ? "" : `, "name": ${JSON.stringify(name)}`;
  const others = readSamples(join(dir, "samples")).map((x) => x.name).filter((x) => x !== set && !RUN_SET.test(x));
  const prior = set === "before" ? null : others.includes("before") ? "before" : others.length === 1 ? others[0] : null;
  const judgeCall = (b, a) => `optimizer_experiment {"action": "judge"${named}, "before": [${JSON.stringify(b)}], "after": [${JSON.stringify(a)}]}`;
  const later = set === "after" ? "after-2" : "after";
  return {
    experiment: name,
    set,
    dir: s.dir,
    runs: s.runs.length,
    ...Object.fromEntries(METRICS.slice(0, 3).map(([key, , get]) => [key, summary(s, get)])),
    ...(s.errors.length ? { errors: s.errors } : {}),
    next: prior ? `Judge it: ${judgeCall(prior, set)}.` : `Make one change, then measure again with set "${later}"${named ? ` and name ${JSON.stringify(name)}` : ""}, and judge it: ${judgeCall(set, later)}.`,
  };
}

const RESULT_KEYS = ["experiment", "project", "source", "samples", "settings", "baseline", "steps", "kept", "counts", "total", "patch", "warnings", "next"];

/** The experiments of a project and what each decided. */
export function experimentStatus(opts) {
  const project = new Project(opts.project ?? ".");
  const root = join(project.root, ".gameoptimizer", "experiments");
  const names = existsSync(root) ? readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory()).sort(byNumber) : [];
  if (opts.name !== undefined) {
    const name = experimentName(opts.name);
    const file = join(root, name, "experiment.json");
    if (existsSync(file)) {
      let data;
      try {
        data = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        throw new OptimizerError(`${file} is not valid JSON: ${e.message}`, "Run the experiment again.");
      }
      if (!data || typeof data !== "object" || !Array.isArray(data.steps) || !data.counts || !data.settings || !data.patch) throw new OptimizerError(`${file} is not the result of an experiment.`, "Run the experiment again.");
      // Only what a run writes: a file that came with the project cannot speak for the tool (its action, its text).
      return { ...Object.fromEntries(RESULT_KEYS.filter((k) => k in data).map((k) => [k, data[k]])), files: { result: file, report: join(root, name, "report.md") } };
    }
    if (!names.includes(name)) throw new OptimizerError(`No experiment "${name}".`, names.length ? `Experiments here: ${names.join(", ")}.` : "Run optimizer_experiment first.");
  }
  const list = (opts.name !== undefined ? [opts.name] : names).map((n) => {
    const out = { experiment: n };
    const file = join(root, n, "experiment.json");
    if (existsSync(file)) {
      try {
        const r = JSON.parse(readFileSync(file, "utf8"));
        Object.assign(out, { source: r.source, kept: r.kept, counts: r.counts });
      } catch {
        out.error = "experiment.json is not valid JSON";
      }
    }
    const samples = join(root, n, "samples");
    if (existsSync(samples)) out.sets = readSamples(samples).map((s) => ({ set: s.name, runs: s.runs.length }));
    return out;
  });
  return { experiments: list, next: list.length ? "Pass name for the full result of one experiment." : "No experiment yet: optimizer_experiment runs one (with Godot, or with samples from recorded runs)." };
}

// ---- text ---------------------------------------------------------------------------------------------------------

const signed = (v) => (v === null || v === undefined ? "-" : `${v > 0 ? "+" : ""}${v}%`);
const interval = (m) => (m.exact ? "exact" : m.ci_percent ? `${signed(m.ci_percent[0])} to ${signed(m.ci_percent[1])}` : "-");

const verdictText = (m) => (m.judged === false && m.verdict !== "same" ? `${m.verdict} (shown only)` : m.verdict);

export function metricsTable(metrics) {
  const head = ["metric", "before", "after", "change", "interval", "p", "noise", "verdict"];
  const rows = metrics.map((m) => [m.metric, String(m.before), String(m.after), signed(m.change_percent), interval(m), m.exact ? "-" : String(m.p), m.exact ? "0%" : `${m.noise_percent}%`, verdictText(m)]);
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  return [head, ...rows].map((r) => "  " + r.map((v, i) => (i === 0 || i === 7 ? v.padEnd(w[i]) : v.padStart(w[i]))).join("  ").trimEnd());
}

export function experimentText(r) {
  const L = [`Experiment ${r.experiment} (${r.source}, ${Math.round(r.settings.confidence * 100)}% confidence, effects above ${r.settings.min_effect_percent}%): ${r.counts.kept} kept, ${r.counts.reverted} reverted, ${r.counts.skipped} skipped`];
  if (r.baseline?.frame_p50) L.push(`baseline: ${r.baseline.runs} runs, frame time p50 ${r.baseline.frame_p50.median} ms (${r.baseline.frame_p50.min} to ${r.baseline.frame_p50.max})`);
  for (const s of r.steps) {
    L.push("", `${s.n}. ${s.fix}: ${s.decision.toUpperCase()}${s.verdict ? ` (${s.verdict})` : ""}`, `   ${s.reason}`);
    if (s.metrics?.length) L.push(...metricsTable(s.metrics.filter((m) => m.verdict !== "same")).map((l) => " " + l));
    for (const n of s.notes ?? []) L.push(`   note: ${n}`);
  }
  if (r.total) L.push("", `All kept fixes against the baseline: ${r.total.verdict}`, ...metricsTable(r.total.metrics));
  L.push("", `Patch: ${r.patch.counts.changed} files changed, ${r.patch.counts.created} created, ${r.patch.counts.deleted} deleted in the copy ${r.patch.candidate}`);
  for (const w of r.warnings ?? []) L.push(`note: ${w}`);
  L.push("", r.next);
  return L.join("\n");
}

/** One Markdown table row: line breaks become spaces, then backslashes and pipes are escaped, so no cell can end early. */
export const mdRow = (cells) => `| ${cells.map((c) => String(c).replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\\|]/g, "\\$&")).join(" | ")} |`;
const mdMetrics = (metrics) => [mdRow(["Metric", "Before", "After", "Change", "Interval", "p", "Noise", "Verdict"]), mdRow(["---", "---:", "---:", "---:", "---:", "---:", "---:", "---"]), ...metrics.map((m) => mdRow([m.metric, m.before, m.after, signed(m.change_percent), interval(m), m.exact ? "-" : m.p, m.exact ? "0%" : `${m.noise_percent}%`, verdictText(m)]))];

export function experimentMarkdown(r) {
  const L = [`# Experiment ${r.experiment}`, "", `${r.counts.tried} fixes tried one at a time on a copy of the project (${r.source === "replay" ? "replayed from recorded runs" : `${r.settings.runs} runs per state`}): **${r.counts.kept} kept**, ${r.counts.reverted} reverted, ${r.counts.skipped} skipped. A fix is kept only when a metric is significantly better at ${Math.round(r.settings.confidence * 100)}% confidence by more than ${r.settings.min_effect_percent}% and no metric is significantly worse.`, ""];
  L.push(mdRow(["#", "Fix", "Decision", "Why"]), mdRow(["---:", "---", "---", "---"]), ...r.steps.map((s) => mdRow([s.n, `\`${s.fix}\``, s.decision, s.reason])), "");
  for (const s of r.steps.filter((x) => x.metrics?.length)) {
    L.push(`## ${s.n}. ${s.fix}: ${s.decision}`, "", `${s.set} (${s.runs[1]} runs) against ${s.against} (${s.runs[0]} runs). Picture: ${s.picture?.visual ?? "not compared"}.`, "", ...mdMetrics(s.metrics), "");
    for (const n of s.notes ?? []) L.push(`Note: ${n}`, "");
  }
  if (r.total) L.push("## All kept fixes against the baseline", "", ...mdMetrics(r.total.metrics), "");
  L.push("## Patch", "", `${r.patch.counts.changed} files changed, ${r.patch.counts.created} created, ${r.patch.counts.deleted} deleted. To apply it to the project:`, "", ...(r.patch.apply.length ? r.patch.apply.map((c, i) => `${i + 1}. \`${c.tool} ${JSON.stringify(Object.fromEntries(Object.entries(c.args).filter(([k]) => k !== "project")))}\``) : ["Nothing to apply."]), "");
  for (const w of r.warnings ?? []) L.push(`Note: ${w}`, "");
  return L.join("\n");
}

export function judgeText(r) {
  const L = [`${r.after} (${r.runs[1]} runs) against ${r.before} (${r.runs[0]} runs): ${r.verdict}: ${r.decision}`, r.reason];
  if (r.metrics.length) L.push("", ...metricsTable(r.metrics));
  if (r.picture) L.push("", `picture: ${r.picture.visual}${r.picture.worst_change_percent !== undefined ? ` (worst station ${r.picture.worst_change_percent}% of pixels changed)` : ""}`);
  for (const n of r.notes ?? []) L.push(`note: ${n}`);
  L.push("", r.next);
  return L.join("\n");
}

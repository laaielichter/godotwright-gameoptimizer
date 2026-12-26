// The start of the game, measured: how long the engine, the autoloads, the main scene, the first picture and the
// streaming take, over several launches. The engine's own times come from its --benchmark-file option (editor
// binaries), the rest from marks the probe writes.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Project, OptimizerError } from "./project.mjs";
import { bench } from "./bench.mjs";
import { judgeMetric, median, runsNeeded } from "./stats.mjs";
import { cleanLabel } from "./popin.mjs";

const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export const PHASES = {
  engine: { name: "the engine", change: "Godot's own start: window, renderer, servers. Little of it is the game's; extensions and a very large project.godot add to it." },
  autoloads: { name: "the autoloads", change: "Every autoload loads and runs _ready before the main scene: take out preloads of scenes and textures, and load what the first screen does not need later, on a thread." },
  main_scene: { name: "loading the main scene", change: "The main scene loads whole, on the main thread, with all it refers to. Start with a small scene (a menu or a loading screen) that loads the world with ResourceLoader.load_threaded_request()." },
  first_picture: { name: "from the scene to the first picture", change: "The first frame draws, compiles and uploads everything in view at once: show a simple screen first and warm up behind it (GOPrewarm)." },
  streaming: { name: "streaming in the world around the start", change: "Load fewer chunks at the start: a smaller load_radius, cheaper chunks near the start, or more of max_concurrent_loads behind a loading screen." },
};

/** The phases of one launch in ms, and the marks since the engine started. A phase that was not seen is null. */
export function phasesOf(report) {
  const s = report?.startup;
  if (!s || num(s.first_process_ms) === null) throw new OptimizerError("This launch has no startup marks: it was measured by an older probe.", "When the project has its own copy of the runtime kit, run optimizer_fix install to update it, then measure again.");
  const e = report.engine_phases ?? {};
  const sec = (key) => (num(e[key]) === null ? null : e[key] * 1000);
  const autoloads = sec("[Startup] Load Autoloads");
  const scene = sec("[Startup] Load Game");
  const exact = autoloads !== null && scene !== null;
  const first = num(s.first_process_ms);
  const draw = num(s.first_draw_ms);
  const settled = num(s.streaming_settled_ms);
  // Godot makes the autoloads and the main scene first and then runs every _ready: the autoloads', then the scene's
  // (the probe is the last autoload). So each of the two has a loading part, which the engine times, and a _ready
  // part, which the probe's marks give. An export template writes no engine times: there the loading of the
  // autoloads cannot be told from the engine, and the main scene's is what lies between the probe and the tree.
  const [entered, ready] = [num(s.tree_entered_ms) ?? num(s.autoloads_ready_ms), num(s.autoloads_ready_ms)];
  const [autoReady, sceneReady] = [Math.max(ready - entered, 0), Math.max(first - ready, 0)];
  const phases = exact
    ? { engine: Math.max(first - autoloads - scene - autoReady - sceneReady, 0), autoloads: autoloads + autoReady, main_scene: scene + sceneReady }
    : { engine: null, autoloads: null, main_scene: Math.max(entered - num(s.probe_created_ms), 0) + sceneReady };
  const shown = draw ?? first;
  return {
    phases: { ...phases, first_picture: draw === null ? null : Math.max(draw - first, 0), streaming: settled === null ? null : Math.max(settled - shown, 0) },
    marks: { first_frame_ms: first, first_picture_ms: draw, streaming_settled_ms: settled },
    scenes: Array.isArray(s.scenes) ? s.scenes : [],
    exact,
  };
}

/** Several launches as one: the median and the range of every phase and mark. */
export function summarize(launches) {
  const read = launches.map(phasesOf);
  const over = (get) => {
    const v = read.map(get).filter((x) => x !== null);
    return v.length === read.length ? { median_ms: r1(median(v)), min_ms: r1(Math.min(...v)), max_ms: r1(Math.max(...v)) } : null;
  };
  const phases = Object.fromEntries(Object.keys(PHASES).map((k) => [k, over((x) => x.phases[k])]));
  const marks = Object.fromEntries(["first_frame_ms", "first_picture_ms", "streaming_settled_ms"].map((k) => [k.replace(/_ms$/, ""), over((x) => x.marks[k])]));
  const scenes = read[0].scenes.map((s, i) => ({ scene: s.scene, ...over((x) => (x.scenes[i]?.scene === s.scene ? num(x.scenes[i].ms) : null)) })).filter((s) => s.median_ms !== undefined);
  const largest = Object.entries(phases).filter(([k, v]) => v && k !== "engine").sort((a, b) => b[1].median_ms - a[1].median_ms)[0]?.[0] ?? null;
  return { phases, marks, scenes, largest, exact: read.every((x) => x.exact), values: read.map((x) => x.marks.streaming_settled_ms ?? x.marks.first_picture_ms ?? x.marks.first_frame_ms) };
}

const dirOf = (project) => join(project.root, ".gameoptimizer", "startup");
function saved(project, label) {
  const dir = dirOf(project);
  // "<label>.run<number>.json"; the number, or null for any other file.
  const runOf = (f) => (f.startsWith(`${label}.run`) ? (/^(\d+)\.json$/.exec(f.slice(label.length + 4))?.[1] ?? null) : null);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => runOf(f) !== null).sort((a, b) => Number(runOf(a)) - Number(runOf(b))) : [];
  return files.map((f) => ({ file: join(dir, f), report: JSON.parse(readFileSync(join(dir, f), "utf8")) }));
}

const setupOf = (r) => JSON.stringify([r.adapter, r.renderer, r.display?.headless === true, r.engine, r.launched_scene]);

export async function startup(root, o = {}) {
  const project = root instanceof Project ? root : new Project(root);
  const label = cleanLabel(o.label, "startup");
  const base = o.baseline ? saved(project, cleanLabel(o.baseline)) : null;
  if (base && !base.length) throw new OptimizerError(`No startup measurement "${o.baseline}".`, "Run optimizer_startup with that label first.");
  if (base && cleanLabel(o.baseline) === label) throw new OptimizerError("label and baseline are the same: this run would replace what it is compared with.", 'Pass another label, for example "after".');
  for (const old of saved(project, label)) rmSync(old.file, { force: true });
  const until = o.untilScene ? `res://${project.rel(o.untilScene)}` : null;
  if (until && !project.exists(project.rel(o.untilScene))) throw new OptimizerError(`Scene not found in the project: ${o.untilScene}`, "until_scene is the scene file the game changes to, for example res://world/world.tscn.");
  const runs = [];
  const errors = new Set();
  const warnings = new Set();
  for (let i = 1; i <= (o.runs ?? 3); i++) {
    const r = await bench(project, { godot: o.godot, headless: o.headless, renderer: o.renderer, label: `${label}.run${i}`, route: false, shots: false, frames: 10, warmup: 0, fixedFps: 0, importFirst: i === 1 && o.reimport ? true : undefined, startup: { seconds: o.seconds ?? 1, untilScene: until } });
    // The saved report also names the scene that was launched, as the ones it is compared with do.
    runs.push(JSON.parse(readFileSync(r.file, "utf8")));
    r.errors.forEach((e) => errors.add(e));
    (r.report.warnings ?? []).forEach((w) => warnings.add(w));
  }
  const now = summarize(runs);
  let comparison = null;
  if (base) {
    const before = base.map((b) => b.report);
    const old = summarize(before);
    if (new Set([...before, ...runs].map(setupOf)).size > 1) comparison = { baseline: o.baseline, verdict: "not comparable", why: "the launches differ in GPU, renderer, headless, engine or scene" };
    else {
      const j = judgeMetric(old.values, now.values, { deterministic: false });
      comparison = { baseline: o.baseline, verdict: j.verdict, before_ms: r1(median(old.values)), after_ms: r1(median(now.values)), change_percent: j.change_percent ?? null, p: j.p ?? null, ...(Math.min(old.values.length, now.values.length) < runsNeeded(0.95) ? { note: `Too few launches to prove a difference: ${runsNeeded(0.95)} or more on both sides are needed.` } : {}) };
    }
  }
  return { label, report: runs[0], runs: runs.length, summary: now, first_ms: r1(now.values[0]), later_ms: now.values.length > 1 ? r1(median(now.values.slice(1))) : null, comparison, errors: [...errors].slice(0, 10), warnings: [...warnings] };
}

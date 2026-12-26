// Frame time intelligence and the cause of hitches, from the `series` the probe writes: every part of every measured
// frame. Pure reading of a saved report: no Godot, no guesses. A hitch whose extra time no measured part explains is
// "unknown", with what is missing.
import { OptimizerError } from "./project.mjs";
import { classifyFrame, frameSetup } from "./bench.mjs";

export const BUDGET_FPS = [30, 60, 90, 120, 144, 240];
const EXPLAINS = 0.5; // a part is the cause when it holds at least half of the frame's extra time
const SPAWN_NODES = 25; // this many nodes more in one frame is building or attaching a part of the world
const UPLOAD_MB = 1; // this much more video memory in one frame is an upload
const PERIOD_MIN = 4; // this many hitches in a row at an even distance make a rhythm
const PERIOD_SPREAD = 0.05;

const r3 = (v) => Math.round(v * 1000) / 1000;
const r1 = (v) => Math.round(v * 10) / 10;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const median = (list) => {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Nearest-rank percentile of a sorted list, as the probe takes it. */
const rank = (sorted, q) => sorted[Math.min(Math.floor(sorted.length * q), sorted.length - 1)];

/**
 * The shape of the frame times: percentiles, the 1% and 0.1% lows (1000 / the mean of the slowest 1% or 0.1% of the
 * frames) and, per frame rate, how many frames missed its budget and the longest run of misses in a row. A tail that
 * the run is too short for is null: the slowest of 300 frames is not a 99.9th percentile.
 */
export function frameTimes(frames, { fps = BUDGET_FPS } = {}) {
  const sorted = [...frames].sort((a, b) => a - b);
  const n = sorted.length;
  const slowest = (part) => {
    const count = Math.floor(n * part);
    if (count < 1) return null;
    const tail = sorted.slice(n - count);
    return r1(1000 / (tail.reduce((a, b) => a + b, 0) / count));
  };
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const budgets = fps.map((rate) => {
    const budget = 1000 / rate;
    let missed = 0;
    let streak = 0;
    let longest = 0;
    for (const f of frames) {
      streak = f > budget ? streak + 1 : 0;
      if (streak) missed++;
      longest = Math.max(longest, streak);
    }
    return { fps: rate, budget_ms: Math.round(budget * 100) / 100, missed, missed_percent: r1((missed / n) * 100), longest_streak: longest };
  });
  return {
    frames: n,
    mean_fps: r1(1000 / mean),
    low_1_percent_fps: slowest(0.01),
    low_0_1_percent_fps: slowest(0.001),
    ms: { p50: r3(rank(sorted, 0.5)), p90: r3(rank(sorted, 0.9)), p95: r3(rank(sorted, 0.95)), p99: n >= 100 ? r3(rank(sorted, 0.99)) : null, p99_9: n >= 1000 ? r3(rank(sorted, 0.999)) : null, max: r3(sorted[n - 1]) },
    budgets,
  };
}

export const CAUSES = {
  "shader-compile": { name: "a pipeline was compiled", change: "Draw the materials once behind the loading screen (GOPrewarm, part of the install fix) and turn the shader baker on for exports (the export fix).", explain: "shader-stutter" },
  "streaming-attach": { name: "a streamed part of the world came in", change: "Lower frame_budget_ms on the GOStreamer, set threaded_instantiate, or make the cells smaller, so less is attached per frame.", explain: "streaming" },
  spawning: { name: "many nodes were made or added in one frame", change: "Spread the spawn over frames: GOSpawnQueue.instantiate_async() for scenes, a loop that stops after about 2 ms for nodes made in code. When resources_change is above 0 the frame also loaded resources from files: load them ahead on a thread.", explain: "streaming" },
  "resource-load": { name: "resources were loaded on the main thread", change: "Load them ahead with ResourceLoader.load_threaded_request() and take them with load_threaded_get() once they are ready; load() and the first instantiate() block the frame.", explain: "load-time" },
  freeing: { name: "many nodes were freed in one frame", change: "Free a slice per frame, or pool what comes back.", explain: "streaming" },
  script: { name: "script work", change: "Something in _process, a timer or a signal runs long in this frame only. optimizer_audit lists searches of the whole tree and work that repeats on a timer; spread it over frames or cache the result.", explain: "scripts" },
  physics: { name: "the physics step", change: "Look for bodies that wake up together, trimesh colliders that are added, and more than one physics tick in the frame.", explain: "physics" },
  "gpu-upload": { name: "video memory grew while drawing", change: "Textures or meshes were uploaded when they were first drawn: draw them behind the loading screen, or stream smaller pieces.", explain: "shader-stutter" },
  gpu: { name: "the GPU", change: "This view costs more GPU time than the rest: compare the station's passes, shadows and transparent surfaces there.", explain: "frame-time" },
  "render-cpu": { name: "rendering on the CPU", change: "More objects or draw calls in this frame than in the rest: visibility ranges, instancing, fewer shadow casters.", explain: "frame-time" },
  "draw-wait": { name: "waiting inside the draw", change: "The draw took long and no viewport's CPU or GPU time explains it: the driver, the present, particles or reflection probes. A GPU profiler (RenderDoc, Nsight, Radeon GPU Profiler) can tell which.", explain: "frame-time" },
  probe: { name: "the probe itself", change: "Not the game: leave this hitch out.", explain: "frame-time" },
  unknown: { name: "unknown", change: "No measured part holds the extra time: it went outside the engine's frame (the operating system, the driver, another program). Measure again; a hitch that comes back at the same place is the game's.", explain: "frame-time" },
};

/** The cause of one long frame: which part holds the extra time, narrowed by what changed in that frame. */
export function classifyHitch(series, i, usual, { software = false } = {}) {
  const at = (key) => (isNum(series[key]?.[i]) ? series[key][i] : 0);
  const delta = (key) => (i > 0 && isNum(series[key]?.[i]) && isNum(series[key]?.[i - 1]) ? series[key][i] - series[key][i - 1] : null);
  const extra = at("frame_ms") - usual.frame_ms;
  const over = (key) => Math.max(at(key) - usual[key], 0);
  // The draw on the main thread holds the CPU render time and the wait for the GPU; GPU time runs beside it.
  const parts = { script: over("script_ms"), physics: over("physics_ms"), draw: over("draw_ms"), probe: over("probe_ms") };
  const evidence = {
    extra_ms: r3(extra),
    parts_extra_ms: Object.fromEntries(Object.entries({ ...parts, render_cpu: over("render_cpu_ms"), gpu: over("gpu_ms") }).filter(([, v]) => v >= 0.05).map(([k, v]) => [k, r3(v)])),
    pipeline_compiles: at("pipeline_compiles"),
    streamer_loading: at("streamer_loading"),
    nodes_change: delta("nodes"),
    resources_change: delta("resources"),
    video_mem_change_mb: delta("video_mem_mb") === null ? null : Math.round(delta("video_mem_mb") * 100) / 100,
  };
  const [part, value] = Object.entries(parts).sort((a, b) => b[1] - a[1])[0];
  const share = extra > 0 ? value / extra : 0;
  const out = (cause, confidence) => ({ cause, confidence, share_of_extra: Math.round(Math.min(share, 1) * 100) / 100, evidence });
  if (share < EXPLAINS) return out("unknown", "none");
  // "measured": the part and what happened in the same frame agree. "likely": the part is measured, the event is the
  // best explanation of what changed in that frame, but something else in the part may have taken the time.
  const nodes = evidence.nodes_change ?? 0;
  if (part === "probe") return out("probe", "measured");
  if (part === "physics") return out("physics", "measured");
  if (part === "script") {
    if (nodes >= SPAWN_NODES && evidence.streamer_loading > 0) return out("streaming-attach", "likely");
    if (nodes >= SPAWN_NODES) return out("spawning", "likely");
    if ((evidence.resources_change ?? 0) >= 1) return out("resource-load", "likely");
    if (nodes <= -SPAWN_NODES) return out("freeing", "likely");
    return out("script", "measured");
  }
  if (evidence.pipeline_compiles > 0) return out("shader-compile", "likely");
  if ((evidence.video_mem_change_mb ?? 0) >= UPLOAD_MB) return out("gpu-upload", "likely");
  if (over("render_cpu_ms") >= value * EXPLAINS) return out("render-cpu", "measured");
  // A software renderer draws on the CPU: its "GPU time" is no GPU's.
  if (over("gpu_ms") >= value * EXPLAINS && !software) return out("gpu", "measured");
  return out("draw-wait", "measured");
}

/**
 * Hitches that come back at an even distance: something on a timer. Looks for the longest chain of hitches one
 * period apart, so a few other hitches in between do not hide it; the chain must hold at least four hitches and 60%
 * of the list. Null when there is no rhythm.
 */
export function rhythm(indexes, series) {
  const list = indexes.slice(0, 80);
  let best = null;
  for (let a = 0; a < list.length; a++) {
    for (let b = a + 1; b < list.length; b++) {
      const period = list[b] - list[a];
      if (period < 3) continue;
      const slack = Math.max(1, Math.round(period * PERIOD_SPREAD));
      const chain = [list[a], list[b]];
      for (let k = b + 1; k < list.length; k++) {
        const gap = list[k] - chain.at(-1);
        if (gap > period + slack) break;
        if (gap >= period - slack) chain.push(list[k]);
      }
      if (!best || chain.length > best.length) best = chain;
    }
  }
  if (!best || best.length < PERIOD_MIN || best.length < list.length * 0.6) return null;
  let wall = 0;
  for (let i = best[0] + 1; i <= best.at(-1); i++) wall += series.frame_ms[i];
  const gaps = best.length - 1;
  return { every_frames: median(best.slice(1).map((v, k) => v - best[k])), every_ms: r1(wall / gaps), hitches: best.length };
}

/**
 * Everything a saved run says about its frame times: percentiles, lows, budgets, and every hitch with its cause.
 * `limit` hitches are listed, longest first; the groups count all of them.
 */
export function analyzeStutter(report, { limit = 10, budgetFps = null } = {}) {
  const s = report?.series;
  if (!s || !Array.isArray(s.frame_ms) || !s.frame_ms.length) {
    throw new OptimizerError("This run has no frame series: it was measured by an older probe.", "Measure again with optimizer_bench (same label). When the project has its own copy of the runtime kit, run optimizer_fix install first to update it.");
  }
  if (!s.frame_ms.every((v) => isNum(v) && v >= 0) || !(Math.max(...s.frame_ms.slice(0, 1000)) > 0)) throw new OptimizerError("The frame series of this run is damaged.", "Measure again with optimizer_bench (same label).");
  const setup = frameSetup(report);
  const usual = {};
  for (const k of ["frame_ms", "script_ms", "physics_ms", "render_cpu_ms", "gpu_ms", "draw_ms", "probe_ms"]) usual[k] = median((s[k] ?? []).filter(isNum));
  // The probe's rule for a hitch: twice the usual frame, and at least 4 ms more.
  const threshold = Math.max(usual.frame_ms * 2, usual.frame_ms + 4);
  const software = setup.unknown === "software renderer";
  const indexes = [];
  s.frame_ms.forEach((v, i) => v > threshold && indexes.push(i));
  const hitches = indexes.map((i) => ({ frame: i, ms: r3(s.frame_ms[i]), pos: s.pos?.[i] ?? null, ...classifyHitch(s, i, usual, { software }) }));
  const groups = [];
  for (const cause of Object.keys(CAUSES)) {
    const list = hitches.filter((h) => h.cause === cause);
    if (!list.length) continue;
    const beat = rhythm(list.map((h) => h.frame), s);
    groups.push({ cause, what: CAUSES[cause].name, hitches: list.length, lost_ms: r1(list.reduce((a, h) => a + h.evidence.extra_ms, 0)), longest_ms: Math.max(...list.map((h) => h.ms)), confidence: list.every((h) => h.confidence === "measured") ? "measured" : cause === "unknown" ? "none" : "likely", ...(beat ? { repeats: beat } : {}), change: CAUSES[cause].change, explain: CAUSES[cause].explain });
  }
  groups.sort((a, b) => b.lost_ms - a.lost_ms);
  const notes = [];
  if (report.display?.headless) notes.push("Headless: nothing was drawn, so hitches from drawing, compiling and uploading cannot show up in this run.");
  if (software) notes.push("Software renderer: drawing ran on the CPU. Hitches from scripts, spawning, loading and physics count; those from drawing say nothing about a real GPU.");
  if (s.truncated) notes.push(`Only the first ${s.frame_ms.length} frames of the run are in the series.`);
  if (/^4\.3(\.|$)/.test(String(report.engine ?? "")) && hitches.length) notes.push("Godot 4.3 does not count pipeline compiles: a hitch from a shader shows up as waiting inside the draw.");
  if (report.mode === "stations") notes.push("Measured standing still at stations: hitches of moving through the world need mode fly.");
  const run = { frame_ms: usual.frame_ms, script_ms: usual.script_ms, physics_ms: usual.physics_ms, render_cpu_ms: usual.render_cpu_ms, gpu_ms: usual.gpu_ms, draw_ms: usual.draw_ms, probe_ms: usual.probe_ms };
  const bound = classifyFrame(run, setup);
  const times = frameTimes(s.frame_ms, budgetFps ? { fps: [...new Set([...BUDGET_FPS, budgetFps])].sort((a, b) => a - b) } : {});
  if (times.ms.p99_9 === null) notes.push(`${times.frames} frames are too few for p99.9 and the 0.1% low (1000 or more are needed).`);
  const top = groups[0];
  const text = !hitches.length
    ? `No hitches in ${times.frames} frames (longest ${times.ms.max} ms, a hitch is over ${r3(threshold)} ms).`
    : `${hitches.length} hitches in ${times.frames} frames, ${r1(hitches.reduce((a, h) => a + h.evidence.extra_ms, 0))} ms lost. Most of it: ${top.what} (${top.hitches} hitches, ${top.lost_ms} ms)${top.repeats ? `, back every ${top.repeats.every_frames} frames: look for a timer` : ""}.`;
  return { text, frame_times: times, bound: { label: bound.label, rule: bound.rule }, hitch_threshold_ms: r3(threshold), hitch_count: hitches.length, causes: groups, hitches: [...hitches].sort((a, b) => b.ms - a.ms).slice(0, limit), notes };
}

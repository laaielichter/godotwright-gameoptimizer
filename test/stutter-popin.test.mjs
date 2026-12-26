// optimizer_stutter, optimizer_popin and optimizer_startup. The reading is tested on series made by hand; the tests
// at the end run Godot (GO_TEST_GODOT=1) on fixtures whose hitches and pop-in are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeStutter, frameTimes, rhythm } from "../src/stutter.mjs";
import { analyzePopin, comparePopin } from "../src/popin.mjs";
import { phasesOf, summarize } from "../src/startup.mjs";
import { compare, findGodot } from "../src/bench.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { toolByName } from "../src/tools.mjs";
import { resolveExplain } from "../src/explain.mjs";
import { call, snapshot } from "./helpers.mjs";
import { cli } from "./agent-fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";

/** A run of `n` frames of 8 ms (2 script, 1 physics, 4 draw); `hits` changes single frames. */
function run(n, hits = {}, more = {}) {
  const s = { frames: n, truncated: false };
  const usual = { frame_ms: 8, script_ms: 2, physics_ms: 1, render_cpu_ms: 2, gpu_ms: 5, draw_ms: 4, probe_ms: 0.05, pipeline_compiles: 0, streamer_loading: 0 };
  for (const [k, v] of Object.entries(usual)) s[k] = Array.from({ length: n }, (_, i) => hits[i]?.[k] ?? v);
  for (const [k, start] of [["nodes", 1000], ["resources", 200], ["video_mem_mb", 500]]) {
    let now = start;
    s[k] = Array.from({ length: n }, (_, i) => (now += hits[i]?.[`${k}_add`] ?? 0));
  }
  s.pos = Array.from({ length: n }, (_, i) => [i, 2, 0]);
  return { version: 3, engine: "4.7.2", renderer: "forward_plus", adapter: "Test GPU", resolution: [1920, 1080], mode: "fly", display: { headless: false, adapter_type: 2, refresh_hz: 144, max_fps: 0 }, timing: {}, series: s, ...more };
}

function saved(reports) {
  const dir = mkdtempSync(join(tmpdir(), "go-stutter-"));
  writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="T"\n');
  mkdirSync(join(dir, ".gameoptimizer", "bench"), { recursive: true });
  for (const [k, v] of Object.entries(reports)) writeFileSync(join(dir, ".gameoptimizer", "bench", `${k}.json`), JSON.stringify(v));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("frame times: percentiles, lows and budgets, and no tail the run is too short for", () => {
  const frames = Array.from({ length: 1000 }, (_, i) => (i >= 990 ? 50 : 10));
  const t = frameTimes(frames);
  assert.equal(t.ms.p50, 10);
  assert.equal(t.ms.p99, 50);
  assert.equal(t.ms.p99_9, 50);
  assert.equal(t.low_1_percent_fps, 20, "1000 / the mean of the slowest 10 frames");
  assert.equal(t.low_0_1_percent_fps, 20);
  assert.equal(t.mean_fps, 96.2);
  const b = Object.fromEntries(t.budgets.map((x) => [x.fps, x]));
  assert.deepEqual([b[60].budget_ms, b[60].missed, b[60].longest_streak], [16.67, 10, 10]);
  assert.deepEqual([b[144].budget_ms, b[144].missed_percent], [6.94, 100]);
  assert.equal(b[90].missed, 10, "10 ms is inside 11.11");
  const short = frameTimes(frames.slice(0, 90));
  assert.deepEqual([short.ms.p99, short.ms.p99_9, short.low_1_percent_fps, short.low_0_1_percent_fps], [null, null, null, null]);
});

test("stutter: each cause is found from the part that holds the extra time and what changed in that frame", () => {
  const cases = {
    script: { frame_ms: 38, script_ms: 32 },
    spawning: { frame_ms: 38, script_ms: 32, nodes_add: 400, resources_add: 3 },
    "streaming-attach": { frame_ms: 38, script_ms: 32, nodes_add: 400, streamer_loading: 2 },
    "resource-load": { frame_ms: 38, script_ms: 32, resources_add: 1 },
    freeing: { frame_ms: 38, script_ms: 32, nodes_add: -400 },
    physics: { frame_ms: 38, physics_ms: 31 },
    "shader-compile": { frame_ms: 38, draw_ms: 34, pipeline_compiles: 2 },
    "gpu-upload": { frame_ms: 38, draw_ms: 34, video_mem_mb_add: 64 },
    gpu: { frame_ms: 38, draw_ms: 34, gpu_ms: 35 },
    "render-cpu": { frame_ms: 38, draw_ms: 34, render_cpu_ms: 30 },
    "draw-wait": { frame_ms: 38, draw_ms: 34 },
    probe: { frame_ms: 38, probe_ms: 30 },
    unknown: { frame_ms: 38 },
  };
  for (const [cause, hit] of Object.entries(cases)) {
    const r = analyzeStutter(run(300, { 100: hit }));
    assert.equal(r.hitch_count, 1, cause);
    assert.equal(r.hitches[0].cause, cause);
    assert.equal(r.hitches[0].frame, 100);
    assert.deepEqual(r.hitches[0].pos, [100, 2, 0]);
    assert.equal(r.causes[0].confidence, cause === "unknown" ? "none" : ["script", "physics", "gpu", "render-cpu", "draw-wait", "probe"].includes(cause) ? "measured" : "likely");
    assert.ok(resolveExplain(r.causes[0].explain), `${cause}: the topic exists`);
  }
});

test("stutter: a software renderer's drawing is never called the GPU, and quiet runs stay quiet", () => {
  const soft = analyzeStutter(run(300, { 100: { frame_ms: 38, draw_ms: 34, gpu_ms: 35 } }, { adapter: "llvmpipe (LLVM 20)" }));
  assert.equal(soft.hitches[0].cause, "draw-wait");
  assert.match(soft.bound.label, /unknown \(software renderer\)/);
  assert.ok(soft.notes.some((n) => /Software renderer/.test(n)));
  const quiet = analyzeStutter(run(1200));
  assert.equal(quiet.hitch_count, 0);
  assert.deepEqual(quiet.causes, []);
  assert.match(quiet.text, /^No hitches in 1200 frames/);
  assert.equal(quiet.bound.label, "gpu", "the frame is judged by the same rules as in optimizer_bench");
});

test("stutter: hitches on a timer are found between others, and random ones have no rhythm", () => {
  const hits = {};
  for (let i = 50; i < 550; i += 60) hits[i] = { frame_ms: 38, script_ms: 32 };
  hits[77] = hits[301] = { frame_ms: 30, script_ms: 24 };
  const r = analyzeStutter(run(600, hits));
  assert.equal(r.causes[0].repeats.every_frames, 60);
  assert.equal(r.causes[0].repeats.hitches, 9);
  assert.match(r.text, /back every 60 frames/);
  assert.equal(rhythm([10, 31, 95, 110, 260, 301, 333], r3(600)), null);
  assert.equal(rhythm([10, 20, 30], r3(600)), null, "three are no rhythm");
});
const r3 = (n) => ({ frame_ms: Array.from({ length: n }, () => 8) });

test("optimizer_stutter: reads the newest run or the one named, on the command line too; an old report is told apart", async () => {
  const old = run(300);
  delete old.series;
  const t = saved({ old, fly: run(1000, { 500: { frame_ms: 38, script_ms: 32 } }) });
  try {
    const r = await call("optimizer_stutter", { project: t.dir, run: "fly", fps: 75 });
    assert.equal(r.hitch_count, 1);
    assert.ok(r.frame_times.budgets.some((b) => b.fps === 75 && b.budget_ms === 13.33));
    await assert.rejects(async () => call("optimizer_stutter", { project: t.dir, run: "old" }), (e) => e instanceof OptimizerError && /older probe/.test(e.message));
    await assert.rejects(async () => call("optimizer_stutter", { project: t.dir, limit: 0 }), OptimizerError);
    const out = await cli(["stutter", t.dir, "--run", "fly"]);
    assert.equal(out.code, 0, out.err);
    assert.match(out.out, /1 x script work \(measured\): 30 ms lost/);
    const empty = saved({});
    await assert.rejects(async () => call("optimizer_stutter", { project: empty.dir }), /No benchmark run/);
    empty.cleanup();
  } finally {
    t.cleanup();
  }
});

test("compare: a run of the old probe is not comparable with one of the new, whose own cost is gone", () => {
  const frame = { p50: 8, p95: 9, p99: 10, max: 12, mean: 8 };
  const base = { renderer: "forward_plus", adapter: "Test GPU", resolution: [1920, 1080], mode: "fly", frames: 300, frame_ms: frame, hitch_count: 0, monitors: {} };
  const t = saved({ baseline: { ...base, version: 2 }, faster: { ...base, version: 3, frame_ms: { ...frame, p50: 6 } }, again: { ...base, version: 3 } });
  try {
    const p = new Project(t.dir);
    const r = compare(p, "baseline", "faster");
    assert.equal(r.comparable, false);
    assert.match(r.verdict, /not comparable: the runs differ in probe \(version 2 and version 3\)/);
    assert.equal(compare(p, "again", "faster").comparable, undefined);
  } finally {
    t.cleanup();
  }
});

// ---- pop-in ---------------------------------------------------------------------------------------------------------

const event = (o) => ({ frame: 10, kind: "appear", cause: "visibility range", node: "/root/W/Tree1", mesh: "res://tree.tres", objects: 1, size_percent: 2, distance: 100, pos: [0, 0, 0], ...o });
const flight = (events, o = {}) => ({ version: 1, flown_m: 200, min_size_percent: 1, speed: 30, frames: 600, scene: "res://w.tscn", method: "forward_plus", route_id: "a", events, streamers: [], ...o });

test("pop-in: events are grouped by what popped and why, with a change that has the numbers in it", () => {
  const r = analyzePopin(flight([event({}), event({ size_percent: 3, distance: 80, frame: 20 }), event({ kind: "vanish", cause: "left the tree", mesh: "", node: "/root/W/@Car@42", size_percent: 9 })]));
  assert.equal(r.objects, 3);
  assert.equal(r.per_100_m, 1.5);
  assert.deepEqual(r.groups.map((g) => [g.what, g.kind, g.objects]), [["Car#", "vanish", 1], ["tree.tres", "appear", 2]]);
  assert.match(r.groups[1].change, /Raise visibility_range_end to about 240 m/, "3% at 80 m is 1% at 240 m");
  assert.match(r.groups[0].change, /frees it while it is in view/);
  assert.deepEqual(analyzePopin(flight([])).groups, []);
});

test("pop-in: what goes and comes back in its place is a blink of an older kit", () => {
  const streamers = [{ path: "/root/W/Forest" }];
  const gone = event({ kind: "vanish", cause: "left the tree", node: "/root/W/Forest/c_0/Tree", pos: [10, 0, 10], frame: 50 });
  const back = event({ cause: "entered the tree", node: "/root/W/Forest/c_0_lod/StandIn", pos: [10.2, 0, 10.1], frame: 53 });
  const r = analyzePopin(flight([gone, back], { streamers }));
  assert.equal(r.groups.find((g) => g.kind === "vanish").back_after_frames, 3);
  assert.match(r.groups.find((g) => g.kind === "vanish").change, /blinks/);
  const away = analyzePopin(flight([gone], { streamers }));
  assert.match(away.groups[0].change, /unload_radius/);
});

test("pop-in: only the same flight is compared", () => {
  const [a, b] = [flight([event({}), event({})]), flight([event({})])];
  assert.deepEqual(comparePopin(a, b, "x"), { baseline: "x", verdict: "better", objects: [2, 1], change_percent: -50 });
  assert.equal(comparePopin(b, a, "x").verdict, "worse");
  assert.equal(comparePopin(a, a, "x").verdict, "same");
  assert.equal(comparePopin(a, { ...b, speed: 60 }, "x").verdict, "not comparable");
  assert.equal(comparePopin(a, { ...b, route_id: "b" }, "x").verdict, "not comparable");
  const exit = toolByName.get("optimizer_popin").exitCode;
  assert.deepEqual([exit({}), exit({ comparison: { verdict: "better" } }), exit({ comparison: { verdict: "worse" } }), exit({ comparison: { verdict: "not comparable" } })], [0, 0, 1, 1]);
});

// ---- startup --------------------------------------------------------------------------------------------------------

const launch = (o = {}, phases = { "[Startup] Load Autoloads": 0.2, "[Startup] Load Game": 0.5 }) => ({ startup: { probe_created_ms: 350, tree_entered_ms: 860, autoloads_ready_ms: 960, first_process_ms: 1000, first_draw_ms: 1200, streaming_settled_ms: 3000, scenes: [{ scene: "res://boot.tscn", ms: 1000 }], ...o }, engine_phases: phases });

test("startup: the phases add up to the end of the start, and what was not seen is null, never 0", () => {
  const p = phasesOf(launch());
  assert.deepEqual(p.phases, { engine: 160, autoloads: 300, main_scene: 540, first_picture: 200, streaming: 1800 });
  assert.equal(Object.values(p.phases).reduce((a, b) => a + b), 3000);
  const headless = phasesOf(launch({ first_draw_ms: null, streaming_settled_ms: null }));
  assert.deepEqual([headless.phases.first_picture, headless.phases.streaming], [null, null]);
  const bare = launch();
  delete bare.engine_phases;
  assert.deepEqual([phasesOf(bare).exact, phasesOf(bare).phases.engine, phasesOf(bare).phases.main_scene], [false, null, 550]);
  assert.throws(() => phasesOf({}), /older probe/);
  const s = summarize([launch(), launch({ streaming_settled_ms: 4000 }), launch({ streaming_settled_ms: 5000 })]);
  assert.deepEqual(s.phases.streaming, { median_ms: 2800, min_ms: 1800, max_ms: 3800 });
  assert.equal(s.largest, "streaming");
  assert.deepEqual(s.scenes, [{ scene: "res://boot.tscn", median_ms: 1000, min_ms: 1000, max_ms: 1000 }]);
});

// ---- in Godot -------------------------------------------------------------------------------------------------------

// What headless Godot 4.3 prints about these scenes by itself, without any tool in the run.
const own = (errors) => errors.filter((e) => !/Parameter "m" is null|Condition "!configured" is true/.test(e));

function copy(name) {
  const dir = mkdtempSync(join(tmpdir(), `go-${name}-`));
  cpSync(join(HERE, "godot", name), dir, { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("in Godot: hitches made on purpose are traced to their cause (headless)", { skip }, async () => {
  const t = copy("stutter");
  try {
    const before = snapshot(t.dir);
    const b = await call("optimizer_bench", { project: t.dir, label: "h", headless: true, frames: 380, mode: "fly" });
    assert.deepEqual(own(b.errors), []);
    const r = await call("optimizer_stutter", { project: t.dir });
    const by = Object.fromEntries(r.causes.map((c) => [c.cause, c]));
    // A busy test machine can add a hitch of its own, so the ones made on purpose are looked for, not counted.
    assert.ok(by.script.hitches >= 6, JSON.stringify(r.causes));
    assert.equal(by.script.repeats?.every_frames, 40);
    for (const c of ["physics", "spawning", "freeing", "resource-load"]) assert.ok(by[c]?.hitches >= 1, `${c}: ${JSON.stringify(r.causes)}`);
    assert.ok(b.timing.probe_ms.p50 < 0.5, `the probe costs ${b.timing.probe_ms.p50} ms a frame`);
    for (const [f, v] of before) assert.equal(snapshot(t.dir).get(f), v, `${f} is as it was`);
  } finally {
    t.cleanup();
  }
});

test("in Godot: pop-in made on purpose is found, and swaps, fades and hidden objects are not (headless)", { skip }, async () => {
  const t = copy("popin");
  try {
    const go = (args) => call("optimizer_popin", { project: t.dir, route: "route.json", seconds: 4, ...args });
    const r = await go({ renderer: "forward_plus" });
    assert.deepEqual(own(r.errors), []);
    const found = Object.fromEntries(r.groups.map((g) => [g.example.split("/").at(-1), g]));
    assert.deepEqual(Object.keys(found).sort(), ["Beacon", "ByScript", "Far", "Freed", "Late", "Ranged"], JSON.stringify(r.groups, null, 1));
    assert.deepEqual([found.Ranged.kind, found.Ranged.cause], ["appear", "visibility range"]);
    assert.deepEqual([found.Beacon.kind, found.Beacon.cause, found.Beacon.objects], ["vanish", "visibility range", 3], "the three instances of a MultiMesh");
    assert.deepEqual([found.ByScript.kind, found.ByScript.cause], ["vanish", "visible turned off"]);
    assert.deepEqual([found.Freed.kind, found.Freed.cause], ["vanish", "left the tree"]);
    assert.deepEqual([found.Late.kind, found.Late.cause], ["appear", "entered the tree"]);
    assert.deepEqual([found.Far.kind, found.Far.cause], ["appear", "far plane"]);
    assert.ok(r.not_counted.swapped_for_a_stand_in >= 2, "a LOD pair and a group with one stand-in mesh");
    assert.equal(r.not_counted.faded, 1);
    assert.equal(r.not_counted.hidden_behind_something, 1);
    // The size and the distance are the ones the scene was made with: 4 m high, appearing at 60 m.
    assert.ok(Math.abs(found.Ranged.distance - 60) < 1.5, String(found.Ranged.distance));
    // Mobile has no fade: the same object pops there.
    assert.ok(r.notes.some((n) => /1 MultiMesh .*headless/.test(n)), "a MultiMesh filled by code cannot be read headless, and that is said");
    const mobile = await go({ renderer: "mobile", label: "mobile" });
    assert.equal(mobile.not_counted.faded, 0);
    assert.ok(mobile.groups.some((g) => g.example.endsWith("/Faded")));
    const again = await go({ renderer: "forward_plus", label: "again", baseline: "popin" });
    assert.equal(again.comparison.verdict, "same");
  } finally {
    t.cleanup();
  }
});

test("in Godot: the start is timed phase by phase, through a scene change, and the project stays as it was (headless)", { skip }, async () => {
  const t = copy("startup");
  try {
    const before = snapshot(t.dir);
    const r = await call("optimizer_startup", { project: t.dir, runs: 2, headless: true, until_scene: "res://world.tscn", seconds: 0 });
    assert.deepEqual(own(r.errors), []);
    assert.deepEqual(r.scenes.map((s) => s.scene), ["res://boot.tscn", "res://world.tscn"]);
    // The autoload waits 120 ms in _ready, the boot scene 60 ms.
    assert.ok(r.phases.autoloads.min_ms >= 120, JSON.stringify(r.phases));
    assert.ok(r.phases.main_scene.min_ms >= 60 && r.phases.main_scene.min_ms < r.phases.autoloads.min_ms, JSON.stringify(r.phases));
    assert.equal(r.largest.phase, "autoloads");
    assert.equal(r.phases.first_picture, null, "headless draws nothing");
    const files = snapshot(t.dir);
    for (const [f, v] of before) assert.equal(files.get(f), v, `${f} is as it was`);
    assert.ok(!existsSync(join(t.dir, "addons")));
    const history = await call("optimizer_history", { project: t.dir });
    assert.deepEqual(history.runs, [], "launches are no benchmark runs");
    const few = await call("optimizer_startup", { project: t.dir, runs: 2, headless: true, label: "after", baseline: "startup", until_scene: "res://world.tscn", seconds: 0 });
    assert.equal(few.comparison.verdict, "unclear", "two launches prove nothing");
    assert.match(few.comparison.note, /Too few launches/);
  } finally {
    t.cleanup();
  }
});

test("in Godot: a chunk that streams out hands over to its stand-in without a blink (headless)", { skip }, async () => {
  const t = copy("popin");
  try {
    await call("optimizer_demo", { dir: join(t.dir, "world"), trees: 400, rocks: 100, houses: 60, lamps: 10, fences: 40, extent: 600, texture_size: 64 });
    const project = join(t.dir, "world");
    await call("optimizer_fix", { project, fix: "install" });
    await call("optimizer_fix", { project, fix: "partition" });
    // Backwards, so what goes out of range is in view.
    writeFileSync(join(project, "back.json"), JSON.stringify({ stations: [{ pos: [-60, 25, -60], look_at: [-200, 0, -200] }, { pos: [150, 25, 150], look_at: [0, 0, 0] }] }));
    const r = await call("optimizer_popin", { project, route: "back.json", seconds: 9 });
    assert.deepEqual(own(r.errors), []);
    assert.ok(r.not_counted.swapped_for_a_stand_in > 20, "chunks went out of range on the way");
    assert.equal(r.objects, 0, r.text);
    assert.ok(readFileSync(r.report_file, "utf8").includes('"route_id"'));
  } finally {
    t.cleanup();
  }
});

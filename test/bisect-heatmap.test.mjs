// optimizer_bisect on real git histories (measured by a fake, and by Godot with GO_TEST_GODOT=1), and
// optimizer_heatmap on runs made by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bisect, search } from "../src/bisect.mjs";
import { heatmap, spearman } from "../src/heatmap.mjs";
import { readSet } from "../src/experiment.mjs";
import { findGodot } from "../src/bench.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { call, demo } from "./helpers.mjs";

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";
const run = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-C", dir, ...args], { encoding: "utf8" }).trim();

/** A repository with one commit per entry: {path: text} each, the project in `sub`. Returns the hashes, oldest first. */
function repo(commits, sub = "") {
  const top = mkdtempSync(join(tmpdir(), "go-bisect-"));
  run(top, "init", "-q", "-b", "main");
  const dir = join(top, sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ".godot/\n.gameoptimizer/\n");
  const shas = commits.map((files, i) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    run(top, "add", "-A");
    run(top, "commit", "-q", "--allow-empty", "-m", `step ${i}`);
    return run(top, "rev-parse", "HEAD");
  });
  return { top, dir, shas, cleanup: () => rmSync(top, { recursive: true, force: true }) };
}

const PROJECT = 'config_version=5\n\n[application]\n\nconfig/name="B"\nrun/main_scene="res://main.tscn"\n';
const SCENE = '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n';
const godotStub = process.execPath; // any program: the fake never starts it

/** Writes a sample set whose frame time comes from cost.txt of the commit that is checked out. */
const fake = (seen = []) => async (project, dir, { runs }) => {
  const cost = Number(readFileSync(join(project.root, "cost.txt"), "utf8"));
  seen.push(cost);
  if (Number.isNaN(cost)) throw new OptimizerError("the game does not start");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= runs; i++) {
    const p50 = cost + i * 0.01;
    writeFileSync(join(dir, `run-${i}.json`), JSON.stringify({ version: 3, renderer: "forward_plus", adapter: "Test GPU", resolution: [1, 1], mode: "fly", frames: 300, frame_ms: { p50, p95: p50 + 1, p99: p50 + 2, max: p50 + 3, mean: p50 }, hitch_count: 0, monitors: { nodes: { avg: 10, max: 10 } } }));
  }
  writeFileSync(join(dir, "set.json"), JSON.stringify({ origin: "measure", runs }));
  return readSet(dir);
};
const costs = (list) => list.map((c, i) => ({ "cost.txt": String(c), ...(i ? {} : { "project.godot": PROJECT, "main.tscn": SCENE, "main.gd": "extends Node3D\n" }) }));

test("bisect: finds the commit in few steps, says which files it changed, and leaves the repository as it was", async () => {
  const r = repo(costs([10, 10, 10, 10, 10, 14, 14, 14, 14, 14, 14, 14]), "game");
  try {
    writeFileSync(join(r.dir, "cost.txt"), "99");
    writeFileSync(join(r.dir, "new.txt"), "not committed");
    const before = [run(r.top, "status", "--porcelain"), run(r.top, "rev-parse", "HEAD"), run(r.top, "branch", "-a"), run(r.top, "worktree", "list")];
    const seen = [];
    const out = await bisect(r.dir, { good: r.shas[0], godot: godotStub, measureFn: fake(seen) });
    assert.equal(out.verdict, "found", out.text);
    assert.equal(out.suspects[0].commit, r.shas[5]);
    assert.equal(out.suspects[0].subject, "step 5");
    assert.deepEqual(out.files, ["game/cost.txt"]);
    assert.ok(seen.length <= 6, `${seen.length} commits measured of 12`);
    assert.ok(!seen.includes(99), "the working tree is not what is measured");
    assert.deepEqual([run(r.top, "status", "--porcelain"), run(r.top, "rev-parse", "HEAD"), run(r.top, "branch", "-a"), run(r.top, "worktree", "list")], before);
    assert.ok(!existsSync(join(r.dir, ".gameoptimizer", "bisect", "bisect", "work")), "the clone is gone");
    // The samples stay: the same search again measures nothing.
    const again = [];
    assert.equal((await bisect(r.dir, { good: r.shas[0], godot: godotStub, measureFn: fake(again) })).suspects[0].commit, r.shas[5]);
    assert.deepEqual(again, []);
  } finally {
    r.cleanup();
  }
});

test("bisect: no proven regression, no search; a commit that does not start is stepped around", async () => {
  const flat = repo(costs([10, 10.1, 10.2, 10.1]));
  const broken = repo(costs([10, 10, "x", "x", 14, 14]));
  try {
    const seen = [];
    const none = await bisect(flat.dir, { good: flat.shas[0], godot: godotStub, measureFn: fake(seen) });
    assert.equal(none.verdict, "no regression proven");
    assert.equal(seen.length, 2, "only the two ends");
    const few = await bisect(broken.dir, { good: broken.shas[0], runs: 2, godot: godotStub, measureFn: fake() });
    assert.equal(few.verdict, "no regression proven");
    assert.match(few.text, /2 runs can never prove a difference: pass 4 or more/);
    const range = await bisect(broken.dir, { good: broken.shas[0], godot: godotStub, measureFn: fake() });
    assert.equal(range.verdict, "narrowed down");
    assert.deepEqual(range.suspects.map((s) => s.commit), broken.shas.slice(2, 5), "the broken ones and the first slow one");
    assert.ok(range.tested.some((t) => t.side === "skipped" && /does not start/.test(t.why)));
  } finally {
    flat.cleanup();
    broken.cleanup();
  }
});

test("bisect: the budget stops it with what it knows; bad inputs are refused before anything is written", async () => {
  const seen = [];
  const s = await search(100, { budget: 3, side: async (i) => (seen.push(i), i >= 60 ? "bad" : "good") });
  assert.equal(seen.length, 3);
  assert.equal(s.out_of_budget, true);
  assert.ok(s.first <= 60 && s.last >= 60);
  const all = await search(100, { budget: 50, side: async (i) => (i >= 60 ? "bad" : "good") });
  assert.deepEqual([all.first, all.last], [60, 60]);
  assert.deepEqual([(await search(1, { budget: 5, side: async () => assert.fail("nothing between") })).first], [0]);
  const r = repo(costs([10, 14]));
  try {
    const no = (o, re) => assert.rejects(bisect(r.dir, { godot: godotStub, measureFn: fake(), good: r.shas[0], ...o }), (e) => e instanceof OptimizerError && re.test(`${e.message} ${e.hint ?? ""}`));
    await no({ good: "--upload-pack=x" }, /must be a commit/);
    await no({ good: "nope" }, /not a commit/);
    await no({ good: r.shas[1], bad: r.shas[0] }, /not an ancestor/);
    await no({ good: r.shas[1] }, /same commit/);
    await no({ metric: "fun" }, /metric must be one of/);
    await no({ name: "../x" }, /name must be/);
    assert.ok(!existsSync(join(r.dir, ".gameoptimizer")));
  } finally {
    r.cleanup();
  }
});

test("in Godot: the commit that added the nodes is found, and the one that made a script slow (headless)", { skip }, async () => {
  const script = (nodes, ms) => `extends Node3D\n\n\nfunc _ready() -> void:\n\tfor index: int in ${nodes}:\n\t\tadd_child(Node3D.new())\n\n\nfunc _process(_delta: float) -> void:\n\tvar start := Time.get_ticks_usec()\n\twhile Time.get_ticks_usec() - start < ${ms * 1000}:\n\t\tpass\n`;
  const steps = [[10, 2], [10, 2], [10, 2], [300, 2], [300, 2], [300, 6], [300, 6]];
  const r = repo(steps.map(([n, ms], i) => ({ "main.gd": script(n, ms), "note.txt": String(i), ...(i ? {} : { "project.godot": PROJECT, "main.tscn": SCENE }) })));
  try {
    const nodes = await call("optimizer_bisect", { project: r.dir, good: r.shas[0], metric: "nodes", runs: 2, frames: 30, headless: true });
    assert.equal(nodes.verdict, "found", nodes.text);
    assert.equal(nodes.suspects[0].commit, r.shas[3]);
    assert.deepEqual(nodes.files, ["main.gd", "note.txt"]);
    const slow = await call("optimizer_bisect", { project: r.dir, good: r.shas[0], runs: 4, frames: 60, headless: true, name: "slow" });
    assert.equal(slow.verdict, "found", slow.text);
    assert.equal(slow.suspects[0].commit, r.shas[5]);
    assert.equal(run(r.top, "status", "--porcelain"), "");
    assert.deepEqual(readdirSync(join(r.dir, ".gameoptimizer", "bisect")).sort(), ["bisect", "slow"]);
  } finally {
    r.cleanup();
  }
});

// ---- heat map -------------------------------------------------------------------------------------------------------

/** A flight along x: 10 frames per 64 m cell; cell 3 is slow, cell 5 has a hitch. */
function flown(more = {}) {
  const n = 100;
  const cell = (i) => Math.floor(i / 10);
  const s = { frames: n, frame_ms: [], script_ms: [], physics_ms: [], render_cpu_ms: [], gpu_ms: [], draw_ms: [], probe_ms: [], pipeline_compiles: [], streamer_loading: [], nodes: [], resources: [], video_mem_mb: [], draw_calls: [], primitives: [], pos: [] };
  for (let i = 0; i < n; i++) {
    const ms = i === 55 ? 60 : cell(i) === 3 ? 12 : 8;
    s.frame_ms.push(ms);
    s.script_ms.push(ms - 6);
    for (const k of ["physics_ms", "render_cpu_ms", "gpu_ms", "probe_ms", "pipeline_compiles"]) s[k].push(0);
    s.draw_ms.push(4);
    s.streamer_loading.push(cell(i) === 7 ? 1 : 0);
    s.nodes.push(1000);
    s.resources.push(50);
    s.video_mem_mb.push(100 + cell(i));
    s.draw_calls.push(cell(i) === 2 ? 900 : 100);
    s.primitives.push(1000);
    s.pos.push([(cell(i) - 5) * 64 + 5, 2, -30]);
  }
  return { version: 3, mode: "fly", adapter: "Test GPU", display: { headless: false }, timing: {}, series: s, scene: "res://world/world.tscn", ...more };
}

test("heatmap: frames, hitches and pop-in land in the cell where they were measured, prediction apart", () => {
  const d = demo();
  try {
    const p = new Project(d.dir);
    const r = heatmap(p, flown());
    assert.equal(r.measured.cells, 10);
    assert.deepEqual(r.measured.worst[0].center, [32, -32], "the hitch is the highest p95 of 10 frames");
    assert.equal(r.measured.worst[0].hitches, 1);
    assert.deepEqual(r.measured.worst[0].causes, { script: 1 });
    assert.equal(r.measured.worst[1].center[0], -2 * 64 + 32);
    assert.equal(r.measured.worst[1].frame_ms.p50, 12);
    assert.ok(r.predicted.cells > 10, "the scene file covers more than the flight");
    assert.match(r.predicted.what, /not milliseconds/);
    assert.ok(!("load" in r.measured.worst[0]), "nothing predicted among the measurements");
    assert.equal(typeof r.compared.rank_correlation, "number");
    assert.equal(heatmap(p, flown(), { layer: "draw_calls" }).measured.worst[0].center[0], -3 * 64 + 32);
    assert.equal(heatmap(p, flown(), { layer: "streaming" }).measured.worst.length, 1);
    const popin = { events: [{ pos: [1000, 0, 10], objects: 4, size_percent: 3 }, { pos: [1010, 0, 20], objects: 1, size_percent: 5 }] };
    const pop = heatmap(p, flown(), { layer: "popin", popin });
    assert.deepEqual([pop.measured.worst[0].popin_objects, pop.measured.worst[0].popin_largest_percent, pop.measured.worst[0].frames], [5, 5, 0]);
    const none = heatmap(p, flown(), { layer: "popin" });
    assert.equal(none.measured.map, null);
    assert.ok(none.notes.some((n) => /no pop-in report was given/.test(n)));
  } finally {
    d.cleanup();
  }
});

test("heatmap: rank correlation, ties and a side that does not vary; an old report is refused", () => {
  assert.equal(spearman([[1, 10], [2, 20], [3, 30], [4, 40]]), 1);
  assert.equal(spearman([[1, 40], [2, 30], [3, 20], [4, 10]]), -1);
  assert.equal(spearman([[1, 5], [2, 5], [3, 5]]), null);
  assert.equal(spearman([[1, 1], [1, 2], [2, 3], [2, 4]]), 0.89);
  assert.throws(() => heatmap(null, { mode: "fly" }), /older probe/);
});

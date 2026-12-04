// optimizer_experiment: the statistics on repeated runs, the verdict for two groups of runs, and the loop that
// tries fixes one at a time on a copy. No Godot: the runs are benchmark reports written here (as the probe writes
// them), so every number in these tests is a made-up measurement with a known answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demo, call, snapshot } from "./helpers.mjs";
import { cli, fakeRun, mini } from "./agent-fixtures.mjs";
import { toolByName, TOOLS, FIXES } from "../src/tools.mjs";
import { OptimizerError } from "../src/project.mjs";
import { findGodot } from "../src/bench.mjs";
import { choose, judgeMetric, mad, mannWhitney, median, normalCdf, normalQuantile, runsNeeded, shift } from "../src/stats.mjs";
import { runExperiment, measureAction, readSamples, judgeSets, readSet, METRIC_KEYS } from "../src/experiment.mjs";

// ---- fixtures ---------------------------------------------------------------------------------------------------

/** A report as the probe writes it. */
const report = ({ p50 = 10, p99 = 14, hitches = 0, draws = 1000, nodes = 3000, video = 512, adapter = "Test GPU" } = {}) => ({
  version: 2, renderer: "forward_plus", adapter, resolution: [1920, 1080], mode: "stations", frames: 300,
  frame_ms: { p50, p95: (p50 + p99) / 2, p99, max: p99 * 1.5 }, hitch_count: hitches,
  monitors: { draw_calls: { avg: draws, max: draws * 1.5 }, video_mem_mb: { avg: video, max: video }, nodes: { avg: nodes, max: nodes } }, stations: [],
});

// Run-to-run noise with a fixed pattern (percent of the value), so the tests do not depend on chance.
const WOBBLE = [-1.2, 0.4, 0.9, -0.5, 1.1, -0.8, 0.2, 0.7];
const wobble = (value, i, scale = 1) => value * (1 + (WOBBLE[i % WOBBLE.length] * scale) / 100);

/** Writes a sample set: `n` runs around the given values, and set.json with the stack (unless null). */
function writeSet(root, name, stack, values = {}, n = 5) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (stack) writeFileSync(join(dir, "set.json"), JSON.stringify({ stack }));
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `run-${i + 1}.json`), JSON.stringify(report({ ...values, p50: wobble(values.p50 ?? 10, i), p99: wobble(values.p99 ?? 14, i + 3, 2) })));
  return dir;
}

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "go-exp-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const experiment = (args) => toolByName.get("optimizer_experiment").handler(args);

// ---- statistics -------------------------------------------------------------------------------------------------

test("stats: median, MAD, binomials and the normal distribution", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(mad([1, 2, 3, 4, 100]), 1);
  assert.equal(choose(10, 5), 252);
  assert.equal(choose(5, 6), 0);
  assert.ok(Math.abs(normalCdf(1.959964) - 0.975) < 1e-6);
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(normalQuantile(0.8) - 0.841621) < 1e-5);
  assert.ok(Math.abs(normalQuantile(0.001) + 3.090232) < 1e-5);
});

test("stats: Mann-Whitney is exact, counts ties, and knows the smallest p the group sizes allow", () => {
  // Fully separated groups of 5: only 2 of the 252 splits are this extreme.
  const sep = mannWhitney([10, 10.2, 9.9, 10.1, 10.3], [8, 8.2, 8.1, 7.9, 8.3]);
  assert.equal(sep.exact, true);
  assert.equal(sep.u, 0);
  assert.ok(Math.abs(sep.p - 2 / 252) < 1e-12);
  assert.ok(Math.abs(sep.p_min - 2 / 252) < 1e-12);
  // 3 against 3 can never go below 2/20.
  assert.ok(Math.abs(mannWhitney([1, 2, 3], [4, 5, 6]).p - 0.1) < 1e-12);
  // The table value for U = 1 with 4 and 4 runs: 4 of the 70 splits are at least this far out (p 0.057).
  assert.equal(mannWhitney([1, 2, 3, 5], [4, 6, 7, 8]).u, 15);
  assert.ok(Math.abs(mannWhitney([1, 2, 3, 5], [4, 6, 7, 8]).p - 4 / 70) < 1e-12);
  // The same values in both groups: no evidence at all.
  assert.equal(mannWhitney([5, 5, 5], [5, 5, 5]).p, 1);
  // The order of the groups does not matter for p.
  assert.equal(mannWhitney([1, 2, 3, 5], [4, 6, 7, 8]).p, mannWhitney([4, 6, 7, 8], [1, 2, 3, 5]).p);
  // Large groups use the normal approximation and still see a clear shift.
  const big = (base) => Array.from({ length: 30 }, (_, i) => wobble(base, i) + i * 0.001);
  const approx = mannWhitney(big(10), big(9));
  assert.equal(approx.exact, false);
  assert.ok(approx.p < 1e-6);
  assert.ok(mannWhitney(big(10), big(10.001)).p > 0.5);
});

test("stats: the Hodges-Lehmann shift and its interval follow the exact null distribution", () => {
  const a = [10, 10.2, 9.9, 10.1, 10.3];
  const b = [8, 8.2, 8.1, 7.9, 8.3];
  const s = shift(a, b, 0.95);
  assert.ok(Math.abs(s.estimate + 2) < 1e-9);
  // 5 against 5 at 95%: the third smallest and the third largest of the 25 differences.
  const d = a.flatMap((x) => b.map((y) => y - x)).sort((x, y) => x - y);
  assert.equal(s.low, d[2]);
  assert.equal(s.high, d[22]);
  // 3 against 3 cannot bound the shift at 95%. At 80% (P(U <= 1) = 2/20 = 0.1 per side) it is the second
  // smallest and the second largest of the 9 differences 1 2 2 3 3 3 4 4 5; at 90% the outermost two.
  assert.equal(shift([1, 2, 3], [4, 5, 6], 0.95).low, null);
  assert.deepEqual([shift([1, 2, 3], [4, 5, 6], 0.8).low, shift([1, 2, 3], [4, 5, 6], 0.8).high], [2, 4]);
  assert.deepEqual([shift([1, 2, 3], [4, 5, 6], 0.9).low, shift([1, 2, 3], [4, 5, 6], 0.9).high], [1, 5]);
  assert.equal(runsNeeded(0.95), 4);
  assert.equal(runsNeeded(0.99), 5);
  assert.equal(runsNeeded(0.9), 3);
});

test("stats: a metric is better or worse only when the runs prove it", () => {
  const base = [10, 10.2, 9.9, 10.1, 10.3];
  const better = judgeMetric(base, [8, 8.2, 8.1, 7.9, 8.3]);
  assert.equal(better.verdict, "better");
  assert.equal(better.change_percent, -19.8);
  assert.deepEqual(better.ci_percent, [-22.8, -16.8]);
  assert.equal(better.p, 0.0079);
  assert.equal(judgeMetric([8, 8.2, 8.1, 7.9, 8.3], base).verdict, "worse");
  // The same game measured twice: nothing to see, and the row says how small an effect could have been seen.
  const same = judgeMetric(base, [10.1, 10.0, 10.2, 9.8, 10.4]);
  assert.equal(same.verdict, "unclear");
  assert.ok(same.detectable_percent > 1 && same.detectable_percent < 6, String(same.detectable_percent));
  assert.ok(same.noise_percent > 0);
  // A clear difference in too few runs is not proof.
  const few = judgeMetric([10, 10.2, 9.9], [8, 8.2, 8.1]);
  assert.equal(few.verdict, "unclear");
  assert.equal(few.underpowered, true);
  assert.equal(few.ci, null);
  // Significant but tiny: not worth acting on.
  const tiny = judgeMetric(base, base.map((v) => v * 0.985 - 0.2 + 0.2));
  assert.equal(tiny.verdict, "unclear");
  assert.equal(judgeMetric(base, base.map((v) => v * 0.985), { minEffect: 0 }).verdict === "better" || judgeMetric(base, base.map((v) => v * 0.985), { minEffect: 0 }).p > 0.05, true);
  // A count that is the same in every run needs no test, whatever the number of runs.
  const exact = judgeMetric([1000, 1000, 1000], [500, 500, 500]);
  assert.deepEqual([exact.exact, exact.verdict, exact.change_percent], [true, "better", -50]);
  assert.equal(judgeMetric([7, 7], [7, 7]).verdict, "same");
  assert.equal(judgeMetric([0, 0, 0], [25, 25, 25]).verdict, "worse");
  assert.equal(judgeMetric([], [1]), null);
  // The same samples give the same answer: no random numbers anywhere.
  assert.deepEqual(judgeMetric(base, [8, 8.2, 8.1, 7.9, 8.3]), better);
});

// ---- judge: two groups of runs -------------------------------------------------------------------------------------

test("judge: an improvement is kept, with the evidence per metric", async () => {
  const t = tmp();
  const p = mini();
  try {
    writeSet(t.dir, "before", null, { p50: 16, p99: 24, draws: 5000 });
    writeSet(t.dir, "after", null, { p50: 12, p99: 18, draws: 3000 });
    const r = await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "before")], after: [join(t.dir, "after")] });
    assert.equal(r.decision, "keep");
    assert.equal(r.verdict, "improvement");
    assert.deepEqual(r.runs, [5, 5]);
    const row = Object.fromEntries(r.metrics.map((m) => [m.key, m]));
    assert.equal(row.frame_p50.verdict, "better");
    assert.equal(row.frame_p50.change_percent, -25);
    assert.ok(row.frame_p50.ci_percent[1] < 0);
    assert.equal(row.draw_calls.exact, true);
    assert.equal(row.draw_calls.verdict, "better");
    assert.equal(row.nodes.verdict, "same");
    assert.match(r.reason, /^Significantly better: frame_ms p50 -25% \(16\.\d+ -> 12\.\d+, 95% interval -\d+(\.\d)?% to -\d+(\.\d)?%, p 0\.0079\)/);
    assert.equal(r.picture.visual, "not compared");
  } finally {
    t.cleanup();
    p.cleanup();
  }
});

test("judge: a faster median with a slower tail is a regression, and the command exits 1", async () => {
  const p = mini();
  try {
    for (let i = 0; i < 5; i++) {
      fakeRun(p.dir, `base-${i}`, { p50: wobble(16, i), p99: wobble(24, i, 2) });
      fakeRun(p.dir, `new-${i}`, { p50: wobble(14, i), p99: wobble(31, i, 2), hitches: 6 });
    }
    const labels = (prefix) => [0, 1, 2, 3, 4].map((i) => `${prefix}-${i}`);
    const r = await experiment({ project: p.dir, action: "judge", before: labels("base"), after: labels("new") });
    assert.equal(r.decision, "revert");
    assert.equal(r.verdict, "regression");
    assert.deepEqual(r.metrics.filter((m) => m.verdict === "worse").map((m) => m.key).sort(), ["frame_p95", "frame_p99", "hitches"]);
    assert.equal(r.metrics.find((m) => m.key === "frame_p50").verdict, "better");
    assert.match(r.reason, /^Significantly worse: .*frame_ms p99 \+29\.\d%/);
    const out = await cli(["experiment", p.dir, "--action", "judge", "--before", labels("base").join(","), "--after", labels("new").join(",")]);
    assert.equal(out.code, 1);
    assert.match(out.out, /regression: revert/);
    assert.match(out.out, /frame_ms p99\s+24\S*\s+3\d\S*\s+\+\d+(\.\d)?%\s+\+\d+(\.\d)?% to \+\d+(\.\d)?%\s+0\.0079\s+\S+\s+worse/);
    // Only the frame time median as the objective changes nothing here: every metric still guards.
    assert.equal((await experiment({ project: p.dir, action: "judge", before: labels("base"), after: labels("new"), objective: ["frame_p50"] })).verdict, "regression");
  } finally {
    p.cleanup();
  }
});

test("judge: the same game twice is no win; too few runs say so; strict mode wants a regression ruled out", async () => {
  const t = tmp();
  const p = mini();
  try {
    writeSet(t.dir, "a", null, { p50: 16, p99: 24 });
    const b = writeSet(t.dir, "b", null, { p50: 16.05, p99: 24.1 });
    const same = await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "a")], after: [b] });
    assert.equal(same.verdict, "no significant change");
    assert.equal(same.decision, "revert");
    assert.match(same.reason, /could show a change of the median frame time from about \d+(\.\d)?% \(run-to-run noise \d+(\.\d)?%\)/);
    assert.equal((await cli(["experiment", p.dir, "--action", "judge", "--before", join(t.dir, "a"), "--after", b])).code, 0);
    // Three runs each, clearly faster: not provable at 95%, provable at 90%.
    writeSet(t.dir, "few-a", null, { p50: 16 }, 3);
    writeSet(t.dir, "few-b", null, { p50: 12 }, 3);
    const few = await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "few-a")], after: [join(t.dir, "few-b")] });
    assert.equal(few.verdict, "no significant change");
    assert.match(few.notes[0], /With 3 and 3 runs no difference in a metric that varies can be significant at 95%: measure at least 4 runs per set\./);
    assert.equal((await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "few-a")], after: [join(t.dir, "few-b")], confidence: 0.9 })).verdict, "improvement");
    // A noisy tail: faster at the median, the p99 neither better nor worse. Kept by default, not in strict mode.
    writeSet(t.dir, "fast", null, { p50: 12, p99: 24.3 });
    const loose = await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "a")], after: [join(t.dir, "fast")] });
    assert.equal(loose.verdict, "improvement");
    const strict = await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "a")], after: [join(t.dir, "fast")], max_regression: 1 });
    assert.equal(strict.verdict, "regression not ruled out");
    assert.match(strict.reason, /A regression of more than 1% cannot be ruled out for frame_ms p99 \(interval up to \+\d/);
    assert.equal((await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "a")], after: [join(t.dir, "fast")], max_regression: 50 })).verdict, "improvement");
    // An objective that did not move: a win elsewhere does not count.
    assert.equal((await experiment({ project: p.dir, action: "judge", before: [join(t.dir, "a")], after: [join(t.dir, "fast")], objective: ["video_mem"] })).verdict, "no significant change");
  } finally {
    t.cleanup();
    p.cleanup();
  }
});

test("judge: runs on another GPU, one run, damaged reports and unknown names are refused in words", async () => {
  const t = tmp();
  const p = mini();
  try {
    const a = writeSet(t.dir, "a", null, { p50: 16 });
    const other = writeSet(t.dir, "other", null, { p50: 12, adapter: "Other GPU" });
    const r = await experiment({ project: p.dir, action: "judge", before: [a], after: [other] });
    assert.equal(r.verdict, "not comparable");
    assert.match(r.reason, /differ in GPU, renderer, resolution, window, mode, headless or scene/);
    assert.equal((await cli(["experiment", p.dir, "--action", "judge", "--before", a, "--after", other])).code, 1);
    const one = writeSet(t.dir, "one", null, { p50: 12 }, 1);
    assert.match((await experiment({ project: p.dir, action: "judge", before: [a], after: [one] })).reason, /at least 2 readable runs.*one has 1/);
    // A cut-off report and a report without frames are left out and named; the rest is judged.
    const dirty = writeSet(t.dir, "dirty", null, { p50: 12 });
    writeFileSync(join(dirty, "run-6.json"), '{"frame_ms": {"p50": 1');
    writeFileSync(join(dirty, "run-7.json"), JSON.stringify({ frames: 0, frame_ms: { p50: 0 } }));
    const d = await experiment({ project: p.dir, action: "judge", before: [a], after: [dirty] });
    assert.deepEqual(d.runs, [5, 5]);
    assert.deepEqual(d.unreadable.map((u) => u.file), ["run-6.json", "run-7.json"]);
    await assert.rejects(experiment({ project: p.dir, action: "judge", before: [a], after: ["nope"] }), /No benchmark report "nope"/);
    await assert.rejects(experiment({ project: p.dir, action: "judge", before: [a], after: [a], fixes: ["ranges"] }), /--fixes belongs to action run, not judge/);
    await assert.rejects(experiment({ project: p.dir, action: "judge", objective: ["fps"] }), /unknown metric "fps"/);
    await assert.rejects(experiment({ project: p.dir, action: "judge", confidance: 0.9 }), /no input "confidance"/);
    await assert.rejects(experiment({ project: p.dir, name: "../x", action: "status" }), /name must be 1 to 64 letters/);
  } finally {
    t.cleanup();
    p.cleanup();
  }
});

// ---- run: the loop on a copy, replayed from recorded runs --------------------------------------------------------

/** Recorded sets for the demo world: settings does nothing, ranges is a clear win, lights slows the tail. */
function recording(root) {
  writeSet(root, "baseline", [], { p50: 16.4, p99: 24, draws: 5200 });
  writeSet(root, "01-settings", ["settings"], { p50: 16.35, p99: 24.1, draws: 5200 });
  writeSet(root, "02-ranges", ["ranges"], { p50: 11.2, p99: 17, draws: 2900 });
  writeSet(root, "03-lights", ["ranges", "lights"], { p50: 11.25, p99: 21.5, draws: 2880 });
}

test("run (replay): one fix at a time on a copy; the win is kept, the rest undone, the original untouched", async () => {
  const t = demo();
  const rec = tmp();
  try {
    recording(rec.dir);
    const before = snapshot(t.dir);
    const r = await experiment({ project: t.dir, samples: rec.dir, fixes: ["settings", "ranges", "lights"] });
    assert.deepEqual([...snapshot(t.dir)], [...before], "the project's own files are byte for byte the same");
    assert.equal(r.source, "replay");
    assert.deepEqual(r.steps.map((s) => [s.fix, s.decision, s.verdict]), [["settings", "reverted", "no significant change"], ["ranges", "kept", "improvement"], ["lights", "reverted", "regression"]]);
    assert.deepEqual(r.kept, ["ranges"]);
    assert.deepEqual(r.counts, { tried: 3, kept: 1, reverted: 2, skipped: 0 });
    // Each step is judged against the state before it: lights against the runs with ranges, not the baseline.
    assert.deepEqual(r.steps.map((s) => s.against), ["baseline", "baseline", "02-ranges"]);
    assert.match(r.steps[2].reason, /^Significantly worse: .*frame_ms p99 \+2\d(\.\d)?%/);
    assert.equal(r.steps[2].undone, true);
    assert.equal(r.total.verdict, "improvement");
    assert.equal(r.total.metrics.find((m) => m.key === "frame_p50").change_percent, -31.7);
    // The copy holds exactly the kept fix: what optimizer_fix ranges writes on the original is the same bytes.
    const candidate = r.patch.candidate;
    assert.ok(candidate.startsWith(join(t.dir, ".gameoptimizer", "experiments", "experiment")));
    assert.ok(r.patch.files_changed.includes("world/world.tscn"));
    assert.deepEqual(r.patch.counts, { changed: r.patch.files_changed.length, created: 0, deleted: 0 });
    assert.deepEqual(r.patch.apply.map((c) => [c.tool, c.args.fix, c.args.project]), [["optimizer_fix", "ranges", r.project]]);
    const copy = snapshot(candidate);
    for (const c of r.patch.apply) call(c.tool, c.args);
    assert.deepEqual([...snapshot(t.dir)], [...copy], "applying the patch gives the copy");
    // The evidence is on disk, and status reads it back.
    const saved = JSON.parse(readFileSync(r.files.result, "utf8"));
    assert.deepEqual(saved.kept, ["ranges"]);
    const md = readFileSync(r.files.report, "utf8");
    assert.match(md, /\*\*1 kept\*\*, 2 reverted, 0 skipped/);
    assert.match(md, /\| 2 \| `ranges` \| kept \| Significantly better: frame_ms p50 -31\.7%/);
    assert.match(md, /1\. `optimizer_fix \{"fix":"ranges","scene":"world\/world\.tscn"/);
    assert.ok(!md.includes(t.dir), "the report carries no local path");
    const status = await experiment({ project: t.dir, action: "status" });
    assert.deepEqual(status.experiments.map((e) => [e.experiment, e.kept, e.counts.reverted]), [["experiment", ["ranges"], 2]]);
    assert.deepEqual((await experiment({ project: t.dir, action: "status", name: "experiment" })).kept, ["ranges"]);
    assert.ok(existsSync(join(t.dir, ".gameoptimizer", ".gdignore")), "Godot does not import the copy");
  } finally {
    t.cleanup();
    rec.cleanup();
  }
});

test("run (replay): a set measured on another stack is not used, and a second run starts from a fresh copy", async () => {
  const t = demo();
  const rec = tmp();
  try {
    recording(rec.dir);
    // Judged by another objective than when it was recorded: video memory did not move, so ranges is no win now,
    // and the set of lights (measured with ranges) no longer fits the stack it is asked for.
    const strict = await experiment({ project: t.dir, samples: rec.dir, fixes: ["settings", "ranges", "lights"], objective: ["video_mem"] });
    assert.deepEqual(strict.steps.map((s) => s.decision), ["reverted", "reverted", "reverted"]);
    assert.equal(strict.steps[2].verdict, "not measured");
    assert.match(strict.steps[2].reason, /the recorded set 03-lights was measured with ranges \+ lights, not with lights/);
    assert.deepEqual(strict.patch.counts, { changed: 0, created: 0, deleted: 0 });
    assert.deepEqual(strict.patch.apply, []);
    assert.match(strict.next, /^No fix was kept/);
    // The copy is back to the original, byte for byte.
    assert.deepEqual([...snapshot(strict.patch.candidate)], [...snapshot(t.dir)]);
    // A set without set.json is found by its name and said to be unverified; a missing one is "not measured".
    rmSync(join(rec.dir, "02-ranges", "set.json"));
    const again = await experiment({ project: t.dir, samples: rec.dir, fixes: ["ranges", "audio", "partition"], format: "markdown" });
    assert.deepEqual(again.steps.map((s) => [s.fix, s.decision]), [["ranges", "kept"], ["audio", "skipped"], ["partition", "reverted"]]);
    assert.match(again.warnings.join("\n"), /The set 02-ranges records no stack \(no set\.json\): it is taken as measured with ranges\./);
    assert.match(again.steps[1].reason, /Nothing to change/);
    // partition needs the runtime kit: it was installed with it and taken back with it.
    assert.deepEqual(again.steps[2].with, ["install"]);
    assert.match(again.steps[2].reason, /the recording has no set "03-partition" for ranges \+ partition/);
    assert.ok(!existsSync(join(again.patch.candidate, "addons", "gameoptimizer")), "the kit is gone from the copy again");
    assert.match(again.markdown, /^# Experiment experiment/);
  } finally {
    t.cleanup();
    rec.cleanup();
  }
});

test("run: the default list is the plan without optional and structural steps; bad inputs change nothing", async () => {
  const t = demo();
  const rec = tmp();
  const other = tmp();
  try {
    writeSet(rec.dir, "baseline", [], { p50: 16.4 });
    const r = await experiment({ project: t.dir, samples: rec.dir, name: "plan" });
    const plan = call("optimizer_audit", { project: t.dir }).plan.steps;
    const want = plan.filter((s) => !s.optional && !["install", "instancing", "partition", "origin"].includes(s.args.fix)).map((s) => s.args.fix);
    assert.ok(want.length >= 3, want.join(","));
    assert.deepEqual(r.steps.map((s) => s.fix), want);
    assert.ok(r.steps.every((s) => s.decision === "reverted" && s.verdict === "not measured"));
    assert.match(r.warnings.join("\n"), /Not tried: .*partition/);
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, fixes: ["rangez"] }), /Unknown fix "rangez"/);
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, fixes: ["ranges", "ranges"] }), /names "ranges" twice/);
    await assert.rejects(experiment({ project: t.dir, samples: join(rec.dir, "nowhere") }), /is not a folder/);
    await assert.rejects(experiment({ project: t.dir, samples: other.dir }), /The baseline has no readable runs/);
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, runs: 1 }), /runs/);
    // The copy never lands in the game, on the project, or on a folder someone else filled.
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, candidate: join(t.dir, "world", "copy") }), /is inside the game's own files/);
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, candidate: join(t.dir, "..") }), /holds the project itself/);
    writeFileSync(join(other.dir, "notes.txt"), "mine");
    await assert.rejects(experiment({ project: t.dir, samples: rec.dir, candidate: other.dir }), /exists and is not a copy an experiment made: nothing was written/);
    assert.equal(readFileSync(join(other.dir, "notes.txt"), "utf8"), "mine");
    // A folder of its own outside the project works, and is replaced by the next run.
    const out = join(other.dir, "candidate");
    const a = await experiment({ project: t.dir, samples: rec.dir, fixes: ["ranges"], candidate: out });
    assert.equal(a.patch.candidate, out);
    assert.ok(existsSync(join(out, "project.godot")));
    await experiment({ project: t.dir, samples: rec.dir, fixes: ["ranges"], candidate: out });
  } finally {
    t.cleanup();
    rec.cleanup();
    other.cleanup();
  }
});

// ---- run: live, with a stand-in for Godot ------------------------------------------------------------------------

/**
 * Stands in for optimizer_bench: writes a report whose numbers follow from the files of the project it is given.
 * Visibility ranges in the world scene cut the draw calls and the frame time; light fades make the tail slower.
 */
function standInBench(log) {
  let n = 0;
  return async (root, options) => {
    const scene = readFileSync(join(root, "world", "world.tscn"), "utf8");
    const ranges = scene.includes("visibility_range_end");
    const fades = scene.includes("distance_fade_enabled");
    const i = n++;
    const dir = join(root, ".gameoptimizer", "bench");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${options.label}.json`);
    writeFileSync(file, JSON.stringify(report({ p50: wobble(ranges ? 11 : 16, i), p99: wobble((ranges ? 17 : 24) * (fades ? 1.3 : 1), i + 2, 2), draws: ranges ? 2900 : 5200 })));
    log.push({ root, label: options.label, reimport: options.reimport, frames: options.frames });
    return { label: options.label, file, shots: null, errors: [] };
  };
}

test("run (live): every state is measured on the copy, the samples are kept, and replaying them decides the same", async () => {
  const t = demo();
  try {
    const before = snapshot(t.dir);
    const log = [];
    const deps = { applyFix: (args) => toolByName.get("optimizer_fix").handler(args), knownFixes: Object.keys(FIXES), benchFn: standInBench(log) };
    const r = await runExperiment({ project: t.dir, fixes: ["textures", "ranges", "lights"], runs: 4, frames: 120 }, deps);
    assert.deepEqual([...snapshot(t.dir)], [...before]);
    assert.equal(r.source, "live");
    assert.deepEqual(r.steps.map((s) => [s.fix, s.decision]), [["textures", "reverted"], ["ranges", "kept"], ["lights", "reverted"]]);
    // 4 states x 4 runs, all on the copy, never on the project.
    assert.equal(log.length, 16);
    assert.ok(log.every((l) => l.root === r.patch.candidate && l.frames === 120));
    // The first run after an import fix (and after undoing one) re-imports; the others do not.
    assert.deepEqual(log.map((l) => l.reimport), [false, false, false, false, true, false, false, false, true, false, false, false, false, false, false, false]);
    // The reports were moved into the sample sets: the copy's own benchmark folder holds none.
    assert.deepEqual(readdirSync(join(r.patch.candidate, ".gameoptimizer", "bench")), []);
    const sets = readSamples(r.samples);
    assert.deepEqual(sets.map((s) => [s.name, s.stack, s.runs.length]), [["01-textures", ["textures"], 4], ["02-ranges", ["ranges"], 4], ["03-lights", ["ranges", "lights"], 4], ["baseline", [], 4]].sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true })));
    const replayed = await experiment({ project: t.dir, name: "again", samples: r.samples, fixes: ["textures", "ranges", "lights"] });
    assert.deepEqual(replayed.steps.map((s) => [s.fix, s.decision, s.reason]), r.steps.map((s) => [s.fix, s.decision, s.reason]));
    assert.deepEqual(replayed.total.metrics, r.total.metrics);
  } finally {
    t.cleanup();
  }
});

test("measure: runs go into a named set, not into the project's history; judge reads the sets by name", async () => {
  const t = demo();
  try {
    const log = [];
    const benchFn = standInBench(log);
    const a = await measureAction({ project: t.dir, set: "before", runs: 4 }, { benchFn });
    assert.equal(a.runs, 4);
    assert.match(a.next, /measure again with set "after"/);
    call("optimizer_fix", { project: t.dir, fix: "ranges" });
    const b = await measureAction({ project: t.dir, set: "after", runs: 4 }, { benchFn });
    assert.ok(b.frame_p50.median < a.frame_p50.median);
    assert.equal(call("optimizer_history", { project: t.dir }).runs.length, 0);
    const j = await experiment({ project: t.dir, action: "judge" });
    assert.deepEqual([j.before, j.after, j.verdict, j.decision], ["before", "after", "improvement", "keep"]);
    const status = await experiment({ project: t.dir, action: "status" });
    assert.deepEqual(status.experiments[0].sets, [{ set: "after", runs: 4 }, { set: "before", runs: 4 }]);
    await assert.rejects(measureAction({ project: t.dir, runs: 4 }, { benchFn }), /action measure needs set/);
  } finally {
    t.cleanup();
  }
});

let godot = null;
try {
  godot = findGodot();
} catch {
  godot = null;
}

test("without Godot a live experiment says how to replay, and writes nothing", { skip: godot ? "Godot is installed here" : false }, async () => {
  const t = demo();
  const env = process.env.GODOT;
  delete process.env.GODOT;
  try {
    await assert.rejects(experiment({ project: t.dir, fixes: ["ranges"] }), (e) => e instanceof OptimizerError && /A live experiment measures every step in Godot\./.test(e.message) && /pass samples, a folder of recorded sample sets/.test(e.hint));
    assert.ok(!existsSync(join(t.dir, ".gameoptimizer", "experiments")));
    await assert.rejects(experiment({ project: t.dir, action: "measure", set: "before" }), /Godot was not found/);
  } finally {
    if (env !== undefined) process.env.GODOT = env;
    t.cleanup();
  }
});

// ---- in Godot (GO_TEST_GODOT=1) ----------------------------------------------------------------------------------

const liveGodot = process.env.GO_TEST_GODOT ? godot : null;
test("in Godot: measure two sets headless and judge them", { skip: liveGodot ? false : "set GO_TEST_GODOT=1 and GODOT to run", timeout: 600_000 }, async () => {
  const t = demo({ trees: 60, rocks: 40, houses: 8, lamps: 4, fences: 20, extent: 300 });
  try {
    const opts = { project: t.dir, runs: 2, frames: 40, warmup: 5, headless: true, godot: liveGodot };
    const a = await experiment({ ...opts, action: "measure", set: "before" });
    assert.equal(a.runs, 2);
    assert.ok(a.frame_p50.median > 0);
    const b = await experiment({ ...opts, action: "measure", set: "after" });
    assert.equal(b.runs, 2);
    assert.equal(call("optimizer_history", { project: t.dir }).runs.length, 0);
    // The same game twice, two runs each: nothing can be significant.
    const j = await experiment({ project: t.dir, action: "judge" });
    assert.deepEqual(j.runs, [2, 2]);
    assert.equal(j.decision, "revert");
    assert.match(j.notes.join("\n"), /measure at least 4 runs per set/);
  } finally {
    t.cleanup();
  }
});

// ---- the surface --------------------------------------------------------------------------------------------------

test("the tool: description within 1000 characters, a strict schema, every input described, a command", async () => {
  const tool = toolByName.get("optimizer_experiment");
  assert.equal(TOOLS.length, 20);
  assert.ok(tool.description.length <= 1000, `${tool.description.length} characters`);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  for (const [k, p] of Object.entries(tool.inputSchema.properties)) assert.ok(p.description?.length > 10, `${k} is described`);
  assert.deepEqual(tool.inputSchema.properties.objective.items.enum, METRIC_KEYS);
  const help = await cli(["--help"]);
  assert.match(help.out, /experiment \[project\]\s+try fixes one at a time on a copy/);
  const p = mini();
  try {
    assert.match((await cli(["experiment", p.dir, "--action", "status"])).out, /No experiment yet/);
    const bad = await cli(["experiment", p.dir, "--runs", "1"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /runs/);
  } finally {
    p.cleanup();
  }
  // judgeSets and readSet are the parts other tools can build on.
  const t = tmp();
  try {
    const a = readSet(writeSet(t.dir, "a", [], { p50: 10 }));
    const b = readSet(writeSet(t.dir, "b", ["x"], { p50: 8 }));
    assert.deepEqual(b.stack, ["x"]);
    assert.equal(judgeSets(a, b).decision, "keep");
    assert.equal(judgeSets(a, b, { size: { before: 10, after: 12 } }).decision, "keep");
    assert.equal(judgeSets(a, b, { size: { before: 10, after: 12 } }).metrics.find((m) => m.key === "size").guard, false);
    assert.equal(judgeSets(a, b, { size: { before: 10, after: 12 }, objective: ["frame_p50", "size"] }).verdict, "regression");
  } finally {
    t.cleanup();
  }
});

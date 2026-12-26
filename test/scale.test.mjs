// optimizer_scale: the reading of a run made by hand, and a small one in Godot (GO_TEST_GODOT=1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fits, analyzeScale } from "../src/scale.mjs";
import { findGodot } from "../src/bench.mjs";
import { OptimizerError } from "../src/project.mjs";
import { call } from "./helpers.mjs";

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";
const steps = (...list) => list.map(([count, frame_ms_p50]) => ({ count, frame_ms_p50, memory_mb: count / 1000, nodes: count, draw_calls: 0, build_ms: 1 }));

test("scale: how many fit is between two measured steps, never beyond what was measured", () => {
  assert.deepEqual(fits(steps([1000, 2], [10000, 12], [50000, 52]), 16.67), { count: 14000, bound: "between", from: 10000, to: 50000 });
  assert.deepEqual(fits(steps([1000, 2], [10000, 12]), 16.67), { count: 10000, bound: "at_least" });
  assert.deepEqual(fits(steps([1000, 20], [10000, 90]), 16.67), { count: 1000, bound: "below" });
});

test("scale: a software renderer and a headless run say what they do not show", () => {
  const run = (o) => ({ kind: "meshes", adapter: "Test GPU", adapter_type: 2, headless: false, physics_engine: "DEFAULT", stopped: "all steps done", steps: steps([1000, 2]), ...o });
  const real = analyzeScale([run()], 16.67);
  assert.equal(real.software, false);
  assert.equal(real.kinds[0].memory_kb_each, 1.02);
  assert.ok(!real.notes.some((n) => /Software|Headless/.test(n)));
  assert.ok(analyzeScale([run({ adapter: "llvmpipe (LLVM 20)" })], 16.67).notes.some((n) => /nothing about a real GPU/.test(n)));
  assert.ok(analyzeScale([run({ headless: true, adapter: "" })], 16.67).notes.some((n) => /nothing was drawn/.test(n)));
});

test("in Godot: the steps rise, nodes are not instances, limits stop the test, nothing is left behind (headless)", { skip }, async () => {
  await assert.rejects(call("optimizer_scale", { kinds: ["cats"] }), (e) => e instanceof OptimizerError && /No kind "cats"/.test(e.message));
  const left = () => readdirSync(tmpdir()).filter((f) => f.startsWith("go-scale-")).length;
  const before = left();
  const r = await call("optimizer_scale", { headless: true, max_count: 50000, seconds: 20, frames: 10 });
  assert.deepEqual(r.kinds.map((k) => k.kind), ["nodes", "process", "bodies"]);
  const [nodes, script] = r.kinds;
  assert.deepEqual(nodes.steps.map((s) => s.count), [1000, 10000, 50000]);
  assert.ok(nodes.steps.every((s) => s.nodes >= s.count && s.nodes < s.count + 20));
  assert.ok(script.steps.at(-1).frame_ms_p50 > nodes.steps.at(-1).frame_ms_p50 * 3, "a call into a script per node costs more than the node");
  const many = await call("optimizer_scale", { headless: true, kinds: ["instances"], max_count: 1000000, seconds: 20, frames: 5 });
  assert.equal(many.kinds[0].steps.at(-1).count, 1000000);
  assert.ok(many.kinds[0].steps.at(-1).nodes < 200, "a million instances are a hundred nodes");
  const small = await call("optimizer_scale", { headless: true, kinds: ["nodes"], max_mb: 64, seconds: 20, frames: 5 });
  assert.match(small.kinds[0].stopped, /would need about \d+ MB, over the limit of 64 MB/);
  assert.ok(small.kinds[0].steps.at(-1).memory_mb < 64);
  assert.equal(left(), before);
});

test("docs/problems.md: at least 100 problems, and every rule, command and fix it names exists", async () => {
  const { readFileSync, readdirSync: list } = await import("node:fs");
  const { TOOLS, FIXES } = await import("../src/tools.mjs");
  const root = new URL("../", import.meta.url);
  const page = readFileSync(new URL("docs/problems.md", root), "utf8");
  const source = ["src/analyze/", "src/"].flatMap((d) => list(new URL(d, root)).filter((f) => f.endsWith(".mjs")).map((f) => readFileSync(new URL(d + f, root), "utf8"))).join("\n");
  const rows = page.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.ok(rows.length >= 100, `${rows.length} problems`);
  assert.deepEqual(rows.map((r) => Number(r.split("|")[1])), rows.map((_, i) => i + 1));
  const rules = [...page.matchAll(/`([a-z]+\/[a-z0-9-]+)`/g)].map((m) => m[1]).filter((r) => !r.startsWith("docs/"));
  assert.ok(rules.length > 90);
  assert.deepEqual(rules.filter((r) => !source.includes(`"${r}"`)), [], "rules that do not exist");
  const commands = new Set(TOOLS.map((t) => t.name.replace("optimizer_", "")));
  for (const r of rows) for (const [, c] of r.split("|")[3].matchAll(/`([a-z]+)/g)) assert.ok(commands.has(c), `command ${c}`);
  assert.ok(FIXES.hlod && FIXES.policy);
});

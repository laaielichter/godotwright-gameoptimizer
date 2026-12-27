// Regression tests for the hardening round: inputs no tool has, fixes that fail half way, slow regular expressions,
// scripts left out without a word, damaged or incomparable benchmark reports, numbers out of range, output files
// that would overwrite the project, byte order marks, symbolic links that lead out of the project, the size of what
// the MCP server sends, lambdas in per-frame code, and the server while a call runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { demo, call, snapshot } from "./helpers.mjs";
import { main as cliMain } from "../src/cli.mjs";
import { handle, serve, resultText, TEXT_LIMIT } from "../src/mcp.mjs";
import { TOOLS, toolByName, nearestInput } from "../src/tools.mjs";
import { Project, OptimizerError } from "../src/project.mjs";
import { analyzeScripts, gameScripts } from "../src/analyze/scripts.mjs";
import { loopBound } from "../src/godot/gdscript.mjs";
import { audit } from "../src/audit.mjs";
import { compare } from "../src/bench.mjs";

async function cli(argv) {
  let out = "";
  let err = "";
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => ((out += String(c)), true);
  process.stderr.write = (c) => ((err += String(c)), true);
  try {
    return { code: await cliMain(argv), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

let next = 5000;
const tool = (name, args, session) => handle({ jsonrpc: "2.0", id: ++next, method: "tools/call", params: { name, arguments: args } }, session);
const text = (res) => res.result.content[0].text;
const SETTINGS = 'config_version=5\n\n[application]\n\nconfig/name="hardening"\n';
const gd = (...lines) => lines.join("\n") + "\n";

function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-hard-"));
  writeFileSync(join(dir, "project.godot"), SETTINGS);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function run(dir, label, over = {}) {
  const bench = join(dir, ".gameoptimizer", "bench");
  mkdirSync(bench, { recursive: true });
  const report = { version: 1, renderer: "forward_plus", adapter: "Test GPU", resolution: [1920, 1080], mode: "fly", frames: 300, frame_ms: { p50: 10, p95: 12, p99: 14, max: 20 }, hitch_count: 0, monitors: { draw_calls: { avg: 1000, max: 1500 } }, stations: [], ...over };
  writeFileSync(join(bench, `${label}.json`), typeof over === "string" ? over : JSON.stringify(report));
}

// ---- 1: inputs a tool does not have ---------------------------------------------------------------------------

test("an input the tool does not have is refused with the input that was meant, and nothing runs", async () => {
  const d = demo();
  try {
    const before = snapshot(d.dir);
    const r = await tool("optimizer_fix", { project: d.dir, fix: "lights", dryRun: true });
    assert.equal(r.result.isError, true);
    assert.match(text(r), /^Unknown input "dryRun" \(did you mean `dry_run`\?\) for optimizer_fix\. Nothing was run\./);
    assert.equal(r.result.structuredContent.error.code, "invalid_input");
    assert.deepEqual(snapshot(d.dir), before, "dryRun: true did not write");
    assert.equal(existsSync(join(d.dir, ".gameoptimizer")), false);
    const two = await tool("optimizer_audit", { project: d.dir, bogus_arg: 1, min_severty: "high" });
    assert.match(text(two), /^Unknown inputs "bogus_arg", "min_severty" \(did you mean `min_severity`\?\) for optimizer_audit/);
    // Extra tools (src/tools/*) too, and the one tool without a project.
    assert.match(text(await tool("optimizer_check", { project: d.dir, newOnly: true })), /"newOnly" \(did you mean `new_only`\?\)/);
    assert.match(text(await tool("optimizer_explain", { topic: "streaming", project: d.dir })), /^Unknown input "project" for optimizer_explain/);
    // The real input still works.
    const ok = await tool("optimizer_fix", { project: d.dir, fix: "lights", dry_run: true });
    assert.notEqual(ok.result.isError, true, text(ok));
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    d.cleanup();
  }
});

test("every tool's schema says additionalProperties: false, and near misses are matched by letters or by distance", () => {
  for (const t of TOOLS) assert.equal(t.inputSchema.additionalProperties, false, t.name);
  const names = ["dry_run", "cell_size", "min_severity", "project"];
  assert.equal(nearestInput("dryRun", names), "dry_run");
  assert.equal(nearestInput("dry-run", names), "dry_run");
  assert.equal(nearestInput("CellSize", names), "cell_size");
  assert.equal(nearestInput("min_severty", names), "min_severity");
  assert.equal(nearestInput("projekt", names), "project");
  assert.equal(nearestInput("colour", names), null);
  assert.equal(nearestInput("x", names), null);
});

// ---- 2: a fix that fails half way -------------------------------------------------------------------------------

test("a fix whose write fails half way puts everything back and leaves no journal entry", () => {
  const d = demo();
  const real = fs.writeFileSync;
  try {
    const before = snapshot(d.dir);
    let n = 0;
    fs.writeFileSync = function (p, ...rest) {
      if (String(p).endsWith(".png.import") && ++n === 4) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      return real.call(fs, p, ...rest);
    };
    syncBuiltinESMExports();
    let error = null;
    try {
      call("optimizer_fix", { project: d.dir, fix: "textures" });
    } catch (e) {
      error = e;
    }
    fs.writeFileSync = real;
    syncBuiltinESMExports();
    assert.ok(n >= 4, "the simulated failure was reached");
    assert.ok(error instanceof OptimizerError, String(error?.stack ?? error));
    assert.match(error.message, /^The textures fix failed while writing \(ENOSPC.*Everything was put back/);
    assert.deepEqual(snapshot(d.dir), before, "the project is byte for byte what it was");
    assert.deepEqual(readdirSync(join(d.dir, "textures")).filter((f) => f.startsWith(".gotmp")), [], "no temporary file is left");
    assert.deepEqual(readdirSync(join(d.dir, ".gameoptimizer", "journal")), [], "the journal entry was dropped");
    assert.deepEqual(call("optimizer_undo", { project: d.dir }), { undone: null, message: "Nothing to undo." });
    // The same fix then works, and undo takes it back.
    const ok = call("optimizer_fix", { project: d.dir, fix: "textures" });
    assert.equal(ok.journal, 1);
    assert.equal(call("optimizer_undo", { project: d.dir }).undone, 1);
    assert.deepEqual(snapshot(d.dir), before);
  } finally {
    fs.writeFileSync = real;
    syncBuiltinESMExports();
    d.cleanup();
  }
});

// ---- 3: regular expressions on long lines -----------------------------------------------------------------------

/**
 * Milliseconds an audit takes: the fastest of at most three runs. A busy CI machine makes one run slow by chance; an
 * expression that backtracks over a long line is slow every time, so the limit below stays what it was.
 */
function auditMs(dir, limit) {
  let best = Infinity;
  for (let i = 0; i < 3 && best >= limit; i++) {
    const started = process.hrtime.bigint();
    audit(dir);
    best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
  }
  return best;
}

test("a 200 KB line of spaces, quotes, brackets or % in per-frame code is read in well under a second", () => {
  const size = 200_000;
  for (const tok of [" ", '"', "(", ")", "[", "]", "%", " %a", "a % ", "var a=", "int(", "for i in ", "$", "x "]) {
    const big = tok.repeat(Math.ceil(size / tok.length));
    const p = project({
      "code.gd": `extends Node3D\nfunc _process(d):\n\tvar a = 1 ${big}\n\tb()\nfunc b():\n\tx = ${big}\n`,
      "str.gd": `extends Node\nfunc _physics_process(d):\n\tvar s = "${big.replace(/["\\]/g, "a")}" % x\n\tfor i in 9: y = '${big.replace(/['\\]/g, "b")}'\n`,
      "top.gd": `${big}\nextends Node\nfunc _process(d):\n\tpass\n`,
    });
    try {
      const ms = auditMs(p.dir, 1000);
      assert.ok(ms < 1000, `${JSON.stringify(tok)} x 200 KB took ${Math.round(ms)} ms`);
    } finally {
      p.cleanup();
    }
  }
});

test("a script is scanned once per project, and again after it changed", () => {
  const p = project({ "a.gd": "extends Node\nfunc _process(_d):\n\tpass\n" });
  try {
    const game = new Project(p.dir);
    const scan = game.scan("a.gd");
    assert.equal(game.scan("res://a.gd"), scan);
    writeFileSync(join(p.dir, "a.gd"), "extends Node3D\nfunc _ready():\n\tpass\n");
    game.invalidate("a.gd");
    assert.deepEqual([game.scan("a.gd").extends, game.scan("a.gd").funcs[0].name], ["Node3D", "_ready"]);
    assert.deepEqual(game.scan("missing.gd").funcs, []);
  } finally {
    p.cleanup();
  }
});

test("the per-frame rules read a 200 KB declaration or for line in well under a second", () => {
  const s = " ".repeat(200_000);
  const p = project({
    "a.gd": `extends Node\n\nvar x: a${s}!\nvar y${s}!\nvar z = 1\n\nfunc _process(delta):\n\tfor i in a${s}b\n\t\tpass\n\tfor j: int in a${s}b:\n\t\tz += 1\n`,
  });
  try {
    const ms = auditMs(p.dir, 1000);
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  } finally {
    p.cleanup();
  }
});

test("the %Name lookup and loop bounds still read what they read before", () => {
  const p = project({
    "a.gd": gd(
      "extends Node",
      "func _process(_d):",
      "\tvar s := \"%s/%s\" % [1, 2]", // format operator
      "\tvar m = (idx + 1) % count", // modulo after a bracket
      "\tvar k = idx % count", // modulo after a word
      "\tvar h = %Health", // line 6: a lookup
      "\treturn %Label", // line 7: a lookup after a keyword
      "\tfoo(%Bar)", // line 8: a lookup as an argument
    ),
  });
  try {
    const f = analyzeScripts(new Project(p.dir)).findings.find((x) => x.id === "script/lookup-every-frame");
    assert.deepEqual(f.evidence.map((e) => e.line), [6, 7, 8]);
  } finally {
    p.cleanup();
  }
  assert.equal(loopBound("for i in 8:"), 8);
  assert.equal(loopBound("for i in range(2, 10):"), 8);
  assert.equal(loopBound("for i in range(0, 10, 2):  "), 5);
  assert.equal(loopBound("for x in items:"), Infinity);
  assert.equal(loopBound("for i in 8"), Infinity);
});

// ---- 4, 5: scripts that are left out are counted, with the reason -------------------------------------------------

test("scripts in tools/, test/ and qa/ are read; test suites, editor scripts and addons are left out and reported", async () => {
  const frame = ["", "func _process(_delta: float) -> void:", "\tvar n = get_node(\"../Player\")", "\tvar s = load(\"res://fx.tscn\")"];
  const p = project({
    "tools/spawner.gd": gd("extends Node", ...frame),
    "qa/overlay.gd": gd("extends Node", ...frame),
    "tests/arena.gd": gd("extends Node", ...frame),
    "tests/test_arena.gd": gd("extends GutTest", ...frame),
    "tests/unit_suite.gd": gd("extends GdUnitTestSuite", ...frame),
    "tools/importer.gd": gd("@tool", "extends EditorScript", ...frame),
    "addons/third/party.gd": gd("extends Node", ...frame),
  });
  try {
    const a = call("optimizer_audit", { project: p.dir, detail: "full" });
    const load = a.findings.find((f) => f.id === "script/load-in-frame");
    assert.deepEqual(load.evidence.map((e) => e.file).sort(), ["qa/overlay.gd", "tests/arena.gd", "tools/spawner.gd"]);
    assert.equal(a.project.scripts, 3);
    assert.equal(a.skipped.scripts, 4);
    const by = Object.fromEntries(a.skipped.reasons.map((r) => [r.reason.split(":")[0], r]));
    assert.deepEqual(by["in addons/"].examples, ["addons/third/party.gd"]);
    assert.deepEqual(by["a test suite (extends GutTest or GdUnitTestSuite)"].examples.sort(), ["tests/test_arena.gd", "tests/unit_suite.gd"]);
    assert.equal(by["an editor script (extends an Editor... class)"].count, 1);
    assert.equal(a.truncated, undefined);
    const out = await cli(["audit", p.dir]);
    assert.match(out.out, /skipped 2 scripts: a test suite \(extends GutTest or GdUnitTestSuite\)/);
    assert.match(out.out, /skipped 1 script: in addons\//);
  } finally {
    p.cleanup();
  }
  // A project with nothing left out says nothing.
  const clean = project({ "a.gd": gd("extends Node") });
  try {
    assert.equal(call("optimizer_audit", { project: clean.dir }).skipped, undefined);
  } finally {
    clean.cleanup();
  }
});

test("more scripts than the script rules read is reported as truncated, never cut in silence", () => {
  const p = project(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}.gd`, gd("extends Node")])));
  try {
    const r = analyzeScripts(new Project(p.dir), { maxFiles: 3 });
    assert.equal(r.scripts, 3);
    assert.deepEqual(r.truncated, { scripts: 5, scanned: 3 });
    assert.equal(gameScripts(new Project(p.dir)).truncated, null);
    assert.equal(analyzeScripts(new Project(p.dir)).scripts, 5);
  } finally {
    p.cleanup();
  }
});

// ---- 6, 7, 15: benchmark reports ---------------------------------------------------------------------------------

test("compare, history and report: a cut-off or null report is a clear error or a noted row, never a crash", async () => {
  const p = project();
  try {
    run(p.dir, "baseline");
    run(p.dir, "after", { frame_ms: { p50: 8, p95: 10, p99: 12, max: 18 } });
    run(p.dir, "trunc", '{\n "label": "trunc",\n "frames": 300,');
    run(p.dir, "null", "null");
    run(p.dir, "arr", "[]");
    for (const [label, re] of [["trunc", /^error: Benchmark report "trunc" is not valid JSON/], ["null", /^error: Benchmark report "null" is not a report: it holds null/], ["arr", /^error: Benchmark report "arr" is not a report: it holds a list/]]) {
      const r = await cli(["compare", label, p.dir]);
      assert.equal(r.code, 2, label);
      assert.match(r.err, re);
      assert.doesNotMatch(r.err, /\n\s+at /, "no stack trace");
      assert.throws(() => compare(new Project(p.dir), label, "after"), OptimizerError);
    }
    const h = call("optimizer_history", { project: p.dir });
    assert.deepEqual(h.runs.filter((x) => x.error).map((x) => x.label).sort(), ["arr", "null", "trunc"]);
    for (const x of h.runs.filter((y) => y.error)) assert.match(x.error, /^unreadable report: Benchmark report "(arr|null|trunc)" is not/);
    assert.equal(h.runs.find((x) => x.label === "after").vs_baseline["frame_ms p50"], -20);
    assert.equal((await cli(["history", p.dir])).code, 0);
    const rep = await cli(["report", p.dir, "--no-audit"]);
    assert.equal(rep.code, 0);
    assert.match(rep.out, /`trunc` \| [^|]+ \| unreadable report/);
    assert.match(rep.out, /`after` against `baseline`/);
    // optimizer_check names it the same way.
    const c = await cli(["check", p.dir, "--budgets", "frame_ms_p50_max=20", "--run", "trunc"]);
    assert.equal(c.code, 2);
    assert.match(c.err, /Benchmark report "trunc" is not valid JSON/);
  } finally {
    p.cleanup();
  }
});

test("compare: runs on another GPU, renderer or resolution are not comparable unless allowed; a report without frames is refused", async () => {
  const p = project();
  try {
    run(p.dir, "baseline");
    run(p.dir, "otherhw", { adapter: "RTX 9090", renderer: "gl_compatibility", resolution: [640, 360], frame_ms: { p50: 5, p95: 6, p99: 7, max: 9 } });
    run(p.dir, "empty", { frames: 0, frame_ms: {} });
    run(p.dir, "bare", {});
    run(p.dir, "zero", { frame_ms: { p50: 0, p95: 0, p99: 0, max: 0 } });
    writeFileSync(join(p.dir, ".gameoptimizer", "bench", "bare.json"), "{}");
    const c = call("optimizer_compare", { project: p.dir, run: "otherhw" });
    assert.equal(c.comparable, false);
    assert.match(c.verdict, /^not comparable: the runs differ in GPU \(Test GPU and RTX 9090\), renderer \(forward_plus and gl_compatibility\), resolution \(1920x1080 and 640x360\)/);
    assert.deepEqual(c.differs.map((d) => d.what), ["GPU", "renderer", "resolution"]);
    const out = await cli(["compare", "otherhw", p.dir]);
    assert.equal(out.code, 1, "a verdict that is no verdict does not exit 0");
    assert.match(out.out, /^otherhw against baseline: not comparable/);
    const forced = call("optimizer_compare", { project: p.dir, run: "otherhw", allow_different_hardware: true });
    assert.equal(forced.comparable, true);
    assert.match(forced.verdict, /^faster/);
    assert.ok(forced.warnings.some((w) => /Judged anyway \(allow_different_hardware\)/.test(w)));
    assert.equal((await cli(["compare", "otherhw", p.dir, "--allow-different-hardware"])).code, 0);
    // The same hardware: no `comparable`, no `differs`.
    run(p.dir, "same");
    const same = call("optimizer_compare", { project: p.dir, run: "same" });
    assert.equal(same.comparable, undefined);
    assert.equal(same.performance, "same");
    for (const label of ["empty", "bare", "zero"]) {
      assert.throws(() => call("optimizer_compare", { project: p.dir, run: label }), new RegExp(`^Error: Benchmark report "${label}" has no frame data`));
      assert.throws(() => call("optimizer_compare", { project: p.dir, baseline: label, run: "same" }), /has no frame data/);
    }
    assert.equal((await cli(["compare", "empty", p.dir])).code, 2);
    // history and report keep going with such a run in the folder.
    assert.equal((await cli(["report", p.dir, "--no-audit"])).code, 0);
  } finally {
    p.cleanup();
  }
});

test("compare prints a change from 0 as \"from 0\", not null%", async () => {
  const p = project();
  try {
    run(p.dir, "baseline", { hitch_count: 0 });
    run(p.dir, "hitch", { hitch_count: 25 });
    const r = await cli(["compare", "hitch", p.dir]);
    assert.match(r.out, /hitches\s+0 ->\s+25 {2}from 0 {2}worse/);
    assert.doesNotMatch(r.out, /null%/);
    assert.match((await cli(["report", p.dir, "--no-audit"])).out, /\| hitches \| 0 \| 25 \| from 0 \| worse \|/);
  } finally {
    p.cleanup();
  }
});

// ---- 8: numbers ---------------------------------------------------------------------------------------------------

test("numeric inputs outside their range, fractions for counts and hexadecimal are errors that name the range", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    const before = snapshot(d.dir);
    for (const [argv, re] of [
      [["compare", "x", d.dir, "--noise", "1e9"], /^error: --noise must be a number of at least 0 and at most 100, got 1000000000\./],
      [["compare", "x", d.dir, "--noise", "-50"], /^error: --noise must be a number of at least 0 and at most 100, got -50\./],
      [["compare", "x", d.dir, "--visual-limit", "-3"], /^error: --visual-limit must be a number of at least 0 and at most 100, got -3\./],
      [["fix", "textures", d.dir, "--size-limit", "3.3"], /^error: --size-limit must be a whole number, got 3\.3\./],
      [["fix", "textures", d.dir, "--size-limit", "0x40"], /^error: --size-limit must be a whole number, got "0x40"\./],
      [["fix", "instancing", d.dir, "--min-count", "1.5"], /^error: --min-count must be a whole number, got 1\.5\./],
      [["fix", "ranges", d.dir, "--pixels", "1e9"], /^error: --pixels must be a number greater than 0 and at most 1080, got 1000000000\./],
      [["fix", "partition", d.dir, "--load-radius", "500", "--far-radius", "5"], /^error: --far-radius must be greater than --load-radius \(500\), got 5\./],
      [["fix", "partition", d.dir, "--load-radius", "500", "--far-radius", "500"], /^error: --far-radius must be greater than --load-radius/],
      [["check", d.dir, "--budgets", "score_min=0x10"], /^error: budgets\.score_min must be a number of 0 or more, got "0x10"\./],
      [["bench", d.dir, "--frames", "-5"], /^error: --frames must be a whole number of at least 1 and at most 1000000, got -5\./],
      [["bench", d.dir, "--frames", "2.5"], /^error: --frames must be a whole number, got 2\.5\./],
      [["bench", d.dir, "--warmup", "-1"], /^error: --warmup must be a whole number of at least 0/],
      [["census", d.dir, "--seconds", "-1"], /^error: --seconds must be a number of at least 0 and at most 3600, got -1\./],
      [["census", d.dir, "--frames", "0"], /^error: --frames must be a whole number of at least 1/],
    ]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.err, re, argv.join(" "));
    }
    // Over MCP and for a handler called directly, the same.
    const m = await tool("optimizer_fix", { project: d.dir, fix: "instancing", min_count: 1.5 });
    assert.equal(m.result.isError, true);
    assert.match(text(m), /^--min-count must be a whole number, got 1\.5\./);
    assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "textures", size_limit: 3.3 }), /--size-limit must be a whole number/);
    assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "partition", load_radius: 500, far_radius: 5 }), /--far-radius must be greater than --load-radius/);
    assert.deepEqual(snapshot(d.dir), before, "nothing was written");
    // Values in range still work.
    assert.equal((await cli(["fix", "partition", d.dir, "--load-radius", "200", "--far-radius", "900", "--dry-run", "--json"])).code, 0);
    assert.equal((await cli(["fix", "textures", d.dir, "--size-limit", "2048", "--dry-run", "--json"])).code, 0);
    const props = toolByName.get("optimizer_compare").inputSchema.properties;
    assert.deepEqual([props.noise.minimum, props.noise.maximum, props.visual_limit.minimum], [0, 100, 0]);
    assert.equal(toolByName.get("optimizer_bench").inputSchema.properties.frames.type, "integer");
  } finally {
    d.cleanup();
  }
});

// ---- 9: files check writes ------------------------------------------------------------------------------------------

test("check --sarif and --save-baseline refuse Godot project files and files that are not theirs", async () => {
  const d = demo();
  try {
    writeFileSync(join(d.dir, "notes.json"), '{"mine": true}\n');
    const before = snapshot(d.dir);
    for (const [args, re] of [
      [{ sarif: join(d.dir, "project.godot") }, /^sarif .*project\.godot is a Godot project file by its name/],
      [{ sarif: join(d.dir, "world", "world.tscn") }, /is a Godot project file by its name/],
      [{ sarif: join(d.dir, "notes.json") }, /^sarif .*notes\.json exists and is not a SARIF report written by this tool: it is not overwritten/],
      [{ save_baseline: true, baseline_file: "project.godot" }, /^baseline_file .*project\.godot is a Godot project file by its name/],
      [{ save_baseline: true, baseline_file: "notes.json" }, /^baseline_file .*notes\.json exists and is not a findings baseline written by this tool/],
      // Both outputs are checked before either is written.
      [{ sarif: join(d.dir, "ok.sarif"), save_baseline: true, baseline_file: "notes.json" }, /baseline_file/],
    ]) {
      assert.throws(() => call("optimizer_check", { project: d.dir, ...args }), (e) => e instanceof OptimizerError && re.test(e.message), JSON.stringify(args));
    }
    assert.deepEqual(snapshot(d.dir), before, "nothing was overwritten or created");
    assert.equal((await cli(["check", d.dir, "--sarif", join(d.dir, "project.godot")])).code, 2);
    // Its own files are written, and written again.
    for (let i = 0; i < 2; i++) {
      const r = call("optimizer_check", { project: d.dir, sarif: join(d.dir, "out.sarif"), save_baseline: true });
      assert.equal(JSON.parse(readFileSync(r.sarif_file, "utf8")).version, "2.1.0");
      assert.equal(JSON.parse(readFileSync(r.baseline_file, "utf8")).tool, "godotwright-gameoptimizer");
    }
    // An empty file (touch out.json) may be filled.
    writeFileSync(join(d.dir, "empty.sarif"), "");
    call("optimizer_check", { project: d.dir, sarif: join(d.dir, "empty.sarif") });
    assert.ok(readFileSync(join(d.dir, "empty.sarif"), "utf8").length > 100);
  } finally {
    d.cleanup();
  }
});

// ---- 10: byte order marks, empty and binary files --------------------------------------------------------------------

test("a UTF-8 byte order mark changes nothing: the scene is read, and a Godot 3 project is still refused", () => {
  const d = demo();
  try {
    const plain = call("optimizer_audit", { project: d.dir });
    for (const f of ["world/world.tscn", "project.godot", "world/day_cycle.gd"]) writeFileSync(join(d.dir, f), "\uFEFF" + readFileSync(join(d.dir, f), "utf8"));
    const bom = call("optimizer_audit", { project: d.dir });
    assert.equal(bom.score, plain.score);
    assert.deepEqual(bom.findings.map((f) => f.id), plain.findings.map((f) => f.id));
    assert.deepEqual(bom.scenes.map((s) => s.summary.nodes), plain.scenes.map((s) => s.summary.nodes));
    assert.equal(bom.unreadable, undefined);
  } finally {
    d.cleanup();
  }
  const g3 = mkdtempSync(join(tmpdir(), "go-hard-"));
  try {
    writeFileSync(join(g3, "project.godot"), '\uFEFFconfig_version=4\n\n[application]\n\nconfig/name="old"\n');
    assert.throws(() => new Project(g3), /is a Godot 3 project \(config_version=4/);
  } finally {
    rmSync(g3, { recursive: true, force: true });
  }
});

test("an empty or binary project.godot is an error, and a scene or resource without its header is listed as unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "go-hard-"));
  try {
    writeFileSync(join(dir, "project.godot"), "");
    assert.throws(() => call("optimizer_audit", { project: dir }), /project\.godot is empty: there is no project to read/);
    writeFileSync(join(dir, "project.godot"), "  \n\n");
    assert.throws(() => new Project(dir), /project\.godot is empty/);
    writeFileSync(join(dir, "project.godot"), Buffer.from([0x45, 0x43, 0x46, 0x47, 0, 0, 0, 1, 0, 0xff, 0xfe]));
    assert.throws(() => new Project(dir), /project\.godot is not a text file \(it holds binary data\)/);
    assert.equal((await cli(["audit", dir])).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const p = project({
    "ok.tscn": '[gd_scene format=3]\n\n[node name="A" type="Node3D"]\n',
    "commented.tres": '; a comment first\n[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n',
    "empty.tscn": "",
    "binary.tscn": Buffer.from([0x52, 0x53, 0x52, 0x43, 0, 0, 0, 0, 1, 2, 3]),
    "cut.tscn": '[node name="A" type="Node3D"]\n',
    "wrong.tres": '[gd_scene format=3]\n',
    "addons/x/y.tres": "not a resource\n",
  });
  try {
    const a = call("optimizer_audit", { project: p.dir });
    assert.deepEqual(Object.fromEntries(a.unreadable.map((u) => [u.file, u.reason])), {
      "empty.tscn": "the file is empty",
      "binary.tscn": "binary data, not a text scene",
      "cut.tscn": "no [gd_scene] header",
      "wrong.tres": "no [gd_resource] header (it starts with [gd_scene ...])",
      "addons/x/y.tres": "no [gd_resource] header",
    });
    assert.match((await cli(["audit", p.dir])).out, /unreadable: cut\.tscn: no \[gd_scene\] header/);
  } finally {
    p.cleanup();
  }
});

// ---- 11, 12: paths outside the project ------------------------------------------------------------------------------

test("a scene outside the project is refused by a dry run exactly as by the real run", async () => {
  const d = demo();
  const other = demo();
  try {
    const outside = join(other.dir, "world", "world.tscn");
    for (const dry_run of [true, false]) {
      for (const scene of [outside, "../x.tscn", "res://../x.tscn"]) {
        assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "lights", scene, dry_run }), /is outside the project .*: nothing was written\./, `${scene} dry_run ${dry_run}`);
      }
    }
    assert.throws(() => call("optimizer_costmap", { project: d.dir, scene: outside }), /is outside the project/);
    assert.equal(call("optimizer_fix", { project: d.dir, fix: "lights", scene: "res://world/world.tscn", dry_run: true }).scene, "world/world.tscn");
  } finally {
    d.cleanup();
    other.cleanup();
  }
});

test("a fix does not write through a symbolic link that leads out of the project, in a dry run or a real one", { skip: process.platform === "win32" }, () => {
  const d = demo();
  const ext = mkdtempSync(join(tmpdir(), "go-hard-ext-"));
  try {
    renameSync(join(d.dir, "textures"), join(ext, "textures"));
    symlinkSync(join(ext, "textures"), join(d.dir, "textures"), "dir");
    const outside = snapshot(ext);
    const inside = snapshot(d.dir);
    // Reading follows the link, as the editor does.
    assert.equal(call("optimizer_textures", { project: d.dir }).textures, 7);
    for (const dry_run of [true, false]) {
      assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "textures", dry_run }), /^Error: "textures\/\w+\.png\.import" leads outside the project through a symbolic link \(to .*\): nothing was written\./);
    }
    assert.deepEqual(snapshot(ext), outside, "nothing outside the project changed");
    assert.deepEqual(snapshot(d.dir), inside);
    assert.equal(existsSync(join(d.dir, ".gameoptimizer", "journal", "0001-textures")), false);
    // A link to a folder inside the project is written through.
    const p = demo();
    try {
      renameSync(join(p.dir, "textures"), join(p.dir, "tex-real"));
      symlinkSync(join(p.dir, "tex-real"), join(p.dir, "textures"), "dir");
      const r = call("optimizer_fix", { project: p.dir, fix: "textures" });
      assert.ok(r.files_changed.length > 0);
      assert.equal(call("optimizer_undo", { project: p.dir }).undone, r.journal);
    } finally {
      p.cleanup();
    }
  } finally {
    d.cleanup();
    rmSync(ext, { recursive: true, force: true });
  }
});

// ---- 13: what the MCP server sends ----------------------------------------------------------------------------------

test("every tool description stays under 1000 characters", () => {
  for (const t of TOOLS) assert.ok(t.description.length <= 1000, `${t.name}: ${t.description.length}`);
  for (const t of TOOLS) for (const [k, v] of Object.entries(t.inputSchema.properties ?? {})) assert.ok(typeof v.description === "string" && v.description.length <= 1000, `${t.name}.${k}`);
});

test("a large answer is sent once: a shortened text block next to structuredContent, the whole text for older protocol versions", async () => {
  const d = demo();
  try {
    const args = { project: d.dir, cells: true, limit: 5000 };
    const modern = await tool("optimizer_costmap", args, { protocolVersion: "2025-06-18" });
    const full = JSON.stringify(modern.result.structuredContent, null, 1);
    assert.ok(full.length > TEXT_LIMIT * 2, "the answer is a large one");
    assert.ok(text(modern).length <= TEXT_LIMIT + 200, `text is ${text(modern).length}`);
    assert.match(text(modern), /^Shortened: long lists are cut here; the complete result is in structuredContent\.\n\{/);
    assert.equal(JSON.parse(text(modern).slice(text(modern).indexOf("\n") + 1)).scene, "world/world.tscn");
    assert.equal(modern.result.structuredContent.cells.length, modern.result.structuredContent.cells_total);
    for (const session of [{ protocolVersion: "2025-03-26" }, { protocolVersion: "2024-11-05" }, {}]) {
      const old = await tool("optimizer_costmap", args, session);
      assert.equal(text(old), JSON.stringify(old.result.structuredContent, null, 1), JSON.stringify(session));
    }
    // A small answer is the same text on every version.
    const small = await tool("optimizer_explain", { topic: "streaming" }, { protocolVersion: "2025-06-18" });
    assert.equal(text(small), JSON.stringify(small.result.structuredContent, null, 1));
    assert.equal(resultText({ list: Array.from({ length: 5000 }, (_, i) => ({ i, name: `item ${i}` })) }, { protocolVersion: "2025-06-18" }).includes("4980 more (5000 in all)"), true);
  } finally {
    d.cleanup();
  }
});

test("costmap cells come a page at a time, with totals", () => {
  const d = demo();
  try {
    const none = call("optimizer_costmap", { project: d.dir });
    assert.equal(none.cells, undefined);
    assert.equal(none.cells_total, undefined);
    const all = call("optimizer_costmap", { project: d.dir, cells: true, limit: 5000 });
    const total = all.cells_total;
    assert.ok(total > 12);
    assert.equal(all.cells.length, total);
    assert.equal(all.cells_next_offset, undefined);
    const first = call("optimizer_costmap", { project: d.dir, cells: true, limit: 5 });
    assert.deepEqual([first.cells.length, first.cells_total, first.cells_offset, first.cells_returned, first.cells_next_offset], [5, total, 0, 5, 5]);
    const second = call("optimizer_costmap", { project: d.dir, cells: true, limit: 5, offset: first.cells_next_offset });
    assert.deepEqual(second.cells, all.cells.slice(5, 10));
    const past = call("optimizer_costmap", { project: d.dir, cells: true, offset: total + 10 });
    assert.deepEqual([past.cells, past.cells_total], [[], total]);
    assert.equal(call("optimizer_costmap", { project: d.dir, cells: true }).cells.length, Math.min(500, total));
  } finally {
    d.cleanup();
  }
});

// ---- 14: lambdas in per-frame code ----------------------------------------------------------------------------------

test("a lambda that is only stored or connected in _process is not per-frame work; one that is called there is", () => {
  const ids = (body) => {
    const p = project({ "a.gd": gd("extends Node", "var items := []", "func _process(_delta: float) -> void:", ...body.map((l) => `\t${l}`)) });
    try {
      return new Map(analyzeScripts(new Project(p.dir)).findings.map((f) => [f.id, f.evidence.map((e) => e.line)]));
    } finally {
      p.cleanup();
    }
  };
  // Stored, never called.
  assert.equal(ids(['var cb := func(): return load("res://lambda.tscn")', "my_obj.load(t)"]).has("script/load-in-frame"), false);
  assert.equal(ids(["var cb = func():", '\tvar n = get_node("../Player")', '\treturn load("res://x.tscn")', "keep(cb)"]).size, 0);
  assert.equal(ids(["_cb = func(): return get_node(\"../Player\")"]).has("script/lookup-every-frame"), false);
  // Connected: it runs when the signal fires.
  assert.equal(ids(['button.pressed.connect(func(): load("res://x.tscn"))']).has("script/load-in-frame"), false);
  assert.equal(ids(['button.connect("pressed", func():', '\tload("res://x.tscn"))']).has("script/load-in-frame"), false);
  // Called in the frame: its body is the frame's work.
  assert.deepEqual(ids(['var cb := func(): return load("res://lambda.tscn")', "cb.call()"]).get("script/load-in-frame"), [4]);
  assert.deepEqual(ids(["var cb = func():", '\treturn load("res://x.tscn")', "var r = cb.call()"]).get("script/load-in-frame"), [5]);
  // Handed to a call that runs it at once.
  assert.deepEqual(ids(['var scenes = items.map(func(p): return load(p))']).get("script/load-in-frame"), [4]);
  // Code after a stored lambda's block is the frame's again.
  assert.deepEqual(ids(["var cb = func():", '\treturn load("res://x.tscn")', 'var s = load("res://y.tscn")']).get("script/load-in-frame"), [6]);
});

// ---- 15: partition with a node that is not there ---------------------------------------------------------------------

test("partition with a node path that is not in the scene says so", async () => {
  const d = demo();
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    const before = snapshot(d.dir);
    assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "partition", nodes: ["Nope"] }), /^Error: node not found: Nope \(in world\/world\.tscn\)\. Pass node paths from the scene root, such as /);
    assert.throws(() => call("optimizer_fix", { project: d.dir, fix: "partition", nodes: ["Forest", "Nope", "Nada"], dry_run: true }), /node not found: Nope, Nada/);
    const r = await cli(["fix", "partition", d.dir, "--nodes", "Nope"]);
    assert.equal(r.code, 2);
    assert.doesNotMatch(r.err, /or more children/);
    assert.deepEqual(snapshot(d.dir), before);
    assert.ok(call("optimizer_fix", { project: d.dir, fix: "partition", nodes: ["Forest"], dry_run: true }).result.partitioned >= 1);
  } finally {
    d.cleanup();
  }
});

// ---- the server while a call runs --------------------------------------------------------------------------------------

/** A connection to serve(): send(message) writes a line, and lines() are the answers so far. */
function connect() {
  const input = new PassThrough();
  const output = new PassThrough();
  const got = [];
  let buffer = "";
  const waiting = [];
  output.on("data", (c) => {
    buffer += String(c);
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      got.push(JSON.parse(buffer.slice(0, nl)));
      buffer = buffer.slice(nl + 1);
      for (const w of waiting.splice(0)) w();
    }
  });
  const done = serve(input, output);
  return {
    got,
    send: (m) => input.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"),
    answer: async (id) => {
      for (;;) {
        const m = got.find((x) => x.id === id);
        if (m) return m;
        await new Promise((r) => waiting.push(r));
      }
    },
    close: () => (input.end(), done),
  };
}

function slowTool(name, ms) {
  const state = { started: 0, finished: 0 };
  toolByName.set(name, {
    name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async handler() {
      state.started++;
      await new Promise((r) => setTimeout(r, ms));
      state.finished++;
      return { ok: true };
    },
  });
  return { state, remove: () => toolByName.delete(name) };
}

test("a tool call that takes long does not hold up ping or other requests", async () => {
  const slow = slowTool("optimizer_test_slow", 300);
  const c = connect();
  try {
    c.send({ id: 1, method: "tools/call", params: { name: "optimizer_test_slow", arguments: {} } });
    c.send({ id: 2, method: "ping" });
    c.send({ id: 3, method: "tools/call", params: { name: "optimizer_explain", arguments: { topic: "streaming" } } });
    await c.answer(2);
    await c.answer(3);
    assert.equal(slow.state.started, 1);
    assert.equal(slow.state.finished, 0, "ping and the other call were answered while the slow call ran");
    assert.deepEqual(c.got.map((m) => m.id), [2, 3]);
    assert.deepEqual((await c.answer(1)).result.structuredContent, { ok: true });
  } finally {
    await c.close();
    slow.remove();
  }
});

test("notifications/cancelled drops the answer of the call it names, and only that one", async () => {
  const slow = slowTool("optimizer_test_slow", 150);
  const c = connect();
  try {
    c.send({ id: "a", method: "tools/call", params: { name: "optimizer_test_slow", arguments: {} } });
    c.send({ id: "b", method: "tools/call", params: { name: "optimizer_test_slow", arguments: {} } });
    c.send({ method: "notifications/cancelled", params: { requestId: "a", reason: "the user stopped it" } });
    c.send({ method: "notifications/cancelled", params: { requestId: "never-sent" } });
    await c.answer("b");
    c.send({ id: "c", method: "ping" });
    await c.answer("c");
    await c.close();
    assert.equal(slow.state.finished, 2, "the cancelled call ran to its end; only its answer is dropped");
    assert.deepEqual(c.got.map((m) => m.id), ["b", "c"]);
    // A cancellation that arrives after the answer changes nothing, and the id can be used again.
    const session = {};
    assert.equal((await handle({ jsonrpc: "2.0", id: 7, method: "ping" }, session)).id, 7);
    await handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }, session);
    assert.ok((await handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "optimizer_explain", arguments: { topic: "streaming" } } }, session)).result);
    assert.equal(session.running.size, 0);
  } finally {
    slow.remove();
  }
});

test("a failed tool call is a result with isError and a stable code", async () => {
  const code = (r) => [r.result.isError, r.result.structuredContent.error.code];
  assert.deepEqual(code(await tool("optimizer_audit", { project: "/nonexistent/place" })), [true, "no_project"]);
  assert.deepEqual(code(await tool("optimizer_audit", { cell_size: "8" })), [true, "invalid_input"]);
  assert.deepEqual(code(await tool("optimizer_fix", {})), [true, "invalid_input"]);
  assert.deepEqual(code(await tool("optimizer_fix", "x")), [true, "invalid_input"]);
  const d = demo();
  try {
    const failed = await tool("optimizer_fix", { project: d.dir, fix: "partition" }); // the runtime kit is not installed
    assert.deepEqual(code(failed), [true, "failed"]);
    assert.equal(failed.result.structuredContent.error.hint, "Nothing was written.");
    assert.match(failed.result.structuredContent.error.message, /runtime kit is not installed/);
    assert.equal(text(failed), `${failed.result.structuredContent.error.message}\nNothing was written.`);
  } finally {
    d.cleanup();
  }
  toolByName.set("optimizer_test_bug", { name: "optimizer_test_bug", inputSchema: { type: "object", properties: {} }, handler: () => null.x });
  try {
    const bug = await tool("optimizer_test_bug", {});
    assert.deepEqual(code(bug), [true, "internal_error"]);
    assert.match(text(bug), /^Internal error: TypeError/);
  } finally {
    toolByName.delete("optimizer_test_bug");
  }
  // An unknown tool stays a protocol error.
  assert.equal((await tool("optimizer_nope", {})).error.code, -32602);
});

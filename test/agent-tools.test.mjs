// optimizer_doctor, optimizer_plan, the HTML report, and the size and CI prompts and resources of the MCP server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { encodePng } from "../src/png.mjs";
import { call, demo, snapshot } from "./helpers.mjs";
import { mini, fakeRun, cli, put, png } from "./agent-fixtures.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { doctor, nodeCheck } from "../src/tools/doctor.mjs";
import { planMarkdown } from "../src/tools/plan.mjs";
import { esc, costMapSvg, sparklineSvg, buildHtmlReport, EMBED_FILE } from "../src/html.mjs";
import { history, benchRuns } from "../src/tools/history.mjs";
import { PROMPTS, RESOURCES, SIZE_EXAMPLE, getPrompt, readResource } from "../src/mcp-extras.mjs";
import { toolByName } from "../src/tools.mjs";
import { BUDGETS, checkConfig } from "../src/config.mjs";

const refused = async (fn, re) => assert.rejects(async () => fn(), (e) => e instanceof OptimizerError && re.test(`${e.message} ${e.hint ?? ""}`));
const NO_GODOT = { godot: "/nonexistent/godot-binary", probe_godot: false };
const byId = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c]));

// ---- doctor -----------------------------------------------------------------------------------------------------

test("doctor: every check is ok, warn or fail, the ones that are not ok name a fix, and there is no next", async () => {
  const t = mini();
  try {
    const r = await doctor({ project: t.dir, ...NO_GODOT }, { env: {}, platform: "linux" });
    assert.deepEqual(r.checks.map((c) => c.id), ["node", "godot", "display", "kit", "gitignore", "imported", "export_presets", "writable", "journal"]);
    for (const c of r.checks) {
      assert.ok(["ok", "warn", "fail"].includes(c.status), c.id);
      assert.equal(typeof c.fix === "string" && c.fix.length > 0, c.status !== "ok", `${c.id}: a fix exactly when it is not ok`);
    }
    assert.ok(!("next" in r), "where the project stands is optimizer_status");
    const c = byId(r);
    assert.equal(c.node.status, "ok");
    assert.equal(c.godot.status, "warn");
    assert.match(c.godot.fix, /GODOT/);
    assert.equal(c.display.status, "warn", "no display and no xvfb-run");
    assert.equal(c.gitignore.status, "warn");
    assert.equal(c.imported.status, "warn");
    assert.equal(c.export_presets.status, "warn");
    assert.equal(c.writable.status, "ok");
    assert.equal(c.journal.status, "ok");
    assert.equal(r.ok, true, "warnings do not fail the pre-flight");
    assert.deepEqual(r.summary, { ok: 4, warn: 5, fail: 0 });
  } finally {
    t.cleanup();
  }
});

test("doctor: a prepared project is ok where a bare one warned", async () => {
  const t = mini({
    ".gitignore": ".gameoptimizer/\n",
    ".godot/imported/x.ctex": "x",
    "export_presets.cfg": '[preset.0]\n\nname="Linux"\nplatform="Linux"\nexport_filter="all_resources"\n\n[preset.0.options]\n',
  });
  try {
    fakeRun(t.dir, "baseline", { adapter: "NVIDIA GeForce RTX 3060" });
    const c = byId(await doctor({ project: t.dir, ...NO_GODOT }, { env: {}, platform: "linux" }));
    assert.equal(c.gitignore.status, "ok");
    assert.equal(c.imported.status, "ok");
    assert.equal(c.export_presets.status, "ok");
    assert.match(c.export_presets.detail, /Linux/);
    assert.equal(c.display.status, "ok");
    assert.match(c.display.detail, /RTX 3060/);
    // A software renderer in the last run is said, not hidden.
    fakeRun(t.dir, "after", { adapter: "llvmpipe (LLVM 15.0.7, 256 bits)" });
    const soft = byId(await doctor({ project: t.dir, ...NO_GODOT }, { env: {}, platform: "linux" })).display;
    assert.equal(soft.status, "warn");
    assert.match(soft.detail, /software renderer/);
  } finally {
    t.cleanup();
  }
});

test("doctor: an old Node fails, a stale journal folder warns, and a fail makes the command exit 1", async () => {
  assert.equal(nodeCheck("18.19.0").status, "fail");
  assert.match(nodeCheck("18.19.0").fix, /Node 20/);
  assert.equal(nodeCheck("20.0.0").status, "ok");
  assert.equal(nodeCheck("22.4.1").status, "ok");
  const t = mini();
  try {
    mkdirSync(join(t.dir, ".gameoptimizer", "journal", "0007-broken"), { recursive: true });
    const j = byId(await doctor({ project: t.dir, ...NO_GODOT })).journal;
    assert.equal(j.status, "warn");
    assert.match(j.detail, /0007-broken/);
    const tool = toolByName.get("optimizer_doctor");
    assert.equal(tool.exitCode({ ok: false }), 1);
    assert.equal(tool.exitCode({ ok: true }), 0);
    const before = snapshot(t.dir);
    const run = await cli(["doctor", t.dir, "--godot", NO_GODOT.godot, "--no-probe-godot"]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /doctor: \d+ warnings?, \d+ ok/);
    assert.match(run.out, /fix: /);
    assert.deepEqual(snapshot(t.dir), before, "doctor changes nothing");
  } finally {
    t.cleanup();
  }
});

test("doctor: an unknown input or a folder without a project is refused", async () => {
  const t = mini();
  try {
    await refused(() => doctor({ project: t.dir, fix: true }), /no input "fix".*Inputs: project, godot, probe_godot/);
    rmSync(join(t.dir, "project.godot"));
    await assert.rejects(async () => doctor({ project: t.dir, ...NO_GODOT }), OptimizerError);
  } finally {
    t.cleanup();
  }
});

// ---- plan -------------------------------------------------------------------------------------------------------

test("plan: a baseline first, every fix as its call followed by a measure step, and a final audit", () => {
  const d = demo({ trees: 60, rocks: 30, houses: 6, lamps: 4, fences: 12, extent: 300, textureSize: 64 });
  try {
    const before = snapshot(d.dir);
    const r = call("optimizer_plan", { project: d.dir });
    assert.ok(r.tasks.length >= 4);
    assert.deepEqual(r.tasks.map((t) => t.n), r.tasks.map((_, i) => i + 1));
    assert.equal(r.tasks[0].kind, "measure");
    assert.deepEqual(r.tasks[0].calls[0], { tool: "optimizer_bench", args: { project: r.project, label: "baseline" } });
    const fixSchema = toolByName.get("optimizer_fix").inputSchema;
    const labels = new Set(["baseline"]);
    r.tasks.forEach((t, i) => {
      if (t.kind !== "fix") return;
      assert.equal(t.call.tool, "optimizer_fix");
      assert.ok(fixSchema.properties.fix.enum.includes(t.call.args.fix), t.call.args.fix);
      for (const k of Object.keys(t.call.args)) assert.ok(k in fixSchema.properties, `optimizer_fix has the input ${k}`);
      assert.ok(t.expected && t.risk_note && t.risk, `${t.call.args.fix} says what to expect and its risk`);
      const m = r.tasks[i + 1];
      assert.equal(m.kind, "measure", "a measure step follows every fix");
      assert.deepEqual(m.calls.map((c) => c.tool), ["optimizer_bench", "optimizer_compare"]);
      assert.equal(m.calls[1].args.run, m.calls[0].args.label);
      assert.ok(!labels.has(m.calls[0].args.label), "each run has its own label");
      labels.add(m.calls[0].args.label);
      if (["textures", "audio", "lods", "install"].includes(t.call.args.fix)) assert.equal(m.calls[0].args.reimport, true);
      if (["instancing", "partition", "origin"].includes(t.call.args.fix)) assert.equal(r.tasks[i - 1].kind, "commit", "structural fixes commit first");
    });
    assert.equal(r.tasks[r.tasks.length - 1].kind, "verify");
    assert.ok(!("markdown" in r));
    assert.deepEqual(snapshot(d.dir), before, "the plan changes nothing");
    // With a baseline measured, the plan does not ask for one again, and a taken label is not reused.
    fakeRun(d.dir, "baseline");
    fakeRun(d.dir, "after-install");
    const again = call("optimizer_plan", { project: d.dir });
    assert.notEqual(again.tasks[0].kind, "measure");
    assert.ok(!again.tasks.some((t) => t.calls?.[0]?.args.label === "after-install"));
  } finally {
    d.cleanup();
  }
});

test("plan: markdown has a checkbox per step, no local path, and escapes what the project names", async () => {
  const d = demo({ trees: 60, rocks: 30, houses: 6, lamps: 4, fences: 12, extent: 300, textureSize: 64 });
  try {
    const r = call("optimizer_plan", { project: d.dir, format: "markdown" });
    const boxes = r.markdown.split("\n").filter((l) => l.startsWith("- [ ] **"));
    assert.equal(boxes.length, r.tasks.length);
    assert.ok(!r.markdown.includes(d.dir), "a pull request body must not carry the local folder");
    assert.match(r.markdown, /Call: `optimizer_fix \{"fix":"/);
    const run = await cli(["plan", d.dir, "--format", "markdown"]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /^## Optimization plan/);
    assert.throws(() => call("optimizer_plan", { project: d.dir, format: "html" }), /must be one of tasks, markdown/);
    assert.throws(() => call("optimizer_plan", { project: d.dir, limit: 3 }), /no input "limit"/);
  } finally {
    d.cleanup();
  }
  const md = planMarkdown({ target: "desktop", score: 50, findings: { high: 1, medium: 0, low: 0 }, tasks: [{ n: 1, kind: "fix", title: "Fix `x` in a|b\n<img src=x> [l](javascript:1)", call: { tool: "optimizer_fix", args: { project: "/secret", fix: "textures", scene: "a`b" } }, expected: "less *memory*", risk: "safe", risk_note: "none" }] });
  const line = md.split("\n").find((l) => l.startsWith("- [ ]"));
  assert.ok(!/(^|[^\\])<img/.test(line) && line.includes("\\<img") && line.includes("\\[l\\]") && line.includes("a\\|b"), line);
  assert.ok(!md.includes("/secret"));
  assert.ok(md.includes(`"scene":"a'b"`), "a backtick cannot end the code span");
  assert.match(planMarkdown({ target: "desktop", score: 100, findings: { high: 0, medium: 0, low: 0 }, tasks: [] }), /Nothing to do/);
});

// ---- HTML report ------------------------------------------------------------------------------------------------

const HOSTILE = '<script>alert(1)</script>"\'&';

test("esc, costMapSvg and sparklineSvg", () => {
  assert.equal(esc(`<a href="x" onclick='y'>&`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;");
  assert.equal(esc(null), "");
  assert.equal(costMapSvg(null), "");
  assert.equal(costMapSvg({ cells: [], columns: 0, rows: 0 }), "");
  const svg = costMapSvg({ columns: 2, rows: 2, cellSize: 50, cells: [{ x: 0, z: 0, load: 10 }, { x: 1, z: 1, load: 40 }, { x: 1, z: 0, load: 0 }] }, { title: HOSTILE });
  assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"));
  assert.equal((svg.match(/<rect x=/g) ?? []).length, 2, "one square per cell with load");
  assert.ok(!svg.includes("<script>") && svg.includes("&lt;script&gt;"));
  // A large map is merged down, not written as 250000 squares.
  const cells = [];
  for (let x = 0; x < 500; x += 7) for (let z = 0; z < 500; z += 7) cells.push({ x, z, load: 1 + x });
  assert.ok((costMapSvg({ columns: 500, rows: 500, cellSize: 10, cells }).match(/<rect x=/g) ?? []).length <= 160 * 160);
  assert.equal(sparklineSvg([{ label: "a", value: 1 }]), "", "one point is no line");
  const s = sparklineSvg([{ label: HOSTILE, value: 10 }, { label: "b", value: 12 }, { label: "c", value: 12 }], { label: "frame_ms p50" });
  assert.match(s, /<polyline points="[\d., ]+"\/>/);
  assert.equal((s.match(/<circle/g) ?? []).length, 3);
  assert.ok(!s.includes("<script>"));
  assert.ok(!/NaN/.test(sparklineSvg([{ label: "a", value: 5 }, { label: "b", value: 5 }])), "a flat line has no division by zero");
});

/** The page with everything inert (style, script, data URIs) taken out: what is left must load nothing. */
function strip(html) {
  return html.replace(/<style>[\s\S]*?<\/style\s*>/i, "").replace(/<script>[\s\S]*?<\/script\s*>/i, "").replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, "DATA");
}

test("report html: self-contained, every project string escaped, screenshots embedded up to the cap", async () => {
  // Windows has no < > in file names: the node name and the project name carry the markup there.
  const WIN = process.platform === "win32";
  const hostileScene = WIN ? "lvl &'x'.tscn" : "lvl <b>&'x'.tscn";
  const hostileScript = WIN ? "bad &i.gd" : "bad <i>.gd";
  const label = WIN ? "after &b" : "after <b>";
  const t = mini({
    "project.godot": `config_version=5\n\n[application]\n\nconfig/name="${HOSTILE.replace(/[\\"]/g, "\\$&")}"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.4", "Forward Plus")\n`,
    [hostileScene]: '[gd_scene format=3]\n\n[node name="<img src=x onerror=alert(2)>" type="Node3D"]\n',
    [hostileScript]: 'extends Node\n\nfunc _process(delta):\n\tvar r = load("res://thing.tres")\n',
  });
  try {
    const small = png(8);
    // Noise does not compress: a PNG over the cap for one embedded file.
    const big = encodePng(512, 512, randomBytes(512 * 512 * 4));
    assert.ok(big.length > EMBED_FILE && small.length < EMBED_FILE);
    const stations = [
      { index: 0, shot: "station_0.png", frame_ms: { p50: 9 }, draw_calls: 800 },
      { index: 1, shot: "station_1.png", frame_ms: { p50: 11 }, draw_calls: 900 },
      { index: 2, shot: "../../../project.godot", frame_ms: { p50: 11 }, draw_calls: 900 },
    ];
    fakeRun(t.dir, "baseline", { p50: 10, git: { commit: "a".repeat(40), branch: "main", detached: false } });
    fakeRun(t.dir, "mid", { p50: 11, adapter: `GPU ${HOSTILE}` });
    fakeRun(t.dir, "mid2", { p50: 11 });
    fakeRun(t.dir, label, { p50: 14, stations, git: { commit: "b".repeat(40), branch: "x", detached: false } });
    put(join(t.dir, ".gameoptimizer", "bench", label), { "station_0.png": small, "station_1.png": big });
    const r = call("optimizer_report", { project: t.dir, format: "html" });
    assert.ok(!("file" in r) && !("markdown" in r));
    const html = r.html;
    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; /);
    assert.match(html, /prefers-color-scheme:dark/);
    // Nothing a browser would fetch: no absolute URL in any attribute, no link or import, one inline script.
    const body = strip(html);
    assert.ok(!/(?:src|href|action|xlink:href)\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(body), "no URL with a scheme");
    assert.ok(!/<link|<iframe|<object|<embed|@import|url\(/i.test(html));
    assert.equal((html.match(/<script/g) ?? []).length, 1);
    assert.equal((html.match(/<style/g) ?? []).length, 1);
    // The hostile names are there as text, never as markup.
    assert.ok(!/<script>alert|<img src=x|after <b>|bad <i>|lvl <b>/.test(html), "no markup from the project");
    assert.ok(!/\son\w+\s*=/i.test(body.replace(/&[^;]+;/g, "")) || !/<[^>]*\son\w+\s*=/i.test(body), "no event handler attribute");
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;"), "the project name, escaped");
    assert.ok(html.includes(WIN ? "after &amp;b" : "after &lt;b&gt;"), "the run label, escaped");
    assert.ok(html.includes(WIN ? "bad &amp;i.gd" : "bad &lt;i&gt;.gd"), "the script path, escaped");
    assert.ok(html.includes(`<code>${"a".repeat(10)}</code>`), "the commit of a run");
    // Screenshots: the small one embedded, the large one linked relatively, the one outside its folder left out.
    assert.equal((html.match(/src="data:image\/png;base64,/g) ?? []).length, 1);
    assert.ok(html.includes(`src="${small.toString("base64").length ? "data:image/png;base64," + small.toString("base64") : ""}"`));
    assert.ok(html.includes(`src="bench/${WIN ? "after%20%26b" : "after%20%3Cb%3E"}/station_1.png"`), "over the cap: a relative link, percent-encoded");
    assert.match(html, /linked: over the embed size cap/);
    assert.ok(!html.includes("project.godot\""), "a shot name that leaves the run folder is not used");
    // A sortable findings table and a sparkline of the runs.
    assert.match(html, /<th data-sort>severity<\/th>/);
    assert.match(html, /<svg class="spark"/);
    assert.match(html, /<h2>Latest run against the baseline<\/h2>/);
    // With write it is saved under .gameoptimizer, next to the Markdown report.
    const w = call("optimizer_report", { project: t.dir, format: "html", write: true });
    assert.equal(w.file, join(new Project(t.dir).root, ".gameoptimizer", "report.html"));
    assert.equal(readFileSync(w.file, "utf8"), w.html);
    const md = call("optimizer_report", { project: t.dir });
    assert.ok(typeof md.markdown === "string" && !("html" in md), "Markdown stays the default");
    assert.throws(() => call("optimizer_report", { project: t.dir, format: "pdf" }), /must be one of markdown, html/);
    const run = await cli(["report", t.dir, "--format", "html"]);
    assert.equal(run.code, 0, run.err);
    assert.ok(run.out.startsWith("<!DOCTYPE html>"));
  } finally {
    t.cleanup();
  }
});

test("report html: a latest run without frame data leaves a note, and a screenshot that is a link or no PNG is not embedded", async () => {
  const t = mini();
  const outside = mkdtempSync(join(tmpdir(), "go-secret-"));
  try {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "SECRET_TOKEN=abc123\n");
    const stations = [
      { index: 0, shot: "shot_0.png", frame_ms: { p50: 10 }, draw_calls: 5 },
      { index: 1, shot: "shot_1.png", frame_ms: { p50: 10 }, draw_calls: 5 },
      { index: 2, shot: "shot_2.png", frame_ms: { p50: 10 }, draw_calls: 5 },
    ];
    fakeRun(t.dir, "baseline", { p50: 10, stations });
    const shots = join(t.dir, ".gameoptimizer", "bench", "baseline");
    put(shots, { "shot_1.png": Buffer.from("SECRET_TOKEN=abc123 not a png"), "shot_2.png": png(8) });
    let linked = true;
    try { symlinkSync(secret, join(shots, "shot_0.png")); } catch { linked = false; }
    fakeRun(t.dir, "after", { p50: 0, p99: 0, extra: { frames: 0 } });
    const run = await cli(["report", t.dir, "--no-audit", "--format", "html"]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /Not compared: /);
    const embedded = [...run.out.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)].map((m) => Buffer.from(m[1], "base64").toString("latin1"));
    assert.equal(embedded.length, 1, "only the real PNG");
    assert.ok(!embedded.some((x) => x.includes("SECRET_TOKEN")));
    if (linked) assert.ok(!run.out.includes("shot_0.png"), "a link is left out");
  } finally {
    t.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("report html: the cost map of a world is an inline SVG heat map; without runs the page still stands", () => {
  const d = demo({ trees: 60, rocks: 30, houses: 6, lamps: 4, fences: 12, extent: 300, textureSize: 64 });
  try {
    const project = new Project(d.dir);
    const html = buildHtmlReport(project, { h: history(project), runs: benchRuns(project) });
    assert.match(html, /<h2>Cost map<\/h2>/);
    assert.match(html, /<svg class="map"[^>]*>.*<rect x="\d+" y="\d+" width="\d+" height="\d+" fill="hsl\(/s);
    assert.match(html, /No benchmark runs yet/);
    assert.ok(!html.includes("<h2>Trend</h2>"));
    assert.ok(!/https?:\/\//.test(strip(html).replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "")), "no URL but the SVG namespace");
    const bare = buildHtmlReport(project, { withAudit: false, h: history(project), runs: benchRuns(project) });
    assert.ok(!bare.includes("<h2>Audit</h2>") && bare.includes("<h2>Benchmarks</h2>"));
  } finally {
    d.cleanup();
  }
});

test("doctor: a fix command quotes the project path so a shell runs no $(...) or backticks from it", { skip: process.platform === "win32" }, async () => {
  const parent = mkdtempSync(join(tmpdir(), "go-doctor-"));
  try {
    const dir = join(parent, "inj$(touch PWNED)`touch PWNED2`'q");
    const m = mini();
    put(dir, { "project.godot": readFileSync(join(m.dir, "project.godot")) });
    m.cleanup();
    const r = await doctor({ project: dir, ...NO_GODOT }, { env: {}, platform: "linux" });
    const fix = byId(r).gitignore.fix;
    assert.match(fix, /^echo /);
    execFileSync("sh", ["-c", fix], { cwd: parent });
    assert.ok(!existsSync(join(parent, "PWNED")) && !existsSync(join(parent, "PWNED2")), "nothing ran from the path");
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), ".gameoptimizer/\n", "the fix wrote where it said");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// ---- MCP prompts and resources ----------------------------------------------------------------------------------

test("size-diet and ci-setup: the prompts name real tools, inputs and budgets", () => {
  const names = PROMPTS.map((p) => p.name);
  assert.ok(names.includes("size-diet") && names.includes("ci-setup"));
  const check = toolByName.get("optimizer_check").inputSchema.properties;
  for (const k of Object.keys(SIZE_EXAMPLE)) {
    assert.ok(k in BUDGETS, `budget ${k}`);
    assert.ok(k in check.budgets.properties, `optimizer_check takes ${k}`);
  }
  assert.deepEqual(checkConfig({ budgets: SIZE_EXAMPLE }, "gameoptimizer.json").budgets, SIZE_EXAMPLE, "the example is a valid gameoptimizer.json");
  const textOf = (r) => r.messages[0].content.text;
  const diet = textOf(getPrompt("size-diet", { project: "my game", preset: "Web" }));
  assert.match(diet, /optimizer_size \{"project": "my game", "preset": "Web"\}/);
  assert.match(diet, /optimizer_unused/);
  assert.ok(!textOf(getPrompt("size-diet", { project: "game" })).includes('"preset"'), "an optional argument reaches the calls only when given");
  const ci = textOf(getPrompt("ci-setup", { project: "my game" }));
  for (const flag of ["--annotations", "--summary github", "--junit", "--sarif", "--new-only", "--require-measured"]) {
    assert.ok(ci.includes(flag), flag);
    const key = flag.slice(2).split(" ")[0].replace(/-/g, "_");
    assert.ok(key in check, `optimizer_check has the input ${key}`);
  }
  assert.match(ci, /optimizer_doctor \{"project": "my game"\}/);
  assert.match(ci, /godotwright-gameoptimizer check (['"])my game\1 --new-only/, "the command line quotes a path with a space");
});

test("the size and trend resources read the current project and say so when there is none", () => {
  const uris = RESOURCES.map((r) => r.uri);
  assert.ok(uris.includes("gameoptimizer://project/size") && uris.includes("gameoptimizer://project/trend"));
  const t = mini({ "art/a.png": png(16) });
  const before = process.env.GAMEOPTIMIZER_PROJECT;
  try {
    fakeRun(t.dir, "baseline", { p50: 10 });
    fakeRun(t.dir, "after", { p50: 13 });
    process.env.GAMEOPTIMIZER_PROJECT = t.dir;
    const size = readResource("gameoptimizer://project/size");
    assert.equal(size.mimeType, "text/markdown");
    assert.match(size.text, /By type:/);
    assert.match(size.text, /art/);
    const tr = readResource("gameoptimizer://project/trend").text;
    assert.match(tr, /Trend over 2 runs/);
    assert.match(tr, /frame_ms p50\s+10 -> 13/);
    // No project there: the resource answers with the reason instead of failing the read.
    process.env.GAMEOPTIMIZER_PROJECT = join(t.dir, "..", "go-agent-no-such-folder");
    const none = readResource("gameoptimizer://project/size").text;
    assert.ok(none.length > 0 && !/By type:/.test(none));
  } finally {
    if (before === undefined) delete process.env.GAMEOPTIMIZER_PROJECT;
    else process.env.GAMEOPTIMIZER_PROJECT = before;
    t.cleanup();
  }
});

test("the new tools: descriptions within 1000 characters, strict schemas, read-only, a command each", () => {
  for (const name of ["optimizer_size", "optimizer_doctor", "optimizer_plan"]) {
    const tool = toolByName.get(name);
    assert.ok(tool, name);
    assert.ok(tool.description.length <= 1000, `${name}: ${tool.description.length} characters`);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.ok(tool.cli.command);
    for (const [k, p] of Object.entries(tool.inputSchema.properties)) assert.ok(p.description?.length > 10, `${name}.${k} is described`);
  }
  for (const name of ["optimizer_check", "optimizer_history", "optimizer_report"]) assert.ok(toolByName.get(name).description.length <= 1000, name);
});

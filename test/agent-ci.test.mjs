// The CI outputs of optimizer_check (JUnit XML, GitHub annotations, a Markdown summary), the run trend and the
// regression budget, the git commit of a run, and the game's custom monitors in bench reports, compare and budgets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "./helpers.mjs";
import { mini, fakeRun, cli, put } from "./agent-fixtures.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { xmlEscape, junitXml, annotations, ghData, ghProperty, mdCell, summaryMarkdown, ciOutputs, ANNOTATION_CAP } from "../src/ci.mjs";
import { gitCommit, trend, regression, setupKey, customMonitors, median } from "../src/trend.mjs";
import { checkConfig, checkCustom, CONFIG_KEYS } from "../src/config.mjs";
import { compare } from "../src/bench.mjs";
import { benchRuns } from "../src/tools/history.mjs";
import { toolByName } from "../src/tools.mjs";

const refused = (fn, re) => assert.throws(fn, (e) => e instanceof OptimizerError && re.test(`${e.message} ${e.hint ?? ""}`));
// A script with a high finding (load() every frame) whose file name needs escaping everywhere.
const NASTY = 'a&b <x>,"q":1%.gd';
// On disk: Windows has no < > " : in file names, so the file there gets the characters it allows.
const WIN = process.platform === "win32";
const NASTY_FILE = WIN ? "a&b x,q%.gd" : NASTY;
const NASTY_ANNOTATED = WIN ? "a&b x%2Cq%25.gd" : 'a&b <x>%2C"q"%3A1%25.gd';
const SCRIPT = 'extends Node\n\nfunc _process(delta):\n\tvar r = load("res://thing.tres")\n';

/** A strict reader of the XML the JUnit writer makes: tags, attributes and text, entities decoded. */
function parseXml(xml) {
  const decode = (s) => s.replace(/&(lt|gt|quot|apos|amp|#(\d+));/g, (m, n, d) => (d ? String.fromCharCode(Number(d)) : { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[n]));
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  const root = { name: "#root", children: [], text: "" };
  const stack = [root];
  const re = /<(\/)?([\w-]+)((?:\s+[\w-]+="[^"<]*")*)\s*(\/)?>|([^<]+)/g;
  let at = xml.indexOf("\n") + 1;
  re.lastIndex = at;
  for (let m; (m = re.exec(xml)); at = re.lastIndex) {
    assert.equal(m.index, at, `unparsed text at ${at}: ${xml.slice(at, at + 40)}`);
    if (m[5] !== undefined) {
      assert.ok(!/&(?!(?:lt|gt|quot|apos|amp|#\d+);)/.test(m[5]), `a bare & in ${m[5]}`);
      stack[stack.length - 1].text += decode(m[5]);
    } else if (m[1]) assert.equal(stack.pop().name, m[2]);
    else {
      const node = { name: m[2], attrs: Object.fromEntries([...m[3].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], decode(a[2])])), children: [], text: "" };
      stack[stack.length - 1].children.push(node);
      if (!m[4]) stack.push(node);
    }
  }
  assert.equal(at, xml.length, "the whole document parses");
  assert.equal(stack.length, 1, "every tag is closed");
  return root.children[0];
}

test("xmlEscape, ghData, ghProperty and mdCell escape what their format reads", () => {
  assert.equal(xmlEscape(`a<b>&"c"'d'`), "a&lt;b&gt;&amp;&quot;c&quot;&apos;d&apos;");
  assert.equal(xmlEscape("bell\u0007 nul\u0000 esc\u001b ok\ttab\nline"), "bell nul esc ok\ttab\nline", "control characters XML cannot hold are dropped");
  assert.equal(xmlEscape("lone \ud800 pair 😀"), "lone  pair 😀");
  assert.equal(xmlEscape(null), "");
  assert.equal(ghData("50% done\r\nnext"), "50%25 done%0D%0Anext");
  assert.equal(ghProperty("a:b,c%d\n"), "a%3Ab%2Cc%25d%0A");
  // A message cannot start a second command, and a property cannot add one.
  assert.ok(!ghData("x\n::error::forged").includes("\n"));
  assert.ok(!/[,:]/.test(ghProperty("f.gd,line=1::x")));
  assert.equal(mdCell("a|b\nc`d`<img>*x*_y_[z]"), "a\\|b c\\`d\\`&lt;img&gt;\\*x\\*\\_y\\_\\[z\\]");
  assert.equal(mdCell(null), "-");
});

const RESULT = {
  passed: false,
  target: "desktop",
  score: 40,
  findings: { high: 1, medium: 1, low: 1, info: 1 },
  budgets: [
    { budget: "score_min", value: 40, limit: 80, passed: false },
    { budget: "high_max", value: 1, limit: 5, passed: true },
    { budget: "frame_ms_p99_max", value: null, limit: 20, skipped: true, reason: 'no report <"baseline">' },
    { budget: "size_mb_max", value: 12.5, limit: 10, passed: false, reason: "largest: a&b.png 9 MB" },
  ],
};
const FINDINGS = [
  { id: "script/load-in-frame", severity: "high", title: 'load() in <_process> & "more"', detail: "Line one.\nLine two: 100%.", evidence: [{ file: `res://scripts/${NASTY}`, line: 4 }] },
  { id: "script/load-in-frame", severity: "medium", title: "second place", evidence: [{ file: "other.gd", line: 9 }] },
  { id: "world/no-occluders", severity: "medium", title: "No occluders", scene: "world/level 1.tscn" },
  { id: "settings/uncapped-fps", severity: "low", title: "V-Sync off" },
  { id: "target/web-occluders-ignored", severity: "info", title: "Info only" },
];

test("junit: one test case per budget and per finding rule, well-formed with hostile names", () => {
  const xml = junitXml(RESULT, FINDINGS);
  const doc = parseXml(xml);
  assert.equal(doc.name, "testsuites");
  assert.deepEqual(doc.attrs, { name: "gameoptimizer", tests: "8", failures: "3", errors: "0" });
  const [budgets, findings] = doc.children;
  assert.deepEqual(budgets.attrs, { name: "budgets", tests: "4", failures: "2", errors: "0", skipped: "1" });
  assert.deepEqual(budgets.children.map((c) => [c.attrs.name, c.children[0]?.name ?? "pass"]), [["score_min", "failure"], ["high_max", "pass"], ["frame_ms_p99_max", "skipped"], ["size_mb_max", "failure"]]);
  assert.equal(budgets.children[2].children[0].attrs.message, 'no report <"baseline">');
  assert.equal(budgets.children[3].children[0].attrs.message, "size_mb_max: 12.5 (limit <= 10): largest: a&b.png 9 MB");
  // One case per rule: the rule with a high finding fails and lists both its places; the others pass.
  assert.deepEqual(findings.children.map((c) => [c.attrs.name, c.children[0].name]), [["script/load-in-frame", "failure"], ["world/no-occluders", "system-out"], ["settings/uncapped-fps", "system-out"], ["target/web-occluders-ignored", "system-out"]]);
  const fail = findings.children[0].children[0];
  assert.equal(fail.attrs.message, 'load() in <_process> & "more"');
  assert.equal(fail.text, `[high] load() in <_process> & "more" (scripts/${NASTY}:4)\n[medium] second place (other.gd:9)`);
  assert.equal(findings.children[1].children[0].text, "[medium] No occluders (world/level 1.tscn)");
  assert.equal(findings.attrs.failures, "1");
});

test("annotations: workflow commands with escaped properties, capped per level with a closing line", () => {
  const a = annotations(RESULT, FINDINGS, { prefix: "game" });
  assert.equal(a.lines[0], "::error title=Budget score_min::score_min is 40, the limit is >= 80");
  assert.equal(a.lines[1], "::error title=Budget size_mb_max::size_mb_max is 12.5, the limit is <= 10: largest: a&b.png 9 MB");
  assert.equal(a.lines[2], `::error file=game/scripts/a&b <x>%2C"q"%3A1%25.gd,line=4,title=script/load-in-frame::load() in <_process> & "more". Line one.%0ALine two: 100%25.`);
  assert.equal(a.lines[3], "::warning file=game/other.gd,line=9,title=script/load-in-frame::second place");
  assert.equal(a.lines[4], "::warning file=game/world/level 1.tscn,title=world/no-occluders::No occluders");
  assert.equal(a.lines[5], "::notice title=settings/uncapped-fps::V-Sync off");
  assert.equal(a.lines.length, 6, "info findings are left out");
  assert.deepEqual([a.shown, a.total], [6, 6]);
  for (const l of a.lines) assert.ok(!/[\r\n]/.test(l), "one command per line");
  // Over the cap: 10 per level, then a line that says how many are missing.
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `script/rule-${i}`, severity: i < 13 ? "high" : "medium", title: `t${i}`, evidence: [{ file: "a.gd", line: i + 1 }] }));
  const c = annotations({ budgets: [] }, many);
  assert.equal(c.lines.filter((l) => l.startsWith("::error ")).length, ANNOTATION_CAP);
  assert.equal(c.lines.filter((l) => l.startsWith("::warning ")).length, ANNOTATION_CAP);
  assert.deepEqual([c.shown, c.total], [20, 25]);
  assert.match(c.lines[c.lines.length - 1], /^::notice title=gameoptimizer::5 more annotations are not shown/);
  assert.equal(annotations({ budgets: [] }, FINDINGS).lines[0].startsWith("::error file=scripts/"), true, "no prefix: paths from the project root");
});

test("summary: a Markdown table of budgets and findings with escaped cells", () => {
  const md = summaryMarkdown({ ...RESULT, run: "after|fix" }, FINDINGS);
  assert.match(md, /^## Game Optimizer check: FAILED\n/);
  assert.ok(md.includes("run after\\|fix"));
  assert.ok(md.includes('| frame\\_ms\\_p99\\_max | - | &lt;= 20 | skipped: no report &lt;"baseline"&gt; |'));
  assert.ok(md.includes("| size\\_mb\\_max | 12.5 | &lt;= 10 | **FAIL**: largest: a&amp;b.png 9 MB |"));
  assert.ok(md.includes(`| high | script/load-in-frame | load() in &lt;\\_process&gt; &amp; "more" | scripts/a&amp;b &lt;x&gt;,"q":1%.gd:4 |`));
  assert.ok(!md.includes("Info only"), "info findings stay out of the table");
  for (const line of md.split("\n").filter((l) => l.startsWith("| "))) assert.equal(line.replace(/\\\|/g, "").split("|").length, 6, line);
});

test("check: junit, annotations and summary through the tool and the command line; project files are never replaced", async () => {
  const t = mini({ [`scripts/${NASTY_FILE}`]: SCRIPT, "data/levels.xml": "<levels/>", "docs/notes.md": "# Notes\n" });
  const cwd = process.cwd();
  process.chdir(t.dir);
  const env = process.env.GITHUB_STEP_SUMMARY;
  try {
    const out = join(t.dir, "ci", "junit.xml");
    const sum = join(t.dir, "ci", "summary.md");
    const r = call("optimizer_check", { project: t.dir, budgets: { high_max: 0 }, junit: out, annotations: true, summary: sum });
    assert.equal(r.passed, false);
    assert.equal(r.junit_file, out);
    assert.equal(r.summary_file, sum);
    const doc = parseXml(readFileSync(out, "utf8"));
    assert.equal(doc.children[0].children[0].attrs.name, "high_max");
    assert.ok(doc.children[1].children.some((c) => c.attrs.name === "script/load-in-frame" && c.children[0].name === "failure"));
    assert.ok(r.annotations.lines.some((l) => l.startsWith(`::error file=scripts/${NASTY_ANNOTATED},line=4,title=script/load-in-frame::`)), r.annotations.lines.join("\n"));
    assert.match(readFileSync(sum, "utf8"), /## Game Optimizer check: FAILED/);
    // A second run replaces its own JUnit file and appends to the summary.
    call("optimizer_check", { project: t.dir, junit: out, summary: sum });
    assert.equal(readFileSync(sum, "utf8").match(/## Game Optimizer check/g).length, 2);
    // Files of the project, and files that are not ours, are refused before anything is written.
    const before = readFileSync(join(t.dir, "project.godot"), "utf8");
    refused(() => call("optimizer_check", { project: t.dir, junit: "project.godot" }), /--junit .*project\.godot is a project file: nothing was written/);
    refused(() => call("optimizer_check", { project: t.dir, junit: "main.tscn" }), /extension of a Godot project file \(\.tscn\)/);
    refused(() => call("optimizer_check", { project: t.dir, junit: "data/levels.xml" }), /exists and is not a file this tool wrote/);
    refused(() => call("optimizer_check", { project: t.dir, summary: "export_presets.cfg" }), /is a project file/);
    refused(() => call("optimizer_check", { project: t.dir, junit: "ci" }), /is a folder/);
    refused(() => call("optimizer_check", { project: t.dir, junit: "  " }), /--junit must be a file path/);
    // The summary is refused, so the JUnit file of the same call is not written either.
    refused(() => call("optimizer_check", { project: t.dir, junit: "ci/second.xml", summary: "main.tscn" }), /--summary/);
    assert.ok(!existsSync(join(t.dir, "ci", "second.xml")));
    // Nor the SARIF file or the baseline of the same call.
    refused(() => call("optimizer_check", { project: t.dir, sarif: "ci/refused.sarif", save_baseline: true, summary: "main.tscn" }), /--summary/);
    assert.ok(!existsSync(join(t.dir, "ci", "refused.sarif")));
    assert.ok(!existsSync(join(t.dir, "gameoptimizer.baseline.json")));
    assert.equal(readFileSync(join(t.dir, "project.godot"), "utf8"), before);
    assert.equal(readFileSync(join(t.dir, "data/levels.xml"), "utf8"), "<levels/>");
    // "github" is the file GitHub Actions names.
    delete process.env.GITHUB_STEP_SUMMARY;
    refused(() => call("optimizer_check", { project: t.dir, summary: "github" }), /needs \$GITHUB_STEP_SUMMARY/);
    process.env.GITHUB_STEP_SUMMARY = join(t.dir, "ci", "step-summary");
    assert.equal(call("optimizer_check", { project: t.dir, summary: "github" }).summary_file, join(t.dir, "ci", "step-summary"));
    // The command line prints the commands, each at the start of a line.
    const c = await cli(["check", t.dir, "--budgets", "high_max=0", "--annotations", "--junit", "ci/cli.xml"]);
    assert.equal(c.code, 1);
    assert.match(c.out, /^::error title=Budget high_max::high_max is 1, the limit is <= 0$/m);
    assert.match(c.out, /^junit: .*cli\.xml$/m);
    parseXml(readFileSync(join(t.dir, "ci", "cli.xml"), "utf8"));
    const quiet = await cli(["check", t.dir]);
    assert.ok(!quiet.out.includes("::error"), "no commands unless asked for");
  } finally {
    process.chdir(cwd);
    if (env === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = env;
    t.cleanup();
  }
});

test("check: with new_only the CI outputs carry only the new findings", () => {
  const t = mini({ "old.gd": SCRIPT });
  try {
    call("optimizer_check", { project: t.dir, save_baseline: true });
    put(t.dir, { "fresh.gd": SCRIPT });
    const r = call("optimizer_check", { project: t.dir, new_only: true, annotations: true, junit: join(t.dir, "j.xml") });
    const errors = r.annotations.lines.filter((l) => l.startsWith("::error "));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /file=fresh\.gd/);
  } finally {
    t.cleanup();
  }
});

// ---- git ---------------------------------------------------------------------------------------------------------

const SHA1 = "1234567890abcdef1234567890abcdef12345678";
const SHA2 = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";

test("gitCommit: a branch, a detached HEAD, packed refs, a worktree, no repository, no commits", () => {
  const t = mini();
  try {
    assert.equal(gitCommit(t.dir), null, "no repository (the temp folder is not in one)");
    put(t.dir, { ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${SHA1}\n` });
    assert.deepEqual(gitCommit(t.dir), { commit: SHA1, branch: "main", detached: false });
    assert.deepEqual(gitCommit(join(t.dir, "sub", "folder")), { commit: SHA1, branch: "main", detached: false }, "from a folder below the repository root");
    put(t.dir, { ".git/HEAD": `${SHA2}\n` });
    assert.deepEqual(gitCommit(t.dir), { commit: SHA2, branch: null, detached: true });
    // Packed refs: no loose file for the branch.
    put(t.dir, { ".git/HEAD": "ref: refs/heads/feature/x\n", ".git/packed-refs": `# pack-refs with: peeled fully-peeled sorted\n${SHA1} refs/heads/main\n${SHA2} refs/heads/feature/x\n^${SHA1}\n` });
    assert.deepEqual(gitCommit(t.dir), { commit: SHA2, branch: "feature/x", detached: false });
    // A branch without commits.
    put(t.dir, { ".git/HEAD": "ref: refs/heads/empty\n" });
    assert.deepEqual(gitCommit(t.dir), { commit: null, branch: "empty", detached: false });
    // A ref that points out of the git folder is not followed.
    put(t.dir, { ".git/HEAD": "ref: refs/../../etc/passwd\n" });
    assert.equal(gitCommit(t.dir).commit, null);
    put(t.dir, { ".git/HEAD": "garbage\n" });
    assert.equal(gitCommit(t.dir), null);
    // A worktree: .git is a file; HEAD is the worktree's own, the branch lives in the shared folder.
    const main = mini();
    try {
      put(main.dir, { ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${SHA1}\n`, ".git/worktrees/wt/HEAD": "ref: refs/heads/wt-branch\n", ".git/worktrees/wt/commondir": "../..\n", ".git/packed-refs": `${SHA2} refs/heads/wt-branch\n` });
      const wt = mini({ ".git": `gitdir: ${join(main.dir, ".git", "worktrees", "wt")}\n` });
      try {
        assert.deepEqual(gitCommit(wt.dir), { commit: SHA2, branch: "wt-branch", detached: false });
      } finally {
        wt.cleanup();
      }
    } finally {
      main.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

// ---- trend and regression ----------------------------------------------------------------------------------------

test("history: trend per metric over the runs measured alike, with slope, best, worst and the jump's commit", async () => {
  const t = mini();
  try {
    const git = (c) => ({ commit: c.repeat(40), branch: "main", detached: false });
    fakeRun(t.dir, "old-gpu", { p50: 99, adapter: "Other GPU" });
    fakeRun(t.dir, "r1", { p50: 10, p99: 14, git: git("a") });
    fakeRun(t.dir, "r2", { p50: 10.2, p99: 14, git: git("b") });
    fakeRun(t.dir, "r3", { p50: 15, p99: 14.1, hitches: 3, git: git("c") });
    fakeRun(t.dir, "r4", { p50: 15.1, p99: 14, git: git("d") });
    const h = call("optimizer_history", { project: t.dir, trend: true });
    assert.equal(h.runs.find((r) => r.label === "r3").commit, "cccccccccc");
    assert.equal(h.runs.find((r) => r.label === "r3").branch, "main");
    assert.equal(h.runs.find((r) => r.label === "old-gpu").commit, undefined);
    const tr = h.trend;
    assert.deepEqual(tr.labels, ["r1", "r2", "r3", "r4"]);
    assert.equal(tr.left_out, 1);
    const m = (name) => tr.metrics.find((x) => x.metric === name);
    const p50 = m("frame_ms p50");
    assert.deepEqual(p50.runs.map((r) => r.value), [10, 10.2, 15, 15.1]);
    assert.equal(p50.direction, "worse");
    assert.ok(p50.slope_per_run > 1.5 && p50.slope_per_run < 2.5, String(p50.slope_per_run));
    assert.deepEqual(p50.best, { label: "r1", value: 10 });
    assert.deepEqual(p50.worst, { label: "r4", value: 15.1 });
    assert.deepEqual(p50.jump, { run: "r3", after: "r2", from: 10.2, to: 15, change_percent: 47.1, direction: "worse", commit: "cccccccccc", previous_commit: "bbbbbbbbbb" });
    assert.equal(p50.jumps.length, 1, "2% and 0.7% are within the noise");
    assert.equal(m("frame_ms p99").jump, null);
    assert.equal(m("frame_ms p99").direction, "flat");
    // A metric that grows from 0 has no percentage and still counts as a jump.
    assert.deepEqual(m("hitches").jumps.map((j) => [j.run, j.change_percent]), [["r3", null], ["r4", -100]]);
    assert.equal(call("optimizer_history", { project: t.dir }).trend, undefined, "only when asked for");
    assert.equal(call("optimizer_history", { project: t.dir, trend: true, last: 2 }).trend.runs, 2);
    assert.equal(call("optimizer_history", { project: t.dir, trend: true, noise: 60 }).trend.metrics[0].jump, null);
    refused(() => call("optimizer_history", { project: t.dir, trend: true, last: 1 }), /--last must be a whole number from 2 to 200, got 1/);
    const c = await cli(["history", t.dir, "--trend"]);
    assert.match(c.out, /Trend over 4 runs measured alike \(r1, r2, r3, r4\)/);
    assert.match(c.out, /jumped at r3: 10\.2 -> 15 \(\+47\.1%\), commit cccccccccc \(before: bbbbbbbbbb\)/);
  } finally {
    t.cleanup();
  }
});

test("trend: no runs, one run, and runs that cannot be compared", () => {
  assert.deepEqual(trend([]).metrics, []);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  const t = mini();
  try {
    fakeRun(t.dir, "only");
    const one = trend(benchRuns(new Project(t.dir)));
    assert.equal(one.runs, 1);
    assert.equal(one.metrics[0].slope_per_run, null);
    assert.equal(one.metrics[0].jump, null);
    assert.notEqual(setupKey({ adapter: "a", mode: "fly" }), setupKey({ adapter: "a", mode: "stations" }));
    assert.notEqual(setupKey({ adapter: "a", resolution: [1280, 720] }), setupKey({ adapter: "a", resolution: [1920, 1080] }));
    assert.notEqual(setupKey({ display: { headless: true } }), setupKey({}));
    assert.equal(setupKey({ adapter: "a", frames: 3 }), setupKey({ adapter: "a", frames: 300 }));
  } finally {
    t.cleanup();
  }
});

test("check: regression_percent_max judges the newest run against the median of the comparable runs before it", () => {
  const t = mini();
  try {
    const budgets = { regression_percent_max: 10 };
    let r = call("optimizer_check", { project: t.dir, budgets });
    assert.deepEqual(r.budgets[0], { budget: "regression_percent_max", value: null, limit: 10, skipped: true, reason: "no benchmark report: run optimizer_bench first" });
    assert.equal(call("optimizer_check", { project: t.dir, budgets, require_measured: true }).passed, false);
    fakeRun(t.dir, "baseline", { p50: 10, p99: 20 });
    r = call("optimizer_check", { project: t.dir, budgets });
    assert.equal(r.budgets[0].skipped, true);
    assert.match(r.budgets[0].reason, /no earlier run was measured like baseline/);
    fakeRun(t.dir, "n1", { p50: 30, p99: 60 }); // an outlier: the median ignores it
    fakeRun(t.dir, "n2", { p50: 10.4, p99: 20 });
    fakeRun(t.dir, "other-gpu", { p50: 1, p99: 2, adapter: "Other GPU" });
    fakeRun(t.dir, "now", { p50: 10.5, p99: 20.5 });
    r = call("optimizer_check", { project: t.dir, budgets });
    // Median of 10, 30, 10.4 is 10.4: +1% at p50, +2.5% at p99. The run on another GPU is left out.
    assert.deepEqual(r.budgets[0], { budget: "regression_percent_max", value: 2.5, limit: 10, passed: true, run: "now", against: ["baseline", "n1", "n2"] });
    fakeRun(t.dir, "slow", { p50: 13, p99: 21, draws: 1300 });
    r = call("optimizer_check", { project: t.dir, budgets });
    assert.equal(r.passed, false);
    assert.equal(r.budgets[0].value, 30);
    assert.match(r.budgets[0].reason, /^slow against the median of 4 runs \(baseline, n1, n2, now\): draw calls \(avg\) 1000 -> 1300 \(\+30%\), frame_ms p50 10\.45 -> 13 \(\+24\.4%\)$/);
    assert.match(toolByName.get("optimizer_check").text(r), /regression_percent_max\s+30\s+<= 10\s+FAIL: slow against/);
    // regression_runs narrows the window; run picks the run to judge.
    r = call("optimizer_check", { project: t.dir, budgets, regression_runs: 1 });
    assert.deepEqual(r.budgets[0].against, ["now"]);
    r = call("optimizer_check", { project: t.dir, budgets, run: "n2" });
    assert.deepEqual([r.budgets[0].run, r.budgets[0].against], ["n2", ["baseline", "n1"]]);
    // run as a .json file (its description says "a label or a .json file") judges that same run.
    const slowFile = join(t.dir, ".gameoptimizer", "bench", "slow.json");
    r = call("optimizer_check", { project: t.dir, budgets, run: slowFile });
    assert.deepEqual([r.budgets[0].run, r.budgets[0].value, r.passed], ["slow", 30, false]);
    refused(() => call("optimizer_check", { project: t.dir, budgets, regression_runs: 0 }), /--regression-runs must be a whole number from 1 to 50/);
    // The pure function, on runs in memory.
    const runs = benchRuns(new Project(t.dir));
    assert.equal(regression(runs, { run: "nope" }).skip, 'no readable benchmark run "nope"');
    assert.equal(regression(runs, { run: "other-gpu" }).skip.startsWith("no earlier run was measured like other-gpu"), true);
  } finally {
    t.cleanup();
  }
});

// ---- custom monitors ---------------------------------------------------------------------------------------------

test("custom monitors: read from a report, compared between runs, followed by the trend and judged by budgets", () => {
  const t = mini();
  try {
    assert.deepEqual(customMonitors({ custom_monitors: { "game/enemies": { avg: 10, max: 20 }, "bad": { avg: "x" }, nan: { avg: NaN, max: null } } }), { "game/enemies": { avg: 10, max: 20 } });
    assert.deepEqual(customMonitors({}), {});
    assert.deepEqual(customMonitors({ custom_monitors: [1] }), {});
    fakeRun(t.dir, "baseline", { custom: { "game/enemies": { avg: 100, max: 300 }, "game/bullets": { avg: 50, max: 80 }, "only/before": { avg: 1, max: 1 } } });
    fakeRun(t.dir, "after", { custom: { "game/enemies": { avg: 180, max: 620 }, "game/bullets": { avg: 51, max: 80 } } });
    const c = compare(new Project(t.dir), "baseline", "after");
    const row = (name) => c.metrics.find((m) => m.metric === name);
    assert.deepEqual(row("custom game/enemies (avg)"), { metric: "custom game/enemies (avg)", before: 100, after: 180, change_percent: 80, verdict: "changed" });
    assert.equal(row("custom game/enemies (max)").verdict, "changed");
    assert.equal(row("custom game/bullets (avg)").verdict, "same", "2% is within the noise");
    assert.equal(row("custom only/before (avg)"), undefined, "a monitor one run lacks is not compared");
    assert.equal(c.performance, "same", "what a custom monitor means is the game's: it never decides the verdict");
    const h = call("optimizer_history", { project: t.dir, trend: true });
    assert.deepEqual(h.runs[1].custom_monitors["game/enemies"], { avg: 180, max: 620 });
    assert.deepEqual(h.trend.metrics.find((m) => m.metric === "custom game/enemies (avg)").runs.map((r) => r.value), [100, 180]);
    // Budgets in gameoptimizer.json; the report is the one the measured budgets read (the baseline).
    writeFileSync(join(t.dir, "gameoptimizer.json"), JSON.stringify({ custom: { "game/enemies": { max: 500, avg_max: 90 }, "game/missing": { max: 1 } } }));
    let r = call("optimizer_check", { project: t.dir });
    assert.deepEqual(r.budgets.slice(0, 2), [{ budget: "custom game/enemies max", value: 300, limit: 500, passed: true }, { budget: "custom game/enemies avg_max", value: 100, limit: 90, passed: false }]);
    assert.equal(r.budgets[2].skipped, true);
    assert.match(r.budgets[2].reason, /has no custom monitor "game\/missing" \(it has: game\/enemies, game\/bullets, only\/before\)/);
    assert.equal(r.passed, false);
    assert.equal(r.run, undefined, "no measured budget of the built-in list was asked for");
    r = call("optimizer_check", { project: t.dir, run: "after" });
    assert.deepEqual(r.budgets[0], { budget: "custom game/enemies max", value: 620, limit: 500, passed: false });
    assert.equal(call("optimizer_check", { project: t.dir, require_measured: true }).budgets[2].passed, false);
  } finally {
    t.cleanup();
  }
});

test("config: custom is checked strictly and the schema lists it", () => {
  assert.ok(CONFIG_KEYS.includes("custom"));
  assert.deepEqual(checkConfig({ custom: { "game/enemies": { max: 500 } } }).custom, { "game/enemies": { max: 500 } });
  assert.deepEqual(checkCustom({ a: { avg_max: -2.5 } }), { a: { avg_max: -2.5 } }, "a monitor may be negative");
  assert.deepEqual(Object.keys(checkCustom({ constructor: { max: 1 }, __proto__: { max: 2 } })), ["constructor"]);
  refused(() => checkConfig({ custom: [] }), /custom must be an object of custom monitors/);
  refused(() => checkConfig({ custom: { a: 5 } }), /custom\.a must be an object of limits, got 5/);
  refused(() => checkConfig({ custom: { a: {} } }), /custom\.a has no limit/);
  refused(() => checkConfig({ custom: { a: { min: 1 } } }), /unknown limit "min".*Limits: max, avg_max/);
  refused(() => checkConfig({ custom: { a: { max: "500" } } }), /custom\.a\.max must be a number, got "500"/);
  refused(() => checkConfig({ custom: { a: { max: Infinity } } }), /must be a number/);
  refused(() => checkConfig({ custom: { " ": { max: 1 } } }), /must not be empty/);
  const schema = JSON.parse(readFileSync(new URL("../gameoptimizer.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.properties.custom.additionalProperties, { $ref: "#/$defs/customBudget" });
  assert.deepEqual(Object.keys(schema.$defs.customBudget.properties), ["max", "avg_max"]);
  assert.equal(schema.$defs.customBudget.additionalProperties, false);
});

test("the probe records custom monitors per frame and per station, guarded and typed", () => {
  const probe = readFileSync(new URL("../runtime/addons/gameoptimizer/go_probe.gd", import.meta.url), "utf8");
  const fn = /func _sample_custom\(\) -> void:\n((?:\t.*\n)+)/.exec(probe)?.[1] ?? "";
  assert.match(fn, /for id: StringName in Performance\.get_custom_monitor_names\(\):/);
  assert.match(fn, /if not Performance\.has_custom_monitor\(id\):\n\t\t\tcontinue/);
  assert.match(fn, /var value: Variant = Performance\.get_custom_monitor\(id\)/);
  assert.match(fn, /if value is int or value is float:/);
  assert.ok(probe.indexOf("_sample_custom()", probe.indexOf("func _record(")) > 0, "sampled with every measured frame");
  assert.match(probe, /"custom_monitors": _custom_report\(_custom\),/);
  assert.match(probe, /"custom": _custom_report\(_station_custom\),/);
  assert.match(probe, /_station_passes\.clear\(\)\n\t\t\t_station_custom\.clear\(\)/, "each station starts from nothing");
});

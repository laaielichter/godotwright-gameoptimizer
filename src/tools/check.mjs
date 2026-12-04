// optimizer_check: the audit, and the last benchmark when there is one, against budgets. For CI: exit code 1 when
// a budget fails. Budgets come from gameoptimizer.json and the `budgets` input; a baseline of findings
// (gameoptimizer.baseline.json, committed next to gameoptimizer.json) lets a project with known debt fail only on
// what is new.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Project, OptimizerError } from "../project.mjs";
import { audit, worldScenes } from "../audit.mjs";
import { World, summarize } from "../world.mjs";
import { loadReport } from "../bench.mjs";
import { loadConfig, checkBudgets, budgetSchema, gitRoot, BUDGETS, TARGETS, BASELINE_FILE, LEGACY_BASELINE_FILE } from "../config.mjs";
import { toSarif, findingKey } from "../sarif.mjs";
import { VERSION } from "../version.mjs";
import { SIZE_BUDGETS, EXTRA_BUDGETS, sizeBudget, sizeOffenders, extraRows } from "../budgets-extra.mjs";
import { ciOutputs, ciTargets } from "../ci.mjs";
import { intInput } from "../inputs.mjs";
import { benchRuns } from "./history.mjs";

const stateDir = (project) => join(project.root, ".gameoptimizer");
const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);
const maxOf = (list) => {
  const nums = list.filter((v) => typeof v === "number");
  return nums.length ? Math.max(...nums) : null;
};

// Static budgets read the audit; `n` holds the finding counts they judge (only new findings with new_only).
const STATIC = {
  score_min: (a) => a.score,
  high_max: (a, n) => n.high,
  medium_max: (a, n) => n.medium,
  findings_max: (a, n) => n.high + n.medium + n.low,
  texture_vram_mb_max: (a) => a.textures?.vram_mb,
  view_triangles_max: (a) => maxOf(a.scenes.map((s) => s.costmap?.totals?.viewTrianglesMax)) ?? skip("no 3D scene with a cost map was audited"),
  view_draws_max: (a) => maxOf(a.scenes.map((s) => s.costmap?.totals?.viewDrawsMax)) ?? skip("no 3D scene with a cost map was audited"),
  scene_nodes_max: (a, n, ctx) => ctx.sceneNodes() ?? skip("no scene was audited"),
  // The build's size (optimizer_size): what the first export preset packs.
  ...Object.fromEntries(SIZE_BUDGETS.map((k) => [k, (a, n, ctx) => sizeBudget(ctx.project, k)])),
};

// Measured budgets read a benchmark report. The dummy renderer of a headless run reports 0 draw calls and 0 video
// memory: that is no measurement, so it is skipped rather than passed.
const gpu = (v, what) => (v === 0 ? skip(`the report has 0 ${what}: a headless run draws nothing`) : v);
const MEASURED = {
  frame_ms_p50_max: (r) => r.frame_ms?.p50,
  frame_ms_p99_max: (r) => r.frame_ms?.p99,
  hitches_max: (r) => r.hitch_count,
  draw_calls_max: (r) => gpu(r.monitors?.draw_calls?.max, "draw calls"),
  video_mem_mb_max: (r) => gpu(r.monitors?.video_mem_mb?.max, "video memory"),
  nodes_max: (r) => r.monitors?.nodes?.max,
};

class Skip {
  constructor(reason) {
    this.reason = reason;
  }
}
const skip = (reason) => new Skip(reason);

/** Budgets from the `budgets` input: an object, a JSON string, or "name=value,name=value" from the command line. */
function inputBudgets(v) {
  if (v === undefined) return {};
  let obj = v;
  if (typeof v === "string") {
    const s = v.trim();
    if (s.startsWith("{")) {
      try {
        obj = JSON.parse(s);
      } catch (e) {
        throw new OptimizerError(`budgets is not valid JSON: ${e.message}`);
      }
    } else {
      obj = {};
      for (const part of s.split(",").filter((x) => x.trim())) {
        const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(\S+)\s*$/.exec(part);
        if (!m) throw new OptimizerError(`budgets: cannot read "${part}".`, "Write --budgets high_max=0,score_min=80 or a JSON object.");
        // Decimal numbers only: Number("0x10") is 16, and a budget of 16 is not what was written.
        const n = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(m[2]) ? Number(m[2]) : NaN;
        obj[m[1]] = m[2] === "null" ? null : Number.isNaN(n) ? m[2] : n; // a word stays a word, so the error shows it
      }
    }
  }
  return checkBudgets(obj, "budgets", { allowNull: true });
}

/** The report for the measured budgets: the one asked for, else "baseline", else the newest. Null when none. */
function pickReport(project, run) {
  const parse = (label) => {
    try {
      return loadReport(project, label);
    } catch (e) {
      if (e instanceof SyntaxError) throw new OptimizerError(`Benchmark report "${label}" is not valid JSON: ${e.message}`);
      throw e;
    }
  };
  if (run) return parse(run); // asked for by name: missing is an error
  const dir = join(stateDir(project), "bench");
  if (existsSync(join(dir, "baseline.json"))) return parse("baseline");
  const list = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })) : [];
  list.sort((a, b) => b.t - a.t || (a.f < b.f ? 1 : -1));
  return list.length ? parse(join(dir, list[0].f)) : null;
}

const inside = (rel) => rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
/** The real path of p (symbolic links resolved), also for a file that does not exist yet. */
function real(p) {
  const rest = [];
  for (let base = p; ; ) {
    try {
      return join(realpathSync(base), ...rest);
    } catch {
      const up = dirname(base);
      if (up === base) return p;
      rest.unshift(basename(base));
      base = up;
    }
  }
}

/** The baseline_file input as an absolute path inside the project (a project-relative, res:// or absolute path). */
function chosenBaseline(project, v) {
  if (v === undefined) return null;
  if (typeof v !== "string" || !v.trim()) throw new OptimizerError(`baseline_file must be a path inside the project, got ${JSON.stringify(v)}.`);
  const file = isAbsolute(v) ? resolve(v) : resolve(project.root, v.replace(/^res:\/\//, ""));
  if (!inside(relative(real(project.root), real(file)))) {
    throw new OptimizerError(`baseline_file ${file} is not inside the project ${project.root}.`, `The baseline is part of the project: give a path from the project root, such as ${BASELINE_FILE} (the default).`);
  }
  if (existsSync(file) && statSync(file).isDirectory()) throw new OptimizerError(`baseline_file ${file} is a folder.`, `Name the file, such as ${BASELINE_FILE}.`);
  return file;
}

// Files of a Godot project: check never writes its SARIF or its baseline over one, whatever it holds.
const GODOT_FILE = /(?:^|[\\/])(?:project\.godot|export_presets\.cfg|override\.cfg)$|\.(?:godot|tscn|scn|tres|res|gd|gdshader|gdshaderinc|gdextension|cs|import|uid|cfg|pck|png|jpe?g|webp|svg|exr|hdr|glb|gltf|obj|fbx|wav|ogg|mp3|ttf|otf)$/i;

/**
 * Refuses an output path that would destroy something: a Godot project file by its name, a folder, or an existing
 * file that is not what check itself writes there (`ours` judges its JSON). An empty file may be replaced.
 */
function safeOutput(file, input, kind, ours) {
  if (GODOT_FILE.test(file)) throw new OptimizerError(`${input} ${file} is a Godot project file by its name: check does not write its ${kind} there. Nothing was written.`, `Give a .json${kind === "SARIF report" ? " or .sarif" : ""} file.`);
  let text;
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    if (e.code === "ENOENT") return;
    if (e.code === "EISDIR") throw new OptimizerError(`${input} ${file} is a folder.`, "Name the file.");
    throw e;
  }
  if (!text.trim()) return;
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON: not ours */
  }
  if (data === null || typeof data !== "object" || !ours(data)) {
    throw new OptimizerError(`${input} ${file} exists and is not a ${kind} written by this tool: it is not overwritten. Nothing was written.`, "Give another file name, or delete the file first if it really may go.");
  }
}
const isSarif = (d) => typeof d.version === "string" && Array.isArray(d.runs);
const isBaseline = (d) => Array.isArray(d.findings) && (d.tool === undefined || d.tool === "godotwright-gameoptimizer");

/** The baseline to read: the chosen file, else gameoptimizer.baseline.json, else the old .gameoptimizer/audit-baseline.json. */
function baselineToRead(project, chosen) {
  if (chosen) return chosen;
  const file = join(project.root, BASELINE_FILE);
  const legacy = join(project.root, LEGACY_BASELINE_FILE);
  return !existsSync(file) && existsSync(legacy) ? legacy : file;
}

function readBaseline(file) {
  if (!existsSync(file)) throw new OptimizerError(`No audit baseline at ${file}.`, `Run check with save_baseline (--save-baseline) once on the accepted state and commit ${basename(file)}, then use new_only.`);
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new OptimizerError(`${file} is not an audit baseline: ${e.message}`, "Save it again with save_baseline.");
  }
  if (!Array.isArray(data?.findings)) throw new OptimizerError(`${file} is not an audit baseline: it has no "findings" list.`, "Save it again with save_baseline.");
  return { file, keys: new Set(data.findings.map((f) => f?.key).filter((k) => typeof k === "string")) };
}

/** Writes the baseline (sorted, no timestamp, so a committed file only changes when the findings do). */
function writeBaseline(file, findings) {
  const list = findings.map((f) => ({ key: findingKey(f), id: f.id, severity: f.severity, title: f.title })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const text = JSON.stringify({ tool: "godotwright-gameoptimizer", version: VERSION, findings: list }, null, 1) + "\n";
  let old = null;
  try {
    old = readFileSync(file, "utf8");
  } catch {
    /* a new file */
  }
  if (old !== text) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return file;
}

/**
 * The folder the SARIF URIs are relative to and the project's path from it. Default: the git repository the
 * project is in (code scanning resolves URIs from the repository root), else the project. sarif_root "" means the
 * project root; another value is a folder relative to the current one that holds the project.
 */
function sarifBase(project, v) {
  if (v !== undefined && typeof v !== "string") throw new OptimizerError(`sarif_root must be a folder, got ${JSON.stringify(v)}.`);
  const root = v === undefined ? (gitRoot(project.root) ?? project.root) : v === "" ? project.root : resolve(v);
  const rel = relative(real(root), real(project.root));
  if (rel !== "" && !inside(rel)) throw new OptimizerError(`sarif_root ${root} does not hold the project ${project.root}.`, 'Pass the folder that code scanning checks out (the repository root), or "" for paths from the project root.');
  return { root, prefix: rel.split(sep).join("/") };
}

const countOf = (list) => {
  const c = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of list) if (f.severity in c) c[f.severity]++;
  return c;
};

export function check(a = {}) {
  const project = new Project(a.project ?? ".");
  const config = loadConfig(project);
  const budgets = { ...(config.budgets ?? {}), ...inputBudgets(a.budgets) };
  for (const k of Object.keys(budgets)) if (budgets[k] === null) delete budgets[k];
  const chosen = chosenBaseline(project, a.baseline_file);
  const sarif = a.sarif ? sarifBase(project, a.sarif_root) : null;
  // Every output (SARIF, baseline, JUnit, summary) is checked before the audit runs and before any is written.
  if (sarif) safeOutput(resolve(a.sarif), "sarif", "SARIF report", isSarif);
  if (a.save_baseline) safeOutput(chosen ?? join(project.root, BASELINE_FILE), "baseline_file", "findings baseline", isBaseline);
  const targets = ciTargets({ junit: a.junit, summary: a.summary });
  const baseline = a.new_only ? readBaseline(baselineToRead(project, chosen)) : null;

  const r = audit(project, { target: a.target });
  const fresh = baseline ? r.findings.filter((f) => !baseline.keys.has(findingKey(f))) : null;
  const counts = countOf(fresh ?? r.findings);
  const regressionRuns = intInput(a.regression_runs, "regression_runs", { min: 1, max: 50, dflt: 5 });
  const ctx = {
    project,
    sceneNodes() {
      // Every scene the audit looked at, also the ones without 3D content that its scene reports leave out.
      const nodes = new Map(r.scenes.map((s) => [s.scene, s.summary.nodes]));
      const world = new World(project);
      for (const s of worldScenes(project, world, {})) if (!nodes.has(s) && project.exists(s)) nodes.set(s, summarize(world.flatten(s)).nodes);
      return maxOf([...nodes.values()]);
    },
  };

  const names = Object.keys(BUDGETS).filter((k) => k in budgets && !EXTRA_BUDGETS.has(k));
  const measured = names.some((k) => k in MEASURED);
  const report = measured ? pickReport(project, a.run) : null;
  const rows = names.map((name) => {
    const limit = budgets[name];
    // A measured budget that has no number is skipped, or with require_measured fails: a CI job that forgot to
    // run the benchmark (or ran it headless) must not pass.
    const unjudged = (reason) => (a.require_measured && name in MEASURED ? { budget: name, value: null, limit, passed: false, reason: `${reason} (require_measured)` } : { budget: name, value: null, limit, skipped: true, reason });
    let value;
    if (name in STATIC) value = STATIC[name](r, counts, ctx);
    else if (!report) value = skip("no benchmark report: run optimizer_bench (--label baseline) first, or pass run");
    else if (!(report.report.frames > 0)) value = skip(`the report ${basename(report.file)} measured no frames`);
    else value = MEASURED[name](report.report);
    if (value instanceof Skip) return unjudged(value.reason);
    if (typeof value !== "number") return unjudged(report && name in MEASURED ? `the report ${basename(report.file)} has no value for it` : "the audit has no value for it");
    const passed = name.endsWith("_min") ? value >= limit : value <= limit;
    return { budget: name, value: round(value), limit, passed, ...(passed ? {} : sizeOffenders(project, name)) };
  });
  // The regression against the runs before, and the game's own monitors (the `custom` key of gameoptimizer.json).
  rows.push(...extraRows({ budgets, custom: config.custom, runs: () => benchRuns(project), pick: () => report ?? pickReport(project, a.run), run: a.run, count: regressionRuns, requireMeasured: a.require_measured }));

  const out = {
    passed: !rows.some((x) => x.passed === false),
    target: r.project.target,
    score: r.score,
    budgets: rows,
    findings: r.counts,
  };
  if (report) out.run = report.report.label ?? basename(report.file, ".json");
  if (fresh) {
    out.new_findings = fresh.map((f) => ({ id: f.id, severity: f.severity, title: f.title, ...(f.scene ? { scene: f.scene } : {}) }));
    out.baseline_file = baseline.file;
  }
  if (r.ignored) out.ignored = r.ignored.length;
  if (sarif) {
    const file = resolve(a.sarif);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(toSarif(r, { version: VERSION, known: baseline?.keys, prefix: sarif.prefix }), null, 1) + "\n");
    out.sarif_file = file;
    out.sarif_root = sarif.root;
  }
  if (a.save_baseline) out.baseline_file = writeBaseline(chosen ?? join(project.root, BASELINE_FILE), r.findings);
  if (!rows.length) out.note = 'No budgets set: add "budgets" to gameoptimizer.json or pass budgets.';
  // CI outputs: JUnit XML, GitHub annotations and a Markdown summary, of the findings that count (the new ones with new_only).
  if (a.junit !== undefined || a.annotations || a.summary !== undefined) Object.assign(out, ciOutputs(out, fresh ?? r.findings, { targets, annotate: !!a.annotations, prefix: a.annotations ? sarifBase(project, a.sarif_root).prefix : "" }));
  return out;
}

// One line of text: a file or run name with a line break would start a line of its own in the log, and GitHub reads
// a line that starts with :: as a workflow command (a forged ::error, ::stop-commands, ::add-mask).
const one = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ");
const fmt = (v) => (v === null || v === undefined ? "-" : typeof v === "number" ? v.toLocaleString("en-US") : one(v));
const sev = { high: "HIGH  ", medium: "MEDIUM", low: "LOW   ", info: "INFO  " };

/** A pass/fail table for the terminal and CI logs. */
export function checkText(r) {
  const failed = r.budgets.filter((b) => b.passed === false).length;
  const skipped = r.budgets.filter((b) => b.skipped).length;
  const summary = r.budgets.length ? `${failed} of ${r.budgets.length} budgets failed${skipped ? `, ${skipped} skipped` : ""}` : "no budgets";
  const L = [`check ${r.passed ? "PASSED" : "FAILED"}: ${summary}   (target ${r.target}, score ${r.score}/100${r.run ? `, run ${one(r.run)}` : ""})`];
  if (r.budgets.length) {
    const rows = r.budgets.map((b) => [one(b.budget), fmt(b.value), `${b.budget.endsWith("_min") ? ">=" : "<="} ${fmt(b.limit)}`, b.skipped ? `skipped: ${one(b.reason)}` : b.passed ? "pass" : b.reason ? `FAIL: ${one(b.reason)}` : "FAIL"]);
    const w = [0, 1, 2].map((i) => Math.max(["budget", "value", "limit"][i].length, ...rows.map((x) => x[i].length)));
    L.push("", `  ${"budget".padEnd(w[0])}  ${"value".padStart(w[1])}  ${"limit".padEnd(w[2])}  result`);
    for (const x of rows) L.push(`  ${x[0].padEnd(w[0])}  ${x[1].padStart(w[1])}  ${x[2].padEnd(w[2])}  ${x[3]}`);
  }
  const c = r.findings;
  L.push("", `findings: ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.info} info${r.ignored ? ` (${r.ignored} ignored by gameoptimizer.json)` : ""}`);
  if (r.new_findings) {
    L.push(`new since the baseline: ${r.new_findings.length}`);
    for (const f of r.new_findings) L.push(`  ${sev[f.severity] ?? one(f.severity)} ${one(f.title)}   [${one(f.id)}]${f.scene ? ` ${one(f.scene)}` : ""}`);
  }
  if (r.sarif_file) L.push(`sarif: ${one(r.sarif_file)}${r.sarif_root ? ` (paths from ${one(r.sarif_root)})` : ""}`);
  if (r.baseline_file) L.push(`baseline: ${one(r.baseline_file)}`);
  if (r.junit_file) L.push(`junit: ${one(r.junit_file)}`);
  if (r.summary_file) L.push(`summary: ${one(r.summary_file)}`);
  // GitHub reads workflow commands from the log, each at the start of a line.
  if (r.annotations?.lines.length) L.push("", ...r.annotations.lines);
  if (r.note) L.push("", r.note);
  return L.join("\n");
}

const budgetProps = Object.fromEntries(Object.keys(BUDGETS).map((k) => [k, { ...budgetSchema(k), type: ["number", "null"] }]));

export const TOOLS = [
  {
    name: "optimizer_check",
    title: "Check the project against budgets (CI)",
    description:
      "For CI and pull requests: runs the audit (and reads the last benchmark report, when budgets need measured numbers) and judges each budget pass or fail. Budgets come from gameoptimizer.json at the project root (\"budgets\", \"ignore\", \"target\"), overridden by the budgets input. Static budgets need no Godot: score_min, high_max, medium_max, findings_max, texture_vram_mb_max, view_triangles_max, view_draws_max, scene_nodes_max. Measured budgets read an optimizer_bench report: frame_ms_p50_max, frame_ms_p99_max, hitches_max, draw_calls_max, video_mem_mb_max, nodes_max; without a report (or with the zeros of a headless run) they are skipped, never passed, and with require_measured they fail. save_baseline records today's findings in gameoptimizer.baseline.json next to gameoptimizer.json (commit both) so new_only fails only on new ones; sarif writes a SARIF 2.1.0 file for code scanning, with paths from the git repository root. The command exits 1 when a budget fails.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
        target: { type: "string", enum: TARGETS, description: "Hardware the game ships on (desktop, mobile, web, steamdeck, vr). Default: `target` in gameoptimizer.json, else desktop." },
        budgets: { type: "object", properties: budgetProps, additionalProperties: false, description: 'Budgets that override gameoptimizer.json; null drops one. On the command line: --budgets high_max=0,score_min=80 or a JSON object.' },
        run: { type: "string", description: 'Benchmark report for the measured budgets: a label or a .json file. Default: "baseline" if it exists, else the newest report.' },
        require_measured: { type: "boolean", description: "A measured budget that cannot be judged (no benchmark report, a report without frames or without the number, the 0 draw calls or video memory of a headless run) fails instead of being skipped: for a CI job that must benchmark." },
        save_baseline: { type: "boolean", description: "Write the current findings to gameoptimizer.baseline.json at the project root, next to gameoptimizer.json (or to baseline_file). Commit it: CI reads it with new_only." },
        new_only: { type: "boolean", description: "The findings budgets (high_max, medium_max, findings_max) count only findings that are not in the saved baseline; they are listed as new_findings." },
        baseline_file: { type: "string", description: "Baseline to read with new_only and write with save_baseline: a path inside the project, from the project root. Default: gameoptimizer.baseline.json (while it does not exist, an older .gameoptimizer/audit-baseline.json is read)." },
        sarif: { type: "string", description: "Also write the findings as SARIF 2.1.0 to this file (relative to the current folder)." },
        junit: { type: "string", description: "Also write JUnit XML to this file (relative to the current folder): one test case per budget and one per finding rule (a rule with a high finding fails). A file of the Godot project is never replaced." },
        annotations: { type: "boolean", description: "Add GitHub workflow commands (::error, ::warning, ::notice with file and line) for failed budgets and findings; the command line prints them. At most 10 per level, then a line that says how many were left out." },
        summary: { type: "string", description: 'Append a Markdown summary (budget table, findings) to this file, or "github" for the file $GITHUB_STEP_SUMMARY names.' },
        regression_runs: { type: "integer", minimum: 1, maximum: 50, description: "regression_percent_max: the median of this many comparable runs before the judged run is its yardstick, a whole number from 1 to 50 (default 5)." },
        sarif_root: { type: "string", description: 'Folder the SARIF paths are relative to: the root of the repository that code scanning checks out, relative to the current folder. Default: the nearest folder at or above the project with a .git folder or file, else the project. "" gives paths from the project root.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: check,
    cli: { command: "check", positional: ["project"], summary: "audit and benchmark against budgets, for CI (exit 1 on a fail)" },
    text: checkText,
    exitCode: (r) => (r.passed ? 0 : 1),
  },
];

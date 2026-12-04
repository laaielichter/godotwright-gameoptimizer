// CI outputs of optimizer_check: JUnit XML, GitHub workflow commands (annotations) and a Markdown job summary.
// Everything a project names (files, nodes, titles) is untrusted text: each format escapes it its own way.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { OptimizerError } from "./project.mjs";
import { outputFile } from "./inputs.mjs";

const clean = (p) => (typeof p === "string" && p ? p.replace(/\\/g, "/").replace(/^res:\/\//, "").replace(/^\.?\//, "") : null);

// ---- JUnit ------------------------------------------------------------------------------------------------------

/** Text for XML 1.0: the five entities, and characters XML cannot hold (controls, lone surrogates) dropped. */
export function xmlEscape(v) {
  return String(v ?? "")
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
// In an attribute a tab or line break would be folded into a space: written as character references instead.
const attr = (v) => xmlEscape(v).replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");

const limitText = (b) => `${b.budget.endsWith("_min") ? ">=" : "<="} ${b.limit}`;
const placeOf = (f) => {
  const e = (Array.isArray(f.evidence) ? f.evidence : []).find((x) => x && typeof x === "object" && (clean(x.file) || clean(x.scene)));
  const file = clean(e?.file) ?? clean(e?.scene) ?? clean(f.scene);
  return file ? { file, line: Number.isInteger(e?.line) && e.line >= 1 ? e.line : null } : null;
};

/** The findings grouped by rule id, in the order they come: [{id, severity (the worst), list}]. */
function byRule(findings) {
  const rank = { high: 0, medium: 1, low: 2, info: 3 };
  const rules = new Map();
  for (const f of findings) {
    if (!rules.has(f.id)) rules.set(f.id, { id: f.id, severity: f.severity, list: [] });
    const r = rules.get(f.id);
    r.list.push(f);
    if ((rank[f.severity] ?? 9) < (rank[r.severity] ?? 9)) r.severity = f.severity;
  }
  return [...rules.values()];
}

/**
 * JUnit XML of a check: suite "budgets" with one test case per budget (a failed budget is a failure, one that could
 * not be judged is skipped) and suite "findings" with one test case per finding rule: a rule with a high finding is
 * a failure, any other rule passes and carries its findings as system-out. `findings` are the ones that count (only
 * the new ones with new_only).
 */
export function junitXml(result, findings, { name = "gameoptimizer" } = {}) {
  const L = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const budgets = result.budgets ?? [];
  const rules = byRule(findings);
  const failedRules = rules.filter((r) => r.severity === "high").length;
  const failedBudgets = budgets.filter((b) => b.passed === false).length;
  L.push(`<testsuites name="${attr(name)}" tests="${budgets.length + rules.length}" failures="${failedBudgets + failedRules}" errors="0">`);
  L.push(`  <testsuite name="budgets" tests="${budgets.length}" failures="${failedBudgets}" errors="0" skipped="${budgets.filter((b) => b.skipped).length}">`);
  for (const b of budgets) {
    const open = `    <testcase classname="gameoptimizer.budgets" name="${attr(b.budget)}"`;
    const says = `${b.budget}: ${b.value ?? "no value"} (limit ${limitText(b)})${b.reason ? `: ${b.reason}` : ""}`;
    if (b.skipped) L.push(`${open}>`, `      <skipped message="${attr(b.reason ?? "not judged")}"/>`, "    </testcase>");
    else if (b.passed === false) L.push(`${open}>`, `      <failure type="budget" message="${attr(says)}">${xmlEscape(says)}</failure>`, "    </testcase>");
    else L.push(`${open}/>`);
  }
  L.push("  </testsuite>");
  L.push(`  <testsuite name="findings" tests="${rules.length}" failures="${failedRules}" errors="0" skipped="0">`);
  for (const r of rules) {
    const lines = r.list.map((f) => {
      const p = placeOf(f);
      return `[${f.severity}] ${f.title}${p ? ` (${p.file}${p.line ? `:${p.line}` : ""})` : ""}`;
    });
    L.push(`    <testcase classname="gameoptimizer.findings" name="${attr(r.id)}">`);
    if (r.severity === "high") L.push(`      <failure type="high" message="${attr(r.list.find((f) => f.severity === "high").title)}">${xmlEscape(lines.join("\n"))}</failure>`);
    else L.push(`      <system-out>${xmlEscape(lines.join("\n"))}</system-out>`);
    L.push("    </testcase>");
  }
  L.push("  </testsuite>", "</testsuites>");
  return L.join("\n") + "\n";
}

// ---- GitHub workflow commands -----------------------------------------------------------------------------------

/** The message of a workflow command: %, CR and LF are escaped (actions/toolkit escapeData). */
export const ghData = (v) => String(v ?? "").replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/** A property of a workflow command: also : and , (actions/toolkit escapeProperty). */
export const ghProperty = (v) => ghData(v).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** GitHub shows at most 10 error and 10 warning annotations per step (and 10 notices). */
export const ANNOTATION_CAP = 10;
const LEVEL = { high: "error", medium: "warning", low: "notice" };

/**
 * Workflow commands for a check: an ::error per failed budget, then one command per finding (high: error, medium:
 * warning, low: notice; info is left out) at the first file its evidence names, each level capped at
 * ANNOTATION_CAP, and a closing ::notice that says how many were left out. `prefix` is the project's path from the
 * repository root, which GitHub resolves file paths from.
 */
export function annotations(result, findings, { prefix = "" } = {}) {
  const shown = { error: 0, warning: 0, notice: 0 };
  const lines = [];
  let total = 0;
  let cut = 0;
  const add = (level, props, message) => {
    total++;
    if (shown[level] >= ANNOTATION_CAP) {
      cut++;
      return;
    }
    shown[level]++;
    const p = Object.entries(props).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `${k}=${ghProperty(v)}`).join(",");
    lines.push(`::${level}${p ? ` ${p}` : ""}::${ghData(message)}`);
  };
  for (const b of result.budgets ?? []) {
    if (b.passed === false) add("error", { title: `Budget ${b.budget}` }, `${b.budget} is ${b.value ?? "not measured"}, the limit is ${limitText(b)}${b.reason ? `: ${b.reason}` : ""}`);
  }
  for (const f of findings) {
    const level = LEVEL[f.severity];
    if (!level) continue;
    const p = placeOf(f);
    add(level, { file: p ? [prefix, p.file].filter(Boolean).join("/") : null, line: p?.line, title: f.id }, `${f.title}${f.detail ? `. ${f.detail}` : ""}`.slice(0, 2000));
  }
  if (cut) lines.push(`::notice title=gameoptimizer::${ghData(`${cut} more annotations are not shown (GitHub shows ${ANNOTATION_CAP} per level and step): the check's own output and the SARIF or JUnit file list them all.`)}`);
  return { lines, shown: total - cut, total };
}

// ---- Markdown summary -------------------------------------------------------------------------------------------

/** A table cell: one line, no column break, no HTML, no code span that ends early. */
export const mdCell = (v) =>
  v === null || v === undefined || v === ""
    ? "-"
    : String(v)
        .replace(/\r?\n/g, " ")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/([\\|`*_[\]])/g, "\\$1");

/** The Markdown of a check for a job summary. */
export function summaryMarkdown(result, findings, { top = 15 } = {}) {
  const b = result.budgets ?? [];
  const failed = b.filter((x) => x.passed === false);
  const L = [`## Game Optimizer check: ${result.passed ? "passed" : "FAILED"}`, "", `Target ${mdCell(result.target)}, score **${result.score}**/100${result.run ? `, run ${mdCell(result.run)}` : ""}. ${b.length ? `${failed.length} of ${b.length} budgets failed.` : "No budgets set."}`, ""];
  if (b.length) {
    L.push("| budget | value | limit | result |", "|---|---|---|---|");
    for (const x of b) L.push(`| ${mdCell(x.budget)} | ${mdCell(x.value)} | ${mdCell(limitText(x))} | ${x.skipped ? `skipped: ${mdCell(x.reason)}` : x.passed ? "pass" : `**FAIL**${x.reason ? `: ${mdCell(x.reason)}` : ""}`} |`);
    L.push("");
  }
  const c = result.findings ?? {};
  L.push(`Findings: ${c.high ?? 0} high, ${c.medium ?? 0} medium, ${c.low ?? 0} low, ${c.info ?? 0} info${result.new_findings ? ` (${result.new_findings.length} new since the baseline)` : ""}.`, "");
  const list = findings.filter((f) => f.severity !== "info");
  if (list.length) {
    L.push(`| severity | finding | title | where |`, "|---|---|---|---|");
    for (const f of list.slice(0, top)) {
      const p = placeOf(f);
      L.push(`| ${mdCell(f.severity)} | ${mdCell(f.id)} | ${mdCell(f.title)} | ${p ? mdCell(`${p.file}${p.line ? `:${p.line}` : ""}`) : "-"} |`);
    }
    if (list.length > top) L.push("", `And ${list.length - top} more.`);
    L.push("");
  }
  return L.join("\n");
}

// ---- writing ----------------------------------------------------------------------------------------------------

const isJunit = (text) => /<testsuites?[\s>]/.test(text);

/** The JUnit and summary files a check asked for, checked and resolved: {junitFile, summaryFile} (null when not asked). */
export function ciTargets({ junit, summary, env = process.env } = {}) {
  let junitFile = null;
  let summaryFile = null;
  if (junit !== undefined) junitFile = outputFile(junit, "junit", { looksOwn: isJunit });
  if (summary !== undefined) {
    if (typeof summary !== "string" || !summary.trim()) throw new OptimizerError(`--summary must be a file path or "github", got ${JSON.stringify(summary)}.`);
    if (summary.trim() === "github") {
      const target = env.GITHUB_STEP_SUMMARY;
      if (typeof target !== "string" || !target.trim()) throw new OptimizerError('--summary github needs $GITHUB_STEP_SUMMARY, which GitHub Actions sets: it is not set here.', "Pass a file path instead, such as --summary gameoptimizer-summary.md.");
      summaryFile = outputFile(target, "summary");
    } else summaryFile = outputFile(summary, "summary");
  }
  return { junitFile, summaryFile };
}

/**
 * Writes the CI outputs a check asked for and returns what to add to its result: junit_file, annotations
 * ({lines, shown, total}; the command line prints the lines) and summary_file. The paths are relative to the
 * current folder; a file of the Godot project is never replaced (the JUnit file replaces only JUnit XML, the summary
 * is appended).
 */
export function ciOutputs(result, findings, { junit, annotate, summary, prefix = "", env = process.env, targets } = {}) {
  const out = {};
  // Both paths are checked before either file is written (check.mjs checks them before anything else is written).
  const { junitFile, summaryFile } = targets ?? ciTargets({ junit, summary, env });
  if (junitFile) {
    mkdirSync(dirname(junitFile), { recursive: true });
    writeFileSync(junitFile, junitXml(result, findings));
    out.junit_file = junitFile;
  }
  if (summaryFile) {
    mkdirSync(dirname(summaryFile), { recursive: true });
    appendFileSync(summaryFile, summaryMarkdown(result, findings) + "\n");
    out.summary_file = summaryFile;
  }
  if (annotate) out.annotations = annotations(result, findings, { prefix });
  return out;
}

// optimizer_plan: the audit's plan as a checklist an agent or a person can run top to bottom: every fix as the
// exact tool call, what it should change, the risk note from the rules of thumb (AGENTS.md), and the measure step
// after it. `format: "markdown"` gives the same list with checkboxes, for a pull request or an issue.
import { Project } from "../project.mjs";
import { audit, TARGETS } from "../audit.mjs";
import { refuseUnknown, enumInput } from "../inputs.mjs";
import { benchRuns } from "./history.mjs";

const FORMATS = ["tasks", "markdown"];
const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    format: { type: "string", enum: FORMATS, description: "tasks (default): the ordered steps as JSON, each with its tool call. markdown: the same as a checklist with checkboxes, for a pull request or issue body." },
    target: { type: "string", enum: TARGETS, description: "Hardware the game ships on (desktop, mobile, web, steamdeck, vr). Default: `target` in gameoptimizer.json, else desktop." },
    scene: { type: "string", description: "Plan only this scene's world, as a res:// or project-relative path. Default: the main scene and the largest scenes." },
    baseline: { type: "string", description: 'Label of the baseline run the measure steps compare with (default "baseline").' },
  },
  additionalProperties: false,
};

// The rules of thumb of AGENTS.md, by fix.
const RISK_NOTE = {
  install: "Safe. After it, re-import once (the measure step does) before your own scripts name GOStreamer, GOOrigin, GOPrewarm or GOLod.",
  policy: "Changes what is drawn far away: keep it only when the comparison says the picture is unchanged.",
  settings: "Project settings only; dry_run lists every change with its reason.",
  physics: "Gameplay risk: call reset_physics_interpolation() after every teleport, spawn and level change, and move cameras in _physics_process. Leave max_steps out for networked or replay-synced physics.",
  export: "Changes export_presets.cfg only. The shader baker bakes at export time, in an editor that runs the preset's renderer: export again and time the first launch.",
  textures: "Changes .import files: the measure step re-imports. Check the picture at the stations.",
  audio: "Changes .import files: the measure step re-imports. Listen to a looping track once.",
  lods: "Changes .import files: the measure step re-imports.",
  animation: "Changes .import files: the measure step re-imports. Watch the animations once: the optimizer drops keyframes it judges redundant.",
  lights: "Changes what is drawn far away: keep it only when the comparison says the picture is unchanged.",
  ranges: "Changes what is drawn far away: keep it only when the comparison says the picture is unchanged; tune pixels.",
  instancing: "Structural: never apply it without a baseline, and commit to git first. It trades nodes for draw calls: keep it only when the comparison on the target hardware is better.",
  hlod: "Changes how the far world looks: textures become one colour per material. Compare the pictures. Needs the partition fix first.",
  partition: "Structural: needs the install fix, a baseline and a git commit first. Scripts that looked up moved nodes by path must wait for GOStreamer.chunk_loaded or use groups.",
  origin: "Structural: needs the install fix and a git commit first. Code that keeps world positions in variables must listen to GOOrigin.origin_shifted. Measure with mode fly before and after.",
};
const EFFECT = {
  install: "quality tiers, the governor, the streamer, the spawn queue and the prewarmer are available; no change in the numbers yet",
  policy: "fewer objects and draw calls for nodes that scripts create at run time",
  settings: "the recommended project settings are written",
  physics: "smooth motion on fast screens; a slow physics step cannot snowball",
  export: "no shader stutter on first launch of an exported build; scripts load faster",
  textures: "less texture and video memory",
  audio: "less memory for long sounds",
  lods: "fewer primitives for distant models",
  animation: "smaller animations",
  lights: "fewer lights and shadow passes far from the camera",
  ranges: "fewer objects drawn and fewer shadow casters",
  instancing: "far fewer nodes; draw calls can go either way",
  hlod: "far away: one draw per chunk and fewer triangles",
  partition: "only the chunks near the player are loaded: less memory, fewer nodes, shorter load",
  origin: "no jitter far from the origin",
};
const REIMPORT = new Set(["install", "textures", "audio", "lods", "animation"]);
const STRUCTURAL = new Set(["instancing", "partition", "hlod", "origin"]);
const KEEP = 'Keep the fix only on "improvement, picture unchanged". On "regression": optimizer_undo. On "mixed", "more hitches" or a changed picture: look, then tune or undo.';

const freeLabel = (taken, base) => {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
};

export function planTasks(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_plan");
  const format = enumInput(a.format, "format", FORMATS, "tasks");
  const project = new Project(a.project ?? ".");
  const r = audit(project, { scene: a.scene, target: a.target });
  const base = typeof a.baseline === "string" && a.baseline.trim() ? a.baseline.trim() : "baseline";
  const root = project.root;
  const runs = benchRuns(project);
  const taken = new Set(runs.map((x) => x.label));
  const hasBaseline = runs.some((x) => x.label === base && x.report);
  const gains = new Map(r.findings.filter((f) => f.fix && f.gain).map((f) => [f.id, f.gain]));
  const tasks = [];
  const add = (t) => tasks.push({ n: tasks.length + 1, ...t });
  if (!hasBaseline && r.plan.steps.length) {
    taken.add(base);
    add({ kind: "measure", title: `Measure the baseline before the first fix`, calls: [{ tool: "optimizer_bench", args: { project: root, label: base } }], expected: "frame times, hitches, draw calls and memory to judge every fix against", note: "Needs Godot 4 (pass godot or set GODOT). Without it, skip the measure steps and rely on the audit's numbers." });
  }
  for (const s of r.plan.steps) {
    const fix = s.args.fix;
    if (STRUCTURAL.has(fix)) add({ kind: "commit", title: `Commit to git before ${fix} (structural)`, command: `git add -A && git commit -m "before ${fix}"`, note: "So the step is easy to review and to take back." });
    const gain = [...new Set(s.settles.map((id) => gains.get(id)).filter(Boolean))];
    add({
      kind: "fix",
      title: s.title,
      ...(s.optional ? { optional: true, when: s.when } : {}),
      ...(s.matters ? { matters: true } : {}),
      call: { tool: s.tool, args: s.args },
      cli: s.cli,
      expected: gain.length ? `${EFFECT[fix]} (${gain.join("; ")})` : EFFECT[fix],
      risk: s.risk,
      risk_note: RISK_NOTE[fix],
      settles: s.settles,
    });
    const label = freeLabel(taken, `after-${fix}`);
    taken.add(label);
    add({
      kind: "measure",
      title: `Measure ${fix} and compare with ${base}`,
      calls: [
        { tool: "optimizer_bench", args: { project: root, label, ...(REIMPORT.has(fix) ? { reimport: true } : {}), ...(fix === "origin" ? { mode: "fly" } : {}) } },
        { tool: "optimizer_compare", args: { project: root, baseline: base, run: label } },
      ],
      expected: KEEP,
      ...(fix === "origin" ? { note: `Compare a fly run with a fly run: measure ${base} in mode fly too.` } : {}),
    });
  }
  for (const id of r.plan.manual) add({ kind: "manual", title: `Change by hand: ${id}`, call: { tool: "optimizer_explain", args: { topic: id } }, expected: "the finding is gone from the next optimizer_audit" });
  if (tasks.length) add({ kind: "verify", title: "Audit again and write the report", calls: [{ tool: "optimizer_audit", args: { project: root } }, { tool: "optimizer_report", args: { project: root } }], expected: "the settled findings are gone; the report lists the fixes kept with before and after" });
  const out = { project: root, target: r.project.target, score: r.score, findings: r.counts, ...(r.plan.measured ? { measured: r.plan.measured } : {}), tasks };
  if (!tasks.length) out.note = "Nothing to plan: the audit has no finding with a fix and none to change by hand.";
  if (format === "markdown") out.markdown = planMarkdown(out);
  return out;
}

// Text a project names (scene paths in titles) inside Markdown: no code span that ends early, one line.
const tick = (v) => `\`${String(v).replace(/`/g, "'").replace(/\r?\n/g, " ")}\``;
const plain = (v) => String(v).replace(/\r?\n/g, " ").replace(/([\\`*_[\]<>|])/g, "\\$1");
// The project folder is a local path: a checklist for a pull request must not carry it.
const callText = (c) => tick(`${c.tool} ${JSON.stringify(Object.fromEntries(Object.entries(c.args).filter(([k]) => k !== "project")))}`);

export function planMarkdown(p) {
  const c = p.findings;
  const L = ["## Optimization plan", "", `Target ${plain(p.target)}, score ${p.score}/100: ${c.high} high, ${c.medium} medium, ${c.low} low findings.`, ""];
  if (p.measured) L.push(`Measured (baseline run): ${plain(p.measured.text)}`, "");
  if (!p.tasks.length) L.push("Nothing to do: no finding has a fix, and none is left to change by hand.");
  for (const t of p.tasks) {
    L.push(`- [ ] **${t.n}. ${plain(t.title)}**${t.optional ? " (optional)" : ""}${t.matters ? " (matters for the measured bound)" : ""}`);
    if (t.call) L.push(`  - Call: ${callText(t.call)}`);
    for (const x of t.calls ?? []) L.push(`  - Call: ${callText(x)}`);
    if (t.command) L.push(`  - Run: ${tick(t.command)}`);
    if (t.expected) L.push(`  - Expect: ${plain(t.expected)}`);
    if (t.risk_note) L.push(`  - Risk (${plain(t.risk)}): ${plain(t.risk_note)}`);
    if (t.when) L.push(`  - When: ${plain(t.when)}`);
    if (t.note) L.push(`  - Note: ${plain(t.note)}`);
  }
  return L.join("\n") + "\n";
}

function text(r) {
  if (r.markdown) return r.markdown.replace(/\n$/, "");
  const L = [`Plan for ${r.project} (target ${r.target}, score ${r.score}/100): ${r.tasks.length} steps`];
  if (r.measured) L.push(`Measured (baseline run): ${r.measured.text}`);
  for (const t of r.tasks) {
    L.push("", `${t.n}. [${t.kind}] ${t.title}${t.optional ? "  (optional)" : ""}${t.matters ? "  (matters for the measured bound)" : ""}`);
    for (const x of [t.call, ...(t.calls ?? [])].filter(Boolean)) L.push(`   ${x.tool} ${JSON.stringify(x.args)}`);
    if (t.cli) L.push(`   ${t.cli}`);
    if (t.command) L.push(`   ${t.command}`);
    if (t.expected) L.push(`   expect: ${t.expected}`);
    if (t.risk_note) L.push(`   risk (${t.risk}): ${t.risk_note}`);
    if (t.note) L.push(`   note: ${t.note}`);
  }
  if (r.note) L.push("", r.note);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_plan",
    title: "The plan as a checklist",
    description:
      "The audit's plan as a ready task list, to run top to bottom: a baseline measurement when there is none, then for every fix a git commit step when it is structural (instancing, partition, origin), the fix as the exact optimizer_fix call (also as a command line), what it should change, the risk note from the rules of thumb, and the measure step after it (optimizer_bench with a free label, reimport after textures, lods, audio and install, then optimizer_compare, and when to keep or undo). Findings without a fix follow as manual steps with their optimizer_explain call, and a final audit and report. format tasks (default) returns the steps as JSON; format markdown adds the same list with checkboxes and no local paths, for a pull request or issue body. Needs no Godot; it changes nothing.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "plan", positional: ["project"], summary: "the audit's plan as a checklist with every call (--format markdown)" },
    handler: planTasks,
    text,
    exitCode: () => 0,
  },
];

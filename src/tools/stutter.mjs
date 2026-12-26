// optimizer_stutter: the frame times of a saved run and the cause of every hitch. Reads a report, runs nothing.
import { Project, OptimizerError } from "../project.mjs";
import { loadReport } from "../bench.mjs";
import { analyzeStutter } from "../stutter.mjs";
import { benchRuns } from "./history.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    run: { type: "string", description: "Label of the optimizer_bench run to read (default: the newest)." },
    fps: { type: "integer", minimum: 1, maximum: 1000, description: "A frame rate to add to the budgets (30, 60, 90, 120, 144 and 240 are always there), a whole number from 1 to 1000." },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "How many hitches to list, longest first, a whole number from 1 to 200 (default 10). The causes count all of them." },
  },
  additionalProperties: false,
};

function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_stutter");
  const limit = intInput(a.limit, "limit", { min: 1, max: 200, dflt: 10 });
  const fps = intInput(a.fps, "fps", { min: 1, max: 1000, dflt: null });
  const project = new Project(a.project ?? ".");
  const label = a.run ?? benchRuns(project).filter((r) => r.report).at(-1)?.label;
  if (!label) throw new OptimizerError("No benchmark run to read.", 'Run optimizer_bench with mode "fly" and 1000 frames or more first.');
  const { report, file } = loadReport(project, label);
  const r = analyzeStutter(report, { limit, budgetFps: fps });
  const top = r.causes[0];
  return {
    run: a.run ?? label,
    ...r,
    setup: { engine: report.engine, renderer: report.renderer, adapter: report.adapter, resolution: report.resolution, mode: report.mode },
    report_file: file,
    next: top ? `optimizer_explain {"topic": "${top.explain}"}; after the change measure again in the same mode and read that run.` : report.mode === "fly" ? "Nothing to fix here. A longer flight (more frames) finds rarer hitches." : 'optimizer_bench {"mode": "fly", "frames": 1000}: hitches show while moving.',
  };
}

export function text(r) {
  const t = r.frame_times;
  const v = (x) => (x === null ? "-" : x);
  const L = [`${r.run}: ${r.text}`, "", `frame ms   p50 ${t.ms.p50}   p90 ${t.ms.p90}   p95 ${t.ms.p95}   p99 ${v(t.ms.p99)}   p99.9 ${v(t.ms.p99_9)}   max ${t.ms.max}`, `fps        mean ${t.mean_fps}   1% low ${v(t.low_1_percent_fps)}   0.1% low ${v(t.low_0_1_percent_fps)}`, "", "budget            missed        longest run of misses"];
  for (const b of t.budgets) L.push(`${String(b.fps).padStart(3)} fps ${String(b.budget_ms).padStart(6)} ms ${String(b.missed_percent).padStart(6)}%  ${String(b.longest_streak).padStart(6)} frames`);
  for (const c of r.causes) {
    L.push("", `${c.hitches} x ${c.what} (${c.confidence === "none" ? "no evidence" : c.confidence}): ${c.lost_ms} ms lost, longest ${c.longest_ms} ms${c.repeats ? `, every ${c.repeats.every_frames} frames` : ""}`, `    ${c.change}`);
  }
  if (r.hitches.length) L.push("", "longest hitches:");
  for (const h of r.hitches) L.push(`  frame ${h.frame}: ${h.ms} ms, ${h.cause}${h.pos ? `, at ${h.pos.join(", ")}` : ""}`);
  for (const n of r.notes) L.push(`note: ${n}`);
  L.push(`next: ${r.next}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_stutter",
    title: "Frame times and the cause of every hitch",
    description:
      "Reads a saved optimizer_bench run frame by frame. Frame times: p50 to p99.9, 1% and 0.1% lows, and for 30 to 240 fps how many frames missed the budget and the longest run of misses. Hitches: for each long frame the part that holds the extra time (script, physics, CPU rendering, GPU, waiting in the draw), narrowed by what changed in that frame (pipelines compiled, nodes added or freed, resources loaded, video memory, streaming), grouped by cause with the time lost, whether they come back in a rhythm (a timer), and what to change. confidence is measured (the part was timed), likely (the part was timed, the event is what changed in that frame) or none: a hitch no part explains is unknown. Run optimizer_bench in fly mode with 1000 frames or more first. Runs nothing itself.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "stutter", positional: ["project"], summary: "frame times of a run and the cause of every hitch (--run label)" },
    handler,
    text,
    exitCode: () => 0,
  },
];

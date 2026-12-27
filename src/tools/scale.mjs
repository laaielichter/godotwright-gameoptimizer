// optimizer_scale: how much of each kind of thing this machine handles within a frame budget.
import { scale, KINDS } from "../scale.mjs";
import { OptimizerError } from "../project.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    kinds: { type: "array", items: { type: "string" }, description: `Which kinds to test, of ${Object.keys(KINDS).join(", ")} (default: all; headless: nodes, process and bodies).` },
    fps: { type: "integer", minimum: 1, maximum: 1000, description: "The frame rate the frame has to fit, a whole number from 1 to 1000 (default 60)." },
    max_count: { type: "integer", minimum: 100, maximum: 1000000, description: "Largest step, a whole number from 100 to 1000000 (default 1000000; nodes stop at 500000)." },
    max_mb: { type: "integer", minimum: 64, maximum: 65536, description: "Never start a step that would need more memory than this (default 4096, and never more than half of what is free)." },
    seconds: { type: "integer", minimum: 5, maximum: 3600, description: "Time for each kind, a whole number from 5 to 3600 (default 60)." },
    frames: { type: "integer", minimum: 5, maximum: 10000, description: "Frames measured in each step (default 30)." },
    headless: { type: "boolean", description: "Draw nothing: nodes, scripts and bodies only make sense then." },
    renderer: { type: "string", enum: ["forward_plus", "mobile", "gl_compatibility"], description: "Rendering method (default: Forward+)." },
    godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
  },
  additionalProperties: false,
};

async function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_scale");
  const kinds = a.kinds?.length ? [...new Set(a.kinds)] : undefined;
  const wrong = (kinds ?? []).filter((k) => !Object.hasOwn(KINDS, k));
  if (wrong.length) throw new OptimizerError(`No kind "${wrong[0]}" to test.`, `Kinds: ${Object.keys(KINDS).join(", ")}.`);
  const fps = intInput(a.fps, "fps", { min: 1, max: 1000, dflt: 60 });
  const r = await scale({ kinds, budgetMs: 1000 / fps, maxCount: a.max_count, maxMb: a.max_mb, seconds: a.seconds, frames: a.frames, headless: a.headless, renderer: a.renderer, godot: a.godot });
  const one = r.runs[0];
  return {
    budget_ms: Math.round(100000 / fps) / 100,
    fps,
    machine: { processor: one.processor, processors: one.processors, adapter: one.adapter || null, engine: one.engine, headless: one.headless, software_renderer: r.software },
    kinds: r.kinds,
    memory_limit_mb: r.memory_limit_mb,
    notes: r.notes,
    next: "optimizer_census counts what your game has of each: compare. Many meshes and few instances is what the instancing and partition fixes change.",
  };
}

const n = (v) => v.toLocaleString("en-US");
export function text(r) {
  const L = [`within ${r.budget_ms} ms (${r.fps} fps) on ${r.machine.processor || "this processor"}${r.machine.headless ? ", headless" : `, ${r.machine.adapter}`}, Godot ${r.machine.engine}:`, ""];
  for (const k of r.kinds) L.push(`  ${k.fits.bound === "at_least" ? "at least " : k.fits.bound === "below" ? "fewer than " : "about "}${n(k.fits.count)} ${k.what}`);
  for (const k of r.kinds) {
    L.push("", `${k.kind}:       count      nodes   frame ms   build ms        MB      draws`);
    for (const s of k.steps) L.push(`  ${[n(s.count).padStart(14), n(s.nodes).padStart(10), String(s.frame_ms_p50).padStart(10), String(s.build_ms).padStart(10), String(s.memory_mb).padStart(9), n(s.draw_calls).padStart(10)].join(" ")}`);
    L.push(`  stopped: ${k.stopped}`);
  }
  L.push("");
  for (const x of r.notes) L.push(`note: ${x}`);
  L.push(`next: ${r.next}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_scale",
    title: "How much this machine can handle",
    description:
      "A scale test of the machine, not of a game: in an empty project of its own it adds more and more nodes, nodes with a script, meshes, GPU instances and physics bodies (1,000 up to 500,000 nodes or 1,000,000 instances) and measures frame time, build time, memory and draw calls at each step. Returns how many of each fit in the frame at the wanted fps: about (between two measured steps), at least (every step fitted) or fewer than. Nodes and GPU instances are kept apart. It stops when a frame takes four times the budget, when its time is over, and before a step that would need more memory than the limit (at most half of what is free). Use it to set budgets for a target machine and to see what a node costs against an instance. Needs Godot 4.",
    inputSchema,
    // Works in a temporary folder that is removed; a project is neither needed nor touched.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "scale", positional: [], summary: "how many nodes, meshes, instances and bodies this machine handles in a frame (--fps 60)" },
    handler,
    text,
    exitCode: () => 0,
  },
];

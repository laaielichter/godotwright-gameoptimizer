// optimizer_bisect: which commit made the game slower.
import { bisect, BISECT_METRICS } from "../bisect.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  required: ["good"],
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    good: { type: "string", description: "A commit, tag or branch where the game was still fast. Must be an ancestor of bad." },
    bad: { type: "string", description: "A commit where it is slow (default HEAD). Changes that are not committed are not measured." },
    metric: { type: "string", enum: BISECT_METRICS, description: "What got worse (default frame_p50). nodes and static_mem also work headless; draw_calls, primitives, video_mem and texture_mem need a display." },
    runs: { type: "integer", minimum: 1, maximum: 50, description: "Runs per commit, a whole number from 1 to 50 (default 5). Frame times need 4 or more to prove anything; counts such as nodes need 2." },
    min_effect: { type: "number", minimum: 0, maximum: 1000, description: "A change of at most this many percent is not a regression (default 5)." },
    max_commits: { type: "integer", minimum: 1, maximum: 200, description: "Measure at most this many commits between the two ends (default 20). Running again goes on from there." },
    scene: { type: "string", description: "Scene to measure (default: the main scene of each commit)." },
    mode: { type: "string", enum: ["stations", "fly"], description: "stations (default) or fly, as in optimizer_bench." },
    route: { type: "string", description: "Route file for every commit (default: one made from the bad commit)." },
    frames: { type: "integer", minimum: 1, maximum: 1000000, description: "Frames per run, a whole number of at least 1 (default 300)." },
    headless: { type: "boolean", description: "No rendering: script, physics, nodes and memory only." },
    resolution: { type: "string", description: 'Window size, e.g. "1920x1080".' },
    renderer: { type: "string", enum: ["forward_plus", "mobile", "gl_compatibility"], description: "Rendering method for every run (default: the project's)." },
    name: { type: "string", description: "Name of the search (default bisect). The same name and settings go on with an interrupted one." },
    godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
  },
  additionalProperties: false,
};

async function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_bisect");
  const r = await bisect(a.project ?? ".", { good: a.good, bad: a.bad, metric: a.metric, runs: intInput(a.runs, "runs", { min: 1, max: 50, dflt: 5 }), minEffect: a.min_effect, maxCommits: intInput(a.max_commits, "max_commits", { min: 1, max: 200, dflt: 20 }), scene: a.scene, mode: a.mode, route: a.route, frames: intInput(a.frames, "frames", { min: 1, max: 1000000, dflt: 300 }), headless: a.headless, resolution: a.resolution, renderer: a.renderer, name: a.name, godot: a.godot });
  const next = { found: `Read that commit (git show ${r.suspects?.[0]?.short}). After a fix, prove it with optimizer_experiment {"action": "measure"} before and after.`, "narrowed down": "Read the commits listed, or give more runs.", "stopped at the budget": "Call it again with the same inputs and a larger max_commits.", "no regression proven": "Take an older good commit, another metric, or more runs.", "not measured": "Pick another metric, or measure with a display." }[r.verdict];
  return { ...r, next };
}

export function text(r) {
  const L = [r.text, "", `good  ${r.good.short}  ${r.good.date}  ${r.good.value}  ${r.good.subject}`];
  for (const t of r.tested ?? []) L.push(`  ${t.side.padEnd(8)}${t.short}  ${t.date}  ${t.value ?? "-"}  ${t.subject}${t.why ? ` (${t.why})` : ""}`);
  L.push(`bad   ${r.bad.short}  ${r.bad.date}  ${r.bad.value}  ${r.bad.subject}`);
  if (r.evidence) L.push("", `${r.evidence.metric}: ${r.evidence.before} -> ${r.evidence.after}${r.evidence.change_percent === null ? "" : ` (${r.evidence.change_percent > 0 ? "+" : ""}${r.evidence.change_percent}%)`}, ${r.evidence.exact ? "the same in every run" : `p ${r.evidence.p}`}, ${r.runs} runs per commit, ${r.commits} commits in the range`);
  if (r.suspects?.length > 1) L.push("", "one of:", ...r.suspects.map((s) => `  ${s.short}  ${s.date}  ${s.subject}`));
  if (r.files?.length) L.push("", `files it changed (${r.files_total}):`, ...r.files.map((f) => `  ${f}`));
  L.push("", `next: ${r.next}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_bisect",
    title: "Find the commit that made the game slower",
    description:
      "Searches the git history between a good and a bad commit for the one that made a metric worse (frame time, hitches, draw calls, memory, nodes). It checks out commits in a clone of its own under .gameoptimizer/bisect/, so your working tree, branch and index are never touched, measures each several times on one route, and halves the range. The regression itself is proven first; without proof it says so and searches nothing. A commit counts as good or bad only when the runs prove it; one that does not start or stays unclear is stepped around, and the answer is then a range. Returns the commit with its files, and every measurement. An interrupted search goes on with what it measured. Runs the game's code of those commits. Needs Godot 4 and git; takes minutes per commit.",
    inputSchema,
    // Writes its clone, samples and result under .gameoptimizer/bisect/; reads the repository, changes nothing in it.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "bisect", positional: ["good", "project"], summary: "find the commit that made the game slower (--metric frame_p50 --bad HEAD)" },
    handler,
    text,
    exitCode: (r) => (r.verdict === "found" || r.verdict === "no regression proven" ? 0 : 1),
  },
];

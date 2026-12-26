// optimizer_popin: what appears or vanishes in view on a flight through the running game.
import { popin, analyzePopin } from "../popin.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    scene: { type: "string", description: "Scene to fly through (default: the main scene)." },
    label: { type: "string", description: "Name of the report (default popin). A run with the same label replaces it." },
    baseline: { type: "string", description: "Label of an earlier flight to compare with: same route, speed, seconds and min_size." },
    speed: { type: "number", minimum: 0.1, maximum: 2000, description: "Metres per second along the route (default 30). About 2 on foot, 5 running, 30 in a car, 70 in a helicopter, 250 in a jet." },
    seconds: { type: "number", minimum: 1, maximum: 1800, description: "Game time to fly at most (default 60). The flight takes at least as long in real time." },
    min_size: { type: "number", minimum: 0.05, maximum: 50, description: "Smallest height on screen that counts, in percent of the screen's height (default 1: about 11 pixels at 1080p)." },
    route: { type: "string", description: "Route file to fly instead of the generated one: {stations:[{pos:[x,y,z], look_at:[x,y,z]}, ...]}. Needed for a world built from code." },
    renderer: { type: "string", enum: ["forward_plus", "mobile", "gl_compatibility"], description: "Rendering method for this run (default: the project's). Only Forward+ fades visibility ranges." },
    headless: { type: "boolean", description: "Default true: the objects are followed, nothing is drawn. false runs the game with its window." },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "How many kinds of pop-in to list, a whole number from 1 to 100 (default 10)." },
    reimport: { type: "boolean", description: "Import the project before the run." },
    godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
  },
  additionalProperties: false,
};

async function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_popin");
  const limit = intInput(a.limit, "limit", { min: 1, max: 100, dflt: 10 });
  const r = await popin(a.project ?? ".", { scene: a.scene, label: a.label, baseline: a.baseline, speed: a.speed, seconds: a.seconds, minSize: a.min_size, route: a.route, renderer: a.renderer, headless: a.headless, reimport: a.reimport, godot: a.godot });
  const p = r.report;
  const found = analyzePopin(p, { limit });
  const notes = [];
  if (p.flown_m < p.route_m * 0.95) notes.push(`Flew ${p.flown_m} of the route's ${p.route_m} m: more seconds or a higher speed cover the rest.`);
  if (p.realtime_ratio > 1.15) notes.push(`The flight took ${p.realtime_ratio} times as long as in play, so loading had more time than it will have: pop-in from streaming can be worse than this.`);
  if (p.stopped_early) notes.push(`The flight stopped after ${p.events.length} events: there is more. Fix the largest groups first, or raise min_size.`);
  if (!p.objects) notes.push("No mesh was in the tree at the end of the flight: check the scene and the route.");
  const c = r.comparison;
  return {
    label: r.label,
    text: found.objects ? `${found.objects} objects popped in or out of view in ${p.flown_m} m at ${p.speed} m/s, the largest ${found.largest_percent}% of the screen high` : `Nothing popped in or out of view in ${p.flown_m} m at ${p.speed} m/s (from ${p.min_size_percent}% of the screen high)`,
    ...(c ? { comparison: c } : {}),
    objects: found.objects,
    per_100_m: found.per_100_m,
    groups: found.groups,
    groups_total: found.groups_total,
    not_counted: { swapped_for_a_stand_in: p.swaps, faded: p.fades, hidden_behind_something: p.hidden, too_small: p.too_small },
    flight: { scene: p.scene, engine: p.engine, method: p.method, headless: p.headless, speed: p.speed, seconds: p.game_seconds, flown_m: p.flown_m, route_m: p.route_m, realtime_ratio: p.realtime_ratio, min_size_percent: p.min_size_percent, objects_in_tree: p.objects },
    method: "computed from the objects of the running game with the engine's visibility rules, not from pictures",
    notes: [...notes, ...(p.warnings ?? [])],
    errors: r.errors,
    report_file: r.file,
    next: found.objects ? `Change one group, then optimizer_popin {"label": "after", "baseline": "${r.label}"} with the same speed and seconds.` : "Fly at the highest speed the player can reach too: streaming that keeps up on foot may not in a car or a plane.",
  };
}

export function text(r) {
  const L = [r.text];
  if (r.comparison) L.push(r.comparison.objects ? `against ${r.comparison.baseline}: ${r.comparison.verdict} (${r.comparison.objects[0]} -> ${r.comparison.objects[1]} objects)` : `against ${r.comparison.baseline}: ${r.comparison.verdict}, ${r.comparison.why}`);
  for (const g of r.groups) L.push("", `${g.objects} x ${g.what}: ${g.kind === "appear" ? "appears" : "vanishes"} (${g.cause}), up to ${g.largest_percent}% of the screen at ${g.distance} m`, `    at ${g.pos.join(", ")}, frame ${g.frame}: ${g.example}`, `    ${g.change}`);
  if (r.groups_total > r.groups.length) L.push("", `... ${r.groups_total - r.groups.length} more kinds (--limit)`);
  const n = r.not_counted;
  L.push("", `not counted: ${n.swapped_for_a_stand_in} swapped for a stand-in or LOD, ${n.faded} faded, ${n.hidden_behind_something} hidden behind something, ${n.too_small} too small`);
  for (const x of r.notes) L.push(`note: ${x}`);
  for (const x of r.errors) L.push(`error: ${x}`);
  L.push(`next: ${r.next}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_popin",
    title: "Find pop-in on a flight through the world",
    description:
      "Flies a camera along a route through the running game and reports every object that appears or vanishes while it is in view: what it is, how large on screen, at what distance, where, why (visibility range, streaming, far plane, a script) and what to change. A LOD or stand-in that takes over, a fade, and what is hidden behind opaque meshes do not count. It follows objects with the engine's visibility rules instead of comparing pictures, so it needs no display or GPU. Pass speed for how the player moves, and baseline to compare with an earlier flight (exit code 1 when there is more pop-in). Needs Godot 4. Lights, shadows, particles, GridMap cells and importer mesh LODs are not looked at.",
    inputSchema,
    // Writes its report under .gameoptimizer/popin/ and Godot's import cache when there is none.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "popin", positional: ["project"], summary: "fly through the running game and list what pops in or out of view (--speed 30)" },
    handler,
    text,
    exitCode: (r) => (r.comparison && r.comparison.verdict !== "better" && r.comparison.verdict !== "same" ? 1 : 0),
  },
];

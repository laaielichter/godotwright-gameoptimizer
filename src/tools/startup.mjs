// optimizer_startup: how long the game takes to start, phase by phase, over several launches.
import { startup, PHASES } from "../startup.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    label: { type: "string", description: "Name of this measurement (default startup). A new one with the same label replaces it." },
    baseline: { type: "string", description: "Label of an earlier measurement to compare with. 4 launches or more on both sides can prove a difference." },
    runs: { type: "integer", minimum: 1, maximum: 50, description: "How many times to launch the game, a whole number from 1 to 50 (default 3)." },
    until_scene: { type: "string", description: "Keep watching until the game has changed to this scene (a boot scene that goes to a menu or a world), at most 60 seconds." },
    seconds: { type: "number", minimum: 0, maximum: 600, description: "Watch the game for this long after its start, to see scene changes (default 1)." },
    renderer: { type: "string", enum: ["forward_plus", "mobile", "gl_compatibility"], description: "Rendering method for this run (default: the project's)." },
    headless: { type: "boolean", description: "No window and no picture: engine, autoloads, scene loading and streaming only." },
    reimport: { type: "boolean", description: "Import the project before the first launch." },
    godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
  },
  additionalProperties: false,
};

async function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_startup");
  const runs = intInput(a.runs, "runs", { min: 1, max: 50, dflt: 3 });
  const r = await startup(a.project ?? ".", { label: a.label, baseline: a.baseline, runs, untilScene: a.until_scene, seconds: a.seconds, renderer: a.renderer, headless: a.headless, reimport: a.reimport, godot: a.godot });
  const s = r.summary;
  const m = s.marks;
  const [what, end] = m.streaming_settled ? ["the world around the start is loaded", m.streaming_settled] : m.first_picture ? ["the first picture", m.first_picture] : ["the first frame (headless: no picture)", m.first_frame];
  const notes = [];
  if (r.runs > 1) notes.push(`The first launch took ${r.first_ms} ms, the later ones ${r.later_ms} ms. Files and shaders are in caches after the first; a first launch on a player's PC is slower than any of these.`);
  if (!s.exact) notes.push("This Godot binary does not report its own start-up times (an export template): the engine and the autoloads could not be told apart.");
  if (!m.first_picture) notes.push("Nothing was drawn (headless or no display): the time to the first picture is not measured.");
  notes.push("Measured in the project folder with a debug build: an exported game reads a pack and starts differently. Compare before and after, not with a store build.");
  const largest = s.largest ? { phase: s.largest, ...s.phases[s.largest], what: PHASES[s.largest].name, change: PHASES[s.largest].change } : null;
  return {
    label: r.label,
    text: `${end.median_ms} ms to ${what} (median of ${r.runs})${largest ? `; most of the game's part goes to ${largest.what}: ${largest.median_ms} ms` : ""}`,
    ...(r.comparison ? { comparison: r.comparison } : {}),
    runs: r.runs,
    phases: s.phases,
    marks: m,
    scenes: s.scenes,
    largest,
    setup: { engine: r.report.engine, renderer: r.report.renderer, adapter: r.report.adapter, headless: r.report.display?.headless === true },
    notes: [...notes, ...r.warnings],
    errors: r.errors,
    next: `optimizer_audit: its load/ findings name the files that load before the first frame. After a change: optimizer_startup {"label": "after", "baseline": "${r.label}", "runs": ${Math.max(r.runs, 5)}}.`,
  };
}

export function text(r) {
  const L = [r.text];
  const c = r.comparison;
  if (c) L.push(c.why ? `against ${c.baseline}: ${c.verdict}, ${c.why}` : `against ${c.baseline}: ${c.verdict} (${c.before_ms} -> ${c.after_ms} ms${c.p === null ? "" : `, p ${c.p}`})${c.note ? `. ${c.note}` : ""}`);
  L.push("", "phase                                    median      min      max");
  for (const [k, v] of Object.entries(r.phases)) L.push(`${PHASES[k].name.padEnd(38)} ${v ? [v.median_ms, v.min_ms, v.max_ms].map((x) => String(x).padStart(8)).join(" ") : "not measured"}`);
  if (r.scenes.length) L.push("", "scenes (ms since the engine started):");
  for (const s of r.scenes) L.push(`  ${String(s.median_ms).padStart(8)}  ${s.scene || "(made by code)"}`);
  if (r.largest) L.push("", `${r.largest.change}`);
  for (const n of r.notes) L.push(`note: ${n}`);
  for (const e of r.errors) L.push(`error: ${e}`);
  L.push(`next: ${r.next}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_startup",
    title: "Measure how the game starts",
    description:
      "Launches the game several times and measures its start: the engine, the autoloads, loading the main scene, the first picture, and streaming in the world around the start, each as the median, shortest and longest of the launches, and the moment of every scene change (boot, menu, world). It names the largest part that is the game's own and what to change. With baseline it compares with an earlier measurement and says better or worse only when the launches prove it (4 or more on both sides). until_scene waits for a scene the game changes to. Without a display on Linux it uses xvfb; headless leaves the picture out. Needs Godot 4; the project is not changed.",
    inputSchema,
    // Writes its reports under .gameoptimizer/startup/ and Godot's import cache when there is none.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    cli: { command: "startup", positional: ["project"], summary: "launch the game several times and time each phase of its start (--runs 3)" },
    handler,
    text,
    exitCode: (r) => (r.comparison && (r.comparison.verdict === "worse" || r.comparison.verdict === "not comparable") ? 1 : 0),
  },
];

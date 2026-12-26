// Pop-in: flies through the running game with runtime/tools/go_popin.gd and says which objects appear or vanish in
// view, why, and what to change. The detector looks at objects, not at pixels, so no display is needed.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Project, OptimizerError } from "./project.mjs";
import { findGodot, givenRoute, importProject, routeFor, runProcess, wrapDisplay } from "./bench.mjs";

export const POPIN_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "tools", "go_popin.gd");
const r1 = (v) => Math.round(v * 10) / 10;
export const cleanLabel = (v, dflt) => {
  const label = String(v ?? dflt).replace(/[^A-Za-z0-9_.-]/g, "_");
  if (/^\.*$/.test(label)) throw new OptimizerError(`--label ${JSON.stringify(v)} is not a name.`, "Use letters, digits, - and _.");
  return label;
};
const folder = (project) => join(project.root, ".gameoptimizer", "popin");

/** What an object is called in a group: its mesh or scene file, else its name without the numbers. */
const kindOf = (e) => (e.mesh ? String(e.mesh).replace(/^res:\/\//, "") : String(e.node).split("/").at(-1).replace(/@/g, "").replace(/\d+/g, "#"));

/** What to change for a cause, with the numbers of the group. */
function advice(cause, g, report) {
  const streamer = (report.streamers ?? []).find((s) => String(g.example).startsWith(`${s.path}/`));
  if (cause === "visibility range") {
    // Size on screen falls with the distance, so the range that hides it at the smallest size counted follows.
    const range = Math.ceil(Math.max(...g.events.map((e) => (e.distance * e.size_percent) / report.min_size_percent)));
    return `Its visibility range ends (or begins) while it is still ${r1(g.largest_percent)}% of the screen high. Raise visibility_range_end to about ${range} m, or give it a LOD that takes over there. On Forward+ visibility_range_fade_mode with an end margin fades it instead.`;
  }
  if (streamer && g.back_after_frames) {
    return `${streamer.path} takes it out and its stand-in comes ${g.back_after_frames} ${g.back_after_frames === 1 ? "frame" : "frames"} later, so it blinks. The runtime kit does this no more since 0.6: update the game's copy with optimizer_fix install.`;
  }
  if (streamer) {
    return g.kind === "vanish"
      ? `${streamer.path} unloads it in view with nothing in its place. Raise unload_radius, or give the chunk a stand-in (lod_scene in the manifest; optimizer_fix partition writes them for parts that are large enough).`
      : `${streamer.path} brings it in while it is already in view. Raise load_radius or look_ahead_seconds, or give the chunk a stand-in (lod_scene in the manifest).`;
  }
  if (cause === "entered the tree") return "The game adds it while it is in view: build it farther away or behind the camera, or start earlier in the direction the player moves.";
  if (cause === "left the tree") return "The game frees it while it is in view: free it farther away, or only when it is behind the camera.";
  if (cause === "far plane") return "It crosses the camera's far plane at this size: raise Camera3D.far, or let fog hide it before that distance.";
  if (cause === "visibility parent") return "Its visibility parent and it do not meet: the parent's visibility_range_begin and this node's visibility_range_end should be the same distance, or the parent should fade its dependencies.";
  return "A script turns visible on or off while it is in view: do it at a larger distance.";
}

const BLINK_FRAMES = 60;

/**
 * Marks what vanished and came back in the same place within a second (`back`, in frames): a blink, which has another
 * cure than an object that stays away.
 */
function markBlinks(events) {
  const appears = events.filter((e) => e.kind === "appear" && e.pos);
  const from = new Map();
  const cell = (p) => p.map((v) => Math.round(v / 2)).join(",");
  for (const e of appears) from.set(cell(e.pos), [...(from.get(cell(e.pos)) ?? []), e.frame]);
  for (const e of events) {
    if (e.kind !== "vanish" || !e.pos) continue;
    const next = (from.get(cell(e.pos)) ?? []).filter((f) => f > e.frame && f - e.frame <= BLINK_FRAMES);
    if (next.length) e.back = Math.min(...next) - e.frame;
  }
}

/** Groups the events of a report by what popped and why, worst first. */
export function analyzePopin(report, { limit = 10 } = {}) {
  const groups = new Map();
  const events = (report.events ?? []).map((e) => ({ ...e }));
  markBlinks(events);
  for (const e of events) {
    const key = `${e.kind}|${e.cause}|${kindOf(e)}`;
    const g = groups.get(key) ?? { kind: e.kind, cause: e.cause, what: kindOf(e), objects: 0, largest_percent: 0, distance: 0, frame: 0, pos: null, example: "", events: [] };
    g.objects += e.objects;
    g.events.push(e);
    if (e.size_percent > g.largest_percent) Object.assign(g, { largest_percent: e.size_percent, distance: e.distance, frame: e.frame, pos: e.pos, example: e.node });
    groups.set(key, g);
  }
  const list = [...groups.values()].sort((a, b) => b.largest_percent * Math.sqrt(b.objects) - a.largest_percent * Math.sqrt(a.objects));
  const objects = list.reduce((a, g) => a + g.objects, 0);
  const out = list.slice(0, limit).map((g) => {
    // Streaming adds one MultiMesh for many objects, so only the largest of them has a position: one is enough.
    const back = g.events.filter((e) => e.back).map((e) => e.back).sort((a, b) => a - b);
    if (back.length) g.back_after_frames = back[back.length >> 1];
    const change = advice(g.cause, g, report);
    const { events, ...rest } = g;
    return { ...rest, change };
  });
  return { objects, largest_percent: list.length ? Math.max(...list.map((g) => g.largest_percent)) : 0, per_100_m: report.flown_m > 0 ? r1((objects / report.flown_m) * 100) : null, groups: out, groups_total: list.length };
}

/** What two flights must share to be compared: the way, the speed, how long, the threshold, the scene. */
const setupOf = (r) => ({ route: r.route_id, speed: r.speed, frames: r.frames_planned ?? r.frames, min_size_percent: r.min_size_percent, scene: r.scene, method: r.method });

export function comparePopin(before, after, name) {
  const [a, b] = [setupOf(before), setupOf(after)];
  const differs = Object.keys(a).filter((k) => a[k] !== b[k]);
  if (differs.length) return { baseline: name, verdict: "not comparable", why: `the flights differ in ${differs.join(", ")}: fly both the same way` };
  if (before.stopped_early && after.stopped_early) return { baseline: name, verdict: "not comparable", why: "both flights stopped at the most events a report holds: raise min_size or fly fewer seconds" };
  const [x, y] = [analyzePopin(before).objects, analyzePopin(after).objects];
  return { baseline: name, verdict: x === y ? "same" : y < x ? "better" : "worse", objects: [x, y], change_percent: x > 0 ? r1(((y - x) / x) * 100) : null };
}

export function loadPopin(project, label) {
  const file = join(folder(project), `${cleanLabel(label)}.json`);
  if (!existsSync(file)) throw new OptimizerError(`No pop-in report "${label}".`, "Run optimizer_popin with that label first.");
  try {
    const report = JSON.parse(readFileSync(file, "utf8"));
    if (report && Array.isArray(report.events)) return report;
  } catch {
    /* told below */
  }
  throw new OptimizerError(`The pop-in report "${label}" is damaged.`, "Run optimizer_popin with that label again.");
}

export async function popin(root, o = {}) {
  const project = root instanceof Project ? root : new Project(root);
  const label = cleanLabel(o.label, "popin");
  // Read before the flight: a missing baseline is told at once, and a run may replace its own baseline's file.
  const base = o.baseline ? loadPopin(project, o.baseline) : null;
  const godot = findGodot(o.godot);
  const scene = o.scene ? project.rel(o.scene) : project.mainScene;
  if (!scene || !project.exists(scene)) throw new OptimizerError(scene ? `Scene not found in the project: ${o.scene ?? scene}` : "No scene to fly through.", "Pass `scene`, or set a main scene in the project.");
  const route = o.route ? givenRoute(project, o.route) : routeFor(project, scene, { mode: "fly" });
  if (!(route.route?.stations?.length >= 2)) {
    throw new OptimizerError("There is no route to fly: the scene file has too few 3D objects to make one from (a world built from code, or a 2D scene).", 'Pass `route`, a JSON file with at least two stations: {"stations": [{"pos": [x, y, z], "look_at": [x, y, z]}, ...]}.');
  }
  if (o.reimport || !existsSync(join(project.root, ".godot", "imported"))) {
    const imported = await importProject(project, godot);
    if (!imported.ok) throw new OptimizerError(`The import before the flight failed: ${imported.reason}`, imported.output_tail);
  }
  const dir = folder(project);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(project.root, ".gameoptimizer", ".gdignore"), "", { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const out = join(dir, `${label}.json`);
  const fresh = join(dir, `${label}.json.new`);
  rmSync(fresh, { force: true });
  const seconds = o.seconds ?? 60;
  const args = ["--path", project.root, "--fixed-fps", "60"];
  if (o.renderer) args.push("--rendering-method", o.renderer);
  args.push("-s", POPIN_SCRIPT, "--", `--go-popin=${fresh}`, `--go-route=${route.file}`, `--go-scene=res://${scene}`, `--go-speed=${o.speed ?? 30}`, `--go-seconds=${seconds}`, `--go-min-size=${o.minSize ?? 1}`);
  if (o.renderer) args.push(`--go-renderer=${o.renderer}`);
  const [cmd, full] = wrapDisplay(godot, args, o.headless ?? true);
  const run = await runProcess(cmd, full, { timeoutMs: o.timeoutMs ?? 180_000 + seconds * 15_000 });
  let written = null;
  try {
    written = readFileSync(fresh, "utf8");
  } catch {
    /* told below */
  }
  // The game's script wrote it beside the last report, which stays when a flight fails.
  rmSync(fresh, { force: true });
  if (written === null) {
    const lines = run.out.split("\n").filter((l) => l.trim() && !/ALSA|snd_|audio/i.test(l));
    throw new OptimizerError(`The flight wrote no report${run.timedOut ? " (timed out: fewer seconds, or a smaller scene)" : ` (exit code ${run.code})`}.`, [...lines.filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l)).slice(0, 10), ...lines.slice(-12)].join("\n"));
  }
  const report = JSON.parse(written);
  if (report.error) throw new OptimizerError(`Pop-in: ${report.error}.`);
  report.route_id = createHash("sha256").update(JSON.stringify(route.route.stations)).digest("hex").slice(0, 12);
  writeFileSync(out, JSON.stringify(report, null, 1));
  const errors = [...new Set(run.out.split("\n").filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l) && !/alsa|audio|pulse|status < 0|at exit|never freed|leaked at exit|still in use/i.test(l)))].slice(0, 10);
  return { file: out, label, report, errors, comparison: base ? comparePopin(base, report, o.baseline) : null };
}

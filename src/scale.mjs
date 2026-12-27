// How many nodes, meshes, instances, scripts and bodies this machine draws or runs within a frame budget: a scale test
// in an empty project of its own (runtime/tools/go_scale.gd), with limits on time and memory.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OptimizerError } from "./project.mjs";
import { findGodot, runProcess, wrapDisplay } from "./bench.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "tools", "go_scale.gd");
export const KINDS = {
  nodes: { what: "plain Node3D nodes", steps: [1000, 10000, 50000, 100000, 250000, 500000] },
  process: { what: "nodes with an empty _process", steps: [1000, 10000, 50000, 100000, 250000] },
  meshes: { what: "MeshInstance3D nodes, all in view", steps: [1000, 10000, 50000, 100000, 250000] },
  instances: { what: "GPU instances in MultiMeshes of 10,000 (not nodes)", steps: [1000, 10000, 100000, 250000, 500000, 1000000] },
  bodies: { what: "RigidBody3D bodies that never sleep", steps: [100, 500, 1000, 2500, 5000, 10000] },
};
const SOFTWARE = /llvmpipe|lavapipe|softpipe|swiftshader|swrast|microsoft basic render/i;
const r2 = (v) => Math.round(v * 100) / 100;
// Two significant digits: a point between two measured steps is no more exact than that.
const rough = (v) => {
  if (!(v > 0)) return 0;
  const unit = 10 ** Math.max(Math.floor(Math.log10(v)) - 1, 0);
  return Math.floor(v / unit) * unit;
};

/** Without drawing, meshes and instances cost nothing worth measuring. */
export const HEADLESS_KINDS = ["nodes", "process", "bodies"];

/**
 * How many fit in `budget` ms. Between the last step that fits and the first that does not the frame time is taken to
 * grow in a straight line. {count, exact: "between"}; "at_least" when every measured step fits; "below" when none.
 */
export function fits(steps, budget) {
  const over = steps.findIndex((s) => s.frame_ms_p50 > budget);
  if (over < 0) return { count: steps.at(-1).count, bound: "at_least" };
  if (over === 0) return { count: steps[0].count, bound: "below" };
  const [a, b] = [steps[over - 1], steps[over]];
  const part = (budget - a.frame_ms_p50) / (b.frame_ms_p50 - a.frame_ms_p50);
  return { count: rough(a.count + (b.count - a.count) * part), bound: "between", from: a.count, to: b.count };
}

/** What a scale run says, per kind and against each other. */
export function analyzeScale(runs, budget) {
  const software = runs.some((r) => SOFTWARE.test(String(r.adapter)) || r.adapter_type === 4);
  const kinds = runs.map((r) => ({
    kind: r.kind,
    what: KINDS[r.kind].what,
    fits: fits(r.steps, budget),
    ...(r.steps.length ? { memory_kb_each: r2((r.steps.at(-1).memory_mb * 1024) / r.steps.at(-1).count) } : {}),
    steps: r.steps,
    stopped: r.stopped,
  }));
  const notes = [];
  if (runs[0].headless) notes.push("Headless: nothing was drawn. The numbers are what the tree, the scripts and the physics cost; meshes and instances cost almost nothing here and much more with a display.");
  else if (software) notes.push("Software renderer: drawing ran on the CPU. What meshes and instances cost here says nothing about a real GPU; nodes, scripts and bodies do count for this CPU.");
  notes.push("One kind at a time, in an otherwise empty scene, with boxes of 12 triangles and one shared material: an upper limit. A real game has all of them at once, and heavier meshes.");
  if (kinds.some((k) => k.kind === "bodies")) notes.push(`Bodies are measured with ${runs.find((r) => r.kind === "bodies").physics_engine} with one physics tick in every frame, awake and apart: bodies in a pile cost more, sleeping ones almost nothing.`);
  return { kinds, software, notes };
}

export async function scale({ kinds, budgetMs = 1000 / 60, maxCount = 1_000_000, maxMb, seconds = 60, frames = 30, headless = false, renderer, godot: given } = {}) {
  const godot = findGodot(given);
  kinds ??= headless ? HEADLESS_KINDS : Object.keys(KINDS);
  // At most half of what is free now, so the test never pushes the machine into swapping.
  const limit = Math.min(maxMb ?? 4096, Math.max(Math.floor(freemem() / 1048576 / 2), 64));
  const dir = mkdtempSync(join(tmpdir(), "go-scale-"));
  try {
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="Scale test"\n');
    const runs = [];
    for (const kind of kinds) {
      const steps = KINDS[kind].steps.filter((n) => n <= maxCount);
      if (!steps.length) steps.push(maxCount);
      const out = join(dir, `${kind}.json`);
      const args = ["--path", dir];
      if (renderer) args.push("--rendering-method", renderer);
      // A fixed step: no sleeping between frames, and every frame holds exactly one physics tick.
      args.push("--fixed-fps", "60", "--resolution", "1280x720", "-s", SCRIPT, "--", `--go-scale=${out}`, `--go-kind=${kind}`, `--go-steps=${steps.join(",")}`, `--go-budget-ms=${budgetMs}`, `--go-max-mb=${limit}`, `--go-seconds=${seconds}`, `--go-frames=${frames}`);
      const [cmd, full] = wrapDisplay(godot, args, headless);
      const r = await runProcess(cmd, full, { timeoutMs: seconds * 4000 + 60_000 });
      if (!existsSync(out)) {
        const lines = r.out.split("\n").filter((l) => l.trim() && !/ALSA|snd_|audio/i.test(l));
        throw new OptimizerError(`The scale test of ${kind} wrote no report${r.timedOut ? " (timed out: fewer seconds or a lower max_count)" : ` (exit code ${r.code})`}.`, [...lines.filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l)).slice(0, 8), ...lines.slice(-8)].join("\n"));
      }
      runs.push(JSON.parse(readFileSync(out, "utf8")));
    }
    return { runs, memory_limit_mb: limit, ...analyzeScale(runs, budgetMs) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

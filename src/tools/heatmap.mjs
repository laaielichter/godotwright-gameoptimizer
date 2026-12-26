// optimizer_heatmap: what a run measured, per cell of the world, beside what the files predict. Runs nothing.
import { Project, OptimizerError } from "../project.mjs";
import { loadReport } from "../bench.mjs";
import { loadPopin } from "../popin.mjs";
import { heatmap, LAYERS } from "../heatmap.mjs";
import { benchRuns } from "./history.mjs";
import { refuseUnknown, intInput, enumInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    run: { type: "string", description: "Label of the optimizer_bench run to map (default: the newest). Fly mode covers the most ground." },
    popin: { type: "string", description: "Label of an optimizer_popin report to put on the same map." },
    layer: { type: "string", enum: Object.keys(LAYERS), description: "What the map and the ranking show (default frame_ms): frame_ms (p95), lost_ms (hitches), draw_calls, triangles, memory, nodes, streaming or popin." },
    cell_size: { type: "number", minimum: 1, maximum: 10000, description: "Cell size in metres (default 64)." },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "How many of the worst cells to list, a whole number from 1 to 200 (default 10)." },
    cells: { type: "boolean", description: "Also return every measured cell. Default false." },
  },
  additionalProperties: false,
};

function handler(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_heatmap");
  const limit = intInput(a.limit, "limit", { min: 1, max: 200, dflt: 10 });
  const layer = enumInput(a.layer, "layer", Object.keys(LAYERS), a.popin && !a.run ? "popin" : "frame_ms");
  const project = new Project(a.project ?? ".");
  const label = a.run ?? benchRuns(project).filter((r) => r.report?.series).at(-1)?.label;
  if (!label) throw new OptimizerError("No benchmark run to map.", 'Run optimizer_bench with mode "fly" first.');
  const { all, ...r } = heatmap(project, loadReport(project, label).report, { cellSize: a.cell_size ?? 64, layer, limit, popin: a.popin ? loadPopin(project, a.popin) : null });
  return { run: label, ...(a.popin ? { popin: a.popin } : {}), ...r, ...(a.cells ? { cells: all } : {}) };
}

export function text(r) {
  const L = [`${r.run}: ${r.text}`];
  const frame = (map) => map.split("\n").map((l) => `  |${l}`);
  if (r.measured.map) L.push("", `MEASURED, ${r.unit} (' .:-=+*#%@' from none to the highest; top left is x ${r.corner[0]}, z ${r.corner[1]}):`, ...frame(r.measured.map));
  if (r.predicted) L.push("", `PREDICTED from the scene file, relative cost:`, ...frame(r.predicted.map));
  if (r.compared) L.push("", `rank correlation ${r.compared.rank_correlation ?? "-"} over ${r.compared.cells} cells: ${r.compared.text}`);
  if (r.measured.worst.length) L.push("", "worst cells (x, z of the centre):");
  for (const c of r.measured.worst) {
    const parts = [];
    if (c.frame_ms) parts.push(`p95 ${c.frame_ms.p95} ms (${c.frames} frames${c.frame_ms.few ? ", few" : ""})`);
    if (c.draw_calls) parts.push(`${c.draw_calls} draws`);
    if (c.hitches) parts.push(`${c.hitches} hitches, ${c.lost_ms} ms lost (${Object.keys(c.causes).join(", ")})`);
    if (c.popin_objects) parts.push(`${c.popin_objects} objects popped, up to ${c.popin_largest_percent}%`);
    L.push(`  ${c.center.join(", ")}: ${parts.join("; ")}`);
  }
  for (const n of r.notes) L.push(`note: ${n}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_heatmap",
    title: "Measured cost on a map of the world",
    description:
      "Lays a saved optimizer_bench run over the ground: per cell the frame times (p50, p95, max), hitches with the time lost and their causes, draw calls, triangles, video memory, nodes and frames with a load under way, by where the camera was; with popin also the objects that popped in or out of view, by where they were. Returns a text map of one layer, the worst cells with their position, and next to it, never mixed in, the cost the scene file predicts for the same cells, with the rank correlation of the two: a low one means the time goes to something the files do not show. Runs nothing; measure with optimizer_bench in fly mode first.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "heatmap", positional: ["project"], summary: "a measured run on a map of the world, beside the prediction (--layer frame_ms)" },
    handler,
    text,
    exitCode: () => 0,
  },
];

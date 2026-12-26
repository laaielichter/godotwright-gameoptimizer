// What was measured, laid over the world: the frames of a benchmark run, its hitches and the pop-in of a flight per
// cell of the ground, beside (never mixed with) the cost the files predict.
import { OptimizerError } from "./project.mjs";
import { analyzeStutter } from "./stutter.mjs";
import { World } from "./world.mjs";
import { buildCostMap, renderCostMap } from "./costmap.mjs";

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const r2 = (v) => Math.round(v * 100) / 100;
const pick = (sorted, q) => sorted[Math.min(Math.floor(sorted.length * q), sorted.length - 1)];
const FEW = 5; // frames in a cell below which its p95 says little

/** What a map can show: [reader of a cell, name, needs a display]. More is worse for each. */
export const LAYERS = {
  frame_ms: [(c) => c.frame_ms?.p95 ?? null, "frame time p95 (ms)"],
  lost_ms: [(c) => (c.hitches ? c.lost_ms : null), "time lost to hitches (ms)"],
  draw_calls: [(c) => c.draw_calls || null, "draw calls (average)"],
  triangles: [(c) => c.triangles || null, "triangles (average)"],
  memory: [(c) => c.video_mem_mb || null, "video memory (MB, highest)"],
  nodes: [(c) => c.nodes || null, "nodes in the tree (highest)"],
  streaming: [(c) => c.streaming_frames || null, "frames with a load under way"],
  popin: [(c) => c.popin_objects || null, "objects that popped in or out of view"],
};

/** Puts the frames of a run in cells of `size` metres by where the camera was. */
export function measuredCells(report, popin, size) {
  const s = report.series;
  const cells = new Map();
  const at = (pos) => {
    const [x, z] = [Math.floor(pos[0] / size), Math.floor(pos[2] / size)];
    const key = `${x},${z}`;
    if (!cells.has(key)) cells.set(key, { x, z, center: [(x + 0.5) * size, (z + 0.5) * size], frames: 0, ms: [], draws: 0, tris: 0, video_mem_mb: 0, nodes: 0, streaming_frames: 0, hitches: 0, lost_ms: 0, causes: {}, popin_objects: 0, popin_largest_percent: 0 });
    return cells.get(key);
  };
  for (let i = 0; i < s.frame_ms.length; i++) {
    if (!Array.isArray(s.pos?.[i])) continue;
    const c = at(s.pos[i]);
    c.frames++;
    c.ms.push(s.frame_ms[i]);
    c.draws += s.draw_calls?.[i] ?? 0;
    c.tris += s.primitives?.[i] ?? 0;
    c.video_mem_mb = Math.max(c.video_mem_mb, s.video_mem_mb?.[i] ?? 0);
    c.nodes = Math.max(c.nodes, s.nodes?.[i] ?? 0);
    if ((s.streamer_loading?.[i] ?? 0) > 0) c.streaming_frames++;
  }
  for (const h of analyzeStutter(report, { limit: Infinity }).hitches) {
    if (!h.pos) continue;
    const c = at(h.pos);
    c.hitches++;
    c.lost_ms += h.evidence.extra_ms;
    c.causes[h.cause] = (c.causes[h.cause] ?? 0) + 1;
  }
  // Where the object was that popped, not where the camera was: that is the place to change.
  for (const e of popin?.events ?? []) {
    if (!Array.isArray(e.pos)) continue;
    const c = at(e.pos);
    c.popin_objects += e.objects;
    c.popin_largest_percent = Math.max(c.popin_largest_percent, e.size_percent);
  }
  return [...cells.values()].map(({ ms, draws, tris, ...c }) => {
    const sorted = [...ms].sort((a, b) => a - b);
    return { ...c, lost_ms: r2(c.lost_ms), frame_ms: sorted.length ? { p50: r2(pick(sorted, 0.5)), p95: r2(pick(sorted, 0.95)), max: r2(sorted.at(-1)), ...(sorted.length < FEW ? { few: true } : {}) } : null, draw_calls: c.frames ? Math.round(draws / c.frames) : 0, triangles: c.frames ? Math.round(tris / c.frames) : 0 };
  });
}

/** The cells as a map that renderCostMap can draw: indices from 0, one value per cell. */
function asMap(cells, value, size, box) {
  return { cellSize: size, columns: box[2] - box[0] + 1, rows: box[3] - box[1] + 1, cells: cells.map((c) => ({ x: c.x - box[0], z: c.z - box[1], value: value(c) ?? 0 })) };
}

/**
 * The heat map of a run. `layer` picks what the text map and the ranking show. The prediction (when the scene can be
 * read) is a map of its own in the same frame, and `compared` says how well the two agree on the order of the cells.
 */
export function heatmap(project, report, { cellSize = 64, layer = "frame_ms", popin = null, limit = 10, predict = true } = {}) {
  if (!report?.series) throw new OptimizerError("This run has no frame series: it was measured by an older probe.", "Measure again with optimizer_bench (same label).");
  const [value, name] = LAYERS[layer];
  const cells = measuredCells(report, popin, cellSize);
  const notes = [];
  if (!cells.length) throw new OptimizerError("The run has no camera positions, so nothing can be put on a map.", 'A 3D scene measured with optimizer_bench {"mode": "fly"} has them.');
  let predicted = null;
  if (predict) {
    try {
      const scene = String(report.scene ?? "").replace(/^res:\/\//, "") || project.mainScene;
      const flat = new World(project).flatten(scene);
      const map = flat.objects.length ? buildCostMap(flat.objects, { cellSize }) : null;
      // The cost map's grid starts at the world's corner: each of its cells goes to the measured cell of its centre.
      if (map) {
        const by = new Map();
        for (const c of map.cells) {
          const [x, z] = [Math.floor(c.center[0] / cellSize), Math.floor(c.center[1] / cellSize)];
          const old = by.get(`${x},${z}`);
          if (!old || old.load < c.load) by.set(`${x},${z}`, { x, z, load: c.load, triangles: c.viewTriangles, draws: c.viewDraws });
        }
        predicted = [...by.values()];
      }
    } catch {
      notes.push("The scene could not be read from its file (a world built from code): no prediction beside the measurement.");
    }
  }
  const all = [...cells, ...(predicted ?? [])];
  const box = all.reduce((b, c) => [Math.min(b[0], c.x), Math.min(b[1], c.z), Math.max(b[2], c.x), Math.max(b[3], c.z)], [Infinity, Infinity, -Infinity, -Infinity]);
  const seen = cells.filter((c) => c.frames > 0);
  const worst = cells.filter((c) => isNum(value(c))).sort((a, b) => value(b) - value(a));
  if (!worst.length) {
    const why = { popin: popin ? "nothing popped" : "no pop-in report was given: run optimizer_popin and pass its label as popin", lost_ms: "the run has no hitches", streaming: "nothing was loading" }[layer] ?? "the run did not measure it (headless runs draw nothing)";
    notes.push(`Nothing to show for ${name}: ${why}.`);
  }
  if (report.mode === "stations") notes.push("Measured standing at stations: only their cells have values. A run in fly mode covers the way between them.");
  if (seen.some((c) => c.frame_ms.few)) notes.push(`Cells with fewer than ${FEW} frames are marked few: one slow frame decides their p95. More frames or larger cells help.`);
  let compared = null;
  if (predicted && ["frame_ms", "draw_calls", "triangles"].includes(layer)) {
    const by = new Map(predicted.map((c) => [`${c.x},${c.z}`, c]));
    const pairs = seen.filter((c) => isNum(value(c)) && by.has(`${c.x},${c.z}`)).map((c) => [value(c), by.get(`${c.x},${c.z}`)[layer === "frame_ms" ? "load" : layer === "draw_calls" ? "draws" : "triangles"]]);
    if (pairs.length >= 8) {
      const rho = spearman(pairs);
      compared = { cells: pairs.length, rank_correlation: rho, text: rho === null ? "one of the two does not vary over these cells" : rho >= 0.6 ? "the prediction orders these cells much as the measurement does" : rho >= 0.3 ? "the prediction agrees with the measurement only in part" : "the prediction does not explain this measurement: something the files do not show costs the time here" };
    } else notes.push(`Only ${pairs.length} measured cells have a prediction: too few to say whether the two agree (8 are needed).`);
  }
  return {
    layer,
    unit: name,
    cell_size: cellSize,
    text: worst.length ? `${name}: highest at ${worst[0].center.join(", ")} (x, z): ${value(worst[0])}, over ${seen.length} measured cells of ${cellSize} m` : `${name}: nothing to show`,
    measured: { cells: seen.length, map: worst.length ? renderCostMap(asMap(cells, value, cellSize, box), "value") : null, worst: worst.slice(0, limit) },
    predicted: predicted ? { cells: predicted.length, what: "relative cost from the scene file (near-weighted triangles, draws and shadowed lights), not milliseconds", map: renderCostMap(asMap(predicted, (c) => c.load, cellSize, box), "value") } : null,
    ...(compared ? { compared } : {}),
    corner: [box[0] * cellSize, box[1] * cellSize],
    notes,
    all: cells,
  };
}

/** Spearman's rank correlation of pairs, with average ranks for ties; null when one side does not vary. */
export function spearman(pairs) {
  const ranks = (values) => {
    const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (let i = 0; i < order.length; ) {
      let j = i;
      while (j < order.length && order[j][0] === order[i][0]) j++;
      for (let k = i; k < j; k++) out[order[k][1]] = (i + j - 1) / 2;
      i = j;
    }
    return out;
  };
  const [a, b] = [ranks(pairs.map((p) => p[0])), ranks(pairs.map((p) => p[1]))];
  const mean = (pairs.length - 1) / 2;
  let [ab, aa, bb] = [0, 0, 0];
  for (let i = 0; i < pairs.length; i++) {
    ab += (a[i] - mean) * (b[i] - mean);
    aa += (a[i] - mean) ** 2;
    bb += (b[i] - mean) ** 2;
  }
  return aa > 0 && bb > 0 ? Math.round((ab / Math.sqrt(aa * bb)) * 100) / 100 : null;
}

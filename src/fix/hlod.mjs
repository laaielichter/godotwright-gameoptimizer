// HLOD: turns the stand-ins the partition fix wrote (one MultiMesh per mesh, with the original triangles and
// materials) into one light mesh per chunk. Godot does the geometry (runtime/tools/go_hlod.gd) in a temporary folder;
// everything that lands in the project goes through the transaction, so a dry run and undo work as for any fix.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ResourceFile, makeSection } from "../godot/tscn.mjs";
import { OptimizerError } from "../project.mjs";
import { findGodot, runProcess } from "../bench.mjs";
import { existsSync } from "node:fs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "runtime", "tools", "go_hlod.gd");
const REF = /\b(ExtResource|SubResource)\("([^"]+)"\)/g;
const MATERIAL = `[gd_resource type="StandardMaterial3D" format=3]

[resource]
vertex_color_use_as_albedo = true
vertex_color_is_srgb = true
`;

const manifestsOf = (project) => project.ext(".json").filter((f) => f.endsWith(".gostream.json"));

/** Removes the resources of a scene that nothing in it refers to any more. */
function dropUnused(file) {
  for (;;) {
    const used = new Set();
    for (const s of file.sections) for (const p of s.props) for (const m of p.raw.matchAll(REF)) used.add(`${m[1]}:${m[2]}`);
    const before = file.sections.length;
    file.sections = file.sections.filter((s) => !(s.tag === "ext_resource" && !used.has(`ExtResource:${s.attrs.id}`)) && !(s.tag === "sub_resource" && !used.has(`SubResource:${s.attrs.id}`)));
    if (file.sections.length === before) return;
  }
}

/** The stand-in scene with its baked parts replaced by the joined mesh. The parts that kept a node stay as they are. */
function hlodScene(text, item, mesh, material, range) {
  const file = new ResourceFile(text);
  const baked = new Set(item.baked);
  const gone = file.sections.filter((s) => s.tag === "node" && s.attrs.parent === "." && baked.has(String(s.attrs.name)));
  const shadow = gone.some((s) => (s.get("cast_shadow") ?? 1) !== 0);
  const layers = gone.map((s) => s.get("layers") ?? 1);
  file.sections = file.sections.filter((s) => !gone.includes(s));
  dropUnused(file);
  file.reindex();
  const meshId = file.newExtId("mesh");
  file.addResourceSection(makeSection("ext_resource", { type: "ArrayMesh", path: `res://${mesh}`, id: meshId }));
  const materialId = file.newExtId("mat");
  file.addResourceSection(makeSection("ext_resource", { type: "Material", path: `res://${material}`, id: materialId }));
  const node = makeSection("node", { name: "Hlod", type: "MeshInstance3D", parent: "." });
  if (range) {
    node.set("visibility_range_end", String(range.end));
    node.set("visibility_range_end_margin", String(range.margin));
  }
  if (layers.every((l) => l === layers[0]) && layers[0] !== 1) node.set("layers", String(layers[0]));
  node.set("material_override", `ExtResource("${materialId}")`);
  if (!shadow) node.set("cast_shadow", "0");
  node.set("mesh", `ExtResource("${meshId}")`);
  // How large its largest part is: optimizer_popin judges the joined mesh by that, not by the size of the whole chunk.
  node.set("metadata/go_part_radius", String(Math.round(item.part_radius * 100) / 100 || 0.01));
  file.sections.push(node);
  file.reindex();
  file.bumpLoadSteps();
  return file.toString();
}

/** The range of the joined mesh: as far as the part that is seen farthest, or none when one of them has none. */
function rangeOf(text, baked) {
  const file = new ResourceFile(text);
  let end = 0;
  let margin = 0;
  for (const s of file.sections) {
    if (s.tag !== "node" || !baked.includes(String(s.attrs.name))) continue;
    const e = s.get("visibility_range_end");
    if (typeof e !== "number" || e <= 0) return null;
    if (e > end) [end, margin] = [e, s.get("visibility_range_end_margin") ?? 0];
  }
  return end ? { end, margin } : null;
}

export async function fixHlod(project, tx, { pixels = 1, godot: given, timeoutMs = 1_800_000 } = {}) {
  const manifests = manifestsOf(project).map((path) => ({ path, data: JSON.parse(project.text(path)) }));
  const withStandIns = manifests.filter((m) => (m.data.chunks ?? []).some((c) => c.lod_scene));
  if (!withStandIns.length) return { error: "There are no stand-ins to work on: the hlod fix builds on the ones the partition fix writes. Run optimizer_fix partition first (with stand_ins, the default)." };
  const jobs = [];
  for (const m of withStandIns) {
    for (const chunk of m.data.chunks) {
      // One that has a source was made by this fix: a second run changes nothing. A new partition starts over.
      if (!chunk.lod_scene || chunk.lod_source) continue;
      const scene = project.rel(chunk.lod_scene);
      if (!project.exists(scene)) continue;
      jobs.push({ m, chunk, scene, name: String(jobs.length), near: Math.max(chunk.load_radius || m.data.load_radius || 0, 1) });
    }
  }
  if (!jobs.length) return { chunks: 0, message: "Every stand-in has its joined mesh already." };
  const godot = findGodot(given);
  if (!existsSync(join(project.root, ".godot", "imported"))) return { error: "The project is not imported yet, so Godot cannot read its meshes. Run optimizer_import first." };
  const temp = mkdtempSync(join(tmpdir(), "go-hlod-"));
  try {
    const [job, report] = [join(temp, "job.json"), join(temp, "report.json")];
    writeFileSync(job, JSON.stringify({ out: temp, report, pixels, items: jobs.map((j) => ({ name: j.name, scene: `res://${j.scene}`, near: j.near })) }));
    const r = await runProcess(godot, ["--headless", "--path", project.root, "-s", SCRIPT, "--", `--go-hlod=${job}`], { timeoutMs });
    if (!existsSync(report)) {
      const lines = r.out.split("\n").filter((l) => l.trim());
      throw new OptimizerError(`Godot built no meshes${r.timedOut ? " (timed out)" : ` (exit code ${r.code})`}. Nothing was written.`, [...lines.filter((l) => /^(SCRIPT ERROR|ERROR)/.test(l)).slice(0, 8), ...lines.slice(-8)].join("\n"));
    }
    const items = new Map(JSON.parse(readFileSync(report, "utf8")).items.map((i) => [i.name, i]));
    const total = { chunks: 0, triangles_before: 0, triangles_after: 0, draws_before: 0, draws_after: 0, mesh_bytes: 0 };
    const skipped = {};
    const skip = (why) => (skipped[why] = (skipped[why] ?? 0) + 1);
    const touched = new Set();
    for (const j of jobs) {
      const item = items.get(j.name);
      if (!item || item.error) {
        skip(item?.error ?? "no result");
        continue;
      }
      for (const k of item.kept) skip(`part kept: ${k.why}`);
      if (!item.file) continue;
      // Worth a mesh of its own only when it saves something: fewer draws, or a fifth of the triangles.
      if (item.surfaces_before < 2 && item.triangles_after > item.triangles_before * 0.8) {
        skip("chunk kept: one light surface already");
        continue;
      }
      const base = j.scene.replace(/_standin\.tscn$/, "").replace(/\.tscn$/, "");
      const [mesh, scene] = [`${base}_hlod.res`, `${base}_hlod.tscn`];
      const material = `${dirname(j.m.path)}/${basename(j.m.path, ".gostream.json")}/hlod_material.tres`;
      const text = project.text(j.scene);
      const bytes = readFileSync(item.file);
      tx.write(mesh, bytes);
      tx.write(material, MATERIAL);
      tx.write(scene, hlodScene(text, item, mesh, material, rangeOf(text, item.baked)));
      j.chunk.lod_source = j.chunk.lod_scene;
      j.chunk.lod_scene = `res://${scene}`;
      touched.add(j.m);
      total.chunks++;
      total.triangles_before += item.triangles_before;
      total.triangles_after += item.triangles_after;
      total.draws_before += item.surfaces_before;
      total.draws_after += 1;
      total.mesh_bytes += bytes.length;
    }
    for (const m of touched) tx.write(m.path, JSON.stringify(m.data, null, 1) + "\n");
    const { mesh_bytes, ...rest } = total;
    return {
      ...rest,
      mesh_mb: Math.round((mesh_bytes / 1048576) * 100) / 100,
      pixels,
      ...(Object.keys(skipped).length ? { skipped } : {}),
      note: total.chunks
        ? "Each stand-in is now one mesh with one colour per material. The parts keep their silhouette within the pixels given at the distance the stand-in is first seen; textures and normal maps are gone from it. Compare the pictures: when the hand-over shows, lower pixels or raise the partition's load_radius."
        : "No stand-in gained from a joined mesh.",
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

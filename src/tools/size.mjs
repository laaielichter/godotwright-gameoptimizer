// optimizer_size: what the build weighs, from the project's files (as an export preset packs them) or from the
// file table of a .pck. Read-only.
import { Project, OptimizerError } from "../project.mjs";
import { sizeReport, packReport, SIZE_TYPES } from "../size.mjs";
import { refuseUnknown, intInput } from "../inputs.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    preset: { type: "string", description: "Export preset to size, by its name in export_presets.cfg (any letter case). Default: the first preset; without presets, every resource." },
    pack: { type: "string", description: "Path of an exported .pck (or an executable with the pack embedded): report the real bytes in it instead of reading a project." },
    limit: { type: "integer", minimum: 1, maximum: 500, description: "How many of the largest files to list, a whole number from 1 to 500 (default 20)." },
    offset: { type: "integer", minimum: 0, description: "Skip this many of the largest files first, a whole number of 0 or more (default 0): the next page." },
  },
  additionalProperties: false,
};

export function size(a = {}) {
  refuseUnknown(inputSchema, a, "optimizer_size");
  const limit = intInput(a.limit, "limit", { min: 1, max: 500, dflt: 20 });
  const offset = intInput(a.offset, "offset", { min: 0, dflt: 0 });
  if (a.pack !== undefined) {
    if (typeof a.pack !== "string" || !a.pack.trim()) throw new OptimizerError(`--pack must be the path of a .pck file, got ${JSON.stringify(a.pack)}.`);
    if (a.preset !== undefined) throw new OptimizerError("--preset has no meaning with --pack: a pack is what one preset exported.", "Leave preset out, or leave pack out to size a preset of the project.");
    return packReport(a.pack.trim(), { limit, offset });
  }
  if (a.preset !== undefined && (typeof a.preset !== "string" || !a.preset.trim())) throw new OptimizerError(`--preset must be the name of an export preset, got ${JSON.stringify(a.preset)}.`);
  return sizeReport(new Project(a.project ?? "."), { preset: a.preset?.trim(), limit, offset });
}

const pad = (v, n) => String(v).padStart(n);
// Megabytes, or kilobytes below one: a small project must not read as "0 MB".
const human = (bytes) => (bytes >= 1048576 ? `${Math.round(bytes / 10485.76) / 100} MB` : `${Math.round(bytes / 102.4) / 10} KB`);

export function sizeText(r) {
  const what = r.pack ? `${r.pack} (pack format ${r.pack_format}, Godot ${r.engine})` : `${r.project}${r.preset ? `, preset ${r.preset}${r.platform ? ` (${r.platform})` : ""}` : ", every resource (no export presets)"}`;
  const L = [`${human(r.total_bytes)} in ${r.files} files: ${what}`];
  if (r.estimated.files) L.push(`  ${r.estimated.mb} MB of it is estimated (${r.estimated.files} files not imported yet)`);
  L.push("", "By type:");
  for (const t of SIZE_TYPES) if (r.by_type[t].files) L.push(`  ${t.padEnd(9)} ${pad(human(r.by_type[t].bytes), 12)}  ${pad(r.by_type[t].files, 6)} files`);
  L.push("", "By folder:");
  for (const g of r.by_folder.slice(0, 15)) L.push(`  ${pad(human(g.bytes), 12)}  ${pad(g.files, 6)} files  ${g.folder}`);
  if (r.by_folder.length > 15) L.push(`  ... ${r.by_folder.length - 15} more folders`);
  if (!r.largest.length) L.push("", r.largest_total ? `Largest: none (offset ${r.offset} is past the ${r.largest_total} files)` : "Largest: none");
  else L.push("", `Largest (${r.offset + 1} to ${r.offset + r.largest.length} of ${r.largest_total}):`);
  for (const x of r.largest) {
    L.push(`  ${pad(human(x.bytes), 12)}  ${x.type.padEnd(8)} ${x.file}${x.source ? `  (from ${x.source})` : ""}${x.estimated ? "  (estimated)" : ""}${x.encrypted ? "  (encrypted)" : ""}`);
    if (x.next) L.push(`              next: ${x.next.tool} ${JSON.stringify(Object.fromEntries(Object.entries(x.next.args).filter(([k]) => k !== "project")))}`);
  }
  if (r.duplicates.groups) {
    L.push("", `Same content shipped more than once: ${r.duplicates.groups} groups, ${r.duplicates.wasted_mb} MB to save`);
    for (const d of r.duplicates.list.slice(0, 10)) L.push(`  ${pad(d.wasted_mb, 10)} MB  ${d.files.join(" = ")}`);
  }
  if (r.unreferenced?.files) {
    L.push("", `Shipped, but nothing refers to them: ${r.unreferenced.files} files, ${r.unreferenced.mb} MB`);
    for (const u of r.unreferenced.list.slice(0, 10)) L.push(`  ${pad(u.mb, 10)} MB  ${u.file}`);
  }
  for (const n of r.notes) L.push("", `note: ${n}`);
  for (const n of r.next) L.push(n.tool ? `next: ${n.tool} ${JSON.stringify(Object.fromEntries(Object.entries(n.args).filter(([k]) => k !== "project")))}: ${n.why}` : `next: ${n.note}`);
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_size",
    title: "Build size report",
    description:
      "What the build weighs, with no Godot needed. From the project: the files an export preset packs (its export mode, include and exclude filters, .gdignore), each mapped to what ships: the imported artefact under .godot/imported when it exists, else an estimate from the .import settings and the image or WAV header, marked estimated. From pack: the file table of a Godot 4 .pck (pack format 2 and 3; an encrypted pack is refused), the real bytes. Returns bytes by type (textures, audio, models, scenes, scripts, shaders, fonts, other), by top-level folder, the largest files (limit, offset), files with the same content shipped twice, and for a project the shipped files nothing refers to. Large items carry next: the call that shrinks them (optimizer_fix textures with size_limit, optimizer_fix audio, optimizer_unused). Budgets size_mb_max, size_textures_mb_max, size_audio_mb_max and largest_file_mb_max in gameoptimizer.json make optimizer_check fail on growth.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: size,
    cli: { command: "size", positional: ["project"], summary: "build size by type and folder, largest files, duplicates (--pack game.pck)" },
    text: sizeText,
    exitCode: () => 0,
  },
];

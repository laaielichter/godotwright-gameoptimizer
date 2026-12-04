// What a build weighs. Two readers:
//   sizeReport(project): the files an export preset packs (deps.mjs presetContents: filters, .gdignore, text files),
//     each mapped to what ships: the imported artefact under .godot/imported when it is there, else an estimate
//     from the .import settings and the image or WAV header (marked `estimated`), else the file itself.
//   packReport(file): the directory of a Godot 4 .pck (pack format 2 and 3): the real bytes per file.
// Both give bytes by type, by top-level folder, the largest files and files with the same content shipped twice.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { OptimizerError } from "./project.mjs";
import { buildDeps, findUnused, presetContents, fileSize } from "./deps.mjs";
import { exportPresets as platformPresets } from "./analyze/targets.mjs";
import { imageInfo, vramBytes } from "./godot/image.mjs";
import { importedSize } from "./analyze/textures.mjs";
import { wavInfo, wavMemory, defaultCompressMode, COMPRESS } from "./analyze/audio.mjs";

export const SIZE_TYPES = ["textures", "audio", "models", "scenes", "scripts", "shaders", "fonts", "other"];
const MB = 1048576;
export const mb = (b) => Math.round((b / MB) * 100) / 100;

const EXT_TYPE = {};
const set = (type, exts) => exts.split(" ").forEach((e) => (EXT_TYPE[e] = type));
set("textures", "png jpg jpeg webp tga bmp dds ktx ktx2 exr hdr svg ctex ctex3d ctexarray ccube ccubearray stex image bitmap");
set("audio", "wav ogg mp3 sample oggvorbisstr mp3str oggstr");
set("models", "glb gltf fbx blend obj dae mesh");
set("scenes", "tscn scn");
set("scripts", "gd gdc gde cs dll gdextension");
set("shaders", "gdshader gdshaderinc shader");
set("fonts", "ttf otf woff woff2 fnt font fontdata");
const MODEL_SOURCE = /\.(glb|gltf|fbx|blend|obj|dae)-[0-9a-f]{32}\./i;

const extOf = (f) => {
  const name = f.slice(f.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
};
/** The type of a shipped file by its name; an artefact of a model (x.glb-<md5>.scn) is a model, not a scene. */
export function typeOf(file) {
  if (MODEL_SOURCE.test(file)) return "models";
  return EXT_TYPE[extOf(file)] ?? "other";
}
const topFolder = (f) => (f.includes("/") ? f.slice(0, f.indexOf("/") + 1) : "./");

// ---- the texture formats a platform ships ----------------------------------------------------------------------

const VARIANT = /\.(s3tc|bptc|etc2|astc)\.[a-z0-9]+$/i;
const DESKTOP = ["s3tc", "bptc"];
const MOBILE = ["etc2", "astc"];
/** The VRAM texture variants a preset's platform packs (the exporters' get_preset_features); null: every variant. */
function variantsOf(p) {
  if (!p) return null;
  const on = (key, dflt) => (p.option(key) === undefined ? dflt : p.option(key) === true);
  if (p.platform === "Android" || p.platform === "iOS" || p.platform === "visionOS") return MOBILE;
  if (p.platform === "Windows Desktop" || p.platform === "Linux" || p.platform === "Linux/X11") return [...(on("texture_format/s3tc_bptc", true) ? DESKTOP : []), ...(on("texture_format/etc2_astc", false) ? MOBILE : [])];
  if (p.platform === "Web") return [...(on("vram_texture_compression/for_desktop", true) ? DESKTOP : []), ...(on("vram_texture_compression/for_mobile", false) ? MOBILE : [])];
  return null;
}

// ---- one file ---------------------------------------------------------------------------------------------------

/** The imported artefacts a .import file names that exist on disk and that the platform packs: [{file, bytes}]. */
function artefacts(project, f, variants) {
  const text = project.text(`${f}.import`) ?? "";
  const out = [];
  for (const m of new Set([...text.matchAll(/"res:\/\/(\.?godot\/imported\/[^"]+)"/g)].map((x) => x[1]))) {
    const v = VARIANT.exec(m)?.[1].toLowerCase();
    if (v && variants && !variants.includes(v)) continue;
    try {
      const st = statSync(project.abs(m));
      if (st.isFile()) out.push({ file: m, bytes: st.size });
    } catch {
      /* not imported yet */
    }
  }
  return out;
}

/** An estimate of the imported size of an asset that was not imported yet: {bytes, how} or null. */
function estimate(project, f, imp, variants) {
  const importer = String(imp.importer ?? "");
  if (importer === "texture") {
    const info = imageInfo(project.abs(f));
    if (!info?.width) return null;
    const mode = imp.param("compress/mode") ?? 0;
    const size = importedSize(info.width, info.height, Number(imp.param("process/size_limit")) || 0);
    const scale = (size.width * size.height) / (info.width * info.height);
    const mipmaps = imp.param("mipmaps/generate") === true;
    const hdr = info.format === "exr" || info.format === "hdr";
    if (mode === 2) {
      // One copy per family of formats the platform packs (S3TC/BPTC, ETC2/ASTC); at least one.
      const copies = variants ? Math.max(1, (variants.includes("s3tc") ? 1 : 0) + (variants.includes("etc2") ? 1 : 0)) : 1;
      return { bytes: copies * vramBytes({ ...info, ...size }, { compressed: true, mipmaps, hdr, highQuality: imp.param("compress/high_quality") === true }), how: "VRAM-compressed size from the image header" };
    }
    if (mode === 3) return { bytes: vramBytes({ ...info, ...size }, { compressed: false, mipmaps, hdr, keepFormat: true }), how: "uncompressed size from the image header" };
    return { bytes: Math.round(info.bytes * scale), how: "the source file's size (stored as PNG or WebP)" };
  }
  if (importer === "wav") {
    const info = wavInfo(project.abs(f));
    if (!info?.importable) return null;
    const explicit = imp.param("compress/mode");
    const mode = typeof explicit === "number" ? explicit : (defaultCompressMode(project.engineVersion) ?? COMPRESS.pcm);
    const bytes = wavMemory(info, { mode, mono: imp.param("force/mono") === true, eightBit: imp.param("force/8_bit") === true, maxRate: imp.param("force/max_rate") === true ? Number(imp.param("force/max_rate_hz")) || 0 : 0 });
    return { bytes, how: `${mode === COMPRESS.pcm ? "PCM" : mode === COMPRESS.ima ? "IMA-ADPCM" : "QOA"} size from the WAV header` };
  }
  return null;
}

/** What one packed file ships: {file, type, bytes, basis: imported | estimated | source, ...}. */
function shippedItem(project, f, variants) {
  const imp = project.importOf(f);
  const type = typeOf(f);
  const item = { file: f, type, bytes: 0, basis: "source" };
  if (!imp || imp.importer === "keep") {
    item.bytes = fileSize(project, f) + (imp ? fileSize(project, `${f}.import`) : 0);
    item.hashOf = [f];
    return item;
  }
  if (imp.importer === "skip") return null;
  const remap = fileSize(project, `${f}.import`);
  const made = artefacts(project, f, variants);
  if (made.length) {
    item.basis = "imported";
    item.bytes = made.reduce((a, x) => a + x.bytes, 0) + remap;
    item.hashOf = made.map((x) => x.file);
    return item;
  }
  const est = estimate(project, f, imp, variants);
  item.basis = "estimated";
  item.estimated = true;
  item.bytes = (est?.bytes ?? fileSize(project, f)) + remap;
  item.how = est?.how ?? "the source file's size (not imported yet)";
  item.hashOf = [f];
  return item;
}

// ---- duplicates -------------------------------------------------------------------------------------------------

function hashFiles(project, files) {
  const h = createHash("sha1");
  for (const f of files) {
    try {
      h.update(readFileSync(project.abs(f)));
    } catch {
      return null;
    }
  }
  return h.digest("hex");
}

/** Groups of items with the same content: only items whose hashed files share a byte count are hashed. The .import
 * file is left out of that count: its size depends on the length of the file's name, not on the content. */
function duplicates(project, items) {
  const bySize = new Map();
  for (const it of items) {
    if (it.bytes <= 0) continue;
    const content = it.hashOf.reduce((a, f) => a + fileSize(project, f), 0);
    if (content <= 0) continue;
    const k = `${it.basis === "imported"}|${content}`;
    if (!bySize.has(k)) bySize.set(k, []);
    bySize.get(k).push(it);
  }
  const groups = new Map();
  for (const list of bySize.values()) {
    if (list.length < 2) continue;
    for (const it of list) {
      const hash = hashFiles(project, it.hashOf);
      if (!hash) continue;
      if (!groups.has(hash)) groups.set(hash, []);
      groups.get(hash).push(it);
    }
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([hash, list]) => {
      const bytes = Math.min(...list.map((x) => x.bytes));
      return { hash, bytes, files: list.map((x) => x.file).sort(), wasted_bytes: bytes * (list.length - 1) };
    })
    .sort((a, b) => b.wasted_bytes - a.wasted_bytes || a.files[0].localeCompare(b.files[0]));
}

// ---- the report -------------------------------------------------------------------------------------------------

function tally(items) {
  const byType = Object.fromEntries(SIZE_TYPES.map((t) => [t, { files: 0, bytes: 0 }]));
  const folders = new Map();
  for (const it of items) {
    byType[it.type].files++;
    byType[it.type].bytes += it.bytes;
    const k = it.folder ?? topFolder(it.file);
    const g = folders.get(k) ?? { folder: k, files: 0, bytes: 0 };
    g.files++;
    g.bytes += it.bytes;
    folders.set(k, g);
  }
  return {
    by_type: Object.fromEntries(Object.entries(byType).map(([t, v]) => [t, { files: v.files, mb: mb(v.bytes), bytes: v.bytes }])),
    by_folder: [...folders.values()].sort((a, b) => b.bytes - a.bytes || a.folder.localeCompare(b.folder)).map((g) => ({ folder: g.folder, files: g.files, mb: mb(g.bytes), bytes: g.bytes })),
  };
}

/** The preset a size report reads: by name (any letter case), else the first; null when the project has none. */
function pickPreset(project, graph, name) {
  const names = graph.presets.map((p) => p.name);
  if (name === undefined || name === null) return graph.presets.length ? 0 : -1;
  const i = names.findIndex((n) => n.toLowerCase() === String(name).toLowerCase());
  if (i < 0) throw new OptimizerError(`No export preset "${name}".`, names.length ? `Presets in export_presets.cfg: ${names.join(", ")}.` : "The project has no export_presets.cfg: leave preset out to count every resource.");
  return i;
}

const ALL = { name: null, filter: "all_resources", files: [], include: [], exclude: [], customized: {} };

/** The next call that shrinks an item, when a fix exists for it. */
function nextFor(project, it) {
  const args = (more) => ({ project: project.root, ...more });
  if (it.type === "textures") {
    const imp = project.importOf(it.file);
    const info = imp?.importer === "texture" ? imageInfo(project.abs(it.file)) : null;
    const limit = Number(imp?.param("process/size_limit")) || 0;
    if (info?.width && Math.max(info.width, info.height) > 2048 && !(limit > 0 && limit <= 2048)) {
      return { tool: "optimizer_fix", args: args({ fix: "textures", size_limit: 2048, dry_run: true }), why: `${info.width}x${info.height}: the textures fix caps textures used in 3D at size_limit (re-import after). A texture only used in 2D: set process/size_limit in its .import file.` };
    }
  }
  if (it.type === "audio" && extOf(it.file) === "wav") {
    const imp = project.importOf(it.file);
    const mode = typeof imp?.param("compress/mode") === "number" ? imp.param("compress/mode") : defaultCompressMode(project.engineVersion);
    const info = imp?.importer === "wav" && mode === COMPRESS.pcm ? wavInfo(project.abs(it.file)) : null;
    if (info?.importable && info.seconds >= 1) {
      const min = Math.min(10, Math.floor(info.seconds));
      return { tool: "optimizer_fix", args: args({ fix: "audio", ...(min < 10 ? { min_seconds: min } : {}), dry_run: true }), why: `${Math.round(info.seconds)} s of uncompressed PCM: the audio fix sets a compressed import mode (re-import after).` };
    }
  }
  return null;
}

/**
 * The size of what a preset packs. Options: preset (a name), limit and offset (the `largest` page).
 * Returns the totals in bytes and MB; `items` (every shipped file, largest first) is not enumerable.
 */
export function sizeReport(project, { preset, limit = 20, offset = 0 } = {}) {
  const graph = buildDeps(project);
  const index = pickPreset(project, graph, preset);
  const chosen = index < 0 ? ALL : graph.presets[index];
  const platform = index < 0 ? null : (platformPresets(project)[index] ?? null);
  const variants = variantsOf(platform);
  const packed = presetContents(project, graph, chosen).files;
  const items = [];
  for (const f of [...packed].sort()) {
    const it = shippedItem(project, f, variants);
    if (it) items.push(it);
  }
  items.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  const total = items.reduce((a, x) => a + x.bytes, 0);
  const estimated = items.filter((x) => x.estimated);
  const unusedAll = findUnused(project, graph).unused;
  const byFile = new Map(items.map((x) => [x.file, x]));
  const unreferenced = unusedAll.filter((u) => byFile.has(u.file)).map((u) => ({ file: u.file, bytes: byFile.get(u.file).bytes })).sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  const dup = duplicates(project, items);
  const page = items.slice(offset, offset + limit).map((it) => {
    const next = nextFor(project, it);
    return { file: it.file, type: it.type, mb: mb(it.bytes), bytes: it.bytes, basis: it.basis, ...(it.estimated ? { estimated: true, how: it.how } : {}), ...(next ? { next } : {}) };
  });
  const notes = ["Scenes, scripts and other files that are not imported are counted at their size on disk: the export may store them smaller (binary scenes, script tokens)."];
  if (estimated.length) notes.push(`${estimated.length} of ${items.length} files are not imported yet, so their size is an estimate from the .import settings and the file header: run optimizer_import for the real sizes.`);
  if (index < 0) notes.push("No export_presets.cfg: every resource the editor lists is counted, as a preset that exports all resources would pack it.");
  if (variants && !variants.length) notes.push(`Preset "${chosen.name}" packs no VRAM texture format: VRAM-compressed textures are left out of this count.`);
  const next = [];
  const unrefBytes = unreferenced.reduce((a, x) => a + x.bytes, 0);
  if (unreferenced.length) next.push({ tool: "optimizer_unused", args: { project: project.root, exclude_filter: true }, why: `${unreferenced.length} shipped files (${mb(unrefBytes)} MB) are referred to by nothing: review them, then delete them or add the exclude_filter it returns.` });
  for (const it of page) if (it.next && !next.some((n) => n.tool === it.next.tool && n.args.fix === it.next.args.fix)) next.push({ ...it.next, why: `${it.file}: ${it.next.why}` });
  if (dup.length) next.push({ note: `${dup.length} groups of files have the same content (${mb(dup.reduce((a, d) => a + d.wasted_bytes, 0))} MB shipped twice): keep one file of each group and point the scenes at it.` });
  const result = {
    project: project.root,
    preset: index < 0 ? null : chosen.name,
    ...(platform?.platform ? { platform: platform.platform } : {}),
    presets: graph.presets.map((p) => p.name),
    files: items.length,
    total_mb: mb(total),
    total_bytes: total,
    estimated: { files: estimated.length, mb: mb(estimated.reduce((a, x) => a + x.bytes, 0)) },
    ...tally(items),
    largest: page,
    largest_total: items.length,
    offset,
    limit,
    duplicates: { groups: dup.length, wasted_mb: mb(dup.reduce((a, d) => a + d.wasted_bytes, 0)), list: dup.slice(0, 20).map((d) => ({ files: d.files, mb: mb(d.bytes), wasted_mb: mb(d.wasted_bytes) })) },
    unreferenced: { files: unreferenced.length, mb: mb(unrefBytes), list: unreferenced.slice(0, 20).map((u) => ({ file: u.file, mb: mb(u.bytes) })) },
    notes,
    next,
  };
  Object.defineProperty(result, "items", { value: items, enumerable: false });
  return result;
}

// ---- .pck -------------------------------------------------------------------------------------------------------

const PCK_MAGIC = 0x43504447; // "GDPC"
const PACK_DIR_ENCRYPTED = 1;
const PACK_REL_FILEBASE = 2;
const FILE_ENCRYPTED = 1;
const FILE_REMOVAL = 2;
const MAX_FILES = 5_000_000;

/**
 * The directory of a Godot 4 pack (a .pck, or an executable with the pack embedded at its end): pack format 2
 * (Godot 4.0 to 4.4, the directory follows the header) and 3 (4.5 and later, the header holds the directory's
 * offset). Reads the header and the file table only, never the files. A pack with an encrypted directory is refused.
 */
export function readPck(file) {
  const path = resolve(file);
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    throw new OptimizerError(`Cannot open the pack ${path}: ${e.code ?? e.message}.`, "Pass the path of an exported game's .pck file.");
  }
  try {
    const size = statSync(path).size;
    const read = (pos, len) => {
      if (pos < 0 || pos + len > size) throw new OptimizerError(`${path} is cut short: its directory points past the end of the file.`, "Export the pack again.");
      const b = Buffer.alloc(len);
      readSync(fd, b, 0, len, pos);
      return b;
    };
    const notPack = () => new OptimizerError(`${path} is not a Godot pack: it does not start (or end) with "GDPC".`, "Pass the .pck that Godot 4 exports next to the game, or the executable when the pack is embedded in it.");
    if (size < 96) throw notPack();
    let start = 0;
    if (read(0, 4).readUInt32LE(0) !== PCK_MAGIC) {
      // An embedded pack: the file ends with the pack's size (u64) and the magic.
      if (read(size - 4, 4).readUInt32LE(0) !== PCK_MAGIC) throw notPack();
      const len = Number(read(size - 12, 8).readBigUInt64LE(0));
      start = size - 12 - len;
      if (start < 0 || read(start, 4).readUInt32LE(0) !== PCK_MAGIC) throw notPack();
    }
    const head = read(start, 4 * 6 + 8);
    const format = head.readUInt32LE(4);
    const engine = `${head.readUInt32LE(8)}.${head.readUInt32LE(12)}.${head.readUInt32LE(16)}`;
    if (format < 2) throw new OptimizerError(`${path} is a pack of format ${format} (Godot 3): only Godot 4 packs (format 2 and 3) are read.`);
    if (format > 3) throw new OptimizerError(`${path} is a pack of format ${format}, newer than this optimizer reads (2 and 3; made by Godot ${engine}).`, "Update the optimizer, or pass the project folder instead.");
    const flags = head.readUInt32LE(20);
    if (flags & PACK_DIR_ENCRYPTED) throw new OptimizerError(`${path} is encrypted (its file table is encrypted with the export's key): its contents cannot be listed.`, "Run the size report on the project folder instead (leave pack out), or export without \"Encrypt Index\" for a build to inspect.");
    const rel = (flags & PACK_REL_FILEBASE) !== 0;
    const fileBase = Number(head.readBigUInt64LE(24)) + (rel ? start : 0);
    let dir;
    if (format === 3) dir = Number(read(start + 32, 8).readBigUInt64LE(0)) + (rel ? start : 0);
    else dir = start + 32 + 16 * 4; // the 16 reserved words, then the directory
    const count = read(dir, 4).readUInt32LE(0);
    if (count > MAX_FILES) throw new OptimizerError(`${path} names ${count} files in its directory: not a readable pack.`);
    const files = [];
    let pos = dir + 4;
    for (let i = 0; i < count; i++) {
      const len = read(pos, 4).readUInt32LE(0);
      if (len > 65536) throw new OptimizerError(`${path}: the name of file ${i + 1} is ${len} bytes long: the directory is damaged or encrypted.`);
      const entry = read(pos + 4, len + 8 + 8 + 16 + 4);
      const name = entry.toString("utf8", 0, len).replace(/\0+$/, "").replace(/^res:\/\//, "").replace(/^\/+/, "");
      const f = entry.readUInt32LE(len + 32);
      files.push({ path: name, offset: Number(entry.readBigUInt64LE(len)) + fileBase, bytes: Number(entry.readBigUInt64LE(len + 8)), md5: entry.toString("hex", len + 16, len + 32), ...(f & FILE_ENCRYPTED ? { encrypted: true } : {}), ...(f & FILE_REMOVAL ? { removal: true } : {}) });
      pos += 4 + len + 36;
    }
    return { file: path, format, engine, embedded: start > 0, bytes: size - start, files };
  } finally {
    closeSync(fd);
  }
}

const md5 = (s) => createHash("md5").update(s).digest("hex");
const ARTEFACT = /^\.?godot\/(?:imported|exported)\//;

/** The size report of a pack: real bytes per type and folder, the largest files, and the same content packed twice. */
export function packReport(file, { limit = 20, offset = 0 } = {}) {
  const pck = readPck(file);
  const live = pck.files.filter((f) => !f.removal);
  // An imported artefact is named <source file>-<md5 of the source's res:// path>.<ext>: the .import files of the
  // pack give the sources, so each artefact is counted in its source's folder.
  const sources = new Map();
  // A converted scene or resource (export-<md5>-<name>.scn under .godot/exported) has a <source>.remap instead.
  for (const f of live) {
    for (const ext of [".import", ".remap"]) {
      if (f.path.endsWith(ext)) sources.set(md5(`res://${f.path.slice(0, -ext.length)}`), f.path.slice(0, -ext.length));
    }
  }
  const items = live.map((f) => {
    const hash = ARTEFACT.test(f.path) ? /-([0-9a-f]{32})[.-]/.exec(f.path)?.[1] : null;
    const source = hash ? sources.get(hash) : null;
    return { file: f.path, type: typeOf(source ?? f.path), bytes: f.bytes, folder: topFolder(source ?? f.path), ...(source ? { source } : {}), md5: f.md5, ...(f.encrypted ? { encrypted: true } : {}) };
  });
  items.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  const total = items.reduce((a, x) => a + x.bytes, 0);
  const groups = new Map();
  for (const it of items) {
    if (it.bytes <= 0 || /^0+$/.test(it.md5)) continue;
    const k = `${it.md5}|${it.bytes}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const dup = [...groups.values()].filter((g) => g.length > 1).map((g) => ({ files: g.map((x) => x.source ?? x.file).sort(), bytes: g[0].bytes, wasted_bytes: g[0].bytes * (g.length - 1) })).sort((a, b) => b.wasted_bytes - a.wasted_bytes || a.files[0].localeCompare(b.files[0]));
  const encrypted = items.filter((x) => x.encrypted).length;
  const notes = ["These are the bytes in the pack, read from its file table; the files themselves are not opened."];
  if (encrypted) notes.push(`${encrypted} files are encrypted: their sizes are real, their content cannot be read.`);
  if (pck.embedded) notes.push("The pack is embedded in an executable: only the pack is counted.");
  const result = {
    pack: pck.file,
    pack_format: pck.format,
    engine: pck.engine,
    pack_mb: mb(pck.bytes),
    files: items.length,
    total_mb: mb(total),
    total_bytes: total,
    estimated: { files: 0, mb: 0 },
    ...tally(items),
    largest: items.slice(offset, offset + limit).map((it) => ({ file: it.file, ...(it.source ? { source: it.source } : {}), type: it.type, mb: mb(it.bytes), bytes: it.bytes, basis: "pack", ...(it.encrypted ? { encrypted: true } : {}) })),
    largest_total: items.length,
    offset,
    limit,
    duplicates: { groups: dup.length, wasted_mb: mb(dup.reduce((a, d) => a + d.wasted_bytes, 0)), list: dup.slice(0, 20).map((d) => ({ files: d.files, mb: mb(d.bytes), wasted_mb: mb(d.wasted_bytes) })) },
    notes,
    next: dup.length ? [{ note: `${dup.length} groups of files have the same content: keep one file of each group in the project and point the scenes at it.` }] : [],
  };
  Object.defineProperty(result, "items", { value: items, enumerable: false });
  return result;
}

/** Bytes of a pack built in code, for tests and tools: files is [{path, data: Buffer, flags?}]. */
export function buildPck(files, { format = 2, engine = [4, 3, 0], flags = 0 } = {}) {
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
  };
  const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const headLen = 4 * 6 + 8 + (format === 3 ? 8 : 0) + 16 * 4;
  const names = files.map((f) => {
    const raw = Buffer.from(f.path, "utf8");
    return Buffer.concat([raw, Buffer.alloc((4 - (raw.length % 4)) % 4)]);
  });
  const dirLen = 4 + names.reduce((a, n) => a + 4 + n.length + 36, 0);
  // Format 2: header, directory, files. Format 3: header, files, directory.
  const base = format === 3 ? headLen : headLen + dirLen;
  let at = 0;
  const entries = files.map((f, i) => {
    const e = Buffer.concat([u32(names[i].length), names[i], u64(at), u64(f.data.length), createHash("md5").update(f.data).digest(), u32(f.flags ?? 0)]);
    at += f.data.length;
    return e;
  });
  const dir = Buffer.concat([u32(files.length), ...entries]);
  const data = Buffer.concat(files.map((f) => f.data));
  const head = Buffer.concat([u32(PCK_MAGIC), u32(format), u32(engine[0]), u32(engine[1]), u32(engine[2]), u32(flags), u64(base), ...(format === 3 ? [u64(headLen + data.length)] : []), Buffer.alloc(64)]);
  return format === 3 ? Buffer.concat([head, data, dir]) : Buffer.concat([head, dir, data]);
}

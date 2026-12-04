// Strict input checks for the newer tools: unknown inputs are refused with the list of the ones the tool has (their
// schemas say additionalProperties: false), and output files never replace a file of the Godot project.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { OptimizerError } from "./project.mjs";

/** Refuses an input the schema does not list. `what` names the tool in the message. */
export function refuseUnknown(schema, args, what) {
  const known = Object.keys(schema.properties ?? {});
  for (const k of Object.keys(args ?? {})) {
    if (!known.includes(k)) throw new OptimizerError(`${what} has no input "${k}".`, `Inputs: ${known.join(", ")}.`);
  }
  return args ?? {};
}

/** A whole number within [min, max], or the default when left out. */
export function intInput(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER, dflt } = {}) {
  if (value === undefined || value === null) return dflt;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new OptimizerError(`--${name.replace(/_/g, "-")} must be a whole number from ${min} to ${max}, got ${JSON.stringify(value)}.`);
  }
  return value;
}

/** One of a list, or the default when left out. */
export function enumInput(value, name, allowed, dflt) {
  if (value === undefined || value === null) return dflt;
  if (!allowed.includes(value)) throw new OptimizerError(`--${name.replace(/_/g, "-")} must be one of ${allowed.join(", ")}, got ${JSON.stringify(value)}.`);
  return value;
}

// File types a Godot project is made of: an output file never replaces one of these.
const GODOT_EXT = new Set(
  ".godot .tscn .scn .tres .res .gd .gdc .cs .gdshader .gdshaderinc .gdextension .import .uid .cfg .png .jpg .jpeg .webp .svg .exr .hdr .wav .ogg .mp3 .glb .gltf .fbx .blend .obj .ttf .otf .json".split(" "),
);

/**
 * The absolute path of an output file the user named (relative to the current folder). Refused: an empty value, a
 * folder, a file of a Godot project (project.godot, export_presets.cfg, gameoptimizer.json, and every scene,
 * script, resource and asset type by its extension), and, for a file this replaces, an existing one that is not of
 * the kind this writes (`looksOwn(text)`).
 */
export function outputFile(value, name, { looksOwn = null, allowExt = [] } = {}) {
  const flag = `--${name.replace(/_/g, "-")}`;
  if (typeof value !== "string" || !value.trim()) throw new OptimizerError(`${flag} must be a file path, got ${JSON.stringify(value)}.`);
  const file = resolve(value.trim());
  const refuse = (why) => {
    throw new OptimizerError(`${flag} ${file} ${why}: nothing was written.`, "Name a new file outside the game's own files, such as a path in the CI workspace or under .gameoptimizer/.");
  };
  if (existsSync(file) && statSync(file).isDirectory()) refuse("is a folder");
  const base = basename(file);
  const ext = extname(file).toLowerCase();
  if (base === "project.godot" || base === "export_presets.cfg" || base === "gameoptimizer.json" || base === "gameoptimizer.baseline.json") refuse("is a project file");
  if (GODOT_EXT.has(ext) && !allowExt.includes(ext)) refuse(`has the extension of a Godot project file (${ext})`);
  if (looksOwn && existsSync(file) && statSync(file).size > 0 && !looksOwn(readHead(file))) refuse("exists and is not a file this tool wrote");
  return file;
}

function readHead(file) {
  try {
    return readFileSync(file, "utf8").slice(0, 4096);
  } catch {
    return "";
  }
}

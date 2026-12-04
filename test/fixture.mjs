// A small Godot project in a temp folder, for rule tests: `settings` are lines per project.godot section, `files`
// the other files (text or Buffer).
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { call } from "./helpers.mjs";
import { encodePng } from "../src/png.mjs";

export function project({ version = "4.7", renderer = "Forward Plus", settings = {}, files = {}, main = "res://main.tscn" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-rules-"));
  const sections = { application: [`config/name="T"`, `run/main_scene="${main}"`, `config/features=PackedStringArray("${version}", "${renderer}")`], ...settings };
  let text = "config_version=5\n\n";
  for (const [tag, lines] of Object.entries(sections)) text += `[${tag}]\n\n${lines.join("\n")}\n\n`;
  writeFileSync(join(dir, "project.godot"), text.replace(/\n+$/, "\n"));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const audit = (dir, target) => call("optimizer_audit", { project: dir, detail: "full", target });
export const ids = (r) => r.findings.map((f) => f.id);
export const find = (r, id) => r.findings.find((f) => f.id === id);
export const node = (name, type, props = [], parent = ".") => `[node name="${name}" type="${type}" parent="${parent}"]\n${props.join("\n")}\n`;
export const scene = (body, { ext = "", sub = "", root = "Node2D", rootProps = [] } = {}) => `[gd_scene format=3]\n\n${ext}${sub}[node name="Main" type="${root}"]\n${rootProps.join("\n")}\n\n${body}`;
export const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("\n");
export const png = (w, h, { alpha = true } = {}) => encodePng(w, h, Buffer.alloc(w * h * 4, 200), { alpha });
export const textureImport = (extra = []) => `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\n\ncompress/mode=0\nmipmaps/generate=false\nprocess/size_limit=0\n${extra.join("\n")}${extra.length ? "\n" : ""}`;
export const extTex = (id, path) => `[ext_resource type="Texture2D" path="res://${path}" id="${id}"]\n`;
/** Runs `fn` with projects and cleans them up. */
export function withProjects(list, fn) {
  try {
    return fn(...list);
  } finally {
    for (const p of list) p.cleanup();
  }
}

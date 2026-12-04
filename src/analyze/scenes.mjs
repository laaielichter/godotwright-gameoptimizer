// Shared scene reading for the rule families that look at every scene of the game, not only the largest worlds:
// which scenes count, their nodes with instances expanded (canvas.mjs sceneNodes, read once per audit) and small
// helpers for node paths, Controls and evidence rows.
import { sceneNodes } from "./canvas.mjs";
import { World } from "../world.mjs";

/** The game's own text scenes: not addons, not the chunk and stand-in scenes the partition fix wrote. */
export function gameScenes(project) {
  const generated = project.streamedScenes().generated;
  return project.ext(".tscn").filter((f) => !f.startsWith("addons/") && !generated(f));
}

const ROOTS = new WeakMap(); // World → root scene list
/**
 * Scenes no other scene instances (and the main scene), largest first: each is a tree the game can show, so a node
 * in an instanced scene is counted once per place it is used and never twice.
 */
export function rootScenes(project, world, { limit = 40 } = {}) {
  if (ROOTS.has(world)) return ROOTS.get(world);
  const scenes = gameScenes(project);
  const instanced = new Set();
  for (const f of scenes) for (const n of world.scene(f)?.nodes.list ?? []) if (n.instance) instanced.add(n.instance);
  const main = project.mainScene;
  const tops = scenes.filter((f) => world.scene(f) && (!instanced.has(f) || f === main));
  const ranked = tops.map((f) => ({ f, size: (project.text(f) ?? "").length })).sort((a, b) => b.size - a.size || (a.f < b.f ? -1 : 1)).map((x) => x.f);
  const pick = ranked.slice(0, limit);
  if (main && tops.includes(main) && !pick.includes(main)) pick.unshift(main);
  ROOTS.set(world, pick);
  return pick;
}

const EXPANDED = new WeakMap(); // World → Map(scene → nodes)
/** sceneNodes(world, scene), read once per world: every typed node with instances expanded and overrides applied. */
export function expanded(world, scene) {
  if (!EXPANDED.has(world)) EXPANDED.set(world, new Map());
  const cache = EXPANDED.get(world);
  if (!cache.has(scene)) {
    const nodes = sceneNodes(world, scene);
    const byPath = new Map(nodes.map((n) => [n.path, n]));
    cache.set(scene, { nodes, byPath });
  }
  return cache.get(scene);
}

export const worldOf = (project, ctx) => ctx?.world ?? new World(project);
export const parentPath = (path) => (path === "." ? null : path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");

/** The typed ancestors of a node in an expanded scene, nearest first (a path with no typed node is skipped). */
export function ancestors(byPath, path) {
  const out = [];
  for (let p = parentPath(path); p !== null; p = parentPath(p)) {
    const n = byPath.get(p);
    if (n) out.push(n);
  }
  return out;
}

export const CONTAINERS = new Set(["Container", "BoxContainer", "HBoxContainer", "VBoxContainer", "GridContainer", "MarginContainer", "PanelContainer", "ScrollContainer", "CenterContainer", "TabContainer", "SplitContainer", "HSplitContainer", "VSplitContainer", "FlowContainer", "HFlowContainer", "VFlowContainer", "AspectRatioContainer", "SubViewportContainer", "FoldableContainer", "GraphNode", "GraphFrame", "GraphElement"]);
const CONTROLS = new Set([...CONTAINERS, "Control", "Label", "RichTextLabel", "Button", "CheckBox", "CheckButton", "LinkButton", "MenuButton", "OptionButton", "TextureButton", "ColorPickerButton", "ColorRect", "TextureRect", "NinePatchRect", "Panel", "LineEdit", "TextEdit", "CodeEdit", "ProgressBar", "TextureProgressBar", "HSlider", "VSlider", "SpinBox", "HScrollBar", "VScrollBar", "ItemList", "Tree", "TabBar", "MenuBar", "HSeparator", "VSeparator", "ReferenceRect", "VideoStreamPlayer", "GraphEdit", "ColorPicker"]);
/** A Control, by its class or by the layout properties only a Control has. */
export const isControl = (n) => CONTROLS.has(n.type) || n.get("layout_mode") !== undefined || n.get("anchors_preset") !== undefined;

/** Up to `limit` evidence rows: how many of the nodes each scene file defines, with one example path. */
export function byFile(nodes, limit = 10, extra = () => ({})) {
  const groups = new Map();
  for (const n of nodes) {
    const key = `${n.scene}|${n.type}`;
    if (!groups.has(key)) groups.set(key, { file: n.scene, type: n.type, count: 0, node: n.path, ...extra(n) });
    groups.get(key).count++;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

export const vec = (v, name, size) => (v && v.$ === name && v.args.length >= size && v.args.every((x) => typeof x === "number") ? v.args : null);
export const numberOr = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);

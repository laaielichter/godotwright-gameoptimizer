// Imported animations: models whose import turns the animation optimizer off, or keeps large animations
// uncompressed. Facts from Godot 4.7 (editor/import/3d/resource_importer_scene.cpp): the optimizer and the
// compression are per-AnimationPlayer import settings, stored in the .import file under
// _subresources = { "nodes": { "PATH:AnimationPlayer": { "optimizer/enabled": ..., "compression/enabled": ... } } };
// optimizer/enabled defaults to true (max_velocity_error 0.01, max_angular_error 0.01, max_precision_error 3),
// compression/enabled to false (page_size 8 kb). animation/import (default true) imports animations at all.
// Keyframe and track counts come from the glTF file (src/godot/glb.mjs); an .fbx is not read.
import { readModel } from "../godot/glb.mjs";

export const ANIMATION = { compressKeys: 200000 };
const MODEL_EXT = [".glb", ".gltf", ".fbx"];
export const PLAYER_KEY = "PATH:AnimationPlayer";

/** The per-node import settings of a model's .import that carry animation settings: [[key, settings]]. */
function playerSettings(imp) {
  const sub = imp.param("_subresources");
  const nodes = sub && typeof sub === "object" && !sub.$ && sub.nodes && typeof sub.nodes === "object" ? sub.nodes : {};
  return Object.entries(nodes).filter(([, v]) => v && typeof v === "object" && ("optimizer/enabled" in v || "compression/enabled" in v));
}

/**
 * Animated models and what their import does with the animations:
 * [{file, animations, tracks, keys (null for an .fbx), optimizer (false when a player has it off), compression}].
 */
export function animatedModels(project) {
  const out = [];
  for (const f of project.ext(...MODEL_EXT)) {
    if (f.startsWith("addons/")) continue;
    const imp = project.importOf(f);
    if (!imp || imp.importer !== "scene" || imp.param("animation/import") === false) continue;
    const players = playerSettings(imp);
    const fbx = /\.fbx$/i.test(f);
    const model = fbx ? null : readModel(project.abs(f));
    if (model && !(model.animations > 0)) continue;
    const off = players.filter(([, v]) => v["optimizer/enabled"] === false).map(([k]) => k);
    if (fbx && !off.length) continue; // an .fbx is not read: only what its .import says
    out.push({
      file: f,
      animations: model ? model.animations : null,
      tracks: model ? model.animationTracks : null,
      keys: model ? model.animationKeys : null,
      optimizer: off.length === 0,
      optimizerOff: off,
      compression: players.some(([, v]) => v["compression/enabled"] === true),
    });
  }
  return out;
}

export function analyze(project) {
  const out = [];
  const models = animatedModels(project);
  const unoptimized = models.filter((m) => !m.optimizer);
  // Compression is off by default and changes precision: only very large animation sets are worth the note.
  const uncompressed = models.filter((m) => m.optimizer && !m.compression && (m.keys ?? 0) >= ANIMATION.compressKeys);
  if (!unoptimized.length && !uncompressed.length) return out;
  const list = [...unoptimized, ...uncompressed].sort((a, b) => (b.keys ?? 0) - (a.keys ?? 0));
  const keys = list.reduce((a, m) => a + (m.keys ?? 0), 0);
  const unread = list.filter((m) => m.keys === null).length;
  out.push({
    id: "animation/import-unoptimized",
    severity: unoptimized.length ? (keys >= 500000 ? "medium" : "low") : "info",
    category: "memory",
    title: unoptimized.length
      ? `${unoptimized.length} animated model${unoptimized.length === 1 ? " is" : "s are"} imported with the animation optimizer off`
      : `${uncompressed.length} model${uncompressed.length === 1 ? " keeps" : "s keep"} ${ANIMATION.compressKeys} or more keyframes uncompressed`,
    detail:
      (unoptimized.length ? "A glTF or FBX exporter bakes a key on every frame for every bone and channel. Godot's importer removes the keys that the neighbours already describe (optimizer/enabled on the model's AnimationPlayer, on by default, within 0.01 of velocity and angle error), which usually leaves a fraction of them: less memory, a smaller .scn and faster track lookups at play time. These models have it turned off, so every baked key is kept. The animation fix turns it back on in the .import files (re-import after); the result plays the same within the error limits. " : "") +
      (uncompressed.length ? `${uncompressed.length} of the models ${unoptimized.length ? "also " : ""}hold ${ANIMATION.compressKeys} keyframes or more with compression/enabled off (the default). Compressed tracks take less memory to play, but compression is lossy and compressed tracks can no longer be edited in the editor, so the fix turns compression on only when asked (compress: true): compare the motion after. ` : "") +
      (unread ? `${unread} of them ${unread === 1 ? "is an .fbx file, which is" : "are .fbx files, which are"} not read: no keyframe counts.` : ""),
    evidence: list.slice(0, 10).map((m) => ({ file: m.file, optimizer: m.optimizer, compression: m.compression, ...(m.keys === null ? { keyframes: "not read (.fbx)" } : { animations: m.animations, tracks: m.tracks, keyframes: m.keys }) })),
    metric: { models: list.length, optimizer_off: unoptimized.length, keyframes: keys },
    fix: unoptimized.length ? { fix: "animation" } : null,
    gain: "fewer keyframes in memory and on disk",
    risk: "reimport",
  });
  return out;
}

export const EXPLAIN = {
  "animation-import": {
    title: "Imported animations: the optimizer and compression",
    findings: ["animation/import-unoptimized"],
    text: `Animations in a .glb, .gltf or .fbx arrive baked: one key per frame per bone channel. On import Godot runs two optional passes per AnimationPlayer of the model, set in the Advanced Import Settings (select the AnimationPlayer) and stored in the .import file under _subresources > nodes > "${PLAYER_KEY}". The optimizer (optimizer/enabled, on by default, with max_velocity_error 0.01, max_angular_error 0.01 and max_precision_error 3) drops keys that interpolation reproduces. Compression (compression/enabled, off by default, page_size 8 kb) stores the tracks in a compact form that takes less memory to play: lossy, and no longer editable in the editor. The audit reports a model that has animations (tracks and keyframes counted from the glTF file; an .fbx is only reported when its .import turns the optimizer off, without counts) and optimizer/enabled false, and notes models of ${ANIMATION.compressKeys} keyframes or more that are not compressed. What to change: optimizer_fix {fix: "animation"} sets optimizer/enabled to true for those models; add compress: true to also set compression/enabled to true for the models the audit lists (it changes precision, so it is never done unasked). Both edit only the .import files and are undone with optimizer_undo. Then re-import: optimizer_import, or optimizer_bench with reimport: true.`,
    check: "After the re-import play the animations and compare them with the original (feet on the ground, hands on props, looping seams). optimizer_bench: static memory and the load time of scenes with the models.",
  },
};

// The animation fix: turns the import's animation optimizer back on for animated models, and compression when
// asked. Edits only the _subresources value of the .import file, through the transaction; the rest of the file is
// written back byte for byte.
import { parseSections, writeSections } from "../godot/tscn.mjs";
import { parseVariant, writeVariant } from "../godot/variant.mjs";
import { animatedModels, ANIMATION, PLAYER_KEY } from "../analyze/animation.mjs";
import { importStamp } from "./settings.mjs";

export function fixAnimation(project, tx, { compress = false } = {}) {
  const done = [];
  for (const m of animatedModels(project)) {
    const wantOptimizer = !m.optimizer;
    const wantCompression = compress && !m.compression && (wantOptimizer || (m.keys ?? 0) >= ANIMATION.compressKeys);
    if (!wantOptimizer && !wantCompression) continue;
    const file = m.file + ".import";
    const text = tx.writes.get(file) ?? project.text(file);
    if (text === null) continue;
    const sections = parseSections(text, { ini: true });
    const params = sections.find((s) => s.tag === "params");
    if (!params) continue;
    const raw = params.rawOf("_subresources");
    const sub = raw === undefined ? {} : parseVariant(raw);
    if (!sub || typeof sub !== "object" || sub.$ || Array.isArray(sub)) continue;
    const set = {};
    let out = raw;
    if (wantOptimizer && !wantCompression) {
      // Only `false` becomes `true`, in the text as it is: every other character of the value stays.
      out = raw.replace(/("optimizer\/enabled"\s*:\s*)false\b/g, "$1true");
      set["optimizer/enabled"] = true;
    } else {
      sub.nodes = sub.nodes && typeof sub.nodes === "object" ? sub.nodes : {};
      const keys = Object.keys(sub.nodes).filter((k) => sub.nodes[k] && typeof sub.nodes[k] === "object" && ("optimizer/enabled" in sub.nodes[k] || "compression/enabled" in sub.nodes[k]));
      if (!keys.length) {
        sub.nodes[PLAYER_KEY] = { ...(sub.nodes[PLAYER_KEY] ?? {}) };
        keys.push(PLAYER_KEY);
      }
      for (const k of keys) {
        if (sub.nodes[k]["optimizer/enabled"] === false) {
          sub.nodes[k]["optimizer/enabled"] = true;
          set["optimizer/enabled"] = true;
        }
        if (sub.nodes[k]["compression/enabled"] !== true) {
          sub.nodes[k]["compression/enabled"] = true;
          set["compression/enabled"] = true;
        }
      }
      out = writeVariant(sub);
    }
    if (out === raw) continue;
    params.set("_subresources", out);
    tx.write(file, writeSections(sections));
    // Godot re-imports a file when its .md5 stamp is missing.
    const md5 = importStamp(project, m.file, sections);
    if (md5 && project.exists(md5)) tx.delete(md5);
    done.push({ file: m.file, set, ...(m.keys === null ? {} : { animations: m.animations, tracks: m.tracks, keyframes: m.keys }) });
  }
  const notes = [];
  if (done.length) notes.push("Re-import: `godot --headless --path <project> --import` (optimizer_import, or optimizer_bench with reimport: true).");
  if (done.some((d) => d.set["compression/enabled"])) notes.push("Compression is lossy and compressed animations cannot be edited in the editor: play them and compare.");
  if (!done.length) notes.push(compress ? "No animated model has the optimizer off or is large enough to compress." : "No animated model has the animation optimizer off.");
  return { models: done.length, files: done.slice(0, 40), reimport: done.length > 0, note: notes.join(" ") };
}

// 2D textures that are drawn much smaller than their pixel size: Sprite2D, AnimatedSprite2D, TextureRect and
// NinePatchRect, from the node's scale chain, the control's size and stretch mode, the project's viewport size and
// stretch settings and the largest Camera2D zoom. The rule only reports an image when every place that uses it can
// be read and bounded, and counts what it had to leave out (displaySizes().skipped).
// Facts from the Godot 4.7 class reference: display/window/stretch/mode (disabled: one unit is one pixel; viewport:
// rendered at the base size; canvas_items: rendered at the window's resolution), display/window/stretch/scale,
// TextureRect.StretchMode (0 scale, 1 tile, 2 keep, 3 keep centered, 4 keep aspect, 5 keep aspect centered, 6 keep
// aspect covered) and ExpandMode (0 keep size: the texture's size is the control's minimum size),
// ResourceImporterTexture process/size_limit (the longer side is scaled down to the limit at import). A texture's
// size is also the size a Sprite2D, an AnimatedSprite2D, a NinePatchRect and a keep or tile mode TextureRect draw
// it at, so a cap changes those on screen: the fix caps only images that every user stretches to its own rect.
import { ResourceFile } from "../godot/tscn.mjs";
import { vramBytes } from "../godot/image.mjs";
import { World } from "../world.mjs";
import { textureInventory, importedSize } from "./textures.mjs";
import { gameScenes, expanded, ancestors, parentPath, CONTAINERS, vec, numberOr } from "./scenes.mjs";

/** Thresholds and the largest display the rule assumes when the window's resolution sets the scale (canvas_items). */
export const DISPLAY = { minSource: 256, ratio: 0.5, minSavedBytes: 262144, minTotalBytes: 2 * 1048576, maxDisplay: [3840, 2160], round: 16 };
const TEXTURED = new Set(["Sprite2D", "AnimatedSprite2D", "TextureRect", "NinePatchRect"]);
const STRETCHED = new Set([0, 4, 5, 6]); // TextureRect stretch modes that fit the texture to the control's rect
const IMAGE = /\.(?:png|jpe?g|webp|tga|bmp|svg)$/i;
const EXT_REF = /ExtResource\(\s*"?([^")\s]+)"?\s*\)/g;
const SUB_REF = /SubResource\(\s*"?([^")\s]+)"?\s*\)/g;
// What a script or an animation can change the drawn size with.
const SCALE_WORDS = /\b(?:scale|apply_scale|set_scale|global_scale|transform|global_transform|region_rect)\b/;
const RECT_WORDS = /\b(?:size|set_size|custom_minimum_size|stretch_mode|expand_mode|set_deferred|set_anchors_preset|offset_\w+)\b/;
const ANIMATED = /NodePath\("[^"]*:(?:scale|size|region_rect|zoom|transform|custom_minimum_size|texture|stretch_mode|offset_\w+)[:"]/;
const mb = (b) => Math.round((b / 1048576) * 10) / 10;

/** |scale| on x and y of a node: its `scale`, or the axes of a CanvasLayer's `transform`. */
function scaleOf(n) {
  const s = vec(n.get("scale"), "Vector2", 2);
  const t = vec(n.get("transform"), "Transform2D", 6);
  let x = s ? Math.abs(s[0]) : 1;
  let y = s ? Math.abs(s[1]) : 1;
  if (t) {
    x *= Math.hypot(t[0], t[1]);
    y *= Math.hypot(t[2], t[3]);
  }
  return [x, y];
}

/**
 * Every imported 2D texture whose users can all be read: how large it is drawn at most and what a cap would save.
 * {candidates: [{file, width, height, factor, displayed, limit, vram, vramAfter, fixable, uses, shown}],
 *  skipped: {reason: count}, assumptions: {...}}. A candidate is `fixable` when every user is a TextureRect that
 * stretches the texture to its own rect (so the cap changes nothing on screen but detail).
 */
export function displaySizes(project, world = new World(project)) {
  const skipped = {};
  const skip = (why) => (skipped[why] = (skipped[why] ?? 0) + 1);
  const textures = new Map();
  for (const t of textureInventory(project)) {
    if (!t.imported || t.importer !== "texture" || t.direct || t.in3d || Math.max(t.width, t.height) < DISPLAY.minSource) continue;
    textures.set(t.path, t);
  }
  const viewW = numberOr(project.setting("display/window/size/viewport_width"), 1152);
  const viewH = numberOr(project.setting("display/window/size/viewport_height"), 648);
  const mode = typeof project.setting("display/window/stretch/mode") === "string" ? project.setting("display/window/stretch/mode") : "disabled";
  const stretchScale = Math.max(1, numberOr(project.setting("display/window/stretch/scale"), 1));
  const [longSide, shortSide] = DISPLAY.maxDisplay;
  const display = viewW >= viewH ? [longSide, shortSide] : [shortSide, longSide];
  const windowFactor = mode === "canvas_items" ? Math.max(1, display[0] / viewW, display[1] / viewH) : 1;
  const assumptions = { viewport: `${viewW}x${viewH}`, stretch_mode: mode, pixels_per_unit: Math.round(windowFactor * stretchScale * 100) / 100, ...(mode === "canvas_items" ? { largest_display: `${display[0]}x${display[1]}` } : {}) };
  if (!textures.size) return { candidates: [], skipped, assumptions };

  const scenes = gameScenes(project);
  const scripts = project.ext(".gd", ".cs").map((f) => ({ f, text: project.text(f) ?? "" }));
  const scriptText = new Map(scripts.map((s) => [s.f, s.text]));
  // Camera2D zoom: the largest written in a scene, unless a script or an animation changes zoom.
  let zoom = 1;
  let zoomDynamic = scripts.some((s) => !s.f.startsWith("addons/gameoptimizer/") && /\bzoom\b/.test(s.text));
  const sceneInfo = new Map(); // scene file → {animated, scripts: [paths]}
  const info = (f) => {
    if (sceneInfo.has(f)) return sceneInfo.get(f);
    const text = project.text(f) ?? "";
    const sc = world.scene(f);
    let animated = ANIMATED.test(text);
    const attached = [];
    for (const e of sc?.file.ext.values() ?? []) {
      const p = project.resolveExt(e.attrs, f);
      if (!p) continue;
      if (/\.(?:gd|cs)$/i.test(p)) attached.push(p);
      // An animation kept in its own file: read it when it is text, assume it moves things when it is not.
      else if (/^(?:Animation|AnimationLibrary)$/.test(String(e.attrs.type ?? ""))) animated ||= /\.tres$/i.test(p) ? ANIMATED.test(project.text(p) ?? "") : true;
    }
    const out = { animated, scripts: attached };
    sceneInfo.set(f, out);
    return out;
  };
  // A scene that code can load on its own (named by a script, held in a property, the main scene, an autoload):
  // it is also read standing alone, at the scale it has by itself.
  const instanced = new Set();
  const loadable = new Set();
  const settingsText = project.text("project.godot") ?? "";
  for (const f of scenes) {
    const sc = world.scene(f);
    if (!sc) continue;
    const text = project.text(f) ?? "";
    for (const n of sc.nodes.list) {
      if (n.instance) instanced.add(n.instance);
      if (n.type === "Camera2D") {
        const z = vec(n.section.get("zoom"), "Vector2", 2);
        if (z) zoom = Math.max(zoom, Math.abs(z[0]), Math.abs(z[1]));
      }
    }
    if (/:zoom[:"]/.test(text)) zoomDynamic = true;
    for (const [id, e] of sc.file.ext) {
      const p = project.resolveExt(e.attrs, f);
      if (!p || !/\.tscn$/i.test(p)) continue;
      const all = [...text.matchAll(EXT_REF)].filter((m) => m[1] === id).length;
      const asInstance = [...text.matchAll(/instance=ExtResource\(\s*"?([^")\s]+)"?\s*\)/g)].filter((m) => m[1] === id).length;
      if (all > asInstance) loadable.add(p);
    }
  }
  const uidOf = (f) => /^\[gd_scene[^\]]*\buid="(uid:\/\/[^"]+)"/.exec(project.text(f) ?? "")?.[1] ?? null;
  const mentions = (f, text, uid = uidOf(f)) => text.includes(`res://${f}`) || text.includes(f.split("/").pop()) || (uid !== null && text.includes(uid));
  const spawnScaled = new Set(); // scenes a script names next to a scale change
  for (const f of scenes) {
    if (!instanced.has(f) || mentions(f, settingsText)) loadable.add(f);
    for (const s of scripts) {
      if (!mentions(f, s.text)) continue;
      loadable.add(f);
      if (SCALE_WORDS.test(s.text)) spawnScaled.add(f);
    }
  }

  // ---- every use, with the largest scale it is drawn at ---------------------------------------------------------------
  const uses = new Map(); // image → {factor, fixable, unknown: reason | null, shown: {file, node}, count}
  const slots = new Map(); // `${file}\0${image}` → Map(slot → occurrences)
  const useOf = (image) => {
    if (!uses.has(image)) uses.set(image, { factor: 0, fixable: true, unknown: null, shown: null, count: 0 });
    return uses.get(image);
  };
  const account = (file, rf, slot, raw, touched) => {
    for (const m of raw.matchAll(EXT_REF)) {
      const e = rf.ext.get(m[1]);
      const p = e ? project.resolveExt(e.attrs, file) : null;
      if (!p || !IMAGE.test(p)) continue;
      touched.add(p);
      const key = `${file}\0${p}`;
      if (!slots.has(key)) slots.set(key, new Map());
      const s = slots.get(key);
      if (!s.has(slot)) s.set(slot, 0);
      s.set(slot, [...raw.matchAll(EXT_REF)].filter((x) => x[1] === m[1]).length);
    }
  };
  const tresCache = new Map();
  const tres = (p) => {
    if (!tresCache.has(p)) {
      const t = /\.tres$/i.test(p) ? project.text(p) : null;
      tresCache.set(p, t ? new ResourceFile(t) : null);
    }
    return tresCache.get(p);
  };
  /**
   * The images a property value draws, read in the file that wrote it: [{image, w, h}] with the drawn region's
   * size in source pixels (the whole image, or an AtlasTexture's region). null when the value is something else.
   */
  const imagesOf = (file, rf, slot, raw, touched, depth = 0) => {
    if (!raw || depth > 3) return null;
    const out = [];
    account(file, rf, slot, raw, touched);
    for (const m of raw.matchAll(EXT_REF)) {
      const e = rf.ext.get(m[1]);
      const p = e ? project.resolveExt(e.attrs, file) : null;
      if (!p) return null;
      if (IMAGE.test(p)) out.push({ image: p, w: textures.get(p)?.width ?? 0, h: textures.get(p)?.height ?? 0 });
      else if (/\.tres$/i.test(p)) {
        const rf2 = tres(p);
        const res = rf2?.sections.find((s) => s.tag === "resource");
        const type = String(rf2?.head?.attrs.type ?? "");
        if (!res || (type !== "SpriteFrames" && type !== "AtlasTexture")) return null;
        const inner = imagesOf(p, rf2, `resource:${type}`, res.rawOf(type === "SpriteFrames" ? "animations" : "atlas"), touched, depth + 1);
        if (!inner) return null;
        const region = type === "AtlasTexture" ? vec(res.get("region"), "Rect2", 4) : null;
        out.push(...inner.map((x) => (region ? { ...x, w: region[2], h: region[3] } : x)));
      } else return null;
    }
    for (const m of raw.matchAll(SUB_REF)) {
      const sub = rf.sub.get(m[1]);
      const type = String(sub?.attrs.type ?? "");
      if (!sub || (type !== "SpriteFrames" && type !== "AtlasTexture")) return null;
      const inner = imagesOf(file, rf, `sub:${m[1]}`, sub.rawOf(type === "SpriteFrames" ? "animations" : "atlas"), touched, depth + 1);
      if (!inner) return null;
      const region = type === "AtlasTexture" ? vec(sub.get("region"), "Rect2", 4) : null;
      out.push(...inner.map((x) => (region ? { ...x, w: region[2], h: region[3] } : x)));
    }
    return out;
  };

  const roots = scenes.filter((f) => world.scene(f) && loadable.has(f));
  for (const scene of roots) {
    const { nodes, byPath } = expanded(world, scene);
    const chain = new Map(); // path → {x, y, layer, viewport, dynamic}
    const state = (n) => {
      if (chain.has(n.path)) return chain.get(n.path);
      const parent = byPath.get(parentPath(n.path) ?? "");
      const up = parent ? state(parent) : { x: 1, y: 1, layer: false, viewport: false, dynamic: null, files: new Set() };
      const [sx, sy] = scaleOf(n);
      const files = up.files.has(n.scene) ? up.files : new Set([...up.files, n.scene]);
      const own = n.script ? n.ref("script")?.key : null;
      let dynamic = up.dynamic;
      if (!dynamic && own && SCALE_WORDS.test(scriptText.get(own) ?? "x scale")) dynamic = "a script on the node or above it changes scale";
      const out = { x: up.x * sx, y: up.y * sy, layer: up.layer || (n.type === "CanvasLayer" && n.get("follow_viewport_enabled") !== true), viewport: up.viewport || /Viewport$|^Window$|^Popup/.test(n.type), dynamic, files };
      chain.set(n.path, out);
      return out;
    };
    for (const n of nodes) {
      if (!TEXTURED.has(n.type)) continue;
      const rf = world.scene(n.scene)?.file;
      const key = n.type === "AnimatedSprite2D" ? "sprite_frames" : "texture";
      const raw = n.section.rawOf(key);
      if (!rf || !raw) continue;
      const touched = new Set();
      const drawn = imagesOf(n.scene, rf, `node:${n.local}:${key}`, raw, touched);
      if (!drawn) {
        // A value the rule reads only in part (frames that mix images with generated textures): its images are out.
        for (const p of touched) useOf(p).unknown ??= "drawn through a resource the rule reads only in part";
        continue;
      }
      const st = state(n);
      let unknown = st.dynamic;
      if (!unknown && st.viewport) unknown = "drawn inside a SubViewport or a Window";
      if (!unknown && [...st.files].some((f) => info(f).animated)) unknown = "an animation changes scale, size or region";
      if (!unknown && [...st.files].some((f) => spawnScaled.has(f))) unknown = "a script that loads the scene changes scale";
      if (!unknown && [...st.files].some((f) => info(f).scripts.some((p) => SCALE_WORDS.test(scriptText.get(p) ?? "x scale")))) unknown = "a script in the scene changes scale";
      if (!unknown && !st.layer && zoomDynamic) unknown = "Camera2D zoom is changed from a script or an animation";
      const env = windowFactor * stretchScale * (st.layer ? 1 : zoom);
      for (const d of drawn) {
        const u = useOf(d.image);
        u.count++;
        if (unknown) {
          u.unknown ??= unknown;
          continue;
        }
        let factor = Math.max(st.x, st.y);
        let fits = false;
        if (n.type === "TextureRect" && STRETCHED.has(numberOr(n.get("stretch_mode"), 0))) {
          const expand = numberOr(n.get("expand_mode"), 0);
          const up = ancestors(byPath, n.path);
          if (up.some((a) => a.type === "ScrollContainer") || [...st.files].some((f) => info(f).scripts.some((p) => RECT_WORDS.test(scriptText.get(p) ?? "x size")))) {
            u.unknown ??= "the control's size is set from a script or scrolls";
            continue;
          }
          // The control's rect in canvas units: its own offsets when it has a fixed size outside a container,
          // otherwise no larger than the viewport it is laid out in. With expand_mode 0 (keep size) the texture's
          // size is the control's minimum size, so the rect is never smaller than the texture.
          const parent = byPath.get(parentPath(n.path) ?? "");
          const fixed = !(parent && CONTAINERS.has(parent.type)) && numberOr(n.get("anchor_left"), 0) === numberOr(n.get("anchor_right"), 0) && numberOr(n.get("anchor_top"), 0) === numberOr(n.get("anchor_bottom"), 0) && n.get("offset_right") !== undefined && n.get("offset_bottom") !== undefined;
          const min = vec(n.get("custom_minimum_size"), "Vector2", 2) ?? [0, 0];
          const keep = expand === 0 ? [d.w, d.h] : [0, 0];
          const rw = Math.max(fixed ? Math.max(numberOr(n.get("offset_right"), 0) - numberOr(n.get("offset_left"), 0), min[0]) : viewW, keep[0]);
          const rh = Math.max(fixed ? Math.max(numberOr(n.get("offset_bottom"), 0) - numberOr(n.get("offset_top"), 0), min[1]) : viewH, keep[1]);
          if (!(d.w > 0 && d.h > 0) || !(rw > 0 && rh > 0)) {
            u.unknown ??= "the control's size cannot be read";
            continue;
          }
          const sm = numberOr(n.get("stretch_mode"), 0);
          const fx = (rw * st.x) / d.w;
          const fy = (rh * st.y) / d.h;
          factor = sm === 4 || sm === 5 ? Math.min(fx, fy) : Math.max(fx, fy);
          // The cap changes nothing on screen for a whole image (not an atlas region) whose size is not the control's minimum size.
          fits = expand !== 0 && d.w === textures.get(d.image)?.width;
        }
        if (!fits) u.fixable = false;
        const f = factor * env;
        if (f > u.factor) {
          u.factor = f;
          u.shown = { file: n.scene, node: n.path, type: n.type };
        }
      }
    }
  }

  // ---- an image is reported only when every reference to it was read ----------------------------------------------------
  const total = new Map(); // image → [{file, count}]
  for (const f of project.ext(".tscn", ".tres")) {
    const text = project.text(f);
    if (!text || !/\[ext_resource\b/.test(text)) continue;
    let rf = f.endsWith(".tscn") ? world.scene(f)?.file : tres(f);
    try {
      rf ??= new ResourceFile(text);
    } catch {
      continue;
    }
    for (const [id, e] of rf.ext) {
      const p = project.resolveExt(e.attrs, f);
      if (!p || !uses.has(p)) continue;
      const count = [...text.matchAll(EXT_REF)].filter((x) => x[1] === id).length;
      if (!total.has(p)) total.set(p, []);
      total.get(p).push({ file: f, count });
    }
  }
  const otherText = [...scripts.map((s) => s.text), settingsText, ...project.ext(".gdshader", ".json", ".cfg").map((f) => project.text(f) ?? "")].join("\n");
  const candidates = [];
  for (const [image, u] of uses) {
    const t = textures.get(image);
    if (!t) continue;
    if (u.unknown) {
      skip(u.unknown);
      continue;
    }
    const unread = (total.get(image) ?? []).some(({ file, count }) => count > [...(slots.get(`${file}\0${image}`)?.values() ?? [])].reduce((a, b) => a + b, 0));
    if (unread) {
      skip("also used by a resource or a property the rule does not read");
      continue;
    }
    const dir = image.includes("/") ? image.slice(0, image.lastIndexOf("/") + 1) : "";
    const uid = /^uid="(uid:\/\/[^"]+)"/m.exec(project.text(image + ".import") ?? "")?.[1];
    if (otherText.includes(image.split("/").pop()) || (uid && otherText.includes(uid)) || (dir && otherText.includes(`res://${dir}"`)) || (dir && new RegExp(`res://${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"'\\s]*%`).test(otherText))) {
      skip("named in a script, a shader or a settings file");
      continue;
    }
    if (!(u.factor > 0)) continue;
    const longest = Math.max(t.width, t.height);
    const limit = Math.max(DISPLAY.round, Math.ceil((longest * u.factor) / DISPLAY.round) * DISPLAY.round);
    if (limit > longest * DISPLAY.ratio || (t.sizeLimit > 0 && t.sizeLimit <= limit)) continue;
    const size = importedSize(t.width, t.height, limit);
    const after = vramBytes({ ...size, alpha: t.alpha, channels: t.channels }, { compressed: t.compressed, mipmaps: t.mipmaps, hdr: t.hdr, highQuality: t.highQuality, keepFormat: t.keepFormat });
    if (t.vram - after < DISPLAY.minSavedBytes) continue;
    candidates.push({ file: image, width: t.width, height: t.height, factor: u.factor, displayed: { width: Math.ceil(t.width * u.factor), height: Math.ceil(t.height * u.factor) }, limit, vram: t.vram, vramAfter: after, fixable: u.fixable, uses: u.count, shown: u.shown });
  }
  candidates.sort((a, b) => b.vram - b.vramAfter - (a.vram - a.vramAfter) || (a.file < b.file ? -1 : 1));
  return { candidates, skipped, assumptions, zoom: zoomDynamic ? null : zoom };
}

export function analyze(project, ctx = {}) {
  const { candidates, skipped, assumptions, zoom } = displaySizes(project, ctx.world ?? new World(project));
  const saved = candidates.reduce((a, c) => a + c.vram - c.vramAfter, 0);
  if (!candidates.length || saved < DISPLAY.minTotalBytes) return [];
  const fixable = candidates.filter((c) => c.fixable);
  const fixSaved = fixable.reduce((a, c) => a + c.vram - c.vramAfter, 0);
  const left = Object.values(skipped).reduce((a, b) => a + b, 0);
  return [
    {
      id: "textures/oversized-for-display",
      severity: saved > 256 * 1048576 ? "high" : saved > 32 * 1048576 ? "medium" : "low",
      category: "memory",
      title: `${candidates.length} 2D texture${candidates.length === 1 ? " is" : "s are"} drawn at half ${candidates.length === 1 ? "its" : "their"} pixel size or less (${mb(saved)} MB of VRAM to save)`,
      detail:
        `Godot keeps every texture of a loaded scene in VRAM at its imported size, however small it is drawn. For these images every place that draws them was read (the node's scale and its parents', the control's rect and stretch mode, ${assumptions.viewport} viewport with stretch mode ${assumptions.stretch_mode}${assumptions.largest_display ? `, a display of up to ${assumptions.largest_display}` : ""}${zoom > 1 ? `, Camera2D zoom up to ${zoom}` : ""}), and the largest they are ever shown is half their pixel size or less. ` +
        (fixable.length ? `${fixable.length} of them ${fixable.length === 1 ? "is" : "are"} only drawn by TextureRects that stretch the texture to their own rect, so a cap changes nothing but detail: the textures fix with fit_display writes process/size_limit for ${fixable.length === 1 ? "that file" : "those files"} only (${mb(fixSaved)} MB; re-import after). ` : "") +
        (fixable.length < candidates.length ? `${candidates.length - fixable.length} ${candidates.length - fixable.length === 1 ? "is" : "are"} drawn by a Sprite2D, an AnimatedSprite2D, a NinePatchRect or a keep or tile mode TextureRect, which draw a texture at its own size: a cap alone would shrink ${candidates.length - fixable.length === 1 ? "it" : "them"} on screen. There, resize the source image to size_limit (or set process/size_limit) and multiply the node's scale by source / size_limit; region_rect, AtlasTexture regions and patch margins are in texture pixels and need the same factor. ` : "") +
        (left ? `${left} more texture${left === 1 ? " was" : "s were"} left out because the size on screen cannot be bounded from the files: ${Object.entries(skipped).map(([why, n]) => `${why} (${n})`).join("; ")}.` : ""),
      evidence: candidates.slice(0, 10).map((c) => ({ file: c.file, source: `${c.width}x${c.height}`, displayed_max: `${c.displayed.width}x${c.displayed.height}`, size_limit: c.limit, vram_mb: mb(c.vram), after_mb: mb(c.vramAfter), largest_at: c.shown, uses: c.uses, fix: c.fixable ? "size_limit" : "resize and rescale the node" })),
      metric: { textures: candidates.length, fixable: fixable.length, vram_mb: mb(candidates.reduce((a, c) => a + c.vram, 0)), saved_mb: mb(saved), skipped: left },
      fix: fixable.length ? { fix: "textures", fit_display: true } : null,
      gain: `${mb(saved)} MB of VRAM`,
      risk: "visual",
    },
  ];
}

export const EXPLAIN = {
  "texture-display-size": {
    title: "2D textures larger than they are ever drawn",
    findings: ["textures/oversized-for-display"],
    text: `A 2048 pixel image shown as a 128 pixel icon still takes 16 MB of VRAM uncompressed (and it shimmers, because 2D textures usually have no mipmaps). The audit works out, for every imported image that only 2D nodes draw, the largest size it is ever shown at: the scale of the node and of every node above it (through instanced scenes), the rect of a TextureRect with a stretching stretch_mode (its own offsets when it has a fixed size, otherwise no larger than the viewport), display/window/stretch (disabled or viewport: one unit is one pixel of the base size; canvas_items: up to a ${DISPLAY.maxDisplay.join("x")} display), display/window/stretch/scale and the largest Camera2D zoom written in a scene. It reports an image when that is ${DISPLAY.ratio * 100}% of its pixel size or less. It is conservative and says what it skipped: an image is left out when a script on the node, above it or in its scene touches scale (or the control's size), when an animation track changes scale, size or region, when Camera2D zoom is changed from code, when it is drawn inside a SubViewport, when it is on a 3D material, when any other resource or property references it, or when a script, shader or settings file names it. What to change: for an image only stretched TextureRects draw (evidence fix: size_limit), optimizer_fix {fix: "textures", fit_display: true} writes process/size_limit = the listed size in its .import, for those files only; undo restores them byte for byte. For sprites (evidence fix: resize and rescale the node) the node draws the texture at its own pixel size, so export the image at size_limit pixels and multiply the node's scale by source / size_limit (also region_rect, AtlasTexture regions, hframes stay). Then re-import.`,
    check: "Re-import (optimizer_import, or optimizer_bench with reimport: true), then optimizer_textures for the VRAM total and optimizer_compare on screenshots of the screens that show the images: they should look the same at the largest window size you support.",
  },
};

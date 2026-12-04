// Font rules, from what the files prove: the import settings of dynamic fonts (.ttf, .otf, .woff, .woff2), font
// resources (.tres FontFile, FontVariation, SystemFont), themes, LabelSettings and the font sizes scenes set.
// Facts from Godot 4.7: ResourceImporterDynamicFont options (preload: a list of {chars, glyphs, size} that are
// rendered at import; multichannel_signed_distance_field, default false; oversampling, default 0 = the viewport's)
// and FontFile ("MSDF ... allows for resizing the font in real-time without any performance penalty"; without it
// every size is rasterized into its own glyph cache).
import { statSync } from "node:fs";
import { ResourceFile } from "../godot/tscn.mjs";
import { refId } from "../godot/variant.mjs";
import { gameScenes, worldOf, numberOr } from "./scenes.mjs";

export const FONTS = { preloadGlyphs: 2000, sizes: 8, label3dSize: 96, oversampledPx: 96, hugeBytes: 4 * 1048576 };
const FONT_EXT = [".ttf", ".otf", ".woff", ".woff2", ".ttc", ".otc"];
const FONT_FILE = /\.(?:ttf|otf|woff2?|ttc|otc)$/i;
const mb = (b) => Math.round((b / 1048576) * 10) / 10;

/** The fonts of the project: each dynamic font file with its import, and each font .tres. path → {path, kind, msdf, oversampling, preload, bytes, base}. */
function inventory(project) {
  const fonts = new Map();
  for (const f of project.ext(...FONT_EXT)) {
    if (f.startsWith("addons/")) continue;
    const imp = project.importOf(f);
    if (imp && imp.importer !== "font_data_dynamic") continue;
    let bytes = 0;
    try {
      bytes = statSync(project.abs(f)).size;
    } catch {
      /* gone */
    }
    const preload = imp ? imp.param("preload") : undefined;
    const configs = Array.isArray(preload) ? preload.filter((c) => c && typeof c === "object") : [];
    fonts.set(f, {
      path: f,
      kind: "file",
      imported: !!imp,
      msdf: imp ? imp.param("multichannel_signed_distance_field") === true : null,
      oversampling: imp ? numberOr(imp.param("oversampling"), 0) : 0,
      preload: configs.map((c) => ({ glyphs: (Array.isArray(c.chars) ? c.chars.length : 0) + (Array.isArray(c.glyphs) ? c.glyphs.length : 0), size: c.size?.$ === "Vector2i" ? numberOr(c.size.args[0], 16) : 16 })),
      bytes,
    });
  }
  for (const f of project.ext(".tres")) {
    if (f.startsWith("addons/")) continue;
    const t = project.text(f);
    const type = t ? /^\[gd_resource[^\]]*\btype="(FontFile|FontVariation|SystemFont)"/.exec(t)?.[1] : null;
    if (!type) continue;
    const rf = new ResourceFile(t);
    const res = rf.sections.find((s) => s.tag === "resource");
    let base = null;
    if (type === "FontVariation") {
      const id = refId(res?.get("base_font"));
      const ext = id !== null ? rf.ext.get(id) : null;
      base = ext ? project.resolveExt(ext.attrs, f) : null;
    }
    fonts.set(f, { path: f, kind: type, imported: true, msdf: res?.get("multichannel_signed_distance_field") === true, oversampling: numberOr(res?.get("oversampling"), 0), preload: [], bytes: 0, base });
  }
  return fonts;
}

/** The font a path stands for: a FontVariation is its base font. */
function identity(fonts, path) {
  for (let i = 0, p = path; i < 8 && p; i++) {
    const f = fonts.get(p);
    if (!f) return null;
    if (f.kind !== "FontVariation") return f;
    p = f.base;
  }
  return null;
}

export function analyze(project, ctx = {}) {
  const out = [];
  const fonts = inventory(project);
  if (!fonts.size) return out;
  const world = worldOf(project, ctx);
  const sizes = new Map(); // font path → Map(size → where)
  const label3d = [];
  const note = (path, size, where) => {
    const font = identity(fonts, path);
    if (!font || !(size > 0)) return;
    if (!sizes.has(font.path)) sizes.set(font.path, new Map());
    if (!sizes.get(font.path).has(size)) sizes.get(font.path).set(size, where);
  };
  for (const f of fonts.values()) for (const c of f.preload) note(f.path, c.size, `${f.path}.import (preload)`);
  // The path of the font a property names in `rf` (a file at res path `from`): an ext_resource, or a FontVariation
  // sub-resource through its base_font.
  const fontOf = (rf, from, v) => {
    const id = refId(v);
    if (id === null) return null;
    if (v.$ === "SubResource") {
      const sub = rf.sub.get(id);
      return sub && sub.attrs.type === "FontVariation" ? fontOf(rf, from, sub.get("base_font")) : null;
    }
    const ext = rf.ext.get(id);
    return ext ? project.resolveExt(ext.attrs, from) : null;
  };
  const projectFont = (() => {
    const v = project.setting("gui/theme/custom_font");
    return typeof v === "string" && v ? (v.startsWith("uid://") ? project.uidPath(v) : project.rel(v)) : null;
  })();
  const labelSettings = (rf, from, section, where) => {
    const font = fontOf(rf, from, section.get("font"));
    if (font) note(font, numberOr(section.get("font_size"), 16), where);
  };
  // Scenes: a node that sets a font and a size together, LabelSettings, Label3D.
  for (const f of gameScenes(project)) {
    const sc = world.scene(f);
    if (!sc) continue;
    const rf = sc.file;
    for (const s of rf.sub.values()) if (s.attrs.type === "LabelSettings") labelSettings(rf, f, s, `${f} (LabelSettings)`);
    for (const n of sc.nodes.list) {
      const s = n.section;
      if (n.type === "Label3D") {
        const font = fontOf(rf, f, s.get("font"));
        const size = numberOr(s.get("font_size"), 32);
        if (font) {
          note(font, size, `${f}: ${n.path}`);
          label3d.push({ file: f, node: n.path, font, size });
        }
        continue;
      }
      const own = s.props.filter((p) => p.key.startsWith("theme_override_fonts/")).map((p) => fontOf(rf, f, s.get(p.key))).filter(Boolean);
      const fontSizes = s.props.filter((p) => p.key.startsWith("theme_override_font_sizes/")).map((p) => s.get(p.key)).filter((x) => typeof x === "number");
      // With no font of its own a node draws its sizes with the project's font, when the project names one.
      const used = own.length ? own : projectFont ? [projectFont] : [];
      for (const font of used) for (const size of fontSizes) note(font, size, `${f}: ${n.path}`);
    }
  }
  // Themes and LabelSettings files.
  let themeFont = null;
  const customTheme = project.setting("gui/theme/custom");
  for (const f of project.ext(".tres")) {
    if (f.startsWith("addons/")) continue;
    const t = project.text(f);
    const type = t ? /^\[gd_resource[^\]]*\btype="(Theme|LabelSettings)"/.exec(t)?.[1] : null;
    if (!type) continue;
    const rf = new ResourceFile(t);
    const res = rf.sections.find((s) => s.tag === "resource");
    if (!res) continue;
    if (type === "LabelSettings") {
      labelSettings(rf, f, res, f);
      continue;
    }
    for (const s of rf.sub.values()) if (s.attrs.type === "LabelSettings") labelSettings(rf, f, s, f);
    const font = fontOf(rf, f, res.get("default_font"));
    if (typeof customTheme === "string" && project.rel(customTheme) === f && font) themeFont = font;
    if (!font) continue;
    note(font, numberOr(res.get("default_font_size"), 0), f);
    for (const p of res.props) if (/\/font_sizes\//.test(p.key) && typeof res.get(p.key) === "number") note(font, res.get(p.key), `${f}: ${p.key}`);
  }

  // ---- large glyph preloads -------------------------------------------------------------------------------------
  const preloaded = [...fonts.values()].map((f) => ({ f, glyphs: f.preload.reduce((a, c) => a + c.glyphs, 0) })).filter((x) => x.glyphs >= FONTS.preloadGlyphs).sort((a, b) => b.glyphs - a.glyphs);
  if (preloaded.length) {
    const total = preloaded.reduce((a, x) => a + x.glyphs, 0);
    out.push({
      id: "fonts/large-preload",
      severity: total >= FONTS.preloadGlyphs * 10 ? "medium" : "low",
      category: "memory",
      title: `${preloaded.length} font${preloaded.length === 1 ? "" : "s"} pre-render ${total} glyphs at import`,
      detail: "Every glyph in an import's preload configurations is rasterized at import, for each configured size, and saved in the imported font: the file grows, and all of those glyph textures are loaded into memory with the font whether or not the game ever shows the characters. Preload only what appears on the first screens (the Latin range of the UI font, the digits of the HUD font) and let the rest be rendered on first use, or turn on multichannel_signed_distance_field, where one set of glyphs serves every size.",
      evidence: preloaded.slice(0, 8).map(({ f, glyphs }) => ({ file: f.path, glyphs, configurations: f.preload.length, sizes: [...new Set(f.preload.map((c) => c.size))] })),
      metric: { fonts: preloaded.length, glyphs: total },
      fix: null,
      risk: "reimport",
    });
  }

  // ---- many sizes of a font that is rasterized per size -------------------------------------------------------------
  const manySizes = [...sizes.entries()].map(([path, m]) => ({ font: fonts.get(path), m })).filter(({ font, m }) => font.msdf === false && m.size >= FONTS.sizes).sort((a, b) => b.m.size - a.m.size);
  if (manySizes.length) {
    out.push({
      id: "fonts/many-sizes-no-msdf",
      severity: "low",
      category: "memory",
      title: `${manySizes.length} font${manySizes.length === 1 ? " is" : "s are"} used at ${FONTS.sizes} or more sizes without MSDF`,
      detail: `A dynamic font without multichannel_signed_distance_field keeps a separate cache of rasterized glyphs for every size it is drawn at (and for every oversampling factor the window's stretch gives it): each size is its own set of glyph textures, filled on first use, which is a hitch per new glyph and memory per size. With MSDF on, one set of glyphs is generated once and drawn at any size. Turn it on in the font's import settings (Rendering > Multichannel Signed Distance Field) and re-import, or bring the UI down to a few sizes. MSDF does not hint, so keep it off for small pixel-precise body text if that looks softer, and check fonts with overlapping contours.`,
      evidence: manySizes.slice(0, 8).map(({ font, m }) => ({ file: font.path, sizes: [...m.keys()].sort((a, b) => a - b), seen_in: [...new Set(m.values())].slice(0, 4) })),
      metric: { fonts: manySizes.length, sizes_max: manySizes[0].m.size },
      fix: null,
      risk: "visual",
    });
  }

  // ---- large Label3D text from a rasterized font ----------------------------------------------------------------
  const bigLabels = label3d.filter((l) => l.size >= FONTS.label3dSize && identity(fonts, l.font)?.msdf === false);
  if (bigLabels.length) {
    out.push({
      id: "fonts/label3d-without-msdf",
      severity: "low",
      category: "quality",
      title: `${bigLabels.length} Label3D node${bigLabels.length === 1 ? " draws" : "s draw"} large text with a font that has MSDF off`,
      detail: `A Label3D rasterizes its glyphs at font_size and scales them in the world, so seen from far it shimmers and seen from near it blurs; a font_size of ${FONTS.label3dSize} or more to hide that makes every glyph a large texture in its own size cache. With multichannel_signed_distance_field on in the font's import, the glyphs stay sharp at any distance from one small set: turn it on, re-import, and lower font_size back (pixel_size sets the size in the world).`,
      evidence: bigLabels.slice(0, 8).map((l) => ({ file: l.file, node: l.node, font: l.font, font_size: l.size })),
      metric: { labels: bigLabels.length },
      fix: null,
      risk: "visual",
    });
  }

  // ---- oversampling above 1 at large sizes ------------------------------------------------------------------------
  const oversampled = [...fonts.values()].filter((f) => f.msdf === false && f.oversampling > 1).map((f) => ({ f, max: Math.max(0, ...(sizes.get(f.path)?.keys() ?? [])) })).filter((x) => x.max * x.f.oversampling >= FONTS.oversampledPx);
  if (oversampled.length) {
    out.push({
      id: "fonts/oversampling-large-sizes",
      severity: "low",
      category: "memory",
      title: `${oversampled.length} font${oversampled.length === 1 ? " is" : "s are"} oversampled at large sizes`,
      detail: "The import's oversampling factor overrides the viewport's: every glyph is rasterized at size x oversampling pixels, so a factor of 2 takes four times the glyph texture memory and rasterizing time. At the sizes this font is used at, that is glyphs of the pixel sizes listed. Set oversampling back to 0 (the viewport's own factor, which already follows the window's stretch scale), or use MSDF for large text.",
      evidence: oversampled.slice(0, 8).map(({ f, max }) => ({ file: f.path, oversampling: f.oversampling, largest_size: max, glyph_px: Math.round(max * f.oversampling) })),
      metric: { fonts: oversampled.length },
      fix: null,
      risk: "reimport",
    });
  }

  // ---- huge font files every screen loads ---------------------------------------------------------------------------
  const startup = new Map(); // font path → why it loads at startup
  const atStart = (path, why) => {
    const font = identity(fonts, path ?? "");
    if (font && font.kind === "file" && font.bytes >= FONTS.hugeBytes && !startup.has(font.path)) startup.set(font.path, why);
  };
  atStart(projectFont, "gui/theme/custom_font");
  atStart(themeFont, `the default font of gui/theme/custom (${typeof customTheme === "string" ? project.rel(customTheme) : ""})`);
  const main = project.mainScene;
  const mainFile = main ? world.scene(main)?.file : null;
  if (mainFile) for (const e of mainFile.ext.values()) {
    const p = project.resolveExt(e.attrs, main);
    if (p && FONT_FILE.test(p)) atStart(p, `the main scene (${main})`);
  }
  if (startup.size) {
    const list = [...startup.entries()].map(([path, why]) => ({ font: fonts.get(path), why })).sort((a, b) => b.font.bytes - a.font.bytes);
    const total = list.reduce((a, x) => a + x.font.bytes, 0);
    out.push({
      id: "fonts/huge-font-at-startup",
      severity: total >= 16 * 1048576 ? "medium" : "low",
      category: "loading",
      title: `${list.length} font file${list.length === 1 ? "" : "s"} of ${mb(FONTS.hugeBytes)} MB or more load${list.length === 1 ? "s" : ""} at startup (${mb(total)} MB)`,
      detail: "A dynamic font is loaded whole: the file's bytes stay in memory for as long as the font is in use, and a font the project theme or the main scene names is read before the first frame. Fonts this large are usually full CJK sets. Subset the font to the characters the game shows (pyftsubset from fonttools, with the text of the translations as input), or keep a small Latin font as the default and add the large one as a fallback only for the locales that need it (load it when the locale is chosen and append it to the font's fallbacks).",
      evidence: list.slice(0, 8).map(({ font, why }) => ({ file: font.path, mb: mb(font.bytes), loaded_by: why })),
      metric: { fonts: list.length, mb: mb(total) },
      fix: null,
      risk: "none",
    });
  }
  return out;
}

export const EXPLAIN = {
  fonts: {
    title: "Fonts: glyph caches, MSDF, preloads and large font files",
    findings: ["fonts/"],
    text: `Godot rasterizes a dynamic font's glyphs on first use into glyph textures, one cache per font size (and per oversampling factor). The font rules read only files: the font's .import (preload, multichannel_signed_distance_field, oversampling), .tres FontFile, FontVariation (counted as its base font) and SystemFont, Theme and LabelSettings resources, and the sizes scenes set next to a font. Sizes set from scripts or inherited through a theme the audit cannot tie to the font are not counted, so the counts are a lower bound. fonts/large-preload (${FONTS.preloadGlyphs} or more glyphs over the import's preload configurations): trim the preload in the font's Advanced Import Settings to the characters of the first screens. fonts/many-sizes-no-msdf (${FONTS.sizes} or more distinct sizes, MSDF off): turn on Multichannel Signed Distance Field in the Import dock and re-import, or reduce the sizes. fonts/label3d-without-msdf (a Label3D with font_size ${FONTS.label3dSize} or more on such a font): the same switch, then lower font_size. fonts/oversampling-large-sizes (import oversampling above 1 where size x oversampling reaches ${FONTS.oversampledPx} pixels): set oversampling to 0. fonts/huge-font-at-startup (a font file of ${mb(FONTS.hugeBytes)} MB or more named by gui/theme/custom_font, by the default font of the gui/theme/custom theme or by the main scene): subset it or load it as a locale fallback. MSDF glyphs are not hinted and need fonts without overlapping contours; compare small body text before and after.`,
    check: "Re-import (optimizer_import) after changing a font's import settings. Compare the first-run hitches when new text appears and the static memory of the UI scenes (optimizer_bench); look at small text and at Label3D from near and far.",
  },
};

// UI rules: Control trees that re-sort in cascades or cost overdraw, read from the scene files. Thresholds are
// deliberately high: ordinary menus and HUDs stay quiet. Facts from the Godot 4.7 class reference: a Container
// re-sorts its children when one of them changes its minimum size (Container.queue_sort, Control.
// update_minimum_size), Label.autowrap_mode (0 = off), CanvasItem.clip_children (0 = disabled) and CanvasGroup
// (both draw the subtree into a buffer first), Control anchors (anchors_preset 15 = full rect).
import { imageInfo } from "../godot/image.mjs";
import { rootScenes, expanded, worldOf, ancestors, parentPath, CONTAINERS, isControl, numberOr } from "./scenes.mjs";

export const UI = { depth: 10, labels: 100, clipSubtree: 100, clipGroups: 16, layers: 3 };
const FULL_RECT = 15; // Control.PRESET_FULL_RECT
const LAYER_TYPES = new Set(["ColorRect", "TextureRect", "Panel"]);
// Containers that give a single child their whole rect: a full-rect chain goes through them.
const FILLING = new Set(["MarginContainer", "PanelContainer"]);

const alphaOf = (v) => (v && v.$ === "Color" && typeof v.args[3] === "number" ? v.args[3] : 1);
const fullRect = (n) => n.get("anchors_preset") === FULL_RECT || (numberOr(n.get("anchor_right"), 0) === 1 && numberOr(n.get("anchor_bottom"), 0) === 1 && numberOr(n.get("anchor_left"), 0) === 0 && numberOr(n.get("anchor_top"), 0) === 0);

export function analyze(project, ctx = {}) {
  const out = [];
  const world = worldOf(project, ctx);
  for (const scene of rootScenes(project, world)) {
    const { nodes, byPath } = expanded(world, scene);
    if (!nodes.some((n) => CONTAINERS.has(n.type) || LAYER_TYPES.has(n.type) || n.type === "Label" || n.type === "CanvasGroup" || n.get("clip_children") !== undefined)) continue;
    const add = (f) => out.push({ scene, ...f });
    const hidden = new Map(); // path → hidden by itself or an ancestor
    const isHidden = (n) => {
      if (hidden.has(n.path)) return hidden.get(n.path);
      const p = byPath.get(parentPath(n.path) ?? "");
      const v = n.get("visible") === false || (p ? isHidden(p) : false);
      hidden.set(n.path, v);
      return v;
    };

    // ---- containers nested deep ---------------------------------------------------------------------------------
    const depthOf = new Map(); // container path → containers in the unbroken chain down to it
    let deepest = [];
    for (const n of nodes) {
      if (!CONTAINERS.has(n.type)) continue;
      const p = byPath.get(parentPath(n.path) ?? "");
      const d = (p && depthOf.has(p.path) ? depthOf.get(p.path) : 0) + 1;
      depthOf.set(n.path, d);
      if (d >= UI.depth) deepest.push({ ...n, nesting: d });
    }
    if (deepest.length) {
      // Only the ends of the chains: a container that has a deep container below it is part of that one's chain.
      const inner = new Set(deepest.map((n) => parentPath(n.path)));
      deepest = deepest.filter((n) => !inner.has(n.path)).sort((a, b) => b.nesting - a.nesting);
      const max = deepest[0].nesting;
      add({
        id: "ui/nested-containers-deep",
        severity: "low",
        category: "ui",
        title: `Containers nested ${max} deep (${deepest.length} chain${deepest.length === 1 ? "" : "s"} of ${UI.depth} or more)`,
        detail: `When a Control changes its minimum size (a label gets new text, a child is shown or hidden), its container re-sorts its children, then updates its own minimum size, which makes the container above it re-sort, and so on to the top of the chain: here through ${max} containers for one change, and every re-sorted container redraws. A HUD value that changes every frame at the bottom of such a chain re-lays-out the whole chain every frame. Flatten the tree: one GridContainer in place of nested HBox and VBox pairs, margins from a theme StyleBox (content margins) instead of a MarginContainer per level, and give labels whose text changes a custom_minimum_size (or fixed width digits) so their minimum size stays the same.`,
        evidence: deepest.slice(0, 8).map((n) => ({ file: n.scene, node: n.path, nesting: n.nesting })),
        metric: { max_nesting: max, chains: deepest.length },
        fix: null,
        risk: "code",
      });
    }

    // ---- many visible labels that wrap --------------------------------------------------------------------------
    const wrapping = nodes.filter((n) => n.type === "Label" && numberOr(n.get("autowrap_mode"), 0) !== 0 && !isHidden(n));
    if (wrapping.length >= UI.labels) {
      const files = new Map();
      for (const n of wrapping) files.set(n.scene, (files.get(n.scene) ?? 0) + 1);
      add({
        id: "ui/many-visible-labels-autowrap",
        severity: wrapping.length >= UI.labels * 5 ? "medium" : "low",
        category: "ui",
        title: `${wrapping.length} visible Labels wrap their text in one scene`,
        detail: "A Label with autowrap on breaks its lines again whenever its width changes, and its height then depends on its width: the container sorts it, the label reports a new minimum height, and the container sorts again. With hundreds visible at once (a long list, a chat log, an inventory) every resize or scroll-container update does that for all of them. Show only the rows in view (a virtual list: reuse a screenful of row nodes and set their text as the list scrolls), turn autowrap off for single-line labels (text_overrun_behavior trims instead), or put the long text in one RichTextLabel.",
        evidence: [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([file, count]) => ({ file, labels: count, node: wrapping.find((n) => n.scene === file).path })),
        metric: { labels: wrapping.length },
        fix: null,
        risk: "code",
      });
    }

    // ---- clip_children and CanvasGroup over large subtrees --------------------------------------------------------
    const groups = nodes.filter((n) => (n.type === "CanvasGroup" || numberOr(n.get("clip_children"), 0) > 0) && !isHidden(n));
    if (groups.length) {
      const count = new Map(groups.map((g) => [g.path, 0]));
      for (const n of nodes) for (const a of ancestors(byPath, n.path)) if (count.has(a.path)) count.set(a.path, count.get(a.path) + 1);
      const heavy = groups.map((g) => ({ ...g, descendants: count.get(g.path) })).filter((g) => g.descendants >= UI.clipSubtree).sort((a, b) => b.descendants - a.descendants);
      if (heavy.length || groups.length >= UI.clipGroups) {
        add({
          id: "ui/clip-children-heavy",
          severity: "low",
          category: "ui",
          title: heavy.length ? `${heavy.length} clipping group${heavy.length === 1 ? "" : "s"} over ${UI.clipSubtree} or more nodes (largest: ${heavy[0].descendants})` : `${groups.length} CanvasGroup and clip_children nodes in one scene`,
          detail: "A CanvasGroup, and any CanvasItem with clip_children on, draws its whole subtree into an off-screen buffer first and then draws that buffer as one image: a copy of the covered screen area every frame, and the nodes inside can no longer batch with their neighbours outside. Over a large subtree, or many times in one scene, that is fill rate and draw calls on every frame, whether or not anything moves. For rectangular clipping use Control.clip_contents (a scissor rectangle, free); keep clip_children and CanvasGroup for the few places that need a shaped mask or group opacity, around as few nodes as possible.",
          evidence: (heavy.length ? heavy : groups).slice(0, 8).map((g) => ({ file: g.scene, node: g.path, type: g.type, ...(g.descendants !== undefined ? { descendants: g.descendants } : {}) })),
          metric: { groups: groups.length, heavy: heavy.length },
          fix: null,
          risk: "visual",
        });
      }
    }

    // ---- stacked full-screen translucent layers -----------------------------------------------------------------
    const layers = [];
    for (const n of nodes) {
      if (!LAYER_TYPES.has(n.type) || isHidden(n) || !fullRect(n)) continue;
      // Full screen only when every Control above it is full rect too (a non-Control parent gives the viewport's rect).
      const up = ancestors(byPath, n.path);
      if (up.some((a) => a.type === "SubViewport" || (isControl(a) && (!fullRect(a) || (CONTAINERS.has(a.type) && !FILLING.has(a.type)))))) continue;
      let alpha = alphaOf(n.get("modulate")) * alphaOf(n.get("self_modulate"));
      for (const a of up) alpha *= alphaOf(a.get("modulate"));
      let why = alpha < 1 ? "modulate" : null;
      if (n.type === "ColorRect" && alphaOf(n.get("color")) < 1) why = "color alpha";
      else if (n.type === "TextureRect" && !why) {
        const tex = n.ref("texture");
        const info = tex && /\.(png|webp|tga)$/i.test(tex.key) && project.exists(tex.key) ? imageInfo(project.abs(tex.key)) : null;
        if (info?.alpha) why = "texture with alpha";
      }
      if (why && alpha > 0) layers.push({ ...n, why });
    }
    if (layers.length >= UI.layers) {
      add({
        id: "ui/full-screen-transparent-layers",
        severity: (ctx.target === "mobile" || ctx.target === "web") && layers.length >= UI.layers + 2 ? "medium" : "low",
        category: "ui",
        title: `${layers.length} full-screen translucent layers are visible at once`,
        detail: `Each of these covers the whole screen and blends over what is below it: the GPU shades every pixel of the screen once more per layer (${layers.length} extra full-screen passes here), which is what limits integrated and mobile GPUs. Hide the layers that are not in use (visible = false, not alpha 0.01; a hidden one is not counted), merge tints and vignettes into one layer or one shader, give the bottom one an opaque colour when nothing shows through it, and shrink overlays that only decorate a corner to the area they cover.`,
        evidence: layers.slice(0, 8).map((n) => ({ file: n.scene, node: n.path, type: n.type, translucent_by: n.why })),
        metric: { layers: layers.length },
        fix: null,
        risk: "visual",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  "ui-layout": {
    title: "UI: container cascades, wrapping labels, clipping groups and full-screen overdraw",
    findings: ["ui/"],
    text: `Controls cost nothing while nothing changes; these four patterns make them cost every frame or every change. ui/nested-containers-deep (an unbroken chain of ${UI.depth} or more containers): a minimum-size change at the bottom re-sorts every container above it. Flatten with GridContainer, theme content margins and custom_minimum_size on labels that change. ui/many-visible-labels-autowrap (${UI.labels} or more visible Labels with autowrap_mode on in one scene): each re-breaks its lines on every width change and sorts its container twice. Show only the rows in view, or turn autowrap off where the text is one line. ui/clip-children-heavy (a CanvasGroup or a clip_children node over ${UI.clipSubtree} or more nodes, or ${UI.clipGroups} of them in a scene): the subtree is drawn into a buffer and copied back every frame. Use Control.clip_contents for rectangles. ui/full-screen-transparent-layers (${UI.layers} or more visible full-rect ColorRect, TextureRect or Panel nodes that are translucent by colour, modulate or an image with an alpha channel): one more full-screen blend per layer. Hide what is not shown, merge the rest. The evidence names the scene file and node path of each. The audit reads the scene files: a node hidden with visible = false (itself or an ancestor) is left out, and what scripts show, hide or build at run time is not seen; optimizer_census counts the live canvas items.`,
    check: "optimizer_bench: the canvas draw calls and the frame time at a station with the UI open, before and after; on a phone or an integrated GPU the GPU time is what moves. The editor's Visual Profiler shows the time of the canvas pass.",
  },
};

// Scene and settings rules of the newer families: bodies (physics), particles, UI, fonts and app settings. Each
// fires on the pattern with its evidence and stays quiet on the near miss.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call } from "./helpers.mjs";
import { project, audit, ids, find, node, scene, many, png, textureImport, extTex, withProjects } from "./fixture.mjs";

const quiet = (p, id, target) => assert.ok(!ids(audit(p.dir, target)).includes(id), `${id} in ${p.dir}`);

// ---- physics ----------------------------------------------------------------------------------------------------

test("physics: contact monitoring on many rigid bodies, counted through instanced scenes; few or unmonitored are quiet", () => {
  const crate = (monitor, max) => `[gd_scene format=3]\n\n[node name="Crate" type="RigidBody3D"]\n${monitor ? "contact_monitor = true\n" : ""}max_contacts_reported = ${max}\n`;
  const ext = `[ext_resource type="PackedScene" path="res://crate.tscn" id="1"]\n\n`;
  const place = (n) => many(n, (i) => `[node name="C${i}" parent="." instance=ExtResource("1")]\n`);
  const world = (n) => scene(node("Cam", "Camera3D") + place(n), { ext, root: "Node3D" });
  const bad = project({ files: { "main.tscn": world(40), "crate.tscn": crate(true, 8) } });
  const few = project({ files: { "main.tscn": world(6), "crate.tscn": crate(true, 8) } });
  const off = project({ files: { "main.tscn": world(40), "crate.tscn": crate(false, 8) } });
  const zero = project({ files: { "main.tscn": world(40), "crate.tscn": crate(true, 0) } });
  const slots = project({ files: { "main.tscn": world(10), "crate.tscn": crate(true, 64) } });
  withProjects([bad, few, off, zero, slots], () => {
    const f = find(audit(bad.dir), "physics/contact-monitor-many");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.metric, { bodies: 40, contact_slots: 320 });
    assert.deepEqual(f.evidence, [{ file: "crate.tscn", type: "RigidBody3D", count: 40, node: "C0", max_contacts_reported: 8 }]);
    assert.match(f.detail, /crate\.tscn, placed 40 times/);
    assert.equal(find(audit(slots.dir), "physics/contact-monitor-many").metric.contact_slots, 640);
    for (const p of [few, off, zero]) quiet(p, "physics/contact-monitor-many");
  });
});

test("physics: a concave shape on a moving body is reported; on a static or statically frozen body it is not", () => {
  const sub = `[sub_resource type="ConcavePolygonShape3D" id="tri"]\ndata = PackedVector3Array(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1)\n\n[sub_resource type="BoxShape3D" id="box"]\n\n`;
  const body = (type, shape, props = []) => scene(node("Body", type, props) + node("Shape", "CollisionShape3D", [`shape = SubResource("${shape}")`], "Body"), { sub, root: "Node3D" });
  const rigid = project({ files: { "main.tscn": body("RigidBody3D", "tri") } });
  const character = project({ files: { "main.tscn": body("CharacterBody3D", "tri") } });
  const fixed = project({ files: { "main.tscn": body("StaticBody3D", "tri") } });
  const frozen = project({ files: { "main.tscn": body("RigidBody3D", "tri", ["freeze = true"]) } });
  const kinematic = project({ files: { "main.tscn": body("RigidBody3D", "tri", ["freeze = true", "freeze_mode = 1"]) } });
  const box = project({ files: { "main.tscn": body("RigidBody3D", "box") } });
  withProjects([rigid, character, fixed, frozen, kinematic, box], () => {
    const f = find(audit(rigid.dir), "physics/concave-on-moving-body");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence, [{ file: "main.tscn", node: "Body/Shape", body: "RigidBody3D", faces: 2 }]);
    assert.equal(find(audit(character.dir), "physics/concave-on-moving-body").severity, "low");
    assert.ok(find(audit(kinematic.dir), "physics/concave-on-moving-body"));
    for (const p of [fixed, frozen, box]) quiet(p, "physics/concave-on-moving-body");
  });
});

// ---- particles --------------------------------------------------------------------------------------------------

test("particles: a default visibility box the particles leave, a zero box and a huge box are reported; a fitted one is quiet", () => {
  const mat = (speed) => `[sub_resource type="ParticleProcessMaterial" id="m"]\ninitial_velocity_max = ${speed}\n\n`;
  const one = (props, speed = 20, lifetime = 2) => scene(node("Fx", "GPUParticles3D", ['process_material = SubResource("m")', `lifetime = ${lifetime}`, ...props]), { sub: mat(speed), root: "Node3D" });
  const bad = project({ files: { "main.tscn": one([]) } });
  const zero = project({ files: { "main.tscn": one(["visibility_aabb = AABB(0, 0, 0, 0, 0, 0)"]) } });
  const fitted = project({ files: { "main.tscn": one(["visibility_aabb = AABB(-60, -60, -60, 120, 120, 120)"]) } });
  const slow = project({ files: { "main.tscn": one([], 0, 1) } });
  const hidden = project({ files: { "main.tscn": one(["visible = false"]) } });
  const huge = project({ files: { "main.tscn": one(["visibility_aabb = AABB(-2000, -50, -2000, 4000, 100, 4000)"]) } });
  const rect = project({ files: { "main.tscn": scene(node("Rain", "GPUParticles2D", ["visibility_rect = Rect2(-20000, -20000, 40000, 40000)"]) + node("Dust", "GPUParticles2D", ["visibility_rect = Rect2(-300, -300, 600, 600)"])) } });
  withProjects([bad, zero, fitted, slow, hidden, huge, rect], () => {
    const f = find(audit(bad.dir), "particles/missing-visibility-aabb");
    assert.ok(f, "finding expected");
    // 20 m/s for 2 s, plus 9.8 m/s2 of gravity over 2 s: 40 + 19.6.
    assert.deepEqual(f.evidence, [{ file: "main.tscn", node: "Fx", box: "default (4 m each way)", reach_m: 59.6 }]);
    assert.equal(find(audit(zero.dir), "particles/missing-visibility-aabb").evidence[0].box, "zero size");
    for (const p of [fitted, slow, hidden, huge]) quiet(p, "particles/missing-visibility-aabb");
    assert.equal(find(audit(huge.dir), "particles/huge-visibility-rect").evidence[0].size, "4000 x 100 x 4000 m");
    assert.deepEqual(find(audit(rect.dir), "particles/huge-visibility-rect").evidence.map((e) => e.node), ["Rain"]);
    for (const p of [bad, fitted]) quiet(p, "particles/huge-visibility-rect");
  });
});

test("particles: heavy CPUParticles where GPU particles run; small, idle or Compatibility ones are quiet, 2000+ stays with world/heavy-particles", () => {
  const sys = (type, amount, props = []) => node(`P${amount}`, type, [`amount = ${amount}`, ...props]);
  const main = scene(sys("CPUParticles2D", 800) + sys("CPUParticles2D", 100) + sys("CPUParticles2D", 900, ["emitting = false"]) + sys("CPUParticles3D", 600) + sys("CPUParticles3D", 3000));
  const bad = project({ files: { "main.tscn": main } });
  const compat = project({ renderer: "GL Compatibility", settings: { rendering: ['renderer/rendering_method="gl_compatibility"'] }, files: { "main.tscn": main } });
  const small = project({ files: { "main.tscn": scene(sys("CPUParticles2D", 100)) } });
  withProjects([bad, compat, small], () => {
    const f = find(audit(bad.dir), "particles/cpu-particles-heavy");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.metric, { systems: 2, particles: 1400 });
    assert.deepEqual(f.evidence.map((e) => [e.type, e.amount]).sort(), [["CPUParticles2D", 800], ["CPUParticles3D", 600]]);
    for (const p of [compat, small]) quiet(p, "particles/cpu-particles-heavy");
    quiet(bad, "particles/cpu-particles-heavy", "web"); // the web target renders with Compatibility
  });
});

// ---- UI ---------------------------------------------------------------------------------------------------------

test("ui: containers nested ten deep are reported with the end of the chain; nine deep or broken by a Control are quiet", () => {
  const chain = (n, breakAt = -1) => {
    let out = "";
    let parent = ".";
    for (let i = 0; i < n; i++) {
      out += node(`B${i}`, i === breakAt ? "Control" : i % 2 ? "HBoxContainer" : "VBoxContainer", ["layout_mode = 2"], parent);
      parent = parent === "." ? `B${i}` : `${parent}/B${i}`;
    }
    return scene(out + node("Value", "Label", ["layout_mode = 2"], parent), { root: "Control" });
  };
  const deep = project({ files: { "main.tscn": chain(11) } });
  const nine = project({ files: { "main.tscn": chain(9) } });
  const broken = project({ files: { "main.tscn": chain(11, 5) } });
  withProjects([deep, nine, broken], () => {
    const f = find(audit(deep.dir), "ui/nested-containers-deep");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.metric, { max_nesting: 11, chains: 1 });
    assert.equal(f.evidence[0].node, "B0/B1/B2/B3/B4/B5/B6/B7/B8/B9/B10");
    for (const p of [nine, broken]) quiet(p, "ui/nested-containers-deep");
  });
});

test("ui: a hundred visible wrapping labels are reported; hidden ones or labels without autowrap are not", () => {
  const list = (n, props, rootProps = []) => scene(node("List", "VBoxContainer", rootProps) + many(n, (i) => node(`Row${i}`, "Label", props, "List")), { root: "Control" });
  const bad = project({ files: { "main.tscn": list(120, ["autowrap_mode = 3"]) } });
  const hidden = project({ files: { "main.tscn": list(120, ["autowrap_mode = 3"], ["visible = false"]) } });
  const plain = project({ files: { "main.tscn": list(120, ['text = "a"']) } });
  const few = project({ files: { "main.tscn": list(40, ["autowrap_mode = 3"]) } });
  withProjects([bad, hidden, plain, few], () => {
    const f = find(audit(bad.dir), "ui/many-visible-labels-autowrap");
    assert.ok(f, "finding expected");
    assert.equal(f.metric.labels, 120);
    assert.deepEqual(f.evidence, [{ file: "main.tscn", labels: 120, node: "List/Row0" }]);
    for (const p of [hidden, plain, few]) quiet(p, "ui/many-visible-labels-autowrap");
  });
});

test("ui: clip_children or a CanvasGroup over a large subtree is reported; a small one or clip_contents is quiet", () => {
  const tree = (type, props, n) => scene(node("Mask", type, props) + many(n, (i) => node(`I${i}`, "TextureRect", [], "Mask")), { root: "Control" });
  const clip = project({ files: { "main.tscn": tree("Panel", ["clip_children = 1"], 150) } });
  const group = project({ files: { "main.tscn": tree("CanvasGroup", [], 150) } });
  const small = project({ files: { "main.tscn": tree("Panel", ["clip_children = 1"], 20) } });
  const scissor = project({ files: { "main.tscn": tree("Panel", ["clip_contents = true"], 150) } });
  withProjects([clip, group, small, scissor], () => {
    const f = find(audit(clip.dir), "ui/clip-children-heavy");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.evidence, [{ file: "main.tscn", node: "Mask", type: "Panel", descendants: 150 }]);
    assert.equal(find(audit(group.dir), "ui/clip-children-heavy").evidence[0].type, "CanvasGroup");
    for (const p of [small, scissor]) quiet(p, "ui/clip-children-heavy");
  });
});

test("ui: stacked full-screen translucent layers are reported; opaque, hidden or partial ones are not", () => {
  const full = ["layout_mode = 3", "anchors_preset = 15", "anchor_right = 1.0", "anchor_bottom = 1.0"];
  const layer = (name, extra, type = "ColorRect") => node(name, type, [...full, ...extra]);
  const bad = project({ files: { "main.tscn": scene(layer("Tint", ["color = Color(0, 0, 0, 0.4)"]) + layer("Flash", ["modulate = Color(1, 1, 1, 0.5)"]) + layer("Vignette", ['texture = ExtResource("1")'], "TextureRect") + layer("Bg", ["color = Color(0, 0, 0, 1)"]), { ext: extTex("1", "vignette.png") + "\n", root: "Control", rootProps: full }), "vignette.png": png(8, 8), "vignette.png.import": textureImport() } });
  const hidden = project({ files: { "main.tscn": scene(layer("A", ["color = Color(0, 0, 0, 0.4)"]) + layer("B", ["color = Color(0, 0, 0, 0.4)", "visible = false"]) + layer("C", ["color = Color(0, 0, 0, 0.4)"]), { root: "Control", rootProps: full }) } });
  const opaque = project({ files: { "main.tscn": scene(many(4, (i) => layer(`L${i}`, ["color = Color(0.1, 0.1, 0.1, 1)"])), { root: "Control", rootProps: full }) } });
  const corner = project({ files: { "main.tscn": scene(many(4, (i) => node(`L${i}`, "ColorRect", ["offset_right = 64.0", "offset_bottom = 64.0", "color = Color(0, 0, 0, 0.4)"])), { root: "Control", rootProps: full }) } });
  withProjects([bad, hidden, opaque, corner], () => {
    const f = find(audit(bad.dir), "ui/full-screen-transparent-layers");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence.map((e) => [e.node, e.translucent_by]), [["Tint", "color alpha"], ["Flash", "modulate"], ["Vignette", "texture with alpha"]]);
    for (const p of [hidden, opaque, corner]) quiet(p, "ui/full-screen-transparent-layers");
  });
});

// ---- fonts ------------------------------------------------------------------------------------------------------

const fontImport = ({ msdf = false, oversampling = 0, preload = "[]" } = {}) => `[remap]\n\nimporter="font_data_dynamic"\ntype="FontFile"\n\n[params]\n\nRendering=null\nantialiasing=1\nmultichannel_signed_distance_field=${msdf}\nmsdf_pixel_range=8\nmsdf_size=48\noversampling=${oversampling}\npreload=${preload}\n`;
const fontExt = `[ext_resource type="FontFile" path="res://ui.ttf" id="f"]\n\n`;
const sized = (sizes) => scene(many(sizes.length, (i) => node(`T${i}`, "Label", ['theme_override_fonts/font = ExtResource("f")', `theme_override_font_sizes/font_size = ${sizes[i]}`])), { ext: fontExt, root: "Control" });

test("fonts: a large glyph preload is reported with its sizes; a small one is quiet", () => {
  const config = (n, size) => `{\n"chars": [${Array.from({ length: n }, (_, i) => 19968 + i).join(", ")}],\n"glyphs": [],\n"name": "CJK",\n"size": Vector2i(${size}, 0)\n}`;
  const bad = project({ files: { "main.tscn": scene(""), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport({ preload: `[${config(1500, 16)}, ${config(1500, 32)}]` }) } });
  const small = project({ files: { "main.tscn": scene(""), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport({ preload: `[${config(95, 16)}]` }) } });
  withProjects([bad, small], () => {
    const f = find(audit(bad.dir), "fonts/large-preload");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.evidence, [{ file: "ui.ttf", glyphs: 3000, configurations: 2, sizes: [16, 32] }]);
    quiet(small, "fonts/large-preload");
  });
});

test("fonts: many sizes of a font without MSDF are reported; with MSDF or few sizes it is quiet", () => {
  const sizes = [10, 12, 14, 16, 18, 24, 32, 48, 64];
  const bad = project({ files: { "main.tscn": sized(sizes), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport() } });
  const msdf = project({ files: { "main.tscn": sized(sizes), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport({ msdf: true }) } });
  const few = project({ files: { "main.tscn": sized([12, 16, 24]), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport() } });
  // The same sizes reach the font through a theme and a FontVariation.
  const theme = `[gd_resource type="Theme" format=3]\n\n[ext_resource type="FontVariation" path="res://bold.tres" id="1"]\n\n[resource]\ndefault_font = ExtResource("1")\ndefault_font_size = 16\n${sizes.map((s, i) => `Kind${i}/font_sizes/font_size = ${s}`).join("\n")}\n`;
  const variation = `[gd_resource type="FontVariation" format=3]\n\n[ext_resource type="FontFile" path="res://ui.ttf" id="1"]\n\n[resource]\nbase_font = ExtResource("1")\nvariation_embolden = 0.8\n`;
  const themed = project({ files: { "main.tscn": scene(""), "ui.ttf": Buffer.alloc(64), "ui.ttf.import": fontImport(), "theme.tres": theme, "bold.tres": variation } });
  withProjects([bad, msdf, few, themed], () => {
    const f = find(audit(bad.dir), "fonts/many-sizes-no-msdf");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.evidence[0].sizes, sizes);
    assert.equal(f.evidence[0].file, "ui.ttf");
    assert.deepEqual(find(audit(themed.dir), "fonts/many-sizes-no-msdf").evidence[0].sizes, sizes);
    for (const p of [msdf, few]) quiet(p, "fonts/many-sizes-no-msdf");
  });
});

test("fonts: a large Label3D on a font without MSDF and oversampling at large sizes are reported; MSDF or defaults are quiet", () => {
  const label = (size) => scene(node("Sign", "Label3D", ['font = ExtResource("f")', `font_size = ${size}`]), { ext: fontExt, root: "Node3D" });
  const files = (main, imp) => ({ "main.tscn": main, "ui.ttf": Buffer.alloc(64), "ui.ttf.import": imp });
  const big = project({ files: files(label(128), fontImport()) });
  const bigMsdf = project({ files: files(label(128), fontImport({ msdf: true })) });
  const normal = project({ files: files(label(32), fontImport()) });
  const over = project({ files: files(sized([64]), fontImport({ oversampling: 2.0 })) });
  const overSmall = project({ files: files(sized([16]), fontImport({ oversampling: 2.0 })) });
  withProjects([big, bigMsdf, normal, over, overSmall], () => {
    assert.deepEqual(find(audit(big.dir), "fonts/label3d-without-msdf").evidence, [{ file: "main.tscn", node: "Sign", font: "ui.ttf", font_size: 128 }]);
    for (const p of [bigMsdf, normal]) quiet(p, "fonts/label3d-without-msdf");
    assert.deepEqual(find(audit(over.dir), "fonts/oversampling-large-sizes").evidence, [{ file: "ui.ttf", oversampling: 2, largest_size: 64, glyph_px: 128 }]);
    for (const p of [overSmall, big]) quiet(p, "fonts/oversampling-large-sizes");
  });
});

test("fonts: a huge font the project theme or the main scene loads is reported; a small or unused one is not", () => {
  const cjk = Buffer.alloc(5 * 1048576);
  const custom = project({ settings: { gui: ['theme/custom_font="res://cjk.otf"'] }, files: { "main.tscn": scene(""), "cjk.otf": cjk, "cjk.otf.import": fontImport() } });
  const inMain = project({ files: { "main.tscn": scene(node("T", "Label", ['theme_override_fonts/font = ExtResource("f")']), { ext: `[ext_resource type="FontFile" path="res://cjk.otf" id="f"]\n\n`, root: "Control" }), "cjk.otf": cjk, "cjk.otf.import": fontImport() } });
  const unused = project({ files: { "main.tscn": scene(""), "cjk.otf": cjk, "cjk.otf.import": fontImport() } });
  const small = project({ settings: { gui: ['theme/custom_font="res://ui.ttf"'] }, files: { "main.tscn": scene(""), "ui.ttf": Buffer.alloc(200000), "ui.ttf.import": fontImport() } });
  withProjects([custom, inMain, unused, small], () => {
    assert.deepEqual(find(audit(custom.dir), "fonts/huge-font-at-startup").evidence, [{ file: "cjk.otf", mb: 5, loaded_by: "gui/theme/custom_font" }]);
    assert.equal(find(audit(inMain.dir), "fonts/huge-font-at-startup").evidence[0].loaded_by, "the main scene (main.tscn)");
    for (const p of [unused, small]) quiet(p, "fonts/huge-font-at-startup");
  });
});

// ---- settings ---------------------------------------------------------------------------------------------------

test("settings: input accumulation turned off for good is reported; toggled around a drawing mode it is not", () => {
  const off = project({ files: { "main.tscn": scene(""), "boot.gd": "extends Node\nfunc _ready() -> void:\n\tInput.use_accumulated_input = false\n" } });
  const setter = project({ files: { "main.tscn": scene(""), "boot.gd": "extends Node\nfunc _ready() -> void:\n\tInput.set_use_accumulated_input(false)\n" } });
  const toggled = project({ files: { "main.tscn": scene(""), "draw.gd": "extends Node\nfunc start() -> void:\n\tInput.use_accumulated_input = false\nfunc stop() -> void:\n\tInput.use_accumulated_input = true\n" } });
  const comment = project({ files: { "main.tscn": scene(""), "boot.gd": "extends Node\nfunc _ready() -> void:\n\tpass # Input.use_accumulated_input = false\n" } });
  withProjects([off, setter, toggled, comment], () => {
    const f = find(audit(off.dir), "settings/input-accumulation-off");
    assert.ok(f, "finding expected");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.line, e.func]), [["boot.gd", 3, "_ready"]]);
    assert.ok(find(audit(setter.dir), "settings/input-accumulation-off"));
    for (const p of [toggled, comment]) quiet(p, "settings/input-accumulation-off");
  });
});

test("settings: low processor mode is suggested (info) for a Control-only tool, not for a game or when it is on", () => {
  const screens = (extra = {}) => Object.fromEntries([["main.tscn", scene(node("Open", "Button"), { root: "Control" })], ...Array.from({ length: 5 }, (_, i) => [`dialog${i}.tscn`, scene(node("Ok", "Button"), { root: "PanelContainer" })]), ...Object.entries(extra)]);
  const tool = project({ files: screens() });
  const on = project({ settings: { application: ['config/name="T"', 'run/main_scene="res://main.tscn"', 'config/features=PackedStringArray("4.7", "Forward Plus")', "run/low_processor_mode=true"] }, files: screens() });
  const game2d = project({ files: screens({ "level.tscn": scene(node("Player", "CharacterBody2D")) }) });
  const animated = project({ files: screens({ "spin.gd": "extends Control\nfunc _process(delta: float) -> void:\n\trotation += delta\n" }) });
  withProjects([tool, on, game2d, animated], () => {
    const f = find(audit(tool.dir), "settings/low-processor-mode");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "info");
    assert.equal(f.metric.control_scenes, 6);
    for (const p of [on, game2d, animated]) quiet(p, "settings/low-processor-mode");
  });
});

test("settings: more than 120 physics ticks is reported once; 120 is quiet and 3D with interpolation stays with high-physics-tick", () => {
  const ticks = (n, extra = []) => ({ physics: [`common/physics_ticks_per_second=${n}`, ...extra] });
  const world3d = scene(node("Cam", "Camera3D") + node("Mesh", "MeshInstance3D"), { root: "Node3D" });
  const high = project({ settings: ticks(240), files: { "main.tscn": scene("") } });
  const ok = project({ settings: ticks(120), files: { "main.tscn": scene("") } });
  const interpolated = project({ settings: ticks(240, ["common/physics_interpolation=true"]), files: { "main.tscn": world3d, "player.gd": "extends Node3D\n" } });
  withProjects([high, ok, interpolated], () => {
    const f = find(audit(high.dir), "settings/physics-ticks-high");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence, [{ setting: "physics/common/physics_ticks_per_second", now: 240, set: 60 }]);
    quiet(ok, "settings/physics-ticks-high");
    const r = audit(interpolated.dir);
    assert.ok(ids(r).includes("settings/high-physics-tick"));
    assert.ok(!ids(r).includes("settings/physics-ticks-high"), "one finding for one setting");
  });
});

test("settings: no frame cap is reported for the mobile target only, and not when a cap is set in settings or code", () => {
  const plain = project({ files: { "main.tscn": scene("") } });
  const capped = project({ settings: { application: ['config/name="T"', 'run/main_scene="res://main.tscn"', 'config/features=PackedStringArray("4.7", "Forward Plus")', "run/max_fps.mobile=60"] }, files: { "main.tscn": scene("") } });
  const inCode = project({ files: { "main.tscn": scene(""), "boot.gd": "extends Node\nfunc _ready() -> void:\n\tEngine.max_fps = 60\n" } });
  withProjects([plain, capped, inCode], () => {
    const f = find(audit(plain.dir, "mobile"), "settings/max-fps-uncapped-mobile");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    quiet(plain, "settings/max-fps-uncapped-mobile");
    quiet(plain, "settings/max-fps-uncapped-mobile", "web");
    for (const p of [capped, inCode]) quiet(p, "settings/max-fps-uncapped-mobile", "mobile");
  });
});

test("every new scene and settings finding has an explain topic that says what to change", () => {
  const all = ["physics/contact-monitor-many", "physics/concave-on-moving-body", "particles/missing-visibility-aabb", "particles/huge-visibility-rect", "particles/cpu-particles-heavy", "ui/nested-containers-deep", "ui/many-visible-labels-autowrap", "ui/clip-children-heavy", "ui/full-screen-transparent-layers", "fonts/large-preload", "fonts/many-sizes-no-msdf", "fonts/label3d-without-msdf", "fonts/oversampling-large-sizes", "fonts/huge-font-at-startup", "settings/input-accumulation-off", "settings/low-processor-mode", "settings/physics-ticks-high", "settings/max-fps-uncapped-mobile"];
  for (const id of all) {
    const e = call("optimizer_explain", { topic: id });
    assert.ok(e.title && e.text.length > 200, id);
    assert.ok(e.findings.some((f) => f === id || (f.endsWith("/") && id.startsWith(f))), id);
    assert.ok(e.text.includes(id) || e.findings.includes(id), id);
  }
  // The older physics, animation and settings ids keep their topics.
  assert.equal(call("optimizer_explain", { topic: "physics/masks-all-layers" }).title, "Physics, navigation and animation at scale");
  assert.equal(call("optimizer_explain", { topic: "animation/off-screen" }).title, "Physics, navigation and animation at scale");
});

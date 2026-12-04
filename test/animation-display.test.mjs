// animation/import-unoptimized with the animation fix, and textures/oversized-for-display with the textures fix's
// fit_display: findings, near misses, dry run, a second run and undo byte for byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call, read, snapshot } from "./helpers.mjs";
import { project, audit, ids, find, node, scene, png, textureImport, extTex, withProjects } from "./fixture.mjs";
import { displaySizes } from "../src/analyze/display.mjs";
import { Project } from "../src/project.mjs";

// ---- animation --------------------------------------------------------------------------------------------------

/** A glTF file with `tracks` animation channels of `keys` keyframes each (accessor counts only: nothing reads the data). */
const gltf = (tracks, keys) => JSON.stringify({
  asset: { version: "2.0" },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ name: "Rig" }],
  accessors: [{ count: keys, type: "SCALAR", componentType: 5126 }, { count: keys, type: "VEC3", componentType: 5126 }],
  animations: tracks ? [{ name: "walk", samplers: [{ input: 0, output: 1 }], channels: Array.from({ length: tracks }, () => ({ sampler: 0, target: { node: 0, path: "translation" } })) }] : [],
});
const sceneImport = (sub) => `[remap]\n\nimporter="scene"\nimporter_version=1\ntype="PackedScene"\nuid="uid://c1"\npath="res://.godot/imported/hero.gltf-abc.scn"\n\n[deps]\n\nsource_file="res://hero.gltf"\n\n[params]\n\nnodes/root_type=""\nanimation/import=true\nanimation/fps=30\n_subresources=${sub}\ngltf/naming_version=2\n`;
const OFF = `{\n"nodes": {\n"PATH:AnimationPlayer": {\n"optimizer/enabled": false,\n"optimizer/max_velocity_error": 0.02\n}\n}\n}`;
const model = (sub, tracks = 40, keys = 300, extra = {}) => project({ files: { "main.tscn": scene(""), "hero.gltf": gltf(tracks, keys), "hero.gltf.import": sceneImport(sub), ...extra } });

test("animation: a model imported with the optimizer off is reported with its tracks and keyframes; defaults and static models are quiet", () => {
  const off = model(OFF);
  const defaults = model("{}");
  const on = model(OFF.replace("false", "true"));
  const still = model(OFF, 0);
  const skipped = model(OFF.replace("false", "true"));
  withProjects([off, defaults, on, still, skipped], () => {
    const r = audit(off.dir);
    const f = find(r, "animation/import-unoptimized");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence, [{ file: "hero.gltf", optimizer: false, compression: false, animations: 1, tracks: 40, keyframes: 12000 }]);
    assert.deepEqual(f.fix, { fix: "animation" });
    const step = r.plan.steps.find((s) => s.args.fix === "animation");
    assert.deepEqual(step.settles, ["animation/import-unoptimized"]);
    assert.equal(step.risk, "reimport");
    assert.match(step.cli, /^gameoptimizer fix animation /);
    for (const p of [defaults, on, still]) assert.ok(!ids(audit(p.dir)).includes("animation/import-unoptimized"), p.dir);
  });
});

test("animation: the plan gives the fix a real effect and risk note, and its measure step re-imports", () => {
  const off = model(OFF);
  withProjects([off], () => {
    const r = call("optimizer_plan", { project: off.dir, format: "markdown" });
    const i = r.tasks.findIndex((t) => t.kind === "fix" && t.call.args.fix === "animation");
    assert.ok(i >= 0, "animation fix step expected");
    const fix = r.tasks[i];
    assert.doesNotMatch(fix.expected, /undefined/);
    assert.ok(fix.risk_note, "risk note expected");
    assert.equal(r.tasks[i + 1].calls[0].tool, "optimizer_bench");
    assert.equal(r.tasks[i + 1].calls[0].args.reimport, true);
    assert.doesNotMatch(r.markdown, /undefined/);
  });
});

test("animation: very large uncompressed animation sets are a note without a fix, and an .fbx is reported without counts", () => {
  const large = model("{}", 400, 600);
  const compressed = model(`{\n"nodes": {\n"PATH:AnimationPlayer": {\n"compression/enabled": true\n}\n}\n}`, 400, 600);
  const fbx = project({ files: { "main.tscn": scene(""), "hero.fbx": Buffer.alloc(32), "hero.fbx.import": sceneImport(OFF).replaceAll("hero.gltf", "hero.fbx") } });
  withProjects([large, compressed, fbx], () => {
    const f = find(audit(large.dir), "animation/import-unoptimized");
    assert.equal(f.severity, "info");
    assert.equal(f.fix, null);
    assert.equal(f.metric.keyframes, 240000);
    assert.ok(!ids(audit(compressed.dir)).includes("animation/import-unoptimized"));
    assert.deepEqual(find(audit(fbx.dir), "animation/import-unoptimized").evidence, [{ file: "hero.fbx", optimizer: false, compression: false, keyframes: "not read (.fbx)" }]);
  });
});

test("animation fix: turns the optimizer on in the .import only, dry run writes nothing, a second run changes nothing, undo restores every byte", () => {
  const p = model(OFF, 40, 300, { ".godot/imported/hero.gltf-abc.md5": 'source_md5="x"\n' });
  withProjects([p], () => {
    const before = snapshot(p.dir);
    const dry = call("optimizer_fix", { project: p.dir, fix: "animation", dry_run: true });
    assert.equal(dry.result.models, 1);
    assert.deepEqual(snapshot(p.dir), before, "dry run writes nothing");
    const fx = call("optimizer_fix", { project: p.dir, fix: "animation" });
    assert.deepEqual(fx.files_changed, ["hero.gltf.import"]);
    assert.deepEqual(fx.files_deleted, [".godot/imported/hero.gltf-abc.md5"], "the import stamp goes, so Godot re-imports");
    assert.equal(fx.result.reimport, true);
    assert.deepEqual(fx.result.files, [{ file: "hero.gltf", set: { "optimizer/enabled": true }, animations: 1, tracks: 40, keyframes: 12000 }]);
    // Only the one word changed.
    assert.equal(read(p.dir, "hero.gltf.import"), sceneImport(OFF).replace('"optimizer/enabled": false', '"optimizer/enabled": true'));
    assert.ok(!ids(audit(p.dir)).includes("animation/import-unoptimized"), "the fix settles the finding");
    const after = snapshot(p.dir);
    const again = call("optimizer_fix", { project: p.dir, fix: "animation" });
    assert.equal(again.result.models, 0);
    assert.deepEqual(snapshot(p.dir), after, "second run changes nothing");
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before, "undo restores every byte");
    assert.equal(read(p.dir, ".godot/imported/hero.gltf-abc.md5"), 'source_md5="x"\n');
  });
});

test("animation fix: compression only on request, for the models the audit lists, and it undoes", () => {
  const p = model("{}", 400, 600);
  const small = model("{}", 40, 300);
  withProjects([p, small], () => {
    const before = snapshot(p.dir);
    assert.equal(call("optimizer_fix", { project: p.dir, fix: "animation" }).result.models, 0, "never unasked");
    assert.deepEqual(snapshot(p.dir), before);
    const fx = call("optimizer_fix", { project: p.dir, fix: "animation", compress: true });
    assert.deepEqual(fx.result.files[0].set, { "compression/enabled": true });
    assert.match(read(p.dir, "hero.gltf.import"), /_subresources=\{\n"nodes": \{\n"PATH:AnimationPlayer": \{\n"compression\/enabled": true\n\}\n\}\n\}\ngltf\/naming_version=2\n/);
    assert.match(fx.result.note, /lossy/);
    assert.ok(!ids(audit(p.dir)).includes("animation/import-unoptimized"));
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before, "undo restores every byte");
    assert.equal(call("optimizer_fix", { project: small.dir, fix: "animation", compress: true }).result.models, 0, "a small animation set is left alone");
  });
});

// ---- textures drawn smaller than their size ---------------------------------------------------------------------

const icon = (stretch = []) => node("Icon", "TextureRect", ["layout_mode = 0", "offset_right = 128.0", "offset_bottom = 128.0", 'texture = ExtResource("1")', "expand_mode = 1", ...stretch]);
const ui = (body, opts = {}) => scene(body, { ext: extTex("1", "art.png") + "\n", root: "Control", ...opts });
const art = (main, extra = {}, settings = {}) => project({ settings, files: { "main.tscn": main, "art.png": png(1024, 1024), "art.png.import": textureImport(), ...extra } });
const DISPLAY_ID = "textures/oversized-for-display";

test("display size: a 1024 px image in a 128 px TextureRect is reported with source, displayed size and VRAM saved", () => {
  const p = art(ui(icon()));
  withProjects([p], () => {
    const r = audit(p.dir);
    const f = find(r, DISPLAY_ID);
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence, [{ file: "art.png", source: "1024x1024", displayed_max: "128x128", size_limit: 128, vram_mb: 4, after_mb: 0.1, largest_at: { file: "main.tscn", node: "Icon", type: "TextureRect" }, uses: 1, fix: "size_limit" }]);
    assert.deepEqual(f.metric, { textures: 1, fixable: 1, vram_mb: 4, saved_mb: 3.9, skipped: 0 });
    assert.deepEqual(f.fix, { fix: "textures", fit_display: true });
    const step = r.plan.steps.find((s) => s.args.fix === "textures");
    assert.equal(step.args.fit_display, true);
    assert.match(step.cli, /--fit-display/);
    assert.equal(step.risk, "visual, reimport");
  });
});

test("display size: the scale chain through an instanced scene bounds a Sprite2D; it is reported for resizing, not capped", () => {
  const enemy = `[gd_scene format=3]\n\n${extTex("1", "art.png")}\n[node name="Enemy" type="Node2D"]\nscale = Vector2(0.5, 0.5)\n\n[node name="Body" type="Sprite2D" parent="."]\nscale = Vector2(0.5, 0.5)\ntexture = ExtResource("1")\n`;
  const main = scene(`[node name="E1" parent="." instance=ExtResource("e")]\nscale = Vector2(0.5, 0.5)\n\n[node name="E2" parent="." instance=ExtResource("e")]\nscale = Vector2(0.25, 0.25)\n`, { ext: `[ext_resource type="PackedScene" path="res://enemy.tscn" id="e"]\n\n` });
  const p = art(main, { "enemy.tscn": enemy });
  withProjects([p], () => {
    const f = find(audit(p.dir), DISPLAY_ID);
    assert.ok(f, "finding expected");
    // The instance's scale replaces the root's own: 0.5 (E1) x 0.5 (sprite) of 1024 px at most.
    assert.equal(f.evidence[0].displayed_max, "256x256");
    assert.deepEqual(f.evidence[0].largest_at, { file: "enemy.tscn", node: "E1/Body", type: "Sprite2D" });
    assert.equal(f.evidence[0].uses, 2);
    assert.equal(f.evidence[0].fix, "resize and rescale the node");
    assert.equal(f.fix, null, "a cap alone would shrink a sprite on screen");
    assert.match(f.detail, /multiply the node's scale/);
    const fx = call("optimizer_fix", { project: p.dir, fix: "textures", fit_display: true, dry_run: true });
    assert.equal(fx.result.display.textures, 0);
    assert.equal(fx.result.display.not_capped[0].file, "art.png");
  });
});

test("display size: quiet when the image is shown near its size, and when the size cannot be bounded (with the reason counted)", () => {
  const sprite = (props = [], extra = "") => scene(node("S", "Sprite2D", ["scale = Vector2(0.25, 0.25)", 'texture = ExtResource("1")', ...props]) + extra, { ext: extTex("1", "art.png") + "\n" });
  const cases = {
    "shown at 60%": art(ui(node("Icon", "TextureRect", ["offset_right = 620.0", "offset_bottom = 620.0", 'texture = ExtResource("1")', "expand_mode = 1"]))),
    "keep size: never smaller than the texture": art(ui(node("Icon", "TextureRect", ["offset_right = 128.0", "offset_bottom = 128.0", 'texture = ExtResource("1")']))),
    "a second, full-size use": art(sprite([], node("Big", "Sprite2D", ['texture = ExtResource("1")']))),
    "scale set from the node's script": art(sprite(['script = ExtResource("s")']).replace("[node", `[ext_resource type="Script" path="res://s.gd" id="s"]\n\n[node`), { "s.gd": "extends Sprite2D\nfunc grow() -> void:\n\tscale *= 2.0\n" }),
    "scale animated": art(sprite([], node("Anim", "AnimationPlayer")).replace("[node", `[sub_resource type="Animation" id="a"]\ntracks/0/type = "value"\ntracks/0/path = NodePath("S:scale")\n\n[node`)),
    "camera zoom from code": art(sprite([], node("Cam", "Camera2D")), { "cam.gd": "extends Camera2D\nfunc _process(_d: float) -> void:\n\tzoom = zoom.lerp(Vector2(4, 4), 0.1)\n" }),
    "camera zoom of 4 in the scene": art(sprite([], node("Cam", "Camera2D", ["zoom = Vector2(4, 4)"]))),
    "named in a script": art(sprite(), { "hud.gd": 'extends Node\nconst ART := preload("res://art.png")\n' }),
    "also on a material": art(sprite(), { "m.tres": `[gd_resource type="CanvasItemMaterial" format=3]\n\n[resource]\n`, "style.tres": `[gd_resource type="StyleBoxTexture" format=3]\n\n${extTex("1", "art.png")}\n[resource]\ntexture = ExtResource("1")\n` }),
    "inside a SubViewport": art(scene(node("View", "SubViewport") + node("S", "Sprite2D", ["scale = Vector2(0.25, 0.25)", 'texture = ExtResource("1")'], "View"), { ext: extTex("1", "art.png") + "\n" })),
    "canvas_items stretch up to a 4K display": art(sprite(["scale = Vector2(0.4, 0.4)"]).replace("scale = Vector2(0.25, 0.25)\n", ""), {}, { display: ['window/stretch/mode="canvas_items"'] }),
    "already capped": project({ files: { "main.tscn": ui(icon()), "art.png": png(1024, 1024), "art.png.import": textureImport().replace("size_limit=0", "size_limit=128") } }),
  };
  const control = art(sprite());
  withProjects([control, ...Object.values(cases)], () => {
    // The same sprite with none of these in the way is reported: each case is quiet for its own reason.
    assert.equal(find(audit(control.dir), DISPLAY_ID).evidence[0].displayed_max, "256x256");
    for (const [name, p] of Object.entries(cases)) assert.ok(!ids(audit(p.dir)).includes(DISPLAY_ID), name);
    const why = (name) => Object.keys(displaySizes(new Project(cases[name].dir)).skipped);
    assert.deepEqual(why("scale animated"), ["an animation changes scale, size or region"]);
    assert.deepEqual(why("camera zoom from code"), ["Camera2D zoom is changed from a script or an animation"]);
    assert.deepEqual(why("named in a script"), ["named in a script, a shader or a settings file"]);
    assert.deepEqual(why("also on a material"), ["also used by a resource or a property the rule does not read"]);
    assert.deepEqual(why("inside a SubViewport"), ["drawn inside a SubViewport or a Window"]);
  });
});

test("display size: what was left out is said, next to what was found", () => {
  const boss = `[gd_scene format=3]\n\n${extTex("2", "boss.png")}[ext_resource type="Script" path="res://boss.gd" id="s"]\n\n[node name="Boss" type="Sprite2D"]\nscale = Vector2(0.1, 0.1)\ntexture = ExtResource("2")\nscript = ExtResource("s")\n`;
  const main = scene(icon() + `[node name="Boss" parent="." instance=ExtResource("b")]\n`, { ext: extTex("1", "art.png") + `[ext_resource type="PackedScene" path="res://boss.tscn" id="b"]\n\n`, root: "Control" });
  const p = art(main, { "boss.tscn": boss, "boss.png": png(512, 512), "boss.png.import": textureImport(), "boss.gd": "extends Sprite2D\nfunc hit() -> void:\n\tscale = Vector2.ONE\n" });
  withProjects([p], () => {
    const f = find(audit(p.dir), DISPLAY_ID);
    assert.deepEqual(f.evidence.map((e) => e.file), ["art.png"]);
    assert.equal(f.metric.skipped, 1);
    assert.match(f.detail, /1 more texture was left out .* a script .* changes scale \(1\)/);
  });
});

test("textures fix with fit_display: caps only the stretched TextureRect images, dry run, second run and undo byte for byte", () => {
  const main = scene(icon() + node("S", "Sprite2D", ["scale = Vector2(0.25, 0.25)", 'texture = ExtResource("2")']), { ext: extTex("1", "art.png") + extTex("2", "sprite.png") + "\n", root: "Control" });
  const p = art(main, { "sprite.png": png(1024, 1024), "sprite.png.import": textureImport(), "other.png": png(1024, 1024), "other.png.import": textureImport() });
  withProjects([p], () => {
    const before = snapshot(p.dir);
    assert.deepEqual(call("optimizer_fix", { project: p.dir, fix: "textures" }).files_changed, [], "without fit_display 2D textures are left alone");
    assert.deepEqual(snapshot(p.dir), before);
    const dry = call("optimizer_fix", { project: p.dir, fix: "textures", fit_display: true, dry_run: true });
    assert.equal(dry.result.display.textures, 1);
    assert.deepEqual(snapshot(p.dir), before, "dry run writes nothing");
    const fx = call("optimizer_fix", { project: p.dir, fix: "textures", fit_display: true });
    assert.deepEqual(fx.files_changed, ["art.png.import"]);
    assert.deepEqual(fx.result.display.files, [{ file: "art.png", source: "1024x1024", displayed_max: "128x128", set: { "process/size_limit": 128 } }]);
    assert.deepEqual(fx.result.display.not_capped.map((x) => x.file), ["sprite.png"]);
    assert.equal(fx.result.display.vram_mb_before, 4);
    assert.match(fx.result.next, /Re-import/);
    assert.equal(read(p.dir, "art.png.import"), textureImport().replace("size_limit=0", "size_limit=128"));
    assert.equal(read(p.dir, "sprite.png.import"), textureImport());
    const f = find(audit(p.dir), DISPLAY_ID);
    assert.deepEqual(f.evidence.map((e) => e.file), ["sprite.png"], "the capped image is settled");
    assert.equal(f.fix, null);
    const after = snapshot(p.dir);
    assert.deepEqual(call("optimizer_fix", { project: p.dir, fix: "textures", fit_display: true }).files_changed, []);
    assert.deepEqual(snapshot(p.dir), after, "second run changes nothing");
    call("optimizer_undo", { project: p.dir, id: fx.journal });
    assert.deepEqual(snapshot(p.dir), before, "undo restores every byte");
  });
});

test("the animation and display findings have explain topics that say what to change", () => {
  for (const id of ["animation/import-unoptimized", DISPLAY_ID]) {
    const e = call("optimizer_explain", { topic: id });
    assert.deepEqual(e.findings, [id]);
    assert.match(e.text, /What to change/);
    assert.match(e.check, /[Rr]e-import/);
  }
  assert.equal(call("optimizer_explain", { topic: "textures/oversized" }).title, "Texture memory");
});

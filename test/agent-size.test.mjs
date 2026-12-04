// optimizer_size: the size of what an export preset packs, read from files, and of a .pck read from its file
// table; the size budgets of optimizer_check; the web-build rules that read the same report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "./helpers.mjs";
import { mini, png, textureImport, wav, wavImport, cli } from "./agent-fixtures.mjs";
import { OptimizerError, Project } from "../src/project.mjs";
import { buildPck, readPck, packReport, sizeReport, typeOf } from "../src/size.mjs";
import { audit } from "../src/audit.mjs";
import { checkConfig, BUDGETS } from "../src/config.mjs";
import { toolByName } from "../src/tools.mjs";
import { WEB_DOWNLOAD_MB, WEB_PCM_MB } from "../src/analyze/webtarget.mjs";

const refused = (fn, re) => assert.throws(fn, (e) => e instanceof OptimizerError && re.test(`${e.message} ${e.hint ?? ""}`));
const PRESETS = (more = "", options = "") => `[preset.0]\n\nname="Linux"\nplatform="Linux/X11"\nexport_filter="all_resources"\ninclude_filter=""\nexclude_filter="debug/*"\n${more}\n[preset.0.options]\n\n${options}\n[preset.1]\n\nname="Web"\nplatform="Web"\nexport_filter="all_resources"\ninclude_filter=""\nexclude_filter=""\n\n[preset.1.options]\n\nvariant/thread_support=false\n`;

function sized() {
  const hero = png(64, 10);
  return mini({
    "main.tscn": '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Texture2D" path="res://art/hero.png" id="1"]\n[ext_resource type="AudioStream" path="res://audio/theme.wav" id="2"]\n\n[node name="Main" type="Sprite2D"]\ntexture = ExtResource("1")\n',
    "export_presets.cfg": PRESETS(),
    // Imported: two artefacts, one per family of GPU formats.
    "art/hero.png": hero,
    "art/hero.png.import": textureImport("art/hero.png", { mode: 2, dest: [".godot/imported/hero.png-aa.s3tc.ctex", ".godot/imported/hero.png-aa.etc2.ctex"] }),
    ".godot/imported/hero.png-aa.s3tc.ctex": Buffer.alloc(3000, 1),
    ".godot/imported/hero.png-aa.etc2.ctex": Buffer.alloc(5000, 2),
    // Not imported yet: estimated from the header (64 x 64, VRAM-compressed, RGBA: one byte per pixel).
    "art/sky.png": png(64, 200),
    "art/sky.png.import": textureImport("art/sky.png", { mode: 2 }),
    // The same bytes twice, and nothing refers to either.
    "art/copy_a.png": png(32, 77),
    "art/copy_a.png.import": textureImport("art/copy_a.png"),
    "art/copy_b.png": png(32, 77),
    "art/copy_b.png.import": textureImport("art/copy_b.png"),
    "audio/theme.wav": wav(2),
    "audio/theme.wav.import": wavImport("audio/theme.wav", 0),
    "scripts/player.gd": "extends Node\n",
    "shaders/water.gdshader": "shader_type spatial;\n",
    "debug/overlay.gd": "extends Node\n",
    "notes/readme.txt": "not exported",
    "hidden/.gdignore": "",
    "hidden/huge.png": png(128),
  });
}

test("size: what the preset packs, by type and folder, imported artefacts for the platform, estimates marked", () => {
  const t = sized();
  try {
    const r = call("optimizer_size", { project: t.dir });
    assert.equal(r.preset, "Linux");
    assert.equal(r.platform, "Linux/X11");
    assert.deepEqual(r.presets, ["Linux", "Web"]);
    const files = r.items.map((x) => x.file);
    // exclude_filter, text files and .gdignore folders are honoured.
    for (const f of ["debug/overlay.gd", "notes/readme.txt", "hidden/huge.png", "export_presets.cfg"]) assert.ok(!files.includes(f), f);
    for (const f of ["art/hero.png", "art/sky.png", "audio/theme.wav", "scripts/player.gd", "shaders/water.gdshader", "main.tscn"]) assert.ok(files.includes(f), f);
    const item = (f) => r.items.find((x) => x.file === f);
    const remap = (f) => readFileSync(join(t.dir, `${f}.import`)).length;
    // A desktop preset packs the S3TC copy, not the ETC2 one.
    assert.equal(item("art/hero.png").basis, "imported");
    assert.equal(item("art/hero.png").bytes, 3000 + remap("art/hero.png"));
    assert.equal(item("art/sky.png").basis, "estimated");
    assert.equal(item("art/sky.png").bytes, 64 * 64 + remap("art/sky.png"));
    assert.equal(item("scripts/player.gd").basis, "source");
    assert.equal(item("audio/theme.wav").bytes, 2 * 44100 * 4 + remap("audio/theme.wav"), "PCM: the WAV's data bytes");
    assert.equal(r.by_type.audio.files, 1);
    assert.equal(r.by_type.textures.files, 4);
    assert.equal(r.by_type.scripts.files, 1);
    assert.equal(r.by_type.shaders.files, 1);
    assert.equal(r.by_type.scenes.files, 1);
    assert.equal(Object.values(r.by_type).reduce((a, v) => a + v.bytes, 0), r.total_bytes);
    assert.equal(r.by_folder.reduce((a, g) => a + g.bytes, 0), r.total_bytes);
    assert.equal(r.by_folder[0].folder, "audio/");
    assert.ok(r.by_folder.some((g) => g.folder === "./"), "files at the root");
    assert.equal(r.estimated.files, 4, "sky, the two copies and the WAV are not imported");
    assert.match(r.notes.join(" "), /not imported yet/);
    // The largest first; the WAV names the fix that shrinks it.
    assert.equal(r.largest[0].file, "audio/theme.wav");
    assert.deepEqual(r.largest[0].next.args, { project: new Project(t.dir).root, fix: "audio", min_seconds: 2, dry_run: true });
    assert.equal(r.largest[0].next.tool, "optimizer_fix");
    // Duplicates by content, and what nothing refers to.
    assert.equal(r.duplicates.groups, 1);
    assert.deepEqual(r.duplicates.list[0].files, ["art/copy_a.png", "art/copy_b.png"]);
    assert.ok(r.unreferenced.list.some((u) => u.file === "art/copy_a.png"));
    assert.ok(!r.unreferenced.list.some((u) => u.file === "art/hero.png"), "the main scene uses it");
    assert.ok(r.next.some((n) => n.tool === "optimizer_unused" && n.args.exclude_filter === true));
    assert.ok(!("items" in JSON.parse(JSON.stringify(r))));
  } finally {
    t.cleanup();
  }
});

test("size: preset picks the platform's texture formats; limit and offset page the list; bad inputs are refused", () => {
  const t = sized();
  try {
    const web = call("optimizer_size", { project: t.dir, preset: "web", limit: 2, offset: 1 });
    assert.equal(web.preset, "Web");
    assert.ok(web.items.some((x) => x.file === "debug/overlay.gd"), "the Web preset has no exclude filter");
    assert.equal(web.largest.length, 2);
    assert.equal(web.offset, 1);
    assert.equal(web.largest[0].file, web.items[1].file);
    refused(() => call("optimizer_size", { project: t.dir, preset: "PS5" }), /No export preset "PS5".*Linux, Web/);
    refused(() => call("optimizer_size", { project: t.dir, limit: 0 }), /--limit must be a whole number from 1 to 500, got 0/);
    refused(() => call("optimizer_size", { project: t.dir, limit: 2.5 }), /--limit must be a whole number/);
    refused(() => call("optimizer_size", { project: t.dir, offset: -1 }), /--offset must be a whole number from 0/);
    refused(() => call("optimizer_size", { project: t.dir, top: 3 }), /optimizer_size has no input "top".*Inputs: project, preset, pack, limit, offset/);
    refused(() => call("optimizer_size", { project: t.dir, preset: "Web", pack: "x.pck" }), /--preset has no meaning with --pack/);
    assert.equal(toolByName.get("optimizer_size").inputSchema.additionalProperties, false);
  } finally {
    t.cleanup();
  }
});

test("size: a project without export presets counts every resource and says so; the command prints a table", async () => {
  const t = mini({ "a/big.gd": "extends Node\n".repeat(200), "b.gdshader": "shader_type spatial;\n" });
  try {
    const r = call("optimizer_size", { project: t.dir });
    assert.equal(r.preset, null);
    assert.match(r.notes.join(" "), /No export_presets\.cfg/);
    assert.equal(r.largest[0].file, "a/big.gd");
    assert.equal(r.duplicates.groups, 0);
    const c = await cli(["size", t.dir, "--limit", "1"]);
    assert.equal(c.code, 0);
    assert.match(c.out, /KB in \d+ files: .*every resource \(no export presets\)/);
    assert.match(c.out, /scripts\s+[\d.]+ KB\s+1 files/);
    const bad = await cli(["size", t.dir, "--limit", "many"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--limit must be a whole number, got "many"/);
  } finally {
    t.cleanup();
  }
});

// ---- .pck --------------------------------------------------------------------------------------------------------

const md5 = (s) => createHash("md5").update(s).digest("hex");
const PACKED = (prefix) => [
  { path: `${prefix}art/hero.png.import`, data: Buffer.from("[remap]\n") },
  { path: `${prefix}.godot/imported/hero.png-${md5("res://art/hero.png")}.s3tc.ctex`, data: Buffer.alloc(4096, 7) },
  { path: `${prefix}.godot/imported/ship.glb-${md5("res://models/ship.glb")}.scn`, data: Buffer.alloc(2000, 3) },
  { path: `${prefix}models/ship.glb.import`, data: Buffer.from("[remap]\n\n") },
  { path: `${prefix}main.tscn.remap`, data: Buffer.from("x") },
  { path: `${prefix}.godot/exported/133200997/export-abc-main.scn`, data: Buffer.alloc(900, 1) },
  { path: `${prefix}scripts/player.gdc`, data: Buffer.alloc(300, 2) },
  { path: `${prefix}audio/a.ogg`, data: Buffer.alloc(700, 9) },
  { path: `${prefix}audio/b.ogg`, data: Buffer.alloc(700, 9) },
];

test("pack: a pack built in code is read back, in format 2 (4.0 to 4.4) and format 3 (4.5)", () => {
  const t = mini();
  try {
    for (const [format, engine, prefix] of [[2, [4, 3, 1], "res://"], [3, [4, 5, 0], ""]]) {
      const file = join(t.dir, `game-v${format}.pck`);
      const files = PACKED(prefix);
      writeFileSync(file, buildPck(files, { format, engine }));
      const pck = readPck(file);
      assert.equal(pck.format, format);
      assert.equal(pck.engine, engine.join("."));
      assert.deepEqual(pck.files.map((f) => f.path), files.map((f) => f.path.replace(/^res:\/\//, "")));
      assert.deepEqual(pck.files.map((f) => f.bytes), files.map((f) => f.data.length));
      assert.equal(pck.files[1].md5, md5(files[1].data));
      // Every entry points at its own bytes.
      const raw = readFileSync(file);
      for (const [i, f] of pck.files.entries()) assert.ok(raw.subarray(f.offset, f.offset + f.bytes).equals(files[i].data), f.path);

      const r = call("optimizer_size", { pack: file, limit: 3 });
      assert.equal(r.pack_format, format);
      assert.equal(r.files, files.length);
      assert.equal(r.total_bytes, files.reduce((a, f) => a + f.data.length, 0));
      assert.equal(r.by_type.textures.bytes, 4096);
      assert.equal(r.by_type.models.bytes, 2000, "an imported model's .scn is a model");
      assert.equal(r.by_type.scenes.bytes, 900);
      assert.equal(r.by_type.audio.bytes, 1400);
      assert.equal(r.by_type.scripts.bytes, 300);
      // An artefact is counted in the folder of its source, found through the pack's .import files.
      const folder = (name) => r.by_folder.find((g) => g.folder === name);
      assert.equal(folder("art/").bytes, 4096 + 8);
      assert.equal(folder("models/").bytes, 2000 + 9);
      assert.equal(r.largest[0].source, "art/hero.png");
      assert.equal(r.largest.length, 3);
      assert.equal(r.duplicates.groups, 1);
      assert.deepEqual(r.duplicates.list[0].files, ["audio/a.ogg", "audio/b.ogg"]);
      assert.equal(r.estimated.files, 0);
    }
  } finally {
    t.cleanup();
  }
});

test("pack: an encrypted pack, a file that is no pack, a cut pack and an unknown format are refused clearly", () => {
  const t = mini();
  try {
    const file = (name, data) => {
      writeFileSync(join(t.dir, name), data);
      return join(t.dir, name);
    };
    const good = buildPck(PACKED("res://"));
    refused(() => readPck(file("enc.pck", buildPck(PACKED("res://"), { flags: 1 }))), /is encrypted.*cannot be listed.*project folder instead/);
    refused(() => readPck(file("not.pck", Buffer.alloc(400, 65))), /is not a Godot pack/);
    refused(() => readPck(file("tiny.pck", Buffer.from("GDPC"))), /is not a Godot pack/);
    refused(() => readPck(file("cut.pck", good.subarray(0, 140))), /cut short/);
    const v9 = Buffer.from(good);
    v9.writeUInt32LE(9, 4);
    refused(() => readPck(file("v9.pck", v9)), /format 9, newer than this optimizer reads/);
    const v1 = Buffer.from(good);
    v1.writeUInt32LE(1, 4);
    refused(() => readPck(file("v1.pck", v1)), /format 1 \(Godot 3\)/);
    refused(() => readPck(join(t.dir, "missing.pck")), /Cannot open the pack/);
    // An encrypted file in a plain directory is listed, with its real size.
    const some = PACKED("res://");
    some[1].flags = 1;
    const r = packReport(file("some.pck", buildPck(some)));
    assert.equal(r.largest[0].encrypted, true);
    assert.match(r.notes.join(" "), /1 files are encrypted/);
    // A pack embedded at the end of an executable.
    const exe = Buffer.alloc(1000, 0x90);
    const tail = Buffer.alloc(12);
    tail.writeBigUInt64LE(BigInt(good.length), 0);
    tail.writeUInt32LE(0x43504447, 8);
    const embedded = readPck(file("game.x86_64", Buffer.concat([exe, good, tail])));
    assert.equal(embedded.embedded, true);
    assert.equal(embedded.files.length, PACKED("").length);
  } finally {
    t.cleanup();
  }
});

test("typeOf: shipped files by type", () => {
  for (const [f, type] of [["a.png", "textures"], [".godot/imported/a.png-x.ctex", "textures"], ["m.ogg", "audio"], ["x.sample", "audio"], ["ship.glb", "models"], [`.godot/imported/ship.glb-${"a".repeat(32)}.scn`, "models"], ["level.tscn", "scenes"], ["p.gdc", "scripts"], ["w.gdshader", "shaders"], ["f.ttf", "fonts"], ["data.json", "other"], ["noext", "other"]]) assert.equal(typeOf(f), type, f);
});

// ---- budgets -----------------------------------------------------------------------------------------------------

test("check: the size budgets pass and fail, and a failure names the largest files", () => {
  const t = sized();
  try {
    const size = sizeReport(new Project(t.dir));
    const mb = (b) => Math.round((b / 1048576) * 100) / 100;
    let r = call("optimizer_check", { project: t.dir, budgets: { size_mb_max: 100, size_textures_mb_max: 100, size_audio_mb_max: 100, largest_file_mb_max: 100 } });
    assert.equal(r.passed, true);
    assert.deepEqual(r.budgets.map((b) => [b.budget, b.value]), [["size_mb_max", mb(size.total_bytes)], ["size_textures_mb_max", mb(size.by_type.textures.bytes)], ["size_audio_mb_max", mb(size.by_type.audio.bytes)], ["largest_file_mb_max", mb(size.items[0].bytes)]]);
    r = call("optimizer_check", { project: t.dir, budgets: { size_mb_max: 0.01, size_audio_mb_max: 0.1, size_textures_mb_max: 5 } });
    assert.equal(r.passed, false);
    const row = (name) => r.budgets.find((b) => b.budget === name);
    assert.equal(row("size_mb_max").passed, false);
    assert.match(row("size_mb_max").reason, /^largest: audio\/theme\.wav 0\.34 MB \(estimated\), /);
    assert.match(row("size_audio_mb_max").reason, /^largest: audio\/theme\.wav/);
    assert.ok(!row("size_audio_mb_max").reason.includes(".png"), "only the files of the type");
    assert.equal(row("size_textures_mb_max").passed, true);
    assert.equal(row("size_textures_mb_max").reason, undefined);
    assert.match(toolByName.get("optimizer_check").text(r), /size_mb_max .*FAIL: largest: audio\/theme\.wav/);
    // gameoptimizer.json takes them, strictly.
    for (const k of ["size_mb_max", "size_textures_mb_max", "size_audio_mb_max", "largest_file_mb_max", "regression_percent_max"]) {
      assert.ok(k in BUDGETS, k);
      assert.deepEqual(checkConfig({ budgets: { [k]: 5 } }).budgets, { [k]: 5 });
      refused(() => checkConfig({ budgets: { [k]: -1 } }), /must be a number of 0 or more/);
    }
    refused(() => checkConfig({ budgets: { size_max: 5 } }), /unknown budget "size_max"/);
  } finally {
    t.cleanup();
  }
});

// ---- web builds --------------------------------------------------------------------------------------------------

const ids = (dir, target) => audit(dir, { target }).findings.map((f) => f.id).filter((id) => id.startsWith("web/"));
const big = (mbytes) => Buffer.alloc(mbytes * 1048576, 5);

test("web: a large download, a large file and uncompressed audio are reported for target web only", () => {
  const t = mini({
    "export_presets.cfg": PRESETS(),
    "main.tscn": '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="AudioStream" path="res://music/theme.wav" id="1"]\n\n[node name="Main" type="Node"]\n',
    "data/world.res": big(WEB_DOWNLOAD_MB.medium + 2),
    "music/theme.wav": wav(60 * (WEB_PCM_MB.low / 10 + 0.2)),
    "music/theme.wav.import": wavImport("music/theme.wav", 0),
  });
  try {
    assert.deepEqual(ids(t.dir, "desktop"), []);
    assert.deepEqual(ids(t.dir, "mobile"), []);
    const a = audit(t.dir, { target: "web" });
    const f = (id) => a.findings.find((x) => x.id === id);
    assert.equal(f("web/download-large").severity, "medium");
    assert.match(f("web/download-large").detail, /preset "Web"/);
    assert.equal(f("web/download-large").evidence[0].file, "data/world.res");
    assert.equal(f("web/file-too-large").evidence.length, 1);
    assert.equal(f("web/uncompressed-audio").evidence[0].file, "music/theme.wav");
    assert.equal(f("web/threads-need-cross-origin-isolation"), undefined, "thread support is off");
    for (const id of ["web/download-large", "web/file-too-large", "web/uncompressed-audio", "web/threads-need-cross-origin-isolation", "web/no-mobile-texture-format"]) {
      assert.equal(call("optimizer_explain", { topic: id }).title, "Web builds: download size, memory and hosting", id);
    }
  } finally {
    t.cleanup();
  }
});

test("web: near misses stay quiet (a small build, compressed audio, short effects)", () => {
  const t = mini({
    "export_presets.cfg": PRESETS(),
    "data/world.res": big(WEB_DOWNLOAD_MB.medium - 15),
    // Long, but imported compressed (QOA).
    "music/theme.wav": wav(150),
    "music/theme.wav.import": wavImport("music/theme.wav", 2),
    // PCM, but short.
    "sfx/hit.wav": wav(1),
    "sfx/hit.wav.import": wavImport("sfx/hit.wav", 0),
  });
  try {
    assert.deepEqual(ids(t.dir, "web"), []);
  } finally {
    t.cleanup();
  }
});

test("web: thread support needs cross-origin isolation, unless the PWA option adds the headers; desktop-only texture formats are named", () => {
  const web = (options) => `[preset.0]\n\nname="Web"\nplatform="Web"\nexport_filter="all_resources"\ninclude_filter=""\nexclude_filter=""\n\n[preset.0.options]\n\n${options}\n`;
  const files = { "tex/wall.png": png(64), "tex/wall.png.import": textureImport("tex/wall.png", { mode: 2 }) };
  const cases = [
    ["variant/thread_support=true\n", ["web/threads-need-cross-origin-isolation", "web/no-mobile-texture-format"]],
    ["variant/thread_support=false\nvram_texture_compression/for_mobile=true\n", []],
    ["variant/thread_support=true\nprogressive_web_app/enabled=true\nprogressive_web_app/ensure_cross_origin_isolation_headers=true\nvram_texture_compression/for_mobile=true\n", []],
    ["variant/thread_support=true\nprogressive_web_app/enabled=true\nprogressive_web_app/ensure_cross_origin_isolation_headers=false\nvram_texture_compression/for_mobile=true\n", ["web/threads-need-cross-origin-isolation"]],
  ];
  for (const [options, want] of cases) {
    const t = mini({ ...files, "export_presets.cfg": web(options) });
    try {
      assert.deepEqual(ids(t.dir, "web").sort(), [...want].sort(), options);
    } finally {
      t.cleanup();
    }
  }
  // No VRAM-compressed texture: nothing to say about formats. No Web preset: nothing about threads.
  let t = mini({ "tex/wall.png": png(64), "tex/wall.png.import": textureImport("tex/wall.png", { mode: 0 }), "export_presets.cfg": web("variant/thread_support=false\n") });
  try {
    assert.deepEqual(ids(t.dir, "web"), []);
  } finally {
    t.cleanup();
  }
  t = mini(files);
  try {
    assert.deepEqual(ids(t.dir, "web"), []);
  } finally {
    t.cleanup();
  }
  // Before Godot 4.3 a web export always used threads.
  t = mini({ "project.godot": 'config_version=5\n\n[application]\n\nconfig/name="Old"\nconfig/features=PackedStringArray("4.2", "GL Compatibility")\n', "export_presets.cfg": web("") });
  try {
    const f = audit(t.dir, { target: "web" }).findings.find((x) => x.id === "web/threads-need-cross-origin-isolation");
    assert.match(f.title, /Godot before 4\.3 always uses threads/);
  } finally {
    t.cleanup();
  }
});

test("size: copies with names of different length are one duplicate group (the .import file is not part of the key)", () => {
  const t = mini({
    "export_presets.cfg": PRESETS(),
    "art/rock.png": png(32, 91),
    "art/rock.png.import": textureImport("art/rock.png"),
    "art/rock_copy_with_a_long_name.png": png(32, 91),
    "art/rock_copy_with_a_long_name.png.import": textureImport("art/rock_copy_with_a_long_name.png"),
    "art/rok2.png": png(32, 91),
    "art/rok2.png.import": textureImport("art/rok2.png"),
  });
  try {
    const r = sizeReport(new Project(t.dir));
    assert.equal(r.duplicates.groups, 1);
    assert.deepEqual(r.duplicates.list[0].files, ["art/rock.png", "art/rock_copy_with_a_long_name.png", "art/rok2.png"]);
  } finally {
    t.cleanup();
  }
});

test("check: a shipped file name with a line break cannot start a workflow command in the log", { skip: process.platform === "win32" }, async () => {
  const name = "data\n::error file=main.gd,line=1,title=Injected::forged\n.bin";
  const t = mini({ "gameoptimizer.json": JSON.stringify({ budgets: { largest_file_mb_max: 0.5 } }), [name]: Buffer.alloc(1_000_000, 7) });
  try {
    const run = await cli(["check", t.dir]);
    assert.equal(run.code, 1, run.err);
    assert.match(run.out, /largest_file_mb_max.*FAIL/);
    assert.ok(!run.out.split("\n").some((l) => l.startsWith("::")), run.out);
  } finally {
    t.cleanup();
  }
});

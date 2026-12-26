// The hlod fix: what it refuses without Godot, and in Godot (GO_TEST_GODOT=1) what it makes of a partitioned world.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findGodot } from "../src/bench.mjs";
import { ResourceFile } from "../src/godot/tscn.mjs";
import { Project } from "../src/project.mjs";
import { call, demo, snapshot } from "./helpers.mjs";

let godot = null;
if (process.env.GO_TEST_GODOT) {
  try {
    godot = findGodot();
  } catch {
    godot = null;
  }
}
const skip = godot ? false : "set GO_TEST_GODOT=1 and GODOT to run";
const equal = (a, b) => assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort()) ?? [...a].forEach(([k, v]) => assert.equal(b.get(k), v, k));

test("hlod: without a partitioned world, or without an import, it says what to do first and writes nothing", async () => {
  const d = demo();
  try {
    const before = snapshot(d.dir);
    await assert.rejects(async () => call("optimizer_fix", { project: d.dir, fix: "hlod" }), /Run optimizer_fix partition first/);
    equal(snapshot(d.dir), before);
    call("optimizer_fix", { project: d.dir, fix: "install" });
    call("optimizer_fix", { project: d.dir, fix: "partition" });
    await assert.rejects(async () => call("optimizer_fix", { project: d.dir, fix: "hlod", godot: process.execPath }), /not imported yet/);
  } finally {
    d.cleanup();
  }
});

test("in Godot: hlod joins and simplifies the stand-ins, twice changes nothing, undo restores every byte, no pop-in (headless)", { skip }, async () => {
  const d = demo({ trees: 400, rocks: 100, houses: 80, extent: 700 });
  try {
    call("optimizer_fix", { project: d.dir, fix: "install" });
    call("optimizer_fix", { project: d.dir, fix: "partition" });
    await call("optimizer_import", { project: d.dir });
    const before = snapshot(d.dir);
    const dry = await call("optimizer_fix", { project: d.dir, fix: "hlod", dry_run: true });
    assert.ok(dry.result.chunks > 20, JSON.stringify(dry.result));
    equal(snapshot(d.dir), before);

    const r = await call("optimizer_fix", { project: d.dir, fix: "hlod" });
    assert.equal(r.result.chunks, dry.result.chunks);
    assert.ok(r.result.triangles_after < r.result.triangles_before * 0.7, JSON.stringify(r.result));
    assert.ok(r.result.draws_after < r.result.draws_before);
    // Every chunk's own scene is as it was, and every manifest entry still shows something from afar.
    const after = snapshot(d.dir);
    for (const [f, v] of before) if (!f.endsWith(".gostream.json")) assert.equal(after.get(f), v, f);
    const p = new Project(d.dir);
    const town = JSON.parse(p.text("world/world_chunks/Town.gostream.json"));
    for (const c of town.chunks) {
      if (!c.lod_source) continue;
      const file = new ResourceFile(p.text(p.rel(c.lod_scene)));
      const node = file.sections.find((s) => s.attrs.name === "Hlod");
      assert.ok(node.get("metadata/go_part_radius") > 1 && node.get("metadata/go_part_radius") < 20, "the size of a house, not of the chunk");
      assert.ok(p.exists(p.rel(c.lod_source)), "what it was made from is still there");
      assert.ok(!file.sections.some((s) => s.tag === "sub_resource"), "houses are opaque: no part kept its MultiMesh");
      for (const s of file.sections) if (s.tag === "ext_resource") assert.ok(p.exists(p.rel(s.attrs.path)), s.attrs.path);
    }
    // The crowns are cut-out: they keep a MultiMesh beside the joined trunks.
    const forest = JSON.parse(p.text("world/world_chunks/Forest.gostream.json")).chunks.find((c) => c.lod_source);
    assert.match(p.text(p.rel(forest.lod_scene)), /type="MultiMeshInstance3D"/);
    const unused = await call("optimizer_unused", { project: d.dir });
    assert.ok(!JSON.stringify(unused).includes("_standin.tscn"), "the source of a joined mesh is not called unused");

    const twice = await call("optimizer_fix", { project: d.dir, fix: "hlod" });
    assert.deepEqual([twice.files_changed, twice.files_created], [[], []]);
    equal(snapshot(d.dir), after);

    writeFileSync(join(d.dir, "back.json"), JSON.stringify({ stations: [{ pos: [-60, 25, -60], look_at: [-200, 0, -200] }, { pos: [150, 25, 150], look_at: [0, 0, 0] }] }));
    const fly = await call("optimizer_popin", { project: d.dir, route: "back.json", seconds: 9 });
    assert.deepEqual(fly.errors.filter((e) => !/Parameter "m" is null/.test(e)), []);
    assert.equal(fly.objects, 0, JSON.stringify(fly.groups));
    assert.ok(fly.not_counted.swapped_for_a_stand_in > 20);

    call("optimizer_undo", { project: d.dir, id: r.journal });
    const back = snapshot(d.dir);
    back.delete("back.json");
    equal(back, before);
    assert.ok(!readdirSync(join(d.dir, "world", "world_chunks", "Town")).some((f) => f.includes("_hlod")));
    assert.ok(existsSync(join(d.dir, "world", "world.tscn")) && readFileSync(join(d.dir, "project.godot")).length > 0);
  } finally {
    d.cleanup();
  }
});

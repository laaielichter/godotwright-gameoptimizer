import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { findGodot } from "../src/bench.mjs";

// A real GOStreamer integration fixture, not a GPU benchmark. It starts with a
// visible coarse stand-in, then approaches a valid or missing detail scene.
const scene = (name) => '[gd_scene load_steps=2 format=3]\n\n'
  + '[sub_resource type="BoxMesh" id="BoxMesh_test"]\n\n'
  + '[node name="' + name + '" type="Node3D"]\n\n'
  + '[node name="Mesh" type="MeshInstance3D" parent="."]\n'
  + 'mesh = SubResource("BoxMesh_test")\n';

const driver = `extends SceneTree

const Streamer = preload("res://addons/gameoptimizer/go_streamer.gd")

func _initialize() -> void:
	call_deferred("_run")

func visible_proxy(streamer: Node) -> Node3D:
	var proxy := streamer.get_node_or_null("tile_lod") as Node3D
	if is_instance_valid(proxy) and proxy.is_visible_in_tree() and not proxy.is_queued_for_deletion():
		return proxy
	return null

func exercise(fault: bool) -> bool:
	var streamer = Streamer.new()
	streamer.autostart = false
	streamer.predictive = false
	streamer.set_focus_position(Vector3(50, 0, 0))
	var anchor := Node3D.new()
	anchor.name = "Unrelated"
	streamer.add_child(anchor)
	root.add_child(streamer)
	var manifest := "res://fault.json" if fault else "res://normal.json"
	if not streamer.load_manifest(manifest):
		return false
	streamer.start()
	var deadline := Time.get_ticks_msec() + 10000
	while visible_proxy(streamer) == null:
		if Time.get_ticks_msec() > deadline:
			return false
		await process_frame
	var old_proxy := visible_proxy(streamer)
	var old_id := old_proxy.get_instance_id()
	if streamer.get_chunk_node("tile") != null:
		return false
	streamer.set_focus_position(Vector3.ZERO)
	deadline = Time.get_ticks_msec() + 10000
	# Let the new focus reach the streamer's _process before reading settled.
	for i in range(2):
		await process_frame
	while true:
		var detail: Node = streamer.get_chunk_node("tile")
		var proxy := visible_proxy(streamer)
		if not is_instance_valid(anchor) or anchor.get_parent() != streamer:
			return false
		if fault:
			if detail != null or proxy == null or proxy.get_instance_id() != old_id:
				return false
			if streamer.is_settled():
				# Observe additional frames after the failed request has settled.
				for i in range(5):
					await process_frame
					proxy = visible_proxy(streamer)
					if proxy == null or proxy.get_instance_id() != old_id or streamer.get_chunk_node("tile") != null:
						return false
				break
		elif detail != null:
			if not (detail is Node3D) or not (detail as Node3D).is_visible_in_tree():
				return false
			if not is_instance_valid(detail.get_node_or_null("Mesh")):
				return false
			await process_frame
			if visible_proxy(streamer) != null:
				return false
			break
		elif proxy == null or proxy.get_instance_id() != old_id:
			return false
		if Time.get_ticks_msec() > deadline:
			return false
		await process_frame
	streamer.queue_free()
	await process_frame
	print("PORT-002 " + ("fault retained proxy" if fault else "normal replaced proxy"))
	return true

func _run() -> void:
	if not await exercise(false):
		push_error("PORT-002 normal case failed")
		quit(1)
		return
	if not await exercise(true):
		push_error("PORT-002 fault case failed")
		quit(1)
		return
	quit(0)
`;

test("PORT-002: GOStreamer keeps its visible LOD on failed detail load", {
  skip: process.env.GO_TEST_GODOT !== "1" ? "requires Godot (GO_TEST_GODOT=1)" : false,
  timeout: 60000,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "go-streamer-fallback-"));
  try {
    cpSync(fileURLToPath(new URL("../runtime/addons/gameoptimizer", import.meta.url)),
      join(dir, "addons", "gameoptimizer"), { recursive: true });
    writeFileSync(join(dir, "project.godot"), 'config_version=5\n\n[application]\nconfig/name="Streaming fallback fixture"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(dir, "proxy.tscn"), scene("Proxy"));
    writeFileSync(join(dir, "detail.tscn"), scene("Detail"));
    for (const [name, path] of [["normal", "detail.tscn"], ["fault", "missing.tscn"]]) {
      writeFileSync(join(dir, name + ".json"), JSON.stringify({
        version: 1, cell_size: 10, load_radius: 5, unload_radius: 10,
        chunks: [{ id: "tile", scene: "res://" + path, lod_scene: "res://proxy.tscn",
          lod_radius: 100, aabb: [-1, -1, -1, 1, 1, 1] }],
      }));
    }
    writeFileSync(join(dir, "check.gd"), driver);
    const run = spawnSync(findGodot(), ["--headless", "--path", dir, "--script", "res://check.gd"], {
      encoding: "utf8", timeout: 50000, maxBuffer: 2 * 1024 * 1024,
    });
    const output = (run.stdout ?? "") + "\n" + (run.stderr ?? "");
    assert.ifError(run.error);
    assert.equal(run.status, 0, output);
    assert.match(output, /PORT-002 normal replaced proxy/);
    assert.match(output, /GOStreamer: (cannot load chunk tile|loading chunk tile failed)/);
    assert.match(output, /PORT-002 fault retained proxy/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

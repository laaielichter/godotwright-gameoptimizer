extends SceneTree
## Scale test: adds more and more of one kind of thing until a frame no longer fits, and writes down what each step
## cost. It runs in an empty project of its own, never in a game.
##
##   godot --path <empty project> --fixed-fps 60 -s <this file> -- --go-scale=/abs/out.json --go-kind=meshes --go-steps=1000,10000
##
##   --go-kind=<kind>      nodes      plain Node3D, no script: what the tree itself costs
##                         process    Node3D with an empty _process: what a script call per object costs
##                         meshes     MeshInstance3D, all in view, one shared mesh and material
##                         instances  the same boxes as instances of MultiMeshes of 10,000: GPU instances, not nodes
##                         bodies     RigidBody3D that never sleep, on a floor, apart from each other
##   --go-steps=<list>     how many there are in each step, rising
##   --go-budget-ms=16.67  stop after the step whose median frame is over four times this
##   --go-max-mb=2048      never start a step that would need more memory than this
##   --go-seconds=120      nor one when this much time is over
##   --go-frames=30        frames measured in each step
##
## Nodes and GPU instances are different things and are never added up.

const SETTLE_FRAMES := 10
const BUILD_USEC := 50_000 # at most this long in one frame, so the window keeps answering
const PER_MULTIMESH := 10000
const OVER := 4.0

enum { BUILD, SETTLE, MEASURE }

var _out := ""
var _kind := "nodes"
var _steps := PackedInt64Array()
var _budget_ms := 16.67
var _max_mb := 2048.0
var _seconds := 120.0
var _frames := 30

var _world: Node3D = null
var _mesh: BoxMesh = null
var _shape: BoxShape3D = null
var _script: GDScript = null
var _have := 0
var _step := 0
var _phase := BUILD
var _count := 0
var _last := 0
var _start := 0
var _build_usec := 0
var _base_mb := 0.0
var _times := PackedFloat32Array()
var _results: Array[Dictionary] = []
var _stopped := ""


func _initialize() -> void:
	for arg: String in OS.get_cmdline_user_args():
		if arg.begins_with("--go-scale="):
			_out = arg.trim_prefix("--go-scale=")
		elif arg.begins_with("--go-kind="):
			_kind = arg.trim_prefix("--go-kind=")
		elif arg.begins_with("--go-steps="):
			for part: String in arg.trim_prefix("--go-steps=").split(","):
				_steps.append(part.to_int())
		elif arg.begins_with("--go-budget-ms="):
			_budget_ms = arg.trim_prefix("--go-budget-ms=").to_float()
		elif arg.begins_with("--go-max-mb="):
			_max_mb = arg.trim_prefix("--go-max-mb=").to_float()
		elif arg.begins_with("--go-seconds="):
			_seconds = arg.trim_prefix("--go-seconds=").to_float()
		elif arg.begins_with("--go-frames="):
			_frames = maxi(arg.trim_prefix("--go-frames=").to_int(), 1)
	if _out == "" or _steps.is_empty():
		push_error("GOScale: pass -- --go-scale=<file> --go-steps=<counts>")
		quit(2)
		return
	if DisplayServer.get_name() != "headless":
		DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	Engine.max_fps = 0
	_world = Node3D.new()
	root.add_child(_world)
	_mesh = BoxMesh.new()
	_mesh.material = StandardMaterial3D.new()
	_shape = BoxShape3D.new()
	if _kind == "process":
		_script = GDScript.new()
		_script.source_code = "extends Node3D\n\n\nfunc _process(_delta: float) -> void:\n\tpass\n"
		_script.reload()
	var side := _side()
	var camera := Camera3D.new()
	camera.far = 100000.0
	_world.add_child(camera)
	# Above one edge of the full grid and looking over it, so every step is in view as a whole.
	camera.look_at_from_position(Vector3(0, side * 0.9, side * 1.1), Vector3.ZERO)
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, 30, 0)
	_world.add_child(sun)
	if _kind == "bodies":
		var ground := StaticBody3D.new()
		var plane := CollisionShape3D.new()
		plane.shape = WorldBoundaryShape3D.new()
		ground.add_child(plane)
		_world.add_child(ground)
	_start = Time.get_ticks_usec()


func _side() -> float:
	return ceilf(sqrt(float(_steps[_steps.size() - 1]))) * 2.0


func _place(index: int) -> Vector3:
	var columns := int(_side() / 2.0)
	return Vector3((float(index % columns) - float(columns) * 0.5) * 2.0, 0.5, (float(index / columns) - float(columns) * 0.5) * 2.0)


func _process(_delta: float) -> bool:
	var now := Time.get_ticks_usec()
	var frame := float(now - _last) / 1000.0
	_last = now
	match _phase:
		BUILD:
			if _base_mb == 0.0:
				_base_mb = _memory()
			var target := _steps[_step]
			var from := Time.get_ticks_usec()
			while _have < target and Time.get_ticks_usec() - from < BUILD_USEC:
				_add(target)
			_build_usec += Time.get_ticks_usec() - from
			if _have >= target:
				_phase = SETTLE
				_count = 0
			elif float(now - _start) / 1000000.0 > _seconds * 2.0:
				_stopped = "building %d took too long" % target
				_finish()
				return true
		SETTLE:
			_count += 1
			if _count >= SETTLE_FRAMES:
				_phase = MEASURE
				_times.clear()
		MEASURE:
			_times.append(frame)
			if _times.size() >= _frames or (_times.size() >= 5 and float(now - _start) / 1000000.0 > _seconds):
				_record()
				if _next() != "":
					_finish()
					return true
	return false


func _add(target: int) -> void:
	match _kind:
		"instances":
			var count := mini(PER_MULTIMESH, target - _have)
			var multi := MultiMesh.new()
			multi.transform_format = MultiMesh.TRANSFORM_3D
			multi.mesh = _mesh
			multi.instance_count = count
			var buffer := PackedFloat32Array()
			buffer.resize(count * 12)
			for index: int in count:
				var at := _place(_have + index)
				var o := index * 12
				buffer[o] = 1.0
				buffer[o + 5] = 1.0
				buffer[o + 10] = 1.0
				buffer[o + 3] = at.x
				buffer[o + 7] = at.y
				buffer[o + 11] = at.z
			multi.buffer = buffer
			var node := MultiMeshInstance3D.new()
			node.multimesh = multi
			_world.add_child(node)
			_have += count
			return
		"meshes":
			var node := MeshInstance3D.new()
			node.mesh = _mesh
			node.position = _place(_have)
			_world.add_child(node)
		"bodies":
			var body := RigidBody3D.new()
			body.can_sleep = false
			var shape := CollisionShape3D.new()
			shape.shape = _shape
			body.add_child(shape)
			body.position = _place(_have)
			_world.add_child(body)
		_:
			var node := Node3D.new()
			if _script != null:
				node.set_script(_script)
			node.position = _place(_have)
			_world.add_child(node)
	_have += 1


func _memory() -> float:
	return Performance.get_monitor(Performance.MEMORY_STATIC) / 1048576.0


func _record() -> void:
	_times.sort()
	_results.append({
		"count": _have,
		"nodes": int(Performance.get_monitor(Performance.OBJECT_NODE_COUNT)),
		"frame_ms_p50": snappedf(_times[_times.size() / 2], 0.001),
		"frame_ms_max": snappedf(_times[_times.size() - 1], 0.001),
		"build_ms": snappedf(float(_build_usec) / 1000.0, 0.1),
		"memory_mb": snappedf(_memory() - _base_mb, 0.01),
		"draw_calls": int(RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME)),
		"frames": _times.size(),
	})
	_build_usec = 0


## Goes on to the next step, or says why not. What a step will need is worked out from the last one before it starts:
## a test that fills the memory of the machine helps nobody.
func _next() -> String:
	var last: Dictionary = _results[_results.size() - 1]
	if _step + 1 >= _steps.size():
		_stopped = "all steps done"
		return _stopped
	var grow := float(_steps[_step + 1]) / float(_have)
	if float(last["frame_ms_p50"]) > _budget_ms * OVER:
		_stopped = "a frame took more than %d times the budget" % int(OVER)
	elif float(last["memory_mb"]) * grow > _max_mb:
		_stopped = "%d would need about %d MB, over the limit of %d MB" % [_steps[_step + 1], int(float(last["memory_mb"]) * grow), int(_max_mb)]
	elif float(Time.get_ticks_usec() - _start) / 1000000.0 > _seconds:
		_stopped = "the time for this test was over"
	if _stopped == "":
		_step += 1
		_phase = BUILD
	return _stopped


func _finish() -> void:
	var engine := Engine.get_version_info()
	var file := FileAccess.open(_out, FileAccess.WRITE)
	file.store_string(JSON.stringify({
		"version": 1,
		"kind": _kind,
		"engine": "%d.%d.%d" % [engine["major"], engine["minor"], engine["patch"]],
		"adapter": RenderingServer.get_video_adapter_name(),
		"adapter_type": int(RenderingServer.get_video_adapter_type()),
		"processor": OS.get_processor_name(),
		"processors": OS.get_processor_count(),
		"headless": DisplayServer.get_name() == "headless",
		"physics_engine": str(ProjectSettings.get_setting("physics/3d/physics_engine")),
		"steps": _results,
		"stopped": _stopped,
	}, " "))
	file.close()
	quit(0)

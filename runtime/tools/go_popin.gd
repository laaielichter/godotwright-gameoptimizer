extends SceneTree
## Pop-in detector: flies a camera along a route through the running game and writes down every object that appears
## or disappears while the player is looking at it.
##
##   godot --path <project> -s <this file> -- --go-popin=/abs/out.json --go-route=/abs/route.json
##
##   --go-scene=res://x.tscn   scene to start (default: the project's main scene)
##   --go-speed=30             metres per second along the route
##   --go-seconds=60           game time to fly at most; the report says how much of the route that covered
##   --go-min-size=1.0         an object counts from this height on screen, in percent of the screen's height
##   --go-renderer=<method>    the --rendering-method the run forced
##
## It looks at objects, not at pixels, so it also works without a display and names what popped. An object is drawn
## when it is visible in the tree, in the camera's layers, before the far plane and inside its visibility range; the
## range rules (margins as hysteresis, fades, visibility_parent) are those of the engine's
## RendererSceneCull::_visibility_range_check. An object pops when that changes from one frame to the next while its
## centre is in view in both frames, with nothing of about its size drawn in its place. Such a change with a
## replacement is a swap (a LOD or a stand-in), and one with a fade margin on Forward+ is a fade.
##
## An object behind opaque meshes that are drawn in both frames is hidden and does not count: five points of it are
## tested against their triangles. What stands behind a MultiMesh, a see-through or shader material, or a mesh of more
## than 200,000 triangles (2,000 before Godot 4.5) counts as seen, because those are not tested.
##
## Not looked at: mesh LODs of the importer, GridMap cells, particles, lights and shadows, and instances made straight
## on the RenderingServer.
##
## The game runs with a fixed step (start it with --fixed-fps 60) and never faster than real time, so loading
## threads get the time they would have in play. `realtime_ratio` in the report says how close that came.
##
## It has no dependencies: one file, any Godot 4.3+ project.

const STEP := 1.0 / 60.0
const SETTLE_TIMEOUT_USEC := 30_000_000
const WARMUP_FRAMES := 60
const REFRESH_ITEMS := 300 # objects whose transform and ranges are read again in a frame, in turn
const BUCKET := 0.5 # metres of camera travel per bucket of sleeping objects
const COARSE := 128.0 # cell of the grid for large objects and groups
const MAX_COARSE_CELLS := 64
const MAX_OTHERS := 400
const OCCLUDER_REACH := 2000.0
const CELL := 16.0
const PART_CELL := 8.0
const MAX_PARTS := 4096
const MAX_EVENTS := 5000
const MAX_OCCLUDER_TRIANGLES := 200000
const MAX_OCCLUDER_FACES := 2000 # before Godot 4.5, where every triangle is tested one by one
const FAR := 1
const RANGE := 2
const HIDDEN := 3
const TREE := 4
const PARENT := 5

class Item:
	var node: Variant = null
	var id := 0
	var alive := true
	var drawn := false # as of the last frame
	var was := false # as of the frame before it
	var fresh := true # has not been looked at yet
	var visible := false
	var centre := Vector3.ZERO
	var radius := 0.0
	var box := AABB()
	var begin := 0.0
	var end := 0.0
	var begin_margin := 0.0
	var end_margin := 0.0
	var fade := 0
	var in_range := false # the engine's viewport_state
	var range_state := 0 # -1 beyond the end, 1 before the begin, 0 in range, 2 in range and fading
	var why := 0
	var parent_id := 0
	var multi := false
	var part_radius := 0.0 # of a joined mesh (optimizer_fix hlod): its largest part
	var joined: Variant = null # its triangles, kept because the node may be freed in the frame its parts come in
	var back := Transform3D.IDENTITY
	var shown_at := 0 # the look in which it was last seen to appear
	var moving := false
	var cell := Vector3i.ZERO
	var big := false
	var coarse: Array[Vector3i] = [] # the cells a big item is filed in; empty: in _huge
	var bucket := -1 # where it sleeps; -1 awake, -2 until something wakes it
	var stamp := -1
	var label := ""
	var mesh := ""
	var parts: Dictionary = {} # MultiMesh only: {centres, radii, cells}

var _out := ""
var _scene := ""
var _route := ""
var _speed := 30.0
var _seconds := 60.0
var _min_size := 0.01
var _method := ""
var _error := ""
var _warnings := PackedStringArray()

var _stations: Array[Dictionary] = []
var _lengths := PackedFloat32Array()
var _total := 0.0
var _camera: Camera3D = null
var _started := false
var _flying := false
var _done := false
var _frame := 0
var _phase_usec := 0
var _fly_usec := 0
var _frames_to_fly := 0

var _items: Dictionary = {} # instance id -> Item
var _order: Array[Item] = []
var _added: Array = []
var _moving: Array[Item] = []
var _grid: Dictionary = {} # cell -> Array of Item
var _coarse: Dictionary = {} # coarse cell -> Array of Item
var _huge: Array[Item] = []
var _awake: Array[Item] = [] # looked at in the next frame
var _sleeping: Dictionary = {} # bucket -> Array of Item
var _bucket := 0
var _travel := 0.0 # metres the camera moved so far
var _changed: Array[Item] = []
var _dying: Array[Item] = []
var _dependents: Dictionary = {} # Item -> true: the ones with a visibility parent
var _tick := 0
var _drawn_now := 0
var _stopped_early := false
var _refresh_at := 0
var _camera_pos := Vector3.ZERO
var _planes: Array[Plane] = []
var _last_planes: Array[Plane] = []
var _focal := 1.0
var _fades := false
var _origin: Node = null
var _origin_offset := Vector3.ZERO

var _events: Array[Dictionary] = []
var _swaps := 0
var _faded := 0
var _small := 0
var _hidden := 0
var _unread: Dictionary = {} # MultiMeshes without a readable buffer
var _triangles: Dictionary = {} # mesh instance id -> TriangleMesh or its faces, or null when it cannot hide anything
var _peak_drawn := 0


func _initialize() -> void:
	for arg: String in OS.get_cmdline_user_args():
		if arg.begins_with("--go-popin="):
			_out = arg.trim_prefix("--go-popin=")
		elif arg.begins_with("--go-scene="):
			_scene = arg.trim_prefix("--go-scene=")
		elif arg.begins_with("--go-route="):
			_route = arg.trim_prefix("--go-route=")
		elif arg.begins_with("--go-speed="):
			_speed = maxf(arg.trim_prefix("--go-speed=").to_float(), 0.1)
		elif arg.begins_with("--go-seconds="):
			_seconds = maxf(arg.trim_prefix("--go-seconds=").to_float(), 1.0)
		elif arg.begins_with("--go-min-size="):
			_min_size = maxf(arg.trim_prefix("--go-min-size=").to_float(), 0.01) / 100.0
		elif arg.begins_with("--go-renderer="):
			_method = arg.trim_prefix("--go-renderer=")
	if _out == "":
		push_error("GOPopin: pass -- --go-popin=<file>")
		quit(2)
		return
	if _scene == "":
		_scene = str(ProjectSettings.get_setting("application/run/main_scene", ""))
	if _scene == "":
		_error = "no scene: the project has no main scene; pass --go-scene"
	elif not _load_route():
		_error = "the route %s has fewer than two stations with a position" % _route
	if _method == "":
		_method = str(ProjectSettings.get_setting_with_override("rendering/renderer/rendering_method"))
	# Fading by visibility range exists in Forward+ only (GeometryInstance3D.visibility_range_fade_mode).
	_fades = _method == "forward_plus"
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		_on_added(node)
		stack.append_array(node.get_children())
	node_added.connect(_on_added)
	node_removed.connect(_on_removed)


func _load_route() -> bool:
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(_route)) if FileAccess.file_exists(_route) else null
	if not (parsed is Dictionary) or not ((parsed as Dictionary).get("stations") is Array):
		return false
	for entry: Variant in (parsed as Dictionary)["stations"]:
		if not (entry is Dictionary):
			continue
		var pos: Variant = _vec3((entry as Dictionary).get("pos"))
		if pos == null:
			continue
		_stations.append({"pos": pos, "look": _vec3((entry as Dictionary).get("look_at"))})
	if _stations.size() < 2:
		return false
	_lengths.append(0.0)
	for index: int in range(1, _stations.size()):
		_total += (_stations[index]["pos"] as Vector3).distance_to(_stations[index - 1]["pos"])
		_lengths.append(_total)
	return _total > 0.0


func _vec3(value: Variant) -> Variant:
	if value is Array and (value as Array).size() >= 3:
		return Vector3(float((value as Array)[0]), float((value as Array)[1]), float((value as Array)[2]))
	return null


func _process(_delta: float) -> bool:
	if _done:
		return true
	if _error != "":
		_write({"version": 1, "error": _error})
		return true
	if not _started:
		_started = true
		var err := change_scene_to_file(_scene)
		if err != OK:
			_error = "cannot start %s (error %d)" % [_scene, err]
		return false
	if _camera == null:
		if current_scene == null:
			return false
		_make_camera()
		_place(0.0)
		_phase_usec = Time.get_ticks_usec()
		return false
	_frame += 1
	if not _flying:
		_pace(_phase_usec)
		if _frame < WARMUP_FRAMES:
			return false
		if not _settled():
			if Time.get_ticks_usec() - _phase_usec < SETTLE_TIMEOUT_USEC:
				return false
			_warnings.append("streamers were not settled after 30 s; flew anyway")
		_flying = true
		_frame = 0
		_frames_to_fly = mini(ceili(_total / _speed / STEP), ceili(_seconds / STEP))
		_look_at_frame()
		_fly_usec = Time.get_ticks_usec()
		_place(_speed * STEP)
		return false
	# The world as the last frame drew it: this runs before the nodes' _process, and the camera is still there.
	_look_at_frame()
	if _frame >= _frames_to_fly or _stopped_early:
		_finish()
		return true
	_place(float(_frame + 1) * _speed * STEP)
	_pace(_fly_usec)
	return false


## Waits until the wall clock has caught up with the game's clock.
func _pace(since: int) -> void:
	var ahead := int(float(_frame) * STEP * 1000000.0) - (Time.get_ticks_usec() - since)
	if ahead > 0:
		OS.delay_usec(ahead)


func _make_camera() -> void:
	_camera = Camera3D.new()
	_camera.name = "GOPopinCamera"
	var own := root.get_camera_3d()
	if own != null:
		_camera.fov = own.fov
		_camera.near = own.near
		_camera.far = own.far
		_camera.keep_aspect = own.keep_aspect
		_camera.cull_mask = own.cull_mask
		_camera.environment = own.environment
		_camera.attributes = own.attributes
	root.add_child(_camera)
	_camera.make_current()


func _place(distance: float) -> void:
	var at := clampf(distance, 0.0, _total)
	var index := 1
	while index < _lengths.size() - 1 and _lengths[index] < at:
		index += 1
	var a: Dictionary = _stations[index - 1]
	var b: Dictionary = _stations[index]
	var span := _lengths[index] - _lengths[index - 1]
	var t := 0.0 if span <= 0.0 else (at - _lengths[index - 1]) / span
	var pos: Vector3 = (a["pos"] as Vector3).lerp(b["pos"], t)
	var look: Variant = null
	if a["look"] != null and b["look"] != null:
		look = (a["look"] as Vector3).lerp(b["look"], t)
	elif a["look"] != null or b["look"] != null:
		look = a["look"] if a["look"] != null else b["look"]
	else:
		look = pos + (b["pos"] as Vector3) - (a["pos"] as Vector3)
	_origin_offset = _shift()
	_camera.global_position = pos - _origin_offset
	var direction: Vector3 = (look as Vector3) - pos
	if direction.length_squared() > 0.000001:
		var up := Vector3.UP if absf(direction.normalized().dot(Vector3.UP)) < 0.999 else Vector3.FORWARD
		_camera.look_at((look as Vector3) - _origin_offset, up)


## The sum of a GOOrigin's shifts: route positions are world positions.
func _shift() -> Vector3:
	if not is_instance_valid(_origin) or not _origin.is_inside_tree():
		return Vector3.ZERO
	var offset: Variant = _origin.call(&"get_origin_offset")
	return offset if offset is Vector3 else Vector3.ZERO


var _streamers: Array = []


func _settled() -> bool:
	for entry: Variant in _streamers:
		if is_instance_valid(entry) and (entry as Node).is_inside_tree() and not bool((entry as Node).call(&"is_settled")):
			return false
	return true


func _on_added(node: Node) -> void:
	if (node is MeshInstance3D or node is MultiMeshInstance3D or node is CSGShape3D) and node.get_viewport() == root:
		# Read when the frame is looked at, not here: code often places a node after adding it.
		_added.append(node)
	elif node.get_script() != null:
		if node.has_method(&"load_manifest") and node.has_method(&"is_settled"):
			_streamers.append(node)
		elif node.has_method(&"get_origin_offset") and node.has_method(&"register_root") and _origin == null:
			_origin = node


func _on_removed(node: Node) -> void:
	var item: Variant = _items.get(node.get_instance_id())
	if item is Item:
		var gone: Item = item
		# The mesh is still there now, not when the frame is looked at.
		if gone.drawn and gone.multi and gone.parts.is_empty():
			gone.parts = _parts_of(node as MultiMeshInstance3D)
		gone.alive = false
		_dying.append(gone)


## Looks at an object in the next frame, wherever it sleeps.
func _wake(item: Item) -> void:
	if item.bucket != -1:
		item.bucket = -1
		_awake.append(item)


func _add_item(node: GeometryInstance3D) -> void:
	var id := node.get_instance_id()
	if _items.has(id):
		# Moved to another parent within a frame.
		var back: Item = _items[id]
		back.alive = true
		_read(back)
		_wake(back)
		return
	var item := Item.new()
	item.node = node
	item.id = id
	item.multi = node is MultiMeshInstance3D
	item.label = str(node.get_path())
	item.mesh = _mesh_name(node)
	item.part_radius = float(node.get_meta(&"go_part_radius", 0.0))
	_read(item)
	if item.part_radius > 0.0:
		item.joined = _occluder(node as MeshInstance3D)
		item.back = node.global_transform.affine_inverse()
	_items[id] = item
	_order.append(item)
	_file(item)
	_awake.append(item)
	node.visibility_changed.connect(_wake.bind(item))


func _mesh_name(node: GeometryInstance3D) -> String:
	var mesh: Mesh = null
	if node is MeshInstance3D:
		mesh = (node as MeshInstance3D).mesh
	elif node is MultiMeshInstance3D and (node as MultiMeshInstance3D).multimesh != null:
		mesh = (node as MultiMeshInstance3D).multimesh.mesh
	if mesh != null and mesh.resource_path != "":
		return mesh.resource_path
	# The scene the node comes from: the nearest one above it that is a file.
	var up: Node = node
	while up != null and up != root:
		if up.scene_file_path != "" and up != current_scene:
			return up.scene_file_path
		up = up.get_parent()
	return ""


## Files an item in the grids the searches for a replacement and for cover use: a small one by its centre, a large one
## or a group in every coarse cell it reaches into.
func _file(item: Item) -> void:
	item.big = item.multi or item.radius > CELL
	if not item.big:
		item.cell = Vector3i((item.centre / CELL).floor())
		if not _grid.has(item.cell):
			_grid[item.cell] = []
		(_grid[item.cell] as Array).append(item)
		return
	item.coarse.clear()
	var reach := Vector3.ONE * (item.radius + PART_CELL)
	var low := Vector3i(((item.centre - reach) / COARSE).floor())
	var high := Vector3i(((item.centre + reach) / COARSE).floor())
	var span := high - low + Vector3i.ONE
	if span.x * span.y * span.z > MAX_COARSE_CELLS:
		_huge.append(item)
		return
	for x: int in range(low.x, high.x + 1):
		for y: int in range(low.y, high.y + 1):
			for z: int in range(low.z, high.z + 1):
				var cell := Vector3i(x, y, z)
				item.coarse.append(cell)
				if not _coarse.has(cell):
					_coarse[cell] = []
				(_coarse[cell] as Array).append(item)


func _unfile(item: Item) -> void:
	if not item.big:
		if _grid.has(item.cell):
			(_grid[item.cell] as Array).erase(item)
	elif item.coarse.is_empty():
		_huge.erase(item)
	else:
		for cell: Vector3i in item.coarse:
			(_coarse[cell] as Array).erase(item)
		item.coarse.clear()


## Reads what decides whether the engine draws a node: transform, box, visibility, layers, range. True: it moved.
func _read(item: Item) -> bool:
	var node := item.node as GeometryInstance3D
	item.visible = node.is_visible_in_tree() and (node.layers & _cull_mask()) != 0 \
			and node.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY and node.transparency < 1.0
	item.begin = node.visibility_range_begin
	item.end = node.visibility_range_end
	item.begin_margin = node.visibility_range_begin_margin
	item.end_margin = node.visibility_range_end_margin
	item.fade = node.visibility_range_fade_mode
	item.parent_id = 0
	if not node.visibility_parent.is_empty():
		var parent := node.get_node_or_null(node.visibility_parent)
		if parent is GeometryInstance3D:
			item.parent_id = parent.get_instance_id()
			_dependents[item] = true
	var box := node.get_aabb()
	if item.multi and box.size == Vector3.ZERO:
		# Headless Godot keeps no box for a MultiMesh: made from its instances.
		if item.parts.is_empty():
			item.parts = _parts_of(node as MultiMeshInstance3D)
		var whole := _parts_box(item.parts)
		var before := item.centre
		item.centre = whole.get_center()
		item.radius = whole.size.length() * 0.5
		return not before.is_equal_approx(item.centre)
	var xform := node.global_transform
	var world := xform * box
	var old := item.centre
	# The engine measures the range from the camera to the centre of the box in the world.
	item.centre = world.get_center()
	item.box = world
	# A group is found by the sphere around it, a single object is measured by its longest side.
	item.radius = world.size.length() * 0.5 if item.multi else world.size[world.size.max_axis_index()] * 0.5
	var moved := old.distance_squared_to(item.centre) > 0.0001
	if moved and item.multi:
		item.parts = {}
	return moved


func _cull_mask() -> int:
	return _camera.cull_mask if _camera != null else 0xFFFFF


## The instances of a MultiMesh in the world: centre and half the longest side of each, in a small grid.
func _parts_of(node: MultiMeshInstance3D) -> Dictionary:
	var centres := PackedVector3Array()
	var radii := PackedFloat32Array()
	var cells := {}
	var multi := node.multimesh
	if multi != null and multi.mesh != null and multi.transform_format == MultiMesh.TRANSFORM_3D:
		var box := multi.mesh.get_aabb()
		var count := multi.visible_instance_count if multi.visible_instance_count >= 0 else multi.instance_count
		var stride := 12 + (4 if multi.use_colors else 0) + (4 if multi.use_custom_data else 0)
		var buffer := multi.buffer
		if count > 0 and buffer.size() < stride and not _unread.has(node.get_instance_id()):
			# Headless Godot stores the buffer of a scene file, not what set_instance_transform() writes.
			_unread[node.get_instance_id()] = true
		count = mini(count, buffer.size() / stride)
		var step := maxi(ceili(float(count) / float(MAX_PARTS)), 1)
		var xform := node.global_transform if node.is_inside_tree() else node.transform
		for index: int in range(0, count, step):
			var o := index * stride
			var local := Transform3D(
				Vector3(buffer[o], buffer[o + 4], buffer[o + 8]),
				Vector3(buffer[o + 1], buffer[o + 5], buffer[o + 9]),
				Vector3(buffer[o + 2], buffer[o + 6], buffer[o + 10]),
				Vector3(buffer[o + 3], buffer[o + 7], buffer[o + 11]))
			var world := xform * local * box
			var cell := Vector3i((world.get_center() / PART_CELL).floor())
			if not cells.has(cell):
				cells[cell] = PackedInt32Array()
			var list: PackedInt32Array = cells[cell]
			list.append(centres.size())
			cells[cell] = list
			centres.append(world.get_center())
			radii.append(world.size[world.size.max_axis_index()] * 0.5)
	return {"centres": centres, "radii": radii, "cells": cells}


func _parts_box(parts: Dictionary) -> AABB:
	var centres: PackedVector3Array = parts["centres"]
	var radii: PackedFloat32Array = parts["radii"]
	var whole := AABB()
	for index: int in centres.size():
		var one := AABB(centres[index] - Vector3.ONE * radii[index], Vector3.ONE * radii[index] * 2.0)
		whole = one if index == 0 else whole.merge(one)
	return whole


## RendererSceneCull::_visibility_range_check (servers/rendering/renderer_scene_cull.cpp).
func _range_check(item: Item) -> void:
	var distance := _camera_pos.distance_to(item.centre)
	var begin_offset := -item.begin_margin
	var end_offset := item.end_margin
	if item.fade == 0 and not item.in_range:
		begin_offset = -begin_offset
		end_offset = -end_offset
	if item.end > 0.0 and distance > item.end + end_offset:
		item.in_range = false
		item.range_state = -1
	elif item.begin > 0.0 and distance < item.begin + begin_offset:
		item.in_range = false
		item.range_state = 1
	else:
		item.in_range = true
		item.range_state = 0
		if item.fade != 0 and ((item.end > 0.0 and distance > item.end - end_offset) \
				or (item.begin > 0.0 and distance < item.begin - begin_offset)):
			item.range_state = 2


## Whether the visibility parents of a node let it be drawn: a child shows once the camera is nearer than its
## parent's begin, or while the parent fades.
func _parents_allow(item: Item) -> bool:
	var id := item.parent_id
	var depth := 0
	while id != 0 and depth < 16:
		var parent: Variant = _items.get(id)
		if not (parent is Item):
			return true
		var state: int = (parent as Item).range_state
		if state == -1 or state == 0:
			return false
		id = (parent as Item).parent_id
		depth += 1
	return true


## Reads an object again. True when anything that decides whether it is drawn may have changed.
func _reread(item: Item) -> bool:
	var before := [item.visible, item.begin, item.end, item.begin_margin, item.end_margin, item.fade, item.parent_id]
	var moved := _read(item)
	return moved or before != [item.visible, item.begin, item.end, item.begin_margin, item.end_margin, item.fade, item.parent_id]


## Whether the engine draws an object from here (visibility parents apart), and how far the camera has to travel before
## that can change: with 50,000 objects, looking at each in every frame would take longer than the flight.
func _evaluate(item: Item) -> void:
	item.stamp = _tick
	var why := 0
	var slack := INF
	if not item.visible:
		why = HIDDEN
	elif not (item.node as Node3D).is_visible_in_tree():
		item.visible = false
		why = HIDDEN
	else:
		_range_check(item)
		if item.range_state == -1 or item.range_state == 1:
			why = RANGE
		elif _planes[1].distance_to(item.centre) > item.radius:
			why = FAR
		var distance := _camera_pos.distance_to(item.centre)
		if item.end > 0.0:
			slack = minf(absf(distance - item.end - item.end_margin), absf(distance - item.end + item.end_margin))
		if item.begin > 0.0:
			slack = minf(slack, minf(absf(distance - item.begin - item.begin_margin), absf(distance - item.begin + item.begin_margin)))
		# Nearer than the far plane in a straight line is before it whatever way the camera turns.
		slack = minf(slack, _camera.far + item.radius - distance)
	item.drawn = why == 0
	if why != 0:
		item.why = why
	var bucket := floori((_travel + slack) / BUCKET) if slack < 1.0e9 else -2
	if item.moving or item.parent_id != 0 or (bucket != -2 and bucket <= _bucket + 1):
		item.bucket = -1
		_awake.append(item)
	else:
		item.bucket = bucket
		if bucket != -2:
			if not _sleeping.has(bucket):
				_sleeping[bucket] = []
			(_sleeping[bucket] as Array).append(item)


func _look_at_frame() -> void:
	_tick += 1
	var from := _camera_pos
	_camera_pos = _camera.global_position
	_travel += from.distance_to(_camera_pos)
	_last_planes = _planes
	_planes = _camera.get_frustum()
	_focal = _camera.get_camera_projection()[1][1]
	for item: Item in _changed:
		item.was = item.drawn
		item.fresh = false
	_changed.clear()
	var shift := _shift()
	if not shift.is_equal_approx(_origin_offset):
		# The world moved under the camera this frame: every position has to be read again, and nothing popped.
		_origin_offset = shift
		for item: Item in _order:
			if item.alive and is_instance_valid(item.node):
				_unfile(item)
				item.parts = {}
				_read(item)
				_file(item)
				_wake(item)
				if item.joined != null:
					item.back = (item.node as Node3D).global_transform.affine_inverse()
		_last_planes = []
	for entry: Variant in _added:
		if is_instance_valid(entry) and (entry as Node).is_inside_tree():
			_add_item(entry as GeometryInstance3D)
	_added.clear()
	# Some objects are read again every frame, all of them twice before the flight; one that moved is read every frame
	# from then on.
	var count := _order.size()
	var turn := mini(count, REFRESH_ITEMS if _flying else maxi(ceili(float(count) / 25.0), REFRESH_ITEMS))
	for n: int in turn:
		_refresh_at = (_refresh_at + 1) % count
		var item := _order[_refresh_at]
		if not item.alive or item.moving or not is_instance_valid(item.node):
			continue
		var at := item.centre
		if not _reread(item):
			continue
		_wake(item)
		if not at.is_equal_approx(item.centre):
			_unfile(item)
			_file(item)
			if not item.fresh:
				item.moving = true
				_moving.append(item)
	for item: Item in _moving:
		if item.alive and is_instance_valid(item.node):
			_unfile(item)
			_read(item)
			_file(item)
	var due := _awake
	_awake = []
	var now := floori(_travel / BUCKET)
	while _bucket < now:
		_bucket += 1
		for item: Item in _sleeping.get(_bucket, []):
			if item.bucket == _bucket:
				item.bucket = -1
				due.append(item)
		_sleeping.erase(_bucket)

	var appeared: Array[Item] = []
	var vanished: Array[Item] = []
	var gone: Array[Item] = []
	for item: Item in _dying:
		if item.alive:
			continue
		if item.drawn:
			item.drawn = false
			item.why = TREE
			vanished.append(item)
			_changed.append(item)
		gone.append(item)
	_dying.clear()
	var looked_at: Array[Item] = []
	for item: Item in due:
		if item.stamp == _tick or not item.alive or not is_instance_valid(item.node):
			continue
		if not item.visible:
			_read(item)
		_evaluate(item)
		looked_at.append(item)
	for item: Item in _dependents:
		if item.drawn and not _parents_allow(item):
			item.drawn = false
			item.why = PARENT
	for item: Item in looked_at:
		if item.drawn == item.was:
			continue
		_changed.append(item)
		if item.drawn:
			if item.fresh:
				item.why = TREE
			item.shown_at = _tick
			appeared.append(item)
		else:
			vanished.append(item)
	for item: Item in looked_at:
		if item.fresh and item.drawn == item.was:
			item.fresh = false
	_drawn_now += appeared.size() - vanished.size()
	_peak_drawn = maxi(_peak_drawn, _drawn_now)
	if _flying and _frame > 0 and not _last_planes.is_empty():
		for item: Item in appeared:
			_judge(item, true, vanished)
		for item: Item in vanished:
			_judge(item, false, appeared)
	if not gone.is_empty():
		for item: Item in gone:
			_unfile(item)
			_items.erase(item.id)
			_dependents.erase(item)
		_order = _order.filter(func(item: Item) -> bool: return item.alive)
		_moving = _moving.filter(func(item: Item) -> bool: return item.alive)


func _in_view(planes: Array[Plane], point: Vector3) -> bool:
	for index: int in [0, 2, 3, 4, 5]:
		if planes[index].distance_to(point) > 0.0:
			return false
	return true


## Height on screen as a part of the screen's height.
func _size_of(centre: Vector3, radius: float) -> float:
	return radius * _focal / maxf(_camera_pos.distance_to(centre), 0.01)


## One object that appeared or vanished: a pop, a swap, a fade, or too small to see.
func _judge(item: Item, appears: bool, others: Array[Item]) -> void:
	var centres := PackedVector3Array([item.centre])
	var radii := PackedFloat32Array([item.radius])
	if item.multi:
		if item.parts.is_empty() and is_instance_valid(item.node):
			item.parts = _parts_of(item.node as MultiMeshInstance3D)
		if not item.parts.is_empty():
			centres = item.parts["centres"]
			radii = item.parts["radii"]
	var seen := 0
	var popped := 0
	var hidden := 0
	var largest := 0.0
	var where := Vector3.ZERO
	for index: int in centres.size():
		# A joined mesh is as conspicuous as its largest part, not as the ground it covers.
		var size := _size_of(centres[index], radii[index] if item.part_radius <= 0.0 else minf(item.part_radius, radii[index]))
		if not _in_view(_planes, centres[index]) or not _in_view(_last_planes, centres[index]):
			continue
		if size < _min_size:
			_small += 1
			continue
		seen += 1
		if _replaced(item, centres[index], radii[index], appears, others):
			continue
		if _is_hidden(item, centres[index], radii[index]):
			hidden += 1
			continue
		popped += 1
		if size > largest:
			largest = size
			where = centres[index]
	if seen == 0:
		return
	if _fades and ((item.why == RANGE and item.fade != 0 and maxf(item.begin_margin, item.end_margin) > 0.0) or (item.why == PARENT and _parent_fades(item))):
		_faded += 1
		return
	_hidden += hidden
	if popped == 0:
		if hidden == 0:
			_swaps += 1
		return
	if _events.size() >= MAX_EVENTS:
		_stopped_early = true
		return
	var world := where + _origin_offset
	_events.append({
		"frame": _frame,
		"kind": "appear" if appears else "vanish",
		"cause": ["", "far plane", "visibility range", "visible turned off" if not appears else "visible turned on",
				"entered the tree" if appears else "left the tree", "visibility parent"][item.why],
		"node": item.label,
		"mesh": item.mesh,
		"objects": popped,
		"size_percent": snappedf(largest * 100.0, 0.01),
		"distance": snappedf(_camera_pos.distance_to(where), 0.1),
		"pos": [snappedf(world.x, 0.1), snappedf(world.y, 0.1), snappedf(world.z, 0.1)],
	})


## Whether opaque meshes that are drawn in both frames stand between the camera and five points of an object.
func _is_hidden(item: Item, centre: Vector3, radius: float) -> bool:
	var right := _camera.global_basis.x * radius * 0.7
	var up := _camera.global_basis.y * radius * 0.7
	if not item.multi:
		# The box is known: stay inside it, so a flat or thin object is tested where it is.
		up = _camera.global_basis.y * minf(radius, item.box.size.y * 0.5) * 0.8
		right = _camera.global_basis.x * minf(radius, minf(item.box.size.x, item.box.size.z) * 0.5) * 0.8
	var cover := _cover_for(item, centre)
	if cover.is_empty():
		return false
	for point: Vector3 in [centre, centre + up, centre - up, centre + right, centre - right]:
		if not _blocked(cover, point):
			return false
	return true


## The single meshes near the line from the camera to an object, drawn in both frames: what may hide it.
func _cover_for(item: Item, centre: Vector3) -> Array[Item]:
	var found: Array[Item] = []
	var seen := {}
	var line := centre - _camera_pos
	var length := minf(line.length(), OCCLUDER_REACH)
	var direction := line.normalized()
	var at := 0.0
	while at <= length:
		var point := _camera_pos + direction * at
		var home := Vector3i((point / CELL).floor())
		for x: int in range(-1, 2):
			for y: int in range(-1, 2):
				for z: int in range(-1, 2):
					var cell := home + Vector3i(x, y, z)
					if seen.has(cell):
						continue
					seen[cell] = true
					for other: Item in _grid.get(cell, []):
						if other != item and other.was and other.drawn and _covers(other, centre):
							found.append(other)
		var coarse := Vector3i((point / COARSE).floor())
		if not seen.has([coarse]):
			seen[[coarse]] = true
			for other: Item in _coarse.get(coarse, []):
				if other != item and not other.multi and other.was and other.drawn and not found.has(other) and _covers(other, centre):
					found.append(other)
		at += CELL
	for other: Item in _huge:
		if other != item and not other.multi and other.was and other.drawn and _covers(other, centre):
			found.append(other)
	return found


func _covers(other: Item, centre: Vector3) -> bool:
	return other.box.grow(2.0).intersects_segment(_camera_pos, centre) != null and _occluder(other.node as MeshInstance3D) != null


func _blocked(cover: Array[Item], point: Vector3) -> bool:
	for other: Item in cover:
		if other.box.intersects_segment(_camera_pos, point) == null or other.box.has_point(point):
			continue
		var back := (other.node as Node3D).global_transform.affine_inverse()
		if _hits(_occluder(other.node as MeshInstance3D), back * _camera_pos, back * point):
			return true
	return false


## Whether a segment meets a mesh: `triangles` is a TriangleMesh (Godot 4.5 and newer let scripts ask it) or the faces.
func _hits(triangles: Variant, from: Vector3, to: Vector3) -> bool:
	if triangles is PackedVector3Array:
		var faces: PackedVector3Array = triangles
		for index: int in range(0, faces.size() - 2, 3):
			if Geometry3D.segment_intersects_triangle(from, to, faces[index], faces[index + 1], faces[index + 2]) != null:
				return true
		return false
	var hit: Dictionary = (triangles as Object).call(&"intersect_segment", from, to)
	return not hit.is_empty()


## The triangles of a mesh that can hide what is behind it, or null: every surface opaque, and not too many.
func _occluder(node: MeshInstance3D) -> Variant:
	if node == null or node.mesh == null:
		return null
	var id := node.mesh.get_instance_id()
	if _triangles.has(id):
		return _triangles[id]
	var count := 0
	var opaque := node.mesh.get_surface_count() > 0
	for surface: int in node.mesh.get_surface_count():
		var material := node.get_active_material(surface)
		if material != null and not (material is BaseMaterial3D and (material as BaseMaterial3D).transparency == BaseMaterial3D.TRANSPARENCY_DISABLED):
			opaque = false
		if node.mesh is ArrayMesh:
			count += maxi((node.mesh as ArrayMesh).surface_get_array_index_len(surface), (node.mesh as ArrayMesh).surface_get_array_len(surface)) / 3
	_triangles[id] = null
	if opaque and count <= MAX_OCCLUDER_TRIANGLES:
		var tree: Object = node.mesh.generate_triangle_mesh()
		if tree != null and tree.has_method(&"intersect_segment"):
			_triangles[id] = tree
		elif count <= MAX_OCCLUDER_FACES:
			_triangles[id] = node.mesh.get_faces()
	return _triangles[id]


func _parent_fades(item: Item) -> bool:
	var parent: Variant = _items.get(item.parent_id)
	return parent is Item and (parent as Item).fade == 2 and maxf((parent as Item).begin_margin, (parent as Item).end_margin) > 0.0


## Whether something of about the same size stands in the same place in the other frame: what was drawn before an
## object that appears, or is drawn after one that vanished. A group that one mesh stands in for (HLOD) counts too.
func _replaced(item: Item, centre: Vector3, radius: float, appears: bool, others: Array[Item]) -> bool:
	# A LOD or a stand-in shares its object's centre and size; a neighbour that overlaps it does not.
	var reach := clampf(radius * 0.15, 0.1, PART_CELL)
	var home := Vector3i((centre / CELL).floor())
	for x: int in range(-1, 2):
		for y: int in range(-1, 2):
			for z: int in range(-1, 2):
				for other: Item in _grid.get(home + Vector3i(x, y, z), []):
					if other != item and (other.was if appears else other.drawn) and _alike(radius, other.radius) \
							and other.centre.distance_to(centre) <= reach:
						return true
	for other: Item in _bigs_at(centre):
		if other == item or not (other.was if appears else other.drawn) or other.centre.distance_to(centre) > other.radius + reach:
			continue
		if not other.multi:
			if _alike(radius, other.radius) and other.centre.distance_to(centre) <= maxf(reach, radius * 0.15):
				return true
			continue
		if other.parts.is_empty() and is_instance_valid(other.node):
			other.parts = _parts_of(other.node as MultiMeshInstance3D)
		if other.parts.is_empty():
			continue
		var there: PackedVector3Array = other.parts["centres"]
		var sizes: PackedFloat32Array = other.parts["radii"]
		var cells: Dictionary = other.parts["cells"]
		var part_home := Vector3i((centre / PART_CELL).floor())
		for x: int in range(-1, 2):
			for y: int in range(-1, 2):
				for z: int in range(-1, 2):
					for index: int in cells.get(part_home + Vector3i(x, y, z), PackedInt32Array()):
						if _alike(radius, sizes[index]) and there[index].distance_to(centre) <= reach:
							return true
	# One mesh for a group: the group's members come in the frame the mesh goes, or the other way round.
	var inside := 0
	var spread := 0.0
	for index: int in mini(others.size(), MAX_OTHERS):
		var other := others[index]
		if other.multi:
			continue
		if other.radius > radius * 2.0 and other.centre.distance_to(centre) <= other.radius:
			return true
		if other.radius <= radius and other.centre.distance_to(centre) <= radius * 1.8:
			inside += 1
			spread = maxf(spread, other.centre.distance_to(centre) + other.radius)
	if inside >= 2 and spread >= radius * 0.6:
		return true
	return _part_of_joined(item, centre, radius, appears) or (appears and _joins_drawn(item, radius))


## Whether one larger mesh that is drawn in the other frame has this object in it (an HLOD mesh joined from many): lines
## through the object's centre, inside its own box, meet the triangles of that mesh. Ground under an object does not
## count: at least two of the three directions have to.
func _part_of_joined(item: Item, centre: Vector3, radius: float, appears: bool) -> bool:
	var near: Array = _bigs_at(centre).duplicate()
	var home := Vector3i((centre / CELL).floor())
	for x: int in range(-1, 2):
		for y: int in range(-1, 2):
			for z: int in range(-1, 2):
				near.append_array(_grid.get(home + Vector3i(x, y, z), []))
	for other: Item in near:
		if other == item or other.multi or not (other.was if appears else other.drawn) or other.radius < radius * 0.8 or not other.box.has_point(centre):
			continue
		# One not much larger may be a neighbour that overlaps: it has to be a stand-in of a streamer, or just come in.
		if other.radius < radius * 2.0 and not other.label.contains("_lod/") and (appears or _tick - other.shown_at > 120):
			continue
		var triangles: Variant = other.joined
		var back := other.back
		if triangles == null:
			if not is_instance_valid(other.node):
				continue
			triangles = _occluder(other.node as MeshInstance3D)
			if triangles == null:
				continue
			back = (other.node as Node3D).global_transform.affine_inverse()
		var half := Vector3.ONE * radius if item.multi else item.box.size * 0.5
		var met := 0
		for reach: Vector3 in [Vector3(half.x * 1.1, 0, 0), Vector3(0, 0, half.z * 1.1)]:
			if _hits(triangles, back * (centre - reach), back * (centre + reach)) or _hits(triangles, back * (centre + reach), back * (centre - reach)):
				met += 1
		if _hits(triangles, back * (centre + Vector3(0, half.y * 1.1, 0)), back * centre) or _hits(triangles, back * centre, back * (centre + Vector3(0, half.y * 1.1, 0))):
			met += 1
		if met >= 2:
			return true
	return false


## The other way round: a joined mesh appears where its parts are drawn already. Most of its triangles then lie inside
## the boxes of smaller objects that were drawn in the last frame.
func _joins_drawn(item: Item, radius: float) -> bool:
	var node := item.node as MeshInstance3D if is_instance_valid(item.node) and not item.multi else null
	if node == null or node.mesh == null or (item.part_radius <= 0.0 and radius < 16.0):
		return false
	var faces := node.mesh.get_faces()
	var count := faces.size() / 3
	if count < 24:
		return false
	var covered := 0
	for sample: int in 24:
		var at := (sample * count / 24) * 3
		var point := node.global_transform * ((faces[at] + faces[at + 1] + faces[at + 2]) / 3.0)
		if _smaller_at(item, point, radius):
			covered += 1
	return covered >= 17


func _smaller_at(item: Item, point: Vector3, radius: float) -> bool:
	var home := Vector3i((point / CELL).floor())
	for x: int in range(-1, 2):
		for y: int in range(-1, 2):
			for z: int in range(-1, 2):
				for other: Item in _grid.get(home + Vector3i(x, y, z), []):
					if other != item and other.was and other.radius < radius * 1.1 and other.box.grow(other.radius * 0.15).has_point(point):
						return true
	for other: Item in _bigs_at(point):
		if other == item or not other.was or not other.multi or other.parts.is_empty():
			continue
		var centres: PackedVector3Array = other.parts["centres"]
		var radii: PackedFloat32Array = other.parts["radii"]
		for x: int in range(-1, 2):
			for y: int in range(-1, 2):
				for z: int in range(-1, 2):
					for index: int in (other.parts["cells"] as Dictionary).get(Vector3i((point / PART_CELL).floor()) + Vector3i(x, y, z), PackedInt32Array()):
						if radii[index] < radius * 1.1 and centres[index].distance_to(point) <= radii[index] * 1.2:
							return true
	return false


## The large objects and groups that may reach a point.
func _bigs_at(point: Vector3) -> Array:
	var near: Array = _coarse.get(Vector3i((point / COARSE).floor()), [])
	return near if _huge.is_empty() else near + _huge


func _alike(a: float, b: float) -> bool:
	return a <= b * 1.5 and b <= a * 1.5


func _finish() -> void:
	var game := float(_frame) * STEP
	var wall := float(Time.get_ticks_usec() - _fly_usec) / 1000000.0
	var flown := minf(float(_frame) * _speed * STEP, _total)
	var engine := Engine.get_version_info()
	var stats: Array[Dictionary] = []
	for entry: Variant in _streamers:
		if is_instance_valid(entry) and (entry as Node).is_inside_tree() and (entry as Node).has_method(&"get_stats"):
			var one: Dictionary = (entry as Node).call(&"get_stats")
			one["path"] = str((entry as Node).get_path())
			var target: Variant = (entry as Node).get(&"target")
			if target is NodePath and not (target as NodePath).is_empty():
				_warnings.append("%s streams around %s, not around the camera: the flight did not move it" % [one["path"], target])
			stats.append(one)
	if not _unread.is_empty():
		_warnings.append("%d MultiMesh %s filled by code, which headless Godot does not keep: left out. Run with headless false (a display or xvfb) to follow them" % [_unread.size(), "node is" if _unread.size() == 1 else "nodes are"])
	_write({
		"version": 1,
		"engine": "%d.%d.%d" % [engine["major"], engine["minor"], engine["patch"]],
		"headless": DisplayServer.get_name() == "headless",
		"method": _method,
		"scene": _scene,
		"speed": _speed,
		"min_size_percent": snappedf(_min_size * 100.0, 0.001),
		"frames": _frame,
		"game_seconds": snappedf(game, 0.01),
		"wall_seconds": snappedf(wall, 0.01),
		"realtime_ratio": snappedf(wall / maxf(game, 0.001), 0.01),
		"route_m": snappedf(_total, 0.1),
		"flown_m": snappedf(flown, 0.1),
		"objects": _order.size(),
		"peak_drawn": _peak_drawn,
		"frames_planned": _frames_to_fly,
		"stopped_early": _stopped_early,
		"events": _events,
		"swaps": _swaps,
		"fades": _faded,
		"too_small": _small,
		"hidden": _hidden,
		"streamers": stats,
		"warnings": Array(_warnings),
	})


func _write(report: Dictionary) -> void:
	_done = true
	var file := FileAccess.open(_out, FileAccess.WRITE)
	if file == null:
		push_error("GOPopin: cannot write %s" % _out)
	else:
		file.store_string(JSON.stringify(report, " "))
		file.close()
		print("GOPopin: report written to %s" % _out)
	quit(0)

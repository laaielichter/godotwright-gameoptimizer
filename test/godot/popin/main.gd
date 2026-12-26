extends Node3D
## Pop-in with a known cause, for the test of optimizer_popin. The camera flies from z 100 towards z 0 at 30 m/s and
## looks ahead, so everything here stays in view for the whole flight.

var _frame := 0


func _box(label: String, at: Vector3, size: Vector3 = Vector3(4, 4, 4)) -> MeshInstance3D:
	var node := MeshInstance3D.new()
	node.name = label
	var mesh := BoxMesh.new()
	mesh.size = size
	node.mesh = mesh
	add_child(node)
	# After it is in the tree, as game code often does.
	node.position = at
	return node


func _ready() -> void:
	_box("Always", Vector3(-20, 5, -40))
	# Appears at 60 m: the camera passes z 60 on the way.
	_box("Ranged", Vector3(0, 5, 0)).visibility_range_end = 60.0
	# The same with a fade margin: a fade on Forward+, a pop elsewhere.
	var faded := _box("Faded", Vector3(8, 5, 0))
	faded.visibility_range_end = 60.0
	faded.visibility_range_end_margin = 10.0
	faded.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF
	# A LOD pair: one goes where the other comes.
	_box("LodFar", Vector3(-8, 5, 0)).visibility_range_begin = 70.0
	_box("LodNear", Vector3(-8, 5, 0)).visibility_range_end = 70.0
	# A group of four with one mesh that stands in for it from far (HLOD).
	var stand_in := _box("Group", Vector3(-30, 5, -20), Vector3(12, 4, 12))
	stand_in.visibility_range_begin = 90.0
	for index: int in 4:
		var member := _box("Member%d" % index, Vector3(-34 + 8 * (index % 2), 5, -24 + 8 * (index / 2)))
		member.visibility_parent = member.get_path_to(stand_in)
	# Behind a wall when it goes.
	_box("Wall", Vector3(30, 5, -20), Vector3(16, 16, 1))
	_box("Behind", Vector3(30, 5, -30))
	# Beyond the far plane (200 m) at first.
	_box("Far", Vector3(0, 5, -130), Vector3(10, 10, 10))
	# Too small to count: 10 cm.
	_box("Pebble", Vector3(2, 5, 0), Vector3(0.1, 0.1, 0.1)).visibility_range_end = 60.0
	_box("ByScript", Vector3(14, 5, -10))
	_box("Freed", Vector3(-14, 5, -10))
	# Three instances in one node, whose range ends when the camera is near: they vanish together.
	var multi := MultiMesh.new()
	multi.transform_format = MultiMesh.TRANSFORM_3D
	multi.mesh = BoxMesh.new()
	(multi.mesh as BoxMesh).size = Vector3(3, 3, 3)
	multi.instance_count = 3
	# Through the buffer, as a scene file has it: headless Godot keeps no transform set by set_instance_transform().
	var buffer := PackedFloat32Array()
	for index: int in 3:
		buffer.append_array([1.0, 0.0, 0.0, -4.0 + 4.0 * index, 0.0, 1.0, 0.0, 14.0, 0.0, 0.0, 1.0, -40.0])
	multi.buffer = buffer
	var beacon := MultiMeshInstance3D.new()
	beacon.name = "Beacon"
	beacon.multimesh = multi
	beacon.visibility_range_begin = 95.0
	add_child(beacon)
	var by_code := MultiMesh.new()
	by_code.transform_format = MultiMesh.TRANSFORM_3D
	by_code.mesh = multi.mesh
	by_code.instance_count = 1
	by_code.set_instance_transform(0, Transform3D(Basis.IDENTITY, Vector3(0, 20, -40)))
	var unread := MultiMeshInstance3D.new()
	unread.name = "Unread"
	unread.multimesh = by_code
	unread.visibility_range_end = 60.0
	add_child(unread)


func _process(_delta: float) -> void:
	_frame += 1
	# The detector warms up for 60 frames, then flies.
	if _frame == 110:
		(get_node(^"ByScript") as Node3D).visible = false
	if _frame == 120:
		get_node(^"Freed").free()
	if _frame == 130:
		get_node(^"Behind").free()
	if _frame == 140:
		_box("Late", Vector3(20, 5, -40))

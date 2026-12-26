extends SceneTree
## Builds one light mesh for each far stand-in: every part simplified for the distance it is seen from, its material
## baked to one colour per surface, all of them joined. Run by optimizer_fix hlod; it writes only to the folder it is
## given, never to the project.
##
##   godot --headless --path <project> -s <this file> -- --go-hlod=/abs/job.json
##
## The job: {"out": "/abs/folder", "report": "/abs/report.json", "pixels": 1.0,
##           "items": [{"name": "Town_c_0_0", "scene": "res://.../c_0_0_standin.tscn", "near": 160.0}]}
## `near` is the shortest distance in metres from which the stand-in is seen. `pixels` is how far a silhouette may move
## there, on a 1080 pixel high screen with a field of view of 75 degrees.
##
## Baked: MultiMeshInstance3D parts whose surfaces are opaque StandardMaterial3D or ORMMaterial3D without emission and
## less than half metallic. Anything else (a shader, cut-out leaves, glass, lamps) keeps its own node.

const SCREEN_HEIGHT := 1080.0
const HALF_FOV_TAN := 0.7673 # tan(75 / 2 degrees)
const SAMPLE := 64 # textures are averaged from a copy of this size

var _colours: Dictionary = {} # material instance id -> Color, or null when it cannot be baked
var _lods: Dictionary = {} # "mesh id/surface/limit" -> {vertices, normals, indices}
var _sources: Dictionary = {} # mesh id -> ImporterMesh


func _initialize() -> void:
	var path := ""
	for arg: String in OS.get_cmdline_user_args():
		if arg.begins_with("--go-hlod="):
			path = arg.trim_prefix("--go-hlod=")
	var job: Variant = JSON.parse_string(FileAccess.get_file_as_string(path)) if FileAccess.file_exists(path) else null
	if not (job is Dictionary):
		push_error("GOHlod: pass -- --go-hlod=<job.json>")
		quit(2)
		return
	var results: Array[Dictionary] = []
	for entry: Variant in (job as Dictionary)["items"]:
		results.append(_build(entry, str(job["out"]), float(job["pixels"])))
	var file := FileAccess.open(str(job["report"]), FileAccess.WRITE)
	file.store_string(JSON.stringify({"items": results}, " "))
	file.close()
	quit(0)


func _build(item: Dictionary, out: String, pixels: float) -> Dictionary:
	var result := {"name": item["name"], "scene": item["scene"], "baked": [], "kept": [], "triangles_before": 0, "triangles_after": 0, "surfaces_before": 0}
	var packed := load(str(item["scene"])) as PackedScene
	if packed == null:
		result["error"] = "the scene cannot be loaded"
		return result
	var root := packed.instantiate()
	# How far a point may move, in metres, to stay within `pixels` at the nearest distance.
	var limit := pixels * float(item["near"]) * 2.0 * HALF_FOV_TAN / SCREEN_HEIGHT
	var vertices := PackedVector3Array()
	var normals := PackedVector3Array()
	var colours := PackedColorArray()
	var indices := PackedInt32Array()
	var part_radius := 0.0
	for child: Node in root.get_children():
		var part := child as MultiMeshInstance3D
		var why := _why_not(part)
		if why != "":
			result["kept"].append({"node": String(child.name), "why": why})
			continue
		var multi := part.multimesh
		var mesh := multi.mesh
		var stride := 12 + (4 if multi.use_colors else 0) + (4 if multi.use_custom_data else 0)
		var buffer := multi.buffer
		var count := buffer.size() / stride
		result["surfaces_before"] += mesh.get_surface_count()
		for index: int in count:
			var o := index * stride
			var place := part.transform * Transform3D(
				Vector3(buffer[o], buffer[o + 4], buffer[o + 8]), Vector3(buffer[o + 1], buffer[o + 5], buffer[o + 9]),
				Vector3(buffer[o + 2], buffer[o + 6], buffer[o + 10]), Vector3(buffer[o + 3], buffer[o + 7], buffer[o + 11]))
			var size := place.basis.get_scale().abs()
			var largest := maxf(size.x, maxf(size.y, size.z))
			var world := place * mesh.get_aabb()
			part_radius = maxf(part_radius, world.size[world.size.max_axis_index()] * 0.5)
			for surface: int in mesh.get_surface_count():
				var light := _simplified(mesh, surface, limit / maxf(largest, 0.0001))
				var points: PackedVector3Array = light["vertices"]
				var from := vertices.size()
				vertices.append_array(place * points)
				normals.append_array(_turned(place.basis, light["normals"]))
				var tint := PackedColorArray()
				tint.resize(points.size())
				tint.fill(_colour_of(part, surface))
				colours.append_array(tint)
				var source: PackedInt32Array = light["indices"]
				var mirrored := place.basis.determinant() < 0.0
				for corner: int in range(0, source.size(), 3):
					indices.append(from + source[corner])
					indices.append(from + source[corner + (2 if mirrored else 1)])
					indices.append(from + source[corner + (1 if mirrored else 2)])
				result["triangles_before"] += int(light["full"])
		result["baked"].append(String(child.name))
	root.free()
	result["triangles_after"] = indices.size() / 3
	result["vertices"] = vertices.size()
	result["part_radius"] = part_radius
	if indices.is_empty():
		return result
	var arrays := []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = vertices
	arrays[Mesh.ARRAY_NORMAL] = normals
	arrays[Mesh.ARRAY_COLOR] = colours
	arrays[Mesh.ARRAY_INDEX] = indices
	# Through ImporterMesh, so the joined mesh has LODs of its own for the distances beyond.
	var importer := ImporterMesh.new()
	importer.add_surface(Mesh.PRIMITIVE_TRIANGLES, arrays)
	importer.generate_lods(25.0, 60.0, [])
	var joined := importer.get_mesh()
	var path := out.path_join(str(item["name"]) + ".res")
	var err := ResourceSaver.save(joined, path, ResourceSaver.FLAG_COMPRESS)
	if err != OK:
		result["error"] = "the mesh cannot be saved (error %d)" % err
		return result
	result["lods"] = importer.get_surface_lod_count(0)
	result["file"] = path
	return result


## Why a part keeps its own node, or "".
func _why_not(part: MultiMeshInstance3D) -> String:
	if part == null:
		return "not a MultiMeshInstance3D"
	if part.multimesh == null or part.multimesh.mesh == null or part.multimesh.transform_format != MultiMesh.TRANSFORM_3D:
		return "no mesh"
	if part.transparency > 0.0 or part.material_overlay != null:
		return "transparency or an overlay"
	if part.multimesh.use_colors:
		return "colours per instance"
	var mesh := part.multimesh.mesh
	if mesh.get_surface_count() == 0:
		return "no surfaces"
	for surface: int in mesh.get_surface_count():
		if mesh is ArrayMesh and (mesh as ArrayMesh).surface_get_primitive_type(surface) != Mesh.PRIMITIVE_TRIANGLES:
			return "not made of triangles"
		if _colour_of(part, surface) == null:
			return "a material that cannot be one colour"
	return ""


func _material_of(part: MultiMeshInstance3D, surface: int) -> Material:
	return part.material_override if part.material_override != null else part.multimesh.mesh.surface_get_material(surface)


## The colour a surface has from far away, or null when one colour cannot stand for its material.
func _colour_of(part: MultiMeshInstance3D, surface: int) -> Variant:
	var material := _material_of(part, surface)
	if material == null:
		return Color.WHITE
	var id := material.get_instance_id()
	if not _colours.has(id):
		_colours[id] = _bake(material)
	return _colours[id]


func _bake(material: Material) -> Variant:
	var base := material as BaseMaterial3D
	if base == null or base.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED or base.emission_enabled or base.metallic > 0.5 \
			or base.shading_mode == BaseMaterial3D.SHADING_MODE_UNSHADED or base.vertex_color_use_as_albedo or base.next_pass != null \
			or base.billboard_mode != BaseMaterial3D.BILLBOARD_DISABLED or base.grow or base.cull_mode != BaseMaterial3D.CULL_BACK:
		return null
	var colour := base.albedo_color
	if base.albedo_texture == null:
		return colour
	var image := _image_of(base.albedo_texture)
	if image == null or image.is_empty():
		return null
	if image.is_compressed() and image.decompress() != OK:
		return null
	image.resize(SAMPLE, SAMPLE, Image.INTERPOLATE_BILINEAR if maxi(image.get_width(), image.get_height()) <= SAMPLE else Image.INTERPOLATE_TRILINEAR)
	# Light adds up in linear space: the mean of the sRGB values would come out too dark.
	var sum := Vector3.ZERO
	for y: int in SAMPLE:
		for x: int in SAMPLE:
			var pixel := image.get_pixel(x, y).srgb_to_linear()
			sum += Vector3(pixel.r, pixel.g, pixel.b)
	sum /= float(SAMPLE * SAMPLE)
	var mean := Color(sum.x, sum.y, sum.z).linear_to_srgb()
	return Color(mean.r * colour.r, mean.g * colour.g, mean.b * colour.b)


func _image_of(texture: Texture2D) -> Image:
	# The source picture first: headless Godot may not give back what it uploaded.
	var path := texture.resource_path
	if path.begins_with("res://") and not path.contains("::") and FileAccess.file_exists(path) \
			and path.get_extension().to_lower() in ["png", "jpg", "jpeg", "webp", "bmp", "tga"]:
		var image := Image.new()
		if image.load(ProjectSettings.globalize_path(path)) == OK:
			return image
	return texture.get_image()


## A surface with as few triangles as `limit` (metres, in the mesh's own scale) allows.
func _simplified(mesh: Mesh, surface: int, limit: float) -> Dictionary:
	var id := mesh.get_instance_id()
	if not _sources.has(id):
		var made := ImporterMesh.new()
		for index: int in mesh.get_surface_count():
			var whole := mesh.surface_get_arrays(index)
			var slim := []
			slim.resize(Mesh.ARRAY_MAX)
			slim[Mesh.ARRAY_VERTEX] = whole[Mesh.ARRAY_VERTEX]
			slim[Mesh.ARRAY_NORMAL] = whole[Mesh.ARRAY_NORMAL]
			slim[Mesh.ARRAY_INDEX] = whole[Mesh.ARRAY_INDEX]
			var points: PackedVector3Array = slim[Mesh.ARRAY_VERTEX]
			if slim[Mesh.ARRAY_INDEX] == null or (slim[Mesh.ARRAY_INDEX] as PackedInt32Array).is_empty():
				slim[Mesh.ARRAY_INDEX] = PackedInt32Array(range(points.size()))
			if slim[Mesh.ARRAY_NORMAL] == null or (slim[Mesh.ARRAY_NORMAL] as PackedVector3Array).size() != points.size():
				slim[Mesh.ARRAY_NORMAL] = _flat_normals(points, slim[Mesh.ARRAY_INDEX])
			made.add_surface(Mesh.PRIMITIVE_TRIANGLES, slim)
		made.generate_lods(25.0, 60.0, [])
		_sources[id] = made
	var source: ImporterMesh = _sources[id]
	var pick := -1
	for lod: int in source.get_surface_lod_count(surface):
		if source.get_surface_lod_size(surface, lod) <= limit:
			pick = lod
	var key := "%d/%d/%d" % [id, surface, pick]
	if _lods.has(key):
		return _lods[key]
	var arrays := source.get_surface_arrays(surface)
	var full: PackedInt32Array = arrays[Mesh.ARRAY_INDEX]
	var indices: PackedInt32Array = full if pick < 0 else source.get_surface_lod_indices(surface, pick)
	# Only the vertices this LOD uses.
	var moved := {}
	var vertices := PackedVector3Array()
	var normals := PackedVector3Array()
	var packed := PackedInt32Array()
	for index: int in indices:
		if not moved.has(index):
			moved[index] = vertices.size()
			vertices.append((arrays[Mesh.ARRAY_VERTEX] as PackedVector3Array)[index])
			normals.append((arrays[Mesh.ARRAY_NORMAL] as PackedVector3Array)[index])
		packed.append(moved[index])
	_lods[key] = {"vertices": vertices, "normals": normals, "indices": packed, "full": full.size() / 3}
	return _lods[key]


func _flat_normals(points: PackedVector3Array, indices: PackedInt32Array) -> PackedVector3Array:
	var normals := PackedVector3Array()
	normals.resize(points.size())
	for corner: int in range(0, indices.size() - 2, 3):
		var a := points[indices[corner]]
		var normal := (points[indices[corner + 2]] - a).cross(points[indices[corner + 1]] - a)
		for k: int in 3:
			normals[indices[corner + k]] += normal
	for index: int in normals.size():
		normals[index] = normals[index].normalized() if normals[index].length_squared() > 0.0 else Vector3.UP
	return normals


func _turned(basis: Basis, normals: PackedVector3Array) -> PackedVector3Array:
	var out := Transform3D(basis.inverse().transposed(), Vector3.ZERO) * normals
	for index: int in out.size():
		out[index] = out[index].normalized()
	return out

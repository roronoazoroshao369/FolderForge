extends SceneTree

# Only these two self-contained, freshly emitted GLBs are opened. The decoded
# mesh is inspected as data: never generate or instance a scene from the model.
func triangle_corners(path: String) -> Array:
	var bytes := FileAccess.get_file_as_bytes(path)
	var state := GLTFState.new()
	if bytes.is_empty() or GLTFDocument.new().append_from_buffer(bytes, ProjectSettings.globalize_path(path), state) != OK:
		return []
	var node: GLTFNode
	for candidate in state.get_nodes():
		if candidate.original_name == "FF Block":
			if node != null:
				return []
			node = candidate
	var meshes := state.get_meshes()
	if node == null or node.parent != -1 or node.mesh < 0 or node.mesh >= meshes.size():
		return []
	var mesh := meshes[node.mesh].mesh
	if mesh == null or mesh.get_surface_count() != 1 or mesh.get_surface_primitive_type(0) != Mesh.PRIMITIVE_TRIANGLES:
		return []
	var arrays := mesh.get_surface_arrays(0)
	if arrays.size() != Mesh.ARRAY_MAX or not (arrays[Mesh.ARRAY_VERTEX] is PackedVector3Array) or not (arrays[Mesh.ARRAY_TEX_UV] is PackedVector2Array):
		return []
	var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	var uvs: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV]
	var indices := PackedInt32Array()
	if arrays[Mesh.ARRAY_INDEX] != null:
		indices = arrays[Mesh.ARRAY_INDEX]
	var count := vertices.size() if indices.is_empty() else indices.size()
	if vertices.size() != uvs.size() or count < 12 or count > 96 or count % 3 != 0:
		return []
	var rows := []
	for i in range(count):
		var idx: int = i if indices.is_empty() else indices[i]
		if idx < 0 or idx >= vertices.size():
			return []
		var point := node.xform * vertices[idx]
		var uv := uvs[idx]
		if not point.is_finite() or not uv.is_finite():
			return []
		rows.append([point.x, point.y, point.z, uv.x, uv.y])
	return rows

func _initialize() -> void:
	if Engine.get_version_info().major != 4:
		quit(1)
		return
	for stem in ["original", "revised"]:
		var rows := triangle_corners("res://" + stem + ".glb")
		if rows.is_empty():
			quit(1)
			return
		print("FF_GODOT_UV:", stem, ":", JSON.stringify(rows))
	quit(0)

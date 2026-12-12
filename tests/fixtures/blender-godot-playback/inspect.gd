extends SceneTree

func _initialize():
    call_deferred("probe")

func probe():
    for stem in ["original", "revised"]:
        if not await inspect_clip(stem):
            push_error("Cannot inspect " + stem)
            quit(1)
            return
    quit(0)

func inspect_clip(stem):
    var doc = GLTFDocument.new()
    var state = GLTFState.new()
    if doc.append_from_file("res://" + stem + ".glb", state) != OK:
        return false
    # Match the producer: the default bake grid can miss the peak at frame 18.
    var scene = doc.generate_scene(state, 24.0)
    if not scene:
        return false
    root.add_child(scene)
    await process_frame
    var meshes = scene.find_children("*", "MeshInstance3D", true, false)
    if scene is MeshInstance3D:
        meshes.push_front(scene)
    var players = scene.find_children("*", "AnimationPlayer", true, false)
    if meshes.size() != 1 or players.size() != 1:
        return false
    var mesh = meshes[0]
    var player = players[0]
    var clips = []
    for clip in player.get_animation_list():
        if clip != "RESET":
            clips.append(clip)
    if clips.size() != 1 or not mesh.mesh or mesh.mesh.get_surface_count() != 1:
        return false

    player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
    player.play(clips[0])
    var samples = []
    for step in [0.0, 0.5, 0.25, 0.25]:
        player.advance(step)
        var pos = mesh.global_position
        samples.append([pos.x, pos.y, pos.z])
    var size = mesh.mesh.get_aabb().size
    var material = mesh.get_active_material(0)
    print("FF_RUNTIME:", JSON.stringify({
        "stem": stem, "name": str(mesh.name), "type": mesh.get_class(),
        "inTree": mesh.is_inside_tree(), "size": [size.x, size.y, size.z],
        "material": material.resource_name if material else "",
        "clip": clips[0], "length": player.get_animation(clips[0]).length,
        "samples": samples
    }))
    scene.queue_free()
    await process_frame
    return true

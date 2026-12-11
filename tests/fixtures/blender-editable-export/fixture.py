"""Fixed synthetic Blender recipe; only the opt-in driver calls the four phases."""
import json
import sys
from pathlib import Path

import bpy


ROOT = Path.cwd()
OBJECT = "FF Block"
PAINT = "FF Paint"


def path(name):
    return str(ROOT / name)


def finished(result):
    if result != {"FINISHED"}:
        raise RuntimeError(f"Blender operator did not finish: {result!r}")


def mesh_and_shader():
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if len(meshes) != 1 or meshes[0].name != OBJECT:
        raise RuntimeError("Expected one named mesh")
    obj = meshes[0]
    if (not obj.data.polygons or len(obj.material_slots) != 1
            or any(face.material_index != 0 for face in obj.data.polygons)):
        raise RuntimeError("Expected the mesh faces to use one material slot")
    material = obj.material_slots[0].material
    if not material or material.name != PAINT or not material.node_tree:
        raise RuntimeError("Missing named material")
    shaders = [node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED"]
    if len(shaders) != 1 or shaders[0].inputs["Base Color"].is_linked:
        raise RuntimeError("Expected a directly inspectable base color")
    outputs = [node for node in material.node_tree.nodes if node.type == "OUTPUT_MATERIAL" and node.is_active_output]
    links = outputs[0].inputs["Surface"].links if len(outputs) == 1 else ()
    if len(links) != 1 or links[0].from_node != shaders[0]:
        raise RuntimeError("Expected that shader to drive the active material surface")
    return obj, material, shaders[0]


# Keys are face corners in world XY: low/low, high/low, low/high, high/high.
# Neither the Blender loop indices nor a UV layer name need to survive glTF.
ORIGINAL_TOP = ((0.125, 0.25), (0.75, 0.125), (0.25, 0.875), (0.875, 0.75))
REVISED_TOP = ((0.3125, 0.1875), (0.9375, 0.3125), (0.0625, 0.6875), (0.6875, 0.9375))
FIXED_BOTTOM = ((0, 0), (1, 0), (0, 1), (1, 1))


def face_uvs(obj, top, assign=None):
    mesh = obj.data
    if len(mesh.uv_layers) != 1 or not mesh.uv_layers.active:
        raise RuntimeError("Expected one editable UV layer")
    layer = mesh.uv_layers.active
    coords = [obj.matrix_world @ vertex.co for vertex in mesh.vertices]
    bounds = [(min(p[i] for p in coords), max(p[i] for p in coords)) for i in range(3)]
    z = bounds[2][1 if top else 0]
    corners = {}
    for face in mesh.polygons:
        if not all(abs(coords[i].z - z) < 1e-5 for i in face.vertices):
            continue
        for index in face.loop_indices:
            point = coords[mesh.loops[index].vertex_index]
            xy = []
            for axis in (0, 1):
                low, high = bounds[axis]
                if abs(point[axis] - low) < 1e-5:
                    xy.append(0)
                elif abs(point[axis] - high) < 1e-5:
                    xy.append(1)
                else:
                    break  # Ignore an interior vertex introduced by triangulation.
            if len(xy) != 2:
                continue
            corner = xy[0] + 2 * xy[1]
            data = layer.uv[index]
            if assign is not None:
                data.vector = assign[corner]
            value = tuple(data.vector)
            if corner in corners and any(abs(a - b) > 1e-5 for a, b in zip(value, corners[corner])):
                raise RuntimeError("Inconsistent UV on a repeated triangle corner")
            corners[corner] = value
    if len(corners) != 4:
        raise RuntimeError("Missing UV corners on the chosen face")
    return [corners[i] for i in range(4)]


def clock_24fps(scene):
    scene.render.fps = 24
    scene.render.fps_base = 1.0
    scene.frame_start, scene.frame_end = 0, 24
    scene.frame_set(0)


def make_slide(obj):
    action = bpy.data.actions.new("FF Slide")
    obj.animation_data_create().action = action
    curve = action.fcurves.new(data_path="location", index=0)
    for frame, value in ((0, 0), (12, 1), (24, 0)):
        curve.keyframe_points.insert(frame, value).interpolation = "LINEAR"
    curve.update()


def slide_curve(obj, editable):
    action = obj.animation_data.action if obj.animation_data else None
    if action is None or (editable and action.name != "FF Slide"):
        raise RuntimeError("Missing attached action on " + obj.name)
    curve = action.fcurves.find("location", index=0)
    if curve is None:
        raise RuntimeError("Missing object X-location channel")
    return curve


def observe_motion(obj, editable):
    scene = bpy.context.scene
    if scene.render.fps != 24 or scene.render.fps_base != 1.0:
        raise RuntimeError("Expected an explicit 24 fps time base")
    curve = slide_curve(obj, editable)
    result = {"samples": []}
    if editable:
        # Only the editable source promises this action identity and key layout.
        result["editableKeys"] = [[p.co.x, p.co.y, p.interpolation] for p in curve.keyframe_points]
    try:
        for frame in (0, 12, 18, 24):
            scene.frame_set(frame)
            evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
            result["samples"].append([scene.frame_current / 24, *evaluated.matrix_world.translation])
    finally:
        scene.frame_set(0)  # Preserve a stationary pose for the geometry/UV/PNG checks.
    return result


def observation(editable):
    bpy.context.scene.frame_set(0)
    obj, material, shader = mesh_and_shader()
    bpy.context.view_layer.update()
    vertices = [obj.matrix_world @ vertex.co for vertex in obj.data.vertices]
    return {
        "object": obj.name, "material": material.name,
        "motion": observe_motion(obj, editable),
        "extents": [max(v[i] for v in vertices) - min(v[i] for v in vertices) for i in range(3)],
        "rgb": list(shader.inputs["Base Color"].default_value)[:3],
        "uv": {"top": face_uvs(obj, True), "bottom": face_uvs(obj, False)},
    }


def paint(shader, rgb):
    # The PBR base color travels in glTF; emission makes the CPU preview independent of lights.
    rgba = (*rgb, 1.0)
    shader.inputs["Base Color"].default_value = rgba
    shader.inputs["Emission Color"].default_value = rgba
    shader.inputs["Emission Strength"].default_value = 1.0


def products(stem):
    obj, _, _ = mesh_and_shader()
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    finished(bpy.ops.export_scene.gltf(
        filepath=path(stem + ".glb"), export_format="GLB", use_selection=True,
        export_animations=True, export_frame_range=True,
    ))
    scene = bpy.context.scene
    scene.frame_set(0)
    scene.render.filepath = path(stem + ".png")
    finished(bpy.ops.render.render(write_still=True))


def reopen(stem):
    finished(bpy.ops.wm.open_mainfile(filepath=path(stem + ".blend"), load_ui=False, use_scripts=False))


def create():
    if any(ROOT.iterdir()):
        raise RuntimeError("Expected a new empty art directory")
    finished(bpy.ops.wm.read_factory_settings(use_empty=True))
    finished(bpy.ops.mesh.primitive_cube_add(size=1, calc_uvs=True))
    obj = bpy.context.active_object
    obj.name = OBJECT
    face_uvs(obj, True, ORIGINAL_TOP)
    face_uvs(obj, False, FIXED_BOTTOM)
    material = bpy.data.materials.new(PAINT)
    material.use_nodes = True
    obj.data.materials.append(material)
    paint(mesh_and_shader()[2], (0.8, 0.05, 0.05))
    camera = bpy.data.cameras.new("FF Camera")
    camera.type = "ORTHO"
    camera.ortho_scale = 4
    camera_obj = bpy.data.objects.new("FF Camera", camera)
    scene = bpy.context.scene
    clock_24fps(scene)
    make_slide(obj)
    scene.collection.objects.link(camera_obj)
    camera_obj.location = (0, 0, 4)  # A camera points along local -Z.
    scene.camera = camera_obj
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 4
    scene.cycles.use_denoising = False
    scene.render.film_transparent = True
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x = scene.render.resolution_y = 32
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    finished(bpy.ops.wm.save_as_mainfile(filepath=path("original.blend")))
    reopen("original")
    prior = observation(editable=True)
    products("original")
    obj, _, shader = mesh_and_shader()
    for vertex in obj.data.vertices:
        vertex.co.x *= 2  # Change persisted mesh geometry, not the object's transform.
    obj.data.update()
    face_uvs(obj, True, REVISED_TOP)  # Leave the opposite face untouched.
    curve = slide_curve(obj, editable=True)
    peak, = [p for p in curve.keyframe_points if p.co.x == 12]
    peak.co = (18, 2)  # Revise the reopened action, not a duplicate.
    curve.update()
    scene = bpy.context.scene  # open_mainfile replaced the original scene.
    scene.frame_set(0)
    paint(shader, (0.05, 0.8, 0.05))
    finished(bpy.ops.wm.save_as_mainfile(filepath=path("revised.blend")))
    return prior


def run(phase):
    if ROOT.name != "art" or not ROOT.parent.name.startswith("ff-blender-editable-"):
        raise RuntimeError("Use the fixture's private scratch directory")
    if phase == "create":
        return create()
    if phase == "reopen":
        reopen("revised")
        result = observation(editable=True)
        products("revised")
        return result
    if phase in ("import-original", "import-revised"):
        finished(bpy.ops.wm.read_factory_settings(use_empty=True))
        clock_24fps(bpy.context.scene)  # glTF animation times are in seconds, not Blender frames.
        finished(bpy.ops.import_scene.gltf(filepath=path(phase.removeprefix("import-") + ".glb")))
        return observation(editable=False)
    raise ValueError("Unknown fixture phase")


phase, = sys.argv[sys.argv.index("--") + 1:]
result = run(phase)
print("FF_BLENDER_STATE:" + phase + ":" + json.dumps(result, allow_nan=False), flush=True)

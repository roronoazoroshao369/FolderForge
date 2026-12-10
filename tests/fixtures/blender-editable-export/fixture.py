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


def observation():
    obj, material, shader = mesh_and_shader()
    bpy.context.view_layer.update()
    vertices = [obj.matrix_world @ vertex.co for vertex in obj.data.vertices]
    return {
        "object": obj.name, "material": material.name,
        "extents": [max(v[i] for v in vertices) - min(v[i] for v in vertices) for i in range(3)],
        "rgb": list(shader.inputs["Base Color"].default_value)[:3],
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
    ))
    scene = bpy.context.scene
    scene.render.filepath = path(stem + ".png")
    finished(bpy.ops.render.render(write_still=True))


def reopen(stem):
    finished(bpy.ops.wm.open_mainfile(filepath=path(stem + ".blend"), load_ui=False, use_scripts=False))


def create():
    if any(ROOT.iterdir()):
        raise RuntimeError("Expected a new empty art directory")
    finished(bpy.ops.wm.read_factory_settings(use_empty=True))
    finished(bpy.ops.mesh.primitive_cube_add(size=1))
    obj = bpy.context.active_object
    obj.name = OBJECT
    material = bpy.data.materials.new(PAINT)
    material.use_nodes = True
    obj.data.materials.append(material)
    paint(mesh_and_shader()[2], (0.8, 0.05, 0.05))
    camera = bpy.data.cameras.new("FF Camera")
    camera.type = "ORTHO"
    camera.ortho_scale = 4
    camera_obj = bpy.data.objects.new("FF Camera", camera)
    scene = bpy.context.scene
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
    prior = observation()
    products("original")
    obj, _, shader = mesh_and_shader()
    for vertex in obj.data.vertices:
        vertex.co.x *= 2  # Change persisted mesh geometry, not the object's transform.
    obj.data.update()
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
        result = observation()
        products("revised")
        return result
    if phase in ("import-original", "import-revised"):
        finished(bpy.ops.wm.read_factory_settings(use_empty=True))
        finished(bpy.ops.import_scene.gltf(filepath=path(phase.removeprefix("import-") + ".glb")))
        return observation()
    raise ValueError("Unknown fixture phase")


phase, = sys.argv[sys.argv.index("--") + 1:]
result = run(phase)
print("FF_BLENDER_STATE:" + phase + ":" + json.dumps(result, allow_nan=False), flush=True)

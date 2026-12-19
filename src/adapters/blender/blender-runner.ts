import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const BLENDER_JSON_START = 'FF_BLENDER_JSON_START';
export const BLENDER_JSON_END = 'FF_BLENDER_JSON_END';
export const DEFAULT_BLENDER_TIMEOUT_MS = 60_000;
export const MAX_BLENDER_TIMEOUT_MS = 300_000;
export const MAX_RENDER_SIDE = 4096;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export type Vec3 = readonly [number, number, number];
export type Color3 = readonly [number, number, number];
export type Color4 = readonly [number, number, number, number];

export type BlenderPrimitiveKind =
  | 'cube'
  | 'uv_sphere'
  | 'cylinder'
  | 'plane'
  | 'cone'
  | 'torus'
  | 'monkey';

export type BlenderUvUnwrapMethod = 'smart_project' | 'cube_project';

export type BlenderLightKind = 'SUN' | 'POINT' | 'AREA' | 'SPOT';

export type BlenderRenderEngine =
  | 'BLENDER_EEVEE_NEXT'
  | 'BLENDER_EEVEE'
  | 'BLENDER_WORKBENCH'
  | 'CYCLES';

export type BlenderExportFormat = 'glb' | 'gltf' | 'fbx' | 'obj';

export type BlenderSceneOperation =
  | {
      op: 'add_primitive';
      primitive: BlenderPrimitiveKind;
      name: string;
      location?: Vec3;
      rotationEuler?: Vec3;
      scale?: Vec3;
      size?: number;
    }
  | {
      op: 'transform_object';
      name: string;
      location?: Vec3;
      rotationEuler?: Vec3;
      scale?: Vec3;
    }
  | {
      op: 'delete_object';
      name: string;
    }
  | {
      op: 'upsert_material';
      materialName: string;
      baseColor: Color4;
      metallic?: number;
      roughness?: number;
      emissionColor?: Color4 | Color3;
      emissionStrength?: number;
      assignToObject?: string;
    }
  | {
      op: 'uv_unwrap';
      objectName: string;
      method: BlenderUvUnwrapMethod;
    }
  | {
      op: 'configure_camera';
      name: string;
      location: Vec3;
      rotationEuler: Vec3;
      focalLengthMm?: number;
      setActive?: boolean;
    }
  | {
      op: 'configure_light';
      name: string;
      lightType: BlenderLightKind;
      location: Vec3;
      energy: number;
      color?: Color3;
    };

export interface BlenderObjectSummary {
  name: string;
  type: string;
  location: [number, number, number];
  rotationEuler: [number, number, number];
  scale: [number, number, number];
  dimensions: [number, number, number];
  vertexCount: number;
  faceCount: number;
  materials: string[];
  uvLayers: string[];
}

export interface BlenderMaterialSummary {
  name: string;
  baseColor: [number, number, number, number];
  metallic: number;
  roughness: number;
}

export interface BlenderCameraSummary {
  name: string;
  location: [number, number, number];
  rotationEuler: [number, number, number];
  focalLengthMm: number;
  isActive: boolean;
}

export interface BlenderLightSummary {
  name: string;
  lightType: string;
  location: [number, number, number];
  energy: number;
  color: [number, number, number];
}

export interface BlenderSceneInspection {
  blendPath: string;
  scenes: string[];
  objects: BlenderObjectSummary[];
  materials: BlenderMaterialSummary[];
  cameras: BlenderCameraSummary[];
  lights: BlenderLightSummary[];
  frameStart: number;
  frameEnd: number;
}

export interface BlenderEditSceneResult extends BlenderSceneInspection {
  created: boolean;
  appliedOperations: number;
}

export interface BlenderRenderPreviewResult {
  png: Buffer;
  width: number;
  height: number;
  engineUsed: string;
}

export interface BlenderExportAssetResult {
  outputPath: string;
  format: BlenderExportFormat;
  bytes: number;
  sha256: string;
}

export interface InspectSceneInput {
  blendPath: string;
}

export interface EditSceneInput {
  blendPath: string;
  createIfMissing?: boolean;
  operations: readonly BlenderSceneOperation[];
}

export interface RenderPreviewInput {
  blendPath: string;
  outputPngPath: string;
  engine?: BlenderRenderEngine;
  width?: number;
  height?: number;
  frame?: number;
  samples?: number;
}

export interface ExportAssetInput {
  blendPath: string;
  outputPath: string;
  format: BlenderExportFormat;
  selectedObjectsOnly?: readonly string[];
}

export interface BlenderCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BlenderExecResult {
  stdout: string;
  stderr: string;
}

export interface BlenderExecOptions {
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export type BlenderExecFileFn = (
  file: string,
  args: readonly string[],
  options: BlenderExecOptions,
) => Promise<BlenderExecResult>;

export interface BlenderRunnerDeps {
  execFile?: BlenderExecFileFn;
  blenderBin?: string;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  tmpRoot?: string;
}

export class BlenderRunnerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BlenderRunnerError';
    this.code = code;
  }
}

/**
 * Built-in deterministic Python driver executed via `blender --python-expr`.
 * Never interpolates caller strings into Python source: all parameters arrive in
 * a validated JSON file passed after `--`.
 */
export const BLENDER_DRIVER_PY = String.raw`import json
import os
import sys
import traceback

SENTINEL_START = "FF_BLENDER_JSON_START"
SENTINEL_END = "FF_BLENDER_JSON_END"

def _emit(payload):
    sys.stdout.write("\n" + SENTINEL_START + "\n" + json.dumps(payload) + "\n" + SENTINEL_END + "\n")
    sys.stdout.flush()

def _vec3(seq):
    return [round(float(seq[0]), 6), round(float(seq[1]), 6), round(float(seq[2]), 6)]

def _material_summary(mat):
    base = [0.8, 0.8, 0.8, 1.0]
    metallic = float(getattr(mat, "metallic", 0.0))
    roughness = float(getattr(mat, "roughness", 0.5))
    if getattr(mat, "use_nodes", False) and getattr(mat, "node_tree", None) is not None:
        for node in mat.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                if "Base Color" in node.inputs:
                    bc = node.inputs["Base Color"].default_value
                    base = [round(float(bc[0]), 6), round(float(bc[1]), 6), round(float(bc[2]), 6), round(float(bc[3]), 6)]
                if "Metallic" in node.inputs:
                    metallic = round(float(node.inputs["Metallic"].default_value), 6)
                if "Roughness" in node.inputs:
                    roughness = round(float(node.inputs["Roughness"].default_value), 6)
                break
    elif hasattr(mat, "diffuse_color"):
        dc = mat.diffuse_color
        base = [round(float(dc[0]), 6), round(float(dc[1]), 6), round(float(dc[2]), 6), round(float(dc[3]) if len(dc) > 3 else 1.0, 6)]
    return {"name": mat.name, "baseColor": base, "metallic": metallic, "roughness": roughness}

def _scene_summary(bpy):
    scene = bpy.context.scene
    objects = []
    cameras = []
    lights = []
    for obj in scene.objects:
        mesh_data = getattr(obj, "data", None) if obj.type == "MESH" else None
        v_count = len(mesh_data.vertices) if mesh_data is not None and hasattr(mesh_data, "vertices") else 0
        f_count = len(mesh_data.polygons) if mesh_data is not None and hasattr(mesh_data, "polygons") else 0
        uv_layers = [uv.name for uv in mesh_data.uv_layers] if mesh_data is not None and hasattr(mesh_data, "uv_layers") else []
        mats = [slot.material.name for slot in obj.material_slots if slot.material is not None]
        objects.append({
            "name": obj.name,
            "type": obj.type,
            "location": _vec3(obj.location),
            "rotationEuler": _vec3(obj.rotation_euler),
            "scale": _vec3(obj.scale),
            "dimensions": _vec3(obj.dimensions),
            "vertexCount": int(v_count),
            "faceCount": int(f_count),
            "materials": mats,
            "uvLayers": uv_layers,
        })
        if obj.type == "CAMERA" and getattr(obj, "data", None) is not None:
            cameras.append({
                "name": obj.name,
                "location": _vec3(obj.location),
                "rotationEuler": _vec3(obj.rotation_euler),
                "focalLengthMm": round(float(getattr(obj.data, "lens", 50.0)), 6),
                "isActive": bool(scene.camera == obj),
            })
        elif obj.type == "LIGHT" and getattr(obj, "data", None) is not None:
            col = getattr(obj.data, "color", [1.0, 1.0, 1.0])
            lights.append({
                "name": obj.name,
                "lightType": str(getattr(obj.data, "type", "POINT")),
                "location": _vec3(obj.location),
                "energy": round(float(getattr(obj.data, "energy", 0.0)), 6),
                "color": [round(float(col[0]), 6), round(float(col[1]), 6), round(float(col[2]), 6)],
            })
    materials = [_material_summary(m) for m in bpy.data.materials]
    return {
        "scenes": [s.name for s in bpy.data.scenes],
        "objects": objects,
        "materials": materials,
        "cameras": cameras,
        "lights": lights,
        "frameStart": int(scene.frame_start),
        "frameEnd": int(scene.frame_end),
    }

def _clear_factory_scene(bpy):
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh, do_unlink=True)
    for mat in list(bpy.data.materials):
        bpy.data.materials.remove(mat, do_unlink=True)
    for cam in list(bpy.data.cameras):
        bpy.data.cameras.remove(cam, do_unlink=True)
    for lgt in list(bpy.data.lights):
        bpy.data.lights.remove(lgt, do_unlink=True)

def _apply_edit_ops(bpy, operations):
    scene = bpy.context.scene
    for step in operations:
        kind = step["op"]
        if kind == "add_primitive":
            prim = step["primitive"]
            size = float(step.get("size", 2.0))
            loc = tuple(step.get("location", [0.0, 0.0, 0.0]))
            rot = tuple(step.get("rotationEuler", [0.0, 0.0, 0.0]))
            if prim == "cube":
                bpy.ops.mesh.primitive_cube_add(size=size, location=loc, rotation=rot)
            elif prim == "uv_sphere":
                bpy.ops.mesh.primitive_uv_sphere_add(radius=size / 2.0, location=loc, rotation=rot)
            elif prim == "cylinder":
                bpy.ops.mesh.primitive_cylinder_add(radius=size / 2.0, depth=size, location=loc, rotation=rot)
            elif prim == "plane":
                bpy.ops.mesh.primitive_plane_add(size=size, location=loc, rotation=rot)
            elif prim == "cone":
                bpy.ops.mesh.primitive_cone_add(radius1=size / 2.0, depth=size, location=loc, rotation=rot)
            elif prim == "torus":
                bpy.ops.mesh.primitive_torus_add(major_radius=size / 2.0, minor_radius=size / 6.0, location=loc, rotation=rot)
            elif prim == "monkey":
                bpy.ops.mesh.primitive_monkey_add(size=size, location=loc, rotation=rot)
            else:
                raise ValueError(f"Unsupported primitive: {prim}")
            obj = bpy.context.active_object
            obj.name = step["name"]
            if "scale" in step and step["scale"] is not None:
                obj.scale = tuple(step["scale"])
        elif kind == "transform_object":
            obj = bpy.data.objects.get(step["name"])
            if obj is None:
                raise ValueError(f"Object not found: {step['name']}")
            if "location" in step and step["location"] is not None:
                obj.location = tuple(step["location"])
            if "rotationEuler" in step and step["rotationEuler"] is not None:
                obj.rotation_euler = tuple(step["rotationEuler"])
            if "scale" in step and step["scale"] is not None:
                obj.scale = tuple(step["scale"])
        elif kind == "delete_object":
            obj = bpy.data.objects.get(step["name"])
            if obj is None:
                raise ValueError(f"Object not found: {step['name']}")
            bpy.data.objects.remove(obj, do_unlink=True)
        elif kind == "upsert_material":
            mname = step["materialName"]
            mat = bpy.data.materials.get(mname) or bpy.data.materials.new(name=mname)
            mat.use_nodes = True
            bsdf = None
            for n in mat.node_tree.nodes:
                if n.type == "BSDF_PRINCIPLED":
                    bsdf = n
                    break
            if bsdf is None:
                bsdf = mat.node_tree.nodes.new(type="ShaderNodeBsdfPrincipled")
            if "Base Color" in bsdf.inputs:
                bsdf.inputs["Base Color"].default_value = tuple(step["baseColor"])
            if "metallic" in step and step["metallic"] is not None and "Metallic" in bsdf.inputs:
                bsdf.inputs["Metallic"].default_value = float(step["metallic"])
            if "roughness" in step and step["roughness"] is not None and "Roughness" in bsdf.inputs:
                bsdf.inputs["Roughness"].default_value = float(step["roughness"])
            if "emissionColor" in step and step["emissionColor"] is not None:
                ec = list(step["emissionColor"])
                if len(ec) == 3:
                    ec.append(1.0)
                for key in ("Emission Color", "Emission"):
                    if key in bsdf.inputs:
                        bsdf.inputs[key].default_value = tuple(ec)
                        break
            if "emissionStrength" in step and step["emissionStrength"] is not None and "Emission Strength" in bsdf.inputs:
                bsdf.inputs["Emission Strength"].default_value = float(step["emissionStrength"])
            target_name = step.get("assignToObject")
            if target_name:
                target = bpy.data.objects.get(target_name)
                if target is None or not hasattr(target, "data") or not hasattr(target.data, "materials"):
                    raise ValueError(f"Cannot assign material to object: {target_name}")
                if len(target.data.materials) == 0:
                    target.data.materials.append(mat)
                else:
                    target.data.materials[0] = mat
        elif kind == "uv_unwrap":
            obj = bpy.data.objects.get(step["objectName"])
            if obj is None or obj.type != "MESH":
                raise ValueError(f"Mesh object not found for uv_unwrap: {step['objectName']}")
            if len(obj.data.uv_layers) == 0:
                obj.data.uv_layers.new(name="UVMap")
            bpy.ops.object.select_all(action="DESELECT")
            obj.select_set(True)
            bpy.context.view_layer.objects.active = obj
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            method = step["method"]
            if method == "smart_project":
                bpy.ops.uv.smart_project()
            elif method == "cube_project":
                bpy.ops.uv.cube_project()
            else:
                bpy.ops.object.mode_set(mode="OBJECT")
                raise ValueError(f"Unsupported UV unwrap method: {method}")
            bpy.ops.object.mode_set(mode="OBJECT")
        elif kind == "configure_camera":
            cname = step["name"]
            obj = bpy.data.objects.get(cname)
            if obj is None:
                cam_data = bpy.data.cameras.new(name=cname)
                obj = bpy.data.objects.new(cname, cam_data)
                scene.collection.objects.link(obj)
            elif obj.type != "CAMERA":
                raise ValueError(f"Existing object is not a CAMERA: {cname}")
            obj.location = tuple(step["location"])
            obj.rotation_euler = tuple(step["rotationEuler"])
            if "focalLengthMm" in step and step["focalLengthMm"] is not None:
                obj.data.lens = float(step["focalLengthMm"])
            if step.get("setActive", True):
                scene.camera = obj
        elif kind == "configure_light":
            lname = step["name"]
            ltype = step["lightType"]
            obj = bpy.data.objects.get(lname)
            if obj is None:
                light_data = bpy.data.lights.new(name=lname, type=ltype)
                obj = bpy.data.objects.new(lname, light_data)
                scene.collection.objects.link(obj)
            elif obj.type != "LIGHT":
                raise ValueError(f"Existing object is not a LIGHT: {lname}")
            else:
                obj.data.type = ltype
            obj.location = tuple(step["location"])
            obj.data.energy = float(step["energy"])
            if "color" in step and step["color"] is not None:
                obj.data.color = tuple(step["color"])
        else:
            raise ValueError(f"Unknown scene operation: {kind}")
    bpy.context.view_layer.update()

def _main():
    try:
        import bpy
        sep_idx = sys.argv.index("--")
        payload_path = sys.argv[sep_idx + 1]
        with open(payload_path, "r", encoding="utf-8") as fh:
            payload = json.load(fh)
        action = payload["action"]
        if action == "inspect_scene":
            _emit({"ok": True, **_scene_summary(bpy)})
        elif action == "edit_scene":
            if payload.get("freshScene"):
                _clear_factory_scene(bpy)
            _apply_edit_ops(bpy, payload["operations"])
            bpy.ops.wm.save_as_mainfile(filepath=payload["saveBlendPath"], copy=False)
            _emit({"ok": True, **_scene_summary(bpy)})
        elif action == "render_preview":
            scene = bpy.context.scene
            requested_engine = payload.get("engine") or "BLENDER_EEVEE_NEXT"
            try:
                scene.render.engine = requested_engine
            except TypeError:
                fallback = "BLENDER_EEVEE" if requested_engine == "BLENDER_EEVEE_NEXT" else "BLENDER_WORKBENCH"
                scene.render.engine = fallback
            scene.render.resolution_x = int(payload["width"])
            scene.render.resolution_y = int(payload["height"])
            scene.render.resolution_percentage = 100
            scene.render.image_settings.file_format = "PNG"
            scene.frame_set(int(payload.get("frame", 1)))
            samples = int(payload.get("samples", 32))
            if scene.render.engine == "CYCLES" and hasattr(scene, "cycles"):
                scene.cycles.samples = samples
            elif hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
                scene.eevee.taa_render_samples = samples
            scene.render.filepath = payload["outputPngPath"]
            bpy.ops.render.render(write_still=True)
            _emit({
                "ok": True,
                "width": int(payload["width"]),
                "height": int(payload["height"]),
                "engineUsed": str(scene.render.engine),
            })
        elif action == "export_asset":
            selected = payload.get("selectedObjectsOnly")
            use_sel = False
            if selected:
                bpy.ops.object.select_all(action="DESELECT")
                for name in selected:
                    obj = bpy.data.objects.get(name)
                    if obj is None:
                        raise ValueError(f"Selected export object not found: {name}")
                    obj.select_set(True)
                use_sel = True
            fmt = payload["format"]
            out_path = payload["outputPath"]
            if fmt == "glb":
                bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB", use_selection=use_sel)
            elif fmt == "gltf":
                bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLTF_EMBEDDED", use_selection=use_sel)
            elif fmt == "fbx":
                bpy.ops.export_scene.fbx(filepath=out_path, use_selection=use_sel)
            elif fmt == "obj":
                if hasattr(bpy.ops.wm, "obj_export"):
                    bpy.ops.wm.obj_export(filepath=out_path, export_selected_objects=use_sel)
                else:
                    bpy.ops.export_scene.obj(filepath=out_path, use_selection=use_sel)
            else:
                raise ValueError(f"Unsupported export format: {fmt}")
            _emit({"ok": True, "format": fmt, "outputPath": out_path})
        else:
            raise ValueError(f"Unsupported driver action: {action}")
    except Exception as exc:
        _emit({"ok": False, "error": str(exc), "traceback": traceback.format_exc()})
        sys.exit(1)

_main()
`;

const VALID_PRIMITIVES = new Set<string>([
  'cube',
  'uv_sphere',
  'cylinder',
  'plane',
  'cone',
  'torus',
  'monkey',
]);
const VALID_UV_METHODS = new Set<string>(['smart_project', 'cube_project']);
const VALID_LIGHT_TYPES = new Set<string>(['SUN', 'POINT', 'AREA', 'SPOT']);
const VALID_RENDER_ENGINES = new Set<string>([
  'BLENDER_EEVEE_NEXT',
  'BLENDER_EEVEE',
  'BLENDER_WORKBENCH',
  'CYCLES',
]);
const VALID_EXPORT_FORMATS = new Set<string>(['glb', 'gltf', 'fbx', 'obj']);

function assertSafeIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128 || value.includes('\0')) {
    throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${field}: expected 1..128 non-null characters.`);
  }
  return value;
}

function assertVec3(value: unknown, field: string): [number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${field}: expected [x, y, z] finite numbers.`);
  }
  return [value[0] as number, value[1] as number, value[2] as number];
}

function assertUnitNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${field}: expected finite number in 0..1.`);
  }
  return value;
}

function assertColorTuple(value: unknown, length: 3 | 4, field: string): number[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new BlenderRunnerError(
      'BLENDER_INVALID_INPUT',
      `Invalid ${field}: expected ${length} normalized channel values in 0..1.`,
    );
  }
  return value.map((c, idx) => assertUnitNumber(c, `${field}[${idx}]`));
}

function validateOperation(op: BlenderSceneOperation, index: number): void {
  const label = `operations[${index}]`;
  switch (op.op) {
    case 'add_primitive': {
      if (!VALID_PRIMITIVES.has(op.primitive)) {
        throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${label}.primitive: ${String(op.primitive)}`);
      }
      assertSafeIdentifier(op.name, `${label}.name`);
      if (op.location !== undefined) assertVec3(op.location, `${label}.location`);
      if (op.rotationEuler !== undefined) assertVec3(op.rotationEuler, `${label}.rotationEuler`);
      if (op.scale !== undefined) assertVec3(op.scale, `${label}.scale`);
      if (op.size !== undefined && (typeof op.size !== 'number' || !Number.isFinite(op.size) || op.size <= 0)) {
        throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${label}.size: expected positive number.`);
      }
      return;
    }
    case 'transform_object': {
      assertSafeIdentifier(op.name, `${label}.name`);
      if (op.location !== undefined) assertVec3(op.location, `${label}.location`);
      if (op.rotationEuler !== undefined) assertVec3(op.rotationEuler, `${label}.rotationEuler`);
      if (op.scale !== undefined) assertVec3(op.scale, `${label}.scale`);
      return;
    }
    case 'delete_object': {
      assertSafeIdentifier(op.name, `${label}.name`);
      return;
    }
    case 'upsert_material': {
      assertSafeIdentifier(op.materialName, `${label}.materialName`);
      assertColorTuple(op.baseColor, 4, `${label}.baseColor`);
      if (op.metallic !== undefined) assertUnitNumber(op.metallic, `${label}.metallic`);
      if (op.roughness !== undefined) assertUnitNumber(op.roughness, `${label}.roughness`);
      if (op.emissionColor !== undefined) {
        const len = op.emissionColor.length;
        if (len !== 3 && len !== 4) {
          throw new BlenderRunnerError(
            'BLENDER_INVALID_INPUT',
            `Invalid ${label}.emissionColor: expected 3 or 4 channel values in 0..1.`,
          );
        }
        assertColorTuple(op.emissionColor, len, `${label}.emissionColor`);
      }
      if (
        op.emissionStrength !== undefined &&
        (typeof op.emissionStrength !== 'number' || !Number.isFinite(op.emissionStrength) || op.emissionStrength < 0)
      ) {
        throw new BlenderRunnerError(
          'BLENDER_INVALID_INPUT',
          `Invalid ${label}.emissionStrength: expected non-negative number.`,
        );
      }
      if (op.assignToObject !== undefined) {
        assertSafeIdentifier(op.assignToObject, `${label}.assignToObject`);
      }
      return;
    }
    case 'uv_unwrap': {
      assertSafeIdentifier(op.objectName, `${label}.objectName`);
      if (!VALID_UV_METHODS.has(op.method)) {
        throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${label}.method: ${String(op.method)}`);
      }
      return;
    }
    case 'configure_camera': {
      assertSafeIdentifier(op.name, `${label}.name`);
      assertVec3(op.location, `${label}.location`);
      assertVec3(op.rotationEuler, `${label}.rotationEuler`);
      if (
        op.focalLengthMm !== undefined &&
        (typeof op.focalLengthMm !== 'number' || !Number.isFinite(op.focalLengthMm) || op.focalLengthMm <= 0)
      ) {
        throw new BlenderRunnerError(
          'BLENDER_INVALID_INPUT',
          `Invalid ${label}.focalLengthMm: expected positive number.`,
        );
      }
      return;
    }
    case 'configure_light': {
      assertSafeIdentifier(op.name, `${label}.name`);
      if (!VALID_LIGHT_TYPES.has(op.lightType)) {
        throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${label}.lightType: ${String(op.lightType)}`);
      }
      assertVec3(op.location, `${label}.location`);
      if (typeof op.energy !== 'number' || !Number.isFinite(op.energy) || op.energy < 0) {
        throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Invalid ${label}.energy: expected non-negative number.`);
      }
      if (op.color !== undefined) assertColorTuple(op.color, 3, `${label}.color`);
      return;
    }
    default: {
      const unknownOp = (op as { op?: unknown }).op;
      throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Unsupported operation at ${label}: ${String(unknownOp)}`);
    }
  }
}

function normalizeTimeout(requestedMs: number | undefined, fallbackMs: number): number {
  const candidate = requestedMs ?? fallbackMs;
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 1) {
    throw new BlenderRunnerError('BLENDER_INVALID_INPUT', 'Timeout must be a positive number of milliseconds.');
  }
  return Math.min(MAX_BLENDER_TIMEOUT_MS, Math.max(1, Math.trunc(candidate)));
}

function extractSentinelJson(stdout: string): Record<string, unknown> | null {
  const startIdx = stdout.lastIndexOf(BLENDER_JSON_START);
  if (startIdx < 0) return null;
  const contentStart = startIdx + BLENDER_JSON_START.length;
  const endIdx = stdout.indexOf(BLENDER_JSON_END, contentStart);
  if (endIdx < 0) return null;
  const rawJson = stdout.slice(contentStart, endIdx).trim();
  if (!rawJson) return null;
  return JSON.parse(rawJson) as Record<string, unknown>;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: BlenderExecOptions,
): Promise<BlenderExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as NodeJS.ErrnoException & {
            stdout?: string;
            stderr?: string;
            killed?: boolean;
          };
          enriched.stdout = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          enriched.stderr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          rejectPromise(enriched);
          return;
        }
        resolvePromise({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      },
    );
  });
}

function normalizeSceneInspection(blendPath: string, payload: Record<string, unknown>): BlenderSceneInspection {
  const toTuple3 = (v: unknown, fallback: [number, number, number]): [number, number, number] =>
    Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
      ? [v[0] as number, v[1] as number, v[2] as number]
      : fallback;
  const toTuple4 = (v: unknown, fallback: [number, number, number, number]): [number, number, number, number] =>
    Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
      ? [v[0] as number, v[1] as number, v[2] as number, v[3] as number]
      : fallback;

  const rawObjects = Array.isArray(payload.objects) ? payload.objects : [];
  const rawMaterials = Array.isArray(payload.materials) ? payload.materials : [];
  const rawCameras = Array.isArray(payload.cameras) ? payload.cameras : [];
  const rawLights = Array.isArray(payload.lights) ? payload.lights : [];
  const rawScenes = Array.isArray(payload.scenes) ? payload.scenes : [];

  return {
    blendPath,
    scenes: rawScenes.filter((s): s is string => typeof s === 'string'),
    objects: rawObjects
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        name: String(o.name ?? ''),
        type: String(o.type ?? 'UNKNOWN'),
        location: toTuple3(o.location, [0, 0, 0]),
        rotationEuler: toTuple3(o.rotationEuler, [0, 0, 0]),
        scale: toTuple3(o.scale, [1, 1, 1]),
        dimensions: toTuple3(o.dimensions, [0, 0, 0]),
        vertexCount: typeof o.vertexCount === 'number' ? Math.trunc(o.vertexCount) : 0,
        faceCount: typeof o.faceCount === 'number' ? Math.trunc(o.faceCount) : 0,
        materials: Array.isArray(o.materials) ? o.materials.filter((m): m is string => typeof m === 'string') : [],
        uvLayers: Array.isArray(o.uvLayers) ? o.uvLayers.filter((u): u is string => typeof u === 'string') : [],
      })),
    materials: rawMaterials
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
      .map((m) => ({
        name: String(m.name ?? ''),
        baseColor: toTuple4(m.baseColor, [0.8, 0.8, 0.8, 1]),
        metallic: typeof m.metallic === 'number' ? m.metallic : 0,
        roughness: typeof m.roughness === 'number' ? m.roughness : 0.5,
      })),
    cameras: rawCameras
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: String(c.name ?? ''),
        location: toTuple3(c.location, [0, 0, 0]),
        rotationEuler: toTuple3(c.rotationEuler, [0, 0, 0]),
        focalLengthMm: typeof c.focalLengthMm === 'number' ? c.focalLengthMm : 50,
        isActive: Boolean(c.isActive),
      })),
    lights: rawLights
      .filter((l): l is Record<string, unknown> => Boolean(l && typeof l === 'object'))
      .map((l) => ({
        name: String(l.name ?? ''),
        lightType: String(l.lightType ?? 'POINT'),
        location: toTuple3(l.location, [0, 0, 0]),
        energy: typeof l.energy === 'number' ? l.energy : 0,
        color: toTuple3(l.color, [1, 1, 1]),
      })),
    frameStart: typeof payload.frameStart === 'number' ? Math.trunc(payload.frameStart) : 1,
    frameEnd: typeof payload.frameEnd === 'number' ? Math.trunc(payload.frameEnd) : 250,
  };
}

export class BlenderRunner {
  private readonly execFileFn: BlenderExecFileFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitBlenderBin: string | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly tmpRoot: string;

  constructor(deps: BlenderRunnerDeps = {}) {
    this.execFileFn = deps.execFile ?? defaultExecFile;
    this.env = deps.env ?? process.env;
    this.explicitBlenderBin = deps.blenderBin;
    this.defaultTimeoutMs = normalizeTimeout(deps.defaultTimeoutMs, DEFAULT_BLENDER_TIMEOUT_MS);
    this.tmpRoot = deps.tmpRoot ?? tmpdir();
  }

  resolveBlenderBin(): string {
    const candidate = (this.explicitBlenderBin ?? this.env.BLENDER_BIN ?? 'blender').trim();
    return candidate.length > 0 ? candidate : 'blender';
  }

  private async runDriver(
    openBlendPath: string | undefined,
    payload: Record<string, unknown>,
    options: BlenderCallOptions = {},
  ): Promise<Record<string, unknown>> {
    if (options.signal?.aborted) {
      throw new BlenderRunnerError(
        'BLENDER_ABORTED',
        'BLENDER_ABORTED: Blender operation cancelled before execution.',
      );
    }
    const timeout = normalizeTimeout(options.timeoutMs, this.defaultTimeoutMs);
    const blenderBin = this.resolveBlenderBin();
    const scratchDir = mkdtempSync(join(this.tmpRoot, 'ff-blender-'));
    const jsonPayloadPath = join(scratchDir, 'payload.json');
    try {
      writeFileSync(jsonPayloadPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(scratchDir, 0o700);

      const args: string[] = [
        '--background',
        '--factory-startup',
        ...(openBlendPath ? [openBlendPath] : []),
        '--python-expr',
        BLENDER_DRIVER_PY,
        '--',
        jsonPayloadPath,
      ];

      let stdout = '';
      let stderr = '';
      try {
        const result = await this.execFileFn(blenderBin, args, {
          timeout,
          maxBuffer: 16 * 1024 * 1024,
          ...(options.signal ? { signal: options.signal } : {}),
          env: this.env,
        });
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (error) {
        const err = error as NodeJS.ErrnoException & {
          stdout?: string;
          stderr?: string;
          killed?: boolean;
        };
        if (err.code === 'ENOENT') {
          throw new BlenderRunnerError(
            'BLENDER_UNAVAILABLE',
            `BLENDER_UNAVAILABLE: Blender 3.6+/4.x binary not found on PATH or BLENDER_BIN ("${blenderBin}"). Install Blender 3.6+/4.x or set BLENDER_BIN to the executable path.`,
          );
        }
        if (options.signal?.aborted || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
          throw new BlenderRunnerError(
            'BLENDER_ABORTED',
            'BLENDER_ABORTED: Headless Blender execution was cancelled via AbortSignal.',
          );
        }
        if (err.killed === true || err.code === 'ETIMEDOUT') {
          throw new BlenderRunnerError(
            'BLENDER_TIMEOUT',
            `BLENDER_TIMEOUT: Headless Blender timed out after ${timeout}ms.`,
          );
        }
        const errStdout = typeof err.stdout === 'string' ? err.stdout : '';
        let parsedError: Record<string, unknown> | null = null;
        try {
          parsedError = extractSentinelJson(errStdout);
        } catch {
          parsedError = null;
        }
        if (parsedError && parsedError.ok === false) {
          throw new BlenderRunnerError(
            'BLENDER_DRIVER_ERROR',
            `BLENDER_DRIVER_ERROR: ${String(parsedError.error ?? 'Blender driver failed.')}`,
          );
        }
        const detail = (typeof err.stderr === 'string' && err.stderr.trim())
          ? err.stderr.trim().slice(0, 512)
          : err.message;
        throw new BlenderRunnerError(
          'BLENDER_EXEC_FAILED',
          `BLENDER_EXEC_FAILED: Headless Blender exited with an error: ${detail}`,
        );
      }

      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = extractSentinelJson(stdout);
      } catch (parseErr) {
        throw new BlenderRunnerError(
          'BLENDER_PROTOCOL_ERROR',
          `BLENDER_PROTOCOL_ERROR: Invalid JSON between sentinel markers: ${String(parseErr)}`,
        );
      }
      if (!parsed) {
        const hint = stderr.trim().slice(0, 256);
        throw new BlenderRunnerError(
          'BLENDER_PROTOCOL_ERROR',
          `BLENDER_PROTOCOL_ERROR: Missing ${BLENDER_JSON_START}/${BLENDER_JSON_END} payload from Blender.${hint ? ` stderr: ${hint}` : ''}`,
        );
      }
      if (parsed.ok === false) {
        throw new BlenderRunnerError(
          'BLENDER_DRIVER_ERROR',
          `BLENDER_DRIVER_ERROR: ${String(parsed.error ?? 'Unknown Blender driver error.')}`,
        );
      }
      return parsed;
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  async inspectScene(
    input: InspectSceneInput,
    options: BlenderCallOptions = {},
  ): Promise<BlenderSceneInspection> {
    const absBlendPath = resolve(input.blendPath);
    if (!existsSync(absBlendPath) || !statSync(absBlendPath).isFile()) {
      throw new BlenderRunnerError(
        'BLENDER_FILE_NOT_FOUND',
        `BLENDER_FILE_NOT_FOUND: .blend file does not exist: ${absBlendPath}`,
      );
    }
    const raw = await this.runDriver(
      absBlendPath,
      { action: 'inspect_scene', blendPath: absBlendPath },
      options,
    );
    return normalizeSceneInspection(absBlendPath, raw);
  }

  async editScene(
    input: EditSceneInput,
    options: BlenderCallOptions = {},
  ): Promise<BlenderEditSceneResult> {
    const absBlendPath = resolve(input.blendPath);
    if (!Array.isArray(input.operations) || input.operations.length < 1 || input.operations.length > 256) {
      throw new BlenderRunnerError(
        'BLENDER_INVALID_INPUT',
        'Invalid operations: expected 1..256 structured Blender scene operations.',
      );
    }
    input.operations.forEach((op, idx) => validateOperation(op, idx));

    const existedBefore = existsSync(absBlendPath);
    if (!existedBefore && input.createIfMissing !== true) {
      throw new BlenderRunnerError(
        'BLENDER_FILE_NOT_FOUND',
        `BLENDER_FILE_NOT_FOUND: .blend file does not exist (set createIfMissing: true to create): ${absBlendPath}`,
      );
    }

    mkdirSync(dirname(absBlendPath), { recursive: true });
    const tempBlendPath = `${absBlendPath}.tmp-${process.pid}-${randomUUID()}.blend`;
    try {
      const raw = await this.runDriver(
        existedBefore ? absBlendPath : undefined,
        {
          action: 'edit_scene',
          blendPath: absBlendPath,
          saveBlendPath: tempBlendPath,
          freshScene: !existedBefore,
          operations: input.operations,
        },
        options,
      );
      if (existsSync(tempBlendPath)) {
        renameSync(tempBlendPath, absBlendPath);
      }
      if (!existsSync(absBlendPath) || statSync(absBlendPath).size < 1) {
        throw new BlenderRunnerError(
          'BLENDER_OUTPUT_MISSING',
          `BLENDER_OUTPUT_MISSING: Blender did not produce a non-empty .blend file at ${absBlendPath}.`,
        );
      }
      return {
        ...normalizeSceneInspection(absBlendPath, raw),
        created: !existedBefore,
        appliedOperations: input.operations.length,
      };
    } finally {
      if (existsSync(tempBlendPath)) {
        rmSync(tempBlendPath, { force: true });
      }
    }
  }

  async renderPreview(
    input: RenderPreviewInput,
    options: BlenderCallOptions = {},
  ): Promise<BlenderRenderPreviewResult> {
    const absBlendPath = resolve(input.blendPath);
    const absOutputPngPath = resolve(input.outputPngPath);
    if (!existsSync(absBlendPath) || !statSync(absBlendPath).isFile()) {
      throw new BlenderRunnerError(
        'BLENDER_FILE_NOT_FOUND',
        `BLENDER_FILE_NOT_FOUND: .blend file does not exist: ${absBlendPath}`,
      );
    }

    const engine: BlenderRenderEngine = input.engine ?? 'BLENDER_EEVEE_NEXT';
    if (!VALID_RENDER_ENGINES.has(engine)) {
      throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Unsupported render engine: ${String(engine)}`);
    }
    const width = input.width ?? 512;
    const height = input.height ?? 512;
    if (!Number.isInteger(width) || width < 1 || width > MAX_RENDER_SIDE) {
      throw new BlenderRunnerError(
        'BLENDER_INVALID_INPUT',
        `Invalid width: expected integer in 1..${MAX_RENDER_SIDE}.`,
      );
    }
    if (!Number.isInteger(height) || height < 1 || height > MAX_RENDER_SIDE) {
      throw new BlenderRunnerError(
        'BLENDER_INVALID_INPUT',
        `Invalid height: expected integer in 1..${MAX_RENDER_SIDE}.`,
      );
    }
    const frame = input.frame ?? 1;
    if (!Number.isInteger(frame) || frame < 0 || frame > 1_000_000) {
      throw new BlenderRunnerError('BLENDER_INVALID_INPUT', 'Invalid frame: expected integer in 0..1000000.');
    }
    const samples = input.samples ?? 32;
    if (!Number.isInteger(samples) || samples < 1 || samples > 4096) {
      throw new BlenderRunnerError('BLENDER_INVALID_INPUT', 'Invalid samples: expected integer in 1..4096.');
    }

    mkdirSync(dirname(absOutputPngPath), { recursive: true });
    const raw = await this.runDriver(
      absBlendPath,
      {
        action: 'render_preview',
        blendPath: absBlendPath,
        outputPngPath: absOutputPngPath,
        engine,
        width,
        height,
        frame,
        samples,
      },
      options,
    );

    if (!existsSync(absOutputPngPath)) {
      throw new BlenderRunnerError(
        'BLENDER_OUTPUT_MISSING',
        `BLENDER_OUTPUT_MISSING: Rendered PNG was not written to ${absOutputPngPath}.`,
      );
    }
    const png = readFileSync(absOutputPngPath);
    if (png.byteLength < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new BlenderRunnerError(
        'BLENDER_OUTPUT_INVALID',
        `BLENDER_OUTPUT_INVALID: Rendered file at ${absOutputPngPath} is not a valid PNG.`,
      );
    }
    return {
      png,
      width: typeof raw.width === 'number' ? Math.trunc(raw.width) : width,
      height: typeof raw.height === 'number' ? Math.trunc(raw.height) : height,
      engineUsed: typeof raw.engineUsed === 'string' && raw.engineUsed.length > 0 ? raw.engineUsed : engine,
    };
  }

  async exportAsset(
    input: ExportAssetInput,
    options: BlenderCallOptions = {},
  ): Promise<BlenderExportAssetResult> {
    const absBlendPath = resolve(input.blendPath);
    const absOutputPath = resolve(input.outputPath);
    if (!existsSync(absBlendPath) || !statSync(absBlendPath).isFile()) {
      throw new BlenderRunnerError(
        'BLENDER_FILE_NOT_FOUND',
        `BLENDER_FILE_NOT_FOUND: .blend file does not exist: ${absBlendPath}`,
      );
    }
    if (!VALID_EXPORT_FORMATS.has(input.format)) {
      throw new BlenderRunnerError('BLENDER_INVALID_INPUT', `Unsupported export format: ${String(input.format)}`);
    }
    if (input.selectedObjectsOnly !== undefined) {
      if (!Array.isArray(input.selectedObjectsOnly) || input.selectedObjectsOnly.length > 256) {
        throw new BlenderRunnerError(
          'BLENDER_INVALID_INPUT',
          'Invalid selectedObjectsOnly: expected up to 256 object names.',
        );
      }
      input.selectedObjectsOnly.forEach((name, idx) =>
        assertSafeIdentifier(name, `selectedObjectsOnly[${idx}]`),
      );
    }

    mkdirSync(dirname(absOutputPath), { recursive: true });
    await this.runDriver(
      absBlendPath,
      {
        action: 'export_asset',
        blendPath: absBlendPath,
        outputPath: absOutputPath,
        format: input.format,
        ...(input.selectedObjectsOnly !== undefined
          ? { selectedObjectsOnly: [...input.selectedObjectsOnly] }
          : {}),
      },
      options,
    );

    if (!existsSync(absOutputPath)) {
      throw new BlenderRunnerError(
        'BLENDER_OUTPUT_MISSING',
        `BLENDER_OUTPUT_MISSING: Exported ${input.format} file was not created at ${absOutputPath}.`,
      );
    }
    const data = readFileSync(absOutputPath);
    if (data.byteLength < 1) {
      throw new BlenderRunnerError(
        'BLENDER_OUTPUT_MISSING',
        `BLENDER_OUTPUT_MISSING: Exported ${input.format} file is empty at ${absOutputPath}.`,
      );
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    return {
      outputPath: absOutputPath,
      format: input.format,
      bytes: data.byteLength,
      sha256,
    };
  }
}

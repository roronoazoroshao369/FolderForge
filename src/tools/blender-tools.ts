import { relative, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';
import type { ToolContentBlock, ToolContext, ToolDefinition } from '../core/types.js';
import {
  BlenderRunner,
  MAX_BLENDER_TIMEOUT_MS,
  MAX_RENDER_SIDE,
  type BlenderCallOptions,
  type BlenderExportFormat,
  type BlenderRenderEngine,
  type BlenderRunnerDeps,
  type BlenderSceneOperation,
} from '../adapters/blender/blender-runner.js';

export const FROZEN_BLENDER_TOOLS: readonly FrozenTool[] = [
  { name: 'blender_scene_inspect', mutates: false, risk: 'LOW' },
  { name: 'blender_scene_edit', mutates: true, risk: 'MEDIUM' },
  { name: 'blender_render_preview', mutates: true, risk: 'MEDIUM' },
  { name: 'blender_export_asset', mutates: true, risk: 'MEDIUM' },
] as const;

const finiteNum = z.number().finite();
const unitNum = z.number().min(0).max(1);
const vec3Schema = z.tuple([finiteNum, finiteNum, finiteNum]);
const color3Schema = z.tuple([unitNum, unitNum, unitNum]);
const color4Schema = z.tuple([unitNum, unitNum, unitNum, unitNum]);
const safeNameSchema = z.string().min(1).max(128).refine((s) => !s.includes('\0'));
const timeoutMsSchema = z.int().min(1).max(MAX_BLENDER_TIMEOUT_MS).optional();

const addPrimitiveOpSchema = z.strictObject({
  op: z.literal('add_primitive'),
  primitive: z.enum(['cube', 'uv_sphere', 'cylinder', 'plane', 'cone', 'torus', 'monkey']),
  name: safeNameSchema,
  location: vec3Schema.optional(),
  rotationEuler: vec3Schema.optional(),
  scale: vec3Schema.optional(),
  size: z.number().positive().max(100_000).optional(),
});

const transformObjectOpSchema = z.strictObject({
  op: z.literal('transform_object'),
  name: safeNameSchema,
  location: vec3Schema.optional(),
  rotationEuler: vec3Schema.optional(),
  scale: vec3Schema.optional(),
});

const deleteObjectOpSchema = z.strictObject({
  op: z.literal('delete_object'),
  name: safeNameSchema,
});

const upsertMaterialOpSchema = z.strictObject({
  op: z.literal('upsert_material'),
  materialName: safeNameSchema,
  baseColor: color4Schema,
  metallic: unitNum.optional(),
  roughness: unitNum.optional(),
  emissionColor: z.union([color4Schema, color3Schema]).optional(),
  emissionStrength: z.number().min(0).max(100_000).optional(),
  assignToObject: safeNameSchema.optional(),
});

const uvUnwrapOpSchema = z.strictObject({
  op: z.literal('uv_unwrap'),
  objectName: safeNameSchema,
  method: z.enum(['smart_project', 'cube_project']),
});

const configureCameraOpSchema = z.strictObject({
  op: z.literal('configure_camera'),
  name: safeNameSchema,
  location: vec3Schema,
  rotationEuler: vec3Schema,
  focalLengthMm: z.number().positive().max(5000).optional(),
  setActive: z.boolean().optional(),
});

const configureLightOpSchema = z.strictObject({
  op: z.literal('configure_light'),
  name: safeNameSchema,
  lightType: z.enum(['SUN', 'POINT', 'AREA', 'SPOT']),
  location: vec3Schema,
  energy: z.number().min(0).max(10_000_000),
  color: color3Schema.optional(),
});

const sceneOperationSchema = z.discriminatedUnion('op', [
  addPrimitiveOpSchema,
  transformObjectOpSchema,
  deleteObjectOpSchema,
  upsertMaterialOpSchema,
  uvUnwrapOpSchema,
  configureCameraOpSchema,
  configureLightOpSchema,
]);

const inspectInputSchema = z.strictObject({
  blendPath: z.string().min(1).max(1024),
  timeoutMs: timeoutMsSchema,
});

const editInputSchema = z.strictObject({
  blendPath: z.string().min(1).max(1024),
  createIfMissing: z.boolean().optional(),
  operations: z.array(sceneOperationSchema).min(1).max(256),
  timeoutMs: timeoutMsSchema,
});

const renderPreviewInputSchema = z.strictObject({
  blendPath: z.string().min(1).max(1024),
  outputPngPath: z.string().min(1).max(1024),
  engine: z
    .enum(['BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE', 'BLENDER_WORKBENCH', 'CYCLES'])
    .optional(),
  width: z.int().min(1).max(MAX_RENDER_SIDE).optional(),
  height: z.int().min(1).max(MAX_RENDER_SIDE).optional(),
  frame: z.int().min(0).max(1_000_000).optional(),
  samples: z.int().min(1).max(4096).optional(),
  timeoutMs: timeoutMsSchema,
});

const exportAssetInputSchema = z.strictObject({
  blendPath: z.string().min(1).max(1024),
  outputPath: z.string().min(1).max(1024),
  format: z.enum(['glb', 'gltf', 'fbx', 'obj']),
  selectedObjectsOnly: z.array(safeNameSchema).max(256).optional(),
  timeoutMs: timeoutMsSchema,
});

function resolveWorkspacePath(rawPath: string, ctx: ToolContext): string {
  return ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
}

function workspaceRelative(absPath: string, projectRoot: string): string {
  return relative(projectRoot, absPath).split(sep).join('/');
}

function assertExtension(rawPath: string, expectedExt: string, label: string): void {
  if (!rawPath.toLowerCase().endsWith(expectedExt.toLowerCase())) {
    throw new Error(`${label} must have a ${expectedExt} extension: ${rawPath}`);
  }
}

function buildCallOptions(ctx: ToolContext, timeoutMs: number | undefined): BlenderCallOptions {
  return {
    ...(ctx.control?.signal ? { signal: ctx.control.signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function toCleanSceneOp(op: z.infer<typeof sceneOperationSchema>): BlenderSceneOperation {
  switch (op.op) {
    case 'add_primitive':
      return {
        op: 'add_primitive',
        primitive: op.primitive,
        name: op.name,
        ...(op.location !== undefined ? { location: op.location } : {}),
        ...(op.rotationEuler !== undefined ? { rotationEuler: op.rotationEuler } : {}),
        ...(op.scale !== undefined ? { scale: op.scale } : {}),
        ...(op.size !== undefined ? { size: op.size } : {}),
      };
    case 'transform_object':
      return {
        op: 'transform_object',
        name: op.name,
        ...(op.location !== undefined ? { location: op.location } : {}),
        ...(op.rotationEuler !== undefined ? { rotationEuler: op.rotationEuler } : {}),
        ...(op.scale !== undefined ? { scale: op.scale } : {}),
      };
    case 'delete_object':
      return { op: 'delete_object', name: op.name };
    case 'upsert_material':
      return {
        op: 'upsert_material',
        materialName: op.materialName,
        baseColor: op.baseColor,
        ...(op.metallic !== undefined ? { metallic: op.metallic } : {}),
        ...(op.roughness !== undefined ? { roughness: op.roughness } : {}),
        ...(op.emissionColor !== undefined ? { emissionColor: op.emissionColor } : {}),
        ...(op.emissionStrength !== undefined ? { emissionStrength: op.emissionStrength } : {}),
        ...(op.assignToObject !== undefined ? { assignToObject: op.assignToObject } : {}),
      };
    case 'uv_unwrap':
      return { op: 'uv_unwrap', objectName: op.objectName, method: op.method };
    case 'configure_camera':
      return {
        op: 'configure_camera',
        name: op.name,
        location: op.location,
        rotationEuler: op.rotationEuler,
        ...(op.focalLengthMm !== undefined ? { focalLengthMm: op.focalLengthMm } : {}),
        ...(op.setActive !== undefined ? { setActive: op.setActive } : {}),
      };
    case 'configure_light':
      return {
        op: 'configure_light',
        name: op.name,
        lightType: op.lightType,
        location: op.location,
        energy: op.energy,
        ...(op.color !== undefined ? { color: op.color } : {}),
      };
  }
}

export interface BlenderToolsOptions extends BlenderRunnerDeps {
  runner?: BlenderRunner;
}

export function blenderTools(options: BlenderToolsOptions = {}): ToolDefinition[] {
  const runner = options.runner ?? new BlenderRunner(options);

  return [
    defineTool({
      name: 'blender_scene_inspect',
      description:
        'Inspect an existing workspace .blend file via headless Blender and return scenes, objects, materials, cameras, lights, and frame range.',
      group: 'creative',
      mutates: false,
      risk: 'LOW',
      inputSchema: z.toJSONSchema(inspectInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx) => {
        const parsed = inspectInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid blender_scene_inspect input: ${parsed.error.message}` };
        }
        try {
          assertExtension(parsed.data.blendPath, '.blend', 'blendPath');
          const safeBlendPath = resolveWorkspacePath(parsed.data.blendPath, ctx);
          const inspection = await runner.inspectScene(
            { blendPath: safeBlendPath },
            buildCallOptions(ctx, parsed.data.timeoutMs),
          );
          return {
            ok: true,
            data: {
              ...inspection,
              blendPath: workspaceRelative(safeBlendPath, ctx.projectRoot),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'blender_scene_edit',
      description:
        'Create or reopen a workspace .blend file and apply ordered, deterministic 3D scene operations (primitives, transforms, materials, UV unwrap, cameras, lights) without arbitrary code execution.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(editInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx) => {
        const parsed = editInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid blender_scene_edit input: ${parsed.error.message}` };
        }
        try {
          assertExtension(parsed.data.blendPath, '.blend', 'blendPath');
          const safeBlendPath = resolveWorkspacePath(parsed.data.blendPath, ctx);
          const operations = parsed.data.operations.map(toCleanSceneOp);
          const result = await runner.editScene(
            {
              blendPath: safeBlendPath,
              ...(parsed.data.createIfMissing !== undefined
                ? { createIfMissing: parsed.data.createIfMissing }
                : {}),
              operations,
            },
            buildCallOptions(ctx, parsed.data.timeoutMs),
          );
          return {
            ok: true,
            data: {
              ...result,
              blendPath: workspaceRelative(safeBlendPath, ctx.projectRoot),
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'blender_render_preview',
      description:
        'Render a PNG preview frame (1..4096 px) from a workspace .blend file, store it in ArtifactStore, and return an inline image/png content block for immediate visual inspection.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(renderPreviewInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx) => {
        const parsed = renderPreviewInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid blender_render_preview input: ${parsed.error.message}` };
        }
        try {
          assertExtension(parsed.data.blendPath, '.blend', 'blendPath');
          assertExtension(parsed.data.outputPngPath, '.png', 'outputPngPath');
          const safeBlendPath = resolveWorkspacePath(parsed.data.blendPath, ctx);
          const safeOutputPngPath = resolveWorkspacePath(parsed.data.outputPngPath, ctx);
          const rendered = await runner.renderPreview(
            {
              blendPath: safeBlendPath,
              outputPngPath: safeOutputPngPath,
              ...(parsed.data.engine !== undefined
                ? { engine: parsed.data.engine as BlenderRenderEngine }
                : {}),
              ...(parsed.data.width !== undefined ? { width: parsed.data.width } : {}),
              ...(parsed.data.height !== undefined ? { height: parsed.data.height } : {}),
              ...(parsed.data.frame !== undefined ? { frame: parsed.data.frame } : {}),
              ...(parsed.data.samples !== undefined ? { samples: parsed.data.samples } : {}),
            },
            buildCallOptions(ctx, parsed.data.timeoutMs),
          );
          const relOutputPng = workspaceRelative(safeOutputPngPath, ctx.projectRoot);
          const artifact = ctx.container.artifacts.put(rendered.png, 'image/png', {
            sourceTool: 'blender_render_preview',
            label: relOutputPng,
            requireValidPng: true,
          });
          const content: ToolContentBlock[] = [
            {
              kind: 'image',
              mimeType: 'image/png',
              data: rendered.png.toString('base64'),
            },
          ];
          return {
            ok: true,
            data: {
              blendPath: workspaceRelative(safeBlendPath, ctx.projectRoot),
              outputPngPath: relOutputPng,
              width: rendered.width,
              height: rendered.height,
              engineUsed: rendered.engineUsed,
              bytes: rendered.png.byteLength,
              artifact,
            },
            content,
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),

    defineTool({
      name: 'blender_export_asset',
      description:
        'Export a workspace .blend scene or selected objects to .glb, .gltf, .fbx, or .obj inside the workspace and return file size and SHA-256.',
      group: 'creative',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: z.toJSONSchema(exportAssetInputSchema, { target: 'draft-7' }),
      handler: async (args, ctx) => {
        const parsed = exportAssetInputSchema.safeParse(args);
        if (!parsed.success) {
          return { ok: false, error: `Invalid blender_export_asset input: ${parsed.error.message}` };
        }
        try {
          assertExtension(parsed.data.blendPath, '.blend', 'blendPath');
          assertExtension(parsed.data.outputPath, `.${parsed.data.format}`, 'outputPath');
          const safeBlendPath = resolveWorkspacePath(parsed.data.blendPath, ctx);
          const safeOutputPath = resolveWorkspacePath(parsed.data.outputPath, ctx);
          const exported = await runner.exportAsset(
            {
              blendPath: safeBlendPath,
              outputPath: safeOutputPath,
              format: parsed.data.format as BlenderExportFormat,
              ...(parsed.data.selectedObjectsOnly !== undefined
                ? { selectedObjectsOnly: parsed.data.selectedObjectsOnly }
                : {}),
            },
            buildCallOptions(ctx, parsed.data.timeoutMs),
          );
          return {
            ok: true,
            data: {
              blendPath: workspaceRelative(safeBlendPath, ctx.projectRoot),
              outputPath: workspaceRelative(safeOutputPath, ctx.projectRoot),
              format: exported.format,
              bytes: exported.bytes,
              sha256: exported.sha256,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    }),
  ];
}
